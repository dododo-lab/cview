//! `Tests/CViewPlayerTests/PrecisionReviewR4RecordingHLSTests.swift` 포팅 — 루프백 가짜 CDN 으로
//! `#EXT-X-MAP`·BYTERANGE·리다이렉트·순서 보존·토큰 회전을 고정한다.

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use url::Url;

use super::segments::{MAX_BLOCKED_POLLS, file_key};
use super::*;
use crate::manifest::HlsByteSpan;
use crate::manifest::parser::ByteRange;

#[derive(Clone)]
enum Route {
    /// Range 가 있으면 206 + 그 구간, 없으면 200 전체.
    Body(Vec<u8>),
    /// Range 를 무시하고 200 전체.
    BodyIgnoringRange(Vec<u8>),
    /// 302 → 절대 URL.
    Redirect(String),
    /// 그 상태 + "nope".
    Status(u16),
    /// 처음 n 번은 404, 그 뒤 200.
    FailFirst(usize, Vec<u8>),
    /// Range 길이만큼 0 부터의 다른 창을 206 으로.
    StaleWindow(Vec<u8>),
}

#[derive(Default)]
struct Table {
    routes: HashMap<String, Route>,
    log: Vec<(String, Option<String>)>,
    hits: HashMap<String, usize>,
}

#[derive(Clone)]
struct Cdn {
    port: u16,
    table: Arc<Mutex<Table>>,
}

impl Cdn {
    async fn spawn() -> Self {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let table = Arc::new(Mutex::new(Table::default()));
        let t = table.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let t = t.clone();
                tokio::spawn(async move {
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let t = t.clone();
                        async move { Ok::<_, Infallible>(respond(&t, &req)) }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), svc)
                        .await;
                });
            }
        });
        Self { port, table }
    }

    fn url(&self, path: &str) -> Url {
        Url::parse(&format!("http://127.0.0.1:{}{path}", self.port)).unwrap()
    }

    fn set(&self, path: &str, route: Route) {
        self.table
            .lock()
            .unwrap()
            .routes
            .insert(path.to_string(), route);
    }

    fn set_all(&self, routes: Vec<(&str, Route)>) {
        for (p, r) in routes {
            self.set(p, r);
        }
    }

    fn requests(&self, path: &str) -> Vec<Option<String>> {
        let t = self.table.lock().unwrap();
        t.log
            .iter()
            .filter(|(p, _)| p == path)
            .map(|(_, r)| r.clone())
            .collect()
    }

    fn paths(&self) -> Vec<String> {
        let t = self.table.lock().unwrap();
        t.log.iter().map(|(p, _)| p.clone()).collect()
    }
}

fn reply(status: u16, body: Vec<u8>, headers: &[(&str, String)]) -> Response<Full<Bytes>> {
    let mut b = Response::builder().status(status);
    for (k, v) in headers {
        b = b.header(*k, v);
    }
    b.body(Full::new(Bytes::from(body))).unwrap()
}

fn parse_range(range: &str) -> Option<(usize, usize)> {
    let rest = range.strip_prefix("bytes=")?;
    let (a, b) = rest.split_once('-')?;
    Some((a.parse().ok()?, b.parse().ok()?))
}

fn respond(table: &Mutex<Table>, req: &Request<Incoming>) -> Response<Full<Bytes>> {
    let path = req.uri().path().to_string();
    let with_query = match req.uri().query() {
        Some(q) => format!("{path}?{q}"),
        None => path.clone(),
    };
    let range = req
        .headers()
        .get("range")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let (route, hit) = {
        let mut t = table.lock().unwrap();
        t.log.push((path.clone(), range.clone()));
        let hit = {
            let h = t.hits.entry(with_query.clone()).or_insert(0);
            *h += 1;
            *h
        };
        let route = t
            .routes
            .get(&with_query)
            .or_else(|| t.routes.get(&path))
            .cloned();
        (route, hit)
    };
    let nope = || reply(404, b"nope".to_vec(), &[]);
    match route {
        Some(Route::Body(data)) => match range.as_deref().and_then(parse_range) {
            None => reply(200, data, &[]),
            Some((a, b)) if a <= b && b < data.len() => reply(
                206,
                data[a..=b].to_vec(),
                &[("Content-Range", format!("bytes {a}-{b}/{}", data.len()))],
            ),
            Some(_) => reply(416, Vec::new(), &[]),
        },
        Some(Route::BodyIgnoringRange(data)) => reply(200, data, &[]),
        Some(Route::Redirect(target)) => reply(302, Vec::new(), &[("Location", target)]),
        Some(Route::Status(code)) => reply(code, b"nope".to_vec(), &[]),
        Some(Route::FailFirst(n, data)) => {
            if hit <= n {
                nope()
            } else {
                reply(200, data, &[])
            }
        }
        Some(Route::StaleWindow(data)) => {
            let len = range
                .as_deref()
                .and_then(parse_range)
                .map(|(a, b)| b - a + 1)
                .unwrap_or(data.len());
            reply(
                206,
                data[..len].to_vec(),
                &[(
                    "Content-Range",
                    format!("bytes 0-{}/{}", len - 1, data.len()),
                )],
            )
        }
        None => nope(),
    }
}

struct Harness {
    cdn: Cdn,
    service: StreamRecordingService,
    dir: PathBuf,
}

impl Harness {
    async fn new() -> Self {
        let client = reqwest::Client::builder()
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .no_proxy()
            .build()
            .unwrap();
        let dir = std::env::temp_dir().join(format!("cview-rec-{}", uuid::Uuid::new_v4()));
        Self {
            cdn: Cdn::spawn().await,
            service: StreamRecordingService::with_options(client, false, Duration::ZERO),
            dir,
        }
    }

    async fn record(&self, playlist: &str, polls: usize) -> Vec<u8> {
        self.record_with(playlist, polls, |_| {}).await
    }

    async fn record_with(&self, playlist: &str, polls: usize, between: impl Fn(usize)) -> Vec<u8> {
        let output = self.dir.join("out.ts");
        let url = self.cdn.url(playlist);
        self.service.start_recording(&url, &output).unwrap();
        for poll in 0..polls {
            between(poll);
            self.service.poll_once(&url).await;
        }
        self.service.stop_recording();
        let data = std::fs::read(&output).unwrap();
        let _ = std::fs::remove_dir_all(&self.dir);
        data
    }
}

fn media_seq(lines: &[&str], sequence: i64) -> Route {
    let mut all = vec![
        "#EXTM3U".to_string(),
        "#EXT-X-VERSION:7".into(),
        "#EXT-X-TARGETDURATION:2".into(),
        format!("#EXT-X-MEDIA-SEQUENCE:{sequence}"),
    ];
    all.extend(lines.iter().map(|s| s.to_string()));
    Route::Body((all.join("\n") + "\n").into_bytes())
}

fn media(lines: &[&str]) -> Route {
    media_seq(lines, 0)
}

const INIT0: &[u8] = b"INIT-A";
const INIT1: &[u8] = b"INIT-B";
const SEG0: &[u8] = b"SEG-0";
const SEG1: &[u8] = b"SEG-1";
const SEG2: &[u8] = b"SEG-2";

fn body(b: &[u8]) -> Route {
    Route::Body(b.to_vec())
}

fn cat(parts: &[&[u8]]) -> Vec<u8> {
    parts.concat()
}

fn pattern(modulo: usize) -> Vec<u8> {
    (0..1000).map(|i| (i % modulo) as u8).collect()
}

#[tokio::test]
async fn writes_init_once_before_fragments() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXT-X-MAP:URI=\"init.mp4\"",
                "#EXTINF:2,",
                "seg_0.m4s",
                "#EXTINF:2,",
                "seg_1.m4s",
            ]),
        ),
        ("/live/init.mp4", body(INIT0)),
        ("/live/seg_0.m4s", body(SEG0)),
        ("/live/seg_1.m4s", body(SEG1)),
    ]);
    let file = h.record("/live/chunklist.m3u8", 2).await;
    assert_eq!(file, cat(&[INIT0, SEG0, SEG1]));
    assert_eq!(h.cdn.requests("/live/init.mp4").len(), 1);
    assert_eq!(h.cdn.requests("/live/seg_0.m4s").len(), 1);
    assert_eq!(h.service.bytes_written(), file.len() as i64);
}

#[tokio::test]
async fn rewrites_init_when_map_changes() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&["#EXT-X-MAP:URI=\"init_a.mp4\"", "#EXTINF:2,", "seg_0.m4s"]),
        ),
        ("/live/init_a.mp4", body(INIT0)),
        ("/live/init_b.mp4", body(INIT1)),
        ("/live/seg_0.m4s", body(SEG0)),
        ("/live/seg_1.m4s", body(SEG1)),
    ]);
    let cdn = h.cdn.clone();
    let file = h
        .record_with("/live/chunklist.m3u8", 2, |poll| {
            if poll == 1 {
                cdn.set(
                    "/live/chunklist.m3u8",
                    media(&[
                        "#EXTINF:2,",
                        "seg_0.m4s",
                        "#EXT-X-MAP:URI=\"init_b.mp4\"",
                        "#EXTINF:2,",
                        "seg_1.m4s",
                    ]),
                );
            }
        })
        .await;
    assert_eq!(file, cat(&[INIT0, SEG0, INIT1, SEG1]));
}

#[tokio::test]
async fn records_byte_range_sub_segments() {
    for ignores_range in [false, true] {
        let h = Harness::new().await;
        let data = pattern(251);
        h.cdn.set_all(vec![
            (
                "/live/chunklist.m3u8",
                media(&[
                    "#EXTINF:2,",
                    "#EXT-X-BYTERANGE:300@0",
                    "media.mp4",
                    "#EXTINF:2,",
                    "#EXT-X-BYTERANGE:200",
                    "media.mp4",
                    "#EXTINF:2,",
                    "#EXT-X-BYTERANGE:100@600",
                    "media.mp4",
                ]),
            ),
            (
                "/live/media.mp4",
                if ignores_range {
                    Route::BodyIgnoringRange(data.clone())
                } else {
                    Route::Body(data.clone())
                },
            ),
        ]);
        let file = h.record("/live/chunklist.m3u8", 2).await;
        assert_eq!(
            file,
            cat(&[&data[0..300], &data[300..500], &data[600..700]])
        );
        // 미리 받기가 함께 돌아 요청 순서는 정해져 있지 않다 — 구간마다 한 번씩인지만 본다.
        let mut ranges = h.cdn.requests("/live/media.mp4");
        ranges.sort();
        assert_eq!(
            ranges,
            vec![
                Some("bytes=0-299".to_string()),
                Some("bytes=300-499".into()),
                Some("bytes=600-699".into())
            ],
            "두 번째 폴에서 다시 받았거나 Range 가 빠졌다 (ignores_range={ignores_range})"
        );
    }
}

#[tokio::test]
async fn media_playlist_redirect_uses_final_url() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/old/live.m3u8",
            Route::Redirect(h.cdn.url("/cdn/v1/chunklist.m3u8").to_string()),
        ),
        (
            "/cdn/v1/chunklist.m3u8",
            media(&["#EXTINF:2,", "seg_0.m4s"]),
        ),
        ("/cdn/v1/seg_0.m4s", body(SEG0)),
        ("/old/seg_0.m4s", Route::Status(404)),
    ]);
    let file = h.record("/old/live.m3u8", 1).await;
    assert_eq!(file, SEG0);
    assert!(
        h.cdn.requests("/old/seg_0.m4s").is_empty(),
        "옛 경로로 조각을 받으러 갔다"
    );
}

#[tokio::test]
async fn master_redirect_uses_final_url() {
    let h = Harness::new().await;
    let master =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\n720p/chunklist.m3u8\n";
    h.cdn.set_all(vec![
        (
            "/m/master.m3u8",
            Route::Redirect(h.cdn.url("/cdn/m/master.m3u8").to_string()),
        ),
        ("/cdn/m/master.m3u8", body(master.as_bytes())),
        (
            "/cdn/m/720p/chunklist.m3u8",
            media(&["#EXTINF:2,", "seg_0.m4s"]),
        ),
        ("/cdn/m/720p/seg_0.m4s", body(SEG0)),
    ]);
    let file = h.record("/m/master.m3u8", 1).await;
    assert_eq!(file, SEG0);
    assert!(h.cdn.requests("/m/720p/chunklist.m3u8").is_empty());
}

#[tokio::test]
async fn error_bodies_are_not_recorded() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&["#EXTINF:2,", "gone.m4s", "#EXTINF:2,", "flaky.m4s"]),
        ),
        ("/live/gone.m4s", Route::Status(403)),
        ("/live/flaky.m4s", Route::FailFirst(1, SEG1.to_vec())),
    ]);
    let file = h
        .record("/live/chunklist.m3u8", MAX_BLOCKED_POLLS as usize + 1)
        .await;
    assert_eq!(file, SEG1);
    assert_eq!(
        h.cdn.requests("/live/gone.m4s").len(),
        MAX_BLOCKED_POLLS as usize,
        "4xx 를 한 폴 안에서 재시도했거나 한도 뒤에도 계속 막았다"
    );
    assert_eq!(h.cdn.requests("/live/flaky.m4s").len(), 2);
}

#[tokio::test]
async fn failed_middle_segment_keeps_file_order() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXTINF:2,",
                "seg_0.m4s",
                "#EXTINF:2,",
                "seg_1.m4s",
                "#EXTINF:2,",
                "seg_2.m4s",
            ]),
        ),
        ("/live/seg_0.m4s", body(SEG0)),
        // 첫 요청은 seg_0 을 받는 동안의 미리 받기, 둘째는 제 차례 — 둘 다 실패해 첫 폴은 seg_1 에서 멈춘다.
        ("/live/seg_1.m4s", Route::FailFirst(2, SEG1.to_vec())),
        ("/live/seg_2.m4s", body(SEG2)),
    ]);
    let after_first = Mutex::new(None);
    let cdn = h.cdn.clone();
    let file = h
        .record_with("/live/chunklist.m3u8", 2, |poll| {
            if poll == 1 {
                *after_first.lock().unwrap() = Some(cdn.requests("/live/seg_2.m4s"));
            }
        })
        .await;
    assert_eq!(
        file,
        cat(&[SEG0, SEG1, SEG2]),
        "실패한 가운데 조각이 뒤 조각 뒤에 붙었다"
    );
    // [D2] seg_1 이 막힌 동안 seg_2 를 미리 받아 두고(첫 폴), 둘째 폴은 다시 받지 않고 순서대로 쓴다.
    assert_eq!(
        after_first.into_inner().unwrap().map(|r| r.len()),
        Some(1),
        "막힌 조각을 기다리는 동안 다음 조각을 미리 받지 않았다"
    );
    assert_eq!(h.cdn.requests("/live/seg_2.m4s").len(), 1);
}

#[tokio::test]
async fn server_errors_retry_within_poll() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "busy.m4s"])),
        ("/live/busy.m4s", Route::Status(503)),
    ]);
    let file = h.record("/live/chunklist.m3u8", 1).await;
    assert!(file.is_empty());
    assert_eq!(h.cdn.requests("/live/busy.m4s").len(), 3);
}

#[tokio::test]
async fn fragment_waits_for_init() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXT-X-MAP:URI=\"init.mp4\"",
                "#EXTINF:2,",
                "seg_0.m4s",
                "#EXTINF:2,",
                "seg_1.m4s",
                "#EXTINF:2,",
                "seg_2.m4s",
            ]),
        ),
        ("/live/init.mp4", Route::Status(404)),
        ("/live/seg_0.m4s", body(SEG0)),
        ("/live/seg_1.m4s", body(SEG1)),
    ]);
    let file = h.record("/live/chunklist.m3u8", 2).await;
    assert!(file.is_empty());
    assert_eq!(
        h.cdn.requests("/live/init.mp4").len(),
        2,
        "조각마다 init 을 다시 받으러 갔다"
    );
    assert!(h.cdn.requests("/live/seg_0.m4s").is_empty());
}

#[tokio::test]
async fn records_ranged_map_init() {
    for ignores_range in [false, true] {
        let h = Harness::new().await;
        let data = pattern(241);
        h.cdn.set_all(vec![
            (
                "/live/chunklist.m3u8",
                media(&[
                    "#EXT-X-MAP:URI=\"media.mp4\",BYTERANGE=\"100@0\"",
                    "#EXTINF:2,",
                    "#EXT-X-BYTERANGE:200@100",
                    "media.mp4",
                    "#EXTINF:2,",
                    "#EXT-X-BYTERANGE:300",
                    "media.mp4",
                ]),
            ),
            (
                "/live/media.mp4",
                if ignores_range {
                    Route::BodyIgnoringRange(data.clone())
                } else {
                    Route::Body(data.clone())
                },
            ),
        ]);
        let file = h.record("/live/chunklist.m3u8", 2).await;
        assert_eq!(
            file,
            cat(&[&data[0..100], &data[100..300], &data[300..600]])
        );
        let mut ranges = h.cdn.requests("/live/media.mp4");
        ranges.sort();
        assert_eq!(
            ranges,
            vec![
                Some("bytes=0-99".to_string()),
                Some("bytes=100-299".into()),
                Some("bytes=300-599".into())
            ]
        );
    }
}

#[tokio::test]
async fn rotating_hosts_and_tokens_do_not_duplicate() {
    let h = Harness::new().await;
    let edges = [Cdn::spawn().await, Cdn::spawn().await];
    for (index, edge) in edges.iter().enumerate() {
        let token = format!("hdnts=exp={index}~acl=*~hmac=ab{index}");
        let map = format!("#EXT-X-MAP:URI=\"init.mp4?{token}\"");
        let seg0 = format!("seg_0.m4s?{token}");
        let seg1 = format!("hdntl=exp~{index}/seg_1.m4s");
        let seg2 = format!("seg_2.m4s?__token__={index}");
        let mut lines = vec![
            map.as_str(),
            "#EXTINF:2,",
            seg0.as_str(),
            "#EXTINF:2,",
            seg1.as_str(),
        ];
        if index == 1 {
            lines.extend(["#EXTINF:2,", seg2.as_str()]);
        }
        edge.set_all(vec![
            ("/cdn/chunklist.m3u8", media(&lines)),
            ("/cdn/init.mp4", body(INIT0)),
            ("/cdn/seg_0.m4s", body(SEG0)),
            (&format!("/cdn/hdntl=exp~{index}/seg_1.m4s"), body(SEG1)),
            ("/cdn/seg_2.m4s", body(SEG2)),
        ]);
    }
    h.cdn.set(
        "/live.m3u8",
        Route::Redirect(edges[0].url("/cdn/chunklist.m3u8").to_string()),
    );
    let cdn = h.cdn.clone();
    let second = edges[1].url("/cdn/chunklist.m3u8").to_string();
    let file = h
        .record_with("/live.m3u8", 2, |poll| {
            if poll == 1 {
                cdn.set("/live.m3u8", Route::Redirect(second.clone()));
            }
        })
        .await;
    assert_eq!(file, cat(&[INIT0, SEG0, SEG1, SEG2]));
    let requested: Vec<String> = edges.iter().flat_map(Cdn::paths).collect();
    let count = |f: &dyn Fn(&str) -> bool| requested.iter().filter(|p| f(p)).count();
    assert_eq!(
        count(&|p| p == "/cdn/init.mp4"),
        1,
        "토큰만 바뀐 MAP 을 새 init 으로 다시 썼다"
    );
    assert_eq!(count(&|p| p == "/cdn/seg_0.m4s"), 1);
    assert_eq!(
        count(&|p| p.ends_with("/seg_1.m4s")),
        1,
        "hdntl 토큰만 바뀐 조각을 다시 받았다"
    );
}

#[tokio::test]
async fn query_only_differences_are_distinct() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXT-X-MAP:URI=\"init.mp4?v=1\"",
                "#EXTINF:2,",
                "seg.m4s?n=0",
                "#EXTINF:2,",
                "seg.m4s?n=1",
            ]),
        ),
        ("/live/init.mp4?v=1", body(INIT0)),
        ("/live/init.mp4?v=2", body(INIT1)),
        ("/live/seg.m4s?n=0", body(SEG0)),
        ("/live/seg.m4s?n=1", body(SEG1)),
        ("/live/seg.m4s?n=2", body(SEG2)),
    ]);
    let cdn = h.cdn.clone();
    let file = h
        .record_with("/live/chunklist.m3u8", 2, |poll| {
            if poll == 1 {
                cdn.set(
                    "/live/chunklist.m3u8",
                    media_seq(
                        &[
                            "#EXTINF:2,",
                            "seg.m4s?n=1",
                            "#EXT-X-MAP:URI=\"init.mp4?v=2\"",
                            "#EXTINF:2,",
                            "seg.m4s?n=2",
                        ],
                        1,
                    ),
                );
            }
        })
        .await;
    assert_eq!(file, cat(&[INIT0, SEG0, SEG1, INIT1, SEG2]));
}

#[tokio::test]
async fn discontinuity_rewrites_init() {
    let h = Harness::new().await;
    let restarted = b"INIT-RESTART";
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXT-X-MAP:URI=\"init.mp4\"",
                "#EXTINF:2,",
                "seg_0.m4s",
                "#EXT-X-DISCONTINUITY",
                "#EXTINF:2,",
                "seg_1.m4s",
            ]),
        ),
        ("/live/init.mp4", body(INIT0)),
        ("/live/seg_0.m4s", body(SEG0)),
        ("/live/seg_1.m4s", Route::FailFirst(1, SEG1.to_vec())),
    ]);
    let cdn = h.cdn.clone();
    let file = h
        .record_with("/live/chunklist.m3u8", 3, |poll| {
            if poll != 0 {
                cdn.set("/live/init.mp4", body(restarted));
            }
        })
        .await;
    assert_eq!(file, cat(&[INIT0, SEG0, INIT0, SEG1]));
    assert_eq!(h.cdn.requests("/live/init.mp4").len(), 2);
}

#[tokio::test]
async fn skipped_discontinuity_still_rewrites_init() {
    let h = Harness::new().await;
    let restarted: &[u8] = b"INIT-RESTART";
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&["#EXT-X-MAP:URI=\"init.mp4\"", "#EXTINF:2,", "seg_0.m4s"]),
        ),
        ("/live/init.mp4", body(INIT0)),
        ("/live/seg_0.m4s", body(SEG0)),
        ("/live/seg_1.m4s", body(SEG1)),
        ("/live/seg_2.m4s", body(SEG2)),
    ]);
    let blocked = MAX_BLOCKED_POLLS as usize;
    let cdn = h.cdn.clone();
    let file = h
        .record_with("/live/chunklist.m3u8", blocked + 2, |poll| {
            if poll == 1 {
                cdn.set(
                    "/live/chunklist.m3u8",
                    media(&[
                        "#EXT-X-MAP:URI=\"init.mp4\"",
                        "#EXTINF:2,",
                        "seg_0.m4s",
                        "#EXT-X-DISCONTINUITY",
                        "#EXTINF:2,",
                        "seg_1.m4s",
                        "#EXTINF:2,",
                        "seg_2.m4s",
                    ]),
                );
                cdn.set("/live/init.mp4", Route::Status(404));
            }
            if poll == blocked + 1 {
                cdn.set("/live/init.mp4", body(restarted));
            }
        })
        .await;
    assert_eq!(
        file,
        cat(&[INIT0, SEG0, restarted, SEG2]),
        "건너뛴 불연속의 init 재기록을 잊고 옛 moov 뒤에 붙였다"
    );
    assert!(h.cdn.requests("/live/seg_1.m4s").is_empty());
}

#[tokio::test]
async fn invalid_discontinuity_restarts_init_once() {
    let h = Harness::new().await;
    let seg3: &[u8] = b"SEG-3";
    let lines = [
        "#EXT-X-MAP:URI=\"init.mp4\"",
        "#EXTINF:2,",
        "seg_0.m4s",
        "#EXT-X-DISCONTINUITY",
        "#EXT-X-BYTERANGE:100",
        "#EXTINF:2,",
        "blob.m4s",
        "#EXTINF:2,",
        "seg_2.m4s",
    ];
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&lines)),
        ("/live/init.mp4", body(INIT0)),
        ("/live/seg_0.m4s", body(SEG0)),
        ("/live/seg_2.m4s", body(SEG2)),
        ("/live/seg_3.m4s", body(seg3)),
    ]);
    let cdn = h.cdn.clone();
    let file = h
        .record_with("/live/chunklist.m3u8", 2, |poll| {
            if poll == 1 {
                let mut more = lines.to_vec();
                more.extend(["#EXTINF:2,", "seg_3.m4s"]);
                cdn.set("/live/chunklist.m3u8", media(&more));
            }
        })
        .await;
    assert_eq!(file, cat(&[INIT0, SEG0, INIT0, SEG2, seg3]));
    assert!(h.cdn.requests("/live/blob.m4s").is_empty());
}

#[tokio::test]
async fn stale_content_range_is_rejected() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&["#EXTINF:2,", "#EXT-X-BYTERANGE:200@300", "media.mp4"]),
        ),
        ("/live/media.mp4", Route::StaleWindow(pattern(239))),
    ]);
    let file = h.record("/live/chunklist.m3u8", 1).await;
    assert!(file.is_empty());
}

#[test]
fn recording_key_table() {
    let key = |s: &str| {
        StreamRecordingService::recording_key(&Url::parse(s).unwrap(), &HlsByteSpan::Whole)
    };
    let range = HlsByteSpan::Range(ByteRange {
        length: 10,
        offset: Some(20),
    });
    assert_eq!(
        key("https://a.test/x/hdntl=exp~1/seg.m4s?hdnts=1&__token__=2"),
        key("https://b.test/x/hdntl=exp~2/seg.m4s?HDNTS=3&__bgda__=4&hmac=5&sig=6")
    );
    assert_ne!(
        key("https://a.test/x/seg.m4s?n=5"),
        key("https://a.test/x/seg.m4s?n=6")
    );
    assert_eq!(
        key("https://a.test/x/seg.m4s?n=5&hdnts=1"),
        key("https://b.test/x/seg.m4s?n=5&hdnts=2")
    );
    assert_ne!(
        key("https://a.test/x/init.mp4?v=2"),
        key("https://a.test/x/init.mp4")
    );
    let u = Url::parse("https://a.test/x/m.mp4?v=1").unwrap();
    assert_ne!(
        StreamRecordingService::recording_key(&u, &range),
        key("https://a.test/x/m.mp4?v=1")
    );
    assert_eq!(
        StreamRecordingService::recording_key(&u, &range),
        "x/m.mp4#20-10?v=1"
    );
    assert_eq!(
        key("https://a.test/x/seg.m4s"),
        file_key(&Url::parse("https://a.test/x/seg.m4s").unwrap())
    );
}

#[test]
fn aes128_cbc_round_trip_and_bad_key() {
    use aes::cipher::{BlockEncryptMut, KeyIvInit};
    let key = [7u8; 16];
    let iv = [9u8; 16];
    let plain = b"MPEG-TS payload that is not block aligned".to_vec();
    let cipher = cbc::Encryptor::<aes::Aes128>::new(&key.into(), &iv.into())
        .encrypt_padded_vec_mut::<Pkcs7>(&plain);
    assert_eq!(aes128_cbc_decrypt(&cipher, &key, &iv).unwrap(), plain);
    assert!(aes128_cbc_decrypt(&cipher, &[1u8; 15], &iv).is_err());
    assert!(aes128_cbc_decrypt(&cipher[..cipher.len() - 1], &key, &iv).is_err());
}

#[tokio::test]
async fn decrypts_aes128_segments_with_cached_key() {
    use aes::cipher::{BlockEncryptMut, KeyIvInit};
    let h = Harness::new().await;
    let key = [3u8; 16];
    let iv: [u8; 16] = core::array::from_fn(|i| i as u8);
    let enc = |p: &[u8]| {
        cbc::Encryptor::<aes::Aes128>::new(&key.into(), &iv.into())
            .encrypt_padded_vec_mut::<Pkcs7>(p)
    };
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\",IV=0x000102030405060708090A0B0C0D0E0F",
                "#EXTINF:2,",
                "seg_0.ts",
                "#EXTINF:2,",
                "seg_1.ts",
            ]),
        ),
        ("/live/key.bin", Route::Body(key.to_vec())),
        ("/live/seg_0.ts", Route::Body(enc(SEG0))),
        ("/live/seg_1.ts", Route::Body(enc(SEG1))),
    ]);
    let file = h.record("/live/chunklist.m3u8", 1).await;
    assert_eq!(file, cat(&[SEG0, SEG1]));
    assert_eq!(
        h.cdn.requests("/live/key.bin").len(),
        1,
        "키를 캐시하지 않았다"
    );
}

/// 키 요청이 한 번 실패해도 그 응답을 키로 기억하지 않는다 — 다음 폴에서 다시 받아 녹화가 이어진다.
#[tokio::test]
async fn failed_key_response_is_not_cached() {
    use aes::cipher::{BlockEncryptMut, KeyIvInit};
    let h = Harness::new().await;
    let key = [5u8; 16];
    let iv: [u8; 16] = core::array::from_fn(|i| i as u8);
    let enc = |p: &[u8]| {
        cbc::Encryptor::<aes::Aes128>::new(&key.into(), &iv.into())
            .encrypt_padded_vec_mut::<Pkcs7>(p)
    };
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\",IV=0x000102030405060708090A0B0C0D0E0F",
                "#EXTINF:2,",
                "seg_0.ts",
                "#EXTINF:2,",
                "seg_1.ts",
            ]),
        ),
        ("/live/key.bin", Route::FailFirst(1, key.to_vec())),
        ("/live/seg_0.ts", Route::Body(enc(SEG0))),
        ("/live/seg_1.ts", Route::Body(enc(SEG1))),
    ]);
    let file = h.record("/live/chunklist.m3u8", 4).await;
    assert_eq!(file, cat(&[SEG0, SEG1]), "키 실패 한 번에 녹화가 비었다");
}

#[tokio::test]
async fn start_twice_fails_and_stop_resets_state() {
    let h = Harness::new().await;
    let out = h.dir.join("nested/a.ts");
    let url = h.cdn.url("/x.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    assert!(h.service.is_recording());
    assert!(h.service.recording_start_date().is_some());
    assert!(matches!(
        h.service.start_recording(&url, &out),
        Err(PlayerError::RecordingFailed(_))
    ));
    h.service.stop_recording();
    assert_eq!(h.service.current_state(), RecordingState::Idle);
    assert!(out.exists());
    let _ = std::fs::remove_dir_all(&h.dir);
}

#[tokio::test]
async fn auto_poll_loop_records_until_stopped() {
    let cdn = Cdn::spawn().await;
    cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.m4s"])),
        ("/live/seg_0.m4s", body(SEG0)),
    ]);
    let client = reqwest::Client::builder()
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_proxy()
        .build()
        .unwrap();
    let service = StreamRecordingService::with_options(client, true, Duration::ZERO);
    let dir = std::env::temp_dir().join(format!("cview-rec-{}", uuid::Uuid::new_v4()));
    let out = dir.join("auto.ts");
    service
        .start_recording(&cdn.url("/live/chunklist.m3u8"), &out)
        .unwrap();
    for _ in 0..200 {
        if service.bytes_written() > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    service.stop_recording();
    assert_eq!(std::fs::read(&out).unwrap(), SEG0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn default_recording_path_sanitizes_channel_name() {
    use chrono::TimeZone;
    let now = Local.with_ymd_and_hms(2026, 10, 19, 14, 30, 5).unwrap();
    let p = StreamRecordingService::default_recording_path(
        Some(Path::new("/movies")),
        "한글 Name/ㄱㅏ:x_-!",
        now,
    );
    assert_eq!(
        p,
        PathBuf::from("/movies/CView/한글_Name_ㄱㅏ_x_-__2026-10-19T143005.ts")
    );
}

#[tokio::test]
async fn write_error_stops_recording_and_allows_restart() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.ts"])),
        ("/live/seg_0.ts", body(SEG0)),
    ]);
    let out = h.dir.join("full.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    // 디스크 가득·드라이브 분리처럼 쓰기가 실패하게 — 읽기 전용 핸들로 바꿔 끼운다.
    {
        let mut slot = h.service.inner.file.lock().unwrap();
        let session = slot.as_ref().unwrap().0;
        *slot = Some((session, File::open(&out).unwrap()));
    }
    h.service.poll_once(&url).await;
    assert!(
        !h.service.is_recording(),
        "쓰기 오류 뒤에도 녹화 중으로 남았다"
    );
    assert!(h.service.failure_reason().is_some());
    assert_eq!(h.service.output_path().as_deref(), Some(out.as_path()));
    // 오류로 멈춘 뒤에도 다시 시작할 수 있고, 중지하면 오류가 걷힌다.
    let again = h.dir.join("again.ts");
    h.service.start_recording(&url, &again).unwrap();
    assert!(h.service.is_recording());
    assert!(h.service.failure_reason().is_none());
    h.service.stop_recording();
    assert_eq!(h.service.current_state(), RecordingState::Idle);
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 재생목록을 오래(15번) 잇달아 받지 못하면 녹화를 오류로 멈춘다 — 방송이 끝났는데 '녹화 중'으로 남지 않게.
/// 그 전에 한 번이라도 받으면 다시 센다.
#[tokio::test]
async fn recording_stops_when_the_playlist_is_gone_for_good() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.ts"])),
        ("/live/seg_0.ts", body(SEG0)),
    ]);
    let out = h.dir.join("ended.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    let gone = h.cdn.url("/live/gone.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    h.service.poll_once(&url).await;
    for _ in 0..(State::MAX_FAILED_POLLS - 1) {
        h.service.poll_once(&gone).await;
    }
    assert!(h.service.is_recording(), "잠깐의 실패로 녹화를 멈췄다");
    h.service.poll_once(&url).await; // 다시 받음 — 센 것을 지운다
    for _ in 0..(State::MAX_FAILED_POLLS - 1) {
        h.service.poll_once(&gone).await;
    }
    assert!(h.service.is_recording());
    h.service.poll_once(&gone).await;
    assert!(
        !h.service.is_recording(),
        "재생목록이 사라졌는데 녹화 중으로 남았다"
    );
    assert!(h.service.failure_reason().is_some());
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 마스터로 시작한 녹화는 찾은 미디어 재생목록을 기억해, 폴마다 마스터를 다시 받지 않는다(폴 3번에 마스터 1번).
/// 기억한 주소가 실패하면 그 폴 안에서 마스터부터 다시 찾아 새 variant 로 이어 간다.
#[tokio::test]
async fn master_is_fetched_once_and_refetched_when_the_variant_fails() {
    let h = Harness::new().await;
    let master =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\n720p/chunklist.m3u8\n";
    h.cdn.set_all(vec![
        ("/m/master.m3u8", body(master.as_bytes())),
        (
            "/m/720p/chunklist.m3u8",
            media(&["#EXTINF:2,", "seg_0.m4s", "#EXTINF:2,", "seg_1.m4s"]),
        ),
        ("/m/720p/seg_0.m4s", body(SEG0)),
        ("/m/720p/seg_1.m4s", body(SEG1)),
    ]);
    let out = h.dir.join("master.ts");
    let url = h.cdn.url("/m/master.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    for _ in 0..3 {
        h.service.poll_once(&url).await;
    }
    assert_eq!(
        h.cdn.requests("/m/master.m3u8").len(),
        1,
        "폴마다 마스터를 다시 받았다"
    );
    assert_eq!(h.cdn.requests("/m/720p/chunklist.m3u8").len(), 3);
    // 방송 재시작 — 옛 variant 가 사라지고 마스터가 새 경로를 가리킨다.
    let restarted =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nnew/chunklist.m3u8\n";
    h.cdn.set_all(vec![
        ("/m/master.m3u8", body(restarted.as_bytes())),
        ("/m/720p/chunklist.m3u8", Route::Status(404)),
        ("/m/new/chunklist.m3u8", media(&["#EXTINF:2,", "seg_9.m4s"])),
        ("/m/new/seg_9.m4s", body(b"SEG-9")),
    ]);
    h.service.poll_once(&url).await;
    assert!(h.service.is_recording());
    assert_eq!(h.cdn.requests("/m/master.m3u8").len(), 2);
    h.service.poll_once(&url).await;
    assert_eq!(
        h.cdn.requests("/m/master.m3u8").len(),
        2,
        "새 variant 도 기억한다"
    );
    h.service.stop_recording();
    assert_eq!(std::fs::read(&out).unwrap(), cat(&[SEG0, SEG1, b"SEG-9"]));
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 재생목록 본문이 상한(2 MiB)을 넘으면 받다가 끊고 그 폴을 실패로 센다 — 끝없이 메모리에 받지 않는다.
#[tokio::test]
async fn oversized_playlist_is_rejected() {
    let h = Harness::new().await;
    let mut huge = b"#EXTM3U\n".to_vec();
    huge.resize(
        crate::policy::media_response_policy::MAXIMUM_PLAYLIST_BYTES + 1,
        b'#',
    );
    h.cdn.set("/live/huge.m3u8", Route::Body(huge));
    let out = h.dir.join("huge.ts");
    let url = h.cdn.url("/live/huge.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    assert!(h.service.fetch_parsed_segments(&url).await.is_err());
    h.service.stop_recording();
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 목표 조각 길이 × 3(최대 30초)을 그 길이의 폴링 간격(절반, 1~6초)으로 — 최소 3폴, 최대 15폴.
#[test]
fn stale_poll_limit_follows_target_duration() {
    // 2초 조각 → 1초 폴 × 6 = 6초, 4초 조각 → 2초 폴 × 6 = 12초.
    assert_eq!(stale_poll_limit(2.0), 6);
    assert_eq!(stale_poll_limit(4.0), 6);
    // 1초 조각 → 1초 폴(하한) × 3 = 3초.
    assert_eq!(stale_poll_limit(1.0), State::MIN_STALE_POLLS);
    assert_eq!(stale_poll_limit(0.0), State::MIN_STALE_POLLS);
    assert_eq!(stale_poll_limit(f64::NAN), State::MIN_STALE_POLLS);
    // 터무니없이 긴 목표 길이 — 30초 안에서(6초 폴 × 5) 다시 찾는다.
    assert_eq!(stale_poll_limit(600.0), 5);
    assert!(stale_poll_limit(600.0) as u64 * poll_interval(600.0).as_secs() <= 30);
}

/// 폴링 간격은 목표 조각 길이의 절반(1~6초로 자름) — 모르면 기본 2초.
#[test]
fn poll_interval_is_half_the_target_duration() {
    assert_eq!(poll_interval(2.0), Duration::from_secs(1));
    assert_eq!(poll_interval(4.0), Duration::from_secs(2));
    assert_eq!(poll_interval(6.0), Duration::from_secs(3));
    assert_eq!(poll_interval(10.0), Duration::from_secs(5));
    assert_eq!(poll_interval(0.5), Duration::from_secs(1));
    assert_eq!(poll_interval(60.0), Duration::from_secs(6));
    assert_eq!(poll_interval(1e300), Duration::from_secs(6));
    assert_eq!(poll_interval(0.0), Duration::from_secs(2));
    assert_eq!(poll_interval(-1.0), Duration::from_secs(2));
    assert_eq!(poll_interval(f64::INFINITY), Duration::from_secs(2));
    assert_eq!(poll_interval(f64::NAN), Duration::from_secs(2));
}

/// 다음 폴 대기 — 받은 목록의 목표 길이를 따르고, 받기 실패가 이어지는 동안은 기본 2초(실패 상한 시간을 지킨다).
#[tokio::test]
async fn next_poll_delay_follows_playlist_and_falls_back_on_failure() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.m4s"])),
        ("/live/seg_0.m4s", body(SEG0)),
    ]);
    let out = h.dir.join("delay.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    // 시작 직후(목표 길이 모름) — 기본 2초.
    assert_eq!(h.service.next_poll_delay(), Duration::from_secs(2));
    h.service.poll_once(&url).await;
    // TARGETDURATION:2 → 1초.
    assert_eq!(h.service.next_poll_delay(), Duration::from_secs(1));
    h.cdn.set("/live/chunklist.m3u8", Route::Status(404));
    h.service.poll_once(&url).await;
    assert_eq!(h.service.next_poll_delay(), Duration::from_secs(2));
    h.service.stop_recording();
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 기억한 미디어 주소가 낡은 목록을 200 으로 계속 주면(방송 재시작 뒤 옛 변형) 문턱 뒤 마스터부터 다시 찾아 새 변형으로 이어 간다 —
/// 예전엔 실패가 아니라서 끝까지 옛 목록만 물어 '녹화 중'인데 파일이 더 커지지 않았다.
#[tokio::test]
async fn stale_remembered_variant_is_re_resolved_from_master() {
    let h = Harness::new().await;
    let old_master =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nold/chunklist.m3u8\n";
    h.cdn.set_all(vec![
        ("/m/master.m3u8", body(old_master.as_bytes())),
        ("/m/old/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.m4s"])),
        ("/m/old/seg_0.m4s", body(SEG0)),
    ]);
    let out = h.dir.join("stale.ts");
    let url = h.cdn.url("/m/master.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    h.service.poll_once(&url).await;
    // 방송 재시작 — 마스터는 새 경로를 가리키지만 옛 변형은 마지막 목록을 그대로 200 으로 준다.
    let new_master =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nnew/chunklist.m3u8\n";
    h.cdn.set_all(vec![
        ("/m/master.m3u8", body(new_master.as_bytes())),
        ("/m/new/chunklist.m3u8", media(&["#EXTINF:2,", "seg_9.m4s"])),
        ("/m/new/seg_9.m4s", body(b"SEG-9")),
    ]);
    let limit = stale_poll_limit(2.0) as usize;
    for _ in 0..limit {
        h.service.poll_once(&url).await;
    }
    assert_eq!(
        h.cdn.requests("/m/master.m3u8").len(),
        1,
        "문턱 전에는 마스터를 다시 받지 않는다"
    );
    h.service.poll_once(&url).await;
    assert_eq!(
        h.cdn.requests("/m/master.m3u8").len(),
        2,
        "멈춘 목록에서 마스터를 다시 찾지 않았다"
    );
    assert!(h.service.is_recording());
    h.service.stop_recording();
    assert_eq!(std::fs::read(&out).unwrap(), cat(&[SEG0, b"SEG-9"]));
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 다시 찾아도 목록이 멈춰 있으면(직접 받은 미디어 목록) 받기 실패로 세어 녹화를 멈춘다 — 늘어나면 다시 센다.
#[tokio::test]
async fn frozen_playlist_eventually_stops_recording() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.ts"])),
        ("/live/seg_0.ts", body(SEG0)),
        ("/live/seg_1.ts", body(SEG1)),
    ]);
    let out = h.dir.join("frozen.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    let limit = stale_poll_limit(2.0);
    for _ in 0..(1 + limit + State::MAX_FAILED_POLLS - 2) {
        h.service.poll_once(&url).await;
    }
    assert!(h.service.is_recording(), "문턱 전에 멈췄다");
    // 새 조각이 붙으면 센 것을 지운다.
    h.cdn.set(
        "/live/chunklist.m3u8",
        media(&["#EXTINF:2,", "seg_0.ts", "#EXTINF:2,", "seg_1.ts"]),
    );
    h.service.poll_once(&url).await;
    for _ in 0..(limit + State::MAX_FAILED_POLLS - 2) {
        h.service.poll_once(&url).await;
    }
    assert!(h.service.is_recording());
    h.service.poll_once(&url).await;
    assert!(
        !h.service.is_recording(),
        "멈춘 목록인데 녹화 중으로 남았다"
    );
    assert!(h.service.failure_reason().is_some());
    assert_eq!(std::fs::read(&out).unwrap(), cat(&[SEG0, SEG1]));
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// ENDLIST 목록은 남은 조각을 다 쓴 뒤 바로 녹화를 마친다(방송 종료) — 30초 넘게 끝난 목록을 묻지 않는다.
#[tokio::test]
async fn end_list_finishes_recording_after_the_last_segment() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXTINF:2,",
                "seg_0.ts",
                "#EXTINF:2,",
                "seg_1.ts",
                "#EXT-X-ENDLIST",
            ]),
        ),
        ("/live/seg_0.ts", body(SEG0)),
        ("/live/seg_1.ts", body(SEG1)),
    ]);
    let out = h.dir.join("ended-list.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    h.service.poll_once(&url).await;
    assert!(!h.service.is_recording());
    // [39차 B-PLAY05] 정상 종료는 오류가 아니다 — 예전엔 받기 실패와 같은 Error 로 남아 화면이 '녹화가 중단됐습니다'로 알렸다.
    assert_eq!(
        h.service.failure_reason(),
        None,
        "ENDLIST 정상 종료가 오류로 보고됐다"
    );
    assert!(h.service.has_ended());
    assert_eq!(std::fs::read(&out).unwrap(), cat(&[SEG0, SEG1]));
    // 마무리(중지)하면 Idle 로 돌아가 다시 시작할 수 있다.
    h.service.stop_recording();
    assert_eq!(h.service.current_state(), RecordingState::Idle);
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// [39차 A-PLAY02] `EXT-X-GAP` 조각은 받지 않고 건너뛴다 — 예전엔 일반 조각처럼 요청해, 없는 조각(404)이 실패하는 동안
/// 뒤의 정상 조각까지 세 폴을 미뤘다. 첫 폴에 앞뒤 조각을 모두 쓰고 GAP 조각 요청은 0회여야 한다.
#[tokio::test]
async fn pass39_gap_segment_is_skipped_without_blocking_later_segments() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXTINF:2,",
                "seg_0.ts",
                "#EXT-X-GAP",
                "#EXTINF:2,",
                "seg_1.ts",
                "#EXTINF:2,",
                "seg_2.ts",
            ]),
        ),
        ("/live/seg_0.ts", body(SEG0)),
        ("/live/seg_2.ts", body(SEG2)),
    ]);
    let out = h.dir.join("gap.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    h.service.poll_once(&url).await;
    assert!(h.service.is_recording());
    assert_eq!(std::fs::read(&out).unwrap(), cat(&[SEG0, SEG2]));
    assert!(
        h.cdn.requests("/live/seg_1.ts").is_empty(),
        "GAP 조각을 요청했다"
    );
    h.service.stop_recording();
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 처리한 조각 키는 최근 CAPACITY 개만 남는다 — 10시간 녹화(2초 조각 18,000개)에도 메모리가 늘지 않는다.
#[test]
fn downloaded_keys_are_bounded() {
    let mut keys = DownloadedKeys::default();
    for i in 0..18_000 {
        keys.insert(format!("live/seg_{i}.ts"));
        keys.insert(format!("live/seg_{i}.ts")); // 같은 키는 한 번만
    }
    assert_eq!(keys.len(), DownloadedKeys::CAPACITY);
    assert_eq!(keys.total(), 18_000);
    assert!(keys.contains("live/seg_17999.ts"));
    assert!(keys.contains(&format!(
        "live/seg_{}.ts",
        18_000 - DownloadedKeys::CAPACITY
    )));
    assert!(!keys.contains("live/seg_0.ts"));
}

/// 시작 주소의 토큰이 만료돼 재생목록이 거절되면(403) 실패 3번째에 재생 주소를 새로 받아 이어 녹화한다 —
/// 예전엔 시작 주소만 끝까지 써서, 몇 시간짜리 녹화가 방송 중인데도 '재생목록을 받을 수 없어' 멈췄다.
/// 이미 쓴 조각은 새 주소 목록에 또 있어도 다시 쓰지 않고, 녹화를 멈추면 새로 받은 주소도 버린다.
#[tokio::test]
async fn expired_playlist_token_is_refreshed_and_recording_continues() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/old.m3u8", media(&["#EXTINF:2,", "seg_0.ts"])),
        (
            "/live/fresh.m3u8",
            media(&["#EXTINF:2,", "seg_0.ts", "#EXTINF:2,", "seg_1.ts"]),
        ),
        ("/live/seg_0.ts", body(SEG0)),
        ("/live/seg_1.ts", body(SEG1)),
    ]);
    let out = h.dir.join("refresh.ts");
    let url = h.cdn.url("/live/old.m3u8");
    let fresh = h.cdn.url("/live/fresh.m3u8");
    let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let refresher: PlaylistUrlRefresher = {
        let asked = asked.clone();
        let fresh = fresh.clone();
        Arc::new(move || {
            asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let fresh = fresh.clone();
            Box::pin(async move { Some(fresh) })
        })
    };
    h.service
        .start_recording_with_refresher(&url, &out, Some(refresher))
        .unwrap();
    h.service.poll_once(&url).await;
    h.cdn.set("/live/old.m3u8", Route::Status(403)); // 토큰 만료
    for _ in 0..State::REFRESH_EVERY_FAILED_POLLS {
        h.service.poll_once(&url).await;
    }
    assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(h.service.is_recording());
    h.service.poll_once(&url).await;
    assert!(h.service.is_recording(), "새 주소로도 녹화를 잇지 못했다");
    h.service.stop_recording();
    assert_eq!(std::fs::read(&out).unwrap(), cat(&[SEG0, SEG1]));
    assert!(h.service.st().refreshed_url.is_none());
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 새 주소를 받지 못하면(방송 종료) 원래대로 실패 상한에서 녹화를 멈춘다 — 새로 받기가 멈춤을 미루지 않는다.
#[tokio::test]
async fn refresher_without_a_new_url_still_stops_at_the_limit() {
    let h = Harness::new().await;
    h.cdn.set("/live/old.m3u8", Route::Status(403));
    let out = h.dir.join("refresh-none.ts");
    let url = h.cdn.url("/live/old.m3u8");
    let refresher: PlaylistUrlRefresher = Arc::new(|| Box::pin(async { None }));
    h.service
        .start_recording_with_refresher(&url, &out, Some(refresher))
        .unwrap();
    for _ in 0..State::MAX_FAILED_POLLS {
        h.service.poll_once(&url).await;
    }
    assert!(!h.service.is_recording());
    assert!(h.service.failure_reason().is_some());
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// [35차] 예전 `file_key`·`recording_key`(마디마다 풀어 쓴 사본·소문자 사본·`join`)를 그대로 옮긴 기준.
fn reference_recording_key(url: &Url, span: &HlsByteSpan) -> String {
    use percent_encoding::percent_decode_str;
    let decode = |s: &str| percent_decode_str(s).decode_utf8_lossy().into_owned();
    let file_key = url
        .path()
        .split('/')
        .filter(|c| !c.is_empty())
        .map(decode)
        .filter(|c| !c.to_lowercase().starts_with("hdntl="))
        .collect::<Vec<_>>()
        .join("/");
    let key = match span {
        HlsByteSpan::Whole => file_key,
        HlsByteSpan::Range(r) => format!("{}#{}-{}", file_key, r.offset.unwrap_or(0), r.length),
        HlsByteSpan::Invalid => format!("{file_key}#invalid"),
    };
    let kept: Vec<&str> = url
        .query()
        .unwrap_or("")
        .split('&')
        .filter(|item| !item.is_empty())
        .filter(|item| {
            let name = item.split('=').next().unwrap_or("");
            !super::segments::VOLATILE_QUERY_NAMES.contains(&decode(name).to_lowercase().as_str())
        })
        .collect();
    if kept.is_empty() {
        key
    } else {
        format!("{key}?{}", kept.join("&"))
    }
}

/// [35차] 할당을 줄인 키 함수가 예전 식과 글자 하나까지 같다 — 토큰 경로·대소문자·퍼센트 인코딩·비ASCII(켈빈 기호 `K` 는
/// 소문자로 `k` 가 되어 `to%E2%84%AAen` 도 토큰 이름이다)·빈 마디·빈 쿼리 항목.
#[test]
fn file_key_matches_reference() {
    let urls = [
        "https://ex-nlive-streaming.navercdn.com/live/abc/hdntl=exp=1~acl=*%2F*~hmac=0/1080p/1080p_48216.m4v",
        "https://a.test/x/HDNTL=exp~2/seg.m4s?HDNTS=3&__bgda__=4&hmac=5&sig=6",
        "https://a.test/x/Hdntl%3Dexp/seg.m4s?n=5&&hdnts=1&",
        "https://a.test//x///seg%20one.m4s?n=%41&Token=1&to%E2%84%AAen=2&ke%C3%BF=3",
        "https://a.test/%ED%95%9C%EA%B8%80/%E2%84%AAey/seg.ts?%E2%84%AAey-pair-id=1&v=2",
        "https://a.test/x/%FF%FE/seg.ts?%FF=1",
        "https://a.test/hdntl=/h/hdnt/seg.ts?expires&policy=&=x",
        "https://a.test/",
        "https://a.test/x/seg.m4s",
    ];
    let spans = [
        HlsByteSpan::Whole,
        HlsByteSpan::Invalid,
        HlsByteSpan::Range(ByteRange {
            length: 10,
            offset: Some(20),
        }),
        HlsByteSpan::Range(ByteRange {
            length: 7,
            offset: None,
        }),
    ];
    for u in urls {
        let url = Url::parse(u).unwrap();
        for span in &spans {
            assert_eq!(
                StreamRecordingService::recording_key(&url, span),
                reference_recording_key(&url, span),
                "{u} {span:?}"
            );
        }
        assert_eq!(
            file_key(&url),
            reference_recording_key(
                &Url::parse(&format!(
                    "{}://{}{}",
                    url.scheme(),
                    url.host_str().unwrap(),
                    url.path()
                ))
                .unwrap(),
                &HlsByteSpan::Whole
            ),
            "{u}"
        );
    }
}

// ── [코드 최적화 P1-1] 녹화 조각 본문을 청크로 읽고 필요한 구간에서 멈춘다 ──────────────────────────────

/// 날 TCP 응답 — `head` 뒤에 `pieces` 를 `gap` 간격으로 보내고 `hold` 동안 연결을 붙든다(본문 뒤쪽을 받는 중과 같다).
struct RawReply {
    head: String,
    pieces: Vec<Vec<u8>>,
    gap: Duration,
    hold: Duration,
}

fn raw_ok(body: &[u8]) -> RawReply {
    RawReply {
        head: format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        ),
        pieces: vec![body.to_vec()],
        gap: Duration::ZERO,
        hold: Duration::ZERO,
    }
}

/// 요청 줄(`GET /path HTTP/1.1`)의 경로로 응답을 고른다. 돌려주는 목록에는 받은 요청 경로가 차례로 쌓인다.
async fn serve_raw(route: fn(&str) -> RawReply) -> (String, Arc<Mutex<Vec<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let log = Arc::new(Mutex::new(Vec::new()));
    let log2 = log.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let log = log2.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split(' ').nth(1))
                    .unwrap_or("")
                    .to_string();
                log.lock().unwrap().push(path.clone());
                let reply = route(&path);
                if stream.write_all(reply.head.as_bytes()).await.is_err() {
                    return;
                }
                for piece in reply.pieces {
                    if stream.write_all(&piece).await.is_err() {
                        return;
                    }
                    tokio::time::sleep(reply.gap).await;
                }
                tokio::time::sleep(reply.hold).await;
            });
        }
    });
    (format!("http://{addr}"), log)
}

async fn record_raw(base: &str, polls: usize) -> (StreamRecordingService, Vec<u8>) {
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let service = StreamRecordingService::with_options(client, false, Duration::ZERO);
    let dir = std::env::temp_dir().join(format!("cview-rec-raw-{}", uuid::Uuid::new_v4()));
    let output = dir.join("out.ts");
    let url = Url::parse(&format!("{base}/live/chunklist.m3u8")).unwrap();
    service.start_recording(&url, &output).unwrap();
    for _ in 0..polls {
        service.poll_once(&url).await;
    }
    service.stop_recording();
    let data = std::fs::read(&output).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    (service, data)
}

const RANGED_PLAYLIST: &[u8] = b"#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n#EXT-X-BYTERANGE:4@0\nmedia.mp4\n#EXTINF:2,\n#EXT-X-BYTERANGE:4\nmedia.mp4\n";

/// Range 를 무시한 200 이 64MiB 라고 알리고 앞 8바이트만 보낸 채 붙들어도, 필요한 구간(0..4·4..8)을 받으면 바로 쓴다.
/// 예전엔 `resp.bytes()` 가 본문 끝(EOF)을 기다려 이 폴이 끝나지 않았다(테스트 클라이언트엔 무진행 제한도 없다).
#[tokio::test]
async fn opt_p1_ignored_range_200_stops_after_the_needed_bytes() {
    let (base, log) = serve_raw(|path| {
        if path.ends_with(".m3u8") {
            raw_ok(RANGED_PLAYLIST)
        } else {
            RawReply {
                head: format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                    64 * 1024 * 1024
                ),
                pieces: vec![b"ABCDEFGH".to_vec()],
                gap: Duration::ZERO,
                hold: Duration::from_secs(60),
            }
        }
    })
    .await;
    let r = tokio::time::timeout(Duration::from_secs(10), record_raw(&base, 1)).await;
    let Ok((service, file)) = r else {
        panic!("필요한 구간을 받고도 본문 끝을 기다렸다");
    };
    assert_eq!(file, b"ABCDEFGH");
    assert_eq!(service.bytes_written(), 8);
    let media = log
        .lock()
        .unwrap()
        .iter()
        .filter(|p| p.ends_with("media.mp4"))
        .count();
    assert_eq!(media, 2, "조각마다 한 번씩만 받아야 한다");
}

/// 알린 길이보다 일찍 끊긴 본문(잘린 조각)은 쓰지 않고 그 폴 안에서 재시도한다(최종 실패가 아니다).
#[tokio::test]
async fn opt_p1_truncated_body_is_not_recorded_and_retried() {
    let (base, log) = serve_raw(|path| {
        if path.ends_with(".m3u8") {
            raw_ok(b"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n")
        } else {
            RawReply {
                head: "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n".into(),
                pieces: vec![b"0123456789".to_vec()],
                gap: Duration::ZERO,
                hold: Duration::ZERO,
            }
        }
    })
    .await;
    let (_, file) = record_raw(&base, 1).await;
    assert!(file.is_empty(), "잘린 본문을 기록했다");
    let segs = log
        .lock()
        .unwrap()
        .iter()
        .filter(|p| p.ends_with("seg.ts"))
        .count();
    assert_eq!(segs, 3, "잘린 본문을 한 폴 안에서 재시도하지 않았다");
}

/// 구간보다 긴 206(Content-Range 는 맞음)은 거절한다 — 본문 끝까지 읽기 전에 거절해도 결과는 예전과 같다.
#[tokio::test]
async fn opt_p1_overlong_206_is_rejected() {
    let (base, _) = serve_raw(|path| {
        if path.ends_with(".m3u8") {
            raw_ok(b"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n#EXT-X-BYTERANGE:4@0\nmedia.mp4\n")
        } else {
            let body = b"ABCDEFGH";
            RawReply {
                head: format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-3/8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                ),
                pieces: vec![body.to_vec()],
                gap: Duration::ZERO,
                hold: Duration::ZERO,
            }
        }
    })
    .await;
    let (_, file) = record_raw(&base, 1).await;
    assert!(file.is_empty(), "구간보다 긴 206 을 기록했다");
}

/// 본문을 천천히 받는 중에 녹화를 멈추면 그 조각은 쓰지 않고, 나머지 본문을 기다리지 않는다.
#[tokio::test]
async fn opt_p1_stop_during_body_does_not_record_or_wait() {
    let (base, _) = serve_raw(|path| {
        if path.ends_with(".m3u8") {
            raw_ok(b"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg.ts\n")
        } else {
            RawReply {
                head: "HTTP/1.1 200 OK\r\nContent-Length: 400\r\nConnection: close\r\n\r\n".into(),
                pieces: (0..40).map(|_| vec![b'x'; 10]).collect(),
                gap: Duration::from_millis(100),
                hold: Duration::ZERO,
            }
        }
    })
    .await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let service = StreamRecordingService::with_options(client, false, Duration::ZERO);
    let dir = std::env::temp_dir().join(format!("cview-rec-stop-{}", uuid::Uuid::new_v4()));
    let output = dir.join("out.ts");
    let url = Url::parse(&format!("{base}/live/chunklist.m3u8")).unwrap();
    service.start_recording(&url, &output).unwrap();
    let stopper = service.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        stopper.stop_recording();
    });
    let started = std::time::Instant::now();
    // 본문 전체는 4초 걸린다 — 멈춘 뒤 다음 청크에서 끝나야 한다.
    tokio::time::timeout(Duration::from_secs(2), service.poll_once(&url))
        .await
        .expect("멈춘 뒤에도 본문 끝까지 기다렸다");
    assert!(started.elapsed() < Duration::from_secs(2));
    let data = std::fs::read(&output).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(data.is_empty(), "멈춘 뒤 받은 조각을 썼다");
    assert_eq!(service.bytes_written(), 0);
}

// MARK: - [D2] 미리 받기·빈틈 · [D3] 잠금 밖 쓰기 · [D4] 복구

/// 막힌 조각을 건너뛰는 동안 뒤 조각이 목록 창에서 밀려나도, 미리 받아 둔 조각은 순서대로 쓰고 빈틈을 센다.
#[tokio::test]
async fn prefetched_segment_survives_sliding_out_of_the_window() {
    const SEG3: &[u8] = b"SEG-3";
    const SEG4: &[u8] = b"SEG-4";
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXTINF:2,",
                "seg_0.m4s",
                "#EXTINF:2,",
                "seg_1.m4s",
                "#EXTINF:2,",
                "seg_2.m4s",
            ]),
        ),
        ("/live/seg_0.m4s", body(SEG0)),
        ("/live/seg_1.m4s", Route::Status(404)),
        ("/live/seg_2.m4s", body(SEG2)),
        ("/live/seg_3.m4s", body(SEG3)),
        ("/live/seg_4.m4s", body(SEG4)),
    ]);
    let cdn = h.cdn.clone();
    let file = h
        .record_with("/live/chunklist.m3u8", 2, |poll| {
            if poll == 1 {
                // seg_1(막힘)·seg_2 가 창에서 밀려났다. seg_2 는 이제 CDN 에서도 받을 수 없다.
                cdn.set(
                    "/live/chunklist.m3u8",
                    media_seq(&["#EXTINF:2,", "seg_3.m4s", "#EXTINF:2,", "seg_4.m4s"], 3),
                );
                cdn.set("/live/seg_2.m4s", Route::Status(404));
            }
        })
        .await;
    assert_eq!(
        file,
        cat(&[SEG0, SEG2, SEG3, SEG4]),
        "미리 받은 조각을 잃었다"
    );
    assert_eq!(h.cdn.requests("/live/seg_2.m4s").len(), 1);
    assert_eq!(h.cdn.requests("/live/seg_3.m4s").len(), 1);
    let (gaps, seconds) = h.service.gap_stats();
    assert_eq!(gaps, 1, "밀려난 seg_1 을 빈틈으로 세지 않았다");
    assert!((seconds - 2.0).abs() < 1e-9, "{seconds}");
}

/// CDN 이 잠깐 옛 목록을 줘도 이미 쓴 조각들을 빈틈으로 세지 않는다.
#[tokio::test]
async fn a_stale_playlist_does_not_count_written_segments_as_a_gap() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media_seq(&["#EXTINF:2,", "seg_1.m4s", "#EXTINF:2,", "seg_2.m4s"], 11),
        ),
        ("/live/seg_0.m4s", body(SEG0)),
        ("/live/seg_1.m4s", body(SEG1)),
        ("/live/seg_2.m4s", body(SEG2)),
        ("/live/seg_3.m4s", body(b"SEG-3")),
    ]);
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service
        .start_recording(&url, &h.dir.join("stale.ts"))
        .unwrap();
    h.service.poll_once(&url).await;
    // 한 조각 앞선 옛 목록, 그다음 정상 목록.
    h.cdn.set(
        "/live/chunklist.m3u8",
        media_seq(&["#EXTINF:2,", "seg_0.m4s", "#EXTINF:2,", "seg_1.m4s"], 10),
    );
    h.service.poll_once(&url).await;
    h.cdn.set(
        "/live/chunklist.m3u8",
        media_seq(&["#EXTINF:2,", "seg_3.m4s"], 13),
    );
    h.service.poll_once(&url).await;
    let gaps = h.service.gap_stats();
    h.service.stop_recording();
    assert_eq!(gaps.0, 0, "이미 쓴 조각을 빈틈으로 셌다: {gaps:?}");
}

/// 건너뛴 조각과 `EXT-X-GAP` 은 빈틈으로 센다 — 이어진 누락은 하나로, 새로 시작하면 0.
#[tokio::test]
async fn gap_stats_count_skipped_and_gap_segments() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        (
            "/live/chunklist.m3u8",
            media(&[
                "#EXTINF:2,",
                "seg_0.m4s",
                "#EXTINF:3,",
                "gone.m4s",
                "#EXT-X-GAP",
                "#EXTINF:4,",
                "hole.m4s",
                "#EXTINF:2,",
                "seg_1.m4s",
                "#EXT-X-GAP",
                "#EXTINF:1.5,",
                "hole2.m4s",
                "#EXTINF:2,",
                "seg_2.m4s",
            ]),
        ),
        ("/live/seg_0.m4s", body(SEG0)),
        ("/live/gone.m4s", Route::Status(404)),
        ("/live/seg_1.m4s", body(SEG1)),
        ("/live/seg_2.m4s", body(SEG2)),
    ]);
    let output = h.dir.join("gaps.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service.start_recording(&url, &output).unwrap();
    for _ in 0..MAX_BLOCKED_POLLS {
        h.service.poll_once(&url).await;
    }
    let (gaps, seconds) = h.service.gap_stats();
    h.service.stop_recording();
    let file = std::fs::read(&output).unwrap();
    assert_eq!(file, cat(&[SEG0, SEG1, SEG2]));
    assert_eq!(gaps, 2, "gone+hole 은 이어진 빈틈 하나, hole2 가 또 하나");
    assert!((seconds - (3.0 + 4.0 + 1.5)).abs() < 1e-9, "{seconds}");
    h.service
        .start_recording(&url, &h.dir.join("again.ts"))
        .unwrap();
    assert_eq!(h.service.gap_stats(), (0, 0.0));
    h.service.stop_recording();
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// [D3] 느린 디스크 쓰기가 상태 잠금을 쥐지 않는다 — 쓰는 동안에도 상태 확인이 곧바로 답한다.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn slow_disk_write_does_not_hold_the_state_lock() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.ts"])),
        ("/live/seg_0.ts", body(SEG0)),
    ]);
    let output = h.dir.join("slow.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service.start_recording(&url, &output).unwrap();
    // 디스크가 느린 것처럼 — 파일 잠금을 다른 스레드가 0.8초 쥔다.
    let slot = h.service.inner.file.clone();
    let (held_tx, held_rx) = std::sync::mpsc::channel();
    let holder = std::thread::spawn(move || {
        let _guard = slot.lock().unwrap();
        held_tx.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(800));
    });
    held_rx.recv().unwrap();
    let poll = {
        let service = h.service.clone();
        let url = url.clone();
        tokio::spawn(async move { service.poll_once(&url).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!poll.is_finished(), "쓰기가 파일 잠금을 기다리지 않았다");
    let started = std::time::Instant::now();
    assert!(h.service.is_recording());
    let _ = h.service.bytes_written();
    let _ = h.service.gap_stats();
    assert!(
        started.elapsed() < Duration::from_millis(100),
        "쓰는 동안 상태 잠금이 막혔다"
    );
    poll.await.unwrap();
    holder.join().unwrap();
    assert_eq!(h.service.bytes_written(), SEG0.len() as i64);
    h.service.stop_recording();
    assert_eq!(std::fs::read(&output).unwrap(), SEG0);
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// [D4] 네트워크 복구 — 막힌 조각·폴 실패 수를 비워, 복구 전 실패로 곧 건너뛸 참이던 조각을 다시 기회를 준다.
#[tokio::test]
async fn network_recovery_clears_failure_counts() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.ts"])),
        ("/live/seg_0.ts", Route::Status(404)),
    ]);
    let output = h.dir.join("recover.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service.start_recording(&url, &output).unwrap();
    for _ in 0..MAX_BLOCKED_POLLS - 1 {
        h.service.poll_once(&url).await;
    }
    h.service.st().failed_polls = 5;
    assert!(h.service.st().blocked.is_some());
    h.service.network_recovered();
    assert!(h.service.st().blocked.is_none());
    assert_eq!(h.service.st().failed_polls, 0);
    // 회선이 돌아왔다 — 다음 폴은 건너뛰지 않고 그 조각을 쓴다.
    h.cdn.set("/live/seg_0.ts", body(SEG0));
    h.service.poll_once(&url).await;
    h.service.stop_recording();
    assert_eq!(std::fs::read(&output).unwrap(), SEG0);
    assert_eq!(h.service.gap_stats().0, 0);
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 화질 상한 — 상한 안에서 가장 좋은 화질만 받는다(커넥터 없는 Windows 는 720p 까지만 재생한다). 상한이 없으면 최고 화질.
#[tokio::test]
async fn capped_recording_takes_the_best_playable_variant() {
    for (cap, expected, skipped) in [(720, SEG1, "/m/1080/l.m3u8"), (0, SEG0, "/m/720/l.m3u8")] {
        let h = Harness::new().await;
        let master = "#EXTM3U\n\
            #EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080\n1080/l.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\n720/l.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=852x480\n480/l.m3u8\n";
        h.cdn.set_all(vec![
            ("/m/master.m3u8", body(master.as_bytes())),
            ("/m/1080/l.m3u8", media(&["#EXTINF:2,", "s.m4s"])),
            ("/m/720/l.m3u8", media(&["#EXTINF:2,", "s.m4s"])),
            ("/m/1080/s.m4s", body(SEG0)),
            ("/m/720/s.m4s", body(SEG1)),
        ]);
        let out = h.dir.join("cap.ts");
        let url = h.cdn.url("/m/master.m3u8");
        h.service
            .start_recording_capped(&url, &out, None, cap)
            .unwrap();
        h.service.poll_once(&url).await;
        h.service.stop_recording();
        assert_eq!(std::fs::read(&out).unwrap(), expected, "상한 {cap}");
        assert!(h.cdn.requests(skipped).is_empty(), "상한 {cap}: {skipped}");
        let _ = std::fs::remove_dir_all(&h.dir);
    }
}

/// fMP4 는 첫 조각을 쓰자마자 `.mp4` 가 된다 — 앱이 강제로 꺼져 마무리하지 못해도 재생기가 연다. 뒤 조각은 같은 파일에 이어진다.
#[tokio::test]
async fn fmp4_recording_is_renamed_before_it_is_stopped() {
    let h = Harness::new().await;
    let init = b"\0\0\0\x08ftyp".as_slice();
    h.cdn.set_all(vec![
        (
            "/live/l.m3u8",
            media(&["#EXT-X-MAP:URI=\"init.mp4\"", "#EXTINF:2,", "seg_0.m4s"]),
        ),
        ("/live/init.mp4", body(init)),
        ("/live/seg_0.m4s", body(SEG0)),
    ]);
    let out = h.dir.join("rec.ts");
    let url = h.cdn.url("/live/l.m3u8");
    h.service.start_recording(&url, &out).unwrap();
    h.service.poll_once(&url).await;
    assert!(h.service.is_recording());
    let renamed = h.dir.join("rec.mp4");
    assert_eq!(h.service.output_path(), Some(renamed.clone()));
    assert!(!out.exists());
    assert_eq!(std::fs::read(&renamed).unwrap(), cat(&[init, SEG0]));
    h.service.stop_recording();
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 듣는 곳이 없는 포트의 재생목록 — 연결이 곧바로 거부된다(회선 끊김처럼 응답이 오지 않는다).
async fn unreachable_playlist() -> Url {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    Url::parse(&format!("http://127.0.0.1:{port}/live/chunklist.m3u8")).unwrap()
}

/// 회선이 끊긴 동안(서버에 닿지 않음)은 30초 상한을 넘어도 녹화를 끝내지 않고, 돌아오면 같은 파일에 이어 쓴다. 10분 넘게
/// 끊기면 까닭을 알리고 끝낸다.
#[tokio::test]
async fn offline_polls_do_not_end_the_recording_until_the_long_limit() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.ts"])),
        ("/live/seg_0.ts", body(SEG0)),
    ]);
    let output = h.dir.join("offline.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    let offline = unreachable_playlist().await;
    let asked = Arc::new(Mutex::new(0u32));
    let count = asked.clone();
    h.service
        .start_recording_with_refresher(
            &url,
            &output,
            Some(Arc::new(move || {
                *count.lock().unwrap() += 1;
                Box::pin(async { None })
            })),
        )
        .unwrap();
    for _ in 0..State::MAX_FAILED_POLLS * 2 {
        h.service.poll_once(&offline).await;
    }
    assert!(
        h.service.is_recording(),
        "회선이 끊긴 30초 만에 녹화를 끝냈다"
    );
    assert_eq!(h.service.st().failed_polls, 0);
    assert_eq!(*asked.lock().unwrap(), 4, "3·6·12·24번째 폴에만 묻는다");

    h.service.poll_once(&url).await;
    assert!(h.service.st().offline_since.is_none());
    assert_eq!(h.service.st().offline_polls, 0);

    let long_ago = Instant::now().checked_sub(MAX_OFFLINE).unwrap();
    h.service.st().offline_since = Some(long_ago);
    h.service.poll_once(&offline).await;
    assert!(!h.service.is_recording());
    assert!(h.service.failure_reason().unwrap().contains("네트워크"));
    assert_eq!(std::fs::read(&output).unwrap(), SEG0);
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 재생목록은 열리는데 조각만 거절되면(조각 토큰 만료) 두 조각을 건너뛴 뒤 재생 주소를 새로 받아 이어 간다.
#[tokio::test]
async fn lost_segments_refresh_the_playlist_url() {
    let h = Harness::new().await;
    let lines = [
        "#EXTINF:2,",
        "seg_0.ts",
        "#EXTINF:2,",
        "seg_1.ts",
        "#EXTINF:2,",
        "seg_2.ts",
    ];
    h.cdn.set_all(vec![
        ("/old/chunklist.m3u8", media(&lines)),
        ("/old/seg_0.ts", Route::Status(403)),
        ("/old/seg_1.ts", Route::Status(403)),
        ("/old/seg_2.ts", Route::Status(403)),
        ("/new/chunklist.m3u8", media(&lines)),
        ("/new/seg_0.ts", body(SEG0)),
        ("/new/seg_1.ts", body(SEG1)),
        ("/new/seg_2.ts", body(SEG2)),
    ]);
    let output = h.dir.join("lost.ts");
    let url = h.cdn.url("/old/chunklist.m3u8");
    let next = h.cdn.url("/new/chunklist.m3u8");
    h.service
        .start_recording_with_refresher(
            &url,
            &output,
            Some(Arc::new(move || {
                let next = next.clone();
                Box::pin(async move { Some(next) })
            })),
        )
        .unwrap();
    for _ in 0..MAX_BLOCKED_POLLS * 2 + 2 {
        h.service.poll_once(&url).await;
    }
    assert!(h.service.is_recording());
    assert_eq!(h.service.st().lost_segments, 0);
    h.service.stop_recording();
    assert_eq!(std::fs::read(&output).unwrap(), cat(&[SEG0, SEG1, SEG2]));
    let _ = std::fs::remove_dir_all(&h.dir);
}

/// 조각을 끝내 받지 못하면 '녹화 중'으로 남지 않고 까닭을 알리며 끝낸다. 하나라도 쓰면 처음부터 다시 센다.
#[tokio::test]
async fn recording_stops_when_segments_stay_lost() {
    let h = Harness::new().await;
    h.cdn.set_all(vec![
        ("/live/chunklist.m3u8", media(&["#EXTINF:2,", "seg_0.ts"])),
        ("/live/seg_0.ts", Route::Status(403)),
    ]);
    let output = h.dir.join("stay-lost.ts");
    let url = h.cdn.url("/live/chunklist.m3u8");
    h.service.start_recording(&url, &output).unwrap();
    h.service.st().lost_segments = State::MAX_LOST_SEGMENTS - 1;
    for _ in 0..MAX_BLOCKED_POLLS {
        assert!(h.service.is_recording());
        h.service.poll_once(&url).await;
    }
    assert!(!h.service.is_recording());
    assert!(h.service.failure_reason().unwrap().contains("조각"));
    let _ = std::fs::remove_dir_all(&h.dir);
}
