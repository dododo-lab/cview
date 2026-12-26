//! 조율 밖 스트림 예약 — 코디네이터가 화질을 정하지 않지만 같은 회선을 쓰는 재생.
//!
//! 보조 플레이어 창(`?w=player`)과 멀티라이브 슬롯이 다 찼을 때의 단독 시청은 멀티라이브 매니저 밖의 단일
//! `PlayerViewModel`(엔진 하나)이 재생한다. 예전엔 코디네이터가 그 소비량을 몰라, 저속 회선에서 단독 재생이 같이
//! 돌면 패인들에 회선 전체를 나눠 주었다 — 실제로는 단독 재생 몫만큼 모자라 보조 패인이 번갈아 재버퍼하고 ABR 이
//! 출렁였다.
//!
//! 이제 그 재생을 **외부 스트림** 한 개로 받는다.
//! 1. 전송 표본은 회선 용량 관측(겹치는 body 전송 시간의 합집합)에 보탠다 — 같은 회선을 함께 쓰므로 합쳐 재야
//!    회선 전체 용량이 된다. 다만 외부 스트림에 유효 표본이 없다고 관측 자체를 버리지는 않는다(패인 규칙과 다름).
//! 2. 소비량(현재 비트레이트 × 배속)은 메인·PiP·수동 화질 패인처럼 **먼저 예약**하고 남은 몫만 패인에 나눈다.
//! 3. 권고(advice)는 내지 않는다 — 단독 플레이어의 화질은 그 플레이어의 설정·상한이 정한다.
//!
//! 관측은 매 tick 다시 보고한다. 신선도 창(`sample_freshness_interval`)이 지나면 예약을 저절로 거둔다 — 단독
//! 재생이 멈췄는데 보고가 끊긴 경우(창 닫힘·정지)에도 예약이 남지 않는다.

use super::{MultiLiveBandwidthCoordinator, nonnegative_finite};
use crate::hlsjs::network_metrics::StreamTransferSample;

/// 한 tick 의 외부 스트림 관측.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ExternalStreamSample {
    /// 현재 재생 레벨 비트레이트(bps).
    pub bitrate: f64,
    /// 재생 배속(0 이하·비정상 값은 1 로 본다).
    pub playback_rate: f64,
    /// 마지막 metrics 의 body 전송 표본(패인 표본과 같은 시각 축).
    pub transfers: Vec<StreamTransferSample>,
}

/// 코디네이터가 들고 있는 마지막 외부 관측.
#[derive(Debug, Clone, Default)]
pub(super) struct ExternalStreamState {
    bitrate: f64,
    playback_rate: f64,
    pub(super) transfers: Vec<StreamTransferSample>,
    sampled_at: f64,
}

impl ExternalStreamState {
    /// 예약할 소비량(bps).
    pub(super) fn consumption(&self) -> f64 {
        self.bitrate * self.playback_rate
    }

    pub(super) fn is_fresh(&self, now: f64, freshness: f64) -> bool {
        (now - self.sampled_at).max(0.0) <= freshness.max(0.0)
    }
}

impl MultiLiveBandwidthCoordinator {
    /// 외부 스트림 관측을 보고한다(`None` = 지금 외부 재생 없음 — 예약을 거둔다).
    pub fn report_external_stream(&mut self, sample: Option<&ExternalStreamSample>) {
        let now = self.now();
        self.report_external_stream_at(sample, now);
    }

    pub fn report_external_stream_at(
        &mut self,
        sample: Option<&ExternalStreamSample>,
        sampled_at: f64,
    ) {
        let now = if sampled_at.is_finite() {
            sampled_at
        } else {
            self.now()
        };
        let Some(sample) = sample else {
            if self.external.take().is_some() {
                tracing::info!("BWCoordinator: 외부 스트림 예약 해제");
            }
            return;
        };
        let state = self.external.get_or_insert_with(|| {
            tracing::info!("BWCoordinator: 외부 스트림 예약 시작");
            ExternalStreamState::default()
        });
        state.bitrate = nonnegative_finite(sample.bitrate);
        state.playback_rate = if sample.playback_rate.is_finite() && sample.playback_rate > 0.0 {
            sample.playback_rate
        } else {
            1.0
        };
        super::copy_transfers(&mut state.transfers, &sample.transfers);
        state.sampled_at = now;
    }

    /// 지금 신선한 외부 관측(없거나 낡았으면 `None`).
    pub(super) fn fresh_external(&self, now: f64) -> Option<&ExternalStreamState> {
        self.external
            .as_ref()
            .filter(|e| e.is_fresh(now, self.config.sample_freshness_interval))
    }

    /// 지금 예약 중인 외부 소비량(bps) — 진단·테스트용. 신선한 관측이 없으면 0.
    pub fn external_reservation_at(&self, now: f64) -> f64 {
        self.fresh_external(now)
            .map_or(0.0, ExternalStreamState::consumption)
    }
}
