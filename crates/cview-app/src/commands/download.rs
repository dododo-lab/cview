//! VOD·클립 다운로드 — 원본 VideoDownloadService / VideoDownloadButton / DownloadsLibraryView / DownloadHistoryStore.
//!
//! 작업 큐는 셸이 들고, 실제 받기는 `cview_player::download::VideoDownloader` 가 한다. 단일 MP4(PD) 주소가
//! 있으면 그것을, 없으면 HLS 세그먼트를 이어 받는다. 진행 상황은 `download://update` 로 작업 목록 전체를 보낸다.
//! 끝난 작업(완료·실패)은 다운로드 기록 파일에 남기고, 기록은 보관함 "다운로드" 탭이 보여 준다.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use cview_app_core::services::download_history_store::{
    DownloadHistoryEvent, DownloadHistoryStore,
};
use cview_app_core::services::media_download::{DownloadJob, DownloadJobState, trim_finished_jobs};
use cview_persistence::download_history::{DownloadHistoryFileStatus, DownloadState};
use cview_player::download::{DownloadError, UrlRefresher, VideoDownloader};
use cview_player::vod::{VodStreamResolver, resolve_clip_streams};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use url::Url;

use super::content::{create_unique_file, sanitize_file_name, unique_candidates};
use super::{CmdResult, CommandError};
use crate::state::AppServices;

pub const DOWNLOAD_UPDATE: &str = "download://update";

/// 한꺼번에 받는 작업 수 — 나머지는 '대기 중'으로 차례를 기다린다.
///
/// 예전엔 대기열이 없어 '실패 모두 다시 받기'(10개)나 여러 영상의 '받기'가 모두 한꺼번에 시작했다 — 대역폭을 나눠 모두
/// 느려지고 CDN 시간 초과로 함께 실패했으며, 화면의 '대기 중'은 시작 직전 잠깐만 보였다.
pub const MAX_CONCURRENT_DOWNLOADS: usize = 2;

struct Entry {
    job: DownloadJob,
    kind: String,
    target: String,
    bytes: u64,
    cancel: Arc<AtomicBool>,
    /// 실패하며 남긴 이어받기용 부분 파일의 최종 이름 — 기록을 지우거나 다른 이름으로 다시 받으면 함께 지운다.
    partial: Option<PathBuf>,
}

/// 지금 받고 있는 최종 이름들 — 남이 쓰는 빈 파일을 '버려진 예약'으로 잘못 보지 않게.
static ACTIVE_OUTPUTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

fn active_outputs() -> std::sync::MutexGuard<'static, Vec<PathBuf>> {
    ACTIVE_OUTPUTS.lock().unwrap_or_else(|e| e.into_inner())
}

/// 받는 동안 붙들고 있는 최종 이름 — 놓으면 [`ACTIVE_OUTPUTS`] 에서 빠진다.
pub(crate) struct OutputLease(PathBuf);

impl Drop for OutputLease {
    fn drop(&mut self) {
        active_outputs().retain(|p| p != &self.0);
    }
}

/// 앱이 받다가 갑자기 끝나(강제 종료·크래시) 남은 예약인가 — 빈 최종 파일 옆에 부분 파일이 있다.
fn is_abandoned_reservation(path: &std::path::Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() == 0)
        && cview_player::download::part_path(path).is_file()
}

/// 받을 최종 이름을 빈 파일로 예약한다. 갑자기 끝난 받기가 남긴 예약이면 그 이름을 다시 쓴다 — 예전엔 남은 빈 파일
/// 때문에 ` (2)` 로 새로 받아, 받아 둔 부분을 잇지 못하고 수 GB 부분 파일만 남았다.
pub(crate) fn reserve_output(folder: &std::path::Path, name: &str) -> std::io::Result<OutputLease> {
    let mut active = active_outputs();
    for path in unique_candidates(folder, name) {
        if active.contains(&path) {
            continue;
        }
        if !is_abandoned_reservation(&path) {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        active.push(path.clone());
        return Ok(OutputLease(path));
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "같은 이름의 파일이 너무 많습니다",
    ))
}

/// 남은 부분 파일을 지운다 — 다른 작업이 지금 그 이름으로 받고 있으면 건드리지 않는다.
fn discard_partial(output: &std::path::Path) {
    let active = active_outputs();
    if !active.iter().any(|p| p == output) {
        cview_player::download::discard_part(output);
    }
}

/// 셸이 들고 있는 다운로드 큐.
pub struct Downloads {
    entries: Mutex<Vec<Entry>>,
    pub history: DownloadHistoryStore,
    folder: PathBuf,
    /// 받기 자리([`MAX_CONCURRENT_DOWNLOADS`]).
    slots: Arc<tokio::sync::Semaphore>,
}

impl Downloads {
    pub fn new<R: tauri::Runtime>(app: &AppHandle<R>, data_dir: &std::path::Path) -> Self {
        let p = app.path();
        let video_dir = p.video_dir().ok();
        let download_dir = p.download_dir().ok();
        let home = super::content::current_user_home();
        let folder = cview_app_core::services::media_download::resolve_download_folder(
            video_dir.as_deref(),
            download_dir.as_deref(),
            home.as_deref(),
        );
        let mut roots: Vec<PathBuf> = Vec::new();
        for candidate in [
            video_dir,
            download_dir,
            home.as_ref().map(|h| h.join("Movies")),
            home.as_ref().map(|h| h.join("Videos")),
            home.as_ref().map(|h| h.join("Downloads")),
        ]
        .into_iter()
        .flatten()
        {
            if !roots.contains(&candidate) {
                roots.push(candidate);
            }
        }
        Self {
            entries: Mutex::new(Vec::new()),
            history: DownloadHistoryStore::new(
                Some(
                    data_dir.join(
                        cview_persistence::download_history::DownloadHistoryDocument::FILE_NAME,
                    ),
                ),
                roots,
                None,
            ),
            folder,
            slots: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_DOWNLOADS)),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Entry>> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 앱이 받은 파일이거나 받는 폴더 안인가 — 글자만 견준다(파일 시스템을 건드리지 않는다).
    pub(crate) fn knows_path(&self, path: &std::path::Path) -> bool {
        super::content::is_inside(path, &self.folder)
            || self
                .history
                .entries()
                .iter()
                .any(|e| e.file_path.as_deref().map(std::path::Path::new) == Some(path))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobDto {
    pub id: String,
    pub kind: String,
    pub target: String,
    pub title: String,
    pub channel_name: Option<String>,
    pub progress: f64,
    pub bytes: u64,
    /// queued · preparing · downloading · assembling · completed · failed · cancelled
    pub state: String,
    pub error: Option<String>,
    pub file_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryDto {
    pub id: String,
    pub title: String,
    pub channel_name: Option<String>,
    pub completed: bool,
    pub failure_reason: Option<String>,
    pub file_path: Option<String>,
    pub file_size: Option<i64>,
    pub finished_at: String,
    /// present · missing · unverified (완료 행만)
    pub file_status: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadsDto {
    pub jobs: Vec<JobDto>,
    pub history: Vec<HistoryDto>,
    pub folder: String,
}

fn job_dto(e: &Entry) -> JobDto {
    let (state, error, file_path) = match &e.job.state {
        DownloadJobState::Queued => ("queued", None, None),
        DownloadJobState::Preparing => ("preparing", None, None),
        DownloadJobState::Downloading => ("downloading", None, None),
        DownloadJobState::Assembling => ("assembling", None, None),
        DownloadJobState::Completed(p) => ("completed", None, Some(p.display().to_string())),
        DownloadJobState::Failed(m) => ("failed", Some(m.clone()), None),
        DownloadJobState::Cancelled => ("cancelled", None, None),
    };
    JobDto {
        id: e.job.id.clone(),
        kind: e.kind.clone(),
        target: e.target.clone(),
        title: e.job.title.clone(),
        channel_name: e.job.channel_name.clone(),
        progress: e.job.progress,
        bytes: e.bytes,
        state: state.into(),
        error,
        file_path,
    }
}

fn snapshot(d: &Downloads) -> DownloadsDto {
    let jobs = d.lock().iter().map(job_dto).collect();
    let status = d.history.file_status();
    let history = d
        .history
        .entries()
        .into_iter()
        .map(|h| HistoryDto {
            file_status: status.get(&h.id).map(|s| {
                match s {
                    DownloadHistoryFileStatus::Present => "present",
                    DownloadHistoryFileStatus::Missing => "missing",
                    DownloadHistoryFileStatus::Unverified => "unverified",
                }
                .to_string()
            }),
            completed: h.state == DownloadState::Completed,
            id: h.id,
            title: h.title,
            channel_name: h.channel_name,
            failure_reason: h.failure_reason,
            file_path: h.file_path,
            file_size: h.file_size,
            finished_at: h.finished_at.to_rfc3339(),
        })
        .collect();
    DownloadsDto {
        jobs,
        history,
        folder: d.folder.display().to_string(),
    }
}

fn emit(app: &AppHandle) {
    if let Some(d) = app.try_state::<Downloads>() {
        let _ = app.emit(DOWNLOAD_UPDATE, snapshot(&d));
    }
}

fn update(app: &AppHandle, id: &str, f: impl FnOnce(&mut Entry)) {
    if let Some(d) = app.try_state::<Downloads>()
        && let Some(e) = d.lock().iter_mut().find(|e| e.job.id == id)
    {
        f(e);
    }
}

#[tauri::command]
pub async fn download_list(downloads: State<'_, Downloads>) -> CmdResult<DownloadsDto> {
    downloads.history.hydrate().await;
    downloads
        .history
        .refresh_file_status_when_stale(DownloadHistoryStore::DEFAULT_VERIFY_MAX_AGE)
        .await;
    // 저장 폴더는 첫 다운로드 때 만들어진다 — 그 전에 다운로드 탭의 '폴더 열기'가 "파일이 없습니다"였다.
    let _ = std::fs::create_dir_all(&downloads.folder);
    Ok(snapshot(&downloads))
}

/// 다운로드 시작 — `kind`: vod(target = videoNo) · clip(target = clipUID).
#[tauri::command]
pub async fn download_start(
    app: AppHandle,
    downloads: State<'_, Downloads>,
    kind: String,
    target: String,
    title: Option<String>,
    channel_name: Option<String>,
) -> CmdResult<DownloadsDto> {
    if kind != "vod" && kind != "clip" {
        return Err(CommandError(format!("알 수 없는 다운로드 종류: {kind}")));
    }
    let id = format!("{kind}-{target}");
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut list = downloads.lock();
        if list.iter().any(|e| e.job.id == id && e.job.is_active()) {
            return Err(CommandError("이미 받는 중입니다".into()));
        }
        let partial = list
            .iter()
            .find(|e| e.job.id == id)
            .and_then(|e| e.partial.clone());
        list.retain(|e| e.job.id != id);
        list.push(Entry {
            job: DownloadJob {
                id: id.clone(),
                title: title.clone().unwrap_or_else(|| target.clone()),
                channel_name: channel_name.clone(),
                progress: 0.0,
                state: DownloadJobState::Queued,
            },
            kind: kind.clone(),
            target: target.clone(),
            bytes: 0,
            cancel: cancel.clone(),
            partial,
        });
        let mut jobs: Vec<DownloadJob> = list.iter().map(|e| e.job.clone()).collect();
        let dropped = trim_finished_jobs(&mut jobs);
        list.retain(|e| !dropped.contains(&e.job.id));
    }
    let folder = downloads.folder.clone();
    let slots = downloads.slots.clone();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // 자리가 날 때까지 '대기 중' — 기다리는 동안 취소하면 받지 않고 끝낸다.
        let result = match wait_for_slot(slots, &cancel).await {
            Some(slot) => {
                let result = run_job(&handle, &id, &kind, &target, &folder, cancel).await;
                drop(slot);
                result
            }
            None => Err((DownloadError::Cancelled, false)),
        };
        let Some(d) = handle.try_state::<Downloads>() else {
            return;
        };
        let (title, channel) = d
            .lock()
            .iter()
            .find(|e| e.job.id == id)
            .map(|e| (e.job.title.clone(), e.job.channel_name.clone()))
            .unwrap_or_default();
        let completed = result.is_ok();
        match result {
            Ok(path) => {
                if let Some(services) = handle.try_state::<crate::state::AppServices>()
                    && let Some(server) = &services.server_data
                {
                    server.queue_media("download", &path);
                }
                update(&handle, &id, |e| {
                    e.job.progress = 1.0;
                    e.job.state = DownloadJobState::Completed(path.clone());
                });
                d.history.record(DownloadHistoryEvent::Completed {
                    id: id.clone(),
                    title,
                    channel_name: channel,
                    file: path,
                });
            }
            Err((DownloadError::Cancelled, _)) => {
                // 그만둔 받기 — 주소 조회나 대기 중에 취소해도 앞 실패가 남긴 부분 파일을 함께 지운다.
                let mut left = None;
                update(&handle, &id, |e| {
                    e.job.state = DownloadJobState::Cancelled;
                    left = e.partial.take();
                });
                if let Some(output) = left {
                    discard_partial(&output);
                }
            }
            Err((err, resumable)) => {
                let reason = failure_reason(&err, resumable);
                update(&handle, &id, |e| {
                    e.job.state = DownloadJobState::Failed(reason.clone());
                });
                d.history.record(DownloadHistoryEvent::Failed {
                    id: id.clone(),
                    title,
                    channel_name: channel,
                    reason,
                });
            }
        }
        emit(&handle);
        // 파일 크기는 기록을 디스크에 쓰기 직전에 채운다 — 예전엔 그 뒤에 알리지 않아, 방금 받은 파일 줄에 크기가
        // 빠진 채(개요 '용량'도 덜 셈) 탭을 다시 열 때까지 남았다.
        if completed {
            d.history.wait_for_pending_writes().await;
            emit(&handle);
        }
    });
    emit(&app);
    Ok(snapshot(&downloads))
}

/// 받기 자리를 기다린다 — 취소되면 `None`(0.1초마다 본다. 앱 종료의 취소 대기도 곧바로 끝난다).
pub(crate) async fn wait_for_slot(
    slots: Arc<tokio::sync::Semaphore>,
    cancel: &AtomicBool,
) -> Option<tokio::sync::OwnedSemaphorePermit> {
    let acquire = slots.acquire_owned();
    tokio::pin!(acquire);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return None;
        }
        tokio::select! {
            permit = &mut acquire => {
                let permit = permit.ok()?;
                // 자리를 얻은 그 순간 취소됐으면 받지 않는다.
                return (!cancel.load(Ordering::Relaxed)).then_some(permit);
            }
            () = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
        }
    }
}

/// `fut` 를 기다리되 취소되면 버리고 `None`(0.1초마다 본다 — [`wait_for_slot`] 과 같은 방식).
pub(crate) async fn until_cancelled<F: std::future::Future>(
    fut: F,
    cancel: &AtomicBool,
) -> Option<F::Output> {
    tokio::pin!(fut);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return None;
        }
        tokio::select! {
            out = &mut fut => return Some(out),
            () = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
        }
    }
}

/// 19세 클립 받기 — 상세로 19세인지 보고, 로그인했으면 인증 쿠키를 붙인 요청(`clip_stream_url`)으로 HLS 주소를 받는다.
/// 실패하면 `Err(Some(까닭))`(사용자에게 보일 말) 또는 `Err(None)`(원래 오류를 그대로 보인다).
async fn authed_clip_hls(services: &AppServices, clip_uid: &str) -> Result<Url, Option<String>> {
    let detail = services.api.clip_detail(clip_uid).await.map_err(|_| None)?;
    let logged_in = services.auth.is_authenticated();
    if let Some(why) = clip_download_block(detail.adult, logged_in) {
        return Err(Some(why.to_string()));
    }
    let video_id = detail.video_id.filter(|v| !v.is_empty()).ok_or(None)?;
    services
        .api
        .clip_stream_url(clip_uid, &video_id)
        .await
        .map_err(|e| match e {
            cview_core::error::ApiError::Unauthorized
            | cview_core::error::ApiError::HttpError {
                status_code: 401 | 403,
            } => Some(CLIP_DOWNLOAD_SESSION_EXPIRED.to_string()),
            _ => None,
        })
}

pub(crate) const CLIP_DOWNLOAD_NEEDS_LOGIN: &str = "19세 이상 클립은 로그인해야 받을 수 있습니다";
pub(crate) const CLIP_DOWNLOAD_SESSION_EXPIRED: &str =
    "로그인이 만료되어 19세 이상 클립을 받지 못했습니다. 다시 로그인해 주세요";

/// 공개 재생 정보가 막힌 클립을 인증 요청으로 다시 시도할지 — 19세 클립인데 로그인하지 않았으면 그 까닭. 순수 함수.
/// 19세가 아닌 클립은 로그인 여부와 상관없이 인증 요청을 한 번 더 시도한다(공개 경로만 일시적으로 막혔을 수 있다).
pub(crate) fn clip_download_block(adult: bool, logged_in: bool) -> Option<&'static str> {
    (adult && !logged_in).then_some(CLIP_DOWNLOAD_NEEDS_LOGIN)
}

/// 받을 주소를 찾는다 — (제목, 채널, 단일 MP4, HLS). 처음 받을 때와 서명이 만료돼 새로 받을 때 함께 쓴다.
async fn resolve_sources(
    app: &AppHandle,
    id: &str,
    kind: &str,
    target: &str,
) -> Result<(String, Option<String>, Option<Url>, Url), DownloadError> {
    let unresolved =
        |e: String| DownloadError::Network(format!("다운로드 주소를 가져오지 못했습니다: {e}"));
    Ok(if kind == "vod" {
        let video_no: i64 = target
            .parse()
            .map_err(|_| unresolved("잘못된 영상 번호".into()))?;
        let services = app.state::<AppServices>();
        let s = VodStreamResolver::new(services.api.clone())
            .resolve_sources(video_no)
            .await
            .map_err(|e| unresolved(e.to_string()))?;
        let channel = Some(s.info.channel_name.clone()).filter(|c| !c.is_empty());
        (
            s.info.title.clone(),
            channel,
            s.progressive.first().map(|q| q.url.clone()),
            s.info.stream_url.clone(),
        )
    } else {
        let (progressive, master) = match resolve_clip_streams(target).await {
            Ok(n) => (n.progressive.first().map(|q| q.url.clone()), n.master),
            // 19세 클립은 공개 재생 정보가 막힌다 — 로그인했으면 클립 화면과 같은 인증 요청으로 HLS 를 받는다. 예전엔
            // 로그인해 앱에서 보던 19세 클립도 '받기'가 늘 '다운로드 주소를 가져오지 못했습니다'로 끝났다.
            Err(e) => (
                None,
                authed_clip_hls(&app.state::<AppServices>(), target)
                    .await
                    .map_err(|why| unresolved(why.unwrap_or_else(|| e.to_string())))?,
            ),
        };
        let (title, channel) = app
            .try_state::<Downloads>()
            .and_then(|d| {
                d.lock()
                    .iter()
                    .find(|e| e.job.id == id)
                    .map(|e| (e.job.title.clone(), e.job.channel_name.clone()))
            })
            .unwrap_or_default();
        (title, channel, progressive, master)
    })
}

/// [D1] 서명 토큰이 만료되면(401·403·410) 같은 영상의 주소를 새로 받는다 — 받던 쪽(MP4·HLS)의 주소만.
fn url_refresher(
    app: &AppHandle,
    id: &str,
    kind: &str,
    target: &str,
    progressive: bool,
) -> UrlRefresher {
    let (app, id, kind, target) = (
        app.clone(),
        id.to_string(),
        kind.to_string(),
        target.to_string(),
    );
    Arc::new(move || {
        let (app, id, kind, target) = (app.clone(), id.clone(), kind.clone(), target.clone());
        Box::pin(async move {
            let (_, _, mp4, hls) = resolve_sources(&app, &id, &kind, &target).await.ok()?;
            if progressive { mp4 } else { Some(hls) }
        })
    })
}

/// 다시 받으면 이어받을 수 있게 남긴 실패의 안내 문구.
pub(crate) const RESUME_HINT: &str = "다시 받으면 받은 곳부터 이어 받습니다";

/// 실패 까닭 — 이어받을 부분 파일이 남았으면 그 안내를 붙인다. 순수 함수.
pub(crate) fn failure_reason(err: &DownloadError, resumable: bool) -> String {
    if resumable {
        format!("{err} · {RESUME_HINT}")
    } else {
        err.to_string()
    }
}

async fn run_job(
    app: &AppHandle,
    id: &str,
    kind: &str,
    target: &str,
    folder: &std::path::Path,
    cancel: Arc<AtomicBool>,
) -> Result<PathBuf, (DownloadError, bool)> {
    update(app, id, |e| e.job.state = DownloadJobState::Preparing);
    emit(app);
    // (제목, 채널, 단일 MP4, HLS). 40차(play P03): 주소 조회 중에도 취소를 듣는다 — 예전엔 조회가 끝나 '받는 중'으로 바꾸고
    // 파일을 예약한 뒤에야 취소를 봐, 그동안 받기 자리를 붙들고 늦게 실패하면 취소한 작업이 '실패' 이력으로 남았다.
    let (title, channel, progressive, hls) =
        until_cancelled(resolve_sources(app, id, kind, target), &cancel)
            .await
            .ok_or((DownloadError::Cancelled, false))?
            .map_err(|e| {
                // 취소한 뒤 늦게 끝난 조회의 실패는 '실패'가 아니라 취소다.
                if cancel.load(Ordering::Relaxed) {
                    (DownloadError::Cancelled, false)
                } else {
                    (e, false)
                }
            })?;
    if cancel.load(Ordering::Relaxed) {
        return Err((DownloadError::Cancelled, false));
    }
    update(app, id, |e| {
        if e.job.title == e.target || e.job.title.is_empty() {
            e.job.title = title.clone();
        }
        if e.job.channel_name.is_none() {
            e.job.channel_name = channel.clone();
        }
        e.job.state = DownloadJobState::Downloading;
    });
    emit(app);

    let ext = if progressive.is_some() { "mp4" } else { "ts" };
    let name = download_file_name(channel.as_deref(), &title, target, ext);
    // 최종 이름을 빈 파일로 먼저 예약한다 — 동시에 받는 같은 이름 작업이나 기존 파일을 `.part` → 이름
    // 바꾸기로 덮어쓰지 않게. 받기에 실패하면 예약한 빈 파일을 지운다. 이름은 영상마다 같으므로, 앞 받기가 남긴
    // `.part`(이어받기)가 있으면 같은 이름이 예약돼 그 위치부터 잇는다.
    let write_failed = |e: std::io::Error| (DownloadError::WriteFailed(e.to_string()), false);
    std::fs::create_dir_all(folder).map_err(write_failed)?;
    let lease = reserve_output(folder, &name).map_err(write_failed)?;
    let output = lease.0.clone();
    // 앞 실패가 다른 이름(제목·확장자가 바뀜)으로 남긴 부분 파일은 이제 이을 수 없다.
    let mut left = None;
    update(app, id, |e| left = e.partial.take());
    if let Some(old) = left.filter(|old| *old != output) {
        discard_partial(&old);
    }
    let last_emit = Arc::new(Mutex::new(Instant::now()));
    let handle = app.clone();
    let job_id = id.to_string();
    let progress = Arc::new(move |p: f64, bytes: u64| {
        update(&handle, &job_id, |e| {
            if e.job.accepts_progress(p) {
                e.job.progress = p.clamp(0.0, 1.0);
                e.bytes = bytes;
            }
        });
        let mut last = last_emit.lock().unwrap_or_else(|e| e.into_inner());
        if last.elapsed().as_millis() >= 400 {
            *last = Instant::now();
            emit(&handle);
        }
    });
    let downloader = VideoDownloader::new(cancel).with_refresher(url_refresher(
        app,
        id,
        kind,
        target,
        progressive.is_some(),
    ));
    let result = match &progressive {
        Some(url) => downloader.download_file(url, &output, progress).await,
        None => downloader.download_hls(&hls, &output, progress).await,
    };
    match result {
        // 39차(play B-PLAY04): HLS 는 받기 전에 확장자를 `.ts` 로 정하지만, `#EXT-X-MAP` init 을 잇는 fMP4 목록이면 실제
        // 내용은 MP4 다 — 받은 뒤 첫 바이트로 확장자를 바로잡고, 바뀐 경로를 완료 상태·다운로드 이력에 남긴다.
        Ok(_) if progressive.is_none() => Ok(settle_download_extension(&output)),
        Ok(_) => Ok(output),
        Err(e) => {
            let _ = std::fs::remove_file(&output);
            let resumable = cview_player::download::has_resumable_part(&output);
            if resumable {
                update(app, id, |e| e.partial = Some(output.clone()));
            }
            Err((e, resumable))
        }
    }
}

#[tauri::command]
pub async fn download_cancel(
    app: AppHandle,
    downloads: State<'_, Downloads>,
    id: String,
) -> CmdResult<DownloadsDto> {
    if let Some(e) = downloads.lock().iter().find(|e| e.job.id == id) {
        e.cancel.store(true, Ordering::Relaxed);
    }
    emit(&app);
    Ok(snapshot(&downloads))
}

/// 끝난 작업과 기록에서 지운다(`ids` 가 없으면 끝난 것 전부). 다 받은 파일은 지우지 않고, 실패한 작업이 남긴 이어받기용
/// 부분 파일만 함께 지운다 — 기록이 없으면 화면에서 보이지도 지울 수도 없는 큰 파일로 남는다.
#[tauri::command]
pub async fn download_clear(
    app: AppHandle,
    downloads: State<'_, Downloads>,
    ids: Option<Vec<String>>,
) -> CmdResult<DownloadsDto> {
    let set: Option<HashSet<String>> = ids.map(|v| v.into_iter().collect());
    let wanted = |id: &str| set.as_ref().is_none_or(|s| s.contains(id));
    let mut partials = Vec::new();
    downloads.lock().retain_mut(|e| {
        let keep = e.job.is_active() || !wanted(&e.job.id);
        if !keep {
            partials.extend(e.partial.take());
        }
        keep
    });
    for output in partials {
        discard_partial(&output);
    }
    let history_ids: HashSet<String> = downloads
        .history
        .entries()
        .into_iter()
        .map(|h| h.id)
        .filter(|id| wanted(id))
        .collect();
    downloads.history.remove(&history_ids);
    emit(&app);
    Ok(snapshot(&downloads))
}

/// 받은 파일의 확장자를 첫 바이트(녹화와 같은 [`super::recording::sniff_extension`])에 맞춘다. 바꿀 이름은 처음부터
/// [`create_unique_file`] 로 빈 파일을 예약한 뒤 그 위로 옮긴다 — 겹치면 ` (2)` …. 예전 빠른 경로(녹화의
/// `fix_recording_extension`)는 대상이 없는지 본 뒤 옮겨, 그 사이 다른 저장이 같은 이름을 만들면 덮어썼다(PR #217 검토).
/// 판별할 수 없거나 확장자가 이미 맞거나 옮기지 못하면 원래 경로.
pub(crate) fn settle_download_extension(path: &std::path::Path) -> PathBuf {
    let mut head = [0u8; 12];
    let n = std::fs::File::open(path)
        .and_then(|mut f| std::io::Read::read(&mut f, &mut head))
        .unwrap_or(0);
    let Some(ext) = super::recording::sniff_extension(&head[..n]) else {
        return path.to_path_buf();
    };
    if path.extension().and_then(|e| e.to_str()) == Some(ext) {
        return path.to_path_buf();
    }
    let (Some(dir), Some(stem)) = (path.parent(), path.file_stem().and_then(|s| s.to_str())) else {
        return path.to_path_buf();
    };
    let Ok((target, reserved)) = create_unique_file(dir, &format!("{stem}.{ext}")) else {
        return path.to_path_buf();
    };
    drop(reserved);
    // 예약한 빈 파일 위로 옮긴다(같은 폴더라 원자적이다).
    if std::fs::rename(path, &target).is_ok() {
        target
    } else {
        let _ = std::fs::remove_file(&target);
        path.to_path_buf()
    }
}

/// 받은 파일 이름 — 이름 부분만 정리·길이 제한하고 확장자는 그 뒤에 붙인다. 확장자까지 붙인 이름을
/// 120자로 자르면 긴 제목에서 `.mp4`·`.ts` 가 잘려 나가 재생기로 열 수 없는 파일이 됐다.
pub(crate) fn download_file_name(
    channel: Option<&str>,
    title: &str,
    target: &str,
    ext: &str,
) -> String {
    let stem = match channel {
        Some(c) => format!("{c}_{title}_{target}"),
        None => format!("{title}_{target}"),
    };
    format!("{}.{ext}", sanitize_file_name(&stem))
}

/// 앱을 끝낼 때 — 진행 중인 받기를 모두 취소하고 정리가 끝날 때까지(`limit` 안에서) 기다린다.
/// 취소된 작업은 `.part` 와 미리 예약한 빈 최종 파일을 스스로 지운다. 예전엔 ⌘Q 로 끝내면 받던 작업이
/// 그대로 끊겨 0바이트 최종 파일과 수백 MB `.part` 가 남고, 다시 받으면 ` (2)` 가 붙었다.
pub async fn cancel_all_for_exit<R: tauri::Runtime>(
    app: &AppHandle<R>,
    limit: std::time::Duration,
) {
    let Some(d) = app.try_state::<Downloads>() else {
        return;
    };
    let active = |d: &Downloads| {
        let list = d.lock();
        for e in list.iter().filter(|e| e.job.is_active()) {
            e.cancel.store(true, Ordering::Relaxed);
        }
        list.iter().filter(|e| e.job.is_active()).count()
    };
    let started = Instant::now();
    while active(&d) > 0 && started.elapsed() < limit {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// 진행 중 작업 수(메뉴 막대 배지 등).
pub fn active_count(app: &AppHandle) -> usize {
    app.try_state::<Downloads>()
        .map(|d| d.lock().iter().filter(|e| e.job.is_active()).count())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 19세 클립 받기 — 로그인하지 않았으면 인증 요청 없이 까닭을 알리고, 로그인했거나 19세가 아니면 인증 경로를 시도한다.
    #[test]
    fn clip_download_block_needs_login_only_for_adult_clips() {
        assert_eq!(
            clip_download_block(true, false),
            Some(CLIP_DOWNLOAD_NEEDS_LOGIN)
        );
        assert_eq!(clip_download_block(true, true), None);
        assert_eq!(clip_download_block(false, false), None);
        assert_eq!(clip_download_block(false, true), None);
    }

    /// 자리는 [`MAX_CONCURRENT_DOWNLOADS`] 개 — 그 다음 작업은 앞 작업이 끝날 때까지 기다리고, 기다리는 중 취소하면 곧바로 끝난다.
    #[tokio::test]
    async fn downloads_wait_for_a_slot_and_cancel_while_queued() {
        let slots = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_DOWNLOADS));
        let idle = AtomicBool::new(false);
        let mut held = Vec::new();
        for _ in 0..MAX_CONCURRENT_DOWNLOADS {
            held.push(wait_for_slot(slots.clone(), &idle).await.expect("자리"));
        }
        let waiting = tokio::time::timeout(
            std::time::Duration::from_millis(300),
            wait_for_slot(slots.clone(), &idle),
        )
        .await;
        assert!(waiting.is_err(), "자리가 없는데 바로 시작했다");
        let cancel = Arc::new(AtomicBool::new(false));
        let queued = {
            let slots = slots.clone();
            let cancel = cancel.clone();
            tokio::spawn(async move { wait_for_slot(slots, &cancel).await.is_some() })
        };
        cancel.store(true, Ordering::Relaxed);
        let started = tokio::time::timeout(std::time::Duration::from_secs(2), queued)
            .await
            .expect("대기 중 취소가 끝나지 않았다")
            .unwrap();
        assert!(!started, "취소한 대기 작업이 자리를 얻었다");
        held.pop();
        assert!(wait_for_slot(slots.clone(), &idle).await.is_some());
    }

    /// 40차(play P03 · 감사 0343-P01·0805-P03): 주소 조회(준비 중)를 기다리는 동안 취소하면 곧바로 취소로 끝난다 — 예전엔
    /// 조회가 끝날 때까지 받기 자리를 붙들었다. 취소가 없으면 결과를 그대로 돌려준다.
    #[tokio::test]
    async fn pass40_p03_cancel_while_resolving_ends_promptly() {
        let cancel = Arc::new(AtomicBool::new(false));
        let pending = {
            let cancel = cancel.clone();
            tokio::spawn(
                async move { until_cancelled(std::future::pending::<u8>(), &cancel).await },
            )
        };
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        cancel.store(true, Ordering::Relaxed);
        let out = tokio::time::timeout(std::time::Duration::from_secs(2), pending)
            .await
            .expect("조회 중 취소가 끝나지 않았다")
            .unwrap();
        assert_eq!(out, None);
        let idle = AtomicBool::new(false);
        assert_eq!(until_cancelled(async { 7 }, &idle).await, Some(7));
    }

    /// 강제 종료로 남은 예약(빈 최종 파일 + 부분 파일)은 같은 이름으로 다시 잡아 잇는다. 지금 받는 중인 이름, 다 받은 파일,
    /// 부분 파일이 없는 빈 파일은 건드리지 않고 다음 번호로 간다.
    #[test]
    fn reserve_output_reuses_only_abandoned_reservations() {
        let dir = std::env::temp_dir().join(format!("cview-reserve-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = reserve_output(&dir, "a.mp4").unwrap();
        assert_eq!(first.0, dir.join("a.mp4"));
        std::fs::write(cview_player::download::part_path(&first.0), b"1234").unwrap();
        // 받는 중인 이름은 부분 파일이 있어도 다른 작업이 쓰지 않는다.
        let second = reserve_output(&dir, "a.mp4").unwrap();
        assert_eq!(second.0, dir.join("a (2).mp4"));
        // 정리 없이 끝났다(강제 종료) — 다시 받으면 같은 이름이고 부분 파일도 그대로다.
        drop(first);
        let again = reserve_output(&dir, "a.mp4").unwrap();
        assert_eq!(again.0, dir.join("a.mp4"));
        assert!(cview_player::download::part_path(&again.0).is_file());
        // 다 받은 파일과 까닭을 모르는 빈 파일은 덮어쓰지 않는다.
        std::fs::write(dir.join("b.mp4"), b"done").unwrap();
        std::fs::write(dir.join("b (2).mp4"), b"").unwrap();
        let other = reserve_output(&dir, "b.mp4").unwrap();
        assert_eq!(other.0, dir.join("b (3).mp4"));
        drop((second, again, other));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// [D1] 이어받을 부분 파일이 남은 실패는 그 안내를 붙인다.
    #[test]
    fn failure_reason_mentions_resume_only_when_a_part_remains() {
        let e = DownloadError::Network("끊김".into());
        assert!(failure_reason(&e, true).ends_with(RESUME_HINT));
        assert_eq!(failure_reason(&e, false), e.to_string());
    }

    #[test]
    fn long_titles_keep_the_extension_and_target() {
        let title = "가".repeat(200);
        let name = download_file_name(Some("채널"), &title, "12345", "mp4");
        assert!(name.ends_with(".mp4"), "{name}");
        assert_eq!(name.chars().count(), 120 + ".mp4".len());
        let short = download_file_name(None, "a/b: 제목.", "7", "ts");
        assert_eq!(short, "a_b_ 제목._7.ts");
    }

    /// 39차(play B-PLAY04): HLS 로 받은 파일은 `.ts` 로 예약되지만 내용이 fMP4(`ftyp`·`moof` 로 시작)면 `.mp4` 로 바뀐다.
    /// 같은 이름이 이미 있으면 덮지 않고 ` (2)` 를 붙인다. MPEG-TS(0x47)면 그대로 둔다.
    #[test]
    fn pass39_play04_hls_download_extension_follows_the_content() {
        let dir = tempfile::tempdir().unwrap();
        let fmp4 = [
            0, 0, 0, 0x18, b'f', b't', b'y', b'p', b'i', b's', b'o', b'm',
        ];
        let a = dir.path().join("a_1.ts");
        std::fs::write(&a, fmp4).unwrap();
        let got = settle_download_extension(&a);
        assert_eq!(
            got,
            dir.path().join("a_1.mp4"),
            "fMP4 를 .ts 이름으로 남겼다"
        );
        assert!(got.exists() && !a.exists());
        assert_eq!(std::fs::read(&got).unwrap(), fmp4);

        // 같은 이름의 .mp4 가 이미 있으면 덮지 않는다.
        let b = dir.path().join("a_1.ts");
        std::fs::write(&b, fmp4).unwrap();
        let got = settle_download_extension(&b);
        assert_eq!(got, dir.path().join("a_1 (2).mp4"));
        assert_eq!(std::fs::read(dir.path().join("a_1.mp4")).unwrap(), fmp4);

        // MPEG-TS 는 그대로.
        let ts = dir.path().join("t_2.ts");
        std::fs::write(&ts, [0x47, 0x40, 0x00, 0x10]).unwrap();
        assert_eq!(settle_download_extension(&ts), ts);
    }
}
