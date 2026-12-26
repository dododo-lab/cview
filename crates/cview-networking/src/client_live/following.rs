//! 팔로잉 목록 — 큰 페이지 한 번·페이지 나눠 받기, 라이브 행 상세 병렬 조회.

use std::collections::{HashSet, VecDeque};

use cview_core::error::ApiError;
use cview_core::models::LiveChannelItem;
use cview_core::models::live::LiveStatus;
use tokio::task::JoinSet;

use crate::client::{AgedResponse, ChzzkApiClient};
use crate::endpoint::ChzzkEndpoint;
use crate::response::{FollowingContent, FollowingRow, FollowingRowsPage};

/// 팔로잉 목록 페이지 크기.
pub const FOLLOWING_PAGE_SIZE: i64 = 50;
/// 팔로잉 채널 수 상한. 최대 페이지 수는 ceil(이 값 / 페이지 크기)다.
pub const FOLLOWING_ROW_LIMIT: i64 = 5_000;

/// 페이지 크기별 최대 페이지 수 — ceil(5000 / size).
pub fn following_max_pages(page_size: i64) -> i64 {
    let size = page_size.max(1);
    (FOLLOWING_ROW_LIMIT + size - 1) / size
}

/// 팔로잉 목록을 한 번에 받아 볼 때의 페이지 크기(치지직 웹의 팔로잉 화면과 같은 값).
pub const FOLLOWING_ONE_PAGE_SIZE: i64 = 505;

/// 39차(network N01): 목록을 알 수 없는 페이지(`followingList` 가 배열이 아니거나 전부 손상)는 빈 페이지가 아니라 오류다 —
/// 폴이 실패해 이전 목록·방송 감지 기준을 그대로 둔다.
fn following_items(
    list: Option<Vec<crate::response::FollowingItem>>,
) -> Result<Vec<crate::response::FollowingItem>, ApiError> {
    list.ok_or_else(|| ApiError::MalformedResponse("followingList 를 읽을 수 없습니다".into()))
}

/// 목록 응답 항목 → 행. 채널 id 가 없거나 이미 본 채널은 건너뛴다(처음 것만 남긴다).
fn push_following_rows(
    items: Vec<crate::response::FollowingItem>,
    rows: &mut Vec<FollowingRow>,
    seen: &mut HashSet<String>,
) {
    for item in items {
        let Some(channel) = item.channel else {
            continue;
        };
        let follow = channel.follow_state();
        let Some(channel_id) = channel.channel_id else {
            continue;
        };
        if !seen.insert(channel_id.clone()) {
            continue;
        }
        rows.push(FollowingRow {
            channel_id,
            verified: channel.verified_mark.unwrap_or(false),
            verified_badge: cview_core::models::verified_badge(
                channel.verified_mark.unwrap_or(false),
                channel.verified_mark_type.as_deref(),
            )
            .map(str::to_string),
            follow,
            channel_name: channel.channel_name.unwrap_or_else(|| "Unknown".into()),
            channel_image_url: channel.channel_image_url,
            is_live: item.streamer.is_some_and(|s| s.is_actually_live()),
            list_live_info: item.live_info,
        });
    }
}

fn following_rows_page(
    rows: Vec<FollowingRow>,
    total_count: Option<i64>,
    fetched_at: chrono::DateTime<chrono::Utc>,
) -> FollowingRowsPage {
    let carries_live_info = rows.iter().any(|r| {
        r.is_live
            && r.list_live_info
                .as_ref()
                .is_some_and(|i| i.has_list_fields())
    });
    FollowingRowsPage {
        rows,
        total_count,
        carries_live_info,
        fetched_at,
    }
}

impl ChzzkApiClient {
    // MARK: - 팔로잉

    /// 팔로잉 목록을 페이지 끝까지 받아 행으로 돌려준다. 라이브 상세는 조회하지 않는다.
    ///
    /// 종료 조건: 빈 페이지 → totalCount 도달 → (totalCount 가 없을 때만) 요청보다 적은 페이지.
    /// 같은 채널이 여러 페이지에 나오면 처음 것만 남긴다. 페이지마다 인증 문맥을 다시 확인한다.
    ///
    /// 먼저 큰 페이지([`FOLLOWING_ONE_PAGE_SIZE`])로 받아 본다. 그 한 페이지가 목록 끝까지 담았으면 — `totalCount`
    /// 에 닿았거나, 요청보다 적게 왔고 다음 페이지가 비어 있으면 — 그대로 쓴다. 실제 계정에서 `totalCount` 가
    /// 내려오는 행 수보다 커서(숨은·탈퇴 채널로 보인다) 나눠 받기도 빈 페이지에서 멈춘다. 그 밖에는(다음 페이지에
    /// 행이 있거나, 꽉 찬 페이지거나, 4xx 로 거절했으면) 이 세션 동안 큰 페이지를 끄고 50개씩 처음부터 다시
    /// 받는다 — 오프셋을 추측하지 않으므로 빠지는 행이 없다. 정기 폴(61초)마다 요청이 9번에서 2번으로 준다.
    pub async fn fetch_following_rows(
        &self,
        bypass_cache: bool,
    ) -> Result<FollowingRowsPage, ApiError> {
        if !self.lock_state().following_one_page_disabled {
            match self.fetch_following_rows_one_page(bypass_cache).await {
                Ok(Some(page)) => return Ok(page),
                Ok(None) => {}
                Err(ApiError::HttpError { status_code })
                    if (400..500).contains(&status_code)
                        && status_code != 401
                        && status_code != 403
                        && status_code != 429 => {}
                Err(error) => return Err(error),
            }
            self.lock_state().following_one_page_disabled = true;
            tracing::debug!(
                "팔로잉 목록: 큰 페이지 한 번으로 받지 못해 페이지 나눠 받기로 돌아간다"
            );
        }
        self.fetch_following_rows_with_page_size(bypass_cache, FOLLOWING_PAGE_SIZE)
            .await
    }

    /// 큰 페이지 한 번. 그 페이지가 `totalCount` 전부를 담았으면 `Some`, 아니면 `None`(나눠 받기로).
    async fn fetch_following_rows_one_page(
        &self,
        bypass_cache: bool,
    ) -> Result<Option<FollowingRowsPage>, ApiError> {
        let context = self.auth_context().await;
        self.check_auth_context(context).await?;
        let size = FOLLOWING_ONE_PAGE_SIZE;
        let aged: AgedResponse<FollowingContent> = self
            .request_with_age(
                &ChzzkEndpoint::Following { size, page: 0 },
                bypass_cache,
                true,
            )
            .await?;
        self.check_auth_context(context).await?;
        let total = aged.value.total_count;
        let items = following_items(aged.value.following_list)?;
        if items.is_empty() {
            // 40차(network N20): 서버가 팔로우 0개(`totalCount: 0`)라고 했으면 그대로 끝이다 — 예전엔 나눠 받기로 넘겨
            // 큰 페이지 조회를 세션 내내 껐고, 그 뒤 팔로우가 늘면 폴마다 50개씩 여러 쪽을 받았다.
            if total == Some(0) {
                return Ok(Some(following_rows_page(
                    Vec::new(),
                    total,
                    aged.fetched_at,
                )));
            }
            return Ok(None); // 비었다 — 나눠 받기로 확인한다
        }
        let raw_len = items.len() as i64;
        let full = raw_len >= size;
        let mut rows = Vec::new();
        let mut seen = HashSet::new();
        push_following_rows(items, &mut rows, &mut seen);
        // 꽉 찬 페이지는 뒤에 더 있을 수 있어 나눠 받기로 확인한다. 39차(network N10): 다만 서로 다른 유효 행 수가
        // `totalCount` 와 딱 맞으면 끝이다 — 예전엔 정확히 505개를 팔로우하면 그 응답을 버리고 폴마다 50개씩 11쪽을 받았다.
        if full && total != Some(seen.len() as i64) {
            return Ok(None);
        }
        let mut fetched_at = aged.fetched_at;
        if total.is_none_or(|t| (seen.len() as i64) < t) {
            // 끝인지 다음 페이지로 확인한다 — 비어 있어야 끝이다.
            let next = self
                .following_page_not_older_than(size, 1, bypass_cache, aged.fetched_at)
                .await?;
            self.check_auth_context(context).await?;
            // 40차(network N02): 받은 원본 행이 총수보다 적은데 다음 쪽에 목록 키가 없거나 null 이면 끝인지 알 수 없다 —
            // 나눠 받기로 넘겨 확인한다(예전엔 끝으로 보고 잘린 목록을 결과로 냈다).
            if next.value.list_absent && total.is_some_and(|t| raw_len < t) {
                return Ok(None);
            }
            if !following_items(next.value.following_list)?.is_empty() {
                return Ok(None);
            }
            fetched_at = fetched_at.min(next.fetched_at);
        }
        Ok(Some(following_rows_page(rows, total, fetched_at)))
    }

    /// 팔로잉 한 페이지 — 캐시 값이 `not_before`(같은 순회의 첫 페이지를 받은 시각)보다 오래됐으면 캐시를 건너뛰고 다시 받는다.
    async fn following_page_not_older_than(
        &self,
        size: i64,
        page: i64,
        bypass_cache: bool,
        not_before: chrono::DateTime<chrono::Utc>,
    ) -> Result<AgedResponse<FollowingContent>, ApiError> {
        let endpoint = ChzzkEndpoint::Following { size, page };
        let aged: AgedResponse<FollowingContent> =
            self.request_with_age(&endpoint, bypass_cache, true).await?;
        if bypass_cache || aged.fetched_at >= not_before {
            return Ok(aged);
        }
        tracing::debug!("팔로잉 {page}쪽 캐시가 첫 페이지보다 오래돼 다시 받는다");
        self.request_with_age(&endpoint, true, true).await
    }

    /// 페이지 크기 주입점(테스트).
    pub async fn fetch_following_rows_with_page_size(
        &self,
        bypass_cache: bool,
        page_size: i64,
    ) -> Result<FollowingRowsPage, ApiError> {
        let context = self.auth_context().await;
        self.check_auth_context(context).await?;
        let size = page_size.max(1);
        let mut rows: Vec<FollowingRow> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut total_count: Option<i64> = None;
        let mut oldest = None;

        // 첫 페이지를 받은 시각. 뒤 페이지가 그보다 오래된 캐시면 새로 받는다 — 한 순회에 서로 다른 시점의 목록이 섞이면
        // 그 사이 팔로우가 바뀐 채널이 빠지거나 두 번 나온다.
        let mut first_fetched_at = None;
        // 지금까지 받은 원본 행 수(중복·id 없는 행 포함) — 총수에 못 미쳤는데 목록이 없는 쪽을 끝으로 보지 않게.
        let mut raw_received: i64 = 0;
        for page in 0..following_max_pages(size) {
            let aged: AgedResponse<FollowingContent> = match first_fetched_at {
                None => {
                    self.request_with_age(
                        &ChzzkEndpoint::Following { size, page },
                        bypass_cache,
                        true,
                    )
                    .await?
                }
                Some(first) => {
                    self.following_page_not_older_than(size, page, bypass_cache, first)
                        .await?
                }
            };
            self.check_auth_context(context).await?;
            if first_fetched_at.is_none() {
                first_fetched_at = Some(aged.fetched_at);
            }
            oldest = Some(match oldest {
                Some(o) if o < aged.fetched_at => o,
                _ => aged.fetched_at,
            });
            if let Some(reported) = aged.value.total_count {
                total_count = Some(reported);
            }
            // 40차(network N02): 이미 행을 받은 뒤 중간 쪽의 `followingList` 가 없거나 null 이고 원본 행이 총수에 못 미치면
            // 목록을 알 수 없는 응답이다 — 예전엔 빈 쪽(끝)으로 보고 잘린 목록을 성공으로 내, 사이드바가 줄고 방송 알림
            // 기준선에서 빠진 채널이 다음 폴에 '새 방송'으로 다시 알려졌다.
            if page > 0
                && aged.value.list_absent
                && total_count.is_some_and(|total| raw_received < total)
            {
                return Err(ApiError::MalformedResponse(
                    "팔로잉 중간 페이지에 followingList 가 없습니다".into(),
                ));
            }
            let items = following_items(aged.value.following_list)?;
            let item_count = items.len() as i64;
            raw_received = raw_received.saturating_add(item_count);
            push_following_rows(items, &mut rows, &mut seen);
            if item_count == 0 {
                break;
            }
            match total_count {
                Some(total) => {
                    if seen.len() as i64 >= total {
                        break;
                    }
                }
                None => {
                    if item_count < size {
                        break;
                    }
                }
            }
        }

        self.check_auth_context(context).await?;
        let fetched_at = oldest.unwrap_or_else(|| self.inner.cache.now());
        Ok(following_rows_page(rows, total_count, fetched_at))
    }

    /// 모든 팔로잉 채널을 수집하고, 라이브 행의 상세를 슬라이딩 윈도우로 병렬 조회한다.
    ///
    /// 결과는 **API 순서**(라이브 행 먼저, 오프라인 행 뒤)다. 상세가 실패한 행은 목록 값으로 남는다.
    pub async fn fetch_following_channels(
        &self,
        bypass_cache: bool,
        detail_concurrency: usize,
    ) -> Result<Vec<LiveChannelItem>, ApiError> {
        let context = self.auth_context().await;
        self.check_auth_context(context).await?;
        let listed = self.fetch_following_rows(bypass_cache).await?;
        self.check_auth_context(context).await?;

        let mut live_items: VecDeque<(usize, LiveChannelItem)> = VecDeque::new();
        let mut offline_items: Vec<LiveChannelItem> = Vec::new();
        for row in &listed.rows {
            if row.is_live {
                live_items.push_back((live_items.len(), row.list_channel_item()));
            } else {
                offline_items.push(row.list_channel_item());
            }
        }
        let limit = detail_concurrency.max(1);
        let mut collected: Vec<(usize, LiveChannelItem)> = Vec::with_capacity(live_items.len());
        let mut set: JoinSet<(usize, LiveChannelItem)> = JoinSet::new();
        while let Some((index, base)) = live_items.pop_front() {
            if set.len() >= limit
                && let Some(Ok(done)) = set.join_next().await
            {
                collected.push(done);
            }
            let client = self.clone();
            set.spawn(async move {
                match client.live_detail(&base.channel_id, bypass_cache).await {
                    Ok(info) => {
                        // 1차 응답 이후 방송이 종료됐을 수 있으므로 상세 상태를 반영한다.
                        let actually_live = info.status == LiveStatus::Open;
                        // 목록 행·상세 응답은 이 작업의 것이라 복제하지 않고 옮긴다.
                        let thumbnail_url = info.resolved_live_image_url().map(|u| u.to_string());
                        let item = LiveChannelItem {
                            id: base.id,
                            channel_name: base.channel_name,
                            channel_image_url: base.channel_image_url,
                            live_title: info.live_title,
                            viewer_count: info.concurrent_user_count,
                            category_name: info.live_category_value,
                            category_type: None,
                            thumbnail_url,
                            channel_id: base.channel_id,
                            is_live: actually_live,
                            open_date: if actually_live { info.open_date } else { None },
                            verified_badge: base.verified_badge,
                        };
                        (index, item)
                    }
                    Err(e) => {
                        tracing::warn!("라이브 상세 조회 실패: {} — {e:?}", base.channel_id);
                        (index, base)
                    }
                }
            });
        }
        while let Some(done) = set.join_next().await {
            if let Ok(done) = done {
                collected.push(done);
            }
        }
        // 완료 순서가 아니라 API 순서로 돌려준다.
        collected.sort_by_key(|(i, _)| *i);
        self.check_auth_context(context).await?;
        let mut result: Vec<LiveChannelItem> =
            collected.into_iter().map(|(_, item)| item).collect();
        result.extend(offline_items);
        Ok(result)
    }
}
