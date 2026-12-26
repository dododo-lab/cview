//! 시스템 알림 한 건(멘션 알림·알림 시험)과 알림 권한.

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::commands::{CmdResult, CommandError};
use crate::state::AppServices;

/// 방금 보낸 알림(제목·본문)과 시각 — 같은 채널 채팅을 두 창(메인 무대 + 채팅 창·플레이어 창)에 열어 두면
/// 멘션 한 건이 창마다 한 번씩, 같은 알림 두 개로 떴다.
static RECENT_NOTIFICATIONS: Mutex<Vec<(String, std::time::Instant)>> = Mutex::new(Vec::new());
const NOTIFY_DEDUP_WINDOW: Duration = Duration::from_secs(5);

/// 같은 알림을 `NOTIFY_DEDUP_WINDOW` 안에 이미 보냈으면 true(아니면 기록하고 false).
pub(super) fn notification_is_duplicate(key: &str, now: std::time::Instant) -> bool {
    let mut recent = RECENT_NOTIFICATIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    recent.retain(|(_, at)| now.saturating_duration_since(*at) < NOTIFY_DEDUP_WINDOW);
    if recent.iter().any(|(k, _)| k == key) {
        return true;
    }
    recent.push((key.to_owned(), now));
    false
}

/// 시스템 알림 한 건(멘션 알림 등). 설정 '알림 사용'을 끄면 보내지 않는다(`force` — 설정의 '알림 시험'만) —
/// 예전엔 멘션 알림이 이 스위치를 보지 않아, 메뉴 막대·설정에서 알림을 꺼도 멘션마다 알림이 떴다.
#[tauri::command]
pub fn notify_send(
    app: AppHandle,
    title: String,
    body: String,
    force: Option<bool>,
) -> CmdResult<()> {
    if !force.unwrap_or(false) {
        if !app
            .state::<AppServices>()
            .settings
            .general()
            .notifications_enabled
        {
            return Ok(());
        }
        if notification_is_duplicate(&format!("{title}\u{1f}{body}"), std::time::Instant::now()) {
            return Ok(());
        }
    }
    // [64차] 메뉴 막대로 숨긴 동안의 알림 — 눌러 앱이 활성화되면 창을 다시 연다(tray::observe_activation)
    crate::tray::note_notification_shown();
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| CommandError(e.to_string()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyPermissionDto {
    pub state: String,
}

/// 알림 권한 상태·요청.
#[tauri::command]
pub fn notify_permission(app: AppHandle, request: Option<bool>) -> CmdResult<NotifyPermissionDto> {
    let n = app.notification();
    let state = if request.unwrap_or(false) {
        n.request_permission()
    } else {
        n.permission_state()
    }
    .map_err(|e| CommandError(e.to_string()))?;
    Ok(NotifyPermissionDto {
        state: format!("{state:?}").to_lowercase(),
    })
}
