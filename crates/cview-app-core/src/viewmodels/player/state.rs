//! 플레이어 상태의 기본값과 파생값 — 능력·되감기 창·라이브 뒤처짐·표시 문자열.

use cview_core::models::player::PlayerEngineType;
use cview_core::models::settings::ScreenshotFormat;
use cview_core::models::stream_proxy::StreamProxyMode;
use cview_core::protocols::PlayerEngineCapabilities;
use cview_player::coordinator::{StreamCoordinator, StreamPhase, TimeshiftRecordingConfig};
use cview_player::hlsjs::HlsJsForcedQualityTarget;

use super::{
    MAX_TIME_MACHINE_WINDOW, PlayerState, REWIND_SEEK_HINT_LIFETIME, RewindSettings, RewindSource,
    SharedLiveEngine,
};
impl Default for PlayerState {
    fn default() -> Self {
        Self {
            stream_phase: StreamPhase::Idle,
            current_quality: None,
            available_qualities: Vec::new(),
            latency_info: None,
            latency_history: Vec::new(),
            buffer_health: None,
            playback_rate: 1.0,
            volume: 1.0,
            is_muted: false,
            is_fullscreen: false,
            is_audio_only: false,
            show_controls: true,
            error_message: None,
            is_live_stream: true,
            is_cheat_key_user: false,
            is_time_machine_available: false,
            is_time_shifting: false,
            has_rewindable_recording: false,
            timeshift_recorded_duration: 0.0,
            presented_frame_tick: 0,
            is_recording: false,
            recording_duration: 0.0,
            recording_path: None,
            recording_status: None,
            screenshot_save_path: "~/Pictures/CView Screenshots".into(),
            screenshot_format: ScreenshotFormat::Png,
            screenshot_status: None,
            channel_name: String::new(),
            live_title: String::new(),
            thumbnail_url: None,
            viewer_count: 0,
            uptime: 0.0,
            current_channel_id: None,
            is_multi_live: false,
            precision_sync_requested: false,
            latency_margin: 0.0,
            max_rate_override: None,
            current_engine_type: PlayerEngineType::Hlsjs,
            current_proxy_mode: "pending".into(),
            proxy_route_status: None,
            is_equalizer_enabled: false,
            equalizer_preset_name: String::new(),
            equalizer_pre_amp: 0.0,
            equalizer_bands: Vec::new(),
            is_video_adjust_enabled: false,
            video_brightness: 1.0,
            video_contrast: 1.0,
            video_saturation: 1.0,
            video_hue: 0.0,
            video_gamma: 1.0,
            aspect_ratio: None,
            picture_enhancement_desired: (false, false),
            rewind_recording_desired: None,
            multi_live_quality_target: HlsJsForcedQualityTarget::MULTI_LIVE_1080P_8MBPS,
            multi_live_source_qualities: Vec::new(),
            latency_sample_sequence: 0,
            has_initialized_session_volume: false,
            coordinator: None,
            engine: None,
            is_preallocated: false,
            session_id: 0,
            start_generation: 0,
            event_task: None,
            uptime_task: None,
            control_hide_task: None,
            buffering_debounce: None,
            last_playing_time: None,
            buffering_started_at: None,
            rewind_settings: RewindSettings::default(),
            rewind_seek_hint: None,
            rewind_request_serial: 0,
            rewind_recording_generation: 0,
            rewind_release_task: None,
            rewind_window_task: None,
            recording_timer: None,
            recording_status_reset: None,
            screenshot_status_reset: None,
        }
    }
}

impl PlayerState {
    pub fn engine(&self) -> Option<&SharedLiveEngine> {
        self.engine.as_ref()
    }

    pub fn coordinator(&self) -> Option<&StreamCoordinator> {
        self.coordinator.as_ref()
    }

    pub fn multi_live_quality_target(&self) -> HlsJsForcedQualityTarget {
        self.multi_live_quality_target
    }

    pub fn rewind_recording_desired(&self) -> Option<bool> {
        self.rewind_recording_desired
    }

    pub fn is_rewind_recording_release_pending(&self) -> bool {
        self.rewind_release_task.is_some()
    }

    pub(super) fn capabilities(&self) -> PlayerEngineCapabilities {
        self.engine
            .as_ref()
            .map(|e| e.capabilities())
            .unwrap_or_default()
    }

    pub fn can_take_screenshot(&self) -> bool {
        self.capabilities()
            .contains(PlayerEngineCapabilities::SCREENSHOT)
    }

    pub fn can_record(&self) -> bool {
        self.capabilities()
            .contains(PlayerEngineCapabilities::RECORDING)
    }

    pub fn can_use_equalizer(&self) -> bool {
        self.capabilities()
            .contains(PlayerEngineCapabilities::EQUALIZER)
    }

    pub(super) fn live_edge_tolerance(&self) -> f64 {
        5.0_f64.max(self.latency_info.map_or(3.5, |l| l.target) * 1.5)
    }

    pub fn rewind_live_edge_tolerance(&self) -> f64 {
        self.live_edge_tolerance()
    }

    pub fn time_machine_window_duration(&self) -> f64 {
        if !self.is_time_machine_available {
            return 0.0;
        }
        match self.engine.as_ref().and_then(|e| e.seekable_range()) {
            Some(r) => MAX_TIME_MACHINE_WINDOW.min((r.end() - r.start()).max(0.0)),
            None => 0.0,
        }
    }

    pub fn rewind_source(&self) -> RewindSource {
        if self.is_time_machine_available && self.time_machine_window_duration() > 0.0 {
            RewindSource::ServerTimeMachine
        } else if self.has_rewindable_recording {
            RewindSource::LocalTimeshift
        } else {
            RewindSource::None
        }
    }

    pub fn rewind_window_duration(&self) -> f64 {
        match self.rewind_source() {
            RewindSource::ServerTimeMachine => self.time_machine_window_duration(),
            RewindSource::LocalTimeshift => {
                MAX_TIME_MACHINE_WINDOW.min(self.timeshift_recorded_duration)
            }
            RewindSource::None => 0.0,
        }
    }

    pub fn seconds_behind_live(&self) -> f64 {
        let window = self.rewind_window_duration();
        let source = self.rewind_source();
        let uses_window = source == RewindSource::ServerTimeMachine
            || (source == RewindSource::LocalTimeshift && self.is_time_shifting);
        let latency = self.latency_info.map_or(0.0, |l| l.current);
        if window <= 0.0 || !uses_window {
            return latency;
        }
        if self.is_time_shifting
            && let Some((behind, at)) = self.rewind_seek_hint
            && at.elapsed().as_secs_f64() < REWIND_SEEK_HINT_LIFETIME
        {
            return window.min(behind);
        }
        match self
            .engine
            .as_ref()
            .and_then(|e| e.seekable_range().map(|r| (*r.end(), e.current_time())))
        {
            Some((end, current)) => window.min((end - current).max(0.0)),
            None => latency,
        }
    }

    pub fn is_behind_live(&self) -> bool {
        if self.stream_phase != StreamPhase::Playing {
            return false;
        }
        if self.is_time_shifting {
            return true;
        }
        if self.rewind_source() == RewindSource::ServerTimeMachine
            && self.rewind_window_duration() > 0.0
        {
            return self.seconds_behind_live() > self.live_edge_tolerance();
        }
        match self.latency_info {
            Some(info) => info.current > info.target * 1.5,
            None => false,
        }
    }

    /// 이 세션이 기록해야 할 로컬 되감기 설정.
    pub fn rewind_recording_config(&self) -> Option<TimeshiftRecordingConfig> {
        let desired = self.rewind_recording_desired.unwrap_or(!self.is_multi_live)
            || self.is_rewind_recording_release_pending();
        let r = &self.rewind_settings;
        if !desired
            || self.is_time_machine_available
            || !r.enabled
            || r.proxy_mode != StreamProxyMode::LocalProxy
        {
            return None;
        }
        let minutes = r
            .window_minutes
            .min((MAX_TIME_MACHINE_WINDOW / 60.0) as i64);
        Some(TimeshiftRecordingConfig {
            max_duration: (minutes * 60) as f64,
            budget_limit_bytes: r.budget_mb * 1_048_576,
        })
    }

    pub fn formatted_latency(&self) -> String {
        if let Some(info) = self.latency_info {
            return format!("{:.1}초", info.current);
        }
        if let Some(e) = self.engine.as_ref().filter(|e| e.is_playing()) {
            let (d, c) = (e.duration(), e.current_time());
            let lat = d - c;
            if d > 0.0 && c > 0.0 && lat > 0.0 && lat < 60.0 {
                return format!("{lat:.1}초");
            }
        }
        "-".into()
    }

    pub fn formatted_playback_rate(&self) -> String {
        if (self.playback_rate - 1.0).abs() < 0.01 {
            "1.0x".into()
        } else {
            format!("{:.2}x", self.playback_rate)
        }
    }
}
