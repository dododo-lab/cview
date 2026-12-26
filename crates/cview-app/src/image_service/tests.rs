use super::*;
use async_trait::async_trait;
use cview_networking::{HttpResponse, TransportError};
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

/// 요청 수를 세고, 차례로 정한 응답을 내는 전송.
struct Fake {
    calls: AtomicUsize,
    offline: std::sync::atomic::AtomicBool,
    body: Mutex<Vec<u8>>,
    status: Mutex<u16>,
    delay_ms: u64,
    last_if_none_match: Mutex<Option<String>>,
}

impl Fake {
    fn new(delay_ms: u64) -> Arc<Self> {
        Arc::new(Self {
            calls: AtomicUsize::new(0),
            offline: false.into(),
            body: Mutex::new(b"img-1".to_vec()),
            status: Mutex::new(200),
            delay_ms,
            last_if_none_match: Mutex::new(None),
        })
    }
}

#[async_trait]
impl HttpTransport for Fake {
    async fn send(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        *self.last_if_none_match.lock().unwrap() = req.header("If-None-Match").map(str::to_string);
        assert!(req.header("Cookie").is_none(), "쿠키를 붙이지 않는다");
        assert_eq!(req.max_body, Some(MAX_IMAGE_BYTES), "본문 상한을 건다");
        if self.delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(self.delay_ms)).await;
        }
        if self.offline.load(Ordering::SeqCst) {
            return Err(TransportError::NotConnected);
        }
        let mut r = HttpResponse::new(
            *self.status.lock().unwrap(),
            self.body.lock().unwrap().clone(),
        );
        r.headers.push(("Content-Type".into(), "image/jpeg".into()));
        r.headers.push(("ETag".into(), "\"v1\"".into()));
        Ok(r)
    }
}

const URL: &str = "https://livecloud-thumb.akamaized.net/x/image_405.jpg";

fn service(fake: Arc<Fake>, dir: &std::path::Path, clock: Arc<AtomicI64>) -> Arc<ImageService> {
    let cache = Arc::new(ImageCache::open(dir, 10 * 1024 * 1024).unwrap());
    ImageService::with_clock(
        Some(cache),
        fake,
        Arc::new(move || clock.load(Ordering::SeqCst)),
    )
}

async fn settle() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}

#[test]
fn only_https_image_cdns_are_allowed() {
    assert!(is_allowed_image_url("https://nng-phinf.pstatic.net/a.png"));
    assert!(is_allowed_image_url(URL));
    assert!(!is_allowed_image_url("http://nng-phinf.pstatic.net/a.png"));
    assert!(!is_allowed_image_url("https://example.com/a.png"));
    assert!(is_allowed_image_url(
        "https://livecloud-thumb.akamaized.net/a.jpg"
    ));
    assert!(!is_allowed_image_url("https://other.akamaized.net/a.jpg"));
    assert!(!is_allowed_image_url(
        "https://xlivecloud-thumb.akamaized.net/a.jpg"
    ));
    assert!(!is_allowed_image_url("https://pstatic.net.evil.com/a.png"));
    assert!(!is_allowed_image_url("file:///etc/passwd"));
    assert!(!is_allowed_image_url("https://a.pstatic.net:8443/a.png"));
    assert!(!is_allowed_image_url("https://u:p@a.pstatic.net/a.png"));
    assert!(is_allowed_image_url("https://a.pstatic.net:443/a.png"));
}

#[test]
fn redirect_hops_follow_the_same_policy() {
    let allowed = |u: &Url| is_allowed_image_url(u.as_str());
    let start = Url::parse("https://nng-phinf.pstatic.net/a.png").unwrap();
    let hop = |s: &str| Url::parse(s).unwrap();
    let prev = std::slice::from_ref(&start);
    assert_eq!(
        redirect_decision(
            &hop("https://livecloud-thumb.akamaized.net/a.png"),
            prev,
            allowed
        ),
        RedirectDecision::Follow
    );
    // 허용 → 비허용 호스트, HTTPS → HTTP, 다른 포트
    for bad in [
        "https://example.com/a.png",
        "http://nng-phinf.pstatic.net/a.png",
        "https://nng-phinf.pstatic.net:8443/a.png",
        "http://127.0.0.1/a.png",
    ] {
        assert_eq!(
            redirect_decision(&hop(bad), prev, allowed),
            RedirectDecision::Forbidden,
            "{bad}"
        );
    }
    // 순환
    let second = hop("https://livecloud-thumb.akamaized.net/a.png");
    assert_eq!(
        redirect_decision(&start, &[start.clone(), second], allowed),
        RedirectDecision::Loop
    );
    // 상한
    let chain: Vec<Url> = (0..=MAX_IMAGE_REDIRECTS)
        .map(|i| hop(&format!("https://a.pstatic.net/{i}.png")))
        .collect();
    assert_eq!(
        redirect_decision(&hop("https://a.pstatic.net/last.png"), &chain, allowed),
        RedirectDecision::TooMany
    );
}

/// 로컬 통제 서버 — `/img/*` 만 허용 목적지로 보고, 경로마다 정한 응답을 낸다. 받은 경로를 기록한다.
async fn redirect_server() -> (u16, Arc<Mutex<Vec<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(Mutex::new(Vec::new()));
    let log = hits.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            let log = log.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
                log.lock().unwrap().push(path.clone());
                let base = format!("http://127.0.0.1:{port}");
                let resp = match path.as_str() {
                        "/img/start" => redirect_to(&format!("{base}/img/final")),
                        "/img/out" => redirect_to(&format!("{base}/evil")),
                        "/img/loop" => redirect_to(&format!("{base}/img/loop")),
                        _ => "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 3\r\nConnection: close\r\n\r\npng".to_string(),
                    };
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });
    (port, hits)
}

fn redirect_to(location: &str) -> String {
    format!(
        "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

#[tokio::test]
async fn client_checks_every_redirect_hop_against_a_local_server() {
    let (port, hits) = redirect_server().await;
    let client = reqwest::Client::builder()
        .redirect(redirect_policy_with(|u| u.path().starts_with("/img/")))
        .build()
        .unwrap();
    let base = format!("http://127.0.0.1:{port}");
    // 허용 → 허용: 따라간다
    let ok = client
        .get(format!("{base}/img/start"))
        .send()
        .await
        .unwrap();
    assert_eq!(ok.status(), 200);
    assert_eq!(ok.url().path(), "/img/final");
    // 허용 → 비허용: 목적지에 접속하지 않는다
    let out = client.get(format!("{base}/img/out")).send().await;
    assert!(out.unwrap_err().is_redirect());
    // 순환: 멈춘다
    let looped = client.get(format!("{base}/img/loop")).send().await;
    assert!(looped.unwrap_err().is_redirect());
    let hits = hits.lock().unwrap().clone();
    assert!(
        !hits.iter().any(|p| p == "/evil"),
        "비허용 목적지 요청: {hits:?}"
    );
    assert_eq!(hits.iter().filter(|p| *p == "/img/loop").count(), 1);
}

#[test]
fn request_paths_split_kind_and_url() {
    let (k, u) =
        parse_request_path("/live%2Fhttps%3A%2F%2Fa.pstatic.net%2Fx.jpg%3Ftype%3Df120").unwrap();
    assert_eq!(k, ImageKind::Live);
    assert_eq!(u, "https://a.pstatic.net/x.jpg?type=f120");
    let (k, u) = parse_request_path("/avatar/https://a.pstatic.net/p.png").unwrap();
    assert_eq!(k, ImageKind::Avatar);
    assert_eq!(u, "https://a.pstatic.net/p.png");
    assert!(parse_request_path("/live").is_none());
}

#[tokio::test]
async fn oversized_images_are_not_cached() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::new(0);
    *fake.body.lock().unwrap() = vec![0u8; MAX_IMAGE_BYTES + 1];
    let clock = Arc::new(AtomicI64::new(0));
    let s = service(fake.clone(), dir.path(), clock.clone());
    assert!(s.load(URL, ImageKind::Live).await.is_err());
    settle().await;
    assert_eq!(s.hot().bytes(), 0, "메모리에 넣지 않는다");
    // 실패 기억(15초)이 지난 뒤 다시 부르면 다시 받는다 — 정상 크기면 보인다.
    clock.store(16_000, Ordering::SeqCst);
    *fake.body.lock().unwrap() = b"img-1".to_vec();
    assert_eq!(
        s.load(URL, ImageKind::Live).await.unwrap().bytes.as_slice(),
        b"img-1"
    );
}

#[tokio::test]
async fn concurrent_loads_share_one_request_and_then_hit_memory() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::new(30);
    let s = service(fake.clone(), dir.path(), Arc::new(AtomicI64::new(0)));
    let (a, b) = tokio::join!(s.load(URL, ImageKind::Live), s.load(URL, ImageKind::Live));
    assert_eq!(a.unwrap().bytes.as_slice(), b"img-1");
    assert_eq!(b.unwrap().bytes.as_slice(), b"img-1");
    assert_eq!(fake.calls.load(Ordering::SeqCst), 1);
    s.load(URL, ImageKind::Live).await.unwrap();
    assert_eq!(fake.calls.load(Ordering::SeqCst), 1, "신선하면 받지 않는다");
}

/// 40차(core C02 · 감사 0516-C02): 콜드 미스에서 정적 요청이 먼저 받기를 시작하고 라이브 요청이 합류해도, 라이브 요청은
/// 라이브 종류(웹뷰 `no-cache`)로 받는다 — 예전엔 리더의 정적 종류(하루 캐시)를 받았다.
#[tokio::test]
async fn pass40_c02_live_request_joining_a_static_fetch_stays_live() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::new(SLOW_MS);
    let s = service(fake.clone(), dir.path(), Arc::new(AtomicI64::new(0)));
    let leader = {
        let s = s.clone();
        tokio::spawn(async move { s.load(URL, ImageKind::Static).await })
    };
    // 정적 요청이 받기를 시작한 뒤(느린 응답 중) 라이브 요청이 합류한다.
    sent(&fake, 1).await;
    let live = s.load(URL, ImageKind::Live).await.unwrap();
    let stat = leader.await.unwrap().unwrap();
    assert_eq!(fake.calls.load(Ordering::SeqCst), 1, "한 번만 받는다");
    assert_eq!(stat.kind, ImageKind::Static);
    assert_eq!(
        live.kind,
        ImageKind::Live,
        "합류한 라이브 요청이 정적 종류를 받았다"
    );
}

#[tokio::test]
async fn restart_serves_from_disk_without_network() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(AtomicI64::new(0));
    let fake = Fake::new(0);
    service(fake.clone(), dir.path(), clock.clone())
        .load(URL, ImageKind::Avatar)
        .await
        .unwrap();
    settle().await; // 디스크 쓰기는 응답 뒤에 따로 한다
    // 다시 실행 — 메모리는 비었고 디스크만 있다. 오프라인이어도 보인다.
    let fake2 = Fake::new(0);
    fake2.offline.store(true, Ordering::SeqCst);
    let s2 = service(fake2.clone(), dir.path(), clock.clone());
    let got = s2.load(URL, ImageKind::Avatar).await.unwrap();
    assert_eq!(got.bytes.as_slice(), b"img-1");
    assert_eq!(fake2.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn stale_is_served_immediately_and_refreshed_in_background() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(AtomicI64::new(0));
    let fake = Fake::new(0);
    let s = service(fake.clone(), dir.path(), clock.clone());
    s.load(URL, ImageKind::Live).await.unwrap();
    *fake.body.lock().unwrap() = b"img-2".to_vec();
    clock.store(60_000, Ordering::SeqCst); // 라이브 TTL(45초) 지남
    let got = s.load(URL, ImageKind::Live).await.unwrap();
    assert_eq!(got.bytes.as_slice(), b"img-1", "오래된 것을 바로 내준다");
    settle().await;
    assert_eq!(
        fake.calls.load(Ordering::SeqCst),
        2,
        "뒤에서 한 번 새로 받는다"
    );
    assert_eq!(
        fake.last_if_none_match.lock().unwrap().as_deref(),
        Some("\"v1\""),
        "가진 ETag 로 조건부 요청"
    );
    let got = s.load(URL, ImageKind::Live).await.unwrap();
    assert_eq!(got.bytes.as_slice(), b"img-2", "다음엔 새 그림");
}

#[tokio::test]
async fn offline_refresh_keeps_the_stale_image() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(AtomicI64::new(0));
    let fake = Fake::new(0);
    let s = service(fake.clone(), dir.path(), clock.clone());
    s.load(URL, ImageKind::Live).await.unwrap();
    fake.offline.store(true, Ordering::SeqCst);
    clock.store(60_000, Ordering::SeqCst);
    assert_eq!(
        s.load(URL, ImageKind::Live).await.unwrap().bytes.as_slice(),
        b"img-1"
    );
    settle().await;
    assert_eq!(
        s.load(URL, ImageKind::Live).await.unwrap().bytes.as_slice(),
        b"img-1"
    );
}

#[tokio::test]
async fn not_modified_marks_fresh_without_new_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(AtomicI64::new(0));
    let fake = Fake::new(0);
    let s = service(fake.clone(), dir.path(), clock.clone());
    s.load(URL, ImageKind::Live).await.unwrap();
    *fake.status.lock().unwrap() = 304;
    *fake.body.lock().unwrap() = Vec::new();
    clock.store(60_000, Ordering::SeqCst);
    s.load(URL, ImageKind::Live).await.unwrap();
    settle().await;
    let calls = fake.calls.load(Ordering::SeqCst);
    clock.store(70_000, Ordering::SeqCst);
    assert_eq!(
        s.load(URL, ImageKind::Live).await.unwrap().bytes.as_slice(),
        b"img-1"
    );
    assert_eq!(
        fake.calls.load(Ordering::SeqCst),
        calls,
        "304 뒤엔 다시 신선"
    );
}

#[tokio::test]
async fn misses_fail_offline_and_forbidden_hosts_never_fetch() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::new(0);
    fake.offline.store(true, Ordering::SeqCst);
    let s = service(fake.clone(), dir.path(), Arc::new(AtomicI64::new(0)));
    assert!(matches!(
        s.load(URL, ImageKind::Live).await,
        Err(ImageError::Unavailable(_))
    ));
    assert_eq!(
        s.load("https://example.com/x.png", ImageKind::Static)
            .await
            .unwrap_err(),
        ImageError::Forbidden
    );
    assert_eq!(fake.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn clear_empties_memory_and_disk() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::new(0);
    let s = service(fake.clone(), dir.path(), Arc::new(AtomicI64::new(0)));
    s.load(URL, ImageKind::Avatar).await.unwrap();
    settle().await;
    assert_eq!(s.stats().entries, 1);
    s.clear();
    assert_eq!(s.stats().entries, 0);
    s.load(URL, ImageKind::Avatar).await.unwrap();
    assert_eq!(
        fake.calls.load(Ordering::SeqCst),
        2,
        "비운 뒤엔 다시 받는다"
    );
}

#[test]
fn size_param_is_stripped_for_the_original_url() {
    assert_eq!(
        without_size_param("https://video-phinf.pstatic.net/a/b.jpg?type=w640").as_deref(),
        Some("https://video-phinf.pstatic.net/a/b.jpg")
    );
    assert_eq!(
        without_size_param("https://nng-phinf.pstatic.net/a.png?x=1&type=f120_120_na").as_deref(),
        Some("https://nng-phinf.pstatic.net/a.png?x=1")
    );
    assert_eq!(
        without_size_param("https://nng-phinf.pstatic.net/a.png"),
        None
    );
}

/// 크기 단계(`type=`)가 붙은 주소에는 404, 원본에는 그림을 주는 전송 — 단계를 모르는 이미지 서버 흉내.
struct SizeUnknown {
    urls: Mutex<Vec<String>>,
}

#[async_trait]
impl HttpTransport for SizeUnknown {
    async fn send(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
        let url = req.url.to_string();
        self.urls.lock().unwrap().push(url.clone());
        if url.contains("type=") {
            return Ok(HttpResponse::new(404, Vec::new()));
        }
        let mut r = HttpResponse::new(200, b"orig".to_vec());
        r.headers.push(("Content-Type".into(), "image/jpeg".into()));
        Ok(r)
    }
}

#[tokio::test]
async fn unknown_size_step_falls_back_to_the_original_once() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Arc::new(SizeUnknown {
        urls: Mutex::new(Vec::new()),
    });
    let cache = Arc::new(ImageCache::open(dir.path(), 10 * 1024 * 1024).unwrap());
    let s = ImageService::with_clock(Some(cache), fake.clone(), Arc::new(|| 0));
    let sized = "https://nng-phinf.pstatic.net/a/b.jpg?type=w400";
    let got = s.load(sized, ImageKind::Static).await.unwrap();
    assert_eq!(got.bytes.as_slice(), b"orig");
    assert_eq!(
        *fake.urls.lock().unwrap(),
        vec![
            sized.to_string(),
            "https://nng-phinf.pstatic.net/a/b.jpg".to_string()
        ]
    );
    // 부른 주소(크기 단계 포함)로 저장돼 다음엔 받지 않는다.
    s.load(sized, ImageKind::Static).await.unwrap();
    assert_eq!(fake.urls.lock().unwrap().len(), 2);
}

fn hot_entry(len: usize) -> HotEntry {
    HotEntry {
        bytes: Arc::new(vec![0u8; len]),
        content_type: "image/jpeg".into(),
        kind: ImageKind::Live,
        fetched_at: 0,
        etag: None,
        last_modified: None,
    }
}

/// 메모리 이미지 표는 상한(16 MiB)을 지키고, 2 MiB 를 넘는 한 장은 넣지 않으며(디스크 캐시가 내준다),
/// 메모리 압박 때 오래 안 쓴 것부터 목표 크기 아래로 줄인다.
#[test]
fn hot_cache_caps_total_and_entry_size_and_trims_on_pressure() {
    let mut hot = Hot::default();
    let one_mib = 1024 * 1024;
    for i in 0..40 {
        hot.put(&format!("u{i}"), hot_entry(one_mib));
    }
    assert!(hot.bytes() <= HOT_CAP_BYTES, "상한 넘음: {}", hot.bytes());
    assert_eq!(hot.lru.len(), HOT_CAP_BYTES / one_mib);
    assert!(hot.lru.contains_key("u39") && !hot.lru.contains_key("u0"));

    hot.put("big", hot_entry(HOT_MAX_ENTRY_BYTES + 1));
    assert!(
        !hot.lru.contains_key("big"),
        "큰 원본은 메모리에 두지 않는다"
    );
    // 같은 주소가 커져 다시 오면 옛 항목도 뺀다.
    hot.put("u39", hot_entry(HOT_MAX_ENTRY_BYTES + 1));
    assert!(!hot.lru.contains_key("u39"));
    assert_eq!(
        hot.bytes(),
        hot.lru.values().map(|e| e.bytes.len()).sum::<usize>()
    );

    hot.get("u25"); // 최근에 쓴 것은 남는다
    hot.trim(HOT_TRIM_WARN_BYTES);
    assert!(hot.bytes() <= HOT_TRIM_WARN_BYTES);
    assert!(hot.lru.contains_key("u25"));
    assert_eq!(hot.lru.order_len(), hot.lru.len());
    hot.trim(0);
    assert_eq!((hot.bytes(), hot.lru.len(), hot.lru.order_len()), (0, 0, 0));
}

#[tokio::test]
async fn a_static_request_does_not_freeze_a_live_thumbnail() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(AtomicI64::new(0));
    let fake = Fake::new(0);
    let s = service(fake.clone(), dir.path(), clock.clone());
    s.load(URL, ImageKind::Live).await.unwrap();
    // 46초 뒤 통계의 작은 썸네일이 같은 주소를 정적으로 부른다.
    clock.store(46_000, Ordering::SeqCst);
    let thumb = s.load(URL, ImageKind::Static).await.unwrap();
    assert_eq!(
        thumb.kind,
        ImageKind::Live,
        "라이브 그림은 하루 캐시로 내주지 않는다"
    );
    settle().await;
    let after_thumb = fake.calls.load(Ordering::SeqCst);
    // 다시 46초 뒤 홈 카드 — 여전히 라이브 TTL 로 새로 받는다(예전엔 정적 7일로 굳었다).
    *fake.body.lock().unwrap() = b"img-2".to_vec();
    clock.store(92_000, Ordering::SeqCst);
    s.load(URL, ImageKind::Live).await.unwrap();
    settle().await;
    assert_eq!(fake.calls.load(Ordering::SeqCst), after_thumb + 1);
    let got = s.load(URL, ImageKind::Live).await.unwrap();
    assert_eq!(got.bytes.as_slice(), b"img-2");
    assert_eq!(got.kind, ImageKind::Live);
}

#[tokio::test]
async fn unknown_size_step_refreshes_from_the_original_after_ttl() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Arc::new(SizeUnknown {
        urls: Mutex::new(Vec::new()),
    });
    let cache = Arc::new(ImageCache::open(dir.path(), 10 * 1024 * 1024).unwrap());
    let clock = Arc::new(AtomicI64::new(0));
    let c = clock.clone();
    let s = ImageService::with_clock(
        Some(cache),
        fake.clone(),
        Arc::new(move || c.load(Ordering::SeqCst)),
    );
    let sized = "https://nng-phinf.pstatic.net/a/b.jpg?type=w400";
    s.load(sized, ImageKind::Static).await.unwrap();
    // 정적 TTL(7일)이 지나 다시 받는다 — 크기 단계 404 뒤 원본으로 넘어가야 한다.
    clock.store(8 * 24 * 3_600_000, Ordering::SeqCst);
    s.load(sized, ImageKind::Static).await.unwrap();
    settle().await;
    let urls = fake.urls.lock().unwrap().clone();
    assert_eq!(urls.len(), 4, "{urls:?}");
    assert_eq!(urls[3], "https://nng-phinf.pstatic.net/a/b.jpg");
    // 새로 받았으니 이제 신선 — 다시 불러도 요청하지 않는다.
    s.load(sized, ImageKind::Static).await.unwrap();
    settle().await;
    assert_eq!(fake.urls.lock().unwrap().len(), 4);
}

/// 없는 이미지(404)는 한 시간 동안 다시 묻지 않는다 — 예전엔 화면이 다시 그려질 때마다 새로 요청했다.
#[tokio::test]
async fn a_missing_image_is_not_requested_again_for_a_while() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(AtomicI64::new(0));
    let fake = Fake::new(0);
    *fake.status.lock().unwrap() = 404;
    let s = service(fake.clone(), dir.path(), clock.clone());
    assert!(s.load(URL, ImageKind::Live).await.is_err());
    let after_first = fake.calls.load(Ordering::SeqCst);
    clock.store(30 * 60 * 1000, Ordering::SeqCst);
    assert!(s.load(URL, ImageKind::Live).await.is_err());
    assert_eq!(
        fake.calls.load(Ordering::SeqCst),
        after_first,
        "한 시간 안엔 묻지 않음"
    );
    *fake.status.lock().unwrap() = 200;
    clock.store(61 * 60 * 1000, Ordering::SeqCst);
    assert!(
        s.load(URL, ImageKind::Live).await.is_ok(),
        "한 시간 뒤엔 다시 받는다"
    );
}

/// 일시 실패(오프라인)는 15초부터 두 배씩 늘려 다시 묻는다.
#[tokio::test]
async fn a_failed_fetch_backs_off_then_recovers() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(AtomicI64::new(0));
    let fake = Fake::new(0);
    fake.offline.store(true, Ordering::SeqCst);
    let s = service(fake.clone(), dir.path(), clock.clone());
    assert!(s.load(URL, ImageKind::Live).await.is_err());
    let calls = fake.calls.load(Ordering::SeqCst);
    clock.store(10_000, Ordering::SeqCst);
    assert!(s.load(URL, ImageKind::Live).await.is_err());
    assert_eq!(
        fake.calls.load(Ordering::SeqCst),
        calls,
        "15초 안엔 묻지 않음"
    );
    fake.offline.store(false, Ordering::SeqCst);
    clock.store(16_000, Ordering::SeqCst);
    assert!(
        s.load(URL, ImageKind::Live).await.is_ok(),
        "기다린 뒤 다시 받는다"
    );
}

/// 연결이 돌아오면 일시 실패는 대기를 다 채우지 않고 바로 다시 묻고, 없는 이미지는 그대로 기다린다.
#[tokio::test]
async fn recovery_forgets_transient_failures_but_not_missing_images() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(AtomicI64::new(0));
    let fake = Fake::new(0);
    fake.offline.store(true, Ordering::SeqCst);
    let s = service(fake.clone(), dir.path(), clock.clone());
    assert!(s.load(URL, ImageKind::Live).await.is_err());
    let missing = "https://nng-phinf.pstatic.net/missing.png";
    s.note_fetch_result(missing, &Err(ImageError::Unavailable("http 404".into())));
    fake.offline.store(false, Ordering::SeqCst);
    assert!(s.load(URL, ImageKind::Live).await.is_err(), "아직 기다린다");
    s.forget_transient_failures();
    assert!(s.load(URL, ImageKind::Live).await.is_ok());
    assert!(s.recently_failed(missing, 0), "없는 이미지를 다시 묻는다");
}

#[test]
fn failure_retry_grows_and_caps() {
    assert_eq!(failure_retry_ms("http 404", 1), 60 * 60 * 1000);
    assert_eq!(failure_retry_ms("http 503", 1), 15_000);
    assert_eq!(failure_retry_ms("connection lost", 2), 30_000);
    assert_eq!(failure_retry_ms("connection lost", 20), 10 * 60 * 1000);
}

/// 39차 A02 검사의 느린 응답(ms) — 요청이 나간 것을 본 뒤 같은 스레드에서 곧바로 비우므로, 부하가 커도 응답이
/// 비우기보다 먼저 끝나지 않게 넉넉히 둔다(예전 100ms·30ms 잠자기는 시각에 기대 흔들릴 수 있었다).
const SLOW_MS: u64 = 1_000;

/// 가짜 전송에 `n` 번째 요청이 나갈 때까지 기다린다(그 요청은 아직 [`SLOW_MS`] 지연 중이다).
async fn sent(fake: &Fake, n: usize) {
    for _ in 0..2_000 {
        if fake.calls.load(Ordering::SeqCst) >= n {
            return;
        }
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    panic!("{n}번째 요청이 나가지 않았다");
}

/// 39차(core A02): 캐시를 비우기 전에 시작한 받기가 비운 뒤에 끝나도 메모리·디스크 캐시를 다시 채우지 않는다 — 예전엔
/// 늦게 온 200 이 메모리에 들어가고 디스크 쓰기까지 예약해 비운 직후 항목 수가 0 → 1 이 됐다. 그 뒤 새 요청은 다시
/// 받아 정상적으로 저장한다. 304(다시 받기)도 이전 바이트를 메모리에 되살리지 않는다.
#[tokio::test]
async fn pass39_a02_fetch_started_before_clear_does_not_refill_the_cache() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::new(SLOW_MS);
    let s = service(fake.clone(), dir.path(), Arc::new(AtomicI64::new(0)));
    let pending = {
        let s = s.clone();
        tokio::spawn(async move { s.load(URL, ImageKind::Avatar).await })
    };
    sent(&fake, 1).await;
    s.clear();
    // 화면은 받은 이미지를 그대로 받는다(캐시에만 넣지 않는다).
    assert!(pending.await.unwrap().is_ok());
    settle().await;
    assert_eq!(s.hot_bytes(), 0, "비운 뒤 끝난 받기가 메모리를 다시 채웠다");
    assert_eq!(
        s.stats().entries,
        0,
        "비운 뒤 끝난 받기가 디스크에 다시 썼다"
    );

    s.load(URL, ImageKind::Avatar).await.unwrap();
    settle().await;
    assert_eq!(fake.calls.load(Ordering::SeqCst), 2);
    assert!(s.hot_bytes() > 0);
    assert_eq!(s.stats().entries, 1, "비운 뒤의 새 받기는 저장한다");

    // 오래된 항목의 다시 받기(304)가 비우기 뒤에 끝나도 이전 바이트를 메모리에 되살리지 않는다.
    let clock = Arc::new(AtomicI64::new(0));
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::new(SLOW_MS);
    let s = service(fake.clone(), dir.path(), clock.clone());
    s.load(URL, ImageKind::Live).await.unwrap();
    settle().await;
    clock.store(10 * 60 * 1000, Ordering::SeqCst);
    *fake.status.lock().unwrap() = 304;
    let prev = s.hot().get(URL).unwrap();
    let revalidating = {
        let s = s.clone();
        let epoch = s.epoch();
        tokio::spawn(async move { s.fetch(URL, ImageKind::Live, Some(prev), epoch).await })
    };
    sent(&fake, 2).await;
    s.clear();
    assert!(revalidating.await.unwrap().is_ok());
    assert_eq!(
        s.hot_bytes(),
        0,
        "비운 뒤 끝난 304 가 이전 바이트를 되살렸다"
    );
}

/// 39차(PR #217 검토): 받기 자리(16개)가 차 기다리던 요청도 비우기 전에 시작했으면 비운 뒤에 캐시를 채우지 않는다 —
/// 예전엔 자리를 얻은 뒤에 세대를 읽어, 17번째 요청이 비우기 뒤 새 세대로 메모리·디스크에 넣었다.
#[tokio::test]
async fn pass39_request_queued_for_a_fetch_slot_before_clear_does_not_refill() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::new(SLOW_MS);
    let s = service(fake.clone(), dir.path(), Arc::new(AtomicI64::new(0)));
    let url = |n: usize| format!("https://livecloud-thumb.akamaized.net/x/slot{n}.jpg");
    let mut tasks = Vec::new();
    for n in 0..MAX_CONCURRENT_FETCHES {
        let s = s.clone();
        let u = url(n);
        tasks.push(tokio::spawn(
            async move { s.load(&u, ImageKind::Avatar).await },
        ));
    }
    sent(&fake, MAX_CONCURRENT_FETCHES).await;
    let queued = {
        let s = s.clone();
        let u = url(99);
        tokio::spawn(async move { s.load(&u, ImageKind::Avatar).await })
    };
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        fake.calls.load(Ordering::SeqCst),
        MAX_CONCURRENT_FETCHES,
        "17번째 요청은 자리를 기다려야 한다"
    );
    s.clear();
    for t in tasks {
        assert!(t.await.unwrap().is_ok());
    }
    assert!(queued.await.unwrap().is_ok());
    settle().await;
    assert_eq!(
        s.hot_bytes(),
        0,
        "자리를 기다리던 요청이 비운 뒤 메모리를 다시 채웠다"
    );
    assert_eq!(
        s.stats().entries,
        0,
        "자리를 기다리던 요청이 비운 뒤 디스크에 다시 썼다"
    );
}

/// 39차(PR #217 검토): 오래된 항목의 다시 받기는 요청을 시작할 때 고정한 세대로 돈다 — 그 뒤(디스크 조회를 기다리는 사이 등)
/// 캐시를 비웠으면 304 는 비우기 전 바이트를 메모리에 되살리지 않고, 200 은 메모리·디스크를 채우지 않는다. 예전엔 다시
/// 받기가 세대를 새로 읽어 비운 캐시를 다시 채웠다.
#[tokio::test]
async fn pass39_revalidation_started_before_clear_does_not_refill() {
    for status in [304u16, 200] {
        let clock = Arc::new(AtomicI64::new(0));
        let dir = tempfile::tempdir().unwrap();
        let fake = Fake::new(0);
        let s = service(fake.clone(), dir.path(), clock.clone());
        s.load(URL, ImageKind::Live).await.unwrap();
        settle().await;
        clock.store(10 * 60 * 1000, Ordering::SeqCst);
        *fake.status.lock().unwrap() = status;
        *fake.body.lock().unwrap() = b"img-2".to_vec();
        let prev = s.hot().get(URL).unwrap();
        // load() 가 요청을 시작하며 고정한 세대 — 그 뒤 비우고, 다시 받기를 정한다.
        let epoch = s.epoch();
        s.clear();
        s.revalidate(URL, ImageKind::Live, &prev, epoch);
        settle().await;
        assert_eq!(
            fake.calls.load(Ordering::SeqCst),
            2,
            "{status}: 다시 받기가 나가야 한다"
        );
        assert_eq!(
            s.hot_bytes(),
            0,
            "{status}: 비우기 전에 시작한 다시 받기가 메모리를 다시 채웠다"
        );
        assert_eq!(
            s.stats().entries,
            0,
            "{status}: 비우기 전에 시작한 다시 받기가 디스크를 다시 채웠다"
        );
    }
}

/// 40차(core C10 · 감사 0516-C04): 실패 기록 표가 상한에 닿아도 아직 유효한 대기 기록을 모두 지우지 않는다 — 가장 먼저
/// 풀릴 하나만 뺀다. 예전엔 표를 통째로 비워 없는 그림 수천 개를 곧바로 다시 요청했다.
#[tokio::test]
async fn pass40_c10_full_failure_table_keeps_valid_backoffs() {
    let dir = tempfile::tempdir().unwrap();
    let s = service(Fake::new(0), dir.path(), Arc::new(AtomicI64::new(0)));
    let url = |i: usize| format!("https://a.pstatic.net/missing-{i}.png");
    for i in 0..=MAX_FAILED_ENTRIES {
        s.note_fetch_result(&url(i), &Err(ImageError::Unavailable("http 404".into())));
    }
    let still = (0..=MAX_FAILED_ENTRIES)
        .filter(|i| s.recently_failed(&url(*i), 0))
        .count();
    assert_eq!(still, MAX_FAILED_ENTRIES, "유효한 대기 기록을 비웠다");
    assert!(
        s.recently_failed(&url(MAX_FAILED_ENTRIES), 0),
        "새 실패는 남는다"
    );
}

/// 코드 최적화 P2-1: 메모리에 없는 같은 그림을 여러 화면이 동시에 부르면 디스크 조회를 하나로 묶는다 — 모두 디스크
/// 항목을 받고(네트워크 0회), 끝나면 묶음 표가 비어 다음 조회를 막지 않는다.
#[tokio::test]
async fn p2_1_concurrent_disk_hits_share_one_lookup() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(AtomicI64::new(0));
    let fake = Fake::new(0);
    service(fake.clone(), dir.path(), clock.clone())
        .load(URL, ImageKind::Avatar)
        .await
        .unwrap();
    settle().await;
    let fake2 = Fake::new(0);
    fake2.offline.store(true, Ordering::SeqCst);
    let s2 = service(fake2.clone(), dir.path(), clock.clone());
    let loads = (0..8).map(|_| s2.load(URL, ImageKind::Avatar));
    let got = futures_util::future::join_all(loads).await;
    assert!(
        got.iter()
            .all(|r| r.as_ref().unwrap().bytes.as_slice() == b"img-1")
    );
    assert_eq!(fake2.calls.load(Ordering::SeqCst), 0);
    assert!(s2.disk_inflight.lock().unwrap().is_empty());
}

/// 응답은 그림으로만 쓰인다 — 창의 문서로 열려도 스크립트가 돌지 않고(CSP), 형식을 넘겨짚지 않는다(nosniff).
#[tokio::test]
async fn responses_carry_a_locked_down_document_policy() {
    let ask = |uri: &str| {
        tauri::http::Request::builder()
            .uri(uri)
            .body(Vec::new())
            .unwrap()
    };
    for uri in [
        "cvimg://localhost/static%2Fhttps%3A%2F%2Fx.pstatic.net%2Fa.svg",
        "cvimg://localhost/",
    ] {
        let reply = respond(None, ask(uri)).await;
        let header = |name: &str| {
            reply
                .headers()
                .get(name)
                .unwrap()
                .to_str()
                .unwrap()
                .to_string()
        };
        let csp = header("Content-Security-Policy");
        assert!(
            csp.starts_with("default-src 'none'") && csp.ends_with("sandbox"),
            "{csp}"
        );
        assert!(!csp.contains("script-src"), "{csp}");
        assert_eq!(header("X-Content-Type-Options"), "nosniff");
    }
}
