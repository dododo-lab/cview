//! 비밀값을 `Debug` 로 찍을 때 값 대신 `<redacted>` 를 남기는 도우미.
//!
//! `derive(Debug)` 는 토큰·쿠키·client secret 을 그대로 찍어 `tracing` 의 `?값` 이나 패닉 메시지로 로그에 샜다.
//! 비밀 필드를 가진 타입은 수동 `Debug` 에서 이 도우미를 쓴다.

use std::fmt;

/// 값 자리에 `<redacted>` 를 찍는다.
pub struct Redacted;

impl fmt::Debug for Redacted {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

/// `Option` 비밀값 — 있으면 `Some(<redacted>)`, 없으면 `None`(있고 없음은 진단에 필요하다).
pub fn redact_opt<T>(value: &Option<T>) -> Option<Redacted> {
    value.as_ref().map(|_| Redacted)
}

#[cfg(test)]
mod tests {
    use crate::{
        CookieJar, LoginAction, OAuthClientCredentials, OAuthConfig, OAuthTokens, PkceChallenge,
        StoredCookie,
    };

    const SECRET: &str = "S3CRET-value-123";

    fn assert_hidden(debug: String) {
        assert!(!debug.contains(SECRET), "비밀값이 Debug 에 나왔다: {debug}");
        assert!(
            debug.contains("<redacted>"),
            "가린 자리 표시가 없다: {debug}"
        );
    }

    #[test]
    fn secret_types_hide_values_in_debug() {
        let cookie = StoredCookie::new("NID_AUT", SECRET, ".naver.com");
        let cookie_debug = format!("{cookie:?}");
        assert!(cookie_debug.contains("NID_AUT"), "이름은 진단에 남긴다");
        assert_hidden(cookie_debug);

        let jar = CookieJar::new();
        jar.set_cookie(cookie.clone());
        assert_hidden(format!("{jar:?}"));

        let config = OAuthConfig::new("public-id", SECRET, "http://localhost/cb", 1234);
        let config_debug = format!("{config:?}");
        assert!(config_debug.contains("public-id"));
        assert_hidden(config_debug);

        let tokens = OAuthTokens::new(SECRET, Some(SECRET.to_string()), 3600, "Bearer");
        let tokens_debug = format!("{tokens:?}");
        assert!(tokens_debug.contains("Some(<redacted>)"));
        assert_hidden(tokens_debug);
        let no_refresh = OAuthTokens::new(SECRET, None, 3600, "Bearer");
        assert!(format!("{no_refresh:?}").contains("refresh_token: None"));

        assert_hidden(format!(
            "{:?}",
            OAuthClientCredentials::new("public-id", SECRET)
        ));
        assert_hidden(format!("{:?}", PkceChallenge::new(SECRET)));

        let code = LoginAction::CodeReceived {
            code: SECRET.into(),
            state: Some(SECRET.into()),
        };
        assert_hidden(format!("{code:?}"));
        let ingest = LoginAction::IngestCookies {
            cookies: vec![cookie],
            next: Box::new(code),
        };
        assert_hidden(format!("{ingest:?}"));
        // 비밀이 아닌 변형은 그대로 보인다.
        assert_eq!(
            format!("{:?}", LoginAction::Error("x".into())),
            "Error(\"x\")"
        );
    }
}
