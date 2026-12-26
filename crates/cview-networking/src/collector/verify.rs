//! 최신순 전체 라이브 sweep 의 검증기.

use crate::response::{AllLivesCollectionResult, AllLivesStopReason};

/// 최신순 전체 라이브 sweep 의 검증기 (Swift `StableCursorAllLivesVerifier`).
///
/// 명시적 terminal 까지 도달했고 ID 중복·서버 총계 충돌이 없으면 unique 개수를 검증 관측값으로
/// 확정한다. 예상 밖 중복은 `UnstableOrdering` 으로 강등한다.
pub fn verify_stable_cursor(result: AllLivesCollectionResult) -> AllLivesCollectionResult {
    if !result.is_complete() {
        return result;
    }
    let agrees_with_server = result
        .estimated_total
        .is_none_or(|t| t == result.items.len() as i64);
    if !result.stable_cursor_ordering_verified
        || result.deduplicated_count != 0
        || !agrees_with_server
    {
        let duplicate_count = result.deduplicated_count;
        return AllLivesCollectionResult {
            stop_reason: AllLivesStopReason::UnstableOrdering {
                attempts: 1,
                duplicate_count,
            },
            verified_observed_count: None,
            stable_cursor_ordering_verified: false,
            resume_point: None,
            ..result
        };
    }
    let count = result.items.len();
    AllLivesCollectionResult {
        verified_observed_count: Some(count),
        stable_cursor_ordering_verified: true,
        resume_point: None,
        ..result
    }
}
