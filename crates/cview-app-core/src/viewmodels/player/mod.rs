//! `Sources/CViewApp/ViewModels/PlayerViewModel.swift` (+StreamStart, +EventHandling, +Recording,
//! +Screenshot, +AudioVideoAdjust) 포팅 — 라이브 플레이어 뷰모델.
//!
//! 재생은 [`StreamCoordinator`] 가 맡고, 뷰모델은 코디네이터 이벤트를 관찰 상태로 옮긴다.
//! 엔진은 [`LivePlayerEngine`] 트레이트(hls.js 설정 면 포함)로 받는다. hls.js 엔진 콜백
//! (`onStateChange`·`onPlaybackStalled`·`onRebufferStateChanged`·`onRecordingEvent`·
//! `onSurfacePresented`)은 셸이 `engine_*` 메서드로 넘긴다.
//!
//! Swift 에서 가져오지 않은 것(앱 셸·macOS 몫):
//! - PiP 표면 게이트, `NSView` 렌더 표면, 전체화면 `NSWindow` 호출, 저장 패널, 토스트.
//! - 시청 하트비트 센터(`WatchHeartbeatCenter`) — 셸(cview-app 시청 기록)이 맡는다.
//! - 가림 해상도 캡 타이머(`OcclusionResolutionCap` 스케줄) — 정책 함수만 cview-player 에 있다.
//! - 로컬 타임시프트 레코더 구현 — 뷰모델은 기록 설정([`PlayerViewModel::rewind_recording_config`])을 계산해
//!   코디네이터에 넘기고, 레코더는 셸이 [`PlayerViewModel::set_timeshift_recorder_factory`] 로 등록한 팩토리
//!   (앱은 cview-player 의 인메모리 링 녹화기)가 만든다. 등록하지 않으면 기록하지 않는다.
//!
//! Swift 확장 파일처럼 주제별 하위 모듈로 나눴다: 스트림 시작/정지(stream) · 이벤트·엔진 콜백(events) ·
//! 라이브 복귀·되감기(rewind) · 녹화(recording) · 스크린샷(screenshot) · 오디오·비디오 보정(adjust).
//! 상태 파생값(state) · 엔진 주입·멀티라이브 화질·설정·가림(settings) · 볼륨·화질·배속·프록시·탐색(controls)
//! 도 하위 모듈이다. 이 파일에는 상태·스냅샷 정의와 생성·관찰·스냅샷이 남는다.

mod adjust;
mod controls;
pub mod engine;
mod events;
pub mod helpers;
mod recording;
mod rewind;
mod screenshot;
mod settings;
mod state;
mod stream;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::Utc;
use futures_util::future::BoxFuture;
use serde::Serialize;
use tokio::sync::watch;
use url::Url;

use cview_core::models::player::{PlayerEngineType, PlayerToolStatus};
use cview_core::models::settings::{PlayerSettings, ScreenshotFormat};
use cview_core::models::stream_proxy::{StreamProxyMode, StreamProxyRouteStatus};
use cview_player::coordinator::{
    BufferHealth, LatencyInfo, SharedEngine, StreamCoordinator, StreamEvent, StreamPhase,
    StreamQualityInfo, TimeshiftRecorderFactory,
};
use cview_player::hlsjs::HlsJsForcedQualityTarget;
use cview_player::manifest::parser::MasterPlaylist;
use cview_player::policy::PlaybackKeyAccess;

use super::support::{Observed, ObservedGuard, TaskSlot};
pub use engine::{LiveEngineFactory, LivePlayerEngine, SharedLiveEngine, VideoAdjust};
pub use helpers::{
    PlayerOverlayState, apply_quality_intent, equalizer_bands_fitting_frequencies,
    format_time_interval, format_uptime, screenshot_file_base_name, selectable_qualities,
    write_screenshot,
};

/// 레이턴시 이력 최대 길이.
pub const MAX_LATENCY_HISTORY: usize = 60;
/// 되감기 창 상한(1시간).
pub const MAX_TIME_MACHINE_WINDOW: f64 = 60.0 * 60.0;
/// 메인에서 벗어난 세션의 기록을 지우기까지의 유예(초).
pub const REWIND_RELEASE_GRACE: f64 = 120.0;
/// 방금 옮긴 위치를 뒤처짐으로 믿는 시간(초).
pub const REWIND_SEEK_HINT_LIFETIME: f64 = 4.0;
/// 되감기 컨트롤을 보일 최소 기록 길이(초).
pub const MINIMUM_REWIND_WINDOW: f64 = 10.0;

/// 되감기 출처.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RewindSource {
    None,
    ServerTimeMachine,
    LocalTimeshift,
}

/// 설정에서 온 되감기 값.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RewindSettings {
    pub enabled: bool,
    pub window_minutes: i64,
    pub budget_mb: i64,
    pub proxy_mode: StreamProxyMode,
}

impl Default for RewindSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            window_minutes: 10,
            budget_mb: 256,
            proxy_mode: StreamProxyMode::LocalProxy,
        }
    }
}

impl RewindSettings {
    pub fn from_settings(s: &PlayerSettings) -> Self {
        Self {
            enabled: s.live_rewind_enabled,
            window_minutes: s.live_rewind_window_minutes,
            budget_mb: s.live_rewind_disk_budget_mb,
            proxy_mode: s.stream_proxy_mode,
        }
    }
}

/// 코디네이터 이벤트 탭.
pub type StreamEventTap = Arc<dyn Fn(&StreamEvent) + Send + Sync>;

/// 채널 ID → 새 재생 URL(재연결용).
pub type RefreshStreamUrlFn = Arc<dyn Fn(String) -> BoxFuture<'static, Option<Url>> + Send + Sync>;

/// 사용자 이벤트 콜백.
#[derive(Default, Clone)]
pub struct PlayerCallbacks {
    pub on_playback_state_changed: Option<Arc<dyn Fn() + Send + Sync>>,
    /// 재연결 전에 방송이 끝났는지 묻는다 — 인자는 재생 중인 채널 ID.
    pub on_check_stream_ended:
        Option<Arc<dyn Fn(String) -> BoxFuture<'static, bool> + Send + Sync>>,
    /// 재연결이 첫 시도에 실패하면 같은 채널의 재생 URL 을 다시 묻는다(만료 토큰·방송 재시작). 인자는 채널 ID.
    /// 방송이 꺼졌거나 받지 못하면 `None`. 멀티라이브는 자체 주기 재취득이 있어 넣지 않는다.
    pub on_refresh_stream_url: Option<RefreshStreamUrlFn>,
    pub on_volume_changed: Option<Arc<dyn Fn(f32) + Send + Sync>>,
    pub on_mute_changed: Option<Arc<dyn Fn(bool) + Send + Sync>>,
    /// 코디네이터 이벤트 탭 — 뷰모델이 처리하기 직전에 현재 세션 이벤트를 그대로 넘긴다
    /// (코디네이터 이벤트 채널은 구독자가 하나뿐이라 셸이 따로 받을 수 없다).
    pub on_stream_event: Option<StreamEventTap>,
}

/// `startStream` 요청.
#[derive(Clone)]
pub struct StartStreamRequest {
    pub channel_id: String,
    pub stream_url: Url,
    pub channel_name: String,
    pub live_title: String,
    pub thumbnail_url: Option<Url>,
    pub prefetched_manifest: Option<MasterPlaylist>,
    pub player_settings: Option<PlayerSettings>,
    pub playback_key_access: PlaybackKeyAccess,
    pub match_web_v2_source_eligible: bool,
}

impl StartStreamRequest {
    pub fn new(channel_id: impl Into<String>, stream_url: Url) -> Self {
        Self {
            channel_id: channel_id.into(),
            stream_url,
            channel_name: String::new(),
            live_title: String::new(),
            thumbnail_url: None,
            prefetched_manifest: None,
            player_settings: None,
            playback_key_access: PlaybackKeyAccess::anonymous(),
            match_web_v2_source_eligible: true,
        }
    }
}

// MARK: - 상태

/// 관찰 상태 + 내부 상태.
pub struct PlayerState {
    pub stream_phase: StreamPhase,
    pub current_quality: Option<StreamQualityInfo>,
    pub available_qualities: Vec<StreamQualityInfo>,
    pub latency_info: Option<LatencyInfo>,
    /// `(타임스탬프, 지연초)`.
    pub latency_history: Vec<(chrono::DateTime<Utc>, f64)>,
    pub buffer_health: Option<BufferHealth>,
    pub playback_rate: f64,
    pub volume: f32,
    pub is_muted: bool,
    pub is_fullscreen: bool,
    pub is_audio_only: bool,
    pub show_controls: bool,
    pub error_message: Option<String>,
    pub is_live_stream: bool,
    pub is_cheat_key_user: bool,
    pub is_time_machine_available: bool,
    pub is_time_shifting: bool,
    pub has_rewindable_recording: bool,
    pub timeshift_recorded_duration: f64,
    pub presented_frame_tick: u64,
    pub is_recording: bool,
    pub recording_duration: f64,
    pub recording_path: Option<PathBuf>,
    pub recording_status: Option<PlayerToolStatus>,
    pub screenshot_save_path: String,
    pub screenshot_format: ScreenshotFormat,
    pub screenshot_status: Option<PlayerToolStatus>,
    pub channel_name: String,
    pub live_title: String,
    pub thumbnail_url: Option<Url>,
    pub viewer_count: i64,
    pub uptime: f64,
    pub current_channel_id: Option<String>,
    pub is_multi_live: bool,
    pub precision_sync_requested: bool,
    /// 멀티라이브 메인 패인의 목표 지연 여유(초) — 매니저가 패인 수로 정한다. 새 코디네이터에도 이어 준다.
    pub latency_margin: f64,
    /// 멀티라이브 재생 속도 예산(저지연 최대 배속 덮어쓰기) — 매니저가 패인 수·선택으로 정한다. 새 코디네이터에도 이어 준다.
    pub max_rate_override: Option<f64>,
    pub current_engine_type: PlayerEngineType,
    pub current_proxy_mode: String,
    pub proxy_route_status: Option<StreamProxyRouteStatus>,
    pub is_equalizer_enabled: bool,
    pub equalizer_preset_name: String,
    pub equalizer_pre_amp: f32,
    pub equalizer_bands: Vec<f32>,
    pub is_video_adjust_enabled: bool,
    pub video_brightness: f32,
    pub video_contrast: f32,
    pub video_saturation: f32,
    pub video_hue: f32,
    pub video_gamma: f32,
    pub aspect_ratio: Option<String>,
    pub picture_enhancement_desired: (bool, bool),
    // 내부
    rewind_recording_desired: Option<bool>,
    multi_live_quality_target: HlsJsForcedQualityTarget,
    multi_live_source_qualities: Vec<StreamQualityInfo>,
    latency_sample_sequence: u64,
    has_initialized_session_volume: bool,
    coordinator: Option<StreamCoordinator>,
    engine: Option<SharedLiveEngine>,
    is_preallocated: bool,
    session_id: u64,
    start_generation: u64,
    event_task: Option<TaskSlot>,
    uptime_task: Option<TaskSlot>,
    control_hide_task: Option<TaskSlot>,
    buffering_debounce: Option<TaskSlot>,
    last_playing_time: Option<Instant>,
    buffering_started_at: Option<Instant>,
    rewind_settings: RewindSettings,
    rewind_seek_hint: Option<(f64, Instant)>,
    rewind_request_serial: u64,
    /// [58차] 기록 켜기·끄기 요청 세대 — 거의 동시에 띄운 분리 작업이 순서가 뒤바뀌어 낡은 설정을 쓰지 않게 한다.
    rewind_recording_generation: u64,
    rewind_release_task: Option<TaskSlot>,
    rewind_window_task: Option<TaskSlot>,
    recording_timer: Option<TaskSlot>,
    recording_status_reset: Option<TaskSlot>,
    screenshot_status_reset: Option<TaskSlot>,
}
/// 프런트엔드로 보내는 스냅샷.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerSnapshot {
    pub channel_id: Option<String>,
    pub stream_phase: StreamPhase,
    pub overlay: PlayerOverlayState,
    pub current_quality: Option<StreamQualityInfo>,
    pub available_qualities: Vec<StreamQualityInfo>,
    pub latency: Option<LatencyInfo>,
    pub latency_history: Vec<f64>,
    pub buffer_health: Option<BufferHealth>,
    pub playback_rate: f64,
    pub volume: f32,
    pub is_muted: bool,
    pub is_audio_only: bool,
    pub error_message: Option<String>,
    pub is_time_shifting: bool,
    pub is_behind_live: bool,
    pub rewind_source: RewindSource,
    pub rewind_window: f64,
    pub seconds_behind_live: f64,
    pub is_recording: bool,
    pub recording_duration: f64,
    pub recording_status: Option<String>,
    pub screenshot_status: Option<String>,
    pub channel_name: String,
    pub live_title: String,
    pub uptime: String,
    pub proxy_mode: String,
    pub formatted_latency: String,
    pub is_equalizer_enabled: bool,
    pub equalizer_preset_name: String,
    pub is_video_adjust_enabled: bool,
}

// MARK: - 뷰모델

#[derive(Clone)]
pub struct PlayerViewModel {
    state: Arc<Observed<PlayerState>>,
    callbacks: Arc<Mutex<PlayerCallbacks>>,
    engine_factory: Option<LiveEngineFactory>,
    start_lock: Arc<tokio::sync::Mutex<()>>,
    /// 로컬 타임시프트 레코더 팩토리 — 시작하는 코디네이터마다 넘긴다. 없으면 로컬 되감기를 기록하지 않는다.
    timeshift_factory: Arc<Mutex<Option<TimeshiftRecorderFactory>>>,
}

fn spawn_detached<F>(fut: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    if let Ok(h) = tokio::runtime::Handle::try_current() {
        h.spawn(fut);
    }
}

fn upcast(engine: &SharedLiveEngine) -> SharedEngine {
    engine.clone()
}

impl PlayerViewModel {
    /// `engine_factory` 가 없으면 시작 전에 [`Self::inject_engine`] 으로 엔진을 넣어야 한다.
    pub fn new(engine_factory: Option<LiveEngineFactory>) -> Self {
        Self {
            state: Arc::new(Observed::new(PlayerState::default())),
            callbacks: Arc::new(Mutex::new(PlayerCallbacks::default())),
            engine_factory,
            start_lock: Arc::new(tokio::sync::Mutex::new(())),
            timeshift_factory: Arc::new(Mutex::new(None)),
        }
    }

    /// 로컬 타임시프트(라이브 되감기) 레코더 팩토리를 등록한다 — 다음에 시작하는 스트림부터 쓴다.
    /// 앱은 `cview_player::proxy::timeshift_ring::memory_ring_recorder_factory()`(인메모리 링)를 넘긴다.
    pub fn set_timeshift_recorder_factory(&self, factory: Option<TimeshiftRecorderFactory>) {
        *crate::services::support::lock(&self.timeshift_factory) = factory;
    }

    fn timeshift_recorder_factory(&self) -> Option<TimeshiftRecorderFactory> {
        crate::services::support::lock(&self.timeshift_factory).clone()
    }

    pub fn read(&self) -> ObservedGuard<'_, PlayerState> {
        self.state.read()
    }

    /// 상태를 직접 고친다(셸·테스트용 — Swift 의 `public var` 대입).
    pub fn lock(&self) -> ObservedGuard<'_, PlayerState> {
        self.state.lock()
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.state.subscribe()
    }

    pub fn set_callbacks(&self, callbacks: PlayerCallbacks) {
        *crate::services::support::lock(&self.callbacks) = callbacks;
    }

    fn callbacks(&self) -> PlayerCallbacks {
        crate::services::support::lock(&self.callbacks).clone()
    }

    /// 콜백 하나만 꺼낸다 — [`Self::callbacks`] 처럼 묶음 전체(Arc 여섯 개)를 복제하지 않는다.
    /// 잠금 밖에서 부르도록 복제본을 돌려준다.
    fn callback<T: Clone>(&self, pick: impl FnOnce(&PlayerCallbacks) -> &Option<T>) -> Option<T> {
        pick(&crate::services::support::lock(&self.callbacks)).clone()
    }

    fn notify_playback_state_changed(&self) {
        if let Some(cb) = self.callback(|c| &c.on_playback_state_changed) {
            cb();
        }
    }

    pub fn snapshot(&self) -> PlayerSnapshot {
        let s = self.state.read();
        PlayerSnapshot {
            channel_id: s.current_channel_id.clone(),
            stream_phase: s.stream_phase.clone(),
            overlay: PlayerOverlayState::from(false, Some(&s.stream_phase), false),
            current_quality: s.current_quality.clone(),
            available_qualities: s.available_qualities.clone(),
            latency: s.latency_info,
            latency_history: s.latency_history.iter().map(|p| p.1).collect(),
            buffer_health: s.buffer_health,
            playback_rate: s.playback_rate,
            volume: s.volume,
            is_muted: s.is_muted,
            is_audio_only: s.is_audio_only,
            error_message: s.error_message.clone(),
            is_time_shifting: s.is_time_shifting,
            is_behind_live: s.is_behind_live(),
            rewind_source: s.rewind_source(),
            rewind_window: s.rewind_window_duration(),
            seconds_behind_live: s.seconds_behind_live(),
            is_recording: s.is_recording,
            recording_duration: s.recording_duration,
            recording_status: s.recording_status.as_ref().map(|t| t.message.clone()),
            screenshot_status: s.screenshot_status.as_ref().map(|t| t.message.clone()),
            channel_name: s.channel_name.clone(),
            live_title: s.live_title.clone(),
            uptime: format_uptime(s.uptime),
            proxy_mode: s.current_proxy_mode.clone(),
            formatted_latency: s.formatted_latency(),
            is_equalizer_enabled: s.is_equalizer_enabled,
            equalizer_preset_name: s.equalizer_preset_name.clone(),
            is_video_adjust_enabled: s.is_video_adjust_enabled,
        }
    }
}

/// `~/Movies` (macOS) 또는 `$XDG_VIDEOS_DIR`/`~/Videos`.
fn dirs_movies() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    if cfg!(target_os = "macos") {
        return Some(home.join("Movies"));
    }
    if let Some(x) = std::env::var_os("XDG_VIDEOS_DIR") {
        return Some(PathBuf::from(x));
    }
    Some(home.join("Videos"))
}
