//! 채널 화면 — 채널 상세·정보 탭 묶음·채널 다시보기·클립·커뮤니티 글.

use chrono::Utc;
use cview_core::models::ChannelInfo;
use cview_core::models::community::{ChannelPost, ChannelPostItem};
use cview_core::models::live::LiveStatus;
use cview_core::models::search::{ClipInfo, ClipListPage, VodInfo};
use serde::Serialize;
use tauri::State;

use super::{PageDto, page_start};
use crate::commands::CmdResult;
use crate::state::AppServices;

/// 채널 상세 — 채널 정보 + 내 즐겨찾기·메모.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelDetailDto {
    pub channel: ChannelInfo,
    pub is_favorite: bool,
    pub memo: String,
    /// 방송 중이면 라이브 제목·시청자 등.
    pub live: Option<crate::dto::LiveDetailDto>,
}

#[tauri::command]
pub async fn channel_detail(
    services: State<'_, AppServices>,
    channel_id: String,
    refresh: Option<bool>,
) -> CmdResult<ChannelDetailDto> {
    channel_detail_for(&services, channel_id, refresh.unwrap_or(false)).await
}

/// `refresh` — 직접 새로고침(⌘R)·'다시 시도'. 방송 상태(라이브 상세)의 60초 캐시를 건너뛴다 — 예전엔 ⌘R 을 눌러도
/// 방금 끝난 방송에 LIVE·'라이브 보기'가, 방금 켠 방송엔 꺼진 화면이 최대 1분 남았다.
pub(crate) async fn channel_detail_for(
    services: &AppServices,
    channel_id: String,
    refresh: bool,
) -> CmdResult<ChannelDetailDto> {
    // 방송 중인지는 채널 정보의 `openLive` 가 아니라 라이브 상세(60초 캐시)로 본다 — 채널 정보는 5분(묵은 값은 1시간까지)
    // 캐시라, 방송이 막 시작된 채널 화면에 LIVE·'라이브 보기'가 몇 분씩 없었다. 둘을 함께 받아 기다리는 시간은 같다.
    let (channel, live) = tokio::join!(
        services.api.channel_info(&channel_id),
        services.api.live_detail(&channel_id, refresh)
    );
    let channel = channel?;
    let live = live_or_status_fallback(live, || services.api.live_status(&channel_id))
        .await
        .filter(|l| l.status == LiveStatus::Open)
        .map(|l| crate::dto::LiveDetailDto::from_live_info(&l, &channel_id));
    let (is_favorite, memo) = match &services.data_store {
        Some(store) => (
            store.is_favorite(&channel_id).unwrap_or(false),
            store.fetch_memo(&channel_id).unwrap_or_default(),
        ),
        None => (false, String::new()),
    };
    Ok(ChannelDetailDto {
        channel,
        is_favorite,
        memo,
        live,
    })
}

/// 40차(network N03): 라이브 상세가 실패하면(5xx·끊김) 가벼운 방송 상태(`live-status`)로 한 번 더 확인한다 — 예전엔
/// 상세 실패를 `None`(확인된 오프라인)과 같이 다뤄, 방송 중인 채널 화면에 LIVE·'라이브 보기'가 없었다. 둘 다 실패하면
/// 예전처럼 `None`.
pub(super) async fn live_or_status_fallback<F, Fut>(
    detail: Result<cview_core::models::LiveInfo, cview_core::error::ApiError>,
    status: F,
) -> Option<cview_core::models::LiveInfo>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<
            Output = Result<cview_core::models::LiveInfo, cview_core::error::ApiError>,
        >,
{
    match detail {
        Ok(info) => Some(info),
        Err(e) => {
            tracing::debug!("채널 화면: 라이브 상세 실패({e}) — 방송 상태로 확인한다");
            status().await.ok()
        }
    }
}

/// 채널 정보 탭의 이 앱 시청 요약.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelWatchDto {
    pub total_seconds: f64,
    pub last30_seconds: f64,
    pub session_count: usize,
    pub first_watched_at: Option<String>,
    pub last_watched_at: Option<String>,
    pub top_category: Option<String>,
}

impl From<cview_persistence::store::watch_history_sync::ChannelWatchSummary> for ChannelWatchDto {
    fn from(s: cview_persistence::store::watch_history_sync::ChannelWatchSummary) -> Self {
        Self {
            total_seconds: s.total_seconds,
            last30_seconds: s.last30_seconds,
            session_count: s.session_count,
            first_watched_at: s.first_watched_at.map(|d| d.to_rfc3339()),
            last_watched_at: s.last_watched_at.map(|d| d.to_rfc3339()),
            top_category: s.top_category,
        }
    }
}

/// 로그인한 시청자의 이 채널 팔로우 상태.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFollowDto {
    pub following: bool,
    /// 팔로우한 시각(RFC 3339, KST) — 응답에 없으면 `None`.
    pub follow_date: Option<String>,
}

/// 치지직 `followDate`(`2024-02-19 23:28:11`, KST) → `2024-02-19T23:28:11+09:00`. 형식이 다르면 `None`.
pub fn kst_to_rfc3339(raw: &str) -> Option<String> {
    let t = chrono::NaiveDateTime::parse_from_str(raw.trim(), "%Y-%m-%d %H:%M:%S").ok()?;
    let kst = chrono::FixedOffset::east_opt(9 * 3600)?;
    Some(t.and_local_timezone(kst).single()?.to_rfc3339())
}

/// 채널 정보 탭 묶음 — 각 칸은 따로 실패한다(`None` = 못 받음/해당 없음).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelOverviewDto {
    /// 방송 중이 아니면 마지막 방송(제목·카테고리·시작·종료·시청자).
    pub last_live: Option<crate::dto::LiveDetailDto>,
    /// 최근 다시보기 몇 개 — `None` 이면 불러오지 못했다.
    pub recent_vods: Option<Vec<VodInfo>>,
    pub vod_total: Option<i64>,
    /// 인기 클립(조회수 순) 몇 개 — `None` 이면 불러오지 못했다.
    pub popular_clips: Option<Vec<ClipInfo>>,
    /// 이 앱에서 본 기록 — 저장소가 없으면 `None`.
    pub watch: Option<ChannelWatchDto>,
    /// 팔로우 상태 — 비로그인이거나 받지 못하면 `None`.
    pub follow: Option<ChannelFollowDto>,
}

const OVERVIEW_VODS: i64 = 4;
const OVERVIEW_CLIPS: i64 = 6;

#[tauri::command]
pub async fn channel_overview(
    services: State<'_, AppServices>,
    channel_id: String,
) -> CmdResult<ChannelOverviewDto> {
    let api = &services.api;
    let logged_in = services.auth.is_authenticated();
    let last_live = async {
        api.live_detail(&channel_id, false)
            .await
            .ok()
            .filter(|l| l.status != LiveStatus::Open && (l.live_id > 0 || !l.live_title.is_empty()))
            .map(|l| crate::dto::LiveDetailDto::from_live_info(&l, &channel_id))
    };
    let vods = api.vod_list(&channel_id, 0, OVERVIEW_VODS, false);
    let clips = api.clip_list_popular(&channel_id, OVERVIEW_CLIPS);
    let follow = async {
        if !logged_in {
            return None;
        }
        let s = api.channel_follow_status(&channel_id).await.ok()?;
        Some(ChannelFollowDto {
            following: s.following?,
            follow_date: s.follow_date.as_deref().and_then(kst_to_rfc3339),
        })
    };
    // 내 시청 요약은 이 채널의 기록을 모두 읽는다 — 비동기 작업자를 세우지 않게 따로, 나머지와 함께 받는다.
    let watch = async {
        let store = services.data_store.clone()?;
        let id = channel_id.clone();
        tokio::task::spawn_blocking(move || store.channel_watch_summary(&id, Utc::now()).ok())
            .await
            .ok()?
            .map(ChannelWatchDto::from)
    };
    let (last_live, vods, clips, follow, watch) =
        tokio::join!(last_live, vods, clips, follow, watch);
    let (recent_vods, vod_total) = match vods {
        Ok(p) => (Some(p.data), p.total_count),
        Err(_) => (None, None),
    };
    let popular_clips = clips.ok().map(|mut p| {
        p.data.truncate(OVERVIEW_CLIPS as usize);
        p.data
    });
    Ok(ChannelOverviewDto {
        last_live,
        recent_vods,
        vod_total,
        popular_clips,
        watch,
        follow,
    })
}

#[tauri::command]
pub async fn channel_vods(
    services: State<'_, AppServices>,
    channel_id: String,
    page: Option<i64>,
    size: Option<i64>,
) -> CmdResult<PageDto<VodInfo>> {
    let size = size.unwrap_or(24).clamp(1, 50);
    let page = page.unwrap_or(0).max(0);
    let res = services
        .api
        .vod_list(&channel_id, page, size, false)
        .await?;
    Ok(PageDto::new(
        res.data,
        res.total_count,
        page_start(page, size),
        size,
    ))
}

/// 커서로 넘기는 페이지 응답 — 다음 쪽은 `next_cursor` 로 요청하고, 없으면 마지막 쪽이다.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorPageDto<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

impl From<ClipListPage> for CursorPageDto<ClipInfo> {
    fn from(p: ClipListPage) -> Self {
        // 빈 쪽이면 커서가 남아 있어도 멈춘다(같은 빈 요청을 되풀이하지 않게).
        let next_cursor = p.next_clip_uid.filter(|_| !p.data.is_empty());
        Self {
            has_more: next_cursor.is_some(),
            items: p.data,
            next_cursor,
        }
    }
}

/// 채널 클립 — 서버가 `page` 를 무시하므로 앞 쪽 응답의 `nextCursor`(clipUID)로 넘긴다. `None` 이면 첫 쪽.
#[tauri::command]
pub async fn channel_clips(
    services: State<'_, AppServices>,
    channel_id: String,
    cursor: Option<String>,
    size: Option<i64>,
    popular: Option<bool>,
) -> CmdResult<CursorPageDto<ClipInfo>> {
    let size = size.unwrap_or(24).clamp(1, 50);
    let cursor = cursor.filter(|c| !c.is_empty());
    let res = services
        .api
        .clip_list_page_sorted(
            &channel_id,
            cursor.as_deref(),
            size,
            popular.unwrap_or(false),
        )
        .await?;
    Ok(res.into())
}

/// 채널 커뮤니티 글 — `page` 는 0부터, 한 쪽 10개(서버 고정). 커뮤니티를 닫은 채널은 빈 목록.
#[tauri::command]
pub async fn channel_posts(
    services: State<'_, AppServices>,
    channel_id: String,
    page: Option<i64>,
) -> CmdResult<PageDto<ChannelPost>> {
    let size = cview_networking::CHANNEL_POSTS_PAGE_SIZE;
    let page = page.unwrap_or(0).max(0);
    let start = page_start(page, size);
    let res = services.api.channel_posts(&channel_id, start).await?;
    let (data, raw_len, total) = res
        .comments
        .map(|c| (c.data, c.raw_len, c.total_count))
        .unwrap_or_default();
    // 가린 글(지움·비밀)과 읽지 못한 원소를 빼기 전, 서버가 준 원본 행 수로 다음 쪽을 판단한다.
    let has_more = PageDto::new(vec![(); raw_len], total, start, size).has_more;
    Ok(PageDto {
        items: data
            .into_iter()
            .filter_map(ChannelPostItem::into_post)
            .collect(),
        total_count: total,
        has_more,
    })
}
