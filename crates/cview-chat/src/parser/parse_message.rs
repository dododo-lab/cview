//! 채팅/이모티콘/최근채팅/후원 메시지 파싱.
//! 원본: `Sources/CViewChat/ChatMessageParser+ParseMessage.swift`,
//! `Sources/CViewChat/ChatMessageParser+ParseDonation.swift`.

use std::borrow::Cow;
use std::fmt;

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde::de::{self, DeserializeSeed, IgnoredAny, MapAccess, Visitor};
use serde_json::{Map, Value};

use super::{ChatMessageParser, body_str};
use crate::json::{
    Fnv1a, JsonSink, any_int, ns_bool, ns_int, ns_object, ns_object_array, ns_str,
    write_foundation_json, write_foundation_object,
};
use crate::protocol::ChatProtocolMessage;
use cview_core::models::chat::{
    ChatBadge, ChatExtras, ChatMessage, ChatProfile, ChatTitle, DonationInfo, EmojiMap,
    MessageType, SubscriptionInfo, is_plausible_url,
};

type Dict = Map<String, Value>;

#[derive(Debug)]
struct ParsedProfile {
    nickname: String,
    profile_image_url: Option<String>,
    user_role_code: Option<String>,
    badges: Vec<ChatBadge>,
    activity_badges: Vec<ChatBadge>,
    title: Option<ChatTitle>,
}

impl Default for ParsedProfile {
    fn default() -> Self {
        Self {
            nickname: "Unknown".into(),
            profile_image_url: None,
            user_role_code: None,
            badges: Vec::new(),
            activity_badges: Vec::new(),
            title: None,
        }
    }
}

#[derive(Debug, Default)]
struct ParsedExtras {
    emojis: EmojiMap,
    donation: Option<DonationInfo>,
    subscription: Option<SubscriptionInfo>,
    is_donation: bool,
    is_anonymous: bool,
    is_subscription: bool,
    is_system_message: bool,
    gift_type: Option<String>,
    gift_count: Option<i64>,
    mission_text: Option<String>,
}

/// `URL(string:)` 근사 — 받아들일 수 없는 값은 nil.
fn url(s: &str) -> Option<String> {
    is_plausible_url(s).then(|| s.to_string())
}

/// `dict[a] as? String ?? dict[b] as? String`.
fn str_either(dict: &Dict, a: &str, b: &str) -> Option<String> {
    ns_str(dict.get(a))
        .or_else(|| ns_str(dict.get(b)))
        .map(str::to_owned)
}

impl ChatMessageParser {
    /// cmd 93101 / 93103 / 15101 / 93102 공통. `bdy` 가 배열이거나 `{messageList: [...]}`.
    pub(crate) fn parse_chat_messages(&self, raw: &ChatProtocolMessage) -> Vec<ChatMessage> {
        let Some(body) = raw.bdy.as_ref() else {
            return Vec::new();
        };
        let items: &Vec<Value> = if let Some(array) = body.as_array() {
            array
        } else if let Some(list) = body
            .as_object()
            .and_then(|d| d.get("messageList"))
            .and_then(Value::as_array)
        {
            list
        } else {
            return Vec::new();
        };
        items
            .iter()
            .filter_map(Value::as_object)
            .map(|dict| self.parse_single_message(dict))
            .collect()
    }

    /// cmd 93102 — 실제 페이로드는 채팅 메시지와 같은 포맷.
    pub(crate) fn parse_donations(&self, raw: &ChatProtocolMessage) -> Vec<ChatMessage> {
        self.parse_chat_messages(raw)
    }

    fn parse_single_message(&self, dict: &Dict) -> ChatMessage {
        // 실시간 93101 은 축약 키, recent 15101 messageList 는 장문 키를 쓴다. 여기서 정규화.
        let msg = body_str(dict, "msg")
            .or_else(|| body_str(dict, "content"))
            .unwrap_or("")
            .to_string();
        let uid = body_str(dict, "uid")
            .or_else(|| body_str(dict, "userId"))
            .unwrap_or("")
            .to_string();
        let msg_time = any_int(dict.get("msgTime"))
            .or_else(|| any_int(dict.get("messageTime")))
            .unwrap_or(0);
        let msg_type_code =
            any_int(dict.get("msgTypeCode")).or_else(|| any_int(dict.get("messageTypeCode")));

        let extras_object = embedded_dictionary(dict.get("extras"));
        let msg_id = stable_message_id(
            dict,
            &msg,
            &uid,
            msg_time,
            msg_type_code,
            extras_object.as_deref(),
        );

        let parsed_profile = parse_profile(dict.get("profile"));
        let parsed_extras = parse_extras(extras_object.as_deref());

        let status =
            body_str(dict, "msgStatusType").or_else(|| body_str(dict, "messageStatusType"));
        let is_clean_bot_blinded = status == Some("CBOTBLIND");
        let is_blinded = is_clean_bot_blinded || status == Some("HIDDEN");
        let blind_text = if is_clean_bot_blinded {
            Self::CLEAN_BOT_BLIND_TEXT
        } else {
            Self::ADMIN_BLIND_TEXT
        };

        // msgTypeCode 우선: 10 = donation, 11 = subscription.
        let message_type = match msg_type_code {
            Some(10) => MessageType::Donation,
            Some(11) => MessageType::Subscription,
            _ if parsed_extras.is_donation => MessageType::Donation,
            _ if parsed_extras.is_subscription => MessageType::Subscription,
            _ if parsed_extras.is_system_message => MessageType::SystemMessage,
            _ => MessageType::Normal,
        };

        // 익명 후원: isAnonymous 플래그, 사용자 ID 가 "anonymous", 또는 프로필이 없어(null) 닉네임이
        // 비었거나 "Unknown". msgTypeCode 10 으로만 후원임을 알리는 줄(금액 비공개 등)도 같은 규칙을 쓴다.
        let mut nickname = parsed_profile.nickname;
        let is_anonymous_donation = message_type == MessageType::Donation
            && (parsed_extras.is_anonymous
                || uid.eq_ignore_ascii_case("anonymous")
                || nickname.trim().is_empty()
                || nickname == "Unknown");
        if is_anonymous_donation {
            nickname = Self::ANONYMOUS_NICKNAME.into();
        }
        let is_anonymous = parsed_extras.is_anonymous || is_anonymous_donation;

        let profile = ChatProfile::new(
            nickname.clone(),
            parsed_profile.profile_image_url.as_deref().and_then(url),
            parsed_profile.user_role_code,
            parsed_profile.badges.first().cloned(),
            parsed_profile.badges,
            parsed_profile.title,
            parsed_profile.activity_badges,
        );

        // 가려진 메시지는 원문·이모티콘·후원 extras 를 비운다(누출 방지). 익명 표시만은 남겨
        // 화면이 그 줄을 사용자 동작(말풍선·차단) 대상으로 삼지 않게 한다.
        let extras = if is_blinded {
            is_anonymous.then(|| ChatExtras {
                is_anonymous: Some(true),
                ..ChatExtras::default()
            })
        } else {
            Some(ChatExtras {
                emojis: (!parsed_extras.emojis.is_empty()).then_some(parsed_extras.emojis),
                os_type: None,
                streaming_channel_id: None,
                donation: parsed_extras.donation,
                subscription: parsed_extras.subscription,
                gift_type: parsed_extras.gift_type,
                gift_count: parsed_extras.gift_count,
                mission_text: parsed_extras.mission_text,
                is_anonymous: is_anonymous.then_some(true),
            })
        };

        ChatMessage {
            id: msg_id,
            user_id: Some(uid),
            nickname,
            content: if is_blinded {
                blind_text.to_string()
            } else {
                msg
            },
            timestamp: DateTime::<Utc>::from_timestamp_millis(msg_time).unwrap_or_default(),
            r#type: if is_blinded {
                MessageType::Normal
            } else {
                message_type
            },
            profile: Some(profile),
            extras,
            is_blinded,
        }
    }
}

/// [`parse_profile`] 이 읽는 프로필 칸. 나머지(`userIdHash`·`verifiedMark`·`streamingProperty` 의 순위·닉네임 색,
/// 활동 뱃지의 `activated` 등)는 문자열 JSON 에서 값 트리를 만들지 않고 건너뛴다.
pub(crate) const PROFILE_PICK: &[(&str, Pick)] = &[
    ("nickname", Pick::All),
    ("profileImageUrl", Pick::All),
    ("userRoleCode", Pick::All),
    ("badge", Pick::All),
    (
        "streamingProperty",
        Pick::Keys(&[("subscription", Pick::All)]),
    ),
    ("viewerBadges", Pick::Each(&[("badge", Pick::All)])),
    ("title", Pick::All),
    (
        "activityBadges",
        Pick::Each(&[
            ("imageUrl", Pick::All),
            ("imageURL", Pick::All),
            ("badgeId", Pick::All),
            ("title", Pick::All),
            ("badgeNo", Pick::All),
        ]),
    ),
];

fn parse_profile(value: Option<&Value>) -> ParsedProfile {
    let mut result = ParsedProfile::default();
    // 문자열 JSON 과 객체 payload 가 같은 규칙을 쓴다. 실시간 채팅은 늘 문자열 JSON 이라 읽는 키만 꺼낸다 —
    // 메시지마다 프로필 전체(20여 개 키·중첩 객체)를 값 트리로 만들던 것이 파싱 시간의 1/5 이었다.
    let parsed = match value {
        Some(Value::String(s)) => parse_object_keys(s, PROFILE_PICK).map(Cow::Owned),
        other => embedded_dictionary(other),
    };
    let Some(parsed) = parsed else {
        return result;
    };

    result.nickname = ns_str(parsed.get("nickname"))
        .unwrap_or("Unknown")
        .to_string();
    result.profile_image_url = ns_str(parsed.get("profileImageUrl")).map(str::to_owned);
    if let Some(role) = ns_str(parsed.get("userRoleCode")) {
        result.user_role_code = Some(role.to_owned());
    }

    // 1) badge (구형 호환)
    if let Some(badge) = ns_object(parsed.get("badge"))
        && let Some(img) = str_either(badge, "imageUrl", "imageURL")
    {
        result.badges.push(ChatBadge::new(
            url(&img),
            ns_str(badge.get("badgeId")).map(str::to_owned),
            None,
        ));
    }
    // 2) streamingProperty.subscription.badge (구독 뱃지)
    if let Some(subscription) =
        ns_object(parsed.get("streamingProperty")).and_then(|p| ns_object(p.get("subscription")))
        && let Some(sub_url) =
            ns_object(subscription.get("badge")).and_then(|b| str_either(b, "imageUrl", "imageURL"))
    {
        let tier = ns_int(subscription.get("tier"));
        let months = ns_int(subscription.get("accumulativeMonth"));
        result.badges.push(ChatBadge::new(
            url(&sub_url),
            Some(format!("subscription_{}", tier.unwrap_or(0))),
            months.map(|m| format!("{m}개월 구독")),
        ));
    }
    // 3) viewerBadges (채널 뱃지)
    if let Some(viewer_badges) = ns_object_array(parsed.get("viewerBadges")) {
        for vb in viewer_badges {
            if let Some(info) = ns_object(vb.get("badge"))
                && let Some(img) = str_either(info, "imageUrl", "imageURL")
            {
                let id = ns_str(info.get("badgeId")).map(str::to_owned);
                result
                    .badges
                    .push(ChatBadge::new(url(&img), id.clone(), id));
            }
        }
    }
    // 칭호
    if let Some(title) = ns_object(parsed.get("title")) {
        let name = ns_str(title.get("name")).unwrap_or("");
        if !name.is_empty() {
            result.title = Some(ChatTitle {
                name: name.to_owned(),
                color: ns_str(title.get("color")).map(str::to_owned),
            });
        }
    }
    // 활동 뱃지
    if let Some(activity) = ns_object_array(parsed.get("activityBadges")) {
        for badge in activity {
            if let Some(img) = str_either(badge, "imageUrl", "imageURL") {
                result.activity_badges.push(ChatBadge::new(
                    url(&img),
                    ns_str(badge.get("badgeId")).map(str::to_owned),
                    str_either(badge, "title", "badgeNo"),
                ));
            }
        }
    }
    result
}

fn parse_extras(object: Option<&Dict>) -> ParsedExtras {
    let mut result = ParsedExtras::default();
    let Some(dict) = object else { return result };

    // Emojis — 문자열 값만 받는다. null·숫자 등은 유효한 URL 이 될 수 없으므로 조용히 버린다.
    if let Some(emojis) = ns_object(dict.get("emojis")) {
        result.emojis = emojis
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
            .collect();
        if !result.emojis.is_empty() {
            tracing::debug!(
                count = result.emojis.len(),
                "parseExtras: 메시지당 이모티콘 수신"
            );
        }
    }

    // Donation — payAmount 는 정수 / 실수 / "1000" / "1,000" 모두 가능.
    // 금액 비공개 후원은 payAmount 가 없거나 0·숫자 아닌 값이다. 그때도 donationType(CHAT/VIDEO/MISSION…)
    // 이 있으면 후원으로 보고 금액만 비운다(`amount: None`). 둘 다 없으면 일반 채팅(예전 그대로).
    let pay = ChatMessageParser::parse_amount(dict.get("payAmount")).filter(|p| *p > 0);
    let donation_type = ns_str(dict.get("donationType"))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if pay.is_some() || donation_type.is_some() {
        result.is_donation = true;
        result.donation = Some(DonationInfo {
            amount: pay,
            currency: "KRW".into(),
            r#type: donation_type.unwrap_or("CHAT").to_owned(),
        });
    }

    if ns_bool(dict.get("isAnonymous")) == Some(true)
        || ns_bool(dict.get("anonymous")) == Some(true)
    {
        result.is_anonymous = true;
    }

    // 선물(구독 선물 등)·미션 내용 — 있을 때만 화면에 보탠다.
    result.gift_type = ns_str(dict.get("giftType"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    result.gift_count = ChatMessageParser::parse_amount(dict.get("quantity"))
        .or_else(|| ChatMessageParser::parse_amount(dict.get("giftCount")))
        .filter(|n| *n > 0);
    result.mission_text = ns_str(dict.get("missionText"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    if let Some(chat_type) = ns_str(dict.get("chatType")) {
        result.is_subscription = chat_type == "SUBSCRIPTION";
        result.is_system_message = chat_type == "SYSTEM";
    }

    if result.is_subscription {
        let month = ChatMessageParser::parse_amount(dict.get("month"))
            .or_else(|| ChatMessageParser::parse_amount(dict.get("accumulativeMonth")))
            .or_else(|| ChatMessageParser::parse_amount(dict.get("months")))
            .unwrap_or(1);
        result.subscription = Some(SubscriptionInfo {
            months: month,
            tier_name: str_either(dict, "tierName", "tierInfo"),
        });
    }
    result
}

/// `extras`/`profile` 은 JSON 문자열 또는 객체 — 둘 다 객체로 정규화한다. 객체면 복제하지 않고 빌려 준다
/// (최근 채팅 `messageList` 가 객체로 줄 때 메시지마다 extras·프로필 트리를 통째로 복제했다).
pub(crate) fn embedded_dictionary(value: Option<&Value>) -> Option<Cow<'_, Dict>> {
    match value? {
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(Value::Object(map)) => Some(Cow::Owned(map)),
            _ => None,
        },
        Value::Object(map) => Some(Cow::Borrowed(map)),
        _ => None,
    }
}

/// 문자열 JSON 에서 꺼낼 값의 모양 — [`parse_object_keys`].
#[derive(Debug, Clone, Copy)]
pub(crate) enum Pick {
    /// 값 전체를 [`Value`] 로.
    All,
    /// 객체면 이 키들만 남긴 객체, 객체가 아니면 `Null`(읽는 쪽 `ns_object` 는 어느 쪽이든 `None`).
    Keys(&'static [(&'static str, Pick)]),
    /// 배열이면 원소마다 [`Pick::Keys`] 규칙을 쓴 배열(객체가 아닌 원소는 `Null` — `ns_object_array` 가 예전처럼
    /// 배열 전체를 거절한다), 배열이 아니면 `Null`.
    Each(&'static [(&'static str, Pick)]),
}

/// JSON 객체 문자열에서 `pick` 이 가리키는 칸만 [`Value`] 로 꺼낸다. 다른 칸의 값은 트리를 만들지 않고 건너뛴다.
/// 같은 키가 거듭 오면 `serde_json::from_str::<Value>` 처럼 마지막 값을 쓴다. 객체가 아니거나 JSON 이 깨졌으면 `None`.
/// 건너뛴 칸은 문법만 검사한다 — 그 안의 범위 밖 숫자(`1e999`)·짝 없는 `\uD800` 은 예전과 달리 거절하지 않는다.
pub(crate) fn parse_object_keys(text: &str, pick: &'static [(&'static str, Pick)]) -> Option<Dict> {
    let mut de = serde_json::Deserializer::from_str(text);
    let value = PickSeed(Pick::Keys(pick)).deserialize(&mut de).ok()?;
    de.end().ok()?;
    match value {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

struct PickSeed(Pick);

impl<'de> DeserializeSeed<'de> for PickSeed {
    type Value = Value;
    fn deserialize<D: de::Deserializer<'de>>(self, d: D) -> Result<Value, D::Error> {
        match self.0 {
            Pick::All => Value::deserialize(d),
            other => d.deserialize_any(PickVisitor(other)),
        }
    }
}

/// [`Pick::Keys`]·[`Pick::Each`] 의 방문자 — 모양이 맞지 않는 값은 끝까지 읽고 `Null` 로 둔다.
struct PickVisitor(Pick);

impl<'de> Visitor<'de> for PickVisitor {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("any JSON value")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Value, A::Error> {
        let Pick::Keys(keys) = self.0 else {
            while access.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            return Ok(Value::Null);
        };
        let mut out = Dict::new();
        while let Some(index) = access.next_key_seed(KeyIndex(keys))? {
            match index {
                Some(i) => {
                    let (key, pick) = keys[i];
                    out.insert(key.to_owned(), access.next_value_seed(PickSeed(pick))?);
                }
                None => {
                    access.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(Value::Object(out))
    }
    fn visit_seq<A: de::SeqAccess<'de>>(self, mut access: A) -> Result<Value, A::Error> {
        let Pick::Each(keys) = self.0 else {
            while access.next_element::<IgnoredAny>()?.is_some() {}
            return Ok(Value::Null);
        };
        let mut out = Vec::new();
        while let Some(item) = access.next_element_seed(PickSeed(Pick::Keys(keys)))? {
            out.push(item);
        }
        Ok(Value::Array(out))
    }
    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_str<E: de::Error>(self, _: &str) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
}

/// 키를 할당하지 않고 `keys` 안의 위치로 바꾼다(없으면 `None`).
struct KeyIndex(&'static [(&'static str, Pick)]);

impl<'de> DeserializeSeed<'de> for KeyIndex {
    type Value = Option<usize>;
    fn deserialize<D: de::Deserializer<'de>>(self, d: D) -> Result<Option<usize>, D::Error> {
        d.deserialize_str(self)
    }
}

impl<'de> Visitor<'de> for KeyIndex {
    type Value = Option<usize>;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("an object key")
    }
    fn visit_str<E: de::Error>(self, key: &str) -> Result<Option<usize>, E> {
        Ok(self.0.iter().position(|(k, _)| *k == key))
    }
}

/// 서버 제공 ID 또는 페이로드 해시 기반 결정론적 메시지 ID.
pub(crate) fn stable_message_id(
    dict: &Dict,
    msg: &str,
    uid: &str,
    msg_time: i64,
    msg_type_code: Option<i64>,
    normalized_extras: Option<&Dict>,
) -> String {
    for key in ["messageId", "msgId", "id", "chatLogId"] {
        if let Some(server_id) = body_str(dict, key).filter(|s| !s.is_empty()) {
            return server_id.to_owned();
        }
    }

    // `"{uid}|{msg_time}|{type}|{msg}|{extras 지문}"` 의 FNV-1a — 문자열을 만들지 않고 바로 해시한다(값은 같다).
    // 숫자도 문자열로 만들지 않고 해시에 바로 쓴다.
    use std::fmt::Write as _;
    let mut h = Fnv1a::default();
    h.push_str(uid);
    h.push('|');
    let _ = write!(h, "{msg_time}");
    h.push('|');
    let _ = write!(h, "{}", msg_type_code.unwrap_or(0));
    h.push('|');
    h.push_str(msg);
    h.push('|');
    write_extras_fingerprint(&mut h, dict.get("extras"), normalized_extras);
    let hash = h.finish();
    let owner = if uid.is_empty() { "anon" } else { uid };
    format!("{owner}_{msg_time}_{hash:x}")
}

/// 중첩 사전 순서 / JSON 공백 / 문자열 대 객체 표현 차이를 지운 extras 정체성을 `out` 에 쓴다.
fn write_extras_fingerprint(
    out: &mut impl JsonSink,
    value: Option<&Value>,
    normalized: Option<&Dict>,
) {
    let Some(value) = value else {
        return;
    };
    if let Some(obj) = normalized {
        return write_foundation_object(out, obj);
    }
    match value {
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(v @ Value::Object(_)) => write_foundation_json(out, &v),
            _ => out.push_str(text),
        },
        Value::Object(_) => write_foundation_json(out, value),
        _ => {}
    }
}
