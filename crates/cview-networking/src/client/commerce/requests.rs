//! 유료 요청 — 결제 창 주소 검사, `ChzzkApiClient` 의 후원·구독·충전 요청, 응답 해석.

use cview_core::error::ApiError;
use cview_core::protocols::{HttpCookie, HttpMethod, QueryItem};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::Duration;
use url::Url;

use super::{
    ChatDonation, ChatDonationSetting, CheeseBalance, CommerceError, DonationVideoInfo,
    MissionDonation, MissionDonationSetting, MissionPage, MissionParticipation, PaidTermsAgreement,
    SubscriptionStatus, SubscriptionTiers, VideoDonation, VideoDonationSetting, rejection_message,
};
use crate::client::{
    AuthContext, ChzzkApiClient, MAX_API_BODY, build_url, path_segment, transport_to_api_error,
};
use crate::headers;

/// 웹과 같은 유료 요청 시간 상한(`ps = 35e3`).
const COMMERCE_TIMEOUT: Duration = Duration::from_secs(35);

/// 서버가 돌려준 결제 창 주소가 네이버 결제 화면인가 — 아니면 열지 않는다. 순수 함수.
pub fn checked_payment_url(raw: &str) -> Result<Url, CommerceError> {
    let invalid = || {
        CommerceError::Api(ApiError::MalformedResponse(
            "결제 주소가 올바르지 않습니다".into(),
        ))
    };
    let url = Url::parse(raw.trim()).map_err(|_| invalid())?;
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let naver = host == "naver.com" || host.ends_with(".naver.com");
    // 주소에 섞은 계정(`user:pw@`)이나 다른 포트로 결제 화면인 척하는 주소도 열지 않는다(443 은 파서가 지운다).
    let plain = url.username().is_empty() && url.password().is_none() && url.port().is_none();
    if url.scheme() != "https" || !naver || !plain {
        return Err(invalid());
    }
    Ok(url)
}

/// 후원·선물을 시작한 로그인 — 금액·대상 확인부터 돈이 나가는 요청까지 같은 계정으로만 보낸다.
#[derive(Debug, Clone, Copy)]
pub struct CommerceAccount(AuthContext);

/// 후원 도중 로그인이 바뀐 것을 알린다 — 응답을 받은 뒤 바뀌었으면 이미 나갔을 수 있어, 다시 보내기 전에 내역을 보게 한다. 순수 함수.
fn donation_stopped(e: CommerceError) -> CommerceError {
    match e {
        CommerceError::Api(ApiError::Cancelled) => CommerceError::Notice(
            "로그인이 바뀌어 후원을 멈췄습니다. 치지직에서 후원 내역을 확인한 뒤 다시 시도해 주세요.",
        ),
        e => e,
    }
}

/// 로그인이 바뀌어 멈춘 것은 그 까닭으로 알린다. 순수 함수.
fn gift_stopped(e: CommerceError) -> CommerceError {
    match e {
        CommerceError::Api(ApiError::Cancelled) => {
            CommerceError::Notice("로그인이 바뀌어 구독 선물을 멈췄습니다. 다시 확인해 주세요.")
        }
        e => e,
    }
}

/// 선물 결제 시작 요청이 실패했을 때의 안내 — 서버가 받았는지 알 수 없으면 결제 내역부터 보게 한다. 순수 함수.
fn gift_start_error(e: CommerceError) -> CommerceError {
    match e {
        CommerceError::Api(
            ApiError::NetworkError(_)
            | ApiError::InvalidResponse
            | ApiError::DecodingFailed(_)
            | ApiError::MalformedResponse(_)
            | ApiError::EmptyContent
            | ApiError::HttpError { .. },
        ) => CommerceError::Notice(
            "결제를 시작했는지 확인하지 못했습니다. 치지직에서 결제 내역을 확인한 뒤 다시 시도해 주세요.",
        ),
        e => gift_stopped(e),
    }
}

// MARK: - 요청

impl ChzzkApiClient {
    /// 치즈 잔액.
    pub async fn cheese_balance(&self) -> Result<CheeseBalance, CommerceError> {
        self.commerce_call(HttpMethod::Get, "/commercial/v1/coin/balance", vec![], None)
            .await
    }

    /// 유료 이용 약관에 동의했는가 — 동의 전에는 후원·결제가 거절된다.
    pub async fn paid_terms_agreement(&self) -> Result<PaidTermsAgreement, CommerceError> {
        self.commerce_call(
            HttpMethod::Get,
            "/commercial/v1/terms/common-paid/agree",
            vec![],
            None,
        )
        .await
    }

    /// 채널의 채팅 후원 설정(받는가·최소 금액). 설정이 없는 채널(`content: null`)은 받지 않는 것이다.
    pub async fn chat_donation_setting(
        &self,
        channel_id: &str,
    ) -> Result<ChatDonationSetting, CommerceError> {
        let setting: Option<ChatDonationSetting> = self
            .commerce_call(
                HttpMethod::Get,
                &format!(
                    "/service/v1/channels/{}/donations/chat-setting",
                    path_segment(channel_id)
                ),
                vec![],
                None,
            )
            .await?;
        Ok(setting.unwrap_or_default())
    }

    /// 채팅 치즈 후원을 보낸다. 다시 보내지 않는다(두 번 결제되지 않게). `account` 뒤로 로그인이 바뀌었으면 보내지 않는다.
    pub async fn donate_chat(
        &self,
        account: CommerceAccount,
        donation: &ChatDonation,
    ) -> Result<(), CommerceError> {
        self.commerce_post(account, "/commercial/v1/donate", donation.body())
            .await
    }

    /// 내 구독 상태.
    pub async fn subscription_status(
        &self,
        channel_id: &str,
    ) -> Result<SubscriptionStatus, CommerceError> {
        self.commerce_call(
            HttpMethod::Get,
            &format!(
                "/commercial/v1/subscribe/channels/{}",
                path_segment(channel_id)
            ),
            vec![],
            None,
        )
        .await
    }

    /// 구독 티어·기간별 가격.
    pub async fn subscription_tiers(
        &self,
        channel_id: &str,
    ) -> Result<SubscriptionTiers, CommerceError> {
        self.commerce_call(
            HttpMethod::Get,
            &format!(
                "/commercial/v1/channels/{}/subscription/tiers",
                path_segment(channel_id)
            ),
            vec![],
            None,
        )
        .await
    }

    pub async fn gift_products(&self, channel: &str) -> Result<super::GiftProducts, CommerceError> {
        self.commerce_call(
            HttpMethod::Get,
            &format!(
                "/commercial/v1/channels/{}/subscription/gift/tiers",
                path_segment(channel)
            ),
            vec![],
            None,
        )
        .await
    }

    pub async fn gift_candidates(
        &self,
        channel: &str,
        nickname: &str,
    ) -> Result<Vec<super::GiftRecipient>, CommerceError> {
        self.commerce_call(
            HttpMethod::Get,
            "/commercial/v1/subscription/gift/candidate/by-nickname",
            vec![
                QueryItem::new("channelId", channel),
                QueryItem::new("nickname", nickname),
            ],
            None,
        )
        .await
    }

    /// 지금 로그인 — 후원([`Self::donate_chat`] 등)·선물([`Self::gift_payment_url`])에 넘긴다. 가격·설정을 읽기 전에 잡는다.
    pub async fn commerce_account(&self) -> CommerceAccount {
        CommerceAccount(self.auth_context().await)
    }

    /// 받는 사람을 확인하고 선물 결제를 시작해 결제 창 주소를 받는다. 다시 보내지 않는다.
    /// `account` 를 받은 뒤 로그인이 바뀌었으면 보내지 않는다.
    pub async fn gift_payment_url(
        &self,
        account: CommerceAccount,
        order: &super::GiftOrder,
        live_id: Option<i64>,
    ) -> Result<Url, CommerceError> {
        if !order.recipients.is_empty() {
            let mut query = vec![QueryItem::new("channelId", &order.channel_id)];
            query.extend(
                order
                    .recipients
                    .iter()
                    .map(|r| QueryItem::new("candidateUserIdHashList", &r.user_id_hash)),
            );
            let valid: super::GiftValidity = self
                .commerce_call_as(
                    account.0,
                    HttpMethod::Get,
                    "/commercial/v1/subscription/gift/candidate/valid",
                    query,
                    None,
                )
                .await
                .map_err(gift_stopped)?;
            if !valid.invalid_candidate_list.is_empty() {
                return Err(CommerceError::Notice(
                    "선물할 수 없는 시청자가 있습니다. 대상을 다시 확인해 주세요.",
                ));
            }
        }
        let raw: String = self
            .commerce_call_as(
                account.0,
                HttpMethod::Post,
                "/commercial/v1/gift/subscription/purchase",
                vec![],
                Some(order.payload(live_id)),
            )
            .await
            .map_err(gift_start_error)?;
        checked_payment_url(&raw).map_err(gift_start_error)
    }

    /// 구독 결제를 시작하고 네이버페이 결제 창 주소를 받는다. 결제는 그 창에서 사용자가 마친다.
    pub async fn subscription_payment_url(
        &self,
        channel_id: &str,
        tier: i64,
        month: i64,
    ) -> Result<Url, CommerceError> {
        let raw: String = self
            .commerce_call(
                HttpMethod::Post,
                &format!(
                    "/commercial/v1/subscribe/channels/{}",
                    path_segment(channel_id)
                ),
                vec![
                    QueryItem::new("tier", format!("TIER_{tier}")),
                    QueryItem::new("month", month.to_string()),
                ],
                None,
            )
            .await?;
        checked_payment_url(&raw)
    }

    /// 치즈 충전을 시작하고 결제 창 주소를 받는다.
    pub async fn cheese_charge_payment_url(&self, quantity: i64) -> Result<Url, CommerceError> {
        let raw: String = self
            .commerce_call(
                HttpMethod::Post,
                "/commercial/v1/coin/purchase/reserv",
                vec![
                    QueryItem::new("quantity", quantity.to_string()),
                    QueryItem::new("coinPurchaseRequestType", "DIRECT"),
                ],
                None,
            )
            .await?;
        checked_payment_url(&raw)
    }

    /// 채널의 영상 후원 설정.
    pub async fn video_donation_setting(
        &self,
        channel_id: &str,
    ) -> Result<VideoDonationSetting, CommerceError> {
        self.commerce_call(
            HttpMethod::Get,
            &format!(
                "/service/v1/channels/{}/donations/video-setting",
                path_segment(channel_id)
            ),
            vec![],
            None,
        )
        .await
    }

    /// 영상 주소 → 길이·제목 등(서버가 유튜브·클립을 확인한다). 치즈는 나가지 않는다.
    pub async fn donation_video_info(
        &self,
        channel_id: &str,
        video_url: &str,
    ) -> Result<DonationVideoInfo, CommerceError> {
        self.commerce_call(
            HttpMethod::Get,
            "/service/v2/donation/videos",
            vec![
                QueryItem::new("videoURL", video_url.trim().to_string()),
                QueryItem::new("channelId", channel_id),
            ],
            None,
        )
        .await
    }

    /// 영상 후원을 보낸다. 다시 보내지 않는다(두 번 결제되지 않게). `account` 뒤로 로그인이 바뀌었으면 보내지 않는다.
    pub async fn donate_video(
        &self,
        account: CommerceAccount,
        donation: &VideoDonation,
    ) -> Result<(), CommerceError> {
        self.commerce_post(account, "/commercial/v1/donate", donation.body())
            .await
    }

    /// 채널의 미션 후원 설정.
    pub async fn mission_donation_setting(
        &self,
        channel_id: &str,
    ) -> Result<MissionDonationSetting, CommerceError> {
        self.commerce_call(
            HttpMethod::Get,
            &format!(
                "/service/v1/channels/{}/donations/mission-setting",
                path_segment(channel_id)
            ),
            vec![],
            None,
        )
        .await
    }

    /// 진행 중(수락·대기) 미션 목록 — 웹 채팅 미션 띠와 같은 첫 50개.
    pub async fn active_missions(&self, channel_id: &str) -> Result<MissionPage, CommerceError> {
        self.commerce_call(
            HttpMethod::Get,
            &format!(
                "/service/v1/channels/{}/donations/missions",
                path_segment(channel_id)
            ),
            vec![
                QueryItem::new("page", "0"),
                QueryItem::new("size", "50"),
                QueryItem::new("mine", "false"),
                QueryItem::new("filterStatus", "APPROVED"),
                QueryItem::new("filterStatus", "PENDING"),
            ],
            None,
        )
        .await
    }

    /// 미션을 제안한다(상금은 수락 전까지 보류). 다시 보내지 않는다. `account` 뒤로 로그인이 바뀌었으면 보내지 않는다.
    pub async fn donate_mission(
        &self,
        account: CommerceAccount,
        mission: &MissionDonation,
    ) -> Result<(), CommerceError> {
        self.commerce_post(account, "/commercial/v1/mission-donate", mission.body())
            .await
    }

    /// 진행 중 미션에 상금을 더한다. 다시 보내지 않는다. `account` 뒤로 로그인이 바뀌었으면 보내지 않는다.
    pub async fn join_mission(
        &self,
        account: CommerceAccount,
        join: &MissionParticipation,
    ) -> Result<(), CommerceError> {
        self.commerce_post(
            account,
            "/commercial/v1/mission-participation-donate",
            join.body(),
        )
        .await
    }

    /// 돈이 나가는 `POST` 한 번 — 응답 내용은 쓰지 않는다. 다시 보내지 않는다(두 번 결제되지 않게). `account` 의 로그인일 때만.
    async fn commerce_post(
        &self,
        account: CommerceAccount,
        path: &str,
        body: Value,
    ) -> Result<(), CommerceError> {
        let _: Value = self
            .commerce_call_as(account.0, HttpMethod::Post, path, vec![], Some(body))
            .await
            .map_err(donation_stopped)?;
        Ok(())
    }

    /// 유료 요청 한 번 — 로그인 쿠키 필수, 캐시·재시도 없음, 서버의 `code`·`message` 를 살린다.
    async fn commerce_call<T: DeserializeOwned>(
        &self,
        method: HttpMethod,
        path: &str,
        query: Vec<QueryItem>,
        body: Option<Value>,
    ) -> Result<T, CommerceError> {
        let context = self.auth_context().await;
        self.commerce_call_as(context, method, path, query, body)
            .await
    }

    /// [`Self::commerce_call`] 과 같되 `context` 의 로그인일 때만 — 그 뒤로 바뀌었으면 보내지 않고 `Cancelled`.
    async fn commerce_call_as<T: DeserializeOwned>(
        &self,
        context: AuthContext,
        method: HttpMethod,
        path: &str,
        query: Vec<QueryItem>,
        body: Option<Value>,
    ) -> Result<T, CommerceError> {
        // 유료 API 는 웹 로그인 쿠키(NID)로만 받는다 — OAuth 토큰만 있으면 보내지 않는다.
        let Some(cookies) = self.auth_cookies().await else {
            return Err(ApiError::Unauthorized.into());
        };
        let url = build_url(
            &self.inner.base_url,
            path,
            (!query.is_empty()).then_some(query.as_slice()),
        )?;
        let mut request = crate::transport::HttpRequest::new(method, url);
        request.set_header("Cookie", HttpCookie::header_value(&cookies).as_deref());
        request.set_header("Referer", Some(headers::CHZZK_REFERER));
        request.set_header("Origin", Some(headers::CHZZK_ORIGIN));
        request.set_header("Front-Client-Platform-Type", Some("PC"));
        request.set_header("Front-Client-Product-Type", Some("web"));
        request.set_header("Cache-Control", Some("no-cache"));
        if let Some(body) = body {
            request.set_header("Content-Type", Some("application/json"));
            request.body = Some(body.to_string().into_bytes());
        }
        request.timeout = Some(COMMERCE_TIMEOUT);
        request.max_body = Some(MAX_API_BODY);

        let response = self
            .send(request, Some(context))
            .await
            .map_err(transport_to_api_error)?;
        self.check_auth_context(context).await?;
        decode_commerce_response(response.status, &response.body, || {
            let _ = self.inner.session_expired.send(());
        })
    }
}

/// 응답 해석 — 상태 코드와 본문의 `code` 를 함께 본다. 순수 함수(세션 만료 알림만 콜백).
pub(crate) fn decode_commerce_response<T: DeserializeOwned>(
    status: u16,
    body: &[u8],
    on_unauthorized: impl FnOnce(),
) -> Result<T, CommerceError> {
    if status == 401 {
        on_unauthorized();
        return Err(ApiError::Unauthorized.into());
    }
    if status == 429 {
        return Err(ApiError::RateLimited { retry_after: 5.0 }.into());
    }
    let parsed: Option<Value> = serde_json::from_slice(body).ok();
    let code = parsed
        .as_ref()
        .and_then(|v| v.get("code"))
        .and_then(Value::as_i64);
    let message = parsed
        .as_ref()
        .and_then(|v| v.get("message"))
        .and_then(Value::as_str);
    let ok_status = (200..300).contains(&status);
    match (ok_status, code) {
        (true, Some(200)) => {
            // 본문을 복제하지 않고 빌려 읽는다(미션 목록 등 큰 `content` 를 통째로 복제하던 것을 없앤다).
            let content = parsed
                .as_ref()
                .and_then(|v| v.get("content"))
                .unwrap_or(&Value::Null);
            T::deserialize(content)
                .map_err(|e| CommerceError::Api(ApiError::DecodingFailed(e.to_string())))
        }
        (_, Some(code)) => Err(CommerceError::Rejected {
            status,
            code,
            message: rejection_message(code, message),
        }),
        (true, None) => Err(ApiError::MalformedResponse("응답에 code 가 없습니다".into()).into()),
        (false, None) => Err(ApiError::http(status as i64).into()),
    }
}
