//! 창이 다른 페이지로 옮겨 가는 것을 막는다 — 앱 화면이 있던 창에 남의 사이트가 뜨지 않게.
//!
//! 앱 창에는 주소 표시줄이 없어, 창이 통째로 바깥 사이트로 바뀌면 사용자는 그것이 앱 화면이 아닌 줄 알 길이 없다(로그인 화면을
//! 흉내 내기 좋다). 스트리머가 쓴 링크의 기본 우클릭 메뉴 '링크 열기'나 끼워 넣어진 HTML 하나로도 그렇게 될 수 있었다. 바깥 링크는
//! 늘 기본 브라우저로 연다([`crate::commands::content::open_external`]).
//!
//! - 앱 창(메인·보조·메뉴 막대): 앱 화면과 빈 문서, 그리고 네이버 계열만. 네이버를 여는 까닭은 치지직 클립 임베드(iframe)다 —
//!   macOS 의 웹뷰는 iframe 이 옮겨 갈 때도 같은 판정을 부르고, 그것이 창 전체인지 iframe 인지는 알려 주지 않는다.
//! - 로그인·결제 창: 본인 확인·카드사처럼 여러 사이트를 오가므로 바깥 이동은 막지 않는다(결제 창은 제 규칙이 따로 있다).
//! - 모든 창: 앱 안쪽 스킴(`cvimg:`·`ipc:`)이 창의 문서가 되는 것은 막는다. Tauri 는 등록된 스킴의 문서를 앱 화면과 같은 '로컬'로
//!   보아 앱 명령을 모두 부르게 해 준다 — 이미지 캐시가 내준 문서(SVG)가 창에 뜨면 안 된다.

use tauri::Runtime;
use tauri::plugin::{Builder, TauriPlugin};
use url::Url;

/// 바깥 사이트를 오가는 창 — 앱 화면이 아니다.
pub(crate) const EXTERNAL_WINDOWS: &[&str] = &[
    crate::login::LOGIN_WINDOW,
    #[cfg(feature = "commerce")]
    crate::payment::PAYMENT_WINDOW,
];

/// 네이버 계열 — 클립 임베드와 그 안의 프레임.
const EMBED_DOMAINS: [&str; 3] = ["naver.com", "naver.net", "pstatic.net"];

pub(crate) fn in_domain(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|head| head.ends_with('.'))
}

/// 로그인·결제 창이 열어도 되는 바깥 페이지인가 — https 와 빈 문서만. 이 기기를 가리키는 이름(`localhost`·`*.localhost` — Windows 의
/// 앱 화면·IPC·이미지 주소)은 https 라도 열지 않는다. 순수 함수.
pub(crate) fn external_page_allowed(url: &Url) -> bool {
    match url.scheme() {
        "about" => true,
        "https" => url.host_str().is_some_and(|host| {
            let host = host.trim_end_matches('.');
            !host.is_empty() && !in_domain(host, "localhost")
        }),
        _ => false,
    }
}

/// 앱 안쪽 스킴의 주소인가 — Windows 는 `http://<스킴>.localhost` 꼴이다.
fn is_internal_resource(url: &Url) -> bool {
    matches!(url.scheme(), "cvimg" | "ipc")
        || matches!(url.host_str(), Some("cvimg.localhost" | "ipc.localhost"))
}

/// 앱 화면(`app-ui`)의 주소인가. `dev` 면 `cargo tauri dev` 가 띄운 로컬 서버도.
fn is_app_page(url: &Url, dev: bool) -> bool {
    match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        ("http", Some("localhost" | "127.0.0.1")) => dev,
        _ => false,
    }
}

/// `label` 창이 `url` 로 옮겨 가도 되는가. 순수 함수.
pub fn allows(label: &str, url: &Url, dev: bool) -> bool {
    if is_internal_resource(url) {
        return false;
    }
    if EXTERNAL_WINDOWS.contains(&label) {
        // 창마다의 규칙(https 만 등)은 그 창이 따로 본다 — 여기서는 앱 화면이 뜨는 것만 막는다.
        return !is_app_page(url, false);
    }
    if is_app_page(url, dev) || url.scheme() == "about" {
        return true;
    }
    url.scheme() == "https"
        && url
            .host_str()
            .is_some_and(|host| EMBED_DOMAINS.iter().any(|d| in_domain(host, d)))
}

/// 모든 창에 거는 플러그인.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("nav-guard")
        .on_navigation(|webview, url| {
            let ok = allows(webview.label(), url, cfg!(debug_assertions));
            if !ok {
                // 주소의 경로·질의에는 개인 값이 있을 수 있어 스킴과 호스트만 남긴다
                tracing::warn!(
                    window = webview.label(),
                    scheme = url.scheme(),
                    host = url.host_str().unwrap_or(""),
                    "창 이동을 막았습니다"
                );
            }
            ok
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(label: &str, url: &str) -> bool {
        allows(label, &Url::parse(url).unwrap(), false)
    }

    #[test]
    fn app_windows_stay_on_the_app() {
        for label in ["main", "player-1", "chat", "stats", "menubar"] {
            for url in [
                "tauri://localhost/index.html",
                "tauri://localhost/player/player.html",
                "http://tauri.localhost/index.html?w=chat",
                "about:blank",
                "about:srcdoc",
                "https://chzzk.naver.com/embed/clip/abc?autoplay=1",
                "https://ssl.pstatic.net/x",
            ] {
                assert!(ok(label, url), "{label} {url}");
            }
            for url in [
                "https://evil.example/login",
                "http://chzzk.naver.com/",
                "https://naver.com.evil.example/",
                "https://evilnaver.com/",
                "http://localhost:1430/",
                "file:///etc/hosts",
                "data:text/html,x",
                "https://localhost/",
            ] {
                assert!(!ok(label, url), "{label} {url}");
            }
        }
        assert!(allows(
            "main",
            &Url::parse("http://127.0.0.1:1430/").unwrap(),
            true
        ));
    }

    #[test]
    fn external_pages_are_https_and_never_this_device() {
        let ok = |url: &str| external_page_allowed(&Url::parse(url).unwrap());
        assert!(ok("https://nid.naver.com/nidlogin.login"));
        assert!(ok("https://card.example/auth"));
        assert!(ok("about:blank"));
        for url in [
            "http://nid.naver.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,x",
            "blob:https://nid.naver.com/x",
            "ms-settings:x",
            "tauri://localhost/index.html",
            "https://tauri.localhost/index.html",
            "https://ipc.localhost/x",
            "https://cvimg.localhost/x",
            "https://tauri.localhost./index.html",
            "https://localhost/",
        ] {
            assert!(!ok(url), "{url}");
        }
        for label in EXTERNAL_WINDOWS {
            for url in ["tauri://localhost/index.html", "https://tauri.localhost/"] {
                assert!(
                    !allows(label, &Url::parse(url).unwrap(), true),
                    "{label} {url}"
                );
            }
        }
    }

    #[test]
    fn login_and_payment_windows_browse_but_never_open_internal_documents() {
        for label in EXTERNAL_WINDOWS {
            assert!(ok(label, "https://nid.naver.com/nidlogin.login"));
            assert!(ok(label, "https://card.example/auth"));
        }
        // 결제 창이 없는 외부 배포판에서는 그 라벨도 앱 창과 같은 규칙이다.
        assert_eq!(
            ok("payment", "https://card.example/auth"),
            cfg!(feature = "commerce")
        );
        for label in ["main", "login", "payment", "chat"] {
            for url in [
                "cvimg://localhost/static%2Fhttps%3A%2F%2Fx.pstatic.net%2Fa.svg",
                "http://cvimg.localhost/static%2Fhttps%3A%2F%2Fx.pstatic.net%2Fa.svg",
                "ipc://localhost/x",
                "http://ipc.localhost/x",
            ] {
                assert!(!ok(label, url), "{label} {url}");
            }
        }
    }
}
