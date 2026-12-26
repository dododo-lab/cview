//! 패인 플레이어([`PanePlayer`]) — 패인마다 `PlayerViewModel` 하나.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cview_app_core::services::live_watch_events::LiveWatchReporter;
use cview_app_core::viewmodels::multi_live::deps::{
    MultiLivePlayer, MultiLiveStreamRequest, SharedHlsEngine, StreamEndedProbe,
};
use cview_app_core::viewmodels::player::{PlayerCallbacks, PlayerViewModel, StartStreamRequest};
use cview_auth::CookieManager;
use cview_core::models::settings::PlayerSettings;
use cview_player::coordinator::StreamPhase;
use cview_player::hlsjs::profile::HlsJsForcedQualityTarget;
use cview_player::policy::{PlaybackCookie, PlaybackKeyAccess};
use url::Url;

use super::engine::PaneEngine;
use super::lock;

// MARK: - 플레이어

/// 암호화 방송 채널 — 재생 키 요청이 인증 프록시를 거쳐야 한다(백엔드가 계획을 만들 때 기록).
/// 채널별 재생 계획 플래그 — 키 인증 필요 여부와 커넥터 정책 화질 상한(0 = 없음).
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct ChannelPlaybackFlags {
    pub(super) requires_key: bool,
    pub(super) connector_limited_height: i64,
}

pub(super) type AuthKeyChannels = Arc<Mutex<HashMap<String, ChannelPlaybackFlags>>>;

/// 재생 상태 변화 콜백 자리(세션이 나중에 건다).
type StateChangedSlot = Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>;

/// 패인 플레이어 — 패인마다 `PlayerViewModel` 하나.
pub struct PanePlayer {
    pub(super) vm: PlayerViewModel,
    engine: Mutex<Option<Arc<PaneEngine>>>,
    cookies: Arc<CookieManager>,
    auth_key_channels: AuthKeyChannels,
    on_state_changed: StateChangedSlot,
    stream_ended_probe: Arc<Mutex<Option<StreamEndedProbe>>>,
    live_info_fetcher:
        Arc<Mutex<Option<cview_app_core::viewmodels::multi_live::deps::LiveInfoFetcher>>>,
    presented_ticks: AtomicU64,
    watch_events: LiveWatchReporter,
    /// 시청 이벤트 화면 키(`pane-<번호>`) — 슬롯은 재사용되므로 플레이어마다 따로 붙인다.
    watch_source: String,
}

impl Drop for PanePlayer {
    fn drop(&mut self) {
        self.watch_events.end(&self.watch_source);
    }
}

impl PanePlayer {
    pub(super) fn new(
        engine: Option<Arc<PaneEngine>>,
        cookies: Arc<CookieManager>,
        auth_key_channels: AuthKeyChannels,
        settings: &PlayerSettings,
        watch_events: LiveWatchReporter,
    ) -> Arc<Self> {
        static NEXT_WATCH_SOURCE: AtomicU64 = AtomicU64::new(1);
        let vm = PlayerViewModel::new(None);
        // 패인은 멀티라이브 플레이어다 — 빠뜨리면 모든 패인이 단독 시청처럼 각자 3초를 쫓는 PID 를 돌리고
        // (Automatic), 비선택 안정성 목표(10.5초)·선택 전환·역할별 화질 목표가 하나도 걸리지 않았다.
        vm.set_multi_live(true);
        // 패인도 같은 녹화기를 쓸 수 있게 넣어 두지만, 멀티라이브는 기록을 바라지 않아(rewind_recording_desired 기본 끔)
        // 레코더가 붙지 않는다 — 패인마다 메모리 링을 두지 않는다.
        vm.set_timeshift_recorder_factory(Some(
            cview_player::proxy::timeshift_ring::memory_ring_recorder_factory(),
        ));
        if let Some(e) = &engine {
            vm.inject_engine(e.engine.clone());
        }
        vm.apply_settings(settings, false);
        let on_state_changed: StateChangedSlot = Arc::new(Mutex::new(None));
        let slot = on_state_changed.clone();
        let stream_ended_probe: Arc<Mutex<Option<StreamEndedProbe>>> = Arc::new(Mutex::new(None));
        let probe_slot = stream_ended_probe.clone();
        let live_info_fetcher: Arc<
            Mutex<Option<cview_app_core::viewmodels::multi_live::deps::LiveInfoFetcher>>,
        > = Arc::new(Mutex::new(None));
        let fetch_slot = live_info_fetcher.clone();
        vm.set_callbacks(PlayerCallbacks {
            on_playback_state_changed: Some(Arc::new(move || {
                let cb = lock(&slot).clone();
                if let Some(cb) = cb {
                    cb();
                }
            })),
            on_check_stream_ended: Some(Arc::new(move |_| {
                let probe = lock(&probe_slot).clone();
                Box::pin(async move {
                    match probe {
                        Some(probe) => probe().await,
                        None => false,
                    }
                })
            })),
            on_refresh_stream_url: Some(Arc::new(move |_| {
                let fetch = lock(&fetch_slot).clone();
                Box::pin(async move {
                    let info = fetch?().await?;
                    crate::playback::refreshed_stream_url(&info)
                })
            })),
            ..PlayerCallbacks::default()
        });
        Arc::new(Self {
            vm,
            engine: Mutex::new(engine),
            cookies,
            auth_key_channels,
            on_state_changed,
            stream_ended_probe,
            live_info_fetcher,
            presented_ticks: AtomicU64::new(0),
            watch_events,
            watch_source: format!("pane-{}", NEXT_WATCH_SOURCE.fetch_add(1, Ordering::Relaxed)),
        })
    }

    pub fn slot(&self) -> Option<u32> {
        lock(&self.engine).as_ref().map(|e| e.slot)
    }

    pub fn pane_engine(&self) -> Option<Arc<PaneEngine>> {
        lock(&self.engine).clone()
    }

    pub fn view_model(&self) -> &PlayerViewModel {
        &self.vm
    }

    /// 플레이어 페이지 메시지를 엔진에 반영하고 뷰모델에 신호를 넘긴다.
    pub async fn handle_page_message(&self, message: &cview_player::hlsjs::JsMessage) {
        let Some(engine) = self.pane_engine() else {
            return;
        };
        let signal = engine.engine.handle_message(message);
        if matches!(
            message,
            cview_player::hlsjs::JsMessage::SurfaceFirstFrame { .. }
        ) {
            self.presented_ticks.fetch_add(1, Ordering::SeqCst);
            self.vm.engine_surface_presented();
        }
        crate::commands::player::apply_engine_signal(&self.vm, signal).await;
        // matchWeb v2 폴백 — 패인도 단독 시청처럼 엔진의 v2 설정을 거두고 v1 지연 제어로 돌아간다(29차, 예전엔 단독 시청에만 갔다).
        crate::commands::player::apply_match_web_v2_event(&self.vm, message).await;
        if let cview_player::hlsjs::JsMessage::WatchActivity { active, ended } = message {
            if *ended {
                self.watch_events.end(&self.watch_source);
            } else {
                self.watch_events.set_active(&self.watch_source, *active);
            }
        }
        if matches!(message, cview_player::hlsjs::JsMessage::PlayStarted { .. }) {
            self.presented_ticks.fetch_add(1, Ordering::SeqCst);
        }
    }
}

#[async_trait]
impl MultiLivePlayer for PanePlayer {
    fn engine(&self) -> Option<SharedHlsEngine> {
        lock(&self.engine).clone().map(|e| e as SharedHlsEngine)
    }
    fn detach_engine(&self) -> Option<SharedHlsEngine> {
        self.vm.detach_engine();
        lock(&self.engine).take().map(|e| e as SharedHlsEngine)
    }
    fn is_muted(&self) -> bool {
        self.vm.read().is_muted
    }
    fn set_muted(&self, muted: bool) {
        self.vm.set_muted(muted);
    }
    fn set_volume(&self, volume: f32) {
        self.vm.set_volume(volume);
    }
    fn stream_phase(&self) -> StreamPhase {
        self.vm.read().stream_phase.clone()
    }
    fn presented_frame_tick(&self) -> u64 {
        self.presented_ticks.load(Ordering::SeqCst)
    }
    fn error_message(&self) -> Option<String> {
        self.vm.read().error_message.clone()
    }
    fn set_precision_sync_active(&self, active: bool) {
        self.vm.set_precision_sync_active(active);
    }
    fn rewind_recording_desired(&self) -> bool {
        false
    }
    fn set_rewind_recording_desired(&self, _desired: bool) {}
    fn multi_live_quality_target(&self) -> HlsJsForcedQualityTarget {
        self.vm.read().multi_live_quality_target()
    }
    fn set_multi_live_quality_target(&self, target: HlsJsForcedQualityTarget) -> bool {
        self.vm.set_multi_live_quality_target(target)
    }
    fn apply_picture_enhancement(&self, auto: bool, upscale: bool) {
        self.vm.apply_picture_enhancement(auto, upscale);
    }
    fn recover_from_background(&self) {
        self.vm.recover_from_background();
    }
    fn promote_for_in_app_selection(&self) {
        self.vm.promote_for_in_app_selection();
    }
    fn sync_network_activity(&self) {
        self.vm.sync_network_activity();
    }
    fn resume_watch_heartbeat_for_menu_return(&self) {}
    fn suspend_watch_heartbeat_for_menu_leave(&self) {}
    fn restore_surface_after_occlusion(&self) {}
    fn set_gpu_render_tier_hidden(&self, _keep_alive: bool) {}
    fn set_max_rate_override(&self, rate: Option<f64>) {
        self.vm.set_max_rate_override(rate);
    }
    fn set_latency_margin(&self, seconds: f64) {
        self.vm.set_latency_margin(seconds);
    }
    fn configure_time_machine_access(&self, is_cheat_key_user: bool, available: bool) {
        self.vm
            .configure_time_machine_access(is_cheat_key_user, available);
    }
    fn is_time_machine_available(&self) -> bool {
        false
    }
    fn apply_started_settings(&self, settings: &PlayerSettings) {
        self.vm.apply_settings(settings, true);
    }
    fn set_on_playback_state_changed(&self, callback: Option<Arc<dyn Fn() + Send + Sync>>) {
        *lock(&self.on_state_changed) = callback;
    }
    fn set_stream_ended_probe(&self, probe: Option<StreamEndedProbe>) {
        *lock(&self.stream_ended_probe) = probe;
    }
    fn set_live_info_fetcher(
        &self,
        fetch: Option<cview_app_core::viewmodels::multi_live::deps::LiveInfoFetcher>,
    ) {
        *lock(&self.live_info_fetcher) = fetch;
    }
    async fn start_stream(&self, request: MultiLiveStreamRequest) {
        let Ok(url) = Url::parse(&request.stream_url) else {
            tracing::warn!("멀티라이브: 스트림 URL 해석 실패");
            return;
        };
        let flags = lock(&self.auth_key_channels)
            .get(&request.channel_id)
            .copied()
            .unwrap_or_default();
        let requires_key = flags.requires_key;
        if let Some(pane) = lock(&self.engine).as_ref() {
            pane.engine
                .set_policy_quality_ceiling_height(flags.connector_limited_height);
        }
        let cookies = self.cookies.clone();
        let access = PlaybackKeyAccess::new(
            requires_key,
            Arc::new(move || {
                cookies
                    .auth_cookies()
                    .into_iter()
                    .map(|c| PlaybackCookie {
                        name: c.name,
                        value: c.value,
                        domain: c.domain,
                        path: c.path,
                        expires: c.expires,
                    })
                    .collect()
            }),
        );
        let mut start = StartStreamRequest::new(request.channel_id.clone(), url);
        start.channel_name = request.channel_name;
        start.live_title = request.live_title;
        start.player_settings = Some(request.player_settings);
        start.playback_key_access = access;
        start.match_web_v2_source_eligible = request.match_web_v2_source_eligible;
        self.watch_events
            .begin(&self.watch_source, &request.channel_id, None);
        self.vm.start_stream(start).await;
    }
    async fn stop_stream(&self) {
        self.watch_events.end(&self.watch_source);
        self.vm.stop_stream().await;
    }
    async fn toggle_play_pause(&self) {
        self.vm.toggle_play_pause().await;
    }
}
