//! 신호 진단 — 서버가 보낸 JSON 의 **모양**만 기억한다(설정 › 정보에서 사용자가 켤 때만, 1시간).
//!
//! 치지직이 새 기능(예: 피버타임)의 상태를 어디로 보내는지 찾는 데 쓴다. 무엇을 적을지는 부르는 쪽이 고른다
//! (채팅은 cview-chat `event_shapes`, 방송 상태 응답은 cview-networking).
//! - 남기는 것: 부르는 쪽이 정한 이름표(이벤트 번호·응답 이름)·필드 이름·값의 종류·받은 횟수.
//! - 남기지 않는 것: 모든 값(글·숫자·ID·닉네임·주소). 필드 이름 자리에 ID 나 닉네임이 올 수 있어 영문자·밑줄로 된 짧은
//!   이름만 적고 나머지는 `(이름 숨김)` 으로 바꾼다. 파일·로그에 쓰지 않고 메모리에만 두어 앱을 끄면 사라진다.
//!
//! 꺼져 있으면 [`armed`] 가 원자값 하나를 읽고 끝난다(채팅 수신 핫패스).

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

/// 한 번 켜면 저절로 꺼질 때까지(초).
pub const RECORD_SECS: u64 = 3600;
/// 기억하는 서로 다른 모양 수.
const MAX_SHAPES: usize = 40;
/// 이름표 하나에 기억하는 모양 수 — 빈 값이 오갈 때마다 달라지는 응답이 다른 신호의 자리를 다 쓰지 않게.
const MAX_PER_LABEL: usize = 8;
/// 모양 하나의 글자 수 상한.
const MAX_SHAPE_CHARS: usize = 6000;
const MAX_DEPTH: usize = 6;
/// 객체 하나에서 적는 필드 수·배열에서 살펴볼 원소 수.
const MAX_FIELDS: usize = 80;
const MAX_ITEMS: usize = 3;
const MAX_NAME_CHARS: usize = 40;
/// 필드 이름 대신 적는 말.
const HIDDEN: &str = "(이름 숨김)";
/// 안을 적지 않는 필드 — 이름이 사용자가 정한 것(이모티콘 이름표)이거나 크고 이미 아는 것(재생 정보).
const OPAQUE_FIELDS: &[&str] = &["emojis", "livePlaybackJson", "radioModePlaybackJson"];
/// 이름에 이 낱말이 든 글 필드는 사람이 쓴 글로 본다 — JSON 처럼 생겨도 풀지 않는다. 채팅에 `{"이름":1}` 을 치면
/// 그 글이 필드 이름으로 남을 수 있어서다.
const HUMAN_TEXT: &[&str] = &[
    "msg", "message", "content", "text", "title", "nick", "comment",
];
/// 아는 이벤트에서도 찾을 낱말.
const LOOKUP: &str = "fever";

/// 기록한 모양 하나.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shape {
    pub label: String,
    pub shape: String,
    pub count: u64,
}

/// 지금까지의 기록.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ShapeSnapshot {
    /// 남은 기록 시간(초). 꺼져 있으면 0.
    pub remaining_secs: u64,
    pub shapes: Vec<Shape>,
    /// 상한을 넘어 적지 않은 수.
    pub dropped: u64,
}

#[derive(Debug, Default)]
struct Recorder {
    /// (이름표, 모양) → 처음 온 차례·횟수.
    seen: BTreeMap<(String, String), (usize, u64)>,
    dropped: u64,
}

impl Recorder {
    fn add(&mut self, label: &str, body: Option<&Value>) {
        let key = (label.to_owned(), shape_of(body));
        let next = self.seen.len();
        let same_label = || self.seen.keys().filter(|(l, _)| l == label).count();
        let room = next < MAX_SHAPES && same_label() < MAX_PER_LABEL;
        if let Some((_, count)) = self.seen.get_mut(&key) {
            *count += 1;
        } else if room {
            self.seen.insert(key, (next, 1));
        } else {
            self.dropped += 1;
        }
    }

    fn shapes(&self) -> Vec<Shape> {
        let mut rows: Vec<_> = self.seen.iter().collect();
        rows.sort_by_key(|(_, (order, _))| *order);
        rows.into_iter()
            .map(|((label, shape), (_, count))| Shape {
                label: label.clone(),
                shape: shape.clone(),
                count: *count,
            })
            .collect()
    }
}

/// 필드 이름이나 이벤트 이름(대문자·밑줄로 된 값)에 [`LOOKUP`] 이 있나. 사람이 쓴 글은 보지 않는다.
pub fn mentions(value: &Value) -> bool {
    mentions_at(value, 0)
}

fn mentions_at(value: &Value, depth: usize) -> bool {
    if depth > MAX_DEPTH {
        return false;
    }
    match value {
        Value::Object(o) => o.iter().any(|(k, v)| {
            k.to_ascii_lowercase().contains(LOOKUP)
                || (!human_text(k, v) && mentions_at(v, depth + 1))
        }),
        Value::Array(items) => items.iter().any(|v| mentions_at(v, depth + 1)),
        Value::String(s) => match embedded(s) {
            Some(inner) => mentions_at(&inner, depth + 1),
            None => {
                s.len() <= 64
                    && s.bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
                    && s.to_ascii_lowercase().contains(LOOKUP)
            }
        },
        _ => false,
    }
}

/// 사람이 쓴 글이 담긴 필드인가.
fn human_text(name: &str, value: &Value) -> bool {
    let name = name.to_ascii_lowercase();
    value.is_string() && HUMAN_TEXT.iter().any(|w| name.contains(w))
}

/// 글 안에 든 JSON 객체·배열(extras·profile 이 이렇게 온다).
fn embedded(s: &str) -> Option<Value> {
    let t = s.trim_start();
    if !(t.starts_with('{') || t.starts_with('[')) {
        return None;
    }
    serde_json::from_str::<Value>(t)
        .ok()
        .filter(|v| v.is_object() || v.is_array())
}

/// 적어도 되는 필드 이름인가 — 영문자·밑줄로 된 짧은 이름. 16진수만으로 된 긴 이름은 ID 로 본다.
fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME_CHARS
        && name.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_')
        && !(name.len() >= 16 && name.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// 값 대신 종류만 적은 글. 순수 함수.
pub fn shape_of(body: Option<&Value>) -> String {
    let mut out = String::new();
    match body {
        Some(v) => write_shape(v, 0, &mut out),
        None => out.push_str("본문 없음"),
    }
    if out.chars().count() > MAX_SHAPE_CHARS {
        out = out.chars().take(MAX_SHAPE_CHARS).collect();
        out.push('…');
    }
    out
}

/// 값 대신 종류만 적는다.
fn write_shape(value: &Value, depth: usize, out: &mut String) {
    match value {
        Value::Null => out.push_str("없음"),
        Value::Bool(_) => out.push_str("참거짓"),
        Value::Number(n) if n.is_f64() => out.push_str("소수"),
        Value::Number(_) => out.push_str("정수"),
        Value::String(s) => match embedded(s) {
            Some(inner) => {
                out.push_str("글 속 ");
                write_shape(&inner, depth, out);
            }
            None => out.push('글'),
        },
        Value::Array(_) | Value::Object(_) if depth >= MAX_DEPTH => out.push('…'),
        Value::Array(items) => {
            let mut kinds: Vec<String> = Vec::new();
            for item in items.iter().take(MAX_ITEMS) {
                let mut one = String::new();
                write_shape(item, depth + 1, &mut one);
                if !kinds.contains(&one) {
                    kinds.push(one);
                }
            }
            out.push('[');
            out.push_str(&kinds.join(" | "));
            out.push(']');
        }
        Value::Object(o) => write_object(o, depth, out),
    }
}

fn write_object(o: &Map<String, Value>, depth: usize, out: &mut String) {
    // 이름순 — 서버가 순서를 바꿔 보내도 같은 모양으로 센다.
    let mut names: Vec<&String> = o.keys().filter(|k| safe_name(k)).collect();
    names.sort();
    out.push('{');
    for (i, name) in names.iter().take(MAX_FIELDS).enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        out.push_str(name);
        out.push_str(": ");
        if OPAQUE_FIELDS.contains(&name.as_str()) {
            out.push_str("(안 적음)");
        } else if human_text(name, &o[name.as_str()]) {
            out.push('글');
        } else {
            write_shape(&o[name.as_str()], depth + 1, out);
        }
    }
    // 숨긴 이름은 있다는 것만 — 개수도 사람마다 달라 같은 모양이 나뉘지 않게 적지 않는다.
    if names.len() < o.len() || names.len() > MAX_FIELDS {
        if !names.is_empty() {
            out.push_str(", ");
        }
        out.push_str(HIDDEN);
    }
    out.push('}');
}

// MARK: - 앱 전체에서 하나

/// 기록이 끝나는 시각(UNIX 초). 0 이면 꺼짐.
static UNTIL: AtomicU64 = AtomicU64::new(0);
static RECORDER: Mutex<Option<Recorder>> = Mutex::new(None);

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// 남은 기록 시간. 시계를 되돌려도 [`RECORD_SECS`] 를 넘지 않는다. 순수 함수.
fn remaining(until: u64, now: u64) -> u64 {
    until.saturating_sub(now).min(RECORD_SECS)
}

/// 기록을 새로 시작한다(앞 기록은 지운다).
pub fn start() {
    *RECORDER.lock().unwrap_or_else(|e| e.into_inner()) = Some(Recorder::default());
    UNTIL.store(now_secs() + RECORD_SECS, Ordering::Relaxed);
}

/// 기록을 멈춘다. 적은 것은 앱을 끄거나 다시 시작할 때까지 볼 수 있다.
pub fn stop() {
    UNTIL.store(0, Ordering::Relaxed);
}

pub fn snapshot() -> ShapeSnapshot {
    let remaining_secs = remaining(UNTIL.load(Ordering::Relaxed), now_secs());
    let guard = RECORDER.lock().unwrap_or_else(|e| e.into_inner());
    ShapeSnapshot {
        remaining_secs,
        shapes: guard.as_ref().map(Recorder::shapes).unwrap_or_default(),
        dropped: guard.as_ref().map_or(0, |r| r.dropped),
    }
}

/// 지금 기록 중인가 — 부르는 쪽은 이것이 참일 때만 본문을 살핀다.
#[inline]
pub fn armed() -> bool {
    let until = UNTIL.load(Ordering::Relaxed);
    until != 0 && still_armed(until)
}

#[cold]
fn still_armed(until: u64) -> bool {
    if remaining(until, now_secs()) > 0 {
        return true;
    }
    // 그사이 다시 켰으면(값이 바뀌었으면) 끄지 않는다.
    let _ = UNTIL.compare_exchange(until, 0, Ordering::Relaxed, Ordering::Relaxed);
    false
}

/// 본문 하나의 모양을 적는다(꺼져 있으면 아무것도 하지 않는다).
pub fn record(label: &str, body: Option<&Value>) {
    if !armed() {
        return;
    }
    if let Some(r) = RECORDER.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        r.add(label, body);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// 값은 하나도 남지 않는다 — 글·숫자·ID·닉네임·주소, 이름 자리에 온 ID, 글 속 JSON 까지.
    #[test]
    fn keeps_names_and_kinds_but_no_values() {
        let s = shape_of(Some(&json!({
            "level": 73519, "ratio": 0.731, "active": true, "none": null,
            "nickname": "비밀닉네임", "userIdHash": "0123456789abcdef0123456789abcdef",
            "extras": "{\"accessToken\":\"tok-비밀\",\"osType\":\"PC\"}",
            "0123456789abcdef0123456789abcdef": 1, "abcdefabcdefabcdef": 1, "비밀닉": 2, "user-1": 3,
            "emojis": {"secretname": "https://example.com/secret"},
            "livePlaybackJson": "{\"secretname\":1}",
            "list": [{"a": 1}, {"a": 2}, {"a": "x"}],
        })));
        assert_eq!(
            s,
            "{active: 참거짓, emojis: (안 적음), extras: 글 속 {accessToken: 글, osType: 글}, level: 정수, \
             list: [{a: 정수} | {a: 글}], livePlaybackJson: (안 적음), nickname: 글, none: 없음, ratio: 소수, \
             userIdHash: 글, (이름 숨김)}"
        );
        for secret in [
            "73519", "731", "비밀", "0123", "abcdef", "tok", "PC", "example", "secret", "user-1",
        ] {
            assert!(!s.contains(secret), "{secret} 이 남았다");
        }
        assert_eq!(shape_of(None), "본문 없음");
        // 사람이 JSON 처럼 쓴 글은 풀지 않는다
        let typed = json!({"msg": "{\"feverSecretWord\":1}", "nickname": "[{\"hidden\":1}]", "liveTitle": "{\"x\":1}"});
        assert_eq!(
            shape_of(Some(&typed)),
            "{liveTitle: 글, msg: 글, nickname: 글}"
        );
        assert!(!mentions(&typed));
    }

    /// 필드 이름·이벤트 이름에서만 찾는다. 사람이 쓴 글은 단서로 쓰지 않는다.
    #[test]
    fn mentions_looks_at_names_not_text() {
        assert!(!mentions(&json!({"msg": "fever time 피버", "a": "Fever"})));
        assert!(mentions(&json!({"a": {"myFeverInfo": 1}})));
        assert!(mentions(&json!({"kind": "FEVER_X"})));
        assert!(mentions(&json!({"extras": "{\"feverLevel\":1}"})));
    }

    /// 이상한 입력에도 크기가 묶인다.
    #[test]
    fn stays_bounded() {
        let mut deep = json!(1);
        for _ in 0..30 {
            deep = json!({ "a": deep });
        }
        assert!(shape_of(Some(&deep)).ends_with("{a: …}}}}}}"));
        let wide: Map<String, Value> = (0..400u32)
            .map(|i| {
                let c = |n: u32| char::from(b'g' + u8::try_from(n % 20).unwrap_or(0));
                let inner = json!({"name_of_inner_field_one": 1, "name_of_inner_field_two": "x", "name_of_inner_field_three": []});
                (format!("field_{}{}{}", c(i), c(i / 20), c(i / 400)), inner)
            })
            .collect();
        assert!(shape_of(Some(&Value::Object(wide))).chars().count() <= MAX_SHAPE_CHARS + 1);
        let mut r = Recorder::default();
        for i in 0..100 {
            r.add(&i.to_string(), None);
        }
        assert_eq!((r.shapes().len(), r.dropped), (MAX_SHAPES, 60));
        assert_eq!(r.shapes()[2].label, "2", "처음 온 차례대로");
        let mut one = Recorder::default();
        for i in 0..20 {
            let name: String = std::iter::repeat_n('a', i + 1).collect();
            one.add("같은 이름표", Some(&json!({ name: 1 })));
        }
        assert_eq!((one.shapes().len(), one.dropped), (MAX_PER_LABEL, 12));
    }

    #[test]
    fn remaining_time_is_capped() {
        assert_eq!(remaining(0, 100), 0);
        assert_eq!(remaining(100, 100), 0);
        assert_eq!(remaining(160, 100), 60);
        assert_eq!(
            remaining(100_000, 0),
            RECORD_SECS,
            "시계를 되돌려도 1시간까지만"
        );
    }

    /// 전역 기록기 — 켠 동안만 적고, 끄면 남겨 두되 더하지 않는다. 다시 켜면 새로 시작한다.
    #[test]
    fn global_recorder_follows_start_and_stop() {
        let count = || snapshot().shapes.iter().map(|s| s.count).sum::<u64>();
        let body = json!({"a": 1});
        record("검사", Some(&body));
        assert!(!armed());
        assert_eq!(count(), 0);
        start();
        record("검사", Some(&body));
        record("검사", Some(&body));
        assert!(armed());
        assert_eq!(count(), 2);
        assert!(snapshot().remaining_secs > RECORD_SECS - 5);
        stop();
        record("검사", Some(&body));
        assert_eq!((count(), snapshot().remaining_secs), (2, 0));
        start();
        assert_eq!(count(), 0);
        stop();
    }
}
