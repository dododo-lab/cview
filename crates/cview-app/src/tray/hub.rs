//! 관리 상태([`TrayHub`]) — 마지막 모델 재료와 마지막으로 그린 것, 바뀐 것만 다시 그리기([`sync`]), 화면 상태 명령.
//!
//! 잠금 규칙(모듈 머리 참고): 메인 스레드를 기다릴 수 있는 창·아이콘 조회와 OS 호출은 잠금 밖에서 한다.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Runtime};

use super::actions::refresh_generic;
use super::model::{Entry, TrayFrontState, TrayModel, menu_spec, tooltip, tray_visible};
use super::{HIDDEN, QUITTING, TRAY_ID, general, icon_image, icon_px, lock};
use crate::state::AppServices;

/// 앱 관리 상태 — 마지막 모델 재료와 마지막으로 그린 것.
#[derive(Default)]
pub struct TrayHub {
    pub(super) model: Mutex<TrayModel>,
    shown: Mutex<ShownSlot>,
    /// [`sync`] 가 모델에서 그릴 것을 만들 때마다 매기는 순번(모델 잠금 안에서).
    next_seq: AtomicU64,
}

/// 마지막으로 맡은 그릴 것과 그 순번. 여러 스레드가 [`sync`] 를 겹쳐 부르면 계산(모델 잠금)과 적용(그린 것 잠금) 사이에
/// 순서가 뒤집힐 수 있다 — 먼저 계산한 옛 상태가 나중에 잠금을 잡아 새 상태를 덮고 OS 에 그려졌다. 순번이 더 새 것만 맡는다.
#[derive(Default)]
struct ShownSlot {
    shown: Option<Shown>,
    seq: u64,
}

impl TrayHub {
    /// 모델에서 그릴 것을 만들 때 부른다 — 모델 잠금을 쥔 채로.
    fn take_seq(&self) -> u64 {
        self.next_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// 순번 `seq` 의 `next` 를 그리기로 맡는다. 더 새 순번을 이미 맡았거나 그린 것과 같으면 `None`(그리지 않음),
    /// 맡으면 직전 것(`Some(prev)`)을 돌려준다.
    fn claim(&self, seq: u64, next: &Shown) -> Option<Option<Shown>> {
        let mut slot = lock(&self.shown);
        if seq < slot.seq {
            return None;
        }
        slot.seq = seq;
        if slot.shown.as_ref() == Some(next) {
            return None;
        }
        Some(slot.shown.replace(next.clone()))
    }

    /// 적용하는 동안 더 새 순번이 맡았는가 — 그쪽의 OS 호출이 이쪽보다 먼저 끝났을 수 있어, 다음 [`sync`] 가 모두 다시
    /// 그리게 한다.
    fn superseded_while_applying(&self, seq: u64) -> bool {
        let mut slot = lock(&self.shown);
        if slot.seq == seq {
            return false;
        }
        slot.shown = None;
        true
    }
}

#[derive(Clone, PartialEq)]
pub(super) struct Shown {
    spec: Vec<Entry>,
    live_icon: bool,
    icon_px: u32,
    tooltip: String,
    count: usize,
    visible: bool,
    /// 열린 메뉴 막대 팝오버가 보여 주는 재생 상태(일시정지·볼륨·PiP 등) — 메뉴 사양은 음소거만 써서, 예전엔 이것만 바뀌면
    /// 아래 비교에서 같다고 보고 팝오버로 보내기(emit_state) 전에 물러나 팝오버의 재생 단추·볼륨이 옛 값에 머물렀다(40차).
    front: TrayFrontState,
    logged_in: bool,
}

/// 모델에서 그릴 것을 만든다 — 순수 함수(sync 가 직전 것과 비교한다).
pub(super) fn shown_of(model: &TrayModel, icon_px: u32, visible: bool) -> Shown {
    Shown {
        spec: menu_spec(model),
        live_icon: !model.lives.is_empty(),
        icon_px,
        tooltip: tooltip(model),
        count: model.lives.len(),
        visible,
        front: model.front.clone(),
        logged_in: model.logged_in,
    }
}

/// 메인 창이 숨겨 있는가(아이콘으로 숨김·최소화·안 보임).
pub(crate) fn is_main_hidden<R: Runtime>(app: &AppHandle<R>) -> bool {
    main_hidden(app)
}

/// 팝오버 스냅샷용 상태 읽기(로그인 여부·메인 창 숨김·프런트 재생 상태).
/// 로그인 여부는 주기 폴링 캐시 대신 인증 관리자의 실시간 상태를 우선 읽는다.
pub(crate) fn snapshot_state<R: Runtime>(app: &AppHandle<R>) -> (bool, bool, TrayFrontState) {
    let window_hidden = main_hidden(app);
    let live_auth = app
        .try_state::<AppServices>()
        .map(|s| s.auth.is_authenticated());
    let Some(hub) = app.try_state::<TrayHub>() else {
        return (
            live_auth.unwrap_or(false),
            window_hidden,
            TrayFrontState::default(),
        );
    };
    let m = lock(&hub.model);
    (
        live_auth.unwrap_or(m.logged_in),
        window_hidden,
        m.front.clone(),
    )
}

/// 인증 상태가 바뀌었을 때(`auth://changed` · 로그아웃) 트레이 모델과 팝오버를 지체 없이 갱신한다.
pub fn on_auth_changed_generic<R: Runtime>(app: &AppHandle<R>, logged_in: bool) {
    let changed = if let Some(hub) = app.try_state::<TrayHub>() {
        let mut m = lock(&hub.model);
        let prev = m.logged_in;
        m.logged_in = logged_in;
        if !logged_in {
            m.lives.clear();
        }
        prev != logged_in
    } else {
        false
    };
    sync(app);
    if logged_in && changed {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            refresh_generic(&handle).await;
        });
    }
}

/// 앱 종료 요청 — 창 닫기 가로채기(`close_to_tray`)를 건너뛰고 끝낸다.
pub(crate) fn request_quit<R: Runtime>(app: &AppHandle<R>) {
    QUITTING.store(true, Ordering::Relaxed);
    app.exit(0);
}

pub(super) fn main_hidden<R: Runtime>(app: &AppHandle<R>) -> bool {
    if HIDDEN.load(Ordering::Relaxed) {
        return true;
    }
    match app.get_webview_window(crate::MAIN_WINDOW) {
        Some(w) => !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false),
        None => true,
    }
}

fn build_entries<R: Runtime>(
    app: &AppHandle<R>,
    spec: &[Entry],
) -> tauri::Result<Vec<Box<dyn IsMenuItem<R>>>> {
    let mut out: Vec<Box<dyn IsMenuItem<R>>> = Vec::with_capacity(spec.len());
    for (i, e) in spec.iter().enumerate() {
        match e {
            Entry::Label(text) => out.push(Box::new(MenuItem::with_id(
                app,
                format!("tray-label-{i}"),
                text,
                false,
                None::<&str>,
            )?)),
            Entry::Item { id, label } => out.push(Box::new(MenuItem::with_id(
                app,
                id.as_str(),
                label,
                true,
                None::<&str>,
            )?)),
            Entry::Check { id, label, checked } => out.push(Box::new(CheckMenuItem::with_id(
                app,
                id.as_str(),
                label,
                true,
                *checked,
                None::<&str>,
            )?)),
            Entry::Submenu { label, items } => {
                let children = build_entries(app, items)?;
                let refs: Vec<&dyn IsMenuItem<R>> = children.iter().map(|b| b.as_ref()).collect();
                out.push(Box::new(Submenu::with_items(app, label, true, &refs)?));
            }
            Entry::Separator => out.push(Box::new(PredefinedMenuItem::separator(app)?)),
        }
    }
    Ok(out)
}

pub(super) fn build_menu<R: Runtime>(app: &AppHandle<R>, spec: &[Entry]) -> tauri::Result<Menu<R>> {
    let items = build_entries(app, spec)?;
    let refs: Vec<&dyn IsMenuItem<R>> = items.iter().map(|b| b.as_ref()).collect();
    Menu::with_items(app, &refs)
}

/// 아이콘·메뉴·툴팁·배지를 지금 상태에 맞춰 바뀐 것만 다시 그린다. 어느 스레드에서 불러도 된다.
pub fn sync<R: Runtime>(app: &AppHandle<R>) {
    // 겹친 sync 가 적용 도중 앞질렀으면 지금 모델로 한 번 더 모두 그린다(계속 겹쳐도 두 번까지만).
    for _ in 0..2 {
        if !sync_once(app) {
            break;
        }
    }
}

/// 한 번 그린다. 적용하는 동안 더 새 sync 가 맡았으면 `true`.
fn sync_once<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(hub) = app.try_state::<TrayHub>() else {
        return false;
    };
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return false;
    };
    // 메인 스레드를 기다릴 수 있는 조회는 잠금 밖에서.
    let window_hidden = main_hidden(app);
    let px = icon_px(app);
    let visible = tray_visible(&general(app), HIDDEN.load(Ordering::Relaxed));
    // 그릴 것([`shown_of`])은 순수 함수라 모델 잠금 안에서 바로 만든다(OS 호출 없음) — 예전엔 모델(방송 목록 포함)을
    // 통째로 복제한 뒤 만들었다. 모델 잠금은 그린 것 잠금보다 먼저 풀린다(예전과 같은 순서).
    let (seq, next) = {
        let mut m = lock(&hub.model);
        m.window_hidden = window_hidden;
        (hub.take_seq(), shown_of(&m, px, visible))
    };
    let Some(prev) = hub.claim(seq, &next) else {
        return false;
    };
    let changed = |f: &dyn Fn(&Shown) -> bool| prev.as_ref().is_none_or(f);
    if changed(&|p| p.visible != next.visible) {
        let _ = tray.set_visible(next.visible);
    }
    if changed(&|p| p.spec != next.spec) {
        match build_menu(app, &next.spec) {
            Ok(menu) => {
                let _ = tray.set_menu(Some(menu));
            }
            Err(e) => tracing::warn!("메뉴 막대 메뉴를 만들지 못했습니다: {e}"),
        }
    }
    if changed(&|p| (p.live_icon, p.icon_px) != (next.live_icon, next.icon_px))
        && let Some(icon) = icon_image(next.live_icon, next.icon_px)
    {
        let _ = tray.set_icon_templated(Some(icon));
    }
    if changed(&|p| p.tooltip != next.tooltip) {
        let _ = tray.set_tooltip(Some(next.tooltip.as_str()));
    }
    if changed(&|p| p.count != next.count) {
        set_count(app, &tray, next.count);
    }
    crate::tray_popover::emit_state(app);
    hub.superseded_while_applying(seq)
}

/// 다음 [`sync`] 가 메뉴·배지를 다시 만들게 한다(OS 가 체크 표시를 먼저 뒤집었거나 Dock 이 배지를 잃었을 때).
pub(super) fn invalidate<R: Runtime>(app: &AppHandle<R>, menu: bool, count: bool) {
    if let Some(hub) = app.try_state::<TrayHub>()
        && let Some(shown) = lock(&hub.shown).shown.as_mut()
    {
        if menu {
            shown.spec.clear();
        }
        if count {
            shown.count = usize::MAX;
        }
    }
}

/// 방송 중 수 — macOS 메뉴 막대 아이콘 옆 숫자와 Dock 배지.
fn set_count<R: Runtime>(app: &AppHandle<R>, tray: &tauri::tray::TrayIcon<R>, count: usize) {
    let _ = tray.set_title(if count > 0 {
        Some(count.to_string())
    } else {
        None
    });
    if let Some(w) = app.get_webview_window(crate::MAIN_WINDOW) {
        let _ = w.set_badge_count(if count > 0 { Some(count as i64) } else { None });
    }
}

/// 화면이 알려 준 지금 시청 중·음소거(바뀌었을 때만 온다).
#[tauri::command]
pub fn tray_set_state(app: AppHandle, state: TrayFrontState) {
    let Some(hub) = app.try_state::<TrayHub>() else {
        return;
    };
    {
        let mut m = lock(&hub.model);
        if m.front == state {
            return;
        }
        m.front = state;
    }
    sync(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(count: usize) -> Shown {
        let mut s = shown_of(&TrayModel::default(), 16, true);
        s.count = count;
        s
    }

    /// 먼저 계산한 옛 상태(순번 1)가 새 상태(순번 2)보다 늦게 잠금을 잡아도 맡지 않는다.
    #[test]
    fn older_computation_never_replaces_a_newer_one() {
        let hub = TrayHub::default();
        let old = hub.take_seq();
        let new = hub.take_seq();
        assert!(hub.claim(new, &shown(2)).is_some(), "새 상태는 그린다");
        assert!(
            hub.claim(old, &shown(1)).is_none(),
            "옛 상태가 새 상태를 덮었다"
        );
        assert_eq!(lock(&hub.shown).shown.as_ref().map(|s| s.count), Some(2));
        // 같은 것은 다시 그리지 않는다.
        let again = hub.take_seq();
        assert!(hub.claim(again, &shown(2)).is_none());
        assert!(!hub.superseded_while_applying(again));
    }

    /// 적용하는 동안 더 새 순번이 맡으면 다음 sync 가 모두 다시 그리게 비운다.
    #[test]
    fn newer_claim_during_apply_forces_a_full_redraw() {
        let hub = TrayHub::default();
        let first = hub.take_seq();
        assert!(hub.claim(first, &shown(1)).is_some());
        let second = hub.take_seq();
        assert!(hub.claim(second, &shown(2)).is_some());
        assert!(hub.superseded_while_applying(first));
        assert!(lock(&hub.shown).shown.is_none());
        let third = hub.take_seq();
        assert!(
            matches!(hub.claim(third, &shown(2)), Some(None)),
            "비운 뒤에는 같은 상태도 모두 다시 그린다"
        );
    }
}
