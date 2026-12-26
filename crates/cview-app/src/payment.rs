//! 결제 창 — 구독·구독 선물·치즈 충전의 네이버페이 화면을 앱 안 창으로 연다.
//!
//! 치지직 웹은 `window.open(결제주소, …, 'width=770,height=790')` 으로 결제 창을 띄우고, 결제가 끝나면 그 창이
//! `opener.postMessage({ paymentStatus: 'COMPLETE' })` 를 보낸다(웹 `registerPaymentListener`). 앱 창에는 opener 가 없어
//! 시작 스크립트가 가짜 opener 를 두고, 완료 메시지·`window.close()` 를 `cview-payment://…` 이동으로 바꿔 Rust 가 받는다.
//!
//! - 로그인 창과 같은 기본 웹뷰 저장소를 써서 네이버 로그인 쿠키가 그대로 실린다.
//! - 원격 페이지라 IPC 권한을 주지 않는다(capabilities 의 창 목록에 없다).
//! - 창이 닫히면 `commerce://payment-finished` 를 모든 창에 보낸다 — 화면이 잔액·구독 상태를 다시 읽는다.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use cview_networking::headers::CHROME_USER_AGENT;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use url::Url;

/// 결제 창 라벨.
pub const PAYMENT_WINDOW: &str = "payment";
/// 결제 창이 닫혔을 때 — `{ kind, channelId, completed }`.
pub const PAYMENT_FINISHED_EVENT: &str = "commerce://payment-finished";
/// 시작 스크립트가 쓰는 신호 주소의 scheme.
const SIGNAL_SCHEME: &str = "cview-payment";

/// 결제 종류.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaymentKind {
    Subscription,
    Gift,
    CheeseCharge,
}

impl PaymentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PaymentKind::Subscription => "subscription",
            PaymentKind::Gift => "gift",
            PaymentKind::CheeseCharge => "cheese",
        }
    }

    fn title(self) -> &'static str {
        match self {
            PaymentKind::Subscription => "치지직 구독 결제",
            PaymentKind::Gift => "치지직 구독 선물 결제",
            PaymentKind::CheeseCharge => "치즈 충전",
        }
    }
}

/// 가짜 opener — 결제 완료 메시지와 창 닫기를 신호 주소로 바꾼다. 맨 위 창에서만. 완료는 네이버 페이지에서만 받는다(카드사 등
/// 다른 사이트가 결제가 끝난 것처럼 알리지 못하게 — 신호 주소로 직접 가는 것은 Rust 가 [`is_naver_page`] 로 막는다).
const OPENER_SHIM: &str = r#"(function () {
  try {
    if (window.top !== window) return;
    var signal = function (what) { try { window.location.href = 'cview-payment://' + what; } catch (e) {} };
    var naver = location.protocol === 'https:' && /(^|\.)naver\.com$/i.test(location.hostname);
    var shim = {
      closed: false,
      focus: function () {},
      location: {},
      postMessage: function (data) {
        try { if (naver && data && data.paymentStatus === 'COMPLETE') signal('complete'); } catch (e) {}
      }
    };
    if (!window.opener) {
      try { Object.defineProperty(window, 'opener', { configurable: true, get: function () { return shim; } }); } catch (e) {}
    }
    window.close = function () { signal('close'); };
  } catch (e) {}
})();"#;

/// 신호 주소 해석 — `Some(true)` 결제 완료, `Some(false)` 창 닫기, `None` 신호 아님. 순수 함수.
pub fn parse_signal(url: &Url) -> Option<bool> {
    if url.scheme() != SIGNAL_SCHEME {
        return None;
    }
    Some(url.host_str() == Some("complete"))
}

/// 결제 완료를 알릴 수 있는 페이지인가 — https 네이버만. 순수 함수.
fn is_naver_page(url: &Url) -> bool {
    url.scheme() == "https"
        && url
            .host_str()
            .is_some_and(|host| crate::nav_guard::in_domain(host, "naver.com"))
}

/// 결제 창 안에서 열어도 되는 주소인가 — https 만, 이 기기를 가리키는 이름(`*.localhost`)은 빼고. 순수 함수.
pub fn allowed_in_payment_window(url: &Url) -> bool {
    crate::nav_guard::external_page_allowed(url)
}

/// 결제 시작은 한 번에 하나 — 구독·선물·충전이 함께 쓴다.
static STARTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 결제 시작 자리. 들고 있는 동안 다른 결제를 시작하지 못한다.
pub type PaymentStart = tokio::sync::MutexGuard<'static, ()>;

fn reserve_start() -> Result<PaymentStart, String> {
    STARTING
        .try_lock()
        .map_err(|_| "다른 결제를 시작하는 중입니다 — 잠시 뒤 다시 해 주세요".into())
}

/// 결제 시작 요청을 보내기 전에 부른다 — 다른 결제가 시작되는 중이거나 결제 창이 열려 있으면 오류(열린 창은 앞으로).
/// 예전엔 창을 띄울 때만 확인해, 두 결제를 함께 시작하면 주문은 둘 다 만들어지고 하나는 창 없이 버려졌다.
pub fn begin_payment<R: Runtime>(app: &AppHandle<R>) -> Result<PaymentStart, String> {
    if crate::is_public_edition() {
        return Err("외부 배포판에서는 결제 기능을 지원하지 않습니다".into());
    }
    let start = reserve_start()?;
    refuse_if_open(app)?;
    Ok(start)
}

fn refuse_if_open<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(PAYMENT_WINDOW) {
        let _ = existing.set_focus();
        return Err("이미 열린 결제 창이 있습니다 — 그 창을 먼저 마치거나 닫아 주세요".into());
    }
    Ok(())
}

/// 결제 창을 연다. 이미 열려 있으면 앞으로 가져오고 오류를 돌려준다(결제 두 개가 겹치지 않게).
pub fn open_payment_window<R: Runtime>(
    app: &AppHandle<R>,
    url: Url,
    kind: PaymentKind,
    channel_id: Option<String>,
) -> Result<(), String> {
    if crate::is_public_edition() {
        return Err("외부 배포판에서는 결제 기능을 지원하지 않습니다".into());
    }
    refuse_if_open(app)?;
    let completed = Arc::new(AtomicBool::new(false));
    let nav_completed = completed.clone();
    let nav_app = app.clone();
    // 지금 떠 있는 페이지가 네이버인가 — 이동 콜백은 어느 페이지가 불렀는지 알려 주지 않아 페이지가 바뀔 때 적어 둔다.
    let on_naver = Arc::new(AtomicBool::new(is_naver_page(&url)));
    let page_naver = on_naver.clone();
    let window = WebviewWindowBuilder::new(app, PAYMENT_WINDOW, WebviewUrl::External(url))
        .title(kind.title())
        .inner_size(770.0, 790.0)
        .min_inner_size(420.0, 560.0)
        .user_agent(CHROME_USER_AGENT)
        .initialization_script(OPENER_SHIM)
        .on_navigation(move |url| {
            if let Some(done) = parse_signal(url) {
                if done && !on_naver.load(Ordering::SeqCst) {
                    tracing::warn!("네이버가 아닌 페이지의 결제 완료 신호를 무시했습니다");
                    return false;
                }
                if done {
                    nav_completed.store(true, Ordering::SeqCst);
                }
                let app = nav_app.clone();
                // 이동 콜백 안에서 바로 닫지 않는다 — 이벤트 루프로 넘긴다.
                tauri::async_runtime::spawn(async move {
                    if let Some(w) = app.get_webview_window(PAYMENT_WINDOW) {
                        let _ = w.close();
                    }
                });
                return false;
            }
            allowed_in_payment_window(url)
        })
        .on_page_load(move |_, payload| {
            page_naver.store(is_naver_page(payload.url()), Ordering::SeqCst);
        })
        // 카드사 인증 같은 하위 팝업 — 결제 창과 같은 규칙의 https 만 기본 방식(opener 유지)으로 연다.
        .on_new_window(|url, _features| {
            if url.scheme() == "https" && allowed_in_payment_window(&url) {
                NewWindowResponse::Allow
            } else {
                NewWindowResponse::Deny
            }
        })
        .build()
        .map_err(|e| format!("결제 창을 열지 못했습니다: {e}"))?;
    #[cfg(windows)]
    let _ = window.hide_menu();

    let app = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = app.emit(
                PAYMENT_FINISHED_EVENT,
                serde_json::json!({
                    "kind": kind.as_str(),
                    "channelId": channel_id,
                    "completed": completed.load(Ordering::SeqCst),
                }),
            );
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signals() {
        assert_eq!(
            parse_signal(&Url::parse("cview-payment://complete").unwrap()),
            Some(true)
        );
        assert_eq!(
            parse_signal(&Url::parse("cview-payment://close").unwrap()),
            Some(false)
        );
        assert_eq!(
            parse_signal(&Url::parse("https://pay.naver.com/").unwrap()),
            None
        );
    }

    #[test]
    fn payments_start_one_at_a_time() {
        let first = reserve_start().unwrap();
        assert!(reserve_start().is_err());
        drop(first);
        assert!(reserve_start().is_ok());
    }

    #[test]
    fn only_https_pages() {
        assert!(allowed_in_payment_window(
            &Url::parse("https://pay.naver.com/a").unwrap()
        ));
        assert!(!allowed_in_payment_window(
            &Url::parse("http://pay.naver.com/a").unwrap()
        ));
        assert!(!allowed_in_payment_window(
            &Url::parse("file:///etc/passwd").unwrap()
        ));
        for host in ["cvimg", "ipc", "tauri"] {
            let url = Url::parse(&format!("https://{host}.localhost/x")).unwrap();
            assert!(!allowed_in_payment_window(&url), "{url}");
        }
    }

    #[test]
    fn only_naver_pages_report_completion() {
        let naver = |s: &str| is_naver_page(&Url::parse(s).unwrap());
        assert!(naver("https://pay.naver.com/done"));
        assert!(naver("https://naver.com/"));
        for url in [
            "http://pay.naver.com/done",
            "https://card.example/done",
            "https://evilnaver.com/",
            "https://naver.com.evil.example/",
            "about:blank",
        ] {
            assert!(!naver(url), "{url}");
        }
        assert!(OPENER_SHIM.contains("if (naver && data"));
    }

    #[test]
    fn shim_mentions_the_signal_scheme() {
        assert!(OPENER_SHIM.contains(&format!("{SIGNAL_SCHEME}://")));
        assert!(OPENER_SHIM.contains("paymentStatus === 'COMPLETE'"));
    }
}
