//! 팔로우 바꾸기·팔로우 변경 알림·팔로잉 전체·팔로우 채널 다시보기 피드.

use cview_core::models::search::VodInfo;
use serde::Serialize;
use tauri::State;

use crate::commands::{CmdResult, CommandError};
use crate::state::AppServices;

#[tauri::command]
pub async fn channel_follow(
    window: tauri::WebviewWindow,
    services: State<'_, AppServices>,
    channel_id: String,
    follow: bool,
) -> CmdResult<()> {
    if !services.auth.is_authenticated() {
        return Err(CommandError("팔로우하려면 로그인이 필요합니다".into()));
    }
    if follow {
        services.api.follow(&channel_id).await?;
    } else {
        services.api.unfollow(&channel_id).await?;
    }
    services.following.invalidate_reuse();
    emit_social_changed(&window, &channel_id, "following", follow);
    Ok(())
}

/// 팔로우·즐겨찾기가 바뀌었다고 모든 창에 알린다 — 예전엔 바꾼 창 안에서만 알려, 다른 창(메인·플레이어·채팅 창)은
/// 옛 상태(별·하트)를 계속 보여 주고 누르면 이미 바뀐 쪽으로 같은 요청을 한 번 더 보냈다. `origin` 으로 보낸 창은 거른다.
pub(super) fn emit_social_changed(
    window: &tauri::WebviewWindow,
    channel_id: &str,
    key: &str,
    on: bool,
) {
    let _ = tauri::Emitter::emit(
        window,
        "social://changed",
        social_changed_payload(window.label(), channel_id, key, on),
    );
}

/// `social://changed` 내용. 순수 함수.
pub fn social_changed_payload(
    origin: &str,
    channel_id: &str,
    key: &str,
    on: bool,
) -> serde_json::Value {
    serde_json::json!({ "origin": origin, "channelId": channel_id, key: on })
}

// MARK: - 팔로잉 전체·다시보기 피드

/// 팔로우 채널 한 줄(오프라인 포함).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowedChannelDto {
    pub channel_id: String,
    pub channel_name: String,
    pub channel_image_url: Option<String>,
    pub is_live: bool,
    pub live_title: Option<String>,
    pub viewer_count: Option<i64>,
    pub category_name: Option<String>,
    pub verified: bool,
    /// 인증 마크 종류(`"partner"` · `"challenger"` · `"official"`).
    pub badge: Option<&'static str>,
    /// 팔로우한 날짜 원문(`2024-02-19 23:28:11`, KST) — 응답에 없으면 None.
    pub follow_date: Option<String>,
    /// 라이브 알림을 켰는가 — 응답에 없으면 None.
    pub notification: Option<bool>,
}

/// 팔로우한 채널 전체 — 원본 FollowingChannelSidebar/DenseRow 의 바탕.
#[tauri::command]
pub async fn following_channels_all(
    services: State<'_, AppServices>,
    refresh: Option<bool>,
) -> CmdResult<Vec<FollowedChannelDto>> {
    if !services.auth.is_authenticated() {
        return Err(CommandError("로그인이 필요합니다".into()));
    }
    let page = services
        .api
        .fetch_following_rows(refresh.unwrap_or(false))
        .await?;
    Ok(page
        .rows
        .iter()
        .map(|r| {
            let live = r.list_live_info.as_ref();
            FollowedChannelDto {
                channel_id: r.channel_id.clone(),
                channel_name: r.channel_name.clone(),
                channel_image_url: r.channel_image_url.clone().filter(|u| !u.is_empty()),
                is_live: r.is_live,
                live_title: live.and_then(|l| l.live_title.clone()),
                viewer_count: live.and_then(|l| l.concurrent_user_count),
                category_name: live.and_then(|l| l.live_category_value.clone()),
                verified: r.verified,
                badge: r.verified_badge.as_deref().and_then(crate::dto::badge_kind),
                follow_date: r.follow.follow_date.clone(),
                notification: r.follow.notification,
            }
        })
        .collect())
}

/// 팔로우 채널 최신 다시보기를 모아 최신순으로 — 원본 VODFeedAggregator(간소화).
#[tauri::command]
pub async fn following_vods(
    services: State<'_, AppServices>,
    channels: Option<usize>,
    per_channel: Option<i64>,
) -> CmdResult<Vec<VodInfo>> {
    if !services.auth.is_authenticated() {
        return Err(CommandError("로그인이 필요합니다".into()));
    }
    let page = services.api.fetch_following_rows(false).await?;
    let ids: Vec<String> = page
        .rows
        .iter()
        .take(channels.unwrap_or(24).clamp(1, 60))
        .map(|r| r.channel_id.clone())
        .collect();
    let per = per_channel.unwrap_or(3).clamp(1, 10);
    let mut all = Vec::new();
    let mut succeeded = 0usize;
    let mut first_error = None;
    for chunk in ids.chunks(6) {
        let futs = chunk
            .iter()
            .map(|id| services.api.vod_list(id, 0, per, true));
        for res in futures_util::future::join_all(futs).await {
            match res {
                Ok(res) => {
                    succeeded += 1;
                    all.extend(res.data);
                }
                Err(e) => {
                    first_error.get_or_insert(e);
                }
            }
        }
    }
    // 39차(network N05): 채널마다 전부 실패했으면 빈 목록이 아니라 오류다 — 예전엔 오류를 버려 '다시보기 없음'으로 보였고,
    // 보관함이 그 빈 성공을 60초 동안 다시 썼다. 일부만 실패하면 받은 것을 보여 준다(예전과 같다).
    if succeeded == 0
        && let Some(e) = first_error
    {
        return Err(e.into());
    }
    all.sort_by_key(|v| std::cmp::Reverse(v.publish_date));
    Ok(all)
}
