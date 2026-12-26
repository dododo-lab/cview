//! `AllLivesCollectorTests.swift` 포팅(수집기·재개·검증기 부분).
use super::*;
use crate::constants::api_defaults;
use crate::response::LivePageInfo;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

fn cursor(id: i64) -> LivePageCursor {
    LivePageCursor {
        concurrent_user_count: Some(100_000 - id),
        live_id: Some(id),
    }
}

fn page(ids: &[i64], next: Option<LivePageCursor>) -> PagedContent<LiveInfo> {
    PagedContent::new(
        50,
        None,
        ids.iter()
            .map(|&i| LiveInfo::new(i, format!("live-{i}")))
            .collect(),
        Some(LivePageInfo::new(next, None)),
    )
}

fn terminal_null() -> PagedContent<LiveInfo> {
    PagedContent {
        page_metadata_state: PageMetadataState::Terminal,
        ..PagedContent::new(0, None, vec![], None)
    }
}

struct Source {
    pages: Mutex<VecDeque<Result<PagedContent<LiveInfo>, ApiError>>>,
    cursors: Mutex<Vec<Option<LivePageCursor>>>,
}

impl Source {
    fn new(pages: Vec<Result<PagedContent<LiveInfo>, ApiError>>) -> Self {
        Self {
            pages: Mutex::new(pages.into()),
            cursors: Mutex::new(vec![]),
        }
    }
    async fn next(&self, c: Option<LivePageCursor>) -> Result<PagedContent<LiveInfo>, ApiError> {
        self.cursors.lock().unwrap().push(c);
        self.pages
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Err(ApiError::NetworkError("exhausted".into())))
    }
    fn count(&self) -> usize {
        self.cursors.lock().unwrap().len()
    }
}

fn ok_pages(pages: Vec<PagedContent<LiveInfo>>) -> Source {
    Source::new(pages.into_iter().map(Ok).collect())
}

fn opts(max_pages: usize, validate: bool) -> CollectorOptions {
    CollectorOptions {
        retry_delay: Duration::ZERO,
        page_delay: Duration::ZERO,
        validate_descending_live_id_cursor: validate,
        ..CollectorOptions::new(max_pages)
    }
}

async fn run(source: &Source, options: CollectorOptions) -> AllLivesCollectionResult {
    collect(options, |c| source.next(c), || async { false }, |_| {}).await
}

fn ids(r: &AllLivesCollectionResult) -> Vec<i64> {
    r.items.iter().map(|i| i.live_id).collect()
}

#[tokio::test]
async fn continues_beyond_legacy_forty_page_limit() {
    let pages = (0..42)
        .map(|i| page(&[i + 1], if i == 41 { None } else { Some(cursor(i + 1)) }))
        .collect();
    let source = ok_pages(pages);
    let r = run(&source, opts(200, false)).await;
    assert_eq!(r.stop_reason, AllLivesStopReason::ReachedEnd);
    assert_eq!(
        (r.received_pages, r.requested_pages, r.items.len()),
        (42, 42, 42)
    );
    assert_eq!(r.exact_live_count(), None);
    assert!(r.is_complete());
}

#[tokio::test]
async fn short_intermediate_page_continues_until_null_terminal() {
    let source = ok_pages(vec![
        page(&[1, 2], Some(cursor(1))),
        page(&[3], Some(cursor(2))),
        terminal_null(),
    ]);
    let r = run(&source, opts(200, false)).await;
    assert_eq!(r.stop_reason, AllLivesStopReason::ReachedEnd);
    assert_eq!(source.count(), 3);
    assert_eq!(ids(&r), vec![1, 2, 3]);
}

#[tokio::test]
async fn deduplicates_and_detects_cycle() {
    let source = ok_pages(vec![page(&[1, 2], Some(cursor(1))), page(&[2, 3], None)]);
    let r = run(&source, opts(200, false)).await;
    assert_eq!(ids(&r), vec![1, 2, 3]);
    assert_eq!(r.deduplicated_count, 1);

    let source = ok_pages(vec![
        page(&[1], Some(cursor(10))),
        page(&[2], Some(cursor(20))),
        page(&[3], Some(cursor(10))),
    ]);
    let r = run(&source, opts(200, false)).await;
    assert_eq!(r.stop_reason, AllLivesStopReason::CursorCycle { page: 3 });
    assert!(r.is_partial());
}

#[tokio::test]
async fn page_limit_missing_metadata_and_malformed_cursor() {
    let source = ok_pages(
        (0..5)
            .map(|i| page(&[i + 1], Some(cursor(i + 1))))
            .collect(),
    );
    let r = run(&source, opts(3, false)).await;
    assert_eq!(r.stop_reason, AllLivesStopReason::ReachedPageLimit);
    assert_eq!(r.received_pages, 3);

    let missing = PagedContent::new(50, None, vec![LiveInfo::new(1, "a")], None);
    let r = run(&ok_pages(vec![missing]), opts(200, false)).await;
    assert!(matches!(
        r.stop_reason,
        AllLivesStopReason::PartialFailure { page: 1, .. }
    ));

    let bad_cursor = LivePageCursor {
        concurrent_user_count: None,
        live_id: Some(1),
    };
    let r = run(
        &ok_pages(vec![page(&[1], Some(bad_cursor))]),
        opts(200, false),
    )
    .await;
    assert!(matches!(
        r.stop_reason,
        AllLivesStopReason::PartialFailure { .. }
    ));

    // 데이터가 있는 page null 은 terminal 이 아니다.
    let with_data = PagedContent {
        page_metadata_state: PageMetadataState::Terminal,
        ..PagedContent::new(0, None, vec![LiveInfo::new(1, "a")], None)
    };
    let r = run(&ok_pages(vec![with_data]), opts(200, false)).await;
    assert!(r.is_partial());
}

#[tokio::test]
async fn decode_drops_and_zero_ids_are_partial() {
    let mut p = page(&[1, 2], None);
    p.data_decoding_failure_count = 1;
    let r = run(&ok_pages(vec![p]), opts(200, false)).await;
    assert!(matches!(
        r.stop_reason,
        AllLivesStopReason::PartialFailure { page: 1, .. }
    ));
    assert_eq!(ids(&r), vec![1, 2], "유효 원소는 보존");

    let r = run(&ok_pages(vec![page(&[1, 0], None)]), opts(200, false)).await;
    assert!(r.is_partial());

    // size 가 디코드되지 않은 page null 은 terminal 로 승격하지 않는다.
    let undecoded = PagedContent {
        is_size_metadata_decoded: false,
        ..terminal_null()
    };
    let r = run(&ok_pages(vec![undecoded]), opts(200, false)).await;
    assert!(r.is_partial());
}

#[tokio::test]
async fn retries_once_then_partial_with_resume_point() {
    let source = Source::new(vec![
        Ok(page(&[3], Some(cursor(3)))),
        Err(ApiError::http(503)),
        Ok(page(&[2, 1], None)),
    ]);
    let r = run(&source, opts(200, true)).await;
    assert_eq!(r.stop_reason, AllLivesStopReason::ReachedEnd);
    assert_eq!(ids(&r), vec![3, 2, 1]);

    let source = Source::new(vec![
        Ok(page(&[3], Some(cursor(3)))),
        Err(ApiError::http(503)),
        Err(ApiError::http(503)),
    ]);
    let r = run(&source, opts(200, true)).await;
    assert!(matches!(
        r.stop_reason,
        AllLivesStopReason::PartialFailure { page: 2, .. }
    ));
    let rp = r.resume_point.unwrap();
    assert_eq!(rp.cursor(), Some(cursor(3)));
    assert_eq!(rp.last_ordered_live_id, Some(3));
    assert_eq!(rp.received_pages, 1);

    let source = Source::new(vec![Err(ApiError::Cancelled)]);
    let r = run(&source, opts(200, true)).await;
    assert_eq!(r.stop_reason, AllLivesStopReason::Cancelled);
    assert!(!r.is_partial() && !r.is_complete());
    assert_eq!(r.resume_point.unwrap().cursor(), None);
}

/// 다시 받아도 같은 답일 오류는 재시도 없이 partial, 429 는 서버가 말한 만큼(상한) 기다린 뒤 다시 받는다.
#[tokio::test(start_paused = true)]
async fn page_failure_retry_depends_on_error_kind() {
    for error in [
        ApiError::http(404),
        ApiError::DecodingFailed("x".into()),
        ApiError::MalformedResponse("x".into()),
        ApiError::EmptyContent,
    ] {
        let source = Source::new(vec![
            Ok(page(&[3], Some(cursor(3)))),
            Err(error.clone()),
            Ok(page(&[2, 1], None)),
        ]);
        let r = run(&source, opts(200, true)).await;
        assert!(
            matches!(
                r.stop_reason,
                AllLivesStopReason::PartialFailure { page: 2, .. }
            ),
            "{error:?}: {:?}",
            r.stop_reason
        );
        assert_eq!(source.count(), 2, "{error:?} 는 다시 받지 않는다");
        assert_eq!(r.resume_point.unwrap().cursor(), Some(cursor(3)));
    }

    let source = Source::new(vec![
        Ok(page(&[3], Some(cursor(3)))),
        Err(ApiError::RateLimited { retry_after: 7.0 }),
        Ok(page(&[2, 1], None)),
    ]);
    let started = tokio::time::Instant::now();
    let r = run(&source, opts(200, true)).await;
    assert_eq!(r.stop_reason, AllLivesStopReason::ReachedEnd);
    assert!(
        started.elapsed() >= Duration::from_secs(7),
        "429 는 Retry-After 만큼 기다린다"
    );

    assert_eq!(
        page_retry_wait(
            &ApiError::RateLimited {
                retry_after: 9_999.0
            },
            Duration::ZERO
        ),
        Some(Duration::from_secs_f64(
            api_defaults::MAX_RATE_LIMIT_RETRY_SECS
        )),
        "대기에는 상한이 있다"
    );
    assert_eq!(
        page_retry_wait(&ApiError::http(503), Duration::from_millis(300)),
        Some(Duration::from_millis(300))
    );
    assert_eq!(
        page_retry_wait(&ApiError::NetworkError("t".into()), Duration::ZERO),
        Some(Duration::ZERO)
    );
}

#[tokio::test]
async fn resume_from_start_and_boundary_checks() {
    let source = ok_pages(vec![page(&[4, 3], Some(cursor(3))), page(&[2, 1], None)]);
    let start = AllLivesResumePoint {
        cursor_concurrent_user_count: cursor(5).concurrent_user_count,
        cursor_live_id: Some(5),
        last_ordered_live_id: Some(5),
        received_pages: 3,
    };
    let r = run(
        &source,
        CollectorOptions {
            start: Some(start),
            ..opts(200, true)
        },
    )
    .await;
    assert_eq!(source.cursors.lock().unwrap()[0], Some(cursor(5)));
    assert_eq!(ids(&r), vec![4, 3, 2, 1]);
    assert!(r.stable_cursor_ordering_verified);
    assert_eq!(r.first_live_id, Some(4));

    // 조각 경계에서 이전 조각의 마지막 ID 이상이 오면 순서 위반, 재개 지점 없음.
    let source = ok_pages(vec![page(&[6, 5], None)]);
    let r = run(
        &source,
        CollectorOptions {
            start: Some(start),
            ..opts(200, true)
        },
    )
    .await;
    assert!(matches!(
        r.stop_reason,
        AllLivesStopReason::PartialFailure { .. }
    ));
    assert!(r.resume_point.is_none());

    // 받은 페이지만큼 상한이 줄어든다.
    let source = ok_pages(
        (0..5)
            .map(|i| page(&[100 - i], Some(cursor(100 - i))))
            .collect(),
    );
    let start2 = AllLivesResumePoint {
        received_pages: 8,
        ..start
    };
    let mut start2 = start2;
    start2.last_ordered_live_id = None;
    let r = run(
        &source,
        CollectorOptions {
            start: Some(start2),
            ..opts(10, true)
        },
    )
    .await;
    assert_eq!(r.stop_reason, AllLivesStopReason::ReachedPageLimit);
    assert_eq!(r.received_pages, 2);
}

#[tokio::test]
async fn seed_and_boundary() {
    let source = ok_pages(vec![page(&[3, 2, 1], None)]);
    let r = run(
        &source,
        CollectorOptions {
            seed_live_ids: [2].into_iter().collect(),
            ..opts(200, true)
        },
    )
    .await;
    assert_eq!(ids(&r), vec![3, 1]);
    assert_eq!(r.deduplicated_count, 1);

    let source = ok_pages(vec![page(&[5, 4, 3, 2], Some(cursor(2)))]);
    let r = run(
        &source,
        CollectorOptions {
            boundary_live_id: Some(3),
            ..opts(200, true)
        },
    )
    .await;
    assert_eq!(
        r.stop_reason,
        AllLivesStopReason::ReachedBoundary { live_id: 3 }
    );
    assert_eq!(ids(&r), vec![5, 4]);
    assert!(!r.is_partial() && !r.is_complete() && r.exact_live_count().is_none());

    let source = ok_pages(vec![page(&[3, 2], Some(cursor(2)))]);
    let r = run(
        &source,
        CollectorOptions {
            boundary_live_id: Some(3),
            ..opts(200, true)
        },
    )
    .await;
    assert!(r.items.is_empty());
    assert_eq!(r.first_live_id, None);
}

#[tokio::test]
async fn pause_and_resume() {
    let source = ok_pages(vec![page(&[4, 3], Some(cursor(3))), page(&[2, 1], None)]);
    let paused = AtomicBool::new(false);
    let r = collect(
        opts(200, true),
        |c| source.next(c),
        || async { !paused.swap(true, Ordering::SeqCst) },
        |_| {},
    )
    .await;
    assert_eq!(r.stop_reason, AllLivesStopReason::Paused);
    let rp = r.resume_point.unwrap();
    assert_eq!(rp.cursor(), Some(cursor(3)));
    assert_eq!(rp.received_pages, 1);
    let rest = run(
        &source,
        CollectorOptions {
            start: Some(rp),
            ..opts(200, true)
        },
    )
    .await;
    assert_eq!(ids(&rest), vec![2, 1]);
    assert_eq!(rest.stop_reason, AllLivesStopReason::ReachedEnd);

    // 마지막 페이지에서는 pause 를 묻지 않는다.
    let asked = AtomicUsize::new(0);
    let source = ok_pages(vec![page(&[1], None)]);
    let r = collect(
        opts(200, true),
        |c| source.next(c),
        || async {
            asked.fetch_add(1, Ordering::SeqCst);
            true
        },
        |_| {},
    )
    .await;
    assert_eq!(r.stop_reason, AllLivesStopReason::ReachedEnd);
    assert_eq!(asked.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn progress_is_debounced() {
    let pages = (0..12)
        .map(|i| page(&[i + 1], if i == 11 { None } else { Some(cursor(i + 1)) }))
        .collect();
    let source = ok_pages(pages);
    let reported = Mutex::new(Vec::new());
    collect(
        opts(200, false),
        |c| source.next(c),
        || async { false },
        |p| reported.lock().unwrap().push(p.current_page),
    )
    .await;
    assert_eq!(*reported.lock().unwrap(), vec![1, 6, 11, 12]);
}

#[tokio::test]
async fn verifier_cases() {
    // clean terminal 한 번으로 확정.
    let source = ok_pages(vec![page(&[3, 2], Some(cursor(2))), page(&[1], None)]);
    let v = verify_stable_cursor(run(&source, opts(200, true)).await);
    assert_eq!(v.exact_live_count(), Some(3));

    // 예상 밖 중복은 unstable.
    let source = ok_pages(vec![page(&[3, 2], Some(cursor(2))), page(&[1], None)]);
    let mut r = run(&source, opts(200, true)).await;
    r.deduplicated_count = 1;
    let v = verify_stable_cursor(r);
    assert_eq!(
        v.stop_reason,
        AllLivesStopReason::UnstableOrdering {
            attempts: 1,
            duplicate_count: 1
        }
    );
    assert!(v.is_partial());

    // 서버 총계 충돌.
    let mut p = page(&[2, 1], None);
    p.total_count = Some(5);
    let v = verify_stable_cursor(run(&ok_pages(vec![p]), opts(200, true)).await);
    assert!(matches!(
        v.stop_reason,
        AllLivesStopReason::UnstableOrdering { .. }
    ));

    // 비terminal 은 원래 사유 보존.
    let v = verify_stable_cursor(
        run(&ok_pages(vec![page(&[1], Some(cursor(1)))]), opts(1, true)).await,
    );
    assert_eq!(v.stop_reason, AllLivesStopReason::ReachedPageLimit);

    // 빈 clean terminal 은 0 개로 검증.
    let v = verify_stable_cursor(run(&ok_pages(vec![terminal_null()]), opts(200, true)).await);
    assert_eq!(v.exact_live_count(), Some(0));

    // liveId 증가 → exact 아님.
    let v = verify_stable_cursor(run(&ok_pages(vec![page(&[1, 2], None)]), opts(200, true)).await);
    assert_eq!(v.exact_live_count(), None);

    // next.liveId 가 페이지 마지막과 다름 → exact 아님.
    let source = ok_pages(vec![page(&[5, 4], Some(cursor(3))), page(&[2], None)]);
    let v = verify_stable_cursor(run(&source, opts(200, true)).await);
    assert_eq!(v.exact_live_count(), None);

    // LATEST 계약을 검증하지 않은 clean terminal 은 exact 아님.
    let v = verify_stable_cursor(run(&ok_pages(vec![page(&[2, 1], None)]), opts(200, false)).await);
    assert_eq!(v.exact_live_count(), None);
}
