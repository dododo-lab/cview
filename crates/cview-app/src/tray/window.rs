//! 창 숨기기·열기 — 설정에 따라 메인 창 닫기·최소화를 아이콘으로 숨기기로 바꾸고, Dock·알림으로 다시 연다.
//!
//! macOS 전용 관찰(`observe_minimize`·`observe_activation`)은 원래 자리의 `cfg(target_os = "macos")` 그대로다 —
//! Linux 검사 서버에서는 컴파일되지 않고 릴리스의 Mac 빌드가 컴파일한다.

#[cfg(target_os = "macos")]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;

use tauri::{AppHandle, Manager, Runtime, WebviewWindow, WindowEvent};

#[cfg(target_os = "macos")]
use super::hub::invalidate;
use super::hub::{main_hidden, sync};
use super::model::should_hide;
#[cfg(target_os = "macos")]
use super::reopen_on_activation;
use super::{HIDDEN, NOTIFIED_AT, QUITTING, general, lock};
#[cfg(target_os = "macos")]
use crate::state::AppServices;

/// 메인 창을 아이콘으로 숨긴다(재생·채팅은 계속). macOS 는 설정에 따라 Dock 아이콘도 숨긴다.
pub fn hide_main<R: Runtime>(app: &AppHandle<R>) {
    let Some(w) = app.get_webview_window(crate::MAIN_WINDOW) else {
        return;
    };
    HIDDEN.store(true, Ordering::Relaxed);
    // 전체 화면이면 먼저 빠져나온다 — 숨긴 채 빈 전체 화면 공간이 남지 않게.
    if w.is_fullscreen().unwrap_or(false) {
        let _ = w.set_fullscreen(false);
    }
    let _ = w.hide();
    #[cfg(target_os = "macos")]
    if general(app).hide_dock_in_tray {
        let _ = app.set_dock_visibility(false);
    }
    crate::perf_log::emit("tray.hide", serde_json::json!({}));
    sync(app);
}

/// 메인 창을 다시 보이고 앞으로(숨김·최소화 모두). Dock 아이콘을 숨겼으면 되돌린다.
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    let was_hidden = HIDDEN.swap(false, Ordering::Relaxed);
    *lock(&NOTIFIED_AT) = None;
    #[cfg(target_os = "macos")]
    if was_hidden {
        // Dock 아이콘이 돌아오면 실행 중 아이콘(앱 테마)과 배지를 다시 건다 — 정책을 바꾸면 사라진다.
        let _ = app.set_dock_visibility(true);
        if let Some(services) = app.try_state::<AppServices>() {
            crate::dock_icon::apply(app, services.settings.appearance().theme);
        }
        invalidate(app, false, true);
    }
    if let Some(w) = app.get_webview_window(crate::MAIN_WINDOW) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    if was_hidden {
        crate::perf_log::emit("tray.show", serde_json::json!({}));
    }
    sync(app);
}

/// 메인 창 이벤트 — 설정에 따라 닫기·최소화를 숨기기로 바꾼다. 메인 창 `on_window_event` 에서 부른다.
pub fn on_main_window_event<R: Runtime>(window: &WebviewWindow<R>, event: &WindowEvent) {
    let app = window.app_handle();
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            if !QUITTING.load(Ordering::Relaxed) && should_hide(&general(app), true, false) {
                api.prevent_close();
                hide_main(app);
            }
        }
        // Windows — 최소화하면 WM_SIZE(0×0)가 Resized 로 온다.
        WindowEvent::Resized(_) => {
            if cfg!(not(target_os = "macos"))
                && !HIDDEN.load(Ordering::Relaxed)
                && window.is_minimized().unwrap_or(false)
                && should_hide(&general(app), false, true)
            {
                hide_main(app);
            } else {
                sync(app);
            }
        }
        // 메인 창이 정말 닫혔다(숨기기 아님) — 보조 창(채팅·플레이어·통계)이 남으면 앱이 살아 있는데 메인 창을 다시 열
        // 길이 없었다(Dock·트레이 '열기'는 메인 창이 있어야 한다). 메인이 돌리던 멀티라이브·채팅 세션도 그대로 돌았다.
        // 보조 창도 닫아 마지막 창이 닫힐 때처럼 앱을 끝낸다.
        WindowEvent::Destroyed => {
            let labels: Vec<String> = app.webview_windows().into_keys().collect();
            for label in secondary_windows_after_main_closed(labels.iter().map(String::as_str)) {
                if let Some(w) = app.get_webview_window(label) {
                    let _ = w.close();
                }
            }
        }
        // macOS 최소화는 tao 이벤트가 없어 observe_minimize 가 AppKit 알림으로 받는다.
        WindowEvent::Focused(_) => sync(app),
        WindowEvent::ScaleFactorChanged { .. } => sync(app),
        _ => {}
    }
}

/// (macOS) 메인 창이 Dock 으로 최소화되면(노란 단추·⌘M·창 메뉴) 설정에 따라 아이콘으로 숨긴다.
/// tao 에는 최소화 이벤트가 없고, 초점 없는 뒤쪽 창의 노란 단추는 초점 이벤트도 남기지 않아 AppKit 알림을 직접 받는다.
///
/// 최소화된 채로 숨기면(orderOut) 최소화 타일이 Dock 에 남고, 숨긴 뒤에는 최소화 풀기도 듣지 않는다. 그래서
/// 창을 완전히 투명하게 한 채 최소화를 풀고(보이지 않게 돌아온다), 다 풀렸다는 알림에서 숨긴 뒤 투명도를 되돌린다
/// (VM 연속 캡처로 화면에 그려지지 않는 것을 확인). 메인 창은 앱이 끝날 때까지 하나라 관찰을 풀지 않는다.
#[cfg(target_os = "macos")]
pub fn observe_minimize<R: Runtime>(window: &WebviewWindow<R>) {
    use objc2_app_kit::{
        NSWindow, NSWindowDidDeminiaturizeNotification, NSWindowDidMiniaturizeNotification,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter};

    /// 투명하게 최소화를 푸는 중 — 다 풀리면 숨긴다.
    static UNMINIMIZING: AtomicBool = AtomicBool::new(false);

    let Ok(ptr) = window.ns_window() else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    let addr = ptr as usize;
    let app = window.app_handle().clone();
    let _ = window.run_on_main_thread(move || {
        // SAFETY: tao 가 돌려준 살아 있는 메인 창 NSWindow 이고, 알림은 모두 메인 스레드에서 온다(큐 없음).
        let ns_window = unsafe { &*(addr as *const NSWindow) };
        let window_at = move || unsafe { &*(addr as *const NSWindow) };
        let hide_app = app.clone();
        let minimized = block2::RcBlock::new(move |_: std::ptr::NonNull<NSNotification>| {
            if HIDDEN.load(Ordering::Relaxed) || !should_hide(&general(&hide_app), false, true) {
                return;
            }
            let w = window_at();
            UNMINIMIZING.store(true, Ordering::Relaxed);
            w.setAlphaValue(0.0);
            w.deminiaturize(None);
        });
        let restored = block2::RcBlock::new(move |_: std::ptr::NonNull<NSNotification>| {
            if !UNMINIMIZING.swap(false, Ordering::Relaxed) {
                return;
            }
            hide_main(&app);
            window_at().setAlphaValue(1.0);
        });
        let center = NSNotificationCenter::defaultCenter();
        for (name, block) in [
            (unsafe { NSWindowDidMiniaturizeNotification }, &minimized),
            (unsafe { NSWindowDidDeminiaturizeNotification }, &restored),
        ] {
            // SAFETY: 이름은 AppKit 상수, 대상은 살아 있는 창이다.
            let token = unsafe {
                center.addObserverForName_object_queue_usingBlock(
                    Some(name),
                    Some(ns_window),
                    None,
                    block,
                )
            };
            std::mem::forget(token);
        }
    });
}

/// [64차] (macOS) 메뉴 막대로 숨긴 동안 뜬 알림을 누르면 앱만 활성화되고 창은 그대로 숨어 있었다 — 알림 플러그인
/// (NSUserNotificationCenter)은 누름을 알리려면 알림마다 스레드를 붙잡고 알림 센터를 0.5초마다 훑어(메인 스레드) 쓰지 않는다.
/// 대신 앱이 활성화될 때, 창을 숨긴 뒤 알림을 띄운 지 2분 안이고 보이는 창이 하나도 없으면(메뉴 막대 팝오버·떼어 낸 창이 열려
/// 있으면 그 창을 쓰는 중이라 두지 않는다) 메인 창을 다시 연다. Dock 다시 열기(on_reopen)와 같은 동작이다.
/// 무엇을 알린 알림인지(채널)는 알 수 없어 채널까지 열지는 않는다.
/// [65차] 판단은 [`reopen_on_activation`]. 팝오버는 창이 보이는지(경합)가 아니라 팝오버 상태(tray_popover::busy — 열기로
/// 정한 직후·보이기 대기 포함)로 본다. 알림 시각은 활성화마다 한 번 쓰고 지운다(열지 않은 활성화 뒤의 ⌘Tab 이 창을 열지 않게).
#[cfg(target_os = "macos")]
pub fn observe_activation<R: Runtime>(app: &AppHandle<R>) {
    use objc2_app_kit::NSApplicationDidBecomeActiveNotification;
    use objc2_foundation::{NSNotification, NSNotificationCenter};

    let app = app.clone();
    let handle = app.clone();
    let _ = handle.run_on_main_thread(move || {
        let block = block2::RcBlock::new(move |_: std::ptr::NonNull<NSNotification>| {
            if !HIDDEN.load(Ordering::Relaxed) {
                return;
            }
            // [65차] 알림 시각은 이 활성화에서 한 번만 쓴다.
            let Some(notified_at) = lock(&NOTIFIED_AT).take() else {
                return;
            };
            // 창 상태 읽기·열기는 알림 처리(메인 스레드) 밖에서.
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let popover_busy = crate::tray_popover::busy(&app);
                let any_visible = app
                    .webview_windows()
                    .values()
                    .any(|w| w.is_visible().unwrap_or(false));
                if reopen_on_activation(
                    HIDDEN.load(Ordering::Relaxed),
                    Some(notified_at),
                    std::time::Instant::now(),
                    popover_busy,
                    any_visible,
                ) {
                    tracing::info!("알림 뒤 앱 활성화 — 숨긴 창을 다시 엽니다");
                    show_main(&app);
                }
            });
        });
        let center = NSNotificationCenter::defaultCenter();
        // SAFETY: 이름은 AppKit 상수, 대상 없음(앱 전체). 블록은 메인 스레드에서 불린다.
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(NSApplicationDidBecomeActiveNotification),
                None,
                None,
                &block,
            )
        };
        // 앱이 끝날 때까지 관찰한다(observe_minimize 와 같다).
        std::mem::forget(token);
    });
}

/// (macOS) Dock 아이콘을 누름 — 숨겨 둔 창을 다시 연다.
pub fn on_reopen<R: Runtime>(app: &AppHandle<R>, has_visible_windows: bool) {
    tracing::info!(
        has_visible_windows,
        hidden = HIDDEN.load(Ordering::Relaxed),
        "Dock 다시 열기"
    );
    if HIDDEN.load(Ordering::Relaxed) || !has_visible_windows || main_hidden(app) {
        crate::tray_popover::hide(app);
        show_main(app);
    }
}

/// 메인 창이 닫힌 뒤 함께 닫을 창 — 메인을 뺀 나머지. 순수 함수.
pub(super) fn secondary_windows_after_main_closed<'a>(
    labels: impl Iterator<Item = &'a str>,
) -> Vec<&'a str> {
    labels.filter(|l| *l != crate::MAIN_WINDOW).collect()
}
