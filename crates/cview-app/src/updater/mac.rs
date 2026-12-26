//! (macOS) DMG 속 새 번들 검증·교체와 앱이 끝난 뒤 다시 열기.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use super::process::output_with_timeout;
use super::{bundle_of, replace_blocker, signing_requirement};
use crate::commands::CommandError;

/// 도구별 시간 제한 — 보통은 몇 초면 끝난다. 넘기면 죽이고 설치를 실패로 끝내 다시 시도할 수 있게 한다.
const ATTACH_TIMEOUT: Duration = Duration::from_secs(120);
const DETACH_TIMEOUT: Duration = Duration::from_secs(60);
const COPY_TIMEOUT: Duration = Duration::from_secs(600);
const CODESIGN_TIMEOUT: Duration = Duration::from_secs(300);
/// 공증 확인은 네트워크로 Apple 에 물을 수 있다.
const SPCTL_TIMEOUT: Duration = Duration::from_secs(180);
const PLUTIL_TIMEOUT: Duration = Duration::from_secs(30);

fn err(msg: impl Into<String>) -> CommandError {
    CommandError(msg.into())
}

/// 도구를 `limit` 안에서 실행하고 실패하면 stderr 첫 줄을 붙여 돌려준다. 시간을 넘기면 죽이고 실패.
fn run(
    tool: &str,
    args: &[&std::ffi::OsStr],
    what: &str,
    limit: Duration,
) -> Result<String, CommandError> {
    let out = output_with_timeout(Command::new(tool).args(args), limit)
        .map_err(|e| err(format!("{what}: {e}")))?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr);
        let line = msg
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("")
            .trim();
        return Err(err(format!("{what}: {line}")));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// 붙인 DMG — 놓아도(오류로 빠져나가도) 떼어 낸다.
struct Mounted(PathBuf);

impl Drop for Mounted {
    fn drop(&mut self) {
        let _ = output_with_timeout(
            Command::new("/usr/bin/hdiutil")
                .arg("detach")
                .arg(&self.0)
                .args(["-force", "-quiet"]),
            DETACH_TIMEOUT,
        );
        let _ = std::fs::remove_dir(&self.0);
    }
}

/// 실행 중인 앱 번들 — 바꿀 수 없는 위치면 그 이유로 실패.
pub fn current_bundle() -> Result<PathBuf, CommandError> {
    let exe = std::env::current_exe()
        .map_err(|e| err(format!("실행 중인 앱 위치를 알 수 없습니다: {e}")))?;
    let bundle = bundle_of(&exe)
        .ok_or_else(|| err("앱 번들(.app) 안에서 실행 중이 아니라 바꿀 수 없습니다"))?;
    if let Some(why) = replace_blocker(&bundle) {
        return Err(err(why));
    }
    Ok(bundle)
}

/// DMG 속 새 버전을 검증해 `bundle` 자리에 넣는다. 돌려주는 값은 옮겨 둔 예전 번들(재실행 뒤 지운다).
pub fn install(
    dmg: &Path,
    work: &Path,
    version: &str,
    bundle: &Path,
    on_install: &dyn Fn(),
) -> Result<PathBuf, CommandError> {
    let parent = bundle
        .parent()
        .ok_or_else(|| err("앱이 있는 폴더를 알 수 없습니다"))?;
    let staged = parent.join(format!(".CView-update-{version}.app"));
    let old = parent.join(format!(".CView-old-{}.app", std::process::id()));
    let _ = std::fs::remove_dir_all(&staged);

    // 1) DMG 를 화면에 띄우지 않고 붙여 새 번들을 앱 옆으로 복사한다.
    let mount_point = work.join("mnt");
    std::fs::create_dir_all(&mount_point).map_err(|e| {
        err(format!(
            "디스크 이미지를 붙일 폴더를 만들지 못했습니다: {e}"
        ))
    })?;
    {
        // 붙이기 **전에** 만든다 — 붙이기가 시간을 넘겨 실패로 빠져나가도, 뒤늦게 붙은 이미지를 떼어 낸다(붙지 않았으면 무시).
        let mounted = Mounted(mount_point);
        run(
            "/usr/bin/hdiutil",
            &[
                "attach".as_ref(),
                "-nobrowse".as_ref(),
                "-noautoopen".as_ref(),
                "-readonly".as_ref(),
                "-quiet".as_ref(),
                "-mountpoint".as_ref(),
                mounted.0.as_os_str(),
                dmg.as_os_str(),
            ],
            "디스크 이미지를 열지 못했습니다",
            ATTACH_TIMEOUT,
        )?;
        let apps: Vec<PathBuf> = std::fs::read_dir(&mounted.0)
            .map_err(|e| err(format!("디스크 이미지를 읽지 못했습니다: {e}")))?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x == "app") && p.is_dir())
            .collect();
        let [source] = apps.as_slice() else {
            return Err(err(format!(
                "디스크 이미지에 앱이 {}개 있습니다 (1개여야 합니다)",
                apps.len()
            )));
        };
        if source.file_name().is_none_or(|n| n != "CView.app") {
            return Err(err("디스크 이미지 속 앱 이름이 CView.app 이 아닙니다"));
        }
        if let Err(e) = run(
            "/usr/bin/ditto",
            &[source.as_os_str(), staged.as_os_str()],
            "새 버전을 복사하지 못했습니다",
            COPY_TIMEOUT,
        ) {
            let _ = std::fs::remove_dir_all(&staged);
            return Err(if e.0.contains("ermission") || e.0.contains("Read-only") {
                err("앱 폴더에 쓸 권한이 없습니다 — 다운로드해서 직접 설치해 주세요")
            } else {
                e
            });
        }
    }

    // 2) 실제로 설치할 복사본을 검사한다: 서명(팀·번들 ID) · 공증 · 버전.
    let checked = verify_bundle(&staged, version);
    if let Err(e) = checked {
        let _ = std::fs::remove_dir_all(&staged);
        return Err(e);
    }

    // 3) 이름 맞바꾸기 — 실패하면 원래대로 돌린다. 실행 중인 번들은 옮겨도 이 프로세스는 계속 돈다.
    on_install();
    std::fs::rename(bundle, &old).map_err(|e| {
        let _ = std::fs::remove_dir_all(&staged);
        err(format!("지금 앱을 옮기지 못했습니다: {e}"))
    })?;
    if let Err(e) = std::fs::rename(&staged, bundle) {
        let _ = std::fs::rename(&old, bundle);
        let _ = std::fs::remove_dir_all(&staged);
        return Err(err(format!("새 버전을 넣지 못했습니다: {e}")));
    }

    Ok(old)
}

/// 새 번들 검사 — 서명(팀·번들 ID) · 공증 · 버전. 자체 설치는 바꿔 넣기 전에, Homebrew 는 다시 열기 전에 부른다.
pub fn verify_bundle(app: &Path, version: &str) -> Result<(), CommandError> {
    run(
        "/usr/bin/codesign",
        &[
            "--verify".as_ref(),
            "--deep".as_ref(),
            "--strict".as_ref(),
            "--test-requirement".as_ref(),
            signing_requirement().as_ref(),
            app.as_os_str(),
        ],
        "새 버전의 코드 서명이 CView 개발자 서명과 맞지 않습니다",
        CODESIGN_TIMEOUT,
    )?;
    run(
        "/usr/sbin/spctl",
        &[
            "--assess".as_ref(),
            "--type".as_ref(),
            "execute".as_ref(),
            app.as_os_str(),
        ],
        "새 버전이 Apple 공증 검사를 통과하지 못했습니다",
        SPCTL_TIMEOUT,
    )?;
    let plist = app.join("Contents/Info.plist");
    let found = run(
        "/usr/bin/plutil",
        &[
            "-extract".as_ref(),
            "CFBundleShortVersionString".as_ref(),
            "raw".as_ref(),
            "-o".as_ref(),
            "-".as_ref(),
            plist.as_os_str(),
        ],
        "새 버전 정보를 읽지 못했습니다",
        PLUTIL_TIMEOUT,
    )?;
    if found != version {
        return Err(err(format!(
            "새 앱의 버전({found})이 릴리스({version})와 다릅니다"
        )));
    }
    Ok(())
}

/// `pid` 가 끝나면(최대 60초 기다림) `opener` 로 새 번들을 열고 예전 번들을 지운다.
/// 앱과 다른 프로세스 그룹에서 돌아 앱이 끝나도 같이 끝나지 않는다.
pub fn relaunch_after_exit(
    pid: u32,
    bundle: &Path,
    old: &Path,
    opener: &str,
) -> Result<(), CommandError> {
    use std::os::unix::process::CommandExt;
    let script = r#"i=0; while /bin/kill -0 "$1" 2>/dev/null && [ $i -lt 300 ]; do /bin/sleep 0.2; i=$((i+1)); done; "$4" "$2"; /bin/rm -rf "$3""#;
    Command::new("/bin/sh")
        .arg("-c")
        .arg(script)
        .arg("cview-relaunch")
        .arg(pid.to_string())
        .arg(bundle)
        .arg(old)
        .arg(opener)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map(|_| ())
        .map_err(|e| {
            err(format!(
                "새 버전은 설치했지만 다시 열지 못했습니다 — CView 를 직접 다시 열어 주세요 ({e})"
            ))
        })
}

/// 실제 업데이트 서버로 끝까지 — 받기 · SHA-256 · DMG · 서명 · 공증 · 교체 · 재실행 신호.
/// 진짜 앱은 건드리지 않는다: 임시 폴더의 가짜 `CView.app` 을 바꾸고, `open` 대신 기록 스크립트를 부른다.
/// 인터넷 연결 필요 — `cargo test -p cview-app --lib -- --ignored updater_e2e_real_feed`.
#[cfg(test)]
mod e2e {
    use std::path::Path;
    use std::time::Duration;

    use crate::system::{fetch_current_release, release_installer};
    use crate::updater::{can_auto_install, download, parse_sha256};

    fn plist_version(app: &Path) -> String {
        let out = std::process::Command::new("/usr/bin/plutil")
            .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
            .arg(app.join("Contents/Info.plist"))
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[tokio::test]
    #[ignore]
    async fn updater_e2e_real_feed() {
        let release = fetch_current_release()
            .await
            .unwrap()
            .expect("공개된 릴리스");
        let version = release.version_string().to_string();
        let asset = release_installer(&release)
            .expect("macOS 설치 파일")
            .clone();
        assert!(can_auto_install(&asset, "macos"), "{asset:?}");
        let expected = parse_sha256(asset.sha256.as_deref().unwrap()).unwrap();

        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("updates");
        std::fs::create_dir_all(&work).unwrap();
        let dmg = work.join(format!("CView_{version}.dmg"));
        let seen = std::sync::Mutex::new((0u64, 0u64, 0usize));
        download(
            &|r, t| {
                let mut s = seen.lock().unwrap();
                *s = (r, t, s.2 + 1);
            },
            &asset,
            &dmg,
            &expected,
        )
        .await
        .unwrap();
        let (received, total, calls) = *seen.lock().unwrap();
        assert_eq!((received, total), (asset.size as u64, asset.size as u64));
        assert!(calls >= 2);

        // 받은 파일을 1바이트 바꾸면 SHA-256 에서 막혀야 한다.
        let mut wrong = expected;
        wrong[0] ^= 1;
        let bad = work.join("bad.dmg");
        assert!(download(&|_, _| {}, &asset, &bad, &wrong).await.is_err());
        assert!(!bad.exists() && !bad.with_extension("part").exists());

        // 가짜 "지금 앱".
        let apps = tmp.path().join("Applications");
        let bundle = apps.join("CView.app");
        std::fs::create_dir_all(bundle.join("Contents")).unwrap();
        std::fs::write(bundle.join("Contents/marker"), "old").unwrap();

        let old = super::install(&dmg, &work, &version, &bundle, &|| {}).unwrap();
        assert_eq!(plist_version(&bundle), version);
        assert_eq!(
            std::fs::read_to_string(old.join("Contents/marker")).unwrap(),
            "old"
        );
        assert!(!work.join("mnt").exists(), "DMG 를 떼야 한다");
        assert!(!apps.join(format!(".CView-update-{version}.app")).exists());

        // 버전이 다르면 교체하지 않고 원래 번들을 남긴다.
        let before = plist_version(&bundle);
        assert!(super::install(&dmg, &work, "9.9.9", &bundle, &|| {}).is_err());
        assert_eq!(plist_version(&bundle), before);

        // 재실행: 프로세스가 끝나야 opener 를 부르고 예전 번들을 지운다.
        let opened = tmp.path().join("opened");
        let opener = tmp.path().join("opener.sh");
        std::fs::write(
            &opener,
            format!("#!/bin/sh\necho \"$1\" > '{}'\n", opened.display()),
        )
        .unwrap();
        std::process::Command::new("/bin/chmod")
            .arg("+x")
            .arg(&opener)
            .status()
            .unwrap();
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("1")
            .spawn()
            .unwrap();
        super::relaunch_after_exit(child.id(), &bundle, &old, opener.to_str().unwrap()).unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!opened.exists(), "프로세스가 끝나기 전에 열면 안 된다");
        child.wait().unwrap();
        for _ in 0..50 {
            if opened.exists() && !old.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(
            std::fs::read_to_string(&opened).unwrap().trim(),
            bundle.to_str().unwrap()
        );
        assert!(!old.exists(), "예전 번들을 지워야 한다");
    }
}
