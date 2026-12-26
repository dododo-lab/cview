//! VOD 재생·이어 보기·나중에 보기 — 원본 VODPlayerView / VODStreamResolver / VODPlaybackProgressStore.
//!
//! 재생은 WebView `<video>` 의 기본 HLS 로 한다(CDN CORS 를 피하려 hls.js 대신). 여기서는 재생 주소·
//! 화질 목록·이어 볼 위치를 돌려주고, 진행 위치를 저장한다.

use std::collections::{HashMap, HashSet};

use cview_player::vod::VodStreamResolver;
use serde::Serialize;
use tauri::State;

use super::{CmdResult, CommandError};
use crate::state::AppServices;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VodQualityDto {
    pub name: String,
    pub resolution: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VodPlayDto {
    pub video_no: i64,
    pub title: String,
    pub stream_url: String,
    pub duration: f64,
    pub qualities: Vec<VodQualityDto>,
    pub channel_id: Option<String>,
    pub channel_name: String,
    pub thumbnail_url: Option<String>,
    pub read_count: i64,
    pub publish_date: Option<String>,
    /// 이어 볼 위치(초). 거의 끝까지 봤으면 0.
    pub resume_at: f64,
    pub watch_later: bool,
}

/// 이어 보기 위치 — 끝 30초 안이나 앞 10초 안이면 처음부터.
pub fn resume_position(last: f64, duration: f64) -> f64 {
    if !last.is_finite() || last < 10.0 {
        return 0.0;
    }
    if duration > 0.0 && last > duration - 30.0 {
        return 0.0;
    }
    last
}

/// `refresh` — '다시 시도'·오래된 주소 새로 받기. 40차(network N54): 상세 캐시(60초)를 건너뛰고 재생 주소를 새로 받는다 —
/// 예전엔 60초 안의 다시 시도가 방금 실패한(만료된) 주소를 캐시에서 그대로 받았다.
#[tauri::command]
pub async fn vod_play(
    services: State<'_, AppServices>,
    video_no: i64,
    refresh: Option<bool>,
) -> CmdResult<VodPlayDto> {
    if refresh.unwrap_or(false) {
        services.api.forget_vod_detail(video_no);
    }
    let resolver = VodStreamResolver::new(services.api.clone());
    let info = resolver
        .resolve_vod(video_no)
        .await
        .map_err(|e| CommandError(format!("다시보기를 재생할 수 없습니다: {e}")))?;
    let duration = info.duration.as_secs_f64();
    let (resume_at, watch_later) = match &services.data_store {
        Some(store) => (
            store
                .fetch_vod_playback(video_no)
                .ok()
                .flatten()
                .map(|p| resume_position(p.last_position_sec, duration))
                .unwrap_or(0.0),
            store.contains_vod_watch_later(video_no).unwrap_or(false),
        ),
        None => (0.0, false),
    };
    Ok(VodPlayDto {
        video_no,
        title: info.title,
        stream_url: info.stream_url.to_string(),
        duration,
        qualities: info
            .qualities
            .iter()
            .map(|q| VodQualityDto {
                name: q.name.clone(),
                resolution: q.resolution.clone(),
                url: q.url.to_string(),
            })
            .collect(),
        channel_id: info.channel_id,
        channel_name: info.channel_name,
        thumbnail_url: info.thumbnail_url_string,
        read_count: info.read_count,
        publish_date: info.publish_date.map(|d| d.to_rfc3339()),
        resume_at,
        watch_later,
    })
}

/// 재생 위치 저장(이어 보기).
#[tauri::command]
pub async fn vod_progress_save(
    services: State<'_, AppServices>,
    video_no: i64,
    position: f64,
    duration: f64,
    title: String,
    channel_name: String,
    thumbnail_url: Option<String>,
) -> CmdResult<()> {
    if let Some(store) = &services.data_store {
        store
            .record_vod_playback(
                video_no,
                position.max(0.0),
                duration.max(0.0),
                &title,
                &channel_name,
                thumbnail_url.as_deref(),
            )
            .map_err(|e| CommandError(format!("저장소 오류: {e}")))?;
    }
    Ok(())
}

/// 이어 보기에서 지우기.
#[tauri::command]
pub async fn vod_progress_remove(services: State<'_, AppServices>, video_no: i64) -> CmdResult<()> {
    if let Some(store) = &services.data_store {
        store
            .remove_vod_playback(video_no)
            .map_err(|e| CommandError(format!("저장소 오류: {e}")))?;
    }
    Ok(())
}

/// 다시보기 카드 '본 만큼' 막대 — 한 번에 물을 수 있는 영상 수 상한(목록 한 화면·더 보기 몇 쪽 분량).
pub(crate) const VOD_PROGRESS_MAP_LIMIT: usize = 100;

/// 저장된 재생 위치 — 카드 막대용(초).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VodProgressDto {
    pub position: f64,
    pub duration: f64,
}

/// 영상 번호들의 저장된 재생 위치 — 기록이 있고 조금이라도 본 것만, 키는 videoNo 문자열.
/// 같은 번호는 한 번만, 앞에서부터 `VOD_PROGRESS_MAP_LIMIT` 개까지만 읽는다. 읽기 실패한 번호는 빠진다.
pub(crate) fn vod_progress_entries(
    store: &cview_persistence::DataStore,
    video_nos: &[i64],
) -> HashMap<String, VodProgressDto> {
    let mut seen = HashSet::new();
    let mut out = HashMap::new();
    for &no in video_nos
        .iter()
        .filter(|n| seen.insert(**n))
        .take(VOD_PROGRESS_MAP_LIMIT)
    {
        let Ok(Some(p)) = store.fetch_vod_playback(no) else {
            continue;
        };
        if !p.last_position_sec.is_finite() || p.last_position_sec <= 0.0 {
            continue;
        }
        let duration = if p.duration_sec.is_finite() {
            p.duration_sec.max(0.0)
        } else {
            0.0
        };
        out.insert(
            no.to_string(),
            VodProgressDto {
                position: p.last_position_sec,
                duration,
            },
        );
    }
    out
}

/// 다시보기 카드들의 본 위치를 한 번에 — 채널 다시보기 탭·검색 다시보기 결과가 카드를 그린 뒤 막대만 채운다.
#[tauri::command]
pub async fn vod_progress_map(
    services: State<'_, AppServices>,
    video_nos: Vec<i64>,
) -> CmdResult<HashMap<String, VodProgressDto>> {
    let Some(store) = &services.data_store else {
        return Ok(HashMap::new());
    };
    Ok(vod_progress_entries(store, &video_nos))
}

/// 이어 보기·나중에 보기 한 줄.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VodShelfItemDto {
    pub video_no: i64,
    pub title: String,
    pub channel_name: String,
    pub thumbnail_url: Option<String>,
    pub duration: f64,
    /// 이어 보기면 본 위치(초), 나중에 보기면 0.
    pub position: f64,
}

#[tauri::command]
pub async fn vod_continue_list(
    services: State<'_, AppServices>,
    limit: Option<usize>,
) -> CmdResult<Vec<VodShelfItemDto>> {
    let Some(store) = &services.data_store else {
        return Ok(Vec::new());
    };
    Ok(store
        .fetch_recent_vod_playback(limit.unwrap_or(20).clamp(1, 100))
        .map_err(|e| CommandError(format!("저장소 오류: {e}")))?
        .into_iter()
        .map(|p| VodShelfItemDto {
            video_no: p.video_no,
            title: p.video_title,
            channel_name: p.channel_name,
            thumbnail_url: p.thumbnail_url_string,
            duration: p.duration_sec,
            position: p.last_position_sec,
        })
        .collect())
}

#[tauri::command]
pub async fn vod_watch_later_set(
    services: State<'_, AppServices>,
    video_no: i64,
    on: bool,
    title: Option<String>,
    channel_name: Option<String>,
    thumbnail_url: Option<String>,
    duration: Option<f64>,
) -> CmdResult<()> {
    let Some(store) = &services.data_store else {
        return Err(CommandError("저장소를 열 수 없습니다".into()));
    };
    let result = if on {
        store.add_vod_watch_later(
            video_no,
            title.as_deref().unwrap_or(""),
            channel_name.as_deref().unwrap_or(""),
            thumbnail_url.as_deref(),
            duration.unwrap_or(0.0),
        )
    } else {
        store.remove_vod_watch_later(video_no)
    };
    result.map_err(|e| CommandError(format!("저장소 오류: {e}")))
}

/// 보관함 › 나중에 보기 목록 상한. 담기에는 상한이 없어, 예전 100 이면 101번째부터 먼저 담은 영상이 목록에서
/// 사라졌는데 그 영상 화면은 '담음'으로 보였다(꺼낼 길이 없음).
pub(crate) const WATCH_LATER_LIST_LIMIT: usize = 10_000;

#[tauri::command]
pub async fn vod_watch_later_list(
    services: State<'_, AppServices>,
) -> CmdResult<Vec<VodShelfItemDto>> {
    let Some(store) = &services.data_store else {
        return Ok(Vec::new());
    };
    Ok(store
        .fetch_vod_watch_later(WATCH_LATER_LIST_LIMIT)
        .map_err(|e| CommandError(format!("저장소 오류: {e}")))?
        .into_iter()
        .map(|p| VodShelfItemDto {
            video_no: p.video_no,
            title: p.video_title,
            channel_name: p.channel_name,
            thumbnail_url: p.thumbnail_url_string,
            duration: p.duration_sec,
            position: 0.0,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    /// 나중에 보기가 100개를 넘어도 목록에 모두 나온다.
    #[test]
    fn watch_later_list_limit_keeps_more_than_one_hundred() {
        let dir = tempfile::tempdir().unwrap();
        let store = cview_persistence::DataStore::open(dir.path().join("cview.sqlite")).unwrap();
        for i in 0..150 {
            store
                .add_vod_watch_later(i, "영상", "채널", None, 60.0)
                .unwrap();
        }
        assert_eq!(
            store
                .fetch_vod_watch_later(super::WATCH_LATER_LIST_LIMIT)
                .unwrap()
                .len(),
            150
        );
    }
    use super::*;

    /// 본 기록만, 같은 번호는 한 번, 상한까지만 — 키는 videoNo 문자열.
    #[test]
    fn vod_progress_entries_returns_watched_only_with_cap() {
        let dir = tempfile::tempdir().unwrap();
        let store = cview_persistence::DataStore::open(dir.path().join("cview.sqlite")).unwrap();
        store
            .record_vod_playback(1, 120.0, 600.0, "영상", "채널", None)
            .unwrap();
        store
            .record_vod_playback(2, 0.0, 600.0, "영상", "채널", None)
            .unwrap();
        store
            .record_vod_playback(3, 590.0, 600.0, "영상", "채널", None)
            .unwrap();
        let map = vod_progress_entries(&store, &[1, 1, 2, 3, 4]);
        assert_eq!(map.len(), 2);
        let one = map.get("1").map(|p| (p.position, p.duration));
        assert_eq!(one, Some((120.0, 600.0)));
        assert!(!map.contains_key("2"), "0초 기록은 막대를 그리지 않는다");
        assert_eq!(map.get("3").map(|p| p.position), Some(590.0));
        assert!(!map.contains_key("4"));

        for i in 10..(10 + VOD_PROGRESS_MAP_LIMIT as i64 + 20) {
            store
                .record_vod_playback(i, 30.0, 60.0, "영상", "채널", None)
                .unwrap();
        }
        let many: Vec<i64> = (10..(10 + VOD_PROGRESS_MAP_LIMIT as i64 + 20)).collect();
        assert_eq!(
            vod_progress_entries(&store, &many).len(),
            VOD_PROGRESS_MAP_LIMIT
        );
    }

    #[test]
    fn resume_skips_start_and_end() {
        assert_eq!(resume_position(5.0, 600.0), 0.0);
        assert_eq!(resume_position(580.0, 600.0), 0.0);
        assert_eq!(resume_position(300.0, 600.0), 300.0);
        assert_eq!(resume_position(f64::NAN, 600.0), 0.0);
        assert_eq!(resume_position(300.0, 0.0), 300.0);
    }
}
