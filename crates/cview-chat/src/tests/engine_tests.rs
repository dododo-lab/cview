//! 엔진 테스트 — `ChatEngineDedupeTests`, `ChatTokenRefreshTests`, `ChatEngineIntegrationTests`,
//! `ChatProtocolPrecisionTests` 의 엔진 부분.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use futures_util::FutureExt;

use cview_core::models::chat::{ChatConnectionState, ChatMessage, MessageType};

use crate::constants::chat_defaults;
use crate::engine::{
    ChatEngine, ChatEngineConfiguration, ChatEngineEvent, ChatEventStream, TokenProvider,
};
use crate::error::ChatError;
use crate::parser::ChatMessageParser;
use crate::protocol::ChatEvent;
use crate::reconnection::ReconnectionConfiguration;

fn make_engine(max_buffer: usize) -> ChatEngine {
    ChatEngine::new(
        ChatEngineConfiguration::new("test-channel", "token").max_message_buffer(max_buffer),
    )
}

fn test_config() -> ChatEngineConfiguration {
    ChatEngineConfiguration::new("test-channel-001", "test-access-token")
        .extra_token(Some("test-extra-token".into()))
        .uid(Some("test-uid".into()))
        .channel_id(Some("channel-id".into()))
        .server_url("wss://localhost:0/chat")
        .reconnection_config(ReconnectionConfiguration {
            initial_delay: 0.01,
            max_delay: 0.05,
            max_attempts: 3,
            backoff_multiplier: 1.5,
            jitter_factor: 0.0,
            ..ReconnectionConfiguration::default()
        })
}

fn msg(id: &str, text: &str) -> ChatMessage {
    ChatMessage::with_id(id, "n", text)
}

fn ids(engine: &ChatEngine) -> Vec<String> {
    engine.messages().into_iter().map(|m| m.id).collect()
}

/// `clearMessages()` 센티넬까지 쌓인 이벤트를 모은다 (타임아웃 의존 없음).
async fn drain_until_cleared(stream: &ChatEventStream) -> Vec<ChatEngineEvent> {
    let mut out = Vec::new();
    while let Some(event) = stream.recv().await {
        if event == ChatEngineEvent::MessagesCleared {
            break;
        }
        out.push(event);
    }
    out
}

// MARK: - Dedupe

#[test]
fn duplicate_ids_are_rejected() {
    let engine = make_engine(chat_defaults::MAX_MESSAGE_BUFFER);
    engine.append_messages(vec![msg("a", "hello"), msg("b", "hello")]);
    engine.append_messages(vec![
        msg("a", "hello"),
        msg("b", "hello"),
        msg("c", "hello"),
    ]);
    assert_eq!(ids(&engine), ["a", "b", "c"]);
}

#[test]
fn duplicates_within_one_batch_are_rejected() {
    let engine = make_engine(chat_defaults::MAX_MESSAGE_BUFFER);
    engine.append_messages(vec![
        msg("x", "hello"),
        msg("x", "hello"),
        msg("y", "hello"),
    ]);
    assert_eq!(ids(&engine), ["x", "y"]);
}

#[test]
fn empty_ids_bypass_dedupe() {
    let engine = make_engine(chat_defaults::MAX_MESSAGE_BUFFER);
    engine.append_messages(vec![msg("", "sys1"), msg("", "sys2")]);
    let contents: Vec<String> = engine.messages().into_iter().map(|m| m.content).collect();
    assert_eq!(contents, ["sys1", "sys2"]);
}

#[test]
fn trimmed_ids_can_be_re_added() {
    let max_buffer = 10;
    let engine = make_engine(max_buffer);
    let total = max_buffer + 256 + 5;
    engine.append_messages((0..total).map(|i| msg(&format!("m{i}"), "hello")).collect());
    let after = engine.messages();
    assert_eq!(after.len(), max_buffer);
    assert!(
        !after.iter().any(|m| m.id == "m0"),
        "트림이 일어나지 않았다"
    );

    engine.append_messages(vec![msg("m0", "재수신")]);
    let contents: Vec<String> = engine
        .messages()
        .into_iter()
        .filter(|m| m.id == "m0")
        .map(|m| m.content)
        .collect();
    assert_eq!(
        contents,
        ["재수신"],
        "트림으로 축출된 id 가 디듑 집합에 유령으로 남았다"
    );
}

#[test]
fn removed_id_can_be_re_added() {
    let engine = make_engine(chat_defaults::MAX_MESSAGE_BUFFER);
    engine.append_messages(vec![msg("del", "원본")]);
    engine.remove_message("del");
    assert!(engine.messages().is_empty());
    engine.append_messages(vec![msg("del", "재수신")]);
    let contents: Vec<String> = engine.messages().into_iter().map(|m| m.content).collect();
    assert_eq!(contents, ["재수신"]);
}

#[test]
fn cleared_ids_can_be_re_added() {
    let engine = make_engine(chat_defaults::MAX_MESSAGE_BUFFER);
    engine.append_messages(vec![msg("p", "hello"), msg("q", "hello")]);
    engine.clear_messages();
    assert!(engine.messages().is_empty());
    engine.append_messages(vec![msg("p", "hello"), msg("q", "hello")]);
    assert_eq!(ids(&engine), ["p", "q"]);
}

#[test]
fn order_is_preserved() {
    let engine = make_engine(chat_defaults::MAX_MESSAGE_BUFFER);
    engine.append_messages((0..20).map(|i| msg(&format!("o{i}"), "hello")).collect());
    let expected: Vec<String> = (0..20).map(|i| format!("o{i}")).collect();
    assert_eq!(ids(&engine), expected);
}

// MARK: - Token refresh

struct TokenStub {
    calls: Arc<AtomicUsize>,
    provider: TokenProvider,
}

fn token_stub(access: &str, extra: Option<&str>, should_fail: bool) -> TokenStub {
    let calls = Arc::new(AtomicUsize::new(0));
    let c = calls.clone();
    let access = access.to_owned();
    let extra = extra.map(str::to_owned);
    let provider: TokenProvider = Arc::new(move || {
        c.fetch_add(1, Ordering::SeqCst);
        let result = if should_fail {
            Err(ChatError::ConnectionFailed("token endpoint down".into()))
        } else {
            Ok((access.clone(), extra.clone()))
        };
        async move { result }.boxed()
    });
    TokenStub { calls, provider }
}

/// 재사용 창을 0 으로 — 시도마다 다시 받는 기존 계약을 검사한다(재사용은 아래 별도 테스트).
fn token_engine(provider: Option<TokenProvider>) -> ChatEngine {
    let mut config = ChatEngineConfiguration::new("test-chat-channel", "initial-token")
        .extra_token(Some("initial-extra".into()))
        .token_provider(provider);
    config.token_reuse_window = 0.0;
    ChatEngine::new(config)
}

#[tokio::test]
async fn first_attempt_does_not_refresh() {
    let stub = token_stub("refreshed", Some("refreshed-extra"), false);
    let engine = token_engine(Some(stub.provider.clone()));
    engine.refresh_tokens_if_needed(None).await;
    assert_eq!(stub.calls.load(Ordering::SeqCst), 0);
    assert_eq!(engine.current_access_token(), "initial-token");
    assert_eq!(
        engine.current_extra_token().as_deref(),
        Some("initial-extra")
    );
}

#[tokio::test]
async fn retries_refresh() {
    let stub = token_stub("refreshed", Some("refreshed-extra"), false);
    let engine = token_engine(Some(stub.provider.clone()));
    engine.refresh_tokens_if_needed(None).await;
    engine.refresh_tokens_if_needed(None).await;
    assert_eq!(stub.calls.load(Ordering::SeqCst), 1);
    assert_eq!(engine.current_access_token(), "refreshed");
    assert_eq!(
        engine.current_extra_token().as_deref(),
        Some("refreshed-extra")
    );
}

#[tokio::test]
async fn refreshes_on_every_retry() {
    let stub = token_stub("refreshed", None, false);
    let engine = token_engine(Some(stub.provider.clone()));
    for _ in 0..4 {
        engine.refresh_tokens_if_needed(None).await;
    }
    assert_eq!(stub.calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn failure_keeps_previous_token() {
    let stub = token_stub("never-used", None, true);
    let engine = token_engine(Some(stub.provider.clone()));
    engine.refresh_tokens_if_needed(None).await;
    engine.refresh_tokens_if_needed(None).await;
    assert_eq!(stub.calls.load(Ordering::SeqCst), 1);
    assert_eq!(engine.current_access_token(), "initial-token");
    assert_eq!(
        engine.current_extra_token().as_deref(),
        Some("initial-extra")
    );
}

#[tokio::test]
async fn empty_token_is_rejected() {
    let stub = token_stub("", Some("some-extra"), false);
    let engine = token_engine(Some(stub.provider.clone()));
    engine.refresh_tokens_if_needed(None).await;
    engine.refresh_tokens_if_needed(None).await;
    assert_eq!(stub.calls.load(Ordering::SeqCst), 1);
    assert_eq!(engine.current_access_token(), "initial-token");
    assert_eq!(
        engine.current_extra_token().as_deref(),
        Some("initial-extra")
    );
}

#[tokio::test]
async fn no_provider_keeps_initial_token() {
    let engine = token_engine(None);
    for _ in 0..3 {
        engine.refresh_tokens_if_needed(None).await;
    }
    assert_eq!(engine.current_access_token(), "initial-token");
    assert_eq!(
        engine.current_extra_token().as_deref(),
        Some("initial-extra")
    );
}

#[tokio::test]
async fn extra_token_can_become_none() {
    let stub = token_stub("refreshed", None, false);
    let engine = token_engine(Some(stub.provider.clone()));
    engine.refresh_tokens_if_needed(None).await;
    engine.refresh_tokens_if_needed(None).await;
    assert_eq!(engine.current_access_token(), "refreshed");
    assert_eq!(engine.current_extra_token(), None);
}

// MARK: - Parsed event handling (precision)

#[tokio::test]
async fn repeated_hidden_snapshot_updates_existing_message_once() {
    let engine = ChatEngine::new(ChatEngineConfiguration::new("test", "test"));
    let stream = engine.events();
    let original = ChatMessage::with_id("m1", "test", "original");
    let hidden =
        ChatMessage::with_id("m1", "test", ChatMessageParser::ADMIN_BLIND_TEXT).blinded(true);
    engine.handle_parsed_event(ChatEvent::Messages(vec![original.clone()]));
    engine.handle_parsed_event(ChatEvent::RecentMessages(vec![hidden.clone()]));
    engine.handle_parsed_event(ChatEvent::Messages(vec![hidden.clone(), original]));
    let first = engine.messages().into_iter().next().unwrap();
    assert!(first.is_blinded);
    assert_eq!(first.content, hidden.content);
    engine.clear_messages();

    let kinds: Vec<String> = drain_until_cleared(&stream)
        .await
        .into_iter()
        .map(|e| match e {
            ChatEngineEvent::NewMessages(_) => "new".to_string(),
            ChatEngineEvent::MessageBlinded { message_id, .. } => format!("blind:{message_id}"),
            ChatEngineEvent::RecentMessages(items) => format!("recent:{}", items.len()),
            other => format!("unexpected:{other:?}"),
        })
        .collect();
    assert_eq!(kinds, ["new", "blind:m1", "recent:0"]);
}

#[tokio::test]
async fn repeated_clean_bot_snapshot_carries_its_own_blind_text() {
    let engine = ChatEngine::new(ChatEngineConfiguration::new("test", "test"));
    let stream = engine.events();
    let original = ChatMessage::with_id("m1", "test", "원문");
    let clean_bot =
        ChatMessage::with_id("m1", "test", ChatMessageParser::CLEAN_BOT_BLIND_TEXT).blinded(true);
    engine.handle_parsed_event(ChatEvent::Messages(vec![original]));
    engine.handle_parsed_event(ChatEvent::RecentMessages(vec![clean_bot]));
    assert_eq!(
        engine.messages()[0].content,
        ChatMessageParser::CLEAN_BOT_BLIND_TEXT
    );
    engine.clear_messages();
    let blind_texts: Vec<Option<String>> = drain_until_cleared(&stream)
        .await
        .into_iter()
        .filter_map(|e| match e {
            ChatEngineEvent::MessageBlinded { blind_text, .. } => Some(blind_text),
            _ => None,
        })
        .collect();
    assert_eq!(
        blind_texts,
        [Some(ChatMessageParser::CLEAN_BOT_BLIND_TEXT.to_string())]
    );
}

#[test]
fn notice_never_enters_message_buffer() {
    let engine = ChatEngine::new(ChatEngineConfiguration::new("test", "test"));
    let notice =
        ChatMessage::with_id("notice_1", "공지", "공지 본문").message_type(MessageType::Notice);
    engine.handle_parsed_event(ChatEvent::Notice(notice));
    assert!(engine.messages().is_empty());
    engine.handle_parsed_event(ChatEvent::Messages(vec![ChatMessage::with_id(
        "m1", "test", "hello",
    )]));
    assert_eq!(engine.messages().len(), 1);
    assert_ne!(engine.messages()[0].r#type, MessageType::Notice);
}

#[tokio::test]
async fn duplicate_bursts_do_not_reach_consumers_and_empty_recent_still_completes() {
    let engine = ChatEngine::new(ChatEngineConfiguration::new("test", "test"));
    let stream = engine.events();
    let m = ChatMessage::with_id("m1", "test", "synthetic");
    engine.handle_parsed_event(ChatEvent::Messages(vec![m.clone(), m.clone()]));
    for _ in 0..1000 {
        engine.handle_parsed_event(ChatEvent::Messages(vec![m.clone()]));
    }
    engine.handle_parsed_event(ChatEvent::Donations(vec![m.clone()]));
    engine.handle_parsed_event(ChatEvent::RecentMessages(vec![m]));
    engine.handle_parsed_event(ChatEvent::NoticeCleared);
    engine.clear_messages();
    let collected = drain_until_cleared(&stream).await;
    assert_eq!(collected.len(), 3, "{collected:?}");
    match (&collected[0], &collected[1], &collected[2]) {
        (
            ChatEngineEvent::NewMessages(fresh),
            ChatEngineEvent::RecentMessages(recent),
            ChatEngineEvent::NoticeCleared,
        ) => {
            assert_eq!(fresh.len(), 1);
            assert!(recent.is_empty());
        }
        other => panic!("Event ordering changed: {other:?}"),
    }
}

// MARK: - Integration (no server)

#[test]
fn initial_state() {
    let engine = ChatEngine::new(test_config());
    assert_eq!(engine.connection_state(), ChatConnectionState::Disconnected);
    assert!(engine.messages().is_empty());
    assert_eq!(engine.session_id(), None);
    assert!(!engine.is_connected());
    assert!(engine.events().try_recv().is_none());
}

#[tokio::test]
async fn background_mode_is_durable() {
    let engine = ChatEngine::new(test_config());
    engine.set_background_mode(true);
    assert!(engine.is_background_mode());
    engine.disconnect().await;
    assert!(engine.is_background_mode());
    engine.set_background_mode(false);
    assert!(!engine.is_background_mode());
}

#[tokio::test]
async fn clear_messages_emits_event() {
    let engine = ChatEngine::new(test_config());
    let stream = engine.events();
    engine.clear_messages();
    assert!(engine.messages().is_empty());
    assert_eq!(stream.recv().await, Some(ChatEngineEvent::MessagesCleared));
}

#[tokio::test]
async fn send_message_fails_when_disconnected() {
    let engine = ChatEngine::new(test_config());
    assert_eq!(
        engine.send_message("test message", None).await,
        Err(ChatError::NotConnected)
    );
}

#[tokio::test]
async fn request_recent_messages_silently_returns_when_disconnected() {
    let engine = ChatEngine::new(test_config());
    assert_eq!(engine.request_recent_messages().await, Ok(()));
}

#[tokio::test]
async fn disconnect_is_idempotent_and_emits_state_changed() {
    let engine = ChatEngine::new(test_config());
    let stream = engine.events();
    engine.disconnect().await;
    engine.disconnect().await;
    engine.disconnect().await;
    assert_eq!(engine.connection_state(), ChatConnectionState::Disconnected);
    let mut saw = false;
    while let Some(e) = stream.try_recv() {
        if e == ChatEngineEvent::StateChanged(ChatConnectionState::Disconnected) {
            saw = true;
        }
    }
    assert!(saw);
}

#[test]
fn configuration_server_url() {
    let a = ChatEngineConfiguration::new("ABCDEF", "tok");
    let b = ChatEngineConfiguration::new("ABCDEF", "tok");
    assert_eq!(a.server_url, b.server_url);
    for id in ["AAA", "ZZZ"] {
        let url = ChatEngineConfiguration::new(id, "tok").server_url;
        assert!(url.starts_with("wss://kr-ss"), "{url}");
        assert!(url.ends_with(".chat.naver.com/chat"));
    }
    // "AAA" = 65*3 = 195 → 195 % 9 + 1 = 7
    assert_eq!(
        ChatEngineConfiguration::compute_server_url("AAA"),
        "wss://kr-ss7.chat.naver.com/chat"
    );
    let custom =
        ChatEngineConfiguration::new("ch1", "tok").server_url("wss://custom.server.com/chat");
    assert_eq!(custom.server_url, "wss://custom.server.com/chat");
}

#[test]
fn configuration_max_buffer() {
    assert_eq!(
        ChatEngineConfiguration::new("ch1", "tok").max_message_buffer,
        chat_defaults::MAX_MESSAGE_BUFFER
    );
    assert_eq!(
        ChatEngineConfiguration::new("ch1", "tok")
            .max_message_buffer(100)
            .max_message_buffer,
        100
    );
}

#[test]
fn connection_state_display_text() {
    assert_eq!(
        ChatConnectionState::Disconnected.display_text(),
        "연결 안됨"
    );
    assert_eq!(ChatConnectionState::Connecting.display_text(), "연결 중…");
    assert_eq!(
        ChatConnectionState::Connected { server_index: 3 }.display_text(),
        "연결됨 (서버 3)"
    );
    assert_eq!(
        ChatConnectionState::Reconnecting { attempt: 2 }.display_text(),
        "재연결 중 (2회)"
    );
    assert_eq!(
        ChatConnectionState::Failed {
            reason: "timeout".into()
        }
        .display_text(),
        "연결 실패: timeout"
    );
    assert!(!ChatConnectionState::Disconnected.is_connected());
    assert!(ChatConnectionState::Connected { server_index: 0 }.is_connected());
    assert!(!ChatConnectionState::Reconnecting { attempt: 1 }.is_connected());
}

// MARK: - cmd 94008 가리기 (messageId 없는 실서버 본문)

fn authored(id: &str, user: &str, time_ms: i64, text: &str) -> ChatMessage {
    ChatMessage {
        user_id: Some(user.into()),
        timestamp: chrono::DateTime::<chrono::Utc>::from_timestamp_millis(time_ms).unwrap(),
        ..ChatMessage::with_id(id, "n", text)
    }
}

fn blind_events(events: Vec<ChatEngineEvent>) -> Vec<(String, Option<String>)> {
    events
        .into_iter()
        .filter_map(|e| match e {
            ChatEngineEvent::MessageBlinded {
                message_id,
                blind_text,
            } => Some((message_id, blind_text)),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn blind_without_message_id_finds_message_by_author_and_time() {
    let engine = ChatEngine::new(ChatEngineConfiguration::new("test", "test"));
    let stream = engine.events();
    engine.handle_parsed_event(ChatEvent::Messages(vec![
        authored("a1", "author", 1_700_000_000_123, "나쁜 말"),
        authored("a2", "author", 1_700_000_000_999, "다른 말"),
        authored("b1", "other", 1_700_000_000_123, "같은 시각 다른 사람"),
    ]));
    let parser = ChatMessageParser::new();
    let event = parser
        .parse(r#"{"cmd":94008,"bdy":{"messageTime":1700000000123,"userId":"author","blindType":"CBOTBLIND"}}"#)
        .unwrap();
    engine.handle_parsed_event(event);

    let buffered = engine.messages();
    assert!(buffered[0].is_blinded, "대상 메시지를 버퍼에서도 가린다");
    assert_eq!(buffered[0].content, ChatMessageParser::CLEAN_BOT_BLIND_TEXT);
    assert!(
        buffered[0].extras.is_none(),
        "원문 이모티콘·후원 정보가 남지 않는다"
    );
    assert!(!buffered[1].is_blinded && !buffered[2].is_blinded);

    // 재연결 뒤 같은 id 의 원문이 다시 와도 새 줄로 붙지 않는다(지우지 않고 가려 둔다).
    engine.handle_parsed_event(ChatEvent::RecentMessages(vec![authored(
        "a1",
        "author",
        1_700_000_000_123,
        "나쁜 말",
    )]));
    assert_eq!(engine.messages().len(), 3);
    assert!(engine.messages()[0].is_blinded);

    engine.clear_messages();
    let events = drain_until_cleared(&stream).await;
    assert_eq!(
        blind_events(events.clone()),
        [(
            "a1".to_string(),
            Some(ChatMessageParser::CLEAN_BOT_BLIND_TEXT.to_string())
        )]
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, ChatEngineEvent::RecentMessages(v) if v.is_empty())),
        "다시 온 원문은 새 메시지로 내보내지 않는다"
    );
}

#[tokio::test]
async fn blind_with_nothing_to_match_emits_nothing() {
    let engine = ChatEngine::new(ChatEngineConfiguration::new("test", "test"));
    let stream = engine.events();
    engine.handle_parsed_event(ChatEvent::Messages(vec![authored(
        "a1",
        "author",
        1_700_000_000_123,
        "말",
    )]));
    // 본문이 비었거나, 버퍼에 없는 시각이면 빈 id 로 가리기를 내보내지 않는다.
    for (user, time) in [("", None), ("author", None), ("author", Some(1_i64))] {
        engine.handle_parsed_event(ChatEvent::Blind {
            message_id: String::new(),
            user_id: user.into(),
            message_time: time,
            blind_type: None,
        });
    }
    // 서버 id 가 있으면 버퍼 밖이어도 그대로 알린다(화면엔 남아 있을 수 있다) — 관리자 가리기는 기본 문구.
    engine.handle_parsed_event(ChatEvent::Blind {
        message_id: "old".into(),
        user_id: "author".into(),
        message_time: None,
        blind_type: Some("BLIND".into()),
    });
    assert!(!engine.messages()[0].is_blinded);
    engine.clear_messages();
    assert_eq!(
        blind_events(drain_until_cleared(&stream).await),
        [("old".to_string(), None)]
    );
}

// MARK: - 재연결 시도 번호

/// 시도마다 '재연결 중 (n)' 의 n 이 올라가고, 번호 없는 `Reconnecting` 이 번호 있는 상태를 뒤에서 덮지 않는다.
#[tokio::test]
async fn reconnect_attempt_number_advances_per_attempt() {
    let mut config = test_config().server_url("ws://127.0.0.1:1/chat");
    config.open_timeout = 1.0;
    config.exhausted_retry_delay = 600.0;
    let engine = ChatEngine::new(config);
    let stream = engine.events();
    engine.connect().await;

    let mut seen: Vec<String> = Vec::new();
    let collected = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        while let Some(event) = stream.recv().await {
            match event {
                ChatEngineEvent::Reconnecting => seen.push("event".into()),
                ChatEngineEvent::StateChanged(ChatConnectionState::Reconnecting { attempt }) => {
                    seen.push(format!("r{attempt}"))
                }
                ChatEngineEvent::StateChanged(ChatConnectionState::Failed { .. }) => {
                    seen.push("failed".into());
                    break;
                }
                _ => {}
            }
        }
    })
    .await;
    engine.disconnect().await;
    assert!(collected.is_ok(), "재연결이 소진되지 않았다: {seen:?}");
    assert_eq!(seen, ["r0", "event", "r1", "r2", "r3", "failed"]);
}

#[tokio::test]
async fn diagnostics_and_reload_before_connecting() {
    let engine = ChatEngine::new(test_config());
    engine.append_messages(vec![msg("a", "1"), msg("b", "2")]);
    let d = engine.diagnostics();
    assert_eq!(d.connection_state, ChatConnectionState::Disconnected);
    assert_eq!(d.buffered_messages, 2);
    assert_eq!(
        d.last_inbound_secs, None,
        "소켓이 없으면 마지막 수신 시각도 없다"
    );
    assert_eq!(d.silence_limit_secs, None);
    assert_eq!(d.reconnect_attempts_remaining, 3);
    assert!(!d.has_session && !d.background_mode);
    engine.set_background_mode(true);
    assert!(engine.diagnostics().background_mode);
    assert_eq!(
        engine.reload_recent_messages().await,
        Err(ChatError::NotConnected),
        "연결 전 다시 받기는 조용히 넘어가지 않고 알린다"
    );
}

// MARK: - 토큰 재사용

/// 받은 지 얼마 안 된 토큰은 재연결 때 다시 받지 않는다 — 접속 거절을 받으면 다음 시도는 반드시 다시 받는다.
#[tokio::test]
async fn recent_token_is_reused_until_rejected() {
    let stub = token_stub("refreshed", Some("refreshed-extra"), false);
    let engine = ChatEngine::new(
        ChatEngineConfiguration::new("test-chat-channel", "initial-token")
            .extra_token(Some("initial-extra".into()))
            .token_provider(Some(stub.provider.clone())),
    );
    assert_eq!(engine.configuration().token_reuse_window, 300.0);
    for _ in 0..3 {
        engine.refresh_tokens_if_needed(None).await;
    }
    assert_eq!(stub.calls.load(Ordering::SeqCst), 0, "5분 안 토큰은 재사용");
    assert_eq!(engine.current_access_token(), "initial-token");

    engine.handle_parsed_event(ChatEvent::ConnectionRejected {
        ret_code: Some(-1),
        ret_msg: Some("denied".into()),
    });
    engine.refresh_tokens_if_needed(None).await;
    assert_eq!(
        stub.calls.load(Ordering::SeqCst),
        1,
        "거절 뒤에는 다시 받는다"
    );
    assert_eq!(engine.current_access_token(), "refreshed");
    // 새로 받은 토큰은 다시 재사용 창에 든다.
    engine.refresh_tokens_if_needed(None).await;
    assert_eq!(stub.calls.load(Ordering::SeqCst), 1);
}

/// 거절 뒤 토큰 받기가 실패하면 거절 표시가 남아 다음 시도도 다시 받으려 한다.
#[tokio::test]
async fn rejected_token_keeps_retrying_refresh_after_failure() {
    let stub = token_stub("never", None, true);
    let engine = ChatEngine::new(
        ChatEngineConfiguration::new("c", "initial-token")
            .token_provider(Some(stub.provider.clone())),
    );
    engine.refresh_tokens_if_needed(None).await; // 첫 시도 — 받지 않음
    engine.handle_parsed_event(ChatEvent::ConnectionRejected {
        ret_code: Some(14000),
        ret_msg: None,
    });
    engine.refresh_tokens_if_needed(None).await;
    engine.refresh_tokens_if_needed(None).await;
    assert_eq!(stub.calls.load(Ordering::SeqCst), 2);
    assert_eq!(engine.current_access_token(), "initial-token");
}

#[test]
fn token_reuse_window_rules() {
    use crate::engine::token_reuse_allowed;
    use std::time::{Duration, SystemTime};
    let now = SystemTime::now();
    let ago = |s: u64| Some(now - Duration::from_secs(s));
    assert!(token_reuse_allowed(ago(10), now, 300.0, false));
    assert!(
        !token_reuse_allowed(ago(301), now, 300.0, false),
        "창을 넘김"
    );
    assert!(!token_reuse_allowed(ago(10), now, 300.0, true), "거절 뒤");
    assert!(
        !token_reuse_allowed(None, now, 300.0, false),
        "받은 시각 없음"
    );
    assert!(
        !token_reuse_allowed(ago(0), now, 0.0, false),
        "창 0 = 늘 다시 받기"
    );
    assert!(
        !token_reuse_allowed(Some(now + Duration::from_secs(60)), now, 300.0, false),
        "벽시계가 뒤로 가면 재사용하지 않는다"
    );
}

// MARK: - 소진 뒤 대기 지터

#[test]
fn exhausted_retry_delay_has_twenty_percent_jitter() {
    use crate::engine::exhausted_retry_delay_with_jitter;
    let samples: Vec<f64> = (0..500)
        .map(|_| exhausted_retry_delay_with_jitter(60.0))
        .collect();
    assert!(samples.iter().all(|d| (48.0..=72.0).contains(d)), "±20% 밖");
    let min = samples.iter().copied().fold(f64::MAX, f64::min);
    let max = samples.iter().copied().fold(f64::MIN, f64::max);
    assert!(max - min > 5.0, "지터가 거의 없다: {min}..{max}");
    assert_eq!(exhausted_retry_delay_with_jitter(0.0), 0.0);
    assert_eq!(exhausted_retry_delay_with_jitter(-1.0), 0.0);
    assert_eq!(exhausted_retry_delay_with_jitter(f64::NAN), 0.0);
}

// MARK: - 깨움 (nudge)

async fn wait_state(
    stream: &ChatEventStream,
    pred: impl Fn(&ChatConnectionState) -> bool,
    secs: u64,
) -> bool {
    tokio::time::timeout(std::time::Duration::from_secs(secs), async {
        while let Some(event) = stream.recv().await {
            if let ChatEngineEvent::StateChanged(state) = event
                && pred(&state)
            {
                return;
            }
        }
    })
    .await
    .is_ok()
}

/// 재연결 백오프(30초) 대기 중 깨움 — 기다리지 않고 바로 시도하고, 시도 번호가 1부터 다시 센다.
#[tokio::test]
async fn nudge_wakes_reconnect_backoff_and_resets_attempts() {
    let mut config = test_config()
        .server_url("ws://127.0.0.1:1/chat")
        .reconnection_config(ReconnectionConfiguration {
            initial_delay: 30.0,
            max_delay: 30.0,
            max_attempts: 5,
            backoff_multiplier: 1.0,
            jitter_factor: 0.0,
            ..ReconnectionConfiguration::default()
        });
    config.open_timeout = 1.0;
    let engine = ChatEngine::new(config);
    let stream = engine.events();
    engine.connect().await;
    assert!(
        wait_state(
            &stream,
            |s| matches!(s, ChatConnectionState::Reconnecting { attempt: 1 }),
            5
        )
        .await,
        "첫 재연결 대기에 들어가지 않았다"
    );
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    engine.nudge();
    // 깨운 시도가 실패하면 횟수가 초기화돼 다시 '(1)' 로 대기한다 — 30초를 기다렸다면 시간 초과.
    assert!(
        wait_state(
            &stream,
            |s| matches!(s, ChatConnectionState::Reconnecting { attempt: 1 }),
            5
        )
        .await,
        "깨움이 백오프 대기를 건너뛰지 않았다"
    );
    assert_eq!(engine.diagnostics().reconnect_attempts_remaining, 4);
    engine.disconnect().await;
}

/// 소진 뒤 장기 대기(600초) 중 깨움 — 바로 새 재연결 묶음을 시작한다.
#[tokio::test]
async fn nudge_wakes_exhausted_wait() {
    let mut config = test_config().server_url("ws://127.0.0.1:1/chat");
    config.open_timeout = 1.0;
    config.exhausted_retry_delay = 600.0;
    let engine = ChatEngine::new(config);
    let stream = engine.events();
    engine.connect().await;
    assert!(
        wait_state(
            &stream,
            |s| matches!(s, ChatConnectionState::Failed { .. }),
            20
        )
        .await,
        "재연결이 소진되지 않았다"
    );
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    engine.nudge();
    assert!(
        wait_state(
            &stream,
            |s| matches!(s, ChatConnectionState::Reconnecting { attempt: 1 }),
            5
        )
        .await,
        "깨움이 소진 뒤 대기를 건너뛰지 않았다"
    );
    engine.disconnect().await;
}

/// 수동 해제·연결 전에는 깨움이 아무것도 하지 않는다.
#[tokio::test]
async fn nudge_is_noop_when_idle_or_manually_disconnected() {
    let engine = ChatEngine::new(test_config());
    engine.nudge();
    assert_eq!(engine.connection_state(), ChatConnectionState::Disconnected);
    engine.disconnect().await;
    engine.nudge();
    assert_eq!(engine.connection_state(), ChatConnectionState::Disconnected);
}
