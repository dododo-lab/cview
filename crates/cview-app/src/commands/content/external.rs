//! 외부 앱으로 열기 — Finder(탐색기)에서 보기·기본 앱으로 열기·알림 설정·외부 링크·앱 끝내기.
//!
//! 플랫폼별 분기(`cfg(target_os)`)는 원래 자리 그대로 둔다 — Linux 검사 서버에서는 macOS·Windows 갈래가 컴파일되지 않는다.

use std::path::{Path, PathBuf};

use crate::commands::{CmdResult, CommandError};

/// 외부 도우미(open·explorer·xdg-open·rundll32)를 띄운다. 끝나기를 기다리지 않되, 끝난 프로세스는
/// 따로 거둬 좀비로 남지 않게 한다(`Child` 를 그냥 버리면 Unix 에서 앱이 끝날 때까지 남는다).
fn launch(spawned: std::io::Result<std::process::Child>, fail: &str) -> CmdResult<()> {
    let mut child = spawned.map_err(|e| CommandError(format!("{fail}: {e}")))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// 화면의 '…에서 보기' 이름 — 오류 문구에 쓴다(예전엔 Windows 에서도 'Finder 에서 보기'라 했다).
#[cfg(target_os = "windows")]
const REVEAL_LABEL: &str = "탐색기에서 보기";
#[cfg(not(target_os = "windows"))]
const REVEAL_LABEL: &str = "Finder에서 보기";

/// explorer 에 넘길 경로 — 따옴표로 감싼다(쉼표·공백이 든 경로). Windows 경로에는 `"` 가 올 수 없다. 순수 함수.
pub fn explorer_quoted(p: &Path) -> String {
    format!("\"{}\"", p.display())
}

/// explorer 의 파일 선택 인자 — `/select,"C:\…\이름.mp4"`. 순수 함수.
pub fn explorer_select_arg(p: &Path) -> String {
    format!("/select,{}", explorer_quoted(p))
}

/// Finder(탐색기)에서 파일·폴더를 보여 준다.
#[tauri::command]
pub async fn reveal_path(app: tauri::AppHandle, path: String) -> CmdResult<()> {
    super::files::check_reachable_path(&app, &path)?;
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(CommandError("파일이 없습니다".into()));
    }
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg("-R").arg(&p).spawn();
    // explorer 는 인자를 제 방식으로 읽는다 — Rust 가 공백 든 인자를 통째로 따옴표로 감싸면("/select,C:\…\제목 1.mp4")
    // /select 로 알아보지 못해 다른 폴더(문서)를 열었고, 공백 없이 쉼표만 있으면 쉼표에서 경로가 끊겼다. 경로만 따옴표로.
    #[cfg(target_os = "windows")]
    let result = {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer")
            .raw_arg(explorer_select_arg(&p))
            .spawn()
    };
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let result = std::process::Command::new("xdg-open")
        .arg(p.parent().unwrap_or(&p))
        .spawn();
    launch(result, "열 수 없습니다")
}

/// 기본 앱으로 열어도 되는 파일 — 받은 영상·녹화·스크린샷·내보낸 채팅. 웹뷰가 넘긴 경로로 앱 번들·스크립트·
/// 실행 파일을 실행하지 못하게, 일반 파일이고 이 확장자일 때만 연다(그 밖은 Finder 에서 보이기를 쓴다).
const OPENABLE_EXTENSIONS: &[&str] = &[
    "mp4", "m4v", "mov", "mkv", "webm", "ts", "m4a", "aac", "mp3", "png", "jpg", "jpeg", "gif",
    "webp", "txt", "json", "csv",
];

/// 순수 함수 — 열어도 되는 파일인지(일반 파일 + 허용 확장자).
pub fn is_openable_file(p: &std::path::Path) -> bool {
    let is_file = std::fs::symlink_metadata(p).is_ok_and(|m| m.is_file());
    let ext_ok = p
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| OPENABLE_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()));
    is_file && ext_ok
}

/// 받은 영상 등 미디어 파일을 기본 앱으로 연다. 폴더·앱·실행 파일은 열지 않는다.
#[tauri::command]
pub async fn open_path(app: tauri::AppHandle, path: String) -> CmdResult<()> {
    super::files::check_reachable_path(&app, &path)?;
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(CommandError("파일이 없습니다".into()));
    }
    if !is_openable_file(&p) {
        return Err(CommandError(format!(
            "이 파일은 열 수 없습니다 — {REVEAL_LABEL}를 쓰세요"
        )));
    }
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(&p).spawn();
    #[cfg(target_os = "windows")]
    let result = {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer")
            .raw_arg(explorer_quoted(&p))
            .spawn()
    };
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let result = std::process::Command::new("xdg-open").arg(&p).spawn();
    launch(result, "열 수 없습니다")
}

/// 시스템 알림 설정 열기(SYS-19 도움말 액션).
#[tauri::command]
pub async fn open_notification_settings() -> CmdResult<()> {
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open")
        .arg("x-apple.systempreferences:com.apple.Notifications-Settings.extension")
        .spawn();
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("explorer")
        .arg("ms-settings:notifications")
        .spawn();
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let result: std::io::Result<std::process::Child> =
        Err(std::io::Error::other("지원하지 않는 환경"));
    launch(result, "알림 설정을 열 수 없습니다")
}

/// 외부 브라우저로 링크를 연다(치지직에서 열기 등). http(s) 와 메일 주소 하나만 적은 mailto 만 허용한다.
#[tauri::command]
pub async fn open_external(url: String) -> CmdResult<()> {
    open_url(&url)
}

/// 열어도 되는 외부 주소인가 — http(s), 또는 받는 사람이 주소 하나뿐인 `mailto:`(문의하기). 순수 함수.
/// mailto 는 여러 받는 사람(`,`)·참조·본문 같은 질의를 막는다 — 화면이 넘긴 글로 다른 곳에 메일을 쓰지 않게.
pub(crate) fn allowed_external(parsed: &url::Url) -> bool {
    match parsed.scheme() {
        "http" | "https" => true,
        "mailto" => {
            let to = parsed.path();
            parsed.query().is_none()
                && parsed.fragment().is_none()
                && to.split('@').count() == 2
                && to
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"@.-_+".contains(&b))
                && !to.starts_with('@')
                && !to.ends_with('@')
        }
        _ => false,
    }
}

/// 외부 주소를 기본 브라우저·메일 앱으로 연다([`allowed_external`] 만).
pub(crate) fn open_url(url: &str) -> CmdResult<()> {
    let parsed = url::Url::parse(url).map_err(|_| CommandError("잘못된 주소입니다".into()))?;
    if !allowed_external(&parsed) {
        return Err(CommandError(
            "http(s) 주소나 메일 주소만 열 수 있습니다".into(),
        ));
    }
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open")
        .arg(parsed.as_str())
        .spawn();
    // cmd /C start 는 URL 의 & | 를 명령 구분자로 읽어 주입이 된다 — 셸을 거치지 않는 URL 처리기로.
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", parsed.as_str()])
        .spawn();
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let result = std::process::Command::new("xdg-open")
        .arg(parsed.as_str())
        .spawn();
    launch(result, "열 수 없습니다")
}

/// 앱을 끝낸다 — 처음 실행 고지에 동의하지 않았을 때. 창 닫기 가로채기(`close_to_tray`)를 건너뛴다.
#[tauri::command]
pub async fn app_quit(app: tauri::AppHandle) -> CmdResult<()> {
    crate::tray::request_quit(&app);
    Ok(())
}
