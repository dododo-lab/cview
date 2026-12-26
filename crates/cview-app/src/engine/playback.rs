//! 재생 프로토콜([`PlayerEngineProtocol`]) — 재생·정지·탐색·속도·볼륨과 소스 싣기(라이브·되감기 공용).

use std::ops::RangeInclusive;
use std::sync::atomic::Ordering;

use async_trait::async_trait;
use cview_core::models::player::PlayerError;
use cview_core::protocols::{PlayerEngineCapabilities, PlayerEngineProtocol};
use cview_player::hlsjs::JsCommand;
use url::Url;

use super::{EngineSnapshot, WebViewHlsEngine, lock};

#[async_trait]
impl PlayerEngineProtocol for WebViewHlsEngine {
    fn is_playing(&self) -> bool {
        let s = self.snap();
        s.playing && !s.stalled
    }

    fn current_time(&self) -> f64 {
        self.snap().current_time
    }

    fn duration(&self) -> f64 {
        self.snap().duration
    }

    fn seekable_range(&self) -> Option<RangeInclusive<f64>> {
        self.snap().seekable.map(|(a, b)| a..=b)
    }

    fn rate(&self) -> f32 {
        self.snap().rate
    }

    async fn play(&self, url: &Url) -> Result<(), PlayerError> {
        let profile = self.cfg().profile.profile_key();
        self.load_source(url, profile);
        Ok(())
    }

    fn pause(&self) {
        self.send(JsCommand::Pause);
    }

    fn resume(&self) {
        self.send(JsCommand::Play);
    }

    fn stop(&self) {
        self.snap().playing = false;
        self.send(JsCommand::Stop);
    }

    fn seek(&self, position: f64) {
        self.send(JsCommand::Seek(position));
    }

    fn set_rate(&self, rate: f32) {
        self.send(JsCommand::SetRate(rate));
    }

    fn set_volume(&self, volume: f32) {
        *lock(&self.volume) = volume.clamp(0.0, 1.0);
        self.send(JsCommand::SetVolume(volume.clamp(0.0, 1.0)));
    }

    fn is_in_error_state(&self) -> bool {
        self.snap().error.is_some()
    }

    fn reset_retries(&self) {
        self.snap().error = None;
    }

    fn capabilities(&self) -> PlayerEngineCapabilities {
        PlayerEngineCapabilities::SUSPEND_LOADING
    }

    fn is_suspend_intent_active(&self) -> bool {
        self.suspend_intent.load(Ordering::SeqCst)
    }
}

/// 로컬 타임시프트(되감기) 재생목록을 싣는 프로필 — 페이지 `PROFILES.timeshift`(라이브 끝을 쫓지 않고 버퍼를 넉넉히).
pub(super) const TIMESHIFT_PROFILE_KEY: &str = "timeshift";

impl WebViewHlsEngine {
    /// 소스를 `profile` 로 싣는다 — 라이브 재생·되감기 재생이 같이 쓴다.
    pub(super) fn load_source(&self, url: &Url, profile: &str) {
        {
            let mut s = self.snap();
            *s = EngineSnapshot {
                page_ready: s.page_ready,
                rate: 1.0,
                buffer_health: 1.0,
                ..Default::default()
            };
        }
        let config = self.cfg().clone();
        let match_web_v2 = self.match_web_v2_object(config.match_web_v2);
        self.send(JsCommand::SetMatchWebV2Config(match_web_v2));
        // 정책 상한은 페이지가 다시 열렸어도 첫 레벨 선택 전에 있어야 한다(같은 값은 페이지가 건너뛴다).
        let caps = *lock(&self.quality_caps);
        if caps.policy_height > 0 {
            self.send(JsCommand::SetAdaptiveCaps {
                max_resolution: caps.effective_height(),
                max_bitrate: caps.managed_bitrate_kbps,
            });
        }
        // HEVC 를 끈 설정은 페이지가 다시 열렸어도(기본 켬) 첫 매니페스트 전에 있어야 한다.
        if !config.hevc_enabled {
            self.send(JsCommand::SetHevcEnabled(false));
        }
        *lock(&self.loaded_at) = Some(std::time::Instant::now());
        self.send(JsCommand::LoadSource {
            url: url.to_string(),
            profile: profile.to_string(),
            prefer_source_quality: config.prefer_source_quality,
            lock_top_level: config.force_highest_quality,
            autoplay: true,
        });
        // 페이지의 loadSource 는 정지 상태를 풀고, hls 가 없을 때 온 정지는 버린다 — 의도를 다시 건다.
        // (매니페스트 도착 전 정지는 페이지가 MANIFEST_PARSED 에서 다시 확인한다.)
        if self.suspend_intent.load(Ordering::SeqCst) {
            self.send(JsCommand::SuspendLoading);
        }
        let volume = *lock(&self.volume);
        self.send(JsCommand::SetVolume(volume));
    }
}
