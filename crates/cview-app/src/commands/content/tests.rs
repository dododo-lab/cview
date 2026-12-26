/// 40차(network N03 · 감사 0429-NETWORK02): 라이브 상세만 실패하면 방송 상태로 한 번 더 확인해 방송 중을 놓치지 않는다.
/// 상세가 성공하면 상태를 묻지 않는다.
#[tokio::test]
async fn pass40_n03_failed_live_detail_falls_back_to_live_status() {
    use cview_core::error::ApiError;
    use cview_core::models::live::{LiveInfo, LiveStatus};
    let open: LiveInfo = serde_json::from_str(r#"{"liveId":5,"status":"OPEN"}"#).unwrap();
    let asked = std::sync::atomic::AtomicUsize::new(0);
    let status = || {
        asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let open = open.clone();
        async move { Ok::<_, ApiError>(open) }
    };
    let got = super::live_or_status_fallback(Err(ApiError::HttpError { status_code: 503 }), status)
        .await
        .expect("상세 실패를 오프라인으로 봤다");
    assert_eq!(got.status, LiveStatus::Open);
    assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 1);
    // 상세가 성공하면(꺼진 방송이어도) 상태를 다시 묻지 않는다.
    let closed: LiveInfo = serde_json::from_str(r#"{"status":"CLOSE"}"#).unwrap();
    let got = super::live_or_status_fallback(Ok(closed), status)
        .await
        .unwrap();
    assert_eq!(got.status, LiveStatus::Close);
    assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 1);
    // 둘 다 실패하면 예전처럼 없음.
    let none = super::live_or_status_fallback(Err(ApiError::InvalidResponse), || async {
        Err::<LiveInfo, _>(ApiError::InvalidResponse)
    })
    .await;
    assert!(none.is_none());
}

/// 북마크가 200개를 넘어도 보관함 목록에 모두 나온다.
#[test]
fn bookmark_list_limit_keeps_more_than_two_hundred() {
    let dir = tempfile::tempdir().unwrap();
    let store = cview_persistence::DataStore::open(dir.path().join("cview.sqlite")).unwrap();
    for i in 0..250 {
        store
            .save_bookmark(
                "c1",
                "채널",
                &format!("방송 {i}"),
                None,
                None,
                i as f64,
                None,
            )
            .unwrap();
    }
    assert_eq!(
        store
            .fetch_bookmarks(super::BOOKMARK_LIST_LIMIT)
            .unwrap()
            .len(),
        250
    );
}

#[test]
fn social_change_payload_names_the_origin_window_and_the_changed_key() {
    let v = super::social_changed_payload("player-1", "abc", "favorite", false);
    assert_eq!(
        v,
        serde_json::json!({ "origin": "player-1", "channelId": "abc", "favorite": false })
    );
    let v = super::social_changed_payload("main", "abc", "following", true);
    assert_eq!(v["following"], true);
    assert!(v.get("favorite").is_none());
}
use super::*;

use std::path::{Path, PathBuf};

use cview_core::models::search::{ClipInfo, ClipListPage};

use crate::state::AppServices;

mod channel_live {
    use super::*;
    use async_trait::async_trait;
    use cview_networking::transport::{HttpRequest, HttpResponse, HttpTransport, TransportError};
    use std::sync::Arc;

    struct EmptyWebView;

    #[async_trait]
    impl cview_auth::WebViewDataStore for EmptyWebView {
        async fn all_cookies(&self) -> Vec<cview_auth::StoredCookie> {
            Vec::new()
        }
        async fn delete_cookie(&self, _: &cview_auth::StoredCookie) {}
        async fn remove_all_website_data(&self) {}
    }

    /// 채널 정보는 아직 `openLive:false`(캐시된 옛 값), 라이브 상세는 방금 시작한 OPEN.
    struct JustStarted;

    #[async_trait]
    impl HttpTransport for JustStarted {
        async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            let path = request.url.path().to_string();
            let body = if path.contains("live-detail") {
                serde_json::json!({"code":200,"content":{
                    "liveId":7,"liveTitle":"방금 시작","status":"OPEN",
                    "channel":{"channelId":"c1","channelName":"테스트"}
                }})
            } else {
                serde_json::json!({"code":200,"content":{
                    "channelId":"c1","channelName":"테스트","openLive":false
                }})
            };
            Ok(HttpResponse::new(200, serde_json::to_vec(&body).unwrap()))
        }
    }

    /// 방송이 막 시작돼 채널 정보 캐시가 아직 꺼짐이어도 채널 화면은 라이브를 보인다.
    #[tokio::test]
    async fn channel_detail_uses_live_detail_not_cached_open_live() {
        let dir = tempfile::tempdir().unwrap();
        let mut services = AppServices::initialize(
            dir.path(),
            "app.cview.test.channel-live",
            Arc::new(EmptyWebView),
            crate::state::ShellSinks::noop(),
        )
        .await;
        services.api = cview_networking::ChzzkApiClient::new(cview_networking::ClientConfig::new(
            Arc::new(JustStarted),
        ));
        let d = channel_detail_for(&services, "c1".into(), false)
            .await
            .unwrap();
        assert!(!d.channel.open_live);
        assert!(
            d.live.is_some(),
            "라이브 상세가 OPEN 인데 채널 화면이 라이브를 숨겼다"
        );
    }

    /// 라이브 상세 요청을 세는 전송 — 처음엔 OPEN, 그 뒤로는 CLOSE(방송이 막 끝남).
    struct EndsAfterFirst(std::sync::atomic::AtomicUsize);

    #[async_trait]
    impl HttpTransport for EndsAfterFirst {
        async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            let path = request.url.path().to_string();
            let body = if path.contains("live-detail") {
                let n = self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let status = if n == 0 { "OPEN" } else { "CLOSE" };
                serde_json::json!({"code":200,"content":{
                    "liveId":7,"liveTitle":"방송","status":status,
                    "channel":{"channelId":"c1","channelName":"테스트"}
                }})
            } else {
                serde_json::json!({"code":200,"content":{
                    "channelId":"c1","channelName":"테스트","openLive":true
                }})
            };
            Ok(HttpResponse::new(200, serde_json::to_vec(&body).unwrap()))
        }
    }

    /// 직접 새로고침은 방송 상태 캐시를 건너뛴다 — 방금 끝난 방송이 ⌘R 뒤에도 LIVE 로 남지 않는다.
    #[tokio::test]
    async fn channel_detail_refresh_bypasses_the_live_cache() {
        let dir = tempfile::tempdir().unwrap();
        let mut services = AppServices::initialize(
            dir.path(),
            "app.cview.test.channel-refresh",
            Arc::new(EmptyWebView),
            crate::state::ShellSinks::noop(),
        )
        .await;
        services.api = cview_networking::ChzzkApiClient::new(cview_networking::ClientConfig::new(
            Arc::new(EndsAfterFirst(Default::default())),
        ));
        let first = channel_detail_for(&services, "c1".into(), false)
            .await
            .unwrap();
        assert!(first.live.is_some());
        let cached = channel_detail_for(&services, "c1".into(), false)
            .await
            .unwrap();
        assert!(cached.live.is_some(), "새로고침이 아니면 캐시를 쓴다");
        let fresh = channel_detail_for(&services, "c1".into(), true)
            .await
            .unwrap();
        assert!(fresh.live.is_none(), "새로고침인데 캐시된 LIVE 를 보였다");
    }
}

#[test]
fn external_links_allow_web_and_a_single_mail_address() {
    let ok = |u: &str| allowed_external(&url::Url::parse(u).unwrap());
    assert!(ok("https://github.com/dododo-lab/cview-rust"));
    assert!(ok("http://example.com/a?b=c"));
    assert!(ok("mailto:do@dododo.app"));
    assert!(!ok("mailto:do@dododo.app,other@example.com"));
    assert!(!ok("mailto:do@dododo.app?cc=other@example.com"));
    assert!(!ok("mailto:do@dododo.app?body=hi"));
    assert!(!ok("mailto:"));
    assert!(!ok("mailto:@dododo.app"));
    assert!(!ok("file:///etc/passwd"));
    assert!(!ok("javascript:alert(1)"));
    assert!(!ok("cview://live?channelId=x"));
}

#[test]
fn follow_date_kst_becomes_rfc3339_with_offset() {
    assert_eq!(
        kst_to_rfc3339("2024-02-19 23:28:11").as_deref(),
        Some("2024-02-19T23:28:11+09:00")
    );
    assert_eq!(
        kst_to_rfc3339(" 2024-02-19 23:28:11 ").as_deref(),
        Some("2024-02-19T23:28:11+09:00")
    );
    assert_eq!(kst_to_rfc3339("2024-02-19"), None);
    assert_eq!(kst_to_rfc3339(""), None);
}

#[test]
fn save_file_only_allows_known_kinds_and_extensions() {
    assert!(save_allowed("screenshot", "방송_20261103.png"));
    assert!(save_allowed("screenshot", "a.JPG"));
    assert!(save_allowed("chat", "채팅_123.txt"));
    assert!(save_allowed("settings", "CView-설정.json"));
    assert!(save_allowed("stats", "시청리포트_30d_20261129.csv"));
    assert!(save_allowed("stats", "a.CSV"));
    // 실행·자동 로드되는 형식, 종류와 맞지 않는 형식, 확장자 없음, 모르는 종류
    for (kind, name) in [
        ("screenshot", "x.plist"),
        ("screenshot", "x.command"),
        ("screenshot", "x.png.app"),
        ("chat", "x.sh"),
        ("chat", "x.lnk"),
        ("settings", "x.txt"),
        ("stats", "x.json"),
        ("stats", "x.command"),
        ("screenshot", "png"),
        ("recording", "x.mp4"),
        ("", "x.png"),
    ] {
        assert!(!save_allowed(kind, name), "{kind} {name}");
    }
    // 정리 뒤 이름 기준 — 경로 구분자는 `_` 가 되어 확장자를 바꾸지 못한다.
    assert!(!save_allowed(
        "screenshot",
        &sanitize_file_name("a.png/../../x.plist")
    ));
}

#[test]
fn clip_cursor_page_follows_next_clip_uid() {
    let clip: ClipInfo = serde_json::from_str(r#"{"clipUID":"a"}"#).unwrap();
    let p = ClipListPage {
        data: vec![clip.clone()],
        next_clip_uid: Some("b".into()),
    };
    let dto = CursorPageDto::from(p);
    assert_eq!(
        (dto.next_cursor.as_deref(), dto.has_more),
        (Some("b"), true)
    );
    // 마지막 쪽(next 없음), 커서만 남은 빈 쪽은 더 보기 없음.
    for p in [
        ClipListPage {
            data: vec![clip],
            next_clip_uid: None,
        },
        ClipListPage {
            data: vec![],
            next_clip_uid: Some("c".into()),
        },
    ] {
        let dto = CursorPageDto::from(p);
        assert_eq!((dto.next_cursor, dto.has_more), (None, false));
    }
    let json = serde_json::to_value(CursorPageDto::<ClipInfo>::from(ClipListPage {
        data: vec![],
        next_clip_uid: None,
    }))
    .unwrap();
    assert!(json.get("nextCursor").is_some() && json.get("hasMore").is_some());
}

#[test]
fn openable_files_only_media_regular_files() {
    let dir = tempfile::tempdir().unwrap();
    let mp4 = dir.path().join("a.MP4");
    std::fs::write(&mp4, b"x").unwrap();
    assert!(is_openable_file(&mp4));
    let sh = dir.path().join("run.command");
    std::fs::write(&sh, b"x").unwrap();
    assert!(!is_openable_file(&sh));
    let app = dir.path().join("Evil.app");
    std::fs::create_dir(&app).unwrap();
    assert!(!is_openable_file(&app));
    let fake = dir.path().join("dir.mp4");
    std::fs::create_dir(&fake).unwrap();
    assert!(!is_openable_file(&fake));
}

#[test]
fn network_paths_are_told_apart_without_touching_the_disk() {
    for path in [
        r"\\evil.example\share\a.png",
        "//evil.example/share",
        r"\/evil.example/share",
        r"\\?\UNC\evil.example\share",
        r"\\.\pipe\x",
        r"   \\evil\s",
    ] {
        assert!(is_network_path(path), "{path}");
    }
    for path in [
        r"C:\Users\me\Pictures",
        r"\\?\C:\Users\me\a.mp4",
        "/Users/me/Movies/CView/a.mp4",
        "~/Pictures",
        "Pictures/CView",
        r"\Users\me",
        "",
        "한글/폴더",
    ] {
        assert!(!is_network_path(path), "{path}");
    }
    // 설정에 남아 있던 네트워크 폴더로는 저장하지 않는다.
    let home = Path::new("/Users/me");
    for path in [r"\\evil.example\s", "//evil.example/s", r"  \\?\UNC\evil\s"] {
        assert!(configured_save_dir(path, home).is_err(), "{path}");
    }
    assert_eq!(
        configured_save_dir("~/Shots", home).unwrap(),
        home.join("Shots")
    );
    let root = Path::new("/Users/me/Movies/CView");
    assert!(is_inside(&root.join("a.mp4"), root));
    assert!(!is_inside(&root.join("../secret.txt"), root));
    assert!(!is_inside(Path::new("/Users/me/Movies/CViewX/a.mp4"), root));
    assert!(!is_inside(Path::new("/a"), Path::new("")));
}

#[test]
fn local_paths_must_resolve_inside_the_app_folders() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("CView");
    let outside = dir.path().join("other");
    std::fs::create_dir_all(root.join("sub")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(root.join("sub/a.mp4"), b"x").unwrap();
    std::fs::write(outside.join("secret.txt"), b"x").unwrap();
    let roots = [dir.path().join("missing"), root.clone()];
    let inside = |p: &Path| resolves_inside(p, &roots).unwrap();
    assert!(inside(&root), "폴더 열기");
    assert!(inside(&root.join("sub/a.mp4")));
    assert!(inside(&root.join("sub/../sub/a.mp4")));
    assert!(!inside(&outside.join("secret.txt")));
    assert!(!inside(&root.join("../other/secret.txt")));
    assert!(!inside(dir.path()), "윗 폴더");
    let missing = resolves_inside(&root.join("none.mp4"), &roots).unwrap_err();
    assert_eq!(missing.kind(), std::io::ErrorKind::NotFound);
    // 상대 경로나 빈 값인 폴더는 아무것도 허락하지 않는다.
    let loose = [PathBuf::new(), PathBuf::from(".")];
    assert!(!resolves_inside(&root, &loose).unwrap());
    #[cfg(unix)]
    {
        let link = root.join("link.txt");
        std::os::unix::fs::symlink(outside.join("secret.txt"), &link).unwrap();
        assert!(!inside(&link), "폴더 밖을 가리키는 심볼릭 링크");
        // 저장 폴더 자체가 링크여도(다른 디스크로 옮긴 경우) 그 안의 파일은 열린다.
        let moved = dir.path().join("moved");
        std::os::unix::fs::symlink(&root, &moved).unwrap();
        assert!(resolves_inside(&moved.join("sub/a.mp4"), std::slice::from_ref(&moved)).unwrap());
    }
}

#[test]
fn page_has_more_follows_total_or_size() {
    let full = |n: usize| vec![0; n];
    // 0개
    assert!(!PageDto::new(full(0), Some(0), 0, 24).has_more);
    assert!(!PageDto::new(full(0), None, 0, 24).has_more);
    // 한 페이지로 끝
    assert!(!PageDto::new(full(10), Some(10), 0, 24).has_more);
    assert!(!PageDto::new(full(24), Some(24), 0, 24).has_more);
    // 정확히 2페이지(48개) — 첫 페이지는 더 있고, 꽉 찬 마지막 페이지는 끝
    assert!(PageDto::new(full(24), Some(48), page_start(0, 24), 24).has_more);
    assert!(!PageDto::new(full(24), Some(48), page_start(1, 24), 24).has_more);
    // 마지막 일부 페이지(50개 → 24, 24, 2)
    assert!(PageDto::new(full(24), Some(50), page_start(1, 24), 24).has_more);
    assert!(!PageDto::new(full(2), Some(50), page_start(2, 24), 24).has_more);
    // offset 기반(검색)
    assert!(PageDto::new(full(24), Some(30), 0, 24).has_more);
    assert!(!PageDto::new(full(6), Some(30), 24, 24).has_more);
    // total 이 남아 있어도 빈 페이지면 멈춘다
    assert!(!PageDto::new(full(0), Some(100), 48, 24).has_more);
    // total 없는 응답 — 요청한 크기만큼 왔는지로 추정
    assert!(PageDto::new(full(24), None, 24, 24).has_more);
    assert!(!PageDto::new(full(5), None, 24, 24).has_more);
    // 큰 페이지 번호도 넘치지 않는다
    assert_eq!(page_start(i64::MAX, 50), i64::MAX);
    assert!(!PageDto::new(full(1), Some(10), page_start(i64::MAX, 50), 50).has_more);
}

#[test]
fn file_names_are_sanitized() {
    assert_eq!(sanitize_file_name("a/b:c?.png"), "a_b_c_.png");
    assert_eq!(sanitize_file_name("..hidden"), "hidden");
    assert_eq!(sanitize_file_name("   "), "cview");
    assert_eq!(sanitize_file_name(&"가".repeat(300)).chars().count(), 120);
}

#[test]
fn save_dirs_and_unique_names() {
    let home = Path::new("/Users/x");
    assert_eq!(
        default_save_dir(home, "screenshot"),
        home.join("Pictures/CView")
    );
    assert_eq!(default_save_dir(home, "chat"), home.join("Downloads/CView"));
    assert_eq!(
        default_save_dir(home, "stats"),
        home.join("Downloads/CView")
    );
    assert_eq!(
        default_save_dir_for_os(Path::new(r"C:\Users\alice"), "recording", true),
        PathBuf::from(r"C:\Users\alice")
            .join("Videos")
            .join("CView")
    );
    assert_eq!(
        default_save_dir_for_os(home, "recording", false),
        home.join("Movies/CView")
    );
    assert_eq!(
        user_home_from_env(None, Some(std::ffi::OsStr::new(r"C:\Users\alice"))),
        Some(PathBuf::from(r"C:\Users\alice")),
        "Windows 처럼 HOME 이 없어도 USERPROFILE 로 사용자 폴더를 찾는다"
    );
    assert_eq!(
        shellexpand_home(
            r"%USERPROFILE%\Pictures\Shots",
            Path::new(r"C:\Users\alice")
        ),
        Path::new(r"C:\Users\alice")
            .join(r"Pictures\Shots")
            .to_string_lossy()
    );
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    std::fs::write(dir.join("a.txt"), "x").unwrap();
    assert_eq!(
        create_unique_file(dir, "a.txt").unwrap().0,
        dir.join("a (2).txt")
    );
    assert_eq!(
        create_unique_file(dir, "a.txt").unwrap().0,
        dir.join("a (3).txt")
    );
    assert_eq!(
        create_unique_file(dir, "b.txt").unwrap().0,
        dir.join("b.txt")
    );
    assert_eq!(
        create_unique_file(dir, "noext").unwrap().0,
        dir.join("noext")
    );
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "x");
    assert_eq!(
        PathBuf::from(shellexpand_home("~/Pics", home)),
        home.join("Pics")
    );
    // 설정 칸에 적은 그대로의 값들 — 공백, `~` 하나, 상대 경로도 사용자 폴더 기준 절대 경로.
    assert_eq!(resolve_user_dir("  ~/Pics ", home), home.join("Pics"));
    assert_eq!(resolve_user_dir("~", home), home.to_path_buf());
    assert_eq!(
        resolve_user_dir("Pictures/CView", home),
        home.join("Pictures/CView")
    );
    let abs = std::env::temp_dir().join("shots");
    assert_eq!(resolve_user_dir(&abs.to_string_lossy(), home), abs);
}

#[test]
fn userprofile_prefix_is_case_insensitive() {
    let home = Path::new("/home/u");
    for raw in [
        "%USERPROFILE%/Pictures",
        "%userprofile%/Pictures",
        "%UserProfile%\\Pictures",
    ] {
        assert_eq!(
            PathBuf::from(shellexpand_home(raw, home)),
            home.join("Pictures"),
            "{raw}"
        );
    }
    // 접두어가 아닌 이름은 그대로
    assert_eq!(
        shellexpand_home("%USERPROFILEX%/a", home),
        "%USERPROFILEX%/a"
    );
}

#[test]
fn explorer_args_quote_the_path_with_spaces_and_commas() {
    let p = Path::new("C:\\Users\\u\\Movies\\채널_방송 제목, 2부_1.mp4");
    assert_eq!(
        explorer_select_arg(p),
        "/select,\"C:\\Users\\u\\Movies\\채널_방송 제목, 2부_1.mp4\""
    );
    assert_eq!(explorer_quoted(Path::new("C:\\a,b.mp4")), "\"C:\\a,b.mp4\"");
}

#[test]
fn exhausted_names_fail_without_touching_existing_files() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    std::fs::write(dir.join("a.txt"), "원본").unwrap();
    for n in 2..UNIQUE_NAME_LIMIT {
        std::fs::write(dir.join(format!("a ({n}).txt")), format!("{n}")).unwrap();
    }
    let err = create_unique_file(dir, "a.txt").unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "원본");
    assert_eq!(
        std::fs::read_to_string(dir.join("a (999).txt")).unwrap(),
        "999"
    );
    assert_eq!(std::fs::read_dir(dir).unwrap().count(), 999);
}

#[test]
fn concurrent_saves_get_distinct_new_files() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.txt"), "원본").unwrap();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(16));
    let handles: Vec<_> = (0..16)
        .map(|i| {
            let dir = dir.path().to_path_buf();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                let (path, mut file) = create_unique_file(&dir, "a.txt").unwrap();
                std::io::Write::write_all(&mut file, format!("{i}").as_bytes()).unwrap();
                (path, i)
            })
        })
        .collect();
    let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let paths: std::collections::HashSet<_> = results.iter().map(|(p, _)| p.clone()).collect();
    assert_eq!(paths.len(), 16);
    assert!(!paths.contains(&dir.path().join("a.txt")));
    for (path, i) in &results {
        assert_eq!(std::fs::read_to_string(path).unwrap(), format!("{i}"));
    }
    assert_eq!(
        std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
        "원본"
    );
}

/// 요청하면 안 되는 경우에 넘기는 재생 정보 요청.
async fn must_not_fetch() -> Result<url::Url, cview_core::error::ApiError> {
    panic!("보내면 안 되는 인증 요청을 보냈다")
}

/// 19세 클립 상세 — `adult`·`userAdultStatus` 만 바꿔 본다.
fn adult_clip(adult: bool, status: Option<&str>) -> cview_core::models::clip::ClipDetail {
    let mut d = cview_core::models::clip::ClipDetail::new("u", "t");
    d.adult = adult;
    d.video_id = Some("VID".into());
    d.user_adult_status = status.map(str::to_string);
    d
}

/// 로그인 + 성인 인증 계정 → 인증된 요청으로 받은 주소를 바로 튼다.
#[tokio::test]
async fn adult_clip_logged_in_adult_autoplays() {
    use super::video::{AdultClipAccess, AdultClipOutcome, adult_clip_access, resolve_adult_clip};
    use cview_core::error::ApiError;
    let d = adult_clip(true, Some("ADULT"));
    let access = adult_clip_access(&d, true);
    assert_eq!(access, AdultClipAccess::Fetch);
    let url = url::Url::parse("https://cdn.example.com/clip/master.m3u8").unwrap();
    let asked = std::sync::atomic::AtomicUsize::new(0);
    let got = resolve_adult_clip(access, || {
        asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let url = url.clone();
        async move { Ok::<_, ApiError>(url) }
    })
    .await;
    assert_eq!(got, AdultClipOutcome::Stream(url));
    assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 1);
    // 서버가 상태를 주지 않아도(로그인 쿠키로 받은 상세) 시도한다.
    assert_eq!(
        adult_clip_access(&adult_clip(true, None), true),
        AdultClipAccess::Fetch
    );
    // 19세 클립이 아니면 지금처럼 임베드 — 요청하지 않는다.
    let plain = adult_clip(false, None);
    assert_eq!(adult_clip_access(&plain, false), AdultClipAccess::NotAdult);
    let got = resolve_adult_clip(adult_clip_access(&plain, true), must_not_fetch).await;
    assert_eq!(got, AdultClipOutcome::Embed);
}

/// 비로그인 → 요청하지 않고 로그인 안내. 성인 인증이 안 된 계정도 안내만.
#[tokio::test]
async fn adult_clip_logged_out_shows_notice() {
    use super::video::{
        ADULT_NEEDS_LOGIN, ADULT_NEEDS_VERIFY, AdultClipAccess, AdultClipOutcome,
        adult_clip_access, resolve_adult_clip,
    };
    let never = must_not_fetch;
    let access = adult_clip_access(&adult_clip(true, Some("NOT_LOGIN_USER")), false);
    assert_eq!(access, AdultClipAccess::NeedsLogin);
    assert_eq!(
        resolve_adult_clip(access, never).await,
        AdultClipOutcome::Notice(ADULT_NEEDS_LOGIN, "login")
    );
    for status in ["NOT_ADULT", "NOT_REAL_NAME_AUTH"] {
        let access = adult_clip_access(&adult_clip(true, Some(status)), true);
        assert_eq!(access, AdultClipAccess::NeedsAdultAuth, "{status}");
        assert_eq!(
            resolve_adult_clip(access, never).await,
            AdultClipOutcome::Notice(ADULT_NEEDS_VERIFY, "external")
        );
    }
}

/// 인증 실패(만료된 쿠키 401·403, 서버가 로그인 안 한 사용자로 봄) → 다시 로그인 안내. 다른 실패는 다시 시도 안내.
#[tokio::test]
async fn adult_clip_auth_failure_shows_notice() {
    use super::video::{
        ADULT_FETCH_FAILED, ADULT_SESSION_EXPIRED, AdultClipAccess, AdultClipOutcome,
        adult_clip_access, resolve_adult_clip,
    };
    use cview_core::error::ApiError;
    let expired = AdultClipOutcome::Notice(ADULT_SESSION_EXPIRED, "login");
    for err in [
        ApiError::HttpError { status_code: 401 },
        ApiError::HttpError { status_code: 403 },
        ApiError::Unauthorized,
    ] {
        let got = resolve_adult_clip(
            AdultClipAccess::Fetch,
            || async move { Err::<url::Url, _>(err) },
        )
        .await;
        assert_eq!(got, expired);
    }
    // 앱은 로그인 상태인데 서버가 로그인 안 한 사용자로 본다 — 쿠키 만료. 요청하지 않고 안내.
    let access = adult_clip_access(&adult_clip(true, Some("NOT_LOGIN_USER")), true);
    assert_eq!(access, AdultClipAccess::SessionExpired);
    let got = resolve_adult_clip(access, must_not_fetch).await;
    assert_eq!(got, expired);
    // 네트워크·서버 오류는 다시 시도 안내.
    let got = resolve_adult_clip(AdultClipAccess::Fetch, || async {
        Err::<url::Url, _>(ApiError::HttpError { status_code: 503 })
    })
    .await;
    assert_eq!(got, AdultClipOutcome::Notice(ADULT_FETCH_FAILED, "retry"));
}
