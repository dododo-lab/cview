//! 채팅 아바타 — 시청자(userIdHash = 채널 ID)의 채널 사진 주소를 찾아 준다.
//!
//! 치지직 채팅 메시지의 `profile.profileImageUrl` 은 늘 빈 문자열로 온다(2026-11-12 인기 라이브 4곳 242건 실측).
//! 그래서 화면은 먼저 사용자 ID 로 정해지는 랜덤 아이콘을 그리고, 프런트(`chat-avatar.js`)가 천천히(초당 몇 건)
//! 이 명령으로 사진을 물어 찾으면 덮는다. 같은 사람은 앱이 켜져 있는 동안 다시 묻지 않게 여기서 기억한다
//! (사진 없음도 기억 — 사진이 없는 시청자가 더 많다). 네트워크 실패는 기억하지 않아 다음에 다시 묻는다.
//! 돌려줄 때 "사진 없음"은 빈 문자열, "모름"(네트워크 실패·이번에 묻지 못함)은 `null` 로 구분해 프런트가
//! 모름만 나중에 다시 묻게 한다.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};

use cview_core::error::ApiError;
use tauri::State;

use super::CmdResult;
use crate::state::AppServices;

/// 한 번에 물을 수 있는 사용자 수 — 프런트는 더 작게 나눠 보낸다.
pub const MAX_BATCH: usize = 8;
/// 기억할 사용자 수(오래된 것부터 잊는다). 한 항목은 ID(≈32자) + 주소(≈100자).
pub const CACHE_CAP: usize = 6000;

/// 사용자 ID 로 쓸 수 있는가 — 영숫자 해시만(경로를 바꿀 글자가 섞이면 보내지 않는다).
pub fn is_plain_user_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// 사용자 → 사진 주소(`None` = 사진 없음) 기억. 넣은 순서로 오래된 것부터 잊는다.
#[derive(Debug, Default)]
pub struct AvatarCache {
    map: HashMap<String, Option<String>>,
    order: VecDeque<String>,
    cap: usize,
}

impl AvatarCache {
    pub fn new(cap: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            cap: cap.max(1),
        }
    }

    /// 아는 사용자면 `Some(결과)`, 모르면 `None`.
    pub fn get(&self, user_id: &str) -> Option<Option<String>> {
        self.map.get(user_id).cloned()
    }

    pub fn put(&mut self, user_id: &str, url: Option<String>) {
        if self.map.insert(user_id.to_string(), url).is_none() {
            self.order.push_back(user_id.to_string());
        }
        while self.map.len() > self.cap {
            match self.order.pop_front() {
                Some(old) => {
                    self.map.remove(&old);
                }
                None => break,
            }
        }
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }
}

fn cache() -> &'static Mutex<AvatarCache> {
    static CACHE: OnceLock<Mutex<AvatarCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(AvatarCache::new(CACHE_CAP)))
}

/// 응답을 기억할 결과로 — 받았으면 사진 주소(없으면 `None`), 채널이 없다는 응답(404·빈 내용)도 "사진 없음".
/// 그 밖의 실패(네트워크·429·5xx)는 `None` — 기억하지 않는다.
pub fn outcome(result: Result<Option<String>, ApiError>) -> Option<Option<String>> {
    match result {
        Ok(url) => Some(url),
        Err(ApiError::EmptyContent) => Some(None),
        Err(ApiError::HttpError { status_code: 404 }) => Some(None),
        Err(_) => None,
    }
}

/// 기억한 결과 → 화면에 돌려줄 값. 사진 있음 = 주소, 사진 없음 = 빈 문자열(다시 묻지 않는다),
/// 모름(`None` — 기억에 없음·네트워크 실패) = `null`(프런트가 나중에 다시 묻는다).
pub fn reply(known: Option<Option<String>>) -> Option<String> {
    known.map(Option::unwrap_or_default)
}

/// 물어볼 ID 들 — 기억에 없고 쓸 수 있는 ID 만, 같은 ID 는 한 번만(그 ID 가 나온 자리 모두를 함께 채운다),
/// 서로 다른 ID 는 `MAX_BATCH` 개까지. `known(id)` 가 참이면 이미 아는 ID.
pub fn pick_asks(ids: &[String], known: impl Fn(&str) -> bool) -> Vec<(String, Vec<usize>)> {
    let mut asks: Vec<(String, Vec<usize>)> = Vec::new();
    for (i, id) in ids.iter().enumerate() {
        if known(id) || !is_plain_user_id(id) {
            continue;
        }
        if let Some((_, slots)) = asks.iter_mut().find(|(a, _)| a.as_str() == id.as_str()) {
            slots.push(i);
        } else if asks.len() < MAX_BATCH {
            asks.push((id.clone(), vec![i]));
        }
    }
    asks
}

/// 사용자 ID 들의 채널 사진 주소 — 입력 순서대로. 사진 없음은 `""`, 모르면(네트워크 실패·`MAX_BATCH` 를 넘어
/// 이번에 묻지 못한 몫) `null`. 잘못된 ID 는 물을 수 없으니 `""`(사진 없음)로 답한다.
#[tauri::command]
pub async fn chat_avatars(
    services: State<'_, AppServices>,
    user_ids: Vec<String>,
) -> CmdResult<Vec<Option<String>>> {
    let ids: Vec<String> = user_ids.into_iter().map(|u| u.trim().to_string()).collect();
    let mut out: Vec<Option<String>> = vec![None; ids.len()];
    let asks = {
        let c = cache().lock().unwrap_or_else(|p| p.into_inner());
        for (i, id) in ids.iter().enumerate() {
            if !is_plain_user_id(id) {
                out[i] = Some(String::new());
            } else if let Some(hit) = c.get(id) {
                out[i] = reply(Some(hit));
            }
        }
        pick_asks(&ids, |id| c.get(id).is_some())
    };
    let api = &services.api;
    let fetched = futures_util::future::join_all(asks.into_iter().map(|(id, slots)| async move {
        let r = api
            .channel_avatar(&id)
            .await
            .map(|a| a.channel_image_url.map(|u| u.to_string()));
        (id, slots, outcome(r))
    }))
    .await;
    let mut c = cache().lock().unwrap_or_else(|p| p.into_inner());
    for (id, slots, r) in fetched {
        if let Some(url) = &r {
            c.put(&id, url.clone());
        }
        let ans = reply(r);
        for i in slots {
            out[i] = ans.clone();
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_ids_only() {
        assert!(is_plain_user_id("0123abcdEF"));
        assert!(is_plain_user_id("a_b-c"));
        assert!(!is_plain_user_id(""));
        assert!(!is_plain_user_id("../x"));
        assert!(!is_plain_user_id("a/b"));
        assert!(!is_plain_user_id("a?b"));
        assert!(!is_plain_user_id(&"a".repeat(65)));
    }

    #[test]
    fn cache_remembers_misses_and_forgets_oldest() {
        let mut c = AvatarCache::new(2);
        assert_eq!(c.get("a"), None);
        c.put("a", Some("https://x/a.png".into()));
        c.put("b", None);
        assert_eq!(c.get("a"), Some(Some("https://x/a.png".into())));
        assert_eq!(c.get("b"), Some(None), "사진 없음도 기억한다");
        // 같은 키를 다시 넣어도 순서 목록이 늘지 않는다
        c.put("b", None);
        c.put("c", None);
        assert_eq!(c.len(), 2);
        assert_eq!(c.get("a"), None, "가장 오래된 것부터 잊는다");
        assert!(c.get("c").is_some());
    }

    #[test]
    fn outcome_caches_only_definite_answers() {
        assert_eq!(outcome(Ok(Some("u".into()))), Some(Some("u".into())));
        assert_eq!(outcome(Ok(None)), Some(None));
        assert_eq!(outcome(Err(ApiError::EmptyContent)), Some(None));
        assert_eq!(outcome(Err(ApiError::http(404))), Some(None));
        assert_eq!(outcome(Err(ApiError::http(429))), None);
        assert_eq!(outcome(Err(ApiError::http(500))), None);
    }

    #[test]
    fn reply_separates_no_photo_from_unknown() {
        assert_eq!(reply(Some(Some("u".into()))), Some("u".into()));
        assert_eq!(
            reply(Some(None)),
            Some(String::new()),
            "사진 없음은 빈 문자열"
        );
        assert_eq!(reply(None), None, "모름은 null");
        // 네트워크 실패는 모름으로, 채널 없음(404)은 사진 없음으로
        assert_eq!(reply(outcome(Err(ApiError::http(500)))), None);
        assert_eq!(
            reply(outcome(Err(ApiError::http(404)))),
            Some(String::new())
        );
    }

    #[test]
    fn asks_each_id_once_and_caps_distinct_ids() {
        let ids: Vec<String> = ["aa", "bb", "aa", "../x", "cc", "bb"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let asks = pick_asks(&ids, |id| id == "cc");
        assert_eq!(
            asks,
            vec![
                ("aa".to_string(), vec![0, 2]),
                ("bb".to_string(), vec![1, 5])
            ],
            "같은 ID 는 한 번만 묻고 나온 자리를 모두 채운다, 아는 ID·잘못된 ID 는 묻지 않는다"
        );
        let many: Vec<String> = (0..MAX_BATCH + 3).map(|i| format!("u{i}")).collect();
        let mut doubled = many.clone();
        doubled.extend(many.iter().cloned());
        let asks = pick_asks(&doubled, |_| false);
        assert_eq!(asks.len(), MAX_BATCH, "서로 다른 ID 는 MAX_BATCH 까지");
        assert!(
            asks.iter().all(|(_, slots)| slots.len() == 2),
            "넘친 몫이 아닌 ID 는 두 자리 모두"
        );
    }
}
