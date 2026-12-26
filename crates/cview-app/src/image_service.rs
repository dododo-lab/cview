//! 썸네일·아바타 서비스 — `cvimg:` 프로토콜 뒤에서 이미지를 받아 디스크·메모리에 두고 내준다.
//!
//! 화면은 `<img src="cvimg://localhost/<종류>%2F<원본 URL>">`(Windows 는 `http://cvimg.localhost/...`)로 부른다.
//! - 메모리(최근 48MB) → 디스크(`image-cache/`, [`ImageCache`]) → 네트워크 순서.
//! - 오래된 것(라이브 45초·그 밖 7일)도 바로 내주고 뒤에서 새로 받는다(stale-while-revalidate).
//!   라이브 썸네일은 CDN 이 `max-age=5`·ETag 없음이라, 예전엔 다시 실행할 때마다 전부 새로 받았다.
//! - 같은 URL 을 동시에 부르면 한 번만 받고, 동시에 받는 수는 16개로 묶는다. 디스크 쓰기는 응답 뒤에 따로 한다.
//! - 쿠키·인증 헤더 없이, 허용한 이미지 호스트(https)만 받는다 — 열린 프록시가 되지 않게.
//!   리다이렉트도 hop 마다 같은 정책을 거친다([`redirect_policy`]).
//! - 오프라인이면 캐시된 것을 내주고, 없으면 실패(화면은 빈칸).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cview_networking::{HttpRequest, HttpTransport};
use cview_persistence::hot_lru::ByteLru;
use cview_persistence::image_cache::{CacheStats, CachedImage, ImageCache, ImageKind, ImageMeta};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use tokio::sync::Semaphore;
use url::Url;

/// 메모리에 둘 최근 이미지 바이트 상한. 예전 48 MiB 는 늘 차 있었다 — 아바타·정적 이미지는 웹뷰 HTTP 캐시(24시간)와
/// 디스크 캐시가 함께 들고 있어 겹쳤다. 여기서 밀려나도 디스크 캐시가 곧바로 내준다.
pub(crate) const HOT_CAP_BYTES: usize = 16 * 1024 * 1024;
/// 메모리에 둘 이미지 하나의 상한 — 큰 원본(커뮤니티·배너 원본 수 MB)은 디스크 캐시에서만 내준다.
pub(crate) const HOT_MAX_ENTRY_BYTES: usize = 2 * 1024 * 1024;
/// 메모리 경고 때 줄일 크기(심각하면 0).
pub const HOT_TRIM_WARN_BYTES: usize = 4 * 1024 * 1024;
/// 이미지 하나의 응답 본문 상한 — 넘으면 받다가 끊고 메모리·디스크 캐시에 넣지 않는다. 치지직·네이버 이미지는 큰
/// 배너 원본도 수 MB 라 넉넉하다(예전엔 상한이 없어 허용 호스트가 비정상적으로 큰 응답을 주면 전부 메모리에 올렸다).
/// 디스크 캐시 항목 상한과 같게 둔다 — 예전 16 MiB 면 8~16 MiB 이미지는 받기만 하고 어느 캐시에도 들어가지 않아
/// 볼 때마다 통째로 다시 받았다.
pub(crate) const MAX_IMAGE_BYTES: usize = cview_persistence::image_cache::MAX_ENTRY_BYTES;
/// 없는 이미지(404·403·410)를 다시 묻지 않는 시간.
const MISSING_RETRY_MS: i64 = 60 * 60 * 1000;
/// 받기 실패(연결·서버 오류) 뒤 다시 묻기까지 — 연달아 실패하면 15초부터 두 배씩, 10분까지.
const FAILED_RETRY_BASE_MS: i64 = 15_000;
const FAILED_RETRY_MAX_MS: i64 = 10 * 60 * 1000;
/// 실패 기억 항목 상한(넘으면 만료된 것부터 버린다).
const MAX_FAILED_ENTRIES: usize = 2048;

/// 서버가 그 이미지가 없다고(또는 줄 수 없다고) 답했는가 — 연결이 돌아와도 답이 같다. 순수 함수.
fn is_missing(error: &str) -> bool {
    ["http 404", "http 403", "http 410"]
        .iter()
        .any(|s| error.starts_with(s))
}

/// 받기 실패 기억 하나.
struct FailedFetch {
    /// 다시 물어도 되는 시각(ms).
    until: i64,
    /// 연속 실패 수.
    streak: u32,
    missing: bool,
}

/// 실패한 받기 뒤 다시 묻기까지의 대기(ms). 없는 이미지는 길게, 일시 실패는 연달아 실패할수록 길게. 순수 함수.
pub(crate) fn failure_retry_ms(error: &str, streak: u32) -> i64 {
    if is_missing(error) {
        return MISSING_RETRY_MS;
    }
    let shift = streak.saturating_sub(1).min(10);
    (FAILED_RETRY_BASE_MS << shift).min(FAILED_RETRY_MAX_MS)
}
/// 동시에 받는 수 — 이미지 CDN 은 HTTP/1.1 이라 연결 수가 곧 병렬도다(6 이면 첫 실행이 웹뷰 직접 받기보다 느렸다).
const MAX_CONCURRENT_FETCHES: usize = 16;
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
/// 따라갈 리다이렉트 수 상한.
const MAX_IMAGE_REDIRECTS: usize = 5;

/// 받을 수 있는 이미지 호스트(접미사). 치지직·네이버 이미지 CDN 뿐이다. `akamaized.net` 은 누구나 쓰는 CDN 이라 라이브 썸네일
/// 호스트만 받는다 — 화면(dom.js `IMAGE_HOSTS`)과 같게 둔다(다른 호스트의 이미지는 화면이 이 캐시를 거치지 않고 직접 받는다).
const ALLOWED_HOST_SUFFIXES: [&str; 4] = [
    ".pstatic.net",
    ".livecloud-thumb.akamaized.net",
    ".naver.net",
    ".naver.com",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageError {
    /// 허용하지 않는 URL(https 가 아니거나 다른 호스트).
    Forbidden,
    /// 받지 못했고 캐시에도 없다.
    Unavailable(String),
}

/// 내줄 이미지.
#[derive(Debug, Clone)]
pub struct Served {
    pub bytes: Arc<Vec<u8>>,
    pub content_type: String,
    pub kind: ImageKind,
}

#[derive(Clone)]
struct HotEntry {
    bytes: Arc<Vec<u8>>,
    content_type: String,
    kind: ImageKind,
    fetched_at: i64,
    etag: Option<String>,
    last_modified: Option<String>,
}

/// 같은 URL 을 여러 종류로 부를 때 더 자주 바뀌는 쪽(라이브)을 따른다. 캐시 키는 URL 하나뿐이라,
/// 통계의 작은 썸네일(정적으로 부름)이 라이브 카드와 같은 `image_405.jpg` 를 받으면 항목이 정적(7일)으로
/// 바뀌어 홈·팔로잉 카드 썸네일이 방송 내내 첫 화면에 굳었다(응답도 하루 캐시).
fn stricter(a: ImageKind, b: ImageKind) -> ImageKind {
    if a == ImageKind::Live || b == ImageKind::Live {
        ImageKind::Live
    } else {
        b
    }
}

impl HotEntry {
    /// 받은 시각이 미래(시계 역행)면 신선하지 않다(40차 core C05 — [`CachedImage::is_fresh`] 와 같다).
    fn fresh(&self, now: i64) -> bool {
        (0..self.kind.ttl_ms()).contains(&(now - self.fetched_at))
    }
    /// 이번 요청 종류까지 따져 본 항목 — 라이브가 섞이면 라이브로 다룬다.
    fn with_requested_kind(mut self, requested: ImageKind) -> Self {
        self.kind = stricter(self.kind, requested);
        self
    }
    fn served(&self) -> Served {
        Served {
            bytes: self.bytes.clone(),
            content_type: self.content_type.clone(),
            kind: self.kind,
        }
    }
    fn from_cached(c: CachedImage) -> Self {
        Self {
            bytes: Arc::new(c.bytes),
            content_type: c.content_type,
            kind: c.kind,
            fetched_at: c.fetched_at,
            etag: c.etag,
            last_modified: c.last_modified,
        }
    }
}

/// 메모리 이미지 표 — 바이트 상한 LRU([`ByteLru`]). 예전 표는 읽을 때마다 순서 목록을 처음부터 훑어(항목 수에 비례)
/// 같은 화면의 썸네일·채팅 아바타를 다시 그릴 때마다 비용이 표 크기만큼 들었다.
#[derive(Default)]
struct Hot {
    lru: ByteLru<HotEntry>,
}

impl Hot {
    fn get(&mut self, url: &str) -> Option<HotEntry> {
        self.lru.get(url)
    }
    fn put(&mut self, url: &str, entry: HotEntry) {
        let len = entry.bytes.len();
        self.lru
            .put(url, entry, len, HOT_MAX_ENTRY_BYTES, HOT_CAP_BYTES);
    }
    /// 오래 안 쓴 것부터 `target` 바이트 아래로 줄이고 표 자리도 돌려준다.
    fn trim(&mut self, target: usize) {
        self.lru.trim(target);
    }
    fn clear(&mut self) {
        self.lru.clear();
    }
    fn bytes(&self) -> usize {
        self.lru.bytes()
    }
}

type Flight = Shared<BoxFuture<'static, Result<HotEntry, ImageError>>>;
/// 같은 URL·비우기 세대의 디스크 조회 하나 — 결과는 메모리 표에 넣은 항목(없으면 `None`).
type DiskFlight = Shared<BoxFuture<'static, Option<HotEntry>>>;

pub struct ImageService {
    cache: Option<Arc<ImageCache>>,
    transport: Arc<dyn HttpTransport>,
    server_data: Option<Arc<crate::server_data::ServerData>>,
    hot: Mutex<Hot>,
    inflight: Mutex<HashMap<String, Flight>>,
    /// 코드 최적화 P2-1: 메모리에 없는 같은 URL 을 여러 화면·패인이 동시에 부르면 디스크 조회(blocking 작업·SQLite·
    /// 파일 읽기)도 하나로 묶는다. 예전엔 네트워크 받기만 묶어, 같은 그림의 디스크 읽기가 요청 수만큼 겹쳤다.
    /// 키에 비우기 세대를 넣어 비우기 전에 시작한 조회에는 합류하지 않는다.
    disk_inflight: Mutex<HashMap<(String, u64), DiskFlight>>,
    revalidating: Mutex<HashSet<String>>,
    /// 최근 받기에 실패한 URL. 예전엔 실패를 기억하지 않아 404 아바타·
    /// 오프라인 썸네일을 화면이 다시 그려질 때마다(라이브 카드·채팅 아바타) 새로 요청했다.
    failed: Mutex<HashMap<String, FailedFetch>>,
    permits: Arc<Semaphore>,
    now_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
    /// 캐시 비우기 세대 — [`ImageService::clear`] 가 올린다. 비우기 전에 시작한 디스크 읽기·받기·디스크 쓰기는 끝나도
    /// 메모리·디스크 캐시에 넣지 않는다(39차 core A02).
    epoch: AtomicU64,
}

fn system_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 허용한 https 이미지 URL 인지 — https, 기본 포트, 사용자 정보 없음, 허용 호스트.
pub fn is_allowed_image_url(url: &str) -> bool {
    let Ok(u) = Url::parse(url) else {
        return false;
    };
    if u.scheme() != "https" || u.port().is_some() {
        return false;
    }
    if !u.username().is_empty() || u.password().is_some() {
        return false;
    }
    let Some(host) = u.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    ALLOWED_HOST_SUFFIXES
        .iter()
        .any(|s| host.ends_with(s) || host == s.trim_start_matches('.'))
}

/// 리다이렉트 한 hop 의 판단.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RedirectDecision {
    Follow,
    /// 허용하지 않는 목적지(다른 호스트·http·다른 포트 등).
    Forbidden,
    /// 이미 지나온 URL 로 돌아간다.
    Loop,
    TooMany,
}

/// 순수 함수 — `previous` 는 지금까지 요청한 URL(처음 URL 포함).
fn redirect_decision(
    next: &Url,
    previous: &[Url],
    allowed: impl Fn(&Url) -> bool,
) -> RedirectDecision {
    if previous.len() > MAX_IMAGE_REDIRECTS {
        RedirectDecision::TooMany
    } else if !allowed(next) {
        RedirectDecision::Forbidden
    } else if previous.contains(next) {
        RedirectDecision::Loop
    } else {
        RedirectDecision::Follow
    }
}

fn redirect_policy_with(allowed: fn(&Url) -> bool) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        match redirect_decision(attempt.url(), attempt.previous(), allowed) {
            RedirectDecision::Follow => attempt.follow(),
            RedirectDecision::Forbidden => attempt.error("허용하지 않는 이미지 리다이렉트 목적지"),
            RedirectDecision::Loop => attempt.error("이미지 리다이렉트 순환"),
            RedirectDecision::TooMany => attempt.error("이미지 리다이렉트가 너무 많습니다"),
        }
    })
}

/// 이미지 연결의 리다이렉트 정책 — 처음 URL 과 같은 [`is_allowed_image_url`] 을 hop 마다 적용한다.
/// (reqwest 기본값은 목적지를 가리지 않고 10번까지 따라간다.)
pub fn redirect_policy() -> reqwest::redirect::Policy {
    redirect_policy_with(|u| is_allowed_image_url(u.as_str()))
}

/// 네이버 이미지 서버의 크기 단계 쿼리(`type=`)를 뺀 원본 주소. 없으면 `None`.
pub fn without_size_param(url: &str) -> Option<String> {
    let mut u = Url::parse(url).ok()?;
    if !u.query_pairs().any(|(k, _)| k == "type") {
        return None;
    }
    let rest: Vec<(String, String)> = u
        .query_pairs()
        .filter(|(k, _)| k != "type")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if rest.is_empty() {
        u.set_query(None);
    } else {
        u.query_pairs_mut().clear().extend_pairs(rest);
    }
    Some(u.to_string())
}

/// `cvimg:` 요청 경로(`/<종류>%2F<원본 URL>` 또는 이미 풀린 `/<종류>/<원본 URL>`)를 나눈다.
pub fn parse_request_path(path: &str) -> Option<(ImageKind, String)> {
    let decoded = percent_encoding::percent_decode_str(path.trim_start_matches('/'))
        .decode_utf8()
        .ok()?
        .into_owned();
    let (kind, url) = decoded.split_once('/')?;
    if url.is_empty() {
        return None;
    }
    Some((ImageKind::parse(kind), url.to_string()))
}

impl ImageService {
    pub fn new(cache: Option<Arc<ImageCache>>, transport: Arc<dyn HttpTransport>) -> Arc<Self> {
        Self::with_clock(cache, transport, Arc::new(system_now_ms))
    }

    pub fn with_clock(
        cache: Option<Arc<ImageCache>>,
        transport: Arc<dyn HttpTransport>,
        now_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            cache,
            transport,
            server_data: None,
            hot: Mutex::new(Hot::default()),
            inflight: Mutex::new(HashMap::new()),
            disk_inflight: Mutex::new(HashMap::new()),
            revalidating: Mutex::new(HashSet::new()),
            failed: Mutex::new(HashMap::new()),
            permits: Arc::new(Semaphore::new(MAX_CONCURRENT_FETCHES)),
            now_ms,
            epoch: AtomicU64::new(0),
        })
    }

    fn hot(&self) -> std::sync::MutexGuard<'_, Hot> {
        self.hot.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    /// `epoch` 에 시작한 작업의 결과를 메모리에 넣는다 — 그 사이 캐시를 비웠으면 넣지 않는다. 세대 확인을 메모리 표
    /// 잠금 안에서 해, 비우기(세대를 먼저 올린 뒤 표를 비운다)와 엇갈려도 비운 표에 이전 항목이 남지 않는다.
    fn put_hot_if(&self, epoch: u64, url: &str, entry: HotEntry) {
        let mut hot = self.hot();
        if self.epoch() == epoch {
            hot.put(url, entry);
        }
    }

    /// 이미지 한 장. 캐시에 있으면 오래됐어도 바로 내주고(오래됐으면 뒤에서 새로 받는다), 없으면 받는다.
    pub async fn load(self: &Arc<Self>, url: &str, kind: ImageKind) -> Result<Served, ImageError> {
        if !is_allowed_image_url(url) {
            return Err(ImageError::Forbidden);
        }
        let now = (self.now_ms)();
        // 비우기 세대는 이 요청을 시작한 지금 고정하고, 다시 받기·받기에 그대로 넘긴다(39차 PR #217 검토) — 예전엔 디스크
        // 조회를 기다리는 사이 비우면 다시 받기가 새 세대를 읽어, 비우기 전 항목을 메모리·디스크에 되살렸다.
        let epoch = self.epoch();
        let hot = self.hot().get(url);
        if let Some(entry) = hot {
            let entry = entry.with_requested_kind(kind);
            if !entry.fresh(now) {
                self.revalidate(url, entry.kind, &entry, epoch);
            }
            return Ok(entry.served());
        }
        if let Some(cache) = &self.cache
            && let Some(entry) = self.disk_shared(cache, url, now, epoch).await
        {
            let entry = entry.with_requested_kind(kind);
            if !entry.fresh(now) {
                self.revalidate(url, entry.kind, &entry, epoch);
            }
            return Ok(entry.served());
        }
        if self.recently_failed(url, now) {
            return Err(ImageError::Unavailable("recently failed".into()));
        }
        // 40차(core C02): 같은 URL 의 받기에 합류했으면 리더의 종류(정적)가 아니라 이 요청의 종류와 더 엄격한 쪽으로
        // 내준다 — 예전엔 라이브 썸네일 요청이 정적 리더에 합류해 `max-age=86400` 을 받아 웹뷰에 하루 동안 굳었다.
        self.fetch_shared(url, kind, None, epoch)
            .await
            .map(|e| e.with_requested_kind(kind).served())
    }

    /// 디스크 캐시 조회를 같은 URL·세대끼리 하나로 묶는다. 찾으면 메모리 표에 넣고(그 사이 비웠으면 넣지 않는다) 돌려준다.
    async fn disk_shared(
        self: &Arc<Self>,
        cache: &Arc<ImageCache>,
        url: &str,
        now: i64,
        epoch: u64,
    ) -> Option<HotEntry> {
        let key = (url.to_string(), epoch);
        let flight = {
            let mut map = self.disk_inflight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(f) = map.get(&key) {
                f.clone()
            } else {
                let this = self.clone();
                let cache = cache.clone();
                let key2 = key.clone();
                let f = async move {
                    let url = key2.0.clone();
                    let cached = tokio::task::spawn_blocking(move || cache.get(&url, now))
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .flatten();
                    let entry = cached.map(HotEntry::from_cached);
                    if let Some(e) = &entry {
                        this.put_hot_if(epoch, &key2.0, e.clone());
                    }
                    this.disk_inflight
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&key2);
                    entry
                }
                .boxed()
                .shared();
                map.insert(key, f.clone());
                f
            }
        };
        flight.await
    }

    fn failed_map(&self) -> std::sync::MutexGuard<'_, HashMap<String, FailedFetch>> {
        self.failed.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 최근 실패해 아직 다시 묻지 않을 URL 인가.
    fn recently_failed(&self, url: &str, now: i64) -> bool {
        self.failed_map().get(url).is_some_and(|f| f.until > now)
    }

    /// 연결이 돌아왔다 — 일시 실패(연결·서버 오류)의 대기를 푼다. 없는 이미지(404 등)의 대기는 그대로 둔다.
    ///
    /// 예전엔 끊긴 동안 여러 번 실패한 그림이 최대 10분까지 늘어난 대기를 다 채우느라, 회선이 돌아온 뒤에도 빈칸으로 남았다.
    pub fn forget_transient_failures(&self) {
        self.failed_map().retain(|_, f| f.missing);
    }

    /// 받기 결과를 실패 기억에 반영한다 — 성공이면 지우고, 실패면 다음 시도 시각을 미룬다.
    fn note_fetch_result(&self, url: &str, result: &Result<HotEntry, ImageError>) {
        let now = (self.now_ms)();
        let mut map = self.failed_map();
        match result {
            Ok(_) => {
                map.remove(url);
            }
            Err(ImageError::Unavailable(m)) => {
                if map.len() >= MAX_FAILED_ENTRIES {
                    map.retain(|_, f| f.until > now);
                    // 40차(core C10): 아직 유효한 기록만 가득하면 가장 먼저 풀릴 하나만 뺀다 — 예전엔 표를 통째로 비워,
                    // 없는 그림(404, 1시간 대기) 수천 개를 곧바로 다시 요청했다.
                    if map.len() >= MAX_FAILED_ENTRIES {
                        let soonest = map
                            .iter()
                            .min_by_key(|(_, f)| f.until)
                            .map(|(k, _)| k.clone());
                        if let Some(k) = soonest {
                            map.remove(&k);
                        }
                    }
                }
                let streak = map.get(url).map_or(0, |f| f.streak).saturating_add(1);
                map.insert(
                    url.to_string(),
                    FailedFetch {
                        until: now + failure_retry_ms(m, streak),
                        streak,
                        missing: is_missing(m),
                    },
                );
            }
            Err(ImageError::Forbidden) => {}
        }
    }

    /// 오래된 항목을 뒤에서 새로 받는다(같은 URL 은 한 번만). 실패하면 가진 것을 그대로 둔다. `epoch` 는 호출자가
    /// 요청을 시작할 때 고정한 비우기 세대다 — 그 사이 비웠으면 결과를 캐시에 넣지 않는다.
    fn revalidate(self: &Arc<Self>, url: &str, kind: ImageKind, prev: &HotEntry, epoch: u64) {
        // 방금 실패했으면 가진 것을 그대로 내준다 — 예전엔 오래된 항목의 다시 받기가 실패하면 볼 때마다 또 받았다.
        if self.recently_failed(url, (self.now_ms)()) {
            return;
        }
        {
            let mut set = self.revalidating.lock().unwrap_or_else(|e| e.into_inner());
            if !set.insert(url.to_string()) {
                return;
            }
        }
        let this = self.clone();
        let url = url.to_string();
        let prev = prev.clone();
        tokio::spawn(async move {
            let _ = this.fetch_shared(&url, kind, Some(prev), epoch).await;
            this.revalidating
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&url);
        });
    }

    /// 같은 URL 의 받기를 하나로 묶는다.
    async fn fetch_shared(
        self: &Arc<Self>,
        url: &str,
        kind: ImageKind,
        prev: Option<HotEntry>,
        epoch: u64,
    ) -> Result<HotEntry, ImageError> {
        let flight = {
            let mut map = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(f) = map.get(url) {
                f.clone()
            } else {
                let this = self.clone();
                let key = url.to_string();
                let f = async move {
                    let r = this.fetch(&key, kind, prev, epoch).await;
                    this.note_fetch_result(&key, &r);
                    this.inflight
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&key);
                    r
                }
                .boxed()
                .shared();
                map.insert(url.to_string(), f.clone());
                f
            }
        };
        flight.await
    }

    async fn fetch(
        self: &Arc<Self>,
        url: &str,
        kind: ImageKind,
        prev: Option<HotEntry>,
        epoch: u64,
    ) -> Result<HotEntry, ImageError> {
        // `epoch` 는 호출자가 요청을 시작할 때 고정한 비우기 세대다 — 39차(PR #217 검토): 예전엔 받기 자리(16개)를 기다린
        // 뒤에 읽어, 자리가 차 기다리던 요청은 비우기 뒤 새 세대를 읽고 비우기 전에 시작했는데도 캐시를 다시 채웠다.
        let _permit = self
            .permits
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ImageError::Unavailable("closed".into()))?;
        let server = self.server_data.as_ref();
        let shared_key = server.map(|_| ImageCache::key(url));
        let mut response = if let (Some(server), Some(key)) = (server, &shared_key) {
            let live = kind == ImageKind::Live
                || prev
                    .as_ref()
                    .is_some_and(|entry| entry.kind == ImageKind::Live);
            let shared = async {
                let image = server.image(key, live).await?;
                let fetched_at = (self.now_ms)().saturating_sub(image.age_ms);
                if prev
                    .as_ref()
                    .is_some_and(|entry| entry.fetched_at >= fetched_at)
                {
                    return None;
                }
                Some(HotEntry {
                    bytes: Arc::new(image.bytes),
                    content_type: image.mime,
                    kind: if live { ImageKind::Live } else { kind },
                    fetched_at,
                    etag: None,
                    last_modified: None,
                })
            };
            let direct = async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                self.send(url, prev.as_ref()).await
            };
            tokio::pin!(shared, direct);
            let (cached, origin) = tokio::select! {
                image = &mut shared => (image, None),
                response = &mut direct => {
                    let cache_can_help = !response.as_ref().is_ok_and(|res| {
                        (200..=299).contains(&res.status) || res.status == 304
                    });
                    let image = if cache_can_help { shared.await } else { None };
                    (image, Some(response))
                }
            };
            if let Some(entry) = cached {
                self.cache_entry(url, epoch, &entry);
                return Ok(entry);
            }
            match origin {
                Some(response) => response?,
                None => direct.await?,
            }
        } else {
            self.send(url, prev.as_ref()).await?
        };
        // 화면이 붙인 크기 단계(`?type=w640` 등)를 그 이미지 서버가 모르면 404 다 — 원본 주소로 한 번 더 받는다.
        // (캐시 키는 화면이 부른 주소 그대로라 다음부터는 바로 나온다.)
        // 다시 받기(`prev`)도 같다 — 예전엔 첫 받기에서만 원본으로 넘어가, TTL 이 지난 뒤에는 볼 때마다 404 만 받고
        // 항목이 끝내 새로 고쳐지지 않았다. 가진 ETag 는 원본 응답의 것이라 원본 주소에 그대로 쓸 수 있다.
        if response.status == 404
            && let Some(original) = without_size_param(url)
        {
            response = self.send(&original, prev.as_ref()).await?;
        }
        let now = (self.now_ms)();
        if response.status == 304
            && let Some(mut p) = prev
        {
            p.fetched_at = now;
            self.put_hot_if(epoch, url, p.clone());
            if let (Some(server), Some(key)) = (server, shared_key.as_ref())
                && self.epoch() == epoch
            {
                server.publish_image(
                    key.clone(),
                    p.content_type.clone(),
                    p.bytes.clone(),
                    kind == ImageKind::Live || p.kind == ImageKind::Live,
                );
            }
            if let Some(cache) = &self.cache
                && self.epoch() == epoch
            {
                let cache = cache.clone();
                let url = url.to_string();
                let _ = tokio::task::spawn_blocking(move || cache.mark_fresh(&url, now)).await;
            }
            return Ok(p);
        }
        if !(200..=299).contains(&response.status) {
            return Err(ImageError::Unavailable(format!("http {}", response.status)));
        }
        let content_type = response
            .header("content-type")
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        // 전송이 상한을 지키지 않아도(다른 구현) 캐시에는 넣지 않는다.
        if response.body.len() > MAX_IMAGE_BYTES {
            return Err(ImageError::Unavailable("image too large".into()));
        }
        if !content_type.starts_with("image/") || response.body.is_empty() {
            return Err(ImageError::Unavailable(format!(
                "not an image: {content_type}"
            )));
        }
        let etag = response.header("etag").map(str::to_string);
        let last_modified = response.header("last-modified").map(str::to_string);
        let entry = HotEntry {
            bytes: Arc::new(response.body),
            content_type: content_type.clone(),
            kind,
            fetched_at: now,
            etag,
            last_modified,
        };
        self.cache_entry(url, epoch, &entry);
        if let (Some(server), Some(key)) = (server, shared_key)
            && self.epoch() == epoch
        {
            server.publish_image(
                key,
                content_type,
                entry.bytes.clone(),
                kind == ImageKind::Live,
            );
        }
        Ok(entry)
    }

    fn cache_entry(self: &Arc<Self>, url: &str, epoch: u64, entry: &HotEntry) {
        self.put_hot_if(epoch, url, entry.clone());
        if let Some(cache) = &self.cache {
            let this = self.clone();
            let cache = cache.clone();
            let url = url.to_string();
            let meta = ImageMeta {
                content_type: entry.content_type.clone(),
                etag: entry.etag.clone(),
                last_modified: entry.last_modified.clone(),
                fetched_at: Some(entry.fetched_at),
            };
            let bytes = entry.bytes.clone();
            let (kind, now) = (entry.kind, (self.now_ms)());
            // 화면은 기다리지 않는다 — 디스크·색인 쓰기는 응답 뒤에(메모리에는 이미 있다).
            tokio::task::spawn_blocking(move || {
                // 그사이 캐시를 비웠으면 쓰지 않는다 — 예전엔 비운 뒤 끝난 이전 받기가 디스크에 다시 썼다(항목 0 → 1).
                if this.epoch() != epoch {
                    return;
                }
                if let Err(e) =
                    cache.put_unless(&url, kind, &meta, &bytes, now, || this.epoch() != epoch)
                {
                    tracing::debug!("이미지 캐시 저장 실패: {e}");
                }
            });
        }
    }

    async fn send(
        &self,
        url: &str,
        prev: Option<&HotEntry>,
    ) -> Result<cview_networking::HttpResponse, ImageError> {
        let parsed = Url::parse(url).map_err(|_| ImageError::Forbidden)?;
        let mut req = HttpRequest::new(cview_core::protocols::HttpMethod::Get, parsed);
        req.timeout = Some(FETCH_TIMEOUT);
        req.max_body = Some(MAX_IMAGE_BYTES);
        req.set_header(
            "Accept",
            Some("image/avif,image/webp,image/png,image/*;q=0.8"),
        );
        req.set_header("Referer", Some("https://chzzk.naver.com/"));
        if let Some(p) = prev {
            req.set_header("If-None-Match", p.etag.as_deref());
            req.set_header("If-Modified-Since", p.last_modified.as_deref());
        }
        self.transport
            .send(req)
            .await
            .map_err(|e| ImageError::Unavailable(e.to_string()))
    }

    pub fn stats(&self) -> CacheStats {
        self.cache
            .as_ref()
            .and_then(|c| c.stats().ok())
            .unwrap_or(CacheStats {
                entries: 0,
                bytes: 0,
                cap_bytes: 0,
            })
    }

    /// 메모리 압박 때 — 메모리에 둔 이미지를 `target` 바이트 아래로 줄인다(디스크 캐시는 그대로).
    pub fn trim_hot(&self, target: usize) {
        self.hot().trim(target);
    }

    /// 메모리 압박 때 — 디스크 캐시 색인 DB 의 페이지 캐시도 놓는다.
    pub fn release_cache_memory(&self) {
        if let Some(cache) = &self.cache {
            cache.release_memory();
        }
    }

    /// 메모리에 둔 이미지 바이트(테스트·진단용).
    pub fn hot_bytes(&self) -> usize {
        self.hot().bytes()
    }

    pub fn clear(&self) {
        // 세대를 먼저 올린다 — 이보다 먼저 시작한 작업은 끝나도 캐시에 넣지 않는다.
        self.epoch.fetch_add(1, Ordering::SeqCst);
        self.hot().clear();
        self.failed_map().clear();
        if let Some(cache) = &self.cache
            && let Err(e) = cache.clear()
        {
            tracing::warn!("이미지 캐시 비우기 실패: {e}");
        }
    }
}

/// 앱 데이터 폴더 아래 `image-cache/` 로 서비스를 연다. 캐시를 못 열면 저장 없이 받기만 한다.
pub fn open_service(data_dir: &std::path::Path) -> Option<Arc<ImageService>> {
    open_service_with_archive(data_dir, None)
}

pub(crate) fn open_service_with_archive(
    data_dir: &std::path::Path,
    server_data: Option<Arc<crate::server_data::ServerData>>,
) -> Option<Arc<ImageService>> {
    // 이미지 전용 연결 — API 전송(호스트당 6)과 따로, 16개까지 살려 둔다. 쿠키 저장소 없음.
    let client = reqwest::Client::builder()
        .user_agent(cview_networking::headers::SAFARI_USER_AGENT)
        .connect_timeout(Duration::from_secs(8))
        .timeout(FETCH_TIMEOUT)
        .pool_max_idle_per_host(MAX_CONCURRENT_FETCHES)
        // 네트워크가 바뀌면(와이파이 ↔ 핫스팟) 옛 경로에 묶인 연결이 RST 없이 반쯤 열린 채 남아, 그걸 집은 요청이 15초를
        // 기다렸다 — 오래 쉰 연결은 버리고 살아 있는지 keepalive 로 확인한다.
        .pool_idle_timeout(Duration::from_secs(30))
        .tcp_keepalive(Duration::from_secs(15))
        .tcp_nodelay(true)
        .redirect(redirect_policy())
        .build();
    let transport = match client {
        Ok(c) => {
            Arc::new(cview_networking::ReqwestTransport::with_client(c)) as Arc<dyn HttpTransport>
        }
        Err(e) => {
            tracing::warn!("이미지 전송을 만들지 못했습니다: {e}");
            return None;
        }
    };
    let cache = match ImageCache::open(
        &data_dir.join("image-cache"),
        cview_persistence::image_cache::DEFAULT_CAP_BYTES,
    ) {
        Ok(c) => Some(Arc::new(c)),
        Err(e) => {
            tracing::warn!("이미지 캐시를 열지 못해 저장 없이 받습니다: {e}");
            None
        }
    };
    let mut result = ImageService::new(cache, transport);
    Arc::get_mut(&mut result)
        .expect("new image service")
        .server_data = server_data;
    Some(result)
}

/// 이미지 응답에 다는 CSP — 그림(`<img>`)으로 쓸 때는 아무 영향이 없고, 창의 문서로 열리면 스크립트·폼·요청을 모두 막는다.
/// SVG 는 문서라 스크립트를 담을 수 있는데, Tauri 는 등록된 스킴의 문서를 앱 화면과 같은 '로컬'로 보고 앱 명령을 부르게 해 준다.
/// 창 이동은 [`crate::nav_guard`] 가 먼저 막고, 이것은 그다음 벽이다.
const IMAGE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

/// `cvimg:` 요청 하나에 답한다.
pub async fn respond(
    service: Option<Arc<ImageService>>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let reply = |status: u16, ct: &str, cache: &str, body: Vec<u8>| {
        tauri::http::Response::builder()
            .status(status)
            .header("Content-Type", ct)
            .header("Cache-Control", cache)
            .header("Access-Control-Allow-Origin", "*")
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Security-Policy", IMAGE_CSP)
            .body(body)
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
    };
    let Some(service) = service else {
        return reply(
            503,
            "text/plain",
            "no-store",
            b"image service unavailable".to_vec(),
        );
    };
    let Some((kind, url)) = parse_request_path(request.uri().path()) else {
        return reply(400, "text/plain", "no-store", b"bad image request".to_vec());
    };
    match service.load(&url, kind).await {
        // 라이브 썸네일은 같은 주소의 그림이 바뀐다 — 웹뷰가 붙들지 않게 매번 묻게 하고(우리 메모리 캐시가 답한다),
        // 아바타·포스터는 하루 동안 웹뷰도 들고 있게 한다.
        Ok(img) => reply(
            200,
            &img.content_type,
            if img.kind == ImageKind::Live {
                "no-cache"
            } else {
                "max-age=86400"
            },
            img.bytes.as_ref().clone(),
        ),
        Err(ImageError::Forbidden) => reply(403, "text/plain", "no-store", Vec::new()),
        Err(ImageError::Unavailable(_)) => reply(502, "text/plain", "no-store", Vec::new()),
    }
}

#[cfg(test)]
mod tests;
