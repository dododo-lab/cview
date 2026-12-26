//! WebSocket 연결 관리자. 원본: `Sources/CViewChat/WebSocketService.swift`.
//!
//! Swift 는 `URLSessionWebSocketTask` + actor 였다. 여기서는 `tokio-tungstenite` 와
//! `Mutex` 로 보호되는 공유 상태 + 수신/핑 태스크로 옮겼다.
//!
//! 유지한 계약:
//! - `connect()` 는 **HTTP 101 Upgrade 완료**까지 기다린다(상한 `open_timeout`). 실패한 연결은
//!   `Connected` 상태를 거치지 않는다.
//! - 연결 시도마다 nonce 토큰([`WebSocketAttemptState`])을 발급하고, 늦게 돌아온 구 시도의
//!   수신·핑·종료 신호는 토큰이 현재가 아니면 상태를 바꾸지 못한다.
//! - 핑은 `ping_interval`(백그라운드면 2배)마다 control ping 을 보내고 10초 안에 pong 이 없으면
//!   2초 뒤 1회 재시도, 다시 실패하면 연결 실패로 처리한다.
//! - 핑 생략: 마지막 수신 이후가 핑 간격보다 짧으면 핑을 보내지 않고 남은 시간만큼 더 잔다 — 수신이 이어지면
//!   읽기 경로가 살아 있다는 증거다([`ping_skip_remaining`]).
//! - 깨움 확인([`WebSocketService::probe`]): 잠자기·네트워크 전환 뒤 즉시 핑 한 번(pong 대기 4초)을 보내 반쯤 열린
//!   연결을 빨리 끊는다. macOS 의 tokio 타이머·`Instant` 는 잠든 시간을 세지 않아 정기 핑·watchdog 만으로는 깨어난
//!   뒤 최대 1분 넘게 죽은 연결을 못 알아챘다.
//!
//! 바뀐 점:
//! - `PowerAwareInterval.scaled`(배터리일 때 1.5배)는 플랫폼 전원 감시가 없으므로 적용하지
//!   않는다(AC 기준값). [`WebSocketService::effective_ping_interval`] 은 배율 입력을 그대로 받는다.
//! - Swift 가 `httpAdditionalHeaders` 에 넣던 `Connection: keep-alive` 는 WebSocket 업그레이드의
//!   `Connection: Upgrade` 를 덮어 핸드셰이크를 깨므로 보내지 않는다(URLSession 도 실제로는
//!   덮어쓴다). `Keep-Alive` 헤더는 그대로 보낸다.

use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Bytes, Message, Utf8Bytes};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::constants::{common_headers, secs, ws_defaults};
use crate::error::{ChatError, ChatResult};

// MARK: - 순수 상태 (시도 토큰)

/// 연결 시도 하나의 식별자.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct WebSocketConnectionAttemptToken {
    pub nonce: u64,
}

/// 핑 타이머 하나의 식별자.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct WebSocketPingAttemptToken {
    pub connection: WebSocketConnectionAttemptToken,
    pub nonce: u64,
}

/// 업그레이드 대기 상태.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebSocketOpenAttemptState {
    Pending,
    Opened,
    Failed,
}

/// 업그레이드 대기에서 깨어났을 때의 판정.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebSocketOpenResumeDisposition {
    Connected,
    ConnectionFailed(String),
    Cancelled,
}

/// 전송 완료 시점의 판정.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebSocketSendResumeDisposition {
    Sent,
    NotConnected,
}

/// 백그라운드 모드 정책 (revision 이 큰 것이 이긴다).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackgroundModePolicy {
    pub enabled: bool,
    pub revision: u64,
}

/// 최신 정책만 적용하는 상태.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BackgroundModePolicyState {
    policy: Option<BackgroundModePolicy>,
}

impl BackgroundModePolicyState {
    pub fn policy(&self) -> Option<BackgroundModePolicy> {
        self.policy
    }

    /// 더 새로운 revision 이면 적용하고 `true`.
    pub fn apply(&mut self, candidate: BackgroundModePolicy) -> bool {
        if let Some(policy) = self.policy
            && candidate.revision <= policy.revision
        {
            return false;
        }
        self.policy = Some(candidate);
        true
    }
}

/// reconnect / open timeout / ping timer 교체를 구분하는 순수 상태.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WebSocketAttemptState {
    connection_nonce: u64,
    ping_nonce: u64,
    open_state: WebSocketOpenAttemptState,
    failed_connection_attempt: Option<WebSocketConnectionAttemptToken>,
}

impl Default for WebSocketAttemptState {
    fn default() -> Self {
        Self {
            connection_nonce: 0,
            ping_nonce: 0,
            open_state: WebSocketOpenAttemptState::Failed,
            failed_connection_attempt: None,
        }
    }
}

impl WebSocketAttemptState {
    pub fn begin_connection(&mut self) -> WebSocketConnectionAttemptToken {
        self.connection_nonce = self.connection_nonce.wrapping_add(1);
        self.ping_nonce = self.ping_nonce.wrapping_add(1);
        self.open_state = WebSocketOpenAttemptState::Pending;
        self.failed_connection_attempt = None;
        WebSocketConnectionAttemptToken {
            nonce: self.connection_nonce,
        }
    }

    pub fn invalidate_connection(
        &mut self,
        failed_attempt: Option<WebSocketConnectionAttemptToken>,
    ) {
        self.connection_nonce = self.connection_nonce.wrapping_add(1);
        self.ping_nonce = self.ping_nonce.wrapping_add(1);
        self.open_state = WebSocketOpenAttemptState::Failed;
        self.failed_connection_attempt = failed_attempt;
    }

    pub fn current_connection(&self) -> WebSocketConnectionAttemptToken {
        WebSocketConnectionAttemptToken {
            nonce: self.connection_nonce,
        }
    }

    pub fn is_current(&self, token: WebSocketConnectionAttemptToken) -> bool {
        token.nonce == self.connection_nonce
    }

    pub fn mark_opened(&mut self, token: WebSocketConnectionAttemptToken) -> bool {
        if !self.is_current(token) || self.open_state != WebSocketOpenAttemptState::Pending {
            return false;
        }
        self.open_state = WebSocketOpenAttemptState::Opened;
        true
    }

    pub fn mark_open_failed(&mut self, token: WebSocketConnectionAttemptToken) -> bool {
        if !self.is_current(token) || self.open_state != WebSocketOpenAttemptState::Pending {
            return false;
        }
        self.open_state = WebSocketOpenAttemptState::Failed;
        true
    }

    pub fn is_open(&self, token: WebSocketConnectionAttemptToken) -> bool {
        self.is_current(token) && self.open_state == WebSocketOpenAttemptState::Opened
    }

    pub fn is_open_pending(&self, token: WebSocketConnectionAttemptToken) -> bool {
        self.is_current(token) && self.open_state == WebSocketOpenAttemptState::Pending
    }

    pub fn owns_failure(&self, token: WebSocketConnectionAttemptToken) -> bool {
        self.failed_connection_attempt == Some(token)
    }

    pub fn begin_ping(&mut self) -> WebSocketPingAttemptToken {
        self.ping_nonce = self.ping_nonce.wrapping_add(1);
        WebSocketPingAttemptToken {
            connection: self.current_connection(),
            nonce: self.ping_nonce,
        }
    }

    pub fn is_current_ping(&self, token: WebSocketPingAttemptToken) -> bool {
        self.is_current(token.connection) && token.nonce == self.ping_nonce
    }
}

// MARK: - 공개 타입

/// 연결 상태.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebSocketState {
    Disconnected,
    Connecting,
    Connected,
    Disconnecting,
    Failed(String),
}

impl WebSocketState {
    fn is_live(&self) -> bool {
        matches!(self, Self::Connected | Self::Connecting)
    }
}

/// 수신 메시지. tungstenite 가 받은 버퍼(UTF-8 검사를 마친 `Utf8Bytes`·`Bytes`)를 그대로 넘긴다 — 메시지마다
/// `String`·`Vec` 으로 다시 복사하지 않는다(소비자는 `text_value()` 로 `&str` 만 빌려 파싱한다).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebSocketMessage {
    Text(Utf8Bytes),
    Data(Bytes),
}

impl WebSocketMessage {
    pub fn text_value(&self) -> Option<&str> {
        match self {
            Self::Text(t) => Some(t.as_str()),
            Self::Data(_) => None,
        }
    }

    pub fn data_value(&self) -> Option<&[u8]> {
        match self {
            Self::Data(d) => Some(d),
            Self::Text(_) => None,
        }
    }
}

/// 연결 설정.
#[derive(Clone)]
pub struct WebSocketConfiguration {
    pub url: String,
    pub ping_interval: f64,
    pub max_message_size: usize,
    /// 추가 헤더 (쿠키 `NID_AUT`/`NID_SES` 등).
    pub http_headers: Vec<(String, String)>,
    /// HTTP 101 Upgrade 완료 대기 상한 (초).
    pub open_timeout: f64,
}

/// 헤더는 이름만 — 로그인 쿠키가 진단 글에 남지 않게.
impl std::fmt::Debug for WebSocketConfiguration {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let headers: Vec<&str> = self.http_headers.iter().map(|(n, _)| n.as_str()).collect();
        f.debug_struct("WebSocketConfiguration")
            .field("url", &self.url)
            .field("ping_interval", &self.ping_interval)
            .field("max_message_size", &self.max_message_size)
            .field("http_headers", &headers)
            .field("open_timeout", &self.open_timeout)
            .finish()
    }
}

impl WebSocketConfiguration {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            ping_interval: ws_defaults::PING_INTERVAL,
            max_message_size: ws_defaults::MAX_MESSAGE_SIZE,
            http_headers: Vec::new(),
            open_timeout: ws_defaults::OPEN_TIMEOUT,
        }
    }
}

/// 엔진 watchdog 이 쓰는 transport 생존 스냅샷.
#[derive(Debug, Clone, Copy)]
pub(crate) struct TransportLiveness {
    pub last_activity: Instant,
    pub ping_interval: f64,
}

// MARK: - 서비스

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;
type WsSink = Arc<tokio::sync::Mutex<SplitSink<WsStream, Message>>>;

struct Shared {
    state: WebSocketState,
    attempt: WebSocketAttemptState,
    background: BackgroundModePolicyState,
    last_transport_activity: Instant,
    scheduled_ping_interval: f64,
    sink: Option<WsSink>,
    receive_task: Option<JoinHandle<()>>,
    ping_task: Option<JoinHandle<()>>,
    /// 깨움 확인 핑의 답을 기다리는 중인가([`WebSocketService::probe`]).
    probing: bool,
    /// 업그레이드 대기자를 깨우는 신호 (Swift `openContinuation`).
    open_waiter: Option<oneshot::Sender<ChatError>>,
    /// 진행 중인 control ping 의 pong 대기자.
    pending_pong: Option<oneshot::Sender<()>>,
}

/// 아직 처리하지 못한 수신 메시지의 상한 — 처리가 밀리면 소켓 읽기를 멈춰 서버가 천천히 보내게 한다(TCP 배압). 버리지 않는다.
const MESSAGE_QUEUE: usize = 1024;

struct Inner {
    config: WebSocketConfiguration,
    weak_self: Weak<Inner>,
    shared: Mutex<Shared>,
    msg_tx: mpsc::Sender<WebSocketMessage>,
    msg_rx: Mutex<Option<mpsc::Receiver<WebSocketMessage>>>,
    state_tx: mpsc::UnboundedSender<WebSocketState>,
    state_rx: Mutex<Option<mpsc::UnboundedReceiver<WebSocketState>>>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        let shared = self.shared.get_mut().unwrap_or_else(|e| e.into_inner());
        if let Some(t) = shared.ping_task.take() {
            t.abort();
        }
        if let Some(t) = shared.receive_task.take() {
            t.abort();
        }
    }
}

/// WebSocket 연결 관리자. 복제본은 같은 연결을 가리킨다(Swift actor 참조와 같다).
#[derive(Clone)]
pub struct WebSocketService {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for WebSocketService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebSocketService")
            .field("url", &self.inner.config.url)
            .finish()
    }
}

impl WebSocketService {
    pub fn new(config: WebSocketConfiguration) -> Self {
        let (msg_tx, msg_rx) = mpsc::channel(MESSAGE_QUEUE);
        let (state_tx, state_rx) = mpsc::unbounded_channel();
        let scheduled = Self::effective_ping_interval(config.ping_interval, false);
        let inner = Arc::new_cyclic(|weak| Inner {
            config,
            weak_self: weak.clone(),
            shared: Mutex::new(Shared {
                state: WebSocketState::Disconnected,
                attempt: WebSocketAttemptState::default(),
                background: BackgroundModePolicyState::default(),
                last_transport_activity: Instant::now(),
                scheduled_ping_interval: scheduled,
                sink: None,
                receive_task: None,
                ping_task: None,
                probing: false,
                open_waiter: None,
                pending_pong: None,
            }),
            msg_tx,
            msg_rx: Mutex::new(Some(msg_rx)),
            state_tx,
            state_rx: Mutex::new(Some(state_rx)),
        });
        Self { inner }
    }

    /// 같은 서비스 인스턴스인가 (Swift `===`).
    pub fn ptr_eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }

    pub fn configuration(&self) -> &WebSocketConfiguration {
        &self.inner.config
    }

    pub fn state(&self) -> WebSocketState {
        self.inner.lock().state.clone()
    }

    /// 수신 메시지 스트림. 생성 시점부터 [`MESSAGE_QUEUE`] 개까지 버퍼링되며 한 번만 꺼낼 수 있다.
    pub fn take_messages(&self) -> Option<mpsc::Receiver<WebSocketMessage>> {
        self.inner
            .msg_rx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    /// 상태 변화 스트림. 한 번만 꺼낼 수 있다.
    pub fn take_state_changes(&self) -> Option<mpsc::UnboundedReceiver<WebSocketState>> {
        self.inner
            .state_rx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    /// 전원 배율까지 적용된 base 를 foreground/background 스케줄로 정규화한다.
    pub fn effective_ping_interval(scaled_base: f64, is_background_mode: bool) -> f64 {
        scaled_base * if is_background_mode { 2.0 } else { 1.0 }
    }

    /// 전송 완료 시점에 그 전송이 여전히 현재 연결에 귀속되는가.
    pub fn send_resume_disposition(
        attempt: WebSocketConnectionAttemptToken,
        attempt_state: &WebSocketAttemptState,
        state: &WebSocketState,
        socket_matches: bool,
    ) -> WebSocketSendResumeDisposition {
        if socket_matches && attempt_state.is_open(attempt) && *state == WebSocketState::Connected {
            WebSocketSendResumeDisposition::Sent
        } else {
            WebSocketSendResumeDisposition::NotConnected
        }
    }

    /// 업그레이드 대기에서 깨어났을 때의 판정.
    pub fn open_resume_disposition(
        attempt: WebSocketConnectionAttemptToken,
        attempt_state: &WebSocketAttemptState,
        state: &WebSocketState,
    ) -> WebSocketOpenResumeDisposition {
        if attempt_state.is_open(attempt) && *state == WebSocketState::Connected {
            return WebSocketOpenResumeDisposition::Connected;
        }
        if attempt_state.owns_failure(attempt)
            && let WebSocketState::Failed(reason) = state
        {
            return WebSocketOpenResumeDisposition::ConnectionFailed(reason.clone());
        }
        WebSocketOpenResumeDisposition::Cancelled
    }

    pub(crate) fn transport_liveness(&self) -> TransportLiveness {
        let s = self.inner.lock();
        TransportLiveness {
            last_activity: s.last_transport_activity,
            ping_interval: s.scheduled_ping_interval,
        }
    }

    /// 서버에 연결한다. 업그레이드가 끝나야 `Ok` — 실패하면 아무것도 남기지 않는다.
    pub async fn connect(&self) -> ChatResult<()> {
        let (attempt, cancel_rx) = {
            let mut s = self.inner.lock();
            match s.state {
                WebSocketState::Disconnected | WebSocketState::Failed(_) => {}
                ref other => {
                    tracing::warn!(state = ?other, "WebSocket already active");
                    return Ok(());
                }
            }
            let previous = s.attempt.current_connection();
            Inner::fail_open(&mut s, ChatError::Cancelled, previous);
            abort(&mut s.ping_task);
            abort(&mut s.receive_task);
            let attempt = s.attempt.begin_connection();
            self.inner.update_state(&mut s, WebSocketState::Connecting);
            s.sink = None;
            s.pending_pong = None;
            let (tx, rx) = oneshot::channel();
            s.open_waiter = Some(tx);
            (attempt, rx)
        };

        let request = match self.build_request() {
            Ok(r) => r,
            Err(e) => {
                self.inner.handle_disconnection(e.clone(), attempt);
                return Err(e);
            }
        };
        let ws_config = WebSocketConfig::default()
            .max_message_size(Some(self.inner.config.max_message_size))
            .max_frame_size(Some(self.inner.config.max_message_size))
            // 기본값(128KiB)은 연결마다 미리 잡힌다 — 채팅 글은 작아 16KiB 면 되고, 더 큰 프레임은 나눠 읽는다.
            .read_buffer_size(16 * 1024);
        let open_timeout = secs(self.inner.config.open_timeout);

        let result: ChatResult<WsStream> = tokio::select! {
            r = tokio::time::timeout(
                open_timeout,
                // Nagle 끄기 — 짧은 채팅·pong 프레임이 ACK 를 기다리며 최대 수백 ms 묶이지 않게.
                tokio_tungstenite::connect_async_tls_with_config(request, Some(ws_config), true, tls_connector()),
            ) => match r {
                Ok(Ok((stream, _response))) => Ok(stream),
                Ok(Err(e)) => Err(ChatError::ConnectionFailed(e.to_string())),
                Err(_) => Err(ChatError::ConnectionFailed("WebSocket 업그레이드 시간 초과".into())),
            },
            e = cancel_rx => Err(e.unwrap_or(ChatError::Cancelled)),
        };

        match result {
            Ok(stream) => {
                let mut s = self.inner.lock();
                // 업그레이드 완료 — 여기가 유일한 `Connected` 선언 지점.
                if s.state == WebSocketState::Connecting && s.attempt.mark_opened(attempt) {
                    s.open_waiter = None;
                    s.last_transport_activity = Instant::now();
                    self.inner.update_state(&mut s, WebSocketState::Connected);
                    let (sink, stream) = stream.split();
                    s.sink = Some(Arc::new(tokio::sync::Mutex::new(sink)));
                    let weak = self.inner.weak_self.clone();
                    s.receive_task = Some(tokio::spawn(receive_loop(weak, attempt, stream)));
                    self.inner.start_ping_timer(&mut s, attempt);
                    tracing::debug!("WebSocket connected");
                    Ok(())
                } else {
                    let disposition = Self::open_resume_disposition(attempt, &s.attempt, &s.state);
                    drop(s);
                    drop(stream);
                    match disposition {
                        WebSocketOpenResumeDisposition::Connected => Ok(()),
                        WebSocketOpenResumeDisposition::ConnectionFailed(reason) => {
                            Err(ChatError::ConnectionFailed(reason))
                        }
                        WebSocketOpenResumeDisposition::Cancelled => Err(ChatError::Cancelled),
                    }
                }
            }
            Err(error) => {
                // 업그레이드 실패 — 이미 정리됐다면 상태 가드에 걸려 무해한 no-op.
                self.inner.handle_disconnection(error.clone(), attempt);
                Err(error)
            }
        }
    }

    fn build_request(
        &self,
    ) -> ChatResult<tokio_tungstenite::tungstenite::handshake::client::Request> {
        let mut request = self
            .inner
            .config
            .url
            .as_str()
            .into_client_request()
            .map_err(|e| ChatError::ConnectionFailed(e.to_string()))?;
        let headers = request.headers_mut();
        headers.insert(
            "Origin",
            HeaderValue::from_static(common_headers::CHZZK_ORIGIN),
        );
        headers.insert(
            "User-Agent",
            HeaderValue::from_static(common_headers::CHROME_USER_AGENT),
        );
        headers.insert(
            "Keep-Alive",
            HeaderValue::from_static(ws_defaults::KEEP_ALIVE_HEADER),
        );
        for (key, value) in &self.inner.config.http_headers {
            let name = tokio_tungstenite::tungstenite::http::HeaderName::from_bytes(key.as_bytes())
                .map_err(|e| ChatError::ConnectionFailed(e.to_string()))?;
            let value = HeaderValue::from_str(value)
                .map_err(|e| ChatError::ConnectionFailed(e.to_string()))?;
            headers.insert(name, value);
        }
        Ok(request)
    }

    /// 연결을 닫는다. 업그레이드 대기 중이면 그 대기를 먼저 끊는다.
    pub async fn disconnect(&self) {
        let sink = {
            let mut s = self.inner.lock();
            let current = s.attempt.current_connection();
            Inner::fail_open(&mut s, ChatError::Cancelled, current);
            if !s.state.is_live() {
                return;
            }
            s.attempt.invalidate_connection(None);
            self.inner
                .update_state(&mut s, WebSocketState::Disconnecting);
            abort(&mut s.ping_task);
            abort(&mut s.receive_task);
            s.pending_pong = None;
            let sink = s.sink.take();
            self.inner
                .update_state(&mut s, WebSocketState::Disconnected);
            sink
        };
        if let Some(sink) = sink {
            // goingAway close frame — 최선 노력, 짧은 상한.
            let _ = tokio::time::timeout(Duration::from_secs(1), async move {
                let mut sink = sink.lock().await;
                let frame = CloseFrame {
                    code: CloseCode::Away,
                    reason: "".into(),
                };
                let _ = sink.send(Message::Close(Some(frame))).await;
                let _ = sink.close().await;
            })
            .await;
        }
        tracing::debug!("WebSocket disconnected");
    }

    /// 텍스트 프레임을 보낸다.
    pub async fn send(&self, text: &str) -> ChatResult<()> {
        let (attempt, sink) = {
            let s = self.inner.lock();
            let attempt = s.attempt.current_connection();
            match (&s.state, s.attempt.is_open(attempt), &s.sink) {
                (WebSocketState::Connected, true, Some(sink)) => (attempt, sink.clone()),
                _ => return Err(ChatError::NotConnected),
            }
        };
        // 상한 없이 기다리면 반쯤 죽은 TCP(보내기 버퍼가 찬 채 응답 없음)에서 전송·핑이 몇 분씩 멈춰, 채팅 입력이
        // '보내는 중'에 묶이고 핑 실패 판정도 오지 않았다. 상한을 넘기면 이 연결을 실패로 보고 재연결에 맡긴다.
        let write = async { sink.lock().await.send(Message::Text(text.into())).await };
        let Ok(result) = tokio::time::timeout(secs(ws_defaults::SEND_TIMEOUT), write).await else {
            self.inner.handle_disconnection(
                ChatError::ConnectionFailed("전송 시간 초과".into()),
                attempt,
            );
            return Err(ChatError::SendFailed("전송 시간 초과".into()));
        };
        let disposition = {
            let s = self.inner.lock();
            let matches = s.sink.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, &sink));
            Self::send_resume_disposition(attempt, &s.attempt, &s.state, matches)
        };
        match (result, disposition) {
            (_, WebSocketSendResumeDisposition::NotConnected) => Err(ChatError::NotConnected),
            (Err(e), WebSocketSendResumeDisposition::Sent) => {
                // [60차] 원문(tungstenite 영어 문구·os error)은 기록에만 — 예전엔 "IO error: Broken pipe (os error 32)" 가
                //   그대로 채팅 입력창 배너·토스트에 떴다.
                tracing::warn!("WebSocket send failed: {e}");
                Err(ChatError::SendFailed("연결이 끊어졌습니다".into()))
            }
            (Ok(()), WebSocketSendResumeDisposition::Sent) => {
                tracing::debug!(chars = text.chars().count(), "Sent");
                Ok(())
            }
        }
    }

    /// 백그라운드 모드 전환 — 핑 주기를 2배로.
    pub fn set_background_mode(&self, enabled: bool) {
        let next_revision = {
            let s = self.inner.lock();
            s.background
                .policy()
                .map_or(0, |p| p.revision.wrapping_add(1))
        };
        self.set_background_mode_policy(BackgroundModePolicy {
            enabled,
            revision: next_revision,
        });
    }

    /// revision 이 더 새로운 정책만 적용한다.
    pub(crate) fn set_background_mode_policy(&self, policy: BackgroundModePolicy) {
        let mut s = self.inner.lock();
        let previous = s.background.policy().is_some_and(|p| p.enabled);
        if !s.background.apply(policy) || previous == policy.enabled {
            return;
        }
        if s.state == WebSocketState::Connected {
            let current = s.attempt.current_connection();
            self.inner.start_ping_timer(&mut s, current);
        }
    }

    pub fn is_background_mode(&self) -> bool {
        self.inner
            .lock()
            .background
            .policy()
            .is_some_and(|p| p.enabled)
    }

    /// 깨움 확인 — 연결 상태면 진행 중인 핑 타이머를 갈아 끼우고 **즉시** 핑 한 번을 보낸다(pong 대기
    /// [`ws_defaults::PROBE_PONG_TIMEOUT`], 실패하면 평소처럼 1회 재시도 뒤 연결 실패). 핑 생략도 하지 않는다 —
    /// 잠든 동안 `Instant` 가 멈춰 마지막 수신이 방금처럼 보이기 때문이다. 확인이 끝나면 평소 주기로 돌아간다.
    /// 연결돼 있지 않으면 아무것도 하지 않고 `false`. tokio 런타임 안에서 불러야 한다.
    pub fn probe(&self) -> bool {
        if tokio::runtime::Handle::try_current().is_err() {
            tracing::warn!("WebSocket probe called outside a tokio runtime — ignored");
            return false;
        }
        let mut s = self.inner.lock();
        if s.state != WebSocketState::Connected {
            return false;
        }
        let current = s.attempt.current_connection();
        if !s.attempt.is_open(current) {
            return false;
        }
        // 이미 확인하는 중이면 그대로 둔다 — 같은 소켓의 답을 기다리는 것이라 다시 물어도 더 알 것이 없는데, 다시 시작하면 처음부터
        // 세어 끊긴 것을 알아채는 때가 밀린다(회선이 바뀌며 복구 신호가 몇 초 사이에 두 번 온다).
        if s.probing {
            return true;
        }
        self.inner.spawn_ping_loop(&mut s, current, true)
    }
}

/// 핑 생략 판정 — 마지막 수신 뒤 `idle` 이 핑 주기 `period` 보다 짧으면 핑을 보내지 않고 더 잘 시간을 돌려준다.
/// 수신(채팅·서버 핑·pong)이 이어지는 동안은 읽기 경로가 살아 있으므로 control ping 을 아낀다. 너무 짧게 깨어나
/// 헛돌지 않도록 남은 시간이 1초보다 짧으면 바로 보낸다(`None`).
pub fn ping_skip_remaining(idle: Duration, period: Duration) -> Option<Duration> {
    let remaining = period.checked_sub(idle)?;
    (remaining >= Duration::from_secs(1)).then_some(remaining)
}

fn abort(task: &mut Option<JoinHandle<()>>) {
    if let Some(t) = task.take() {
        t.abort();
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, Shared> {
        self.shared.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn update_state(&self, s: &mut Shared, state: WebSocketState) {
        s.state = state.clone();
        let _ = self.state_tx.send(state);
    }

    /// 업그레이드 대기를 포기시킨다. 현재 시도가 아직 pending 일 때만.
    fn fail_open(s: &mut Shared, error: ChatError, expected: WebSocketConnectionAttemptToken) {
        if !s.attempt.mark_open_failed(expected) {
            return;
        }
        if let Some(tx) = s.open_waiter.take() {
            let _ = tx.send(error);
        }
    }

    fn start_ping_timer(&self, s: &mut Shared, connection: WebSocketConnectionAttemptToken) {
        self.spawn_ping_loop(s, connection, false);
    }

    /// 핑 타이머를 (다시) 띄운다. `probe_first` 면 첫 핑을 기다리지 않고 바로, 짧은 pong 대기로 보낸다.
    fn spawn_ping_loop(
        &self,
        s: &mut Shared,
        connection: WebSocketConnectionAttemptToken,
        probe_first: bool,
    ) -> bool {
        if !s.attempt.is_current(connection) || s.state != WebSocketState::Connected {
            return false;
        }
        abort(&mut s.ping_task);
        let ping_attempt = s.attempt.begin_ping();
        let background = s.background.policy().is_some_and(|p| p.enabled);
        let interval =
            WebSocketService::effective_ping_interval(self.config.ping_interval, background);
        s.scheduled_ping_interval = interval;
        s.probing = probe_first;
        s.ping_task = Some(tokio::spawn(ping_loop(
            self.weak_self.clone(),
            interval,
            ping_attempt,
            probe_first,
        )));
        true
    }

    /// 마지막 수신(아무 프레임·pong) 뒤 지난 시간.
    fn idle_since_last_activity(&self) -> Duration {
        self.lock().last_transport_activity.elapsed()
    }

    fn is_current_ping(&self, attempt: WebSocketPingAttemptToken) -> bool {
        self.lock().attempt.is_current_ping(attempt)
    }

    /// 깨움 확인에 답이 왔다 — 다음 깨움은 다시 확인한다.
    fn finish_probe(&self, attempt: WebSocketPingAttemptToken) {
        let mut s = self.lock();
        if s.attempt.is_current_ping(attempt) {
            s.probing = false;
        }
    }

    fn handle_disconnection(&self, error: ChatError, attempt: WebSocketConnectionAttemptToken) {
        let mut s = self.lock();
        // 상태 가드보다 먼저 대기를 끊는다.
        Self::fail_open(&mut s, error.clone(), attempt);
        if !s.attempt.is_current(attempt) || !s.state.is_live() {
            return;
        }
        s.attempt.invalidate_connection(Some(attempt));
        abort(&mut s.ping_task);
        abort(&mut s.receive_task);
        s.sink = None;
        s.pending_pong = None;
        self.update_state(&mut s, WebSocketState::Failed(error.to_string()));
        tracing::warn!(%error, "WebSocket disconnected due to error");
    }

    fn handle_server_close(&self, attempt: WebSocketConnectionAttemptToken, code: Option<u16>) {
        {
            let s = self.lock();
            if !s.attempt.is_current(attempt) || !s.state.is_live() {
                return;
            }
        }
        tracing::info!(?code, "WS server close frame received");
        self.handle_disconnection(
            ChatError::ConnectionFailed("네트워크 연결이 끊어졌습니다".into()),
            attempt,
        );
    }

    /// control ping 을 보내고 pong 을 기다린다 (`pong_timeout` 상한 — 평소 10초, 깨움 확인 4초).
    async fn send_ping(
        &self,
        attempt: WebSocketPingAttemptToken,
        pong_timeout: Duration,
    ) -> ChatResult<()> {
        let (sink, rx) = {
            let mut s = self.lock();
            if !s.attempt.is_current_ping(attempt) || s.state != WebSocketState::Connected {
                return Err(ChatError::Cancelled);
            }
            let Some(sink) = s.sink.clone() else {
                return Err(ChatError::Cancelled);
            };
            let (tx, rx) = oneshot::channel();
            s.pending_pong = Some(tx);
            (sink, rx)
        };

        let write = async { sink.lock().await.send(Message::Ping(Bytes::new())).await };
        match tokio::time::timeout(secs(ws_defaults::SEND_TIMEOUT), write).await {
            Ok(r) => r.map_err(|e| ChatError::ConnectionFailed(e.to_string()))?,
            // 핑 프레임조차 내보내지 못하면 pong 을 기다릴 것도 없다 — ping_loop 가 재시도 뒤 연결을 닫는다.
            Err(_) => return Err(ChatError::ConnectionFailed("핑 전송 시간 초과".into())),
        }

        match tokio::time::timeout(pong_timeout, rx).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => return Err(ChatError::Cancelled),
            Err(_) => {
                return Err(ChatError::ConnectionFailed(
                    "요청 시간이 초과되었습니다".into(),
                ));
            }
        }

        // pong 은 서버 생존 증명이다. 그 사이 소켓이 바뀌었다면 새 연결의 watchdog 을 연장하지 않는다.
        let mut s = self.lock();
        let same_socket = s.sink.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, &sink));
        if !s.attempt.is_current_ping(attempt)
            || s.state != WebSocketState::Connected
            || !same_socket
        {
            return Err(ChatError::Cancelled);
        }
        s.last_transport_activity = Instant::now();
        Ok(())
    }
}

async fn receive_loop(
    weak: Weak<Inner>,
    attempt: WebSocketConnectionAttemptToken,
    mut stream: SplitStream<WsStream>,
) {
    loop {
        let next = stream.next().await;
        let Some(inner) = weak.upgrade() else { break };
        match next {
            Some(Ok(message)) => {
                {
                    let mut s = inner.lock();
                    if !s.attempt.is_current(attempt) {
                        break;
                    }
                    s.last_transport_activity = Instant::now();
                    if let Message::Pong(_) = message
                        && let Some(tx) = s.pending_pong.take()
                    {
                        let _ = tx.send(());
                    }
                }
                let received = match message {
                    Message::Text(text) => {
                        cview_core::utils::traffic::add_received(text.len());
                        WebSocketMessage::Text(text)
                    }
                    Message::Binary(data) => {
                        cview_core::utils::traffic::add_received(data.len());
                        WebSocketMessage::Data(data)
                    }
                    Message::Close(frame) => {
                        inner.handle_server_close(attempt, frame.map(|f| u16::from(f.code)));
                        break;
                    }
                    // Ping 에는 tungstenite 가 자동으로 pong 을 보낸다.
                    Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => continue,
                };
                // 자리가 날 때까지 기다리는 동안 서비스를 붙들지 않는다 — 놓아 버린 서비스가 이 태스크를 끝낼 수 있게.
                let queue = inner.msg_tx.clone();
                drop(inner);
                let _ = queue.send(received).await;
            }
            Some(Err(error)) => {
                if !inner.lock().attempt.is_current(attempt) {
                    break;
                }
                tracing::warn!(%error, "WS receive error");
                inner.handle_disconnection(ChatError::ConnectionFailed(error.to_string()), attempt);
                break;
            }
            None => {
                inner.handle_disconnection(
                    ChatError::ConnectionFailed("네트워크 연결이 끊어졌습니다".into()),
                    attempt,
                );
                break;
            }
        }
    }
    tracing::debug!("WS receive loop ended");
}

async fn ping_loop(
    weak: Weak<Inner>,
    interval: f64,
    attempt: WebSocketPingAttemptToken,
    probe_first: bool,
) {
    let period = secs(interval);
    // 깨움 확인이면 첫 핑을 기다리지 않고, 생략하지 않으며, pong 대기를 짧게 한다.
    let mut probing = probe_first;
    let mut wait = if probe_first { Duration::ZERO } else { period };
    loop {
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
        wait = period;
        let Some(inner) = weak.upgrade() else { return };
        if !inner.is_current_ping(attempt) {
            return;
        }
        if !probing {
            // 핑 생략 — 수신이 이어지면 남은 시간만큼 더 잔다.
            if let Some(remaining) = ping_skip_remaining(inner.idle_since_last_activity(), period) {
                wait = remaining;
                continue;
            }
        }
        let pong_timeout = secs(if probing {
            ws_defaults::PROBE_PONG_TIMEOUT
        } else {
            ws_defaults::PONG_TIMEOUT
        });
        let was_probing = probing;
        probing = false;
        match inner.send_ping(attempt, pong_timeout).await {
            Ok(()) => {
                if was_probing {
                    tracing::debug!("Wake probe ping succeeded");
                    inner.finish_probe(attempt);
                }
                continue;
            }
            Err(ChatError::Cancelled) => return,
            Err(_) => {}
        }
        if !inner.is_current_ping(attempt) {
            return;
        }
        // 일시적 네트워크 지터 대응 — 2초 뒤 1회 재시도.
        tracing::warn!(probe = was_probing, "Ping failed, retrying once...");
        drop(inner);
        tokio::time::sleep(Duration::from_secs(2)).await;
        let Some(inner) = weak.upgrade() else { return };
        if !inner.is_current_ping(attempt) {
            return;
        }
        match inner.send_ping(attempt, pong_timeout).await {
            Ok(()) => {
                tracing::info!("Ping retry succeeded");
                inner.finish_probe(attempt);
                continue;
            }
            Err(ChatError::Cancelled) => return,
            Err(error) => {
                // 구 ping 의 실패로 현재 소켓을 닫지 않는다.
                if !inner.is_current_ping(attempt) {
                    return;
                }
                inner.handle_disconnection(error, attempt.connection);
                return;
            }
        }
    }
}

/// 채팅 WebSocket TLS 설정 — 프로세스에 하나. 커넥터를 넘기지 않으면 tokio-tungstenite 가 연결(재연결)마다 OS 인증서
/// 저장소(키체인·CryptoAPI)를 다시 읽고 루트 저장소를 새로 만들었다(멀티채팅 8채널이면 8번, 끊길 때마다 또).
/// 인증서를 하나도 읽지 못하면 None — 라이브러리 기본 경로(예전과 같은 동작)로 둔다.
fn tls_connector() -> Option<tokio_tungstenite::Connector> {
    use std::sync::{Arc, OnceLock};
    static CONFIG: OnceLock<Option<Arc<rustls::ClientConfig>>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let loaded = rustls_native_certs::load_native_certs();
            if !loaded.errors.is_empty() {
                tracing::warn!("OS 루트 인증서 일부를 읽지 못했습니다: {:?}", loaded.errors);
            }
            let mut roots = rustls::RootCertStore::empty();
            let (added, _ignored) = roots.add_parsable_certificates(loaded.certs);
            if added == 0 {
                return None;
            }
            // 암호 공급자는 ring 으로 정한다 — 앱이 reqwest(rustls-tls)로 이미 쓰는 것. 기본 공급자에 맡기면
            // 기능 조합에 따라(이 크레이트만 빌드할 때) 정하지 못해 패닉한다.
            let config = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .ok()?
            .with_root_certificates(roots)
            .with_no_client_auth();
            Some(Arc::new(config))
        })
        .clone()
        .map(tokio_tungstenite::Connector::Rustls)
}

#[cfg(test)]
mod tls_tests {
    /// TLS 설정은 한 번만 만들어 모든 연결이 같은 것을 쓴다(연결마다 OS 인증서를 다시 읽지 않는다).
    #[test]
    fn tls_config_is_built_once_and_shared() {
        let a = super::tls_connector();
        let b = super::tls_connector();
        match (a, b) {
            (
                Some(tokio_tungstenite::Connector::Rustls(a)),
                Some(tokio_tungstenite::Connector::Rustls(b)),
            ) => assert!(std::sync::Arc::ptr_eq(&a, &b)),
            (None, None) => {} // OS 인증서가 없는 환경 — 라이브러리 기본 경로
            _ => panic!("두 번 부른 결과가 다르다"),
        }
    }
}
