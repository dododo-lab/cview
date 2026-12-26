//! 메뉴 막대(macOS)·알림 영역(Windows) 아이콘 — 원본 MenuBarView(방송 중 팔로잉 목록·열기·종료) (SYS-20),
//! AppIconRenderer 의 라이브 수 배지(SYS-23, Dock 배지 숫자로 근사), 그리고 창을 여기로 숨기기(설정 › 일반).
//!
//! - 아이콘: 왼쪽 클릭은 macOS 팝오버·Windows 메인 창, 오른쪽 클릭(macOS 는 ⌃클릭도)은 메뉴.
//!   macOS 는 막대에 맞춰 시스템이 색을 입히는 단색 로고, Windows 는 컬러 로고를 화면 배율에 맞는 크기
//!   (16~48px)로 골라 흐리지 않게 한다. 방송 중인 팔로잉이 있으면 오른쪽 위에 점이 붙는다(원본 app-icons/tray-*.svg).
//! - 메뉴: 지금 시청 중(누르면 창)·음소거 / 방송 중 즐겨찾기 / 방송 중 팔로잉(넘치면 "더 보기") / 창 열기·숨기기·
//!   멀티라이브·설정·업데이트 확인 / 종료. 모양은 순수 함수 [`menu_spec`] 가 정하고, 바뀌었을 때만 OS 메뉴를 다시 만든다.
//! - 숨기기: 설정에서 켜면 메인 창 닫기·최소화가 종료·Dock 대신 창을 숨긴다(macOS 는 Dock 아이콘도 숨길 수 있다).
//!   창만 숨기므로 웹 화면은 그대로 돌아 재생·채팅·알림이 이어진다 — 가려진 페이지 타이머는 플레이어가 Worker 로
//!   돌려 라이브 지연도 웹과 같게 유지한다(#163, app-ui/player/bg-timers.js). 숨겨 있는 동안에는 "메뉴 막대에 표시"를
//!   꺼 두었어도 아이콘을 보인다(다시 열 길이 없어지지 않게).
//! - 1분마다 팔로잉 결과(화면 진입 폴 — 60초 안이면 캐시)와 즐겨찾기를 읽어 메뉴를 다시 만든다. 항목을 고르면 딥 링크와
//!   같은 경로로 화면에 넘긴다.
//!
//! 잠금 규칙: 창·아이콘 조회와 OS 호출은 메인 스레드를 기다릴 수 있다. 메인 스레드(창 이벤트)도 [`sync`] 를 부르므로
//! 잠금을 쥔 채로는 그런 호출을 하지 않는다(교착 방지).
//!
//! 하위 모듈: `model`(메뉴 모양·툴팁·아이콘 크기 — 순수 함수), `hub`(관리 상태·그리기 동기화·화면 상태 명령),
//! `window`(창 숨기기·열기·창 이벤트·macOS 관찰), `actions`(메뉴 동작·아이콘 달기·주기 갱신). 바깥 경로(`crate::tray::…`,
//! `generate_handler!` 의 `tray::tray_set_state` 포함)는 아래 `pub use` 로 그대로 둔다 — Tauri 명령의 숨은 `__cmd__…`
//! 매크로까지 내보내려고 `hub` 는 모듈 전체(`*`)를 내보낸다.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use cview_core::models::settings::GeneralSettings;
use tauri::{AppHandle, Manager, Runtime};

use crate::state::AppServices;

mod actions;
mod hub;
mod model;
#[cfg(test)]
mod tests;
mod window;

pub use actions::install;
pub use hub::*;
pub use model::{
    Entry, LiveEntry, NowPlaying, TrayFrontState, TrayModel, color_icon_px, live_label, menu_spec,
    now_playing_label, should_hide, tooltip, tray_visible, truncate,
};
pub use window::{hide_main, on_main_window_event, on_reopen, show_main};
#[cfg(target_os = "macos")]
pub use window::{observe_activation, observe_minimize};

const TRAY_ID: &str = "cview-tray";
const LIVE_PREFIX: &str = "tray-live:";
/// 맨 위 단계에 바로 보이는 방송 수 — 즐겨찾기·팔로잉 각각. 나머지 팔로잉은 "더 보기" 하위 메뉴로.
const MAX_FAVORITES: usize = 8;
const MAX_INLINE: usize = 8;
const MAX_INLINE_WITH_FAVORITES: usize = 5;
/// "더 보기" 안의 최대 수 — OS 메뉴를 너무 길게 만들지 않는다.
const MAX_MORE: usize = 30;
/// 메뉴 한 줄 글자 수 상한(채널명·제목·카테고리) — 긴 방송 제목이 메뉴를 화면 너비만큼 늘이지 않게.
const NAME_CHARS: usize = 18;
const CATEGORY_CHARS: usize = 16;
const TITLE_CHARS: usize = 28;
/// macOS 메뉴 막대 아이콘 크기(px) — tray-icon 이 높이 18pt 로 그리므로 Retina 에서 1:1.
const MENU_BAR_PX: u32 = 36;

/// "…로 숨기기" — 상태 아이콘 자리 이름(화면의 `TRAY_TO`, platform.js)에 조사까지.
#[cfg(target_os = "macos")]
const HIDE_LABEL: &str = "메뉴 막대로 숨기기";
#[cfg(not(target_os = "macos"))]
const HIDE_LABEL: &str = "알림 영역으로 숨기기";

/// 창을 이 아이콘으로 숨긴 상태(설정의 닫기·최소화, 또는 메뉴의 "숨기기"). 다시 열면 지운다.
static HIDDEN: AtomicBool = AtomicBool::new(false);
/// 메뉴의 "종료"를 고른 뒤 — 창 닫기 요청이 와도 숨기지 않고 닫히게 둔다.
static QUITTING: AtomicBool = AtomicBool::new(false);
/// [64차] 창을 숨긴 뒤 시스템 알림을 띄운 때 — 알림을 눌러 앱이 활성화되면 창을 다시 연다(observe_activation).
/// [65차] 켬/끔 대신 시각을 둔다 — 예전엔 숨긴 동안 알림이 한 번이라도 뜨면 몇 시간 뒤 ⌘Tab 같은 아무 활성화에도 창이 열렸다.
/// 다시 열거나 활성화를 한 번 판단하면 지운다.
static NOTIFIED_AT: Mutex<Option<Instant>> = Mutex::new(None);
/// [65차] 알림 뒤 이 시간 안의 활성화만 "알림을 누름"으로 본다. 배너는 몇 초 만에 알림 센터로 들어가지만, 알림 센터에서
/// 조금 뒤에 누르는 경우까지 담으려고 2분으로 잡았다(그보다 늦은 활성화는 ⌘Tab·Dock 등 다른 이유일 가능성이 크고,
/// Dock 을 누르면 on_reopen 이 따로 창을 연다).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const NOTIFICATION_ACTIVATION_WINDOW: Duration = Duration::from_secs(120);

/// [64차] 시스템 알림을 띄울 때 부른다(system.rs). 창이 숨어 있을 때만 적는다(가장 최근 알림 시각).
pub(crate) fn note_notification_shown() {
    if HIDDEN.load(Ordering::Relaxed) {
        *lock(&NOTIFIED_AT) = Some(Instant::now());
    }
}

/// [65차] 앱 활성화로 숨긴 메인 창을 다시 열지 — 순수 함수(플랫폼 무관, 테스트용).
/// 창을 숨겼고, 숨긴 동안 띄운 알림이 [`NOTIFICATION_ACTIVATION_WINDOW`] 안이며, 메뉴 막대 팝오버가 열려 있거나 열리는
/// 중이 아니고(그 활성화는 팝오버 때문), 보이는 창(떼어 낸 창 등)이 없을 때만.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn reopen_on_activation(
    hidden: bool,
    notified_at: Option<Instant>,
    now: Instant,
    popover_busy: bool,
    any_window_visible: bool,
) -> bool {
    hidden
        && !popover_busy
        && !any_window_visible
        && notified_at
            .is_some_and(|t| now.saturating_duration_since(t) <= NOTIFICATION_ACTIVATION_WINDOW)
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn general<R: Runtime>(app: &AppHandle<R>) -> GeneralSettings {
    app.try_state::<AppServices>()
        .map(|s| s.settings.general())
        .unwrap_or_default()
}

/// 아이콘 그림 크기 — macOS 는 고정, Windows 는 주 모니터(알림 영역이 있는 곳) 배율.
fn icon_px<R: Runtime>(app: &AppHandle<R>) -> u32 {
    if cfg!(target_os = "macos") {
        return MENU_BAR_PX;
    }
    let scale = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .or_else(|| {
            app.get_webview_window(crate::MAIN_WINDOW)
                .and_then(|w| w.scale_factor().ok())
        })
        .unwrap_or(1.0);
    color_icon_px(scale)
}

/// macOS 메뉴 막대에는 투명한 템플릿을, Windows 알림 영역에는 배율별 컬러 로고를 쓴다.
fn icon_image(live: bool, px: u32) -> Option<tauri::image::Image<'static>> {
    let bytes: &[u8] = match (live, px) {
        #[cfg(target_os = "macos")]
        (false, MENU_BAR_PX) => include_bytes!("../icons/tray/template-36.png"),
        #[cfg(target_os = "macos")]
        (true, MENU_BAR_PX) => include_bytes!("../icons/tray/template-live-36.png"),
        (false, 16) => include_bytes!("../icons/tray/color-16.png"),
        (false, 20) => include_bytes!("../icons/tray/color-20.png"),
        (false, 24) => include_bytes!("../icons/tray/color-24.png"),
        (false, 32) => include_bytes!("../icons/tray/color-32.png"),
        #[cfg(not(target_os = "macos"))]
        (false, 36) => include_bytes!("../icons/tray/color-36.png"),
        (false, 40) => include_bytes!("../icons/tray/color-40.png"),
        (false, _) => include_bytes!("../icons/tray/color-48.png"),
        (true, 16) => include_bytes!("../icons/tray/color-live-16.png"),
        (true, 20) => include_bytes!("../icons/tray/color-live-20.png"),
        (true, 24) => include_bytes!("../icons/tray/color-live-24.png"),
        (true, 32) => include_bytes!("../icons/tray/color-live-32.png"),
        #[cfg(not(target_os = "macos"))]
        (true, 36) => include_bytes!("../icons/tray/color-live-36.png"),
        (true, 40) => include_bytes!("../icons/tray/color-live-40.png"),
        (true, _) => include_bytes!("../icons/tray/color-live-48.png"),
    };
    tauri::image::Image::from_bytes(bytes).ok()
}
