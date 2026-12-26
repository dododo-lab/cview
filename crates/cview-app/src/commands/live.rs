//! 라이브 목록·검색·채널/라이브 상세 명령.

use cview_app_core::caching::following_store::to_live_channel_item;
use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex, PoisonError};

use cview_app_core::viewmodels::all_broadcasts::LoadState;
use cview_app_core::viewmodels::search::{SearchScope, merge_search_lives, sort_channels};
use cview_core::error::ApiError;
use cview_core::models::search::SearchType;
use cview_core::models::{ChannelInfo, LiveChannelItem, LiveInfo, LiveStatus};
use cview_core::utils::following_poll::FollowingPollReason;
use tauri::State;

use super::{CmdResult, CommandError};
use crate::dto::{
    ChannelDto, LiveCardDto, LiveDetailDto, SearchClipsDto, SearchResultsDto, following_live_cards,
    live_cards,
};
use crate::state::AppServices;

/// 인기 라이브 기본 개수.
pub const POPULAR_DEFAULT_SIZE: i64 = 50;
/// 검색 결과 개수(채널·라이브 각각) 상한.
pub const SEARCH_PAGE_SIZE: usize = 24;
/// 채널 추가 서랍의 전체 찾기 — 라이브를 받아 볼 방송 중인 검색 채널 수 상한.
const LIVE_LOOKUP_CHANNELS: usize = 6;

/// 검색어 정리 — 앞뒤 공백 제거, 비면 `None`.
pub fn normalize_keyword(raw: &str) -> Option<String> {
    let k = raw.trim();
    // 100자로 자른 끝이 공백이면 다시 다듬는다 — 검색 상태는 다듬은 값을 기억해, 끝 공백이 남으면 클립 '더 보기'가
    // 늘 "검색어가 바뀌었습니다"였다.
    (!k.is_empty()).then(|| {
        k.chars()
            .take(100)
            .collect::<String>()
            .trim_end()
            .to_string()
    })
}

/// 팔로잉 중 방송 중인 채널. 로그인이 필요하다.
///
/// app-core `FollowingStore` 폴 — 화면 진입은 60초 안의 결과를 재사용하고, 새로고침은 수동 폴이다.
#[tauri::command]
pub async fn following_lives(
    services: State<'_, AppServices>,
    refresh: Option<bool>,
) -> CmdResult<Vec<LiveCardDto>> {
    if !services.auth.is_authenticated() {
        return Err(CommandError("로그인이 필요합니다".into()));
    }
    let reason = if refresh.unwrap_or(false) {
        FollowingPollReason::Manual {
            invalidate_thumbnails: false,
        }
    } else {
        FollowingPollReason::ScreenEntry
    };
    let mut polled = services.following.poll(reason).await;
    // 결과도 오류도 없으면 계정 경계에서 취소된 조회다 — 오류 화면 대신 새 계정으로 한 번 더 받는다(68차)
    if polled.is_none()
        && services
            .following_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none()
    {
        polled = services.following.poll(reason).await;
    }
    match polled {
        Some(result) => {
            // 39차(core B07): 방송 중인 행만 화면 모델로 바꾼다 — 예전엔 오프라인 수백 개도 복제한 뒤 버렸다.
            let items: Vec<LiveChannelItem> = result
                .channels
                .iter()
                .filter(|c| c.is_live)
                .map(to_live_channel_item)
                .collect();
            Ok(following_live_cards(&items))
        }
        None => {
            let error = services
                .following_error
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            Err(match error {
                Some(e) => e.into(),
                None => CommandError("팔로잉 목록을 불러오지 못했습니다".into()),
            })
        }
    }
}

/// 인기 라이브를 다시 받지 않고 그대로 내줄 수 있는 시간.
const POPULAR_REUSE_SECS: i64 = 55;

/// 받은 지 오래된 인기 목록인가. 예전엔 한 번 받으면(앱 시작 때 미리 받기) 사용자가 ⌘R 을 누를 때까지
/// 다시 받지 않아, 자동 새로고침·화면 다시 들어오기가 시작 때 목록(끝난 방송·옛 시청자 수)을 계속 보여 줬다.
fn popular_is_stale(
    fetched_at: Option<chrono::DateTime<chrono::Utc>>,
    now: chrono::DateTime<chrono::Utc>,
) -> bool {
    // 40차(correctness X41): 벽시계가 뒤로 가 받은 시각이 미래면(나이 음수) 나이를 모르니 오래된 것으로 본다 — 예전엔
    // 시계가 되돌아간 만큼 재사용 기한이 늘었다.
    fetched_at.is_some_and(|t| {
        let age = (now - t).num_seconds();
        !(0..POPULAR_REUSE_SECS).contains(&age)
    })
}

/// 첫 페이지 새로 받기가 실패한 뒤 자동으로 다시 받지 않는 시간(초). 직접 새로고침(⌘R)은 막지 않는다.
const POPULAR_FAILURE_RETRY_SECS: i64 = 10;

/// 인기 라이브 첫 페이지를 새로 받을지. 40차(network N11): 방금(10초 안) 새로 받기가 실패했으면, 오류 상태이거나 목록이
/// 오래됐어도 자동 경로(홈·카테고리·사이드바·메뉴 막대가 차례를 기다리던 호출)는 다시 받지 않는다 — 예전엔 503 이면
/// 기다리던 호출마다 같은 요청(재시도 포함)을 되풀이했다.
fn popular_should_reload(
    refresh: bool,
    errored: bool,
    fetched_at: Option<chrono::DateTime<chrono::Utc>>,
    failed_at: Option<chrono::DateTime<chrono::Utc>>,
    now: chrono::DateTime<chrono::Utc>,
) -> bool {
    if refresh {
        return true;
    }
    let recently_failed = failed_at
        .is_some_and(|t| (0..POPULAR_FAILURE_RETRY_SECS).contains(&(now - t).num_seconds()));
    !recently_failed && (errored || popular_is_stale(fetched_at, now))
}

/// 인기 라이브 (시청자 순) — app-core `AllBroadcastsViewModel` 의 첫 페이지.
#[tauri::command]
pub async fn popular_lives(
    services: State<'_, AppServices>,
    size: Option<i64>,
    refresh: Option<bool>,
) -> CmdResult<Vec<LiveCardDto>> {
    let size = size.unwrap_or(POPULAR_DEFAULT_SIZE).clamp(1, 300) as usize;
    let refresh = refresh.unwrap_or(false);
    // 새로 받기·채우기·읽기를 한 차례로(겹친 호출은 차례를 기다린다) — 첫 페이지보다 많이 원하면 다음 커서를 더 받는다.
    let feed = services
        .popular
        .refresh_and_fill(size, refresh, |s| {
            popular_should_reload(
                refresh,
                matches!(s.state, LoadState::Error(_)),
                s.feed_fetched_at,
                s.feed_failed_at,
                chrono::Utc::now(),
            )
        })
        .await
        .map_err(CommandError)?;
    Ok(live_cards(&feed))
}

/// 인기 라이브에 다음 쪽이 남았는가 — '더 보기'가 한 줄도 더 받지 못했을 때 화면이 끝(단추 숨김)과 잠깐 실패(단추 유지)를
/// 가른다. `popular_lives` 는 다음 쪽 요청이 실패해도 오류 없이 있던 만큼만 돌려준다.
#[tauri::command]
pub fn popular_has_more(services: State<'_, AppServices>) -> bool {
    services.popular.read().can_load_more
}

/// 채널 + 라이브 + 클립 통합 검색 — app-core `SearchViewModel`(15초 결과 캐시·최근 검색어 포함).
///
/// 라이브는 방송 중인 검색 채널이 먼저(라이브 검색 API 가 채널 이름으로는 찾지 못한다), 클립은 검색한
/// 채널의 것이다. 구역별 실패는 `errors` 로 알리고, 채널·라이브가 둘 다 실패해야 명령이 실패한다.
#[tauri::command]
pub async fn search(
    services: State<'_, AppServices>,
    keyword: String,
) -> CmdResult<SearchResultsDto> {
    let Some(keyword) = normalize_keyword(&keyword) else {
        return Ok(SearchResultsDto {
            keyword: String::new(),
            channels: Vec::new(),
            lives: Vec::new(),
            clips: Vec::new(),
            has_more_clips: false,
            errors: BTreeMap::new(),
        });
    };
    let vm = &services.search;
    vm.set_query(keyword.clone());
    vm.perform_search(false).await;
    let st = vm.read();
    let channel_error = st.bucket_errors.get(&SearchType::Channel);
    let live_error = st.bucket_errors.get(&SearchType::Live);
    if let (Some(e), Some(_)) = (channel_error, live_error) {
        return Err(CommandError(e.clone()));
    }
    Ok(SearchResultsDto {
        keyword,
        channels: st
            .channel_results
            .iter()
            .take(SEARCH_PAGE_SIZE)
            .map(ChannelDto::from)
            .collect(),
        lives: search_live_cards(&st.merged_live_results()),
        clips: st.clip_results.clone(),
        has_more_clips: st.has_more_clips,
        errors: bucket_errors(&st.bucket_errors),
    })
}

/// 채널 추가 서랍 찾기의 차례(창별) — 같은 창에서 새 찾기가 시작되면 오르고, 앞 찾기는 남은 요청을 보내지 않는다.
/// 창마다 따로 세어, 멀티채팅 창의 찾기가 메인 창의 찾기를 취소하지 않는다.
static LIVE_LOOKUP_TURNS: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(Mutex::default);

/// 이 창의 찾기 차례를 하나 올리고 돌려준다.
fn next_lookup_turn(window: &str) -> u64 {
    let mut turns = LIVE_LOOKUP_TURNS
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let turn = turns.entry(window.to_string()).or_default();
    *turn += 1;
    *turn
}

/// 이 차례가 아직 이 창의 마지막 찾기인가.
fn is_current_lookup(window: &str, turn: u64) -> bool {
    LIVE_LOOKUP_TURNS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(window)
        == Some(&turn)
}

/// 지금 방송 중인 채널만 빠르게 찾기 — 채널 추가 서랍용.
///
/// [`search`] 와 달리 다시보기·클립을 받지 않고, 검색 화면의 상태·최근 검색어도 건드리지 않는다(서랍에서 친 글자가
/// 검색 화면 결과를 바꾸지 않게). 방송 중인 검색 채널이 먼저, 그다음 라이브 검색 결과다. 일부가 실패했는데 찾은 것도
/// 없으면 '없음'이 아니라 오류로 알린다([`lookup_outcome`]).
#[tauri::command]
pub async fn search_live_channels(
    window: tauri::WebviewWindow,
    services: State<'_, AppServices>,
    keyword: String,
) -> CmdResult<Vec<LiveCardDto>> {
    let Some(keyword) = normalize_keyword(&keyword) else {
        return Ok(Vec::new());
    };
    let turn = next_lookup_turn(window.label());
    let api = &services.api;
    let size = SEARCH_PAGE_SIZE as i64;
    let (channels, lives) = futures_util::join!(
        api.search_channels(&keyword, 0, size),
        api.search_lives(&keyword, 0, size),
    );
    let mut failed: Option<ApiError> = None;
    let mut note = |what: &str, e: ApiError| {
        tracing::warn!("채널 추가 찾기 — {what} 실패: {e}");
        failed.get_or_insert(e);
    };
    let channels = channels.map(|r| r.data).unwrap_or_else(|e| {
        note("채널 검색", e);
        Vec::new()
    });
    let lives = lives.map(|r| r.data).unwrap_or_else(|e| {
        note("라이브 검색", e);
        Vec::new()
    });
    // 그사이 새로 찾기 시작했으면 버려질 라이브 조회로 요청 차례를 차지하지 않는다.
    if !is_current_lookup(window.label(), turn) {
        return Err(ApiError::Cancelled.into());
    }
    let targets = live_lookup_targets(channels, &keyword);
    let asked = targets.into_iter().map(|channel| async move {
        let live = api.live_detail(&channel.channel_id, false).await;
        (channel, live)
    });
    let mut channel_lives = Vec::new();
    for (channel, live) in futures_util::future::join_all(asked).await {
        match live {
            Ok(mut live) if live.status == LiveStatus::Open => {
                live.channel.get_or_insert(channel);
                channel_lives.push(live);
            }
            // 내용이 비어 온 채널은 방송 기록이 없는 것이다
            Ok(_) | Err(ApiError::EmptyContent) => {}
            Err(e) => note("채널 라이브 조회", e),
        }
    }
    lookup_outcome(merge_search_lives(&channel_lives, &lives), failed)
        .map(|found| search_live_cards(&found))
        .map_err(Into::into)
}

/// 찾은 것이 있으면 일부가 실패했어도 그것을, 하나도 없는데 실패가 있었으면 오류를 — '방송이 없습니다'로 잘못 알리지 않게.
fn lookup_outcome(
    found: Vec<LiveInfo>,
    failed: Option<ApiError>,
) -> Result<Vec<LiveInfo>, ApiError> {
    match failed {
        Some(e) if found.is_empty() => Err(e),
        _ => Ok(found),
    }
}

/// 라이브를 받아 볼 검색 채널 — 방송 중인 채널만, 이름이 가까운 순으로 [`LIVE_LOOKUP_CHANNELS`] 개.
fn live_lookup_targets(mut channels: Vec<ChannelInfo>, keyword: &str) -> Vec<ChannelInfo> {
    channels.retain(|c| c.open_live);
    sort_channels(&mut channels, keyword);
    channels.truncate(LIVE_LOOKUP_CHANNELS);
    channels
}

/// 검색 클립 더 보기 — 처음엔 비슷한 채널까지 넓히고, 그다음은 각 채널의 다음 쪽(커서)을 받는다.
#[tauri::command]
pub async fn search_more_clips(
    services: State<'_, AppServices>,
    keyword: String,
) -> CmdResult<SearchClipsDto> {
    let Some(keyword) = normalize_keyword(&keyword) else {
        return Err(CommandError("검색어가 없습니다".into()));
    };
    let vm = &services.search;
    if vm.read().completed_search_query() != Some(keyword.as_str()) {
        // 그사이 다른 검색어로 바뀌었다 — 그 결과에 이 검색어 클립을 섞지 않는다.
        return Err(CommandError("검색어가 바뀌었습니다".into()));
    }
    let before = vm.read().clip_results.len();
    vm.on_scope_changed(SearchScope::Clip).await;
    if vm.read().clip_results.len() == before {
        vm.load_more().await;
    }
    let st = vm.read();
    Ok(SearchClipsDto {
        clips: st.clip_results.clone(),
        has_more: st.has_more_clips,
        error: st.bucket_errors.get(&SearchType::Clip).cloned(),
    })
}

/// 검색 라이브 카드 — 합친 순서를 지키고 [`SEARCH_PAGE_SIZE`] 개까지.
fn search_live_cards(lives: &[LiveInfo]) -> Vec<LiveCardDto> {
    let mut cards = live_cards(lives);
    cards.truncate(SEARCH_PAGE_SIZE);
    cards
}

/// 버킷 오류 → `{ "channel" | "live" | "video" | "clip": 문구 }`.
fn bucket_errors(errors: &HashMap<SearchType, String>) -> BTreeMap<String, String> {
    errors
        .iter()
        .map(|(ty, e)| {
            (
                SearchScope::from_search_type(*ty).raw_value().to_string(),
                e.clone(),
            )
        })
        .collect()
}

#[tauri::command]
pub async fn channel_info(
    services: State<'_, AppServices>,
    channel_id: String,
) -> CmdResult<ChannelDto> {
    let info = services.api.channel_info(&channel_id).await?;
    Ok(ChannelDto::from(&info))
}

#[tauri::command]
pub async fn live_detail(
    services: State<'_, AppServices>,
    channel_id: String,
    refresh: Option<bool>,
) -> CmdResult<LiveDetailDto> {
    let info = services
        .api
        .live_detail(&channel_id, refresh.unwrap_or(false))
        .await?;
    Ok(LiveDetailDto::from_live_info(&info, &channel_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 새 찾기는 같은 창의 앞 찾기만 밀어낸다.
    #[test]
    fn live_lookup_turns_are_per_window() {
        let a = next_lookup_turn("test-a");
        let b = next_lookup_turn("test-b");
        assert!(is_current_lookup("test-a", a) && is_current_lookup("test-b", b));
        let a2 = next_lookup_turn("test-a");
        assert!(!is_current_lookup("test-a", a) && is_current_lookup("test-a", a2));
        assert!(is_current_lookup("test-b", b));
    }

    /// 일부가 실패하고 찾은 것이 없으면 오류, 하나라도 찾았으면 찾은 것.
    #[test]
    fn live_lookup_reports_failure_only_when_nothing_was_found() {
        assert!(lookup_outcome(Vec::new(), None).is_ok_and(|l| l.is_empty()));
        assert!(matches!(
            lookup_outcome(Vec::new(), Some(ApiError::InvalidResponse)),
            Err(ApiError::InvalidResponse)
        ));
        let one = vec![LiveInfo::new(1, "방송")];
        assert!(lookup_outcome(one, Some(ApiError::InvalidResponse)).is_ok_and(|l| l.len() == 1));
    }

    /// 채널 추가 서랍 찾기 — 꺼진 채널은 라이브를 묻지 않고, 이름이 가까운 채널부터 상한까지만 묻는다.
    #[test]
    fn live_lookup_asks_only_for_open_channels_up_to_the_limit() {
        let channel = |id: usize, name: &str, open: bool| {
            let mut c = ChannelInfo::new(id.to_string(), name.to_string());
            c.open_live = open;
            c
        };
        let mut channels = vec![channel(0, "릴카", false)];
        channels.extend((1..=10).map(|i| channel(i, &format!("{i}번째 릴카 팬"), true)));
        channels.push(channel(99, "릴카", true));
        let targets = live_lookup_targets(channels, "릴카");
        assert_eq!(targets.len(), LIVE_LOOKUP_CHANNELS);
        assert_eq!(targets[0].channel_id, "99", "이름이 같은 채널이 먼저");
        assert!(targets.iter().all(|c| c.open_live));
    }

    /// 40차(network N11 · 감사 0357-NETWORK02): 방금 새로 받기가 실패했으면 자동 경로는 10초 동안 다시 받지 않는다(직접
    /// 새로고침은 받는다). 그 뒤엔 예전처럼 오류·오래된 목록이면 다시 받는다.
    #[test]
    fn pass40_n11_recent_popular_failure_is_not_retried_by_every_waiting_call() {
        let now = chrono::Utc::now();
        let ago = |s: i64| Some(now - chrono::Duration::seconds(s));
        assert!(!popular_should_reload(false, true, None, ago(1), now));
        assert!(!popular_should_reload(false, false, ago(120), ago(1), now));
        assert!(popular_should_reload(true, true, None, ago(1), now));
        assert!(popular_should_reload(false, true, None, ago(11), now));
        assert!(popular_should_reload(false, false, ago(120), ago(30), now));
        assert!(popular_should_reload(false, true, None, None, now));
        assert!(!popular_should_reload(false, false, ago(10), None, now));
        // 실패 시각이 미래(시계 역행)면 막지 않는다.
        assert!(popular_should_reload(
            false,
            true,
            None,
            Some(now + chrono::Duration::seconds(60)),
            now
        ));
    }

    /// 40차(correctness X41 · 감사 0608-05): 시계가 뒤로 가 받은 시각이 미래가 되면 오래된 것으로 본다.
    #[test]
    fn pass40_x41_future_fetch_time_is_stale() {
        let now = chrono::Utc::now();
        assert!(popular_is_stale(
            Some(now + chrono::Duration::hours(1)),
            now
        ));
    }

    #[test]
    fn popular_list_is_refetched_after_the_reuse_window() {
        let now = chrono::Utc::now();
        assert!(
            !popular_is_stale(None, now),
            "아직 받지 않았으면 첫 받기 경로가 맡는다"
        );
        assert!(!popular_is_stale(
            Some(now - chrono::Duration::seconds(30)),
            now
        ));
        assert!(popular_is_stale(
            Some(now - chrono::Duration::seconds(61)),
            now
        ));
        assert!(popular_is_stale(
            Some(now - chrono::Duration::hours(1)),
            now
        ));
    }

    #[test]
    fn keyword_normalization() {
        assert_eq!(normalize_keyword("  "), None);
        // 100번째 글자가 공백이면 끝 공백 없이
        let k = normalize_keyword(&format!("{} b", "a".repeat(99))).unwrap();
        assert_eq!(k, "a".repeat(99));
        assert_eq!(normalize_keyword("  풍월량 "), Some("풍월량".into()));
        assert_eq!(
            normalize_keyword(&"가".repeat(300))
                .unwrap()
                .chars()
                .count(),
            100
        );
    }
}
