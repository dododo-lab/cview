//! 개인 데이터 — 즐겨찾기·최근 시청·채널 메모.

use cview_core::models::ChannelInfo;
use serde::Serialize;
use tauri::State;

use super::following::emit_social_changed;
use super::store_err;
use crate::commands::{CmdResult, CommandError};
use crate::state::AppServices;

// MARK: - 개인 데이터

/// 즐겨찾기·최근 시청 한 줄.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedChannelDto {
    pub channel_id: String,
    pub channel_name: String,
    pub channel_image_url: Option<String>,
    pub is_favorite: bool,
    /// 유닉스 밀리초.
    pub last_watched: Option<i64>,
}

impl From<&cview_persistence::models::ChannelListData> for SavedChannelDto {
    fn from(c: &cview_persistence::models::ChannelListData) -> Self {
        Self {
            channel_id: c.channel_id.clone(),
            channel_name: c.channel_name.clone(),
            channel_image_url: c.image_url.clone().filter(|u| !u.is_empty()),
            is_favorite: c.is_favorite,
            last_watched: c.last_watched.map(|d| d.timestamp_millis()),
        }
    }
}

fn channel_stub(channel_id: &str, name: Option<String>, image: Option<String>) -> ChannelInfo {
    let mut info = ChannelInfo::new(channel_id, name.unwrap_or_default());
    info.channel_image_url = image.and_then(|u| url::Url::parse(&u).ok());
    info
}

#[tauri::command]
pub async fn favorite_set(
    window: tauri::WebviewWindow,
    services: State<'_, AppServices>,
    channel_id: String,
    favorite: bool,
    channel_name: Option<String>,
    channel_image_url: Option<String>,
) -> CmdResult<bool> {
    let store = services
        .data_store
        .as_ref()
        .ok_or_else(|| CommandError("저장소를 열 수 없습니다".into()))?;
    let info = channel_stub(&channel_id, channel_name, channel_image_url);
    let saved = store
        .set_favorite(&channel_id, favorite, Some(&info))
        .map_err(store_err)?;
    emit_social_changed(&window, &channel_id, "favorite", favorite);
    Ok(saved)
}

#[tauri::command]
pub async fn favorites_list(services: State<'_, AppServices>) -> CmdResult<Vec<SavedChannelDto>> {
    let Some(store) = &services.data_store else {
        return Ok(Vec::new());
    };
    Ok(store
        .fetch_favorite_items()
        .map_err(store_err)?
        .iter()
        .map(SavedChannelDto::from)
        .collect())
}

#[tauri::command]
pub async fn recent_channels(
    services: State<'_, AppServices>,
    limit: Option<usize>,
) -> CmdResult<Vec<SavedChannelDto>> {
    let Some(store) = &services.data_store else {
        return Ok(Vec::new());
    };
    Ok(store
        .fetch_recent_items(limit.unwrap_or(20).clamp(1, 100))
        .map_err(store_err)?
        .iter()
        .map(SavedChannelDto::from)
        .collect())
}

/// 최근 시청 기록 지우기.
#[tauri::command]
pub async fn recent_channels_clear(services: State<'_, AppServices>) -> CmdResult<()> {
    if let Some(store) = &services.data_store {
        store.clear_all_last_watched().map_err(store_err)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn memo_set(
    services: State<'_, AppServices>,
    channel_id: String,
    memo: String,
    channel_name: Option<String>,
    channel_image_url: Option<String>,
) -> CmdResult<()> {
    let store = services
        .data_store
        .as_ref()
        .ok_or_else(|| CommandError("저장소를 열 수 없습니다".into()))?;
    let info = channel_stub(&channel_id, channel_name, channel_image_url);
    store
        .save_memo_creating(&info, memo.trim())
        .map_err(store_err)
}
