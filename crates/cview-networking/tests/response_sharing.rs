//! 33차 — 응답 공유(복제 횟수) 회귀 검사.
//!
//! 요청 경로는 받은 응답을 캐시·공유 GET 대기자와 `Arc` 로 나누고, 호출자에게 넘길 때 한 번만 복제한다. 예전엔 새로 받을 때
//! 캐시에 넣으며 한 번, 대기자에게 넘기며 또 한 번(대기자가 셋이면 넷) 응답을 통째로 복제했다. 값은 예전과 같아야 한다.

use std::cell::Cell;
use std::sync::Arc;

use async_trait::async_trait;
use cview_networking::cache::Lookup;
use cview_networking::{
    ChzzkApiClient, ChzzkEndpoint, ClientConfig, HttpRequest, HttpResponse, HttpTransport,
    ResponseCache, TransportError,
};
use serde::Deserialize;
use serde_json::json;

thread_local! {
    /// 이 스레드에서 [`Counted`] 를 복제한 횟수 — `#[tokio::test]` 는 한 스레드 런타임이라 공유 GET 작업도 같은 스레드에서 돈다.
    static CLONES: Cell<usize> = const { Cell::new(0) };
}

fn clones() -> usize {
    CLONES.with(Cell::get)
}

fn reset_clones() {
    CLONES.with(|c| c.set(0));
}

/// 복제 횟수를 세는 응답 본문.
#[derive(Debug, PartialEq, Deserialize)]
struct Counted {
    items: Vec<String>,
}

impl Clone for Counted {
    fn clone(&self) -> Self {
        CLONES.with(|c| c.set(c.get() + 1));
        Self {
            items: self.items.clone(),
        }
    }
}

struct Fixture {
    sends: std::sync::atomic::AtomicUsize,
}

#[async_trait]
impl HttpTransport for Fixture {
    async fn send(&self, _request: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.sends.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        // 대기자가 모두 매달리도록 한 번 양보한다.
        tokio::task::yield_now().await;
        Ok(HttpResponse::new(
            200,
            json!({"code": 200, "message": null, "content": {"items": ["a", "b", "c"]}})
                .to_string(),
        ))
    }
}

fn client() -> (ChzzkApiClient, Arc<Fixture>, Arc<ResponseCache>) {
    let transport = Arc::new(Fixture {
        sends: std::sync::atomic::AtomicUsize::new(0),
    });
    let cache = Arc::new(ResponseCache::default());
    let mut config = ClientConfig::new(transport.clone());
    config.cache = cache.clone();
    (ChzzkApiClient::new(config), transport, cache)
}

fn endpoint() -> ChzzkEndpoint {
    // 로그인 없이 캐시되는 GET(5분 TTL).
    ChzzkEndpoint::ChannelInfo {
        channel_id: "c".into(),
    }
}

fn expected() -> Counted {
    Counted {
        items: vec!["a".into(), "b".into(), "c".into()],
    }
}

#[tokio::test]
async fn miss_clones_the_response_once() {
    let (c, t, _) = client();
    reset_clones();
    let got: Counted = c.request(&endpoint()).await.unwrap();
    assert_eq!(got, expected());
    assert_eq!(t.sends.load(std::sync::atomic::Ordering::SeqCst), 1);
    // 예전 2번(캐시 저장 1 + 대기자 1).
    assert_eq!(
        clones(),
        1,
        "새로 받은 응답은 호출자에게 넘길 때 한 번만 복제한다"
    );
}

#[tokio::test]
async fn hit_clones_the_response_once() {
    let (c, t, _) = client();
    let _: Counted = c.request(&endpoint()).await.unwrap();
    reset_clones();
    let got: Counted = c.request(&endpoint()).await.unwrap();
    assert_eq!(got, expected());
    assert_eq!(
        t.sends.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "캐시 적중"
    );
    assert_eq!(clones(), 1);
}

#[tokio::test]
async fn joined_waiters_share_one_decoded_response() {
    let (c, t, _) = client();
    reset_clones();
    let ep = endpoint();
    let (a, b, d) = tokio::join!(
        c.request::<Counted>(&ep),
        c.request::<Counted>(&ep),
        c.request::<Counted>(&ep)
    );
    for r in [a, b, d] {
        assert_eq!(r.unwrap(), expected());
    }
    assert_eq!(
        t.sends.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "한 요청에 매달린다"
    );
    // 예전 4번(캐시 저장 1 + 대기자 3).
    assert_eq!(clones(), 3, "대기자마다 한 번씩만 복제한다");
}

#[tokio::test]
async fn cache_shares_the_stored_allocation() {
    let (c, _, cache) = client();
    let _: Counted = c.request(&endpoint()).await.unwrap();
    let key = c.response_cache_key_for::<Counted>(&endpoint()).await;
    reset_clones();
    let first = cache.lookup_shared::<Counted>(&key, 60.0, 600.0, None);
    let second = cache.lookup_shared::<Counted>(&key, 60.0, 600.0, None);
    match (first, second) {
        (Lookup::Fresh { value: x, .. }, Lookup::Fresh { value: y, .. }) => {
            assert!(Arc::ptr_eq(&x, &y), "같은 할당을 나눈다");
            assert_eq!(*x, expected());
        }
        other => panic!("적중이어야 한다: {other:?}"),
    }
    assert_eq!(clones(), 0, "공유 조회는 복제하지 않는다");
    // 복제하는 조회는 예전과 같은 값을 준다.
    assert_eq!(
        cache
            .lookup::<Counted>(&key, 60.0, 600.0, None)
            .value()
            .cloned(),
        Some(expected())
    );
    // 타입이 다르면 예전처럼 없음.
    assert!(matches!(
        cache.lookup_shared::<String>(&key, 60.0, 600.0, None),
        Lookup::Miss
    ));
}
