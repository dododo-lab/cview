//! 정밀 최적화 37차(core) — 채팅 뮤트(/mute) 만료를 벽시계로 잰다.
//!
//! - M01 뮤트(60초)를 건 뒤 Mac 이 잠들어 벽시계로 2시간이 지나면(단조 시계는 멈춤) 깨어난 즉시 풀려 있다 — 예전엔
//!   `Instant` 로 재 잠든 시간을 빼고 남은 시간만큼 더 가렸다.
//! - M02 잠든 사이 만료된 뮤트는 활성 규칙이 아니고 정리 대상이다(`has_active_rules`·`clean_expired_mutes`).
//! - M03 아직 만료 전이면(벽시계 30초 경과) 그대로 가린다.
//! - K01 키워드 필터가 본문을 복사하지 않고 판정해도(소문자로 바꿀 글자가 없을 때) 대소문자·한글·그리스어 시그마·
//!   특수 매핑(İ) 섞인 본문의 판정이 `to_lowercase` 와 같다.

use std::time::Duration;

use cview_core::models::chat::ChatMessage;

use crate::moderation::{ChatModerationService, test_wall_clock};

fn msg(user: &str) -> ChatMessage {
    ChatMessage::with_id("m1", "n", "본문").user_id(user)
}

#[test]
fn m01_mute_expires_by_wall_clock_across_sleep() {
    let svc = ChatModerationService::new();
    svc.mute_user("u1", 60.0);
    assert!(svc.is_muted("u1"));
    test_wall_clock::advance(Duration::from_secs(2 * 3600));
    assert!(
        !svc.is_muted("u1"),
        "잠든 사이 만료된 뮤트가 깨어난 뒤에도 남았다"
    );
    assert_eq!(svc.filter_messages(&[msg("u1")]).len(), 1);
    assert!(svc.should_show(&msg("u1")));
}

#[test]
fn m02_expired_mute_is_pruned_after_sleep() {
    let svc = ChatModerationService::new();
    svc.mute_user("u1", 60.0);
    assert!(svc.has_active_rules());
    test_wall_clock::advance(Duration::from_secs(61));
    assert!(
        !svc.has_active_rules(),
        "만료된 뮤트가 활성 규칙으로 남았다"
    );
    assert_eq!(svc.muted_entry_count(), 0);
}

#[test]
fn m03_unexpired_mute_still_hides() {
    let svc = ChatModerationService::new();
    let _ = svc.process_command("/mute u1 60");
    test_wall_clock::advance(Duration::from_secs(30));
    assert!(svc.is_muted("u1"));
    assert!(svc.filter_messages(&[msg("u1")]).is_empty());
}

#[test]
fn k01_keyword_filter_matches_to_lowercase_semantics() {
    use crate::moderation::{ChatFilter, FilterType};
    let words = vec![
        "광고".to_string(),
        "SPAM".to_string(),
        "ὀδυσσεύς".to_string(),
        "i̇stanbul".to_string(),
    ];
    let filter = ChatFilter::new(FilterType::Keyword(words.clone()), true);
    let cases = [
        "광고 문의는 여기",
        "그냥 채팅 ㅋㅋ",
        "this is spam",
        "This Is SPAM!",
        "ὈΔΥΣΣΕΎΣ",
        "ὀδυσσεύς",
        "İSTANBUL",
        "istanbul",
        "ǅ 타이틀케이스",
        "",
    ];
    for content in cases {
        let lc = content.to_lowercase();
        let expected = words
            .iter()
            .map(|w| w.to_lowercase())
            .any(|w| !w.is_empty() && lc.contains(&w));
        let m = ChatMessage::with_id("m", "n", content).user_id("u");
        assert_eq!(filter.should_filter(&m), expected, "{content}");
    }
}
