//! 채팅 신호 진단 — 이 앱이 모르는 채팅 이벤트를 골라 모양만 적는다(`cview_core::utils::value_shapes`, 사용자가 켤 때만).
//!
//! 값은 남지 않는다. 아는 채팅·후원·구독은 적지 않는다.

use cview_core::utils::value_shapes as shapes;
use serde_json::Value;

use crate::json::any_int;
use crate::protocol::{ChatProtocolMessage, ChzzkChatCommand};

/// 이 앱이 이미 아는 메시지 종류 — 일반·후원·구독.
const KNOWN_TYPES: &[i64] = &[1, 10, 11];

/// 받은 프레임 하나 — 파서가 부른다. 꺼져 있으면 원자값 하나만 읽고 돌아간다.
#[inline]
pub(crate) fn observe(raw: &ChatProtocolMessage) {
    if shapes::armed() {
        for (label, body) in unknown_events(raw) {
            shapes::record(&label, body);
        }
    }
}

/// 프레임에서 모르는 이벤트만 (이름표, 본문)으로 고른다. 순수 함수.
fn unknown_events(raw: &ChatProtocolMessage) -> Vec<(String, Option<&Value>)> {
    use ChzzkChatCommand as C;
    let body = raw.bdy.as_ref();
    let whole = || vec![(format!("cmd {}", raw.cmd), body)];
    match C::from_raw(raw.cmd) {
        // 시스템 메시지는 드물고 종류가 여럿이라 모두 적는다.
        None | Some(C::SystemMessage) => whole(),
        Some(C::ChatMessage | C::EmoteMessage | C::Donation | C::RecentChat) => message_items(body)
            .into_iter()
            .filter_map(|item| {
                let code = item.as_object().and_then(|o| {
                    any_int(o.get("msgTypeCode")).or_else(|| any_int(o.get("messageTypeCode")))
                });
                match code {
                    Some(c) if !KNOWN_TYPES.contains(&c) || shapes::mentions(item) => {
                        Some((format!("cmd {} · msgTypeCode {c}", raw.cmd), Some(item)))
                    }
                    None if shapes::mentions(item) => {
                        Some((format!("cmd {}", raw.cmd), Some(item)))
                    }
                    _ => None,
                }
            })
            .collect(),
        Some(_) if body.is_some_and(shapes::mentions) => whole(),
        Some(_) => Vec::new(),
    }
}

/// 본문의 메시지들 — 배열 그대로이거나 `messageList` 안(최근 채팅), 아니면 본문 하나.
fn message_items(body: Option<&Value>) -> Vec<&Value> {
    match body {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(Value::Object(o)) => match o.get("messageList") {
            Some(Value::Array(items)) => items.iter().collect(),
            _ => body.into_iter().collect(),
        },
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::parser::ChatMessageParser;

    fn labels(frame: &Value) -> Vec<String> {
        let raw = ChatMessageParser::default()
            .parse_raw(&frame.to_string())
            .expect("프레임");
        unknown_events(&raw).into_iter().map(|(l, _)| l).collect()
    }

    #[test]
    fn picks_only_unknown_events() {
        let chat = |code: i64| json!({"cmd": 93101, "bdy": [{"msg": "안녕", "uid": "u", "msgTypeCode": code}]});
        for known in [
            chat(1),
            chat(10),
            chat(11),
            json!({"cmd": 93101, "bdy": [{"msg": "종류 없음"}]}),
            json!({"cmd": 0}),
            json!({"cmd": 94008, "bdy": {"userId": "u"}}),
        ] {
            assert!(labels(&known).is_empty(), "{known}");
        }
        assert_eq!(labels(&chat(77)), ["cmd 93101 · msgTypeCode 77"]);
        assert_eq!(
            labels(
                &json!({"cmd": 15101, "bdy": {"messageList": [{"messageTypeCode": 1}, {"messageTypeCode": 78}]}})
            ),
            ["cmd 15101 · msgTypeCode 78"]
        );
        assert_eq!(
            labels(&json!({"cmd": 93006, "bdy": {"type": "X"}})),
            ["cmd 93006"]
        );
        assert_eq!(labels(&json!({"cmd": 12345})), ["cmd 12345"]);
    }

    /// 아는 이벤트에 얹혀 와도 이름으로 찾는다. 사람이 쓴 채팅 글은 단서로 쓰지 않는다.
    #[test]
    fn finds_lookup_word_in_known_events() {
        let msg = |extras: Value, text: &str| json!({"cmd": 93102, "bdy": [{"msg": text, "msgTypeCode": 10, "extras": extras.to_string()}]});
        assert!(labels(&msg(json!({"payAmount": 1000}), "fever 피버 타임")).is_empty());
        assert_eq!(
            labels(&msg(json!({"feverInfo": {"x": 1}}), "")),
            ["cmd 93102 · msgTypeCode 10"]
        );
        assert_eq!(
            labels(&json!({"cmd": 94010, "bdy": {"a": {"myFever": 1}}})),
            ["cmd 94010"]
        );
    }
}
