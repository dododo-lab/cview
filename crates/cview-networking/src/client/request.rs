//! 공개 요청 API와 요청 파이프라인 — 캐시·게이트·재시도·인증 검사·stale 허용.

use std::any::type_name;
use std::sync::Arc;
use std::time::Duration;

use cview_core::error::ApiError;
use cview_core::protocols::{CachePolicy, EndpointProtocol, HttpCookie, HttpMethod};

use super::{
    AgedResponse, AuthContext, BoxFuture, ChzzkApiClient, EndpointSnapshot, RequestOptions,
    RequestPurpose, ResponseBody, SharedGet, backoff, build_url, transport_to_api_error,
};
use crate::cache::{Lookup, unshare};
use crate::constants::api_defaults;
use crate::gate::RequestLane;
use crate::headers;
use crate::response::ChzzkResponse;
use crate::transport::{HttpRequest, TransportError};
use crate::validator;
use cview_core::utils::value_shapes;

/// API 응답 본문의 상한 — 실제로는 팔로잉 전체 목록도 몇 MB 를 넘지 않는다. 끝나지 않는 본문이 메모리를 채우지 않게.
pub(crate) const MAX_API_BODY: usize = 32 * 1024 * 1024;

/// 신호 진단이 모양을 적을 응답의 이름표 — 방송 상태 두 가지만. 순수 함수.
fn live_shape_label(path: &str) -> Option<&'static str> {
    match path.rsplit('/').next() {
        Some("live-status") => Some("live-status 응답"),
        Some("live-detail") => Some("live-detail 응답"),
        _ => None,
    }
}

/// 방송 상태 응답(`content`)의 필드 이름·값의 종류만 적는다. 값은 남지 않는다(`value_shapes`).
fn record_live_shape(path: &str, body: &[u8]) {
    let Some(label) = live_shape_label(path) else {
        return;
    };
    if let Ok(json) = serde_json::from_slice::<serde_json::Value>(body) {
        value_shapes::record(label, json.get("content"));
    }
}

impl ChzzkApiClient {
    /// 표준 응답(`ChzzkResponse<T>`)의 `content` 를 돌려준다.
    pub async fn request<T: ResponseBody>(
        &self,
        endpoint: &dyn EndpointProtocol,
    ) -> Result<T, ApiError> {
        self.request_bypass(endpoint, false).await
    }

    /// `bypass_cache`: 캐시 **읽기**만 건너뛴다(쓰기는 유지).
    pub async fn request_bypass<T: ResponseBody>(
        &self,
        endpoint: &dyn EndpointProtocol,
        bypass_cache: bool,
    ) -> Result<T, ApiError> {
        self.request_with_age(endpoint, bypass_cache, true)
            .await
            .map(|a| a.value)
    }

    /// `request` 와 같고, 값을 받은 시각과 stale 여부를 함께 돌려준다.
    pub async fn request_with_age<T: ResponseBody>(
        &self,
        endpoint: &dyn EndpointProtocol,
        bypass_cache: bool,
        store_in_cache: bool,
    ) -> Result<AgedResponse<T>, ApiError> {
        self.request_inner(
            EndpointSnapshot::of(endpoint),
            RequestOptions::new(bypass_cache, store_in_cache),
        )
        .await
    }

    /// [`Self::request`] 와 같되 값을 `Arc` 로 받는다 — 받은 값을 메모·공유 대기에 함께 넣는 호출자가 통째로 복제하지 않게.
    pub(crate) async fn request_shared<T: ResponseBody>(
        &self,
        endpoint: &dyn EndpointProtocol,
    ) -> Result<Arc<T>, ApiError> {
        self.request_inner_shared(
            EndpointSnapshot::of(endpoint),
            RequestOptions::new(false, true),
        )
        .await
        .map(|a| a.value)
    }

    pub(crate) async fn request_opts<T: ResponseBody>(
        &self,
        endpoint: &dyn EndpointProtocol,
        options: RequestOptions,
    ) -> Result<T, ApiError> {
        self.request_inner(EndpointSnapshot::of(endpoint), options)
            .await
            .map(|a| a.value)
    }

    /// 캐시 키용 쿼리 문자열 — 이름 순 정렬, `name=value` 를 `&` 로 잇는다.
    pub fn query_string(endpoint: &dyn EndpointProtocol) -> String {
        let mut items = endpoint.query_items().unwrap_or_default();
        items.sort_by(|a, b| a.name.cmp(&b.name));
        items
            .iter()
            .map(|i| format!("{}={}", i.name, i.value.as_deref().unwrap_or("")))
            .collect::<Vec<_>>()
            .join("&")
    }

    /// 캐시 키 — 로그인 세대·메서드·응답 타입·경로·쿼리. 타입을 넣어 같은 path 를 다른 T 로 부를 때의 오염을 막는다.
    pub(crate) fn response_cache_key<T>(
        endpoint: &dyn EndpointProtocol,
        context: AuthContext,
    ) -> String {
        format!(
            "{}:{}:{}:{}:{}?{}",
            context.local,
            context.provider,
            endpoint.method().as_str(),
            type_name::<T>(),
            endpoint.path(),
            Self::query_string(endpoint)
        )
    }

    /// stale 기한. 읽기(lookup)와 쓰기(set stale_for)가 같은 값을 쓴다.
    pub fn stale_window(endpoint: &dyn EndpointProtocol, ttl: f64) -> f64 {
        endpoint.stale_ttl().unwrap_or(ttl).max(ttl)
    }

    /// 오류 때 이전 값으로 대신해도 되는 오류인가 — 일시적인 전송·서버 쪽 오류만.
    pub fn allows_stale_on_error(error: &ApiError) -> bool {
        match error {
            ApiError::NetworkError(message) => message != "API fixture miss",
            ApiError::RateLimited { .. } => true,
            ApiError::HttpError { status_code } => (500..=599).contains(status_code),
            _ => false,
        }
    }

    /// 404 negative cache 와 폴백이 있는 선택적 엔드포인트(이모티콘)인가.
    pub(crate) fn is_expected_unsupported_response(
        error: &ApiError,
        endpoint: &dyn EndpointProtocol,
    ) -> bool {
        matches!(error, ApiError::HttpError { status_code: 404 })
            && matches!(
                endpoint.diagnostic_name(),
                "emoticonDeploy" | "userEmoticons" | "basicEmoticonPacks"
            )
    }

    pub(super) fn boxed_request<T: ResponseBody>(
        client: ChzzkApiClient,
        endpoint: Arc<EndpointSnapshot>,
        options: RequestOptions,
    ) -> BoxFuture<Result<AgedResponse<Arc<T>>, ApiError>> {
        Box::pin(async move { client.request_inner_shared::<T>(endpoint, options).await })
    }

    /// 요청 경로 본체 (Swift `requestWithAge`) — 호출자에게는 소유 값을 준다.
    pub(crate) async fn request_inner<T: ResponseBody>(
        &self,
        endpoint: Arc<EndpointSnapshot>,
        options: RequestOptions,
    ) -> Result<AgedResponse<T>, ApiError> {
        self.request_inner_shared::<T>(endpoint, options)
            .await
            .map(|a| AgedResponse {
                value: unshare(a.value),
                fetched_at: a.fetched_at,
                is_stale: a.is_stale,
            })
    }

    /// 요청 경로 본체 — 값을 `Arc` 로 돌려준다(33차). 캐시 적중·공유 GET 대기자·캐시 저장이 모두 같은 할당을 나눠 쓰고, 호출자에게
    /// 넘기는 마지막 한 번만 복제한다. 예전엔 받은 응답을 캐시에 넣으며 한 번, 공유 GET 대기자에게 넘기며 또 한 번 통째로 복제했다.
    pub(crate) async fn request_inner_shared<T: ResponseBody>(
        &self,
        endpoint: Arc<EndpointSnapshot>,
        options: RequestOptions,
    ) -> Result<AgedResponse<Arc<T>>, ApiError> {
        let context = self.auth_context().await;
        self.check_auth_context(context).await?;
        // 상태를 바꾸는 메서드(POST/DELETE)는 캐시 읽기/쓰기에서 제외한다 — follow/unfollow 는 path 가 같다.
        let is_cacheable_method = endpoint.method() == HttpMethod::Get;
        let cache_key = Self::response_cache_key::<T>(endpoint.as_ref(), context);
        let cache_ttl = match endpoint.cache_policy() {
            CachePolicy::ReturnCacheElseLoad { ttl } if is_cacheable_method => Some(ttl),
            _ => None,
        };

        if let Some(ttl) = cache_ttl {
            let stale_window = Self::stale_window(endpoint.as_ref(), ttl);
            if !options.bypass_cache {
                match self
                    .inner
                    .cache
                    .lookup_shared::<T>(&cache_key, ttl, stale_window, None)
                {
                    Lookup::Fresh { value, fetched_at } => {
                        if crate::observer::is_active() {
                            crate::observer::observe(&crate::observer::RequestRecord {
                                method: "GET",
                                path: endpoint.path(),
                                status: None,
                                error: None,
                                duration_ms: 0.0,
                                bytes: 0,
                                cache_hit: true,
                            });
                        }
                        self.check_auth_context(context).await?;
                        return Ok(AgedResponse {
                            value,
                            fetched_at,
                            is_stale: false,
                        });
                    }
                    Lookup::Stale { value, fetched_at } => {
                        self.check_auth_context(context).await?;
                        let ep = endpoint.clone();
                        self.schedule_stale_revalidation(
                            cache_key.clone(),
                            Box::new(move |client: ChzzkApiClient| {
                                Box::pin(async move {
                                    let options = RequestOptions {
                                        bypass_cache: true,
                                        store_in_cache: true,
                                        joined: false,
                                        purpose: RequestPurpose::Revalidate,
                                    };
                                    let _ = Self::boxed_request::<T>(client, ep, options).await;
                                }) as BoxFuture<()>
                            }),
                        );
                        return Ok(AgedResponse {
                            value,
                            fetched_at,
                            is_stale: true,
                        });
                    }
                    Lookup::Miss => {}
                }
            }
            if !options.joined {
                let shared = SharedGet {
                    key: cache_key,
                    context,
                    stale_window,
                    bypass_cache: options.bypass_cache,
                    store_in_cache: options.store_in_cache,
                    purpose: options.purpose,
                };
                return self.shared_get::<T>(endpoint, shared).await;
            }
        }

        // 보내기 전에 잡은 무효화 세대 — 받는 사이 팔로우 등으로 이 경로가 무효화되면 응답을 캐시에 넣지 않는다.
        let invalidation_generation = self.inner.cache.invalidation_generation(&cache_key);
        let url = build_url(
            &self.inner.base_url,
            &endpoint.path(),
            endpoint.query_items().as_deref(),
        )?;
        let mut request = HttpRequest::new(endpoint.method(), url);
        if endpoint.is_background() {
            request.lane = RequestLane::Background;
        }
        request.body = endpoint.body();
        request.max_body = Some(MAX_API_BODY);
        request.set_header("Referer", Some(headers::API_REFERER));
        request.set_header("Origin", Some(headers::CHZZK_ORIGIN));

        // 인증: 쿠키가 있으면 항상 첨부(soft auth). requiresAuth 인데 자격 증명이 없으면 실패.
        let mut used_soft_auth = false;
        if let Some(cookies) = self.auth_cookies().await {
            request.set_header("Cookie", HttpCookie::header_value(&cookies).as_deref());
            if !endpoint.requires_auth() {
                used_soft_auth = true;
            }
        } else if endpoint.requires_auth() {
            let token = match &self.inner.auth {
                Some(a) => a.access_token().await,
                None => None,
            };
            match token {
                Some(token) => {
                    request.set_header("Authorization", Some(&format!("Bearer {token}")))
                }
                None => {
                    tracing::error!("Auth: no credentials for {}", endpoint.path());
                    return Err(ApiError::Unauthorized);
                }
            }
        }

        // 재시도 예산: soft-auth 401 은 1회(예산 미소비), 429 는 전용 카운터, 나머지는 attempt.
        // 39차(network N06): 둘을 합친 전송 수도 설정한 시도 횟수를 넘지 않는다 — 예전엔 두 예산이 따로라 3회 설정에서
        // `429 → 429 → 503 → 503 → 503` 이면 5번(10회 설정이면 19번) 보냈다.
        let mut last_error: Option<ApiError> = None;
        let mut attempt: i64 = 0;
        let mut soft_auth_retried = false;
        let mut rate_limit_retries: i64 = 0;
        let attempt_limit = self.lock_state().max_retries;
        let can_retry = |attempt: i64, rate_limit_retries: i64| {
            attempt + rate_limit_retries < attempt_limit - 1
        };

        // POST(팔로우 등)는 같은 요청을 두 번 보내면 두 번 적용될 수 있어 시간 초과·5xx 에 다시 보내지 않는다.
        let retry_safe = !matches!(endpoint.method(), HttpMethod::Post);
        'retry: while attempt < attempt_limit {
            self.check_auth_context(context).await?;
            tracing::debug!(
                "Request: {} {} (attempt {})",
                endpoint.method(),
                endpoint.path(),
                attempt + 1
            );
            // 다시 보내지 않고 끝낼 오류(오프라인) — 아래 공통 처리가 백오프로 또 보내지 않게.
            let mut terminal = false;
            let error: ApiError = 'attempt: {
                let response = match self.send(request.clone(), Some(context)).await {
                    Ok(r) => r,
                    Err(TransportError::Cancelled) => return Err(ApiError::Cancelled),
                    Err(e @ TransportError::TimedOut(_))
                    | Err(e @ TransportError::ConnectionLost(_)) => {
                        tracing::warn!("Request transport failure: {} error={e}", endpoint.path());
                        // 마지막 오류 문구는 원래 종류를 따른다 — 예전엔 연결 끊김도 늘 "Request timed out" 으로 보고했다.
                        let error = transport_to_api_error(e);
                        last_error = Some(error.clone());
                        if retry_safe && can_retry(attempt, rate_limit_retries) {
                            tokio::time::sleep(backoff(attempt + 1)).await;
                            attempt += 1;
                            continue 'retry;
                        }
                        break 'attempt error;
                    }
                    Err(TransportError::NotConnected) => {
                        terminal = true;
                        break 'attempt ApiError::NetworkError("No internet connection".into());
                    }
                    Err(TransportError::Other(m)) => break 'attempt ApiError::NetworkError(m),
                };
                self.check_auth_context(context).await?;
                let status = response.status;
                tracing::debug!(
                    "Response: {} status={status} bytes={}",
                    endpoint.path(),
                    response.body.len()
                );
                match status {
                    200..=299 => {}
                    401 => {
                        // soft auth 의 만료 쿠키 401 → 세션 만료 알림 없이 쿠키 제거 후 1회 재시도.
                        if used_soft_auth && !soft_auth_retried {
                            tracing::info!(
                                "Soft auth 401 on {} — 쿠키 제거 후 재시도",
                                endpoint.path()
                            );
                            request.set_header("Cookie", None);
                            used_soft_auth = false;
                            soft_auth_retried = true;
                            continue 'retry;
                        }
                        let _ = self.inner.session_expired.send(());
                        break 'attempt ApiError::Unauthorized;
                    }
                    429 => {
                        let retry_after = response
                            .header("Retry-After")
                            .and_then(|v| parse_retry_after(v, chrono::Utc::now()))
                            .unwrap_or(5.0);
                        // 게이트는 `send` 가 슬롯을 쥔 채 이미 멈췄다(마지막 429 도) — 여기서는 이 요청만 기다린다.
                        let wait = super::server_wait_secs(&response).unwrap_or(0.0);
                        if can_retry(attempt, rate_limit_retries) {
                            rate_limit_retries += 1;
                            tracing::info!("Rate limited, retrying after {retry_after}s");
                            tokio::time::sleep(Duration::from_secs_f64(wait)).await;
                            continue 'retry;
                        }
                        break 'attempt ApiError::RateLimited {
                            retry_after: retry_after
                                .clamp(0.0, api_defaults::MAX_RATE_LIMIT_REPORT_SECS),
                        };
                    }
                    500..=599 => {
                        last_error = Some(ApiError::http(status as i64));
                        // 503 등에 Retry-After 가 있으면 429 처럼 그만큼(상한) 기다린다(다른 요청은 `send` 가 이미 멈췄다) —
                        // 예전엔 무시하고 0.5–1초 뒤 다시 때렸다.
                        let server_wait =
                            super::server_wait_secs(&response).map(Duration::from_secs_f64);
                        if retry_safe && can_retry(attempt, rate_limit_retries) {
                            let wait = server_wait.unwrap_or_else(|| backoff(attempt + 1));
                            tokio::time::sleep(wait).await;
                            attempt += 1;
                            continue 'retry;
                        }
                        break 'attempt ApiError::http(status as i64);
                    }
                    other => break 'attempt ApiError::http(other as i64),
                }

                // 신호 진단(사용자가 켰을 때만) — 방송 상태 응답의 모양을 적는다
                if value_shapes::armed() {
                    record_live_shape(&endpoint.path(), &response.body);
                }
                let decoded: ChzzkResponse<T> = match validator::validate_and_decode(&response.body)
                {
                    Ok(d) => d,
                    Err(e) => break 'attempt e,
                };
                let Some(content) = decoded.content else {
                    break 'attempt ApiError::EmptyContent;
                };

                self.check_auth_context(context).await?;
                // 쿠키를 빼고 다시 받은(soft-auth 401) 비로그인 응답은 로그인 사용자 키로 담지 않는다 — 담으면 팔로우
                // 여부 같은 로그인 정보가 빠진 답을 TTL·stale 창 내내 로그인 화면에 내줬다.
                let content = Arc::new(content);
                let fetched_at = match cache_ttl {
                    Some(ttl) if options.store_in_cache && !soft_auth_retried => {
                        match self.inner.cache.set_shared_if_generation(
                            &cache_key,
                            content.clone(),
                            response.body.len(),
                            Self::stale_window(endpoint.as_ref(), ttl),
                            invalidation_generation,
                        ) {
                            Some(at) => at,
                            None => {
                                tracing::debug!(
                                    "응답을 받는 사이 무효화됨 — 캐시에 넣지 않음: {}",
                                    endpoint.path()
                                );
                                self.inner.cache.now()
                            }
                        }
                    }
                    _ => self.inner.cache.now(),
                };
                self.check_auth_context(context).await?;
                return Ok(AgedResponse {
                    value: content,
                    fetched_at,
                    is_stale: false,
                });
            };

            // 오류 처리 (Swift `catch let error as APIError`).
            if matches!(&error, ApiError::NetworkError(m) if m == "API fixture miss") {
                return Err(error);
            }
            self.check_auth_context(context).await?;
            if Self::is_expected_unsupported_response(&error, endpoint.as_ref()) {
                tracing::info!(
                    "Optional endpoint unavailable: {} status=404 fallback=emoticons",
                    endpoint.path()
                );
            } else {
                tracing::error!(
                    "Request failed: {} attempt={} error={error:?}",
                    endpoint.path(),
                    attempt + 1
                );
            }
            last_error = Some(error.clone());
            match &error {
                ApiError::Unauthorized
                | ApiError::InvalidResponse
                | ApiError::EmptyContent
                | ApiError::DecodingFailed(_)
                | ApiError::MalformedResponse(_)
                | ApiError::Cancelled => return Err(error),
                ApiError::HttpError { status_code } if (400..=499).contains(status_code) => {
                    return Err(error);
                }
                // 429 는 전용 예산을 다 쓴 뒤라 여기서 끝낸다(normal 예산으로 또 때리지 않는다).
                ApiError::RateLimited { .. } => return Err(error),
                _ => {
                    // POST 는 시간 초과·5xx 에도 다시 보내지 않는다(위 retry_safe) — 예전엔 그 오류가 여기까지 와서
                    // 백오프로 최대 3번 다시 보냈다(팔로우가 두 번 적용될 수 있다). 오프라인도 곧바로 끝낸다.
                    if !retry_safe || terminal || !can_retry(attempt, rate_limit_retries) {
                        return Err(error);
                    }
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                }
            }
        }
        Err(last_error
            .unwrap_or_else(|| ApiError::NetworkError("Unknown error after retries".into())))
    }

    /// 응답 본문 디코딩 없이 호출한다 (POST/DELETE 등).
    pub async fn request_raw(&self, endpoint: &dyn EndpointProtocol) -> Result<(), ApiError> {
        // 39차(core B02): 로그인 정보를 읽기 전에 인증 세대를 고정하고, 응답 뒤에도 확인한다. 예전엔 전송 직전 세대만
        // 봐서, 계정을 바꾸는 사이 돌아온 이전 계정의 팔로우 응답이 새 계정에 세션 만료(401)를 알리거나 팔로잉 캐시를
        // 무효화했다.
        let context = self.auth_context().await;
        let url = build_url(
            &self.inner.base_url,
            &endpoint.path(),
            endpoint.query_items().as_deref(),
        )?;
        let mut request = HttpRequest::new(endpoint.method(), url);
        request.body = endpoint.body();
        request.max_body = Some(MAX_API_BODY);
        if endpoint.requires_auth() {
            if let Some(cookies) = self.auth_cookies().await {
                request.set_header("Cookie", HttpCookie::header_value(&cookies).as_deref());
            } else {
                let token = match &self.inner.auth {
                    Some(a) => a.access_token().await,
                    None => None,
                };
                match token {
                    Some(t) => request.set_header("Authorization", Some(&format!("Bearer {t}"))),
                    None => return Err(ApiError::Unauthorized),
                }
            }
        }
        let response = self
            .send(request, Some(context))
            .await
            .map_err(transport_to_api_error)?;
        self.check_auth_context(context).await?;
        match response.status {
            200..=299 => Ok(()),
            // 39차(core A03): 429 는 다시 보내지 않고(팔로우는 한 번만 보낸다) 서버가 말한 대기를 알린다. 다른 요청은
            // `send` 가 이미 그만큼 멈췄다 — 예전엔 일반 HTTP 오류로만 돌려 공용 게이트가 멈추지 않았다.
            429 => Err(ApiError::RateLimited {
                retry_after: response
                    .header("Retry-After")
                    .and_then(|v| parse_retry_after(v, chrono::Utc::now()))
                    .unwrap_or(5.0)
                    .clamp(0.0, api_defaults::MAX_RATE_LIMIT_REPORT_SECS),
            }),
            401 => {
                // 보낸 로그인 정보가 거절됐다 — 일반 요청(request_inner)처럼 세션 만료를 알린다. 예전엔 팔로우·언팔로우(이 경로)가
                // 401 을 받아도 알리지 않아, 화면은 로그인한 채 남고 누를 때마다 '로그인이 필요합니다'만 되풀이했다.
                if endpoint.requires_auth() {
                    let _ = self.inner.session_expired.send(());
                }
                Err(ApiError::Unauthorized)
            }
            other => Err(ApiError::http(other as i64)),
        }
    }
}

/// `Retry-After` — 초(`120`) 또는 HTTP 날짜(`Wed, 21 Oct 2026 07:28:00 GMT`). 날짜면 지금부터 남은 초(지났으면 0).
/// 예전엔 초만 읽어 날짜 형식은 늘 5초로 대신했다(서버가 1분 뒤를 말해도 5초 뒤에 다시 물었다). 순수 함수.
pub(crate) fn parse_retry_after(value: &str, now: chrono::DateTime<chrono::Utc>) -> Option<f64> {
    let v = value.trim();
    if let Ok(secs) = v.parse::<f64>() {
        return secs.is_finite().then_some(secs.max(0.0));
    }
    let at = chrono::DateTime::parse_from_rfc2822(v).ok()?;
    let secs = (at.with_timezone(&chrono::Utc) - now).num_milliseconds() as f64 / 1000.0;
    Some(secs.max(0.0))
}

#[cfg(test)]
mod retry_after_tests {
    use super::parse_retry_after;
    use chrono::TimeZone;

    #[test]
    fn seconds_and_http_dates_are_both_read() {
        let now = chrono::Utc
            .with_ymd_and_hms(2026, 10, 21, 7, 27, 0)
            .unwrap();
        assert_eq!(parse_retry_after("7", now), Some(7.0));
        assert_eq!(parse_retry_after(" 1.5 ", now), Some(1.5));
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2026 07:28:00 GMT", now),
            Some(60.0)
        );
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2026 07:00:00 GMT", now),
            Some(0.0)
        );
        assert_eq!(parse_retry_after("soon", now), None);
        assert_eq!(parse_retry_after("-3", now), Some(0.0));
    }
}

#[cfg(test)]
mod shape_tests {
    use super::live_shape_label;

    #[test]
    fn records_only_live_state_responses() {
        assert_eq!(
            live_shape_label("/polling/v3/channels/abc/live-status"),
            Some("live-status 응답")
        );
        assert_eq!(
            live_shape_label("/service/v3/channels/abc/live-detail"),
            Some("live-detail 응답")
        );
        for other in [
            "/service/v1/users/me",
            "/polling/v3/channels/abc/access-token",
            "/service/v1/channels/live-status-x",
            "",
        ] {
            assert_eq!(live_shape_label(other), None, "{other}");
        }
    }
}
