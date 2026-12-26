//! 앱 안 업데이트 설치(SYS-08) — "업데이트 설치" 한 번으로 새 버전을 받아 검증하고 바꿔 다시 연다.
//!
//! macOS 는 Homebrew(`brew`), Windows 는 winget(`winget`)으로 설치한다. 어느 쪽이든 아래 1번의 피드 서명 확인을 먼저 통과해야
//! 하고, 도구에 넘기는 버전·주소·SHA-256 은 그 피드의 값이다(`packages`). 도구가 없거나 준비되지 않았으면 아래의 직접 설치로
//! 하고, 도구가 실패하면 이유를 알리고 화면이 [직접 설치]를 권한다.
//!
//! 직접 설치:
//! 1. 피드를 다시 받는다(프런트가 넘긴 주소는 믿지 않는다). 새 버전이 아니면 멈춘다.
//! 2. 이 OS 설치 파일을 앱 캐시 폴더로 받는다. 진행률은 [`UPDATE_PROGRESS`] 로 보낸다.
//! 3. 피드에 적힌 크기·SHA-256 과 비교한다. 피드에 해시가 없으면(예전 GitHub 형식) 자동 설치하지 않는다.
//! 4. macOS: DMG 를 Finder 에 띄우지 않고(`-nobrowse`) 붙여 `CView.app` 을 옆 폴더로 복사하고, 복사본이
//!    Developer ID 팀 [`TEAM_ID`]·번들 [`BUNDLE_ID`] 로 서명됐는지(`codesign -R`), Apple 공증을 통과하는지
//!    (`spctl`), 버전이 피드와 같은지 본다. 통과하면 지금 번들과 이름을 맞바꾸고, 앱이 끝나면 새 번들을 연다.
//!    Windows: NSIS 설치 파일을 수동 조작 없는 모드(`/P /R /UPDATE`)로 실행한다 — 설치 파일이 앱을 닫고
//!    설치한 뒤 다시 연다. 설치 파일은 아직 코드 서명이 없으므로 아래 피드 서명이 유일한 출처 증명이다.
//!
//! 피드 서명: 릴리스 Mac 만 가진 ed25519 키가 {버전, 릴리스 페이지, 노트 해시, 자산 이름·크기·SHA-256·주소}
//! 에 서명해 `latest.json` 의 `signature` 로 싣는다([`signed_payload`]). 앱은 [`TRUSTED_KEYS`] 의 키로
//! 검증된 피드만 자동 설치한다 — 업데이트 서버가 털려도 설치 파일을 바꿔치기할 수 없다.
//! 서명이 없거나 틀린 피드(예전 피드 포함)는 자동 설치하지 않고 다운로드 단추만 보인다.
//! 예전 앱(서명 검증 전)은 `signature` 필드를 무시하고 SHA-256 만 본다.
//!
//! 하위 모듈: `verify`(SHA-256·자동 설치 조건·피드 서명), `transfer`(설치 파일 받기·크기·해시 확인), `bundle`(번들 경로·
//! 교체 가능 위치·서명 요구 사항), `packages`(cask·winget manifest 만들기), `process`(설치 도구 시간 제한), `mac`·`windows`(OS 별 설치 — 원래 자리의 `cfg(target_os)` 그대로, Linux 검사 서버에서는
//! 컴파일되지 않는다). 바깥 경로(`crate::updater::…`)는 아래 `pub use` 로 그대로 둔다.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use cview_app_core::services::update_service::{GitHubAsset, compare_versions};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::{CmdResult, CommandError};
use crate::state::AppServices;
use crate::system::{fetch_current_release, release_installer};

#[cfg(target_os = "macos")]
mod brew;
mod bundle;
#[cfg(target_os = "macos")]
mod mac;
// Linux 앱에서는 쓰는 곳이 없다 — 글자 만들기와 실패 풀이는 테스트로 검사한다.
#[cfg(any(target_os = "macos", target_os = "windows", test))]
// OS 마다 한쪽만 쓴다.
#[allow(dead_code)]
mod packages;
// macOS·Windows 설치만 쓴다 — 테스트는 Linux 검사 서버에서도 돈다.
#[cfg(any(target_os = "macos", target_os = "windows", test))]
mod process;
#[cfg(test)]
mod tests;
mod transfer;
mod verify;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
mod winget;

pub use bundle::{bundle_of, replace_blocker, signing_requirement};
use transfer::{download, file_matches};
pub use verify::{
    can_auto_install, parse_sha256, release_is_signed, signed_payload, verify_release_signature,
};
use verify::{installer_ext, plain_version};

/// 진행 이벤트 — `{ phase, received, total }`. phase: download · verify · install · restart(직접 설치),
/// adopt · fetch · homebrew(macOS), winget(Windows).
pub const UPDATE_PROGRESS: &str = "update://progress";

/// 업데이트 번들이 가져야 할 서명 — Developer ID Application 인증서, 팀, 번들 ID.
pub const TEAM_ID: &str = "MZ8NB937SB";
pub const BUNDLE_ID: &str = "app.cview.rust";

/// 설치를 한 번에 하나만. 성공하면 앱이 곧 끝나므로 다시 내리지 않는다.
static INSTALLING: AtomicBool = AtomicBool::new(false);

/// [`INSTALLING`] 을 쥐고 있는 동안 — 성공(`keep`)이 아니면 놓을 때(오류·패닉·작업 취소) 내린다.
struct InstallingFlag {
    keep: bool,
}

impl Drop for InstallingFlag {
    fn drop(&mut self) {
        if !self.keep {
            INSTALLING.store(false, Ordering::SeqCst);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressDto {
    phase: &'static str,
    received: u64,
    total: u64,
}

fn emit(app: &AppHandle, phase: &'static str, received: u64, total: u64) {
    let _ = app.emit(
        UPDATE_PROGRESS,
        ProgressDto {
            phase,
            received,
            total,
        },
    );
}

fn err(msg: impl Into<String>) -> CommandError {
    CommandError(msg.into())
}

/// 피드 서명 공개 키 목록. 비어 있으면 어떤 피드도 자동 설치하지 않는다. 어느 파일을 넣을지는 `build.rs` 가 정한다 —
/// 내부판은 `update-signing-keys.txt`, 외부 배포판은 `update-signing-keys-public.txt`(키가 아직 없으면 내부판 키).
pub const TRUSTED_KEYS: &str = include_str!(env!("CVIEW_TRUSTED_KEYS_FILE"));

/// 받기·설치가 겹치지 않게 — 미리 받는 중에 설치를 누르면 받기가 끝난 뒤 이어 간다.
static WORK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 이 기기의 설치 도구. `manager` 가 없으면 직접 설치만 한다.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManagerDto {
    /// `homebrew` · `winget` · 없음(도구가 설치되지 않았거나 지원하지 않는 OS).
    pub manager: Option<&'static str>,
    /// 이 도구로 설치하는가. 도구가 있는데 아니면 사용자가 직접 설치를 골랐거나, winget 의 로컬 manifest 를 아직 켜지 않은 것이다.
    pub ready: bool,
}

/// 끄면 잃는 일 — 화면이 설치 전에 묻는다.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBusyDto {
    pub recording: bool,
    pub downloads: usize,
}

/// 무거운 조회(도구 실행)를 스레드에서 한다.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| err(format!("업데이트 작업이 중단됐습니다: {e}")))
}

/// 도구로 설치하기로 했는가(설정 `updateWithManager`, 기본 켜짐).
fn wants_manager(app: &AppHandle) -> bool {
    app.try_state::<AppServices>()
        .is_none_or(|s| s.settings.general().update_with_manager)
}

fn manager_state(wanted: bool) -> UpdateManagerDto {
    #[cfg(target_os = "macos")]
    if mac::current_bundle().is_ok() && brew::Brew::find().is_some() {
        return UpdateManagerDto {
            manager: Some("homebrew"),
            ready: wanted,
        };
    }
    #[cfg(target_os = "windows")]
    if let Some(winget) = winget::Winget::find() {
        return UpdateManagerDto {
            manager: Some("winget"),
            ready: wanted && winget.ready(),
        };
    }
    let _ = wanted;
    UpdateManagerDto::default()
}

/// 이 기기에서 업데이트에 쓸 도구(Homebrew·winget).
#[tauri::command]
pub async fn update_manager(app: AppHandle) -> CmdResult<UpdateManagerDto> {
    let wanted = wants_manager(&app);
    blocking(move || manager_state(wanted)).await
}

/// 도구를 쓸 수 있게 준비한다 — winget 의 로컬 manifest 가 꺼져 있으면 켠다(Windows 관리자 승인 창이 뜬다). 다른 OS 에서는 할 일이 없다.
/// 도구로 설치할지는 화면이 설정(`updateWithManager`)에 적는다.
#[tauri::command]
pub async fn update_manager_setup() -> CmdResult<()> {
    #[cfg(target_os = "windows")]
    blocking(|| {
        winget::Winget::find()
            .ok_or_else(|| err("winget 을 찾지 못했습니다"))?
            .enable()
    })
    .await??;
    Ok(())
}

/// 설치하면 끊기는 일이 있는가.
#[tauri::command]
pub async fn update_busy(app: AppHandle) -> CmdResult<UpdateBusyDto> {
    Ok(busy(&app))
}

fn busy(app: &AppHandle) -> UpdateBusyDto {
    UpdateBusyDto {
        recording: app
            .try_state::<AppServices>()
            .is_some_and(|s| crate::commands::recording::any_recording(&s)),
        downloads: crate::commands::download::active_count(app),
    }
}

/// 설치할 새 버전 — 피드 서명·버전·파일 정보를 모두 확인한 것만 만들어진다.
// `current`·`page` 는 도구(Homebrew·winget)로 설치하는 OS 만 읽는다.
#[allow(dead_code)]
struct Plan {
    current: String,
    version: String,
    page: String,
    asset: GitHubAsset,
    expected: [u8; 32],
}

/// 피드를 다시 받아 확인한다(프런트가 넘긴 값은 믿지 않는다).
async fn plan(app: &AppHandle) -> CmdResult<Plan> {
    let os = std::env::consts::OS;
    if installer_ext(os).is_none() {
        return Err(err("이 운영체제에서는 자동 업데이트를 지원하지 않습니다"));
    }
    let current = app.package_info().version.to_string();
    let release = fetch_current_release()
        .await?
        .ok_or_else(|| err("공개된 릴리스가 없습니다"))?;
    let version = release.version_string().to_string();
    if !plain_version(&version) {
        return Err(err(format!(
            "릴리스 버전 형식이 올바르지 않습니다: {version}"
        )));
    }
    if compare_versions(&version, &current) != std::cmp::Ordering::Greater {
        return Err(err(format!("이미 최신 버전입니다 ({current})")));
    }
    let asset = release_installer(&release)
        .ok_or_else(|| err("이 운영체제용 설치 파일이 릴리스에 없습니다"))?;
    if !can_auto_install(asset, os) {
        return Err(err(
            "이 릴리스에는 자동 설치에 필요한 검증 정보(SHA-256)가 없습니다 — 다운로드해서 직접 설치해 주세요",
        ));
    }
    if !release_is_signed(&release) {
        return Err(err(
            "릴리스 서명을 확인하지 못해 자동 설치하지 않습니다 — 다운로드해서 직접 설치해 주세요",
        ));
    }
    Ok(Plan {
        current,
        expected: asset
            .sha256
            .as_deref()
            .and_then(parse_sha256)
            .unwrap_or_default(),
        page: release
            .html_url
            .as_ref()
            .map(ToString::to_string)
            .unwrap_or_default(),
        asset: asset.clone(),
        version,
    })
}

/// 새 버전을 미리 받아 둔다(자동 설치). 앱은 그대로 돌고, 설치는 [`update_install`] 이 한다. 받아 둔 버전을 돌려준다.
#[tauri::command]
pub async fn update_prepare(app: AppHandle) -> CmdResult<String> {
    let _work = WORK.lock().await;
    let plan = plan(&app).await?;
    if !(wants_manager(&app) && prepare_with_manager(&plan).await?) {
        installer_file(&app, &plan, &|_, _| {}).await?;
    }
    Ok(plan.version)
}

/// 업데이트 받기 → 검증 → 설치 → 재실행. 성공하면 앱이 곧 끝난다.
///
/// `direct` — Homebrew·winget 을 쓰지 않고 앱이 직접 설치한다(도구가 실패했을 때의 대체 경로).
/// `confirmed` — 녹화·다운로드가 끊겨도 된다고 사용자가 답했다. 아니면 그런 일이 있을 때 설치하지 않는다.
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    direct: Option<bool>,
    confirmed: Option<bool>,
) -> CmdResult<()> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err(err("이미 업데이트를 설치하고 있습니다"));
    }
    let mut flag = InstallingFlag { keep: false };
    let result = install(&app, direct.unwrap_or(false), confirmed.unwrap_or(false)).await;
    match &result {
        Ok(()) => {
            flag.keep = true;
            emit(&app, "restart", 0, 0);
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                // 프런트가 "다시 시작하는 중" 을 그릴 틈.
                tokio::time::sleep(Duration::from_millis(400)).await;
                handle.exit(0);
            });
        }
        Err(e) => {
            tracing::warn!("업데이트 설치 실패: {}", e.0);
        }
    }
    result
}

/// 끊기는 일이 있는데 사용자가 답하지 않았으면 그 이유로 멈춘다.
fn refuse_when_busy(app: &AppHandle, confirmed: bool) -> CmdResult<()> {
    let now = busy(app);
    if confirmed || !(now.recording || now.downloads > 0) {
        return Ok(());
    }
    Err(err(if now.recording {
        "녹화 중이라 업데이트하지 않았습니다. 녹화를 끝낸 뒤 다시 시도해 주세요"
    } else {
        "다운로드 중이라 업데이트하지 않았습니다. 끝난 뒤 다시 시도해 주세요"
    }))
}

async fn install(app: &AppHandle, direct: bool, confirmed: bool) -> CmdResult<()> {
    refuse_when_busy(app, confirmed)?;
    let _work = WORK.lock().await;
    let plan = plan(app).await?;
    if !direct && wants_manager(app) && install_with_manager(app, &plan, confirmed).await? {
        return Ok(());
    }
    install_directly(app, &plan, confirmed).await
}

fn updates_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|e| err(format!("캐시 폴더를 찾지 못했습니다: {e}")))?
        .join("updates"))
}

/// 직접 설치할 파일 — 미리 받아 둔 것이 피드의 SHA-256 과 같으면 그대로 쓰고, 아니면 새로 받는다.
async fn installer_file(
    app: &AppHandle,
    plan: &Plan,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> CmdResult<PathBuf> {
    let dir = updates_dir(app)?;
    let file = dir.join(format!(
        "CView_{}{}",
        plan.version,
        installer_ext(std::env::consts::OS).unwrap_or_default()
    ));
    let (kept, expected) = (file.clone(), plan.expected);
    if blocking(move || file_matches(&kept, &expected)).await? {
        return Ok(file);
    }
    // 지난 시도에서 남은 파일(받다 만 파일 · 예전 설치 파일)은 버린다.
    let _ = tokio::fs::remove_dir_all(&dir).await;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| err(format!("업데이트 폴더를 만들지 못했습니다: {e}")))?;
    download(progress, &plan.asset, &file, &plan.expected).await?;
    Ok(file)
}

/// 도구로 미리 받는다. 도구가 없으면 `false`(직접 설치용으로 받는다).
#[cfg(target_os = "macos")]
async fn prepare_with_manager(plan: &Plan) -> CmdResult<bool> {
    let Some((brew, bundle)) = homebrew().await? else {
        return Ok(false);
    };
    let Some(cask) = new_cask(plan) else {
        return Ok(false);
    };
    if !join_homebrew(&brew, plan, &bundle).await? {
        return Ok(false);
    }
    blocking(move || brew.fetch(&cask)).await??;
    Ok(true)
}

/// winget 은 설치할 때 스스로 받는다 — 미리 받을 것이 없다.
#[cfg(target_os = "windows")]
async fn prepare_with_manager(_plan: &Plan) -> CmdResult<bool> {
    Ok(blocking(|| manager_state(true)).await?.ready)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
async fn prepare_with_manager(_plan: &Plan) -> CmdResult<bool> {
    Ok(false)
}

#[cfg(target_os = "macos")]
async fn homebrew() -> CmdResult<Option<(std::sync::Arc<brew::Brew>, PathBuf)>> {
    blocking(|| {
        let bundle = mac::current_bundle().ok()?;
        Some((std::sync::Arc::new(brew::Brew::find()?), bundle))
    })
    .await
}

#[cfg(target_os = "macos")]
fn new_cask(plan: &Plan) -> Option<String> {
    packages::cask(
        &plan.version,
        &plan.page,
        packages::Installer {
            url: plan.asset.browser_download_url.as_str(),
            sha256: plan.asset.sha256.as_deref()?,
        },
    )
}

/// 직접 설치한 앱이면 Homebrew 관리로 옮긴다. 지금 버전의 서명된 정보가 없으면(게시하지 않은 빌드) `false` — 직접 설치로 한다.
#[cfg(target_os = "macos")]
async fn join_homebrew(
    brew: &std::sync::Arc<brew::Brew>,
    plan: &Plan,
    bundle: &std::path::Path,
) -> CmdResult<bool> {
    if brew.manages_app() {
        return Ok(true);
    }
    let Ok(Some(now)) = crate::system::fetch_signed_release(&plan.current).await else {
        tracing::info!(version = %plan.current, "지금 버전의 서명된 릴리스 정보가 없어 Homebrew 로 옮기지 않습니다");
        return Ok(false);
    };
    let cask = release_installer(&now).and_then(|asset| {
        packages::cask(
            &plan.current,
            now.html_url.as_ref()?.as_str(),
            packages::Installer {
                url: asset.browser_download_url.as_str(),
                sha256: asset.sha256.as_deref()?,
            },
        )
    });
    let Some(cask) = cask else {
        return Ok(false);
    };
    let (brew, bundle) = (brew.clone(), bundle.to_path_buf());
    blocking(move || brew.adopt(&cask, &bundle)).await??;
    Ok(true)
}

/// Homebrew 로 설치한다. 쓸 수 없으면 `false`.
#[cfg(target_os = "macos")]
async fn install_with_manager(app: &AppHandle, plan: &Plan, confirmed: bool) -> CmdResult<bool> {
    let Some((brew, bundle)) = homebrew().await? else {
        return Ok(false);
    };
    let Some(cask) = new_cask(plan) else {
        return Ok(false);
    };
    emit(app, "adopt", 0, 0);
    if !join_homebrew(&brew, plan, &bundle).await? {
        return Ok(false);
    }
    emit(app, "fetch", 0, 0);
    let (fetcher, wanted) = (brew.clone(), cask.clone());
    blocking(move || fetcher.fetch(&wanted)).await??;
    // 받는 동안 녹화를 시작했을 수 있다.
    refuse_when_busy(app, confirmed)?;
    emit(app, "homebrew", 0, 0);
    let version = plan.version.clone();
    blocking(move || {
        brew.upgrade(&cask)?;
        // Homebrew 가 다른 자리의 CView 를 관리하면 지금 앱은 그대로다 — 다시 열기 전에 이 앱을 직접 확인한다.
        mac::verify_bundle(&bundle, &version)?;
        let none = bundle.with_file_name(format!(".CView-old-{}.app", std::process::id()));
        mac::relaunch_after_exit(std::process::id(), &bundle, &none, "/usr/bin/open")
    })
    .await??;
    Ok(true)
}

/// winget 으로 설치한다. 쓸 수 없으면 `false`. 설치 파일이 이 앱을 닫으므로 성공하면 대개 돌아오지 않는다.
#[cfg(target_os = "windows")]
async fn install_with_manager(app: &AppHandle, plan: &Plan, confirmed: bool) -> CmdResult<bool> {
    let Some(winget) = blocking(winget::Winget::find).await? else {
        return Ok(false);
    };
    let (winget, ready) = blocking(move || {
        let ready = winget.ready();
        (winget, ready)
    })
    .await?;
    if !ready {
        return Ok(false);
    }
    // 서명을 확인한 바로 그 설치 파일의 종류를 적는다(ARM64 기기가 x64 판을 받는 경우 포함).
    let arch = if plan.asset.name.contains("arm64") {
        "arm64"
    } else {
        "x64"
    };
    let Some(text) = plan.asset.sha256.as_deref().and_then(|sha256| {
        packages::winget_manifest(
            &plan.version,
            &plan.page,
            arch,
            packages::Installer {
                url: plan.asset.browser_download_url.as_str(),
                sha256,
            },
        )
    }) else {
        return Ok(false);
    };
    let dir = updates_dir(app)?;
    let manifest = dir.join(format!("{}.yaml", packages::WINGET_ID));
    std::fs::create_dir_all(&dir)
        .and_then(|()| std::fs::write(&manifest, text))
        .map_err(|e| err(format!("winget manifest 를 쓰지 못했습니다: {e}")))?;
    refuse_when_busy(app, confirmed)?;
    // 설치 파일이 앱에 종료를 요청하고 응답이 없으면 강제로 닫는다 — 창 위치와 시청 기록을 먼저 디스크에 쓴다.
    if let Some(saver) = app.try_state::<crate::window_prefs::FrameSaver>() {
        saver.save_now(None);
    }
    if let Some(services) = app.try_state::<AppServices>()
        && let Some(store) = services.data_store.as_ref()
    {
        let _ = store.checkpoint_wal();
    }
    emit(app, "winget", 0, 0);
    blocking(move || winget.install(&manifest, &dir.join("winget.log"))).await??;
    // 설치가 끝났는데 이 앱이 아직 돌고 있다 — 새 버전이 뜨도록 끝내기만 하면 다시 열리지 않을 수 있어 알린다.
    Err(err(
        "winget 이 설치를 마쳤습니다. CView 를 닫았다가 다시 열어 주세요",
    ))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
async fn install_with_manager(_: &AppHandle, _: &Plan, _: bool) -> CmdResult<bool> {
    Ok(false)
}

/// 앱이 직접 받아 검증하고 바꾼다.
async fn install_directly(app: &AppHandle, plan: &Plan, confirmed: bool) -> CmdResult<()> {
    let handle = app.clone();
    let file = installer_file(app, plan, &move |received, total| {
        emit(&handle, "download", received, total)
    })
    .await?;
    emit(app, "verify", 0, 0);
    refuse_when_busy(app, confirmed)?;

    #[cfg(target_os = "macos")]
    {
        let dir = updates_dir(app)?;
        let (stage, version) = (dir.clone(), plan.version.clone());
        let handle = app.clone();
        blocking(move || {
            let bundle = mac::current_bundle()?;
            let old = mac::install(&file, &stage, &version, &bundle, &|| {
                emit(&handle, "install", 0, 0)
            })?;
            mac::relaunch_after_exit(std::process::id(), &bundle, &old, "/usr/bin/open")
        })
        .await??;
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[cfg(target_os = "windows")]
    {
        emit(app, "install", 0, 0);
        windows::launch_installer(&file)?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = file;
    Ok(())
}
