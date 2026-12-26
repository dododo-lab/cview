//! `Sources/CViewPlayer/StreamRecordingService.swift` 포팅 — HLS 조각 순차 다운로드 기반 녹화.
//!
//! 엔진 독립적: 재생목록을 주기적으로 폴링해 새 조각을 받아 출력 파일(.ts/fMP4)에 이어 쓴다.
//! AES-128-CBC(PKCS7) 암호 조각을 풀고, 조각 단위로 지수 백오프 재시도한다.
//! 한 폴의 조각 처리(순서 보존·`#EXT-X-MAP`·BYTERANGE)는 [`segments`] 에 있다.
//!
//! Swift actor → `Arc<Inner>` + `Mutex<State>`(await 너머로 잠그지 않는다). 폴링 루프는 tokio 태스크이고
//! `stop_recording` 이 abort 한다(Swift `Task.isCancelled` 대신).
//!
//! - 파일 쓰기는 상태 잠금 밖, 쓰기 전용 blocking 작업에서 한다([D3]) — 예전엔 상태 뮤텍스를 쥔 채 tokio 작업자 스레드에서
//!   `write_all` 해, 느린 디스크(외장·네트워크 드라이브)에 큰 조각을 쓰는 동안 상태 확인(2초마다)과 다른 작업이 함께 멈췄다.
//! - 네트워크 복구 신호([`crate::net_recovery`])가 오면 연결 풀을 새로 만들고, 재시도 대기와 다음 폴 대기를 건너뛰며,
//!   실패 수를 비운다([D4]).
//! - 빈틈(건너뛴 조각·목록 창에서 밀려난 조각·`EXT-X-GAP`)의 수와 누락 시간을 센다([D2], [`StreamRecordingService::gap_stats`]).

mod segments;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use aes::cipher::{BlockDecryptMut, KeyIvInit, block_padding::Pkcs7};
use chrono::{DateTime, Local, Utc};
use cview_core::models::player::PlayerError;
use cview_networking::headers::{CHZZK_REFERER, SAFARI_USER_AGENT};
use tokio::task::JoinHandle;
use url::Url;

use crate::manifest::HlsManifestParser;
use crate::manifest::parser::{EncryptionInfo, EncryptionMethod, Segment, Variant};
use crate::policy::constants::proxy_defaults;

/// 기본 폴링 간격 — 목표 조각 길이를 아직 모르거나 재생목록 받기가 실패하고 있을 때. 실패 상한·주소 새로 받기 주기
/// ([`State::MAX_FAILED_POLLS`]·[`State::REFRESH_EVERY_FAILED_POLLS`])는 이 간격으로 센 시간이다.
const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// 목표 조각 길이로 정한 폴링 간격의 하한·상한.
const MIN_POLL_INTERVAL: Duration = Duration::from_secs(1);
const MAX_POLL_INTERVAL: Duration = Duration::from_secs(6);
/// 목록이 멈췄다고 볼 때까지 기다리는 시간 상한(초).
const MAX_STALE_SECS: f64 = 30.0;
/// 조각·재생목록 본문이 이만큼 한 바이트도 오지 않으면 실패로 본다(무진행 감지). 예전엔 조각마다 전체 30초 제한이라
/// 큰 조각을 느린 회선에서 받으면 진행 중인데도 끊고 처음부터 다시 받았다.
const READ_TIMEOUT: Duration = Duration::from_secs(15);
/// 재생목록 서버에 아예 닿지 못한 채(응답 없음) 녹화를 붙들어 두는 시간 — 공유기를 다시 켜거나 회선이 잠깐 끊긴 동안 녹화를
/// 끝내지 않는다. 서버가 거절한 것(HTTP 오류)·멈춘 목록은 방송 종료일 수 있어 [`State::MAX_FAILED_POLLS`] 로 따로 센다.
const MAX_OFFLINE: Duration = Duration::from_secs(600);
/// 마스터 → variant 를 따라가는 최대 단계(순환 목록 방어).
const MAX_PLAYLIST_HOPS: usize = 4;
/// AES 키 응답의 상한 — 키는 16바이트이고, 나머지는 오류 문구 몫이다.
const MAX_KEY_BYTES: usize = 4 * 1024;

/// 재생 주소를 새로 받는 함수 — 몇 시간짜리 녹화는 시작 때 주소의 토큰이 만료돼 재생목록이 거절된다.
/// `None` 이면 새 주소가 없다(방송 종료·받기 실패).
pub type PlaylistUrlRefresher =
    Arc<dyn Fn() -> futures_util::future::BoxFuture<'static, Option<Url>> + Send + Sync>;

/// 재생목록 받기 실패.
#[derive(Debug)]
pub(crate) struct PlaylistFetchError {
    /// 서버에 닿지 못했다(이름 풀이·연결·응답 대기 실패). 거짓이면 서버가 거절했거나 내용이 잘못됐다.
    pub(crate) unreachable: bool,
    reason: String,
}

impl PlaylistFetchError {
    fn rejected(reason: impl ToString) -> Self {
        Self {
            unreachable: false,
            reason: reason.to_string(),
        }
    }

    /// 응답을 받지 못한 요청 — 리다이렉트 규칙 위반처럼 응답은 온 오류는 거절로 본다. 주소(서명 쿼리)는 뺀다.
    fn from_send(e: reqwest::Error) -> Self {
        Self {
            unreachable: e.is_connect() || e.is_timeout() || e.is_request(),
            reason: e.without_url().to_string(),
        }
    }
}

impl std::fmt::Display for PlaylistFetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.reason)
    }
}

/// 녹화 상태.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum RecordingState {
    #[default]
    Idle,
    Recording,
    Stopping,
    Error(String),
    /// 재생목록이 `ENDLIST` 로 끝나 남은 조각을 다 쓰고 스스로 마쳤다(39차 B-PLAY05) — 오류가 아니다. 예전엔 받기 실패와 같은
    /// `Error` 로 두어 화면이 정상 종료한 녹화를 '녹화가 중단됐습니다'로 알렸다. 중지(마무리)하면 `Idle` 로 돌아간다.
    Ended,
}

/// 미리 받아 둔 조각 — 앞 조각이 막힌 동안 받아 둔다. 그사이 목록 창에서 밀려나도 순서대로 쓸 수 있게 조각 정보도 든다.
pub(crate) struct Prefetched {
    pub(crate) key: String,
    pub(crate) segment: Segment,
    pub(crate) span: crate::manifest::HlsByteSpan,
    pub(crate) data: bytes::Bytes,
}

#[derive(Default)]
pub(crate) struct State {
    pub(crate) state: RecordingState,
    output: Option<PathBuf>,
    task: Option<JoinHandle<()>>,
    /// 처리한(기록했거나 끝내 포기한) 조각 키 — [`StreamRecordingService::recording_key`]. 최근 [`DownloadedKeys::CAPACITY`]개만 둔다.
    pub(crate) downloaded: DownloadedKeys,
    /// 마지막으로 쓴 `#EXT-X-MAP` 키 — 처음이거나 바뀌면 다음 조각 앞에 init 을 쓴다.
    pub(crate) last_written_init_key: Option<String>,
    /// 불연속 조각 앞에 init 을 다시 쓴 그 조각의 키(재시도에서 또 쓰지 않게).
    pub(crate) init_rewritten_before: Option<String>,
    /// 불연속 조각을 init 없이 건너뛰었다 — MAP 이 있는 다음 조각 앞에 init 을 다시 쓴다.
    pub(crate) pending_init_restart: bool,
    /// 순서를 지키려고 폴을 멈추게 한 조각과 연속 실패 폴 수.
    pub(crate) blocked: Option<(String, u32)>,
    /// 재생목록을 잇달아 받지 못한 폴 수 — 방송이 끝났거나 주소가 막혔으면 녹화를 멈춘다([`Self::MAX_FAILED_POLLS`]).
    pub(crate) failed_polls: u32,
    /// 서버에 닿지 못한 첫 폴의 시각([`MAX_OFFLINE`])과 그 뒤 이어진 폴 수. 응답이 오면(거절이라도) 비운다.
    pub(crate) offline_since: Option<Instant>,
    pub(crate) offline_polls: u32,
    /// 재생목록은 받는데 조각만 받지 못해 잇달아 건너뛴 조각 수 — 하나라도 쓰면 0([`Self::MAX_LOST_SEGMENTS`]).
    pub(crate) lost_segments: u32,
    /// 마스터 → variant 를 따라가 찾은 미디어 재생목록(`(시작 URL, 미디어 URL)`). 폴마다 마스터부터 다시 받지 않는다.
    pub(crate) resolved_media: Option<(Url, Url)>,
    /// 마지막으로 받은 미디어 재생목록의 '다음 시퀀스'(MEDIA-SEQUENCE + 조각 수)와 마지막 조각 경로 — 둘 다 그대로면
    /// 목록이 멈춘 것이다(경로까지 보는 건 방송을 다시 켜 시퀀스가 같은 수에서 다시 시작해도 새 목록으로 알아보려고).
    pub(crate) last_progress: Option<(i64, String)>,
    /// 목록이 늘지 않은 채 잇달아 받은 폴 수([`StreamRecordingService::note_playlist_progress`]).
    pub(crate) stale_polls: u32,
    /// 녹화 중에 새로 받은 재생 주소 — 있으면 폴이 시작 주소 대신 이것을 쓴다([`PlaylistUrlRefresher`]).
    pub(crate) refreshed_url: Option<Url>,
    /// 받기 실패가 이어질 때 재생 주소를 새로 받는 함수.
    refresher: Option<PlaylistUrlRefresher>,
    /// 녹화할 화질의 높이 상한(0 = 없음) — 앱이 재생할 수 있는 화질보다 높은 variant 를 받지 않는다([`pick_variant`]).
    max_height: i64,
    /// 마지막으로 받은 미디어 재생목록의 목표 조각 길이(초) — 폴링 간격을 정한다([`poll_interval`]). 모르면 0.
    pub(crate) last_target_duration: f64,
    total_bytes: i64,
    start_date: Option<DateTime<Utc>>,
    key_cache: HashMap<Url, Vec<u8>>,
    /// 미리 받아 둔 조각(시퀀스 번호 → 조각) — [`segments::PREFETCH_MAX_ENTRIES`]·[`segments::PREFETCH_MAX_BYTES`] 까지.
    pub(crate) prefetched: BTreeMap<i64, Prefetched>,
    pub(crate) prefetched_bytes: usize,
    /// 빈틈 수 — 이어진 누락 조각은 하나로 센다.
    pub(crate) gaps: u32,
    /// 누락 시간(초) 합.
    pub(crate) gap_seconds: f64,
    /// 마지막으로 처리한 조각이 누락이었는가(이어진 누락을 빈틈 하나로 세려고).
    pub(crate) in_gap: bool,
    /// 마지막으로 처리한(썼거나 건너뛴) 조각의 시퀀스 번호 — 목록 창에서 밀려나 못 본 조각을 센다.
    pub(crate) last_done_id: Option<i64>,
    /// 녹화 번호 — 시작할 때마다 는다([`Inner::file`]).
    session: u64,
}

impl State {
    /// 녹화 하나 동안 쓰는 것을 비운다(시작·멈춤).
    fn clear_session(&mut self) {
        self.downloaded = DownloadedKeys::default();
        self.key_cache = HashMap::new();
        self.prefetched = BTreeMap::new();
        self.prefetched_bytes = 0;
        self.refresher = None;
    }

    /// 누락 하나를 센다 — 바로 앞도 누락이었으면 같은 빈틈으로 본다.
    pub(crate) fn note_missing(&mut self, seconds: f64) {
        if !self.in_gap {
            self.gaps = self.gaps.saturating_add(1);
            self.in_gap = true;
        }
        if seconds.is_finite() && seconds > 0.0 {
            self.gap_seconds += seconds;
        }
    }
}

impl State {
    /// 재생목록을 이만큼(폴 2초 × 15 = 약 30초) 잇달아 받지 못하면 녹화를 끝낸다.
    pub(crate) const MAX_FAILED_POLLS: u32 = 15;
    /// 목록이 멈췄다고 보는 최소 폴 수 — 실제 문턱은 목표 조각 길이의 3배(HLS 가 말하는 '갱신이 없는 목록')와 이것 중 큰 값.
    pub(crate) const MIN_STALE_POLLS: u32 = 3;
    /// 멈춤 문턱 상한(폴 수) — 목표 길이가 터무니없이 커도 약 30초([`MAX_STALE_SECS`]) 안에서 다시 찾는다.
    pub(crate) const MAX_STALE_POLLS: u32 = 15;
    /// 받기 실패가 이만큼 이어질 때마다(약 6초) 재생 주소를 새로 받아 본다 — 멈춤 상한([`Self::MAX_FAILED_POLLS`]) 전에 네 번.
    pub(crate) const REFRESH_EVERY_FAILED_POLLS: u32 = 3;
    /// 조각을 이만큼 잇달아 건너뛸 때마다 재생 주소를 새로 받는다 — 재생목록은 열리는데 조각 토큰만 만료된 경우.
    pub(crate) const REFRESH_EVERY_LOST_SEGMENTS: u32 = 2;
    /// 조각을 이만큼 잇달아 건너뛰면(조각마다 세 폴 — 길이에 따라 약 1분 반~4분 반) 녹화를 끝낸다.
    pub(crate) const MAX_LOST_SEGMENTS: u32 = 30;
}

/// 처리한 조각 키 — 최근 [`Self::CAPACITY`]개만 기억한다.
///
/// 라이브 재생목록 창은 수십 조각이라 그보다 오래된 키는 다시 나오지 않는다. 예전엔 녹화 내내 모든 키를 쥐어, 10시간 녹화
/// (2초 조각)면 키 18,000개(수 MB)가 멈출 때까지 남았다. 상한을 창보다 훨씬 크게 둬 CDN 이 잠깐 옛 목록을 줘도 다시 받지 않는다.
#[derive(Default)]
pub(crate) struct DownloadedKeys {
    set: HashSet<Arc<str>>,
    order: std::collections::VecDeque<Arc<str>>,
    total: u64,
}

impl DownloadedKeys {
    /// 2초 조각이면 1시간이 넘는 분량 — 어떤 라이브 창보다도 크다.
    pub(crate) const CAPACITY: usize = 2048;

    pub(crate) fn contains(&self, key: &str) -> bool {
        self.set.contains(key)
    }

    pub(crate) fn insert(&mut self, key: String) {
        if self.set.contains(key.as_str()) {
            return;
        }
        let key: Arc<str> = key.into();
        self.set.insert(key.clone());
        self.order.push_back(key);
        self.total += 1;
        while self.order.len() > Self::CAPACITY {
            if let Some(old) = self.order.pop_front() {
                self.set.remove(&old);
            }
        }
    }

    /// 지금 기억하는 키 수.
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.set.len()
    }

    /// 이 녹화에서 처리한 조각 수(잊은 것 포함).
    pub(crate) fn total(&self) -> u64 {
        self.total
    }
}

/// 한 번 받은 미디어 재생목록의 요약.
pub(crate) struct FetchedMedia {
    pub(crate) segments: Vec<Segment>,
    /// MEDIA-SEQUENCE + 조각 수 — 새 조각이 붙으면 는다.
    pub(crate) next_sequence: i64,
    pub(crate) target_duration: f64,
    /// `#EXT-X-ENDLIST` — 방송이 끝나 더 붙지 않는다.
    pub(crate) ended: bool,
}

/// 목표 조각 길이로 정한 폴링 간격 — 그 절반(1~6초로 자름). 길이를 모르면 기본 2초.
///
/// 예전엔 2초 고정이라, 6초 조각 방송은 새 조각이 없는 목록을 세 번에 두 번꼴로 헛받았고 1~2초 조각(LL)은 조각이 붙은 뒤
/// 최대 2초를 기다려 받아 목록 창이 짧으면 놓칠 여지가 컸다. HLS 도 새 조각이 없으면 목표 길이의 절반 뒤에 다시 받으라 한다.
pub(crate) fn poll_interval(target_duration: f64) -> Duration {
    if !(target_duration.is_finite() && target_duration > 0.0) {
        return POLL_INTERVAL;
    }
    // 먼저 초 단위로 자른다 — 터무니없이 큰 값을 그대로 Duration 으로 바꾸면 패닉한다.
    let secs = (target_duration / 2.0).clamp(
        MIN_POLL_INTERVAL.as_secs_f64(),
        MAX_POLL_INTERVAL.as_secs_f64(),
    );
    Duration::from_secs_f64(secs)
}

/// 목록이 늘지 않은 폴이 이만큼 이어지면 멈춘 것으로 본다 — 목표 조각 길이 × 3(최대 30초)을 그 길이의 폴링 간격으로
/// 나눈 폴 수(최소 3폴, 최대 15폴).
pub(crate) fn stale_poll_limit(target_duration: f64) -> u32 {
    let secs = if target_duration.is_finite() && target_duration > 0.0 {
        (target_duration * 3.0).min(MAX_STALE_SECS)
    } else {
        0.0
    };
    let polls = (secs / poll_interval(target_duration).as_secs_f64()).ceil() as u32;
    polls.clamp(State::MIN_STALE_POLLS, State::MAX_STALE_POLLS)
}

/// 녹화할 variant — 높이 상한 안에서 대역폭이 가장 큰 것. 상한이 없으면(0) 첫(최고 대역폭) variant, 상한 안에 드는 것이
/// 없으면 가장 낮은 높이. 해상도를 모르는 variant 는 다른 후보가 없을 때만 쓴다.
fn pick_variant(variants: &[Variant], max_height: i64) -> Option<&Variant> {
    if max_height <= 0 {
        return variants.first();
    }
    let height = |v: &Variant| {
        v.resolution
            .split_once(['x', 'X'])
            .and_then(|(_, h)| h.trim().parse::<i64>().ok())
    };
    variants
        .iter()
        .find(|v| height(v).is_some_and(|h| h <= max_height))
        .or_else(|| {
            variants
                .iter()
                .filter(|v| height(v).is_some())
                .min_by_key(|v| height(v))
        })
        .or_else(|| variants.last())
}

/// 내용 첫 바이트로 컨테이너를 판정한다 — fMP4(`ftyp`/`styp`/`moof`) 면 `mp4`, MPEG-TS(0x47) 면 `ts`.
pub fn sniff_extension(head: &[u8]) -> Option<&'static str> {
    if head.len() >= 8 && matches!(&head[4..8], b"ftyp" | b"styp" | b"moof" | b"moov") {
        return Some("mp4");
    }
    if head.first() == Some(&0x47) {
        return Some("ts");
    }
    None
}

/// 첫 조각을 쓴 파일의 확장자를 내용에 맞춘다. 바꿨으면 새 경로.
///
/// 예전엔 녹화를 끝낼 때만 맞춰, 앱이 강제로 꺼지거나 전원이 나가면 fMP4(치지직 LL-HLS) 녹화가 `.ts` 로 남아 재생기가 열지
/// 못했다. 같은 이름이 이미 있거나 이름을 바꿀 수 없으면 그대로 둔다(끝낼 때 다시 맞춘다).
fn match_container(path: &Path, head: &[u8]) -> Option<PathBuf> {
    let ext = sniff_extension(head)?;
    if path.extension().and_then(|e| e.to_str()) == Some(ext) {
        return None;
    }
    let renamed = path.with_extension(ext);
    (!renamed.exists() && std::fs::rename(path, &renamed).is_ok()).then_some(renamed)
}

impl Inner {
    /// 받기 클라이언트 — 녹화를 처음 시작할 때 만든다. 네트워크 복구 신호 뒤 처음 부르면 옛 회선의 연결 풀을 버리고
    /// 새로 만든다([D4] — 예전엔 `OnceLock` 이라 앱이 끝날 때까지 같은 풀을 썼다). 시험이 넣은 클라이언트는 그대로 쓴다.
    pub(crate) fn client(&self) -> reqwest::Client {
        if let Some(fixed) = &self.fixed_client {
            return fixed.clone();
        }
        let now = crate::net_recovery::generation();
        let mut slot = self.client.lock().unwrap_or_else(|e| e.into_inner());
        match slot.as_ref() {
            Some((made, client)) if *made == now => client.clone(),
            previous => {
                if previous.is_some() {
                    tracing::info!("녹화: 네트워크 복구 — 연결 풀을 새로 만듭니다");
                }
                let client = StreamRecordingService::default_client();
                *slot = Some((now, client.clone()));
                client
            }
        }
    }

    fn file(&self) -> MutexGuard<'_, Option<(u64, File)>> {
        self.file.lock().unwrap_or_else(|e| e.into_inner())
    }
}

pub(crate) struct Inner {
    /// 받기 클라이언트(만든 때의 복구 세대와 함께) — 녹화를 처음 시작할 때 만든다([`Inner::client`]). 예전엔 앱 시작 때
    /// 늘 하나 만들어 녹화를 한 번도 하지 않아도 TLS 설정·연결 풀을 들고 있었다.
    client: Mutex<Option<(u64, reqwest::Client)>>,
    /// 시험이 넣은 클라이언트 — 복구 신호에도 바꾸지 않는다.
    fixed_client: Option<reqwest::Client>,
    /// 출력 파일과 그 녹화 번호 — 상태 잠금과 따로 둔다. 쓰기는 blocking 작업이 이 잠금만 쥐고 한다
    /// ([`StreamRecordingService::write_data`]). 번호가 다르면(멈춘 뒤 새 녹화) 늦게 도착한 앞 녹화의 쓰기를 버린다.
    pub(crate) file: Arc<Mutex<Option<(u64, File)>>>,
    auto_poll: bool,
    /// 조각 재시도의 첫 대기(이후 2배씩, 최대 64초).
    pub(crate) retry_base_delay: Duration,
    state: Mutex<State>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        let s = self.state.get_mut().unwrap_or_else(|e| e.into_inner());
        if let Some(task) = s.task.take() {
            task.abort();
        }
    }
}

/// HLS 조각 순차 다운로드 녹화 서비스.
#[derive(Clone)]
pub struct StreamRecordingService {
    pub(crate) inner: Arc<Inner>,
}

impl Default for StreamRecordingService {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamRecordingService {
    /// 기본 HTTP 클라이언트(연결 10초·무진행 15초, Safari UA·치지직 Referer).
    pub fn new() -> Self {
        Self::build(None, true, Duration::from_secs(1))
    }

    pub fn default_client() -> reqwest::Client {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::REFERER,
            reqwest::header::HeaderValue::from_static(CHZZK_REFERER),
        );
        // 전체 시간 제한 대신 무진행 제한 — 큰 조각을 느린 회선에서 받아도 바이트가 오는 한 끊지 않는다.
        // 자동 압축 해제를 끈다 — 워크스페이스 reqwest 의 압축 기능이 켜져도 조각은 바이트 그대로 받는다.
        reqwest::Client::builder()
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .user_agent(SAFARI_USER_AGENT)
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(READ_TIMEOUT)
            // 닫히지 않은 채 응답만 끊긴 HTTP/2 연결을 재시도가 계속 다시 쓰지 않게 — 프록시와 같은 값.
            .http2_keep_alive_interval(Duration::from_secs_f64(proxy_defaults::HTTP2_PING_INTERVAL))
            .http2_keep_alive_timeout(Duration::from_secs_f64(proxy_defaults::HTTP2_PING_TIMEOUT))
            .build()
            .unwrap_or_default()
    }

    /// `auto_poll` 이 false 면 `start_recording` 이 폴링 루프를 띄우지 않는다 — 호출자가 `poll_once` 로 몬다.
    pub fn with_options(
        client: reqwest::Client,
        auto_poll: bool,
        retry_base_delay: Duration,
    ) -> Self {
        Self::build(Some(client), auto_poll, retry_base_delay)
    }

    fn build(client: Option<reqwest::Client>, auto_poll: bool, retry_base_delay: Duration) -> Self {
        Self {
            inner: Arc::new(Inner {
                client: Mutex::new(None),
                fixed_client: client,
                file: Arc::new(Mutex::new(None)),
                auto_poll,
                retry_base_delay,
                state: Mutex::new(State::default()),
            }),
        }
    }

    pub(crate) fn st(&self) -> MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn current_state(&self) -> RecordingState {
        self.st().state.clone()
    }

    pub fn recording_start_date(&self) -> Option<DateTime<Utc>> {
        self.st().start_date
    }

    pub fn is_recording(&self) -> bool {
        self.st().state == RecordingState::Recording
    }

    /// 방송이 끝나(`ENDLIST`) 녹화가 스스로 마쳤는가 — 중지(마무리)하거나 새로 시작하면 지워진다.
    pub fn has_ended(&self) -> bool {
        self.st().state == RecordingState::Ended
    }

    /// 쓰기 오류로 녹화가 멈췄으면 그 이유. 중지하거나 새로 시작하면 지워진다.
    pub fn failure_reason(&self) -> Option<String> {
        match &self.st().state {
            RecordingState::Error(reason) => Some(reason.clone()),
            _ => None,
        }
    }

    pub fn bytes_written(&self) -> i64 {
        self.st().total_bytes
    }

    pub fn output_path(&self) -> Option<PathBuf> {
        self.st().output.clone()
    }

    /// 이 녹화의 빈틈 — (빈틈 수, 누락 시간 초). 이어진 누락 조각은 빈틈 하나로 센다. 새로 시작하면 0 으로.
    pub fn gap_stats(&self) -> (u32, f64) {
        let s = self.st();
        (s.gaps, s.gap_seconds)
    }

    /// 네트워크 복구 — 실패 수(폴·조각 막힘·목록 멈춤)를 비운다. 연결 풀은 다음 요청이 새로 만든다([`Inner::client`]).
    /// 복구 전 실패로 포기 문턱에 다가가 있던 녹화가 회선이 돌아오자마자 멈추거나 조각을 건너뛰지 않게.
    pub fn network_recovered(&self) {
        let mut s = self.st();
        if s.state != RecordingState::Recording {
            return;
        }
        s.failed_polls = 0;
        s.offline_since = None;
        s.offline_polls = 0;
        s.stale_polls = 0;
        s.blocked = None;
        tracing::info!("녹화: 네트워크 복구 — 실패 수를 비우고 곧바로 다시 받습니다");
    }

    /// 녹화 시작 — 출력 디렉터리를 만들고 파일을 새로 연다. 이미 녹화 중이면 오류.
    /// 쓰기 오류로 멈춘(`Error`) 녹화 뒤에는 새로 시작할 수 있다.
    pub fn start_recording(&self, playlist_url: &Url, output: &Path) -> Result<(), PlayerError> {
        self.start_recording_with_refresher(playlist_url, output, None)
    }

    /// [`Self::start_recording`] + 재생목록 받기가 잇달아 실패하면(만료 토큰) 새 재생 주소를 받는 함수.
    pub fn start_recording_with_refresher(
        &self,
        playlist_url: &Url,
        output: &Path,
        refresher: Option<PlaylistUrlRefresher>,
    ) -> Result<(), PlayerError> {
        self.start_recording_capped(playlist_url, output, refresher, 0)
    }

    /// [`Self::start_recording_with_refresher`] + 화질 높이 상한(0 = 없음).
    pub fn start_recording_capped(
        &self,
        playlist_url: &Url,
        output: &Path,
        refresher: Option<PlaylistUrlRefresher>,
        max_height: i64,
    ) -> Result<(), PlayerError> {
        let mut s = self.st();
        if matches!(
            s.state,
            RecordingState::Recording | RecordingState::Stopping
        ) {
            return Err(PlayerError::RecordingFailed("이미 녹화 중입니다".into()));
        }
        if let Some(dir) = output.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)
                .map_err(|e| PlayerError::RecordingFailed(e.to_string()))?;
        }
        let file = File::create(output).map_err(|_| {
            PlayerError::RecordingFailed(format!(
                "출력 파일을 생성할 수 없습니다: {}",
                output.display()
            ))
        })?;
        s.session = s.session.wrapping_add(1);
        *self.inner.file() = Some((s.session, file));
        s.output = Some(output.to_path_buf());
        s.clear_session();
        s.gaps = 0;
        s.gap_seconds = 0.0;
        s.in_gap = false;
        s.last_done_id = None;
        s.last_written_init_key = None;
        s.init_rewritten_before = None;
        s.pending_init_restart = false;
        s.blocked = None;
        s.failed_polls = 0;
        s.offline_since = None;
        s.offline_polls = 0;
        s.lost_segments = 0;
        s.resolved_media = None;
        s.last_progress = None;
        s.stale_polls = 0;
        s.refreshed_url = None;
        s.refresher = refresher;
        s.max_height = max_height;
        s.last_target_duration = 0.0;
        s.total_bytes = 0;
        s.start_date = Some(Utc::now());
        s.state = RecordingState::Recording;
        tracing::info!(
            "녹화 시작: {}",
            output.file_name().unwrap_or_default().to_string_lossy()
        );
        if self.inner.auto_poll {
            let weak = Arc::downgrade(&self.inner);
            let url = playlist_url.clone();
            s.task = Some(tokio::spawn(polling_loop(weak, url)));
        }
        Ok(())
    }

    /// 녹화 중지 — 폴링을 멈추고 파일을 닫는다. 쓰기 오류로 멈춘 녹화는 오류를 거두고 `Idle` 로 돌린다.
    pub fn stop_recording(&self) {
        {
            let mut s = self.st();
            if matches!(s.state, RecordingState::Error(_) | RecordingState::Ended) {
                s.state = RecordingState::Idle;
                return;
            }
            if s.state != RecordingState::Recording {
                return;
            }
            s.state = RecordingState::Stopping;
            if let Some(task) = s.task.take() {
                task.abort();
            }
        }
        // 파일은 상태 잠금 밖에서 닫는다 — 쓰는 중인 조각이 있으면 그 쓰기가 끝날 때까지 기다린다(상태 확인은 막지 않는다).
        if let Some((_, mut file)) = self.inner.file().take() {
            let _ = file.flush();
        }
        let mut s = self.st();
        tracing::info!(
            "녹화 중지: {}개 세그먼트, {} bytes 저장됨, 빈틈 {}곳({:.0}초)",
            s.downloaded.total(),
            s.total_bytes,
            s.gaps,
            s.gap_seconds
        );
        // 처리한 조각 키(10시간이면 수만 개)와 복호화 키는 다음 녹화에 쓰지 않는다 — 다음 시작 때 비우던 것을 지금 놓는다.
        s.clear_session();
        s.refreshed_url = None;
        s.state = RecordingState::Idle;
    }

    /// 재생목록을 받아 조각 목록을 돌려준다. 마스터면 첫(최고 대역폭) variant 를 따라간다.
    /// 상대 URI 는 리다이렉트를 따라간 **최종 응답 URL** 기준으로 푼다.
    ///
    /// 한 번 찾은 미디어 재생목록은 기억해 다음 폴부터 바로 받는다 — 예전엔 2초 폴마다 마스터와 미디어 재생목록을 둘 다 받아
    /// 녹화 한 시간에 마스터 요청이 1,800번 더 나갔다. 기억한 주소가 실패하면(만료 토큰·방송 재시작) 그 폴 안에서 마스터부터 다시 찾는다.
    pub(crate) async fn fetch_parsed_segments(
        &self,
        playlist_url: &Url,
    ) -> Result<FetchedMedia, PlaylistFetchError> {
        let cached = self
            .st()
            .resolved_media
            .as_ref()
            .filter(|(start, _)| start == playlist_url)
            .map(|(_, media)| media.clone());
        if let Some(media) = cached {
            match self.fetch_playlist_hops(&media, 1).await {
                Ok((fetched, _)) => return Ok(fetched),
                Err(e) => {
                    tracing::info!(
                        "녹화: 기억한 미디어 재생목록 실패 — 마스터부터 다시 찾습니다: {e}"
                    );
                    self.st().resolved_media = None;
                }
            }
        }
        let (fetched, media) = self
            .fetch_playlist_hops(playlist_url, MAX_PLAYLIST_HOPS)
            .await?;
        if &media != playlist_url {
            self.st().resolved_media = Some((playlist_url.clone(), media));
        }
        Ok(fetched)
    }

    /// 받은 목록이 늘었는지 센다. 멈춘 채(같은 '다음 시퀀스'·같은 마지막 조각) 문턱을 넘으면 true.
    ///
    /// 기억한 미디어 주소가 낡은 목록을 200 으로 계속 주면(방송을 껐다 켜 새 경로로 옮겼는데 옛 변형이 마지막 목록을 그대로
    /// 내줌) 예전엔 실패가 아니라서 마스터를 다시 찾지 않았고, 화면은 '녹화 중'인데 파일은 더 커지지 않았다. 문턱을 넘으면
    /// 기억한 주소를 버려 다음 폴이 마스터부터 다시 찾게 한다. 그래도 멈춰 있으면 호출자가 받기 실패로 센다.
    pub(crate) fn note_playlist_progress(&self, fetched: &FetchedMedia) -> bool {
        let last_path = fetched.segments.last().map_or("", |seg| seg.uri.path());
        let mut s = self.st();
        s.last_target_duration = fetched.target_duration;
        let same = s
            .last_progress
            .as_ref()
            .is_some_and(|(seq, path)| *seq == fetched.next_sequence && path == last_path);
        if !same {
            s.last_progress = Some((fetched.next_sequence, last_path.to_string()));
            s.stale_polls = 0;
            return false;
        }
        s.stale_polls = s.stale_polls.saturating_add(1);
        let limit = stale_poll_limit(fetched.target_duration);
        if s.stale_polls < limit {
            return false;
        }
        if s.stale_polls == limit && s.resolved_media.take().is_some() {
            tracing::info!(
                "녹화: 재생목록이 {}폴 동안 늘지 않음 — 마스터부터 다시 찾습니다",
                s.stale_polls
            );
        }
        true
    }

    /// `url` 에서 시작해 마스터를 최대 `hops` 단계 따라가 미디어 재생목록의 조각과 그 재생목록 주소를 돌려준다.
    async fn fetch_playlist_hops(
        &self,
        playlist_url: &Url,
        hops: usize,
    ) -> Result<(FetchedMedia, Url), PlaylistFetchError> {
        let parser = HlsManifestParser::new();
        let mut url = playlist_url.clone();
        for _ in 0..hops {
            let resp = self
                .inner
                .client()
                .get(url.clone())
                .send()
                .await
                .map_err(PlaylistFetchError::from_send)?;
            let status = resp.status().as_u16();
            if !(200..300).contains(&status) {
                return Err(PlaylistFetchError::rejected(format!(
                    "재생목록 HTTP {status}"
                )));
            }
            let final_url = resp.url().clone();
            let bytes = crate::policy::media_response_policy::read_body_capped(
                resp,
                crate::policy::media_response_policy::MAXIMUM_PLAYLIST_BYTES,
            )
            .await
            .map_err(PlaylistFetchError::rejected)?;
            // 녹화는 프록시를 거치지 않고 CDN 에서 직접 받는다 — 앱 트래픽 계측에 따로 센다.
            cview_core::utils::traffic::add_received(bytes.len());
            let empty = || FetchedMedia {
                segments: Vec::new(),
                next_sequence: -1,
                target_duration: 0.0,
                ended: false,
            };
            let Ok(content) = std::str::from_utf8(&bytes) else {
                return Ok((empty(), url));
            };
            if content.contains("#EXT-X-STREAM-INF") {
                let master = parser
                    .parse_master_playlist(content, &final_url)
                    .map_err(PlaylistFetchError::rejected)?;
                let max_height = self.st().max_height;
                match pick_variant(&master.variants, max_height) {
                    Some(v) => {
                        url = v.uri.clone();
                        continue;
                    }
                    None => return Ok((empty(), url)),
                }
            }
            let media = parser
                .parse_media_playlist(content, &final_url)
                .map_err(PlaylistFetchError::rejected)?;
            let next_sequence = media.media_sequence + media.segments.len() as i64;
            return Ok((
                FetchedMedia {
                    segments: media.segments,
                    next_sequence,
                    target_duration: media.target_duration,
                    ended: media.is_end_list,
                },
                url,
            ));
        }
        Err(PlaylistFetchError::rejected(
            "재생목록 단계가 너무 깊습니다",
        ))
    }

    /// AES-128-CBC 조각 복호화(키는 URL 별로 캐시).
    pub(crate) async fn decrypt_segment(
        &self,
        data: &[u8],
        encryption: &EncryptionInfo,
    ) -> Result<Vec<u8>, PlayerError> {
        if encryption.method != EncryptionMethod::Aes128 {
            return Err(PlayerError::RecordingFailed(format!(
                "지원하지 않는 암호화 방식: {:?}",
                encryption.method
            )));
        }
        let key = self.fetch_encryption_key(&encryption.uri).await?;
        if key.len() != 16 {
            return Err(PlayerError::RecordingFailed(format!(
                "잘못된 AES 키 크기: {} bytes",
                key.len()
            )));
        }
        let Some(iv) = encryption.iv else {
            return Err(PlayerError::RecordingFailed(
                "IV가 없거나 크기가 잘못됨".into(),
            ));
        };
        aes128_cbc_decrypt(data, &key, &iv)
    }

    async fn fetch_encryption_key(&self, url: &Url) -> Result<Vec<u8>, PlayerError> {
        if let Some(cached) = self.st().key_cache.get(url) {
            return Ok(cached.clone());
        }
        let resp = self
            .inner
            .client()
            .get(url.clone())
            .send()
            .await
            .map_err(|e| PlayerError::RecordingFailed(e.without_url().to_string()))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(PlayerError::RecordingFailed(format!(
                "AES 키를 받지 못했습니다: HTTP {}",
                status.as_u16()
            )));
        }
        // 키는 16바이트다 — 엉뚱한 큰 응답을 통째로 메모리에 받지 않는다
        let data = crate::policy::media_response_policy::read_body_capped(resp, MAX_KEY_BYTES)
            .await
            .map_err(PlayerError::RecordingFailed)?;
        cview_core::utils::traffic::add_received(data.len());
        // 올바른 키(16바이트)만 기억한다 — 예전엔 한 번 실패한 응답 본문(오류 페이지)을 키로 기억해, 그 녹화는
        // 끝까지 모든 조각이 복호화에 실패하는데(0바이트) 화면은 '녹화 중'으로 남았다.
        if data.len() == 16 {
            self.st().key_cache.insert(url.clone(), data.clone());
        }
        Ok(data)
    }

    /// 출력 파일에 이어 쓴다. 디스크 오류는 `RecordingFailed` 로 돌려준다.
    ///
    /// 쓰기는 blocking 작업이 파일 잠금만 쥐고 한다([D3]) — 상태 잠금은 쥐지 않고, tokio 작업자 스레드도 막지 않는다.
    /// 폴링은 조각마다 이 쓰기를 기다리므로 쓰는 순서는 그대로다.
    ///
    /// 쓰기에 실패하면(디스크 가득·드라이브 분리·권한) 녹화를 `Error` 로 멈추고 파일을 닫는다.
    /// 예전엔 이 폴만 건너뛰고 `Recording` 으로 남아, 화면은 계속 "녹화 중"인데 파일은 더 커지지 않았고
    /// 공간이 생기면 반쯤 쓴 조각 뒤에 이어 써서 파일이 깨졌다.
    pub(crate) async fn write_data(&self, data: bytes::Bytes) -> Result<(), PlayerError> {
        let len = data.len();
        let (session, first) = {
            let s = self.st();
            (
                s.session,
                (s.total_bytes == 0).then(|| s.output.clone()).flatten(),
            )
        };
        let slot = self.inner.file.clone();
        let written = tokio::task::spawn_blocking(move || {
            let mut file = slot.lock().unwrap_or_else(|e| e.into_inner());
            match file.as_mut() {
                Some((owner, f)) if *owner == session => {
                    f.write_all(&data).map_err(|e| Some(e.to_string()))?;
                    Ok(first.and_then(|path| match_container(&path, &data)))
                }
                _ => Err(None),
            }
        })
        .await
        .unwrap_or_else(|e| Err(Some(e.to_string())));
        match written {
            Ok(renamed) => {
                let mut s = self.st();
                s.total_bytes += len as i64;
                if let Some(path) = renamed.filter(|_| s.session == session) {
                    s.output = Some(path);
                }
                Ok(())
            }
            Err(None) => Err(PlayerError::RecordingFailed(
                "출력 파일 핸들이 없습니다".into(),
            )),
            Err(Some(e)) => {
                let reason = format!("파일에 쓸 수 없습니다: {e}");
                {
                    let mut s = self.st();
                    if s.session != session || s.state != RecordingState::Recording {
                        // 그새 멈췄거나 새 녹화가 시작됐다 — 그 녹화를 건드리지 않는다.
                        return Err(PlayerError::RecordingFailed(reason));
                    }
                    if let Some(task) = s.task.take() {
                        // 폴링 루프 자신이 여기 있을 수 있다 — abort 는 다음 await 에서 끝내므로 안전하다.
                        task.abort();
                    }
                    tracing::warn!("녹화 중단: {reason}");
                    s.clear_session();
                    s.state = RecordingState::Error(reason.clone());
                }
                let mut slot = self.inner.file();
                if slot.as_ref().is_some_and(|(owner, _)| *owner == session)
                    && let Some((_, mut file)) = slot.take()
                {
                    let _ = file.flush();
                }
                Err(PlayerError::RecordingFailed(reason))
            }
        }
    }

    /// 기본 녹화 저장 경로: `<movies_dir>/CView/<채널명>_<타임스탬프>.ts`.
    /// `movies_dir` 가 없으면 임시 디렉터리를 쓴다(macOS `~/Movies` 는 호스트가 넘긴다).
    pub fn default_recording_path(
        movies_dir: Option<&Path>,
        channel_name: &str,
        now: DateTime<Local>,
    ) -> PathBuf {
        let base = movies_dir.map_or_else(std::env::temp_dir, Path::to_path_buf);
        let sanitized: String = channel_name
            .chars()
            .map(|c| {
                let keep = c.is_ascii_alphanumeric()
                    || c == '_'
                    || c == '-'
                    || ('가'..='힣').contains(&c)
                    || ('ㄱ'..='ㅎ').contains(&c)
                    || ('ㅏ'..='ㅣ').contains(&c);
                if keep { c } else { '_' }
            })
            .collect();
        let timestamp = now.format("%Y-%m-%dT%H%M%S");
        base.join("CView")
            .join(format!("{sanitized}_{timestamp}.ts"))
    }
}

async fn polling_loop(weak: Weak<Inner>, playlist_url: Url) {
    let mut recovery = crate::net_recovery::subscribe();
    loop {
        let Some(inner) = weak.upgrade() else { return };
        let service = StreamRecordingService { inner };
        if !service.is_recording() {
            return;
        }
        service.poll_once(&playlist_url).await;
        let delay = service.next_poll_delay();
        drop(service);
        // 네트워크 복구 신호가 오면 다음 폴을 기다리지 않는다 — 실패 수를 비우고 곧바로 받는다([D4]).
        if crate::net_recovery::sleep_or_recovered(delay, &mut recovery).await
            && let Some(inner) = weak.upgrade()
        {
            StreamRecordingService { inner }.network_recovered();
        }
    }
}

/// AES-128-CBC 복호화 + PKCS7 패딩 제거.
pub fn aes128_cbc_decrypt(data: &[u8], key: &[u8], iv: &[u8; 16]) -> Result<Vec<u8>, PlayerError> {
    let key: &[u8; 16] = key
        .try_into()
        .map_err(|_| PlayerError::RecordingFailed("잘못된 AES 키 크기".into()))?;
    cbc::Decryptor::<aes::Aes128>::new(key.into(), iv.into())
        .decrypt_padded_vec_mut::<Pkcs7>(data)
        .map_err(|_| PlayerError::RecordingFailed("AES 복호화 실패".into()))
}

impl StreamRecordingService {
    /// 다음 폴까지 기다릴 시간 — 마지막 목록의 목표 조각 길이 절반([`poll_interval`]). 받기 실패가 이어지는 동안은 기본
    /// 2초 — 실패 상한(약 30초)·주소 새로 받기 주기가 폴 수로 세어져 있어, 짧은 간격이면 그만큼 일찍 포기하게 된다.
    pub(crate) fn next_poll_delay(&self) -> Duration {
        let s = self.st();
        if s.failed_polls > 0 || s.offline_polls > 0 {
            POLL_INTERVAL
        } else {
            poll_interval(s.last_target_duration)
        }
    }

    /// 재생목록을 오래 받지 못해 녹화를 멈춘다 — 예전엔 폴 실패를 로그에만 남겨, 방송이 끝나도 '녹화 중'(빨간 점·시간)이
    /// 그대로였고 파일은 더 커지지 않은 채 끝난 주소를 2초마다 계속 물었다. 화면의 상태 확인이 오류를 보고 파일을 마무리한다.
    pub(crate) fn stop_for_lost_playlist(&self) {
        self.end_polling(Some(
            "방송이 끝났거나 재생목록을 받을 수 없어 녹화를 멈췄습니다".to_string(),
        ));
    }

    /// 네트워크가 [`MAX_OFFLINE`] 넘게 끊겨 녹화를 멈춘다.
    pub(crate) fn stop_for_offline(&self) {
        self.end_polling(Some("네트워크가 오래 끊겨 녹화를 멈췄습니다".to_string()));
    }

    /// 재생목록은 오는데 영상 조각을 계속 받지 못해 녹화를 멈춘다 — 예전엔 재생목록만 열리면 '녹화 중'으로 남아, 몇 시간을
    /// 켜 두어도 아무것도 쓰이지 않았다.
    pub(crate) fn stop_for_lost_segments(&self) {
        self.end_polling(Some(
            "영상 조각을 계속 받을 수 없어 녹화를 멈췄습니다".to_string(),
        ));
    }

    /// 재생목록이 `ENDLIST` 로 끝나 남은 조각을 다 썼다 — 오류 없이 마친다(`Ended`).
    pub(crate) fn finish_at_end_list(&self) {
        self.end_polling(None);
    }

    /// 폴을 멈추고 파일을 비운다 — `reason` 이 있으면 `Error`, 없으면 정상 종료(`Ended`).
    fn end_polling(&self, reason: Option<String>) {
        let session = {
            let mut s = self.st();
            if s.state != RecordingState::Recording {
                return;
            }
            if let Some(task) = s.task.take() {
                task.abort();
            }
            s.clear_session();
            s.state = match reason {
                Some(reason) => {
                    tracing::warn!("녹화 중단: {reason}");
                    RecordingState::Error(reason)
                }
                None => RecordingState::Ended,
            };
            s.session
        };
        // 상태 잠금을 놓은 사이 새 녹화가 시작됐으면 그 파일은 닫지 않는다(`write_data` 와 같다).
        let mut slot = self.inner.file();
        if slot.as_ref().is_some_and(|(owner, _)| *owner == session)
            && let Some((_, mut file)) = slot.take()
        {
            let _ = file.flush();
        }
    }
}
