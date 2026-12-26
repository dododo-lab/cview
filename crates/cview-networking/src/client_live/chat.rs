//! 채팅 프로필 카드·채팅 접속 토큰 (game API).

use std::time::Duration;

use cview_core::error::ApiError;
use cview_core::models::chat::{ChatAccessToken, ChatProfileCard};
use cview_core::protocols::{HttpCookie, HttpMethod, QueryItem};

use crate::client::{ChzzkApiClient, build_url, transport_to_api_error};
use crate::constants::api_defaults;
use crate::headers;
use crate::response::ChzzkResponse;
use crate::transport::HttpRequest;

impl ChzzkApiClient {
    // MARK: - 채팅 프로필 카드

    /// 채팅 닉네임을 눌렀을 때의 프로필 카드(game API). 로그인 없이도 받는다.
    pub async fn chat_profile_card(
        &self,
        chat_channel_id: &str,
        user_id_hash: &str,
    ) -> Result<ChatProfileCard, ApiError> {
        // 두 값 모두 영숫자 해시 — 경로를 바꿀 수 있는 글자가 섞이면 보내지 않는다.
        let plain = |s: &str| {
            !s.is_empty()
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        };
        if !plain(chat_channel_id) || !plain(user_id_hash) {
            return Err(ApiError::http(404));
        }
        let path = format!("/v1/chats/{chat_channel_id}/users/{user_id_hash}/profile-card");
        let query = [QueryItem::new("chatType", "STREAMING")];
        let url = build_url(&self.inner.game_api_base_url, &path, Some(&query))?;
        let mut request = HttpRequest::new(HttpMethod::Get, url);
        request.timeout = Some(Duration::from_secs(10));
        request.set_header("User-Agent", Some(headers::CHROME_USER_AGENT));
        request.set_header("Origin", Some(headers::CHZZK_ORIGIN));
        request.set_header("Referer", Some(headers::CHZZK_REFERER));
        if let Some(cookies) = self.auth_cookies().await {
            request.set_header("Cookie", HttpCookie::header_value(&cookies).as_deref());
        }
        let response = self
            .send(request, None)
            .await
            .map_err(transport_to_api_error)?;
        if !(200..=299).contains(&response.status) {
            return Err(ApiError::http(response.status as i64));
        }
        let parsed: ChzzkResponse<ChatProfileCard> = serde_json::from_slice(&response.body)
            .map_err(|e| ApiError::DecodingFailed(e.to_string()))?;
        parsed.content.ok_or(ApiError::EmptyContent)
    }

    // MARK: - 채팅 토큰

    /// 채팅 접속 토큰 (game API). 쿠키가 있으면 SEND 권한, 없으면 READ 토큰.
    pub async fn chat_access_token(
        &self,
        chat_channel_id: &str,
    ) -> Result<ChatAccessToken, ApiError> {
        let query = [
            QueryItem::new("channelId", chat_channel_id),
            QueryItem::new("chatType", "STREAMING"),
        ];
        let url = build_url(
            &self.inner.game_api_base_url,
            "/v1/chats/access-token",
            Some(&query),
        )?;
        // 일반 요청(request_inner)과 같은 규칙으로 다시 묻는다 — 예전엔 한 번만 보내, 네트워크가 막 돌아온 순간의 시간 초과·5xx
        // 한 번에 채팅이 '연결 실패'로 끝났고(재연결 루프도 떼어졌다), 429 는 기다리지 않고 실패했으며, 낡은 로그인 쿠키의 401 은
        // 읽기 전용 토큰으로도 붙지 못했다. GET 이라 다시 보내도 안전하다.
        let cookies = self.auth_cookies().await;
        let mut with_cookies = cookies.is_some();
        let limit = self.lock_state().max_retries.max(1);
        let mut attempt: i64 = 0;
        let mut rate_limited = 0;
        let response = loop {
            let mut request = HttpRequest::new(HttpMethod::Get, url.clone());
            request.set_header("User-Agent", Some(headers::CHROME_USER_AGENT));
            request.set_header("Origin", Some(headers::CHZZK_ORIGIN));
            request.set_header("Referer", Some(headers::CHZZK_REFERER));
            if with_cookies && let Some(c) = cookies.as_ref() {
                request.set_header("Cookie", HttpCookie::header_value(c).as_deref());
            }
            // 39차(network N06): 429 재시도와 일반 재시도를 합친 전송 수가 설정한 시도 횟수를 넘지 않는다.
            let last = attempt + rate_limited >= limit - 1;
            match self.send_pausing_gate(request, None).await {
                Err(crate::transport::TransportError::TimedOut(_))
                | Err(crate::transport::TransportError::ConnectionLost(_))
                    if !last =>
                {
                    attempt += 1;
                    tokio::time::sleep(crate::client::backoff(attempt)).await;
                    continue;
                }
                Err(e) => return Err(transport_to_api_error(e)),
                Ok(r) if (200..=299).contains(&r.status) => break r,
                Ok(r) if r.status == 401 && with_cookies => {
                    // 쿠키를 빼고 한 번 더 — 보내기는 못 해도 채팅은 읽는다(세션 만료 판단은 다른 요청이 한다).
                    tracing::info!("Chat token 401 — 쿠키 없이 다시 받습니다");
                    with_cookies = false;
                }
                // 39차(network N04): 공용 게이트는 `send` 가 슬롯을 쥔 채 이미 멈췄다(마지막 429 도). 예전엔 마지막 429 에서
                // 게이트를 멈추지 않고 끝내 다른 요청이 곧바로 또 때렸다.
                Ok(r) if r.status == 429 => {
                    let wait = r
                        .header("Retry-After")
                        .and_then(|v| {
                            crate::client::request::parse_retry_after(v, chrono::Utc::now())
                        })
                        .unwrap_or(5.0);
                    if last {
                        return Err(ApiError::RateLimited {
                            retry_after: wait.clamp(0.0, api_defaults::MAX_RATE_LIMIT_REPORT_SECS),
                        });
                    }
                    rate_limited += 1;
                    let wait = wait.clamp(0.0, api_defaults::MAX_RATE_LIMIT_RETRY_SECS);
                    tokio::time::sleep(Duration::from_secs_f64(wait)).await;
                }
                // 39차(network N04): 5xx 의 Retry-After 도 따른다 — 예전엔 일반 백오프(0.5–1초)로 다시 때렸다.
                Ok(r) if (500..=599).contains(&r.status) && !last => {
                    attempt += 1;
                    let wait = crate::client::server_wait_secs(&r)
                        .map(Duration::from_secs_f64)
                        .unwrap_or_else(|| crate::client::backoff(attempt));
                    tokio::time::sleep(wait).await;
                }
                Ok(r) => {
                    tracing::error!("Chat token HTTP {}", r.status);
                    return Err(ApiError::http(r.status as i64));
                }
            }
        };
        let parsed: ChzzkResponse<ChatAccessToken> = serde_json::from_slice(&response.body)
            .map_err(|e| {
                tracing::error!("Chat token decode error: {e}");
                ApiError::DecodingFailed(e.to_string())
            })?;
        parsed.content.ok_or(ApiError::EmptyContent)
    }
}
