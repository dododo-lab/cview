//! 녹화·이퀄라이저 명령 — 원본 HLSJSRecordingWriter / StreamRecordingService / EqualizerPreset (PLY-10, PLY-06).
//!
//! 녹화는 cview-player `StreamRecordingService` 가 재생 목록을 폴링해 조각을 받아 이어 쓴다.

use std::path::PathBuf;

use cview_core::models::equalizer::EqualizerPreset;
use cview_player::recording::StreamRecordingService;
pub use cview_player::recording::sniff_extension;
use serde::Serialize;
use tauri::State;

use super::content::{app_save_dir, sanitize_file_name};
use super::{CmdResult, CommandError};
use crate::state::AppServices;

/// 녹화 상태.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingStatusDto {
    pub recording: bool,
    pub path: Option<String>,
    pub bytes: i64,
    /// 시작 시각(유닉스 밀리초).
    pub started_at: Option<i64>,
    /// 쓰기 오류(디스크 가득 등)로 녹화가 멈췄으면 그 이유.
    pub error: Option<String>,
    /// 방송이 끝나(`ENDLIST`) 남은 조각을 다 쓰고 스스로 마쳤다 — 오류가 아니다(39차 B-PLAY05).
    pub ended: bool,
    /// [D2] 빈틈 수 — 받지 못하고 건너뛴 구간(이어진 누락은 하나로). 예전엔 빈틈이 생겨도 알리지 않았다.
    pub gaps: u32,
    /// [D2] 빈틈으로 빠진 시간(초).
    pub gap_seconds: f64,
}

fn status(r: &StreamRecordingService) -> RecordingStatusDto {
    let (gaps, gap_seconds) = r.gap_stats();
    RecordingStatusDto {
        gaps,
        gap_seconds,
        recording: r.is_recording(),
        path: r.output_path().map(|p| p.to_string_lossy().into_owned()),
        bytes: r.bytes_written(),
        started_at: r.recording_start_date().map(|d| d.timestamp_millis()),
        error: r.failure_reason(),
        ended: r.has_ended(),
    }
}

/// 녹화 파일 이름 — `채널_20261019_1903.ts`.
pub fn recording_file_name(channel: &str, now: chrono::DateTime<chrono::Local>) -> String {
    format!(
        "{}_{}.ts",
        sanitize_file_name(channel),
        now.format("%Y%m%d_%H%M%S")
    )
}

/// 지금 단독 재생 중인 방송 녹화 시작 — 원본 스트림의 조각을 받아 이어 쓴다(MPEG-TS/fMP4 그대로).
/// WKWebView 에는 `video.captureStream` 이 없어 페이지 쪽 MediaRecorder 는 쓸 수 없다.
#[tauri::command]
pub async fn player_record_start(
    app: tauri::AppHandle,
    window: tauri::Window,
    services: State<'_, AppServices>,
) -> CmdResult<RecordingStatusDto> {
    let (channel, url, name) =
        recording_source(&services, window.label(), crate::windows::player_target).await?;
    let dir = app_save_dir(&app, "recording");
    let path = unique_recording_path(&dir.join(recording_file_name(&name, chrono::Local::now())));
    let refresher = channel
        .clone()
        .map(|channel_id| url_refresher(&services, channel_id, true));
    services
        .recorder
        .start_recording_with_refresher(&url, &path, refresher)
        .map_err(|e| CommandError(e.to_string()))?;
    drop(channel);
    Ok(status(&services.recorder))
}

/// 녹화할 방송 — 재생 채널 잠금을 쥔 채 요청 창의 소유권과 재생 주소·이름을 함께 읽는다. 잠금은 돌려주어 부르는 쪽이 녹화기
/// 등록까지 쥔다.
///
/// [39차 B-PLAY01] 재생 전환(`player_start`·`stop_player_for_request`)도 같은 잠금 아래에서 재생 대상 창·채널·재생 주소를 바꾸고
/// 녹화를 끝낸다. 예전엔 주소·이름을 복제한 뒤 따로 채널을 읽어, 그 사이 방송이 바뀌면 앞 방송(A)의 주소·이름에 새 방송(B)의
/// 주소 갱신을 묶은 녹화가 전환의 녹화 정리 뒤에 시작됐다. 소유권 검사도 잠금을 얻은 뒤에 한다(PR #217 리뷰) — 잠금을 기다리는
/// 사이 다른 창의 `player_start` 가 재생 대상·주소를 바꾸면, 앞 창의 요청이 새 창의 방송을 녹화했다.
/// `target` 은 지금 재생 대상 창 라벨(`windows::player_target` — 시험은 자기 값을 넘긴다).
pub(crate) async fn recording_source<'a>(
    services: &'a AppServices,
    window_label: &str,
    target: impl Fn() -> String,
) -> CmdResult<(
    tokio::sync::MutexGuard<'a, Option<String>>,
    url::Url,
    String,
)> {
    let channel = services.player_channel.lock().await;
    // 재생을 다른 창(플레이어 창)에 넘겨준 창에서 누르면 그 창의 방송을 녹화했다 — 지금 재생 대상 창에서만 받는다.
    if window_label != target() {
        return Err(CommandError(
            "이 창의 방송은 지금 재생 중이 아닙니다 — 재생 중인 창에서 녹화해 주세요".into(),
        ));
    }
    let (url, name, encrypted) = services
        .playing_stream
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .ok_or_else(|| CommandError("녹화할 방송이 없습니다".into()))?;
    // 인증 키가 필요한 암호화 방송은 녹화기가 키를 받지 못해(로그인 쿠키 없음) 모든 조각을 건너뛰고 빈 파일로 끝났다 —
    // '녹화 중'으로 보이다가 '녹화된 내용이 없습니다'만 남지 않게 시작 전에 알린다.
    if encrypted {
        return Err(CommandError(
            "이 방송은 암호화되어 있어 녹화할 수 없습니다".into(),
        ));
    }
    Ok((channel, url, name))
}

/// 녹화가 재생목록을 잇달아 받지 못할 때 같은 채널의 재생 주소를 새로 받는다 — 몇 시간짜리 녹화는 시작 때 주소의 토큰이
/// 만료돼 방송이 계속되는데도 '재생목록을 받을 수 없어 녹화를 멈췄습니다'로 끝났다. 받은 주소는 재생 중 스트림 주소에도
/// 반영해(재연결의 새로 받기와 같다) 다음 녹화도 낡은 토큰으로 시작하지 않는다. 방송이 끝났으면 `None` — 녹화는 원래대로 멈춘다.
/// `viewer` 가 아니면(라이브 단독 보기) 시청 화면의 스트림 주소는 건드리지 않는다 — 다른 방송일 수 있다.
fn url_refresher(
    services: &AppServices,
    channel_id: String,
    viewer: bool,
) -> cview_player::recording::PlaylistUrlRefresher {
    let api = services.api.clone();
    let playing = viewer.then(|| services.playing_stream.clone());
    std::sync::Arc::new(move || {
        let api = api.clone();
        let playing = playing.clone();
        let channel_id = channel_id.clone();
        Box::pin(async move {
            let info = api.live_detail(&channel_id, true).await.ok()?;
            let url = crate::playback::refreshed_stream_url(&info)?;
            if let Some(playing) = &playing
                && let Some(stream) = playing.lock().unwrap_or_else(|e| e.into_inner()).as_mut()
            {
                stream.0 = url.clone();
            }
            Some(url)
        })
    })
}

/// 같은 이름(`.ts`·`.mp4` 어느 쪽이든)이 있으면 ` (2)` · ` (3)` 을 붙인다 — 녹화 이름은 초 단위라, 같은 초에 멈췄다 다시 시작하면
/// 새 녹화가 앞 파일을 처음부터 덮어썼다(`File::create`). 순수 함수에 가깝다(파일이 있는지만 본다).
pub fn unique_recording_path(p: &std::path::Path) -> PathBuf {
    let taken = |c: &std::path::Path| {
        c.exists() || c.with_extension("mp4").exists() || c.with_extension("ts").exists()
    };
    if !taken(p) {
        return p.to_path_buf();
    }
    let stem = p
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("recording")
        .to_string();
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("ts")
        .to_string();
    (2..1000)
        .map(|i| p.with_file_name(format!("{stem} ({i}).{ext}")))
        .find(|c| !taken(c))
        .unwrap_or_else(|| p.to_path_buf())
}

/// 녹화를 끝내고 내용에 맞게 확장자를 바로잡는다 — 중지 단추뿐 아니라 시청 화면 닫기·다른 방송 열기·
/// 앱 종료(재생 정지)도 이 길로 끝낸다. 예전엔 중지 단추만 확장자를 맞춰, 그 밖의 길로 끝난 치지직
/// LL-HLS(fMP4) 녹화는 `.ts` 로 남아 재생기가 열지 못했다. 녹화 중이 아니면 아무것도 하지 않는다.
/// 쓰기 오류로 멈춘 녹화도 여기서 마무리한다(오류를 거두고, 거기까지 쓴 파일의 확장자를 맞춘다).
pub(crate) fn finish_recording(services: &AppServices) -> RecordingStatusDto {
    finish(&services.recorder, services)
}

fn finish(recorder: &StreamRecordingService, services: &AppServices) -> RecordingStatusDto {
    let before = status(recorder);
    if !before.recording && before.error.is_none() && !before.ended {
        return RecordingStatusDto {
            path: None,
            ..before
        };
    }
    recorder.stop_recording();
    let path = before
        .path
        .as_deref()
        .and_then(|p| finalize_recording_file(&PathBuf::from(p)))
        .map(|p| p.to_string_lossy().into_owned());
    if let (Some(server), Some(path)) = (&services.server_data, &path) {
        server.queue_media("recording", std::path::Path::new(path));
    }
    RecordingStatusDto {
        recording: false,
        path,
        ..before
    }
}

/// 끝난 녹화 파일 마무리 — 아무것도 쓰지 못한(0바이트) 파일은 지우고 `None`, 아니면 확장자를 맞춘 경로.
/// 예전엔 화면은 '녹화된 내용이 없습니다'라고 하면서 빈 `.ts` 파일이 녹화 폴더에 쌓였다.
///
/// 첫 조각을 쓰며 확장자가 바뀌는 순간에 멈추면 `p` 는 이미 없는 옛 이름이다 — 바뀐 이름(`.mp4`)으로 마무리한다.
fn finalize_recording_file(p: &std::path::Path) -> Option<PathBuf> {
    let renamed = p.with_extension("mp4");
    let p = if !p.exists() && renamed.exists() {
        renamed.as_path()
    } else {
        p
    };
    if std::fs::metadata(p).is_ok_and(|m| m.len() == 0) {
        let _ = std::fs::remove_file(p);
        return None;
    }
    Some(fix_recording_extension(p))
}

/// 치지직 LL-HLS 는 fMP4 라 .ts 로 두면 재생기가 못 연다 — 내용을 보고 확장자를 맞춘다. 바꾼(또는 그대로인) 경로.
pub fn fix_recording_extension(p: &std::path::Path) -> PathBuf {
    let mut head = [0u8; 12];
    let n = std::fs::File::open(p)
        .and_then(|mut f| std::io::Read::read(&mut f, &mut head))
        .unwrap_or(0);
    if let Some(ext) = sniff_extension(&head[..n])
        && p.extension().and_then(|e| e.to_str()) != Some(ext)
    {
        let renamed = p.with_extension(ext);
        // 그 이름이 이미 있으면 덮지 않는다(rename 은 말없이 바꿔치기한다) — 앞 녹화가 사라졌다.
        if !renamed.exists() && std::fs::rename(p, &renamed).is_ok() {
            return renamed;
        }
    }
    p.to_path_buf()
}

#[tauri::command]
pub async fn player_record_stop(services: State<'_, AppServices>) -> CmdResult<RecordingStatusDto> {
    Ok(finish_recording(&services))
}

#[tauri::command]
pub async fn player_record_status(
    services: State<'_, AppServices>,
) -> CmdResult<RecordingStatusDto> {
    Ok(status(&services.recorder))
}

// MARK: - 라이브 단독 보기 녹화

/// 라이브 메뉴 단독 보기(멀티라이브 무대 패인)의 녹화 — 시청 화면([`AppServices::recorder`])과 따로 둔다. 시청 화면은 재생을
/// 열고 닫을 때마다 자기 녹화를 끝내므로, 녹화기를 나눠 쓰면 다른 창의 재생이 이 녹화를 끊는다.
#[derive(Default)]
pub struct LiveRecording {
    recorder: StreamRecordingService,
    /// 녹화 중인(또는 마지막으로 녹화한) 채널 — (채널 ID, 채널 이름).
    channel: std::sync::Mutex<Option<(String, String)>>,
    /// 시작·중지 직렬화 — 방송 상세를 기다리는 시작 뒤에 온 중지가 먼저 끝나 녹화가 남지 않게.
    gate: tokio::sync::Mutex<()>,
}

/// 라이브 단독 보기 녹화 상태 — 화면이 다시 떠도(새로 고침) 어느 채널인지 알 수 있게 채널을 함께 준다.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRecordingDto {
    #[serde(flatten)]
    pub status: RecordingStatusDto,
    pub channel_id: Option<String>,
    pub channel_name: Option<String>,
}

impl LiveRecording {
    fn dto(&self, status: RecordingStatusDto) -> LiveRecordingDto {
        let channel = self.channel.lock().unwrap_or_else(|e| e.into_inner());
        LiveRecordingDto {
            status,
            channel_id: channel.as_ref().map(|c| c.0.clone()),
            channel_name: channel.as_ref().map(|c| c.1.clone()),
        }
    }
}

/// 시청 화면이나 라이브 단독 보기에서 녹화 중인가 — 업데이트가 녹화를 끊기 전에 묻는다.
pub(crate) fn any_recording(services: &AppServices) -> bool {
    services.recorder.is_recording() || services.live_recording.recorder.is_recording()
}

/// 라이브 단독 보기 녹화를 끝낸다(앱 종료 정리). 녹화 중이 아니면 아무것도 하지 않는다.
pub(crate) fn finish_live_recording(services: &AppServices) -> RecordingStatusDto {
    finish(&services.live_recording.recorder, services)
}

/// 녹화 계획 — 방송 상세에서 받을 주소와 화질 상한. 꺼진 방송·인증 키가 필요한 암호화 방송은 받지 않는다.
fn live_recording_plan(info: &cview_core::models::LiveInfo) -> CmdResult<(url::Url, i64)> {
    if info.status != cview_core::models::LiveStatus::Open {
        return Err(CommandError("방송이 끝나 녹화할 수 없습니다".into()));
    }
    let plan = crate::playback::resolve(info)
        .map_err(|_| CommandError("이 방송의 영상 주소를 찾지 못해 녹화할 수 없습니다".into()))?;
    if plan.requires_authenticated_key {
        return Err(CommandError(
            "이 방송은 암호화되어 있어 녹화할 수 없습니다".into(),
        ));
    }
    let cap = crate::live_connector::policy_height(plan.p2p_general_max_height);
    Ok((plan.stream_url, cap))
}

/// 무대에 올린 세션의 (채널 ID, 이름). 그 세션이 무대에 없으면 오류.
fn stage_channel(
    shell: &crate::multi_live::MultiLiveShell,
    id: uuid::Uuid,
) -> CmdResult<(String, String)> {
    let st = shell.manager.read();
    if st.stage_session_id() != Some(id) {
        return Err(CommandError(
            "지금 보는 방송이 아니어서 녹화하지 않았습니다".into(),
        ));
    }
    let snap = st
        .session(id)
        .ok_or_else(|| CommandError("이미 닫힌 채널입니다".into()))?
        .snapshot();
    let name = if snap.channel_name.trim().is_empty() {
        snap.channel_id.clone()
    } else {
        snap.channel_name
    };
    Ok((snap.channel_id, name))
}

/// 라이브 단독 보기에서 보는 방송 녹화 시작. 화면 재생과 따로 원본 조각을 받으므로 화질 변경·일시정지·되감기·재연결에
/// 끊기지 않는다. 화질은 앱이 이 기기에서 재생할 수 있는 가장 높은 화질이다.
#[tauri::command]
pub async fn live_record_start(
    app: tauri::AppHandle,
    services: State<'_, AppServices>,
    shell: State<'_, crate::multi_live::MultiLiveShell>,
    session_id: String,
) -> CmdResult<LiveRecordingDto> {
    let id = uuid::Uuid::parse_str(&session_id)
        .map_err(|_| CommandError("세션 ID 가 올바르지 않습니다".into()))?;
    let live = &services.live_recording;
    let _gate = live.gate.lock().await;
    if live.recorder.is_recording() {
        return Err(CommandError("이미 녹화 중입니다".into()));
    }
    finish_live_recording(&services); // 오류·방송 종료로 멈춘 앞 녹화를 마무리한다
    let (channel_id, name) = stage_channel(&shell, id)?;
    let info = services
        .api
        .live_detail(&channel_id, true)
        .await
        .map_err(|e| CommandError(e.to_string()))?;
    let (url, cap) = live_recording_plan(&info)?;
    stage_channel(&shell, id)?; // 상세를 기다리는 사이 채널을 옮겼으면 시작하지 않는다
    let dir = app_save_dir(&app, "recording");
    let path = unique_recording_path(&dir.join(recording_file_name(&name, chrono::Local::now())));
    let refresher = url_refresher(&services, channel_id.clone(), false);
    live.recorder
        .start_recording_capped(&url, &path, Some(refresher), cap)
        .map_err(|e| {
            tracing::warn!("녹화를 시작하지 못함: {e}");
            CommandError(
                "녹화 파일을 만들지 못했습니다 — 동영상 폴더에 쓸 수 있는지 확인해 주세요".into(),
            )
        })?;
    *live.channel.lock().unwrap_or_else(|e| e.into_inner()) = Some((channel_id, name));
    Ok(live.dto(status(&live.recorder)))
}

#[tauri::command]
pub async fn live_record_stop(services: State<'_, AppServices>) -> CmdResult<LiveRecordingDto> {
    let live = &services.live_recording;
    let _gate = live.gate.lock().await;
    Ok(live.dto(finish_live_recording(&services)))
}

#[tauri::command]
pub async fn live_record_status(services: State<'_, AppServices>) -> CmdResult<LiveRecordingDto> {
    let live = &services.live_recording;
    Ok(live.dto(status(&live.recorder)))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EqualizerPresetDto {
    pub name: String,
    pub gains: Vec<f32>,
    pub pre_amp: f32,
}

/// 이퀄라이저 프리셋·주파수.
#[tauri::command]
pub async fn equalizer_presets() -> CmdResult<(Vec<f32>, Vec<EqualizerPresetDto>)> {
    Ok((
        EqualizerPreset::FREQUENCIES.to_vec(),
        EqualizerPreset::ALL
            .iter()
            .map(|p| EqualizerPresetDto {
                name: p.name.to_string(),
                gains: p.gains.to_vec(),
                pre_amp: p.pre_amp,
            })
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use async_trait::async_trait;

    use crate::state::AppServices;

    struct EmptyWebView;

    #[async_trait]
    impl cview_auth::WebViewDataStore for EmptyWebView {
        async fn all_cookies(&self) -> Vec<cview_auth::StoredCookie> {
            Vec::new()
        }
        async fn delete_cookie(&self, _: &cview_auth::StoredCookie) {}
        async fn remove_all_website_data(&self) {}
    }

    /// [PR #217 리뷰] 재생 채널 잠금을 기다리는 사이 다른 창이 재생을 가져가면(재생 대상·주소가 바뀜) 앞 창의 녹화 요청은
    /// 거절된다 — 예전엔 소유권을 잠금 전에 봐서, 잠금을 얻은 뒤 새 창의 방송(B)을 녹화했다. 재생 대상 창의 요청은 B 를 받는다.
    #[tokio::test]
    async fn pass39_ownership_is_checked_under_the_player_channel_lock() {
        let dir = tempfile::tempdir().unwrap();
        let services = Arc::new(
            AppServices::initialize(
                dir.path(),
                "app.cview.test.record-owner",
                Arc::new(EmptyWebView),
                crate::state::ShellSinks::noop(),
            )
            .await,
        );
        let target = Arc::new(Mutex::new("main".to_string()));
        let stream = |c: &str| {
            Some((
                url::Url::parse(&format!("http://127.0.0.1:9/{c}.m3u8")).unwrap(),
                c.to_string(),
                false,
            ))
        };
        *services.playing_stream.lock().unwrap() = stream("A");
        // 다른 창의 player_start 가 잠금을 쥔 채 재생을 옮기는 중
        let held = services.player_channel.lock().await;
        let pending = {
            let services = services.clone();
            let target = target.clone();
            tokio::spawn(async move {
                super::recording_source(&services, "main", || target.lock().unwrap().clone())
                    .await
                    .map(|(_, url, name)| (url.to_string(), name))
            })
        };
        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        *target.lock().unwrap() = "player-1".to_string();
        *services.playing_stream.lock().unwrap() = stream("B");
        drop(held);
        let old = pending.await.unwrap();
        assert!(
            old.is_err(),
            "재생을 넘긴 창의 늦은 요청이 새 창의 방송을 녹화했다: {old:?}"
        );
        let now = super::recording_source(&services, "player-1", || target.lock().unwrap().clone())
            .await
            .map(|(_, url, name)| (url.to_string(), name))
            .unwrap();
        assert_eq!(now.1, "B");
    }

    /// 같은 초에 다시 시작해도 앞 녹화(.ts 든 확장자를 바꾼 .mp4 든)를 덮지 않는다.
    #[test]
    fn a_same_second_restart_gets_a_new_file_name() {
        let dir = std::env::temp_dir().join(format!("cview-rec-name-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("채널_20261128_120000.ts");
        assert_eq!(super::unique_recording_path(&p), p);
        std::fs::write(p.with_extension("mp4"), b"x").unwrap();
        let second = super::unique_recording_path(&p);
        assert_eq!(second, dir.join("채널_20261128_120000 (2).ts"));
        std::fs::write(&second, b"y").unwrap();
        assert_eq!(
            super::unique_recording_path(&p),
            dir.join("채널_20261128_120000 (3).ts")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::*;
    use chrono::TimeZone;

    fn live_info(status: &str, playback: &str) -> cview_core::models::LiveInfo {
        serde_json::from_value(serde_json::json!({
            "liveId": 1, "liveTitle": "t", "status": status, "livePlaybackJson": playback
        }))
        .unwrap()
    }

    /// 켜진 일반 방송만 녹화한다 — 꺼진 방송과 인증 키가 필요한 암호화 방송은 파일을 만들기 전에 알린다.
    #[test]
    fn live_recording_accepts_only_open_unencrypted_streams() {
        let plain = r#"{"media":[{"mediaId":"LLHLS","protocol":"HLS","path":"https://cdn.example.com/a.m3u8"}]}"#;
        let (url, _) = live_recording_plan(&live_info("OPEN", plain)).unwrap();
        assert_eq!(url.path(), "/a.m3u8");
        let closed = live_recording_plan(&live_info("CLOSE", plain)).unwrap_err();
        assert!(closed.0.contains("끝나"), "{}", closed.0);
        let locked = r#"{"media":[{"mediaId":"HLS","protocol":"HLS","path":"https://cdn.example.com/a.m3u8","aes":"hls_aes"}]}"#;
        let err = live_recording_plan(&live_info("OPEN", locked)).unwrap_err();
        assert!(err.0.contains("암호화"), "{}", err.0);
    }

    /// 첫 조각을 쓰며 이름이 바뀌는 순간 멈춰도 바뀐 파일을 찾아 마무리한다.
    #[test]
    fn finalize_follows_a_file_renamed_while_stopping() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("녹화.ts");
        let now = dir.path().join("녹화.mp4");
        std::fs::write(&now, b"\0\0\0\x18ftypiso6rest").unwrap();
        assert_eq!(finalize_recording_file(&old), Some(now));
    }

    /// 화면이 채널을 알 수 있게 상태에 채널을 펼쳐 담는다.
    #[test]
    fn live_recording_status_names_its_channel() {
        let live = LiveRecording::default();
        *live.channel.lock().unwrap() = Some(("ch1".into(), "채널".into()));
        let v = serde_json::to_value(live.dto(status(&live.recorder))).unwrap();
        assert_eq!(v["recording"], false);
        assert_eq!(v["channelId"], "ch1");
        assert_eq!(v["channelName"], "채널");
        assert_eq!(v["gapSeconds"], 0.0);
    }

    #[test]
    fn empty_recording_file_is_removed_and_reports_no_path() {
        let dir = tempfile::tempdir().unwrap();
        let empty = dir.path().join("빈 녹화.ts");
        std::fs::write(&empty, b"").unwrap();
        assert_eq!(finalize_recording_file(&empty), None);
        assert!(!empty.exists(), "빈 녹화 파일이 남았다");
        let full = dir.path().join("녹화.ts");
        std::fs::write(&full, [0x47u8; 376]).unwrap();
        assert_eq!(finalize_recording_file(&full), Some(full.clone()));
        assert!(full.exists());
    }

    #[test]
    fn fmp4_recording_gets_mp4_extension_and_ts_stays() {
        let dir = std::env::temp_dir().join(format!("cview-rec-ext-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fmp4 = dir.join("a.ts");
        std::fs::write(&fmp4, b"\0\0\0\x18ftypiso6rest").unwrap();
        let fixed = fix_recording_extension(&fmp4);
        assert_eq!(fixed, dir.join("a.mp4"));
        assert!(fixed.exists() && !fmp4.exists());
        let ts = dir.join("b.ts");
        std::fs::write(&ts, [0x47u8, 0, 0, 0]).unwrap();
        assert_eq!(fix_recording_extension(&ts), ts);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sniffs_container() {
        assert_eq!(sniff_extension(b"\0\0\0\x14ftypisom"), Some("mp4"));
        assert_eq!(sniff_extension(&[0x47, 0, 0, 0]), Some("ts"));
        assert_eq!(sniff_extension(b"abc"), None);
    }

    #[test]
    fn recording_names_are_safe() {
        let t = chrono::Local
            .with_ymd_and_hms(2026, 10, 19, 19, 3, 5)
            .unwrap();
        assert_eq!(recording_file_name("a/b:c", t), "a_b_c_20261019_190305.ts");
    }
}
