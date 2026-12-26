//! 뷰모델 설정면([`LivePlayerEngine`]) — 프로필·화질·HEVC·지연 보정 같은 설정을 다음 `loadSource` 에 싣거나 바로 보낸다.

use cview_app_core::viewmodels::player::engine::LivePlayerEngine;
use cview_player::hlsjs::{
    HlsJsForcedQualityTarget, HlsJsMatchWebV2Config, HlsJsStreamingProfile, JsCommand,
};

use super::WebViewHlsEngine;

/// 뷰모델 설정면 — 설정은 기억해 두었다가 다음 `loadSource` 에 싣고, 재생 중이면 바로 보낸다.
impl LivePlayerEngine for WebViewHlsEngine {
    fn is_hlsjs(&self) -> bool {
        true
    }

    fn set_streaming_profile(&self, profile: HlsJsStreamingProfile) {
        self.cfg().profile = profile;
    }

    fn set_match_web_v2_config(&self, config: Option<HlsJsMatchWebV2Config>) {
        self.cfg().match_web_v2 = config;
    }

    fn set_prefers_source_quality(&self, prefers: bool) {
        self.cfg().prefer_source_quality = prefers;
        self.send(JsCommand::SetPreferSourceQuality(prefers));
    }

    fn set_user_quality_ceiling_height(&self, height: i64) {
        self.update_quality_caps(|c| c.user_height = height.max(0));
    }

    fn set_force_highest_quality(&self, enabled: bool) {
        self.cfg().force_highest_quality = enabled;
        self.send(JsCommand::SetLockTopLevel(enabled));
    }

    fn force_highest_quality(&self) -> bool {
        self.cfg().force_highest_quality
    }

    fn set_hevc_enabled(&self, enabled: bool) {
        let changed = {
            let mut c = self.cfg();
            std::mem::replace(&mut c.hevc_enabled, enabled) != enabled
        };
        if changed {
            self.send(JsCommand::SetHevcEnabled(enabled));
        }
    }

    fn set_forced_quality(&self, target: Option<HlsJsForcedQualityTarget>) {
        let t = target.unwrap_or(HlsJsForcedQualityTarget::new(0, 0));
        self.send(JsCommand::SetForcedHeight {
            height: t.height,
            target_bitrate_kbps: t.target_bitrate_kbps,
        });
    }

    fn force_live_resync(&self) {
        self.send(JsCommand::ForceLiveResync);
    }

    fn seek_to_live_edge(&self) {
        self.send(JsCommand::SeekToLiveEdge);
    }

    fn effective_live_target_latency_seconds(&self) -> f64 {
        let c = self.cfg();
        match c.match_web_v2 {
            Some(v2) => v2.hls_target_seconds,
            None => c.profile.target_live_latency_seconds(),
        }
    }

    fn set_video_surface_visible(&self, visible: bool) {
        if visible {
            self.send(JsCommand::NoteSurfaceShown);
        }
    }

    fn set_sharp_pixel_scaling(&self, enabled: bool) {
        self.cfg().sharp_pixel = enabled;
        self.send(JsCommand::SetSharpPixelScaling(enabled));
    }

    fn sharp_pixel_scaling_enabled(&self) -> bool {
        self.cfg().sharp_pixel
    }
}
