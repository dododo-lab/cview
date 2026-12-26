//! 메뉴 동작·아이콘 달기([`install`])·1분 주기 팔로잉 갱신.

use std::collections::HashSet;
use std::time::Duration;

use cview_app_core::caching::following_store::to_live_channel_item;
use cview_core::utils::following_poll::FollowingPollReason;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

use super::hub::{TrayHub, build_menu, invalidate, main_hidden, request_quit, sync};
use super::model::{LiveEntry, TrayModel, help_menu_action, menu_spec};
use super::window::{hide_main, show_main};
use super::{LIVE_PREFIX, TRAY_ID, icon_image, icon_px, lock};
use crate::state::AppServices;

fn on_menu<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if let Some(channel_id) = id.strip_prefix(LIVE_PREFIX) {
        crate::tray_popover::hide(app);
        crate::system::handle_urls(app, [format!("cview://live?channelId={channel_id}")]);
        return;
    }
    match id {
        "tray-multilive" => {
            crate::tray_popover::hide(app);
            crate::system::handle_urls(app, ["cview://multilive".to_string()]);
        }
        "tray-now" => {
            crate::tray_popover::hide(app);
            show_main(app);
            crate::tray_popover::send_main_control(
                app,
                serde_json::json!({ "kind": "show-now-playing" }),
            );
        }
        "tray-toggle" => {
            if main_hidden(app) {
                crate::tray_popover::hide(app);
                show_main(app);
            } else {
                hide_main(app);
            }
        }
        "tray-mute" => {
            // OS 가 체크 표시를 먼저 뒤집는다. 메인 창이 숨어 있거나 초점이 없어도 동작하게 직접 보낸다.
            crate::tray_popover::send_main_control(app, serde_json::json!({ "kind": "mute" }));
            invalidate(app, true, false);
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                sync(&app);
            });
        }
        "tray-settings" => {
            crate::tray_popover::hide(app);
            show_main(app);
            crate::tray_popover::send_main_control(
                app,
                serde_json::json!({ "kind": "navigate", "route": "settings" }),
            );
        }
        "tray-update" => {
            crate::tray_popover::hide(app);
            show_main(app);
            crate::tray_popover::send_main_control(
                app,
                serde_json::json!({ "kind": "check-update" }),
            );
        }
        "tray-quit" => {
            request_quit(app);
        }
        "tray-contact" => {
            let url = format!("mailto:{}", crate::menu::CONTACT_EMAIL);
            if let Err(e) = crate::commands::content::open_url(&url) {
                tracing::warn!("문의 메일을 열지 못함: {}", e.0);
            }
        }
        "tray-repo" => {
            if let Err(e) = crate::commands::content::open_url(crate::menu::REPO_URL) {
                tracing::warn!("저장소를 열지 못함: {}", e.0);
            }
        }
        other => {
            if let Some(action) = help_menu_action(other) {
                crate::tray_popover::hide(app);
                show_main(app);
                crate::tray_popover::send_main_control(
                    app,
                    serde_json::json!({ "kind": "menu", "id": action }),
                );
            }
        }
    }
}

/// 트레이 아이콘을 달고 갱신 작업을 띄운다.
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    app.manage(TrayHub::default());
    let menu = build_menu(app, &menu_spec(&TrayModel::default()))?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("CView")
        .menu(&menu)
        // macOS 왼쪽 클릭은 드롭다운 팝오버(tray_popover.rs), Windows 왼쪽 클릭은 창 열기. 오른쪽 클릭(⌃클릭)은 기본 메뉴.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                rect,
                position,
                ..
            } = event
            {
                #[cfg(target_os = "macos")]
                crate::tray_popover::toggle_from_tray(tray.app_handle(), rect, position);
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = (rect, position);
                    show_main(tray.app_handle());
                }
            }
        });
    if let Some(icon) = icon_image(false, icon_px(app)) {
        builder = builder.icon_templated(icon);
    } else if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    sync(app);

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(8)).await;
        loop {
            refresh(&handle).await;
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
    });
    Ok(())
}

/// 팔로잉 방송·즐겨찾기를 다시 읽는다.
async fn refresh(app: &AppHandle) {
    refresh_generic(app).await;
}

pub(super) async fn refresh_generic<R: Runtime>(app: &AppHandle<R>) {
    let services = app.state::<AppServices>();
    let logged_in = services.auth.is_authenticated();
    let mut polled: Option<Vec<LiveEntry>> = None;
    if logged_in
        && let Some(result) = services
            .following
            .poll(FollowingPollReason::ScreenEntry)
            .await
    {
        let favorites: HashSet<String> = services
            .data_store
            .as_ref()
            .and_then(|s| s.fetch_favorite_items().ok())
            .map(|v| v.into_iter().map(|c| c.channel_id).collect())
            .unwrap_or_default();
        let mut items: Vec<_> = result
            .channels
            .iter()
            .map(to_live_channel_item)
            .filter(|i| i.is_live)
            .collect();
        items.sort_by_key(|i| std::cmp::Reverse(i.viewer_count));
        polled = Some(
            items
                .into_iter()
                .map(|i| LiveEntry {
                    favorite: favorites.contains(&i.channel_id),
                    channel_id: i.channel_id,
                    name: i.channel_name,
                    category: i.category_name,
                    viewers: i.viewer_count,
                })
                .collect(),
        );
    }
    // 폴을 기다리는 사이 로그아웃했을 수 있다 — 그때 `on_auth_changed` 가 비운 목록을 낡은 '로그인함'으로 덮으면
    // 트레이가 다음 주기(최대 60초)까지 로그인 상태 문구('방송 중인 팔로잉 없음')로 되돌아갔다.
    let (logged_in, polled) =
        settle_after_poll(logged_in, services.auth.is_authenticated(), polled);
    let Some(hub) = app.try_state::<TrayHub>() else {
        return;
    };
    {
        let mut m = lock(&hub.model);
        m.logged_in = logged_in;
        m.lives = next_lives(std::mem::take(&mut m.lives), logged_in, polled);
    }
    sync(app);
}

/// 다음 트레이 방송 목록 — 로그아웃이면 비우고, 폴이 실패·취소(None)면 앞 목록을 그대로 둔다. 예전엔 한 번 실패
/// (Wi-Fi 전환·깨어남·5xx)에 메뉴가 '방송 중인 팔로잉 없음'이 되고 아이콘 숫자·Dock 배지가 다음 주기까지 사라졌다. 순수 함수.
pub(super) fn next_lives(
    previous: Vec<LiveEntry>,
    logged_in: bool,
    polled: Option<Vec<LiveEntry>>,
) -> Vec<LiveEntry> {
    if !logged_in {
        return Vec::new();
    }
    polled.unwrap_or(previous)
}

/// 폴 뒤 로그인 상태를 다시 맞춘다 — 폴 전후 모두 로그인일 때만 그 결과를 쓴다. 순수 함수.
pub(super) fn settle_after_poll(
    before: bool,
    after: bool,
    polled: Option<Vec<LiveEntry>>,
) -> (bool, Option<Vec<LiveEntry>>) {
    if before && after {
        (true, polled)
    } else {
        (after, None)
    }
}
