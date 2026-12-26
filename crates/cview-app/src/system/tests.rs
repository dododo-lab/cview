/// 40차(network N04 · 감사 0429-NETWORK03): 데이터 절약 중이면 백그라운드 팔로잉 폴도 최소 3분이다.
#[test]
fn pass40_n04_data_saver_floors_the_background_poll_at_three_minutes() {
    assert_eq!(super::background_poll_interval(60.0, true), 180.0);
    assert_eq!(super::background_poll_interval(600.0, true), 600.0);
    assert_eq!(super::background_poll_interval(60.0, false), 60.0);
    assert_eq!(super::background_poll_interval(5.0, false), 30.0);
    assert_eq!(super::background_poll_interval(5000.0, true), 900.0);
}

/// 데이터 절약 중에는 알림을 꺼도 절약 주기로 결과를 다시 쓴다.
#[test]
fn data_saver_keeps_the_reuse_window_without_notifications() {
    assert_eq!(super::following_cadence(true, false, 60.0), Some(60.0));
    assert_eq!(super::following_cadence(false, true, 180.0), Some(180.0));
    assert_eq!(super::following_cadence(false, false, 60.0), None);
}

#[test]
fn overflow_summary_only_when_more_than_cap() {
    assert_eq!(super::overflow_summary(0), None);
    let (title, body) = super::overflow_summary(3).expect("요약");
    assert_eq!(title, "팔로잉 소식");
    assert!(body.contains("외 3건"), "{body}");
}

/// 송출이 잠깐 끊겼다 10분 안에 돌아온 방송은 '방송 시작'을 다시 알리지 않는다 — 그보다 늦으면 새 방송으로 알린다.
#[test]
fn a_brief_stream_drop_does_not_announce_the_live_start_again() {
    use std::collections::HashSet;
    let set = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<HashSet<_>>();
    let t0 = super::QuietNow::now();
    let after = |mono: u64, wall: u64| super::QuietNow {
        mono: t0.mono + std::time::Duration::from_secs(mono),
        wall: t0.wall + std::time::Duration::from_secs(wall),
    };
    let mut q = super::LiveRestartQuiet::default();
    q.note_poll(&set(&["a", "b"]), &set(&["b"]), t0);
    assert!(q.is_restart("a", after(60, 60)));
    assert!(!q.is_restart("c", after(60, 60)));
    assert!(!q.is_restart("a", after(11 * 60, 11 * 60)));
    // [61차] 잠자기 — 단조 시계는 1분, 벽시계는 8시간 흘렀다. 아침에 새로 켠 방송은 알린다.
    assert!(!q.is_restart("a", after(60, 8 * 3600)));
    // 벽시계를 뒤로 돌렸어도 단조 시계로 10분 안이면 재개로 본다.
    let back = super::QuietNow {
        mono: t0.mono + std::time::Duration::from_secs(60),
        wall: t0.wall - std::time::Duration::from_secs(3600),
    };
    assert!(q.is_restart("a", back));
    // 오래된 기록은 다음 폴에서 버린다.
    q.note_poll(&set(&["b"]), &set(&["b"]), after(11 * 60, 11 * 60));
    assert!(q.ended_at.is_empty());
}

/// [63차] 알림이 꺼져 있거나 로그아웃이면 주기(최대 15분)를 다 기다리지 않고 10초마다 다시 본다.
#[test]
fn idle_loop_rechecks_settings_soon() {
    assert_eq!(super::next_wait_secs(900.0, false, false), 10.0);
    assert_eq!(super::next_wait_secs(900.0, true, true), 30.0);
    assert_eq!(super::next_wait_secs(900.0, false, true), 900.0);
    assert_eq!(super::next_wait_secs(30.0, false, true), 30.0);
}

/// 같은 멘션을 두 창이 함께 보내도 알림은 한 번 — 5초가 지나면 같은 글도 다시 알린다.
#[test]
fn the_same_notification_from_two_windows_is_shown_once() {
    let t0 = std::time::Instant::now();
    let key = "test-dedup\u{1f}@철수 안녕";
    assert!(!super::notification_is_duplicate(key, t0));
    assert!(super::notification_is_duplicate(
        key,
        t0 + std::time::Duration::from_millis(300)
    ));
    assert!(!super::notification_is_duplicate(
        "test-dedup\u{1f}다른 글",
        t0
    ));
    assert!(!super::notification_is_duplicate(
        key,
        t0 + std::time::Duration::from_secs(6)
    ));
}

#[test]
fn second_instance_single_link_is_left_to_the_deep_link_plugin_on_windows() {
    let argv = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let one = argv(&["cview.exe", "cview://live?channelId=abc"]);
    // Windows·Linux — 플러그인이 on_open_url 로 이미 넘긴다(두 번 열지 않게).
    assert!(super::second_instance_links(one.clone(), true).is_empty());
    // macOS — 플러그인이 argv 를 보지 않으니 여기서 넘긴다.
    assert_eq!(
        super::second_instance_links(one, false),
        vec!["cview://live?channelId=abc".to_string()]
    );
    // 인자가 여럿이면 플러그인이 넘기지 않는다 — 여기서 링크만 골라 넘긴다.
    let many = argv(&["cview.exe", "--flag", "cview://home"]);
    assert_eq!(
        super::second_instance_links(many, true),
        vec!["cview://home".to_string()]
    );
    assert!(super::second_instance_links(argv(&["cview.exe"]), true).is_empty());
}
use cview_app_core::navigation::deep_link::DeepLink;
use cview_app_core::services::background_update::BackgroundUpdateBaseline;
use cview_app_core::services::update_service::{GitHubAsset, GitHubRelease};

use super::*;
use crate::commands::CommandError;

#[test]
fn account_switch_drops_the_notification_baseline() {
    let mut baseline = Some(BackgroundUpdateBaseline::default());
    let mut seen = Some(3);
    rebase_on_account_change(&mut baseline, &mut seen, 3);
    assert!(baseline.is_some(), "같은 계정이면 그대로");
    rebase_on_account_change(&mut baseline, &mut seen, 4);
    assert!(baseline.is_none());
    assert_eq!(seen, Some(4));
}

fn asset(name: &str) -> GitHubAsset {
    GitHubAsset {
        name: name.into(),
        size: 1,
        browser_download_url: url::Url::parse(&format!("https://example.com/{name}")).unwrap(),
        sha256: None,
    }
}

#[test]
fn platform_installer_selection() {
    let assets = vec![
        asset("CView_0.1.21_x64-setup.exe"),
        asset("CView_0.1.21_x64.dmg"),
        asset("CView_0.1.21_arm64.dmg"),
        asset("notes.txt"),
    ];
    let name = |os, arch| platform_asset(&assets, os, arch).map(|a| a.name.as_str());
    assert_eq!(name("macos", "aarch64"), Some("CView_0.1.21_arm64.dmg"));
    assert_eq!(name("macos", "x86_64"), Some("CView_0.1.21_x64.dmg"));
    assert_eq!(
        name("windows", "x86_64"),
        Some("CView_0.1.21_x64-setup.exe")
    );
    assert_eq!(name("linux", "x86_64"), None);
    // 아키텍처 표기가 없으면 첫 설치 파일
    let plain = vec![asset("CView.dmg")];
    assert_eq!(
        platform_asset(&plain, "macos", "aarch64").map(|a| a.name.as_str()),
        Some("CView.dmg")
    );
    assert!(platform_asset(&[], "macos", "aarch64").is_none());
}

#[test]
fn windows_arm64_installer_selection() {
    let assets = vec![
        asset("CView_0.1.71_arm64.dmg"),
        asset("CView_0.1.71_x64-setup.exe"),
        asset("CView_0.1.71_arm64-setup.exe"),
        asset("notes.txt"),
    ];
    let name = |os, arch| platform_asset(&assets, os, arch).map(|a| a.name.as_str());
    assert_eq!(
        name("windows", "aarch64"),
        Some("CView_0.1.71_arm64-setup.exe")
    );
    assert_eq!(
        name("windows", "x86_64"),
        Some("CView_0.1.71_x64-setup.exe")
    );
    assert_eq!(name("macos", "aarch64"), Some("CView_0.1.71_arm64.dmg"));
    // arm64 판이 없는 예전 피드: ARM64 기기는 x64 판(에뮬레이션)으로 대신한다.
    let legacy = vec![
        asset("CView_0.1.70_arm64.dmg"),
        asset("CView_0.1.70_x64-setup.exe"),
    ];
    assert_eq!(
        platform_asset(&legacy, "windows", "aarch64").map(|a| a.name.as_str()),
        Some("CView_0.1.70_x64-setup.exe")
    );
    // x64 기기에는 arm64 판을 대신 고르지 않는다(돌지 않는다).
    let arm_only = vec![asset("CView_0.1.71_arm64-setup.exe")];
    assert!(platform_asset(&arm_only, "windows", "x86_64").is_none());
}

#[test]
fn update_endpoint_configuration() {
    let embedded = "https://updates.example.ts.net/releases/latest.json";
    let url = |runtime, embedded| -> Option<String> {
        update_feed_url(runtime, embedded)
            .unwrap()
            .map(|u| u.to_string())
    };
    // 빌드 때 넣은 내부 피드 하나만 쓴다.
    assert_eq!(url(None, Some(embedded)).as_deref(), Some(embedded));
    // 실행 시 환경 변수가 우선한다.
    assert_eq!(
        url(Some("https://example.com/feed"), Some(embedded)).as_deref(),
        Some("https://example.com/feed")
    );
    // 빌드 값이 없거나 비어 있으면(개발 빌드) 업데이트 확인을 끈다 — 공개 GitHub·cv.dododo.app 로 넘어가지 않는다.
    assert_eq!(url(None, None), None);
    assert_eq!(url(Some(""), Some(" ")), None);
    for bad in [
        "http://example.com/feed",
        "https://user:secret@example.com/feed",
        "invalid",
    ] {
        assert!(update_feed_url(Some(bad), Some(embedded)).is_err());
        assert!(update_feed_url(None, Some(bad)).is_err());
    }
}

#[test]
fn release_builds_ignore_the_runtime_feed() {
    let other = || Some("https://other.example/releases/latest.json".to_string());
    let embedded = "https://updates.example.ts.net/releases/latest.json";
    assert_eq!(runtime_feed_override(other(), true), other());
    assert_eq!(runtime_feed_override(other(), false), None);
    let feed = |dev| {
        update_feed_url(
            runtime_feed_override(other(), dev).as_deref(),
            Some(embedded),
        )
        .unwrap()
        .unwrap()
        .to_string()
    };
    assert_eq!(feed(false), embedded);
    assert_eq!(Some(feed(true)), other());
}

#[test]
fn no_public_feed_is_compiled_in() {
    // 공개 피드로 돌아가는 길이 코드에 남지 않았는가 — 안내 문구만 있다.
    assert!(!UPDATES_DISABLED.contains("https://"));
    assert!(UPDATES_DISABLED.contains("CVIEW_UPDATE_URL"));
}

#[test]
fn update_base_comes_from_the_feed_url() {
    let base = |u: &str| update_base(&url::Url::parse(u).unwrap());
    assert_eq!(
        base("https://updates.example.ts.net/releases/latest.json").as_deref(),
        Some("https://updates.example.ts.net")
    );
    assert_eq!(
        base("https://example.com/cview/releases/latest.json").as_deref(),
        Some("https://example.com/cview")
    );
    // 다른 모양의 피드(직접 지정한 개발용 주소 등)에서는 노트 주소를 지어내지 않는다.
    assert_eq!(base("https://example.com/feed.json"), None);
    assert_eq!(base("https://example.com/releases/latest.json?x=1"), None);
}

#[test]
fn release_notes_source() {
    let base = "https://updates.example.ts.net";
    assert_eq!(
        release_notes_url(base, "0.1.103").unwrap().as_str(),
        "https://updates.example.ts.net/releases/0.1.103/manifest.json"
    );
    for bad in ["", "../0.1.0", "0.1.0/../../x", "0.1.0?x=1", "0.1 0"] {
        assert!(release_notes_url(base, bad).is_err(), "{bad}");
    }
}

fn release(tag: &str, body: &str, page: &str) -> GitHubRelease {
    GitHubRelease {
        tag_name: tag.into(),
        name: None,
        body: Some(body.into()),
        html_url: Some(url::Url::parse(page).unwrap()),
        published_at: None,
        assets: Vec::new(),
        signature: None,
    }
}

#[test]
fn unsigned_release_notes_are_dropped() {
    let page = "https://x.example/p";
    let signed = |ok: bool| {
        signed_only(Ok(Some(release("v0.1.103", "노트", page))), |_| ok)
            .unwrap()
            .is_some()
    };
    assert!(signed(true));
    assert!(!signed(false));
    // 실제 검증도 서명 없는 릴리스를 거절한다.
    let unsigned = Ok(Some(release("v0.1.103", "노트", page)));
    assert!(
        signed_only(unsigned, crate::updater::release_is_signed)
            .unwrap()
            .is_none()
    );
    assert!(signed_only(Ok(None), |_| true).unwrap().is_none());
    assert!(signed_only(Err(CommandError("x".into())), |_| true).is_err());
}

#[test]
fn release_notes_decision() {
    let v = || "0.1.103".to_string();
    let base = "https://updates.example.ts.net";
    let page = "https://updates.example.ts.net/releases/0.1.103/";
    // 내부 서버에서 받으면 그 버전 페이지
    let r = release_notes_result(v(), base, Ok(Some(release("v0.1.103", "노트", page)))).unwrap();
    assert_eq!(r.notes.as_deref(), Some("노트"));
    assert_eq!(r.page_url.as_deref(), Some(page));
    // manifest 에 페이지 주소가 없으면 바탕 주소의 버전 폴더
    let mut bare = release("v0.1.103", "노트", page);
    bare.html_url = None;
    let r = release_notes_result(v(), base, Ok(Some(bare))).unwrap();
    assert_eq!(r.page_url.as_deref(), Some(page));
    // 404·다른 버전 → 노트 없음, 단추도 없음(공개 GitHub 목록으로 대신하지 않는다)
    for outcome in [
        Ok(None),
        Ok(Some(release("v0.1.102", "옛", "https://x.example"))),
    ] {
        let r = release_notes_result(v(), base, outcome).unwrap();
        assert!(r.notes.is_none() && r.page_url.is_none());
    }
    // 연결 실패·5xx → 오류(노트 없음으로 말하지 않는다)
    assert!(
        release_notes_result(
            v(),
            base,
            Err(CommandError("업데이트 서버에 연결하지 못했습니다".into()))
        )
        .is_err()
    );
}

/// 실제 내부 피드(Tailscale 내부망 필요) — `CVIEW_UPDATE_URL=<내부 피드> cargo test -p cview-app -- --ignored live_update_feed`.
/// 피드와 지금 최신 버전의 노트 모두 서명·주소가 맞아야 한다.
#[tokio::test]
#[ignore]
async fn live_update_feed() {
    let feed = current_feed_url()
        .unwrap()
        .expect("CVIEW_UPDATE_URL 로 내부 피드를 지정하세요");
    let release = fetch_release(feed.clone()).await.unwrap().expect("릴리스");
    assert!(crate::updater::release_is_signed(&release), "{feed}");
    let version = release.version_string().to_string();
    let base = update_base(&feed).expect("…/releases/latest.json 모양의 피드");
    let notes = fetch_release(release_notes_url(&base, &version).unwrap())
        .await
        .unwrap()
        .expect("버전별 manifest");
    assert_eq!(notes.version_string(), version);
    let u = update_dto(Some(release), "0.0.1".into()).unwrap();
    assert!(u.newer && u.signed, "{u:?}");
    assert!(u.latest.is_some() && u.url.is_some(), "{u:?}");
    if std::env::consts::OS == "macos" {
        assert!(u.download_name.unwrap().ends_with(".dmg"));
    }
}

#[test]
fn deep_link_payloads() {
    let p =
        deep_link_payload(&DeepLink::parse("cview://live?channelId=abc123&mode=multi").unwrap());
    assert_eq!(p["kind"], "live");
    assert_eq!(p["channelId"], "abc123");
    assert_eq!(p["mode"], "multi");
    let s = deep_link_payload(&DeepLink::parse("cview://search?q=%ED%95%9C").unwrap());
    assert_eq!(s["query"], "한");
    let c = deep_link_payload(&DeepLink::parse("cview://popular?tab=clips").unwrap());
    assert_eq!(c["kind"], "popular");
    assert_eq!(c["tab"], "clips");
    let n = deep_link_payload(&DeepLink::parse("cview://popular").unwrap());
    assert!(n["tab"].is_null());
    assert!(DeepLink::parse("https://live?channelId=a").is_none());
}
