//! 저지연 PID 제어면([`HlsEngineControl`]) — 세대 토큰이 현재 세션과 다른 늦은 rate/seek 명령은 버린다.

use std::sync::atomic::Ordering;
use std::time::Duration;

use async_trait::async_trait;
use cview_core::models::player::PlayerError;
use cview_player::coordinator::{CoordinatedEngine, HlsEngineControl};
use cview_player::hlsjs::{HlsJsMatchWebV2Config, JsCommand};
use url::Url;

use super::WebViewHlsEngine;
use super::playback::TIMESHIFT_PROFILE_KEY;

/// `set_rate_awaiting_application` 이 페이지 적용을 기다리는 최대 시간.
const RATE_APPLY_TIMEOUT: Duration = Duration::from_millis(1_200);
const RATE_APPLY_POLL: Duration = Duration::from_millis(100);

impl CoordinatedEngine for WebViewHlsEngine {
    fn hls(&self) -> Option<&dyn HlsEngineControl> {
        Some(self)
    }
}

#[async_trait]
impl HlsEngineControl for WebViewHlsEngine {
    fn invalidate_latency_control_session(&self) -> u64 {
        self.bump_generation()
    }

    fn begin_latency_control_session(&self) -> u64 {
        self.bump_generation()
    }

    fn is_latency_control_session_current(&self, generation: u64) -> bool {
        self.generation() == generation
    }

    fn set_rate_for_latency(&self, rate: f32, generation: u64) {
        if self.is_latency_control_session_current(generation) {
            self.send(JsCommand::SetRate(rate));
        }
    }

    async fn set_rate_awaiting_application(&self, rate: f32, generation: u64) -> bool {
        if !self.is_latency_control_session_current(generation) {
            return false;
        }
        self.send(JsCommand::SetRate(rate));
        // 페이지는 metrics 로만 실제 배속을 알린다 — 반영되거나 시간이 다 될 때까지 기다린다.
        let mut waited = Duration::ZERO;
        while waited < RATE_APPLY_TIMEOUT {
            {
                let s = self.snap();
                if !s.has_metrics || (s.rate - rate).abs() < 0.01 {
                    break;
                }
            }
            tokio::time::sleep(RATE_APPLY_POLL).await;
            waited += RATE_APPLY_POLL;
        }
        self.is_latency_control_session_current(generation)
    }

    fn seek_to_latency(&self, target_seconds: f64, generation: u64) {
        if self.is_latency_control_session_current(generation) {
            self.send(JsCommand::SeekToLatency(target_seconds));
        }
    }

    fn set_latency_owned_by_controller(&self, owned: bool, generation: u64) {
        if self.is_latency_control_session_current(generation) {
            self.send(JsCommand::SetLatencyOwnedByController(owned));
        }
    }

    fn set_controller_target_latency(&self, seconds: f64, generation: u64) {
        if self.is_latency_control_session_current(generation) {
            self.send(JsCommand::SetControllerTargetLatency(seconds));
        } else {
            tracing::debug!(
                "엔진: 낡은 토큰의 목표 지연 {seconds:.2}s 버림 (토큰 {generation}, 현재 {})",
                self.generation()
            );
        }
    }

    fn set_live_latency_correction_enabled(&self, enabled: bool) {
        self.cfg().live_latency_correction = enabled;
        self.send(JsCommand::SetLiveLatencyCorrectionEnabled(enabled));
    }

    fn is_live_latency_correction_enabled(&self) -> bool {
        self.cfg().live_latency_correction
    }

    fn is_loading_suspended(&self) -> bool {
        self.suspend_intent.load(Ordering::SeqCst)
    }

    fn live_latency_seconds(&self) -> f64 {
        self.snap().latency
    }

    fn measured_segment_duration(&self) -> f64 {
        self.snap().segment_duration
    }

    fn measured_part_duration(&self) -> f64 {
        self.snap().part_duration
    }

    fn buffer_health(&self) -> f64 {
        self.snap().buffer_health
    }

    fn latency_sample_is_actionable(&self) -> bool {
        let s = self.snap();
        // 가려진 페이지의 값은 타이머 감속으로 낡을 수 있어 쓰지 않는다 — 단, 플레이어가 정밀 타이머로
        // 재생 중이면(백그라운드 지연 2026-11-25) 보이는 창과 같이 신선하므로 보정을 이어 간다.
        s.has_metrics && (!s.hidden || s.precise_timers)
    }

    fn is_match_web_v2_active(&self) -> bool {
        self.cfg().match_web_v2.is_some()
    }

    fn match_web_v2_config(&self) -> Option<HlsJsMatchWebV2Config> {
        self.cfg().match_web_v2
    }

    fn set_match_web_v2_targets(&self, hls: f64, ingest: f64, generation: u64) {
        if self.is_latency_control_session_current(generation) {
            self.send(JsCommand::SetMatchWebV2Targets { hls, ingest });
        }
    }

    fn seek_timeshift(&self, seconds_behind: f64) {
        self.send(JsCommand::SeekTimeshift(seconds_behind));
    }

    /// 로컬 기록 재생목록(`/_ts/<sid>/index.m3u8?start=초`)을 되감기 프로필로 싣는다. 라이브 복귀는 코디네이터가
    /// 원래 라이브 주소로 `play` 한다(설정한 라이브 프로필로 돌아간다).
    async fn play_timeshift(&self, url: &Url) -> Result<(), PlayerError> {
        self.load_source(url, TIMESHIFT_PROFILE_KEY);
        Ok(())
    }
}
