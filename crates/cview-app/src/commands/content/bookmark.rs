//! 스트림 북마크 — 추가·목록·삭제·메모.

use chrono::Utc;
use cview_core::models::live::LiveStatus;
use serde::Serialize;
use tauri::State;

use super::store_err;
use crate::commands::{CmdResult, CommandError};
use crate::state::AppServices;

/// 스트림 북마크.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkDto {
    pub id: String,
    pub channel_id: String,
    pub channel_name: String,
    pub live_title: String,
    pub category_name: Option<String>,
    pub thumbnail_url: Option<String>,
    /// 유닉스 밀리초.
    pub captured_at: i64,
    /// 북마크 시점의 방송 경과 초.
    pub live_uptime: f64,
    pub note: Option<String>,
}

impl From<&cview_persistence::models::StreamBookmarkData> for BookmarkDto {
    fn from(b: &cview_persistence::models::StreamBookmarkData) -> Self {
        Self {
            id: b.id.clone(),
            channel_id: b.channel_id.clone(),
            channel_name: b.channel_name.clone(),
            live_title: b.live_title.clone(),
            category_name: b.category_name.clone(),
            thumbnail_url: b.thumbnail_url.clone(),
            captured_at: b.captured_at.timestamp_millis(),
            live_uptime: b.live_uptime,
            note: b.note.clone(),
        }
    }
}

/// 지금 방송을 북마크한다(방송 경과 시간 포함).
#[tauri::command]
pub async fn bookmark_add(
    services: State<'_, AppServices>,
    channel_id: String,
    note: Option<String>,
    behind_seconds: Option<f64>,
) -> CmdResult<BookmarkDto> {
    let store = services
        .data_store
        .as_ref()
        .ok_or_else(|| CommandError("저장소를 열 수 없습니다".into()))?;
    // 캐시를 건너뛰고 지금 상태를 본다 — 예전엔 끝난 방송(종료 화면·오프라인 채널)에서도 북마크가 저장됐고, 경과 시간이 그 방송
    // 시작부터 지금까지(며칠이 되기도)로 적혔다.
    let live = services.api.live_detail(&channel_id, true).await?;
    if live.status != LiveStatus::Open {
        return Err(CommandError("방송 중이 아니라 북마크할 수 없습니다".into()));
    }
    let uptime = live
        .open_date
        .map(|d| (Utc::now() - d).num_milliseconds() as f64 / 1000.0)
        .unwrap_or(0.0);
    // 보던 자리는 라이브 끝보다 재생 지연(수 초)·되감기(최대 30분)만큼 앞이다 — 예전엔 언제나 '지금 방송 경과'로 적어, 되감아 보던
    // 장면을 북마크하면 그만큼 뒤 지점이 남았다. 이상한 값(음수·NaN·방송 경과보다 큼)은 버린다.
    let behind = behind_seconds
        .filter(|b| b.is_finite() && *b > 0.0)
        .unwrap_or(0.0)
        .min(uptime.max(0.0));
    let uptime = (uptime - behind).max(0.0);
    let name = live
        .channel
        .as_ref()
        .map(|c| c.channel_name.clone())
        .unwrap_or_default();
    let thumb = live.resolved_live_image_url().map(|u| u.to_string());
    let saved = store
        .save_bookmark(
            &channel_id,
            &name,
            &live.live_title,
            live.live_category_value.as_deref(),
            thumb.as_deref(),
            uptime,
            note.as_deref().filter(|n| !n.trim().is_empty()),
        )
        .map_err(store_err)?;
    Ok(BookmarkDto::from(&saved))
}

/// 보관함 › 북마크 목록 상한. 저장에는 상한이 없어, 예전 200 이면 201번째부터 오래된 북마크가 보관함에서 사라지고
/// 개수도 200 에 멈췄다(통계의 북마크 수는 전체). 화면이 실제로 다 그릴 수 있는 넉넉한 값으로 둔다.
pub(crate) const BOOKMARK_LIST_LIMIT: usize = 10_000;

#[tauri::command]
pub async fn bookmarks_list(services: State<'_, AppServices>) -> CmdResult<Vec<BookmarkDto>> {
    let Some(store) = &services.data_store else {
        return Ok(Vec::new());
    };
    Ok(store
        .fetch_bookmarks(BOOKMARK_LIST_LIMIT)
        .map_err(store_err)?
        .iter()
        .map(BookmarkDto::from)
        .collect())
}

#[tauri::command]
pub async fn bookmark_delete(services: State<'_, AppServices>, id: String) -> CmdResult<()> {
    if let Some(store) = &services.data_store {
        store.delete_bookmark(&id).map_err(store_err)?;
    }
    Ok(())
}

/// 북마크 메모 — 빈 글이면 지운다. 바뀐 북마크를 돌려준다.
#[tauri::command]
pub async fn bookmark_set_note(
    services: State<'_, AppServices>,
    id: String,
    note: Option<String>,
) -> CmdResult<BookmarkDto> {
    let store = services
        .data_store
        .as_ref()
        .ok_or_else(|| CommandError("저장소를 열지 못했습니다".into()))?;
    store
        .set_bookmark_note(&id, note.as_deref())
        .map_err(store_err)?
        .as_ref()
        .map(BookmarkDto::from)
        .ok_or_else(|| CommandError("북마크를 찾지 못했습니다".into()))
}
