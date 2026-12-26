//! 라이브 수집 — 인기 라이브와 재개 가능한 전체 라이브 순회.

use std::collections::HashSet;

use cview_core::error::ApiError;
use cview_core::models::LiveInfo;

use crate::client::{AgedResponse, ChzzkApiClient, RequestOptions};
use crate::collector::{self, CollectorOptions};
use crate::constants::api_defaults;
use crate::endpoint::{ChzzkEndpoint, TopLivesSortType};
use crate::response::{
    AllLivesCollectionResult, AllLivesProgress, AllLivesResumePoint, PagedContent,
};

/// 전수 순회 옵션 (Swift `liveCatalogTraversal` 인자).
#[derive(Debug, Clone, Default)]
pub struct TraversalOptions {
    pub batch_size: i64,
    pub from: Option<AllLivesResumePoint>,
    pub seed_live_ids: HashSet<i64>,
    pub boundary_live_id: Option<i64>,
}

impl ChzzkApiClient {
    // MARK: - 라이브 수집

    /// 인기 라이브.
    pub async fn top_lives(
        &self,
        size: i64,
        concurrent_user_count: Option<i64>,
        live_id: Option<i64>,
        bypass_cache: bool,
    ) -> Result<PagedContent<LiveInfo>, ApiError> {
        self.top_lives_with_age(size, concurrent_user_count, live_id, bypass_cache)
            .await
            .map(|a| a.value)
    }

    /// 인기 라이브 — 받은 시각과 stale 여부를 함께 돌려준다.
    pub async fn top_lives_with_age(
        &self,
        size: i64,
        concurrent_user_count: Option<i64>,
        live_id: Option<i64>,
        bypass_cache: bool,
    ) -> Result<AgedResponse<PagedContent<LiveInfo>>, ApiError> {
        self.request_with_age(
            &ChzzkEndpoint::TopLives {
                size,
                concurrent_user_count,
                live_id,
                sort_type: None,
            },
            bypass_cache,
            true,
        )
        .await
    }

    /// 전체 cursor sweep 전용 — 최신순, 캐시 읽기/쓰기 모두 하지 않는다.
    async fn uncached_top_lives(
        &self,
        size: i64,
        concurrent_user_count: Option<i64>,
        live_id: Option<i64>,
    ) -> Result<PagedContent<LiveInfo>, ApiError> {
        self.request_opts(
            &ChzzkEndpoint::TopLives {
                size,
                concurrent_user_count,
                live_id,
                sort_type: Some(TopLivesSortType::Latest),
            },
            RequestOptions::new(true, false),
        )
        .await
    }

    /// 전체 라이브 수집 (진행률 콜백 + 중복 제거 + 완전성 메타데이터).
    pub async fn all_live_channels_progressive(
        &self,
        batch_size: i64,
        on_progress: impl Fn(AllLivesProgress),
    ) -> AllLivesCollectionResult {
        self.live_catalog_traversal(
            TraversalOptions {
                batch_size,
                ..Default::default()
            },
            || async { false },
            on_progress,
        )
        .await
    }

    /// 재개 가능한 전수 순회 (NET-4).
    ///
    /// 정확성 검증은 처음부터 받는 순회(`from == None`, seed 없음)에만 적용한다.
    pub async fn live_catalog_traversal<P, PFut, G>(
        &self,
        options: TraversalOptions,
        should_pause: P,
        on_progress: G,
    ) -> AllLivesCollectionResult
    where
        P: Fn() -> PFut,
        PFut: std::future::Future<Output = bool>,
        G: Fn(AllLivesProgress),
    {
        let batch = options.batch_size.clamp(1, 50);
        let fresh_start = options.from.is_none() && options.seed_live_ids.is_empty();
        let collector_options = CollectorOptions {
            validate_descending_live_id_cursor: true,
            start: options.from,
            seed_live_ids: options.seed_live_ids,
            boundary_live_id: options.boundary_live_id,
            ..CollectorOptions::new(api_defaults::ALL_LIVES_MAX_PAGES)
        };
        let traversal = collector::collect(
            collector_options,
            |cursor| {
                let client = self.clone();
                async move {
                    client
                        .uncached_top_lives(
                            batch,
                            cursor.and_then(|c| c.concurrent_user_count),
                            cursor.and_then(|c| c.live_id),
                        )
                        .await
                }
            },
            should_pause,
            on_progress,
        )
        .await;
        if fresh_start {
            collector::verify_stable_cursor(traversal)
        } else {
            traversal
        }
    }
}
