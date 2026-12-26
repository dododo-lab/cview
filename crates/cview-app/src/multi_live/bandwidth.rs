//! 단독 플레이어 대역폭 공급원 — 멀티라이브 대역폭 코디네이터의 외부 소비량.

use std::sync::Arc;

use cview_app_core::viewmodels::multi_live::deps::ExternalBandwidthSource;
use cview_core::protocols::PlayerEngineProtocol;
use cview_player::bandwidth_coordinator::ExternalStreamSample;

use crate::engine::WebViewHlsEngine;

/// 단독 플레이어(보조 플레이어 창 `?w=player`·멀티라이브 슬롯 만석 폴백)의 소비량을 멀티라이브 대역폭
/// 코디네이터에 알린다 — 같은 회선을 쓰므로 패인에 나누기 전에 예약한다(분석 보고서 8.2-4).
/// 재생 중이고 정지·로딩 멈춤이 아닐 때만. 재버퍼(stalled) 중에도 회선을 가장 많이 쓰므로 예약한다.
pub(super) struct SinglePlayerBandwidth(pub(super) Arc<WebViewHlsEngine>);

impl ExternalBandwidthSource for SinglePlayerBandwidth {
    fn sample(&self) -> Option<ExternalStreamSample> {
        let engine = self.0.as_ref();
        if PlayerEngineProtocol::is_suspend_intent_active(engine) {
            return None;
        }
        engine.read_snapshot(|s| {
            (s.playing && !s.paused && s.has_metrics).then(|| ExternalStreamSample {
                bitrate: s.bitrate,
                playback_rate: f64::from(s.rate),
                transfers: s.transfers.clone(),
            })
        })
    }
}
