//! 엔진 주입·멀티라이브 화질·정밀 동기화·설정 적용·가림/백그라운드 복귀.

use cview_core::models::player::PlayerEngineType;
use cview_core::models::settings::PlayerSettings;
use cview_player::coordinator::{StreamPhase, StreamQualityInfo};
use cview_player::hlsjs::HlsJsForcedQualityTarget;
use cview_player::policy::LatencyPresetPairing;
use cview_player::policy::occlusion_cap::should_skip_background_resync;

use super::{
    PlayerState, PlayerViewModel, SharedLiveEngine, apply_quality_intent, selectable_qualities,
    spawn_detached,
};
use crate::logic::effective_playback_policy::EffectivePlaybackPolicy;

impl PlayerViewModel {
    // MARK: 엔진 주입

    /// 미리 만든 엔진 주입(멀티라이브 엔진 풀).
    pub fn inject_engine(&self, engine: SharedLiveEngine) {
        let mut s = self.state.lock();
        s.engine = Some(engine);
        s.is_preallocated = true;
        s.current_engine_type = PlayerEngineType::Hlsjs;
    }

    /// 주입된 엔진 분리 — stop 은 부르지 않는다.
    pub fn detach_engine(&self) -> Option<SharedLiveEngine> {
        let mut s = self.state.lock();
        s.is_preallocated = false;
        s.engine.take()
    }

    // MARK: 멀티라이브 화질

    /// 바뀌었으면 `true`.
    pub fn set_multi_live_quality_target(&self, target: HlsJsForcedQualityTarget) -> bool {
        let mut s = self.state.lock();
        if !s.is_multi_live || s.multi_live_quality_target == target {
            return false;
        }
        s.multi_live_quality_target = target;
        if let Some(e) = &s.engine {
            e.set_forced_quality(Some(target));
        }
        // 원본 목록은 아래에서 그대로 되돌려 둔다 — 복제하지 않고 잠깐 꺼내 쓴다.
        let sources = std::mem::take(&mut s.multi_live_source_qualities);
        Self::update_multi_live_quality_options(&mut s, sources);
        true
    }

    pub(super) fn update_multi_live_quality_options(
        s: &mut PlayerState,
        qualities: Vec<StreamQualityInfo>,
    ) {
        let next = selectable_qualities(&qualities, s.is_multi_live, s.multi_live_quality_target);
        s.multi_live_source_qualities = qualities;
        if s.available_qualities != next {
            s.available_qualities = next;
        }
        if s.is_multi_live && s.current_quality.as_ref() != s.available_qualities.first() {
            s.current_quality = s.available_qualities.first().cloned();
        }
    }

    /// 멀티라이브 선택 세션 정밀 웹 싱크.
    pub fn set_precision_sync_active(&self, active: bool) {
        let coordinator = {
            let mut s = self.state.lock();
            if s.precision_sync_requested == active {
                return;
            }
            s.precision_sync_requested = active;
            if let Some(e) = &s.engine {
                e.set_match_web_v2_seek_priority(if active { 1 } else { 0 });
            }
            if !s.is_multi_live {
                return;
            }
            s.coordinator.clone()
        };
        if let Some(c) = coordinator {
            spawn_detached(async move { c.set_low_latency_sync_active(active).await });
        }
    }

    /// 멀티라이브 패인으로 쓴다 — 다음 재생 시작부터 저지연을 매니저가 관리(Managed: 선택 패인만 정밀 싱크,
    /// 비선택은 안정성 목표 10.5초)하고, 화질은 역할 목표(매니저의 `set_multi_live_quality_target`)를 따르며,
    /// 로컬 되감기 녹화는 기본으로 끈다. 단독 시청 플레이어는 그대로(false).
    pub fn set_multi_live(&self, on: bool) {
        self.state.lock().is_multi_live = on;
    }

    /// 지금 재생의 진단 스냅샷(지연 제어·프록시·재연결). 재생 중인 코디네이터가 없으면 `None`.
    /// 코디네이터를 복제해 상태 잠금 밖에서 모은다.
    pub fn stream_diagnostics(&self) -> Option<cview_player::coordinator::StreamDiagnostics> {
        let coordinator = self.state.read().coordinator.clone()?;
        Some(coordinator.diagnostics())
    }

    /// 멀티라이브 메인 패인 목표 지연 여유(초). 같은 값이면 아무것도 하지 않는다.
    pub fn set_latency_margin(&self, seconds: f64) {
        let coordinator = {
            let mut s = self.state.lock();
            if (s.latency_margin - seconds).abs() < 0.01 {
                return;
            }
            s.latency_margin = seconds;
            s.coordinator.clone()
        };
        if let Some(c) = coordinator {
            c.set_target_latency_margin(seconds);
        }
    }

    /// 멀티라이브 재생 속도 예산 — 패인마다 따라잡기 최대 배속을 나눠 준다(원본 RateBudget). 예전엔 앱 패인 플레이어에서
    /// 아무 일도 하지 않아, 직접 조정·저지연 프리셋에서 여러 패인이 한꺼번에 최대 배속으로 따라잡으며 대역폭을 다퉜다.
    pub fn set_max_rate_override(&self, rate: Option<f64>) {
        let coordinator = {
            let mut s = self.state.lock();
            if s.max_rate_override == rate {
                return;
            }
            s.max_rate_override = rate;
            s.coordinator.clone()
        };
        if let Some(c) = coordinator
            && let Some(ll) = c.low_latency_controller()
        {
            ll.set_max_rate_override(rate);
        }
    }

    // MARK: 설정

    /// 기본 볼륨은 첫 엔진 시작 전에 한 번만 가져온다.
    pub fn initialize_session_volume(&self, settings: &PlayerSettings) {
        let mut s = self.state.lock();
        Self::initialize_session_volume_locked(&mut s, settings);
    }

    pub(super) fn initialize_session_volume_locked(s: &mut PlayerState, settings: &PlayerSettings) {
        if s.has_initialized_session_volume {
            return;
        }
        if settings.volume_level.is_finite() {
            s.volume = settings.volume_level.clamp(0.0, 1.0);
        }
        s.has_initialized_session_volume = true;
    }

    pub fn apply_settings(&self, settings: &PlayerSettings, preserve_session_volume: bool) {
        let policy = EffectivePlaybackPolicy::new(settings);
        self.apply_rewind_settings(settings);
        {
            let mut s = self.state.lock();
            if preserve_session_volume {
                Self::initialize_session_volume_locked(&mut s, settings);
            } else {
                if settings.volume_level.is_finite() {
                    s.volume = settings.volume_level.clamp(0.0, 1.0);
                }
                s.has_initialized_session_volume = true;
            }
            if let Some(e) = &s.engine {
                e.set_volume(if s.is_muted { 0.0 } else { s.volume });
                apply_quality_intent(
                    e.as_ref(),
                    &policy,
                    s.is_multi_live,
                    s.multi_live_quality_target,
                );
            }
        }
        self.apply_latency_settings(settings);
    }

    pub fn apply_force_highest_quality(&self, enabled: bool) {
        if let Some(e) = &self.state.read().engine {
            e.set_force_highest_quality(enabled);
        }
    }

    /// 설정의 지연 프리셋 → 코디네이터 저지연 설정.
    pub fn apply_latency_settings(&self, settings: &PlayerSettings) {
        let s = self.state.read();
        let Some(coordinator) = &s.coordinator else {
            return;
        };
        let v2 = s
            .engine
            .as_ref()
            .and_then(|e| e.hls().map(|h| h.is_match_web_v2_active()))
            .unwrap_or(false);
        coordinator
            .update_low_latency_config(LatencyPresetPairing::configuration_for(settings, v2));
        // 매니저가 정한 메인 패인 여유를 다시 얹는다 — 새 설정이 목표를 프리셋 기본값으로 되돌려, 예전엔 패인이 시작·재연결할
        // 때마다(시작 설정 적용) 메인 패인 여유가 지워지고 같은 값이라 다시 걸리지도 않았다(set_latency_margin 이 건너뜀).
        if s.latency_margin > 0.0 {
            coordinator.set_target_latency_margin(s.latency_margin);
        }
    }

    pub fn apply_sharp_pixel_scaling(&self, enabled: bool) {
        if let Some(e) = &self.state.read().engine {
            e.set_sharp_pixel_scaling(enabled);
        }
    }

    pub fn apply_picture_enhancement(&self, auto: bool, upscale: bool) {
        let mut s = self.state.lock();
        s.picture_enhancement_desired = (auto, upscale);
        if let Some(e) = &s.engine {
            e.set_picture_enhancement(auto, upscale);
        }
    }

    // MARK: 가림·백그라운드

    /// 창이 완전히 가려졌다 — 표면만 숨긴다(재생 유지).
    pub fn set_surface_hidden(&self, hidden: bool) {
        let (engine, coordinator) = {
            let s = self.state.read();
            (s.engine.clone(), s.coordinator.clone())
        };
        let Some(engine) = engine.filter(|e| e.is_hlsjs()) else {
            return;
        };
        engine.set_video_surface_visible(!hidden);
        if let Some(c) = coordinator {
            spawn_detached(async move { c.reconcile_network_activity().await });
        }
    }

    /// hls.js 로딩 정지 상태를 코디네이터 네트워크 폴러에 반영.
    pub fn sync_network_activity(&self) {
        let s = self.state.read();
        if !s.engine.as_ref().is_some_and(|e| e.is_hlsjs()) {
            return;
        }
        if let Some(c) = s.coordinator.clone() {
            spawn_detached(async move { c.reconcile_network_activity().await });
        }
    }

    /// 앱 백그라운드 복귀 — hls.js 하드 리싱크 + 코디네이터 복구.
    pub fn recover_from_background(&self) {
        let s = self.state.read();
        if !matches!(
            s.stream_phase,
            StreamPhase::Playing | StreamPhase::Buffering
        ) {
            return;
        }
        let Some(engine) = &s.engine else {
            return;
        };
        if !s.is_time_shifting && engine.is_hlsjs() {
            engine.force_live_resync();
        }
        if let Some(c) = &s.coordinator {
            c.recover_from_background();
        }
    }

    /// 인앱 선택 승격용 경량 복구.
    pub fn promote_for_in_app_selection(&self) {
        let coordinator = {
            let s = self.state.read();
            if !matches!(
                s.stream_phase,
                StreamPhase::Playing | StreamPhase::Buffering
            ) {
                return;
            }
            s.coordinator.clone()
        };
        self.force_live_resync_if_hlsjs();
        if let Some(c) = coordinator {
            c.recover_from_background();
        }
    }

    /// 드리프트가 작으면(목표 대비 2초 미만) 왕복을 생략한다.
    pub fn force_live_resync_if_hlsjs(&self) {
        let s = self.state.read();
        if !matches!(
            s.stream_phase,
            StreamPhase::Playing | StreamPhase::Buffering
        ) || s.is_time_shifting
        {
            return;
        }
        let Some(engine) = s.engine.as_ref().filter(|e| e.is_hlsjs()) else {
            return;
        };
        let latency = engine.hls().map_or(0.0, |h| h.live_latency_seconds());
        if should_skip_background_resync(latency, engine.effective_live_target_latency_seconds()) {
            return;
        }
        engine.force_live_resync();
    }
}
