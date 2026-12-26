use std::path::{Path, PathBuf};

use cview_app_core::services::update_service::{GitHubAsset, GitHubRelease};

use super::transfer::{HEAD_TIMEOUT, response_head};
use super::verify::plain_version;
use super::*;

fn asset(name: &str, size: i64, sha: Option<&str>) -> GitHubAsset {
    GitHubAsset {
        name: name.into(),
        size,
        browser_download_url: url::Url::parse(&format!("https://example.com/{name}")).unwrap(),
        sha256: sha.map(Into::into),
    }
}

const SHA: &str = "76f238f606250c87c6beac75dccd35ee99070a13490555936abb6cb64ecce3d0";

#[tokio::test(start_paused = true)]
async fn install_download_gives_up_when_the_response_head_never_arrives() {
    // 연결은 됐는데 응답 머리가 오지 않는 요청 — 예전엔 영영 기다렸다
    let r = response_head(std::future::pending::<()>(), HEAD_TIMEOUT).await;
    assert!(r.unwrap_err().0.contains("응답하지 않아"));
    assert_eq!(response_head(async { 7 }, HEAD_TIMEOUT).await.unwrap(), 7);
}

#[test]
fn sha256_parsing() {
    let b = parse_sha256(SHA).unwrap();
    assert_eq!(b[0], 0x76);
    assert_eq!(b[31], 0xd0);
    assert_eq!(parse_sha256(&SHA.to_uppercase()), Some(b));
    assert_eq!(parse_sha256(&format!(" {SHA}\n")), Some(b));
    assert!(parse_sha256(&SHA[1..]).is_none());
    assert!(parse_sha256(&format!("{}zz", &SHA[2..])).is_none());
    assert!(parse_sha256(&format!("{}가", &SHA[3..])).is_none());
    assert!(parse_sha256("").is_none());
}

#[test]
fn auto_install_needs_hash_and_matching_installer() {
    assert!(can_auto_install(
        &asset("CView_0.1.24_arm64.dmg", 10, Some(SHA)),
        "macos"
    ));
    assert!(can_auto_install(
        &asset("CView_0.1.24_x64-setup.exe", 10, Some(SHA)),
        "windows"
    ));
    // 예전 GitHub 형식(해시 없음) · 잘못된 해시 · 크기 0 · 다른 형식 · 지원하지 않는 OS
    assert!(!can_auto_install(
        &asset("CView_0.1.24_arm64.dmg", 10, None),
        "macos"
    ));
    assert!(!can_auto_install(
        &asset("CView_0.1.24_arm64.dmg", 10, Some("abc")),
        "macos"
    ));
    assert!(!can_auto_install(
        &asset("CView_0.1.24_arm64.dmg", 0, Some(SHA)),
        "macos"
    ));
    assert!(!can_auto_install(
        &asset("CView_0.1.24_x64.msi", 10, Some(SHA)),
        "windows"
    ));
    assert!(!can_auto_install(
        &asset("CView_0.1.24_arm64.dmg", 10, Some(SHA)),
        "windows"
    ));
    assert!(!can_auto_install(
        &asset("CView_0.1.24.tar.gz", 10, Some(SHA)),
        "linux"
    ));
}

#[test]
fn feed_asset_hash_is_read() {
    let json = format!(
        r#"{{"tag_name":"v0.1.24","assets":[{{"name":"CView_0.1.24_arm64.dmg","size":5,
        "browser_download_url":"https://example.com/a.dmg","sha256":"{SHA}"}},
        {{"name":"old.dmg","size":5,"browser_download_url":"https://example.com/b.dmg"}}]}}"#
    );
    let r: cview_app_core::services::update_service::GitHubRelease =
        serde_json::from_str(&json).unwrap();
    assert_eq!(r.assets[0].sha256.as_deref(), Some(SHA));
    assert_eq!(r.assets[1].sha256, None);
}

/// Python 게시 스크립트와 같은 서명 벡터(테스트 전용 키).
const VECTOR: &str =
    include_str!("../../../../tools/windows-update-server/tests/signed_feed_vector.json");

fn vector() -> (serde_json::Value, String) {
    let v: serde_json::Value = serde_json::from_str(VECTOR).unwrap();
    let keys = format!("# 테스트\n{}\n", v["public_key"].as_str().unwrap());
    (v, keys)
}

fn vector_release(v: &serde_json::Value) -> GitHubRelease {
    serde_json::from_value(v["manifest"].clone()).unwrap()
}

/// 게시 스크립트(release_gateway.checked_base)가 받는 내부 바탕 주소는 앱의 url::Url 이 바꾸지 않아야 한다 —
/// 바꾸면 서명 대상의 주소 글자가 달라져 서명 검증이 깨지고 자동 설치가 꺼진다. 거부하는 주소는 실제로 바뀌는 것들이다.
#[test]
fn internal_base_urls_round_trip_like_python() {
    let (v, _) = vector();
    let asset = |base: &str| format!("{base}/releases/0.1.69/CView_0.1.69_arm64.dmg");
    let parsed = |s: &str| url::Url::parse(s).map(|u| u.to_string());
    for base in v["base_urls"]["canonical"].as_array().unwrap() {
        let base = base.as_str().unwrap();
        assert_eq!(
            parsed(&asset(base)).as_deref(),
            Ok(asset(base).as_str()),
            "{base}"
        );
        assert_eq!(
            parsed(&format!("{base}/releases/0.1.69/")).as_deref(),
            Ok(format!("{base}/releases/0.1.69/").as_str()),
            "{base}"
        );
    }
    for base in v["base_urls"]["noncanonical"].as_array().unwrap() {
        let base = base.as_str().unwrap();
        assert_ne!(
            parsed(&asset(base)).as_deref(),
            Ok(asset(base).as_str()),
            "{base}"
        );
    }
}

#[test]
fn signed_payload_matches_python() {
    let (v, _) = vector();
    let payload = signed_payload(&vector_release(&v)).unwrap();
    assert_eq!(
        String::from_utf8(payload).unwrap(),
        v["payload"].as_str().unwrap()
    );
}

#[test]
fn feed_signature_is_verified() {
    let (v, keys) = vector();
    let good = vector_release(&v);
    assert_eq!(verify_release_signature(&good, &keys), Ok(()));
    // 키 목록이 비었거나 다른 키뿐이면 거부.
    assert!(verify_release_signature(&good, "").is_err());
    assert!(
        verify_release_signature(
            &good,
            TRUSTED_KEYS
                .lines()
                .filter(|l| l.starts_with('#'))
                .collect::<Vec<_>>()
                .join("\n")
                .as_str()
        )
        .is_err()
    );

    // 서명 없음(예전 피드) · 해시 · 크기 · 주소 · 노트 · 버전을 바꾼 피드는 모두 거부.
    let mut tampered = Vec::new();
    let mut r = good.clone();
    r.signature = None;
    tampered.push(r);
    let mut r = good.clone();
    r.assets[1].sha256 = Some("2".repeat(64));
    tampered.push(r);
    let mut r = good.clone();
    r.assets[0].size += 1;
    tampered.push(r);
    let mut r = good.clone();
    r.assets[1].browser_download_url =
        url::Url::parse("https://evil.example/CView_0.1.69_x64-setup.exe").unwrap();
    tampered.push(r);
    let mut r = good.clone();
    r.body = Some("다른 노트".into());
    tampered.push(r);
    let mut r = good.clone();
    r.tag_name = "v0.1.70".into();
    tampered.push(r);
    let mut r = good.clone();
    r.assets.pop();
    tampered.push(r);
    let mut r = good.clone();
    r.assets[0].name = "CView 0.1.69_arm64.dmg".into();
    assert!(signed_payload(&r).is_none());
    tampered.push(r);
    let mut r = good.clone();
    r.signature.as_mut().unwrap().alg = "rsa".into();
    tampered.push(r);
    for r in &tampered {
        assert!(verify_release_signature(r, &keys).is_err(), "{r:?}");
    }
}

#[test]
fn version_shape() {
    assert!(plain_version("0.1.24"));
    assert!(!plain_version("0.1"));
    assert!(!plain_version("0.1.24-beta"));
    assert!(!plain_version("../1.2"));
    assert!(!plain_version("1..2"));
}

#[test]
fn bundle_paths() {
    assert_eq!(
        bundle_of(Path::new(
            "/Applications/CView.app/Contents/MacOS/cview-app"
        )),
        Some(PathBuf::from("/Applications/CView.app"))
    );
    assert_eq!(bundle_of(Path::new("/usr/local/bin/cview-app")), None);
    assert_eq!(bundle_of(Path::new("/x/target/release/cview-app")), None);
    assert!(replace_blocker(Path::new("/Applications/CView.app")).is_none());
    assert!(
        replace_blocker(Path::new(
            "/private/var/folders/x/AppTranslocation/ABC/d/CView.app"
        ))
        .is_some()
    );
}

#[test]
fn requirement_pins_team_and_bundle() {
    let r = signing_requirement();
    assert!(r.starts_with('='));
    assert!(r.contains("identifier \"app.cview.rust\""));
    assert!(r.contains("subject.OU] = \"MZ8NB937SB\""));
    assert!(r.contains("1.2.840.113635.100.6.1.13"));
}

/// 설치가 실패·중단돼 표시를 놓으면 다시 시도할 수 있다. 성공(`keep`)이면 그대로 둔다(앱이 곧 끝난다).
#[test]
fn installing_flag_is_released_unless_kept() {
    use std::sync::atomic::Ordering;
    INSTALLING.store(true, Ordering::SeqCst);
    drop(InstallingFlag { keep: false });
    assert!(
        !INSTALLING.load(Ordering::SeqCst),
        "실패한 설치가 표시를 쥐고 있다"
    );
    INSTALLING.store(true, Ordering::SeqCst);
    drop(InstallingFlag { keep: true });
    assert!(INSTALLING.load(Ordering::SeqCst));
    INSTALLING.store(false, Ordering::SeqCst);
}

/// 릴리스 스크립트(`scripts/package-manifests.py`)와 앱이 같은 cask·manifest 를 만든다.
#[test]
fn package_files_match_the_release_script() {
    let v: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tools/windows-update-server/tests/package_manifest_vector.json"
    ))
    .unwrap();
    let text = |key: &str| v[key].as_str().unwrap();
    let file = |key: &str| packages::Installer {
        url: v[key]["url"].as_str().unwrap(),
        sha256: v[key]["sha256"].as_str().unwrap(),
    };
    let (version, page) = (text("version"), text("page"));
    assert_eq!(
        packages::cask(version, page, file("macos")).as_deref(),
        Some(text("cask"))
    );
    for arch in ["x64", "arm64"] {
        assert_eq!(
            packages::winget_manifest(version, page, arch, file(arch)).as_deref(),
            v["winget"][arch].as_str(),
            "{arch}"
        );
    }
}

/// cask 는 Ruby 코드다 — 서명된 피드라도 문자열을 벗어날 글자가 있으면 파일을 만들지 않는다.
#[test]
fn package_files_refuse_values_that_could_escape_a_string() {
    let page = "https://example.com/releases/1.2.3/";
    let good = packages::Installer {
        url: "https://example.com/releases/1.2.3/CView_1.2.3_arm64.dmg",
        sha256: SHA,
    };
    assert!(packages::cask("1.2.3", page, good).is_some());
    for url in [
        "http://example.com/a.dmg",
        "https://",
        "https:///a.dmg",
        "https://example.com/a\".dmg",
        "https://example.com/#{system('x')}.dmg",
        "https://example.com/a\n.dmg",
        "https://example.com/a b.dmg",
        "https://user@example.com/a.dmg",
        "https://example.com/a.dmg?x=1",
    ] {
        let bad = packages::Installer { url, ..good };
        assert!(packages::cask("1.2.3", page, bad).is_none(), "{url}");
        assert!(
            packages::winget_manifest("1.2.3", page, "x64", bad).is_none(),
            "{url}"
        );
        assert!(packages::cask("1.2.3", url, good).is_none(), "{url}");
    }
    assert!(packages::cask("1.2.3-beta", page, good).is_none());
    assert!(packages::winget_manifest("1.2.3", page, "x86", good).is_none());
    let short = packages::Installer {
        sha256: "abc",
        ..good
    };
    assert!(packages::cask("1.2.3", page, short).is_none());
}

#[test]
fn tool_failures_are_explained_without_internal_addresses() {
    // Homebrew 7.0.22 가 실제로 낸 글(주소·해시만 바꿈).
    let checksum = "Error: Cask cview (1.2.3) reports different checksum: deadbeef\n       SHA-256 checksum of downloaded file: 2d22";
    assert!(packages::brew_failure(checksum).contains("서명된 릴리스 정보와 달라"));
    assert!(
        packages::brew_failure("curl: (6) Could not resolve host: updates.example.ts.net")
            .contains("네트워크")
    );
    assert!(packages::brew_failure("Error: Permission denied @ rb_sysopen").contains("권한"));
    let unknown = packages::brew_failure("https://updates.example.ts.net/releases/x");
    assert!(!unknown.contains("https"));
    // winget 1.30.320 이 Windows 11 에서 실제로 낸 코드 — 해시가 다름 · 'Windows의 PC 보호' 창에서 '실행 안 함'.
    let winget = |code| packages::winget_failure(code).unwrap_or_default();
    assert!(winget(0x8A15_0011).contains("서명된 릴리스 정보와 달라"));
    assert!(winget(0x8007_04C7).contains("실행하지 않아"));
    assert!(winget(0x8A15_003A).contains("정책"));
    assert_eq!(packages::winget_failure(1), None);
}

#[test]
fn winget_local_manifest_setting_is_read_from_the_export() {
    let export = |on: bool| {
        format!(
            r#"{{"$schema":"https://aka.ms/winget-settings-export.schema.json","adminSettings":{{"LocalManifestFiles":{on},"InstallerHashOverride":false}},"userSettingsFile":"C:\\x"}}"#
        )
    };
    assert!(packages::local_manifests_enabled(&export(true)));
    assert!(packages::local_manifests_enabled(&format!(
        "\u{feff}{}\r\n",
        export(true)
    )));
    assert!(!packages::local_manifests_enabled(&export(false)));
    assert!(!packages::local_manifests_enabled("{}"));
    assert!(!packages::local_manifests_enabled("알 수 없는 출력"));
}

/// 미리 받아 둔 파일은 SHA-256 이 같을 때만 다시 쓴다.
#[test]
fn prepared_installer_is_reused_only_when_the_hash_matches() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("CView_1.2.3.dmg");
    let expected: [u8; 32] = <sha2::Sha256 as sha2::Digest>::digest(b"installer").into();
    assert!(!file_matches(&file, &expected));
    std::fs::write(&file, b"installer").unwrap();
    assert!(file_matches(&file, &expected));
    std::fs::write(&file, b"installex").unwrap();
    assert!(!file_matches(&file, &expected));
}
