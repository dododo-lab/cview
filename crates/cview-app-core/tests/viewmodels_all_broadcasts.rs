//! AllBroadcastsViewModel 테스트.
//!
//! 원본: `Tests/CViewAppTests/AllBroadcastsRefreshRaceTests.swift` (transport fake 대신 API fake).

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use tokio::sync::Notify;

use cview_app_core::viewmodels::all_broadcasts::{
    AllBroadcastsApi, AllBroadcastsMode, AllBroadcastsViewModel, LoadState,
};
use cview_core::models::LiveInfo;
use cview_core::models::search::{SearchPage, SearchPageOffset, SearchResult};
use cview_networking::response::{LivePageCursor, LivePageInfo};
use cview_networking::{AgedResponse, PagedContent};

fn page(ids: std::ops::RangeInclusive<i64>, next: i64) -> PagedContent<LiveInfo> {
    let data: Vec<LiveInfo> = ids
        .map(|i| {
            let mut l = LiveInfo::new(i, format!("live-{i}"));
            l.concurrent_user_count = 1_000 - i;
            l
        })
        .collect();
    PagedContent::new(
        data.len() as i64,
        None,
        data,
        Some(LivePageInfo::new(
            Some(LivePageCursor {
                concurrent_user_count: Some(1_000 - next),
                live_id: Some(next),
            }),
            None,
        )),
    )
}

#[derive(Default)]
struct FakeApi {
    hold_more: AtomicBool,
    hold_first: AtomicBool,
    fail_first: AtomicBool,
    holding_more: AtomicBool,
    holding_first: AtomicBool,
    release_more: Notify,
    release_first: Notify,
    first_page_calls: AtomicUsize,
    bypass_calls: Mutex<Vec<bool>>,
    searches: Mutex<Vec<(String, i64)>>,
    hold_search: AtomicBool,
    holding_searches: AtomicUsize,
    release_search: Notify,
}

#[async_trait]
impl AllBroadcastsApi for FakeApi {
    async fn top_lives_with_age(
        &self,
        _size: i64,
        bypass_cache: bool,
    ) -> Result<AgedResponse<PagedContent<LiveInfo>>, String> {
        self.first_page_calls.fetch_add(1, Ordering::SeqCst);
        self.bypass_calls.lock().unwrap().push(bypass_cache);
        if self.hold_first.swap(false, Ordering::SeqCst) {
            let n = self.release_first.notified();
            self.holding_first.store(true, Ordering::SeqCst);
            n.await;
        }
        if self.fail_first.load(Ordering::SeqCst) {
            return Err("서버 오류 (503)".into());
        }
        Ok(AgedResponse {
            value: page(1..=30, 30),
            fetched_at: Utc::now(),
            is_stale: false,
        })
    }
    async fn top_lives(
        &self,
        _size: i64,
        _c: Option<i64>,
        _l: Option<i64>,
    ) -> Result<PagedContent<LiveInfo>, String> {
        if self.hold_more.load(Ordering::SeqCst) {
            let n = self.release_more.notified();
            self.holding_more.store(true, Ordering::SeqCst);
            n.await;
        }
        Ok(page(25..=54, 54))
    }
    async fn search_lives(
        &self,
        keyword: &str,
        offset: i64,
        size: i64,
    ) -> Result<SearchResult<LiveInfo>, String> {
        self.searches.lock().unwrap().push((keyword.into(), offset));
        if self.hold_search.load(Ordering::SeqCst) {
            let n = self.release_search.notified();
            self.holding_searches.fetch_add(1, Ordering::SeqCst);
            n.await;
        }
        let data: Vec<LiveInfo> = (offset..offset + size)
            .take(if offset >= 60 { 5 } else { size as usize })
            .map(|i| LiveInfo::new(i, "검색"))
            .collect();
        let more = offset < 60;
        Ok(SearchResult {
            size,
            page: Some(SearchPage {
                next: more.then_some(SearchPageOffset {
                    offset: offset + size,
                }),
            }),
            total_count: None,
            data,
        })
    }
}

async fn wait_flag(flag: &AtomicBool) {
    for _ in 0..1000 {
        if flag.load(Ordering::SeqCst) {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("flag never set");
}

#[tokio::test]
async fn stale_load_more_is_discarded() {
    let api = Arc::new(FakeApi::default());
    let vm = AllBroadcastsViewModel::new(api.clone());
    vm.reload().await;
    assert_eq!(vm.read().feed.len(), 30);

    api.hold_more.store(true, Ordering::SeqCst);
    let v1 = vm.clone();
    let more = tokio::spawn(async move { v1.load_more().await });
    wait_flag(&api.holding_more).await;

    api.hold_first.store(true, Ordering::SeqCst);
    let v2 = vm.clone();
    let refresh = tokio::spawn(async move { v2.reload().await });
    wait_flag(&api.holding_first).await;

    api.release_more.notify_waiters();
    more.await.unwrap();
    api.release_first.notify_waiters();
    refresh.await.unwrap();

    let ids: Vec<i64> = vm.read().feed.iter().map(|l| l.live_id).collect();
    assert_eq!(
        ids,
        (1..=30).collect::<Vec<_>>(),
        "새 첫 페이지가 옛 페이지와 섞였다"
    );
    assert_eq!(vm.read().page, 0);
    assert!(!vm.read().is_refreshing);
}

#[tokio::test]
async fn refresh_during_a_fill_does_not_cut_the_first_callers_list() {
    // 카테고리 ⌘R(채우는 중)에 메뉴 막대가 새로 받으면, 앞 호출의 다음 쪽이 옛 세대로 버려져 30개만 돌려줬다.
    let api = Arc::new(FakeApi::default());
    let vm = AllBroadcastsViewModel::new(api.clone());
    api.hold_more.store(true, Ordering::SeqCst);
    let v1 = vm.clone();
    let first = tokio::spawn(async move { v1.refresh_and_fill(54, true, |_| true).await });
    wait_flag(&api.holding_more).await;
    let v2 = vm.clone();
    let second = tokio::spawn(async move { v2.refresh_and_fill(54, true, |_| true).await });
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    assert!(!second.is_finished(), "뒤 호출이 앞 차례를 기다리지 않았다");
    api.hold_more.store(false, Ordering::SeqCst);
    api.release_more.notify_waiters();
    let a = first.await.unwrap().unwrap();
    let b = second.await.unwrap().unwrap();
    assert_eq!(a.len(), 54);
    assert_eq!(b.len(), 54);
    let ids: Vec<i64> = a.iter().map(|l| l.live_id).collect();
    assert_eq!(ids, (1..=54).collect::<Vec<_>>());
    // 뒤 호출은 차례를 얻은 뒤 판단한다 — 새로 받지 않으면 첫 쪽을 다시 묻지 않는다
    let calls = api.first_page_calls.load(Ordering::SeqCst);
    let c = vm.refresh_and_fill(54, false, |_| false).await.unwrap();
    assert_eq!(c.len(), 54);
    assert_eq!(api.first_page_calls.load(Ordering::SeqCst), calls);
}

/// 직접 새로고침이 실패하면 지난 목록이 있어도 오류로 알리고, 자동 경로는 지난 목록을 그대로 준다.
#[tokio::test]
async fn failed_manual_refresh_is_an_error_even_with_an_old_list() {
    let api = Arc::new(FakeApi::default());
    let vm = AllBroadcastsViewModel::new(api.clone());
    let first = vm.refresh_and_fill(30, false, |_| false).await.unwrap();
    assert_eq!(first.len(), 30);
    api.fail_first.store(true, Ordering::SeqCst);
    let manual = vm.refresh_and_fill(30, true, |_| true).await;
    assert_eq!(manual.unwrap_err(), "서버 오류 (503)");
    let auto = vm.refresh_and_fill(30, false, |_| true).await.unwrap();
    assert_eq!(auto.len(), 30, "자동 경로가 보던 목록을 잃었다");
    assert_eq!(vm.read().state, LoadState::Loaded, "보던 목록은 남아 있다");
    api.fail_first.store(false, Ordering::SeqCst);
    assert_eq!(
        vm.refresh_and_fill(30, true, |_| true).await.unwrap().len(),
        30
    );
}

#[tokio::test]
async fn overlapping_fill_waits_for_the_running_page() {
    // '더 보기'를 빨리 두 번 누르면 두 번째 호출이 진행 중인 load_more 에 막혀 30개만 돌려줬다.
    let api = Arc::new(FakeApi::default());
    let vm = AllBroadcastsViewModel::new(api.clone());
    vm.reload().await;
    api.hold_more.store(true, Ordering::SeqCst);
    let v1 = vm.clone();
    let first = tokio::spawn(async move { v1.fill_to(54).await });
    wait_flag(&api.holding_more).await;
    let v2 = vm.clone();
    let second = tokio::spawn(async move {
        v2.fill_to(54).await;
        v2.read().feed.len()
    });
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    assert!(
        !second.is_finished(),
        "앞 호출이 받는 중인데 덜 찬 목록으로 끝났다"
    );
    api.hold_more.store(false, Ordering::SeqCst);
    api.release_more.notify_waiters();
    first.await.unwrap();
    assert_eq!(second.await.unwrap(), 54);
}

#[tokio::test]
async fn refresh_skips_the_response_cache_but_first_open_may_use_it() {
    // ⌘R·자동 새로고침(reload)이 응답 캐시를 읽어 60초~10분 동안 옛 목록을 돌려줬다.
    let api = Arc::new(FakeApi::default());
    let vm = AllBroadcastsViewModel::new(api.clone());
    vm.load_initial_if_needed().await;
    vm.reload().await;
    assert_eq!(*api.bypass_calls.lock().unwrap(), vec![false, true]);
}

#[tokio::test]
async fn paging_loads_more_and_dedupes() {
    let api = Arc::new(FakeApi::default());
    let vm = AllBroadcastsViewModel::new(api.clone());
    vm.load_initial_if_needed().await;
    vm.load_initial_if_needed().await;
    assert_eq!(api.first_page_calls.load(Ordering::SeqCst), 1);
    {
        let s = vm.read();
        assert_eq!(s.state, LoadState::Loaded);
        assert_eq!(s.page_count(), 1);
        assert!(s.has_next_page());
        assert!(s.feed_freshness().caption.is_none());
    }
    vm.next_display_page().await;
    let s = vm.read();
    assert_eq!(s.feed.len(), 54, "겹친 25~30 은 한 번만 남는다");
    assert_eq!(s.page, 1);
    assert_eq!(s.current_page_items().len(), 24);
    assert_eq!(s.display_page_count(), 3);
}

#[tokio::test]
async fn refresh_first_page_only_when_pristine() {
    let api = Arc::new(FakeApi::default());
    let vm = AllBroadcastsViewModel::new(api.clone());
    assert!(
        !vm.refresh_first_page_if_pristine().await,
        "idle 이면 받지 않는다"
    );
    vm.reload().await;
    assert!(vm.refresh_first_page_if_pristine().await);
    vm.go_to_page(1).await;
    assert!(!vm.refresh_first_page_if_pristine().await);
}

#[tokio::test(start_paused = true)]
async fn search_debounces_and_pages() {
    let api = Arc::new(FakeApi::default());
    let vm = AllBroadcastsViewModel::new(api.clone());
    vm.set_mode(AllBroadcastsMode::Search);
    assert!(vm.lock().consume_pending_search_focus());
    assert!(!vm.lock().consume_pending_search_focus());
    vm.update_search_query("a");
    assert_eq!(vm.read().search_state, LoadState::Idle);
    vm.update_search_query("롤 ");
    vm.update_search_query("롤토");
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(
        api.searches.lock().unwrap().as_slice(),
        &[("롤토".to_string(), 0)],
        "디바운스 안의 이전 입력은 검색하지 않는다"
    );
    {
        let s = vm.read();
        assert_eq!(s.search_state, LoadState::Loaded);
        assert_eq!(s.display_items().len(), 30);
        assert!(s.search_can_load_more);
    }
    vm.go_to_display_page(2).await;
    {
        let s = vm.read();
        assert_eq!(s.search_results.len(), 65);
        assert_eq!(s.search_page, 2);
        assert!(!s.search_can_load_more);
    }
    vm.update_search_query("");
    let s = vm.read();
    assert!(s.search_results.is_empty() && s.search_state == LoadState::Idle);
}

/// [57차 R] 먼저 끝난 낡은 검색이 새 검색의 `is_searching` 을 내리지 않는다.
#[tokio::test]
async fn stale_search_response_keeps_newer_search_spinner() {
    let api = Arc::new(FakeApi::default());
    api.hold_search.store(true, Ordering::SeqCst);
    let vm = AllBroadcastsViewModel::new(api.clone());
    vm.set_mode(AllBroadcastsMode::Search);
    let a = {
        let vm = vm.clone();
        tokio::spawn(async move { vm.perform_search("가나".into()).await })
    };
    for _ in 0..1000 {
        if api.holding_searches.load(Ordering::SeqCst) == 1 {
            break;
        }
        tokio::task::yield_now().await;
    }
    let b = {
        let vm = vm.clone();
        tokio::spawn(async move { vm.perform_search("다라".into()).await })
    };
    for _ in 0..1000 {
        if api.holding_searches.load(Ordering::SeqCst) == 2 {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(api.holding_searches.load(Ordering::SeqCst), 2);
    // 먼저 기다린 A 만 풀어 준다(Notify 는 먼저 기다린 쪽부터 깨운다).
    api.release_search.notify_one();
    a.await.unwrap();
    assert!(
        vm.read().is_searching,
        "낡은 응답이 새 검색의 스피너를 내렸다"
    );
    api.release_search.notify_one();
    b.await.unwrap();
    assert!(!vm.read().is_searching);
}

/// 40차(network N21 · 감사 0357-NETWORK05): 빈 커서 `{}` 와 방금 보낸 것과 같은 커서는 다음 쪽으로 받지 않는다 — 예전엔
/// 받아들여 첫 쪽·같은 쪽을 다시 받고 '더 보기'가 남았다.
struct CursorApi {
    first_next: LivePageCursor,
    more_next: LivePageCursor,
}

fn cursor_page(ids: std::ops::RangeInclusive<i64>, next: LivePageCursor) -> PagedContent<LiveInfo> {
    let data: Vec<LiveInfo> = ids.map(|i| LiveInfo::new(i, format!("live-{i}"))).collect();
    PagedContent::new(
        data.len() as i64,
        None,
        data,
        Some(LivePageInfo::new(Some(next), None)),
    )
}

#[async_trait]
impl AllBroadcastsApi for CursorApi {
    async fn top_lives_with_age(
        &self,
        _size: i64,
        _bypass_cache: bool,
    ) -> Result<AgedResponse<PagedContent<LiveInfo>>, String> {
        Ok(AgedResponse {
            value: cursor_page(1..=30, self.first_next),
            fetched_at: Utc::now(),
            is_stale: false,
        })
    }
    async fn top_lives(
        &self,
        _size: i64,
        _c: Option<i64>,
        _l: Option<i64>,
    ) -> Result<PagedContent<LiveInfo>, String> {
        Ok(cursor_page(31..=60, self.more_next))
    }
    async fn search_lives(
        &self,
        _keyword: &str,
        _offset: i64,
        _size: i64,
    ) -> Result<SearchResult<LiveInfo>, String> {
        Err("없음".into())
    }
}

#[tokio::test]
async fn pass40_n21_empty_or_repeated_cursor_is_not_a_next_page() {
    let empty = LivePageCursor::default();
    let vm = AllBroadcastsViewModel::new(Arc::new(CursorApi {
        first_next: empty,
        more_next: empty,
    }));
    vm.reload().await;
    assert!(!vm.read().can_load_more, "빈 커서를 다음 쪽으로 받았다");

    let c = LivePageCursor {
        concurrent_user_count: Some(10),
        live_id: Some(30),
    };
    let vm = AllBroadcastsViewModel::new(Arc::new(CursorApi {
        first_next: c,
        more_next: c,
    }));
    vm.reload().await;
    assert!(vm.read().can_load_more);
    vm.load_more().await;
    assert_eq!(vm.read().feed.len(), 60);
    assert!(!vm.read().can_load_more, "같은 커서를 다음 쪽으로 받았다");
}
