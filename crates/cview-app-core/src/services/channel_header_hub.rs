//! 채널 헤더(시청자·누적·방송 시작, 주간 후원 랭킹) 조회원.
//!
//! 원본 `Sources/CViewApp/Services/ChannelHeaderHub.swift` 의 공유 갱신 허브는 옮기지 않았다 — 채팅 뷰모델이
//! [`ChannelHeaderSource`] 로 직접 조회한다(`viewmodels::chat::header`).

use async_trait::async_trait;
use cview_core::error::ApiError;
use cview_core::models::chat::messages::DonationRankResponse;
use cview_core::models::live::LiveInfo;
use cview_networking::ChzzkApiClient;

/// 헤더 조회원.
#[async_trait]
pub trait ChannelHeaderSource: Send + Sync {
    async fn live_status(&self, channel_id: &str) -> Result<LiveInfo, ApiError>;
    async fn weekly_donation_ranking(
        &self,
        channel_id: &str,
        rank_count: i64,
    ) -> Result<DonationRankResponse, ApiError>;
}

#[async_trait]
impl ChannelHeaderSource for ChzzkApiClient {
    async fn live_status(&self, channel_id: &str) -> Result<LiveInfo, ApiError> {
        ChzzkApiClient::live_status(self, channel_id).await
    }
    async fn weekly_donation_ranking(
        &self,
        channel_id: &str,
        rank_count: i64,
    ) -> Result<DonationRankResponse, ApiError> {
        ChzzkApiClient::weekly_donation_ranking(self, channel_id, rank_count, true).await
    }
}
