//! 창·시스템 연동 설정 적용 — 항상 위(SYS-17), 로그인 시 자동 실행(SYS-18), 창 위치·크기 기억(SYS-16).
//!
//! 원본: `GeneralSettings.alwaysOnTop/launchAtLogin/restoreWindowOnLaunch`, `WindowFrameAutosave`.
//! 자동 실행은 플러그인 없이 macOS LaunchAgent plist 를 쓴다(다른 OS 는 아직 지원하지 않는다).

use std::path::{Path, PathBuf};

use cview_core::models::settings::GeneralSettings;
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Runtime,
    WebviewWindow,
};

use crate::MAIN_WINDOW;

const FRAME_FILE: &str = "window-frame.json";
const LAUNCH_AGENT_LABEL: &str = "app.cview.rust.launcher";

/// 저장한 창 위치·크기(물리 픽셀 — macOS 는 화면 좌표에 그 창이 있던 모니터의 배율을 곱한 값이다).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct WindowFrame {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    /// 최대화한 채였는가 — 위치·크기는 최대화 전 보통 창 값이다(옛 파일엔 없음 = false).
    #[serde(default)]
    pub maximized: bool,
    /// 저장할 때 창이 있던 모니터의 배율 — macOS 에서 화면 좌표로 되돌리는 데 쓴다([`WindowFrame::logical`]). 옛 파일엔 없다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale: Option<f64>,
}

impl WindowFrame {
    /// 너무 작거나 말이 안 되는 값은 버린다.
    pub fn is_sane(&self) -> bool {
        self.width >= 600 && self.height >= 400 && self.width <= 20_000 && self.height <= 20_000
    }

    /// 배율을 나눈 화면 좌표(논리 픽셀). 배율을 모르면(옛 파일) `None`. 순수 함수.
    ///
    /// macOS 의 물리 값은 모니터마다 제 배율이 곱해져 있어 서로 견줄 수 없다 — 되살릴 때 창은 아직 주 모니터에 있어, 다른 모니터에서
    /// 저장한 물리 값을 그대로 주면 주 모니터의 배율로 나뉘었다. 2배 내장 화면과 1배 외장을 함께 쓰면 창이 절반 크기로 엉뚱한 곳에 뜨거나
    /// 어느 화면에도 없는 자리에 놓였고, 그 자리가 다시 저장돼 실행할 때마다 되풀이됐다.
    pub fn logical(&self) -> Option<Self> {
        let scale = self.scale.filter(|s| s.is_finite() && *s >= 0.5)?;
        Some(Self {
            x: scaled_down(f64::from(self.x), scale),
            y: scaled_down(f64::from(self.y), scale),
            width: scaled_down(f64::from(self.width), scale).unsigned_abs(),
            height: scaled_down(f64::from(self.height), scale).unsigned_abs(),
            ..*self
        })
    }
}

fn scaled_down(value: f64, scale: f64) -> i32 {
    // i32 범위의 값을 0.5 이상으로 나눈다 — 넘치지 않게 as 가 끝 값으로 자른다
    #[allow(clippy::cast_possible_truncation)]
    let rounded = (value / scale).round() as i32;
    rounded
}

/// 모니터 영역(물리 픽셀, 좌상단 원점).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl ScreenRect {
    /// 이 모니터의 배율을 나눈 화면 좌표(논리 픽셀) — [`WindowFrame::logical`] 과 견준다. 순수 함수.
    pub fn logical(&self, scale: f64) -> Self {
        let scale = if scale.is_finite() && scale >= 0.5 {
            scale
        } else {
            1.0
        };
        Self {
            x: scaled_down(f64::from(self.x), scale),
            y: scaled_down(f64::from(self.y), scale),
            width: scaled_down(f64::from(self.width), scale).unsigned_abs(),
            height: scaled_down(f64::from(self.height), scale).unsigned_abs(),
        }
    }
}

/// 저장한 창을 지금 모니터 위에 잡을 수 있는가 — 어느 모니터와 가로로 120px 이상 겹치고, 창 윗변(제목 막대)이
/// 그 모니터 안에 있어야 한다. 외장 모니터를 뺐거나 배치를 바꾼 뒤 그 좌표로 되살리면 창이 화면 밖에 떠
/// 실행할 때마다 보이지 않았다. 모니터 목록을 못 얻으면(빈 목록) 막지 않는다. 순수 함수.
pub fn frame_is_reachable(frame: &WindowFrame, screens: &[ScreenRect]) -> bool {
    screens.is_empty() || holding_screen(frame, screens).is_some()
}

/// 저장한 창의 제목 막대를 잡는 첫 모니터([`frame_is_reachable`] 의 조건). 순수 함수.
fn holding_screen<'a>(frame: &WindowFrame, screens: &'a [ScreenRect]) -> Option<&'a ScreenRect> {
    const MIN_OVERLAP: i64 = 120;
    const TITLE_BAR: i64 = 40;
    let (fx, fy, fw) = (
        i64::from(frame.x),
        i64::from(frame.y),
        i64::from(frame.width),
    );
    screens.iter().find(|m| {
        let (mx, my) = (i64::from(m.x), i64::from(m.y));
        let (mw, mh) = (i64::from(m.width), i64::from(m.height));
        let overlap = (fx + fw).min(mx + mw) - fx.max(mx);
        overlap >= MIN_OVERLAP.min(fw) && fy >= my && fy <= my + mh - TITLE_BAR
    })
}

/// [62차] 되살릴 창을 그 모니터에 맞춘다 — 너비는 모니터 너비까지, 높이는 창 윗변부터 모니터 아래까지로 줄인다.
/// 예전엔 해상도를 낮추거나(디스플레이 '더 큰 텍스트') 같은 자리의 모니터를 더 작은 것으로 바꾼 뒤 실행하면 예전 큰 크기
/// 그대로 되살아나, 창 아래·오른쪽(크기 조절 모서리·채팅 입력칸)이 화면 밖에 남았다. 잡는 모니터가 없으면 그대로. 순수 함수.
pub fn fit_frame_to_screens(frame: &WindowFrame, screens: &[ScreenRect]) -> WindowFrame {
    let Some(m) = holding_screen(frame, screens) else {
        return *frame;
    };
    let bottom_room = i64::from(m.y) + i64::from(m.height) - i64::from(frame.y);
    WindowFrame {
        width: frame.width.min(m.width),
        height: u32::try_from(bottom_room.clamp(1, i64::from(frame.height)))
            .unwrap_or(frame.height),
        ..*frame
    }
}

pub fn load_frame(dir: &Path) -> Option<WindowFrame> {
    let raw = std::fs::read(dir.join(FRAME_FILE)).ok()?;
    serde_json::from_slice::<WindowFrame>(&raw)
        .ok()
        .filter(WindowFrame::is_sane)
}

/// 지금 창 위치·크기. 최소화·전체 화면이거나 말이 안 되는 값이면 `None`.
pub fn current_frame<R: Runtime>(window: &WebviewWindow<R>) -> Option<WindowFrame> {
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else {
        return None;
    };
    if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return None;
    }
    let frame = WindowFrame {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized: window.is_maximized().unwrap_or(false),
        scale: window.scale_factor().ok(),
    };
    frame.is_sane().then_some(frame)
}

/// 최대화 중 값은 위치·크기를 앞 보통 창 값으로 둔다 — 예전엔 최대화한 채 끄면 화면 크기를 보통 창 크기로 저장해,
/// 다음 실행부터 원래 크기로 돌아갈 수 없었다. 앞 값이 없으면(처음부터 최대화) 지금 값을 쓴다. 순수 함수.
pub fn merge_frame(normal: Option<WindowFrame>, now: WindowFrame) -> WindowFrame {
    match normal {
        Some(n) if now.maximized => WindowFrame {
            maximized: true,
            ..n
        },
        _ => now,
    }
}

/// 창 위치 파일을 쓴다. 썼으면 `true`.
pub fn write_frame(dir: &Path, frame: &WindowFrame) -> bool {
    serde_json::to_vec(frame).is_ok_and(|json| {
        cview_persistence::json::write_atomic(&dir.join(FRAME_FILE), &json).is_ok()
    })
}

/// 창을 끄는 동안 위치 저장을 미룬다.
///
/// 이동·크기 조절 이벤트는 끄는 동안 초당 수십 번 메인 스레드로 온다. 매번 원자 쓰기(macOS `F_FULLFSYNC`, 한 번
/// 약 5ms)를 하면 끄는 내내 메인 스레드가 막혔다. 마지막 이벤트 뒤 [`Self::QUIET`] 동안 조용하면 한 번만 백그라운드
/// 스레드에서 쓰고, 같은 값이면 다시 쓰지 않는다.
#[derive(Clone)]
pub struct FrameSaver {
    dir: PathBuf,
    state: std::sync::Arc<std::sync::Mutex<SaverState>>,
    /// 파일 쓰기를 한 줄로 세운다(39차 correctness C07). 쓰기마다 고유 임시 파일을 `rename` 하므로, 예전엔 늦게 끝난
    /// 백그라운드 쓰기(A)가 닫을 때 쓴 최신 값(B)을 덮어 디스크는 A·기억은 B 가 됐다.
    write: std::sync::Arc<std::sync::Mutex<()>>,
}

#[derive(Default)]
struct SaverState {
    pending: Option<WindowFrame>,
    written: Option<WindowFrame>,
    /// 마지막으로 본 보통(최대화 아닌) 창 값 — 시작 때 파일 값에서 출발한다.
    normal: Option<WindowFrame>,
    generation: u64,
}

impl SaverState {
    fn note(&mut self, frame: WindowFrame) -> WindowFrame {
        let merged = merge_frame(self.normal, frame);
        if !frame.maximized {
            self.normal = Some(frame);
        }
        merged
    }
}

impl FrameSaver {
    pub const QUIET: std::time::Duration = std::time::Duration::from_millis(500);

    pub fn new(dir: PathBuf) -> Self {
        let normal = load_frame(&dir).map(|f| WindowFrame {
            maximized: false,
            ..f
        });
        Self {
            dir,
            state: std::sync::Arc::new(std::sync::Mutex::new(SaverState {
                normal,
                ..SaverState::default()
            })),
            write: std::sync::Arc::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, SaverState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 이동·크기 조절 — 값만 적어 두고 조용해지면 쓴다.
    pub fn schedule(&self, frame: Option<WindowFrame>) {
        let Some(frame) = frame else {
            return;
        };
        let generation = self.record(frame);
        let this = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Self::QUIET).await;
            // 끄는 동안 새 이동이 왔으면(드래그 중 대부분) 블로킹 풀까지 가지 않는다 — 쓰기는 마지막 이벤트가 한다.
            if this.lock().generation != generation {
                return;
            }
            let _ = tauri::async_runtime::spawn_blocking(move || this.flush_if(generation)).await;
        });
    }

    /// 밀린 값을 바꾸고 새 세대를 돌려준다.
    fn record(&self, frame: WindowFrame) -> u64 {
        let mut st = self.lock();
        st.pending = Some(st.note(frame));
        st.generation += 1;
        st.generation
    }

    /// 닫을 때 — 기다리지 않고 지금 값을 쓴다.
    pub fn save_now(&self, frame: Option<WindowFrame>) {
        let generation = {
            let mut st = self.lock();
            if let Some(frame) = frame {
                st.pending = Some(st.note(frame));
            }
            st.generation
        }; // 잠금을 놓은 뒤 쓴다(flush_if 가 다시 잠근다)
        self.flush_if(generation);
    }

    /// 그사이 새 이벤트가 없었으면(세대가 같으면) 밀린 값을 쓴다. 쓴 값과 같으면 건너뛴다.
    ///
    /// 쓰기 잠금 안에서 값을 고르고 쓴다 — 앞선 쓰기가 끝난 뒤에 고르므로 나중에 고른 값이 늘 마지막에 디스크에 남는다.
    /// `written` 은 쓰기가 성공한 뒤에만 바꾼다(실패하면 밀린 값으로 되돌려 다음 저장이 다시 쓴다) — 예전엔 쓰기 전에
    /// 바꿔, 한 번 실패하면 같은 위치의 다음 저장을 '이미 썼다'고 건너뛰었다.
    fn flush_if(&self, generation: u64) -> bool {
        let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let frame = {
            let mut st = self.lock();
            if st.generation != generation {
                return false;
            }
            let Some(frame) = st.pending.take() else {
                return false;
            };
            if st.written == Some(frame) {
                return false;
            }
            frame
        };
        let ok = write_frame(&self.dir, &frame);
        let mut st = self.lock();
        if ok {
            st.written = Some(frame);
        } else if st.pending.is_none() {
            st.pending = Some(frame);
        }
        ok
    }
}

/// 시작할 때 — 저장한 창 위치를 되살리고(설정이 켜져 있으면) 항상 위를 맞춘다.
pub fn apply_on_launch<R: Runtime>(app: &AppHandle<R>, dir: &Path, general: &GeneralSettings) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    if general.restore_window_on_launch
        && let Some(f) = load_frame(dir)
    {
        // macOS 는 화면 좌표(논리)로 견주고 건다 — 물리 값은 모니터마다 제 배율이 곱해져 있다([`WindowFrame::logical`]).
        // Windows 의 물리 좌표는 모든 모니터가 한 좌표계라 그대로 쓴다.
        let logical = cfg!(target_os = "macos").then(|| f.logical()).flatten();
        let screens: Vec<ScreenRect> = app
            .available_monitors()
            .unwrap_or_default()
            .into_iter()
            .map(|m| {
                let rect = ScreenRect {
                    x: m.position().x,
                    y: m.position().y,
                    width: m.size().width,
                    height: m.size().height,
                };
                match logical {
                    Some(_) => rect.logical(m.scale_factor()),
                    None => rect,
                }
            })
            .collect();
        let f = logical.unwrap_or(f);
        if frame_is_reachable(&f, &screens) {
            let f = fit_frame_to_screens(&f, &screens);
            if logical.is_some() {
                let _ = window.set_position(LogicalPosition::new(f.x, f.y));
                let _ = window.set_size(LogicalSize::new(f.width, f.height));
            } else {
                // 위치를 먼저 옮긴 뒤 크기를 준다 — 배율이 다른 모니터 사이에선 물리 크기를 지금(옮기기 전)
                // 모니터 배율로 바꿔 적용해, 되살릴 때마다 창이 절반·두 배가 됐다.
                let _ = window.set_position(PhysicalPosition::new(f.x, f.y));
                let _ = window.set_size(PhysicalSize::new(f.width, f.height));
            }
            if f.maximized {
                let _ = window.maximize();
            }
        } else {
            tracing::info!("저장한 창 위치가 지금 모니터 밖이라 가운데에 엽니다");
            let _ = window.center();
        }
    }
    let _ = window.set_always_on_top(general.always_on_top);
}

/// 설정을 바꿨을 때 — 항상 위·자동 실행을 즉시 반영한다. 자동 실행을 적용하지 못했으면 `false`(설정을 되돌릴 차례).
pub fn apply_general<R: Runtime>(app: &AppHandle<R>, general: &GeneralSettings) -> bool {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.set_always_on_top(general.always_on_top);
    }
    if let Err(e) = set_launch_at_login(general.launch_at_login) {
        tracing::warn!("로그인 시 자동 실행 설정 실패: {e}");
        return false;
    }
    true
}

fn launch_agent_path() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| {
        PathBuf::from(h)
            .join("Library/LaunchAgents")
            .join(format!("{LAUNCH_AGENT_LABEL}.plist"))
    })
}

/// LaunchAgent plist 내용 — 실행 파일 경로를 그대로 쓴다.
pub fn launch_agent_plist(exe: &Path) -> String {
    let exe = exe
        .to_string_lossy()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key><array><string>{exe}</string></array>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
"#
    )
}

/// 로그인 시 자동 실행 켜기·끄기(macOS LaunchAgent).
pub fn set_launch_at_login(on: bool) -> std::io::Result<()> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    let Some(path) = launch_agent_path() else {
        return Ok(());
    };
    if on {
        let exe = std::env::current_exe()?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let plist = launch_agent_plist(&exe);
        if std::fs::read_to_string(&path).ok().as_deref() != Some(plist.as_str()) {
            std::fs::write(&path, plist)?;
        }
    } else if path.exists() {
        std::fs::remove_file(&path)?;
    }
    Ok(())
}

/// [62차] 자동 실행 항목을 다시 써도 되는 실행 파일인가 — 설치된 `.app` 번들 안이고, 임시 위치(Gatekeeper 앱 이동
/// 격리 `AppTranslocation`·디스크 이미지 등 `/Volumes/…`)가 아니어야 한다. 개발용 `cargo run` 바이너리도 아니다. 순수 함수.
pub fn exe_is_stable_bundle(exe: &Path) -> bool {
    let s = exe.to_string_lossy();
    s.contains(".app/Contents/MacOS/")
        && !s.contains("/AppTranslocation/")
        && !s.starts_with("/Volumes/")
}

/// [62차] 시작할 때 자동 실행 항목을 저장된 설정·지금 앱 위치에 맞춘다. 예전엔 설정을 켜고 끌 때만 plist 를 써서, 켠 뒤
/// 앱을 옮기거나(다운로드 폴더 → 응용 프로그램, 이름 바꾸기) 지금 실행 파일을 지운 개발 빌드로 켰으면 plist 가 없는 경로를
/// 가리켜 설정은 '켜짐'인데 로그인해도 앱이 뜨지 않았다. 설정을 권위 있게 읽지 못한 실행(`authoritative` 거짓)은 건드리지 않는다.
pub fn sync_launch_at_login_on_launch(on: bool, authoritative: bool) {
    if !cfg!(target_os = "macos") || !authoritative {
        return;
    }
    if on && !std::env::current_exe().is_ok_and(|exe| exe_is_stable_bundle(&exe)) {
        return;
    }
    if let Err(e) = set_launch_at_login(on) {
        tracing::warn!("시작 때 로그인 시 자동 실행 맞추기 실패: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 배율이 다른 두 모니터(내장 2배·외장 1배) — 물리 값은 서로 견줄 수 없고, 화면 좌표로 되돌려야 같은 자리다.
    #[test]
    fn frames_from_a_differently_scaled_monitor_come_back_to_the_same_spot() {
        let screen = |x, y, width, height| ScreenRect {
            x,
            y,
            width,
            height,
        };
        let saved = |x, y, width, height, scale| WindowFrame {
            x,
            y,
            width,
            height,
            maximized: false,
            scale: Some(scale),
        };
        // 주 모니터가 외장 1배(2560×1440), 내장 2배(1512×982)가 그 아래. 내장의 화면 좌표 (600, 1500)에 1200×800.
        let external = screen(0, 0, 2560, 1440).logical(1.0);
        let built_in = screen(1048, 2880, 3024, 1964).logical(2.0);
        assert_eq!(built_in, screen(524, 1440, 1512, 982));
        let frame = saved(1200, 3000, 2400, 1600, 2.0).logical().unwrap();
        assert_eq!((frame.x, frame.y), (600, 1500));
        assert_eq!((frame.width, frame.height), (1200, 800));
        assert!(frame_is_reachable(&frame, &[external, built_in]));
        // 물리 값을 1배 모니터의 좌표로 읽으면 어느 화면에도 없는 자리다
        assert!(!frame_is_reachable(
            &saved(1200, 3000, 2400, 1600, 1.0).logical().unwrap(),
            &[external, built_in]
        ));
        // 옛 파일(배율 없음)·말이 안 되는 배율은 예전 방식으로
        for scale in [None, Some(0.0), Some(f64::NAN)] {
            let old = WindowFrame {
                scale,
                ..saved(0, 0, 1280, 800, 1.0)
            };
            assert!(old.logical().is_none());
        }
        let old: WindowFrame =
            serde_json::from_str(r#"{"x":1,"y":2,"width":1280,"height":800}"#).unwrap();
        assert_eq!(old.scale, None);
    }

    #[test]
    fn frame_round_trip_and_sanity() {
        let dir = std::env::temp_dir().join(format!("cview-frame-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(load_frame(&dir).is_none());
        let f = WindowFrame {
            x: 10,
            y: 20,
            width: 1400,
            height: 900,
            maximized: false,
            scale: None,
        };
        std::fs::write(dir.join(FRAME_FILE), serde_json::to_vec(&f).unwrap()).unwrap();
        assert_eq!(load_frame(&dir), Some(f));
        let tiny = WindowFrame { width: 10, ..f };
        std::fs::write(dir.join(FRAME_FILE), serde_json::to_vec(&tiny).unwrap()).unwrap();
        assert!(load_frame(&dir).is_none(), "작은 창은 버린다");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 끄는 동안 쌓인 이벤트는 마지막 값 하나만, 같은 값은 다시 쓰지 않는다. 닫을 때는 바로 쓴다.
    #[test]
    fn frame_saver_writes_only_the_last_quiet_value() {
        let dir = std::env::temp_dir().join(format!("cview-saver-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let saver = FrameSaver::new(dir.clone());
        let at = |x| WindowFrame {
            x,
            y: 0,
            width: 1400,
            height: 900,
            maximized: false,
            scale: None,
        };
        let first = saver.record(at(1));
        let last = saver.record(at(2));
        assert!(
            !saver.flush_if(first),
            "뒤에 이벤트가 더 왔으면 쓰지 않는다"
        );
        assert!(load_frame(&dir).is_none());
        assert!(saver.flush_if(last));
        assert_eq!(load_frame(&dir), Some(at(2)));
        let same = saver.record(at(2));
        assert!(!saver.flush_if(same), "같은 값은 다시 쓰지 않는다");
        saver.record(at(3));
        saver.save_now(Some(at(4)));
        assert_eq!(load_frame(&dir), Some(at(4)), "닫을 때는 기다리지 않는다");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 39차(correctness C07): 쓰기가 실패하면 '이미 썼다'고 기억하지 않는다 — 같은 위치의 다음 저장이 다시 쓴다. 예전엔
    /// 쓰기 전에 기억을 바꿔, 한 번 실패한 위치는 끝내 저장되지 않았다. 쓰기는 한 줄로 서므로 앞선 쓰기가 끝난 뒤에 고른
    /// 값이 마지막에 남는다.
    #[test]
    fn pass39_c07_failed_write_is_retried_and_writes_are_serialised() {
        let dir = std::env::temp_dir().join(format!("cview-saver-fail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let saver = FrameSaver::new(dir.clone());
        let at = |x| WindowFrame {
            x,
            y: 0,
            width: 1400,
            height: 900,
            maximized: false,
            scale: None,
        };
        // 폴더가 없어 쓰기가 실패한다.
        saver.save_now(Some(at(1)));
        assert!(load_frame(&dir).is_none());
        std::fs::create_dir_all(&dir).unwrap();
        saver.save_now(Some(at(1)));
        assert_eq!(
            load_frame(&dir),
            Some(at(1)),
            "실패한 위치를 이미 쓴 것으로 기억해 다시 쓰지 않았다"
        );

        // 다른 쓰기가 진행 중이면(쓰기 잠금) 닫을 때의 저장은 그 뒤에 최신 값을 쓴다.
        let guard = saver.write.lock().unwrap();
        let closing = {
            let saver = saver.clone();
            std::thread::spawn(move || saver.save_now(Some(at(5))))
        };
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert_eq!(load_frame(&dir), Some(at(1)), "앞선 쓰기를 기다리지 않았다");
        drop(guard);
        closing.join().unwrap();
        assert_eq!(load_frame(&dir), Some(at(5)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 끄는 동안 이벤트가 이어지면 조용해진 뒤 백그라운드에서 마지막 값 하나만 쓴다.
    #[test]
    fn frame_saver_schedule_writes_after_quiet() {
        let dir = std::env::temp_dir().join(format!("cview-saver-q-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let saver = FrameSaver::new(dir.clone());
        for x in 0..20 {
            saver.schedule(Some(WindowFrame {
                x,
                y: 0,
                width: 1400,
                height: 900,
                maximized: false,
                scale: None,
            }));
        }
        assert!(
            load_frame(&dir).is_none(),
            "이벤트를 받는 자리에서는 쓰지 않는다"
        );
        std::thread::sleep(FrameSaver::QUIET + std::time::Duration::from_millis(700));
        assert_eq!(load_frame(&dir).map(|f| f.x), Some(19));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 최대화한 채 끄면 보통 창 크기를 지키고 최대화만 표시한다(옛 파일은 maximized 없이도 읽힌다).
    #[test]
    fn maximized_frame_keeps_the_normal_size() {
        let dir = std::env::temp_dir().join(format!("cview-saver-max-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(FRAME_FILE),
            br#"{"x":100,"y":80,"width":1200,"height":800}"#,
        )
        .unwrap();
        assert_eq!(load_frame(&dir).map(|f| f.maximized), Some(false));
        let saver = FrameSaver::new(dir.clone());
        let full = WindowFrame {
            x: 0,
            y: 25,
            width: 3024,
            height: 1890,
            maximized: true,
            scale: None,
        };
        saver.save_now(Some(full));
        let saved = load_frame(&dir).unwrap();
        assert_eq!(
            (saved.x, saved.y, saved.width, saved.height, saved.maximized),
            (100, 80, 1200, 800, true)
        );
        // 되돌린 뒤 옮긴 값은 그대로.
        let moved = WindowFrame {
            x: 300,
            maximized: false,
            ..saved
        };
        saver.save_now(Some(moved));
        assert_eq!(load_frame(&dir), Some(moved));
        assert_eq!(merge_frame(None, full), full, "앞 값이 없으면 지금 값");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 외장 모니터를 뺀 뒤 그 좌표로 되살리지 않는다 — 걸치기만 해도 제목 막대가 보이면 그대로 둔다.
    #[test]
    fn frame_outside_every_monitor_is_not_restored() {
        let main = ScreenRect {
            x: 0,
            y: 0,
            width: 3024,
            height: 1964,
        };
        let f = |x, y| WindowFrame {
            x,
            y,
            width: 1400,
            height: 900,
            maximized: false,
            scale: None,
        };
        assert!(frame_is_reachable(&f(100, 80), &[main]));
        assert!(
            !frame_is_reachable(&f(3400, 200), &[main]),
            "오른쪽 외장 모니터 자리"
        );
        assert!(
            !frame_is_reachable(&f(-1800, 200), &[main]),
            "왼쪽 외장 모니터 자리"
        );
        assert!(
            !frame_is_reachable(&f(100, 1950), &[main]),
            "제목 막대가 화면 아래"
        );
        assert!(
            !frame_is_reachable(&f(100, -300), &[main]),
            "제목 막대가 화면 위"
        );
        assert!(
            frame_is_reachable(&f(-1200, 100), &[main]),
            "왼쪽으로 걸쳐도 일부 보이면 둔다"
        );
        let left = ScreenRect {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        assert!(frame_is_reachable(&f(-1800, 200), &[main, left]));
        assert!(
            frame_is_reachable(&f(9000, 9000), &[]),
            "모니터를 모르면 막지 않는다"
        );
    }

    /// [62차] 모니터가 작아졌으면(해상도 낮춤) 창을 그 모니터 안으로 줄인다 — 위치는 그대로, 맞으면 건드리지 않는다.
    #[test]
    fn pass62_restored_frame_is_shrunk_to_its_monitor() {
        let main = ScreenRect {
            x: 0,
            y: 0,
            width: 2560,
            height: 1600,
        };
        let big = WindowFrame {
            x: 100,
            y: 80,
            width: 2900,
            height: 1800,
            maximized: false,
            scale: None,
        };
        let fit = fit_frame_to_screens(&big, &[main]);
        assert_eq!((fit.x, fit.y, fit.width, fit.height), (100, 80, 2560, 1520));
        let small = WindowFrame {
            width: 1400,
            height: 900,
            ..big
        };
        assert_eq!(fit_frame_to_screens(&small, &[main]), small);
        assert_eq!(
            fit_frame_to_screens(&big, &[]),
            big,
            "모니터를 모르면 그대로"
        );
    }

    /// [62차] 시작 때 자동 실행 항목은 설치된 번들에서만 다시 쓴다 — 임시 위치·개발 빌드로 덮지 않는다.
    #[test]
    fn pass62_launch_agent_is_rewritten_only_from_a_stable_bundle() {
        assert!(exe_is_stable_bundle(Path::new(
            "/Applications/CView.app/Contents/MacOS/cview-app"
        )));
        assert!(!exe_is_stable_bundle(Path::new(
            "/private/var/folders/x/AppTranslocation/ABC/d/CView.app/Contents/MacOS/cview-app"
        )));
        assert!(!exe_is_stable_bundle(Path::new(
            "/Volumes/CView/CView.app/Contents/MacOS/cview-app"
        )));
        assert!(!exe_is_stable_bundle(Path::new(
            "/Users/a/src/cview/target/debug/cview-app"
        )));
    }

    #[test]
    fn plist_escapes_path() {
        let p = launch_agent_plist(Path::new("/Apps/A&B <x>/CView"));
        assert!(p.contains("/Apps/A&amp;B &lt;x&gt;/CView"));
        assert!(p.contains(LAUNCH_AGENT_LABEL));
    }
}
