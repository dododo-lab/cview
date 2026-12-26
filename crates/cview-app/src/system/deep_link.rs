//! 딥 링크(SYS-06)·단일 인스턴스(SYS-07) — `cview://…` 를 파싱해 화면으로 넘기고, 준비 전 링크는 쌓아 둔다.

use std::sync::Mutex;

use cview_app_core::actions::cview_action::LiveOpenMode;
use cview_app_core::navigation::deep_link::DeepLink;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

pub const DEEP_LINK_OPEN: &str = "deeplink://open";

/// 프런트 준비 전에 들어온 딥 링크.
#[derive(Default)]
pub struct PendingDeepLinks(pub Mutex<Vec<Value>>);

/// 딥 링크 → 프런트 페이로드. 순수 함수.
pub fn deep_link_payload(link: &DeepLink) -> Value {
    match link {
        DeepLink::Live { channel_id, mode } => json!({
            "kind": "live",
            "channelId": channel_id,
            "mode": match mode {
                LiveOpenMode::Watch => "watch",
                LiveOpenMode::Multi => "multi",
                LiveOpenMode::ChatOnly => "chatonly",
            },
        }),
        DeepLink::Channel { channel_id } => json!({ "kind": "channel", "channelId": channel_id }),
        DeepLink::Following { mode } => json!({
            "kind": "following",
            "mode": mode.as_ref().and_then(|m| serde_json::to_value(m).ok()),
        }),
        DeepLink::Popular { tab } => json!({
            "kind": "popular",
            "tab": tab.map(|t| t.token()),
        }),
        DeepLink::MultiLive => json!({ "kind": "multilive" }),
        DeepLink::Home => json!({ "kind": "home" }),
        DeepLink::Search { query } => json!({ "kind": "search", "query": query }),
        DeepLink::Clip { uid } => json!({ "kind": "clip", "uid": uid }),
        DeepLink::Login => json!({ "kind": "login" }),
    }
}

fn focus_main<R: Runtime>(app: &AppHandle<R>) {
    // 메뉴 막대·알림 영역으로 숨겨 둔 창도(Dock 아이콘까지 숨겼으면 그것도) 되돌린다.
    crate::tray::show_main(app);
}

/// URL 문자열들을 딥 링크로 처리한다. 프런트가 준비 전이면 쌓는다.
pub fn handle_urls<R: Runtime>(app: &AppHandle<R>, urls: impl IntoIterator<Item = String>) {
    let payloads: Vec<Value> = urls
        .into_iter()
        .filter_map(|u| DeepLink::parse(&u))
        .map(|l| deep_link_payload(&l))
        .collect();
    if payloads.is_empty() {
        return;
    }
    focus_main(app);
    if let Some(p) = app.try_state::<PendingDeepLinks>() {
        p.0.lock()
            .unwrap_or_else(|e| e.into_inner())
            .extend(payloads.iter().cloned());
    }
    for p in payloads {
        let _ = app.emit(DEEP_LINK_OPEN, p);
    }
}

/// 두 번째 실행 — 기존 창을 앞으로, 인자 속 `cview://` 를 넘긴다.
pub fn on_second_instance<R: Runtime>(app: &AppHandle<R>, argv: Vec<String>) {
    focus_main(app);
    handle_urls(
        app,
        second_instance_links(argv, cfg!(any(windows, target_os = "linux"))),
    );
}

/// 두 번째 실행 인자에서 여기서 처리할 `cview://` 링크. Windows·Linux 에서는 single-instance 의 deep-link 기능이
/// 우리 콜백보다 먼저 `handle_cli_arguments` 로 '인자가 링크 하나뿐'인 경우를 `on_open_url` 에 넘긴다 — 그 경우까지 여기서
/// 또 넘기면 같은 링크가 두 번 열려(채널 두 번 열기·단독 보기 둘러본 칸 두 개 축출·로그인 창 두 번) 거른다. 순수 함수.
pub fn second_instance_links(argv: Vec<String>, plugin_forwards_single: bool) -> Vec<String> {
    if plugin_forwards_single
        && argv.len() == 2
        && argv[1]
            .parse::<url::Url>()
            .is_ok_and(|u| u.scheme() == "cview")
    {
        return Vec::new();
    }
    argv.into_iter()
        .filter(|a| a.starts_with("cview://"))
        .collect()
}

/// 프런트가 준비되면 부른다 — 쌓인 링크를 넘기고 비운다(이벤트로도 이미 갔으면 프런트가 중복을 거른다).
#[tauri::command]
pub fn deeplink_take_pending(pending: State<'_, PendingDeepLinks>) -> Vec<Value> {
    std::mem::take(&mut *pending.0.lock().unwrap_or_else(|e| e.into_inner()))
}
