//! (Windows) winget 으로 업데이트한다 — 앱이 서명을 확인한 값으로 로컬 manifest 를 써서 넘긴다.
//!
//! winget 은 로컬 manifest 를 기본으로 막아 두었고(`LocalManifestFiles`), 켜려면 관리자 승인이 한 번 필요하다. 앱이 스스로 승인 창을
//! 띄우지 않는다 — 설정 › 정보에서 사용자가 [winget으로 바꾸기]를 누를 때만([`Winget::enable`]).
//!
//! 설치 파일이 미서명이라 업데이트할 때마다 'Windows의 PC 보호'(SmartScreen) 창이 뜬다. 사용자가 '추가 정보' → '실행'을 눌러야 이어진다
//! (winget 이 로컬 manifest 로 받은 파일에 인터넷 표시를 붙인다). 그동안 앱은 그대로 돈다.
//!
//! 설치 파일은 Restart Manager 로 앱에 종료를 요청하고, 앱은 정상 종료한다. 그래서 성공하면 대개 여기로 돌아오지 않는다 —
//! 성공 여부는 다음 실행 때 버전으로 안다.

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use super::err;
use super::packages::{local_manifests_enabled, winget_failure};
use super::process::output_with_timeout;
use crate::commands::CmdResult;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const QUERY_TIMEOUT: Duration = Duration::from_secs(30);
/// 관리자 승인 창을 기다리는 시간까지.
const ENABLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// [`Winget::enable`] 의 스크립트에 winget 경로를 넘기는 환경 변수. 스크립트 글자에 끼워 넣지 않는다 — PowerShell 은 ASCII 밖의
/// 작은따옴표(‘ ’ ‚ ‛)도 문자열의 끝으로 보아, 그런 글자가 든 계정 폴더 이름이 명령을 벗어날 수 있었다.
const WINGET_EXE_ENV: &str = "CVIEW_WINGET_EXE";
const ENABLE_SCRIPT: &str = "$ErrorActionPreference='Stop'; Start-Process -FilePath $env:CVIEW_WINGET_EXE \
     -ArgumentList 'settings','--enable','LocalManifestFiles' -Verb RunAs -WindowStyle Hidden -Wait";
const INSTALL_TIMEOUT: Duration = Duration::from_secs(30 * 60);

pub struct Winget {
    exe: PathBuf,
}

impl Winget {
    /// 앱 실행 별칭 자리의 winget. 파일로 열 수 없는 재분석 지점이라 실제로 실행해 본다.
    pub fn find() -> Option<Self> {
        let exe = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
            .join(r"Microsoft\WindowsApps\winget.exe");
        let out = output_with_timeout(command(&exe).arg("--version"), QUERY_TIMEOUT).ok()?;
        out.status.success().then_some(Self { exe })
    }

    /// 로컬 manifest 를 쓸 수 있는가(관리자 권한 없이 읽는다).
    pub fn ready(&self) -> bool {
        output_with_timeout(
            command(&self.exe).args(["settings", "export"]),
            QUERY_TIMEOUT,
        )
        .is_ok_and(|out| {
            out.status.success() && local_manifests_enabled(&String::from_utf8_lossy(&out.stdout))
        })
    }

    /// 관리자 승인을 받아 로컬 manifest 를 켠다. 이미 켜져 있으면 묻지 않는다.
    pub fn enable(&self) -> CmdResult<()> {
        if self.ready() {
            return Ok(());
        }
        let powershell = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        let run = output_with_timeout(
            command(&powershell)
                .args(["-NoProfile", "-NonInteractive", "-Command", ENABLE_SCRIPT])
                .env(WINGET_EXE_ENV, &self.exe),
            ENABLE_TIMEOUT,
        );
        if self.ready() {
            return Ok(());
        }
        if let Err(e) = run {
            tracing::warn!("winget 설정 켜기 실패: {e}");
        }
        // 이 설정은 사용자마다 따로라, 다른 관리자 계정으로 승인하면 그 계정에만 켜진다.
        Err(err(
            "winget 을 켜지 못했습니다. 지금 로그인한 계정으로 관리자 승인을 해야 합니다",
        ))
    }

    /// manifest 의 버전을 설치한다. 설치 파일이 앱을 닫고 다시 연다.
    ///
    /// `upgrade` 가 아니라 `install` — `upgrade` 는 먼저 Microsoft 원본을 모두 열어 인터넷이 막힌 내부망에서 실패할 수 있고, 새 버전인지는
    /// 앱이 서명된 피드로 이미 확인했다.
    pub fn install(&self, manifest: &Path, log: &Path) -> CmdResult<()> {
        // 파이프로 받으면 앱이 닫힐 때 winget 의 출력이 끊긴다 — 파일로 남긴다.
        let out = std::fs::File::create(log)
            .map_err(|e| err(format!("winget 기록 파일을 만들지 못했습니다: {e}")))?;
        let errors = out
            .try_clone()
            .map_err(|e| err(format!("winget 기록 파일을 열지 못했습니다: {e}")))?;
        let mut child = command(&self.exe)
            .args(["install", "--manifest"])
            .arg(manifest)
            .args([
                "--disable-interactivity",
                "--accept-source-agreements",
                "--accept-package-agreements",
            ])
            .stdin(Stdio::null())
            .stdout(out)
            .stderr(errors)
            .spawn()
            .map_err(|e| err(format!("winget 을 실행하지 못했습니다: {e}")))?;
        let deadline = Instant::now() + INSTALL_TIMEOUT;
        loop {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => return Ok(()),
                Ok(Some(status)) => {
                    let code = status.code().unwrap_or_default() as u32;
                    tracing::warn!("winget install 실패: 0x{code:08X} — {}", log.display());
                    return Err(winget_failure(code).map_or_else(
                        || {
                            err(format!(
                                "winget 이 업데이트를 마치지 못했습니다 (0x{code:08X})"
                            ))
                        },
                        err,
                    ));
                }
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(200));
                }
                // 설치 도중일 수 있어 죽이지 않는다.
                Ok(None) => return Err(err("winget 이 30분 안에 끝나지 않았습니다")),
                Err(e) => return Err(err(format!("winget 상태를 확인하지 못했습니다: {e}"))),
            }
        }
    }
}

fn command(exe: &Path) -> Command {
    let mut cmd = Command::new(exe);
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(test)]
mod tests {
    use super::{ENABLE_SCRIPT, WINGET_EXE_ENV};

    #[test]
    fn enable_script_takes_the_path_from_the_environment() {
        assert!(ENABLE_SCRIPT.contains(&format!("-FilePath $env:{WINGET_EXE_ENV} ")));
    }
}

/// 실제 winget 으로 끝까지 — 도구 찾기 · 로컬 manifest 설정 읽기·켜기 · 설치. 로그인된 시험용 Windows 데스크톱에서만 돌린다.
/// `--ignored winget_e2e` 로 부른다. `CVIEW_WINGET_MANIFEST=<manifest>` 를 주면 설치된 CView 를 실제로 바꾼다.
#[cfg(test)]
mod e2e {
    use super::*;

    #[test]
    #[ignore]
    fn winget_e2e_upgrades_the_installed_app() {
        let winget = Winget::find().expect("winget");
        println!("로컬 manifest 켜짐: {}", winget.ready());
        let Some(manifest) = std::env::var_os("CVIEW_WINGET_MANIFEST").map(PathBuf::from) else {
            return;
        };
        let log = manifest.with_extension("log");
        let result = winget.install(&manifest, &log);
        println!("{}", std::fs::read_to_string(&log).unwrap_or_default());
        assert!(result.is_ok(), "{}", result.unwrap_err().0);
    }

    /// 관리자 권한으로 돌리면 승인 창 없이 끝난다.
    #[test]
    #[ignore]
    fn winget_enable_turns_on_local_manifests() {
        let winget = Winget::find().expect("winget");
        winget.enable().unwrap_or_else(|e| panic!("{}", e.0));
        assert!(winget.ready());
    }
}
