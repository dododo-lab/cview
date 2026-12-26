//! WebSocket·파싱·재연결을 묶는 채팅 엔진. 원본: `Sources/CViewChat/ChatEngine.swift`.
//!
//! Swift `actor ChatEngine` → `Arc<EngineInner>` + `Mutex<EngineState>` + tokio 태스크.
//! 잠금은 await 경계를 넘지 않으며, 액터 재진입 창에서 Swift 가 하던 세대(generation)·소켓
//! identity 재검사를 await 뒤마다 그대로 한다. 이벤트는 [`ChatEventStream`] 으로 내보낸다.
//!
//! 바뀐 점:
//! - `HTTPCookieStorage` 대신 [`ChatEngineConfiguration::cookie_provider`] 가 쿠키를 공급한다.
//! - 시간 상수(ack timeout, open timeout, watchdog 주기, 소진 후 대기)는 설정으로 주입할 수
//!   있다 — 기본값은 Swift 와 같다.
//! - `ChatConnectTrace`(signpost/요청 장부 계측)는 포팅하지 않았다(tracing 로그로 대체).
//!
//! `EngineInner` 의 동작은 하위 모듈로 나눴다: 연결·핸드셰이크(connection) · 리스너(listeners) ·
//! 메시지 처리(messages) · 재연결(reconnect).

mod attempt;
mod buffer;
mod connection;
mod events;
mod listeners;
mod messages;
mod reconnect;

use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Instant, SystemTime};

use futures_util::future::BoxFuture;
use rand::RngExt;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

pub use attempt::{
    ConnectAckAttemptState, ConnectAckAttemptToken, ReconnectionOwnerState, ReconnectionOwnerToken,
};
pub use events::{ChatEngineEvent, ChatEventStream, EVENT_BUFFER_LIMIT};

use crate::constants::{chat_defaults, secs, ws_defaults};
use crate::error::{ChatError, ChatResult};
use crate::parser::ChatMessageParser;
use crate::protocol::ChatEvent;
use crate::reconnection::{ReconnectionConfiguration, ReconnectionPolicy};
use crate::websocket::{BackgroundModePolicy, WebSocketService};
use cview_core::models::chat::{ChatConnectionState, ChatMessage, EmojiMap};
use events::EventQueue;

/// 재연결 시점에 최신 채팅 토큰 `(accessToken, extraToken)` 을 조달하는 공급자.
pub type TokenProvider =
    Arc<dyn Fn() -> BoxFuture<'static, ChatResult<(String, Option<String>)>> + Send + Sync>;

/// 쿠키 저장소에서 현재 쿠키를 읽어 오는 공급자 (Swift `HTTPCookieStorage.shared`).
pub type CookieProvider = Arc<dyn Fn() -> Vec<ChatCookie> + Send + Sync>;

/// 공급자가 돌려주는 쿠키 한 개.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
}

/// 엔진 설정.
#[derive(Clone)]
pub struct ChatEngineConfiguration {
    pub chat_channel_id: String,
    pub access_token: String,
    pub extra_token: Option<String>,
    pub uid: Option<String>,
    pub channel_id: Option<String>,
    pub server_url: String,
    pub reconnection_config: ReconnectionConfiguration,
    pub max_message_buffer: usize,
    /// `None` 이면 초기 토큰을 계속 쓴다. 주입하면 **두 번째 시도부터** 연결 전에 갱신한다 — 단, 마지막으로 받은 지
    /// `token_reuse_window` 초 안이고 그 뒤 접속 거절(10100 retCode≠0)이 없었으면 다시 받지 않고 쓴다.
    pub token_provider: Option<TokenProvider>,
    /// 받은 토큰을 다시 받지 않고 재사용하는 시간 (초, 기본 300). 0 이면 시도마다 다시 받는다.
    /// 벽시계(`SystemTime`)로 잰다 — macOS 의 `Instant` 는 잠든 시간을 세지 않아 밤새 잔 뒤에도 '방금'으로 보인다.
    pub token_reuse_window: f64,
    /// 연결 시 `NID_AUT`/`NID_SES` 쿠키를 읽어 `Cookie` 헤더로 보낸다.
    pub cookie_provider: Option<CookieProvider>,
    /// WebSocket control ping 간격 (초).
    pub ping_interval: f64,
    /// HTTP 101 Upgrade 대기 상한 (초).
    pub open_timeout: f64,
    /// cmd 10100 대기 상한 (초).
    pub connect_ack_timeout: f64,
    /// 인바운드 watchdog 점검 주기 (초, Swift 15초).
    pub watchdog_check_interval: f64,
    /// 재연결 소진 뒤 정책을 리셋하기 전 대기 (초, Swift 60초). 실제 대기는 ±20% 지터를 더한다
    /// ([`exhausted_retry_delay_with_jitter`]) — 네트워크가 끊겼다 돌아올 때 여러 채팅이 같은 순간 몰리지 않게.
    pub exhausted_retry_delay: f64,
}

/// 소진 뒤 대기 지터 비율 (±20%).
pub const EXHAUSTED_RETRY_JITTER: f64 = 0.2;

/// 소진 뒤 대기에 ±20% 지터를 더한 값(초). 0 이하·NaN 은 0.
pub fn exhausted_retry_delay_with_jitter(base: f64) -> f64 {
    if !(base.is_finite() && base > 0.0) {
        return 0.0;
    }
    let factor = rand::rng().random_range(-EXHAUSTED_RETRY_JITTER..=EXHAUSTED_RETRY_JITTER);
    base * (1.0 + factor)
}

/// 재연결 때 직전에 받은 토큰을 다시 받지 않고 써도 되는가. 받은 시각이 없거나, 접속 거절이 있었거나, 벽시계가
/// 뒤로 갔거나, `window` 초를 넘었으면 `false`.
pub fn token_reuse_allowed(
    fetched_at: Option<SystemTime>,
    now: SystemTime,
    window: f64,
    rejected_since: bool,
) -> bool {
    if rejected_since || !(window.is_finite() && window > 0.0) {
        return false;
    }
    let Some(fetched_at) = fetched_at else {
        return false;
    };
    now.duration_since(fetched_at)
        .is_ok_and(|age| age.as_secs_f64() < window)
}

impl std::fmt::Debug for ChatEngineConfiguration {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatEngineConfiguration")
            .field("chat_channel_id", &self.chat_channel_id)
            .field("uid", &self.uid)
            .field("channel_id", &self.channel_id)
            .field("server_url", &self.server_url)
            .field("max_message_buffer", &self.max_message_buffer)
            .finish_non_exhaustive()
    }
}

impl ChatEngineConfiguration {
    pub fn new(chat_channel_id: impl Into<String>, access_token: impl Into<String>) -> Self {
        let chat_channel_id = chat_channel_id.into();
        let server_url = Self::compute_server_url(&chat_channel_id);
        Self {
            chat_channel_id,
            access_token: access_token.into(),
            extra_token: None,
            uid: None,
            channel_id: None,
            server_url,
            reconnection_config: ReconnectionConfiguration::default(),
            max_message_buffer: chat_defaults::MAX_MESSAGE_BUFFER,
            token_provider: None,
            token_reuse_window: 300.0,
            cookie_provider: None,
            ping_interval: chat_defaults::PING_INTERVAL,
            open_timeout: ws_defaults::OPEN_TIMEOUT,
            connect_ack_timeout: chat_defaults::CONNECT_ACK_TIMEOUT,
            watchdog_check_interval: 15.0,
            exhausted_retry_delay: 60.0,
        }
    }

    pub fn extra_token(mut self, v: Option<String>) -> Self {
        self.extra_token = v;
        self
    }

    pub fn uid(mut self, v: Option<String>) -> Self {
        self.uid = v;
        self
    }

    pub fn channel_id(mut self, v: Option<String>) -> Self {
        self.channel_id = v;
        self
    }

    pub fn server_url(mut self, v: impl Into<String>) -> Self {
        self.server_url = v.into();
        self
    }

    pub fn reconnection_config(mut self, v: ReconnectionConfiguration) -> Self {
        self.reconnection_config = v;
        self
    }

    pub fn max_message_buffer(mut self, v: usize) -> Self {
        self.max_message_buffer = v;
        self
    }

    pub fn token_provider(mut self, v: Option<TokenProvider>) -> Self {
        self.token_provider = v;
        self
    }

    pub fn cookie_provider(mut self, v: Option<CookieProvider>) -> Self {
        self.cookie_provider = v;
        self
    }

    /// chatChannelId 의 UTF-8 바이트 합으로 서버 번호(1~9)를 정한다.
    pub fn compute_server_url(chat_channel_id: &str) -> String {
        let sum: u64 = chat_channel_id.bytes().map(u64::from).sum();
        let server_id = (sum % 9) + 1;
        format!("wss://kr-ss{server_id}.chat.naver.com/chat")
    }
}

/// `Sources/CViewCore/Utilities/NaverCookiePolicy.swift` `matchesDomain`.
pub fn naver_cookie_domain_matches(domain: &str) -> bool {
    let mut host = domain.to_lowercase();
    if host.starts_with('.') {
        host.remove(0);
    }
    if !(host == "naver.com" || host.ends_with(".naver.com")) {
        return false;
    }
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// 연결 진단 스냅샷 — 화면의 '연결 정보'용. 엔진만 아는 값(마지막 수신 뒤 지난 시간, 남은 재연결 횟수)을 담는다.
#[derive(Debug, Clone, PartialEq)]
pub struct ChatEngineDiagnostics {
    pub connection_state: ChatConnectionState,
    /// 엔진 버퍼에 남은 메시지 수 (상한 `max_message_buffer` + 여유분).
    pub buffered_messages: usize,
    /// 마지막으로 서버에서 무엇이든(채팅 프레임·pong) 받은 뒤 지난 초. 연결 전이면 `None`.
    pub last_inbound_secs: Option<f64>,
    /// 이 시간(초)을 넘게 조용하면 watchdog 이 연결을 다시 맺는다. 연결 전이면 `None`.
    pub silence_limit_secs: Option<f64>,
    pub background_mode: bool,
    /// 이번 재연결 묶음에서 남은 시도 횟수.
    pub reconnect_attempts_remaining: i64,
    pub has_session: bool,
}

/// 버퍼 트림 히스테리시스 여유분 — 포화 후 매 메시지 O(N) 시프트를 피한다.
const BUFFER_TRIM_SLACK: usize = 256;

struct EngineState {
    current_access_token: String,
    current_extra_token: Option<String>,
    has_consumed_initial_token: bool,
    /// 지금 토큰을 받은 벽시계 시각 — 초기 토큰은 엔진을 만든 시각(앱이 방금 받아 넘긴다).
    token_fetched_at: Option<SystemTime>,
    /// 지금 토큰으로 접속 거절(10100 retCode≠0)을 받았는가 — 그러면 다음 시도는 재사용하지 않고 다시 받는다.
    token_rejected: bool,

    web_socket: Option<WebSocketService>,
    message_listen_task: Option<JoinHandle<()>>,
    state_listen_task: Option<JoinHandle<()>>,
    pong_response_task: Option<JoinHandle<()>>,
    recent_messages_task: Option<JoinHandle<()>>,
    watchdog_task: Option<JoinHandle<()>>,
    reconnection_task: Option<JoinHandle<()>>,

    last_inbound_activity: Instant,
    connection_state: ChatConnectionState,
    /// 받은 메시지(상한 `max_message_buffer` + 여유분)와 id 디듑 집합. 배치를 내보내는 이벤트와 같은 `Arc` 로 쥔다.
    messages: buffer::MessageBuffer,
    session_id: Option<String>,
    is_manual_disconnect: bool,
    next_tid: i64,
    background_mode_policy: BackgroundModePolicy,
    connection_generation: u64,

    connect_ack_waiter: Option<tokio::sync::oneshot::Sender<ChatResult<()>>>,
    connect_ack_state: ConnectAckAttemptState,
    connect_ack_failure: Option<ChatError>,
    reconnection_owner: ReconnectionOwnerState,
}

impl EngineState {
    fn abort_all_tasks(&mut self) {
        for task in [
            &mut self.message_listen_task,
            &mut self.state_listen_task,
            &mut self.pong_response_task,
            &mut self.recent_messages_task,
            &mut self.watchdog_task,
            &mut self.reconnection_task,
        ] {
            abort(task);
        }
    }

    fn is_reconnecting(&self) -> bool {
        self.reconnection_owner.is_active()
    }
}

fn abort(task: &mut Option<JoinHandle<()>>) {
    if let Some(t) = task.take() {
        t.abort();
    }
}

struct EngineInner {
    config: ChatEngineConfiguration,
    parser: ChatMessageParser,
    reconnection: ReconnectionPolicy,
    /// 소진 뒤 장기 대기를 깨우는 신호 ([`ChatEngine::nudge`]). 재연결 태스크는 엔진을 약하게만 쥐고 자므로 따로 `Arc`.
    exhausted_wake: Arc<Notify>,
    st: Mutex<EngineState>,
    events: Arc<EventQueue>,
    weak_self: Weak<EngineInner>,
}

impl Drop for EngineInner {
    fn drop(&mut self) {
        let st = self.st.get_mut().unwrap_or_else(|e| e.into_inner());
        st.abort_all_tasks();
        self.events.close();
        // 엔진이 disconnect() 없이 해제돼도 소켓은 닫는다.
        if let Some(socket) = st.web_socket.take()
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            handle.spawn(async move { socket.disconnect().await });
        }
    }
}

/// 채팅 엔진. 복제본은 같은 엔진을 가리킨다.
#[derive(Clone)]
pub struct ChatEngine {
    inner: Arc<EngineInner>,
}

impl std::fmt::Debug for ChatEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatEngine")
            .field("config", &self.inner.config)
            .finish()
    }
}

impl ChatEngine {
    pub fn new(config: ChatEngineConfiguration) -> Self {
        let state = EngineState {
            current_access_token: config.access_token.clone(),
            current_extra_token: config.extra_token.clone(),
            has_consumed_initial_token: false,
            token_fetched_at: Some(SystemTime::now()),
            token_rejected: false,
            web_socket: None,
            message_listen_task: None,
            state_listen_task: None,
            pong_response_task: None,
            recent_messages_task: None,
            watchdog_task: None,
            reconnection_task: None,
            last_inbound_activity: Instant::now(),
            connection_state: ChatConnectionState::Disconnected,
            messages: buffer::MessageBuffer::default(),
            session_id: None,
            is_manual_disconnect: false,
            next_tid: 3,
            background_mode_policy: BackgroundModePolicy {
                enabled: false,
                revision: 0,
            },
            connection_generation: 0,
            connect_ack_waiter: None,
            connect_ack_state: ConnectAckAttemptState::default(),
            connect_ack_failure: None,
            reconnection_owner: ReconnectionOwnerState::default(),
        };
        let inner = Arc::new_cyclic(|weak| EngineInner {
            reconnection: ReconnectionPolicy::new(config.reconnection_config),
            exhausted_wake: Arc::new(Notify::new()),
            config,
            parser: ChatMessageParser::new(),
            st: Mutex::new(state),
            events: Arc::new(EventQueue::default()),
            weak_self: weak.clone(),
        });
        Self { inner }
    }

    pub fn configuration(&self) -> &ChatEngineConfiguration {
        &self.inner.config
    }

    // MARK: - 정적 판정 함수 (순수)

    /// ping 간격에 timeout/retry 여유를 더한 watchdog 한계.
    pub fn watchdog_silence_limit(ping_interval: f64) -> f64 {
        ping_interval + chat_defaults::INBOUND_WATCHDOG_GRACE
    }

    /// cmd 94005 가 **나를** 대상으로 하는가. 불확실하면 무조건 `false`.
    pub fn is_self_kick(target: &str, my_uid: Option<&str>) -> bool {
        match my_uid {
            Some(uid) if !uid.is_empty() && !target.is_empty() => target == uid,
            _ => false,
        }
    }

    /// 늦게 돌아온 초기 connect 실패를 처리할지.
    pub fn should_handle_initial_connection_failure(
        expected_generation: u64,
        current_generation: u64,
        is_manual_disconnect: bool,
        is_reconnecting: bool,
        is_connected: bool,
    ) -> bool {
        expected_generation == current_generation
            && !is_manual_disconnect
            && !is_reconnecting
            && !is_connected
    }

    // MARK: - 접근자

    pub fn connection_state(&self) -> ChatConnectionState {
        self.inner.lock().connection_state.clone()
    }

    pub fn messages(&self) -> Vec<ChatMessage> {
        self.inner.lock().messages.to_vec()
    }

    pub fn session_id(&self) -> Option<String> {
        self.inner.lock().session_id.clone()
    }

    pub fn is_connected(&self) -> bool {
        self.inner.lock().connection_state.is_connected()
    }

    pub fn is_background_mode(&self) -> bool {
        self.inner.lock().background_mode_policy.enabled
    }

    /// 현재 사용 중인 accessToken (최초 값 또는 갱신 값).
    pub fn current_access_token(&self) -> String {
        self.inner.lock().current_access_token.clone()
    }

    pub fn current_extra_token(&self) -> Option<String> {
        self.inner.lock().current_extra_token.clone()
    }

    /// 연결 진단 스냅샷.
    pub fn diagnostics(&self) -> ChatEngineDiagnostics {
        let st = self.inner.lock();
        let transport = st
            .web_socket
            .as_ref()
            .map(WebSocketService::transport_liveness);
        let last_inbound_secs = transport.map(|t| {
            st.last_inbound_activity
                .max(t.last_activity)
                .elapsed()
                .as_secs_f64()
        });
        ChatEngineDiagnostics {
            connection_state: st.connection_state.clone(),
            buffered_messages: st.messages.len(),
            last_inbound_secs,
            silence_limit_secs: transport.map(|t| Self::watchdog_silence_limit(t.ping_interval)),
            background_mode: st.background_mode_policy.enabled,
            reconnect_attempts_remaining: self.inner.reconnection.attempts_remaining(),
            has_session: st
                .session_id
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty()),
        }
    }

    /// 이벤트 스트림. 엔진 생성 시점부터 버퍼링된다.
    pub fn events(&self) -> ChatEventStream {
        ChatEventStream {
            queue: self.inner.events.clone(),
        }
    }

    // MARK: - 공개 API

    /// 채팅 서버에 연결한다. 실패하면 내부 재연결 루프로 넘긴다.
    pub async fn connect(&self) {
        let generation = {
            let mut st = self.inner.lock();
            st.connection_generation = st.connection_generation.wrapping_add(1);
            st.is_manual_disconnect = false;
            st.reconnection_owner.invalidate();
            self.inner.fail_connect_ack(&mut st, ChatError::Cancelled);
            abort(&mut st.reconnection_task);
            st.connection_generation
        };
        self.inner.reconnection.reset();
        {
            let mut st = self.inner.lock();
            if generation != st.connection_generation {
                return;
            }
            self.inner
                .update_connection_state(&mut st, ChatConnectionState::Connecting);
        }

        match self.inner.establish_connection(generation).await {
            Ok(()) | Err(ChatError::Cancelled) => {}
            Err(error) => self
                .inner
                .handle_initial_connection_failure(error, generation),
        }
    }

    /// 연결을 끊는다 (수동). 재연결도 멈춘다.
    pub async fn disconnect(&self) {
        let (generation, socket) = {
            let mut st = self.inner.lock();
            st.connection_generation = st.connection_generation.wrapping_add(1);
            st.is_manual_disconnect = true;
            st.reconnection_owner.invalidate();
            self.inner.fail_connect_ack(&mut st, ChatError::Cancelled);
            st.abort_all_tasks();
            (st.connection_generation, st.web_socket.clone())
        };

        if let Some(ws) = &socket {
            ws.disconnect().await;
        }
        {
            let mut st = self.inner.lock();
            if generation != st.connection_generation {
                return;
            }
            if let (Some(cur), Some(ws)) = (&st.web_socket, &socket)
                && cur.ptr_eq(ws)
            {
                st.web_socket = None;
            }
        }
        self.inner.reconnection.cancel();
        let mut st = self.inner.lock();
        if generation != st.connection_generation {
            return;
        }
        st.session_id = None;
        self.inner
            .update_connection_state(&mut st, ChatConnectionState::Disconnected);
        tracing::debug!("Chat disconnected (manual)");
    }

    /// 채팅을 보낸다. 반환값은 이 전송의 `tid` — 13101 응답과 대조할 때 쓴다.
    pub async fn send_message(&self, text: &str, emojis: Option<&EmojiMap>) -> ChatResult<i64> {
        let (tid, message, socket) = {
            let mut st = self.inner.lock();
            if !st.connection_state.is_connected() {
                return Err(ChatError::NotConnected);
            }
            let tid = st.next_tid;
            st.next_tid = if st.next_tid == i64::MAX {
                3
            } else {
                st.next_tid + 1
            };
            let message = self.inner.parser.build_send_message(
                &self.inner.config.chat_channel_id,
                self.inner.config.channel_id.as_deref(),
                st.session_id.as_deref(),
                st.current_extra_token.as_deref(),
                text,
                tid,
                emojis,
            );
            // 소켓이 없으면 무음 성공 대신 명시적 실패.
            let socket = st.web_socket.clone().ok_or(ChatError::NotConnected)?;
            (tid, message, socket)
        };
        socket.send(&message).await?;
        Ok(tid)
    }

    /// 최근 채팅을 요청한다. 연결 전이면 조용히 반환, sid 가 없으면 실패.
    pub async fn request_recent_messages(&self) -> ChatResult<()> {
        self.inner.request_recent_messages().await
    }

    /// 사용자가 요청한 최근 채팅 다시 받기 — 연결 전이면 [`ChatError::NotConnected`].
    /// 응답은 [`ChatEngineEvent::RecentMessages`] 로 오며, 버퍼에 이미 있는 id 는 걸러져 놓친 줄만 담긴다.
    pub async fn reload_recent_messages(&self) -> ChatResult<()> {
        if !self.is_connected() {
            return Err(ChatError::NotConnected);
        }
        self.inner.request_recent_messages().await
    }

    /// 백그라운드 모드 — WebSocket ping 주기 감쇄. 재연결 후에도 유지된다.
    pub fn set_background_mode(&self, enabled: bool) {
        let (policy, socket) = {
            let mut st = self.inner.lock();
            let policy = BackgroundModePolicy {
                enabled,
                revision: st.background_mode_policy.revision.wrapping_add(1),
            };
            st.background_mode_policy = policy;
            (policy, st.web_socket.clone())
        };
        if let Some(ws) = socket {
            ws.set_background_mode_policy(policy);
        }
    }

    /// 깨움 — 잠자기에서 깨어났거나 네트워크가 돌아왔을 때 부른다. macOS 의 tokio 타이머·`Instant` 는 잠든 시간을
    /// 세지 않아, 깨어난 뒤 반쯤 열린 소켓을 정기 핑·watchdog 으로 알아채기까지 1분 넘게 걸렸고, 재연결 대기 중이면
    /// 백오프(최대 30초)·소진 뒤 대기(60초)를 다 기다렸다.
    ///
    /// - 연결 상태: 즉시 핑 한 번(pong 대기 4초, 1회 재시도) — 죽은 연결이면 끊겨 재연결로 넘어간다.
    /// - 재연결 중(백오프 대기·소진 뒤 대기 포함): 시도 횟수를 초기화하고 대기를 깨워 바로 시도한다.
    /// - 수동 해제·최초 연결 중·연결 전: 아무것도 하지 않는다.
    ///
    /// 동기 함수지만 tokio 런타임 안에서 불러야 한다(핑 태스크를 띄운다). 여러 번 불러도 안전하다.
    pub fn nudge(&self) {
        let (socket, connected, reconnecting) = {
            let st = self.inner.lock();
            if st.is_manual_disconnect {
                return;
            }
            (
                st.web_socket.clone(),
                st.connection_state.is_connected(),
                st.is_reconnecting(),
            )
        };
        if reconnecting {
            tracing::info!("Chat nudge — waking reconnection");
            self.inner.reconnection.wake_now();
            self.inner.exhausted_wake.notify_waiters();
            return;
        }
        if connected && let Some(ws) = socket {
            let probing = ws.probe();
            tracing::debug!(probing, "Chat nudge — probing connection");
        }
    }

    /// 메시지 버퍼를 비운다.
    pub fn clear_messages(&self) {
        let mut st = self.inner.lock();
        st.messages.clear();
        self.inner.emit(ChatEngineEvent::MessagesCleared);
    }

    /// 측정 예제(`examples/engine_probe.rs`) 전용 — 파싱한 이벤트를 소켓 없이 수신 경로(가리기 반영·디듑·버퍼·이벤트
    /// 내보내기)에 그대로 넣는다. 앱은 부르지 않는다.
    #[doc(hidden)]
    pub fn ingest_events_for_probe(&self, events: Vec<ChatEvent>) {
        let mut st = self.inner.lock();
        for event in events {
            self.inner.handle_parsed_event(&mut st, event);
        }
    }

    // MARK: - 테스트 seam (Swift `internal`)

    #[cfg(test)]
    pub(crate) async fn refresh_tokens_if_needed(&self, expected_generation: Option<u64>) {
        self.inner
            .refresh_tokens_if_needed(expected_generation)
            .await
    }

    #[cfg(test)]
    pub(crate) fn append_messages(&self, messages: Vec<ChatMessage>) -> Vec<ChatMessage> {
        let mut st = self.inner.lock();
        self.inner.append_messages(&mut st, messages).to_vec()
    }

    #[cfg(test)]
    pub(crate) fn remove_message(&self, id: &str) {
        let mut st = self.inner.lock();
        EngineInner::remove_message(&mut st, id);
    }

    #[cfg(test)]
    pub(crate) fn handle_parsed_event(&self, event: ChatEvent) {
        let mut st = self.inner.lock();
        self.inner.handle_parsed_event(&mut st, event);
    }
}

impl EngineInner {
    fn lock(&self) -> MutexGuard<'_, EngineState> {
        self.st.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn emit(&self, event: ChatEngineEvent) {
        self.events.push(event);
    }

    fn update_connection_state(&self, st: &mut EngineState, state: ChatConnectionState) {
        st.connection_state = state.clone();
        self.emit(ChatEngineEvent::StateChanged(state));
    }

    fn is_current_connection(st: &EngineState, ws: &WebSocketService, generation: u64) -> bool {
        generation == st.connection_generation
            && st.web_socket.as_ref().is_some_and(|cur| cur.ptr_eq(ws))
    }

    fn handle_initial_connection_failure(&self, error: ChatError, generation: u64) {
        let mut st = self.lock();
        if !ChatEngine::should_handle_initial_connection_failure(
            generation,
            st.connection_generation,
            st.is_manual_disconnect,
            st.is_reconnecting(),
            st.connection_state.is_connected(),
        ) {
            tracing::debug!("Ignoring stale initial connection failure callback");
            return;
        }
        tracing::error!(%error, "Initial connection failed");
        self.handle_web_socket_closed(&mut st);
    }

    async fn request_recent_messages(&self) -> ChatResult<()> {
        let (request, socket) = {
            let st = self.lock();
            if !st.connection_state.is_connected() {
                return Ok(());
            }
            let session_id = st
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or(ChatError::NotConnected)?
                .to_owned();
            let request = self.parser.build_recent_chat_request(
                &self.config.chat_channel_id,
                &session_id,
                chat_defaults::RECENT_CHAT_DEFAULT_COUNT,
            );
            (
                request,
                st.web_socket.clone().ok_or(ChatError::NotConnected)?,
            )
        };
        socket.send(&request).await
    }

    async fn fetch_recent_messages(&self, generation: u64) {
        if generation != self.lock().connection_generation {
            return;
        }
        if let Err(error) = self.request_recent_messages().await {
            tracing::warn!(%error, "Recent messages fetch failed");
        }
    }
}

/// 재연결 태스크가 어떤 경로로 끝나든(취소 포함) 자기 소유권만 해제한다 (Swift `defer`).
struct OwnerFinishGuard {
    weak: Weak<EngineInner>,
    owner: ReconnectionOwnerToken,
}

impl Drop for OwnerFinishGuard {
    fn drop(&mut self) {
        if let Some(inner) = self.weak.upgrade() {
            inner.lock().reconnection_owner.finish(self.owner);
        }
    }
}

/// 재연결 루프 — 소진 후에도 영구 포기하지 않고 장기 지연 뒤 정책을 리셋해 다시 시도한다.
async fn start_reconnection(
    weak: Weak<EngineInner>,
    generation: u64,
    owner: ReconnectionOwnerToken,
) {
    let _guard = OwnerFinishGuard {
        weak: weak.clone(),
        owner,
    };
    loop {
        let Some(inner) = weak.upgrade() else { return };
        {
            let st = inner.lock();
            if generation != st.connection_generation
                || !st.reconnection_owner.owns(owner)
                || st.is_manual_disconnect
            {
                return;
            }
            // `Reconnecting` 을 상태보다 먼저 — 받는 쪽(뷰모델·화면)이 `Reconnecting` 을 받으면 시도 번호 없는
            // 상태로 덮어쓴다. 예전엔 그 순서가 반대라 '재연결 중 (1)' 의 번호가 곧바로 지워졌다.
            inner.emit(ChatEngineEvent::Reconnecting);
        }

        let weak_attempt = weak.clone();
        let result = inner
            .reconnection
            .execute_reconnection_observed(
                move |attempt, _delay| {
                    // 시도마다 번호를 올려 알린다 — 예전엔 열 번을 다시 시도해도 늘 '(1)' 이었다.
                    let Some(inner) = weak_attempt.upgrade() else {
                        return;
                    };
                    let mut st = inner.lock();
                    if generation != st.connection_generation
                        || !st.reconnection_owner.owns(owner)
                        || st.is_manual_disconnect
                    {
                        return;
                    }
                    let attempt = attempt.max(1);
                    inner.update_connection_state(
                        &mut st,
                        ChatConnectionState::Reconnecting { attempt },
                    );
                },
                || {
                    let inner = inner.clone();
                    async move {
                        if generation != inner.lock().connection_generation {
                            return Err(ChatError::Cancelled);
                        }
                        inner.establish_connection(generation).await
                    }
                },
            )
            .await;

        match result {
            Ok(()) => {
                let mut st = inner.lock();
                let nonce = st.connect_ack_state.nonce();
                if st
                    .reconnection_owner
                    .consume_pending_reconnect(owner, nonce)
                {
                    tracing::info!(
                        "Connection closed during reconnect completion; continuing retry loop"
                    );
                    continue;
                }
                return;
            }
            Err(ChatError::Cancelled) => return,
            Err(_) => {
                tracing::error!("Reconnection exhausted — retrying after long-delay window");
                {
                    // 여기서 `Reconnecting` 이벤트를 내지 않는다 — 실패 상태가 보여야 수동 재연결 버튼이 뜬다.
                    let mut st = inner.lock();
                    inner.update_connection_state(
                        &mut st,
                        ChatConnectionState::Failed {
                            reason: "재연결 실패 — 잠시 후 자동으로 다시 시도합니다".into(),
                        },
                    );
                }
                let delay = secs(exhausted_retry_delay_with_jitter(
                    inner.config.exhausted_retry_delay,
                ));
                let wake = inner.exhausted_wake.clone();
                drop(inner);
                // 깨움([`ChatEngine::nudge`])이 오면 남은 대기를 건너뛰고 정책을 리셋해 바로 다시 시도한다.
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    _ = wake.notified() => {
                        tracing::info!("Exhausted-retry wait woken — retrying now");
                    }
                }
                let Some(inner) = weak.upgrade() else { return };
                {
                    let st = inner.lock();
                    if generation != st.connection_generation
                        || !st.reconnection_owner.owns(owner)
                        || st.is_manual_disconnect
                    {
                        return;
                    }
                }
                inner.reconnection.reset();
            }
        }
    }
}
