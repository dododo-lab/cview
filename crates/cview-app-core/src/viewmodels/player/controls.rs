//! 볼륨·음소거·화질 전환·오디오 전용·배속·전체화면·컨트롤 표시·프록시 모드·탐색.

use std::time::Duration;

use cview_core::models::stream_proxy::{StreamProxyMode, StreamProxyRouteStatus};
use cview_player::coordinator::StreamQualityInfo;

use super::{PlayerState, PlayerViewModel, selectable_qualities};
use crate::viewmodels::support::{TaskSlot, cancel_slot, slot_is};
impl PlayerViewModel {
    // MARK: 볼륨

    pub fn set_volume(&self, volume: f32) {
        if !volume.is_finite() {
            return;
        }
        let clamped = volume.clamp(0.0, 1.0);
        {
            let mut s = self.state.lock();
            s.has_initialized_session_volume = true;
            if s.volume == clamped {
                return;
            }
            s.volume = clamped;
            if let Some(e) = &s.engine {
                e.set_volume(if s.is_muted { 0.0 } else { clamped });
            }
        }
        if let Some(cb) = self.callback(|c| &c.on_volume_changed) {
            cb(clamped);
        }
    }

    pub fn toggle_mute(&self) {
        let muted = self.state.read().is_muted;
        self.set_muted(!muted);
    }

    pub fn set_muted(&self, muted: bool) {
        {
            let mut s = self.state.lock();
            if s.is_muted == muted {
                return;
            }
            s.is_muted = muted;
            if let Some(e) = &s.engine {
                e.set_volume(if muted { 0.0 } else { s.volume });
            }
        }
        if let Some(cb) = self.callback(|c| &c.on_mute_changed) {
            cb(muted);
        }
    }

    // MARK: 화질·배속·프록시

    pub async fn switch_quality(&self, quality: &StreamQualityInfo) {
        let coordinator = {
            let mut s = self.state.lock();
            if s.is_multi_live {
                let allowed =
                    selectable_qualities(&s.available_qualities, true, s.multi_live_quality_target);
                if allowed.first() == Some(quality) {
                    s.current_quality = Some(quality.clone());
                } else {
                    tracing::info!("멀티라이브 수동 화질 전환 차단: {}", quality.name);
                }
                return;
            }
            let Some(c) = s.coordinator.clone() else {
                return;
            };
            s.error_message = None;
            c
        };
        let result = coordinator
            .switch_quality_by_bandwidth(quality.bandwidth)
            .await;
        let mut s = self.state.lock();
        match result {
            Ok(()) => s.current_quality = Some(quality.clone()),
            Err(e) => s.error_message = Some(format!("품질 전환 실패: {e}")),
        }
    }

    pub fn set_audio_only(&self, enabled: bool) {
        let mut s = self.state.lock();
        if s.is_audio_only != enabled {
            s.is_audio_only = enabled;
        }
    }

    pub fn set_playback_rate(&self, rate: f64) {
        let mut s = self.state.lock();
        s.playback_rate = rate;
        if let Some(e) = &s.engine {
            e.set_rate(rate as f32);
        }
    }

    pub fn toggle_fullscreen(&self) {
        let mut s = self.state.lock();
        s.is_fullscreen = !s.is_fullscreen;
    }

    /// 컨트롤을 보이고 3초 뒤 숨긴다.
    pub fn show_controls_temporarily(&self) {
        let state = self.state.clone();
        let mut s = self.state.lock();
        s.show_controls = true;
        cancel_slot(&mut s.control_hide_task);
        s.control_hide_task = Some(TaskSlot::spawn(move |id| async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let mut s = state.lock();
            if slot_is(&s.control_hide_task, id) {
                s.show_controls = false;
                s.control_hide_task = None;
            }
        }));
    }

    pub async fn apply_stream_proxy_mode(&self, mode: StreamProxyMode) {
        let Some(coordinator) = self.state.read().coordinator.clone() else {
            return;
        };
        coordinator.apply_stream_proxy_mode(mode).await;
        let status = coordinator.proxy_route_status();
        if !self.is_current_session(&coordinator) {
            return;
        }
        let mut s = self.state.lock();
        Self::apply_proxy_route_status(&mut s, status);
        if let Some(e) = &s.engine {
            e.set_volume(if s.is_muted { 0.0 } else { s.volume });
        }
    }

    pub(super) fn apply_proxy_route_status(
        s: &mut PlayerState,
        status: Option<StreamProxyRouteStatus>,
    ) {
        s.proxy_route_status = status;
        s.current_proxy_mode = match status {
            None => "pending".into(),
            Some(st) => st
                .effective
                .map_or_else(|| "unavailable".into(), |m| m.raw_value().to_string()),
        };
    }

    pub fn current_time(&self) -> f64 {
        self.state
            .read()
            .engine
            .as_ref()
            .map_or(0.0, |e| e.current_time())
    }

    pub fn duration(&self) -> f64 {
        self.state
            .read()
            .engine
            .as_ref()
            .map_or(0.0, |e| e.duration())
    }

    pub fn seek(&self, position: f64) {
        if let Some(e) = &self.state.read().engine {
            e.seek(position);
        }
    }
}
