//! 정밀 최적화 35차(core) — 채팅 파서가 프로필 문자열에서 읽는 키만 꺼내고, 메시지 id 를 중간 문자열 없이 만들어도
//! 결과가 예전과 같음을 보인다.
//!
//! - C01 프로필 칸 선택 파싱이 전체 `Value` 파싱 뒤 같은 칸만 남긴 것과 같다(중첩·배열 원소·중복 키·이스케이프 키·깨진 JSON).
//! - C02 문자열 프로필과 같은 내용의 객체 프로필이 같은 메시지가 된다(구독·채널·활동 뱃지, 칭호, 중복 키).
//! - C03 메시지 id 가 예전 공식(`"{uid}|{time}|{type}|{msg}|{extras 지문}"` 문자열의 FNV-1a)과 같다.
//! - C04 extras·profile 이 객체로 올 때(최근 채팅) 결과가 문자열로 올 때와 같다 — 복제 대신 빌려 쓴다.

use serde_json::{Map, Value, json};

use crate::json::{fnv1a, to_foundation_json};
use crate::parser::ChatMessageParser;
use crate::parser::parse_message::{PROFILE_PICK, Pick, parse_object_keys};
use crate::protocol::ChatEvent;
use cview_core::models::chat::ChatMessage;

fn parse_one(body: Value) -> ChatMessage {
    let text = serde_json::to_string(&json!({"cmd":93101,"bdy":[body]})).unwrap();
    match ChatMessageParser::with_os_version("macOS/15.0.0")
        .parse(&text)
        .unwrap()
    {
        ChatEvent::Messages(mut m) => m.remove(0),
        other => panic!("expected messages, got {other:?}"),
    }
}

/// 값 하나를 `pick` 모양으로 줄인다(테스트 기준).
fn prune(value: Value, pick: Pick) -> Value {
    match (pick, value) {
        (Pick::All, v) => v,
        (Pick::Keys(keys), Value::Object(map)) => Value::Object(
            map.into_iter()
                .filter_map(|(k, v)| {
                    let (_, p) = keys.iter().find(|(name, _)| *name == k)?;
                    Some((k, prune(v, *p)))
                })
                .collect(),
        ),
        (Pick::Each(keys), Value::Array(items)) => Value::Array(
            items
                .into_iter()
                .map(|v| prune(v, Pick::Keys(keys)))
                .collect(),
        ),
        _ => Value::Null,
    }
}

/// 예전 경로: 전체를 `Value` 로 읽고 객체면 고른 칸만 남긴다.
fn reference_pick(text: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str::<Value>(text) {
        Ok(v @ Value::Object(_)) => match prune(v, Pick::Keys(PROFILE_PICK)) {
            Value::Object(map) => Some(map),
            _ => None,
        },
        _ => None,
    }
}

fn rich_profile(i: usize) -> Value {
    json!({
        "userIdHash": format!("hash{i:032}"),
        "nickname": format!("시청자{i}"),
        "profileImageUrl": "https://nng-phinf.pstatic.net/MjAyMzEy/profile.png",
        "userRoleCode": "common_user",
        "badge": {"imageUrl": "https://ssl.pstatic.net/badge.png", "badgeId": "b1"},
        "title": {"name": "칭호", "color": "#ff0000"},
        "verifiedMark": false,
        "viewerBadges": [{"badge": {"imageURL": "https://ssl.pstatic.net/vb.png", "badgeId": "vb"}}],
        "activityBadges": [{"badgeNo": 1, "badgeId": "subscription", "imageUrl": "https://ssl.pstatic.net/static/nng/glive/badge/sub.png", "activated": true}],
        "streamingProperty": {"realTimeDonationRanking": {"badge": null}, "subscription": {"accumulativeMonth": 3, "tier": 2, "badge": {"imageUrl": "https://x/sub.png"}}, "nicknameColor": {"colorCode": "CC000"}}
    })
}

#[test]
fn c01_key_pick_matches_full_parse() {
    let corpus: Vec<String> = vec![
        rich_profile(1).to_string(),
        rich_profile(2).to_string(),
        "{}".into(),
        "  { \"nickname\" : \"a\" }  ".into(),
        // 같은 키가 거듭 오면 마지막 값.
        r#"{"nickname":"first","x":1,"nickname":"last"}"#.into(),
        r#"{"streamingProperty":{"a":1},"streamingProperty":"str"}"#.into(),
        // 이스케이프된 키도 같은 키다.
        r#"{"nick\u006eame":"esc","title":{"name":"t"}}"#.into(),
        r#"{"ignored":{"deep":[1,2,{"x":"\"q\""}]},"nickname":"after"}"#.into(),
        r#"{"nickname":null,"badge":[1,2],"title":"s"}"#.into(),
        // 중첩 칸: 객체가 아닌 값·배열 원소가 객체가 아닌 것·안쪽 중복 키.
        r#"{"streamingProperty":[1,{"subscription":1}],"activityBadges":{"imageUrl":"x"}}"#.into(),
        r#"{"streamingProperty":{"subscription":{"tier":1},"x":{"y":[]},"subscription":{"tier":2}}}"#.into(),
        r#"{"activityBadges":[{"imageUrl":"a","activated":true,"imageUrl":"b"},3,null,"s",[1]]}"#.into(),
        r#"{"viewerBadges":[{"badge":{"imageURL":"u"},"extra":{"k":"v"}}],"viewerBadges":7}"#.into(),
        r#"{"viewerBadges":[],"activityBadges":[{}],"streamingProperty":{}}"#.into(),
        // 객체가 아니거나 깨진 것.
        "[]".into(),
        "\"text\"".into(),
        "null".into(),
        "".into(),
        "{".into(),
        r#"{"nickname":"a"} trailing"#.into(),
        r#"{"nickname":"a",}"#.into(),
        r#"{"x": tru, "nickname":"a"}"#.into(),
    ];
    for text in &corpus {
        assert_eq!(
            parse_object_keys(text, PROFILE_PICK),
            reference_pick(text),
            "입력: {text}"
        );
    }
}

#[test]
fn c02_string_profile_equals_object_profile() {
    let profiles = vec![
        rich_profile(7).to_string(),
        r#"{"nickname":"first","badge":{"imageUrl":"https://a/1.png"},"nickname":"last"}"#.into(),
        r#"{"nickname":"","userRoleCode":"streamer"}"#.to_string(),
        "not json".to_string(),
        "[1,2]".to_string(),
    ];
    for text in profiles {
        let object = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
        let base = json!({"uid":"u1","msg":"안녕","msgTime":1731700000000_i64,"msgTypeCode":1,"extras":"{\"chatType\":\"STREAMING\"}"});
        let mut a = base.clone();
        a["profile"] = Value::String(text.clone());
        let mut b = base.clone();
        b["profile"] = object;
        assert_eq!(parse_one(a), parse_one(b), "프로필: {text}");
    }
    // 프로필 내용이 실제로 읽혔는지.
    let mut body = json!({"uid":"u1","msg":"m","msgTime":1,"msgTypeCode":1});
    body["profile"] = Value::String(rich_profile(3).to_string());
    let m = parse_one(body);
    let p = m.profile.unwrap();
    assert_eq!(m.nickname, "시청자3");
    assert_eq!(p.badges.len(), 3, "badge + 구독 + 채널 뱃지");
    assert_eq!(p.activity_badges.len(), 1);
    assert_eq!(p.title.unwrap().name, "칭호");
}

/// 예전 공식 그대로 만든 id.
fn reference_id(
    uid: &str,
    time: i64,
    code: Option<i64>,
    msg: &str,
    extras: Option<&Value>,
) -> String {
    let fingerprint = match extras {
        None => String::new(),
        Some(Value::String(s)) => match serde_json::from_str::<Value>(s) {
            Ok(v @ Value::Object(_)) => to_foundation_json(&v),
            _ => s.clone(),
        },
        Some(v @ Value::Object(_)) => to_foundation_json(v),
        Some(_) => String::new(),
    };
    let code = code.map_or_else(|| "0".to_string(), |c| c.to_string());
    let hex = format!(
        "{:x}",
        fnv1a(&format!("{uid}|{time}|{code}|{msg}|{fingerprint}"))
    );
    if uid.is_empty() {
        format!("anon_{time}_{hex}")
    } else {
        format!("{uid}_{time}_{hex}")
    }
}

#[test]
fn c03_message_id_matches_previous_formula() {
    let extras_cases = [
        None,
        Some(json!(
            "{\"b\":2,\"a\":\"x/y\",\"emojis\":{\"d_1\":\"https://a/b.png\"}}"
        )),
        Some(json!({"chatType":"STREAMING","n":12.0,"neg":-3})),
        Some(json!("not json")),
        Some(json!(5)),
    ];
    for (i, extras) in extras_cases.iter().enumerate() {
        for (uid, time, code) in [
            ("hash0001", 1731700000000_i64, Some(1)),
            ("", 1000, None),
            ("u", -5, Some(10)),
            ("유저", 0, Some(-1)),
        ] {
            let msg = format!("메시지 {i} {{:d_1:}}");
            let mut body = json!({"uid":uid,"msg":msg,"msgTime":time});
            if let Some(c) = code {
                body["msgTypeCode"] = json!(c);
            }
            if let Some(e) = extras {
                body["extras"] = e.clone();
            }
            let got = parse_one(body).id;
            assert_eq!(
                got,
                reference_id(uid, time, code, &msg, extras.as_ref()),
                "uid={uid} time={time} code={code:?} extras={extras:?}"
            );
        }
    }
}

#[test]
fn c04_object_extras_and_profile_equal_string_forms() {
    let extras = json!({"chatType":"STREAMING","emojis":{"d_1":"https://ssl.pstatic.net/d_1.png"},"payAmount":"1,000","donationType":"CHAT"});
    let profile = rich_profile(4);
    let s = parse_one(
        json!({"uid":"u","msg":"m {:d_1:}","msgTime":5,"msgTypeCode":10,"extras":extras.to_string(),"profile":profile.to_string()}),
    );
    let o = parse_one(
        json!({"uid":"u","msg":"m {:d_1:}","msgTime":5,"msgTypeCode":10,"extras":extras,"profile":profile}),
    );
    assert_eq!(s, o);
    assert_eq!(s.extras.unwrap().donation.unwrap().amount, Some(1000));
}
