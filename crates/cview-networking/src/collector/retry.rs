//! 재개 지점 만들기와 페이지 실패 뒤 다시 받기 규칙.

use std::time::Duration;

use cview_core::error::ApiError;

use crate::constants::api_defaults;
use crate::response::{AllLivesResumePoint, LivePageCursor};

pub(super) fn make_resume_point(
    cursor: Option<LivePageCursor>,
    last_ordered: Option<i64>,
    already_received: usize,
    received: usize,
) -> AllLivesResumePoint {
    AllLivesResumePoint {
        cursor_concurrent_user_count: cursor.and_then(|c| c.concurrent_user_count),
        cursor_live_id: cursor.and_then(|c| c.live_id),
        last_ordered_live_id: last_ordered,
        received_pages: already_received + received,
    }
}

/// 페이지 실패 뒤 다시 받기 전 기다릴 시간. `None` 이면 다시 받지 않는다(같은 답이 올 오류).
///
/// - 429(`RateLimited`): 서버가 말한 만큼(상한 [`api_defaults::MAX_RATE_LIMIT_RETRY_SECS`]) — 예전엔 300ms 뒤 곧바로
///   다시 때려 또 429 를 받고 partial 로 끝났다.
/// - 4xx·디코드·형식 오류·빈 응답: 다시 받지 않는다.
/// - 그 밖(시간 초과·연결 끊김·5xx): `retry_delay` 뒤 한 번. 순수 함수.
pub(crate) fn page_retry_wait(error: &ApiError, retry_delay: Duration) -> Option<Duration> {
    match error {
        ApiError::RateLimited { retry_after } => {
            let secs = if retry_after.is_finite() {
                retry_after.clamp(0.0, api_defaults::MAX_RATE_LIMIT_RETRY_SECS)
            } else {
                api_defaults::MAX_RATE_LIMIT_RETRY_SECS
            };
            Some(Duration::from_secs_f64(secs).max(retry_delay))
        }
        ApiError::HttpError { status_code: 429 } => Some(retry_delay),
        ApiError::HttpError { status_code } if (400..=499).contains(status_code) => None,
        ApiError::Unauthorized
        | ApiError::InvalidResponse
        | ApiError::DecodingFailed(_)
        | ApiError::MalformedResponse(_)
        | ApiError::EmptyContent => None,
        _ => Some(retry_delay),
    }
}
