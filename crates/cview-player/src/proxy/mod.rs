//! `Sources/CViewPlayer/LocalStreamProxy.swift` (+ `+Lifecycle`·`+Authentication`·`+Routing`·
//! `+Requests`·`+StreamRequest`·`+Upstream`·`+Response`·`+SegmentStream`·`+SegmentMetrics`·`+ByteRange`·
//! `+SMPToken`·`+SupplyGapCause`·`+Timeshift`, `ProxyTransferDiagnostics`, `ProxyRedirectDelegate`) 포팅.
//!
//! 로컬 HTTP 리버스 프록시 — hls.js(WebView) → `127.0.0.1:PORT` → CDN(HTTPS).
//! - 잘못 표시된 fMP4 `Content-Type` 교정, 재생목록 URI 재작성(`/_p_/HOST` 크로스CDN 라우팅)
//! - 단일 Range 전달·200 무시 시 창 잘라내기·416, CORS(오류 응답 포함)·OPTIONS 사전 요청
//! - CHZZK AES 키 URL 에만 로그인 쿠키, 리다이렉트는 허용 CDN 으로만
//! - SMP 토큰(`__bgda__`), 로컬 타임시프트(`/_ts/`) 서빙·복사, 공급 공백·상류 지연 계측
//!
//! Swift `NWListener` + 수동 HTTP 파싱 대신 hyper 1.x(HTTP/1.1 keep-alive·요청 프레이밍·클라이언트
//! 이탈 시 응답 본문 drop)와 reqwest 상류를 쓴다. 그래서 `+RequestFraming`·`+ClientWatch` 는 hyper 가
//! 대신한다. 차이점:
//! - 길이를 모르는 응답은 연결 종료 구분 대신 chunked 로 보낸다(잘림이 오류로 드러나는 점은 같다).
//! - reqwest 빌드에 압축 해제 기능이 없어 재생목록은 `Accept-Encoding: gzip` 으로 받아 직접 푼다(`gunzip_capped`).
//!   미디어는 `identity` 그대로다(본문·길이·범위를 손대지 않고 넘긴다).

pub mod byte_range;
pub mod routing;
mod server;
pub mod smp_token;
pub mod telemetry;
pub mod timeshift;
pub mod timeshift_ring;
pub mod transfer_diagnostics;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use cview_core::models::proxy_stats::ProxyNetworkStats;
use cview_core::utils::media_url_policy;
use thiserror::Error;
use tokio::task::JoinHandle;
use url::Url;

use crate::manifest::{ByteRange, HlsByteSpan};
use crate::policy::constants::proxy_defaults;
use crate::policy::playback_key_access::{CookieProvider, PlaybackCookie};
use smp_token::SmpSegmentTokenState;
use telemetry::{ProxyPerfWindow, ProxyTelemetry, SupplyGapCause};
use timeshift::{TIMESHIFT_PATH_PREFIX, TimeshiftBackend};
use transfer_diagnostics::{ProxyTransferDiagnostic, ProxyTransferTrace, TransferRecords};

/// 프록시 오류.
#[derive(Debug, Error)]
pub enum ProxyError {
    #[error("프록시 시작 시간 초과")]
    StartTimeout,
    #[error("허용되지 않은 미디어 호스트")]
    DisallowedHost,
    #[error("프록시 리스너를 열 수 없음: {0}")]
    Bind(#[from] std::io::Error),
    /// 리스너를 여는 사이 `stop()` 이 왔다 — 띄우지 않는다.
    #[error("프록시 시작이 취소됨")]
    Cancelled,
}

/// 테스트용 상류 대체 — 논리 URL(`https://cdn/...`)을 실제로 요청할 URL 로 바꾼다.
/// `Host` 헤더와 정책 판정은 늘 논리 URL 기준이다.
pub type UpstreamOverride = Arc<dyn Fn(&Url) -> Url + Send + Sync>;

/// 상류 인증 실패(연속 403) 콜백.
pub type AuthFailureHandler = Arc<dyn Fn() + Send + Sync>;

#[derive(Default)]
struct ProxyState {
    is_running: bool,
    port: u16,
    target_host: String,
    /// 띄울 때마다 새로 만드는 128비트 무작위 경로 토큰(16진 32자) — 모든 프록시 주소가 `/<토큰>/…` 로 시작한다.
    /// 같은 Mac 의 다른 프로세스·브라우저의 no-cors 요청(출처 머리 없음)은 포트를 찾아도 토큰을 몰라 403 이다.
    path_token: String,
    generation: u64,
    server: Option<JoinHandle<()>>,
}

/// 경로 토큰 바이트 수(128비트).
const PATH_TOKEN_BYTES: usize = 16;

/// 새 경로 토큰 — 운영체제 난수로 16바이트, 소문자 16진 32자.
fn new_path_token() -> String {
    use rand::TryRng;
    let mut bytes = [0u8; PATH_TOKEN_BYTES];
    // rand 0.10 의 SysRng(옛 OsRng) — 운영체제 난수를 그대로 쓴다. 실패는 0.8 OsRng::fill_bytes 처럼 패닉(토큰 없이 열지 않는다).
    rand::rngs::SysRng
        .try_fill_bytes(&mut bytes)
        .expect("운영체제 난수를 읽지 못했습니다");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 상수 시간 비교 — 길이는 비밀이 아니라 먼저 본다. 내용은 모든 바이트를 끝까지 비교해 어디서 틀렸는지 시간으로 새지 않게.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

struct SessionSlot {
    client: Option<reqwest::Client>,
    /// `stop()` 뒤에는 false — 정지 중 도착한 요청이 세션을 되살리지 않게.
    accepting: bool,
}

pub(crate) struct Inner {
    lifecycle: tokio::sync::Mutex<()>,
    state: Mutex<ProxyState>,
    session: Mutex<SessionSlot>,
    pub(crate) telemetry: ProxyTelemetry,
    records: TransferRecords,
    smp: Mutex<SmpSegmentTokenState>,
    timeshift: Mutex<Option<Arc<dyn TimeshiftBackend>>>,
    auth_failure: Mutex<Option<AuthFailureHandler>>,
    cookies: CookieProvider,
    upstream_override: Option<UpstreamOverride>,
    pub(crate) active_connections: Arc<AtomicUsize>,
    /// 이 재생에서 상류 연결 풀을 버린 횟수(재연결·잠자기 복귀·네트워크 복구) — 재생 정보 화면.
    session_resets: AtomicUsize,
    /// 지금 상류 세션의 HTTP 버전을 로그에 남겼는가 — 세션(연결 풀)을 새로 만들 때 되돌린다.
    http_version_logged: AtomicBool,
    epoch: Instant,
    /// 성능 로그에 붙일 이름(채널 ID 앞 6자) — 코디네이터가 단다.
    perf_tag: Mutex<String>,
}

impl Drop for Inner {
    /// 마지막 핸들이 정지 없이 사라졌다 — 받는 작업을 함께 끝낸다. 받는 작업은 약한 참조만 들고 있어 다음 연결이 올 때까지
    /// 깨지 않으므로, 예전엔 그동안 리스너(로컬 포트)와 작업이 남았다.
    fn drop(&mut self) {
        let state = self.state.get_mut().unwrap_or_else(|e| e.into_inner());
        if let Some(task) = state.server.take() {
            task.abort();
        }
    }
}

/// 살아 있는 프록시 목록 — 성능 로그 표본 루프가 10초마다 세그먼트 수신 요약을 꺼내 간다(약한 참조).
static PERF_REGISTRY: Mutex<Vec<std::sync::Weak<Inner>>> = Mutex::new(Vec::new());

/// 프록시를 성능 목록에 올린다. 죽은 약한 참조는 여기서도 걷어 낸다 — 예전엔 디버그 로그를 켰을 때만(take_perf_windows)
/// 걷어 내, 로그를 켜지 않은 사용자는 재생·채널 전환마다 죽은 `Weak<Inner>` 가 쌓이고 그 `ArcInner` 블록도 풀리지 않았다.
fn register_perf(inner: &Arc<Inner>) {
    let mut registry = lock(&PERF_REGISTRY);
    registry.retain(|w| w.strong_count() > 0);
    registry.push(Arc::downgrade(inner));
}

/// 성능 목록에 올라 있는 프록시 수(죽은 참조 포함) — 테스트용.
#[cfg(test)]
pub(crate) fn perf_registry_len() -> usize {
    lock(&PERF_REGISTRY).len()
}

/// 살아 있는 프록시마다 지난 창의 세그먼트 수신 요약(이름, 요약). 이 창에 일이 없던 프록시는 빠진다.
pub fn take_perf_windows() -> Vec<(String, ProxyPerfWindow)> {
    let mut registry = lock(&PERF_REGISTRY);
    registry.retain(|w| w.strong_count() > 0);
    registry
        .iter()
        .filter_map(|w| w.upgrade())
        .filter_map(|inner| {
            let window = inner.telemetry.take_perf_window()?;
            Some((lock(&inner.perf_tag).clone(), window))
        })
        .collect()
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 상류 응답 요약(타임시프트 레코더 fetch 용).
#[derive(Debug, Clone, PartialEq)]
pub struct UpstreamFetchResponse {
    pub status: u16,
    pub url: Option<Url>,
    pub content_range: Option<String>,
}

/// 로컬 스트림 프록시. 복제해도 같은 프록시를 가리킨다.
#[derive(Clone)]
pub struct LocalStreamProxy {
    pub(crate) inner: Arc<Inner>,
}

impl Default for LocalStreamProxy {
    fn default() -> Self {
        Self::new(Arc::new(Vec::new))
    }
}

impl LocalStreamProxy {
    /// `cookies` 는 요청 시점마다 현재 로그인 쿠키를 읽는다(키 URL 에만 붙는다).
    pub fn new(cookies: CookieProvider) -> Self {
        Self::build(cookies, None)
    }

    /// 상류를 대체한 프록시(테스트의 로컬 모의 CDN).
    pub fn with_upstream_override(cookies: CookieProvider, upstream: UpstreamOverride) -> Self {
        Self::build(cookies, Some(upstream))
    }

    fn build(cookies: CookieProvider, upstream_override: Option<UpstreamOverride>) -> Self {
        let proxy = Self {
            inner: Arc::new(Inner {
                lifecycle: tokio::sync::Mutex::new(()),
                state: Mutex::new(ProxyState::default()),
                session: Mutex::new(SessionSlot {
                    client: None,
                    accepting: true,
                }),
                telemetry: ProxyTelemetry::default(),
                records: TransferRecords::default(),
                smp: Mutex::new(SmpSegmentTokenState::default()),
                timeshift: Mutex::new(None),
                auth_failure: Mutex::new(None),
                cookies,
                upstream_override,
                active_connections: Arc::new(AtomicUsize::new(0)),
                session_resets: AtomicUsize::new(0),
                http_version_logged: AtomicBool::new(false),
                epoch: Instant::now(),
                perf_tag: Mutex::new(String::new()),
            }),
        };
        register_perf(&proxy.inner);
        proxy
    }

    /// 성능 로그 이름(채널 ID 앞 6자 등).
    pub fn set_perf_tag(&self, tag: &str) {
        *lock(&self.inner.perf_tag) = tag.to_string();
    }

    // MARK: - 상태

    pub fn port(&self) -> u16 {
        lock(&self.inner.state).port
    }

    pub fn target_host(&self) -> String {
        lock(&self.inner.state).target_host.clone()
    }

    /// 프록시 주소의 앞부분 `http://127.0.0.1:PORT/<토큰>` — 꺼져 있으면 `None`.
    /// 프록시 주소를 직접 만드는 곳은 모두 이것(또는 [`Self::proxy_url`])을 쓴다.
    pub fn local_base(&self) -> Option<String> {
        let s = lock(&self.inner.state);
        (s.is_running && s.port > 0 && !s.path_token.is_empty())
            .then(|| routing::proxy_base(s.port, &s.path_token))
    }

    /// 요청 경로에서 경로 토큰을 확인하고 떼어 낸다(`/<토큰>/나머지` → `/나머지`). 토큰이 없거나 틀리면 `None`.
    pub(crate) fn strip_path_token(&self, path: &str) -> Option<String> {
        let s = lock(&self.inner.state);
        routing::strip_path_token(path, &s.path_token).map(str::to_string)
    }

    pub fn is_running(&self) -> bool {
        lock(&self.inner.state).is_running
    }

    pub fn active_connections(&self) -> usize {
        self.inner.active_connections.load(Ordering::SeqCst)
    }

    /// 단조 시각(초).
    pub(crate) fn monotonic_now(&self) -> f64 {
        self.inner.epoch.elapsed().as_secs_f64()
    }

    pub fn set_on_upstream_auth_failure(&self, handler: Option<AuthFailureHandler>) {
        *lock(&self.inner.auth_failure) = handler;
    }

    pub(crate) fn notify_auth_failure(&self) {
        let handler = lock(&self.inner.auth_failure).clone();
        if let Some(h) = handler {
            h();
        }
    }

    pub(crate) fn current_cookies(&self) -> Vec<PlaybackCookie> {
        (self.inner.cookies)()
    }

    // MARK: - 수명

    /// 프록시를 `host` 대상으로 띄우고 포트를 돌려준다. 같은 호스트로 이미 돌고 있으면 그 포트,
    /// 다른 호스트면 멈추고 새로 띄운다. 동시 호출은 하나의 리스너로 합류한다.
    pub async fn start(&self, host: &str) -> Result<u16, ProxyError> {
        if !media_url_policy::is_allowed_host(host) {
            return Err(ProxyError::DisallowedHost);
        }
        let _guard = self.inner.lifecycle.lock().await;
        {
            let s = lock(&self.inner.state);
            // 받는 작업이 끝났으면(런타임 종료·예상 못 한 패닉) 같은 포트를 돌려주지 않는다 — 예전엔 `is_running` 만 믿어,
            // 죽은 포트로 재생목록을 계속 만들어 재연결이 모두 '연결 거부'로 끝났다. 아래에서 새 포트로 다시 띄운다.
            let alive = s.server.as_ref().is_some_and(|t| !t.is_finished());
            if s.is_running && s.target_host == host && s.port > 0 && alive {
                return Ok(s.port);
            }
            if s.is_running && !alive {
                tracing::warn!("Proxy: 받는 작업이 끝나 있어 새 포트로 다시 띄운다");
            }
        }
        self.stop_locked();
        // `stop()` 은 수명 잠금 없이 곧바로 끝난다 — 리스너를 여는 사이 정지가 왔는지 세대로 알아본다. 예전엔 재생을 시작하자마자
        // 닫으면(채널 바로 바꾸기·패인 닫기) 정지가 먼저 끝난 뒤 이 시작이 리스너를 띄워, 정지된 코디네이터의 프록시가 포트를
        // 연 채 남았다(받는 작업은 다음 연결이 올 때까지 끝나지 않았다).
        let stopped_at = lock(&self.inner.state).generation;
        let listener = tokio::time::timeout(
            Duration::from_secs(3),
            tokio::net::TcpListener::bind(("127.0.0.1", 0)),
        )
        .await
        .map_err(|_| ProxyError::StartTimeout)??;
        let port = listener.local_addr()?.port();
        if port == 0 {
            return Err(ProxyError::StartTimeout);
        }
        let generation = {
            let mut s = lock(&self.inner.state);
            if s.generation != stopped_at {
                tracing::info!("Proxy: 시작 중 정지 요청 — 리스너를 닫는다");
                return Err(ProxyError::Cancelled);
            }
            lock(&self.inner.session).accepting = true;
            s.generation = s.generation.wrapping_add(1);
            s.target_host = host.to_string();
            s.port = port;
            s.path_token = new_path_token();
            s.is_running = true;
            s.generation
        };
        let task = tokio::spawn(server::accept_loop(
            Arc::downgrade(&self.inner),
            listener,
            generation,
        ));
        {
            // [57차 R] 세대를 올린 뒤 작업을 넣기 전 사이에 `stop()` 이 끝나면(다른 작업자 스레드) 정지는 넣기 전의 빈 자리만
            //   비웠다 — 예전엔 여기서 살아 있는 받는 작업을 초기화된 상태에 넣고 `Ok(port)` 를 돌려 포트가 열린 채 남았다.
            let mut s = lock(&self.inner.state);
            if s.generation != generation {
                drop(s);
                task.abort();
                tracing::info!("Proxy: 시작 직후 정지 요청 — 리스너를 닫는다");
                return Err(ProxyError::Cancelled);
            }
            s.server = Some(task);
        }
        tracing::info!("Proxy started: localhost:{port}");
        Ok(port)
    }

    /// 리스너·연결·상류 세션을 닫고 기록과 계측을 비운다.
    pub fn stop(&self) {
        self.stop_locked();
    }

    fn stop_locked(&self) {
        let server = {
            let mut s = lock(&self.inner.state);
            let next = s.generation.wrapping_add(1);
            let server = s.server.take();
            *s = ProxyState {
                generation: next,
                ..Default::default()
            };
            server
        };
        if let Some(task) = server {
            // 리스너와 연결 태스크(JoinSet)가 함께 내려간다.
            task.abort();
        }
        {
            let mut slot = lock(&self.inner.session);
            slot.client = None;
            slot.accepting = false;
        }
        self.detach_timeshift();
        {
            let mut smp = lock(&self.inner.smp);
            smp.token = None;
            smp.logged_attach = false;
        }
        self.inner.telemetry.reset_consecutive_403();
        self.reset_network_stats();
        self.inner.session_resets.store(0, Ordering::Relaxed);
        *lock(&self.inner.auth_failure) = None;
        tracing::info!("Proxy stopped, session invalidated");
    }

    /// 상류 세션만 리셋 — 오래된 연결 풀 정리(재연결 시).
    pub fn reset_session(&self) {
        if lock(&self.inner.session).client.take().is_some() {
            self.inner.session_resets.fetch_add(1, Ordering::Relaxed);
        }
        self.inner.telemetry.reset_consecutive_403();
        tracing::info!("Proxy session reset — stale connections cleared");
    }

    /// 상류 클라이언트 get-or-create. 정지된 프록시면 `None` (세션을 되살리지 않는다).
    pub fn upstream_client(&self) -> Option<reqwest::Client> {
        let mut slot = lock(&self.inner.session);
        if !slot.accepting {
            return None;
        }
        if slot.client.is_none() {
            slot.client = Some(self.make_client());
            self.inner
                .http_version_logged
                .store(false, Ordering::Relaxed);
        }
        slot.client.clone()
    }

    /// 이 재생에서 상류 연결 풀을 버린 횟수(만들어진 풀을 실제로 버린 것만).
    pub fn upstream_session_resets(&self) -> usize {
        self.inner.session_resets.load(Ordering::Relaxed)
    }

    /// 상류 세션이 만들어져 있는가(진단용).
    pub fn has_session(&self) -> bool {
        lock(&self.inner.session).client.is_some()
    }

    /// 상류가 실제로 쓰는 HTTP 버전을 세션당 한 번만 남긴다 — HTTP/2 면 여러 요청이 연결 하나를 같이 써, 그 연결이 죽으면
    /// 모든 요청이 함께 멈춘다. 멈춤 로그를 읽을 때 어느 쪽인지 가리려고. 이번에 남겼으면 true.
    pub(crate) fn note_upstream_version(&self, version: http::Version, url: &Url) -> bool {
        // 요청마다 지나는 길이라 이미 남겼으면 읽기 한 번으로 끝낸다.
        let logged = &self.inner.http_version_logged;
        if logged.load(Ordering::Relaxed) || logged.swap(true, Ordering::Relaxed) {
            return false;
        }
        tracing::debug!("Proxy: 상류 {version:?} [{}]", url.host_str().unwrap_or(""));
        true
    }

    fn make_client(&self) -> reqwest::Client {
        self.client_builder().build().unwrap_or_default()
    }

    /// 상류 클라이언트 설정 — 테스트가 같은 설정에 HTTP/2 만 강제해 쓰려고 따로 둔다.
    fn client_builder(&self) -> reqwest::ClientBuilder {
        // 자동 압축 해제를 끈다 — 워크스페이스 reqwest 의 gzip·brotli 기능이 켜져도 미디어는 바이트 그대로(길이·범위
        // 유지), 재생목록 gzip 은 complete_playlist 가 상한을 걸어 직접 푼다(gunzip_capped).
        let mut builder = reqwest::Client::builder()
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs_f64(proxy_defaults::REQUEST_TIMEOUT))
            .read_timeout(Duration::from_secs_f64(
                proxy_defaults::UPSTREAM_REQUEST_TIMEOUT,
            ))
            .timeout(Duration::from_secs_f64(proxy_defaults::RESOURCE_TIMEOUT))
            // HTTP/2 는 연결 하나를 모든 요청이 같이 쓴다 — 닫히지 않은 채 응답만 끊긴 연결을 hls.js 의 재시도가 계속 다시 써,
            // API 는 정상인데 영상만 1분 넘게 멈췄다(2026-12 로그 66~70초). 5초 동안 아무것도 받지 못하면 ping 을 보내고
            // 4초 안에 답이 없으면 연결을 버려 다음 요청이 새 연결로 나가게 한다. 받는 중인 느린 연결에는 ping 을 보내지 않고,
            // 열린 요청이 없으면 쉰다(`while_idle` 을 켜지 않는다 — 로딩을 멈춘 멀티라이브 패인까지 5초마다 깨우지 않게).
            .http2_keep_alive_interval(Duration::from_secs_f64(proxy_defaults::HTTP2_PING_INTERVAL))
            .http2_keep_alive_timeout(Duration::from_secs_f64(proxy_defaults::HTTP2_PING_TIMEOUT))
            .pool_max_idle_per_host(proxy_defaults::MAX_CONNECTIONS_PER_HOST);
        if self.inner.upstream_override.is_some() {
            builder = builder.no_proxy();
        }
        builder
    }

    /// 논리 URL → 실제 요청 URL.
    pub(crate) fn physical_url(&self, logical: &Url) -> Url {
        match &self.inner.upstream_override {
            Some(f) => f(logical),
            None => logical.clone(),
        }
    }

    // MARK: - URL 변환

    /// 원본 URL 을 프록시 URL 로. 프록시가 꺼져 있거나 허용 외 URL 이면 그대로.
    /// 켜 둔 프록시의 받는 작업이 끝나 있으면 같은 대상 호스트로 새 포트에 다시 띄운다. 다시 띄웠으면 true.
    /// 재연결이 주소를 만들기 전에 부른다 — 예전엔 죽은 포트로 계속 재연결해 모두 '연결 거부'로 끝났다.
    pub async fn restart_if_dead(&self) -> bool {
        let host = {
            let s = lock(&self.inner.state);
            let alive = s.server.as_ref().is_some_and(|t| !t.is_finished());
            if !s.is_running || alive {
                return false;
            }
            s.target_host.clone()
        };
        self.start(&host).await.is_ok()
    }

    pub fn proxy_url(&self, original: &Url) -> Url {
        let (running, base, host) = {
            let s = lock(&self.inner.state);
            (
                s.is_running && s.port > 0 && !s.path_token.is_empty(),
                routing::proxy_base(s.port, &s.path_token),
                s.target_host.clone(),
            )
        };
        if !running {
            return original.clone();
        }
        routing::proxy_url(original, &base, &host)
            .and_then(|s| Url::parse(&s).ok())
            .unwrap_or_else(|| original.clone())
    }

    pub fn needs_proxy(url: &Url) -> bool {
        media_url_policy::allows(url)
    }

    /// 재생목록 본문을 재작성한다. `#EXTM3U` 로 시작하지 않으면 `None`.
    pub fn rewritten_playlist(
        &self,
        data: &[u8],
        request_url: &Url,
        response_url: Option<&Url>,
    ) -> Option<Vec<u8>> {
        let text = std::str::from_utf8(data).ok()?;
        let first = text.split(['\n', '\r']).next().unwrap_or("");
        if first != "#EXTM3U" {
            return None;
        }
        if let Some(rec) = self.timeshift_backend() {
            rec.observe_playlist(text, request_url, true, response_url);
        }
        let (base, host) = {
            let s = lock(&self.inner.state);
            (
                routing::proxy_base(s.port, &s.path_token),
                s.target_host.clone(),
            )
        };
        let base_path = routing::playlist_base_path(request_url.as_str(), response_url, &host);
        let final_url = response_url.unwrap_or(request_url);
        let response_proxy = self.proxy_url(final_url).to_string();
        Some(
            routing::rewrite_playlist_for_proxy(
                text,
                &base,
                &base_path,
                Some(&response_proxy),
                &host,
            )
            .into_bytes(),
        )
    }

    // MARK: - SMP 토큰

    /// 타임머신 스트림이면 켠다. 켜고 끌 때마다 저장한 토큰을 비운다.
    pub fn set_smp_segment_token_rewrite(&self, enabled: bool) {
        *lock(&self.inner.smp) = SmpSegmentTokenState::new(enabled);
    }

    pub fn apply_smp_segment_token(&self, url: Url) -> Url {
        lock(&self.inner.smp).apply_owned(url)
    }

    // MARK: - 계측

    pub fn network_stats(&self) -> ProxyNetworkStats {
        self.inner
            .telemetry
            .network_stats(self.active_connections() as i64)
    }

    pub fn reset_network_stats(&self) {
        self.inner.records.clear();
        self.inner.telemetry.reset();
    }

    pub fn transfer_diagnostics(&self) -> Vec<ProxyTransferDiagnostic> {
        self.inner.records.snapshot()
    }

    /// 최근 전송 기록의 개수·결과별 수 — 기록을 복제하지 않는다(재생 정보 칸 1초 폴).
    pub fn transfer_summary(&self) -> transfer_diagnostics::TransferRecordsSummary {
        self.inner.records.summary()
    }

    /// 세그먼트 요청 도착(계측) — `now` 는 단조 초.
    pub fn note_segment_request_arrived(&self, now: f64) -> Option<SupplyGapCause> {
        self.inner.telemetry.note_segment_request_arrived(now)
    }

    /// 요청 하나의 전송 기록 — 끝나면 보관소에 넣는다. `pub` 은 측정 예제(`player_probe`)가 요청당 경로를 재려고.
    pub fn make_transfer_trace(&self, kind: &str) -> Arc<ProxyTransferTrace> {
        let generation = lock(&self.inner.state).generation;
        let weak = Arc::downgrade(&self.inner);
        Arc::new(ProxyTransferTrace::new(
            generation,
            kind,
            Arc::new(move |record| {
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                if lock(&inner.state).generation != generation {
                    return;
                }
                // 로그 줄은 디버그 로그가 켜졌을 때만 만든다 — 예전엔 요청마다 레코드(문자열 2개·배열)를 로그용으로 한 번 더 복제했다.
                let for_log = tracing::enabled!(tracing::Level::DEBUG).then(|| record.clone());
                if let (true, Some(record)) = (inner.records.insert(record), for_log) {
                    tracing::debug!(
                        "ProxyTransfer id={} kind={} status={} outcome={} header={} body={} drain={} received={} enqueued={} processed={} peakPending={}",
                        record.id,
                        record.kind,
                        record.status,
                        record.outcome,
                        record.header_wait,
                        record.body_time,
                        record.send_drain_time,
                        record.upstream_bytes,
                        record.enqueued_bytes,
                        record.processed_bytes,
                        record.peak_pending_bytes
                    );
                }
            }),
        ))
    }

    // MARK: - 타임시프트

    pub fn timeshift_backend(&self) -> Option<Arc<dyn TimeshiftBackend>> {
        lock(&self.inner.timeshift).clone()
    }

    /// 레코더를 붙인다. 이미 붙어 있으면 그것을 멈추고 교체한다.
    pub fn attach_timeshift(&self, backend: Arc<dyn TimeshiftBackend>) {
        let previous = lock(&self.inner.timeshift).replace(backend);
        if let Some(p) = previous {
            p.stop();
        }
    }

    /// 레코더를 떼고 멈춘다.
    pub fn detach_timeshift(&self) {
        let previous = lock(&self.inner.timeshift).take();
        if let Some(p) = previous {
            p.stop();
        }
    }

    /// hls.js 에 줄 로컬 재생목록 URL. `start_offset` 은 엣지 기준 몇 초 전에서 시작할지.
    pub fn timeshift_playlist_url(&self, start_offset: f64) -> Option<Url> {
        let base = self.local_base()?;
        let backend = self.timeshift_backend()?;
        Url::parse(&format!(
            "{base}{TIMESHIFT_PATH_PREFIX}{}/index.m3u8?start={:.3}",
            backend.session_id(),
            start_offset.max(0.0)
        ))
        .ok()
    }

    /// 레코더의 상류 요청 — hls.js 요청과 같은 헤더·같은 세션.
    pub async fn upstream_fetch(
        &self,
        url: &Url,
        byte_range: Option<ByteRange>,
    ) -> (Option<Vec<u8>>, UpstreamFetchResponse) {
        let failed = UpstreamFetchResponse {
            status: 0,
            url: None,
            content_range: None,
        };
        if !media_url_policy::allows(url) {
            return (None, failed);
        }
        let range = match byte_range {
            Some(r) => {
                match HlsByteSpan::validated(r.length, Some(r.offset.unwrap_or(0))).range_header() {
                    Some(h) => Some(h),
                    None => return (None, failed),
                }
            }
            None => None,
        };
        let Some(client) = self.upstream_client() else {
            return (None, failed);
        };
        match server::send_upstream(self, &client, url, range.as_deref(), false).await {
            Ok((resp, final_url)) => {
                let status = resp.status().as_u16();
                let content_range = resp
                    .headers()
                    .get(http::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);
                let body = read_capped(resp, timeshift::MAX_TEE_RESERVE).await;
                (
                    body,
                    UpstreamFetchResponse {
                        status,
                        url: Some(final_url),
                        content_range,
                    },
                )
            }
            Err(_) => (None, failed),
        }
    }
}

/// 응답 본문을 `max` 바이트까지만 받는다 — 넘거나(알린 길이든 받은 양이든) 받다 끊기면 `None`.
async fn read_capped(mut resp: reqwest::Response, max: usize) -> Option<Vec<u8>> {
    if resp.content_length().is_some_and(|len| len > max as u64) {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        cview_core::utils::traffic::add_received(chunk.len());
        if chunk.len() > max - body.len() {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(body)
}

#[cfg(test)]
mod tests;
