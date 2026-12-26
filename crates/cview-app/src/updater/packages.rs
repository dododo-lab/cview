//! Homebrew cask·winget manifest 만들기와 두 도구의 결과 풀이(순수 함수 — 모든 OS 에서 컴파일·시험된다).
//!
//! 두 파일 모두 **이 앱이 서명을 확인한 피드**의 버전·주소·SHA-256 으로만 쓴다. 서버가 만든 cask(Ruby 코드)나 manifest 를
//! 받아 쓰지 않으므로, 업데이트 서버가 털려도 설치 파일이나 실행할 코드를 바꿔치기할 수 없다(자체 업데이트와 같은 기준).
//! 릴리스 스크립트 `scripts/package-manifests.py` 도 같은 글자를 만들어 게시본과 대조한다 — 두 쪽은
//! `tools/windows-update-server/tests/package_manifest_vector.json` 으로 맞춘다.
//!
//! 도구를 부르는 쪽은 `brew`(macOS)·`winget`(Windows).

use super::verify::{parse_sha256, plain_version};

/// Homebrew 탭과 cask 이름 — 원격 없는 로컬 탭이라 공개 등록이 필요 없다.
pub const TAP_DIR: &str = "cview/homebrew-internal";
pub const CASK_TOKEN: &str = "cview";
pub const CASK_NAME: &str = "cview/internal/cview";
/// winget 패키지 ID.
pub const WINGET_ID: &str = "CView.CView";

/// 만들 파일에 넣을 값 하나 — 서명을 확인한 설치 파일.
#[derive(Debug, Clone, Copy)]
pub struct Installer<'a> {
    pub url: &'a str,
    pub sha256: &'a str,
}

/// Ruby·YAML 문자열을 벗어날 수 있는 글자가 없는 HTTPS 주소인가.
fn plain_url(url: &str) -> bool {
    url.strip_prefix("https://").is_some_and(|rest| {
        !rest.is_empty()
            && !rest.starts_with('/')
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b":/._~%-".contains(&b))
    })
}

fn checked(version: &str, page: &str, installer: Installer<'_>) -> Option<String> {
    let sha = installer.sha256.trim().to_ascii_lowercase();
    (plain_version(version)
        && plain_url(page)
        && plain_url(installer.url)
        && parse_sha256(&sha).is_some())
    .then_some(sha)
}

/// Homebrew cask. 값의 모양이 어긋나면 `None`(쓰지 않는다).
///
/// `auto_updates true` — 앱이 직접 바꿔 넣은 판(직접 설치 대체 경로)도 Homebrew 가 번들 버전을 읽어 알아본다.
pub fn cask(version: &str, page: &str, installer: Installer<'_>) -> Option<String> {
    let sha = checked(version, page, installer)?;
    Some(format!(
        r#"# CView 앱이 서명을 확인한 업데이트 정보로 만든 파일입니다. 다음 업데이트 때 다시 쓰므로 고치지 마세요.
cask "{CASK_TOKEN}" do
  version "{version}"
  sha256 "{sha}"

  url "{url}"
  name "CView"
  desc "Desktop viewer for CHZZK live streams"
  homepage "{page}"

  auto_updates true
  depends_on arch: :arm64

  app "CView.app"
end
"#,
        url = installer.url,
    ))
}

/// winget manifest(singleton). `arch` 는 `x64`·`arm64`. 값의 모양이 어긋나면 `None`.
///
/// `ProductCode` 는 NSIS 제거 항목의 레지스트리 키 이름(제품 이름) — winget 이 설치된 CView 를 이 항목으로 알아본다.
/// `Custom` — `/UPDATE` 바로 가기·자동 시작 유지, `/R` 설치 뒤 다시 열기. 명령줄 `--custom` 은 manifest 와 함께 받지 않는
/// 명령이 있어(1.30.320 `upgrade --manifest`) 파일에 적는다.
pub fn winget_manifest(
    version: &str,
    page: &str,
    arch: &str,
    installer: Installer<'_>,
) -> Option<String> {
    let sha = checked(version, page, installer)?.to_ascii_uppercase();
    if !matches!(arch, "x64" | "arm64") {
        return None;
    }
    Some(format!(
        r#"# CView 앱이 서명을 확인한 업데이트 정보로 만든 파일입니다. 다음 업데이트 때 다시 쓰므로 고치지 마세요.
PackageIdentifier: {WINGET_ID}
PackageVersion: "{version}"
PackageLocale: ko-KR
Publisher: CView
PackageName: CView
PackageUrl: "{page}"
License: GPL-3.0-only
ShortDescription: 치지직 라이브 데스크톱 뷰어
InstallerType: nullsoft
Scope: user
UpgradeBehavior: install
ProductCode: CView
InstallerSwitches:
  Silent: /S
  SilentWithProgress: /P
  Custom: /UPDATE /R
Installers:
- Architecture: {arch}
  InstallerUrl: "{url}"
  InstallerSha256: {sha}
ManifestType: singleton
ManifestVersion: 1.10.0
"#,
        url = installer.url,
    ))
}

/// Homebrew 가 실패했을 때 보일 말. 내부 주소가 섞인 원문은 기록에만 남긴다.
pub fn brew_failure(output: &str) -> &'static str {
    let has = |words: &[&str]| words.iter().any(|w| output.contains(w));
    if has(&["checksum", "SHA-256", "SHA256"]) {
        "받은 파일이 서명된 릴리스 정보와 달라 Homebrew 가 설치하지 않았습니다"
    } else if has(&[
        "already locked",
        "Another active Homebrew",
        "has already locked",
    ]) {
        "Homebrew 가 다른 작업을 하고 있습니다. 끝난 뒤 다시 시도해 주세요"
    } else if has(&[
        "ermission denied",
        "not writable",
        "Operation not permitted",
        "sudo:",
        "App Management",
    ]) {
        "Homebrew 가 앱을 바꿀 권한이 없습니다"
    } else if has(&["not trusted", "tap trust"]) {
        "Homebrew 가 CView 를 신뢰 목록에서 찾지 못했습니다"
    } else if has(&["pinned"]) {
        "Homebrew 에서 CView 버전을 고정해 두어 업데이트하지 않았습니다"
    } else if has(&["curl:", "Download failed", "Failed to download"]) {
        "Homebrew 가 새 버전을 받지 못했습니다. 네트워크를 확인하고 다시 시도해 주세요"
    } else {
        "Homebrew 가 업데이트를 마치지 못했습니다"
    }
}

/// winget 종료 코드 풀이(winget-cli `AppInstallerErrors.h`). 모르는 코드면 `None` — 화면에 코드를 함께 적는다.
pub fn winget_failure(code: u32) -> Option<&'static str> {
    Some(match code {
        0x8A15_0011 => "받은 파일이 서명된 릴리스 정보와 달라 winget 이 설치하지 않았습니다",
        0x8A15_0002 => {
            "winget 이 업데이트 정보를 받아들이지 않았습니다. 설정 › 정보의 설치 방법을 확인해 주세요"
        }
        0x8A15_003A => "이 PC 의 정책이 winget 사용을 막고 있습니다",
        0x8A15_0008 => {
            "winget 이 새 버전을 받지 못했습니다. 네트워크를 확인하고 다시 시도해 주세요"
        }
        // 'Windows의 PC 보호' 창에서 '실행 안 함'(HRESULT ERROR_CANCELLED, 1.30.320 실측).
        0x8007_04C7 => "'Windows의 PC 보호' 창에서 실행하지 않아 설치하지 않았습니다",
        0x8A15_0006 | 0x8A15_002D => "Windows 가 설치 파일 실행을 막았습니다",
        0x8A15_0010 => "이 PC 에 맞는 설치 파일이 없습니다",
        0x8A15_0102 => "다른 프로그램을 설치하고 있습니다. 끝난 뒤 다시 시도해 주세요",
        _ => return None,
    })
}

/// `winget settings export` 에서 로컬 manifest 사용이 켜져 있는가. 읽지 못하면 꺼진 것으로 본다.
pub fn local_manifests_enabled(json: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(json.trim().trim_start_matches('\u{feff}'))
        .ok()
        .and_then(|v| v.get("adminSettings")?.get("LocalManifestFiles")?.as_bool())
        .unwrap_or(false)
}
