//! `Sources/CViewNetworking/ChzzkAPIClient+LiveCollection.swift` 의 `AllLivesCollector` ·
//! `StableCursorAllLivesVerifier` 포팅 — 치지직 전체 라이브 커서 수집기와 그 검증기.
//!
//! 네트워크 호출을 클로저로 분리해 실제 HTTP 없이 회귀 테스트한다. 정상 완료 판정은 명시적인
//! terminal cursor 뿐이다. 취소는 `fetch_page` 가 [`ApiError::Cancelled`] 를 돌려주거나 호출자가
//! future 를 drop 하는 것으로 표현한다(Swift `Task.isCancelled` 대응).
//!
//! 나눈 파일: `retry`(재개 지점·실패 뒤 다시 받기 규칙), `verify`(안정 커서 검증기). 수집 루프는 이 파일에 둔다.

use std::collections::HashSet;
use std::future::Future;
use std::time::Duration;

use cview_core::error::ApiError;
use cview_core::models::LiveInfo;

use crate::response::{
    AllLivesCollectionResult, AllLivesProgress, AllLivesResumePoint, AllLivesStopReason,
    LivePageCursor, NextMetadataState, PageMetadataState, PagedContent,
};

mod retry;
mod verify;

use retry::make_resume_point;
use retry::page_retry_wait;
pub use verify::verify_stable_cursor;

/// 진행률 콜백 디바운스 간격(페이지) — Swift `PerfTuning.Networking.progressCallbackPageInterval`.
pub const PROGRESS_CALLBACK_PAGE_INTERVAL: usize = 5;

/// 수집 옵션.
#[derive(Debug, Clone)]
pub struct CollectorOptions {
    pub max_pages: usize,
    pub retry_delay: Duration,
    pub page_delay: Duration,
    /// `LATEST` 계약(liveId 엄격 내림차순 + `page.next.liveId == 페이지 마지막 ID`)을 매 응답에서 검증한다.
    pub validate_descending_live_id_cursor: bool,
    /// 이어 받을 지점 (NET-4).
    pub start: Option<AllLivesResumePoint>,
    /// 이미 가진 liveId — 겹치면 `deduplicated_count` 로 잡힌다.
    pub seed_live_ids: HashSet<i64>,
    /// 이 값 이하 원소를 만나면 그 앞까지만 받고 `ReachedBoundary` 로 끝낸다.
    pub boundary_live_id: Option<i64>,
}

impl CollectorOptions {
    pub fn new(max_pages: usize) -> Self {
        Self {
            max_pages,
            retry_delay: Duration::from_millis(300),
            page_delay: Duration::from_millis(50),
            validate_descending_live_id_cursor: false,
            start: None,
            seed_live_ids: HashSet::new(),
            boundary_live_id: None,
        }
    }
}

/// 전체 라이브를 커서 끝까지 수집한다.
///
/// - `fetch_page`: 커서로 한 페이지를 받는다.
/// - `should_pause`: 페이지 사이(cursor 전진 뒤, 대기 전)에 묻는다. true 면 `Paused` + 재개 지점.
/// - `on_progress`: 첫 페이지, 이후 [`PROGRESS_CALLBACK_PAGE_INTERVAL`] 마다, 마지막 페이지에 호출.
pub async fn collect<F, Fut, P, PFut, G>(
    options: CollectorOptions,
    fetch_page: F,
    should_pause: P,
    on_progress: G,
) -> AllLivesCollectionResult
where
    F: Fn(Option<LivePageCursor>) -> Fut,
    Fut: Future<Output = Result<PagedContent<LiveInfo>, ApiError>>,
    P: Fn() -> PFut,
    PFut: Future<Output = bool>,
    G: Fn(AllLivesProgress),
{
    // 재개하면 이미 받은 페이지만큼 상한을 줄여, 조각을 이어 붙여도 전체 상한이 유지된다.
    let already = options.start.map_or(0, |s| s.received_pages);
    let safety_max_pages = options.max_pages.max(1).saturating_sub(already).max(1);
    let mut all: Vec<LiveInfo> = Vec::new();
    // 옵션은 값으로 받았다 — seed 집합(재개 순회면 수천 개)을 복제하지 않고 옮긴다.
    let mut seen_ids = options.seed_live_ids;
    let mut seen_cursors: HashSet<LivePageCursor> = HashSet::new();
    let mut cursor: Option<LivePageCursor> = options.start.and_then(|s| s.cursor());
    let mut first_live_id: Option<i64> = None;
    let mut resume_point: Option<AllLivesResumePoint> = None;
    let mut requested_pages = 0usize;
    let mut received_pages = 0usize;
    let mut raw_item_count = 0usize;
    let mut estimated_total: Option<i64> = None;
    let stop_reason;
    let mut previous_ordered: Option<i64> = options.start.and_then(|s| s.last_ordered_live_id);
    let interval = PROGRESS_CALLBACK_PAGE_INTERVAL;
    let mut last_reported_page: isize = -(interval as isize);

    loop {
        requested_pages += 1;
        let response = match fetch_page(cursor).await {
            Ok(r) => r,
            Err(ApiError::Cancelled) => {
                stop_reason = AllLivesStopReason::Cancelled;
                resume_point = Some(make_resume_point(
                    cursor,
                    previous_ordered,
                    already,
                    received_pages,
                ));
                break;
            }
            Err(first) => {
                // 일시 실패만 1회 재시도한다. 재시도도 실패하면 현재까지의 결과는 partial 이다.
                // 다시 받아도 같은 답일 오류(4xx·디코드·형식·빈 응답)는 곧바로 partial 로 끝낸다 — 예전엔 무엇이든 한 번 더 보냈다.
                let wait = match page_retry_wait(&first, options.retry_delay) {
                    Some(wait) => wait,
                    None => {
                        stop_reason = AllLivesStopReason::PartialFailure {
                            page: requested_pages,
                            message: first.to_string(),
                        };
                        resume_point = Some(make_resume_point(
                            cursor,
                            previous_ordered,
                            already,
                            received_pages,
                        ));
                        break;
                    }
                };
                if !wait.is_zero() {
                    tokio::time::sleep(wait).await;
                }
                match fetch_page(cursor).await {
                    Ok(r) => r,
                    Err(ApiError::Cancelled) => {
                        stop_reason = AllLivesStopReason::Cancelled;
                        resume_point = Some(make_resume_point(
                            cursor,
                            previous_ordered,
                            already,
                            received_pages,
                        ));
                        break;
                    }
                    Err(e) => {
                        stop_reason = AllLivesStopReason::PartialFailure {
                            page: requested_pages,
                            message: e.to_string(),
                        };
                        // 네트워크 실패는 같은 cursor 부터 이어 받을 수 있다.
                        resume_point = Some(make_resume_point(
                            cursor,
                            previous_ordered,
                            already,
                            received_pages,
                        ));
                        break;
                    }
                }
            }
        };

        received_pages += 1;
        if estimated_total.is_none() {
            estimated_total = response.total_count;
        }

        let mut invalid_live_id_count = 0usize;
        let mut boundary_hit: Option<i64> = None;
        let mut accepted: Vec<&LiveInfo> = Vec::new();
        for info in &response.data {
            if info.live_id <= 0 {
                invalid_live_id_count += 1;
                continue;
            }
            if let Some(boundary) = options.boundary_live_id
                && info.live_id <= boundary
            {
                boundary_hit = Some(info.live_id);
                break;
            }
            accepted.push(info);
            if first_live_id.is_none() {
                first_live_id = Some(info.live_id);
            }
            raw_item_count += 1;
            if seen_ids.insert(info.live_id) {
                all.push(info.clone());
            }
        }

        // 관대한 decode 가 0 으로 대체한 식별자도 누락이다 — 하나라도 있으면 이 페이지에서 종료.
        let dropped = response.data_decoding_failure_count + invalid_live_id_count;
        let has_dropped = dropped > 0;

        let mut ordering_violation: Option<&'static str> = None;
        if options.validate_descending_live_id_cursor && !has_dropped {
            for info in &accepted {
                if previous_ordered.is_some_and(|p| info.live_id >= p) {
                    ordering_violation = Some("최신순 liveId가 엄격한 내림차순이 아닙니다.");
                    break;
                }
                previous_ordered = Some(info.live_id);
            }
        }

        let has_decoded_page_metadata =
            response.page_metadata_state == PageMetadataState::Decoded && response.page.is_some();
        // 실 API 는 짧은 마지막 데이터 페이지 뒤 `data: [], page: null` 을 한 번 더 반환한다.
        let has_explicit_terminal = response.page_metadata_state == PageMetadataState::Terminal
            && response.data.is_empty()
            && response.is_size_metadata_decoded
            && response.size == 0;
        let next_state = response.page.as_ref().map(|p| p.next_metadata_state);
        let has_object_terminal =
            has_decoded_page_metadata && next_state == Some(NextMetadataState::Terminal);
        let next_cursor = response.page.as_ref().and_then(|p| p.next);
        let has_decoded_next_cursor = has_decoded_page_metadata
            && next_state == Some(NextMetadataState::Decoded)
            && next_cursor.is_some();
        let cursor_malformed = has_decoded_next_cursor
            && next_cursor
                .is_some_and(|c| c.concurrent_user_count.is_none() || c.live_id.is_none());
        let cursor_exhausted = has_explicit_terminal || has_object_terminal;
        let cursor_repeated = match next_cursor {
            Some(c) if has_decoded_next_cursor && !cursor_malformed => !seen_cursors.insert(c),
            _ => false,
        };
        let reached_limit = received_pages >= safety_max_pages;
        let has_valid_page_metadata =
            has_explicit_terminal || has_object_terminal || has_decoded_next_cursor;
        let pagination_malformed = !has_valid_page_metadata || cursor_malformed;
        if options.validate_descending_live_id_cursor
            && ordering_violation.is_none()
            && boundary_hit.is_none()
            && has_decoded_next_cursor
        {
            let page_last = response.data.last().map(|l| l.live_id);
            if page_last.is_none() || page_last != next_cursor.and_then(|c| c.live_id) {
                ordering_violation = Some("다음 cursor liveId가 페이지 마지막 liveId와 다릅니다.");
            }
        }
        let is_last_page = has_dropped
            || ordering_violation.is_some()
            || boundary_hit.is_some()
            || pagination_malformed
            || cursor_exhausted
            || cursor_repeated
            || reached_limit;

        let page_for_callback = received_pages as isize;
        if page_for_callback == 1
            || page_for_callback - last_reported_page >= interval as isize
            || is_last_page
        {
            last_reported_page = page_for_callback;
            on_progress(AllLivesProgress {
                current_count: all.len(),
                estimated_total,
                current_page: received_pages,
                deduplicated_count: raw_item_count.saturating_sub(all.len()),
            });
        }

        if has_dropped {
            stop_reason = AllLivesStopReason::PartialFailure {
                page: received_pages,
                message: format!("페이지 데이터 {dropped}개를 정확히 식별하지 못했습니다."),
            };
            break;
        }
        if let Some(message) = ordering_violation {
            stop_reason = AllLivesStopReason::PartialFailure {
                page: received_pages,
                message: message.into(),
            };
            break;
        }
        if let Some(live_id) = boundary_hit {
            stop_reason = AllLivesStopReason::ReachedBoundary { live_id };
            break;
        }
        if pagination_malformed {
            let reason = if has_decoded_page_metadata {
                "다음 페이지 커서가 누락되었거나 손상되었습니다."
            } else if response.page_metadata_state == PageMetadataState::Terminal {
                "종료 페이지에 예상하지 못한 데이터가 포함되었습니다."
            } else {
                "페이지 메타데이터가 누락되었거나 손상되었습니다."
            };
            stop_reason = AllLivesStopReason::PartialFailure {
                page: received_pages,
                message: reason.into(),
            };
            break;
        }
        if cursor_exhausted {
            stop_reason = AllLivesStopReason::ReachedEnd;
            break;
        }
        if cursor_repeated {
            stop_reason = AllLivesStopReason::CursorCycle {
                page: received_pages,
            };
            break;
        }
        if reached_limit {
            stop_reason = AllLivesStopReason::ReachedPageLimit;
            break;
        }

        cursor = next_cursor;
        // cursor 를 전진시킨 뒤 확인하므로 재개 지점은 "다음에 받을 페이지"를 가리킨다.
        if should_pause().await {
            stop_reason = AllLivesStopReason::Paused;
            resume_point = Some(make_resume_point(
                cursor,
                previous_ordered,
                already,
                received_pages,
            ));
            break;
        }
        if !options.page_delay.is_zero() {
            tokio::time::sleep(options.page_delay).await;
        }
    }

    let stable_verified = options.validate_descending_live_id_cursor
        && matches!(stop_reason, AllLivesStopReason::ReachedEnd);
    let deduplicated_count = raw_item_count.saturating_sub(all.len());
    AllLivesCollectionResult {
        items: all,
        estimated_total,
        requested_pages,
        received_pages,
        deduplicated_count,
        stop_reason,
        verified_observed_count: None,
        stable_cursor_ordering_verified: stable_verified,
        resume_point,
        first_live_id,
    }
}

#[cfg(test)]
mod tests;
