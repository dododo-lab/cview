//! 업데이트 확인(SYS-08) — 내부 업데이트 피드의 최신 릴리스와 현재 버전 비교, 이 버전의 릴리스 노트. 설치는 [`crate::updater`].

use std::time::Duration;

use cview_app_core::services::update_service::{GitHubAsset, GitHubRelease, compare_versions};
use serde::Serialize;
use tauri::AppHandle;

use crate::commands::{CmdResult, CommandError};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckDto {
    pub current: String,
    pub latest: Option<String>,
    pub newer: bool,
    pub url: Option<String>,
    pub notes: Option<String>,
    pub published_at: Option<String>,
    /// 이 플랫폼용 설치 파일(macOS .dmg · Windows .exe/.msi) — 피드에 없으면 `None`.
    pub download_url: Option<String>,
    pub download_name: Option<String>,
    pub download_size: Option<i64>,
    /// 앱 안에서 받아 검증·설치할 수 있는가(새 버전 · 지원 OS · 피드에 SHA-256 이 있다).
    pub auto_install: bool,
    /// 새 버전 피드의 서명을 이 앱에 넣은 키로 확인했는가. 아니면 화면이 수동 다운로드 전에 경고한다.
    pub signed: bool,
}

/// 설치 파일 이름에 붙는 아키텍처 표기(CView_<버전>_arm64.dmg · _x64-setup.exe · _arm64-setup.exe).
fn arch_tags(arch: &str) -> &'static [&'static str] {
    match arch {
        "aarch64" => &["arm64", "aarch64"],
        "x86_64" => &["x64", "x86_64", "amd64"],
        _ => &[],
    }
}

/// 릴리스 자산 중 이 OS·아키텍처에 맞는 설치 파일. 순수 함수.
/// 아키텍처 표기가 맞는 것 → (ARM64 만) x64 판 — Windows 11 ARM 은 x64 를 에뮬레이션으로, macOS 는 Rosetta 로 돌린다
/// → 표기가 없는 설치 파일 순으로 고른다. x64 기기에 arm64 판은 돌지 않으므로 대신 고르지 않는다.
pub(super) fn platform_asset<'a>(
    assets: &'a [GitHubAsset],
    os: &str,
    arch: &str,
) -> Option<&'a GitHubAsset> {
    let exts: &[&str] = match os {
        "macos" => &[".dmg"],
        "windows" => &[".exe", ".msi"],
        _ => return None,
    };
    let installers: Vec<&GitHubAsset> = exts
        .iter()
        .flat_map(|ext| {
            assets
                .iter()
                .filter(move |a| a.name.to_lowercase().ends_with(ext))
        })
        .collect();
    let tagged = |tags: &[&str]| {
        installers
            .iter()
            .find(|a| {
                let n = a.name.to_lowercase();
                tags.iter().any(|t| n.contains(t))
            })
            .copied()
    };
    let emulated: &[&str] = match arch {
        "aarch64" => arch_tags("x86_64"),
        _ => &[],
    };
    let known: Vec<&str> = ["aarch64", "x86_64"]
        .iter()
        .flat_map(|a| arch_tags(a).iter().copied())
        .collect();
    tagged(arch_tags(arch))
        .or_else(|| tagged(emulated))
        .or_else(|| {
            installers
                .iter()
                .find(|a| {
                    let n = a.name.to_lowercase();
                    !known.iter().any(|t| n.contains(t))
                })
                .copied()
        })
}

fn validated_update_url(value: &str) -> Result<url::Url, CommandError> {
    let parsed = url::Url::parse(value)
        .map_err(|_| CommandError("업데이트 서버 주소가 올바르지 않습니다".into()))?;
    if parsed.scheme() != "https"
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err(CommandError(
            "업데이트 주소는 인증 정보 없는 HTTPS 주소여야 합니다".into(),
        ));
    }
    Ok(parsed)
}

/// 업데이트 피드 파일 — 내부 업데이트 서버의 `<내부 주소>/releases/latest.json`.
const FEED_SUFFIX: &str = "/releases/latest.json";

/// 배포 빌드에 넣은 내부 업데이트 피드(Tailscale 내부망에서만 열린다). `scripts/release-macos.sh --dmg` 가 로컬 설정
/// `~/.config/cview-release/server.json` 의 `internal_base` 로 `<internal_base>/releases/latest.json` 을 만들어 빌드 환경
/// 변수 `CVIEW_UPDATE_URL` 로 넘기고, Windows 빌드에는 `scripts/build-server.py` 가 같은 값을 빌드 서버로 넘긴다.
/// 내부 서버 주소는 저장소에 적지 않는다(AGENTS.md). 개발 빌드에는 없다 — 그러면 업데이트 확인을 끈다.
const EMBEDDED_UPDATE_FEED: Option<&str> = option_env!("CVIEW_UPDATE_URL");

/// 피드 본문의 상한 — 실제로는 수십 KB 다.
const MAX_FEED_BYTES: usize = 2 * 1024 * 1024;

/// 연결 실패·거절 때 덧붙이는 안내.
const INTERNAL_ONLY: &str = "업데이트 서버는 Tailscale 내부망(또는 집 LAN)에서만 열립니다";

/// 피드 주소가 없는 빌드(개발 빌드)의 안내. 공개 GitHub·cv.dododo.app 로 넘어가지 않는다(둘 다 배포를 멈췄다).
pub(super) const UPDATES_DISABLED: &str = "이 빌드에는 내부 업데이트 서버 주소가 없어 업데이트를 확인하지 않습니다 — \
     배포 빌드에서만 확인합니다(개발 중에는 CVIEW_UPDATE_URL 로 피드 주소를 지정할 수 있습니다)";

/// 빈 값은 설정 안 한 것으로 본다.
fn configured(v: Option<&str>) -> Option<&str> {
    v.map(str::trim).filter(|v| !v.is_empty())
}

/// 실행 시 환경 변수로 받은 피드 주소를 쓸지 — 개발 빌드(`debug_assertions`)만. 배포한 앱이 환경 변수 하나로 다른
/// 피드(예: 다른 배포 채널)를 보게 하지 않는다. 순수 함수.
pub(super) fn runtime_feed_override(runtime: Option<String>, dev_build: bool) -> Option<String> {
    runtime.filter(|_| dev_build)
}

/// 쓸 피드 주소 — 실행 시 환경 변수 `CVIEW_UPDATE_URL`(개발 빌드만, [`runtime_feed_override`]) → 빌드 때 넣은 값. 둘 다 없으면 `None`(업데이트 확인 꺼짐).
/// 예비 피드는 없다. 순수 함수.
pub(super) fn update_feed_url(
    runtime: Option<&str>,
    embedded: Option<&str>,
) -> Result<Option<url::Url>, CommandError> {
    configured(runtime)
        .or(configured(embedded))
        .map(validated_update_url)
        .transpose()
}

/// 지금 설정된 피드 주소 — 배포 빌드는 빌드 때 넣은 값만, 개발 빌드는 실행 시 환경 변수가 먼저.
pub(super) fn current_feed_url() -> Result<Option<url::Url>, CommandError> {
    let runtime = runtime_feed_override(
        std::env::var("CVIEW_UPDATE_URL").ok(),
        cfg!(debug_assertions),
    );
    update_feed_url(runtime.as_deref(), EMBEDDED_UPDATE_FEED)
}

/// 피드 주소에서 업데이트 서버의 바탕 주소(`…/releases/latest.json` 앞부분). 다른 모양이면 `None` — 버전별 노트·페이지
/// 주소를 지어내지 않고 그 기능만 끈다. 순수 함수.
pub(super) fn update_base(feed: &url::Url) -> Option<String> {
    if feed.query().is_some() {
        return None;
    }
    feed.as_str()
        .strip_suffix(FEED_SUFFIX)
        .filter(|b| !b.is_empty())
        .map(str::to_string)
}

/// 내부 업데이트 피드에서 최신 릴리스를 받는다. 피드 주소가 없는 빌드면 [`UPDATES_DISABLED`] 오류.
pub(crate) async fn fetch_current_release() -> CmdResult<Option<GitHubRelease>> {
    let url = current_feed_url()?.ok_or_else(|| CommandError(UPDATES_DISABLED.into()))?;
    fetch_release(url).await
}

/// 게시된 `version` 의 서명된 릴리스 — 직접 설치한 앱을 Homebrew 관리로 옮길 때 지금 버전의 설치 파일 정보로 쓴다.
/// 게시하지 않은 버전이거나 서명이 맞지 않으면 `None`.
#[cfg(target_os = "macos")]
pub(crate) async fn fetch_signed_release(version: &str) -> CmdResult<Option<GitHubRelease>> {
    let Some(base) = current_feed_url()?.as_ref().and_then(update_base) else {
        return Ok(None);
    };
    let release = fetch_release(release_notes_url(&base, version)?).await?;
    Ok(release.filter(|r| r.version_string() == version && crate::updater::release_is_signed(r)))
}

/// 최신 릴리스 확인(내부 업데이트 서버).
#[tauri::command]
pub async fn update_check(app: AppHandle) -> CmdResult<UpdateCheckDto> {
    let current = app.package_info().version.to_string();
    update_dto(fetch_current_release().await?, current)
}

/// 이 버전의 릴리스 노트를 받을 곳 — 내부 업데이트 서버의 버전별 manifest(업데이트 피드와 같은 모양, `body` 가 노트).
/// 버전 글자는 숫자·영문·`.`·`-` 만.
pub(super) fn release_notes_url(base: &str, version: &str) -> Result<url::Url, CommandError> {
    // `.`·`..` 은 폴더 이름이 아니라 경로를 바꾼다.
    if version.is_empty()
        || version.starts_with('.')
        || version.ends_with('.')
        || version.contains("..")
        || !version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    {
        return Err(CommandError("버전 형식이 올바르지 않습니다".into()));
    }
    validated_update_url(&format!("{base}/releases/{version}/manifest.json"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseNotesDto {
    pub version: String,
    /// 이 버전의 릴리스 노트. 그 버전이 없거나(404 — 게시하지 않은 개발 빌드) 피드 주소가 없는 빌드면 `None`.
    pub notes: Option<String>,
    pub published_at: Option<String>,
    /// 보기 단추가 여는 곳 — 내부 업데이트 서버의 그 버전 페이지. 노트를 받지 못했으면 `None`(화면이 단추를 숨긴다).
    pub page_url: Option<String>,
}

impl ReleaseNotesDto {
    /// 노트 없음(받지 않았거나 그 버전이 없다) — 화면은 보기 단추를 숨긴다.
    fn without_notes(version: String) -> Self {
        Self {
            version,
            notes: None,
            published_at: None,
            page_url: None,
        }
    }
}

/// 서명을 확인한 릴리스만 남긴다 — 서버가 준 노트와 페이지 주소를 서명 없이 화면에 싣지 않는다(미서명이면 "없음"). 순수 함수.
pub(super) fn signed_only(
    outcome: CmdResult<Option<GitHubRelease>>,
    verify: impl FnOnce(&GitHubRelease) -> bool,
) -> CmdResult<Option<GitHubRelease>> {
    outcome.map(|release| {
        let release = release?;
        if verify(&release) {
            return Some(release);
        }
        tracing::warn!("릴리스 노트의 서명을 확인하지 못해 보이지 않습니다");
        None
    })
}

/// 내부 서버에서 받은 결과로 답을 정한다. 순수 함수.
/// 그 버전의 노트면 노트와 그 페이지(manifest 의 페이지, 없으면 `<바탕>/releases/<버전>/`). "없음"(404·다른 버전)이면
/// 노트 없음, 연결·HTTP 오류면 그 오류(화면이 [다시 시도]를 보인다. 일시 장애를 "미게시"로 말하지 않는다).
pub(super) fn release_notes_result(
    version: String,
    base: &str,
    outcome: CmdResult<Option<GitHubRelease>>,
) -> CmdResult<ReleaseNotesDto> {
    match outcome? {
        Some(release) if release.version_string() == version => Ok(ReleaseNotesDto {
            page_url: Some(
                release
                    .html_url
                    .map(|u| u.to_string())
                    .unwrap_or_else(|| format!("{base}/releases/{version}/")),
            ),
            notes: release.body.filter(|b| !b.trim().is_empty()),
            published_at: release.published_at.map(|d| d.to_rfc3339()),
            version,
        }),
        _ => Ok(ReleaseNotesDto::without_notes(version)),
    }
}

/// 설정 › 정보 › "이 버전의 새로운 기능" — 지금 실행 중인 버전의 릴리스 노트(내부 업데이트 서버).
/// 피드 주소가 없는 빌드(개발 빌드)는 받으러 가지 않고 노트 없음으로 답한다.
#[tauri::command]
pub async fn release_notes(app: AppHandle) -> CmdResult<ReleaseNotesDto> {
    let version = app.package_info().version.to_string();
    let Some(base) = current_feed_url()?.as_ref().and_then(update_base) else {
        return Ok(ReleaseNotesDto::without_notes(version));
    };
    let mut outcome = signed_only(
        fetch_release(release_notes_url(&base, &version)?).await,
        crate::updater::release_is_signed,
    );
    if matches!(outcome, Ok(None)) {
        // 완성본 폴더가 생기기 전 설치한 경우에도 현재 버전의 서명된 노트를 보인다.
        if let Ok(Some(early)) = fetch_current_release().await
            && early.version_string() == version
            && crate::updater::release_is_signed(&early)
        {
            outcome = Ok(Some(early));
        }
    }
    release_notes_result(version, &base, outcome)
}

// 최신 완성본은 그대로 둔다. 먼저 준비된 설치 파일은 해당 대상에서만 서명을 확인한 뒤 선택한다.
// Windows ARM64에서 이번 버전의 x64 설치 파일을 대신 선택하지 않는다.
fn platform_update(
    feed: &serde_json::Value,
    stable: &GitHubRelease,
    os: &str,
    arch: &str,
    verify: impl FnOnce(&GitHubRelease) -> bool,
) -> Option<GitHubRelease> {
    let (key, suffix) = match (os, arch) {
        ("macos", "aarch64") => ("macos-arm64", "arm64.dmg"),
        ("windows", "x86_64") => ("windows-x64", "x64-setup.exe"),
        ("windows", "aarch64") => ("windows-arm64", "arm64-setup.exe"),
        _ => return None,
    };
    let release: GitHubRelease =
        serde_json::from_value(feed.get("platform_updates")?.get(key)?.clone()).ok()?;
    let version = release.version_string();
    let [asset] = release.assets.as_slice() else {
        return None;
    };
    if compare_versions(version, stable.version_string()) != std::cmp::Ordering::Greater
        || asset.name != format!("CView_{version}_{suffix}")
        || validated_update_url(asset.browser_download_url.as_str()).is_err()
        || validated_update_url(release.html_url.as_ref()?.as_str()).is_err()
        || !verify(&release)
    {
        return None;
    }
    Some(release)
}

/// 피드를 받는다. 공개된 릴리스가 없으면(404) `None`.
pub(crate) async fn fetch_release(url: url::Url) -> CmdResult<Option<GitHubRelease>> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .build()
        .map_err(|e| CommandError(format!("업데이트 연결 초기화 실패: {e}")))?;
    let resp = client
        .get(url)
        .header("Cache-Control", "no-cache")
        // IIS 정적 파일은 `application/vnd.github+json` 만 받겠다고 하면 406 을 돌려준다.
        .header(
            "Accept",
            "application/json, application/vnd.github+json;q=0.9",
        )
        .header("User-Agent", "CView-Rust")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| {
            CommandError(format!(
                "업데이트 서버에 연결하지 못했습니다 — {INTERNAL_ONLY}: {e}"
            ))
        })?;
    let status = resp.status().as_u16();
    if status == 403 {
        // 내부 서버(Caddy)는 tailnet·집 LAN 밖의 요청을 403 으로 거절한다.
        return Err(CommandError(format!(
            "업데이트 서버가 접속을 거절했습니다 — {INTERNAL_ONLY} (HTTP 403)"
        )));
    }
    if status == 404 {
        return Ok(None);
    }
    if !(200..300).contains(&status) {
        return Err(CommandError(format!("업데이트 확인 실패 (HTTP {status})")));
    }
    let body = crate::server_data::bounded_body(resp, MAX_FEED_BYTES)
        .await
        .ok_or_else(|| {
            CommandError("릴리스 정보를 읽지 못했습니다: 응답이 끊겼거나 너무 큽니다".into())
        })?;
    let feed: serde_json::Value = serde_json::from_slice(&body)
        .map_err(|e| CommandError(format!("릴리스 정보를 읽지 못했습니다: {e}")))?;
    let stable: GitHubRelease = serde_json::from_value(feed.clone())
        .map_err(|e| CommandError(format!("릴리스 정보를 읽지 못했습니다: {e}")))?;
    let release = platform_update(
        &feed,
        &stable,
        std::env::consts::OS,
        std::env::consts::ARCH,
        crate::updater::release_is_signed,
    )
    .unwrap_or(stable);
    if let Some(page) = release.html_url.as_ref() {
        validated_update_url(page.as_str())?;
    }
    Ok(Some(release))
}

/// 이 플랫폼 설치 파일 — 주소가 HTTPS 가 아니면 없는 것으로 본다(링크를 빼고 릴리스 페이지로 안내).
pub(crate) fn release_installer(release: &GitHubRelease) -> Option<&GitHubAsset> {
    platform_asset(
        &release.assets,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
    .filter(|a| validated_update_url(a.browser_download_url.as_str()).is_ok())
}

/// 받은 피드를 현재 버전과 비교한다.
pub(super) fn update_dto(
    release: Option<GitHubRelease>,
    current: String,
) -> CmdResult<UpdateCheckDto> {
    let Some(release) = release else {
        return Ok(UpdateCheckDto {
            current,
            latest: None,
            newer: false,
            url: None,
            notes: None,
            published_at: None,
            download_url: None,
            download_name: None,
            download_size: None,
            auto_install: false,
            signed: false,
        });
    };
    let latest = release.version_string().to_string();
    let newer = compare_versions(&latest, &current) == std::cmp::Ordering::Greater;
    let asset = release_installer(&release);
    let signed = newer && crate::updater::release_is_signed(&release);
    let auto_install =
        signed && asset.is_some_and(|a| crate::updater::can_auto_install(a, std::env::consts::OS));
    let (download_url, download_name, download_size) = match asset {
        Some(a) => (
            Some(a.browser_download_url.to_string()),
            Some(a.name.clone()),
            Some(a.size),
        ),
        None => (None, None, None),
    };
    Ok(UpdateCheckDto {
        newer,
        current,
        latest: Some(latest),
        url: release.html_url.map(|u| u.to_string()),
        notes: release.body,
        published_at: release.published_at.map(|d| d.to_rfc3339()),
        download_url,
        download_name,
        download_size,
        auto_install,
        signed,
    })
}

#[cfg(test)]
mod platform_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_newer_signed_native_updates_are_selected() {
        let stable: GitHubRelease = serde_json::from_value(json!({
            "tag_name": "v1.0.0", "assets": []
        }))
        .unwrap();
        for (key, os, arch, suffix) in [
            ("macos-arm64", "macos", "aarch64", "arm64.dmg"),
            ("windows-x64", "windows", "x86_64", "x64-setup.exe"),
            ("windows-arm64", "windows", "aarch64", "arm64-setup.exe"),
        ] {
            let mut feed = json!({"platform_updates": {(key): {
                "tag_name": "v1.0.1", "html_url": "https://example.org/",
                "assets": [{"name": format!("CView_1.0.1_{suffix}"), "size": 1,
                            "browser_download_url": "https://example.org/installer"}]
            }}});
            let selected = platform_update(&feed, &stable, os, arch, |_| true).unwrap();
            assert_eq!(selected.version_string(), "1.0.1");
            assert!(platform_update(&feed, &selected, os, arch, |_| true).is_none());
            assert!(platform_update(&feed, &stable, os, arch, |_| false).is_none());
            assert!(platform_update(&feed, &stable, "linux", arch, |_| true).is_none());
            feed["platform_updates"][key]["assets"][0]["name"] = json!("wrong.exe");
            assert!(platform_update(&feed, &stable, os, arch, |_| true).is_none());
            feed["platform_updates"][key] = json!(null);
            assert!(platform_update(&feed, &stable, os, arch, |_| true).is_none());
        }
    }
}
