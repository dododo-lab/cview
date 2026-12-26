//! 라이브 상태·사용자 상태 — 메모와 진행 중 공유 요청.

use std::sync::Arc;
use std::time::Duration;

use cview_core::error::ApiError;
use cview_core::models::LiveInfo;
use cview_core::protocols::{HttpCookie, HttpMethod};

use crate::client::{
    ChzzkApiClient, Inner, LiveStatusFlight, UserStatusFlight, build_url, transport_to_api_error,
};
use crate::endpoint::ChzzkEndpoint;
use crate::headers;
use crate::response::{ChzzkResponse, UserStatusInfo};
use crate::transport::HttpRequest;
use crate::wait::GetWait;

/// live-status 메모 상한 — 넘으면 오래된 것을 지운다.
const LIVE_STATUS_MEMO_CAP: usize = 64;
const LIVE_STATUS_MEMO_KEEP: std::time::Duration = std::time::Duration::from_secs(120);
/// 주기 폴러가 나눠 쓰는 live-status 응답의 나이 상한.
pub const LIVE_STATUS_SHARE_AGE: std::time::Duration = std::time::Duration::from_secs(30);

/// live-status 공유 요청이 끝나면(정상·abort) 기록을 지우고, 남은 대기자가 있으면 취소로 푼다.
struct LiveStatusFlightFinish {
    client: ChzzkApiClient,
    key: String,
    wait: GetWait,
}

impl Drop for LiveStatusFlightFinish {
    fn drop(&mut self) {
        self.wait.fail(ApiError::Cancelled);
        let mut st = self.client.lock_state();
        if st
            .live_status_flights
            .get(&self.key)
            .is_some_and(|f| f.wait.ptr_eq(&self.wait))
        {
            st.live_status_flights.remove(&self.key);
        }
    }
}

/// 메모 값의 나이(벽시계). 시계가 뒤로 갔으면(받은 시각이 지금보다 뒤) `None` — 나이를 모르니 새로 받는다.
///
/// 36차: 예전엔 `Instant`(단조 시계)로 쟀는데 macOS 의 `Instant` 는 잠자는 동안 멈춘다. 잠들기 직전에 받은 응답이 깨어난 뒤
/// (몇 시간이 지났어도) 30초 안의 값으로 보여, 멀티라이브 패인의 첫 상태 폴이 잠든 사이 끝난 방송을 '방송 중'으로 한 번 더
/// 읽었다.
fn live_status_memo_age(
    now: chrono::DateTime<chrono::Utc>,
    at: chrono::DateTime<chrono::Utc>,
) -> Option<std::time::Duration> {
    (now - at).to_std().ok()
}

/// live-status 메모에 넣는다. 상한을 넘으면 오래된 것(120초 넘은 것)을 지우고, 그래도 넘으면 가장 오래된 것부터 지운다
/// — 예전엔 모두 최근이면 지우지 못해 상한 없이 자랐다. 받은 시각은 벽시계다([`live_status_memo_age`]). 순수 함수.
fn remember_live_status(
    memo: &mut std::collections::HashMap<String, (chrono::DateTime<chrono::Utc>, Arc<LiveInfo>)>,
    channel_id: &str,
    info: Arc<LiveInfo>,
    now: chrono::DateTime<chrono::Utc>,
) {
    if !memo.contains_key(channel_id) && memo.len() >= LIVE_STATUS_MEMO_CAP {
        // 시계가 뒤로 가 나이를 모르는 것은 남긴다(아래 가장 오래된 것부터 지우기가 상한을 지킨다).
        memo.retain(|_, (at, _)| {
            live_status_memo_age(now, *at).is_none_or(|age| age < LIVE_STATUS_MEMO_KEEP)
        });
        while memo.len() >= LIVE_STATUS_MEMO_CAP {
            let Some(oldest) = memo
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            memo.remove(&oldest);
        }
    }
    memo.insert(channel_id.to_string(), (now, info));
}

/// userStatus 공유 작업의 진행 수를 끝(정상·abort)에서 줄인다.
struct UserStatusLoadGuard {
    client: ChzzkApiClient,
    wait: GetWait,
}

impl Drop for UserStatusLoadGuard {
    fn drop(&mut self) {
        self.wait.fail(ApiError::Cancelled);
        let mut st = self.client.lock_state();
        if st
            .user_status_flight
            .as_ref()
            .is_some_and(|f| f.wait.ptr_eq(&self.wait))
        {
            st.user_status_flight = None;
        }
        st.user_status_loads_running = st.user_status_loads_running.saturating_sub(1);
    }
}

impl ChzzkApiClient {
    /// 라이브 상태 폴링(늘 새로 받는다). 받은 응답은 [`Self::live_status_recent`] 가 나눠 쓴다.
    ///
    /// 같은 채널을 동시에 물으면(채팅 머리·멀티라이브 패인·방송 종료 확인이 겹칠 때) 요청 하나에 함께 매달린다. 공유 요청은
    /// 호출자와 떨어진 작업에서 돌아, 호출자 취소는 자기 대기만 풀고 모두 떠나면 요청을 멈춘다.
    pub async fn live_status(&self, channel_id: &str) -> Result<LiveInfo, ApiError> {
        let context = self.auth_context().await;
        let key = format!("{}:{}:{channel_id}", context.local, context.provider);
        let ticket = {
            let mut st = self.lock_state();
            if let Some(flight) = st.live_status_flights.get(&key) {
                flight.wait.reserve()
            } else {
                let weak: std::sync::Weak<Inner> = Arc::downgrade(&self.inner);
                let abandon_key = key.clone();
                let wait = GetWait::new(Some(Box::new(move |w: &GetWait| {
                    if let Some(inner) = weak.upgrade() {
                        ChzzkApiClient { inner }.abandon_live_status_flight(&abandon_key, w);
                    }
                })));
                let ticket = wait.reserve();
                let client = self.clone();
                let task_wait = wait.clone();
                let task_key = key.clone();
                let channel = channel_id.to_string();
                let generation = context.local;
                // 스폰은 락 안에서 한다 — 작업이 끝나 기록을 지우는 것이 등록보다 앞설 수 없다.
                let task = tokio::spawn(async move {
                    let _finish = LiveStatusFlightFinish {
                        client: client.clone(),
                        key: task_key,
                        wait: task_wait.clone(),
                    };
                    let endpoint = ChzzkEndpoint::LiveStatus {
                        channel_id: channel.clone(),
                    };
                    // 메모와 공유 대기가 같은 `Arc` 를 나눈다 — 예전엔 메모에 넣으며 한 번, 대기자에게 넘기며 또 한 번
                    // 재생 JSON 까지 든 LiveInfo 를 통째로 복제했다(33차).
                    match client.request_shared::<LiveInfo>(&endpoint).await {
                        Ok(info) => {
                            // [68차] 계정 경계를 넘은 앞 계정의 응답은 메모에 넣지 않는다 — 메모는 채널 id 로만 찾아
                            //   (live_status_recent 는 계정을 다시 보지 않는다) 로그아웃·계정 전환 뒤 30초 동안 앞 세션의
                            //   재생 정보가 나갈 수 있었다. 경계에서 메모도 비운다(invalidate_authentication_cache).
                            let now = client.inner.cache.now();
                            let mut st = client.lock_state();
                            if st.cache_generation == generation {
                                remember_live_status(
                                    &mut st.live_status_memo,
                                    &channel,
                                    info.clone(),
                                    now,
                                );
                            }
                            drop(st);
                            task_wait.succeed(info, None);
                        }
                        Err(e) => task_wait.fail(e),
                    }
                });
                st.live_status_flights
                    .insert(key, LiveStatusFlight { wait, task });
                ticket
            }
        };
        let any = ticket.value(true).await?;
        let info = any
            .downcast::<LiveInfo>()
            .map_err(|_| ApiError::DecodingFailed("공유 응답 타입이 다릅니다".into()))?;
        // 기다리는 사이 로그인 세대가 바뀌었으면 이전 계정의 값이다.
        self.check_auth_context(context).await?;
        Ok((*info).clone())
    }

    /// 기다리는 호출자가 모두 떠난 live-status 요청을 멈춘다.
    fn abandon_live_status_flight(&self, key: &str, wait: &GetWait) {
        let task = {
            let mut st = self.lock_state();
            match st.live_status_flights.get(key) {
                Some(f) if f.wait.ptr_eq(wait) && wait.is_abandoned() => {
                    st.live_status_flights.remove(key).map(|f| f.task)
                }
                _ => None,
            }
        };
        if let Some(t) = task {
            t.abort();
        }
    }

    /// 진행 중인 live-status 공유 요청 수(테스트·진단).
    pub fn live_status_flight_count(&self) -> usize {
        self.lock_state().live_status_flights.len()
    }

    /// 주기 폴러용 라이브 상태 — 같은 채널을 `max_age` 안에 누가 받았으면 그 응답을 쓴다.
    ///
    /// 같은 채널을 보는 채팅 머리(시청자 수)와 멀티라이브 패인(방송 종료·시청자 수)이 각자 60초마다 따로
    /// 받았다. 30초 창이면 두 폴러의 어긋남과 상관없이 실제 요청이 60초에 한 번으로 준다. 방송 종료 확인처럼
    /// 지금 값이 필요한 곳은 [`Self::live_status`] 를 쓴다.
    pub async fn live_status_recent(
        &self,
        channel_id: &str,
        max_age: std::time::Duration,
    ) -> Result<LiveInfo, ApiError> {
        // 잠금 안에서는 `Arc` 만 집고 복제는 잠금 밖에서 한다 — 예전엔 클라이언트 상태 잠금을 쥔 채 LiveInfo 를 통째로 복제했다.
        // 나이는 벽시계(응답 캐시 시계)로 잰다 — 잠자는 동안 멈추는 단조 시계로 재면 잠들기 전 응답을 깨어난 뒤에도 썼다.
        let now = self.inner.cache.now();
        let fresh = self
            .lock_state()
            .live_status_memo
            .get(channel_id)
            .filter(|(at, _)| live_status_memo_age(now, *at).is_some_and(|age| age < max_age))
            .map(|(_, info)| info.clone());
        if let Some(info) = fresh {
            return Ok((*info).clone());
        }
        self.live_status(channel_id).await
    }

    // MARK: - 사용자 상태

    /// 사용자 상태 (game API). 같은 로그인 세대의 중복 호출은 메모와 진행 중 공유 요청으로 한 번만 보낸다.
    /// 공유 요청은 호출자와 떨어진 작업에서 돌아, 호출자 취소는 자기 대기만 푼다.
    pub async fn user_status(&self) -> Result<UserStatusInfo, ApiError> {
        let generation = self.provider_generation().await;
        let ticket = {
            let mut st = self.lock_state();
            if let Some((g, value)) = &st.user_status_memo
                && *g == generation
            {
                return Ok(value.clone());
            }
            match &st.user_status_flight {
                Some(f) if f.generation == generation => f.wait.reserve(),
                _ => {
                    let wait = GetWait::new(None);
                    let ticket = wait.reserve();
                    let client = self.clone();
                    let task_wait = wait.clone();
                    let task = tokio::spawn(async move {
                        let _guard = UserStatusLoadGuard {
                            client: client.clone(),
                            wait: task_wait.clone(),
                        };
                        match client.load_user_status().await {
                            Ok(value) => {
                                client
                                    .finish_user_status_flight(&task_wait, generation, value)
                                    .await
                            }
                            Err(e) => task_wait.fail(e),
                        }
                    });
                    st.user_status_loads_running += 1;
                    st.user_status_flight = Some(UserStatusFlight {
                        generation,
                        wait,
                        task: Some(task),
                    });
                    ticket
                }
            }
        };
        let any = ticket.value(true).await?;
        let typed = any
            .downcast::<UserStatusInfo>()
            .map_err(|_| ApiError::DecodingFailed("공유 응답 타입이 다릅니다".into()))?;
        // 기다리는 사이 로그인 세대가 바뀌었으면 이전 계정의 값이다.
        if self.provider_generation().await != generation {
            return Err(ApiError::Cancelled);
        }
        Ok((*typed).clone())
    }

    /// 세대·flight 신원이 그대로이고 userIdHash 가 있을 때만 메모한다.
    async fn finish_user_status_flight(
        &self,
        wait: &GetWait,
        generation: u64,
        value: UserStatusInfo,
    ) {
        let current = self.provider_generation().await;
        {
            let mut st = self.lock_state();
            let is_current = st
                .user_status_flight
                .as_ref()
                .is_some_and(|f| f.wait.ptr_eq(wait));
            if current == generation && is_current && value.user_id_hash.is_some() {
                st.user_status_memo = Some((generation, value.clone()));
            }
        }
        wait.succeed(Arc::new(value), None);
    }

    async fn load_user_status(&self) -> Result<UserStatusInfo, ApiError> {
        let url = build_url(&self.inner.game_api_base_url, "v1/user/getUserStatus", None)?;
        let mut request = HttpRequest::new(HttpMethod::Get, url);
        request.timeout = Some(Duration::from_secs(10));
        request.set_header("Referer", Some(headers::API_REFERER));
        request.set_header("Origin", Some(headers::CHZZK_ORIGIN));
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
        let parsed: ChzzkResponse<UserStatusInfo> = serde_json::from_slice(&response.body)
            .map_err(|e| ApiError::DecodingFailed(e.to_string()))?;
        parsed.content.ok_or(ApiError::EmptyContent)
    }

    /// 진행 중인 userStatus 공유 요청에 매달린 호출자 수.
    pub fn user_status_waiter_count(&self) -> usize {
        self.lock_state()
            .user_status_flight
            .as_ref()
            .map_or(0, |f| f.wait.waiter_count())
    }

    /// 아직 끝나지 않은 userStatus 공유 작업 수.
    pub fn user_status_loads_running(&self) -> usize {
        self.lock_state().user_status_loads_running
    }

    /// userStatus 메모가 있는가.
    pub fn has_user_status_memo(&self) -> bool {
        self.lock_state().user_status_memo.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{DateTime, Utc};
    use std::collections::HashMap;

    /// 메모는 상한을 넘지 않는다 — 모두 최근 값이어도 가장 오래된 것부터 지운다.
    #[test]
    fn live_status_memo_stays_bounded() {
        let mut memo: HashMap<String, (DateTime<Utc>, Arc<LiveInfo>)> = HashMap::new();
        let start = Utc::now();
        for i in 0..LIVE_STATUS_MEMO_CAP {
            let at = start + chrono::Duration::milliseconds(i as i64);
            remember_live_status(
                &mut memo,
                &format!("c{i}"),
                Arc::new(LiveInfo::new(1, "t")),
                at,
            );
        }
        assert_eq!(memo.len(), LIVE_STATUS_MEMO_CAP);
        let later = start + chrono::Duration::seconds(1);
        remember_live_status(&mut memo, "new", Arc::new(LiveInfo::new(2, "n")), later);
        assert_eq!(memo.len(), LIVE_STATUS_MEMO_CAP, "상한을 넘었다");
        assert!(memo.contains_key("new"));
        assert!(!memo.contains_key("c0"), "가장 오래된 것부터 지운다");
        // 이미 있는 채널을 갱신할 때는 다른 것을 지우지 않는다.
        remember_live_status(&mut memo, "c1", Arc::new(LiveInfo::new(3, "u")), later);
        assert_eq!(memo.len(), LIVE_STATUS_MEMO_CAP);
        assert!(memo.contains_key("c2"));
        // 120초 넘은 것은 한꺼번에 지운다.
        let much_later =
            start + chrono::Duration::seconds(LIVE_STATUS_MEMO_KEEP.as_secs() as i64 + 2);
        remember_live_status(
            &mut memo,
            "fresh",
            Arc::new(LiveInfo::new(4, "f")),
            much_later,
        );
        assert_eq!(memo.len(), 1);
    }
}
