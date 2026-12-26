//! 정밀 최적화 36차(core) — 엔진 버퍼가 받은 배치를 `Arc` 묶음째 쥐고 이벤트와 나눠도(메시지 통째 복제 제거) 보관 내용·상한·
//! 디듑·가리기 결과가 예전과 같고, 이미 내보낸 배치는 뒤의 가리기에 바뀌지 않음을 보인다.
//!
//! - E01 여러 배치로 상한(+여유)을 넘으면 앞에서 잘라 정확히 `max` 개(가장 새 것)만 남고, 잘린 id 는 다시 받을 수 있다.
//! - E02 소비자가 아직 쥔 배치 중간에서 잘라도 내보낸 배치는 그대로고 버퍼는 정확히 `max` 개다.
//! - E03 내보낸 뒤 cmd 94008 가리기·HIDDEN 재수신은 버퍼만 바꾸고 소비자가 받은 배치는 원문 그대로다.
//! - E04 배치 안·버퍼와 겹친 id 는 거르고 빈 id 는 거르지 않는다(디듑 집합에 바로 넣어도 같은 결과).
//! - E05 `visible_messages` 는 `filter_messages` 와 같은 메시지를 같은 순서로 고른다(차단·뮤트·필터·후원 우회).

use std::sync::Arc;

use cview_core::models::chat::{ChatMessage, MessageType};

use crate::engine::{ChatEngine, ChatEngineConfiguration, ChatEngineEvent, ChatEventStream};
use crate::moderation::ChatModerationService;
use crate::parser::ChatMessageParser;
use crate::protocol::ChatEvent;

fn engine(max: usize) -> (ChatEngine, ChatEventStream) {
    let e = ChatEngine::new(ChatEngineConfiguration::new("c", "t").max_message_buffer(max));
    let s = e.events();
    (e, s)
}

fn batch(from: usize, n: usize) -> Vec<ChatMessage> {
    (from..from + n)
        .map(|i| ChatMessage::with_id(format!("m{i}"), "n", format!("본문 {i}")).user_id("u"))
        .collect()
}

fn ids(e: &ChatEngine) -> Vec<String> {
    e.messages().into_iter().map(|m| m.id).collect()
}

fn delivered(s: &ChatEventStream) -> Vec<Arc<Vec<ChatMessage>>> {
    let mut out = Vec::new();
    while let Some(ev) = s.try_recv() {
        if let ChatEngineEvent::NewMessages(b) = ev {
            out.push(b);
        }
    }
    out
}

#[test]
fn e01_batched_trim_keeps_exactly_max_newest() {
    let (e, _s) = engine(10);
    for b in 0..26 {
        e.handle_parsed_event(ChatEvent::Messages(batch(b * 10, 10)));
    }
    assert_eq!(
        e.messages().len(),
        260,
        "상한+여유(266) 안이면 자르지 않는다"
    );
    e.handle_parsed_event(ChatEvent::Messages(batch(260, 10)));
    let expect: Vec<String> = (260..270).map(|i| format!("m{i}")).collect();
    assert_eq!(ids(&e), expect);
    assert_eq!(e.diagnostics().buffered_messages, 10);
    // 잘린 id 는 디듑 집합에서도 빠졌다.
    e.handle_parsed_event(ChatEvent::Messages(batch(0, 1)));
    assert_eq!(ids(&e).last().map(String::as_str), Some("m0"));
    // 남은 id 는 여전히 거른다.
    e.handle_parsed_event(ChatEvent::Messages(batch(265, 1)));
    assert_eq!(e.messages().len(), 11);
}

#[test]
fn e02_partial_trim_of_a_held_batch_leaves_the_delivered_copy_intact() {
    let (e, s) = engine(10);
    e.handle_parsed_event(ChatEvent::Messages(batch(0, 5)));
    e.handle_parsed_event(ChatEvent::Messages(batch(5, 262)));
    let got = delivered(&s);
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].len(), 5);
    assert_eq!(got[1].len(), 262, "소비자가 쥔 배치가 잘렸다");
    assert_eq!(got[1][0].id, "m5");
    let expect: Vec<String> = (257..267).map(|i| format!("m{i}")).collect();
    assert_eq!(ids(&e), expect);
}

#[test]
fn e03_blind_after_delivery_changes_only_the_buffer() {
    let (e, s) = engine(500);
    e.handle_parsed_event(ChatEvent::Messages(batch(0, 3)));
    let held = delivered(&s).remove(0);
    e.handle_parsed_event(ChatEvent::Blind {
        message_id: "m1".into(),
        user_id: "u".into(),
        message_time: None,
        blind_type: Some("CBOTBLIND".into()),
    });
    let mut hidden = ChatMessage::with_id("m2", "n", "숨김 안내");
    hidden.is_blinded = true;
    e.handle_parsed_event(ChatEvent::Messages(vec![hidden]));
    let now = e.messages();
    assert!(now[1].is_blinded && now[2].is_blinded && !now[0].is_blinded);
    assert_eq!(now[2].content, "숨김 안내");
    assert_eq!(now[1].r#type, MessageType::Normal);
    assert!(
        held.iter()
            .all(|m| !m.is_blinded && m.content.starts_with("본문")),
        "이미 내보낸 배치가 바뀌었다: {held:?}"
    );
    let blinded: Vec<String> = std::iter::from_fn(|| s.try_recv())
        .filter_map(|ev| match ev {
            ChatEngineEvent::MessageBlinded { message_id, .. } => Some(message_id),
            _ => None,
        })
        .collect();
    assert_eq!(blinded, ["m1", "m2"]);
    // 이미 가린 것을 또 가려도 버퍼는 그대로다(묶음을 떼어 내지 않는다).
    e.handle_parsed_event(ChatEvent::Blind {
        message_id: "m1".into(),
        user_id: "u".into(),
        message_time: None,
        blind_type: None,
    });
    assert_eq!(
        e.messages()[1].content,
        ChatMessageParser::CLEAN_BOT_BLIND_TEXT
    );
}

#[test]
fn e04_dedupe_rules_are_unchanged() {
    let (e, s) = engine(500);
    let mut first = batch(0, 2);
    first.push(ChatMessage::with_id("m0", "n", "같은 배치 중복"));
    first.push(ChatMessage::with_id("", "n", "시스템1"));
    first.push(ChatMessage::with_id("", "n", "시스템2"));
    e.handle_parsed_event(ChatEvent::Messages(first));
    let mut second = batch(1, 2);
    second.push(ChatMessage::with_id("", "n", "시스템3"));
    e.handle_parsed_event(ChatEvent::Messages(second));
    // 전부 이미 본 id 면 새 메시지 이벤트도 없다.
    e.handle_parsed_event(ChatEvent::Messages(batch(0, 3)));
    let contents: Vec<String> = e.messages().into_iter().map(|m| m.content).collect();
    assert_eq!(
        contents,
        [
            "본문 0",
            "본문 1",
            "시스템1",
            "시스템2",
            "본문 2",
            "시스템3"
        ]
    );
    let sizes: Vec<usize> = delivered(&s).iter().map(|b| b.len()).collect();
    assert_eq!(sizes, [4, 2]);
}

#[test]
fn e05_visible_messages_matches_filter_messages() {
    let svc = ChatModerationService::default();
    svc.block_user("blocked");
    svc.mute_user("muted", 600.0);
    let msgs = vec![
        ChatMessage::with_id("1", "n", "안녕").user_id("a"),
        ChatMessage::with_id("2", "n", "차단").user_id("blocked"),
        ChatMessage::with_id("3", "n", "뮤트").user_id("muted"),
        ChatMessage::with_id("4", "n", "후원")
            .user_id("b")
            .message_type(MessageType::Donation),
        ChatMessage::with_id("5", "n", "또 안녕").user_id("c"),
    ];
    let owned = svc.filter_messages(&msgs);
    let borrowed: Vec<ChatMessage> = svc.visible_messages(&msgs).into_iter().cloned().collect();
    assert_eq!(owned, borrowed);
    let kept: Vec<&str> = owned.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(kept, ["1", "4", "5"]);
}
