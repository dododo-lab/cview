//! OS 네트워크 경로 감시 — 연결 여부·비싼 회선(휴대폰 핫스팟·테더링)·제한 회선(macOS 저데이터 모드)을 OS 에서 직접 받는다.
//!
//! - 화면(웹뷰)의 `online`/`offline` 은 연결 여부만 알려 주고 회선 종류는 모른다. 그래서 핫스팟에서도 썸네일·미리보기·
//!   영상을 평소처럼 받았다. 여기서 받은 값으로 화면이 '데이터 절약'(설정 › 일반)을 자동으로 켠다.
//! - 오프라인 → 온라인, 연결된 채 회선이 바뀜(와이파이 ↔ 핫스팟)은 [`crate::commands::player::network_recovered`] 로
//!   채팅·팔로잉·알림·HTTP 연결을 한꺼번에 깨운다(웹뷰 `online` 은 회선 전환을 알리지 않는다). 영상 프록시의 연결 풀은
//!   그 앞에서 [`wake_players`] 가 비운다.
//! - macOS 는 Network.framework `nw_path_monitor`, Windows 는 `NotifyNetworkConnectivityHintChange`(Windows 10 2004 이상 —
//!   없으면 조용히 감시하지 않는다), 다른 OS 는 감시하지 않는다(늘 '알 수 없음' — 자동 절약은 꺼짐). [C9] 예전엔 Windows 도
//!   감시하지 않아, 핫스팟·데이터 한도 회선에서도 자동 데이터 절약이 켜지지 않았고 회선 전환 뒤 연결 복구도 웹뷰 `online`
//!   (오프라인을 거칠 때만)에 기댔다.

use cview_app_core::viewmodels::player::PlayerViewModel;
use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// 화면에 보내는 이벤트 이름(api.js `Events.networkPath`).
pub const EVENT: &str = "system://network-path";

/// 회선 종류.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Interface {
    Wifi,
    Cellular,
    Wired,
    Other,
    None,
}

/// 경로 한 상태.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathSample {
    pub online: bool,
    /// 비싼 회선 — 휴대폰 핫스팟·테더링·셀룰러.
    pub expensive: bool,
    /// 제한 회선 — macOS '저데이터 모드'.
    pub constrained: bool,
    pub interface: Interface,
}

impl PathSample {
    /// 데이터를 아껴야 하는 회선인가.
    pub fn conserve(&self) -> bool {
        self.online && (self.expensive || self.constrained)
    }
}

/// 이전 상태에서 이번 상태로 바뀌었을 때 연결 복구(채팅·팔로잉·HTTP 깨우기)를 할지. 순수 함수.
/// 오프라인 → 온라인, 또는 연결된 채 회선 종류가 바뀐 경우(와이파이 → 핫스팟)만.
pub fn is_recovery(previous: Option<PathSample>, next: PathSample) -> bool {
    match previous {
        None => false,
        Some(p) => next.online && (!p.online || p.interface != next.interface),
    }
}

/// 단독 시청 화면과 멀티라이브 패인의 영상 연결을 깨운다 — 예전엔 이 신호가 API·채팅에만 가서, 회선이 돌아온 뒤에도 영상이
/// 옛 회선에 묶인 연결에서 시간 초과를 되풀이했다(2026-12 로그 약 22초).
fn wake_players<'a>(players: impl IntoIterator<Item = &'a PlayerViewModel>) {
    for player in players {
        player.network_route_recovered();
    }
}

static CURRENT: Mutex<Option<PathSample>> = Mutex::new(None);

/// 마지막으로 받은 경로(아직 모르면 `None`).
pub fn current() -> Option<PathSample> {
    *CURRENT.lock().unwrap_or_else(|e| e.into_inner())
}

/// 지금 경로 — 화면이 시작할 때 묻는다(이벤트는 바뀔 때만 온다).
#[tauri::command]
pub fn network_path_state() -> Option<PathSample> {
    current()
}

/// Windows 연결 힌트 → 경로. 순수 함수(모든 OS 에서 시험한다).
///
/// - `level`: `NL_NETWORK_CONNECTIVITY_LEVEL_HINT` — 0 알 수 없음(이 힌트는 버린다: `None`), 1 없음·2 로컬만·5 숨김은
///   오프라인, 3 인터넷·4 제한된 인터넷(캡티브 포털)은 온라인.
/// - `cost`: `NL_NETWORK_CONNECTIVITY_COST_HINT` — 2 고정(데이터 요금제)·3 종량은 비싼 회선. 로밍도 비싼 회선.
/// - 데이터 한도에 다가갔거나 넘었으면 제한 회선(macOS '저데이터 모드'와 같게 데이터 절약을 켠다).
/// - `if_type`: 기본 경로 인터페이스의 IANA 종류(`IF_TYPE_*`) — 71 와이파이, 6 유선, 243·244 셀룰러(WWAN).
pub fn sample_from_windows_hint(
    level: i32,
    cost: i32,
    approaching_limit: bool,
    over_limit: bool,
    roaming: bool,
    if_type: Option<u32>,
) -> Option<PathSample> {
    const LEVEL_UNKNOWN: i32 = 0;
    const LEVEL_INTERNET: i32 = 3;
    const LEVEL_CONSTRAINED_INTERNET: i32 = 4;
    const COST_FIXED: i32 = 2;
    const COST_VARIABLE: i32 = 3;
    const IF_ETHERNET: u32 = 6;
    const IF_WIFI: u32 = 71;
    const IF_WWAN: u32 = 243;
    const IF_WWAN2: u32 = 244;
    if level == LEVEL_UNKNOWN {
        return None;
    }
    let online = level == LEVEL_INTERNET || level == LEVEL_CONSTRAINED_INTERNET;
    let interface = match (online, if_type) {
        (false, _) => Interface::None,
        (true, Some(IF_WIFI)) => Interface::Wifi,
        (true, Some(IF_ETHERNET)) => Interface::Wired,
        (true, Some(IF_WWAN | IF_WWAN2)) => Interface::Cellular,
        (true, _) => Interface::Other,
    };
    Some(PathSample {
        online,
        expensive: online
            && (cost == COST_FIXED
                || cost == COST_VARIABLE
                || roaming
                || interface == Interface::Cellular),
        constrained: online && (approaching_limit || over_limit),
        interface,
    })
}

/// 감시를 멈춘다(앱 종료 때) — Windows 는 등록한 알림을 취소하고 콜백 문맥을 놓는다. 다른 OS 는 할 일이 없다.
pub fn stop() {
    platform::stop();
}

/// 감시를 시작한다(앱 시작 때 한 번).
pub fn start(app: AppHandle) {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<PathSample>();
    if !platform::start(tx) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        while let Some(mut sample) = rx.recv().await {
            // 회선이 바뀔 때는 짧은 시간에 여러 번 온다(끊김 → 새 회선) — 0.8초 조용해질 때까지 기다려 마지막 것만.
            loop {
                match tokio::time::timeout(Duration::from_millis(800), rx.recv()).await {
                    Ok(Some(next)) => sample = next,
                    Ok(None) => return,
                    Err(_) => break,
                }
            }
            let previous = {
                let mut cur = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
                let previous = *cur;
                *cur = Some(sample);
                previous
            };
            if previous == Some(sample) {
                continue;
            }
            tracing::info!(
                online = sample.online,
                expensive = sample.expensive,
                constrained = sample.constrained,
                interface = ?sample.interface,
                "네트워크 경로"
            );
            let _ = app.emit(EVENT, sample);
            if is_recovery(previous, sample) {
                // `network_recovered` 안에 넣지 않는다 — 잠자기 복귀·웹뷰 online 명령은 플레이어를 먼저 깨운 뒤 그 함수를
                // 부르므로, 같은 신호에 연결 풀을 두 번 버린다.
                if let (Some(services), Some(shell)) = (
                    app.try_state::<crate::state::AppServices>(),
                    app.try_state::<crate::multi_live::MultiLiveShell>(),
                ) {
                    let panes = shell.registry.players();
                    wake_players(
                        std::iter::once(&services.player)
                            .chain(panes.iter().map(|pane| pane.view_model())),
                    );
                }
                crate::commands::player::network_recovered(&app);
            }
        }
    });
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{Interface, PathSample};
    use std::ffi::{c_char, c_void};

    #[link(name = "Network", kind = "framework")]
    unsafe extern "C" {
        fn nw_path_monitor_create() -> *mut c_void;
        fn nw_path_monitor_set_queue(monitor: *mut c_void, queue: *mut c_void);
        fn nw_path_monitor_set_update_handler(
            monitor: *mut c_void,
            handler: &block2::Block<dyn Fn(*mut c_void) + 'static>,
        );
        fn nw_path_monitor_start(monitor: *mut c_void);
        fn nw_path_get_status(path: *mut c_void) -> i32;
        fn nw_path_is_expensive(path: *mut c_void) -> bool;
        fn nw_path_is_constrained(path: *mut c_void) -> bool;
        fn nw_path_uses_interface_type(path: *mut c_void, interface_type: i32) -> bool;
    }

    unsafe extern "C" {
        fn dispatch_queue_create(label: *const c_char, attr: *mut c_void) -> *mut c_void;
    }

    // nw_path_status_t · nw_interface_type_t (Network/path.h · interface.h)
    const STATUS_SATISFIED: i32 = 1;
    const IF_WIFI: i32 = 1;
    const IF_CELLULAR: i32 = 2;
    const IF_WIRED: i32 = 3;

    /// 경로 → 상태. 콜백 안에서만 부른다(경로 객체는 그동안만 유효하다).
    unsafe fn sample(path: *mut c_void) -> PathSample {
        // SAFETY: 호출자(갱신 콜백)가 넘긴 경로 객체는 콜백 동안 유효하다 — 읽기 함수만 부른다.
        unsafe {
            let online = nw_path_get_status(path) == STATUS_SATISFIED;
            let interface = if !online {
                Interface::None
            } else if nw_path_uses_interface_type(path, IF_WIFI) {
                Interface::Wifi
            } else if nw_path_uses_interface_type(path, IF_CELLULAR) {
                Interface::Cellular
            } else if nw_path_uses_interface_type(path, IF_WIRED) {
                Interface::Wired
            } else {
                Interface::Other
            };
            PathSample {
                online,
                expensive: online && nw_path_is_expensive(path),
                constrained: online && nw_path_is_constrained(path),
                interface,
            }
        }
    }

    pub fn start(tx: tokio::sync::mpsc::UnboundedSender<PathSample>) -> bool {
        // SAFETY: Network.framework·libdispatch C API. 감시기와 큐는 앱이 끝날 때까지 살린다(취소하지 않음).
        // 갱신 블록은 감시기가 복사해 들고 있으므로 여기서 만든 RcBlock 은 등록 뒤 놓아도 된다.
        unsafe {
            let monitor = nw_path_monitor_create();
            if monitor.is_null() {
                return false;
            }
            let queue = dispatch_queue_create(c"cview.network-path".as_ptr(), std::ptr::null_mut());
            if queue.is_null() {
                return false;
            }
            nw_path_monitor_set_queue(monitor, queue);
            let handler = block2::RcBlock::new(move |path: *mut c_void| {
                if !path.is_null() {
                    let _ = tx.send(sample(path));
                }
            });
            nw_path_monitor_set_update_handler(monitor, &handler);
            nw_path_monitor_start(monitor);
        }
        true
    }

    /// 감시기는 앱이 끝날 때까지 살린다(프로세스가 끝나며 함께 정리된다).
    pub fn stop() {}
}

/// Windows — `iphlpapi.dll` 의 `NotifyNetworkConnectivityHintChange`(Windows 10 2004 이상).
///
/// - 함수는 실행 중에 찾는다(`GetProcAddress`) — 정적으로 가져오면 그 함수가 없는 옛 Windows 에서 앱이 아예 뜨지 않는다.
///   없으면 감시하지 않는다(예전과 같다).
/// - 연결 힌트는 연결 수준·비용이 바뀔 때만 온다 — 와이파이 → 유선처럼 둘 다 그대로인 회선 전환은 알리지 않는다. 그래서
///   IP 주소 변경 알림(`NotifyUnicastIpAddressChange`)도 받아, 그때마다 지금 힌트(`GetNetworkConnectivityHint`)와 기본
///   경로의 인터페이스 종류를 다시 읽는다. 잦은 알림은 [`super::start`] 가 0.8초 모아 같은 값은 버린다.
/// - 콜백은 시스템 스레드 풀에서 불린다. 문맥은 `UnboundedSender`(Send + Sync)와 함수 포인터를 담은 상자 하나이고, 등록
///   핸들과 함께 전역에 두었다가 [`stop`] 이 `CancelMibChangeNotify2`(진행 중인 콜백이 끝날 때까지 기다린다) 뒤에 놓는다.
#[cfg(windows)]
mod platform {
    use super::PathSample;
    use std::ffi::c_void;
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::{HANDLE, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        CancelMibChangeNotify2, GetBestInterface, GetIfEntry, MIB_IFROW, MIB_NOTIFICATION_TYPE,
        MIB_UNICASTIPADDRESS_ROW, NotifyUnicastIpAddressChange,
        PNETWORK_CONNECTIVITY_HINT_CHANGE_CALLBACK,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_UNSPEC, NL_NETWORK_CONNECTIVITY_HINT};
    use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

    type Tx = tokio::sync::mpsc::UnboundedSender<PathSample>;
    type NotifyFn = unsafe extern "system" fn(
        PNETWORK_CONNECTIVITY_HINT_CHANGE_CALLBACK,
        *const c_void,
        bool,
        *mut HANDLE,
    ) -> u32;
    type GetHintFn = unsafe extern "system" fn(*mut NL_NETWORK_CONNECTIVITY_HINT) -> u32;
    type RawProc = unsafe extern "system" fn() -> isize;

    /// 콜백 문맥.
    struct Context {
        tx: Tx,
        get_hint: Option<GetHintFn>,
    }

    /// 등록 — (힌트 알림 핸들, 주소 알림 핸들(없으면 0), 문맥 `Box<Context>` 의 주소). 원시 포인터는 Send 가 아니라
    /// `usize` 로 들고 있다.
    static REGISTRATION: Mutex<Option<(usize, usize, usize)>> = Mutex::new(None);

    /// 지금 기본 경로(인터넷 쪽) 인터페이스의 종류. 경로를 고르기만 하고 패킷은 보내지 않는다.
    fn default_interface_type() -> Option<u32> {
        // 8.8.8.8 — 네트워크 바이트 순서(메모리상 8,8,8,8)라 어느 쪽으로 읽어도 같다.
        const PUBLIC_V4: u32 = u32::from_ne_bytes([8, 8, 8, 8]);
        // SAFETY: 출력 인자는 이 함수의 지역 변수이고, `MIB_IFROW` 는 0 으로 채워도 되는 C 구조체다.
        unsafe {
            let mut index = 0u32;
            if GetBestInterface(PUBLIC_V4, &mut index) != NO_ERROR {
                return None;
            }
            let mut row: MIB_IFROW = std::mem::zeroed();
            row.dwIndex = index;
            (GetIfEntry(&mut row) == NO_ERROR).then_some(row.dwType)
        }
    }

    fn send(context: &Context, hint: &NL_NETWORK_CONNECTIVITY_HINT) {
        let sample = super::sample_from_windows_hint(
            hint.ConnectivityLevel,
            hint.ConnectivityCost,
            hint.ApproachingDataLimit,
            hint.OverDataLimit,
            hint.Roaming,
            default_interface_type(),
        );
        if let Some(sample) = sample {
            let _ = context.tx.send(sample);
        }
    }

    unsafe extern "system" fn on_hint(context: *const c_void, hint: NL_NETWORK_CONNECTIVITY_HINT) {
        // SAFETY: 문맥은 `start` 가 만든 `Box<Context>` 이고, `stop` 은 알림을 모두 취소(진행 중인 콜백 완료까지 대기)한
        // 뒤에야 놓는다.
        if let Some(context) = unsafe { (context as *const Context).as_ref() } {
            send(context, &hint);
        }
    }

    unsafe extern "system" fn on_address(
        context: *const c_void,
        _row: *const MIB_UNICASTIPADDRESS_ROW,
        _kind: MIB_NOTIFICATION_TYPE,
    ) {
        // SAFETY: `on_hint` 와 같다.
        let Some(context) = (unsafe { (context as *const Context).as_ref() }) else {
            return;
        };
        let Some(get_hint) = context.get_hint else {
            return;
        };
        // SAFETY: 출력 인자는 지역 변수이고 힌트는 0 으로 채워도 되는 C 구조체다.
        let mut hint: NL_NETWORK_CONNECTIVITY_HINT = unsafe { std::mem::zeroed() };
        if unsafe { get_hint(&mut hint) } == NO_ERROR {
            send(context, &hint);
        }
    }

    pub fn start(tx: Tx) -> bool {
        let mut registration = REGISTRATION.lock().unwrap_or_else(|e| e.into_inner());
        if registration.is_some() {
            return false;
        }
        let dll: Vec<u16> = "iphlpapi.dll\0".encode_utf16().collect();
        // SAFETY: Win32 C API. 함수 포인터는 문서의 시그니처로 바꾼다.
        unsafe {
            let module = LoadLibraryW(dll.as_ptr());
            if module.is_null() {
                return false;
            }
            let Some(notify) = GetProcAddress(
                module,
                c"NotifyNetworkConnectivityHintChange".as_ptr().cast(),
            ) else {
                tracing::info!(
                    "네트워크 경로: 이 Windows 에는 연결 힌트 알림이 없어 감시하지 않습니다"
                );
                return false;
            };
            let notify = std::mem::transmute::<RawProc, NotifyFn>(notify);
            let get_hint = GetProcAddress(module, c"GetNetworkConnectivityHint".as_ptr().cast())
                .map(|p| std::mem::transmute::<RawProc, GetHintFn>(p));
            let context = Box::into_raw(Box::new(Context { tx, get_hint }));
            let mut hint_handle: HANDLE = std::ptr::null_mut();
            // 첫 알림(지금 상태)도 받는다 — 화면이 시작할 때 묻는 [`super::current`] 를 채운다.
            let status = notify(
                Some(on_hint),
                context as *const c_void,
                true,
                &mut hint_handle,
            );
            if status != NO_ERROR || hint_handle.is_null() {
                drop(Box::from_raw(context));
                tracing::warn!(
                    status,
                    "네트워크 경로: 연결 힌트 알림 등록 실패 — 감시하지 않습니다"
                );
                return false;
            }
            // 회선 전환 알림(보조) — 실패해도 힌트 알림만으로 계속한다.
            let mut address_handle: HANDLE = std::ptr::null_mut();
            if NotifyUnicastIpAddressChange(
                AF_UNSPEC,
                Some(on_address),
                context as *const c_void,
                false,
                &mut address_handle,
            ) != NO_ERROR
            {
                address_handle = std::ptr::null_mut();
            }
            *registration = Some((
                hint_handle as usize,
                address_handle as usize,
                context as usize,
            ));
        }
        true
    }

    pub fn stop() {
        let Some((hint, address, context)) = REGISTRATION
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        else {
            return;
        };
        // SAFETY: `start` 가 등록한 핸들·문맥이다. 두 알림의 취소가 모두 성공해 더 이상 콜백이 오지 않을 때만 문맥을
        // 놓는다(실패하면 프로세스가 끝날 때까지 새게 둔다 — 놓은 뒤 콜백이 오는 것보다 낫다).
        unsafe {
            let hint_done = CancelMibChangeNotify2(hint as HANDLE) == NO_ERROR;
            let address_done =
                address == 0 || CancelMibChangeNotify2(address as HANDLE) == NO_ERROR;
            if hint_done && address_done {
                drop(Box::from_raw(context as *mut Context));
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    use super::PathSample;

    pub fn start(_tx: tokio::sync::mpsc::UnboundedSender<PathSample>) -> bool {
        false
    }

    pub fn stop() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(online: bool, interface: Interface) -> PathSample {
        PathSample {
            online,
            expensive: false,
            constrained: false,
            interface,
        }
    }

    #[test]
    fn recovery_only_on_coming_back_or_switching_while_online() {
        assert!(
            !is_recovery(None, s(true, Interface::Wifi)),
            "처음 받은 상태는 복구가 아니다"
        );
        assert!(is_recovery(
            Some(s(false, Interface::None)),
            s(true, Interface::Wifi)
        ));
        assert!(is_recovery(
            Some(s(true, Interface::Wifi)),
            s(true, Interface::Cellular)
        ));
        assert!(!is_recovery(
            Some(s(true, Interface::Wifi)),
            s(true, Interface::Wifi)
        ));
        assert!(!is_recovery(
            Some(s(true, Interface::Wifi)),
            s(false, Interface::None)
        ));
    }

    /// [C9] Windows 연결 힌트 → 경로 — 알 수 없음은 버리고, 데이터 요금제·로밍·셀룰러는 비싼 회선, 한도는 제한 회선.
    #[test]
    fn windows_hint_maps_to_path_sample() {
        // 알 수 없음은 상태를 바꾸지 않는다.
        assert_eq!(
            sample_from_windows_hint(0, 1, false, false, false, Some(71)),
            None
        );
        // 무제한 와이파이·유선 — 아끼지 않는다.
        let wifi = sample_from_windows_hint(3, 1, false, false, false, Some(71)).unwrap();
        assert_eq!(wifi, s(true, Interface::Wifi));
        assert!(!wifi.conserve());
        assert_eq!(
            sample_from_windows_hint(3, 0, false, false, false, Some(6)).unwrap(),
            s(true, Interface::Wired)
        );
        // 데이터 통신 연결(종량제로 설정한 핫스팟)·고정 요금제·로밍 — 비싼 회선.
        for (cost, roaming) in [(3, false), (2, false), (1, true)] {
            let p = sample_from_windows_hint(3, cost, false, false, roaming, Some(71)).unwrap();
            assert!(p.expensive && p.conserve(), "cost={cost} roaming={roaming}");
        }
        // 셀룰러 모뎀은 비용 힌트가 없어도 비싼 회선.
        let wwan = sample_from_windows_hint(4, 0, false, false, false, Some(243)).unwrap();
        assert_eq!(wwan.interface, Interface::Cellular);
        assert!(wwan.expensive);
        // 데이터 한도에 다가감 — 제한 회선.
        let limited = sample_from_windows_hint(3, 1, true, false, false, Some(71)).unwrap();
        assert!(limited.constrained && limited.conserve());
        // 연결 없음·로컬만 — 오프라인(종류·비용은 보지 않는다).
        for level in [1, 2, 5] {
            let p = sample_from_windows_hint(level, 3, true, true, true, Some(71)).unwrap();
            assert_eq!(p, s(false, Interface::None), "level={level}");
        }
        // 오프라인 → 와이파이, 와이파이 → 셀룰러는 복구로 이어진다(macOS 와 같은 길).
        let offline = sample_from_windows_hint(1, 0, false, false, false, None).unwrap();
        assert!(is_recovery(Some(offline), wifi));
        assert!(is_recovery(Some(wifi), wwan));
        // 종류를 못 읽어도 온라인이면 '그 밖'.
        assert_eq!(
            sample_from_windows_hint(3, 1, false, false, false, None)
                .unwrap()
                .interface,
            Interface::Other
        );
    }

    #[test]
    fn conserve_on_expensive_or_constrained_only_when_online() {
        let mut p = s(true, Interface::Wifi);
        assert!(!p.conserve());
        p.expensive = true;
        assert!(p.conserve(), "아이폰 핫스팟은 비싼 와이파이로 온다");
        p.online = false;
        assert!(!p.conserve());
        let c = PathSample {
            constrained: true,
            ..s(true, Interface::Wired)
        };
        assert!(c.conserve(), "저데이터 모드");
    }

    /// 단독 시청 화면 하나와 멀티라이브 패인 둘 — 저마다 연결 풀을 한 번씩만 버리고, 재생 중인 페이지에는 아무 명령도 보내지 않는다.
    #[tokio::test]
    async fn recovery_wakes_every_player_pool_once_without_touching_the_page() {
        use crate::engine::WebViewHlsEngine;
        use cview_app_core::viewmodels::player::StartStreamRequest;
        use cview_player::hlsjs::HlsJsStreamingProfile;
        use std::sync::Arc;

        let sent = Arc::new(Mutex::new(Vec::<cview_player::hlsjs::JsCall>::new()));
        let mut players = Vec::new();
        for channel in ["single", "pane-a", "pane-b"] {
            let vm = PlayerViewModel::new(None);
            vm.set_multi_live(channel != "single");
            let log = sent.clone();
            vm.inject_engine(Arc::new(WebViewHlsEngine::new(
                Arc::new(move |call| log.lock().unwrap().push(call)),
                HlsJsStreamingProfile::LowLatency,
                true,
            )));
            let url = url::Url::parse("https://video.pstatic.net/live/a.m3u8").unwrap();
            let mut req = StartStreamRequest::new(channel, url.clone());
            // 마스터를 미리 넣어 매니페스트 요청(실제 네트워크)이 나가지 않게 한다.
            req.prefetched_manifest = Some(cview_player::MasterPlaylist {
                variants: Vec::new(),
                uri: url,
            });
            vm.start_stream(req).await;
            let proxy = vm.read().coordinator().unwrap().stream_proxy().clone();
            assert!(proxy.upstream_client().is_some());
            players.push(vm);
        }
        let commands = sent.lock().unwrap().len();
        let resets = || -> Vec<usize> {
            players
                .iter()
                .map(|p| p.stream_diagnostics().unwrap().proxy.connection_resets)
                .collect()
        };
        assert_eq!(resets(), [0, 0, 0]);
        wake_players(&players);
        assert_eq!(resets(), [1, 1, 1]);
        // 이어서 또 와도 새 연결 풀이 생기기 전이면 버릴 것이 없다.
        wake_players(&players);
        assert_eq!(resets(), [1, 1, 1]);
        assert_eq!(
            sent.lock().unwrap().len(),
            commands,
            "재생 중인 페이지에 명령을 보냈다"
        );
        for p in &players {
            p.stop_stream().await;
        }
    }
}
