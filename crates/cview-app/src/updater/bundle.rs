//! macOS 번들 경로·교체할 수 있는 위치·`codesign` 서명 요구 사항(순수 함수 — 모든 OS 에서 컴파일·시험된다).

use std::path::{Path, PathBuf};

use super::{BUNDLE_ID, TEAM_ID};

/// 실행 파일 `X.app/Contents/MacOS/bin` → 번들 `X.app`. 순수 함수.
pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    (macos.file_name()? == "MacOS"
        && contents.file_name()? == "Contents"
        && bundle.extension()? == "app")
        .then(|| bundle.to_path_buf())
}

/// 교체할 수 없는 위치면 그 이유. Gatekeeper 가 격리 실행한 앱(App Translocation)은 진짜 위치를 모른다. 순수 함수.
pub fn replace_blocker(bundle: &Path) -> Option<&'static str> {
    if bundle
        .components()
        .any(|c| c.as_os_str() == "AppTranslocation")
    {
        return Some(
            "격리된 위치에서 실행 중이라 바꿀 수 없습니다 — CView 를 응용 프로그램 폴더로 옮긴 뒤 다시 시도해 주세요",
        );
    }
    None
}

/// `codesign --test-requirement` 에 넘길 요구 사항 — Apple 이 발급한 Developer ID Application 인증서,
/// 우리 팀, 우리 번들 ID.
pub fn signing_requirement() -> String {
    format!(
        "=identifier \"{BUNDLE_ID}\" and anchor apple generic \
         and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
         and certificate leaf[field.1.2.840.113635.100.6.1.13] exists \
         and certificate leaf[subject.OU] = \"{TEAM_ID}\""
    )
}
