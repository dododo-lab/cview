//! (macOS) Homebrew 로 업데이트한다.
//!
//! 앱이 `<Homebrew>/Library/Taps/cview/homebrew-internal` 에 cask 하나를 쓰고(원격 없는 로컬 탭), 전체 이름으로만 부른다 —
//! Homebrew 는 그 cask 하나만 신뢰 목록에 넣는다(탭 전체를 신뢰하지 않는다).
//!
//! 직접 설치한 앱은 먼저 **지금 버전** cask 로 `install --adopt` 해 Homebrew 관리로 옮긴다. 앱 파일은 그대로 두므로 재생 중에도
//! 된다. 새 버전 cask 로 바로 옮기면 앱은 예전 판인데 새 버전으로 기록돼 업그레이드가 아무 일도 하지 않는다(7.0.22 실측).

use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use super::err;
use super::packages::{CASK_NAME, CASK_TOKEN, TAP_DIR, brew_failure};
use super::process::output_with_timeout;
use crate::commands::CmdResult;

/// Finder 로 연 앱의 PATH 에는 Homebrew 가 없다 — 정해진 자리만 본다.
const CANDIDATES: [&str; 2] = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"];
const QUERY_TIMEOUT: Duration = Duration::from_secs(20);
/// 받기까지 포함한다. 교체 도중에 끊기지 않게 넉넉히 둔다.
const WORK_TIMEOUT: Duration = Duration::from_secs(30 * 60);

pub struct Brew {
    exe: PathBuf,
    prefix: PathBuf,
    repository: PathBuf,
}

impl Brew {
    /// 쓸 수 있는 Homebrew. 없거나 다른 사용자의 것이면 `None`(sudo 로 부르지 않는다).
    pub fn find() -> Option<Self> {
        CANDIDATES.iter().find_map(|p| Self::at(Path::new(p)))
    }

    fn at(exe: &Path) -> Option<Self> {
        // SAFETY: 인자도 실패도 없는 조회다.
        let me = unsafe { libc::geteuid() };
        // 실행하기 전에 본다 — 관리자 권한으로 돌거나, 내 것이 아니거나, 누구나 고칠 수 있는 파일이면 부르지 않는다.
        let trusted = std::fs::metadata(exe)
            .is_ok_and(|m| m.is_file() && m.uid() == me && m.mode() & 0o002 == 0);
        if me == 0 || !trusted {
            return None;
        }
        let path = |flag: &str| {
            let out = output_with_timeout(command(exe).arg(flag), QUERY_TIMEOUT).ok()?;
            let text = String::from_utf8(out.stdout).ok()?;
            let path = PathBuf::from(text.trim());
            (out.status.success() && path.is_absolute()).then_some(path)
        };
        let brew = Self {
            exe: exe.to_path_buf(),
            prefix: path("--prefix")?,
            repository: path("--repository")?,
        };
        std::fs::metadata(&brew.repository)
            .is_ok_and(|m| m.uid() == me)
            .then_some(brew)
    }

    /// 이 CView 를 Homebrew 가 이미 관리하는가.
    pub fn manages_app(&self) -> bool {
        self.prefix
            .join("Caskroom")
            .join(CASK_TOKEN)
            .join(".metadata")
            .is_dir()
    }

    /// 로컬 탭에 cask 를 쓴다(통째로 바꿔 넣어 반쯤 쓴 파일이 남지 않게).
    fn write_cask(&self, text: &str) -> CmdResult<()> {
        let dir = self
            .repository
            .join("Library/Taps")
            .join(TAP_DIR)
            .join("Casks");
        let file = dir.join(format!("{CASK_TOKEN}.rb"));
        let temp = dir.join(format!(".{CASK_TOKEN}.tmp"));
        std::fs::create_dir_all(&dir)
            .and_then(|()| std::fs::write(&temp, text))
            .and_then(|()| std::fs::rename(&temp, &file))
            .map_err(|e| err(format!("Homebrew 탭에 쓰지 못했습니다: {e}")))
    }

    fn run(&self, args: &[&str]) -> CmdResult<()> {
        let out = output_with_timeout(command(&self.exe).args(args), WORK_TIMEOUT)
            .map_err(|e| err(format!("Homebrew 를 실행하지 못했습니다: {e}")))?;
        if out.status.success() {
            return Ok(());
        }
        let text = format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stderr),
            String::from_utf8_lossy(&out.stdout)
        );
        tracing::warn!(status = ?out.status.code(), "brew {} 실패: {}", args.join(" "), text.trim());
        Err(err(brew_failure(&text)))
    }

    /// 직접 설치한 앱을 Homebrew 관리로 옮긴다. `current_cask` 는 지금 실행 중인 버전의 cask.
    pub fn adopt(&self, current_cask: &str, bundle: &Path) -> CmdResult<()> {
        let folder = bundle
            .parent()
            .ok_or_else(|| err("앱이 있는 폴더를 알 수 없습니다"))?;
        self.write_cask(current_cask)?;
        let appdir = format!("--appdir={}", folder.display());
        self.run(&["install", "--cask", "--adopt", &appdir, CASK_NAME])
    }

    /// 새 버전을 미리 받아 둔다. 앱은 건드리지 않는다.
    pub fn fetch(&self, cask: &str) -> CmdResult<()> {
        self.write_cask(cask)?;
        self.run(&["fetch", "--cask", CASK_NAME])
    }

    /// 새 버전으로 바꾼다. 실패하면 Homebrew 가 예전 앱을 되돌려 놓는다.
    pub fn upgrade(&self, cask: &str) -> CmdResult<()> {
        self.write_cask(cask)?;
        self.run(&["upgrade", "--cask", CASK_NAME])?;
        // 전체 정리는 껐으므로 이 cask 의 예전 다운로드만 치운다. 실패해도 업데이트는 끝났다.
        let _ = self.run(&["cleanup", CASK_NAME]);
        Ok(())
    }
}

/// 묻지 않고, 앱을 끄지 않고, 다른 패키지는 건드리지 않게 부른다. 옵션 대신 환경 변수로 준다 — 예전 Homebrew 는 모르는 옵션이면
/// 실패하지만 모르는 환경 변수는 넘긴다.
fn command(exe: &Path) -> Command {
    let mut cmd = Command::new(exe);
    cmd.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("HOMEBREW_NO_ASK", "1")
        .env("HOMEBREW_NO_UPGRADE_QUIT_CASKS", "1")
        .env("HOMEBREW_NO_AUTO_UPDATE", "1")
        .env("HOMEBREW_NO_INSTALL_CLEANUP", "1")
        .env("HOMEBREW_NO_ANALYTICS", "1")
        .env("HOMEBREW_NO_ENV_HINTS", "1")
        .env("HOMEBREW_NO_COLOR", "1")
        .current_dir("/");
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// 누구나 고칠 수 있는 brew 는 실행조차 하지 않는다.
    #[test]
    fn a_world_writable_brew_is_never_run() {
        let dir = std::env::temp_dir().join(format!("cview-brew-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (exe, ran) = (dir.join("brew"), dir.join("ran"));
        std::fs::write(&exe, format!("#!/bin/sh\ntouch '{}'\n", ran.display())).unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o777)).unwrap();
        let found = Brew::at(&exe).is_some();
        let started = ran.exists();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(!found && !started);
    }
}

/// 실제 Homebrew 와 내부 업데이트 서버로 끝까지 — 서명된 이전 릴리스로 옮기기 · 새 버전 받기 · 교체 · 서명·공증 확인.
/// 진짜 Homebrew 와 응용 프로그램 폴더는 건드리지 않는다: `CVIEW_BREW_E2E` 에 따로 받은 Homebrew 의 `bin/brew` 를,
/// `CVIEW_BREW_E2E_FROM` 에 시작할 버전을 주고 `CVIEW_UPDATE_URL` 과 함께 `--ignored brew_e2e` 로 부른다.
#[cfg(test)]
mod e2e {
    use super::*;
    use crate::system::{fetch_current_release, fetch_signed_release, release_installer};
    use crate::updater::mac::verify_bundle;
    use crate::updater::packages::{Installer, cask};
    use cview_app_core::services::update_service::GitHubRelease;

    fn cask_of(release: &GitHubRelease) -> String {
        let asset = release_installer(release).expect("macOS 설치 파일");
        cask(
            release.version_string(),
            release.html_url.as_ref().unwrap().as_str(),
            Installer {
                url: asset.browser_download_url.as_str(),
                sha256: asset.sha256.as_deref().unwrap(),
            },
        )
        .expect("cask")
    }

    #[tokio::test]
    #[ignore]
    async fn brew_e2e_adopts_and_upgrades_a_directly_installed_app() {
        let exe = PathBuf::from(std::env::var_os("CVIEW_BREW_E2E").expect("CVIEW_BREW_E2E"));
        let from = std::env::var("CVIEW_BREW_E2E_FROM").expect("CVIEW_BREW_E2E_FROM");
        let bundle = PathBuf::from(std::env::var_os("CVIEW_BREW_E2E_APP").expect("CView.app"));
        assert!(!bundle.starts_with("/Applications"));
        let brew = Brew::at(&exe).expect("Homebrew");
        assert!(!brew.manages_app());
        verify_bundle(&bundle, &from).unwrap();
        let old = cask_of(
            &fetch_signed_release(&from)
                .await
                .unwrap()
                .expect("이전 릴리스"),
        );
        let release = fetch_current_release().await.unwrap().expect("최신 릴리스");
        assert!(crate::updater::release_is_signed(&release));
        let (new, version) = (cask_of(&release), release.version_string().to_string());

        brew.adopt(&old, &bundle).unwrap();
        assert!(brew.manages_app());
        verify_bundle(&bundle, &from).unwrap();
        brew.fetch(&new).unwrap();
        verify_bundle(&bundle, &from).unwrap();

        // 서명된 값과 다른 파일이면 설치하지 않고 앱을 그대로 둔다.
        let sha = release_installer(&release).unwrap().sha256.clone().unwrap();
        let wrong = new.replace(&sha, &"0".repeat(64));
        let refused = brew.upgrade(&wrong).unwrap_err();
        assert!(
            refused.0.contains("서명된 릴리스 정보와 달라"),
            "{}",
            refused.0
        );
        verify_bundle(&bundle, &from).unwrap();

        brew.upgrade(&new).unwrap();
        verify_bundle(&bundle, &version).unwrap();
    }
}
