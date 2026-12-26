//! 파일 저장 — 기본 저장 폴더·파일 이름 정리·겹치지 않는 새 파일·저장 명령.

use std::path::{Path, PathBuf};

use base64::Engine;
use tauri::State;

use crate::commands::{CmdResult, CommandError};
use crate::state::AppServices;

// MARK: - 파일 저장

/// 저장 종류별 기본 폴더(사용자 폴더 아래). 스크린샷은 설정 `screenshotPath` 가 있으면 그곳.
pub fn default_save_dir(home: &Path, kind: &str) -> PathBuf {
    default_save_dir_for_os(home, kind, cfg!(windows))
}

/// 플랫폼별 사용자 폴더 하위 기본 저장 경로. Windows 동영상 폴더는 `Movies` 가 아니라 `Videos` 다. 순수 함수.
pub fn default_save_dir_for_os(home: &Path, kind: &str, windows: bool) -> PathBuf {
    match kind {
        "screenshot" => home.join("Pictures").join("CView"),
        "recording" => home
            .join(if windows { "Videos" } else { "Movies" })
            .join("CView"),
        _ => home.join("Downloads").join("CView"),
    }
}

/// 환경 변수(`HOME`, Windows 의 `USERPROFILE`)에서 사용자 홈 디렉터리를 고른다. 순수 함수.
pub fn user_home_from_env(
    home: Option<&std::ffi::OsStr>,
    user_profile: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    home.filter(|s| !s.is_empty())
        .or_else(|| user_profile.filter(|s| !s.is_empty()))
        .map(PathBuf::from)
}

/// 현재 프로세스 환경에서 사용자 홈 디렉터리를 구한다(`HOME` → `USERPROFILE`).
pub fn current_user_home() -> Option<PathBuf> {
    user_home_from_env(
        std::env::var_os("HOME").as_deref(),
        std::env::var_os("USERPROFILE").as_deref(),
    )
}

/// Tauri OS 경로 API(`video_dir` · `picture_dir` · `download_dir`)로 실제 기본 저장 폴더를 구한다.
/// OS API 가 실패한 환경에서만 `HOME`/`USERPROFILE` → 임시 폴더 순으로 대체한다.
pub fn app_save_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>, kind: &str) -> PathBuf {
    use tauri::Manager;
    let p = app.path();
    let os_dir = match kind {
        "screenshot" => p.picture_dir().ok(),
        "recording" => p.video_dir().ok(),
        _ => p.download_dir().ok(),
    };
    if let Some(base) = os_dir.filter(|d| !d.as_os_str().is_empty()) {
        return base.join("CView");
    }
    let fallback_root = current_user_home().unwrap_or_else(std::env::temp_dir);
    default_save_dir(&fallback_root, kind)
}

/// 네트워크 위치(UNC, `\\서버\공유`)인가. Windows 는 이런 경로가 있는지 묻기만 해도 그 서버에 접속하며 로그인 정보(NTLM 해시)를
/// 보낸다 — 그래서 파일 시스템을 건드리기 전에 글자로만 가른다. `\\?\C:\…` 처럼 드라이브를 가리키는 긴 경로는 이 기기다. 순수 함수.
pub fn is_network_path(raw: &str) -> bool {
    let raw = raw.trim();
    let mut head = raw.chars();
    let mut separator = || matches!(head.next(), Some('\\' | '/'));
    if !(separator() && separator()) {
        return false;
    }
    let local_drive = [r"\\?\", r"\\.\"].iter().any(|prefix| {
        raw.strip_prefix(prefix).is_some_and(
            |rest| matches!(rest.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic()),
        )
    });
    !local_drive
}

/// `path` 가 `root` 안인가 — 글자만 견준다(`..` 로 빠져나가는 경로는 아니다). 순수 함수.
pub(crate) fn is_inside(path: &Path, root: &Path) -> bool {
    !root.as_os_str().is_empty()
        && path.starts_with(root)
        && !path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
}

/// 실제 위치로 견준 `path` 가 `roots` 중 하나의 안인가 — `..`·심볼릭 링크를 풀어서 본다. 없는 폴더는 건너뛰고, `path` 를
/// 풀지 못하면(없는 파일) 오류. 네트워크 위치에는 부르지 않는다([`is_network_path`]).
pub(super) fn resolves_inside(path: &Path, roots: &[PathBuf]) -> std::io::Result<bool> {
    let real = path.canonicalize()?;
    Ok(roots
        .iter()
        .filter(|root| root.is_absolute() && !is_network_path(&root.to_string_lossy()))
        .filter_map(|root| root.canonicalize().ok())
        .any(|root| is_inside(&real, &root)))
}

/// 화면이 넘긴 경로를 열어도 되는가 — 앱이 스스로 저장하는 곳(녹화·받기·스크린샷·채팅·앱 데이터·로그)과 받은 기록에 있는
/// 파일만. 네트워크 위치(사용자 폴더를 NAS 로 옮긴 경우 등)는 글자로만 견준다 — 이 검사 앞에서는 그 경로로 아무것도
/// 묻지 않는다([`is_network_path`]). 이 기기의 경로는 실제 위치로 견준다([`resolves_inside`]).
pub(super) fn check_reachable_path<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    path: &str,
) -> CmdResult<()> {
    use tauri::Manager;
    let target = Path::new(path);
    let paths = app.path();
    let mut roots: Vec<PathBuf> = ["screenshot", "recording", "chat"]
        .iter()
        .map(|kind| app_save_dir(app, kind))
        .chain(paths.app_data_dir().ok())
        .chain(paths.app_log_dir().ok())
        .collect();
    if let Some(services) = app.try_state::<AppServices>() {
        // 비어 있으면 기본 폴더를 쓴다 — 빈 값을 펼치면 사용자 폴더 전체가 된다.
        let configured = services.settings.player().screenshot_path;
        if !configured.trim().is_empty() {
            let home = current_user_home().unwrap_or_else(std::env::temp_dir);
            roots.push(resolve_user_dir(&configured, &home));
        }
    }
    if let Some(downloads) = app.try_state::<crate::commands::download::Downloads>() {
        if downloads.has_record(target) {
            return Ok(());
        }
        roots.push(downloads.folder().to_path_buf());
    }
    if is_network_path(path) {
        if roots.iter().any(|root| is_inside(target, root)) {
            return Ok(());
        }
        return Err(CommandError(
            "앱이 저장하지 않은 네트워크 위치는 열 수 없습니다".into(),
        ));
    }
    match target
        .is_absolute()
        .then(|| resolves_inside(target, &roots))
    {
        Some(Ok(true)) => Ok(()),
        Some(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            Err(CommandError("파일이 없습니다".into()))
        }
        _ => Err(CommandError(
            "앱이 저장하지 않은 위치는 열 수 없습니다".into(),
        )),
    }
}

/// 파일 이름 정리 — 경로 구분자·제어 문자를 지우고 길이를 줄인다.
pub fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.').to_string();
    let limited: String = trimmed.chars().take(120).collect();
    if limited.is_empty() {
        "cview".into()
    } else {
        limited
    }
}

/// 같은 이름 뒤에 붙여 볼 번호의 끝(` (2)` … ` (999)`).
pub(super) const UNIQUE_NAME_LIMIT: u32 = 1000;

/// 저장해 볼 이름들 — 원래 이름, 그다음 ` (2)` … ` (999)`. 순수 함수.
pub(crate) fn unique_candidates(dir: &Path, file_name: &str) -> impl Iterator<Item = PathBuf> {
    let (stem, ext) = match file_name.rsplit_once('.') {
        Some((s, e)) => (s.to_string(), format!(".{e}")),
        None => (file_name.to_string(), String::new()),
    };
    let first = dir.join(file_name);
    let dir = dir.to_path_buf();
    std::iter::once(first)
        .chain((2..UNIQUE_NAME_LIMIT).map(move |n| dir.join(format!("{stem} ({n}){ext}"))))
}

/// 같은 이름이 없을 때까지 ` (2)` 를 붙여 가며 **새 파일을 원자적으로 만든다**(`create_new`).
/// 있는지 확인하고 나서 쓰는 방식과 달리 동시에 저장해도 같은 이름을 고르지 않고, 번호를 다 써도
/// 기존 파일로 돌아가 덮어쓰지 않고 `AlreadyExists` 오류로 끝난다.
pub(crate) fn create_unique_file(
    dir: &Path,
    file_name: &str,
) -> std::io::Result<(PathBuf, std::fs::File)> {
    for path in unique_candidates(dir, file_name) {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "같은 이름의 파일이 너무 많습니다",
    ))
}

/// 저장 종류별로 쓸 수 있는 확장자. 웹뷰가 넘긴 이름으로 실행되는 파일(`.command`·`.plist`·`.app`·`.lnk` 등)을
/// 만들지 못하게 한다 — 스크린샷 폴더는 설정으로 아무 곳이나 될 수 있어서(예: LaunchAgents) 특히 필요하다.
/// 모르는 종류는 `None`. 순수 함수.
pub fn save_extensions(kind: &str) -> Option<&'static [&'static str]> {
    match kind {
        "screenshot" => Some(&["png", "jpg", "jpeg", "webp"]),
        "chat" => Some(&["txt", "json", "csv"]),
        "settings" => Some(&["json"]),
        // 시청 리포트 CSV 내보내기(stats.js reportCsv)
        "stats" => Some(&["csv"]),
        _ => None,
    }
}

/// 이 종류로 이 이름(정리한 뒤)을 저장해도 되는가. 순수 함수.
pub fn save_allowed(kind: &str, file_name: &str) -> bool {
    let Some(allowed) = save_extensions(kind) else {
        return false;
    };
    file_name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .is_some_and(|ext| allowed.contains(&ext.as_str()))
}

/// `dir` 에 겹치지 않는 이름으로 새 파일을 만들어 쓴다.
fn write_new_file(dir: &Path, file_name: &str, bytes: &[u8]) -> CmdResult<PathBuf> {
    std::fs::create_dir_all(dir)
        .map_err(|e| CommandError(format!("폴더를 만들 수 없습니다: {e}")))?;
    let failed = |e: std::io::Error| CommandError(format!("저장하지 못했습니다: {e}"));
    let (path, mut file) = create_unique_file(dir, file_name).map_err(failed)?;
    if let Err(e) = std::io::Write::write_all(&mut file, bytes) {
        drop(file);
        // 방금 새로 만든 파일이라 지워도 다른 내용을 잃지 않는다.
        let _ = std::fs::remove_file(&path);
        return Err(failed(e));
    }
    Ok(path)
}

/// 파일 저장 — `data` 는 base64(바이너리) 또는 `text`(문자열) 중 하나. 저장한 경로를 돌려준다.
#[tauri::command]
pub async fn save_file(
    app: tauri::AppHandle,
    services: State<'_, AppServices>,
    kind: String,
    file_name: String,
    data_base64: Option<String>,
    text: Option<String>,
) -> CmdResult<String> {
    let file_name = sanitize_file_name(&file_name);
    if !save_allowed(&kind, &file_name) {
        return Err(CommandError(
            "이 종류·형식의 파일은 저장할 수 없습니다".into(),
        ));
    }
    let bytes = match (data_base64, text) {
        (Some(b64), _) => {
            let raw = b64.split_once(',').map(|(_, d)| d).unwrap_or(&b64);
            base64::engine::general_purpose::STANDARD
                .decode(raw.trim())
                .map_err(|e| CommandError(format!("파일 데이터가 올바르지 않습니다: {e}")))?
        }
        (None, Some(t)) => t.into_bytes(),
        (None, None) => return Err(CommandError("저장할 내용이 없습니다".into())),
    };
    let home = current_user_home().unwrap_or_else(std::env::temp_dir);
    let configured = (kind == "screenshot")
        .then(|| services.settings.player().screenshot_path)
        .filter(|p| !p.trim().is_empty());
    let configured = match configured {
        Some(folder) => Some(configured_save_dir(&folder, &home)?),
        None => None,
    };
    let dir = configured.unwrap_or_else(|| app_save_dir(&app, &kind));
    // 저장 폴더가 느린 디스크(외장·네트워크)일 수 있다 — 재생·채팅과 같은 비동기 작업자를 세우지 않게 따로 쓴다.
    let path = tokio::task::spawn_blocking(move || write_new_file(&dir, &file_name, &bytes))
        .await
        .map_err(|e| CommandError(format!("저장하지 못했습니다: {e}")))??;
    if kind == "screenshot"
        && let Some(server) = &services.server_data
    {
        server.queue_media("screenshot", &path);
    }
    Ok(path.to_string_lossy().into_owned())
}

/// 설정에 적은 저장 폴더로 저장해도 되면 그 절대 경로. 네트워크 위치에는 쓰지 않는다 — 설정 값은 화면이 바꿀 수 있고, Windows 는
/// 그 서버에 로그인 정보를 보낸다([`is_network_path`]). 사용자 폴더 자체를 운영체제가 NAS 로 옮겨 둔 것은 설정 값이 아니라 막지 않는다.
/// 순수 함수.
pub(super) fn configured_save_dir(folder: &str, home: &Path) -> CmdResult<PathBuf> {
    if is_network_path(folder) {
        return Err(CommandError(
            "네트워크 위치에는 저장할 수 없습니다 — 설정에서 스크린샷 폴더를 이 기기의 폴더로 바꿔 주세요".into(),
        ));
    }
    Ok(resolve_user_dir(folder, home))
}

/// 설정에 적은 저장 폴더 → 절대 경로. 앞뒤 공백을 지우고 `~`·`%USERPROFILE%` 를 펼치며, 상대 경로는 사용자 폴더
/// 기준으로 본다 — 예전엔 `~` 하나나 `Pictures/CView` 가 작업 폴더(Finder 로 연 앱은 `/`) 기준이 되어
/// "폴더를 만들 수 없습니다"로 실패하거나(macOS) 설치 폴더 아래에 저장했다(Windows).
pub(super) fn resolve_user_dir(raw: &str, home: &Path) -> PathBuf {
    let t = raw.trim();
    if t == "~" || t.eq_ignore_ascii_case("%USERPROFILE%") {
        return home.to_path_buf();
    }
    let p = PathBuf::from(shellexpand_home(t, home));
    if p.is_absolute() { p } else { home.join(p) }
}

pub(super) fn shellexpand_home(path: &str, home: &Path) -> String {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        return home.join(rest).to_string_lossy().into_owned();
    }
    // %USERPROFILE% 는 대소문자를 가리지 않는다(Windows 환경 변수) — 예전엔 '%userprofile%\Pictures' 가 펼쳐지지 않아
    // 사용자 폴더 아래에 '%userprofile%' 폴더를 만들었다.
    const VAR: &str = "%USERPROFILE%";
    if path.len() > VAR.len()
        && path.is_char_boundary(VAR.len())
        && path[..VAR.len()].eq_ignore_ascii_case(VAR)
    {
        let rest = &path[VAR.len()..];
        if let Some(rest) = rest.strip_prefix('\\').or_else(|| rest.strip_prefix('/')) {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    path.to_string()
}
