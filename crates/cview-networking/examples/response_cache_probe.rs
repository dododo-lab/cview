//! 응답 캐시·요청 경로 비용 재기(성능 측정용, 앱에는 들어가지 않는다).
//!
//! `cargo run --release -p cview-networking --example response_cache_probe`
//!
//! 가짜 전송(미리 만든 JSON 본문)으로 팔로잉 300행·인기 라이브 50건 응답을 받아, 캐시 적중·캐시 조회·새로 받기(디코드+저장)
//! 한 번의 시간과 할당 수를 잰다. 출력 형식은 perf_probe 와 같다("이름 median Xms min Yms") — perf-gate 가 그대로 읽는다.
//! 할당 수 줄("allocs …")은 게이트가 읽지 않는 참고 수치다.
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use async_trait::async_trait;
use cview_core::models::LiveInfo;
use cview_core::protocols::{AuthTokenProvider, HttpCookie};
use cview_networking::response::FollowingContent;
use cview_networking::{
    ChzzkApiClient, ChzzkEndpoint, ClientConfig, HttpRequest, HttpResponse, HttpTransport,
    PagedContent, ResponseBody, ResponseCache, TransportError,
};
use serde_json::{Value, json};

/// 할당 횟수를 세는 전역 할당자.
struct Counting;
static ALLOCS: AtomicU64 = AtomicU64::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        // SAFETY: GlobalAlloc::alloc 의 계약을 호출자가 지킨다 — 그대로 시스템 할당자에 넘긴다.
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: ptr·layout 은 이 할당자(곧 System)가 준 것이다.
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        // SAFETY: ptr·layout 은 이 할당자(곧 System)가 준 것이다.
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static GLOBAL: Counting = Counting;

/// 로그인한 것처럼 쿠키를 주는 가짜 인증(팔로잉은 로그인이 필요하다).
struct ProbeAuth;

#[async_trait]
impl AuthTokenProvider for ProbeAuth {
    async fn cookies(&self) -> Option<Vec<HttpCookie>> {
        Some(vec![
            HttpCookie::new("NID_AUT", "a"),
            HttpCookie::new("NID_SES", "s"),
        ])
    }
    async fn access_token(&self) -> Option<String> {
        None
    }
    async fn is_authenticated(&self) -> bool {
        true
    }
    async fn authentication_generation(&self) -> u64 {
        0
    }
}

/// 경로마다 미리 만든 본문을 돌려주는 가짜 전송.
struct FixtureTransport {
    following: Vec<u8>,
    top_lives: Vec<u8>,
    live_status: Vec<u8>,
}

#[async_trait]
impl HttpTransport for FixtureTransport {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let path = request.url.path();
        let body = if path.contains("followings") {
            self.following.clone()
        } else if path.ends_with("live-status") {
            self.live_status.clone()
        } else {
            self.top_lives.clone()
        };
        Ok(HttpResponse::new(200, body))
    }
}

fn envelope(content: Value) -> Vec<u8> {
    json!({"code": 200, "message": null, "content": content})
        .to_string()
        .into_bytes()
}

fn following_body(n: usize) -> Vec<u8> {
    let list: Vec<Value> = (0..n)
        .map(|i| {
            json!({
                "channel": {
                    "channelId": format!("{i:032x}"),
                    "channelName": format!("팔로잉 채널 {i}"),
                    "channelImageUrl": format!("https://nng-phinf.pstatic.net/MjAyNDA1/{i}/profile.png"),
                    "verifiedMark": i % 7 == 0,
                    "personalData": {"following": {"following": true, "notification": i % 3 == 0}}
                },
                "streamer": {"openLive": i % 4 == 0},
                "liveInfo": {
                    "liveTitle": format!("방송 제목 {i} — 오늘도 즐겁게"),
                    "concurrentUserCount": 100 + i,
                    "liveCategoryValue": "League of Legends"
                }
            })
        })
        .collect();
    envelope(json!({"totalCount": n, "followingList": list}))
}

fn top_lives_body(n: usize) -> Vec<u8> {
    let data: Vec<Value> = (0..n)
        .map(|i| {
            json!({
                "liveId": 10_000 + i,
                "liveTitle": format!("인기 방송 {i} 지금 라이브 중"),
                "status": "OPEN",
                "concurrentUserCount": 5000 - i,
                "accumulateCount": 90_000 + i,
                "categoryType": "GAME",
                "liveCategory": "League_of_Legends",
                "liveCategoryValue": "리그 오브 레전드",
                "chatChannelId": format!("N1{i:06}"),
                "liveImageUrl": format!("https://livecloud-thumb.akamaized.net/chzzk/{i}/image_{{type}}.jpg"),
                "defaultThumbnailImageUrl": null,
                "openDate": "2026-12-01 10:00:00",
                "adult": false,
                "tags": ["한국어", "게임", format!("태그{i}")],
                "channel": {
                    "channelId": format!("{i:032x}"),
                    "channelName": format!("인기 채널 {i}"),
                    "channelImageUrl": format!("https://nng-phinf.pstatic.net/{i}/p.png"),
                    "verifiedMark": i % 5 == 0
                }
            })
        })
        .collect();
    envelope(
        json!({"size": n, "page": {"next": {"concurrentUserCount": 10, "liveId": 1}}, "data": data}),
    )
}

/// live-status 응답 — 재생 JSON(변형 6개)이 실린다.
fn live_status_body() -> Vec<u8> {
    let media: Vec<Value> = (0..6)
        .map(|i| {
            json!({
                "mediaId": format!("HLS{i}"),
                "protocol": "HLS",
                "path": format!("https://livecloud.pstatic.net/chzzk/lip2_kr/cflexnmss2u0007/{i:040x}/hls_playlist.m3u8?hdnts=st=1764547200~exp=1764590400~acl=*/{i:040x}/*~hmac=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
                "encodingTrack": (0..5).map(|t| json!({"encodingTrackId": format!("{t}080p"), "videoBitRate": 8_000_000 - t * 1_000_000, "videoWidth": 1920, "videoHeight": 1080, "videoFrameRate": "60.0", "audioBitRate": 192_000})).collect::<Vec<_>>()
            })
        })
        .collect();
    let playback = json!({"meta": {"videoId": "abc", "streamSeq": 1, "liveId": 1, "paidLive": false, "cdnInfo": {"cdnType": "GCDN"}}, "media": media}).to_string();
    envelope(json!({
        "liveTitle": "라이브 상태 폴링 제목",
        "status": "OPEN",
        "concurrentUserCount": 12345,
        "accumulateCount": 99999,
        "chatChannelId": "N1abcd",
        "categoryType": "GAME",
        "liveCategory": "League_of_Legends",
        "liveCategoryValue": "리그 오브 레전드",
        "livePlaybackJson": playback,
        "adult": false,
        "tags": ["한국어", "게임"]
    }))
}

/// 동기 측정(캐시 직접 조회).
fn time<T>(name: &str, n: u32, mut f: impl FnMut() -> T) {
    let _ = f();
    let mut v = Vec::new();
    let a0 = ALLOCS.load(Ordering::Relaxed);
    for _ in 0..n {
        let s = Instant::now();
        std::hint::black_box(f());
        v.push(s.elapsed().as_secs_f64() * 1000.0);
    }
    let allocs = (ALLOCS.load(Ordering::Relaxed) - a0) / u64::from(n);
    report(name, v, allocs);
}

fn report(name: &str, mut v: Vec<f64>, allocs: u64) {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "{name:40} median {:8.3}ms  min {:8.3}ms",
        v[v.len() / 2],
        v[0]
    );
    println!("allocs {name:33} {allocs:>8}/회");
}

/// 게이트 최고 속도(초당 30)의 간격보다 조금 길게.
const GATE_SPACING: std::time::Duration = std::time::Duration::from_millis(40);

/// 비동기 요청 측정.
fn time_request<T: ResponseBody>(
    rt: &tokio::runtime::Runtime,
    client: &ChzzkApiClient,
    name: &str,
    endpoint: &ChzzkEndpoint,
    bypass_cache: bool,
    n: u32,
) {
    let once = || async {
        client
            .request_with_age::<T>(endpoint, bypass_cache, true)
            .await
            .expect("요청")
    };
    rt.block_on(once());
    let mut v = Vec::new();
    let a0 = ALLOCS.load(Ordering::Relaxed);
    for _ in 0..n {
        // 요청 게이트(초당 시작 수)가 다음 요청을 늦추지 않게 간격을 두고 잰다 — 재는 것은 디코드·저장·전달 비용이다.
        if bypass_cache {
            std::thread::sleep(GATE_SPACING);
        }
        let s = Instant::now();
        std::hint::black_box(rt.block_on(once()));
        v.push(s.elapsed().as_secs_f64() * 1000.0);
    }
    let allocs = (ALLOCS.load(Ordering::Relaxed) - a0) / u64::from(n);
    report(name, v, allocs);
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("런타임");
    let transport = Arc::new(FixtureTransport {
        following: following_body(300),
        top_lives: top_lives_body(50),
        live_status: live_status_body(),
    });
    let cache = Arc::new(ResponseCache::default());
    let mut config = ClientConfig::new(transport);
    config.cache = cache.clone();
    config.auth_provider = Some(Arc::new(ProbeAuth));
    let client = rt.block_on(async { ChzzkApiClient::new(config) });
    client.request_gate().configure(30, 12, None);

    let following = ChzzkEndpoint::Following { size: 505, page: 0 };
    let top = ChzzkEndpoint::top_lives(50);

    // 새로 받기: 캐시 읽기를 건너뛰고 받아 디코드·저장한 뒤 호출자에게 넘긴다(공유 GET 리더 경로).
    time_request::<FollowingContent>(
        &rt,
        &client,
        "request miss following(300)",
        &following,
        true,
        60,
    );
    time_request::<PagedContent<LiveInfo>>(
        &rt,
        &client,
        "request miss top_lives(50)",
        &top,
        true,
        60,
    );
    // 캐시 적중: 신선한 항목을 돌려준다.
    time_request::<FollowingContent>(
        &rt,
        &client,
        "request hit following(300)",
        &following,
        false,
        200,
    );
    time_request::<PagedContent<LiveInfo>>(
        &rt,
        &client,
        "request hit top_lives(50)",
        &top,
        false,
        200,
    );

    // live-status 폴링(늘 새로 받는다 — 메모·공유 대기에 넣는다)과 같은 채널을 30초 안에 다시 묻는 주기 폴러(메모 적중).
    let mut v = Vec::new();
    let a0 = ALLOCS.load(Ordering::Relaxed);
    let n = 60u32;
    rt.block_on(client.live_status("probe"))
        .expect("live-status");
    for _ in 0..n {
        std::thread::sleep(GATE_SPACING);
        let s = Instant::now();
        std::hint::black_box(
            rt.block_on(client.live_status("probe"))
                .expect("live-status"),
        );
        v.push(s.elapsed().as_secs_f64() * 1000.0);
    }
    report(
        "live_status poll",
        v,
        (ALLOCS.load(Ordering::Relaxed) - a0) / u64::from(n),
    );
    let mut v = Vec::new();
    let a0 = ALLOCS.load(Ordering::Relaxed);
    let window = std::time::Duration::from_secs(30);
    for _ in 0..n {
        let s = Instant::now();
        std::hint::black_box(
            rt.block_on(client.live_status_recent("probe", window))
                .expect("memo"),
        );
        v.push(s.elapsed().as_secs_f64() * 1000.0);
    }
    report(
        "live_status_recent memo hit",
        v,
        (ALLOCS.load(Ordering::Relaxed) - a0) / u64::from(n),
    );

    // 캐시 조회 자체(요청 경로 밖) — 키는 클라이언트가 쓰는 것과 같다.
    let key = rt.block_on(client.response_cache_key_for::<FollowingContent>(&following));
    time("cache lookup following(300)", 200, || {
        cache.lookup::<FollowingContent>(&key, 60.0, 600.0, None)
    });
    println!("cache stats {:?}", cache.stats());
}
