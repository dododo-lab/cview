//! HTTP 전송 추상화 — Swift `ChzzkAPIClient` 의 `URLSession` / 주입 `transport` 클로저 대응.
//!
//! 테스트는 [`HttpTransport`] 를 구현한 가짜 전송을 넣어 실제 네트워크 없이 클라이언트 동작을 검증한다.
//! 기본 구현은 [`ReqwestTransport`] (rustls).
//!
//! TODO(cert-pinning): `Sources/CViewNetworking/CertificatePinningDelegate.swift` 의 SPKI 핀닝은
//! 아직 포팅하지 않았다. rustls 의 사용자 정의 `ServerCertVerifier` 로 옮겨야 한다.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use cview_core::protocols::HttpMethod;
use url::Url;

use crate::constants::api_defaults;
use crate::gate::RequestLane;
use crate::headers;

/// 보낼 요청.
#[derive(Clone, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: HttpMethod,
    pub url: Url,
    /// 헤더 (이름 대소문자 무시, 같은 이름은 [`HttpRequest::set_header`] 로 덮어쓴다).
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    /// 요청별 타임아웃. `None` 이면 Swift `URLRequest` 기본값(60초)으로 보고 클라이언트 상한을 적용한다.
    pub timeout: Option<Duration>,
    /// 응답 본문 상한(바이트). 넘으면 [`TransportError::Other`] 로 끊는다 — `Content-Length` 가 넘으면 받기 전에,
    /// 없거나 틀리면 받는 도중에. `None` 이면 상한 없음.
    pub max_body: Option<usize>,
    /// 요청 게이트에서 서는 줄. 전송 자체에는 쓰지 않는다.
    pub lane: RequestLane,
    /// 어떤 연결로 보낼지 — 제3자가 정한 광고 주소는 연결할 IP 까지 확인한다.
    pub route: RequestRoute,
}

/// 요청을 보낼 연결의 종류.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RequestRoute {
    /// 앱이 정한 주소(치지직·네이버 API 등).
    #[default]
    Default,
    /// 광고 문서(VAST) — https 공용 주소만, 리다이렉트도 https 로만 [`MAX_AD_DOCUMENT_REDIRECTS`]회까지.
    AdDocument,
    /// 광고 추적 — http(s) 공용 주소만.
    AdTracking,
}

impl RequestRoute {
    /// 이 연결로 `url` 에 가도 되는가(첫 요청과 리다이렉트 대상 모두). 이름이 풀린 IP 는 [`PublicOnlyResolver`] 가 본다.
    /// 순수 함수.
    fn allows(self, url: &Url) -> bool {
        match self {
            RequestRoute::Default => true,
            RequestRoute::AdDocument => url.scheme() == "https" && redirect_allowed(url),
            RequestRoute::AdTracking => redirect_allowed(url),
        }
    }

    /// 리다이렉트로 `url` 에 가도 되는가. 앱이 정한 주소에서 시작한 요청은 로그인 쿠키를 실을 수 있어, https 로만 네이버 쪽
    /// 호스트([`TRUSTED_REDIRECT_DOMAINS`])로만 따라간다 — http 로 내려가거나 사설망으로 풀리는 이름으로 가지 않는다. 순수 함수.
    fn allows_redirect(self, url: &Url) -> bool {
        redirect_allowed(url)
            && match self {
                RequestRoute::Default => url.scheme() == "https" && is_trusted_host(url),
                RequestRoute::AdDocument | RequestRoute::AdTracking => self.allows(url),
            }
    }

    fn max_redirects(self) -> usize {
        match self {
            RequestRoute::AdDocument => MAX_AD_DOCUMENT_REDIRECTS,
            RequestRoute::Default | RequestRoute::AdTracking => MAX_REDIRECTS,
        }
    }
}

/// 헤더는 이름만, 주소는 질의 없이 — 쿠키·인증 토큰·서명이 진단 글에 남지 않게.
impl std::fmt::Debug for HttpRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let headers: Vec<&str> = self.headers.iter().map(|(name, _)| name.as_str()).collect();
        f.debug_struct("HttpRequest")
            .field("method", &self.method)
            .field(
                "url",
                &format_args!("{}{}", self.url.host_str().unwrap_or(""), self.url.path()),
            )
            .field("headers", &headers)
            .field("body_len", &self.body.as_ref().map(Vec::len))
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

impl HttpRequest {
    pub fn new(method: HttpMethod, url: Url) -> Self {
        Self {
            method,
            url,
            headers: Vec::new(),
            body: None,
            timeout: None,
            max_body: None,
            lane: RequestLane::Foreground,
            route: RequestRoute::Default,
        }
    }

    /// 헤더를 설정한다(기존 같은 이름은 지운다). `value` 가 `None` 이면 지우기만 한다.
    pub fn set_header(&mut self, name: &str, value: Option<&str>) {
        self.headers.retain(|(n, _)| !n.eq_ignore_ascii_case(name));
        if let Some(v) = value {
            self.headers.push((name.to_string(), v.to_string()));
        }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// 받은 응답.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn new(status: u16, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: body.into(),
        }
    }

    pub fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_string(), value.to_string()));
        self
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// 전송 오류 — Swift `URLError` 코드 분류 대응.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TransportError {
    /// `.cancelled`
    #[error("cancelled")]
    Cancelled,
    /// `.timedOut` — 재시도 대상.
    #[error("timed out: {0}")]
    TimedOut(String),
    /// `.networkConnectionLost` — 재시도 대상.
    #[error("connection lost: {0}")]
    ConnectionLost(String),
    /// `.notConnectedToInternet`
    #[error("not connected to internet")]
    NotConnected,
    #[error("{0}")]
    Other(String),
}

impl TransportError {
    /// 짧은 종류 이름(디버그 로그용).
    pub fn kind(&self) -> &'static str {
        match self {
            TransportError::Cancelled => "cancelled",
            TransportError::TimedOut(_) => "timeout",
            TransportError::ConnectionLost(_) => "connection_lost",
            TransportError::NotConnected => "not_connected",
            TransportError::Other(_) => "other",
        }
    }
}

/// HTTP 전송.
#[async_trait]
pub trait HttpTransport: Send + Sync {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError>;

    /// 연결 풀을 비운다(잠에서 깨어남·네트워크 전환 뒤 반쯤 열린 낡은 연결 버리기). 진행 중 요청은 그대로 끝난다.
    /// 비울 풀이 없거나 다시 만들지 못했으면 `false`. 기본 구현은 아무것도 하지 않는다(가짜 전송).
    fn reset_connections(&self) -> bool {
        false
    }
}

/// reqwest(rustls) 기반 기본 전송.
///
/// 세션 기본 헤더(User-Agent·Accept·Accept-Language·Referer·Origin)를 붙인다. `Accept-Encoding` 은 reqwest 가
/// 지원하는 압축만 스스로 협상하도록 두었다(원본은 `gzip, deflate, br` 고정).
/// 쿠키 저장소는 쓰지 않는다 — 쿠키는 요청마다 명시적으로 붙이므로, soft-auth 401 재시도에서
/// `Cookie` 헤더를 지우면 그대로 비인증 요청이 된다(Swift 의 `httpShouldHandleCookies = false`).
///
/// 내부 클라이언트는 [`HttpTransport::reset_connections`] 로 새것으로 바꿔 끼울 수 있다(복제본끼리 공유).
#[derive(Debug, Clone)]
pub struct ReqwestTransport {
    client: Arc<RwLock<reqwest::Client>>,
    /// 풀을 비울 때 새 클라이언트를 만드는 함수. [`ReqwestTransport::with_client`] 로 받은 클라이언트는 설정을 몰라
    /// 다시 만들지 않는다(`None`).
    rebuild: Option<fn() -> Result<reqwest::Client, reqwest::Error>>,
    /// 광고 전용 클라이언트 — 광고를 처음 부를 때 만든다. 주입받은 클라이언트를 쓰는 전송도 광고는 늘 이것으로 보낸다.
    ads: Arc<Mutex<AdClients>>,
}

/// 광고 전용 클라이언트([`RequestRoute`] 마다 하나 — 리다이렉트 규칙은 클라이언트에 붙는다).
#[derive(Debug, Default)]
struct AdClients {
    document: Option<reqwest::Client>,
    tracking: Option<reqwest::Client>,
}

/// 광고 전용 DNS 리졸버 — 풀린 주소가 모두 공용 IP 일 때만 연결하게 한다. 연결은 여기서 돌려준 주소로만 하므로,
/// 검사와 연결 사이에 답이 바뀌는 DNS 리바인딩도 통하지 않는다.
#[derive(Debug)]
struct PublicOnlyResolver;

impl reqwest::dns::Resolve for PublicOnlyResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            // 포트 0 — reqwest 가 주소의 포트로 바꿔 넣는다.
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            let addrs = public_addrs_only(found).inspect_err(|_| {
                tracing::warn!(
                    host = name.as_str(),
                    "광고 주소가 공용 IP 로 풀리지 않아 막음"
                )
            })?;
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// 풀린 주소가 하나 이상이고 모두 공용 IP 일 때만 그대로 돌려준다 — 하나라도 사설·로컬이면 전부 버린다. 순수 함수.
fn public_addrs_only(addrs: Vec<SocketAddr>) -> std::io::Result<Vec<SocketAddr>> {
    if !addrs.is_empty()
        && addrs
            .iter()
            .all(|a| crate::client_ads::is_public_ip(a.ip()))
    {
        Ok(addrs)
    } else {
        Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "공용 인터넷 주소가 아닙니다",
        ))
    }
}

/// 광고 전용 클라이언트. 환경 변수의 프록시를 쓰지 않는다 — 프록시가 이름을 풀면 여기서 IP 를 확인할 수 없다.
fn build_ad_client(route: RequestRoute) -> Result<reqwest::Client, reqwest::Error> {
    client_builder(route)
        .dns_resolver(Arc::new(PublicOnlyResolver))
        .no_proxy()
        .build()
}

/// 기본 전송의 reqwest 클라이언트.
fn build_default_client() -> Result<reqwest::Client, reqwest::Error> {
    client_builder(RequestRoute::Default).build()
}

fn client_builder(route: RequestRoute) -> reqwest::ClientBuilder {
    use reqwest::header::{
        ACCEPT, ACCEPT_LANGUAGE, HeaderMap, HeaderValue, ORIGIN, REFERER, USER_AGENT,
    };
    let mut defaults = HeaderMap::new();
    defaults.insert(
        USER_AGENT,
        HeaderValue::from_static(headers::CHROME_USER_AGENT),
    );
    defaults.insert(ACCEPT, HeaderValue::from_static("application/json"));
    defaults.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("ko-KR,ko;q=0.9"));
    defaults.insert(REFERER, HeaderValue::from_static(headers::API_REFERER));
    defaults.insert(ORIGIN, HeaderValue::from_static(headers::CHZZK_ORIGIN));
    reqwest::Client::builder()
        .default_headers(defaults)
        .connect_timeout(Duration::from_secs_f64(api_defaults::REQUEST_TIMEOUT))
        .timeout(Duration::from_secs_f64(api_defaults::RESOURCE_TIMEOUT))
        .pool_max_idle_per_host(6)
        // 네트워크가 바뀐 뒤 반쯤 열린 낡은 연결을 오래 붙들지 않게 — 유휴 30초면 버리고, 살아 있는 연결도 15초마다 확인한다.
        .pool_idle_timeout(Duration::from_secs(POOL_IDLE_TIMEOUT_SECS))
        .tcp_keepalive(Duration::from_secs(TCP_KEEPALIVE_SECS))
        .redirect(reqwest::redirect::Policy::custom(
            move |attempt| match redirect_step(route, attempt.previous().len(), attempt.url()) {
                RedirectStep::TooMany => attempt.error("리다이렉트가 너무 많습니다"),
                RedirectStep::Follow => attempt.follow(),
                RedirectStep::Stop => {
                    tracing::warn!("허용하지 않는 곳으로 가는 리다이렉트를 따르지 않음");
                    attempt.stop()
                }
            },
        ))
}

/// 리다이렉트 하나를 어떻게 할지.
#[derive(Debug, PartialEq, Eq)]
enum RedirectStep {
    Follow,
    Stop,
    TooMany,
}

/// `nth` 번째(1부터) 리다이렉트로 `url` 에 갈지. reqwest 의 `previous()` 는 첫 주소를 포함해 그 길이가 곧 몇 번째인지다.
/// 순수 함수.
fn redirect_step(route: RequestRoute, nth: usize, url: &Url) -> RedirectStep {
    if nth > route.max_redirects() {
        RedirectStep::TooMany
    } else if route.allows_redirect(url) {
        RedirectStep::Follow
    } else {
        RedirectStep::Stop
    }
}

/// 유휴 연결을 풀에 남겨 둘 시간(초).
const POOL_IDLE_TIMEOUT_SECS: u64 = 30;
/// TCP keepalive 간격(초).
const TCP_KEEPALIVE_SECS: u64 = 15;

impl ReqwestTransport {
    pub fn new() -> Result<Self, reqwest::Error> {
        Ok(Self {
            client: Arc::new(RwLock::new(build_default_client()?)),
            rebuild: Some(build_default_client),
            ads: Arc::default(),
        })
    }

    pub fn with_client(client: reqwest::Client) -> Self {
        Self {
            client: Arc::new(RwLock::new(client)),
            rebuild: None,
            ads: Arc::default(),
        }
    }

    /// `route` 로 보낼 클라이언트. 광고 전용 클라이언트를 만들지 못하면 보통 클라이언트로 대신하지 않고 실패한다.
    fn client_for(&self, route: RequestRoute) -> Result<reqwest::Client, TransportError> {
        if route == RequestRoute::Default {
            return Ok(self.current());
        }
        let mut ads = self.ads.lock().unwrap_or_else(|e| e.into_inner());
        let slot = if route == RequestRoute::AdDocument {
            &mut ads.document
        } else {
            &mut ads.tracking
        };
        if let Some(client) = slot {
            return Ok(client.clone());
        }
        let client = build_ad_client(route).map_err(map_reqwest_error)?;
        Ok(slot.insert(client).clone())
    }

    /// 지금 쓰는 클라이언트(복제는 싸다 — 내부가 `Arc`).
    fn current(&self) -> reqwest::Client {
        self.client
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

/// 보통 요청이 리다이렉트로 갈 수 있는 도메인(하위 도메인 포함).
const TRUSTED_REDIRECT_DOMAINS: [&str; 3] = ["naver.com", "pstatic.net", "navercdn.com"];

fn is_trusted_host(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        TRUSTED_REDIRECT_DOMAINS.iter().any(|domain| {
            host.strip_suffix(domain)
                .is_some_and(|head| head.is_empty() || head.ends_with('.'))
        })
    })
}

/// 리다이렉트 최대 횟수(reqwest 기본값과 같다).
const MAX_REDIRECTS: usize = 10;
/// 광고 문서(VAST)의 리다이렉트 최대 횟수.
const MAX_AD_DOCUMENT_REDIRECTS: usize = 3;

/// 따라가도 되는 리다이렉트 대상 — http(s) 이고 루프백·사설·링크 로컬 주소가 아닌 곳. 광고 서버처럼 외부가 정한
/// 주소를 받을 때 공개 서버가 내부망(공유기 관리 화면·로컬 프록시 등)으로 돌려보내지 못하게. 순수 함수.
pub fn redirect_allowed(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && crate::client_ads::is_public_ad_url(url)
}

fn to_reqwest_method(method: HttpMethod) -> reqwest::Method {
    match method {
        HttpMethod::Get => reqwest::Method::GET,
        HttpMethod::Post => reqwest::Method::POST,
        HttpMethod::Put => reqwest::Method::PUT,
        HttpMethod::Delete => reqwest::Method::DELETE,
    }
}

fn map_reqwest_error(e: reqwest::Error) -> TransportError {
    // 오류 글은 로그와 화면에 나간다 — 주소의 질의(재생 열쇠 등)가 실리지 않게 떼어 낸다. 어느 요청인지는 부르는 쪽이 경로로 적는다.
    let e = e.without_url();
    if e.is_timeout() {
        TransportError::TimedOut(e.to_string())
    } else if is_offline_error(&e) {
        // 예전엔 이 분기가 없어 오프라인(DNS 실패·네트워크 없음)도 연결 끊김으로 보고 재시도 예산을 다 썼다.
        TransportError::NotConnected
    } else if e.is_connect() || e.is_request() {
        TransportError::ConnectionLost(e.to_string())
    } else {
        TransportError::Other(e.to_string())
    }
}

/// 오류 source 체인에 "인터넷이 없다"는 원인이 있는가 — 이름 풀이 실패(hyper-util `ConnectError("dns error")`)나
/// io `NetworkUnreachable`·`HostUnreachable`·`AddrNotAvailable`. 순수 함수.
pub(crate) fn is_offline_error(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(error);
    let mut depth = 0;
    while let Some(err) = current {
        if let Some(io) = err.downcast_ref::<std::io::Error>()
            && matches!(
                io.kind(),
                std::io::ErrorKind::NetworkUnreachable
                    | std::io::ErrorKind::HostUnreachable
                    | std::io::ErrorKind::AddrNotAvailable
            )
        {
            return true;
        }
        if err.to_string() == "dns error" {
            return true;
        }
        depth += 1;
        if depth > 16 {
            break;
        }
        current = err.source();
    }
    false
}

/// 본문 상한 검사 — 알려진 길이(`Content-Length`)나 지금까지 받은 양이 `max` 를 넘는지. 순수 함수.
fn body_too_large(content_length: Option<u64>, received: usize, max: usize) -> bool {
    content_length.is_some_and(|n| n > max as u64) || received > max
}

fn too_large(max: usize) -> TransportError {
    TransportError::Other(format!("응답이 너무 큽니다(상한 {max} 바이트)"))
}

#[async_trait]
impl HttpTransport for ReqwestTransport {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        if !request.route.allows(&request.url) {
            return Err(TransportError::Other(
                "허용하지 않는 광고 주소입니다".into(),
            ));
        }
        let mut builder = self
            .client_for(request.route)?
            .request(to_reqwest_method(request.method), request.url);
        for (name, value) in &request.headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        if let Some(body) = request.body {
            builder = builder.body(body);
        }
        if let Some(timeout) = request.timeout {
            builder = builder.timeout(timeout);
        }
        let response = builder.send().await.map_err(map_reqwest_error)?;
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .filter_map(|(k, v)| {
                v.to_str()
                    .ok()
                    .map(|v| (k.as_str().to_string(), v.to_string()))
            })
            .collect();
        let body = match request.max_body {
            None => response.bytes().await.map_err(map_reqwest_error)?.to_vec(),
            Some(max) => {
                if body_too_large(response.content_length(), 0, max) {
                    return Err(too_large(max));
                }
                let mut response = response;
                let mut body = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(map_reqwest_error)? {
                    if body_too_large(None, body.len() + chunk.len(), max) {
                        cview_core::utils::traffic::add_received(body.len() + chunk.len());
                        return Err(too_large(max));
                    }
                    body.extend_from_slice(&chunk);
                }
                body
            }
        };
        cview_core::utils::traffic::add_received(body.len());
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }

    fn reset_connections(&self) -> bool {
        let Some(rebuild) = self.rebuild else {
            return false;
        };
        match rebuild() {
            Ok(fresh) => {
                // 옛 클라이언트는 진행 중 요청이 끝나면(마지막 복제가 drop 되면) 풀과 함께 사라진다.
                *self.client.write().unwrap_or_else(|e| e.into_inner()) = fresh;
                // 광고 클라이언트는 다음 광고 때 새로 만든다.
                *self.ads.lock().unwrap_or_else(|e| e.into_inner()) = AdClients::default();
                true
            }
            Err(e) => {
                tracing::warn!("연결 풀을 새로 만들지 못함: {e}");
                false
            }
        }
    }
}

#[cfg(test)]
mod tests {
    /// 요청을 진단 글로 찍어도 쿠키·토큰·주소의 질의가 남지 않는다.
    #[test]
    fn request_debug_hides_credentials() {
        let url = url::Url::parse("https://api.example/v1/x?token=q-secret").unwrap();
        let mut req = super::HttpRequest::new(cview_core::protocols::HttpMethod::Post, url);
        req.set_header("Cookie", Some("NID_AUT=c-secret"));
        req.set_header("Authorization", Some("Bearer h-secret"));
        req.body = Some(b"b-secret".to_vec());
        let text = format!("{req:?}");
        assert!(!text.contains("secret"), "{text}");
        assert!(
            text.contains("api.example/v1/x") && text.contains("Cookie"),
            "{text}"
        );
    }

    #[test]
    fn body_limit_checks_length_and_received() {
        use super::body_too_large;
        assert!(!body_too_large(None, 0, 10));
        assert!(!body_too_large(Some(10), 10, 10));
        assert!(
            body_too_large(Some(11), 0, 10),
            "Content-Length 가 넘으면 받기 전에 끊는다"
        );
        assert!(
            body_too_large(None, 11, 10),
            "길이를 몰라도 받은 양이 넘으면 끊는다"
        );
        assert!(
            body_too_large(Some(5), 11, 10),
            "Content-Length 가 틀려도 받은 양으로 끊는다"
        );
    }

    /// 로컬 서버 — `/len` 은 Content-Length 로 큰 본문을, `/chunked` 는 길이 없이 큰 본문을, `/small` 은 작은 본문을 준다.
    async fn body_server() -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
                    let big = vec![b'x'; 64 * 1024];
                    let mut out = Vec::new();
                    match path.as_str() {
                        "/len" => {
                            out.extend_from_slice(b"HTTP/1.1 200 OK\r\nContent-Length: 65536\r\nConnection: close\r\n\r\n");
                            out.extend_from_slice(&big);
                        }
                        "/chunked" => {
                            out.extend_from_slice(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
                            for part in big.chunks(4096) {
                                out.extend_from_slice(format!("{:x}\r\n", part.len()).as_bytes());
                                out.extend_from_slice(part);
                                out.extend_from_slice(b"\r\n");
                            }
                            out.extend_from_slice(b"0\r\n\r\n");
                        }
                        _ => out.extend_from_slice(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc",
                        ),
                    }
                    let _ = sock.write_all(&out).await;
                });
            }
        });
        port
    }

    #[tokio::test]
    async fn max_body_stops_large_responses() {
        use super::{HttpRequest, HttpTransport, ReqwestTransport, TransportError};
        let port = body_server().await;
        let t = ReqwestTransport::with_client(reqwest::Client::new());
        let req = |path: &str, max: Option<usize>| {
            let mut r = HttpRequest::new(
                cview_core::protocols::HttpMethod::Get,
                url::Url::parse(&format!("http://127.0.0.1:{port}{path}")).unwrap(),
            );
            r.max_body = max;
            r
        };
        for path in ["/len", "/chunked"] {
            let err = t.send(req(path, Some(16 * 1024))).await.unwrap_err();
            assert!(matches!(err, TransportError::Other(_)), "{path}: {err:?}");
            // 상한이 없으면 그대로 받는다.
            let ok = t.send(req(path, None)).await.unwrap();
            assert_eq!(ok.body.len(), 64 * 1024, "{path}");
        }
        let small = t.send(req("/small", Some(16 * 1024))).await.unwrap();
        assert_eq!(small.body, b"abc");
    }

    /// 오프라인 원인(DNS 실패·네트워크 없음)은 source 체인 어디에 있어도 찾는다.
    #[test]
    fn offline_errors_are_found_in_the_source_chain() {
        #[derive(Debug)]
        struct Wrap(
            &'static str,
            Option<Box<dyn std::error::Error + Send + Sync>>,
        );
        impl std::fmt::Display for Wrap {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(self.0)
            }
        }
        impl std::error::Error for Wrap {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                self.1.as_ref().map(|e| &**e as _)
            }
        }
        use super::is_offline_error;
        let io = |kind: std::io::ErrorKind| {
            Box::new(std::io::Error::new(kind, "x")) as Box<dyn std::error::Error + Send + Sync>
        };
        let dns = Wrap(
            "client error (Connect)",
            Some(Box::new(Wrap(
                "dns error",
                Some(io(std::io::ErrorKind::Other)),
            ))),
        );
        assert!(is_offline_error(&dns));
        for kind in [
            std::io::ErrorKind::NetworkUnreachable,
            std::io::ErrorKind::HostUnreachable,
            std::io::ErrorKind::AddrNotAvailable,
        ] {
            let e = Wrap("client error (Connect)", Some(io(kind)));
            assert!(is_offline_error(&e), "{kind:?}");
        }
        let refused = Wrap(
            "client error (Connect)",
            Some(io(std::io::ErrorKind::ConnectionRefused)),
        );
        assert!(!is_offline_error(&refused), "연결 거부는 오프라인이 아니다");
        assert!(!is_offline_error(&Wrap("tcp connect error", None)));
    }

    /// 기본 전송은 풀을 비울 수 있고(새 클라이언트로 바꿔 끼움), 주입받은 클라이언트는 다시 만들지 않는다.
    #[tokio::test]
    async fn reset_connections_swaps_the_default_client() {
        use super::{HttpRequest, HttpTransport, ReqwestTransport};
        let port = body_server().await;
        let t = ReqwestTransport::new().unwrap();
        assert!(t.reset_connections());
        let small = t
            .send(HttpRequest::new(
                cview_core::protocols::HttpMethod::Get,
                url::Url::parse(&format!("http://127.0.0.1:{port}/small")).unwrap(),
            ))
            .await
            .unwrap();
        assert_eq!(small.body, b"abc");
        assert!(!ReqwestTransport::with_client(reqwest::Client::new()).reset_connections());
    }

    #[test]
    fn redirects_only_to_public_http_hosts() {
        let ok = |s: &str| super::redirect_allowed(&url::Url::parse(s).unwrap());
        assert!(ok("https://ssl.pstatic.net/a"));
        assert!(ok("http://ad.example.com/t"));
        assert!(ok("https://8.8.8.8/x"));
        assert!(!ok("http://127.0.0.1:52345/key"));
        assert!(!ok("http://192.168.0.1/"));
        assert!(!ok("http://10.0.0.5/"));
        assert!(!ok("http://169.254.169.254/latest/meta-data"));
        assert!(!ok("http://[::1]/"));
        assert!(!ok("http://localhost/"));
        assert!(!ok("file:///etc/passwd"));
    }

    #[test]
    fn ad_document_redirects_stay_on_https_and_stop_after_three() {
        let step = |route, nth, url: &str| redirect_step(route, nth, &Url::parse(url).unwrap());
        let https = "https://ad.example.com/vast";
        let http = "http://ad.example.com/vast";
        for nth in 1..=3 {
            assert_eq!(
                step(RequestRoute::AdDocument, nth, https),
                RedirectStep::Follow
            );
        }
        assert_eq!(
            step(RequestRoute::AdDocument, 4, https),
            RedirectStep::TooMany
        );
        // https 에서 http 로 내려가지 않는다.
        assert_eq!(step(RequestRoute::AdDocument, 1, http), RedirectStep::Stop);
        assert_eq!(
            step(RequestRoute::AdTracking, 1, http),
            RedirectStep::Follow
        );
        for route in [
            RequestRoute::Default,
            RequestRoute::AdDocument,
            RequestRoute::AdTracking,
        ] {
            assert_eq!(step(route, 1, "https://192.168.0.1/"), RedirectStep::Stop);
            assert_eq!(step(route, 11, https), RedirectStep::TooMany);
        }
    }

    /// 보통 요청은 https 네이버 쪽으로만 따라간다.
    #[test]
    fn default_redirects_stay_on_trusted_https_hosts() {
        let step = |url: &str| redirect_step(RequestRoute::Default, 1, &Url::parse(url).unwrap());
        for url in [
            "https://api.chzzk.naver.com/x",
            "https://naver.com/",
            "https://ssl.pstatic.net/a",
            "https://a.navercdn.com/a",
        ] {
            assert_eq!(step(url), RedirectStep::Follow, "{url}");
        }
        for url in [
            "http://api.chzzk.naver.com/x",
            "https://evil.example/",
            "https://evilnaver.com/",
            "https://naver.com.evil.example/",
            "https://127.0.0.1/",
            "https://localhost/",
        ] {
            assert_eq!(step(url), RedirectStep::Stop, "{url}");
        }
    }

    #[test]
    fn one_private_address_rejects_the_whole_answer() {
        let addrs = |ips: &[&str]| -> Vec<SocketAddr> {
            ips.iter()
                .map(|ip| SocketAddr::new(ip.parse().unwrap(), 0))
                .collect()
        };
        let public = addrs(&["8.8.8.8", "2606:4700:4700::1111"]);
        assert_eq!(public_addrs_only(public.clone()).unwrap(), public);
        assert!(public_addrs_only(addrs(&[])).is_err());
        for bad in ["127.0.0.1", "192.168.0.1", "100.64.1.1", "fd00::1", "::1"] {
            assert!(public_addrs_only(addrs(&[bad])).is_err(), "{bad}");
            assert!(
                public_addrs_only(addrs(&["8.8.8.8", bad])).is_err(),
                "공용 주소와 섞인 {bad}"
            );
        }
    }

    /// 광고 클라이언트는 이름이 루프백으로 풀리면 소켓을 열지 않는다. 같은 주소를 보통 클라이언트는 받는다.
    #[tokio::test]
    async fn ad_client_refuses_names_that_resolve_to_loopback() {
        let port = body_server().await;
        let url = format!("http://localhost:{port}/small");
        let plain = reqwest::Client::builder().no_proxy().build().unwrap();
        assert_eq!(plain.get(&url).send().await.unwrap().status(), 200);
        for route in [RequestRoute::AdDocument, RequestRoute::AdTracking] {
            let err = build_ad_client(route)
                .unwrap()
                .get(&url)
                .send()
                .await
                .unwrap_err();
            let mut cause: Option<&(dyn std::error::Error + 'static)> = Some(&err);
            let mut text = String::new();
            while let Some(e) = cause {
                text.push_str(&format!("{e}\n"));
                cause = e.source();
            }
            assert!(text.contains("공용 인터넷 주소가 아닙니다"), "{text}");
        }
    }

    /// 주입받은 클라이언트를 쓰는 전송도 광고 경로에서는 로컬 주소로 보내지 않는다.
    #[tokio::test]
    async fn ad_routes_refuse_local_urls_before_sending() {
        let port = body_server().await;
        let t = ReqwestTransport::with_client(reqwest::Client::new());
        for (route, url) in [
            (
                RequestRoute::AdDocument,
                format!("https://127.0.0.1:{port}/small"),
            ),
            (
                RequestRoute::AdDocument,
                "http://ad.example.com/vast".to_string(),
            ),
            (
                RequestRoute::AdTracking,
                format!("http://127.0.0.1:{port}/small"),
            ),
        ] {
            let mut req = HttpRequest::new(HttpMethod::Get, Url::parse(&url).unwrap());
            req.route = route;
            assert!(
                matches!(t.send(req).await, Err(TransportError::Other(_))),
                "{url}"
            );
        }
    }

    use super::*;

    #[test]
    fn header_set_replaces_case_insensitively() {
        let mut r = HttpRequest::new(HttpMethod::Get, Url::parse("https://x.test/").unwrap());
        r.set_header("Cookie", Some("a=1"));
        r.set_header("cookie", Some("b=2"));
        assert_eq!(r.headers.len(), 1);
        assert_eq!(r.header("COOKIE"), Some("b=2"));
        r.set_header("Cookie", None);
        assert!(r.header("Cookie").is_none());
        let resp = HttpResponse::new(429, "").with_header("Retry-After", "7");
        assert_eq!(resp.header("retry-after"), Some("7"));
    }
}
