//! 로컬 모의 CDN(127.0.0.1)을 상대로 한 프록시 루프백 테스트 — 실제 네트워크 없음.
//!
//! 포팅 원본: `ProxySecurityTests`·`StreamCorrectionProxyTests`·`PrecisionReview0926ProxyByteRangeTests`·
//! `PrecisionReview0926ProxyPreflightTests`·`SMPSegmentTokenTests`(루프백)·`Swift6ProxyLifecycleTests`·
//! `ProxyUpstreamSessionRaceTests`·`ProxyClientAbortTests`(이탈 취소)·`PlaybackKeyAccessTests`(프록시 경로).

use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::{TokioExecutor, TokioIo};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use url::Url;

use super::timeshift::{TeeDestination, TeeTarget, TimeshiftBackend};
use super::*;

const HOST: &str = "video.pstatic.net";

#[derive(Debug, Clone)]
struct Seen {
    host: String,
    path: String,
    query: Option<String>,
    range: Option<String>,
    cookie: Option<String>,
    accept_encoding: Option<String>,
}

#[derive(Default)]
struct MockResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    /// 길이를 알리지 않는다(chunked).
    unknown_length: bool,
    delay: Option<Duration>,
    /// 응답 없이 연결을 끊는다(일시적 실패 모의).
    drop_connection: bool,
    /// 본문을 보낸 뒤 끝내지 않고 멈춘다(상류 정지 모의).
    stall: bool,
}

impl MockResponse {
    fn ok(content_type: &str, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status: 200,
            headers: vec![("Content-Type".into(), content_type.into())],
            body: body.into(),
            ..Default::default()
        }
    }
}

type Handler = Arc<dyn Fn(&Seen) -> MockResponse + Send + Sync>;

struct Mock {
    port: u16,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Mock {
    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    fn ranges(&self, path: &str) -> Vec<Option<String>> {
        self.seen()
            .into_iter()
            .filter(|s| s.path == path)
            .map(|s| s.range)
            .collect()
    }
}

#[derive(Debug)]
struct Dropped;
impl std::fmt::Display for Dropped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("dropped")
    }
}
impl std::error::Error for Dropped {}

async fn spawn_mock(handler: Handler) -> Mock {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seen_task = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let handler = handler.clone();
            let seen = seen_task.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let handler = handler.clone();
                    let seen = seen.clone();
                    async move {
                        let h = |n: &str| {
                            req.headers()
                                .get(n)
                                .and_then(|v| v.to_str().ok())
                                .map(str::to_string)
                        };
                        let s = Seen {
                            host: h("host").unwrap_or_default(),
                            path: req.uri().path().to_string(),
                            query: req.uri().query().map(str::to_string),
                            range: h("range"),
                            cookie: h("cookie"),
                            accept_encoding: h("accept-encoding"),
                        };
                        seen.lock().unwrap().push(s.clone());
                        let r = handler(&s);
                        if let Some(d) = r.delay {
                            tokio::time::sleep(d).await;
                        }
                        if r.drop_connection {
                            return Err(Dropped);
                        }
                        let mut builder = Response::builder().status(r.status);
                        for (k, v) in &r.headers {
                            builder = builder.header(k, v);
                        }
                        let body: http_body_util::combinators::BoxBody<Bytes, Infallible> =
                            if r.unknown_length || r.stall {
                                let frames =
                                    vec![Ok::<_, Infallible>(Frame::data(Bytes::from(r.body)))];
                                let first = futures_util::stream::iter(frames);
                                if r.stall {
                                    let stalled = futures_util::StreamExt::chain(
                                        first,
                                        futures_util::stream::pending(),
                                    );
                                    StreamBody::new(stalled).boxed()
                                } else {
                                    StreamBody::new(first).boxed()
                                }
                            } else {
                                Full::new(Bytes::from(r.body)).boxed()
                            };
                        Ok::<_, Dropped>(builder.body(body).unwrap())
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });
    Mock { port, seen }
}

fn override_to(port: u16) -> UpstreamOverride {
    Arc::new(move |logical: &Url| {
        let mut s = format!("http://127.0.0.1:{port}{}", logical.path());
        if let Some(q) = logical.query() {
            s.push('?');
            s.push_str(q);
        }
        Url::parse(&s).unwrap()
    })
}

fn proxy_for(mock: &Mock) -> LocalStreamProxy {
    LocalStreamProxy::with_upstream_override(Arc::new(Vec::new), override_to(mock.port))
}

/// 이 포트로 떠 있는 프록시의 경로 토큰 — 성능 목록에서 찾는다. 없으면(이미 멈춤) 아무도 안 쓰는 값.
fn token(port: u16) -> String {
    lock(&PERF_REGISTRY)
        .iter()
        .filter_map(|w| w.upgrade())
        .find_map(|inner| {
            let s = lock(&inner.state);
            (s.is_running && s.port == port).then(|| s.path_token.clone())
        })
        .unwrap_or_else(|| "0".repeat(32))
}

/// 프록시 주소의 앞부분(`http://127.0.0.1:PORT/<토큰>`).
fn base(port: u16) -> String {
    routing::proxy_base(port, &token(port))
}

/// 토큰을 붙인 요청 대상(`/<토큰>/경로`).
fn tp(port: u16, path: &str) -> String {
    format!("/{}{path}", token(port))
}

fn client() -> reqwest::Client {
    // 프록시가 넘기는 바이트를 그대로 본다 — 워크스페이스 reqwest 의 압축 기능이 켜져도 자동으로 풀지 않게.
    reqwest::Client::builder()
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

async fn get(port: u16, path: &str) -> reqwest::Response {
    client()
        .get(format!("{}{path}", base(port)))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .unwrap()
}

async fn get_range(port: u16, path: &str, range: &str) -> reqwest::Response {
    client()
        .get(format!("{}{path}", base(port)))
        .header("Range", range)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .unwrap()
}

fn header(resp: &reqwest::Response, name: &str) -> Option<String> {
    resp.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

async fn eventually(mut f: impl FnMut() -> bool) -> bool {
    for _ in 0..200 {
        if f() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

/// 원시 HTTP 응답 하나를 읽는다(헤더 + Content-Length 본문).
async fn read_response(stream: &mut TcpStream) -> (String, Vec<(String, String)>, Vec<u8>) {
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    while !buf.ends_with(b"\r\n\r\n") {
        let n = stream.read(&mut byte).await.unwrap();
        assert!(n > 0, "연결이 닫혔다: {:?}", String::from_utf8_lossy(&buf));
        buf.push(byte[0]);
    }
    let text = String::from_utf8_lossy(&buf).to_string();
    let mut lines = text.trim_end().split("\r\n");
    let status = lines.next().unwrap().to_string();
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_string()))
        .collect();
    let len = headers
        .iter()
        .find(|(k, _)| k == "content-length")
        .and_then(|(_, v)| v.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; len];
    stream.read_exact(&mut body).await.unwrap();
    (status, headers, body)
}

fn h<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.as_str())
}

// MARK: - 수명

#[tokio::test]
async fn refuses_disallowed_host_and_joins_concurrent_starts() {
    let proxy = LocalStreamProxy::default();
    assert!(matches!(
        proxy.start("127.0.0.1").await,
        Err(ProxyError::DisallowedHost)
    ));
    let mut handles = Vec::new();
    for _ in 0..12 {
        let p = proxy.clone();
        handles.push(tokio::spawn(async move {
            p.start("ex-nlive-streaming.navercdn.com").await.unwrap()
        }));
    }
    let mut ports = Vec::new();
    for h in handles {
        ports.push(h.await.unwrap());
    }
    ports.dedup();
    assert_eq!(ports.len(), 1);
    assert_eq!(proxy.port(), ports[0]);
    assert_eq!(proxy.target_host(), "ex-nlive-streaming.navercdn.com");

    // 다른 호스트로 재시작하면 새 리스너.
    let new_port = proxy.start("ssl.pstatic.net").await.unwrap();
    assert_eq!(proxy.port(), new_port);
    assert_eq!(proxy.target_host(), "ssl.pstatic.net");
    assert!(proxy.is_running());
    proxy.stop();
    assert_eq!(proxy.port(), 0);
    assert!(!proxy.is_running());
}

#[tokio::test]
async fn stopped_proxy_refuses_new_sessions() {
    let proxy = LocalStreamProxy::default();
    assert!(proxy.upstream_client().is_some());
    proxy.reset_session();
    assert!(!proxy.has_session());
    assert!(proxy.upstream_client().is_some());
    proxy.stop();
    assert!(proxy.upstream_client().is_none());
    assert!(!proxy.has_session(), "정지 뒤 세션이 되살아났다");
}

#[tokio::test]
async fn proxy_url_rewrites_only_while_running() {
    let proxy = LocalStreamProxy::default();
    let original = Url::parse("https://video.pstatic.net/live/a.m3u8?t=1").unwrap();
    assert_eq!(proxy.proxy_url(&original), original);
    let port = proxy.start(HOST).await.unwrap();
    assert_eq!(
        proxy.proxy_url(&original).as_str(),
        format!("{b}/live/a.m3u8?t=1", b = base(port))
    );
    let cross = Url::parse("https://b.navercdn.com/x/y.m3u8").unwrap();
    assert_eq!(
        proxy.proxy_url(&cross).as_str(),
        format!("{b}/_p_/b.navercdn.com/x/y.m3u8", b = base(port))
    );
    assert!(LocalStreamProxy::needs_proxy(&original));
    proxy.stop();
}

// MARK: - 보안

/// DNS 리바인딩 흉내 — 루프백으로 들어와도 Host 가 다른 도메인이면 상류로 보내지 않는다.
#[tokio::test]
async fn rebinding_host_header_is_forbidden() {
    let proxy = LocalStreamProxy::default();
    let port = proxy.start(HOST).await.unwrap();
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(
        format!(
            "GET {} HTTP/1.1\r\nHost: rebind.evil.example\r\nConnection: close\r\n\r\n",
            tp(port, "/a.m3u8")
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    assert!(String::from_utf8_lossy(&buf).starts_with("HTTP/1.1 403"));
    proxy.stop();
}

#[tokio::test]
async fn loopback_request_to_untrusted_destination_returns_403() {
    let proxy = LocalStreamProxy::default();
    let port = proxy
        .start("ex-nlive-streaming.navercdn.com")
        .await
        .unwrap();
    let resp = get(port, "/_p_/127.0.0.1/private.m3u8").await;
    assert_eq!(resp.status(), 403);
    assert_eq!(
        header(&resp, "access-control-allow-origin").as_deref(),
        Some("*")
    );
    proxy.stop();
}

#[tokio::test]
async fn other_methods_get_400_and_absolute_form_is_forbidden() {
    let proxy = LocalStreamProxy::default();
    let port = proxy.start(HOST).await.unwrap();
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(
        format!(
            "POST {} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n",
            tp(port, "/a.m4s")
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let (status, headers, _) = read_response(&mut s).await;
    assert!(status.starts_with("HTTP/1.1 400 "), "{status}");
    assert_eq!(h(&headers, "connection"), Some("close"));

    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(b"GET http://video.pstatic.net/a.m4s HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
        .await
        .unwrap();
    let (status, _, _) = read_response(&mut s).await;
    assert!(status.starts_with("HTTP/1.1 403 "), "{status}");
    proxy.stop();
}

// MARK: - 응답 보정

const PLAYLIST: &str = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:2,\nseg.m4s\n";
const MEDIA: [u8; 8] = [0x47, 0x40, 0, 0x10, 1, 2, 3, 4];

fn correction_handler() -> Handler {
    let counter = Arc::new(Mutex::new(0));
    Arc::new(move |s: &Seen| {
        let mut r = MockResponse::ok("video/MP2T", MEDIA.to_vec());
        match s.path.as_str() {
            "/manifest" => {
                r = MockResponse::ok(
                    "Application/Vnd.Apple.MpegURL; charset=UTF-8",
                    PLAYLIST.as_bytes(),
                )
            }
            "/increment.m3u8" => {
                let mut c = counter.lock().unwrap();
                *c += 1;
                r = MockResponse::ok(
                    "application/vnd.apple.mpegurl",
                    format!("{PLAYLIST}#EXT-X-MEDIA-SEQUENCE:{c}\n"),
                );
            }
            "/large" | "/large-streamed" => {
                r = MockResponse::ok("application/vnd.apple.mpegurl", vec![65u8; mrp_max() + 1]);
                r.unknown_length = s.path == "/large-streamed";
            }
            "/invalid-header.m3u8" => {
                r = MockResponse::ok("application/vnd.apple.mpegurl", "#EXTM3U-invalid\nseg.m4s")
            }
            "/compressed-range.m4s" => {
                r.status = 206;
                r.headers.push(("Content-Encoding".into(), "gzip".into()));
                r.headers
                    .push(("Content-Range".into(), "bytes 0-7/100".into()));
            }
            "/invalid.m3u8" => r = MockResponse::ok("application/octet-stream", "invalid"),
            "/error.m4s" => r.status = 403,
            "/opaque" => {
                r.headers = vec![("Content-Type".into(), "application/octet-stream".into())]
            }
            _ => {}
        }
        r
    })
}

fn mrp_max() -> usize {
    crate::policy::media_response_policy::MAXIMUM_PLAYLIST_BYTES
}

#[tokio::test]
async fn rewrites_response_identified_playlists() {
    let mock = spawn_mock(correction_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let resp = get(port, "/manifest").await;
    assert_eq!(resp.status(), 200);
    let len = header(&resp, "content-length");
    assert!(header(&resp, "content-encoding").is_none());
    let text = resp.text().await.unwrap();
    assert_eq!(len, Some(text.len().to_string()));
    assert!(text.contains(&format!("URI=\"{b}/init.mp4\"", b = base(port))));
    assert!(text.contains(&format!("{b}/seg.m4s", b = base(port))));
    // 상류 요청 헤더 — Host 는 논리 호스트, Referer/Origin/UA 주입.
    let seen = mock.seen();
    assert_eq!(seen[0].host, HOST);
    assert_eq!(seen[0].accept_encoding.as_deref(), Some("identity"));
    proxy.stop();
}

#[tokio::test]
async fn corrects_only_supported_media_and_preserves_bytes() {
    let mock = spawn_mock(correction_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    for (path, expected) in [
        ("/seg.ts", "video/MP2T"),
        ("/seg.m4s", "video/mp4"),
        ("/audio.cmfa", "audio/mp4"),
        ("/error.m4s", "video/MP2T"),
        ("/opaque?file=.m3u8", "application/octet-stream"),
    ] {
        let before = proxy.transfer_diagnostics().len();
        let resp = get(port, path).await;
        let status = resp.status().as_u16();
        assert_eq!(
            status,
            if path == "/error.m4s" { 403 } else { 200 },
            "{path}"
        );
        assert_eq!(
            header(&resp, "content-type").as_deref(),
            Some(expected),
            "{path}"
        );
        assert_eq!(
            header(&resp, "access-control-allow-origin").as_deref(),
            Some("*")
        );
        let data = resp.bytes().await.unwrap();
        assert_eq!(&data[..], &MEDIA, "{path}");
        assert!(eventually(|| proxy.transfer_diagnostics().len() > before).await);
        let record = proxy.transfer_diagnostics().last().cloned().unwrap();
        assert_eq!(record.upstream_bytes, data.len() as i64);
        assert_eq!(record.enqueued_bytes, data.len() as i64);
        assert_eq!(record.processed_bytes, data.len() as i64);
        assert_eq!(
            record.outcome,
            if status == 403 {
                "httpError"
            } else {
                "success"
            }
        );
    }
    proxy.stop();
}

#[tokio::test]
async fn rejects_unusable_playlists_without_serving_partial_success() {
    let mock = spawn_mock(correction_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    for path in [
        "/large",
        "/large-streamed",
        "/invalid.m3u8",
        "/invalid-header.m3u8",
        "/compressed-range.m4s",
    ] {
        assert_eq!(get(port, path).await.status(), 502, "{path}");
    }
    proxy.stop();
}

fn gzip(data: &[u8]) -> Vec<u8> {
    use std::io::Write;
    let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    e.write_all(data).unwrap();
    e.finish().unwrap()
}

/// 재생목록 경로(.m3u8)만 gzip 을 청하고 푼 뒤 고쳐 쓴다 — 미디어는 identity, 깨졌거나 풀면 상한을 넘는 것은 502.
#[tokio::test]
async fn playlists_accept_gzip_and_media_stays_identity() {
    let handler: Handler = Arc::new(|s: &Seen| {
        let wants_gzip = s
            .accept_encoding
            .as_deref()
            .is_some_and(|e| e.contains("gzip"));
        let gz = |body: Vec<u8>| {
            let mut r = MockResponse::ok("application/vnd.apple.mpegurl", gzip(&body));
            r.headers.push(("Content-Encoding".into(), "gzip".into()));
            r
        };
        match s.path.as_str() {
            "/live.m3u8" if wants_gzip => gz(PLAYLIST.as_bytes().to_vec()),
            "/live.m3u8" => MockResponse::ok("application/vnd.apple.mpegurl", PLAYLIST.as_bytes()),
            "/bomb.m3u8" => gz(vec![b'#'; mrp_max() + 1]),
            "/broken.m3u8" => {
                let mut r = MockResponse::ok("application/vnd.apple.mpegurl", b"not gzip".to_vec());
                r.headers.push(("Content-Encoding".into(), "gzip".into()));
                r
            }
            "/brotli.m3u8" => {
                let mut r = MockResponse::ok("application/vnd.apple.mpegurl", PLAYLIST.as_bytes());
                r.headers.push(("Content-Encoding".into(), "br".into()));
                r
            }
            _ => MockResponse::ok("video/mp4", MEDIA.to_vec()),
        }
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let resp = get(port, "/live.m3u8").await;
    assert_eq!(resp.status(), 200);
    assert!(header(&resp, "content-encoding").is_none());
    let text = resp.text().await.unwrap();
    assert!(
        text.contains(&format!("{b}/seg.m4s", b = base(port))),
        "{text}"
    );
    let media = get(port, "/seg.m4s").await;
    assert_eq!(media.bytes().await.unwrap().as_ref(), MEDIA);
    for path in ["/bomb.m3u8", "/broken.m3u8", "/brotli.m3u8"] {
        assert_eq!(get(port, path).await.status(), 502, "{path}");
    }
    let seen = mock.seen();
    let enc = |path: &str| {
        seen.iter()
            .find(|s| s.path == path)
            .and_then(|s| s.accept_encoding.clone())
    };
    assert_eq!(enc("/live.m3u8").as_deref(), Some("gzip"));
    assert_eq!(enc("/seg.m4s").as_deref(), Some("identity"));
    proxy.stop();
}

#[tokio::test]
async fn repeated_playlist_requests_always_reach_upstream() {
    let mock = spawn_mock(correction_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let first = get(port, "/increment.m3u8").await.text().await.unwrap();
    let second = get(port, "/increment.m3u8").await.text().await.unwrap();
    assert_ne!(first, second);
    proxy.stop();
}

#[tokio::test]
async fn final_filename_and_only_uri_fields_are_rewritten() {
    let proxy = LocalStreamProxy::default();
    let port = proxy.start("a.navercdn.com").await.unwrap();
    let source = "#EXTM3U\n# comment https://b.pstatic.net/keep\n#EXT-X-UNKNOWN:VALUE=\"https://b.pstatic.net/keep\"\n#EXT-X-PART:DURATION=1,URI=\"?part=3&sig=a%2Bb\"\n#EXTINF:2,\nhttps://b.pstatic.net/hdntl=acl=*%2F*~hmac=x/seg.m4s?sig=a%2Bb";
    let data = proxy
        .rewritten_playlist(
            source.as_bytes(),
            &Url::parse("https://a.navercdn.com/start.m3u8").unwrap(),
            Some(&Url::parse("https://b.pstatic.net/edge/list.m3u8?old=1").unwrap()),
        )
        .unwrap();
    let text = String::from_utf8(data).unwrap();
    assert!(text.contains(&format!(
        "URI=\"{b}/_p_/b.pstatic.net/edge/list.m3u8?part=3&sig=a%2Bb\"",
        b = base(port)
    )));
    assert!(text.contains("# comment https://b.pstatic.net/keep"));
    assert!(text.contains("#EXT-X-UNKNOWN:VALUE=\"https://b.pstatic.net/keep\""));
    assert!(text.contains("/_p_/b.pstatic.net/hdntl=acl=*%2F*~hmac=x/seg.m4s?sig=a%2Bb"));
    proxy.stop();
}

#[tokio::test]
async fn redirected_playlist_resolves_against_final_url() {
    let handler: Handler = Arc::new(|s: &Seen| match s.path.as_str() {
        "/live/start.m3u8" => MockResponse {
            status: 302,
            headers: vec![(
                "Location".into(),
                "https://b.pstatic.net/edge/7/list.m3u8".into(),
            )],
            ..Default::default()
        },
        "/edge/7/list.m3u8" => {
            assert_eq!(
                s.host, "b.pstatic.net",
                "리다이렉트 뒤 Host 가 갱신되지 않았다"
            );
            MockResponse::ok("application/vnd.apple.mpegurl", "#EXTM3U\nseg.m4s\n")
        }
        _ => MockResponse {
            status: 404,
            ..Default::default()
        },
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let text = get(port, "/live/start.m3u8").await.text().await.unwrap();
    assert!(
        text.contains(&format!(
            "{b}/_p_/b.pstatic.net/edge/7/seg.m4s",
            b = base(port)
        )),
        "{text}"
    );
    proxy.stop();
}

// MARK: - Range

fn range_body() -> Vec<u8> {
    (0..1000u32).map(|i| (i % 251) as u8).collect()
}

/// `/r/…` 는 Range 를 지키고, `/ignore/…` 는 무시하고 200 전체, `/unknown/…` 는 길이도 숨긴다.
fn range_handler() -> Handler {
    Arc::new(|s: &Seen| {
        let body = range_body();
        let honors = s.path.starts_with("/r/");
        let mut r = MockResponse::ok("video/mp4", body.clone());
        r.unknown_length = s.path.starts_with("/unknown/");
        if s.path.ends_with(".m3u8") {
            return MockResponse::ok("application/vnd.apple.mpegurl", "#EXTM3U\nseg.m4s\n");
        }
        if let (true, Some(range)) = (honors, s.range.as_deref()) {
            let (start, end) =
                super::byte_range::parse_simple_byte_range(range).expect("단순 구간");
            if start >= body.len() as u64 {
                return MockResponse {
                    status: 416,
                    headers: vec![("Content-Range".into(), "bytes */1000".into())],
                    ..Default::default()
                };
            }
            let end = end.unwrap_or(999).min(999) as usize;
            r.status = 206;
            r.body = body[start as usize..=end].to_vec();
            r.headers
                .push(("Content-Range".into(), format!("bytes {start}-{end}/1000")));
        }
        r
    })
}

#[tokio::test]
async fn forwards_ranges_and_relays_206() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let body = range_body();
    let first = get_range(port, "/r/a.m4s", "bytes=0-399").await;
    assert_eq!(first.status(), 206);
    assert_eq!(
        header(&first, "content-range").as_deref(),
        Some("bytes 0-399/1000")
    );
    assert_eq!(header(&first, "content-length").as_deref(), Some("400"));
    assert_eq!(
        header(&first, "access-control-expose-headers").as_deref(),
        Some("Content-Range, X-CView-Req")
    );
    assert_eq!(&first.bytes().await.unwrap()[..], &body[..400]);
    let second = get_range(port, "/r/a.m4s", "bytes=400-999").await;
    assert_eq!(second.status(), 206);
    assert_eq!(&second.bytes().await.unwrap()[..], &body[400..]);
    assert_eq!(
        mock.ranges("/r/a.m4s"),
        vec![Some("bytes=0-399".into()), Some("bytes=400-999".into())]
    );

    // Range 없는 요청은 200 전체, Content-Range 없음.
    let whole = get(port, "/r/b.m4s").await;
    assert_eq!(whole.status(), 200);
    assert!(header(&whole, "content-range").is_none());
    assert_eq!(&whole.bytes().await.unwrap()[..], &body[..]);

    // 지원하지 않는 구간은 넘기지 않는다.
    for r in [
        "bytes=0-1,5-9",
        "bytes=9-1",
        "bytes=-100",
        "items=0-1",
        "bytes=+5-9",
    ] {
        let resp = get_range(port, "/r/c.m4s", r).await;
        assert_eq!(resp.status(), 200, "{r}");
    }
    assert!(mock.ranges("/r/c.m4s").iter().all(Option::is_none));

    // 상류 416 은 그대로.
    let unsat = get_range(port, "/r/d.m4s", "bytes=5000-").await;
    assert_eq!(unsat.status(), 416);
    assert_eq!(
        header(&unsat, "content-range").as_deref(),
        Some("bytes */1000")
    );

    // 재생목록 Range 는 무시.
    let pl = get_range(port, "/r/list.m3u8", "bytes=0-10").await;
    assert_eq!(pl.status(), 200);
    assert_eq!(mock.ranges("/r/list.m3u8"), vec![None]);
    proxy.stop();
}

#[tokio::test]
async fn ignored_range_is_sliced_and_connection_reused() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let body = range_body();
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(
        format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=100-399\r\n\r\n",
            tp(port, "/ignore/a.m4s")
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let (status, headers, data) = read_response(&mut s).await;
    assert_eq!(status, "HTTP/1.1 206 Partial Content");
    assert_eq!(h(&headers, "content-range"), Some("bytes 100-399/1000"));
    assert_eq!(h(&headers, "content-length"), Some("300"));
    assert_eq!(data, &body[100..400]);

    // 같은 연결로 다음 요청 — 만족 불가 구간은 416 으로.
    s.write_all(
        format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=1000-\r\n\r\n",
            tp(port, "/ignore/a.m4s")
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let (status, headers, data) = read_response(&mut s).await;
    assert!(status.starts_with("HTTP/1.1 416 "), "{status}");
    assert_eq!(h(&headers, "content-range"), Some("bytes */1000"));
    assert_eq!(h(&headers, "content-length"), Some("0"));
    assert!(data.is_empty());

    s.write_all(
        format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=900-\r\n\r\n",
            tp(port, "/ignore/a.m4s")
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let (status, _, data) = read_response(&mut s).await;
    assert_eq!(status, "HTTP/1.1 206 Partial Content");
    assert_eq!(data, &body[900..]);

    // 만들어 낸 416 도 오류로 센다.
    let stats = proxy.network_stats();
    assert_eq!(stats.error_count, 1);
    assert_eq!(stats.total_requests, 3);
    proxy.stop();
}

/// 상류가 Range 를 무시하고 길이 없는 200 을 주면 — 0번부터의 요청은 그대로(맞는 바이트), 그 밖은 502.
/// 예전엔 `bytes=100-` 에도 0번부터 넘겨, 클라이언트가 100번 위치의 바이트로 알고 이어 붙여 영상이 깨졌다.
#[tokio::test]
async fn ignored_range_with_unknown_length_fails_unless_from_zero() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    for range in ["bytes=0-", "bytes=0-399"] {
        let resp = get_range(port, "/unknown/a.m4s", range).await;
        assert_eq!(resp.status(), 200, "{range}");
        assert!(header(&resp, "content-length").is_none());
        assert!(header(&resp, "content-range").is_none());
        assert_eq!(header(&resp, "connection").as_deref(), Some("keep-alive"));
        assert_eq!(&resp.bytes().await.unwrap()[..], &range_body()[..]);
    }
    for range in ["bytes=100-", "bytes=100-399"] {
        let resp = get_range(port, "/unknown/a.m4s", range).await;
        assert_eq!(resp.status(), 502, "{range}");
    }
    // 길이를 아는 200 은 지금처럼 창을 잘라 206 으로.
    let resp = get_range(port, "/ignore/a.m4s", "bytes=100-").await;
    assert_eq!(resp.status(), 206);
    assert_eq!(&resp.bytes().await.unwrap()[..], &range_body()[100..]);
    proxy.stop();
}

/// `.m3u8` 경로의 200 인데 Content-Type 이 없거나 목록 밖이어도 본문이 `#EXTM3U` 면 재생목록으로 고쳐 쓴다 —
/// 본문이 재생목록도 영상 조각도 아니면 받은 그대로 넘긴다(영상 조각이면 502 — 아래 테스트).
#[tokio::test]
async fn unlabelled_m3u8_body_is_sniffed_as_playlist() {
    let handler: Handler = Arc::new(|s: &Seen| match s.path.as_str() {
        "/no-type.m3u8" => MockResponse {
            status: 200,
            body: PLAYLIST.as_bytes().to_vec(),
            ..Default::default()
        },
        "/binary.m3u8" => MockResponse::ok("binary/octet-stream", PLAYLIST.as_bytes()),
        "/html.m3u8" => MockResponse::ok("text/html", "<html>not a playlist</html>"),
        _ => MockResponse::ok("video/mp4", MEDIA.to_vec()),
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    for path in ["/no-type.m3u8", "/binary.m3u8"] {
        let resp = get(port, path).await;
        assert_eq!(resp.status(), 200, "{path}");
        assert_eq!(
            header(&resp, "content-type").as_deref(),
            Some("application/vnd.apple.mpegurl"),
            "{path}"
        );
        let text = resp.text().await.unwrap();
        assert!(
            text.contains(&format!("{b}/seg.m4s", b = base(port))),
            "{path}: {text}"
        );
        assert!(
            text.contains(&format!("URI=\"{b}/init.mp4\"", b = base(port))),
            "{path}: {text}"
        );
    }
    let resp = get(port, "/html.m3u8").await;
    assert_eq!(resp.status(), 200);
    assert_eq!(header(&resp, "content-type").as_deref(), Some("text/html"));
    assert_eq!(resp.text().await.unwrap(), "<html>not a playlist</html>");
    proxy.stop();
}

/// 재생목록 경로가 영상 조각(TS·fMP4 상자)을 받으면 502 — 다른 요청의 응답과 뒤바뀐 것이라 200 재생목록으로 넘기지 않고
/// hls.js 가 같은 주소를 다시 받게 한다. BOM 이 붙은 재생목록처럼 영상이 아닌 본문은 예전처럼 그대로 넘긴다.
#[tokio::test]
async fn playlist_path_with_media_body_is_bad_gateway() {
    let handler: Handler = Arc::new(|s: &Seen| match s.path.as_str() {
        "/ts.m3u8" => MockResponse::ok("video/mp4", MEDIA.to_vec()),
        "/fmp4.m3u8" => {
            let mut part = vec![0, 0, 0, 16];
            part.extend_from_slice(b"moof");
            part.extend_from_slice(&[0; 8]);
            MockResponse::ok("video/mp4", part)
        }
        "/bom.m3u8" => MockResponse::ok("text/html", "\u{feff}#EXTM3U\n#EXTINF:2,\nseg.m4s\n"),
        _ => MockResponse::ok("application/vnd.apple.mpegurl", PLAYLIST.as_bytes()),
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    for path in ["/ts.m3u8?_HLS_msn=10751&_HLS_part=1", "/fmp4.m3u8"] {
        assert_eq!(get(port, path).await.status(), 502, "{path}");
    }
    assert_eq!(get(port, "/bom.m3u8").await.status(), 200);
    assert_eq!(get(port, "/other.m3u8").await.status(), 200);
    proxy.stop();
}

/// 플레이어(`tools/ui-regression/response-check.mjs` RC01)와 같은 해시 값.
#[test]
fn request_target_hash_matches_player() {
    use super::server::request_target_hash;
    assert_eq!(
        format!(
            "{:08x}",
            request_target_hash("/x/chunklist.m3u8?_HLS_msn=5&_HLS_part=1")
        ),
        "c4700213"
    );
    assert_eq!(format!("{:08x}", request_target_hash("/a.m4s")), "7f34e371");
}

/// 모든 응답에 요청 꼬리표(`연결:순번:요청 대상 해시`)를 달고 스크립트가 읽게 연다 — 플레이어가 받은 응답이 자기
/// 요청의 것인지 대조한다. 해시는 플레이어(`cviewRequestHash`)와 같은 FNV-1a 32비트다.
#[tokio::test]
async fn responses_carry_request_tag_for_the_requested_target() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    for path in [
        "/a.m4s",
        "/x/chunklist.m3u8?_HLS_msn=5&_HLS_part=1",
        "/plain",
        "/plain?",
    ] {
        let resp = get(port, path).await;
        let tag = header(&resp, "x-cview-req").unwrap_or_else(|| panic!("{path}: 꼬리표 없음"));
        let parts: Vec<&str> = tag.split(':').collect();
        assert_eq!(parts.len(), 3, "{tag}");
        assert_eq!(
            parts[2],
            format!(
                "{:08x}",
                super::server::request_target_hash(&tp(port, path))
            ),
            "{path}"
        );
        let exposed = header(&resp, "access-control-expose-headers").unwrap_or_default();
        assert!(exposed.contains("X-CView-Req"), "{path}: {exposed}");
    }
    // 범위 응답은 Content-Range 도 함께 연다.
    let resp = get_range(port, "/a.m4s", "bytes=0-9").await;
    let exposed = header(&resp, "access-control-expose-headers").unwrap_or_default();
    assert!(
        exposed.contains("Content-Range") && exposed.contains("X-CView-Req"),
        "{exposed}"
    );
    proxy.stop();
}

/// 프록시가 직접 답하는 오류(403)·사전 요청(204)에도 꼬리표가 붙는다.
#[tokio::test]
async fn error_and_preflight_responses_carry_request_tag() {
    let proxy = LocalStreamProxy::default();
    let port = proxy
        .start("ex-nlive-streaming.navercdn.com")
        .await
        .unwrap();
    let path = "/_p_/127.0.0.1/private.m3u8";
    let resp = get(port, path).await;
    assert_eq!(resp.status(), 403);
    let tag = header(&resp, "x-cview-req").expect("403 꼬리표");
    assert!(
        tag.ends_with(&format!(
            "{:08x}",
            super::server::request_target_hash(&tp(port, path))
        )),
        "{tag}"
    );
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(
        format!("OPTIONS {} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: tauri://localhost\r\nAccess-Control-Request-Method: GET\r\n\r\n", tp(port, "/r/a.m4s")).as_bytes(),
    )
    .await
    .unwrap();
    let (status, headers, _) = read_response(&mut s).await;
    assert_eq!(status, "HTTP/1.1 204 No Content");
    assert!(
        h(&headers, "x-cview-req").is_some_and(|t| t.ends_with(&format!(
            "{:08x}",
            super::server::request_target_hash(&tp(port, "/r/a.m4s"))
        )))
    );
    assert!(
        h(&headers, "access-control-expose-headers").is_some_and(|v| v.contains("X-CView-Req"))
    );
    proxy.stop();
}

/// 같은 연결의 요청은 순번이 하나씩 는다 — 응답이 한 칸 밀리면 플레이어가 받은 꼬리표의 해시가 요청과 달라진다.
#[tokio::test]
async fn request_tag_sequence_counts_requests_on_one_connection() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let mut socket = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut tags = Vec::new();
    for path in ["/plain-1", "/plain-2"] {
        socket
            .write_all(
                format!(
                    "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n",
                    tp(port, path)
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        // 머리와 (짧은) 본문을 Content-Length 만큼 읽는다.
        loop {
            let n = tokio::time::timeout(Duration::from_secs(5), socket.read(&mut chunk))
                .await
                .unwrap()
                .unwrap();
            assert!(n > 0, "연결이 닫혔다");
            buf.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&buf).to_string();
            if let Some(end) = text.find("\r\n\r\n") {
                let len: usize = text[..end]
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().parse().unwrap())
                    })
                    .unwrap_or(0);
                if buf.len() >= end + 4 + len {
                    let tag = text[..end]
                        .lines()
                        .find_map(|l| {
                            l.strip_prefix("X-CView-Req:")
                                .or_else(|| l.strip_prefix("x-cview-req:"))
                        })
                        .map(|v| v.trim().to_string())
                        .unwrap_or_else(|| panic!("꼬리표 없음: {text}"));
                    tags.push((path, tag));
                    break;
                }
            }
        }
    }
    let first: Vec<&str> = tags[0].1.split(':').collect();
    let second: Vec<&str> = tags[1].1.split(':').collect();
    assert_eq!(first[0], second[0], "같은 연결이어야 한다: {tags:?}");
    assert_eq!((first[1], second[1]), ("1", "2"), "{tags:?}");
    for (path, tag) in &tags {
        assert!(
            tag.ends_with(&format!(
                "{:08x}",
                super::server::request_target_hash(&tp(port, path))
            )),
            "{tag}"
        );
    }
    proxy.stop();
}

#[tokio::test]
async fn unknown_length_response_keeps_connection_for_next_request() {
    // 길이를 모르는 본문(chunked)도 끝 표시까지 보낸 뒤 같은 연결로 다음 요청을 받는다 — 예전엔 매번 닫았다.
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    for round in 0..2 {
        s.write_all(
            format!(
                "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                tp(port, "/unknown/a.m4s")
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        let mut buf = Vec::new();
        let mut byte = [0u8; 1];
        while !buf.ends_with(b"\r\n0\r\n\r\n") {
            let n = s.read(&mut byte).await.unwrap();
            assert!(n > 0, "{round}번째 응답 중 연결이 닫혔다");
            buf.push(byte[0]);
        }
        let text = String::from_utf8_lossy(&buf).to_lowercase();
        assert!(text.starts_with("http/1.1 200"), "{round}: {text:.40}");
        assert!(text.contains("transfer-encoding: chunked"));
        assert!(text.contains("connection: keep-alive"));
    }
    proxy.stop();
}

// MARK: - 사전 요청

#[tokio::test]
async fn preflight_answers_204_then_ranged_get_on_same_connection() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(
        format!("OPTIONS {} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: tauri://localhost\r\nAccess-Control-Request-Method: GET\r\nAccess-Control-Request-Headers: range, x-evil\r\n\r\n", tp(port, "/r/a.m4s")).as_bytes(),
    )
    .await
    .unwrap();
    let (status, headers, body) = read_response(&mut s).await;
    assert_eq!(status, "HTTP/1.1 204 No Content");
    assert_eq!(h(&headers, "access-control-allow-origin"), Some("*"));
    assert_eq!(
        h(&headers, "access-control-allow-methods"),
        Some("GET, OPTIONS")
    );
    assert_eq!(h(&headers, "access-control-allow-headers"), Some("range"));
    assert!(h(&headers, "access-control-max-age").is_some());
    assert_eq!(h(&headers, "connection"), Some("keep-alive"));
    assert!(body.is_empty());
    assert!(mock.seen().is_empty(), "사전 요청이 상류로 나갔다");

    s.write_all(
        format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-399\r\n\r\n",
            tp(port, "/r/a.m4s")
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let (status, headers, body) = read_response(&mut s).await;
    assert_eq!(status, "HTTP/1.1 206 Partial Content");
    assert_eq!(h(&headers, "content-range"), Some("bytes 0-399/1000"));
    assert_eq!(body, &range_body()[..400]);

    // 거절할 경로의 사전 요청은 403 close, 타임시프트 형식은 GET 과 같은 해석.
    for (target, expected) in [
        ("/_p_/evil.com/a.m4s", 403),
        ("/_ts/abc/index.m3u8", 204),
        ("/_ts/abc/seg/x.m4v", 403),
    ] {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(
            format!(
                "OPTIONS {} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                tp(port, target)
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        let (status, headers, _) = read_response(&mut s).await;
        assert!(
            status.starts_with(&format!("HTTP/1.1 {expected} ")),
            "{target}: {status}"
        );
        let conn = if expected == 403 {
            "close"
        } else {
            "keep-alive"
        };
        assert_eq!(h(&headers, "connection"), Some(conn), "{target}");
    }
    proxy.stop();
}

// MARK: - SMP 토큰

#[tokio::test]
async fn loopback_attaches_smp_token_to_segments() {
    const TOKEN: &str = "st=1790000000~exp=1790086400~acl=*/tm/*~hmac=0a1b2c";
    let handler: Handler = Arc::new(|s: &Seen| {
        if s.path.ends_with(".m3u8") {
            MockResponse::ok(
                "application/vnd.apple.mpegurl",
                "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg_1.m4v\n",
            )
        } else {
            MockResponse::ok("video/mp4", "segment")
        }
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy
        .start("ex-nlive-streaming.navercdn.com")
        .await
        .unwrap();
    proxy.set_smp_segment_token_rewrite(true);
    get(port, &format!("/tm/1080p/chunklist.m3u8?hdnts={TOKEN}"))
        .await
        .bytes()
        .await
        .unwrap();
    get(port, "/tm/1080p/seg_1.m4v")
        .await
        .bytes()
        .await
        .unwrap();
    let seen = mock.seen();
    let seg = seen.iter().find(|s| s.path.ends_with("seg_1.m4v")).unwrap();
    assert_eq!(
        seg.query.as_deref(),
        Some(format!("__bgda__={TOKEN}").as_str())
    );
    let pl = seen.iter().find(|s| s.path.ends_with(".m3u8")).unwrap();
    assert!(!pl.query.clone().unwrap_or_default().contains("__bgda__"));
    proxy.stop();
}

// MARK: - 인증

#[tokio::test]
async fn key_url_gets_login_cookies_others_do_not() {
    let handler: Handler =
        Arc::new(|_| MockResponse::ok("application/octet-stream", vec![1u8; 16]));
    let mock = spawn_mock(handler).await;
    let cookies: CookieProvider = Arc::new(|| {
        vec![
            PlaybackCookie::new("NID_SES", "fixture-session"),
            PlaybackCookie::new("OTHER", "x"),
        ]
    });
    let proxy = LocalStreamProxy::with_upstream_override(cookies, override_to(mock.port));
    let port = proxy.start(HOST).await.unwrap();
    get(
        port,
        "/_p_/api.chzzk.naver.com/service/v1/encryption/lives/123/aes_key",
    )
    .await
    .bytes()
    .await
    .unwrap();
    get(port, "/seg.m4s").await.bytes().await.unwrap();
    let seen = mock.seen();
    assert_eq!(seen[0].host, "api.chzzk.naver.com");
    assert_eq!(seen[0].cookie.as_deref(), Some("NID_SES=fixture-session"));
    assert!(seen[1].cookie.is_none());
    proxy.stop();
}

#[tokio::test]
async fn consecutive_403_notifies_auth_failure() {
    let handler: Handler = Arc::new(|_| MockResponse {
        status: 403,
        ..Default::default()
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let fired = Arc::new(Mutex::new(0));
    let f = fired.clone();
    proxy.set_on_upstream_auth_failure(Some(Arc::new(move || *f.lock().unwrap() += 1)));
    for i in 0..3 {
        get(port, &format!("/s{i}.m4s"))
            .await
            .bytes()
            .await
            .unwrap();
    }
    assert_eq!(*fired.lock().unwrap(), 1);
    assert_eq!(proxy.network_stats().consecutive_403_count, 0);
    proxy.stop();
}

/// [B8] 출처 머리 없는 요청(같은 Mac 의 다른 프로세스·no-cors)도 경로 토큰이 없거나 틀리면 403 — 상류(키 URL 포함)에
/// 닿지 않고, 연속 403 계수·재연결 통보에도 들어가지 않는다.
#[tokio::test]
async fn requests_without_path_token_are_refused_before_upstream() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let fired = Arc::new(Mutex::new(0));
    let f = fired.clone();
    proxy.set_on_upstream_auth_failure(Some(Arc::new(move || *f.lock().unwrap() += 1)));
    let wrong = "f".repeat(32);
    for target in [
        "/r/a.m4s".to_string(),
        "/_p_/api.chzzk.naver.com/key".to_string(),
        format!("/{wrong}/r/a.m4s"),
        format!("/{wrong}/_p_/api.chzzk.naver.com/key"),
        format!("/{}/r/a.m4s", &token(port)[..31]),
        format!("/{}r/a.m4s", token(port)),
    ] {
        for _ in 0..4 {
            let resp = client()
                .get(format!("http://127.0.0.1:{port}{target}"))
                .timeout(Duration::from_secs(5))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), 403, "{target}");
        }
    }
    assert!(mock.seen().is_empty(), "토큰 없는 요청이 상류에 닿았다");
    assert_eq!(
        *fired.lock().unwrap(),
        0,
        "토큰 거절이 재연결 통보로 세어졌다"
    );
    assert_eq!(proxy.network_stats().consecutive_403_count, 0);
    // 사전 요청도 토큰이 있어야 한다.
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(
        b"OPTIONS /r/a.m4s HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: tauri://localhost\r\nAccess-Control-Request-Method: GET\r\n\r\n",
    )
    .await
    .unwrap();
    let (status, _, _) = read_response(&mut s).await;
    assert!(status.starts_with("HTTP/1.1 403"), "{status}");
    // 맞는 토큰이면 그대로 지난다.
    assert_eq!(get(port, "/r/a.m4s").await.status(), 200);
    assert_eq!(mock.seen().len(), 1);
    proxy.stop();
}

/// [B8] 띄울 때마다 토큰이 바뀐다 — 앞 실행의 주소(토큰)로는 새 리스너를 쓸 수 없다. 토큰은 128비트 16진.
#[tokio::test]
async fn path_token_is_fresh_per_start() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let first = token(port);
    assert_eq!(first.len(), 32);
    assert!(
        first
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    );
    let old_url = proxy.proxy_url(&Url::parse(&format!("https://{HOST}/r/a.m4s")).unwrap());
    assert!(
        old_url.path().starts_with(&format!("/{first}/")),
        "{old_url}"
    );
    proxy.stop();
    assert!(proxy.local_base().is_none());
    let port2 = proxy.start(HOST).await.unwrap();
    let second = token(port2);
    assert_ne!(first, second);
    let stale = client()
        .get(format!("http://127.0.0.1:{port2}/{first}/r/a.m4s"))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), 403);
    assert_eq!(get(port2, "/r/a.m4s").await.status(), 200);
    assert_eq!(
        proxy.local_base().as_deref(),
        Some(format!("http://127.0.0.1:{port2}/{second}").as_str())
    );
    proxy.stop();
}

// MARK: - 일시적 실패 · 클라이언트 이탈

#[tokio::test]
async fn transient_failure_is_retried_once_with_same_range() {
    let attempts = Arc::new(Mutex::new(0));
    let a = attempts.clone();
    let handler: Handler = Arc::new(move |s: &Seen| {
        let mut n = a.lock().unwrap();
        *n += 1;
        if *n == 1 {
            return MockResponse {
                drop_connection: true,
                ..Default::default()
            };
        }
        let body = range_body();
        let mut r = MockResponse::ok("video/mp4", body[400..].to_vec());
        r.status = 206;
        r.headers
            .push(("Content-Range".into(), "bytes 400-999/1000".into()));
        assert_eq!(s.range.as_deref(), Some("bytes=400-999"));
        r
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let resp = get_range(port, "/flaky.m4s", "bytes=400-999").await;
    assert_eq!(resp.status(), 206);
    assert_eq!(resp.bytes().await.unwrap().len(), 600);
    assert_eq!(
        mock.ranges("/flaky.m4s"),
        vec![Some("bytes=400-999".into()), Some("bytes=400-999".into())]
    );
    proxy.stop();
}

/// 연결이 계속 끊겨 502 를 돌려준 요청도 오류로 센다(재시도 한 번은 따로 세지 않는다). 재시도로 살아난 요청은 성공 하나.
#[tokio::test]
async fn upstream_connection_failures_are_counted_as_errors() {
    let handler: Handler = Arc::new(|_| MockResponse {
        drop_connection: true,
        ..Default::default()
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    assert_eq!(get(port, "/dead.m4s").await.status(), 502);
    assert_eq!(get(port, "/dead.m3u8").await.status(), 502);
    let stats = proxy.network_stats();
    assert_eq!(stats.total_requests, 2, "{stats:?}");
    assert_eq!(
        stats.error_count, 2,
        "연결 실패가 오류로 세어지지 않았다: {stats:?}"
    );
    proxy.stop();
}

#[tokio::test]
async fn client_leaving_mid_body_counts_abort() {
    let handler: Handler = Arc::new(|_| MockResponse {
        stall: true,
        ..MockResponse::ok("video/mp4", vec![7u8; 64])
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(
        format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            tp(port, "/stall.m4s")
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let mut buf = [0u8; 256];
    let _ = s.read(&mut buf).await.unwrap();
    drop(s);
    let p = proxy.clone();
    assert!(eventually(|| p.inner.telemetry.client_aborts() >= 1).await);
    // [39차 A-PLAY05] 중단 수만이 아니라 최근 전송 기록에도 `clientAbort` 한 건이 남는다.
    let p = proxy.clone();
    assert!(
        eventually(|| p
            .transfer_diagnostics()
            .iter()
            .any(|r| r.outcome == "clientAbort"))
        .await,
        "본문 도중 떠난 요청이 전송 기록에 없다"
    );
    proxy.stop();
}

/// 머리를 보낸 뒤 상류가 본문을 끊으면(알린 길이보다 짧게 닫힘) 오류로 센다 — 예전엔 머리만 보고 성공으로만 셌다.
#[tokio::test]
async fn upstream_cut_mid_body_counts_as_error() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 1000\r\n\r\n",
                    )
                    .await;
                let _ = stream.write_all(&[9u8; 64]).await;
                // 알린 1000바이트 중 64바이트만 보내고 끊는다.
            });
        }
    });
    let proxy =
        LocalStreamProxy::with_upstream_override(Arc::new(Vec::new), override_to(upstream_port));
    let port = proxy.start(HOST).await.unwrap();
    let resp = get(port, "/cut.m4s").await;
    assert_eq!(resp.status(), 200);
    assert!(resp.bytes().await.is_err(), "잘린 본문이 정상으로 끝났다");
    let p = proxy.clone();
    assert!(
        eventually(|| p.network_stats().error_count >= 1).await,
        "본문 도중 끊긴 조각이 오류로 세어지지 않았다: {:?}",
        proxy.network_stats()
    );
    assert_eq!(proxy.network_stats().total_requests, 1, "요청을 두 번 셌다");
    assert_eq!(proxy.inner.telemetry.supply_totals().truncated_bodies, 1);
    proxy.stop();
}

/// 마지막 핸들이 정지 없이 사라지면 리스너(로컬 포트)도 닫힌다.
#[tokio::test]
async fn dropping_last_handle_closes_listener() {
    let proxy = LocalStreamProxy::default();
    let port = proxy.start(HOST).await.unwrap();
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_ok());
    drop(proxy);
    let mut closed = false;
    for _ in 0..200 {
        if TcpStream::connect(("127.0.0.1", port)).await.is_err() {
            closed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(closed, "핸들을 모두 버렸는데 포트가 열려 있다");
}

/// 소유 판 토큰 정규화는 빌린 판과 같은 결과다(바꿀 것이 없으면 그대로).
#[test]
fn owned_token_canonicalization_matches_borrowed() {
    for path in [
        "/live/a/1080p/seg.m4s",
        "/live/abc/hdntl=exp=1~acl=*%2F*~hmac=0/1080p/1080p_48216_2.m4v",
        "/live/hdntl%3Dexp%3D1%7Eacl%3D%2a%2f%2a/x.m3u8?q=%7E",
        "/a%2/b%",
        "/x?y=%2f",
        "/",
    ] {
        assert_eq!(
            routing::canonicalize_akamai_token_path_owned(path.to_string()),
            routing::canonicalize_akamai_token_path(path),
            "{path}"
        );
    }
}

#[tokio::test]
async fn upstream_waiting_client_abort_cancels_upstream() {
    let handler: Handler = Arc::new(|_| MockResponse {
        delay: Some(Duration::from_secs(30)),
        ..MockResponse::ok("video/mp4", vec![1u8; 10])
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let result = client()
        .get(format!("{b}/slow.m4s", b = base(port)))
        .timeout(Duration::from_millis(200))
        .send()
        .await;
    assert!(result.is_err(), "시한 안에 응답이 왔다");
    tokio::time::sleep(Duration::from_millis(100)).await;
    // 재시도하지 않는다 — 상류 요청은 정확히 한 번.
    assert_eq!(mock.seen().len(), 1);
    proxy.stop();
}

// MARK: - 타임시프트

#[derive(Default)]
struct FakeRecorder {
    commits: Mutex<Vec<(TeeDestination, usize)>>,
    observed: Mutex<Vec<String>>,
}

impl TimeshiftBackend for FakeRecorder {
    fn session_id(&self) -> String {
        "sid1".into()
    }
    fn local_playlist(&self, start_offset: Option<f64>) -> Option<String> {
        start_offset.map(|s| format!("#EXTM3U\n#X-START:{s}\n"))
    }
    fn local_segment(&self, seq: i64) -> Option<Vec<u8>> {
        (seq == 3).then(|| vec![3u8; 5])
    }
    fn local_init(&self, id: i64) -> Option<Vec<u8>> {
        (id == 0).then(|| vec![0u8; 2])
    }
    fn observe_playlist(&self, _: &str, url: &Url, _: bool, _: Option<&Url>) {
        self.observed.lock().unwrap().push(url.path().to_string());
    }
    fn tee_destination(&self, url: &Url) -> Option<TeeDestination> {
        url.path()
            .ends_with("rec.m4v")
            .then_some(TeeDestination::Slot(TeeTarget::Segment { seq: 9 }))
    }
    fn commit(&self, d: &TeeDestination, data: Vec<u8>) {
        self.commits.lock().unwrap().push((d.clone(), data.len()));
    }
    fn abandon(&self, _: &TeeDestination) {}
    fn stop(&self) {}
}

#[tokio::test]
async fn serves_timeshift_and_tees_segments() {
    let handler: Handler = Arc::new(|s: &Seen| {
        if s.path.ends_with(".m3u8") {
            MockResponse::ok("application/vnd.apple.mpegurl", "#EXTM3U\nrec.m4v\n")
        } else {
            MockResponse::ok("video/mp4", vec![9u8; 123])
        }
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    assert!(proxy.timeshift_playlist_url(5.0).is_none());
    let recorder = Arc::new(FakeRecorder::default());
    proxy.attach_timeshift(recorder.clone());
    assert_eq!(
        proxy.timeshift_playlist_url(5.0).unwrap().as_str(),
        format!("{b}/_ts/sid1/index.m3u8?start=5.000", b = base(port))
    );

    let pl = get(port, "/_ts/sid1/index.m3u8?start=12").await;
    assert_eq!(pl.status(), 200);
    assert!(pl.text().await.unwrap().contains("#X-START:12"));
    assert_eq!(get(port, "/_ts/sid1/index.m3u8").await.status(), 503);
    assert_eq!(get(port, "/_ts/other/seg/3.m4v").await.status(), 404);
    assert_eq!(
        get(port, "/_ts/sid1/seg/3.m4v")
            .await
            .bytes()
            .await
            .unwrap()
            .len(),
        5
    );
    assert_eq!(get(port, "/_ts/sid1/init/0.mp4").await.status(), 200);
    assert_eq!(get(port, "/_ts/sid1/seg/4.m4v").await.status(), 404);
    assert!(mock.seen().is_empty(), "타임시프트 요청이 상류로 나갔다");

    get(port, "/live/list.m3u8").await.bytes().await.unwrap();
    assert_eq!(*recorder.observed.lock().unwrap(), vec!["/live/list.m3u8"]);
    get(port, "/live/rec.m4v").await.bytes().await.unwrap();
    // 구간 요청은 복사하지 않는다.
    get_range(port, "/live/rec.m4v", "bytes=0-9")
        .await
        .bytes()
        .await
        .unwrap();
    let r = recorder.clone();
    assert!(eventually(|| !r.commits.lock().unwrap().is_empty()).await);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        *recorder.commits.lock().unwrap(),
        vec![(TeeDestination::Slot(TeeTarget::Segment { seq: 9 }), 123)]
    );
    proxy.stop();
    assert!(proxy.timeshift_backend().is_none());
}

#[tokio::test]
async fn upstream_fetch_uses_same_headers_and_validates_ranges() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let url = Url::parse("https://video.pstatic.net/r/x.m4s").unwrap();
    let (data, resp) = proxy
        .upstream_fetch(
            &url,
            Some(crate::manifest::ByteRange {
                length: 10,
                offset: Some(5),
            }),
        )
        .await;
    assert_eq!(resp.status, 206);
    assert_eq!(resp.content_range.as_deref(), Some("bytes 5-14/1000"));
    assert_eq!(data.unwrap(), &range_body()[5..15]);
    let (none, bad) = proxy
        .upstream_fetch(
            &url,
            Some(crate::manifest::ByteRange {
                length: -1,
                offset: Some(0),
            }),
        )
        .await;
    assert!(none.is_none());
    assert_eq!(bad.status, 0);
    let (_, denied) = proxy
        .upstream_fetch(&Url::parse("https://evil.com/x").unwrap(), None)
        .await;
    assert_eq!(denied.status, 0);
}

/// 레코더의 상류 본문은 상한까지만 메모리에 담는다.
#[tokio::test]
async fn capped_body_stops_at_the_limit() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let whole = range_body();
    let read =
        |max: usize| async move { super::read_capped(get(port, "/r/x.m4s").await, max).await };
    assert_eq!(read(whole.len()).await.unwrap(), &whole[..]);
    assert!(read(whole.len() - 1).await.is_none());
    proxy.stop();
}

#[tokio::test]
async fn supply_gap_is_noted_only_for_segments() {
    let handler: Handler = Arc::new(|s: &Seen| {
        if s.path.ends_with(".m3u8") {
            MockResponse::ok("application/vnd.apple.mpegurl", "#EXTM3U\n")
        } else {
            MockResponse::ok("video/mp4", vec![1u8; 4])
        }
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    get(port, "/a.m3u8").await.bytes().await.unwrap();
    get(port, "/a.m4s").await.bytes().await.unwrap();
    // 직전 세그먼트 시각이 기록됐으면 아주 먼 미래의 도착은 (워밍업) 공백으로 판정된다.
    let far = proxy.monotonic_now() + 100.0;
    assert_eq!(
        proxy.note_segment_request_arrived(far),
        Some(SupplyGapCause::Client)
    );
    proxy.stop();
}

#[tokio::test]
async fn foreign_origin_is_refused() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(
        format!(
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\n\r\n",
            tp(port, "/r/a.m4s")
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let (status, headers, _) = read_response(&mut s).await;
    assert!(status.starts_with("HTTP/1.1 403"), "{status}");
    assert_eq!(
        h(&headers, "access-control-allow-origin"),
        None,
        "다른 출처는 거절 응답도 읽지 못한다"
    );
    proxy.stop();
}

/// 앱 출처의 요청에는 `*` 대신 그 출처만 허락한다.
#[tokio::test]
async fn app_origin_is_reflected() {
    let mock = spawn_mock(range_handler()).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    for origin in ["tauri://localhost", "http://tauri.localhost"] {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(
            format!(
                "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: {origin}\r\nRange: bytes=0-3\r\n\r\n",
                tp(port, "/r/a.m4s")
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        let (status, headers, _) = read_response(&mut s).await;
        assert!(status.starts_with("HTTP/1.1 206"), "{status}");
        assert_eq!(h(&headers, "access-control-allow-origin"), Some(origin));
        assert_eq!(h(&headers, "vary"), Some("Origin"));
    }
    proxy.stop();
}

/// 만들고 버린 프록시의 약한 참조가 성능 목록에 쌓이지 않는다(디버그 로그를 켜지 않아도).
#[test]
fn perf_registry_drops_dead_proxies_without_debug_log() {
    for _ in 0..60 {
        drop(LocalStreamProxy::new(Arc::new(Vec::new)));
    }
    let keep = LocalStreamProxy::new(Arc::new(Vec::new));
    // 같은 프로세스의 다른 테스트가 살려 둔 프록시가 있을 수 있어 넉넉히 잡는다 — 예전엔 60개 넘게 남았다.
    assert!(
        super::perf_registry_len() < 30,
        "죽은 참조가 남았다: {}",
        super::perf_registry_len()
    );
    drop(keep);
}

/// 실제 인메모리 링 녹화기 — hls.js 처럼 프록시로 재생목록·init·세그먼트를 받으면 기록되고, `/_ts/` 로 다시 서빙된다.
#[tokio::test]
async fn memory_ring_recorder_records_through_proxy_and_serves_timeshift() {
    use super::timeshift_ring::TimeshiftRingRecorder;
    use crate::coordinator::TimeshiftRecordingConfig;

    let handler: Handler = Arc::new(|s: &Seen| {
        if s.path.ends_with(".m3u8") {
            MockResponse::ok(
                "application/vnd.apple.mpegurl",
                "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:40\n\
                 #EXT-X-MAP:URI=\"init.mp4?hdnts=a\"\n#EXTINF:2.0,\ns40.m4v?hdnts=a\n#EXTINF:2.0,\ns41.m4v?hdnts=a\n",
            )
        } else if s.path.ends_with("init.mp4") {
            MockResponse::ok("video/mp4", b"INIT".to_vec())
        } else {
            let n: u8 = if s.path.ends_with("s40.m4v") { 40 } else { 41 };
            MockResponse::ok("video/mp4", vec![n; 300])
        }
    });
    let mock = spawn_mock(handler).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let recorder = Arc::new(TimeshiftRingRecorder::new(&TimeshiftRecordingConfig {
        max_duration: 600.0,
        budget_limit_bytes: 64 * 1024 * 1024,
    }));
    proxy.attach_timeshift(recorder.clone());
    let sid = recorder.session_id();
    assert_eq!(
        get(port, &format!("/_ts/{sid}/index.m3u8?start=3"))
            .await
            .status(),
        503,
        "기록 전"
    );

    let listing = get(port, "/live/abc/list.m3u8").await.text().await.unwrap();
    assert!(listing.contains("s40.m4v"));
    for path in ["init.mp4?hdnts=a", "s40.m4v?hdnts=a", "s41.m4v?hdnts=a"] {
        get(port, &format!("/live/abc/{path}"))
            .await
            .bytes()
            .await
            .unwrap();
    }
    let r = recorder.clone();
    assert!(eventually(|| r.recorded_segments() == 2).await);
    assert_eq!(recorder.recorded_duration(), 4.0);

    let resp = get(port, &format!("/_ts/{sid}/index.m3u8?start=3")).await;
    assert_eq!(resp.status(), 200);
    let text = resp.text().await.unwrap();
    assert!(
        text.contains("#EXT-X-START:TIME-OFFSET=-3.000,PRECISE=YES"),
        "{text}"
    );
    assert!(text.contains("#EXT-X-MAP:URI=\"init/0.mp4\""), "{text}");
    assert!(
        text.contains("seg/0.m4v") && text.contains("seg/1.m4v"),
        "{text}"
    );
    let seen_before = mock.seen().len();
    // 재생목록의 상대 주소가 가리키는 곳에서 그대로 받는다(상류로 나가지 않는다).
    let init = get(port, &format!("/_ts/{sid}/init/0.mp4")).await;
    assert_eq!(init.bytes().await.unwrap().as_ref(), b"INIT");
    let seg = get(port, &format!("/_ts/{sid}/seg/1.m4v")).await;
    assert_eq!(header(&seg, "content-type").as_deref(), Some("video/mp4"));
    assert_eq!(seg.bytes().await.unwrap().to_vec(), vec![41u8; 300]);
    assert_eq!(
        get(port, &format!("/_ts/{sid}/seg/2.m4v")).await.status(),
        404
    );
    assert_eq!(mock.seen().len(), seen_before);
    // 같은 조각을 다시 받아도 두 번 기록하지 않는다.
    get(port, "/live/abc/s41.m4v?hdnts=b")
        .await
        .bytes()
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(recorder.recorded_segments(), 2);

    proxy.stop();
    assert_eq!(
        recorder.recorded_duration(),
        0.0,
        "프록시를 멈추면 기록을 비운다"
    );
}

// MARK: - HTTP/2 상류 연결 감시

/// HTTP/2 모의 상류 — 앞의 TCP 중계가 첫 연결만, `stall_first` 가 울리면 소켓을 닫지 않은 채 전달을 멈춘다(죽은 회선 모의).
struct H2Mock {
    port: u16,
    connections: Arc<AtomicUsize>,
    requests: Arc<AtomicUsize>,
    stall_first: Arc<tokio::sync::Notify>,
}

/// 응답은 `delay` 뒤에 머리를 보내고, 본문 `chunks` 조각을 1초마다 하나씩 보낸다.
async fn spawn_h2_mock(delay: Duration, chunks: usize) -> H2Mock {
    let upstream = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let upstream_port = upstream.local_addr().unwrap().port();
    let requests = Arc::new(AtomicUsize::new(0));
    let seen = requests.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = upstream.accept().await {
            let seen = seen.clone();
            let svc = service_fn(move |_req: Request<Incoming>| {
                seen.fetch_add(1, Ordering::SeqCst);
                async move {
                    tokio::time::sleep(delay).await;
                    let body = futures_util::stream::unfold(0, move |sent| async move {
                        if sent == chunks {
                            return None;
                        }
                        if sent > 0 {
                            tokio::time::sleep(Duration::from_secs(1)).await;
                        }
                        let frame = Frame::data(Bytes::from_static(b"chunk"));
                        Some((Ok::<_, Infallible>(frame), sent + 1))
                    });
                    Response::builder()
                        .header("Content-Type", "video/mp4")
                        .body(StreamBody::new(body))
                }
            });
            tokio::spawn(
                hyper::server::conn::http2::Builder::new(TokioExecutor::new())
                    .serve_connection(TokioIo::new(stream), svc),
            );
        }
    });

    let relay = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = relay.local_addr().unwrap().port();
    let connections = Arc::new(AtomicUsize::new(0));
    let stall_first = Arc::new(tokio::sync::Notify::new());
    let (count, stall) = (connections.clone(), stall_first.clone());
    tokio::spawn(async move {
        while let Ok((mut down, _)) = relay.accept().await {
            let first = count.fetch_add(1, Ordering::SeqCst) == 0;
            let stall = stall.clone();
            tokio::spawn(async move {
                let mut up = TcpStream::connect(("127.0.0.1", upstream_port))
                    .await
                    .unwrap();
                tokio::select! {
                    _ = tokio::io::copy_bidirectional(&mut down, &mut up) => {}
                    // 두 소켓을 쥔 채 멈춘다 — 놓으면 연결이 닫혀 클라이언트가 바로 알아챈다.
                    _ = stall.notified(), if first => std::future::pending::<()>().await,
                }
            });
        }
    });
    H2Mock {
        port,
        connections,
        requests,
        stall_first,
    }
}

/// 실제 설정 그대로에 HTTP/2 만 강제한 프록시와 그 포트 — 모의 상류는 평문이라 ALPN 으로 고르지 못한다.
/// `start` 가 상류 세션을 비우므로 띄운 뒤에 넣는다.
async fn start_h2_proxy(mock: &H2Mock) -> (LocalStreamProxy, u16) {
    let proxy =
        LocalStreamProxy::with_upstream_override(Arc::new(Vec::new), override_to(mock.port));
    let port = proxy.start(HOST).await.unwrap();
    let client = proxy
        .client_builder()
        .http2_prior_knowledge()
        .build()
        .unwrap();
    lock(&proxy.inner.session).client = Some(client);
    (proxy, port)
}

/// 닫히지 않은 채 응답만 끊긴 HTTP/2 연결을 버리고 새 연결로 나간다 — 예전엔 hls.js 가 몇 번을 다시 요청해도 같은 죽은 연결을
/// 써, API 는 정상인데 영상만 1분 넘게 멈췄다.
#[tokio::test]
async fn dead_h2_connection_is_replaced_while_the_player_keeps_retrying() {
    let mock = spawn_h2_mock(Duration::ZERO, 1).await;
    let (proxy, port) = start_h2_proxy(&mock).await;
    let first = get(port, "/live/a/s1.m4v").await;
    assert_eq!(first.status(), 200);
    assert_eq!(first.bytes().await.unwrap().as_ref(), b"chunk");
    assert_eq!(mock.connections.load(Ordering::SeqCst), 1);

    mock.stall_first.notify_one();
    let started = Instant::now();
    let mut recovered = false;
    while !recovered && started.elapsed() < Duration::from_secs(12) {
        // hls.js 처럼 3초마다 끊고 다시 요청한다.
        let sent = client()
            .get(format!("{b}/live/a/s2.m4v", b = base(port)))
            .timeout(Duration::from_secs(3))
            .send()
            .await;
        recovered = sent.is_ok_and(|r| r.status() == 200);
        if !recovered {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    assert!(recovered, "죽은 연결을 12초 넘게 계속 다시 썼다");
    assert_eq!(mock.connections.load(Ordering::SeqCst), 2);
    proxy.stop();
}

/// 대조군 — 첫 바이트가 늦고(ping 에는 답한다) 본문이 1초마다 조금씩 오는 느린 응답은 12초가 지나도 끊지 않는다.
#[tokio::test]
async fn slow_h2_response_is_not_cut_by_the_keep_alive() {
    let mock = spawn_h2_mock(Duration::from_secs(6), 8).await;
    let (proxy, port) = start_h2_proxy(&mock).await;
    let started = Instant::now();
    let resp = client()
        .get(format!("{b}/live/a/s1.m4v", b = base(port)))
        .timeout(Duration::from_secs(25))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.bytes().await.unwrap().len(), 8 * b"chunk".len());
    assert!(started.elapsed() > Duration::from_secs(12));
    assert_eq!(mock.connections.load(Ordering::SeqCst), 1);
    assert_eq!(
        mock.requests.load(Ordering::SeqCst),
        1,
        "중간에 다시 요청했다"
    );
    proxy.stop();
}

/// 상류 HTTP 버전은 세션(연결 풀)마다 한 번만 남긴다 — 요청마다 남기면 로그가 조각 수만큼 는다.
#[tokio::test]
async fn upstream_http_version_is_noted_once_per_session() {
    let mock = spawn_mock(Arc::new(|_| MockResponse::ok("video/mp4", "x"))).await;
    let proxy = proxy_for(&mock);
    let port = proxy.start(HOST).await.unwrap();
    let url = Url::parse("https://video.pstatic.net/live/a/s1.m4v").unwrap();
    let _ = proxy.upstream_client();
    assert!(proxy.note_upstream_version(http::Version::HTTP_11, &url));
    assert!(!proxy.note_upstream_version(http::Version::HTTP_11, &url));

    proxy.reset_session();
    assert_eq!(get(port, "/live/a/s1.m4v").await.status(), 200);
    assert!(
        !proxy.note_upstream_version(http::Version::HTTP_11, &url),
        "새 세션의 첫 응답이 버전을 남기지 않았다"
    );
    proxy.reset_session();
    let _ = proxy.upstream_client();
    assert!(proxy.note_upstream_version(http::Version::HTTP_11, &url));
    proxy.stop();
}
