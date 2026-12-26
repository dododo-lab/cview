//! 보조 창 — 원본 player-window(⌘N, PLY-18) · IndependentChatWindow(⇧⌘C, CHT-23) ·
//! MultiChatWindowHost(⇧⌘M, MUL-05) · statistics-window(⇧⌘T, DAT-05).
//!
//! 보조 창은 같은 `index.html` 을 `?w=<종류>&…` 로 연다. 화면은 사이드바 없이 해당 화면 하나만 그린다.
//! 플레이어 스크립트(`player://command`)는 **마지막으로 재생을 시작한 창**으로 보낸다 — 보조 플레이어 창이
//! 닫히면 재생을 멈추고 대상을 메인 창으로 되돌린다.

use std::sync::Mutex;

use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

use crate::commands::{CmdResult, CommandError};
use crate::state::AppServices;

fn recovery_id<R: Runtime>(app: &AppHandle<R>, label: &str) -> Option<u64> {
    if !crate::perf_log::enabled() {
        return None;
    }
    app.try_state::<crate::ui_watchdog::UiWatchdog>()
        .map(|watch| watch.recovery_id(label))
}

static PLAYER_TARGET: Mutex<String> = Mutex::new(String::new());

/// 플레이어 명령을 받을 창 라벨.
pub fn player_target() -> String {
    let t = PLAYER_TARGET
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if t.is_empty() {
        crate::MAIN_WINDOW.to_string()
    } else {
        t
    }
}

pub fn set_player_target(label: &str) {
    *PLAYER_TARGET.lock().unwrap_or_else(|e| e.into_inner()) = label.to_string();
}

/// `label` 이 명령 대상이면 메인 창으로 되돌린다 — 한 잠금 안에서 견줘, 그사이 다른 창이 넘겨받은 대상을 덮지 않는다.
fn release_player_target(label: &str) {
    let mut target = PLAYER_TARGET.lock().unwrap_or_else(|e| e.into_inner());
    if *target == label {
        *target = crate::MAIN_WINDOW.to_string();
    }
}

/// 종류별 (창 제목, 너비, 높이, 하나만 둘지).
pub fn window_spec(kind: &str) -> Option<(&'static str, f64, f64, bool)> {
    match kind {
        "player" => Some(("CView 플레이어", 960.0, 600.0, false)),
        "chat" => Some(("CView 채팅", 420.0, 720.0, false)),
        "multichat" => Some(("CView 멀티채팅", 1100.0, 760.0, true)),
        "stats" => Some(("CView 통계", 980.0, 760.0, true)),
        _ => None,
    }
}

/// 쿼리 문자열 — 키·값을 인코딩한다. 순수 함수.
pub fn window_query(kind: &str, params: &[(String, String)]) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    ser.append_pair("w", kind);
    for (k, v) in params {
        ser.append_pair(k, v);
    }
    ser.finish()
}

#[cfg(any(test, all(target_os = "macos", debug_assertions)))]
fn player_throttling(
    kind: &str,
    value: Option<&str>,
) -> Option<tauri::utils::config::BackgroundThrottlingPolicy> {
    use tauri::utils::config::BackgroundThrottlingPolicy;
    match (kind, value) {
        ("player", Some("throttle")) => Some(BackgroundThrottlingPolicy::Throttle),
        ("player", Some("disabled")) => Some(BackgroundThrottlingPolicy::Disabled),
        _ => None,
    }
}

/// 보조 창 열기. 하나만 두는 종류는 이미 있으면 앞으로 가져온다.
#[tauri::command]
pub async fn window_open(
    app: AppHandle,
    kind: String,
    params: Option<std::collections::HashMap<String, String>>,
) -> CmdResult<String> {
    let (title, w, h, single) =
        window_spec(&kind).ok_or_else(|| CommandError(format!("알 수 없는 창: {kind}")))?;
    if single && let Some(existing) = app.get_webview_window(&kind) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(kind);
    }
    // 이름이 겹치지 않게 늘어나는 번호를 붙인다 — 예전엔 밀리초를 써서, 같은 밀리초에 두 번 열면(두 번 누름) 둘째 창 만들기가
    // "a window with label … already exists" 로 실패했다.
    static NEXT_WINDOW: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let label = if single {
        kind.clone()
    } else {
        format!(
            "{kind}-{}-{}",
            chrono::Utc::now().timestamp_millis(),
            NEXT_WINDOW.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        )
    };
    let mut pairs: Vec<(String, String)> = params.unwrap_or_default().into_iter().collect();
    pairs.sort();
    let url = format!("index.html?{}", window_query(&kind, &pairs));
    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title(title)
        .inner_size(w, h)
        .min_inner_size(360.0, 320.0)
        .background_color(tauri::window::Color(20, 21, 23, 255))
        // 문서를 다시 불러오면(⌘R·오류 화면의 다시 불러오기) 그 문서가 연 채팅 세션을 뗀다(40차) — 채팅 창·플레이어 창의 세션 키는
        // 문서마다 새로 만들어(`win-<시각>`·`pw-<시각>`), 예전엔 다시 불러올 때마다 앞 문서의 웹소켓·핑이 창을 닫을 때까지 남았다.
        // 새 문서의 연결은 불러오기가 시작된 뒤에 오므로 떼어 낼 대상이 아니다(처음 불러올 때는 뗄 세션이 없다).
        .on_page_load(|w, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Started {
                return;
            }
            if let Some(services) = w.try_state::<AppServices>() {
                let id = recovery_id(w.app_handle(), w.label());
                tauri::async_runtime::spawn(services.detach_chat_sessions_of_window(w.label(), id));
            }
        });
    // 메인 창과 같은 오버레이 제목 막대 — 제목 글자 없이 신호등만 안쪽으로(원본 TrafficLightsAnimator).
    // 시험용 보조 플레이어만. Wry가 macOS 14 미만에서는 설정을 무시한다.
    #[cfg(all(target_os = "macos", debug_assertions))]
    let builder = match player_throttling(
        &kind,
        std::env::var("CVIEW_TEST_PLAYER_THROTTLING")
            .ok()
            .as_deref(),
    ) {
        Some(policy) => builder.background_throttling(policy),
        None => builder,
    };

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 20.0));
    // Windows — 메인 창처럼 제목 막대 없이 화면 위 띠에 최소화·최대화·닫기를 그린다(window-controls.js).
    #[cfg(windows)]
    let builder = builder.decorations(false);
    let window = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            // 하나만 두는 창(통계·멀티채팅)을 빠르게 두 번 열면 둘 다 '없음'을 본 뒤 둘째 만들기가 이름 겹침으로 실패했다 —
            // 그새 생긴 창을 앞으로 가져온다(예전엔 반쯤 영어인 오류가 떴다).
            if let Some(existing) = single.then(|| app.get_webview_window(&kind)).flatten() {
                let _ = existing.unminimize();
                let _ = existing.show();
                let _ = existing.set_focus();
                return Ok(kind);
            }
            tracing::warn!("창 만들기 실패({label}): {e}");
            return Err(CommandError(
                "창을 열지 못했습니다 — 잠시 뒤 다시 시도해 주세요".into(),
            ));
        }
    };
    // 저장된 화면 크기 — 보조 창도 100% 로 먼저 그렸다가 튀지 않게 만들자마자 건다.
    if let Some(services) = app.try_state::<crate::state::AppServices>() {
        let appearance = services.settings.appearance();
        crate::commands::settings::apply_saved_zoom(&window, appearance.ui_scale);
        // 테마도 — 예전엔 보조 창 제목 막대가 OS 테마를 따르고, 라이트 테마에서 늘 어두운 배경으로 번쩍였다.
        let _ = window.set_theme(crate::commands::settings::window_theme(appearance.theme));
        if appearance.theme == cview_core::models::settings::AppTheme::Light {
            let _ = window.set_background_color(Some(tauri::window::Color(248, 249, 249, 255)));
        }
    }
    #[cfg(windows)]
    let _ = window.hide_menu();
    let handle = app.clone();
    let l = label.clone();
    window.on_window_event(move |event| {
        if !matches!(event, tauri::WindowEvent::Destroyed) {
            return;
        }
        // 보조 창이 연 채팅 세션 — OS 닫기 버튼으로 닫혀도 정리한다(예전엔 웹소켓이 계속 돌았다).
        let h = handle.clone();
        let label = l.clone();
        // 가린 채 닫은 창의 채팅 백그라운드 표시 — 같은 이름으로 다시 연 창이 백그라운드로 시작하지 않게(36차).
        crate::commands::chat::forget_background_window(&label);
        // 세션 표에서 떼어 내기는 지금 바로(39차) — 비동기 작업이 돌 때 같은 이름을 찾아 지우면, 그사이 같은 이름으로 다시 연
        // 멀티채팅 창(하나만 두는 창이라 세션 키도 같다)의 새 연결을 끊었다. 작업은 떼어 낸 소켓만 닫는다.
        let services = h.try_state::<AppServices>();
        let id = recovery_id(&h, &label);
        let closing = services
            .as_ref()
            .map(|services| services.detach_chat_sessions_of_window(&label, id));
        // 재생하던(준비 중이던) 창이 닫히면 종류와 관계없이 멈춘다 — 예전엔 플레이어 창만 봐서, 다른 보조 창에서 연 재생은
        // 창을 닫은 뒤에도 재생 상태·시청 기록·시청 집계가 남고 대상이 사라진 창을 가리켰다.
        // 정지 세대도 닫히는 지금 잡는다 — 채팅 정리(최대 1초)를 기다린 뒤 새 세대를 매기면, 그사이 메인 창에서 연
        // 재생을 멈췄다. 그 뒤 다른 시작·정지가 오면 이 정지는 건너뛴다.
        let stop_generation = services.and_then(|services| services.begin_player_stop_from(&label));
        release_player_target(&label);
        tauri::async_runtime::spawn(async move {
            if let Some(closing) = closing {
                closing.await;
            }
            if let Some(generation) = stop_generation {
                h.state::<AppServices>()
                    .stop_player_for_request(generation)
                    .await;
            }
        });
    });
    Ok(label)
}

/// 이 창이 보조 창이면 닫는다(보조 창 화면의 "닫기").
#[tauri::command]
pub fn window_close_self<R: Runtime>(window: tauri::WebviewWindow<R>) -> CmdResult<()> {
    if window.label() == crate::MAIN_WINDOW {
        return Err(CommandError("메인 창은 닫지 않습니다".into()));
    }
    window.close().map_err(|e| CommandError(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn throttling_override_is_opt_in_for_player_only() {
        use tauri::utils::config::BackgroundThrottlingPolicy::*;
        assert!(matches!(
            player_throttling("player", Some("throttle")),
            Some(Throttle)
        ));
        assert!(matches!(
            player_throttling("player", Some("disabled")),
            Some(Disabled)
        ));
        assert!(player_throttling("player", None).is_none());
        assert!(player_throttling("player", Some("unknown")).is_none());
        for kind in ["main", "chat", "stats", "multichat", "login", "payment"] {
            assert!(player_throttling(kind, Some("disabled")).is_none());
        }
    }

    #[test]
    fn specs_and_queries() {
        assert!(window_spec("player").is_some());
        assert!(window_spec("nope").is_none());
        assert_eq!(
            window_query("chat", &[("channelId".into(), "a b&c".into())]),
            "w=chat&channelId=a+b%26c"
        );
        set_player_target("");
        assert_eq!(player_target(), crate::MAIN_WINDOW);
        set_player_target("player-1");
        assert_eq!(player_target(), "player-1");
        set_player_target("");
    }
}
