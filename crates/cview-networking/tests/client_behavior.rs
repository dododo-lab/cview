//! 클라이언트 동작 테스트 — 실제 네트워크 없이 가짜 전송으로 검증한다.
//!
//! 포팅 출처: `ClientStaleFallbackTests.swift`, `UserStatusMemoTests.swift`, `AuthenticationCacheTests.swift`,
//! `Audit0919NetworkingAPIClientTests.swift`, `LiveDetailFanoutBurstTests.swift`, `RequestPathV2Tests.swift`,
//! `EmoticonNegativeCacheTests.swift`, `FollowingRowsDecodingTests.swift`.
//! 채팅 모델 의존 부분: `ChzzkAPIClient+Content.swift`(`resolveEmoticonPacks`·`basicEmoticonPacks`·
//! `globalBasicEmoticons`), `ChatSessionBootstrap.swift`(`loadMergedEmoticons`·`prepareConnection`·
//! `resolveLiveSession`) — Swift 쪽에 대응 테스트가 없어 원본 동작을 기준으로 새로 썼다.

use std::sync::atomic::{AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use cview_core::error::ApiError;
use cview_core::models::chat::EmoticonPack;
use cview_core::protocols::{AuthTokenProvider, HttpCookie, HttpMethod};
use cview_networking::bootstrap::{self, ConnectionRequest};
use cview_networking::cache::Clock;
use cview_networking::response::AllLivesStopReason;
use cview_networking::{
    ChzzkApiClient, ChzzkEndpoint, ClientConfig, HttpRequest, HttpResponse, HttpTransport,
    RequestRoute, ResponseCache, TransportError, TraversalOptions,
};
use serde_json::{Value, json};
use std::collections::HashMap;

type Handler = dyn Fn(&HttpRequest, usize) -> Result<HttpResponse, TransportError> + Send + Sync;
type DelayFn = dyn Fn(&HttpRequest, usize) -> Duration + Send + Sync;

/// 가짜 전송 — 요청을 기록하고, 지정한 지연 뒤 핸들러의 응답을 돌려준다.
struct MockTransport {
    handler: Box<Handler>,
    delay: Duration,
    /// 요청마다 다른 지연(있으면 `delay` 대신).
    delay_fn: Option<Box<DelayFn>>,
    requests: Mutex<Vec<HttpRequest>>,
    count: AtomicUsize,
}

impl MockTransport {
    fn new(
        delay: Duration,
        handler: impl Fn(&HttpRequest, usize) -> Result<HttpResponse, TransportError>
        + Send
        + Sync
        + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            handler: Box::new(handler),
            delay,
            delay_fn: None,
            requests: Mutex::new(vec![]),
            count: AtomicUsize::new(0),
        })
    }

    /// 요청(과 순번)마다 지연을 정하는 가짜 전송.
    fn with_delays(
        delay: impl Fn(&HttpRequest, usize) -> Duration + Send + Sync + 'static,
        handler: impl Fn(&HttpRequest, usize) -> Result<HttpResponse, TransportError>
        + Send
        + Sync
        + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            handler: Box::new(handler),
            delay: Duration::ZERO,
            delay_fn: Some(Box::new(delay)),
            requests: Mutex::new(vec![]),
            count: AtomicUsize::new(0),
        })
    }

    fn sends(&self) -> usize {
        self.count.load(Ordering::SeqCst)
    }

    fn request(&self, i: usize) -> HttpRequest {
        self.requests.lock().unwrap()[i].clone()
    }
}

#[async_trait]
impl HttpTransport for MockTransport {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let n = self.count.fetch_add(1, Ordering::SeqCst);
        self.requests.lock().unwrap().push(request.clone());
        let delay = match &self.delay_fn {
            Some(f) => f(&request, n),
            None => self.delay,
        };
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        (self.handler)(&request, n)
    }
}

fn ok(content: Value) -> Result<HttpResponse, TransportError> {
    Ok(HttpResponse::new(
        200,
        json!({"code": 200, "message": null, "content": content}).to_string(),
    ))
}

fn status(code: u16) -> Result<HttpResponse, TransportError> {
    Ok(HttpResponse::new(code, "{}"))
}

#[derive(Default)]
struct MockAuth {
    cookies: Mutex<Option<Vec<HttpCookie>>>,
    token: Mutex<Option<String>>,
    generation: AtomicU64,
}

impl MockAuth {
    fn with_cookies() -> Arc<Self> {
        let a = Self::default();
        *a.cookies.lock().unwrap() = Some(vec![
            HttpCookie::new("NID_AUT", "a"),
            HttpCookie::new("NID_SES", "s"),
        ]);
        Arc::new(a)
    }
}

#[async_trait]
impl AuthTokenProvider for MockAuth {
    async fn cookies(&self) -> Option<Vec<HttpCookie>> {
        self.cookies.lock().unwrap().clone()
    }
    async fn access_token(&self) -> Option<String> {
        self.token.lock().unwrap().clone()
    }
    async fn is_authenticated(&self) -> bool {
        self.cookies.lock().unwrap().is_some()
    }
    async fn authentication_generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }
}

fn fake_clock() -> (Clock, Arc<AtomicI64>) {
    let offset = Arc::new(AtomicI64::new(0));
    let base: DateTime<Utc> = Utc::now();
    let o = offset.clone();
    (
        Arc::new(move || base + ChronoDuration::milliseconds(o.load(Ordering::SeqCst))),
        offset,
    )
}

fn client(transport: Arc<MockTransport>, auth: Option<Arc<MockAuth>>) -> ChzzkApiClient {
    let mut config = ClientConfig::new(transport);
    config.auth_provider = auth.map(|a| a as Arc<dyn AuthTokenProvider>);
    ChzzkApiClient::new(config)
}

fn client_with_clock(transport: Arc<MockTransport>, clock: Clock) -> ChzzkApiClient {
    let mut config = ClientConfig::new(transport);
    config.cache = Arc::new(ResponseCache::with_clock(100, clock));
    ChzzkApiClient::new(config)
}

fn channel_json(id: &str) -> Value {
    json!({"channelId": id, "channelName": format!("name-{id}"), "verifiedMark": false, "followerCount": 1})
}

fn live_json(id: i64, title: &str) -> Value {
    json!({"liveId": id, "liveTitle": title, "status": "OPEN", "concurrentUserCount": 10})
}

#[tokio::test]
async fn live_status_recent_shares_a_fresh_response_between_pollers() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        assert!(req.url.path().ends_with("/live-status"));
        ok(live_json(1, "방송"))
    });
    let c = client(t.clone(), None);
    let window = cview_networking::LIVE_STATUS_SHARE_AGE;
    // 패인 폴이 받은 응답을 30초 안의 다른 주기 폴은 그대로 쓴다
    c.live_status_recent("a", window).await.unwrap();
    c.live_status_recent("a", window).await.unwrap();
    assert_eq!(t.sends(), 1);
    // 채널이 다르면 따로
    c.live_status_recent("b", window).await.unwrap();
    assert_eq!(t.sends(), 2);
    // 방송 종료 확인처럼 지금 값이 필요한 호출은 늘 새로 받고, 그 응답도 나눠 쓴다
    c.live_status("a").await.unwrap();
    assert_eq!(t.sends(), 3);
    c.live_status_recent("a", window).await.unwrap();
    assert_eq!(t.sends(), 3);
    // 창이 지나면 다시 받는다
    c.live_status_recent("a", Duration::ZERO).await.unwrap();
    assert_eq!(t.sends(), 4);
}

/// 36차(core N01): live-status 메모의 나이는 벽시계로 잰다. 잠자기처럼 단조 시계는 거의 안 갔는데 벽시계가 한 시간 간 뒤
/// (macOS 의 `Instant` 는 잠자는 동안 멈춘다) 메모를 쓰면 잠든 사이 끝난 방송을 '방송 중'으로 읽는다. 시계가 뒤로 가 나이를
/// 모를 때도 새로 받는다.
#[tokio::test]
async fn live_status_recent_measures_memo_age_on_the_wall_clock() {
    let t = MockTransport::new(Duration::ZERO, |_, _| ok(live_json(1, "방송")));
    let (clock, offset) = fake_clock();
    let c = client_with_clock(t.clone(), clock);
    let window = cview_networking::LIVE_STATUS_SHARE_AGE;
    c.live_status_recent("a", window).await.unwrap();
    c.live_status_recent("a", window).await.unwrap();
    assert_eq!(t.sends(), 1, "창 안이면 나눠 쓴다");
    // 잠자기 — 벽시계만 한 시간 간다.
    offset.fetch_add(3_600_000, Ordering::SeqCst);
    c.live_status_recent("a", window).await.unwrap();
    assert_eq!(t.sends(), 2, "잠들기 전 응답을 깨어난 뒤에도 썼다");
    // 시계가 뒤로 갔다(받은 시각이 지금보다 뒤) — 나이를 모르니 새로 받는다.
    offset.fetch_sub(7_200_000, Ordering::SeqCst);
    c.live_status_recent("a", window).await.unwrap();
    assert_eq!(t.sends(), 3, "시계가 뒤로 간 뒤 메모를 그대로 썼다");
}

async fn wait_until(mut cond: impl FnMut() -> bool) {
    for _ in 0..10_000 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    panic!("condition not met");
}

#[tokio::test]
async fn fresh_cache_hit_avoids_second_send_and_headers() {
    let t = MockTransport::new(Duration::ZERO, |_, _| ok(channel_json("c1")));
    let c = client(t.clone(), None);
    let a = c.channel_info("c1").await.unwrap();
    let b = c.channel_info("c1").await.unwrap();
    assert_eq!(a, b);
    assert_eq!(t.sends(), 1);
    let req = t.request(0);
    assert_eq!(
        req.url.as_str(),
        "https://api.chzzk.naver.com/service/v1/channels/c1"
    );
    assert_eq!(req.header("Referer"), Some("https://chzzk.naver.com"));
    assert_eq!(req.header("Origin"), Some("https://chzzk.naver.com"));
    assert!(req.header("Cookie").is_none());
    // bypass 는 읽기만 우회한다.
    c.request_bypass::<cview_core::models::ChannelInfo>(
        &ChzzkEndpoint::ChannelInfo {
            channel_id: "c1".into(),
        },
        true,
    )
    .await
    .unwrap();
    assert_eq!(t.sends(), 2);
}

#[tokio::test]
async fn query_encoding_and_paths() {
    let t = MockTransport::new(Duration::ZERO, |_, _| ok(json!({"size": 0, "data": []})));
    let c = client(t.clone(), None);
    c.search_channels("발로 란트&x", 0, 20).await.unwrap();
    assert_eq!(
        t.request(0).url.as_str(),
        "https://api.chzzk.naver.com/service/v1/search/channels?keyword=%EB%B0%9C%EB%A1%9C%20%EB%9E%80%ED%8A%B8%26x&offset=0&size=20"
    );
}

#[tokio::test(start_paused = true)]
async fn concurrent_gets_share_one_flight() {
    let t = MockTransport::new(Duration::from_millis(200), |_, _| ok(live_json(1, "t")));
    let c = client(t.clone(), None);
    let mut handles = Vec::new();
    for _ in 0..5 {
        let c = c.clone();
        handles.push(tokio::spawn(
            async move { c.live_detail("ch", false).await },
        ));
    }
    for h in handles {
        assert_eq!(h.await.unwrap().unwrap().live_title, "t");
    }
    assert_eq!(t.sends(), 1);
    wait_until(|| c.running_leader_count() == 0).await;
    assert_eq!(c.get_wait_count(), 0);
}

#[tokio::test]
async fn state_changing_methods_are_never_cached() {
    let t = MockTransport::new(Duration::ZERO, |_, _| ok(json!({"ok": true})));
    let auth = MockAuth::with_cookies();
    let c = client(t.clone(), Some(auth));
    let follow = ChzzkEndpoint::Follow {
        channel_id: "c".into(),
    };
    let unfollow = ChzzkEndpoint::Unfollow {
        channel_id: "c".into(),
    };
    c.request::<Value>(&follow).await.unwrap();
    c.request::<Value>(&unfollow).await.unwrap();
    c.request::<Value>(&follow).await.unwrap();
    assert_eq!(t.sends(), 3);
    assert_eq!(t.request(0).method, HttpMethod::Post);
    assert_eq!(t.request(1).method, HttpMethod::Delete);
    assert_eq!(c.cache_stats().entries, 0);
}

#[tokio::test]
async fn soft_auth_401_retries_once_without_cookies() {
    let t = MockTransport::new(Duration::ZERO, |_, n| {
        if n == 0 {
            status(401)
        } else {
            ok(channel_json("c"))
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let mut expired = c.subscribe_session_expired();
    c.channel_info("c").await.unwrap();
    assert_eq!(t.sends(), 2);
    assert_eq!(t.request(0).header("Cookie"), Some("NID_AUT=a; NID_SES=s"));
    assert!(t.request(1).header("Cookie").is_none(), "재시도는 비인증");
    assert!(
        expired.try_recv().is_err(),
        "soft-auth 401 은 세션 만료 알림을 보내지 않는다"
    );
    // 쿠키 없이 받은 답은 로그인 키로 캐시하지 않는다 — 다음 요청은 다시 쿠키로 받는다.
    c.channel_info("c").await.unwrap();
    assert_eq!(t.sends(), 3, "비로그인 응답이 로그인 캐시에 남았다");
    assert_eq!(t.request(2).header("Cookie"), Some("NID_AUT=a; NID_SES=s"));
    // 쿠키로 받은 답은 평소처럼 캐시한다.
    c.channel_info("c").await.unwrap();
    assert_eq!(t.sends(), 3);
}

#[tokio::test]
async fn auth_required_paths() {
    // 자격 증명이 없으면 보내지 않는다.
    let t = MockTransport::new(Duration::ZERO, |_, _| ok(json!({})));
    let c = client(t.clone(), None);
    assert_eq!(
        c.request::<Value>(&ChzzkEndpoint::UserStatus).await,
        Err(ApiError::Unauthorized)
    );
    assert_eq!(t.sends(), 0);

    // 토큰만 있으면 Bearer.
    let auth = Arc::new(MockAuth::default());
    *auth.token.lock().unwrap() = Some("tok".into());
    let t = MockTransport::new(Duration::ZERO, |_, _| ok(json!({})));
    let c = client(t.clone(), Some(auth));
    c.request::<Value>(&ChzzkEndpoint::UserStatus)
        .await
        .unwrap();
    assert_eq!(t.request(0).header("Authorization"), Some("Bearer tok"));

    // requiresAuth 401 → unauthorized + 세션 만료 알림, 재시도 없음.
    let t = MockTransport::new(Duration::ZERO, |_, _| status(401));
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let mut expired = c.subscribe_session_expired();
    assert_eq!(
        c.request::<Value>(&ChzzkEndpoint::UserStatus).await,
        Err(ApiError::Unauthorized)
    );
    assert_eq!(t.sends(), 1);
    assert!(expired.try_recv().is_ok());
}

/// 팔로우(원시 요청)가 로그인 정보로 401 을 받으면 세션 만료를 알린다 — 화면이 로그인한 채 남지 않게.
#[tokio::test]
async fn follow_401_reports_the_expired_session() {
    let t = MockTransport::new(Duration::ZERO, |_, _| status(401));
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let mut expired = c.subscribe_session_expired();
    assert_eq!(c.follow("c").await, Err(ApiError::Unauthorized));
    assert!(
        expired.try_recv().is_ok(),
        "팔로우 401 에 세션 만료 알림이 없다"
    );
}

#[tokio::test(start_paused = true)]
async fn rate_limit_uses_separate_budget_and_is_terminal() {
    let t = MockTransport::new(Duration::ZERO, |_, n| {
        if n == 0 {
            Ok(HttpResponse::new(429, "{}").with_header("Retry-After", "2"))
        } else {
            ok(channel_json("c"))
        }
    });
    let c = client(t.clone(), None);
    c.channel_info("c").await.unwrap();
    assert_eq!(t.sends(), 2);

    let t = MockTransport::new(Duration::ZERO, |_, _| {
        Ok(HttpResponse::new(429, "{}").with_header("Retry-After", "7"))
    });
    let c = client(t.clone(), None);
    assert_eq!(
        c.channel_info("c").await,
        Err(ApiError::RateLimited { retry_after: 7.0 })
    );
    assert_eq!(
        t.sends(),
        3,
        "429 전용 예산(2회) 뒤 끝낸다 — normal 예산으로 또 때리지 않는다"
    );
}

/// 서버가 하루 뒤(`Retry-After: 86400`)를 줘도 호출자에게는 10분까지만 알린다 — 그 값으로 다시보기 동기화가
/// 하루 내내 멈추고 안내 문구가 "86400초 뒤" 가 됐다.
#[tokio::test(start_paused = true)]
async fn terminal_rate_limit_reports_a_bounded_retry_after() {
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        Ok(HttpResponse::new(429, "{}").with_header("Retry-After", "86400"))
    });
    let c = client(t.clone(), None);
    assert_eq!(
        c.channel_info("c").await,
        Err(ApiError::RateLimited {
            retry_after: cview_networking::constants::api_defaults::MAX_RATE_LIMIT_REPORT_SECS
        })
    );
}

#[tokio::test(start_paused = true)]
async fn server_errors_retry_and_client_errors_do_not() {
    let t = MockTransport::new(Duration::ZERO, |_, n| {
        if n < 2 {
            status(503)
        } else {
            ok(channel_json("c"))
        }
    });
    let c = client(t.clone(), None);
    c.channel_info("c").await.unwrap();
    assert_eq!(t.sends(), 3);

    let t = MockTransport::new(Duration::ZERO, |_, _| status(404));
    let c = client(t.clone(), None);
    assert_eq!(c.channel_info("c").await, Err(ApiError::http(404)));
    assert_eq!(t.sends(), 1);

    let t = MockTransport::new(Duration::ZERO, |_, _| {
        Err(TransportError::TimedOut("t".into()))
    });
    let c = client(t.clone(), None);
    assert_eq!(
        c.channel_info("c").await,
        Err(ApiError::NetworkError("Request timed out".into()))
    );
    assert_eq!(t.sends(), 3);

    let t = MockTransport::new(Duration::ZERO, |_, _| {
        Ok(HttpResponse::new(200, "not json"))
    });
    let c = client(t.clone(), None);
    assert!(matches!(
        c.channel_info("c").await,
        Err(ApiError::DecodingFailed(_))
    ));
    assert_eq!(t.sends(), 1);

    let t = MockTransport::new(Duration::ZERO, |_, _| ok(Value::Null));
    let c = client(t.clone(), None);
    assert_eq!(c.channel_info("c").await, Err(ApiError::EmptyContent));
}

/// POST(팔로우)는 시간 초과·연결 끊김·5xx 에 다시 보내지 않고, 오프라인은 GET 도 곧바로 끝낸다.
#[tokio::test(start_paused = true)]
async fn post_and_offline_failures_are_not_retried() {
    let follow = ChzzkEndpoint::Follow {
        channel_id: "c".into(),
    };
    let failures: [fn() -> Result<HttpResponse, TransportError>; 3] = [
        || Err(TransportError::TimedOut("t".into())),
        || Err(TransportError::ConnectionLost("l".into())),
        || status(503),
    ];
    for fail in failures {
        let t = MockTransport::new(Duration::ZERO, move |_, _| fail());
        let c = client(t.clone(), Some(MockAuth::with_cookies()));
        assert!(c.request::<Value>(&follow).await.is_err());
        assert_eq!(t.sends(), 1, "POST 를 다시 보냈다");
    }

    let t = MockTransport::new(Duration::ZERO, |_, _| Err(TransportError::NotConnected));
    let c = client(t.clone(), None);
    assert_eq!(
        c.channel_info("c").await,
        Err(ApiError::NetworkError("No internet connection".into()))
    );
    assert_eq!(t.sends(), 1, "오프라인인데 다시 보냈다");
}

#[test]
fn stale_fallback_error_table() {
    assert!(ChzzkApiClient::allows_stale_on_error(
        &ApiError::NetworkError("x".into())
    ));
    assert!(!ChzzkApiClient::allows_stale_on_error(
        &ApiError::NetworkError("API fixture miss".into())
    ));
    assert!(ChzzkApiClient::allows_stale_on_error(
        &ApiError::RateLimited { retry_after: 1.0 }
    ));
    assert!(ChzzkApiClient::allows_stale_on_error(&ApiError::http(503)));
    assert!(!ChzzkApiClient::allows_stale_on_error(&ApiError::http(404)));
    assert!(!ChzzkApiClient::allows_stale_on_error(
        &ApiError::Unauthorized
    ));
    assert!(!ChzzkApiClient::allows_stale_on_error(
        &ApiError::DecodingFailed("x".into())
    ));
    assert!(!ChzzkApiClient::allows_stale_on_error(&ApiError::Cancelled));
    let top = ChzzkEndpoint::top_lives(10);
    assert_eq!(ChzzkApiClient::stale_window(&top, 60.0), 600.0);
    assert_eq!(
        ChzzkApiClient::stale_window(
            &ChzzkEndpoint::LiveDetail {
                channel_id: "c".into()
            },
            60.0
        ),
        60.0
    );
}

#[tokio::test]
async fn stale_while_revalidate_returns_old_value_and_refreshes() {
    let (clock, offset) = fake_clock();
    let t = MockTransport::new(Duration::ZERO, |_, n| {
        ok(json!({"size": 1, "data": [live_json(1, &format!("v{n}"))], "page": null}))
    });
    let c = client_with_clock(t.clone(), clock);
    let first = c.top_lives_with_age(10, None, None, false).await.unwrap();
    assert!(!first.is_stale);
    offset.fetch_add(61_000, Ordering::SeqCst);
    let second = c.top_lives_with_age(10, None, None, false).await.unwrap();
    assert!(second.is_stale);
    assert_eq!(second.value.data[0].live_title, "v0");
    assert_eq!(second.fetched_at, first.fetched_at);
    wait_until(|| t.sends() == 2 && c.stale_revalidation_snapshot().running == 0).await;
    assert_eq!(c.stale_revalidation_snapshot().started, 1);
    let third = c.top_lives_with_age(10, None, None, false).await.unwrap();
    assert!(!third.is_stale);
    assert_eq!(third.value.data[0].live_title, "v1");

    // stale 창(600초)을 넘으면 miss → 네트워크.
    offset.fetch_add(700_000, Ordering::SeqCst);
    c.top_lives(10, None, None, false).await.unwrap();
    assert_eq!(t.sends(), 3);
}

#[tokio::test]
async fn failed_revalidation_keeps_previous_value() {
    let (clock, offset) = fake_clock();
    let t = MockTransport::new(Duration::ZERO, |_, n| {
        if n == 0 {
            ok(json!({"size": 1, "data": [live_json(1, "old")], "page": null}))
        } else {
            status(404)
        }
    });
    let c = client_with_clock(t.clone(), clock);
    c.top_lives(10, None, None, false).await.unwrap();
    offset.fetch_add(61_000, Ordering::SeqCst);
    assert_eq!(
        c.top_lives(10, None, None, false).await.unwrap().data[0].live_title,
        "old"
    );
    wait_until(|| t.sends() == 2 && c.stale_revalidation_snapshot().running == 0).await;
    assert_eq!(
        c.top_lives(10, None, None, false).await.unwrap().data[0].live_title,
        "old"
    );
}

#[tokio::test(start_paused = true)]
async fn account_switch_discards_in_flight_result() {
    let auth = MockAuth::with_cookies();
    let t = MockTransport::new(Duration::from_millis(100), |_, _| ok(channel_json("c")));
    let c = client(t.clone(), Some(auth.clone()));
    let c2 = c.clone();
    let h = tokio::spawn(async move { c2.channel_info("c").await });
    wait_until(|| t.sends() == 1).await;
    auth.generation.fetch_add(1, Ordering::SeqCst);
    assert_eq!(h.await.unwrap(), Err(ApiError::Cancelled));
    // 새 세대에서는 이전 계정의 캐시 키에 닿지 않는다.
    c.channel_info("c").await.unwrap();
    assert_eq!(t.sends(), 2);
}

#[tokio::test]
async fn invalidation_changes_cache_namespace() {
    let t = MockTransport::new(Duration::ZERO, |_, _| ok(channel_json("c")));
    let c = client(t.clone(), None);
    let ep = ChzzkEndpoint::ChannelInfo {
        channel_id: "c".into(),
    };
    let before = c
        .response_cache_key_for::<cview_core::models::ChannelInfo>(&ep)
        .await;
    assert!(before.starts_with("0:0:GET:"));
    assert!(before.ends_with(":/service/v1/channels/c?"));
    c.channel_info("c").await.unwrap();
    c.invalidate_authentication_cache().await;
    assert_ne!(
        c.response_cache_key_for::<cview_core::models::ChannelInfo>(&ep)
            .await,
        before
    );
    c.channel_info("c").await.unwrap();
    assert_eq!(t.sends(), 2);
}

#[tokio::test(start_paused = true)]
async fn sole_caller_leaving_stops_retries() {
    let t = MockTransport::new(Duration::ZERO, |_, _| status(503));
    let c = client(t.clone(), None);
    let c2 = c.clone();
    let h = tokio::spawn(async move { c2.channel_info("c").await });
    wait_until(|| t.sends() == 1).await;
    h.abort();
    let _ = h.await;
    wait_until(|| c.running_leader_count() == 0).await;
    tokio::time::sleep(Duration::from_secs(30)).await;
    assert_eq!(t.sends(), 1, "기다리는 호출자가 없으면 공유 작업을 멈춘다");
    assert_eq!(c.get_wait_count(), 0);
}

#[tokio::test(start_paused = true)]
async fn user_status_memo_and_single_flight() {
    let auth = MockAuth::with_cookies();
    let t = MockTransport::new(Duration::from_millis(50), |_, _| {
        ok(json!({"userIdHash": "hash", "nickname": "nick", "loggedIn": true}))
    });
    let c = client(t.clone(), Some(auth.clone()));
    let mut handles = Vec::new();
    for _ in 0..9 {
        let c = c.clone();
        handles.push(tokio::spawn(async move { c.user_status().await }));
    }
    for h in handles {
        assert_eq!(
            h.await.unwrap().unwrap().user_id_hash.as_deref(),
            Some("hash")
        );
    }
    assert_eq!(t.sends(), 1);
    assert!(c.has_user_status_memo());
    c.user_status().await.unwrap();
    assert_eq!(t.sends(), 1);
    assert_eq!(
        t.request(0).url.as_str(),
        "https://comm-api.game.naver.com/nng_main/v1/user/getUserStatus"
    );

    auth.generation.fetch_add(1, Ordering::SeqCst);
    c.user_status().await.unwrap();
    assert_eq!(t.sends(), 2);
    wait_until(|| c.user_status_loads_running() == 0).await;
}

#[tokio::test(start_paused = true)]
async fn user_status_first_caller_cancel_does_not_break_others() {
    let t = MockTransport::new(Duration::from_millis(100), |_, _| {
        ok(json!({"userIdHash": "h"}))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let c1 = c.clone();
    let first = tokio::spawn(async move { c1.user_status().await });
    wait_until(|| t.sends() == 1).await;
    let c2 = c.clone();
    let second = tokio::spawn(async move { c2.user_status().await });
    wait_until(|| c.user_status_waiter_count() == 2).await;
    first.abort();
    assert_eq!(
        second.await.unwrap().unwrap().user_id_hash.as_deref(),
        Some("h")
    );
    assert_eq!(t.sends(), 1);
}

#[tokio::test]
async fn user_status_without_hash_is_not_memoized_and_failures_are_not() {
    let t = MockTransport::new(Duration::ZERO, |_, n| {
        if n == 0 {
            status(500)
        } else {
            ok(json!({"loggedIn": false}))
        }
    });
    let c = client(t.clone(), None);
    assert_eq!(c.user_status().await, Err(ApiError::http(500)));
    assert!(c.user_status().await.unwrap().user_id_hash.is_none());
    assert!(!c.has_user_status_memo());
    c.user_status().await.unwrap();
    assert_eq!(t.sends(), 3);
}

#[tokio::test(start_paused = true)]
async fn invalidation_cancels_user_status_waiters() {
    let t = MockTransport::new(Duration::from_millis(100), |_, _| {
        ok(json!({"userIdHash": "h"}))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let c1 = c.clone();
    let waiter = tokio::spawn(async move { c1.user_status().await });
    wait_until(|| t.sends() == 1).await;
    c.invalidate_authentication_cache().await;
    assert_eq!(waiter.await.unwrap(), Err(ApiError::Cancelled));
    wait_until(|| c.user_status_loads_running() == 0).await;
    assert!(!c.has_user_status_memo());
}

#[tokio::test]
async fn chat_access_token_uses_game_api() {
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        ok(json!({"accessToken": "a", "extraToken": "e"}))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let token = c.chat_access_token("chat1").await.unwrap();
    assert_eq!(token.access_token, "a");
    assert_eq!(token.extra_token.as_deref(), Some("e"));
    let req = t.request(0);
    assert_eq!(
        req.url.as_str(),
        "https://comm-api.game.naver.com/nng_main/v1/chats/access-token?channelId=chat1&chatType=STREAMING"
    );
    assert_eq!(req.header("Referer"), Some("https://chzzk.naver.com/"));
    assert!(req.header("Cookie").is_some());
}

/// 채팅 토큰 — 5xx 는 다시 묻고, 쿠키로 401 이면 쿠키 없이 한 번 더(읽기 전용 토큰) 받는다.
#[tokio::test(start_paused = true)]
async fn chat_access_token_retries_5xx_and_falls_back_without_cookies() {
    let t = MockTransport::new(Duration::ZERO, |_, n| match n {
        0 => status(502),
        1 => status(401),
        _ => ok(json!({"accessToken": "r"})),
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let token = c.chat_access_token("chat1").await.unwrap();
    assert_eq!(token.access_token, "r");
    assert_eq!(t.sends(), 3);
    assert!(t.request(1).header("Cookie").is_some());
    assert!(
        t.request(2).header("Cookie").is_none(),
        "401 뒤에는 쿠키 없이"
    );
}

#[tokio::test]
async fn emoticon_negative_cache_per_generation() {
    let auth = MockAuth::with_cookies();
    let t = MockTransport::new(Duration::ZERO, |_, _| status(404));
    let c = client(t.clone(), Some(auth.clone()));
    assert_eq!(c.emoticon_deploy("c").await, Err(ApiError::http(404)));
    assert_eq!(c.emoticon_deploy("c").await, Err(ApiError::http(404)));
    assert_eq!(t.sends(), 1, "404 뒤에는 같은 채널을 건너뛴다");
    assert!(
        !c.emoticon_family_unsupported(cview_networking::emoticon_family::EMOTICON_DEPLOY)
            .await,
        "채널 하나의 404 가 모든 채널의 이모티콘을 껐다"
    );
    assert_eq!(c.emoticon_deploy("d").await, Err(ApiError::http(404)));
    assert_eq!(t.sends(), 2, "다른 채널은 따로 묻는다");
    assert!(
        !c.emoticon_family_unsupported(cview_networking::emoticon_family::EMOTICON_DEPLOY)
            .await
    );
    assert_eq!(c.emoticon_deploy("e").await, Err(ApiError::http(404)));
    assert!(
        c.emoticon_family_unsupported(cview_networking::emoticon_family::EMOTICON_DEPLOY)
            .await,
        "서로 다른 채널 3곳이 404 면 family 를 끈다"
    );
    assert_eq!(c.emoticon_deploy("f").await, Err(ApiError::http(404)));
    assert_eq!(t.sends(), 3, "family 가 꺼지면 새 채널도 건너뛴다");
    assert!(
        !c.emoticon_family_unsupported(cview_networking::emoticon_family::USER_EMOTICONS)
            .await
    );
    auth.generation.fetch_add(1, Ordering::SeqCst);
    assert!(
        !c.emoticon_family_unsupported(cview_networking::emoticon_family::EMOTICON_DEPLOY)
            .await
    );
    let _ = c.emoticon_deploy("c").await;
    assert_eq!(t.sends(), 4);
}

fn following_item(id: &str, live: bool) -> Value {
    json!({
        "channel": {"channelId": id, "channelName": format!("n-{id}")},
        "streamer": {"openLive": live},
        "liveInfo": {"liveTitle": format!("list-{id}"), "concurrentUserCount": 3}
    })
}

#[tokio::test]
async fn following_rows_paginate_by_total_count_and_dedup() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        let page = req
            .url
            .query_pairs()
            .find(|(k, _)| k == "page")
            .map(|(_, v)| v.to_string())
            .unwrap();
        match page.as_str() {
            "0" => ok(json!({"totalCount": 3, "followingList": [following_item("a", true)]})),
            "1" => ok(
                json!({"totalCount": 3, "followingList": [following_item("a", true), following_item("b", false)]}),
            ),
            "2" => ok(json!({"totalCount": 3, "followingList": [following_item("c", true)]})),
            _ => ok(json!({"followingList": []})),
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let page = c
        .fetch_following_rows_with_page_size(false, 2)
        .await
        .unwrap();
    let ids: Vec<_> = page.rows.iter().map(|r| r.channel_id.as_str()).collect();
    assert_eq!(ids, vec!["a", "b", "c"]);
    assert_eq!(page.total_count, Some(3));
    assert!(page.carries_live_info);
    assert_eq!(
        t.sends(),
        3,
        "totalCount 에 닿으면 멈춘다(받은 개수가 size 보다 작아도 계속)"
    );
}

#[tokio::test(start_paused = true)]
async fn following_channels_keep_api_order_with_details() {
    let t = MockTransport::new(Duration::from_millis(10), |req, _| {
        let path = req.url.path().to_string();
        if path.ends_with("/followings") {
            ok(json!({"totalCount": 4, "followingList": [
                following_item("a", true), following_item("off", false),
                following_item("b", true), following_item("c", true)
            ]}))
        } else if path.contains("/channels/b/") {
            status(404)
        } else if path.contains("/channels/c/") {
            ok(json!({"liveId": 3, "liveTitle": "ended", "status": "CLOSE"}))
        } else {
            ok(live_json(1, "detail-a"))
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let items = c.fetch_following_channels(false, 2).await.unwrap();
    let summary: Vec<_> = items
        .iter()
        .map(|i| (i.channel_id.as_str(), i.live_title.as_str(), i.is_live))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("a", "detail-a", true),
            ("b", "list-b", true),
            ("c", "ended", false),
            ("off", "", false)
        ]
    );
}

#[tokio::test]
async fn live_catalog_traversal_requests_latest_and_verifies() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        let has_cursor = req.url.query_pairs().any(|(k, _)| k == "liveId");
        if has_cursor {
            ok(json!({"size": 1, "data": [live_json(1, "b")], "page": {"next": null}}))
        } else {
            ok(
                json!({"size": 2, "data": [live_json(3, "a"), live_json(2, "a2")],
                      "page": {"next": {"concurrentUserCount": 5, "liveId": 2}}}),
            )
        }
    });
    let c = client(t.clone(), None);
    let r = c
        .live_catalog_traversal(
            TraversalOptions {
                batch_size: 100,
                ..Default::default()
            },
            || async { false },
            |_| {},
        )
        .await;
    assert_eq!(r.stop_reason, AllLivesStopReason::ReachedEnd);
    assert_eq!(r.exact_live_count(), Some(3));
    assert_eq!(t.request(0).url.query(), Some("size=50&sortType=LATEST"));
    assert_eq!(
        t.request(1).url.query(),
        Some("size=50&sortType=LATEST&concurrentUserCount=5&liveId=2")
    );
    assert_eq!(c.cache_stats().entries, 0, "전수 수집은 캐시에 넣지 않는다");
}

#[tokio::test]
async fn retry_count_and_network_settings_apply() {
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        Err(TransportError::Other("boom".into()))
    });
    let c = client(t.clone(), None);
    c.update_retry_count(1);
    assert!(c.channel_info("c").await.is_err());
    assert_eq!(t.sends(), 1);
    let settings = cview_core::models::settings::NetworkSettings::default();
    c.update_network_settings(&settings);
    let snap = c.request_gate().snapshot();
    assert_eq!(snap.starts_per_second, settings.effective_api_rate_limit());
    assert_eq!(snap.concurrent_limit, settings.effective_api_concurrency());
}

// MARK: - 채팅 모델 의존 API (이모티콘 · 채팅 부트스트랩 · 후원)

fn pack_json(id: &str, emoticons: &[&str]) -> Value {
    json!({
        "emoticonPackId": id,
        "emoticonPackName": format!("pack-{id}"),
        "emoticons": emoticons.iter().map(|e| json!({"emoticonId": e, "imageUrl": format!("https://img.test/{e}.png")})).collect::<Vec<_>>()
    })
}

fn path_of(req: &HttpRequest) -> String {
    req.url.path().to_string()
}

#[tokio::test]
async fn resolve_emoticon_packs_backfills_empty_packs_in_parallel() {
    let t = MockTransport::new(Duration::ZERO, |req, _| match path_of(req).as_str() {
        "/service/v1/emoticon-packs/empty" => ok(pack_json("empty", &["e2"])),
        "/service/v1/emoticon-packs/broken" => status(403),
        "/service/v1/emoticon-packs/still-empty" => ok(pack_json("still-empty", &[])),
        other => panic!("unexpected {other}"),
    });
    let c = client(t.clone(), None);
    let packs: Vec<EmoticonPack> = serde_json::from_value(json!([
        pack_json("full", &["e1"]),
        {"emoticonPackId": "empty", "emoticonPackName": "x"},
        {"emoticonPackId": "broken", "emoticonPackName": "x", "emoticons": []},
        {"emoticonPackId": "still-empty", "emoticonPackName": "x"}
    ]))
    .unwrap();
    let (map, resolved) = c.resolve_emoticon_packs(&packs).await;
    let ids: Vec<_> = resolved.iter().map(|p| p.id().to_string()).collect();
    assert_eq!(ids, ["full", "empty"]);
    assert_eq!(map.len(), 2);
    assert_eq!(map["e1"], "https://img.test/e1.png");
    assert_eq!(map["e2"], "https://img.test/e2.png");
    assert_eq!(t.sends(), 3, "채워진 팩은 상세를 다시 부르지 않는다");

    let (map, resolved) = c.resolve_emoticon_packs(&[]).await;
    assert!(map.is_empty() && resolved.is_empty());
}

#[tokio::test]
async fn basic_emoticon_packs_falls_back_to_user_emoticons() {
    let t = MockTransport::new(Duration::ZERO, |req, _| match path_of(req).as_str() {
        "/service/v1/channels/c1/emoji-packs" => ok(json!({
            "emoticonPacks": [pack_json("basic", &["b"])],
            "subscriptionEmoticonPacks": [pack_json("sub", &["s"])]
        })),
        "/service/v1/channels/c2/emoji-packs" => ok(json!({"emoticonPacks": []})),
        "/service/v2/emoticons" => ok(json!({"emoticonPacks": [pack_json("user", &["u"])]})),
        other => panic!("unexpected {other}"),
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let ids = |v: Vec<EmoticonPack>| v.iter().map(|p| p.id().to_string()).collect::<Vec<_>>();
    assert_eq!(ids(c.basic_emoticon_packs("c1").await), ["basic", "sub"]);
    assert_eq!(ids(c.basic_emoticon_packs("c2").await), ["user"]);
}

#[tokio::test]
async fn basic_emoticon_packs_reads_new_emoji_packs_shape() {
    // 2026 치지직 개편 응답 — emoji* 필드, 치트키 팩, 구독 팩의 티어별 이모티콘과 잠금.
    let t = MockTransport::new(Duration::ZERO, |req, _| match path_of(req).as_str() {
        "/service/v1/channels/c1/emoji-packs" => ok(json!({
            "emojiPacks": [{"emojiPackId": "dp_1", "emojiPackName": "CHZZK", "emojiPackLocked": false,
                "emojis": [{"emojiId": "d_1", "imageUrl": "https://img.test/d_1.png"}]}],
            "cheatKeyEmojiPacks": [],
            "subscriptionEmojiPacks": [
                {"emojiPackId": "sub_open", "emojiPackName": "구독", "emojiPackLocked": false, "emojiTier2Locked": true,
                 "emojis": [], "tier1Emojis": [{"emojiId": "s_1", "imageUrl": "https://img.test/s_1.png"}],
                 "tier2Emojis": [{"emojiId": "s_2", "imageUrl": "https://img.test/s_2.png"}]},
                {"emojiPackId": "sub_locked", "emojiPackName": "잠김", "emojiPackLocked": true,
                 "tier1Emojis": [{"emojiId": "l_1", "imageUrl": "https://img.test/l_1.png"}]}
            ]
        })),
        other => panic!("unexpected {other}"),
    });
    let c = client(t.clone(), None);
    let packs = c.basic_emoticon_packs("c1").await;
    let ids: Vec<_> = packs.iter().map(|p| p.id().to_string()).collect();
    assert_eq!(ids, ["dp_1", "sub_open"], "잠긴 구독 팩은 뺀다");
    let (map, _) = c.resolve_emoticon_packs(&packs).await;
    assert_eq!(map["d_1"], "https://img.test/d_1.png");
    assert_eq!(map["s_1"], "https://img.test/s_1.png");
    assert!(!map.contains_key("s_2"), "잠긴 2티어는 쓸 수 없다");
    assert!(!map.contains_key("l_1"));
    let json = serde_json::to_value(&packs[0]).unwrap();
    assert_eq!(
        json["emoticonPackId"], "dp_1",
        "화면에는 예전 필드 이름으로 보낸다"
    );
    assert_eq!(json["emoticons"][0]["emoticonId"], "d_1");
}

#[tokio::test]
async fn global_basic_emoticons_is_empty_on_404_and_skips_afterwards() {
    let t = MockTransport::new(Duration::ZERO, |_, _| status(404));
    let c = client(t.clone(), None);
    assert!(c.global_basic_emoticons().await.is_empty());
    assert!(c.global_basic_emoticons().await.is_empty());
    assert_eq!(t.sends(), 1);
    assert!(
        c.emoticon_family_unsupported(cview_networking::emoticon_family::BASIC_EMOTICONS)
            .await
    );
}

#[tokio::test]
async fn load_merged_emoticons_prefers_channel_values_and_keeps_cache_order() {
    let t = MockTransport::new(Duration::ZERO, |req, _| match path_of(req).as_str() {
        "/service/v1/channels/c/emoji-packs" => ok(json!({
            "emoticonPacks": [pack_json("cached", &["x"]), pack_json("chan", &["shared", "y"])]
        })),
        other => panic!("unexpected {other}"),
    });
    let c = client(t, None);
    let cached_packs: Vec<EmoticonPack> =
        serde_json::from_value(json!([pack_json("cached", &["x"])])).unwrap();
    let cached_map: HashMap<String, String> = [
        ("shared".to_string(), "old".to_string()),
        ("g".to_string(), "global".to_string()),
    ]
    .into();
    let bundle = bootstrap::load_merged_emoticons(&c, "c", &cached_map, &cached_packs).await;
    let ids: Vec<_> = bundle.packs.iter().map(|p| p.id().to_string()).collect();
    assert_eq!(ids, ["cached", "chan"], "캐시 팩 뒤에 캐시에 없는 채널 팩");
    assert_eq!(
        bundle.map["shared"], "https://img.test/shared.png",
        "채널 값이 이긴다"
    );
    assert_eq!(bundle.map["g"], "global");
    assert_eq!(bundle.map["x"], "https://img.test/x.png");
}

#[tokio::test]
async fn prepare_connection_loads_token_uid_and_emoticons() {
    let t = MockTransport::new(Duration::ZERO, |req, _| match path_of(req).as_str() {
        "/nng_main/v1/chats/access-token" => ok(json!({"accessToken": "tok", "extraToken": "ex"})),
        "/nng_main/v1/user/getUserStatus" => ok(
            json!({"hasProfile": true, "userIdHash": "hash", "nickname": "닉", "loggedIn": true}),
        ),
        "/service/v1/channels/s/emoji-packs" => {
            ok(json!({"emoticonPacks": [pack_json("p", &["e"])]}))
        }
        other => panic!("unexpected {other}"),
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let req = ConnectionRequest {
        stream_channel_id: "s".into(),
        chat_channel_id: "chat".into(),
        channel_name: "채널".into(),
        is_logged_in: true,
        fallback_uid: Some("fallback".into()),
        ..Default::default()
    };
    let prep = bootstrap::prepare_connection(&c, &req).await.unwrap();
    assert_eq!(prep.plan.access_token, "tok");
    assert_eq!(prep.plan.extra_token.as_deref(), Some("ex"));
    assert_eq!(prep.plan.uid.as_deref(), Some("hash"));
    assert_eq!(prep.user_nickname.as_deref(), Some("닉"));
    assert_eq!(prep.emoticons.map["e"], "https://img.test/e.png");
    assert_eq!(prep.emoticons.packs.len(), 1);

    // 이모티콘을 건너뛰면 캐시만 돌려주고 이모티콘 API 를 부르지 않는다.
    let sends = t.sends();
    let skip = ConnectionRequest {
        skip_emoticons: true,
        is_logged_in: false,
        cached_emoticon_map: [("k".to_string(), "v".to_string())].into(),
        ..req
    };
    let prep = bootstrap::prepare_connection(&c, &skip).await.unwrap();
    assert_eq!(t.sends(), sends + 1, "토큰만 다시 받는다");
    assert_eq!(prep.emoticons.map.len(), 1);
    assert_eq!(prep.plan.uid.as_deref(), Some("fallback"));
}

fn live_session_client(open: bool) -> ChzzkApiClient {
    let t = MockTransport::new(Duration::ZERO, move |req, _| match path_of(req).as_str() {
        "/service/v3/channels/s/live-detail" if open => ok(json!({
            "liveId": 1, "liveTitle": "t", "status": "OPEN", "concurrentUserCount": 1,
            "chatChannelId": "chat-1",
            "channel": {"channelId": "s", "channelName": "이름", "channelImageUrl": "https://img.test/c.png"}
        })),
        "/service/v3/channels/s/live-detail" => {
            ok(json!({"liveId": 1, "liveTitle": "t", "status": "CLOSE", "concurrentUserCount": 0}))
        }
        "/nng_main/v1/chats/access-token" => ok(json!({"accessToken": "tok"})),
        other => panic!("unexpected {other}"),
    });
    client(t, None)
}

#[tokio::test]
async fn resolve_live_session_ready_and_offline() {
    let c = live_session_client(true);
    let plan = bootstrap::resolve_live_session(&c, "s", false, Some("u"), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(plan.chat_channel_id, "chat-1");
    assert_eq!(plan.channel_name, "이름");
    assert_eq!(plan.access_token, "tok");
    assert_eq!(plan.uid.as_deref(), Some("u"));
    assert_eq!(
        plan.channel_image_url.as_deref(),
        Some("https://img.test/c.png")
    );

    let c = live_session_client(false);
    let outcome =
        bootstrap::prefetch_restore_session(&c, "s", "저장명", false, None, Some("u")).await;
    assert_eq!(
        outcome,
        bootstrap::LiveChatPrefetchOutcome::Offline {
            saved_channel_name: "저장명".into()
        }
    );
}

#[tokio::test]
async fn weekly_donation_ranking_decodes_chat_model() {
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        ok(
            json!({"rankList": [{"userIdHash": "h", "nickName": "n", "verifiedMark": false, "donationAmount": 1000, "ranking": 1}]}),
        )
    });
    let c = client(t, None);
    let r = c.weekly_donation_ranking("c", 10, false).await.unwrap();
    assert_eq!(r.rank_list.len(), 1);
    assert_eq!(r.rank_list[0].donation_amount, 1000);
    assert_eq!(r.donation_user_weekly_rank, None);
}

#[tokio::test]
async fn channel_posts_uses_comment_api_with_fixed_page_size() {
    // 댓글 API 는 limit 10·30 만 받는다 — 10 고정, 쪽은 offset 으로.
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        assert_eq!(req.url.host_str(), Some("apis.naver.com"));
        assert_eq!(
            req.url.path(),
            "/nng_main/nng_comment_api/v1/type/CHANNEL_POST/id/c1/comments"
        );
        let q: std::collections::HashMap<_, _> = req.url.query_pairs().into_owned().collect();
        assert_eq!(q["limit"], "10");
        assert_eq!(q["offset"], "20");
        assert_eq!(q["orderType"], "DESC");
        ok(json!({"comments": {"totalCount": 21, "data": [
            {"comment": {"commentId": 5, "content": "안녕", "createdDate": "20260907191415"},
             "user": {"userNickname": "스트리머"}}
        ]}}))
    });
    let c = client(t.clone(), None);
    let page = c.channel_posts("c1", 20).await.unwrap().comments.unwrap();
    assert_eq!(page.total_count, Some(21));
    assert_eq!(page.data[0].comment.comment_id, 5);
    assert!(
        c.channel_posts("../x", 0).await.is_err(),
        "채널 ID 는 경로에 그대로 넣으므로 영숫자만"
    );
    assert_eq!(t.sends(), 1);
}

fn query(req: &HttpRequest, key: &str) -> String {
    req.url
        .query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.to_string())
        .unwrap_or_default()
}

#[tokio::test]
async fn following_rows_use_one_big_page_when_it_holds_everything() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        assert_eq!(query(req, "size"), "505");
        ok(json!({"totalCount": 3, "followingList": [
            following_item("a", true), following_item("b", false), following_item("c", true)
        ]}))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let page = c.fetch_following_rows(false).await.unwrap();
    let ids: Vec<_> = page.rows.iter().map(|r| r.channel_id.as_str()).collect();
    assert_eq!(ids, vec!["a", "b", "c"]);
    assert!(page.carries_live_info);
    assert_eq!(t.sends(), 1, "한 페이지가 전부를 담으면 요청 한 번");
    let _ = c.fetch_following_rows(true).await.unwrap();
    assert_eq!(t.sends(), 2, "다음 폴도 한 번");
}

/// 실제 계정은 totalCount 가 내려오는 행보다 크다 — 다음 페이지가 비어 있으면 끝으로 본다(요청 두 번).
#[tokio::test]
async fn following_rows_one_page_ends_on_empty_next_page_when_total_overcounts() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        assert_eq!(query(req, "size"), "505");
        if query(req, "page") == "0" {
            ok(
                json!({"totalCount": 9, "followingList": [following_item("a", true), following_item("b", false)]}),
            )
        } else {
            ok(json!({"totalCount": 9, "followingList": []}))
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let page = c.fetch_following_rows(false).await.unwrap();
    assert_eq!(page.rows.len(), 2);
    assert_eq!(t.sends(), 2);
    let _ = c.fetch_following_rows(true).await.unwrap();
    assert_eq!(t.sends(), 4, "큰 페이지를 계속 쓴다");
}

#[tokio::test]
async fn following_rows_fall_back_to_pages_when_server_shrinks_the_page() {
    // 서버가 size 를 2로 줄여 응답한다 — 큰 페이지에 전부가 없으니 처음부터 50개씩(여기서는 2개씩) 다시 받는다.
    let all = ["a", "b", "c", "d", "e"];
    let t = MockTransport::new(Duration::ZERO, move |req, _| {
        let page: usize = query(req, "page").parse().unwrap();
        let items: Vec<_> = all
            .iter()
            .skip(page * 2)
            .take(2)
            .map(|id| following_item(id, true))
            .collect();
        ok(json!({"totalCount": 5, "followingList": items}))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let page = c.fetch_following_rows(false).await.unwrap();
    let ids: Vec<_> = page.rows.iter().map(|r| r.channel_id.as_str()).collect();
    assert_eq!(ids, all.to_vec(), "빠지는 행 없이 전부");
    let first = t.sends();
    let sizes: Vec<_> = (0..t.sends())
        .map(|i| query(&t.request(i), "size"))
        .collect();
    assert_eq!(
        &sizes[..2],
        ["505", "505"],
        "다음 페이지에 행이 있으면 끝이 아니다"
    );
    assert!(
        sizes[2..].iter().all(|s| s == "50"),
        "되돌아가면 50개씩: {sizes:?}"
    );
    let _ = c.fetch_following_rows(true).await.unwrap();
    let sizes: Vec<_> = (first..t.sends())
        .map(|i| query(&t.request(i), "size"))
        .collect();
    assert!(
        sizes.iter().all(|s| s == "50"),
        "이 세션에서는 큰 페이지를 다시 시도하지 않는다: {sizes:?}"
    );
}

#[tokio::test]
async fn following_rows_fall_back_when_big_page_is_rejected_but_not_on_auth_error() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        if query(req, "size") == "505" {
            status(400)
        } else {
            ok(json!({"totalCount": 1, "followingList": [following_item("a", true)]}))
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let page = c.fetch_following_rows(false).await.unwrap();
    assert_eq!(page.rows.len(), 1);
    assert_eq!(t.sends(), 2, "400 이면 나눠 받기로 한 번 더");

    let t = MockTransport::new(Duration::ZERO, |_, _| status(500));
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    assert!(
        c.fetch_following_rows(false).await.is_err(),
        "서버 오류는 폴 실패로 그대로 알린다"
    );
}

/// 팔로우하면 캐시된 팔로잉 목록을 버린다 — 예전엔 60초~10분 동안 방금 팔로우한 채널이 목록에 없었다.
#[tokio::test]
async fn follow_forgets_the_cached_following_list() {
    let followed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let f = followed.clone();
    let t = MockTransport::new(Duration::ZERO, move |req, _| {
        if req.url.path().ends_with("/follow") {
            f.store(true, Ordering::SeqCst);
            return ok(json!(null));
        }
        let mut list = vec![following_item("a", true)];
        if f.load(Ordering::SeqCst) {
            list.push(following_item("x", false));
        }
        ok(json!({"totalCount": list.len(), "followingList": list}))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    assert_eq!(c.fetch_following_rows(false).await.unwrap().rows.len(), 1);
    c.follow("x").await.unwrap();
    let rows = c.fetch_following_rows(false).await.unwrap().rows;
    assert!(
        rows.iter().any(|r| r.channel_id == "x"),
        "팔로우한 채널이 캐시된 목록에 가려졌다"
    );
}

/// 인기 클립 새로고침은 응답 캐시를 거치지 않는다 — 예전엔 60초 안 새로고침이 같은 목록을 돌려줬다.
#[tokio::test]
async fn popular_clips_refresh_bypasses_the_response_cache() {
    let t = MockTransport::new(Duration::ZERO, |_req, _| ok(json!({"size": 0, "data": []})));
    let c = client(t.clone(), None);
    c.home_popular_clips_with("WITHIN_7_DAYS", "POPULAR", false)
        .await
        .unwrap();
    c.home_popular_clips_with("WITHIN_7_DAYS", "POPULAR", false)
        .await
        .unwrap();
    assert_eq!(t.sends(), 1, "처음 열기는 캐시를 쓴다");
    c.home_popular_clips_with("WITHIN_7_DAYS", "POPULAR", true)
        .await
        .unwrap();
    assert_eq!(t.sends(), 2, "새로고침이 캐시를 읽었다");
}

/// 이모티콘 팩 상세 12개가 줄 서 있어도 뒤에 누른 채널의 재생 요청이 먼저 나간다 — 한 줄이던 때에는 팩을 다 보낸 뒤였다.
#[tokio::test(start_paused = true)]
async fn live_detail_overtakes_queued_emoticon_packs() {
    let t = MockTransport::new(Duration::from_millis(50), |_, _| ok(json!({})));
    let c = client(t.clone(), None);
    let packs: Vec<_> = (0..12)
        .map(|i| {
            let c = c.clone();
            tokio::spawn(async move { c.emoticon_pack(&format!("p{i}")).await.map(|_| ()) })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(10)).await;
    let _ = c.live_detail("ch", true).await;
    let order = t.requests.lock().unwrap().clone();
    let position = order
        .iter()
        .position(|r| r.url.path().ends_with("/live-detail"))
        .expect("재생 요청이 나가지 않았다");
    assert!(position <= 2, "재생 요청이 {position}번째로 나갔다");
    for p in packs {
        let _ = p.await;
    }
    assert_eq!(t.sends(), 13, "팩 상세도 모두 나간다");
}

/// 광고(VAST·추적)는 JSON API 게이트(가득 참·429 멈춤)에 묶이지 않고, 광고끼리 동시 2개, 본문은 받는 중에 상한.
#[tokio::test(start_paused = true)]
async fn ad_requests_skip_the_api_gate() {
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        Ok(HttpResponse::new(200, "<VAST version=\"3.0\"></VAST>"))
    });
    let c = client(t.clone(), None);
    c.request_gate().configure(1, 1, None);
    let _held = c.request_gate().acquire().await.unwrap();
    c.request_gate().pause_for(Duration::from_secs(600));
    let vast = tokio::time::timeout(
        Duration::from_secs(1),
        c.ad_fetch_vast("https://ad.example.com/vast"),
    )
    .await
    .expect("광고가 API 게이트에 묶였다")
    .unwrap();
    assert!(vast.starts_with("<VAST"));
    tokio::time::timeout(
        Duration::from_secs(1),
        c.ad_ping("https://ad.example.com/t"),
    )
    .await
    .expect("광고 추적이 API 게이트에 묶였다");
    assert_eq!(t.sends(), 2);
    let req = t.request(0);
    assert_eq!(req.header("Accept"), Some("*/*"), "VAST 는 XML 이다");
    assert_eq!(
        req.max_body,
        Some(1024 * 1024),
        "본문 상한을 받는 중에 건다"
    );
    assert_eq!(req.route, RequestRoute::AdDocument);
    assert_eq!(t.request(1).route, RequestRoute::AdTracking);
    assert!(!c.reset_connections(), "가짜 전송은 비울 풀이 없다");
}

#[tokio::test(start_paused = true)]
async fn ad_requests_run_at_most_two_at_a_time() {
    let t = MockTransport::new(Duration::from_millis(100), |_, _| status(204));
    let c = client(t.clone(), None);
    let mut handles = Vec::new();
    for i in 0..4 {
        let c = c.clone();
        handles.push(tokio::spawn(async move {
            c.ad_ping(&format!("https://ad.example.com/t{i}")).await
        }));
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(t.sends(), 2, "광고 요청은 동시 2개까지");
    for h in handles {
        h.await.unwrap();
    }
    assert_eq!(t.sends(), 4);
}

/// 5xx 의 Retry-After 는 429 처럼 기다린다. 마지막 429 도 게이트를 멈춰 다른 요청이 곧바로 또 때리지 않는다.
#[tokio::test(start_paused = true)]
async fn retry_after_on_server_errors_and_terminal_rate_limits_pause_the_gate() {
    let t = MockTransport::new(Duration::ZERO, |_, n| {
        if n == 0 {
            Ok(HttpResponse::new(503, "{}").with_header("Retry-After", "9"))
        } else {
            ok(channel_json("c"))
        }
    });
    let c = client(t.clone(), None);
    let started = tokio::time::Instant::now();
    c.channel_info("c").await.unwrap();
    assert_eq!(t.sends(), 2);
    assert!(
        started.elapsed() >= Duration::from_secs(9),
        "503 의 Retry-After 를 무시했다"
    );

    let t = MockTransport::new(Duration::ZERO, |req, _| {
        if req.url.path().ends_with("/limited") {
            Ok(HttpResponse::new(429, "{}").with_header("Retry-After", "20"))
        } else {
            ok(channel_json("b"))
        }
    });
    let c = client(t.clone(), None);
    c.update_retry_count(1);
    assert_eq!(
        c.channel_info("limited").await,
        Err(ApiError::RateLimited { retry_after: 20.0 })
    );
    let started = tokio::time::Instant::now();
    c.channel_info("b").await.unwrap();
    assert!(
        started.elapsed() >= Duration::from_secs(19),
        "마지막 429 뒤 게이트가 멈추지 않았다"
    );
}

/// 연결 끊김을 다 쓴 뒤의 오류 문구는 원래 문구다(예전엔 늘 "Request timed out").
#[tokio::test(start_paused = true)]
async fn connection_lost_keeps_its_original_message() {
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        Err(TransportError::ConnectionLost("connection reset".into()))
    });
    let c = client(t.clone(), None);
    assert_eq!(
        c.channel_info("c").await,
        Err(ApiError::NetworkError("connection reset".into()))
    );
    assert_eq!(t.sends(), 3);
}

/// 같은 채널 live-status 를 동시에 물으면 요청 하나에 함께 매달린다. 모두 떠나면 요청을 멈춘다.
#[tokio::test(start_paused = true)]
async fn concurrent_live_status_calls_share_one_request() {
    let t = MockTransport::new(Duration::from_millis(200), |_, _| ok(live_json(1, "방송")));
    let c = client(t.clone(), None);
    let mut handles = Vec::new();
    for _ in 0..4 {
        let c = c.clone();
        handles.push(tokio::spawn(async move { c.live_status("a").await }));
    }
    for h in handles {
        assert_eq!(h.await.unwrap().unwrap().live_title, "방송");
    }
    assert_eq!(t.sends(), 1, "같은 채널 live-status 를 따로 보냈다");
    wait_until(|| c.live_status_flight_count() == 0).await;
    // 끝난 뒤에는 다시 받는다(live_status 는 늘 지금 값)
    c.live_status("a").await.unwrap();
    assert_eq!(t.sends(), 2);

    let c2 = c.clone();
    let h = tokio::spawn(async move { c2.live_status("b").await });
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert_eq!(c.live_status_flight_count(), 1);
    h.abort();
    let _ = h.await;
    wait_until(|| c.live_status_flight_count() == 0).await;
}

/// 계정이 바뀌면 큰 페이지 끄기도 풀어 새 계정은 다시 한 번 큰 페이지로 받아 본다.
#[tokio::test]
async fn account_change_retries_the_big_following_page() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        if query(req, "size") == "505" {
            status(400)
        } else {
            ok(json!({"totalCount": 1, "followingList": [following_item("a", true)]}))
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    c.fetch_following_rows(false).await.unwrap();
    assert_eq!(t.sends(), 2);
    c.invalidate_authentication_cache().await;
    let before = t.sends();
    c.fetch_following_rows(false).await.unwrap();
    assert_eq!(
        query(&t.request(before), "size"),
        "505",
        "새 계정인데 이전 계정의 큰 페이지 끄기가 남았다"
    );
}

fn following_ids(content: &cview_networking::response::FollowingContent) -> Vec<String> {
    content
        .following_list
        .iter()
        .flatten()
        .filter_map(|i| i.channel.as_ref().and_then(|c| c.channel_id.clone()))
        .collect()
}

/// 팔로우 전에 떠난 팔로잉 GET 이 팔로우 뒤에 돌아와도 캐시에 옛 목록을 다시 넣지 않고, 팔로우 뒤 새 호출자는 그 요청에
/// 매달리지 않는다.
#[tokio::test(start_paused = true)]
async fn follow_during_an_in_flight_following_get_does_not_recache_the_old_list() {
    let t = MockTransport::with_delays(
        |_, n| {
            if n == 0 {
                Duration::from_millis(1000)
            } else {
                Duration::from_millis(50)
            }
        },
        |req, n| {
            if req.url.path().ends_with("/follow") {
                return ok(json!(null));
            }
            let mut list = vec![following_item("a", true)];
            if n > 0 {
                list.push(following_item("x", false));
            }
            ok(json!({"totalCount": list.len(), "followingList": list}))
        },
    );
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let c1 = c.clone();
    let early = tokio::spawn(async move { c1.following(50, 0, false).await });
    tokio::time::sleep(Duration::from_millis(20)).await;
    c.follow("x").await.unwrap();
    let after = c.following(50, 0, false).await.unwrap();
    assert_eq!(
        following_ids(&after),
        ["a", "x"],
        "팔로우 뒤 호출이 팔로우 전 요청에 매달렸다"
    );
    let _ = early.await.unwrap();
    let cached = c.following(50, 0, false).await.unwrap();
    assert_eq!(t.sends(), 3);
    assert_eq!(
        following_ids(&cached),
        ["a", "x"],
        "팔로우 전에 떠난 응답이 캐시를 덮었다"
    );
}

/// 팔로잉 한 순회에서 뒤 페이지가 첫 페이지보다 오래된 캐시면 새로 받는다 — 시점이 다른 목록을 섞지 않는다.
#[tokio::test]
async fn following_traversal_does_not_mix_older_cached_pages() {
    let (clock, offset) = fake_clock();
    let t = MockTransport::new(Duration::ZERO, |req, n| match query(req, "page").as_str() {
        "0" => ok(json!({"totalCount": 4,
            "followingList": [following_item("a", true), following_item("b", false)]})),
        "1" if n == 0 => ok(json!({"totalCount": 4,
            "followingList": [following_item("c", false), following_item("z", false)]})),
        "1" => ok(json!({"totalCount": 4,
            "followingList": [following_item("c", false), following_item("d", false)]})),
        _ => ok(json!({"followingList": []})),
    });
    let mut config = ClientConfig::new(t.clone());
    config.cache = Arc::new(ResponseCache::with_clock(100, clock));
    config.auth_provider = Some(MockAuth::with_cookies() as Arc<dyn AuthTokenProvider>);
    let c = ChzzkApiClient::new(config);
    // 30초 전에 받은 2쪽이 캐시에 남아 있다(TTL 60초 안).
    c.following(2, 1, false).await.unwrap();
    offset.fetch_add(30_000, Ordering::SeqCst);
    let page = c
        .fetch_following_rows_with_page_size(false, 2)
        .await
        .unwrap();
    let ids: Vec<_> = page.rows.iter().map(|r| r.channel_id.as_str()).collect();
    assert_eq!(ids, ["a", "b", "c", "d"], "오래된 캐시 페이지가 섞였다");
    assert_eq!(t.sends(), 3);
}

// MARK: - 39차 감사(core·network)

/// 보낸 요청 경로와 그 시각(가상 시계).
type SendLog = Arc<Mutex<Vec<(String, tokio::time::Instant)>>>;

/// 요청마다 보낸 시각(가상 시계)을 남기는 가짜 전송.
fn timed_transport(
    delay: impl Fn(&HttpRequest, usize) -> Duration + Send + Sync + 'static,
    handler: impl Fn(&HttpRequest, usize) -> Result<HttpResponse, TransportError>
    + Send
    + Sync
    + 'static,
) -> (Arc<MockTransport>, SendLog) {
    let log = Arc::new(Mutex::new(Vec::new()));
    let l = log.clone();
    let t = MockTransport::with_delays(delay, move |req, n| {
        l.lock()
            .unwrap()
            .push((req.url.path().to_string(), tokio::time::Instant::now()));
        handler(req, n)
    });
    (t, log)
}

/// 39차(network N03): 429 의 Retry-After 는 슬롯을 돌려주기 전에 게이트에 반영된다. 동시 1·초당 10에서 A 가 200ms 뒤
/// `429 Retry-After: 20` 을 받으면, 기다리던 B 는 20초 뒤에 나간다 — 예전엔 A 의 슬롯이 풀리며 B 가 곧바로 허가를 받았다.
/// 503 도 같다.
#[tokio::test(start_paused = true)]
async fn pass39_n03_retry_after_pauses_the_gate_before_the_slot_is_released() {
    for code in [429u16, 503] {
        let (t, log) = timed_transport(
            |req, _| {
                if req.url.path().ends_with("/a") {
                    Duration::from_millis(200)
                } else {
                    Duration::ZERO
                }
            },
            move |req, _| {
                if req.url.path().ends_with("/a") {
                    Ok(HttpResponse::new(code, "{}").with_header("Retry-After", "20"))
                } else {
                    ok(channel_json("b"))
                }
            },
        );
        let c = client(t.clone(), None);
        c.update_retry_count(1);
        c.request_gate().configure(10, 1, None);
        let started = tokio::time::Instant::now();
        let a = {
            let c = c.clone();
            tokio::spawn(async move { c.channel_info("a").await })
        };
        tokio::time::sleep(Duration::from_millis(150)).await;
        let b = {
            let c = c.clone();
            tokio::spawn(async move { c.channel_info("b").await })
        };
        assert!(a.await.unwrap().is_err());
        b.await.unwrap().unwrap();
        let b_sent = log
            .lock()
            .unwrap()
            .iter()
            .find(|(p, _)| p.ends_with("/b"))
            .map(|(_, at)| *at)
            .unwrap();
        assert!(
            b_sent - started >= Duration::from_secs(20),
            "{code}: 기다리던 요청이 Retry-After 전에 나갔다 ({:?})",
            b_sent - started
        );
    }
}

/// 39차(core A03): 팔로우·언팔로우(`request_raw`)의 429 는 다시 보내지 않고 `RateLimited` 로 끝내며, 공용 게이트를
/// 멈춘다 — 예전엔 일반 HTTP 오류로 돌려 다음 요청이 곧바로 나갔다.
#[tokio::test(start_paused = true)]
async fn pass39_a03_follow_rate_limit_pauses_the_gate() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        if req.url.path().ends_with("/follow") {
            Ok(HttpResponse::new(429, "{}").with_header("Retry-After", "20"))
        } else {
            ok(channel_json("b"))
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    assert_eq!(
        c.follow("x").await,
        Err(ApiError::RateLimited { retry_after: 20.0 })
    );
    assert!(c.unfollow("x").await.is_err());
    let follow_sends = t.sends();
    assert_eq!(follow_sends, 2, "팔로우·언팔로우는 한 번씩만 보낸다");
    let started = tokio::time::Instant::now();
    c.channel_info("b").await.unwrap();
    assert!(
        started.elapsed() >= Duration::from_secs(19),
        "팔로우의 429 뒤 게이트가 멈추지 않았다"
    );
}

/// 39차(core B02): 계정을 바꾸는 사이 돌아온 이전 계정의 팔로우 응답은 버린다 — 401 이어도 새 계정에 세션 만료를 알리지
/// 않는다.
#[tokio::test(start_paused = true)]
async fn pass39_b02_follow_response_from_an_old_account_is_discarded() {
    let t = MockTransport::new(Duration::from_millis(100), |_, _| status(401));
    let auth = MockAuth::with_cookies();
    let c = client(t.clone(), Some(auth.clone()));
    let mut expired = c.subscribe_session_expired();
    let follow = {
        let c = c.clone();
        tokio::spawn(async move { c.follow("x").await })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(t.sends(), 1);
    auth.generation.fetch_add(1, Ordering::SeqCst);
    assert_eq!(follow.await.unwrap(), Err(ApiError::Cancelled));
    assert!(
        expired.try_recv().is_err(),
        "이전 계정의 401 이 새 계정에 세션 만료를 알렸다"
    );
}

/// 39차(network N04): 채팅 토큰의 마지막 429 도 공용 게이트를 멈추고, 5xx 의 Retry-After 를 따라 기다린 뒤 다시 묻는다.
#[tokio::test(start_paused = true)]
async fn pass39_n04_chat_token_honours_retry_after() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        if req.url.path().ends_with("/access-token") {
            Ok(HttpResponse::new(429, "{}").with_header("Retry-After", "20"))
        } else {
            ok(channel_json("b"))
        }
    });
    let c = client(t.clone(), None);
    c.update_retry_count(1);
    assert_eq!(
        c.chat_access_token("chat1").await,
        Err(ApiError::RateLimited { retry_after: 20.0 })
    );
    let started = tokio::time::Instant::now();
    c.channel_info("b").await.unwrap();
    assert!(
        started.elapsed() >= Duration::from_secs(19),
        "채팅 토큰의 마지막 429 뒤 게이트가 멈추지 않았다"
    );

    let (t, log) = timed_transport(
        |_, _| Duration::ZERO,
        |_, n| {
            if n == 0 {
                Ok(HttpResponse::new(503, "{}").with_header("Retry-After", "20"))
            } else {
                ok(json!({"accessToken": "a"}))
            }
        },
    );
    let c = client(t.clone(), None);
    c.chat_access_token("chat1").await.unwrap();
    let log = log.lock().unwrap();
    assert_eq!(log.len(), 2);
    assert!(
        log[1].1 - log[0].1 >= Duration::from_secs(20),
        "채팅 토큰이 503 의 Retry-After 를 무시하고 다시 물었다"
    );
}

/// 39차(network N06): 429 와 5xx 가 섞여도 전송 수는 설정한 시도 횟수(3)를 넘지 않는다 — 예전엔 5번 보냈다.
#[tokio::test(start_paused = true)]
async fn pass39_n06_mixed_rate_limits_and_server_errors_share_one_budget() {
    let sequence = |n: usize| {
        let code = if n < 2 { 429 } else { 503 };
        Ok(HttpResponse::new(code, "{}").with_header("Retry-After", "0"))
    };
    let t = MockTransport::new(Duration::ZERO, move |_, n| sequence(n));
    let c = client(t.clone(), None);
    c.update_retry_count(3);
    assert!(c.channel_info("c").await.is_err());
    assert_eq!(t.sends(), 3, "일반 API 가 시도 횟수를 넘겨 보냈다");

    let t = MockTransport::new(Duration::ZERO, move |_, n| sequence(n));
    let c = client(t.clone(), None);
    c.update_retry_count(3);
    assert!(c.chat_access_token("chat1").await.is_err());
    assert_eq!(t.sends(), 3, "채팅 토큰이 시도 횟수를 넘겨 보냈다");

    // 429 만 오면 예전처럼 전용 예산(3회)까지 다시 묻는다.
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        Ok(HttpResponse::new(429, "{}").with_header("Retry-After", "0"))
    });
    let c = client(t.clone(), None);
    c.update_retry_count(3);
    assert!(c.channel_info("c").await.is_err());
    assert_eq!(t.sends(), 3);
}

/// 39차(network N01): `followingList` 가 배열이 아니거나 원소가 전부 손상된 페이지는 빈 목록이 아니라 실패다 —
/// 예전엔 팔로잉 0개인 성공 결과가 돼 방송 감지 기준이 비워졌다. 키가 없거나 `null` 이면(팔로우 0개 계정) 예전처럼
/// 빈 목록이고, 실제 빈 배열도 그대로 빈 목록이다.
#[tokio::test]
async fn pass39_n01_unreadable_following_list_fails_instead_of_emptying() {
    for content in [
        json!({"totalCount": 1, "followingList": {"a": 1}}),
        json!({"totalCount": 1, "followingList": "x"}),
        json!({"totalCount": 1, "followingList": [1, "x"]}),
    ] {
        let body = content.clone();
        let t = MockTransport::new(Duration::ZERO, move |_, _| ok(body.clone()));
        let c = client(t.clone(), Some(MockAuth::with_cookies()));
        assert!(
            c.fetch_following_rows(true).await.is_err(),
            "읽을 수 없는 목록을 빈 성공으로 받았다: {content}"
        );
    }
    for content in [
        json!({"totalCount": 0, "followingList": []}),
        json!({"totalCount": 0, "followingList": null}),
        json!({"totalCount": 0}),
    ] {
        let body = content.clone();
        let t = MockTransport::new(Duration::ZERO, move |_, _| ok(body.clone()));
        let c = client(t.clone(), Some(MockAuth::with_cookies()));
        assert!(
            c.fetch_following_rows(true).await.unwrap().rows.is_empty(),
            "팔로우 0개 응답을 실패로 봤다: {content}"
        );
    }
    // 일부 행만 어긋나면 읽은 행은 남는다.
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        ok(json!({"totalCount": 1, "followingList": [following_item("a", true), 1]}))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let rows = c.fetch_following_rows(true).await.unwrap().rows;
    assert_eq!(rows.len(), 1);
}

/// 39차(network N10): 큰 페이지(505)가 꽉 찼어도 서로 다른 유효 행 수가 `totalCount` 와 같으면 끝이다 — 예전엔 그 응답을
/// 버리고 50개씩 11쪽을 더 받았다(폴마다). 총수가 더 크면 예전처럼 나눠 받는다.
#[tokio::test]
async fn pass39_n10_exactly_full_big_page_that_matches_total_is_complete() {
    let items: Vec<Value> = (0..505)
        .map(|i| following_item(&format!("c{i}"), i % 7 == 0))
        .collect();
    let body = json!({"totalCount": 505, "followingList": items.clone()});
    let t = MockTransport::new(Duration::ZERO, move |_, _| ok(body.clone()));
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let page = c.fetch_following_rows(true).await.unwrap();
    assert_eq!(page.rows.len(), 505);
    assert_eq!(
        t.sends(),
        1,
        "505개 전부를 담은 큰 페이지를 버리고 나눠 받았다"
    );
    let _ = c.fetch_following_rows(true).await.unwrap();
    assert_eq!(t.sends(), 2, "다음 폴도 한 번");

    let body = json!({"totalCount": 506, "followingList": items});
    let t = MockTransport::new(Duration::ZERO, move |req, _| {
        if query(req, "size") == "505" {
            ok(body.clone())
        } else {
            ok(json!({"totalCount": 506, "followingList": []}))
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let _ = c.fetch_following_rows(true).await.unwrap();
    assert!(t.sends() > 1, "총수가 더 크면 나눠 받기로 확인한다");
}

/// 39차(검토): 공용 게이트를 멈추는 것은 치지직 API(`base_url`) 호스트의 429·Retry-After 뿐이다. 클립 VOD·inkey·
/// 커뮤니티 댓글·game API 프로필 같은 다른 서비스의 429 로 팔로잉 폴·검색까지 묶지 않는다. 채팅 토큰은 예전처럼 멈춘다.
#[tokio::test(start_paused = true)]
async fn pass39_only_api_host_rate_limits_pause_the_gate() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        if req.url.path().ends_with("/limited") {
            Ok(HttpResponse::new(429, "{}").with_header("Retry-After", "20"))
        } else {
            ok(channel_json("b"))
        }
    });
    let c = client(t.clone(), None);
    c.update_retry_count(1);
    // 다른 호스트의 429 — 게이트를 멈추지 않는다.
    let other = HttpRequest::new(
        HttpMethod::Get,
        url::Url::parse("https://other.example.com/x/limited").unwrap(),
    );
    assert_eq!(c.send_for_test(other).await.unwrap().status, 429);
    let started = tokio::time::Instant::now();
    c.channel_info("b").await.unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "다른 서비스의 429 가 치지직 API 를 묶었다"
    );
    // 치지직 API 호스트의 429 — 멈춘다.
    assert!(c.channel_info("limited").await.is_err());
    let started = tokio::time::Instant::now();
    c.channel_info("b2").await.unwrap();
    assert!(
        started.elapsed() >= Duration::from_secs(19),
        "치지직 API 의 429 뒤 게이트가 멈추지 않았다"
    );
}

/// 40차(network N02 · 감사 0357-NETWORK01): 이미 행을 받은 뒤 중간 쪽의 `followingList` 가 없거나 `null` 이고 받은 원본
/// 행이 총수에 못 미치면 실패다 — 예전엔 끝으로 보고 잘린 목록(3개 중 2개)을 성공으로 냈다. 실제 빈 배열 `[]` 은 예전처럼
/// 끝이고, 원본 행이 이미 총수만큼(중복 포함) 왔으면 목록이 없는 다음 쪽도 끝이다.
#[tokio::test]
async fn pass40_n02_missing_list_on_a_middle_page_is_not_the_end() {
    for absent in [
        json!({"totalCount": 3}),
        json!({"totalCount": 3, "followingList": null}),
    ] {
        let next = absent.clone();
        let t = MockTransport::new(Duration::ZERO, move |req, _| {
            if query(req, "page") == "0" {
                ok(
                    json!({"totalCount": 3, "followingList": [following_item("a", true), following_item("b", false)]}),
                )
            } else {
                ok(next.clone())
            }
        });
        let c = client(t.clone(), Some(MockAuth::with_cookies()));
        assert!(
            c.fetch_following_rows_with_page_size(true, 2)
                .await
                .is_err(),
            "중간 쪽 목록 없음을 끝으로 받았다: {absent}"
        );
        assert!(
            c.fetch_following_rows(true).await.is_err(),
            "큰 페이지 경로도 잘린 목록을 성공으로 냈다: {absent}"
        );
    }
    // 실제 빈 배열은 끝이다.
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        if query(req, "page") == "0" {
            ok(
                json!({"totalCount": 3, "followingList": [following_item("a", true), following_item("b", false)]}),
            )
        } else {
            ok(json!({"totalCount": 3, "followingList": []}))
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    assert_eq!(
        c.fetch_following_rows_with_page_size(true, 2)
            .await
            .unwrap()
            .rows
            .len(),
        2
    );
    // 원본 행(중복 포함)이 이미 총수만큼 왔으면 목록이 없는 다음 쪽도 끝이다.
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        if query(req, "page") == "0" {
            ok(
                json!({"totalCount": 2, "followingList": [following_item("a", true), following_item("a", true)]}),
            )
        } else {
            ok(json!({"totalCount": 2}))
        }
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    assert_eq!(
        c.fetch_following_rows_with_page_size(true, 2)
            .await
            .unwrap()
            .rows
            .len(),
        1
    );
}

/// 40차(network N20 · 감사 0324-NETWORK08): 팔로우 0개(`totalCount: 0`)인 빈 목록은 큰 페이지 한 번으로 끝난다 — 예전엔
/// 나눠 받기로 넘겨 큰 페이지 조회를 세션 내내 껐다(그 뒤 폴마다 작은 쪽 여러 개).
#[tokio::test]
async fn pass40_n20_zero_follow_list_keeps_the_big_page_path() {
    let sizes = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen = sizes.clone();
    let t = MockTransport::new(Duration::ZERO, move |req, _| {
        seen.lock().unwrap().push(query(req, "size"));
        ok(json!({"totalCount": 0, "followingList": []}))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    assert!(c.fetch_following_rows(true).await.unwrap().rows.is_empty());
    assert!(c.fetch_following_rows(true).await.unwrap().rows.is_empty());
    assert_eq!(
        *sizes.lock().unwrap(),
        vec!["505".to_string(), "505".to_string()],
        "0개 응답 뒤 큰 페이지 조회를 껐다"
    );
}

/// 40차(network N54 · 감사 0643-NETWORK01): 다시보기 상세는 60초 캐시라 '다시 시도'가 같은 (만료된) 주소를 다시 받았다 —
/// `forget_vod_detail` 뒤에는 새로 받는다. 다른 영상 번호(앞자리가 같은 것 포함)의 캐시는 남는다.
#[tokio::test]
async fn pass40_n54_forget_vod_detail_refetches_the_playback_url() {
    let t = MockTransport::new(Duration::ZERO, |req, _| {
        let no: i64 = req.url.path().rsplit('/').next().unwrap().parse().unwrap();
        ok(json!({"videoNo": no, "videoTitle": "t", "duration": 10, "readCount": 0}))
    });
    let c = client(t.clone(), None);
    c.vod_detail(12).await.unwrap();
    c.vod_detail(123).await.unwrap();
    c.vod_detail(12).await.unwrap();
    assert_eq!(t.sends(), 2, "60초 안에는 캐시");
    c.forget_vod_detail(12);
    c.vod_detail(12).await.unwrap();
    assert_eq!(t.sends(), 3, "지운 뒤에는 새로 받는다");
    c.vod_detail(123).await.unwrap();
    assert_eq!(t.sends(), 3, "다른 영상의 캐시는 남는다");
}

fn gift_order(receivers: &[&str]) -> cview_networking::commerce::GiftOrder {
    let recipients: Vec<Value> = receivers
        .iter()
        .map(|id| json!({"userIdHash": id, "nickname": id}))
        .collect();
    serde_json::from_value(json!({
        "channelId": "ch", "tier": 1, "quantity": receivers.len().max(1), "anonymous": false,
        "manual": !receivers.is_empty(), "total": 5000 * receivers.len().max(1), "recipients": recipients,
    }))
    .unwrap()
}

/// 받을 수 없는 시청자가 있으면 그 까닭이 그대로 보이고(예전엔 '서버 응답 형식이 예상과 다릅니다'), 결제는 시작하지 않는다.
#[tokio::test]
async fn gift_with_an_invalid_receiver_explains_and_never_starts_payment() {
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        ok(json!({"invalidCandidateList": [{"userIdHash": "a"}]}))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let account = c.commerce_account().await;
    let e = c
        .gift_payment_url(account, &gift_order(&["a", "b"]), None)
        .await
        .unwrap_err();
    assert!(e.to_string().contains("선물할 수 없는 시청자"), "{e}");
    assert_eq!(t.sends(), 1);
    assert_eq!(t.request(0).method, HttpMethod::Get);
}

/// 결제 시작 요청의 답을 받지 못하면 다시 보내지 않고, 결제 내역을 먼저 확인하라고 알린다.
#[tokio::test]
async fn gift_payment_start_is_sent_once_and_an_unknown_result_says_so() {
    let t = MockTransport::new(Duration::ZERO, |_, _| {
        Err(TransportError::TimedOut("timed out".into()))
    });
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    let account = c.commerce_account().await;
    let e = c
        .gift_payment_url(account, &gift_order(&[]), None)
        .await
        .unwrap_err();
    assert_eq!(t.sends(), 1, "결제 시작을 다시 보냈다");
    assert_eq!(t.request(0).method, HttpMethod::Post);
    assert!(e.to_string().contains("결제 내역"), "{e}");
}

/// 받는 사람을 확인하는 사이 로그인 계정이 바뀌면 새 계정으로 결제를 시작하지 않는다.
#[tokio::test]
async fn gift_never_starts_payment_with_another_account() {
    let auth = MockAuth::with_cookies();
    let switched = auth.clone();
    let t = MockTransport::with_delays(
        |_, _| Duration::ZERO,
        move |req, _| {
            if req.method == HttpMethod::Post {
                return ok(json!("https://pay.naver.com/x"));
            }
            switched.generation.fetch_add(1, Ordering::SeqCst);
            ok(json!({"invalidCandidateList": []}))
        },
    );
    let c = client(t.clone(), Some(auth.clone()));
    let account = c.commerce_account().await;
    assert!(
        c.gift_payment_url(account, &gift_order(&["a"]), None)
            .await
            .is_err()
    );
    assert_eq!(t.sends(), 1, "바뀐 계정으로 결제를 시작했다");
    // 자동 선정은 확인 요청이 없다 — 가격을 확인한 뒤 바뀐 것도 막는다.
    let account = c.commerce_account().await;
    auth.generation.fetch_add(1, Ordering::SeqCst);
    let e = c
        .gift_payment_url(account, &gift_order(&[]), None)
        .await
        .unwrap_err();
    assert!(e.to_string().contains("로그인이 바뀌어"), "{e}");
    assert_eq!(t.sends(), 1, "바뀐 계정으로 결제를 시작했다");
}

fn chat_donation() -> cview_networking::commerce::ChatDonation {
    cview_networking::commerce::ChatDonation {
        channel_id: "ch".into(),
        live_id: 7,
        amount: 1000,
        text: "응원".into(),
        anonymous: false,
        replace_prohibited_word: false,
    }
}

/// 설정을 확인하는 사이 로그인 계정이 바뀌면 새 계정의 치즈로 후원하지 않는다.
#[tokio::test]
async fn donation_never_posts_with_another_account() {
    let auth = MockAuth::with_cookies();
    let t = MockTransport::new(Duration::ZERO, |_, _| ok(json!({})));
    let c = client(t.clone(), Some(auth.clone()));
    let account = c.commerce_account().await;
    c.donate_chat(account, &chat_donation()).await.unwrap();
    assert_eq!(t.sends(), 1, "같은 계정이면 한 번 보낸다");
    auth.generation.fetch_add(1, Ordering::SeqCst);
    let e = c.donate_chat(account, &chat_donation()).await.unwrap_err();
    assert!(e.to_string().contains("로그인이 바뀌어"), "{e}");
    assert_eq!(t.sends(), 1, "바뀐 계정으로 후원했다");
}

/// 경로를 벗어나는 ID 는 로그인 쿠키를 실은 요청을 아예 보내지 않는다.
#[tokio::test]
async fn ids_that_change_the_path_are_never_sent() {
    let t = MockTransport::new(Duration::ZERO, |_, _| ok(json!({})));
    let c = client(t.clone(), Some(MockAuth::with_cookies()));
    for bad in ["../../users/me", "a?x=1", "a#b", "..", ""] {
        let follow = ChzzkEndpoint::Follow {
            channel_id: bad.into(),
        };
        assert!(c.request_raw(&follow).await.is_err(), "{bad:?}");
        assert!(c.live_watch_status(bad).await.is_err(), "{bad:?}");
        assert!(c.subscription_status(bad).await.is_err(), "{bad:?}");
        for kind in [
            cview_networking::client_ads::AdContentKind::Live,
            cview_networking::client_ads::AdContentKind::Vod,
        ] {
            assert!(c.ad_request_context(kind, bad).await.is_err(), "{bad:?}");
        }
    }
    assert_eq!(t.sends(), 0);
}
