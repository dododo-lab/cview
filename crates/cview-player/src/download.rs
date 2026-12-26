//! VOD·클립 다운로더 — 원본 `VideoDownloader`(HLS 재생목록 파싱·AES-128 세그먼트 복호화·직접 다운로드·부분 파일).
//!
//! 단일 MP4 주소가 있으면 그대로 받아 쓰고, 없으면 HLS 미디어 재생목록의 세그먼트를 차례로 받아 한 파일로
//! 잇는다(`#EXT-X-MAP` init 은 바뀔 때만 한 번, AES-128 은 복호화). 받는 동안은 `<이름>.part` 에 쓰고
//! 끝나면 이름을 바꾼다.
//!
//! 이어받기([D1]): 받은 위치를 `.part` 옆 작은 상태 파일(`<이름>.part.resume`)에 남긴다. 네트워크 오류·만료 토큰처럼
//! 다시 받으면 될 실패면 `.part`·상태 파일을 남겨, 같은 영상을 다시 받을 때 그 위치부터 잇는다(HLS 는 조각 번호, MP4 는
//! `Range`). 취소·내용 오류(빈 본문·어긋난 구간·복호화 실패)면 지운다. 받는 중에는
//! - 네트워크 오류·408·429·5xx 는 긴 지수 백오프(1초부터 2배, 한 번 최대 30초, 진척 없이 기다린 합 5분까지)로 다시 시도한다.
//!   네트워크 복구 신호([`crate::net_recovery`])가 오면 남은 대기를 건너뛰고 실패 수를 비우며 연결 풀을 새로 만든다.
//! - 401·403·410 이면 서명 토큰이 만료된 것으로 보고 주소를 새로 받아([`UrlRefresher`]) 재생목록을 다시 읽는다.
//! - 파일 쓰기는 `tokio::fs` 로 한다(작업자 스레드를 디스크 쓰기로 막지 않게 — [D3]).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use url::Url;

use crate::manifest::byte_span::HlsByteSpan;
use crate::manifest::parser::{ByteRange, EncryptionMethod, HlsManifestParser, Segment};
use crate::policy::constants::proxy_defaults;
use crate::recording::aes128_cbc_decrypt;

/// 다운로드 실패.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DownloadError {
    #[error("취소했습니다")]
    Cancelled,
    #[error("재생 가능한 세그먼트를 찾지 못했습니다")]
    NoSegments,
    #[error("세그먼트 복호화에 실패했습니다")]
    DecryptFailed,
    #[error("파일 저장에 실패했습니다: {0}")]
    WriteFailed(String),
    #[error("서버 응답 오류 ({0})")]
    BadResponse(u16),
    #[error("네트워크 오류: {0}")]
    Network(String),
    /// 받은 영상 바이트가 없다(빈 응답·모두 빈틈인 목록) — 빈 파일을 '완료'로 남기지 않는다(39차 B-PLAY03).
    #[error("받은 영상이 비어 있습니다")]
    Empty,
    /// 주소를 새로 받았더니 조각 목록이 달라졌다 — 받은 부분에 이어 쓸 수 없다.
    #[error("받는 중에 영상의 조각 목록이 바뀌었습니다 — 다시 받아 주세요")]
    PlaylistChanged,
}

/// 요청 실패 — 주소(서명이 붙은 쿼리)는 뺀다. reqwest 오류 글에는 전체 주소가 들어 있어 재시도 로그·실패 이력에 서명이 남았다.
fn network_error(e: reqwest::Error) -> DownloadError {
    DownloadError::Network(e.without_url().to_string())
}

/// 진행 콜백 — (0~1 진행률, 지금까지 쓴 바이트).
pub type ProgressFn = Arc<dyn Fn(f64, u64) + Send + Sync>;

/// 다운로드 주소를 새로 받는 함수 — 서명 토큰이 만료되면(401·403·410) 부른다. `None` 이면 새 주소가 없다.
pub type UrlRefresher =
    Arc<dyn Fn() -> futures_util::future::BoxFuture<'static, Option<Url>> + Send + Sync>;

/// 받는 중 파일 이름(`a.mp4` → `a.mp4.part`).
pub fn part_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".part");
    PathBuf::from(s)
}

/// 이어받기 상태 파일 이름(`a.mp4` → `a.mp4.part.resume`).
pub fn resume_state_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".part.resume");
    PathBuf::from(s)
}

/// `output` 을 다시 받으면 이어받을 부분 파일이 남아 있는가(화면 안내용).
pub fn has_resumable_part(output: &Path) -> bool {
    resume_state_path(output).is_file() && part_path(output).is_file()
}

/// `output` 의 이어받기용 부분 파일과 상태 파일을 지운다(기록을 지웠거나 다른 이름으로 다시 받을 때).
pub fn discard_part(output: &Path) {
    let _ = std::fs::remove_file(part_path(output));
    let _ = std::fs::remove_file(resume_state_path(output));
}

/// 재시도 백오프 — 네트워크 오류·408·429·5xx 에.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    /// 첫 대기(이후 2배씩).
    pub base: Duration,
    /// 한 번 기다리는 상한.
    pub max: Duration,
    /// 진척 없이 기다린 시간의 합 상한 — 넘기면 실패로 끝낸다(남은 `.part` 는 다음 받기가 잇는다).
    pub total: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            base: Duration::from_secs(1),
            max: Duration::from_secs(30),
            total: Duration::from_secs(300),
        }
    }
}

/// 진척 없이 이어진 실패의 백오프 상태. 진척(바이트·조각)이 있으면 [`Self::reset`].
struct Backoff {
    policy: RetryPolicy,
    attempt: u32,
    waited: Duration,
    recovery: tokio::sync::watch::Receiver<u64>,
}

impl Backoff {
    fn new(policy: RetryPolicy) -> Self {
        Self {
            policy,
            attempt: 0,
            waited: Duration::ZERO,
            recovery: crate::net_recovery::subscribe(),
        }
    }

    fn reset(&mut self) {
        self.attempt = 0;
        self.waited = Duration::ZERO;
    }

    /// 다음 대기 — 2^시도 × 기본(상한 `max`, 남은 합까지). 합 상한을 다 썼으면 `None`.
    fn next_delay(&self) -> Option<Duration> {
        let left = self.policy.total.checked_sub(self.waited)?;
        if left.is_zero() {
            return None;
        }
        let factor = 1u32.checked_shl(self.attempt.min(16)).unwrap_or(u32::MAX);
        let delay = self
            .policy
            .base
            .saturating_mul(factor)
            .min(self.policy.max)
            .min(left);
        Some(delay)
    }
}

/// 다시 받으면 될 실패인가 — `.part` 를 남겨 다음 받기가 잇는다. 내용 오류·취소는 지운다.
fn keeps_partial(error: &DownloadError) -> bool {
    match error {
        DownloadError::Network(_) => true,
        DownloadError::BadResponse(s) => matches!(*s, 401 | 403 | 408 | 410 | 429 | 500..=599),
        _ => false,
    }
}

/// 백오프로 다시 시도할 상태 — 408·429·5xx.
fn retryable_status(status: u16) -> bool {
    matches!(status, 408 | 429 | 500..=599)
}

/// 서명 토큰 만료로 보이는 상태 — 주소를 새로 받는다.
fn expired_status(status: u16) -> bool {
    matches!(status, 401 | 403 | 410)
}

/// 최종 이름 바꾸기를 다시 시도하기 전 대기(합 약 3초).
const RENAME_RETRY_DELAYS: [Duration; 5] = [
    Duration::from_millis(100),
    Duration::from_millis(200),
    Duration::from_millis(400),
    Duration::from_millis(800),
    Duration::from_millis(1600),
];

/// 주소를 새로 받는 횟수 상한(진척 없이).
const MAX_REFRESHES: u32 = 3;

/// 쿼리(서명)를 뺀 자원 식별 — 토큰을 새로 받아도 같은 자원이면 같다.
fn url_identity(url: &Url) -> String {
    format!(
        "{}://{}{}",
        url.scheme(),
        url.host_str().unwrap_or(""),
        url.path()
    )
}

/// FNV-1a 64비트 — 이어받기 지문(Rust 버전이 바뀌어도 같은 값).
fn fnv1a(h: u64, bytes: &[u8]) -> u64 {
    bytes.iter().fold(h, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// 조각 목록의 지문 — 조각 수·주소(쿼리 제외)·구간·빈틈·init·암호화. 같으면 `.part` 의 조각 경계가 그대로 맞는다.
/// 쓴 init 의 정체 — (쿼리를 뺀 주소, 바이트 범위). 같은 init 을 다시 쓰지 않으려고 기억한다.
type InitIdentity = (String, Option<ByteRange>);

pub(crate) fn hls_fingerprint(segments: &[Segment]) -> String {
    let mut h = fnv1a(
        0xcbf2_9ce4_8422_2325,
        &(segments.len() as u64).to_le_bytes(),
    );
    let range = |h: u64, r: Option<ByteRange>| match r {
        Some(r) => fnv1a(
            fnv1a(h, &r.length.to_le_bytes()),
            &r.offset.unwrap_or(-1).to_le_bytes(),
        ),
        None => fnv1a(h, b"-"),
    };
    for seg in segments {
        h = fnv1a(h, url_identity(&seg.uri).as_bytes());
        h = range(h, seg.byte_range);
        h = fnv1a(
            h,
            &[
                u8::from(seg.is_gap),
                u8::from(seg.encryption_info.is_some()),
            ],
        );
        h = match &seg.init_segment {
            Some(init) => range(
                fnv1a(h, url_identity(&init.uri).as_bytes()),
                init.byte_range,
            ),
            None => fnv1a(h, b"|"),
        };
    }
    format!("{h:016x}")
}

/// `.part` 옆 이어받기 상태.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct ResumeState {
    version: u32,
    /// `file`(MP4) · `hls`.
    kind: String,
    /// MP4 는 주소 식별(쿼리 제외), HLS 는 [`hls_fingerprint`].
    fingerprint: String,
    /// `.part` 에서 믿을 수 있는 바이트 수 — 이보다 길면 잘라 낸다.
    bytes: u64,
    /// HLS: 다음에 받을 조각 번호.
    #[serde(default)]
    next_index: usize,
    /// HLS: 비어 있지 않은 미디어 조각을 하나라도 썼는가.
    #[serde(default)]
    media: bool,
    /// MP4: 전체 길이(알면).
    #[serde(default)]
    total: Option<u64>,
}

impl ResumeState {
    const VERSION: u32 = 1;

    fn fresh(kind: &str, fingerprint: &str) -> Self {
        Self {
            version: Self::VERSION,
            kind: kind.into(),
            fingerprint: fingerprint.into(),
            bytes: 0,
            next_index: 0,
            media: false,
            total: None,
        }
    }
}

/// 받는 중 파일(`.part`)과 이어받기 상태.
struct PartFile {
    file: tokio::fs::File,
    part: PathBuf,
    state_path: PathBuf,
    state: ResumeState,
    /// 이어받아 시작했는가.
    resumed: bool,
    /// 상태 파일을 쓰지 못해 이미 알렸는가(조각마다 되풀이해 적지 않게).
    state_warned: bool,
}

impl PartFile {
    /// 같은 종류·지문의 상태 파일이 있고 `.part` 가 그만큼 있으면 그 위치부터 잇는다. 아니면 새로 만든다.
    async fn open(output: &Path, kind: &str, fingerprint: &str) -> Result<Self, DownloadError> {
        let wf = |e: std::io::Error| DownloadError::WriteFailed(e.to_string());
        if let Some(dir) = output.parent().filter(|d| !d.as_os_str().is_empty()) {
            tokio::fs::create_dir_all(dir).await.map_err(wf)?;
        }
        let part = part_path(output);
        let state_path = resume_state_path(output);
        let saved = tokio::fs::read(&state_path)
            .await
            .ok()
            .and_then(|b| serde_json::from_slice::<ResumeState>(&b).ok())
            .filter(|s| {
                s.version == ResumeState::VERSION && s.kind == kind && s.fingerprint == fingerprint
            });
        let part_len = tokio::fs::metadata(&part).await.map(|m| m.len()).ok();
        if let (Some(state), Some(len)) = (saved, part_len)
            && state.bytes > 0
            && len >= state.bytes
        {
            let mut file = tokio::fs::OpenOptions::new()
                .write(true)
                .open(&part)
                .await
                .map_err(wf)?;
            // 마지막 기록 뒤에 반쯤 쓴 바이트는 잘라 낸다 — 조각 경계가 어긋나지 않게.
            file.set_len(state.bytes).await.map_err(wf)?;
            file.seek(std::io::SeekFrom::Start(state.bytes))
                .await
                .map_err(wf)?;
            tracing::info!("다운로드: 이어받기 — {} bytes 부터", state.bytes);
            return Ok(Self {
                file,
                part,
                state_path,
                state,
                resumed: true,
                state_warned: false,
            });
        }
        let file = tokio::fs::File::create(&part).await.map_err(wf)?;
        let _ = tokio::fs::remove_file(&state_path).await;
        Ok(Self {
            file,
            part,
            state_path,
            state: ResumeState::fresh(kind, fingerprint),
            resumed: false,
            state_warned: false,
        })
    }

    fn bytes(&self) -> u64 {
        self.state.bytes
    }

    async fn write(&mut self, data: &[u8]) -> Result<(), DownloadError> {
        self.file
            .write_all(data)
            .await
            .map_err(|e| DownloadError::WriteFailed(e.to_string()))?;
        self.state.bytes += data.len() as u64;
        Ok(())
    }

    /// 지금까지 쓴 것을 운영체제에 넘기고 상태 파일을 쓴다. 영상 바이트를 못 쓰면 실패지만, 상태 파일만 못 쓴 것은 알리기만
    /// 한다 — 이어받기용 기록일 뿐이라 다음 기록에서 다시 쓴다. 예전엔 백신·색인기가 상태 파일을 잠깐 잡아도 받기가
    /// 실패하고 받던 파일까지 지워졌다.
    async fn checkpoint(&mut self) -> Result<(), DownloadError> {
        self.file
            .flush()
            .await
            .map_err(|e| DownloadError::WriteFailed(e.to_string()))?;
        if let Err(e) = self.save_state().await
            && !self.state_warned
        {
            self.state_warned = true;
            tracing::warn!("다운로드: 이어받기 상태를 적지 못했습니다(받기는 계속합니다) — {e}");
        }
        Ok(())
    }

    /// 상태 파일을 쓴다(임시 파일 → 이름 바꾸기).
    async fn save_state(&self) -> std::io::Result<()> {
        let json = serde_json::to_vec(&self.state)?;
        let mut tmp = self.state_path.as_os_str().to_owned();
        tmp.push(".tmp");
        let tmp = PathBuf::from(tmp);
        let saved = match tokio::fs::write(&tmp, json).await {
            Ok(()) => tokio::fs::rename(&tmp, &self.state_path).await,
            Err(e) => Err(e),
        };
        if saved.is_err() {
            let _ = tokio::fs::remove_file(&tmp).await;
        }
        saved
    }

    /// 처음부터 다시(서버가 Range 를 무시했거나 다른 구간을 줬다).
    async fn restart(&mut self) -> Result<(), DownloadError> {
        let wf = |e: std::io::Error| DownloadError::WriteFailed(e.to_string());
        self.file.flush().await.map_err(wf)?;
        self.file.set_len(0).await.map_err(wf)?;
        self.file
            .seek(std::io::SeekFrom::Start(0))
            .await
            .map_err(wf)?;
        let (kind, fingerprint) = (self.state.kind.clone(), self.state.fingerprint.clone());
        self.state = ResumeState::fresh(&kind, &fingerprint);
        let _ = tokio::fs::remove_file(&self.state_path).await;
        Ok(())
    }

    /// 끝 — 최종 이름으로 바꾸고 상태 파일을 지운다.
    ///
    /// 이름을 바꾸지 못하면(Windows 에서 백신·색인기가 예약한 최종 파일을 잠깐 잡음) 짧게 다시 시도하고, 그래도 안 되면 받은
    /// 파일을 남긴다 — 다음 받기가 끝 위치부터 이어 곧바로 마친다. 예전엔 한 번 실패하면 다 받은 파일을 지웠다.
    async fn complete(mut self, output: &Path) -> Result<(), DownloadError> {
        if let Err(e) = self.checkpoint().await {
            self.keep_saved().await;
            return Err(e);
        }
        self.file.sync_all().await.ok();
        let Self {
            file,
            part,
            state_path,
            ..
        } = self;
        drop(file);
        let mut delays = RENAME_RETRY_DELAYS.iter();
        loop {
            let Err(e) = tokio::fs::rename(&part, output).await else {
                break;
            };
            let Some(delay) = delays.next() else {
                tracing::warn!(
                    "다운로드: 최종 이름으로 바꾸지 못했습니다(받은 파일은 남깁니다) — {e}"
                );
                return Err(DownloadError::WriteFailed(e.to_string()));
            };
            tokio::time::sleep(*delay).await;
        }
        let _ = tokio::fs::remove_file(&state_path).await;
        Ok(())
    }

    /// 쓰기에 실패했다(디스크 가득 등) — 지금 위치는 믿을 수 없어 새로 적지 않고, 마지막으로 적어 둔 위치가 있으면 그대로
    /// 남긴다(다음 받기가 그 뒤를 잘라 내고 잇는다). 없으면 지운다. 예전엔 90% 에서 디스크가 차도 받은 것을 모두 지웠다.
    async fn keep_saved(self) {
        let resumable = tokio::fs::try_exists(&self.state_path)
            .await
            .unwrap_or(false);
        if !resumable {
            self.discard().await;
        }
    }

    /// 이어받기용으로 남긴다 — 지금 위치를 상태 파일에 적는다. 적지 못해도 앞 기록이 남아 있으면 그 위치부터 이을 수 있어
    /// 남긴다. 쓸 바이트가 없거나 기록이 하나도 없으면 지운다.
    async fn keep(mut self) {
        if self.state.bytes > 0 {
            let _ = self.checkpoint().await;
            if tokio::fs::try_exists(&self.state_path)
                .await
                .unwrap_or(false)
            {
                tracing::info!(
                    "다운로드: 실패 — 다음에 이어받도록 {} bytes 를 남깁니다",
                    self.state.bytes
                );
                return;
            }
        }
        self.discard().await;
    }

    async fn discard(self) {
        drop(self.file);
        let _ = tokio::fs::remove_file(&self.part).await;
        let _ = tokio::fs::remove_file(&self.state_path).await;
    }
}

/// MP4 이어받기 응답 머리 `Content-Range: bytes S-E/T` → (S, T). T 를 모르면 `None`.
fn content_range_start(header: &str) -> Option<(u64, Option<u64>)> {
    let (span, total) = header.trim().strip_prefix("bytes ")?.split_once('/')?;
    let start = span.split_once('-')?.0.trim().parse().ok()?;
    Some((start, total.trim().parse().ok()))
}

/// IV 가 없으면 미디어 시퀀스 번호를 16바이트 빅엔디언으로 쓴다(HLS 규칙).
pub fn sequence_iv(sequence: i64) -> [u8; 16] {
    let mut iv = [0u8; 16];
    iv[8..].copy_from_slice(&(sequence as u64).to_be_bytes());
    iv
}

/// 바이트 범위를 `Range` 헤더 값으로. offset 이 없으면 같은 URI 의 직전 끝에서 잇는다.
pub fn range_header(range: &ByteRange, previous_end: Option<i64>) -> (String, i64) {
    let start = range.offset.or(previous_end).unwrap_or(0);
    let end = start + range.length.max(1) - 1;
    (format!("bytes={start}-{end}"), end + 1)
}

/// 하위 주소에 쿼리가 없고 같은 호스트면 부모 재생목록의 쿼리(서명)를 물려준다. 순수 함수.
pub fn inherit_query(child: &Url, parent: &Url) -> Url {
    if child.query().is_some() || parent.query().is_none() || child.host_str() != parent.host_str()
    {
        return child.clone();
    }
    let mut out = child.clone();
    out.set_query(parent.query());
    out
}

pub struct VideoDownloader {
    /// (만든 때의 복구 세대, 클라이언트) — 네트워크 복구 신호가 오면 옛 회선의 연결 풀을 버리고 새로 만든다.
    client: Mutex<(u64, reqwest::Client)>,
    cancel: Arc<AtomicBool>,
    refresher: Option<UrlRefresher>,
    retry: RetryPolicy,
}

impl VideoDownloader {
    pub fn new(cancel: Arc<AtomicBool>) -> Self {
        Self {
            client: Mutex::new((crate::net_recovery::generation(), Self::build_client())),
            cancel,
            refresher: None,
            retry: RetryPolicy::default(),
        }
    }

    /// 서명 토큰이 만료되면(401·403·410) 새 주소를 받는 함수.
    pub fn with_refresher(mut self, refresher: UrlRefresher) -> Self {
        self.refresher = Some(refresher);
        self
    }

    /// 백오프(테스트는 짧게).
    pub fn with_retry_policy(mut self, retry: RetryPolicy) -> Self {
        self.retry = retry;
        self
    }

    fn build_client() -> reqwest::Client {
        // 자동 압축 해제를 끈다 — 워크스페이스 reqwest 의 압축 기능이 켜져도 조각은 바이트 그대로 받는다.
        reqwest::Client::builder()
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")
            .connect_timeout(Duration::from_secs(15))
            // 무진행 감지 — 응답 머리·본문이 이만큼 한 바이트도 오지 않으면 실패(조각은 재시도). 전체 시간 제한은 두지 않는다:
            // 예전엔 조각마다 30초 전체 제한이라 느린 회선에서 큰 조각은 받는 중에 끊겨 세 번 다 실패했다.
            // 취소·정체 감시(`next_chunk`·`until_ready`, 30초)보다 짧아 먼저 걸리고, 그쪽은 취소를 보는 뒷받침으로 남는다.
            .read_timeout(Self::READ_TIMEOUT)
            // 닫히지 않은 채 응답만 끊긴 HTTP/2 연결을 재시도가 계속 다시 쓰지 않게 — 프록시와 같은 값.
            .http2_keep_alive_interval(Duration::from_secs_f64(proxy_defaults::HTTP2_PING_INTERVAL))
            .http2_keep_alive_timeout(Duration::from_secs_f64(proxy_defaults::HTTP2_PING_TIMEOUT))
            .build()
            .unwrap_or_default()
    }

    /// 지금 클라이언트 — 복구 신호 뒤 처음 부르면 새로 만든다([D4]).
    fn client(&self) -> reqwest::Client {
        let now = crate::net_recovery::generation();
        let mut slot = self.client.lock().unwrap_or_else(|e| e.into_inner());
        if slot.0 != now {
            tracing::info!("다운로드: 네트워크 복구 — 연결 풀을 새로 만듭니다");
            *slot = (now, Self::build_client());
        }
        slot.1.clone()
    }

    fn check_cancel(&self) -> Result<(), DownloadError> {
        if self.cancel.load(Ordering::Relaxed) {
            Err(DownloadError::Cancelled)
        } else {
            Ok(())
        }
    }

    /// 백오프만큼 기다린다(취소를 보며, 복구 신호면 바로 깬다). 합 상한을 다 썼으면 `error` 로 끝낸다.
    async fn wait_retry(
        &self,
        backoff: &mut Backoff,
        error: DownloadError,
    ) -> Result<(), DownloadError> {
        self.check_cancel()?;
        let Some(delay) = backoff.next_delay() else {
            tracing::warn!("다운로드: 다시 시도를 그만둡니다 — {error}");
            return Err(error);
        };
        tracing::info!(
            "다운로드: {error} — {:.1}초 뒤 다시 시도({}번째)",
            delay.as_secs_f64(),
            backoff.attempt + 1
        );
        let mut left = delay;
        while !left.is_zero() {
            self.check_cancel()?;
            let step = left.min(Self::CANCEL_POLL);
            if crate::net_recovery::sleep_or_recovered(step, &mut backoff.recovery).await {
                tracing::info!("다운로드: 네트워크 복구 — 기다리지 않고 다시 시도합니다");
                backoff.reset();
                return Ok(());
            }
            left -= step;
        }
        backoff.attempt = backoff.attempt.saturating_add(1);
        backoff.waited += delay;
        Ok(())
    }

    /// 새 다운로드 주소 — 받는 함수가 없거나 실패하면 `None`. 기다리는 동안에도 취소를 본다(시간 제한은 받는 함수의 요청이
    /// 가진다) — 예전엔 조회가 끝날 때까지(최대 30초쯤) 취소가 듣지 않았다.
    async fn refreshed_url(&self) -> Result<Option<Url>, DownloadError> {
        let Some(refresher) = self.refresher.as_ref() else {
            return Ok(None);
        };
        let mut pending = refresher();
        let url = loop {
            self.check_cancel()?;
            if let Ok(url) = tokio::time::timeout(Self::CANCEL_POLL, &mut pending).await {
                break url;
            }
        };
        if url.is_some() {
            tracing::info!("다운로드: 서명이 만료되어 주소를 새로 받았습니다");
        }
        Ok(url)
    }

    /// 본문 다음 조각 — 기다리는 동안에도 취소를 보고, 오래 멈추면 실패로 끝낸다. 예전엔 조각이 올 때만 취소를 봐서,
    /// 연결이 본문 도중 멈추면(네트워크 전환) 취소가 듣지 않고 '받는 중'으로 남았고 같은 영상을 다시 받을 수도 없었다.
    async fn next_chunk<S, T>(&self, stream: &mut S) -> Result<Option<T>, DownloadError>
    where
        S: futures_util::Stream<Item = T> + Unpin,
    {
        let mut idle = Duration::ZERO;
        loop {
            self.check_cancel()?;
            match tokio::time::timeout(Self::CANCEL_POLL, stream.next()).await {
                Ok(item) => return Ok(item),
                Err(_) => {
                    idle += Self::CANCEL_POLL;
                    if idle >= Self::STALL_LIMIT {
                        return Err(DownloadError::Network(
                            "응답이 멈췄습니다(네트워크를 확인해 주세요)".into(),
                        ));
                    }
                }
            }
        }
    }

    /// 응답 머리를 기다리는 동안에도 취소·멈춤을 본다 — 예전엔 `send()` 에 시간 제한이 없어, 요청 직후 네트워크가 바뀌면
    /// 본문을 받기 전이라 취소가 듣지 않고 '받는 중'(다시 받으면 '이미 받는 중')으로 남았다.
    async fn until_ready<F: std::future::Future>(
        &self,
        fut: F,
    ) -> Result<F::Output, DownloadError> {
        tokio::pin!(fut);
        let mut idle = Duration::ZERO;
        loop {
            self.check_cancel()?;
            match tokio::time::timeout(Self::CANCEL_POLL, &mut fut).await {
                Ok(v) => return Ok(v),
                Err(_) => {
                    idle += Self::CANCEL_POLL;
                    if idle >= Self::STALL_LIMIT {
                        return Err(DownloadError::Network(
                            "응답이 멈췄습니다(네트워크를 확인해 주세요)".into(),
                        ));
                    }
                }
            }
        }
    }

    const CANCEL_POLL: Duration = Duration::from_millis(250);
    const STALL_LIMIT: Duration = Duration::from_secs(30);
    /// 조각·파일 본문의 무진행 제한(클라이언트 `read_timeout`).
    const READ_TIMEOUT: Duration = Duration::from_secs(20);
    /// MP4 를 받는 동안 상태 파일을 적는 간격(바이트) — 앱이 갑자기 끝나도 대부분을 잇는다.
    const FILE_CHECKPOINT_BYTES: u64 = 8 * 1024 * 1024;

    /// 단일 파일(MP4)을 받는다. 크기를 알면 진행률을 낸다. 남은 `.part` 가 있으면 `Range` 로 잇는다(서버가 206 을
    /// 주지 않으면 처음부터). 받는 도중 끊기면 받은 곳부터 다시 요청한다.
    pub async fn download_file(
        &self,
        url: &Url,
        output: &Path,
        progress: ProgressFn,
    ) -> Result<u64, DownloadError> {
        let fingerprint = url_identity(url);
        self.run_part(output, "file", &fingerprint, async |part: &mut PartFile| {
            let mut url = url.clone();
            let mut backoff = Backoff::new(self.retry);
            let mut refreshes = 0u32;
            // 가장 멀리 받은 곳 — 이보다 더 받아야 진척이다. 예전엔 조각이 오기만 하면 재시도 상한을 비워, 서버가 Range 를
            // 무시하고 늘 같은 곳에서 끊으면 0부터 다시 받기를 끝없이 되풀이했다.
            // 파일이 바뀌어 처음부터 받을 때도 낮추지 않는다 — 서버 둘이 번갈아 다른 파일을 줘도 상한에서 끝나게.
            let mut furthest = part.bytes();
            loop {
                self.check_cancel()?;
                let offset = part.bytes();
                let mut req = self.client().get(url.clone());
                if offset > 0 {
                    req = req.header(reqwest::header::RANGE, format!("bytes={offset}-"));
                }
                let resp = match self.until_ready(req.send()).await {
                    Ok(Ok(r)) => r,
                    Ok(Err(e)) => {
                        self.wait_retry(&mut backoff, network_error(e)).await?;
                        continue;
                    }
                    Err(DownloadError::Cancelled) => return Err(DownloadError::Cancelled),
                    Err(e) => {
                        self.wait_retry(&mut backoff, e).await?;
                        continue;
                    }
                };
                let status = resp.status().as_u16();
                if expired_status(status) && refreshes < MAX_REFRESHES {
                    refreshes += 1;
                    match self.refreshed_url().await? {
                        Some(next) => {
                            // 새 주소가 다른 파일(화질·재인코딩)이면 앞부분에 이어 붙이지 않는다 — 두 파일이 섞인 영상이 된다.
                            // 호스트만 다른 것은 같은 파일의 다른 서버로 보고, 길이는 아래 206 응답에서 다시 맞춰 본다.
                            if next.path() != url.path() {
                                tracing::info!(
                                    "다운로드: 새로 받은 주소가 다른 파일이라 처음부터 받습니다"
                                );
                                part.restart().await?;
                            }
                            part.state.fingerprint = url_identity(&next);
                            url = next;
                            continue;
                        }
                        None => return Err(DownloadError::BadResponse(status)),
                    }
                }
                if status == 416 && offset > 0 {
                    // 이미 끝까지 받았거나(길이가 같다) 서버의 파일이 바뀌었다 — 길이가 같으면 끝, 아니면 처음부터.
                    if part.state.total == Some(offset) {
                        return Ok(offset);
                    }
                    part.restart().await?;
                    continue;
                }
                if retryable_status(status) {
                    self.wait_retry(&mut backoff, DownloadError::BadResponse(status))
                        .await?;
                    continue;
                }
                if !(200..300).contains(&status) {
                    return Err(DownloadError::BadResponse(status));
                }
                let content_range = resp
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                if offset > 0 {
                    match (
                        status,
                        content_range.as_deref().and_then(content_range_start),
                    ) {
                        // 전체 길이가 앞서 받던 것과 다르다 — 서버의 파일이 바뀌었다. 잇지 않고 처음부터.
                        (206, Some((_, Some(total))))
                            if part.state.total.is_some_and(|known| known != total) =>
                        {
                            tracing::warn!(
                                "다운로드: 파일 길이가 앞서 받던 것과 달라 처음부터 받습니다"
                            );
                            part.restart().await?;
                            continue;
                        }
                        // 요청한 곳부터 왔다 — 잇는다.
                        (206, Some((start, total))) if start == offset => {
                            part.state.total = total.or(part.state.total);
                        }
                        // 206 인데 다른 곳부터 — 그 응답은 버리고 처음부터 다시 요청한다.
                        (206, _) => {
                            tracing::warn!(
                                "다운로드: 이어받기 응답의 구간이 맞지 않아 처음부터 받습니다"
                            );
                            part.restart().await?;
                            continue;
                        }
                        // 서버가 Range 를 무시했다(200 전체) — 처음부터 쓴다.
                        _ => {
                            tracing::info!(
                                "다운로드: 서버가 이어받기를 지원하지 않아 처음부터 받습니다"
                            );
                            part.restart().await?;
                            part.state.total = resp.content_length();
                        }
                    }
                } else {
                    // 범위를 묻지 않은 GET 에 온 206 은 처음부터 끝까지일 때만 받는다(40차 T-P08) — 예전엔 일부만 온 206 도 완성 파일로 확정했다.
                    if status == 206
                        && !content_range.as_deref().is_some_and(content_range_is_whole)
                    {
                        return Err(DownloadError::BadResponse(206));
                    }
                    part.state.total = resp.content_length();
                }
                let total = part.state.total.unwrap_or(0);
                let mut since_checkpoint = 0u64;
                let mut stream = Box::pin(resp.bytes_stream());
                let mut broken: Option<DownloadError> = None;
                loop {
                    let chunk = match self.next_chunk(&mut stream).await {
                        Ok(Some(Ok(c))) => c,
                        Ok(Some(Err(e))) => {
                            broken = Some(network_error(e));
                            break;
                        }
                        Ok(None) => break,
                        Err(DownloadError::Cancelled) => return Err(DownloadError::Cancelled),
                        Err(e) => {
                            broken = Some(e);
                            break;
                        }
                    };
                    // 다운로드는 프록시를 거치지 않는다 — 앱 트래픽 계측에 따로 센다.
                    cview_core::utils::traffic::add_received(chunk.len());
                    part.write(&chunk).await?;
                    if part.bytes() > furthest {
                        furthest = part.bytes();
                        backoff.reset();
                        refreshes = 0;
                    }
                    since_checkpoint += chunk.len() as u64;
                    if since_checkpoint >= Self::FILE_CHECKPOINT_BYTES {
                        since_checkpoint = 0;
                        part.checkpoint().await?;
                    }
                    let written = part.bytes();
                    // [39차 B-PLAY06] 길이를 모르면 진행률 없이(0) 받은 바이트만 알린다 — 예전엔 콜백을 아예 부르지 않아
                    // 받는 내내 '0% · 0 B' 로 보였다. 화면은 진행률 0 · 바이트 > 0 을 '길이 모름'으로 그린다.
                    progress(
                        if total > 0 {
                            written as f64 / total as f64
                        } else {
                            0.0
                        },
                        written,
                    );
                }
                // 길이를 아는데 모자라게 끝났으면 끊긴 것이다 — 받은 곳부터 다시.
                let short = total > 0 && part.bytes() < total;
                if let Some(e) = broken.or_else(|| {
                    short.then(|| DownloadError::Network("응답이 중간에 끊겼습니다".into()))
                }) {
                    self.wait_retry(&mut backoff, e).await?;
                    continue;
                }
                // [39차 B-PLAY03] 본문이 비었으면(200 + 길이 0) 완료가 아니다 — 예전엔 0바이트 파일을 완료 이력으로 남겼다.
                if part.bytes() == 0 {
                    return Err(DownloadError::Empty);
                }
                return Ok(part.bytes());
            }
        })
        .await
    }

    /// HLS 재생목록(마스터면 가장 높은 화질)을 받아 세그먼트를 이어 쓴다. 남은 `.part` 가 같은 목록이면 그 조각부터 잇는다.
    pub async fn download_hls(
        &self,
        playlist: &Url,
        output: &Path,
        progress: ProgressFn,
    ) -> Result<u64, DownloadError> {
        let mut segments = self.media_segments(playlist).await?;
        if segments.is_empty() {
            return Err(DownloadError::NoSegments);
        }
        let fingerprint = hls_fingerprint(&segments);
        self.run_part(output, "hls", &fingerprint, async |part: &mut PartFile| {
            let n = segments.len();
            let mut spans = HlsByteSpan::resolve(&segments, |u| u.as_str().to_string());
            let mut keys: HashMap<Url, Vec<u8>> = HashMap::new();
            let start = part.state.next_index.min(n);
            // 이어받으면 앞 조각들이 마지막으로 쓴 init 을 되살린다 — 루프가 쓰는 규칙과 같다(주소는 쿼리를 빼고 본다).
            let mut last_init: Option<InitIdentity> = segments[..start]
                .iter()
                .filter(|s| !s.is_gap)
                .filter_map(|s| s.init_segment.as_ref())
                .next_back()
                .map(|init| {
                    (
                        url_identity(&init.uri),
                        HlsByteSpan::of_init(init).byte_range(),
                    )
                });
            if part.resumed && start > 0 {
                progress(start as f64 / n as f64, part.bytes());
            }
            let mut refreshes = 0u32;
            let mut i = start;
            while i < n {
                self.check_cancel()?;
                let seg = &segments[i];
                let span = spans[i];
                if seg.is_gap {
                    i += 1;
                    continue;
                }
                let result = self
                    .write_hls_segment(part, seg, span, &mut keys, &mut last_init)
                    .await;
                match result {
                    Ok(()) => {
                        refreshes = 0;
                        i += 1;
                        part.state.next_index = i;
                        part.checkpoint().await?;
                        progress(i as f64 / n as f64, part.bytes());
                    }
                    // 서명 만료 — 주소·재생목록을 새로 받아 같은 조각부터. 목록이 바뀌었으면(조각 경계가 다르다) 실패.
                    Err(DownloadError::BadResponse(s))
                        if expired_status(s) && refreshes < MAX_REFRESHES =>
                    {
                        refreshes += 1;
                        let source = self
                            .refreshed_url()
                            .await?
                            .unwrap_or_else(|| playlist.clone());
                        // 새 목록을 잠깐 못 읽은 것(오류 화면·404)으로 받은 조각을 버리지 않는다 — 처음의 만료 오류로 끝내
                        // 다음 받기가 잇게 한다.
                        let fresh = match self.media_segments(&source).await {
                            Ok(fresh) => fresh,
                            Err(e) if e == DownloadError::Cancelled || keeps_partial(&e) => {
                                return Err(e);
                            }
                            Err(e) => {
                                tracing::warn!("다운로드: 재생목록을 새로 읽지 못했습니다 — {e}");
                                return Err(DownloadError::BadResponse(s));
                            }
                        };
                        if hls_fingerprint(&fresh) != fingerprint {
                            tracing::warn!(
                                "다운로드: 새로 받은 재생목록의 조각이 달라 이어 쓸 수 없습니다"
                            );
                            return Err(DownloadError::PlaylistChanged);
                        }
                        // 앞 조각에서 쓴 init 은 같은 init(쿼리만 다르다)이라 다시 쓰지 않는다.
                        segments = fresh;
                        spans = HlsByteSpan::resolve(&segments, |u| u.as_str().to_string());
                        keys.clear();
                    }
                    Err(e) => return Err(e),
                }
            }
            if !part.state.media {
                return Err(DownloadError::Empty);
            }
            Ok(part.bytes())
        })
        .await
    }

    /// 조각 하나(필요하면 앞에 init)를 받아 쓴다.
    async fn write_hls_segment(
        &self,
        part: &mut PartFile,
        seg: &Segment,
        span: HlsByteSpan,
        keys: &mut HashMap<Url, Vec<u8>>,
        last_init: &mut Option<InitIdentity>,
    ) -> Result<(), DownloadError> {
        // init 과 조각을 모두 받은 뒤에 쓴다 — 조각을 받다 실패하면 `.part` 는 앞 조각 경계에 그대로 있어, 이어받기가
        // 같은 init 을 두 번 쓰거나 반쪽 조각 뒤에 잇지 않는다.
        let mut init_data: Option<(Vec<u8>, InitIdentity)> = None;
        if let Some(init) = &seg.init_segment {
            let init_span = HlsByteSpan::of_init(init);
            if init_span == HlsByteSpan::Invalid {
                return Err(DownloadError::BadResponse(416));
            }
            let init_key = (url_identity(&init.uri), init_span.byte_range());
            if last_init.as_ref() != Some(&init_key) {
                init_data = Some((self.fetch(&init.uri, init_span).await?, init_key));
            }
        }
        if span == HlsByteSpan::Invalid {
            return Err(DownloadError::BadResponse(416));
        }
        let mut data = self.fetch(&seg.uri, span).await?;
        if let Some(enc) = &seg.encryption_info {
            if enc.method != EncryptionMethod::Aes128 {
                return Err(DownloadError::DecryptFailed);
            }
            let key = match keys.get(&enc.uri) {
                Some(k) => k.clone(),
                None => {
                    let k = self.fetch(&enc.uri, HlsByteSpan::Whole).await?;
                    keys.insert(enc.uri.clone(), k.clone());
                    k
                }
            };
            let iv = enc.iv.unwrap_or_else(|| sequence_iv(seg.id));
            data =
                aes128_cbc_decrypt(&data, &key, &iv).map_err(|_| DownloadError::DecryptFailed)?;
        }
        if let Some((bytes, key)) = init_data {
            part.write(&bytes).await?;
            *last_init = Some(key);
        }
        part.write(&data).await?;
        part.state.media |= !data.is_empty();
        Ok(())
    }

    /// `.part` 를 열어(이어받기) `body` 를 돌린다. 성공하면 최종 이름으로 바꾸고, 다시 받으면 될 실패면 `.part`·상태를
    /// 남기고, 쓰기 실패면 마지막으로 적어 둔 위치까지 남기며, 취소·내용 오류면 지운다.
    async fn run_part(
        &self,
        output: &Path,
        kind: &str,
        fingerprint: &str,
        body: impl AsyncFnOnce(&mut PartFile) -> Result<u64, DownloadError>,
    ) -> Result<u64, DownloadError> {
        let mut part = PartFile::open(output, kind, fingerprint).await?;
        // 마지막 조각을 받은 뒤 들어온 취소도 듣는다(40차 T-P07) — 예전엔 조각 사이에서만 봐, 끝 조각 직후 취소가 완료로 확정됐다.
        let result = body(&mut part)
            .await
            .and_then(|n| self.check_cancel().map(|()| n));
        match result {
            Ok(n) => part.complete(output).await.map(|()| n),
            Err(e) => {
                if matches!(e, DownloadError::WriteFailed(_)) {
                    part.keep_saved().await;
                } else if keeps_partial(&e) {
                    part.keep().await;
                } else {
                    part.discard().await;
                }
                Err(e)
            }
        }
    }

    /// 조각 하나를 받는다. 네트워크 오류·408·429·5xx 는 백오프로 다시, 그 밖의 4xx 는 곧바로 `BadResponse`
    /// (401·403·410 은 부르는 쪽이 주소를 새로 받는다).
    async fn fetch(&self, url: &Url, span: HlsByteSpan) -> Result<Vec<u8>, DownloadError> {
        if span == HlsByteSpan::Invalid {
            return Err(DownloadError::BadResponse(416));
        }
        let mut backoff = Backoff::new(self.retry);
        loop {
            self.check_cancel()?;
            // 조각당 전체 시간 제한은 두지 않는다 — 무진행은 클라이언트 `read_timeout`(20초)이, 응답 머리 대기는
            // `until_ready`(30초)가 끊는다.
            let mut req = self.client().get(url.clone());
            if let Some(h) = span.range_header() {
                req = req.header("Range", h);
            }
            // 응답 머리·본문을 기다리는 동안에도 취소를 본다 — 예전엔 시도 사이에만 봐서, 조각 하나가 느리면 '취소'가
            // 최대 30초 듣지 않았고 종료(⌘Q, 3초 대기) 때는 빈 파일과 `.part` 가 남았다(MP4 경로는 이미 이렇게 막음).
            let resp = match self.until_ready(req.send()).await {
                Ok(Ok(resp)) => resp,
                Ok(Err(e)) => {
                    self.wait_retry(&mut backoff, network_error(e)).await?;
                    continue;
                }
                Err(DownloadError::Cancelled) => return Err(DownloadError::Cancelled),
                Err(e) => {
                    self.wait_retry(&mut backoff, e).await?;
                    continue;
                }
            };
            let status = resp.status().as_u16();
            if !(200..300).contains(&status) {
                if retryable_status(status) {
                    self.wait_retry(&mut backoff, DownloadError::BadResponse(status))
                        .await?;
                    continue;
                }
                return Err(DownloadError::BadResponse(status));
            }
            let content_range = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            // 본문은 조각(chunk)마다 정체를 본다 — 예전엔 `until_ready(resp.bytes())` 로 본문 전체에 30초를 걸어
            // 진행 중인 큰 조각도 끊었다.
            // [39차 A-PLAY03] Range 를 무시한 200 이면 구간 끝까지만 읽고 응답을 놓는다 — 예전엔 64MiB 자원의
            // 1MiB 구간도 본문 전체를 받아 모은 뒤 잘랐다. 206·구간 없는 요청은 끝까지 읽는다(길이 검사는 그대로).
            let stop_at = if status == 200 {
                span.byte_range()
                    .and_then(|r| r.offset.map(|o| (o + r.length) as u64))
            } else {
                None
            };
            let body = match self.read_body(resp, stop_at).await {
                Ok(Ok(b)) => b,
                Ok(Err(e)) => {
                    self.wait_retry(&mut backoff, network_error(e)).await?;
                    continue;
                }
                Err(DownloadError::Cancelled) => return Err(DownloadError::Cancelled),
                Err(e) => {
                    self.wait_retry(&mut backoff, e).await?;
                    continue;
                }
            };
            // [35차] 본문 전체가 곧 그 구간이면(조각 전체·206 구간 — 거의 늘) 받은 `Vec` 을 그대로 넘긴다.
            // 예전엔 조각마다 본문 전체를 한 번 더 할당·복사했다. 200 에서 일부를 잘라야 할 때만 복사한다.
            let kept = HlsByteSpan::recordable_body(
                Some(&body),
                status,
                span.byte_range(),
                content_range.as_deref(),
            )
            .map(|slice| (slice.len() != body.len()).then(|| slice.to_vec()));
            return match kept {
                Some(None) => Ok(body),
                Some(Some(part)) => Ok(part),
                // 구간이 어긋난 206·빈 본문 — 다시 받아도 같다.
                None => Err(DownloadError::BadResponse(status)),
            };
        }
    }

    /// 본문 전체를 모은다 — 조각마다 취소·정체를 보고(`next_chunk`), 받은 바이트를 앱 트래픽 계측에 센다.
    /// 바깥 `Err` 는 취소·정체, 안쪽 `Err` 는 네트워크 오류(둘 다 취소가 아니면 재시도).
    /// `stop_at` 이 있으면 그 바이트 수를 채우는 대로 멈추고 나머지 본문은 받지 않는다(Range 를 무시한 200).
    async fn read_body(
        &self,
        resp: reqwest::Response,
        stop_at: Option<u64>,
    ) -> Result<Result<Vec<u8>, reqwest::Error>, DownloadError> {
        let limit = stop_at.unwrap_or(u64::MAX);
        let capacity = resp
            .content_length()
            .unwrap_or(0)
            .min(limit)
            .min(64 * 1024 * 1024) as usize;
        let mut data = Vec::with_capacity(capacity);
        let mut stream = Box::pin(resp.bytes_stream());
        while let Some(chunk) = self.next_chunk(&mut stream).await? {
            match chunk {
                Ok(c) => {
                    cview_core::utils::traffic::add_received(c.len());
                    data.extend_from_slice(&c);
                    if data.len() as u64 >= limit {
                        break;
                    }
                }
                Err(e) => return Ok(Err(e)),
            }
        }
        Ok(Ok(data))
    }

    async fn media_segments(&self, playlist: &Url) -> Result<Vec<Segment>, DownloadError> {
        let parser = HlsManifestParser::new();
        let mut url = playlist.clone();
        let mut backoff = Backoff::new(self.retry);
        let mut hops = 0;
        let mut refreshed = false;
        while hops < 4 {
            self.check_cancel()?;
            // 재생목록 요청에도 시간 제한 — 멈추면 취소도 듣지 않았다.
            let sent = self
                .until_ready(
                    self.client()
                        .get(url.clone())
                        .timeout(Duration::from_secs(30))
                        .send(),
                )
                .await;
            let resp = match sent {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    self.wait_retry(&mut backoff, network_error(e)).await?;
                    continue;
                }
                Err(DownloadError::Cancelled) => return Err(DownloadError::Cancelled),
                Err(e) => {
                    self.wait_retry(&mut backoff, e).await?;
                    continue;
                }
            };
            let status = resp.status().as_u16();
            if retryable_status(status) {
                self.wait_retry(&mut backoff, DownloadError::BadResponse(status))
                    .await?;
                continue;
            }
            // 시작 주소의 서명이 만료됐으면 한 번 새로 받아 처음부터.
            if expired_status(status) && !refreshed {
                refreshed = true;
                if let Some(next) = self.refreshed_url().await? {
                    url = next;
                    hops = 0;
                    continue;
                }
            }
            if !(200..300).contains(&status) {
                return Err(DownloadError::BadResponse(status));
            }
            let final_url = resp.url().clone();
            let text = match self.until_ready(resp.text()).await {
                Ok(Ok(t)) => t,
                Ok(Err(e)) => {
                    self.wait_retry(&mut backoff, network_error(e)).await?;
                    continue;
                }
                Err(e) => return Err(e),
            };
            cview_core::utils::traffic::add_received(text.len());
            if text.contains("#EXT-X-STREAM-INF") {
                let master = parser
                    .parse_master_playlist(&text, &final_url)
                    .map_err(|_| DownloadError::NoSegments)?;
                url = inherit_query(
                    &master
                        .variants
                        .first()
                        .ok_or(DownloadError::NoSegments)?
                        .uri,
                    &final_url,
                );
                hops += 1;
                continue;
            }
            let mut segments = parser
                .parse_media_playlist(&text, &final_url)
                .map(|m| m.segments)
                .map_err(|_| DownloadError::NoSegments)?;
            for seg in &mut segments {
                seg.uri = inherit_query(&seg.uri, &final_url);
                if let Some(init) = seg.init_segment.as_mut() {
                    init.uri = inherit_query(&init.uri, &final_url);
                }
            }
            return Ok(segments);
        }
        Err(DownloadError::NoSegments)
    }
}

/// `Content-Range: bytes 0-(n-1)/n` — 자원 전체를 담은 범위 응답인가.
fn content_range_is_whole(header: &str) -> bool {
    let Some((span, total)) = header
        .trim()
        .strip_prefix("bytes ")
        .and_then(|r| r.split_once('/'))
    else {
        return false;
    };
    let Some((first, last)) = span.split_once('-') else {
        return false;
    };
    match (
        first.trim().parse::<u64>(),
        last.trim().parse::<u64>(),
        total.trim().parse::<u64>(),
    ) {
        (Ok(0), Ok(last), Ok(total)) => last.checked_add(1) == Some(total),
        _ => false,
    }
}

#[cfg(test)]
mod tests;
