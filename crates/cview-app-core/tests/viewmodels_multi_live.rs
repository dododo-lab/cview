//! 멀티라이브 매니저·세션·정책 테스트.
//!
//! 원본: `Tests/CViewAppTests/MultiLiveFocusQualityTests.swift`, `MultiLiveTileDropTests.swift`,
//! `MultiLiveAdmissionPolicyTests.swift`, `MultiLiveAudioRoutingTests.swift`,
//! `MultiLiveDecodeSuspensionOwnershipTests.swift`, `MultiLiveNetworkBudgetTests.swift`,
//! `MultiLiveEmergencyDowngradeTests.swift` 의 소스 비의존 케이스. 실제 hls.js 엔진 대신
//! 상태만 기록하는 가짜 엔진/플레이어를 쓴다.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use uuid::Uuid;

use cview_app_core::viewmodels::following::FollowingWorkspaceHost;
use cview_app_core::viewmodels::multi_live::deps::{
    ChatConnectionKind, LaunchPlan, LaunchPlanError, LiveStatusSnapshot, MultiLiveBackendError,
    MultiLiveChat, MultiLiveEnginePool, MultiLiveHlsEngine, MultiLivePlayer,
    MultiLiveSessionBackend, MultiLiveSessionFactory, MultiLiveSettingsSource,
    MultiLiveStreamRequest, SharedHlsEngine, StreamEndedProbe, WatchRecordStart,
};
use cview_app_core::viewmodels::multi_live::layout::{
    LayoutPrefsStore, MemoryLayoutPrefsStore, MultiLiveFocusDirection, MultiLiveGridLayoutMode,
    MultiLiveLayoutPrefs, MultiLiveLayoutRatios, layout_mode_transition, tile_drop,
};
use cview_app_core::viewmodels::multi_live::policy::{
    self, DecodeRankInput, DecodeSuspensionReason, EvictionCandidate, GridShape, MruLedger,
    focus_quality,
};
use cview_app_core::viewmodels::multi_live::{
    AddSessionOptions, MultiLiveAddSessionResult, MultiLiveDeps, MultiLiveLoadState,
    MultiLiveManager, MultiLiveSession,
};
use cview_core::models::settings::PlayerSettings;
use cview_core::models::settings_ui::{MultiLiveLayoutMode, MultiLiveSettings};
use cview_core::models::{ChannelInfo, LiveInfo, LiveStatus};
use cview_player::bandwidth_coordinator::{BandwidthAdvice, BufferHysteresisPhase};
use cview_player::coordinator::StreamPhase;
use cview_player::hlsjs::network_metrics::StreamTransferSample;
use cview_player::hlsjs::profile::HlsJsForcedQualityTarget;
use cview_player::policy::SessionTier;

// MARK: - 가짜

#[derive(Debug, Default)]
struct EngineState {
    max_height: i64,
    max_bitrate: i64,
    forced: Option<HlsJsForcedQualityTarget>,
    loading_suspended: bool,
    playing: bool,
    tier: Option<SessionTier>,
    surface_visible: Option<bool>,
    paused: bool,
    playback_desired: bool,
}

#[derive(Debug, Default)]
struct FakeEngine {
    s: Mutex<EngineState>,
}

impl FakeEngine {
    fn st(&self) -> std::sync::MutexGuard<'_, EngineState> {
        self.s.lock().unwrap()
    }
}

impl MultiLiveHlsEngine for FakeEngine {
    fn is_playing(&self) -> bool {
        self.st().playing
    }
    fn is_suspend_intent_active(&self) -> bool {
        self.st().loading_suspended
    }
    fn is_in_error_state(&self) -> bool {
        false
    }
    fn is_loading_suspended(&self) -> bool {
        self.st().loading_suspended
    }
    fn is_playback_desired(&self) -> bool {
        self.st().playback_desired
    }
    fn buffer_ahead_seconds(&self) -> f64 {
        4.0
    }
    fn current_bitrate(&self) -> f64 {
        2_000_000.0
    }
    fn rate(&self) -> f64 {
        1.0
    }
    fn transfers(&self) -> Vec<StreamTransferSample> {
        Vec::new()
    }
    fn measured_segment_duration(&self) -> f64 {
        2.0
    }
    fn force_highest_quality(&self) -> bool {
        false
    }
    fn forced_height_active(&self) -> bool {
        self.st().forced.is_some_and(|f| f.height > 0)
    }
    fn max_adaptive_height(&self) -> i64 {
        self.st().max_height
    }
    fn max_adaptive_bitrate(&self) -> i64 {
        self.st().max_bitrate
    }
    fn set_max_resolution_height(&self, height: i64) {
        self.st().max_height = height;
    }
    fn set_max_bitrate(&self, kbps: i64) {
        self.st().max_bitrate = kbps;
    }
    fn set_gpu_render_tier(&self, tier: SessionTier) {
        self.st().tier = Some(tier);
    }
    fn set_video_surface_visible(&self, visible: bool) {
        self.st().surface_visible = Some(visible);
    }
    fn pause(&self) {
        self.st().paused = true;
    }
    fn resume(&self) {
        self.st().paused = false;
    }
    fn resume_loading(&self) {
        self.st().loading_suspended = false;
    }
    fn suspend_loading(&self) {
        self.st().loading_suspended = true;
    }
    fn set_buffer_caps(&self, _a: f64, _b: f64, _c: i64, _d: f64) {}
    fn arm_surface_presented_probe(&self) {}
}

struct FakePlayer {
    engine: Mutex<Option<Arc<FakeEngine>>>,
    muted: AtomicBool,
    target: Mutex<HlsJsForcedQualityTarget>,
    phase: Mutex<StreamPhase>,
    error: Mutex<Option<String>>,
    rewind: AtomicBool,
    precision: AtomicBool,
    rate_override: Mutex<Option<f64>>,
    latency_margin: Mutex<f64>,
    starts: Mutex<Vec<MultiLiveStreamRequest>>,
    stops: AtomicUsize,
    /// 남은 수만큼 다음 시작이 실패한다(매니페스트 받기 실패처럼 오류 메시지를 남김).
    fail_starts: AtomicUsize,
    playback_changed: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl FakePlayer {
    fn new(engine: Option<Arc<FakeEngine>>) -> Arc<Self> {
        Arc::new(Self {
            engine: Mutex::new(engine),
            muted: AtomicBool::new(false),
            target: Mutex::new(HlsJsForcedQualityTarget::MULTI_LIVE_1080P_8MBPS),
            phase: Mutex::new(StreamPhase::Idle),
            error: Mutex::new(None),
            rewind: AtomicBool::new(false),
            precision: AtomicBool::new(false),
            rate_override: Mutex::new(None),
            latency_margin: Mutex::new(0.0),
            starts: Mutex::new(Vec::new()),
            stops: AtomicUsize::new(0),
            fail_starts: AtomicUsize::new(0),
            playback_changed: Mutex::new(None),
        })
    }

    /// 코디네이터가 단계를 바꾼 것처럼 알린다.
    fn report_phase(&self, phase: StreamPhase) {
        *self.phase.lock().unwrap() = phase;
        let callback = self.playback_changed.lock().unwrap().clone();
        callback.expect("재생 상태 콜백")();
    }

    fn height(&self) -> i64 {
        self.target.lock().unwrap().height
    }
}

#[async_trait]
impl MultiLivePlayer for FakePlayer {
    fn engine(&self) -> Option<SharedHlsEngine> {
        self.engine
            .lock()
            .unwrap()
            .clone()
            .map(|e| e as SharedHlsEngine)
    }
    fn detach_engine(&self) -> Option<SharedHlsEngine> {
        self.engine
            .lock()
            .unwrap()
            .take()
            .map(|e| e as SharedHlsEngine)
    }
    fn is_muted(&self) -> bool {
        self.muted.load(Ordering::SeqCst)
    }
    fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::SeqCst);
    }
    fn stream_phase(&self) -> StreamPhase {
        self.phase.lock().unwrap().clone()
    }
    fn presented_frame_tick(&self) -> u64 {
        0
    }
    fn error_message(&self) -> Option<String> {
        self.error.lock().unwrap().clone()
    }
    fn set_precision_sync_active(&self, active: bool) {
        self.precision.store(active, Ordering::SeqCst);
    }
    fn rewind_recording_desired(&self) -> bool {
        self.rewind.load(Ordering::SeqCst)
    }
    fn set_rewind_recording_desired(&self, desired: bool) {
        self.rewind.store(desired, Ordering::SeqCst);
    }
    fn multi_live_quality_target(&self) -> HlsJsForcedQualityTarget {
        *self.target.lock().unwrap()
    }
    fn set_multi_live_quality_target(&self, target: HlsJsForcedQualityTarget) -> bool {
        let mut t = self.target.lock().unwrap();
        if *t == target {
            return false;
        }
        *t = target;
        if let Some(e) = self.engine.lock().unwrap().as_ref() {
            e.st().forced = Some(target);
        }
        true
    }
    fn apply_picture_enhancement(&self, _auto: bool, _upscale: bool) {}
    fn recover_from_background(&self) {}
    fn promote_for_in_app_selection(&self) {}
    fn sync_network_activity(&self) {}
    fn resume_watch_heartbeat_for_menu_return(&self) {}
    fn suspend_watch_heartbeat_for_menu_leave(&self) {}
    fn restore_surface_after_occlusion(&self) {}
    fn set_gpu_render_tier_hidden(&self, _keep_alive: bool) {}
    fn set_max_rate_override(&self, rate: Option<f64>) {
        *self.rate_override.lock().unwrap() = rate;
    }
    fn set_latency_margin(&self, seconds: f64) {
        *self.latency_margin.lock().unwrap() = seconds;
    }
    fn configure_time_machine_access(&self, _a: bool, _b: bool) {}
    fn is_time_machine_available(&self) -> bool {
        false
    }
    fn apply_started_settings(&self, _settings: &PlayerSettings) {}
    fn set_on_playback_state_changed(&self, callback: Option<Arc<dyn Fn() + Send + Sync>>) {
        *self.playback_changed.lock().unwrap() = callback;
    }
    fn set_stream_ended_probe(&self, _probe: Option<StreamEndedProbe>) {}
    async fn start_stream(&self, request: MultiLiveStreamRequest) {
        self.starts.lock().unwrap().push(request);
        let fail = {
            let left = self.fail_starts.load(Ordering::SeqCst);
            if left > 0 {
                self.fail_starts.store(left - 1, Ordering::SeqCst);
            }
            left > 0
        };
        if fail {
            let msg = "스트림 시작 실패: manifest timeout".to_string();
            *self.error.lock().unwrap() = Some(msg.clone());
            *self.phase.lock().unwrap() = StreamPhase::Error(msg);
        } else {
            *self.error.lock().unwrap() = None;
            *self.phase.lock().unwrap() = StreamPhase::Playing;
        }
    }
    async fn stop_stream(&self) {
        self.stops.fetch_add(1, Ordering::SeqCst);
        *self.phase.lock().unwrap() = StreamPhase::Idle;
    }
    async fn toggle_play_pause(&self) {}
}

#[derive(Default)]
struct FakeChat {
    disconnects: AtomicUsize,
}

#[async_trait]
impl MultiLiveChat for FakeChat {
    fn connection_state(&self) -> ChatConnectionKind {
        ChatConnectionKind::Other
    }
    fn has_last_connection_config(&self) -> bool {
        false
    }
    fn set_background_mode(&self, _background: bool) {}
    fn set_user(&self, _uid: Option<String>, _nickname: Option<String>) {}
    fn set_live_metadata(&self, _v: Option<i64>, _a: Option<i64>, _o: Option<DateTime<Utc>>) {}
    fn restore_owner_presentation(&self, _background: bool) {}
    async fn disconnect(&self) {
        self.disconnects.fetch_add(1, Ordering::SeqCst);
    }
    async fn reconnect(&self) {}
}

#[derive(Default)]
struct FakePool {
    acquired: AtomicUsize,
    released: AtomicUsize,
    discarded: AtomicUsize,
    drained: AtomicUsize,
    max: AtomicUsize,
    /// 다음 엔진 받기 한 번을 `acquire_release` 까지 붙잡는다 — 추가하는 도중의 경합을 만든다.
    hold_acquire: AtomicBool,
    acquire_entered: tokio::sync::Notify,
    acquire_release: tokio::sync::Notify,
}

#[async_trait]
impl MultiLiveEnginePool for FakePool {
    async fn set_max_pool_size(&self, size: usize) {
        self.max.store(size, Ordering::SeqCst);
    }
    async fn acquire(&self) -> Option<SharedHlsEngine> {
        self.acquired.fetch_add(1, Ordering::SeqCst);
        if self.hold_acquire.swap(false, Ordering::SeqCst) {
            self.acquire_entered.notify_one();
            self.acquire_release.notified().await;
        }
        Some(Arc::new(FakeEngine::default()))
    }
    async fn release(&self, _engine: SharedHlsEngine) {
        self.released.fetch_add(1, Ordering::SeqCst);
    }
    async fn discard(&self, _engine: SharedHlsEngine) {
        self.discarded.fetch_add(1, Ordering::SeqCst);
    }
    async fn release_slot(&self) {}
    async fn total_active_count(&self) -> usize {
        0
    }
    async fn trim_idle(&self, _keep: usize) {}
    async fn drain(&self) {
        self.drained.fetch_add(1, Ordering::SeqCst);
    }
    async fn warmup(&self, _count: usize) {}
}

/// 풀이 준 엔진을 감싸지 않는 팩토리 — 매니저 경로의 플레이어는 엔진 없이 둔다.
struct FakeFactory;

impl MultiLiveSessionFactory for FakeFactory {
    fn make_player(&self, _engine: Option<SharedHlsEngine>) -> Arc<dyn MultiLivePlayer> {
        FakePlayer::new(None)
    }
    fn make_chat(&self) -> Arc<dyn MultiLiveChat> {
        Arc::new(FakeChat::default())
    }
}

#[derive(Default)]
struct FakeBackend {
    closed: Mutex<HashSet<String>>,
    hang: AtomicBool,
    status_closed: AtomicBool,
    plan_error: AtomicBool,
    /// live_detail 이 일시 오류(네트워크)를 낸다.
    detail_error: AtomicBool,
    /// 상태 조회가 주는 제목.
    status_title: Mutex<Option<String>>,
    detail_calls: AtomicUsize,
    poll_status_calls: AtomicUsize,
    /// 시청 기록을 흉내 낸다(기본은 저장소 없음 = `None`).
    watch_records: AtomicBool,
    /// 기록 시작이 행을 쓴 뒤 `watch_release` 까지 결과를 돌려주지 않는다(느린 저장소).
    hold_watch_start: AtomicBool,
    watch_start_entered: AtomicBool,
    watch_release: tokio::sync::Notify,
    watch_started: Mutex<Vec<DateTime<Utc>>>,
    watch_ended: Mutex<Vec<DateTime<Utc>>>,
}

fn live(channel_id: &str, status: LiveStatus) -> LiveInfo {
    let mut l = LiveInfo::new(1, format!("{channel_id} 방송"));
    l.status = status;
    l.concurrent_user_count = 1234;
    l.chat_channel_id = None;
    l.channel = Some(ChannelInfo::new(channel_id, format!("이름-{channel_id}")));
    l
}

#[async_trait]
impl MultiLiveSessionBackend for FakeBackend {
    async fn live_detail(&self, channel_id: &str) -> Result<LiveInfo, MultiLiveBackendError> {
        self.detail_calls.fetch_add(1, Ordering::SeqCst);
        if self.hang.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
        if self.detail_error.load(Ordering::SeqCst) {
            return Err(MultiLiveBackendError::Message("네트워크 오류".into()));
        }
        let status = if self.closed.lock().unwrap().contains(channel_id) {
            LiveStatus::Close
        } else {
            LiveStatus::Open
        };
        Ok(live(channel_id, status))
    }
    fn build_plan(&self, live: &LiveInfo, channel_id: &str) -> Result<LaunchPlan, LaunchPlanError> {
        if self.plan_error.load(Ordering::SeqCst) {
            return Err(LaunchPlanError::NoHlsUrl);
        }
        Ok(LaunchPlan {
            stream_url: format!("https://example.invalid/{channel_id}.m3u8"),
            is_audio_only: false,
            channel_name: live
                .channel
                .as_ref()
                .map(|c| c.channel_name.clone())
                .unwrap_or_default(),
            live_title: live.live_title.clone(),
            is_time_machine: false,
        })
    }
    async fn live_status(
        &self,
        _channel_id: &str,
    ) -> Result<LiveStatusSnapshot, MultiLiveBackendError> {
        Ok(LiveStatusSnapshot {
            is_closed: self.status_closed.load(Ordering::SeqCst),
            concurrent_user_count: 99,
            accumulate_count: 500,
            open_date: None,
            live_title: self.status_title.lock().unwrap().clone(),
        })
    }
    async fn live_status_for_poll(
        &self,
        channel_id: &str,
    ) -> Result<LiveStatusSnapshot, MultiLiveBackendError> {
        self.poll_status_calls.fetch_add(1, Ordering::SeqCst);
        self.live_status(channel_id).await
    }
    async fn connect_chat(
        &self,
        _chat: Arc<dyn MultiLiveChat>,
        _a: &str,
        _b: &str,
        _c: &str,
    ) -> Result<(), String> {
        Ok(())
    }
    async fn start_watch_record(
        &self,
        _record: &WatchRecordStart,
    ) -> Option<Result<DateTime<Utc>, String>> {
        if !self.watch_records.load(Ordering::SeqCst) {
            return None;
        }
        // 실제 저장소처럼 행은 먼저 쓰인다 — 기다리던 쪽이 취소돼도 쓰기는 끝난다(off_main 블로킹 작업).
        let at = Utc::now();
        self.watch_started.lock().unwrap().push(at);
        if self.hold_watch_start.load(Ordering::SeqCst) {
            self.watch_start_entered.store(true, Ordering::SeqCst);
            self.watch_release.notified().await;
        }
        Some(Ok(at))
    }
    async fn end_watch_record(
        &self,
        _channel_id: &str,
        started_at: DateTime<Utc>,
    ) -> Option<Result<bool, String>> {
        if !self.watch_records.load(Ordering::SeqCst) {
            return None;
        }
        self.watch_ended.lock().unwrap().push(started_at);
        Some(Ok(true))
    }
}

struct FakeSettings {
    ml: MultiLiveSettings,
}

impl MultiLiveSettingsSource for FakeSettings {
    fn multi_live(&self) -> MultiLiveSettings {
        self.ml.clone()
    }
    fn player(&self) -> PlayerSettings {
        PlayerSettings::default()
    }
}

struct Toasts(Mutex<Vec<String>>);

impl cview_app_core::viewmodels::chat::deps::ToastPresenter for Toasts {
    fn show(&self, message: String, _t: Option<String>, _u: Option<Box<dyn FnOnce() + Send>>) {
        self.0.lock().unwrap().push(message);
    }
}

fn manager_with(pool: Arc<FakePool>, prefs: Arc<MemoryLayoutPrefsStore>) -> MultiLiveManager {
    let mut deps = MultiLiveDeps::new(pool, Arc::new(FakeFactory));
    deps.layout_prefs = prefs;
    MultiLiveManager::new(deps)
}

fn manager() -> MultiLiveManager {
    let m = manager_with(
        Arc::new(FakePool::default()),
        Arc::new(MemoryLayoutPrefsStore::default()),
    );
    m.lock().is_terminating = true;
    m
}

struct Pane {
    session: Arc<MultiLiveSession>,
    player: Arc<FakePlayer>,
    engine: Arc<FakeEngine>,
}

fn pane(channel_id: &str) -> Pane {
    let engine = Arc::new(FakeEngine::default());
    let player = FakePlayer::new(Some(engine.clone()));
    let session = MultiLiveSession::new(channel_id, player.clone(), Arc::new(FakeChat::default()));
    Pane {
        session,
        player,
        engine,
    }
}

fn panes(n: usize, prefix: &str) -> Vec<Pane> {
    (0..n).map(|i| pane(&format!("{prefix}-{i}"))).collect()
}

fn heights(p: &[Pane]) -> Vec<i64> {
    p.iter().map(|x| x.player.height()).collect()
}

fn ids(p: &[Pane]) -> Vec<Uuid> {
    p.iter().map(|x| x.session.id()).collect()
}

fn focus_setup() -> (MultiLiveManager, Vec<Pane>) {
    let m = manager();
    let p = panes(4, "focus-test");
    for x in &p {
        x.session.set_muted(true);
    }
    {
        let mut st = m.lock();
        st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
        st.set_selected_session_id(Some(p[0].session.id()));
        st.set_grid_layout(true);
        st.set_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
        st.set_focus_main_session_id(Some(p[0].session.id()));
        st.report_stage_size((1600.0, 900.0));
        st.reconcile_focus_quality(None);
    }
    (m, p)
}

fn advice(id: Uuid, bitrate: f64, height: i64, emergency: bool, measured: bool) -> BandwidthAdvice {
    BandwidthAdvice {
        session_id: id,
        max_allowed_bitrate: bitrate,
        capped_max_height: height,
        emergency_downgrade: emergency,
        buffer_phase: if emergency {
            BufferHysteresisPhase::Buffering
        } else {
            BufferHysteresisPhase::Playing
        },
        has_bandwidth_estimate: measured,
    }
}

// MARK: - 포커스 화질 (MultiLiveFocusQualityTests)

#[test]
fn focus_roles_control_decoder_target() {
    let (_m, p) = focus_setup();
    assert_eq!(heights(&p), vec![1080, 360, 360, 360]);
    assert!(
        p[1..]
            .iter()
            .all(|x| x.engine.st().forced.map(|f| f.height) == Some(360))
    );
}

/// 메인을 고정한 채 서브를 크게 보면 그 패인도 1080p — 예전엔 무대를 다 채우고도 서브 칸의 360p 로 남았다.
#[test]
fn focus_zoomed_secondary_gets_main_quality_until_unzoom() {
    let (m, p) = focus_setup();
    let mut st = m.lock();
    st.select_session(p[2].session.id(), false);
    let pinned = heights(&p);
    assert!(
        pinned[0] == 1080 && pinned[2] < 1080,
        "메인 고정 {pinned:?}"
    );
    st.set_zoom_session(Some(p[2].session.id()));
    assert_eq!(heights(&p)[2], 1080);
    st.set_zoom_session(None);
    assert_eq!(heights(&p), pinned, "풀면 서브 화질로");
}

#[test]
fn focus_swap_restores_main_immediately() {
    let (m, p) = focus_setup();
    p[2].engine.set_max_bitrate(900);
    p[2].engine.set_max_resolution_height(360);
    m.lock().set_focus_main_session_id(Some(p[2].session.id()));
    assert_eq!(heights(&p), vec![360, 360, 1080, 360]);
    assert_eq!(
        p[2].engine.st().forced,
        Some(HlsJsForcedQualityTarget::MULTI_LIVE_1080P_8MBPS)
    );
    assert_eq!(p[2].engine.max_adaptive_bitrate(), 0);
    assert_eq!(p[2].engine.max_adaptive_height(), 0);
    assert!(
        p.iter().all(|x| x.player.is_muted()),
        "화질 전환이 오디오를 바꾸면 안 된다"
    );
}

#[test]
fn main_and_pip_are_protected_from_emergency_downgrade() {
    let (m, p) = focus_setup();
    {
        let mut st = m.lock();
        st.set_selected_session_id(Some(p[1].session.id()));
        st.set_pip_session_id(Some(p[3].session.id()));
        let advices: Vec<_> = [0, 3]
            .iter()
            .map(|i| advice(p[*i].session.id(), 900_000.0, 360, true, true))
            .collect();
        st.apply_bandwidth_advices(&advices);
    }
    assert_eq!(heights(&p), vec![1080, 360, 360, 1080]);
    assert_eq!(p[0].engine.max_adaptive_height(), 0);
    assert_eq!(p[3].engine.max_adaptive_bitrate(), 0);
}

#[test]
fn removal_and_missing_main_fall_back_to_first() {
    let (m, p) = focus_setup();
    let mut st = m.lock();
    let rest: Vec<_> = p[1..].iter().map(|x| x.session.clone()).collect();
    st.set_sessions(rest);
    assert_eq!(st.quality_main_session_id(), Some(p[1].session.id()));
    assert_eq!(p[1].player.height(), 1080);
    st.set_focus_main_session_id(Some(Uuid::new_v4()));
    assert_eq!(st.quality_main_session_id(), Some(p[1].session.id()));
}

// 포커스 메인이 아직 없으면 화면은 선택한 패인을 크게 그린다 — 1080p 도 그 패인이 받아야 한다.
#[test]
fn unset_focus_main_follows_selection_for_quality() {
    let (m, p) = focus_setup();
    let mut st = m.lock();
    st.set_focus_main_session_id(None);
    st.set_selected_session_id(Some(p[2].session.id()));
    assert_eq!(st.quality_main_session_id(), Some(p[2].session.id()));
    assert_eq!(heights(&p), vec![360, 360, 1080, 360]);
}

#[test]
fn layout_exit_and_single_session_restore_full_quality() {
    let (m, p) = focus_setup();
    let mut st = m.lock();
    st.set_selected_session_id(Some(p[2].session.id()));
    st.set_grid_layout_mode(MultiLiveGridLayoutMode::Preset);
    assert_eq!(p[2].player.height(), 1080);
    assert!(p[0].player.height() <= 720);
    st.set_grid_layout(false);
    assert_eq!(p[1].player.height(), 360);
    st.set_sessions(vec![p[1].session.clone()]);
    assert_eq!(p[1].player.height(), 1080);
}

#[test]
fn repeated_focus_switch_uses_latest_role() {
    let (m, p) = focus_setup();
    for i in [1, 3, 0, 2, 1, 2] {
        m.lock().set_focus_main_session_id(Some(p[i].session.id()));
    }
    assert_eq!(heights(&p), vec![360, 360, 1080, 360]);
    let forced: Vec<_> = p
        .iter()
        .map(|x| x.engine.st().forced.map(|f| f.height))
        .collect();
    assert_eq!(forced, vec![Some(360), Some(360), Some(1080), Some(360)]);
}

#[test]
fn audible_peer_keeps_480_floor() {
    let (m, p) = focus_setup();
    m.lock().route_audio(p[2].session.id());
    assert_eq!(p[2].player.height(), 480);
    m.lock().route_audio(p[0].session.id());
    assert_eq!(p[2].player.height(), 360);
    assert_eq!(p[0].player.height(), 1080);
}

/// 광고·단독 시청으로 소리를 꺼 둔 동안 패인을 골라도(소리 경로가 바뀌어도) 켜지지 않고, 풀면 한 패인이 다시 소리를 낸다.
#[test]
fn suspended_audio_stays_muted_until_resumed() {
    let (m, p) = focus_setup();
    let mut st = m.lock();
    st.route_audio(p[0].session.id());
    st.set_audio_suspended(true);
    assert!(p.iter().all(|x| x.session.is_muted()));
    st.route_audio(p[2].session.id());
    st.toggle_multi_audio_mode();
    st.toggle_multi_audio_mode();
    assert!(
        p.iter().all(|x| x.session.is_muted()),
        "소리를 꺼 둔 동안 패인을 고르자 소리가 켜졌다"
    );
    st.set_audio_suspended(false);
    assert_eq!(
        p.iter().filter(|x| !x.session.is_muted()).count(),
        1,
        "소리를 되살리면 한 패인만 소리를 낸다"
    );
}

#[test]
fn thermal_serious_caps_secondaries_only() {
    let (m, p) = focus_setup();
    let mut st = m.lock();
    st.route_audio(p[2].session.id());
    assert_eq!(p[2].player.height(), 480);
    st.set_thermal_secondary_quality_cap(true);
    assert_eq!(heights(&p), vec![1080, 360, 360, 360]);
    st.set_pip_session_id(Some(p[3].session.id()));
    assert_eq!(p[3].player.height(), 1080);
    st.set_thermal_secondary_quality_cap(false);
    assert_eq!(p[0].player.height(), 1080);
    assert_eq!(p[2].player.height(), 480);
    assert_eq!(p[3].player.height(), 1080);
}

#[test]
fn mute_before_append_avoids_audible_floor() {
    let (m, p) = focus_setup();
    let mut st = m.lock();
    st.set_sessions(p[..3].iter().map(|x| x.session.clone()).collect());
    let unmuted = pane("focus-unmuted");
    st.push_session(unmuted.session.clone());
    assert_eq!(unmuted.player.height(), 480);
    st.set_sessions(p[..3].iter().map(|x| x.session.clone()).collect());
    let muted = pane("focus-muted");
    muted.session.set_muted(true);
    muted.session.set_background_mode(true);
    st.push_session(muted.session.clone());
    assert_eq!(muted.player.height(), 360);
}

#[test]
fn focus_quality_policy_geometry_and_hysteresis() {
    let h = focus_quality::secondary_pane_size((1920.0, 1080.0), 4, true, true, 0.7);
    let v = focus_quality::secondary_pane_size((1920.0, 1080.0), 4, true, false, 0.7);
    assert!((h.0 - 576.0).abs() < 0.01 && h.1 == 360.0);
    assert!(v.0 == 640.0 && (v.1 - 324.0).abs() < 0.01);
    let target = |hgt: f64, prev: i64| {
        focus_quality::secondary_target(Some((hgt * 16.0 / 9.0, hgt)), prev, false, false).height
    };
    assert_eq!(target(365.0, 360), 360);
    assert_eq!(target(420.0, 360), 480);
    assert_eq!(target(350.0, 480), 480);
    assert_eq!(target(300.0, 480), 360);
    assert_eq!(target(1200.0, 720), 720);
    // 두 계단 내려갈 때도 바로 아래 계단만 건너뛰지 않는다 — 작은 패인이 720p 에 남지 않는다.
    assert_eq!(target(420.0, 720), 720);
    assert_eq!(target(400.0, 720), 480);
    assert_eq!(target(340.0, 720), 360);
    let unknown = focus_quality::secondary_target(None, 1080, false, false);
    assert_eq!((unknown.height, unknown.target_bitrate_kbps), (360, 1_000));
    let grid = focus_quality::secondary_pane_size((1800.0, 1000.0), 6, false, true, 0.7);
    assert_eq!(grid, (600.0, 500.0));
}

// MARK: - 타일 끌어 놓기 (MultiLiveTileDropTests)

#[test]
fn tile_drop_resolve_rules() {
    let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let order = [a, b, c];
    use tile_drop::Outcome::*;
    assert_eq!(
        tile_drop::resolve(&order, c, a, Some(a)),
        Some(Swap(2, 0, c))
    );
    assert_eq!(
        tile_drop::resolve(&order, a, b, Some(a)),
        Some(Swap(0, 1, b))
    );
    assert_eq!(
        tile_drop::resolve(&order, b, c, Some(a)),
        Some(Move {
            from: 1,
            to_offset: 3
        })
    );
    assert_eq!(
        tile_drop::resolve(&order, c, b, Some(a)),
        Some(Move {
            from: 2,
            to_offset: 1
        })
    );
    assert_eq!(
        tile_drop::resolve(&order, c, a, None),
        Some(Move {
            from: 2,
            to_offset: 0
        })
    );
    assert_eq!(tile_drop::resolve(&order, a, a, Some(a)), None);
    assert_eq!(tile_drop::resolve(&order, Uuid::new_v4(), a, Some(a)), None);
    let mut v = vec![1, 2, 3];
    tile_drop::apply_move(&mut v, 1, 3);
    assert_eq!(v, vec![1, 3, 2]);
    tile_drop::apply_move(&mut v, 2, 0);
    assert_eq!(v, vec![2, 1, 3]);
}

fn drop_setup(mode: MultiLiveGridLayoutMode) -> (MultiLiveManager, Vec<Pane>) {
    let m = manager();
    let p = vec![pane("drop-A"), pane("drop-B"), pane("drop-C")];
    {
        let mut st = m.lock();
        st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
        st.set_selected_session_id(Some(p[0].session.id()));
        st.set_grid_layout(true);
        st.set_grid_layout_mode(mode);
    }
    (m, p)
}

/// 메인을 지정하지 않은 포커스(기억한 배치로 다시 연 뒤)는 화면처럼 선택한 패인을 메인으로 본다 — 그 칸에 놓으면 메인이 된다.
#[test]
fn drop_onto_selected_pane_promotes_when_focus_main_is_unset() {
    let (m, s) = drop_setup(MultiLiveGridLayoutMode::Focus);
    let mut st = m.lock();
    st.set_focus_main_session_id(None);
    st.set_selected_session_id(Some(s[1].session.id()));
    let mut double_tap = None;
    assert!(st.drop_tile(s[2].session.id(), s[1].session.id(), &mut double_tap));
    assert_eq!(st.focus_main_session_id(), Some(s[2].session.id()));
}

#[test]
fn drop_onto_focus_main_promotes() {
    let (m, s) = drop_setup(MultiLiveGridLayoutMode::Focus);
    let mut st = m.lock();
    st.set_focus_main_session_id(Some(s[0].session.id()));
    let mut double_tap = None;
    assert!(st.drop_tile(s[2].session.id(), s[0].session.id(), &mut double_tap));
    assert_eq!(st.focus_main_session_id(), Some(s[2].session.id()));
    let order: Vec<_> = st.sessions().iter().map(|x| x.id()).collect();
    assert_eq!(
        order,
        vec![s[2].session.id(), s[1].session.id(), s[0].session.id()]
    );
    assert_eq!(double_tap, None);
    // 메인이 된 패인으로 선택(채팅·소리)도 옮겨 간다.
    assert_eq!(st.selected_session_id(), Some(s[2].session.id()));
}

/// [46차] 포커스 배치에서 패인을 눌러 메인으로 — 옛 메인과 자리만 맞바꾸고 다른 서브는 제자리다.
#[test]
fn pane_select_in_focus_swaps_with_old_main() {
    let m = manager();
    let p = [pane("sw-A"), pane("sw-B"), pane("sw-C"), pane("sw-D")];
    let id = |i: usize| p[i].session.id();
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(id(0)));
    st.set_grid_layout(true);
    st.set_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
    st.set_focus_main_session_id(Some(id(0)));
    st.select_session_from_pane(id(2));
    let order: Vec<_> = st.sessions().iter().map(|x| x.id()).collect();
    assert_eq!(order, vec![id(2), id(1), id(0), id(3)]);
    assert_eq!(st.focus_main_session_id(), Some(id(2)));
    assert_eq!(st.selected_session_id(), Some(id(2)));
    // 메인을 다시 누르면 아무것도 바꾸지 않는다.
    st.select_session_from_pane(id(2));
    let again: Vec<_> = st.sessions().iter().map(|x| x.id()).collect();
    assert_eq!(again, order);
    // 포커스가 아니면(그리드) 순서는 그대로, 선택만.
    st.set_grid_layout_mode(MultiLiveGridLayoutMode::Preset);
    st.select_session_from_pane(id(3));
    let grid: Vec<_> = st.sessions().iter().map(|x| x.id()).collect();
    assert_eq!(grid, order);
    assert_eq!(st.selected_session_id(), Some(id(3)));
}

#[test]
fn focus_entry_uses_selected_pane_as_main() {
    let (m, s) = drop_setup(MultiLiveGridLayoutMode::Preset);
    let mut st = m.lock();
    st.set_selected_session_id(Some(s[1].session.id()));
    st.apply_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
    assert_eq!(st.focus_main_session_id(), Some(s[1].session.id()));
}

#[test]
fn drag_main_onto_secondary_and_empty_main_fallback() {
    let (m, s) = drop_setup(MultiLiveGridLayoutMode::Focus);
    let mut st = m.lock();
    st.set_focus_main_session_id(Some(s[0].session.id()));
    let mut dt = None;
    st.drop_tile(s[0].session.id(), s[1].session.id(), &mut dt);
    assert_eq!(st.focus_main_session_id(), Some(s[1].session.id()));
    assert_eq!(st.selected_session_id(), Some(s[1].session.id()));
    let order: Vec<_> = st.sessions().iter().map(|x| x.id()).collect();
    assert_eq!(
        order,
        vec![s[1].session.id(), s[0].session.id(), s[2].session.id()]
    );
    drop(st);

    let (m, s) = drop_setup(MultiLiveGridLayoutMode::Focus);
    let mut st = m.lock();
    st.set_focus_main_session_id(None);
    st.drop_tile(s[1].session.id(), s[0].session.id(), &mut dt);
    assert_eq!(st.focus_main_session_id(), Some(s[1].session.id()));
}

#[test]
fn double_tap_main_swaps_without_touching_focus_main() {
    let (m, s) = drop_setup(MultiLiveGridLayoutMode::Preset);
    let mut st = m.lock();
    let mut dt = Some(s[1].session.id());
    assert!(st.drop_tile(s[2].session.id(), s[1].session.id(), &mut dt));
    assert_eq!(dt, Some(s[2].session.id()));
    assert_eq!(st.focus_main_session_id(), None);
    let mut none = None;
    assert!(st.drop_tile(s[2].session.id(), s[0].session.id(), &mut none));
    let order: Vec<_> = st.sessions().iter().map(|x| x.id()).collect();
    assert_eq!(
        order,
        vec![s[2].session.id(), s[0].session.id(), s[1].session.id()]
    );
}

#[test]
fn layout_mode_transition_and_apply() {
    use MultiLiveGridLayoutMode::*;
    use layout_mode_transition::{Outcome, resolve};
    assert_eq!(resolve(Preset, Preset, false), Outcome::Noop);
    assert_eq!(resolve(Focus, Focus, true), Outcome::Enter(Focus));
    assert_eq!(resolve(Preset, Custom, false), Outcome::Enter(Custom));
    let (m, s) = drop_setup(Preset);
    let mut st = m.lock();
    st.set_layout_ratios(MultiLiveLayoutRatios {
        horizontal_ratio: 0.3,
        vertical_ratio: 0.3,
        bottom_row_ratio: 0.3,
        focus_ratio: 0.6,
    });
    st.apply_grid_layout_mode(Custom);
    assert_eq!(
        st.layout_ratios(),
        MultiLiveLayoutRatios::with_focus_ratio(0.6)
    );
    st.apply_grid_layout_mode(Focus);
    assert_eq!(st.focus_main_session_id(), Some(s[0].session.id()));
    assert_eq!(st.grid_layout_mode(), Focus);
}

// MARK: - 오디오 라우팅 (MultiLiveAudioRoutingTests)

fn audio_setup() -> (MultiLiveManager, Vec<Pane>) {
    let m = manager();
    let p = vec![pane("a"), pane("b"), pane("c")];
    {
        let mut st = m.lock();
        st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
        st.set_selected_session_id(Some(p[0].session.id()));
        st.route_audio(p[0].session.id());
    }
    (m, p)
}

fn audible(p: &[Pane]) -> Vec<bool> {
    p.iter().map(|x| !x.player.is_muted()).collect()
}

#[test]
fn selection_reconciles_all_audio() {
    let (m, p) = audio_setup();
    let mut st = m.lock();
    st.route_audio(p[2].session.id());
    st.select_session(p[1].session.id(), false);
    assert_eq!(st.audio_session_id(), Some(p[1].session.id()));
    assert_eq!(audible(&p), vec![false, true, false]);
    let enabled: Vec<_> = p.iter().map(|x| st.is_audio_enabled(&x.session)).collect();
    assert_eq!(enabled, vec![false, true, false]);
}

#[test]
fn rerouting_current_audio_and_audible_vs_enabled() {
    let (m, p) = audio_setup();
    let mut st = m.lock();
    p[0].session.set_muted(true);
    assert!(st.is_audio_enabled(&p[0].session));
    assert!(!st.is_audible(&p[0].session));
    assert!(!st.is_audio_enabled(&p[1].session));
    st.route_audio(p[0].session.id());
    assert!(!p[0].player.is_muted());
}

#[test]
fn multi_audio_selection_preserves_enabled_set() {
    let (m, p) = audio_setup();
    let mut st = m.lock();
    st.toggle_multi_audio_mode();
    st.toggle_session_audio(p[2].session.id());
    st.select_session(p[1].session.id(), false);
    assert_eq!(audible(&p), vec![true, false, true]);
}

#[test]
fn restoring_suspended_audio_keeps_multi_audio_panes() {
    // 여러 소리로 세 패인을 켠 채 단독 시청·광고가 소리를 껐다가 되살린다 — 세 패인 모두 다시 들린다.
    let (m, p) = audio_setup();
    let mut st = m.lock();
    st.toggle_multi_audio_mode();
    st.toggle_session_audio(p[1].session.id());
    st.toggle_session_audio(p[2].session.id());
    assert_eq!(audible(&p), vec![true, true, true]);
    for x in &p {
        x.session.set_muted(true);
    }
    st.restore_audio();
    assert_eq!(audible(&p), vec![true, true, true]);
    // 단일 소리면 예전처럼 소리 패인 하나만.
    st.toggle_multi_audio_mode();
    for x in &p {
        x.session.set_muted(true);
    }
    st.restore_audio();
    assert_eq!(audible(&p).iter().filter(|a| **a).count(), 1);
}

#[test]
fn leaving_multi_audio_follows_the_selected_pane() {
    let (m, p) = audio_setup();
    let mut st = m.lock();
    st.route_audio(p[0].session.id());
    st.toggle_multi_audio_mode();
    st.select_session(p[1].session.id(), false);
    st.toggle_multi_audio_mode();
    assert_eq!(st.audio_session_id(), Some(p[1].session.id()));
    assert_eq!(audible(&p), vec![false, true, false]);
}

#[tokio::test]
async fn closing_the_only_audible_pane_in_multi_audio_hands_audio_over() {
    let (m, p) = audio_setup();
    m.lock().toggle_multi_audio_mode();
    let only = m
        .read()
        .audio_enabled_session_ids()
        .iter()
        .next()
        .copied()
        .unwrap();
    m.remove_session(only).await;
    let st = m.read();
    let left: Vec<bool> = p
        .iter()
        .filter(|x| x.session.id() != only)
        .map(|x| st.is_audible(&x.session))
        .collect();
    assert_eq!(left.iter().filter(|a| **a).count(), 1, "{left:?}");
}

#[test]
fn toggle_semantics_single_and_multi() {
    let (m, p) = audio_setup();
    let mut st = m.lock();
    st.toggle_session_audio(p[0].session.id());
    assert!(p[0].player.is_muted());
    assert_eq!(st.audio_session_id(), Some(p[0].session.id()));
    st.toggle_session_audio(p[0].session.id());
    assert!(st.is_audible(&p[0].session));
    st.toggle_session_audio(p[1].session.id());
    assert_eq!(st.audio_session_id(), Some(p[1].session.id()));
    assert_eq!(audible(&p), vec![false, true, false]);
    drop(st);

    let (m, p) = audio_setup();
    let mut st = m.lock();
    st.toggle_multi_audio_mode();
    st.toggle_session_audio(p[2].session.id());
    assert!(st.is_audible(&p[2].session));
    p[2].session.set_muted(true);
    assert!(st.is_audio_enabled(&p[2].session) && !st.is_audible(&p[2].session));
    st.toggle_session_audio(p[2].session.id());
    assert!(st.is_audible(&p[2].session));
    st.toggle_session_audio(p[2].session.id());
    assert!(!st.is_audio_enabled(&p[2].session));
    assert!(st.is_audible(&p[0].session));
}

#[tokio::test]
async fn removing_selection_keeps_independent_audio_and_manual_mute() {
    let (m, p) = audio_setup();
    m.lock().route_audio(p[2].session.id());
    m.remove_session(p[0].session.id()).await;
    {
        let st = m.read();
        assert_eq!(st.audio_session_id(), Some(p[2].session.id()));
        assert_eq!(st.selected_session_id(), Some(p[1].session.id()));
    }
    assert!(p[1].player.is_muted());
    assert!(!p[2].player.is_muted());

    let (m, p) = audio_setup();
    p[0].session.set_muted(true);
    m.remove_session(p[2].session.id()).await;
    assert!(p[0].player.is_muted());
    assert!(p[1].player.is_muted());
}

// MARK: - 디코드 정지 소유권 (MultiLiveDecodeSuspensionOwnershipTests)

fn decode_setup() -> (MultiLiveManager, Vec<Pane>) {
    let m = manager();
    let p = panes(4, "test");
    {
        let mut st = m.lock();
        st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
        st.set_selected_session_id(Some(p[0].session.id()));
        st.reconcile_decode_budget();
    }
    (m, p)
}

fn suspended(p: &[Pane]) -> Vec<bool> {
    p.iter().map(|x| x.engine.is_loading_suspended()).collect()
}

#[test]
fn occluded_panes_stay_suspended_across_budget_refreshes() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    st.suspend_non_selected_decode(DecodeSuspensionReason::WindowOcclusion);
    for _ in 0..10 {
        st.reconcile_decode_budget();
    }
    assert_eq!(suspended(&p), vec![false, true, true, true]);
    assert_eq!(
        st.pane_suspension().get(&p[1].session.id()).copied(),
        Some(policy::PaneSuspensionCause::Occlusion)
    );
    st.restore_decode_from_budget(DecodeSuspensionReason::WindowOcclusion);
    assert_eq!(suspended(&p), vec![false; 4]);
    assert!(st.pane_suspension().is_empty());
}

/// 닫은 패인·전체 해제 — 정지 원인 표(상태 스냅샷의 패인 안내)에서 빠진다. 예전엔 닫은 패인의 원인이 남아 계속 커졌다.
#[tokio::test]
async fn closed_panes_leave_the_suspension_map() {
    let (m, p) = decode_setup();
    m.lock()
        .suspend_non_selected_decode(DecodeSuspensionReason::ThermalPressure);
    assert_eq!(
        m.read().pane_suspension().get(&p[1].session.id()).copied(),
        Some(policy::PaneSuspensionCause::Thermal)
    );
    m.remove_session(p[1].session.id()).await;
    {
        let st = m.read();
        assert!(!st.pane_suspension().contains_key(&p[1].session.id()));
        assert!(st.pane_suspension().contains_key(&p[2].session.id()));
    }
    m.stop_all().await;
    assert!(
        m.read().pane_suspension().is_empty(),
        "전체 해제 뒤에도 남았다"
    );
}

#[test]
fn thermal_and_occlusion_reasons_are_independent() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    st.suspend_non_selected_decode(DecodeSuspensionReason::WindowOcclusion);
    st.suspend_non_selected_decode(DecodeSuspensionReason::ThermalPressure);
    st.restore_decode_from_budget(DecodeSuspensionReason::ThermalPressure);
    assert!(suspended(&p)[1..].iter().all(|s| *s));
    st.restore_decode_from_budget(DecodeSuspensionReason::WindowOcclusion);
    assert_eq!(suspended(&p), vec![false; 4]);

    st.suspend_non_selected_decode(DecodeSuspensionReason::ThermalPressure);
    st.suspend_non_selected_decode(DecodeSuspensionReason::WindowOcclusion);
    st.restore_decode_from_budget(DecodeSuspensionReason::WindowOcclusion);
    assert!(suspended(&p)[1..].iter().all(|s| *s));
    assert_eq!(
        st.pane_suspension().get(&p[1].session.id()).copied(),
        Some(policy::PaneSuspensionCause::Thermal)
    );
    st.restore_decode_from_budget(DecodeSuspensionReason::ThermalPressure);
    assert_eq!(suspended(&p), vec![false; 4]);
}

#[test]
fn selection_and_pip_remain_protected() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    st.suspend_non_selected_decode(DecodeSuspensionReason::WindowOcclusion);
    st.set_selected_session_id(Some(p[1].session.id()));
    st.set_pip_session_id(Some(p[2].session.id()));
    st.reconcile_decode_budget();
    assert_eq!(suspended(&p), vec![true, false, false, true]);
}

#[test]
fn repeated_round_trips_restore_every_pane() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    for _ in 0..20 {
        st.suspend_non_selected_decode(DecodeSuspensionReason::WindowOcclusion);
        st.reconcile_decode_budget();
        assert!(suspended(&p)[1..].iter().all(|s| *s));
        st.restore_decode_from_budget(DecodeSuspensionReason::WindowOcclusion);
        st.restore_decode_from_budget(DecodeSuspensionReason::WindowOcclusion);
        assert_eq!(suspended(&p), vec![false; 4]);
    }
}

#[test]
fn window_occlusion_keeps_heard_pane_and_is_idempotent() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    // 소리를 선택 밖 패인으로 옮겨 둔 채 창을 가린다 — 그 패인은 들리므로 계속 디코드한다.
    st.route_audio(p[2].session.id());
    st.set_window_occluded(true);
    assert!(st.is_window_occluded());
    assert_eq!(suspended(&p), vec![false, true, false, true]);
    // 같은 값이 거듭 와도 그대로, 예산 새로 고침에도 유지된다.
    st.set_window_occluded(true);
    st.reconcile_decode_budget();
    assert_eq!(suspended(&p), vec![false, true, false, true]);
    assert_eq!(
        st.pane_suspension().get(&p[1].session.id()).copied(),
        Some(policy::PaneSuspensionCause::Occlusion)
    );
    st.set_window_occluded(false);
    assert!(!st.is_window_occluded());
    assert_eq!(suspended(&p), vec![false; 4]);
    assert!(st.pane_suspension().is_empty());
    st.set_window_occluded(false);
    assert_eq!(suspended(&p), vec![false; 4]);
}

/// 다시보기·광고로 소리를 끈 사이 창이 가려졌다 — 소리를 되살리면 함께 듣던 보조 패인의 받기도 돌아온다.
#[test]
fn restoring_audio_while_occluded_resumes_the_heard_panes() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    st.toggle_multi_audio_mode();
    st.toggle_session_audio(p[2].session.id());
    st.set_audio_suspended(true);
    st.set_window_occluded(true);
    assert_eq!(
        suspended(&p),
        vec![false, true, true, true],
        "꺼 둔 동안엔 들리는 보조 패인이 없다"
    );
    st.set_audio_suspended(false);
    assert_eq!(suspended(&p), vec![false, true, false, true]);
    assert!(!p[2].session.is_muted());
}

#[test]
fn thermal_suspension_still_stops_heard_non_selected_pane() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    st.route_audio(p[2].session.id());
    st.set_window_occluded(true);
    st.suspend_non_selected_decode(DecodeSuspensionReason::ThermalPressure);
    assert_eq!(suspended(&p), vec![false, true, true, true]);
    st.restore_decode_from_budget(DecodeSuspensionReason::ThermalPressure);
    assert_eq!(suspended(&p), vec![false, true, false, true]);
    st.set_window_occluded(false);
    assert_eq!(suspended(&p), vec![false; 4]);
}

#[tokio::test(start_paused = true)]
async fn memory_pressure_limits_budget_then_recovers() {
    let (m, p) = decode_setup();
    m.lock().handle_memory_pressure(true);
    assert_eq!(suspended(&p), vec![false, true, true, true]);
    assert_eq!(
        m.read().pane_suspension().get(&p[3].session.id()).copied(),
        Some(policy::PaneSuspensionCause::MemoryPressure)
    );
    tokio::time::sleep(Duration::from_secs(21)).await;
    assert_eq!(m.read().memory_pressure_override(), None);
    assert_eq!(suspended(&p), vec![false; 4]);
}

#[test]
fn watch_stage_limits_decode_to_keep_alive_set() {
    let m = manager();
    let p = panes(5, "watch");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    for x in &p {
        st.select_session(x.session.id(), false);
    }
    st.select_session(p[0].session.id(), false);
    st.set_stage_session(Some(p[0].session.id()));
    // 단독 시청 중 상시 백그라운드 웜 디코드(WATCH_KEEP_ALIVE_WARM_COUNT=0)는 두지 않는다
    // (전환 직후 핸드오프 previous_stage_session_id · PiP · 소리 켜진 세션만 유지).
    let keep = st.watch_keep_alive_session_ids();
    assert!(keep.is_empty());
    assert_eq!(st.watch_warm_candidate_id(), Some(p[4].session.id()));
    assert!(!st.watch_mode_allows_decode(p[1].session.id()));
    assert!(!st.watch_mode_allows_decode(p[3].session.id()));
    assert!(st.watch_mode_allows_decode(p[0].session.id()));
    // 스테이지 밖 패인은 화면에서 내린다.
    assert_eq!(p[1].engine.st().surface_visible, Some(false));
    assert_eq!(p[0].engine.st().surface_visible, Some(true));
    st.set_grid_layout(true);
    assert_eq!(st.stage_session_id(), None);
    assert!(st.watch_mode_allows_decode(p[1].session.id()));
}

// MARK: - 네트워크 예산·긴급 강등

fn network_setup(force_pinned: bool) -> (MultiLiveManager, Pane) {
    let m = manager();
    let main = pane("network-main");
    let peer = pane("network-peer");
    {
        let mut st = m.lock();
        st.set_sessions(vec![main.session.clone(), peer.session.clone()]);
        st.set_selected_session_id(Some(main.session.id()));
    }
    peer.engine.st().forced = if force_pinned {
        Some(HlsJsForcedQualityTarget::MULTI_LIVE_1080P_8MBPS)
    } else {
        None
    };
    (m, peer)
}

#[test]
fn unknown_capacity_releases_network_cap_and_resets_smoothing() {
    let (m, peer) = network_setup(false);
    let id = peer.session.id();
    let mut st = m.lock();
    st.apply_bandwidth_advices(&[advice(id, 2_000_000.0, 480, false, true)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 2_000);
    st.apply_bandwidth_advices(&[advice(id, 0.0, 480, false, false)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 0);
    assert_eq!(st.last_applied_hls_kbps(id), None);
    assert_eq!(peer.engine.max_adaptive_height(), 480);
    st.apply_bandwidth_advices(&[advice(id, 6_000_000.0, 480, false, true)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 6_000);
}

#[test]
fn measured_exhaustion_requests_lowest_level() {
    let (m, peer) = network_setup(false);
    let id = peer.session.id();
    let mut st = m.lock();
    st.apply_bandwidth_advices(&[advice(id, 6_000_000.0, 480, false, true)]);
    st.apply_bandwidth_advices(&[advice(id, 0.0, 480, false, true)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 1);
    assert_eq!(st.last_applied_hls_kbps(id), Some(1.0));
    st.apply_bandwidth_advices(&[advice(id, 0.0, 480, false, false)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 0);
}

#[test]
fn smoothing_ignores_small_changes() {
    let (m, peer) = network_setup(false);
    let id = peer.session.id();
    let mut st = m.lock();
    st.apply_bandwidth_advices(&[advice(id, 4_000_000.0, 0, false, true)]);
    st.apply_bandwidth_advices(&[advice(id, 4_200_000.0, 0, false, true)]);
    assert_eq!(
        peer.engine.max_adaptive_bitrate(),
        4_000,
        "12% 미만 변화는 무시"
    );
    st.apply_bandwidth_advices(&[advice(id, 2_000_000.0, 0, false, true)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 3_200);
    assert_eq!(
        policy::smoothed_bitrate_cap_kbps(500_000.0, true, Some(4_000.0)),
        Some(500.0)
    );
}

#[test]
fn emergency_downgrade_reaches_pinned_pane_and_releases_after() {
    let (m, peer) = network_setup(true);
    let id = peer.session.id();
    assert!(peer.engine.forced_height_active());
    let mut st = m.lock();
    st.apply_bandwidth_advices(&[advice(id, 3_000_000.0, 720, true, true)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 3_000);
    assert_eq!(peer.engine.max_adaptive_height(), 720);
    st.apply_bandwidth_advices(&[advice(id, 6_000_000.0, 1080, false, true)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 0);
    assert_eq!(peer.engine.max_adaptive_height(), 0);
    drop(st);

    let (m, peer) = network_setup(true);
    m.lock()
        .apply_bandwidth_advices(&[advice(peer.session.id(), 3_000_000.0, 720, false, true)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 0, "평상시는 바이패스");
    let (m, peer) = network_setup(false);
    m.lock()
        .apply_bandwidth_advices(&[advice(peer.session.id(), 2_500_000.0, 480, false, true)]);
    assert_eq!(peer.engine.max_adaptive_bitrate(), 2_500);
    assert_eq!(peer.engine.max_adaptive_height(), 480);
}

#[test]
fn rate_budget_splits_twelve_percent() {
    let m = manager();
    let p = panes(3, "rate");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(p[1].session.id()));
    st.apply_rate_budget();
    let rates: Vec<f64> = p
        .iter()
        .map(|x| x.player.rate_override.lock().unwrap().unwrap())
        .collect();
    assert!((rates[1] - 1.072).abs() < 1e-9);
    assert!((rates[0] - 1.024).abs() < 1e-9 && (rates[2] - 1.024).abs() < 1e-9);
    st.set_sessions(vec![p[0].session.clone()]);
    st.apply_rate_budget();
    assert_eq!(*p[0].player.rate_override.lock().unwrap(), None);
    assert!(policy::rate_budget_plan(&[Uuid::new_v4()], None).is_none());
}

#[test]
fn many_panes_cap_secondary_at_360p() {
    use cview_app_core::viewmodels::multi_live::policy::focus_quality::cap_secondary_for_pane_count;
    let t480 = HlsJsForcedQualityTarget::new(480, 2_000);
    let t720 = HlsJsForcedQualityTarget::new(720, 4_000);
    assert_eq!(
        cap_secondary_for_pane_count(t480, 3, false),
        t480,
        "3개 이하는 그대로"
    );
    assert_eq!(cap_secondary_for_pane_count(t480, 4, false).height, 360);
    assert_eq!(
        cap_secondary_for_pane_count(t720, 6, false),
        HlsJsForcedQualityTarget::new(360, 1_000)
    );
    assert_eq!(
        cap_secondary_for_pane_count(t480, 6, true),
        t480,
        "소리 나는 보조는 480p 하한 유지"
    );
    let t360 = HlsJsForcedQualityTarget::new(360, 1_000);
    assert_eq!(cap_secondary_for_pane_count(t360, 5, false), t360);
}

#[test]
fn auto_picture_enhancement_only_on_main_pane() {
    let m = manager();
    let p = panes(3, "pic");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(p[1].session.id()));
    let ps = PlayerSettings {
        auto_picture_enhancement: true,
        video_upscaling: true,
        ..PlayerSettings::default()
    };
    let on: Vec<(bool, bool)> = p
        .iter()
        .map(|x| st.picture_enhancement(x.session.id(), &ps))
        .collect();
    assert_eq!(
        on,
        vec![(false, false), (true, true), (false, false)],
        "보조 패인은 자동 보정·업스케일 없이"
    );
}

#[test]
fn main_pane_gets_latency_margin_by_pane_count() {
    assert_eq!(policy::main_pane_latency_margin(1), 0.0);
    assert_eq!(policy::main_pane_latency_margin(3), 0.0);
    assert_eq!(policy::main_pane_latency_margin(4), 1.0);
    assert_eq!(policy::main_pane_latency_margin(5), 1.0);
    assert_eq!(policy::main_pane_latency_margin(6), 1.5);
    let m = manager();
    let p = panes(4, "margin");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(p[2].session.id()));
    st.apply_rate_budget();
    let margins: Vec<f64> = p
        .iter()
        .map(|x| *x.player.latency_margin.lock().unwrap())
        .collect();
    assert_eq!(
        margins,
        vec![0.0, 0.0, 1.0, 0.0],
        "선택(메인) 패인만 여유를 받는다"
    );
    // 패인이 셋으로 줄면 여유를 거둔다
    st.set_sessions(p[..3].iter().map(|x| x.session.clone()).collect());
    st.apply_rate_budget();
    assert_eq!(*p[2].player.latency_margin.lock().unwrap(), 0.0);
}

#[test]
fn pane_sizes_follow_roles() {
    let m = manager();
    let p = panes(3, "pane");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(p[0].session.id()));
    st.set_grid_layout(true);
    st.set_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
    st.set_focus_main_session_id(Some(p[0].session.id()));
    st.update_pane_sizes(1000, 600);
    assert_eq!(policy::grid_pane_size(1, 100, 50), (100, 50));
    assert_eq!(policy::grid_pane_size(2, 100, 50), (50, 50));
    assert_eq!(policy::grid_pane_size(4, 100, 50), (50, 25));
    assert_eq!(policy::grid_pane_size(6, 99, 50), (33, 25));
}

/// 균등 격자 칸은 화면(`multilive.css` ml-n1~4·ml-nmany·ml-nlots)과 같다 — 5~9개 3열·ceil(n/3)행, 10개 이상 4열.
/// 예전엔 5개 이상을 늘 3열 2행으로 봐 7~8개에서 칸 높이를 1.5배로 잡았다(보조 화질 계단·대역폭 상한이 한 단계 높음).
#[test]
fn grid_pane_sizes_match_the_screen_grid() {
    let (w, h) = (1800, 1200);
    assert_eq!(policy::grid_pane_size(5, w, h), (600, 600));
    assert_eq!(policy::grid_pane_size(6, w, h), (600, 600));
    assert_eq!(policy::grid_pane_size(7, w, h), (600, 400), "7개는 3행");
    assert_eq!(policy::grid_pane_size(8, w, h), (600, 400), "8개는 3행");
    assert_eq!(policy::grid_pane_size(9, w, h), (600, 400));
    assert_eq!(
        policy::grid_pane_size(10, w, h),
        (450, 400),
        "10개 이상은 4열"
    );
    assert_eq!(policy::grid_pane_size(13, w, h), (450, 300));
    // 3개(화면이 모양을 보내기 전 어림) — 영상 넓이가 큰 쪽. 넉넉히 높으면 첫 패인이 위에 전체 폭, 둘이 아래에 나란히.
    assert_eq!(policy::grid_pane_size_at(3, true, w, h), (1800, 696));
    assert_eq!(policy::grid_pane_size_at(3, false, w, h), (900, 504));
    // 옆으로 넓은 무대는 첫 패인 2/3 폭·전체 높이(ml-first, span 2), 나머지 1/3 폭·반 높이.
    assert_eq!(policy::grid_pane_size_at(3, true, 2400, 900), (1600, 900));
    assert_eq!(policy::grid_pane_size_at(3, false, 2400, 900), (800, 450));
    // 2개(같은 어림) — 가로로 긴 무대는 좌우, 세로로 긴 무대는 위아래.
    assert_eq!(policy::grid_pane_size(2, 1600, 900), (800, 900));
    assert_eq!(policy::grid_pane_size(2, 900, 1600), (900, 800));
    // 보조 화질 계단이 쓰는 크기(focus_quality)도 같은 칸이다.
    for n in 2..=12 {
        let (fw, fh) = focus_quality::secondary_pane_size((1800.0, 1200.0), n, false, true, 0.7);
        assert_eq!(
            (fw as i64, fh as i64),
            policy::grid_pane_size(n, w, h),
            "{n}개 — 화질 계단과 패인 크기 제출이 다른 칸을 본다"
        );
    }
}

/// 사용자 배치는 나눈 비율대로 — 균등 격자의 3분할(2/3·1/3 폭)이나 세로로 긴 무대의 위아래 쌓기를 쓰지 않는다.
#[test]
fn custom_layout_cells_follow_the_split_ratios() {
    let cell = |n, i, r| policy::custom_cell_size(n, i, (1400.0, 900.0), r);
    let half = (0.5, 0.5);
    assert_eq!(cell(1, 0, half), None);
    assert_eq!(cell(5, 0, half), None, "5개부터는 균등 격자");
    assert_eq!(cell(2, 0, (0.25, 0.5)), Some((350.0, 900.0)));
    assert_eq!(cell(2, 1, (0.25, 0.5)), Some((1050.0, 900.0)));
    assert_eq!(cell(4, 1, (0.25, 0.75)), Some((1050.0, 675.0)));
    assert_eq!(cell(4, 2, (0.25, 0.75)), Some((350.0, 225.0)));

    let m = manager();
    let p = panes(3, "custom");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(p[0].session.id()));
    st.set_grid_layout(true);
    st.set_grid_layout_mode(MultiLiveGridLayoutMode::Custom);
    let size = |st: &ManagerState, i: usize| {
        let updates = st.pane_size_updates(1400, 900);
        let u = updates
            .iter()
            .find(|u| u.session_id == p[i].session.id())
            .unwrap();
        (u.width, u.height)
    };
    assert_eq!(size(&st, 0), (700, 900));
    assert_eq!(size(&st, 1), (700, 450), "균등 격자의 1/3 폭으로 봤다");
    assert_eq!(size(&st, 2), (700, 450));
    // 화질 계단도 같은 칸으로 — 소리 없는 보조가 360p 로 내려가지 않는다.
    p[1].session.player().set_muted(true);
    st.update_pane_sizes(1400, 900);
    assert_eq!(
        p[1].session.player().multi_live_quality_target().height,
        480
    );
    // 비율만 바꿔도 새 칸으로 다시 낸다.
    st.set_layout_ratios(MultiLiveLayoutRatios {
        horizontal_ratio: 0.25,
        vertical_ratio: 0.75,
        ..Default::default()
    });
    assert_eq!(size(&st, 0), (350, 900));
    assert_eq!(size(&st, 1), (1050, 675));
    assert_eq!(size(&st, 2), (1050, 225));
}

/// 균등 격자 3분할 — 세션 순서의 첫 패인이 큰 칸을 받는다.
#[test]
fn three_pane_grid_gives_the_first_pane_the_large_cell() {
    let m = manager();
    let p = panes(3, "three");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(p[1].session.id()));
    st.set_grid_layout(true);
    st.set_grid_layout_mode(MultiLiveGridLayoutMode::Preset);
    let updates = st.pane_size_updates(1800, 1200);
    let size = |i: usize| {
        let u = updates
            .iter()
            .find(|u| u.session_id == p[i].session.id())
            .unwrap();
        (u.width, u.height)
    };
    // 이 무대는 큰 패인을 위에 전체 폭으로 둘 때 영상이 더 크다.
    assert_eq!(size(0), (1800, 696));
    assert_eq!(size(1), (900, 504));
    assert_eq!(size(2), (900, 504));
}

/// 2·3분할은 화면이 보낸 모양을 따른다 — 예전엔 무대 비율로 방향을 따로 어림해, 화면이 큰 패인을 왼쪽에 둔 무대(1280×720 창,
/// 배율 2, 채팅 접음)에서 옆 패인을 1032×546 으로 보고 360p 면 될 칸에 720p 를 받았다.
#[test]
fn grid_cells_follow_the_shape_the_screen_reports() {
    // 화면이 보내는 이름 그대로 읽는다(ml-cards.js gridShape).
    let sent: GridShape = serde_json::from_str(r#"{"stackTwo":true,"threeLow":0.25}"#).unwrap();
    let top = GridShape {
        stack_two: true,
        three_low: 0.25,
    };
    assert_eq!(sent, top);
    let side = GridShape {
        stack_two: false,
        three_low: 0.0,
    };

    let (w, h) = (2064.0, 1302.0);
    let cell = |n, first, shape| policy::grid_cell_size(n, first, (w, h), shape);
    // 받기 전 어림은 이 비율에서 둘 다 위아래로 본다.
    assert_eq!(cell(2, true, None), (w, h / 2.0));
    assert_eq!(cell(3, false, None), (w / 2.0, h * 0.42));
    assert_eq!(cell(2, true, Some(side)), (w / 2.0, h));
    assert_eq!(cell(3, true, Some(side)), (w * 2.0 / 3.0, h));
    assert_eq!(cell(3, false, Some(side)), (w / 3.0, h / 2.0));
    assert_eq!(cell(2, false, Some(top)), (w, h / 2.0));
    assert_eq!(cell(3, true, Some(top)), (w, h * 0.75));
    assert_eq!(cell(3, false, Some(top)), (w / 2.0, h * 0.25));
    for n in [1, 4, 5, 12] {
        assert_eq!(cell(n, true, Some(side)), cell(n, true, None), "{n}개");
    }

    // 새로 연 3개가 무대 크기 보고 뒤에 받는 칸과 옆 패인의 화질.
    let open = |reports: &[(f64, Option<GridShape>)]| {
        let m = manager();
        let p = panes(3, "shape");
        for x in &p {
            x.session.set_muted(true);
        }
        let mut st = m.lock();
        st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
        st.set_selected_session_id(Some(p[0].session.id()));
        st.set_grid_layout(true);
        st.set_grid_layout_mode(MultiLiveGridLayoutMode::Preset);
        for &(width, shape) in reports {
            st.apply_stage_size(width, h, shape);
        }
        assert_eq!(st.last_reported_stage_size(), Some((w, h)));
        let sizes: Vec<_> = st
            .pane_size_updates(w as i64, h as i64)
            .iter()
            .map(|u| (u.width, u.height))
            .collect();
        let tier = p[1].session.player().multi_live_quality_target().height;
        (sizes, tier)
    };
    let estimated = vec![(2064, 755), (1032, 546), (1032, 546)];
    let drawn = vec![(1376, 1302), (688, 651), (688, 651)];
    assert_eq!(open(&[(w, None)]), (estimated.clone(), 720));
    assert_eq!(open(&[(w, Some(side))]), (drawn.clone(), 360));
    // 8px 안쪽 변화는 크기로는 무시하지만 그사이 바뀐 모양은 받는다.
    assert_eq!(open(&[(w, None), (w + 2.0, Some(side))]).0, drawn);
    // 몫이 말이 안 되면 받지 않고 어림으로 돌아간다.
    for three_low in [1.0, -0.1, f64::NAN, f64::INFINITY] {
        let bad = GridShape {
            stack_two: false,
            three_low,
        };
        assert_eq!(open(&[(w, Some(bad))]).0, estimated, "{three_low}");
    }
}

/// [55차 R] 위·아래 포커스 — 메인은 높이 비율, 보조는 한 줄의 열(폭 / 보조 수, 높이 × (1-r)). 예전엔 방향과
/// 상관없이 좌우 치수를 보내 보조 상한이 한 단계 낮았다(1800×1500·3패인·0.7 에서 540×750 → 900×450).
#[test]
fn focus_pane_sizes_follow_direction() {
    let m = manager();
    let p = panes(3, "pane");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(p[0].session.id()));
    st.set_grid_layout(true);
    st.set_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
    st.set_focus_main_session_id(Some(p[0].session.id()));
    st.set_layout_ratios(MultiLiveLayoutRatios::with_focus_ratio(0.7));
    let size = |st: &cview_app_core::viewmodels::multi_live::manager::ManagerState, i: usize| {
        let u = st.pane_size_updates(1800, 1500);
        let u = u
            .iter()
            .find(|u| u.session_id == p[i].session.id())
            .unwrap();
        (u.width, u.height)
    };
    st.set_focus_direction(MultiLiveFocusDirection::Left);
    assert_eq!(size(&st, 0), (1260, 1500));
    assert_eq!(size(&st, 1), (540, 750));
    for dir in [
        MultiLiveFocusDirection::Top,
        MultiLiveFocusDirection::Bottom,
    ] {
        st.set_focus_direction(dir);
        assert_eq!(size(&st, 0), (1800, 1050), "{dir:?} 메인은 높이 비율");
        assert_eq!(size(&st, 1), (900, 450), "{dir:?} 보조는 한 줄의 열");
    }
}

/// 화면이 잠시 쓰는 메인 비율('영상 중심')은 패인 크기에만 듣고 저장된 비율은 그대로다. 걷으면 저장된 비율로 돌아간다.
#[test]
fn screen_focus_ratio_sizes_panes_without_touching_the_saved_ratio() {
    let m = manager();
    let p = panes(2, "screen-ratio");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(p[0].session.id()));
    st.set_grid_layout(true);
    st.set_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
    st.set_focus_main_session_id(Some(p[0].session.id()));
    st.set_focus_direction(MultiLiveFocusDirection::Left);
    st.set_layout_ratios(MultiLiveLayoutRatios::with_focus_ratio(0.7));
    let main_width = |st: &cview_app_core::viewmodels::multi_live::manager::ManagerState| {
        st.pane_size_updates(2000, 1000)
            .iter()
            .find(|u| u.session_id == p[0].session.id())
            .unwrap()
            .width
    };
    assert_eq!(main_width(&st), 1400);
    for (sent, want) in [
        (Some(0.75), 1500),
        (Some(0.99), 1700),
        (Some(f64::NAN), 1400),
        (None, 1400),
    ] {
        st.set_screen_focus_ratio(sent);
        assert_eq!(main_width(&st), want, "{sent:?}");
        assert_eq!(st.layout_ratios().focus_ratio, 0.7, "저장된 비율은 그대로");
    }
}

// MARK: - 순수 정책

#[test]
fn decode_rank_and_budget_policies() {
    let ids: Vec<Uuid> = (0..5).map(|_| Uuid::new_v4()).collect();
    let mut mru = MruLedger::default();
    mru.touch(ids[1]);
    mru.touch(ids[3]);
    mru.note_added(ids[4], true);
    assert_eq!(mru.tick(ids[4]), 0);
    let inputs = policy::rank_inputs(&ids, &mru);
    assert_eq!(
        inputs[3],
        DecodeRankInput {
            id: ids[3],
            insertion_index: 3,
            tick: 2
        }
    );
    let audible: HashSet<Uuid> = [ids[2]].into_iter().collect();
    let ranked =
        policy::rank_for_decode_budget(&inputs, Some(ids[4]), Some(ids[0]), None, &audible);
    assert_eq!(ranked, vec![ids[4], ids[0], ids[2], ids[3], ids[1]]);
    let ranked = policy::rank_for_decode_budget(&inputs, None, None, Some(ids[1]), &HashSet::new());
    assert_eq!(ranked, vec![ids[1], ids[3], ids[0], ids[2], ids[4]]);

    assert_eq!(policy::effective_decode_budget(2, 4, None), 4);
    assert_eq!(policy::effective_decode_budget(6, 4, None), 6);
    assert_eq!(policy::effective_decode_budget(6, 4, Some(0)), 1);
    assert!(policy::has_session_capacity(3, 0, 4));
    assert!(!policy::has_session_capacity(3, 1, 4));
    assert!(policy::has_session_capacity(-2, -5, 0));
    assert!(policy::should_bypass_bandwidth_caps(false, true));
    assert!(!policy::should_include_in_bandwidth_active_set(
        &StreamPhase::Playing,
        true,
        false
    ));
    assert!(policy::should_include_in_bandwidth_active_set(
        &StreamPhase::Buffering,
        false,
        false
    ));
}

#[test]
fn eviction_victim_and_restart_policies() {
    let ids: Vec<Uuid> = (0..4).map(|_| Uuid::new_v4()).collect();
    let ordered = vec![
        EvictionCandidate {
            id: ids[0],
            tick: 1,
            is_audible: false,
        },
        EvictionCandidate {
            id: ids[1],
            tick: 0,
            is_audible: true,
        },
        EvictionCandidate {
            id: ids[2],
            tick: 3,
            is_audible: false,
        },
        EvictionCandidate {
            id: ids[3],
            tick: 1,
            is_audible: false,
        },
    ];
    assert_eq!(
        policy::watch_eviction_victim(&ordered, &HashSet::new()),
        Some(ids[0])
    );
    let pinned: HashSet<Uuid> = [ids[0], ids[3], ids[2]].into_iter().collect();
    assert_eq!(policy::watch_eviction_victim(&ordered, &pinned), None);

    use MultiLiveLoadState as L;
    let playing = L::Playing {
        channel_name: "a".into(),
        live_title: "b".into(),
    };
    assert!(policy::needs_restart(&L::Idle, &StreamPhase::Playing));
    assert!(policy::needs_restart(
        &L::Error("x".into()),
        &StreamPhase::Playing
    ));
    assert!(!policy::needs_restart(&L::Loading, &StreamPhase::Idle));
    assert!(policy::needs_restart(&playing, &StreamPhase::StreamEnded));
    assert!(!policy::needs_restart(&playing, &StreamPhase::Reconnecting));
    assert_eq!(policy::proactive_refresh_delay_secs(2.0), 3300.0);
    assert_eq!(policy::proactive_refresh_delay_secs(0.0), 3000.0);
}

#[tokio::test(start_paused = true)]
async fn zap_requests_are_capped_and_expire() {
    let m = manager();
    let mut st = m.lock();
    for i in 0..10 {
        st.note_zap_requested(&format!("ch-{i}"));
        tokio::time::advance(Duration::from_millis(10)).await;
    }
    assert!(!st.has_zap_request("ch-0") && !st.has_zap_request("ch-1"));
    assert!(st.has_zap_request("ch-9"));
    st.complete_watch_zap("ch-9", "ready");
    assert!(!st.has_zap_request("ch-9"));
    st.forget_zap_request("ch-8");
    assert!(!st.has_zap_request("ch-8"));
}

// MARK: - 레이아웃 선호

#[test]
fn layout_prefs_round_trip_and_restore() {
    let store = MemoryLayoutPrefsStore::default();
    let prefs = MultiLiveLayoutPrefs::new(
        MultiLiveGridLayoutMode::Focus,
        MultiLiveLayoutRatios {
            horizontal_ratio: 0.95,
            vertical_ratio: 0.1,
            bottom_row_ratio: 0.4,
            focus_ratio: 0.99,
        },
        MultiLiveFocusDirection::Top,
    );
    prefs.save(&store);
    prefs.save(&store);
    assert_eq!(store.write_count(), 1, "같은 값은 다시 쓰지 않는다");
    let json: serde_json::Value =
        serde_json::from_slice(&store.get(MultiLiveLayoutPrefs::USER_DEFAULTS_KEY).unwrap())
            .unwrap();
    assert_eq!(json["gridLayoutMode"], "focus");
    assert_eq!(json["focusDirection"], "top");

    let prefs_store = Arc::new(store);
    let m = manager_with(Arc::new(FakePool::default()), prefs_store.clone());
    let ml = MultiLiveSettings {
        remember_last_layout: true,
        ..MultiLiveSettings::default()
    };
    m.lock()
        .configure(None, Some(Arc::new(FakeSettings { ml })), None, None, None);
    let mut st = m.lock();
    st.apply_initial_layout_prefs_if_needed();
    assert_eq!(st.grid_layout_mode(), MultiLiveGridLayoutMode::Focus);
    assert_eq!(st.focus_direction(), MultiLiveFocusDirection::Top);
    let r = st.layout_ratios();
    assert_eq!(
        (r.horizontal_ratio, r.vertical_ratio, r.focus_ratio),
        (0.8, 0.2, 0.85)
    );

    let m2 = manager_with(Arc::new(FakePool::default()), prefs_store);
    let ml = MultiLiveSettings {
        remember_last_layout: false,
        default_layout_mode: MultiLiveLayoutMode::Focus,
        ..MultiLiveSettings::default()
    };
    m2.lock()
        .configure(None, Some(Arc::new(FakeSettings { ml })), None, None, None);
    let mut st2 = m2.lock();
    st2.apply_initial_layout_prefs_if_needed();
    assert_eq!(st2.grid_layout_mode(), MultiLiveGridLayoutMode::Focus);
    assert_eq!(st2.focus_direction(), MultiLiveFocusDirection::Left);
    assert!(st2.has_applied_layout_prefs());
}

/// 빈 멀티라이브에서 고른 배치는 첫 채널을 넣을 때(add_session 의 초기 선호 적용) 덮이지 않는다 — 배치 명령
/// (`multilive_set_layout`·`set_focus_layout`·`set_ratios`)이 바꾸기 전에 초기 선호를 먼저 적용한다.
#[test]
fn layout_chosen_while_empty_survives_the_first_add() {
    let m = manager_with(
        Arc::new(FakePool::default()),
        Arc::new(MemoryLayoutPrefsStore::default()),
    );
    let ml = MultiLiveSettings {
        remember_last_layout: false,
        ..MultiLiveSettings::default()
    };
    m.lock()
        .configure(None, Some(Arc::new(FakeSettings { ml })), None, None, None);
    let mut st = m.lock();
    // 명령의 순서: 초기 선호 먼저 → 사용자가 고른 배치
    st.apply_initial_layout_prefs_if_needed();
    st.apply_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
    // 첫 채널 추가가 부르는 초기 적용은 이미 적용됨이라 고른 배치를 덮지 않는다.
    st.apply_initial_layout_prefs_if_needed();
    assert_eq!(st.grid_layout_mode(), MultiLiveGridLayoutMode::Focus);
}

// MARK: - 세션 추가·제거 (MultiLiveAdmissionPolicyTests)

#[tokio::test]
async fn watch_entry_preflight_and_api_unavailable_keeps_sessions() {
    let m = manager();
    let existing = pane("existing");
    m.lock().set_sessions(vec![existing.session.clone()]);
    assert_eq!(
        m.read().watch_entry_failure("new"),
        Some(MultiLiveAddSessionResult::ApiUnavailable)
    );
    assert_eq!(m.read().watch_entry_failure("existing"), None);

    let m = manager();
    let p = panes(4, "capacity");
    {
        let mut st = m.lock();
        st.set_grid_layout(true);
        st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
        st.set_selected_session_id(Some(p[1].session.id()));
    }
    let r = m
        .add_session("one-more", AddSessionOptions::default(), None)
        .await;
    assert_eq!(r, MultiLiveAddSessionResult::ApiUnavailable);
    let order: Vec<_> = m.read().sessions().iter().map(|s| s.id()).collect();
    assert_eq!(order, ids(&p));
    assert_eq!(m.read().selected_session_id(), Some(p[1].session.id()));
    assert!(!m.read().is_adding_channel("one-more"));
}

fn live_manager(backend: Arc<FakeBackend>, pool: Arc<FakePool>) -> (MultiLiveManager, Arc<Toasts>) {
    live_manager_with(backend, pool, MultiLiveSettings::default())
}

fn live_manager_with(
    backend: Arc<FakeBackend>,
    pool: Arc<FakePool>,
    ml: MultiLiveSettings,
) -> (MultiLiveManager, Arc<Toasts>) {
    let toasts = Arc::new(Toasts(Mutex::new(Vec::new())));
    let mut deps = MultiLiveDeps::new(pool, Arc::new(FakeFactory));
    deps.toast = Some(toasts.clone());
    let m = MultiLiveManager::new(deps);
    m.lock().configure(
        Some(backend),
        Some(Arc::new(FakeSettings { ml })),
        Some("uid".into()),
        Some("닉".into()),
        None,
    );
    m.lock().is_terminating = true;
    (m, toasts)
}

#[tokio::test]
async fn live_view_and_multi_live_limits_are_separate() {
    let ml = MultiLiveSettings {
        max_concurrent_sessions: 4,
        max_live_channels: 6,
        ..MultiLiveSettings::default()
    };
    let (m, _) = live_manager_with(
        Arc::new(FakeBackend::default()),
        Arc::new(FakePool::default()),
        ml,
    );
    m.lock().set_grid_layout(true);
    let multi = AddSessionOptions {
        start_immediately: false,
        ..AddSessionOptions::default()
    };
    let live = AddSessionOptions {
        live_view: true,
        ..multi
    };
    for i in 0..4 {
        assert!(
            m.add_session(&format!("ch-{i}"), multi, None)
                .await
                .is_new_session()
        );
    }
    assert!(
        !m.read().can_add_session(),
        "멀티라이브 보기는 4개에서 가득"
    );
    assert!(
        m.read().can_add_session_for(true),
        "라이브 단독 보기는 더 담을 수 있다"
    );
    assert_eq!(
        m.add_session("ch-4", multi, None).await,
        MultiLiveAddSessionResult::MaxSessionsReached
    );
    for i in 4..6 {
        assert!(
            m.add_session(&format!("ch-{i}"), live, None)
                .await
                .is_new_session()
        );
    }
    assert_eq!(
        m.add_session("ch-6", live, None).await,
        MultiLiveAddSessionResult::MaxSessionsReached
    );
    {
        let st = m.read();
        assert_eq!(st.sessions().len(), 6);
        assert_eq!(
            (
                st.effective_max_sessions(),
                st.max_live_view_sessions(),
                st.engine_pool_max_sessions()
            ),
            (4, 6, 6)
        );
    }
    // 무대(라이브 단독 보기)가 서면 지금 보기 상한이 라이브 쪽으로 바뀐다.
    let first = m.read().sessions()[0].id();
    m.lock().set_grid_layout(false);
    m.lock().set_stage_session(Some(first));
    assert_eq!(m.read().effective_max_sessions(), 6);
    m.lock().set_stage_session(None);
    m.lock().set_grid_layout(true);
    // 멀티라이브로 돌아오면 넘는 2개는 동시 재생 한도로 멈춘다.
    m.lock().reconcile_decode_budget();
    let st = m.read();
    let paused = st
        .pane_suspension()
        .values()
        .filter(|c| **c == policy::PaneSuspensionCause::DecodeBudget)
        .count();
    assert_eq!(paused, 2);
}

#[tokio::test]
async fn multi_view_picks_channels_when_live_view_holds_more_than_multi_limit() {
    let ml = MultiLiveSettings {
        max_concurrent_sessions: 4,
        max_live_channels: 6,
        ..MultiLiveSettings::default()
    };
    let (m, _) = live_manager_with(
        Arc::new(FakeBackend::default()),
        Arc::new(FakePool::default()),
        ml,
    );
    let live = AddSessionOptions {
        start_immediately: false,
        live_view: true,
        ..AddSessionOptions::default()
    };
    for i in 0..6 {
        assert!(
            m.add_session(&format!("ch-{i}"), live, None)
                .await
                .is_new_session()
        );
    }
    // 잠금을 잡은 채 인자에서 다시 읽으면 교착된다 — ID 는 먼저 꺼내 둔다.
    let id_of = |c: &str| m.read().session_for_channel(c).unwrap().id();
    let ch5 = id_of("ch-5");
    // 무대(라이브 단독 보기)에서는 고를 일이 없다 — 모든 채널이 머리줄에 있다.
    m.lock().set_stage_session(Some(ch5));
    m.lock().select_session(ch5, true);
    assert_eq!(m.read().multi_view_session_ids(), None);
    m.lock().set_stage_session(None);
    m.lock().set_grid_layout(true);
    m.lock().reconcile_decode_budget();
    let view = m
        .read()
        .multi_view_session_ids()
        .expect("상한을 넘으면 고른 채널만");
    assert_eq!(view.len(), 4);
    assert_eq!(
        view[0],
        id_of("ch-5"),
        "단독 보기에서 보던 채널은 늘 들어간다"
    );

    // 고르기 — 상한을 넘는 몫·없는 세션은 버리고, 선택 세션이 빠지면 고른 첫 채널을 선택한다.
    let picked = ["ch-0", "ch-1", "ch-2", "ch-3", "ch-4"].map(id_of);
    m.lock().set_multi_view_sessions(&[
        Uuid::new_v4(),
        picked[0],
        picked[1],
        picked[2],
        picked[3],
        picked[4],
    ]);
    {
        let st = m.read();
        let view = st.multi_view_session_ids().unwrap();
        assert_eq!(view, picked[..4].to_vec());
        assert_eq!(st.selected_session_id(), Some(picked[0]));
        // 고르지 않은 채널만 재생을 멈춘다(가짜 플레이어엔 엔진이 없어 멈춤 사유로 본다).
        let mut paused: Vec<Uuid> = st.pane_suspension().keys().copied().collect();
        paused.sort();
        let mut hidden: Vec<Uuid> = st
            .sessions()
            .iter()
            .map(|s| s.id())
            .filter(|id| !view.contains(id))
            .collect();
        hidden.sort();
        assert_eq!(paused, hidden, "고른 채널만 재생");
    }
    // 고른 목록 밖 채널은 닫히지 않는다 — 라이브 단독 보기로 가면 다시 모두 보인다.
    assert_eq!(m.read().sessions().len(), 6);
    // 단독 보기에서 다른 채널(ch-5)을 보다 돌아오면 그 채널이 앞에 들어가고 고른 목록의 맨 뒤가 밀린다.
    m.lock().set_stage_session(Some(ch5));
    m.lock().select_session(ch5, true);
    m.lock().set_stage_session(None);
    m.lock().reconcile_decode_budget();
    let view = m.read().multi_view_session_ids().unwrap();
    assert_eq!(view, vec![ch5, picked[0], picked[1], picked[2]]);
    // 상한 이하로 줄면 고르기는 풀리고 모두 보인다.
    m.remove_session(picked[4]).await;
    m.remove_session(picked[3]).await;
    assert_eq!(m.read().multi_view_session_ids(), None);
}

/// 실행 중 바꿀 수 있는 멀티라이브 설정(상한 변경 검사용).
struct MutSettings {
    ml: Mutex<MultiLiveSettings>,
}

impl MultiLiveSettingsSource for MutSettings {
    fn multi_live(&self) -> MultiLiveSettings {
        self.ml.lock().unwrap().clone()
    }
    fn player(&self) -> PlayerSettings {
        PlayerSettings::default()
    }
}

/// 멀티라이브 상한 4 · 라이브 상한 6 으로 6개를 담고 멀티라이브(그리드)로 돌아온 매니저와 채널별 ID.
async fn six_over_multi_limit(settings: Option<Arc<MutSettings>>) -> (MultiLiveManager, Vec<Uuid>) {
    let ml = MultiLiveSettings {
        max_concurrent_sessions: 4,
        max_live_channels: 6,
        ..MultiLiveSettings::default()
    };
    let (m, _) = live_manager_with(
        Arc::new(FakeBackend::default()),
        Arc::new(FakePool::default()),
        ml,
    );
    if let Some(src) = settings {
        m.lock().configure(
            Some(Arc::new(FakeBackend::default())),
            Some(src),
            Some("uid".into()),
            Some("닉".into()),
            None,
        );
    }
    let live = AddSessionOptions {
        start_immediately: false,
        live_view: true,
        ..AddSessionOptions::default()
    };
    for i in 0..6 {
        assert!(
            m.add_session(&format!("ch-{i}"), live, None)
                .await
                .is_new_session()
        );
    }
    let ids: Vec<Uuid> = (0..6)
        .map(|i| {
            m.read()
                .session_for_channel(&format!("ch-{i}"))
                .unwrap()
                .id()
        })
        .collect();
    {
        let mut st = m.lock();
        st.set_stage_session(None);
        st.set_grid_layout(true);
        st.select_session(ids[0], true);
        st.reconcile_decode_budget();
    }
    (m, ids)
}

fn decode_paused(m: &MultiLiveManager) -> Vec<Uuid> {
    let mut v: Vec<Uuid> = m.read().pane_suspension().keys().copied().collect();
    v.sort();
    v
}

fn sorted(mut v: Vec<Uuid>) -> Vec<Uuid> {
    v.sort();
    v
}

#[tokio::test]
async fn multi_view_keeps_fewer_picks_than_limit() {
    let (m, ids) = six_over_multi_limit(None).await;
    assert_eq!(
        m.read().multi_view_session_ids().unwrap().len(),
        4,
        "처음엔 상한까지 자동으로"
    );
    m.lock().set_multi_view_sessions(&[ids[0], ids[1]]);
    m.lock().reconcile_decode_budget();
    m.lock().reconcile_decode_budget();
    assert_eq!(
        m.read().multi_view_session_ids().unwrap(),
        vec![ids[0], ids[1]],
        "두 개만 고르면 디코드 순위로 다시 채우지 않는다"
    );
    assert_eq!(decode_paused(&m), sorted(ids[2..].to_vec()));
    // 단독 보기에서 다른 채널을 보다 돌아오면 그 채널만 앞에 붙는다.
    {
        let mut st = m.lock();
        st.set_stage_session(Some(ids[5]));
        st.select_session(ids[5], true);
        st.set_stage_session(None);
        st.reconcile_decode_budget();
    }
    // 고른 수(2)는 그대로 — 보던 채널이 앞에 들어가고 목록의 맨 뒤가 밀린다.
    assert_eq!(
        m.read().multi_view_session_ids().unwrap(),
        vec![ids[5], ids[0]]
    );
}

#[tokio::test]
async fn multi_view_pick_resets_when_limit_lifts_and_refills_closed_picks() {
    // 4개를 고른 뒤 그중 하나(선택 아님)를 닫으면 숨은 채널로 빈자리를 채운다.
    let (m, ids) = six_over_multi_limit(None).await;
    m.lock().set_multi_view_sessions(&ids[..4]);
    m.remove_session(ids[3]).await;
    let view = m.read().multi_view_session_ids().unwrap();
    assert_eq!(view.len(), 4, "고른 수만큼 다시 채운다: {view:?}");
    assert!(!view.contains(&ids[3]));
    // 일부러 2개만 고른 뒤 하나를 닫으면 2개까지만 채운다.
    let (m, ids) = six_over_multi_limit(None).await;
    m.lock().set_multi_view_sessions(&[ids[0], ids[1]]);
    m.remove_session(ids[1]).await;
    assert_eq!(m.read().multi_view_session_ids().unwrap().len(), 2);
    // 상한 이하로 줄면 고른 목록이 지워진다 — 다시 넘으면 처음처럼 상한까지 채운다.
    let (m, ids) = six_over_multi_limit(None).await;
    m.lock().set_multi_view_sessions(&[ids[0], ids[1]]);
    m.remove_session(ids[5]).await;
    m.remove_session(ids[4]).await;
    assert_eq!(m.read().multi_view_session_ids(), None);
    let live = AddSessionOptions {
        start_immediately: false,
        live_view: true,
        ..AddSessionOptions::default()
    };
    assert!(m.add_session("ch-new", live, None).await.is_new_session());
    m.lock().reconcile_decode_budget();
    assert_eq!(
        m.read().multi_view_session_ids().unwrap().len(),
        4,
        "예전에 2개만 고른 목록이 되살아나지 않는다"
    );
}

#[tokio::test]
async fn multi_view_change_recomputes_pane_sizes_and_focus_main() {
    let (m, ids) = six_over_multi_limit(None).await;
    {
        let mut st = m.lock();
        st.set_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
        st.set_focus_main_session_id(Some(ids[0]));
    }
    let before = m.read().pane_geometry_revision();
    m.lock().set_multi_view_sessions(&[ids[4], ids[5]]);
    let st = m.read();
    assert!(
        st.pane_geometry_revision() > before,
        "보기가 바뀌면 패인 크기를 다시 제출"
    );
    let view = st.multi_view_session_ids().unwrap();
    assert_eq!(view, vec![ids[4], ids[5]]);
    assert!(
        st.focus_main_session_id()
            .is_some_and(|f| view.contains(&f)),
        "포커스 메인은 보이는 패인으로"
    );
}

#[tokio::test]
async fn returning_from_watch_keeps_multi_audio_on_a_visible_pane() {
    // 여러 소리 — 고른 4개 중 ch-3 만 소리를 켠 채, 단독 보기로 ch-5 를 보다 돌아오면 ch-3 이 밀려난다.
    let (m, ids) = six_over_multi_limit(None).await;
    m.lock().set_multi_view_sessions(&ids[..4]);
    {
        let mut st = m.lock();
        st.toggle_multi_audio_mode();
        let enabled: Vec<Uuid> = st.audio_enabled_session_ids().iter().copied().collect();
        for id in enabled {
            st.toggle_session_audio(id);
        }
        st.toggle_session_audio(ids[3]);
        assert_eq!(
            st.audio_enabled_session_ids()
                .iter()
                .copied()
                .collect::<Vec<_>>(),
            vec![ids[3]]
        );
        st.set_stage_session(Some(ids[5]));
        st.select_session(ids[5], true);
        st.set_stage_session(None);
        st.reconcile_decode_budget();
    }
    let st = m.read();
    let view = st.multi_view_session_ids().unwrap();
    assert!(!view.contains(&ids[3]), "맨 뒤(ch-3)가 밀려난다: {view:?}");
    let audible: Vec<Uuid> = st
        .audio_enabled_session_ids()
        .iter()
        .copied()
        .filter(|id| view.contains(id))
        .collect();
    assert!(
        !audible.is_empty(),
        "보이는 패인 중 하나는 소리가 켜져 있다"
    );
    assert!(!st.audio_enabled_session_ids().contains(&ids[3]));
}

#[tokio::test]
async fn closing_selected_pane_selects_a_visible_one() {
    let (m, ids) = six_over_multi_limit(None).await;
    // 숨은 세션이 목록 앞쪽(ch-0)에 오도록 ch-2..ch-5 를 고르고 ch-2 를 선택.
    m.lock().set_multi_view_sessions(&ids[2..]);
    m.lock().select_session(ids[2], true);
    m.remove_session(ids[2]).await;
    let st = m.read();
    let selected = st.selected_session_id().unwrap();
    assert!(
        ids[3..].contains(&selected),
        "보이던 세션 중에서 선택한다(숨은 ch-0·ch-1 이 끌려오지 않게)"
    );
}

#[tokio::test]
async fn multi_view_moves_audio_off_hidden_panes() {
    // 단일 소리 — 선택(ch-0)은 두고 소리를 옮긴 ch-1 만 빼면 소리가 선택 패인으로 온다.
    let (m, ids) = six_over_multi_limit(None).await;
    m.lock().route_audio(ids[1]);
    assert_eq!(m.read().audio_session_id(), Some(ids[1]));
    m.lock().set_multi_view_sessions(&[ids[0], ids[2], ids[3]]);
    {
        let st = m.read();
        assert_eq!(st.audio_session_id(), Some(ids[0]));
        assert!(!st.session(ids[0]).unwrap().is_muted());
        assert!(st.session(ids[1]).unwrap().is_muted());
    }
    // 여러 소리 — 숨긴 세션은 켜진 목록에서 빠지고 꺼진다.
    let (m, ids) = six_over_multi_limit(None).await;
    {
        let mut st = m.lock();
        st.toggle_multi_audio_mode();
        st.toggle_session_audio(ids[1]);
        st.toggle_session_audio(ids[2]);
        assert!(st.audio_enabled_session_ids().contains(&ids[1]));
    }
    m.lock().set_multi_view_sessions(&[ids[0], ids[2]]);
    let st = m.read();
    assert!(!st.audio_enabled_session_ids().contains(&ids[1]));
    assert!(st.audio_enabled_session_ids().contains(&ids[2]));
    assert!(st.session(ids[1]).unwrap().is_muted());
    assert!(st.audio_session_id().is_none_or(|a| a != ids[1]));
}

#[tokio::test]
async fn window_occlusion_keeps_hidden_audible_pane_paused() {
    // 여러 소리로 다섯 패인을 켠 채(고르지 않음) 상한 4 — 하나는 들리는데도 숨는다.
    let (m, ids) = six_over_multi_limit(None).await;
    {
        let mut st = m.lock();
        st.toggle_multi_audio_mode();
        for id in &ids[1..5] {
            st.toggle_session_audio(*id);
        }
        st.reconcile_decode_budget();
    }
    let view = m.read().multi_view_session_ids().unwrap();
    let hidden_audible: Vec<Uuid> = ids[..5]
        .iter()
        .copied()
        .filter(|id| !view.contains(id))
        .collect();
    assert!(!hidden_audible.is_empty());
    for _ in 0..2 {
        m.lock().set_window_occluded(true);
        for id in &hidden_audible {
            assert!(
                m.read().pane_suspension().contains_key(id),
                "가려져도 숨긴 패인은 다시 재생하지 않는다"
            );
        }
        m.lock().set_window_occluded(false);
        for id in &hidden_audible {
            assert!(m.read().pane_suspension().contains_key(id));
        }
    }
}

#[tokio::test]
async fn multi_live_limit_change_reconciles_view_and_decode() {
    let src = Arc::new(MutSettings {
        ml: Mutex::new(MultiLiveSettings {
            max_concurrent_sessions: 4,
            max_live_channels: 6,
            ..MultiLiveSettings::default()
        }),
    });
    let (m, _) = six_over_multi_limit(Some(src.clone())).await;
    assert_eq!(decode_paused(&m).len(), 2);
    src.ml.lock().unwrap().max_concurrent_sessions = 6;
    m.lock().multi_live_limits_changed();
    assert_eq!(m.read().multi_view_session_ids(), None);
    assert!(decode_paused(&m).is_empty(), "상한을 올리면 모두 다시 재생");
}

#[tokio::test]
async fn pane_sizes_count_only_visible_panes() {
    let (m, ids) = six_over_multi_limit(None).await;
    m.lock().set_multi_view_sessions(&ids[..4]);
    let updates = m.read().pane_size_updates(1000, 600);
    let size = |id: Uuid| {
        let u = updates.iter().find(|u| u.session_id == id).unwrap();
        (u.width, u.height)
    };
    let grid4 = policy::grid_pane_size(4, 1000, 600);
    for id in &ids[..4] {
        assert_eq!(size(*id), grid4, "보이는 네 패인으로 나눈다");
    }
    for id in &ids[4..] {
        assert_eq!(size(*id), (0, 0), "숨긴 패인은 크기 0");
    }
}

#[tokio::test]
async fn add_session_selects_first_and_evicts_lru_in_watch_mode() {
    let backend = Arc::new(FakeBackend::default());
    let pool = Arc::new(FakePool::default());
    let (m, toasts) = live_manager(backend.clone(), pool.clone());
    let opts = AddSessionOptions {
        start_immediately: false,
        ..AddSessionOptions::default()
    };
    let r = m.add_session("ch-0", opts, None).await;
    let MultiLiveAddSessionResult::Added { session_id: first } = r else {
        panic!("{r:?}");
    };
    {
        let st = m.read();
        assert_eq!(st.selected_session_id(), Some(first));
        assert_eq!(
            st.stage_session_id(),
            Some(first),
            "시청 모드 첫 세션은 스테이지"
        );
        assert_eq!(st.sessions()[0].channel_name(), "이름-ch-0");
        assert!(!st.sessions()[0].is_muted());
    }
    assert_eq!(
        m.add_session("ch-0", opts, None).await,
        MultiLiveAddSessionResult::ActivatedExisting
    );
    for i in 1..4 {
        assert!(
            m.add_session(&format!("ch-{i}"), opts, None)
                .await
                .is_new_session()
        );
    }
    assert!(
        m.read().sessions()[1..]
            .iter()
            .all(|s| s.is_muted() && s.is_background())
    );
    assert!(!m.read().can_add_session());
    // ch-1 을 가장 오래 안 본 세션으로 만든다.
    let id_of = |c: &str| m.read().session_for_channel(c).unwrap().id();
    for c in ["ch-2", "ch-3", "ch-0"] {
        let id = id_of(c);
        m.lock().select_session(id, false);
    }
    let r = m.add_session("ch-4", opts, None).await;
    assert!(r.is_new_session(), "{r:?}");
    let channels: Vec<String> = m
        .read()
        .sessions()
        .iter()
        .map(|s| s.channel_id().to_string())
        .collect();
    assert_eq!(channels, vec!["ch-0", "ch-2", "ch-3", "ch-4"]);
    assert_eq!(
        toasts.0.lock().unwrap().as_slice(),
        ["채널 상한에 도달해 이름-ch-1 채널을 닫았습니다".to_string()]
    );
    assert_eq!(
        pool.released.load(Ordering::SeqCst),
        0,
        "팩토리 플레이어는 엔진을 쥐지 않는다"
    );

    // 그리드에서는 회수하지 않는다.
    m.lock().set_grid_layout(true);
    assert_eq!(
        m.add_session("ch-5", opts, None).await,
        MultiLiveAddSessionResult::MaxSessionsReached
    );
    // FollowingWorkspaceHost 표면.
    let host: &dyn FollowingWorkspaceHost = &m;
    assert_eq!(host.session_channel_ids().len(), 4);
    assert_eq!(host.session_id_for_channel("ch-4"), Some(id_of("ch-4")));
    assert!(host.is_grid_layout());
}

#[tokio::test]
async fn watch_transition_rejects_closed_and_superseded_requests() {
    let backend = Arc::new(FakeBackend::default());
    backend.closed.lock().unwrap().insert("off".into());
    let (m, _) = live_manager(backend.clone(), Arc::new(FakePool::default()));
    let opts = AddSessionOptions {
        start_immediately: false,
        watch_transition: true,
        ..AddSessionOptions::default()
    };
    assert_eq!(
        m.add_session("off", opts, None).await,
        MultiLiveAddSessionResult::NotLive
    );
    let stale = || false;
    assert_eq!(
        m.add_session("on", opts, Some(&stale)).await,
        MultiLiveAddSessionResult::Cancelled
    );
    let r = m.add_session("on", opts, None).await;
    assert!(r.is_new_session());
    let st = m.read();
    assert_eq!(
        st.selected_session_id(),
        None,
        "시청 전환은 자동 선택하지 않는다"
    );
    assert!(st.sessions()[0].is_muted());
}

#[tokio::test(start_paused = true)]
async fn live_detail_timeout_returns_engine() {
    let backend = Arc::new(FakeBackend::default());
    backend.hang.store(true, Ordering::SeqCst);
    let pool = Arc::new(FakePool::default());
    let (m, _) = live_manager(backend, pool.clone());
    let r = m
        .add_session("slow", AddSessionOptions::default(), None)
        .await;
    assert_eq!(r, MultiLiveAddSessionResult::LiveDetailTimeout);
    assert_eq!(pool.released.load(Ordering::SeqCst), 1);
    assert!(m.read().sessions().is_empty());
}

#[tokio::test]
async fn stop_all_tears_down_and_resets_layout() {
    let backend = Arc::new(FakeBackend::default());
    let pool = Arc::new(FakePool::default());
    let (m, _) = live_manager(backend, pool.clone());
    let opts = AddSessionOptions {
        start_immediately: false,
        ..AddSessionOptions::default()
    };
    m.add_session("a", opts, None).await;
    m.add_session("b", opts, None).await;
    {
        let mut st = m.lock();
        st.set_grid_layout(true);
        st.apply_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
        st.toggle_multi_audio_mode();
    }
    m.stop_all().await;
    let st = m.read();
    assert!(st.sessions().is_empty());
    assert_eq!(st.selected_session_id(), None);
    assert!(!st.is_grid_layout() && !st.is_multi_audio_mode());
    assert_eq!(st.grid_layout_mode(), MultiLiveGridLayoutMode::Preset);
    assert_eq!(st.stage_session_id(), None);
    assert!(!st.is_stopping_all());
    assert_eq!(pool.drained.load(Ordering::SeqCst), 1);
    drop(st);
    let snap = m.snapshot();
    assert!(snap.can_add_session && snap.sessions.is_empty());
}

// MARK: - 세션 수명주기

#[tokio::test]
async fn session_start_plays_and_stop_resets() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(Some(Arc::new(FakeEngine::default())));
    let chat = Arc::new(FakeChat::default());
    let session = MultiLiveSession::with_live_info(
        "s1",
        "이름",
        None,
        live("s1", LiveStatus::Open),
        backend.clone(),
        player.clone(),
        chat.clone(),
    );
    session.start(1).await;
    assert_eq!(
        session.load_state(),
        MultiLiveLoadState::Playing {
            channel_name: "이름-s1".into(),
            live_title: "s1 방송".into()
        }
    );
    assert_eq!(
        backend.detail_calls.load(Ordering::SeqCst),
        0,
        "미리 받은 LiveInfo 를 쓴다"
    );
    assert_eq!(
        player.starts.lock().unwrap()[0].stream_url,
        "https://example.invalid/s1.m3u8"
    );
    {
        let st = session.read();
        assert_eq!(st.viewer_count(), 1234);
        assert_eq!(st.formatted_viewer_count(), "1,234");
        assert!(st.has_poll_task());
    }
    session.stop().await;
    assert_eq!(session.load_state(), MultiLiveLoadState::Idle);
    assert_eq!(chat.disconnects.load(Ordering::SeqCst), 1);
    assert!(player.stops.load(Ordering::SeqCst) >= 1);

    session.invalidate_for_removal();
    session.start(1).await;
    assert_eq!(
        session.load_state(),
        MultiLiveLoadState::Idle,
        "무효화 뒤에는 시작하지 않는다"
    );
}

#[tokio::test]
async fn session_plan_failure_and_missing_backend() {
    let backend = Arc::new(FakeBackend::default());
    backend.plan_error.store(true, Ordering::SeqCst);
    let session = MultiLiveSession::with_live_info(
        "s2",
        "이름",
        None,
        live("s2", LiveStatus::Open),
        backend,
        FakePlayer::new(None),
        Arc::new(FakeChat::default()),
    );
    session.start(1).await;
    assert_eq!(
        session.load_state(),
        MultiLiveLoadState::Error("HLS 스트림 URL을 찾을 수 없습니다.".into())
    );
    let bare = MultiLiveSession::new("s3", FakePlayer::new(None), Arc::new(FakeChat::default()));
    bare.start(1).await;
    assert_eq!(
        bare.load_state(),
        MultiLiveLoadState::Error("API 클라이언트 없음".into())
    );
}

#[tokio::test(start_paused = true)]
async fn session_poll_marks_offline_when_closed() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = MultiLiveSession::with_live_info(
        "s4",
        "이름",
        None,
        live("s4", LiveStatus::Open),
        backend.clone(),
        player.clone(),
        Arc::new(FakeChat::default()),
    );
    session.start(1).await;
    backend.status_closed.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(session.load_state(), MultiLiveLoadState::Offline);
    assert_eq!(
        backend.poll_status_calls.load(Ordering::SeqCst),
        1,
        "주기 폴은 나눠 쓰는 경로(live_status_for_poll)로 묻는다"
    );
    let st = session.read();
    assert!(st.is_offline);
    assert_eq!(st.viewer_count(), 99);
    assert_eq!(st.accumulate_count, 500);
}

#[test]
fn background_mode_and_snapshot() {
    let p = pane("snap");
    p.session.set_background_mode(true);
    p.session.set_chat_presentation_managed_by_multi_chat(true);
    assert!(p.session.is_background());
    let snap = p.session.snapshot();
    assert!(snap.is_background);
    assert_eq!(snap.formatted_viewer_count, "0");
    let json = serde_json::to_value(&snap).unwrap();
    assert_eq!(json["loadState"]["state"], "idle");
    let err = serde_json::to_value(MultiLiveLoadState::Error("x".into())).unwrap();
    assert_eq!(err["detail"], "x");
}

// MARK: - 라이브 무대 왕복 (리뷰 C-1)

use cview_app_core::viewmodels::multi_live::manager::ManagerState;

/// `multilive_watch(Some(id))` 와 같은 순서 — 선택·그리드 끄기·무대 세우기.
fn enter_watch_stage(st: &mut ManagerState, id: Uuid) {
    st.select_session(id, true);
    st.set_grid_layout(false);
    st.set_stage_session(Some(id));
}

/// `multilive_watch(None)` → `enforce_hub_mode` 와 같은 순서 — 무대 해제·그리드 복귀.
fn exit_watch_stage(st: &mut ManagerState) {
    st.set_stage_session(None);
    st.set_grid_layout(true);
}

fn assert_all_panes_restored(m: &MultiLiveManager, p: &[Pane]) {
    let st = m.read();
    assert_eq!(st.stage_session_id(), None);
    assert!(st.is_grid_layout());
    assert_eq!(
        suspended(p),
        vec![false; p.len()],
        "무대 해제 뒤 모든 패인 로딩 재개"
    );
    for x in p {
        let e = x.engine.st();
        assert_eq!(e.surface_visible, Some(true), "무대 해제 뒤 화면 표면 복귀");
        assert!(!e.paused, "무대 왕복은 재생 의도를 바꾸지 않는다");
        drop(e);
        assert_eq!(st.decode_active(x.session.id()), Some(true));
    }
}

#[tokio::test(start_paused = true)]
async fn watch_stage_round_trip_restores_every_pane() {
    let (m, p) = focus_setup();
    let main = p[0].session.id();
    m.lock().reconcile_decode_budget();
    for _ in 0..3 {
        {
            let mut st = m.lock();
            enter_watch_stage(&mut st, main);
            assert_eq!(st.stage_session_id(), Some(main));
            assert!(
                !p[0].engine.is_loading_suspended(),
                "무대 패인은 계속 디코딩"
            );
            assert_eq!(p[0].engine.st().surface_visible, Some(true));
            assert!(!p[0].engine.st().paused);
            // 무대 밖 비가시 패인은 모두 로딩을 멈춘다(WATCH_KEEP_ALIVE_WARM_COUNT=0).
            assert_eq!(suspended(&p).iter().filter(|s| **s).count(), 3);
        }
        tokio::time::sleep(Duration::from_secs(6)).await;
        exit_watch_stage(&mut m.lock());
        assert_all_panes_restored(&m, &p);
        tokio::time::sleep(Duration::from_secs(6)).await;
        assert_all_panes_restored(&m, &p);
        assert_eq!(m.read().focus_main_session_id(), Some(main));
    }
}

#[tokio::test(start_paused = true)]
async fn watch_stage_handoff_then_exit_restores_every_pane() {
    let (m, p) = focus_setup();
    m.lock().reconcile_decode_budget();
    enter_watch_stage(&mut m.lock(), p[0].session.id());
    tokio::time::sleep(Duration::from_secs(3)).await;
    {
        // 무대에서 다른 채널로 바꿔 보기 — 선택이 무대를 옮긴다(핸드오프).
        let mut st = m.lock();
        st.select_session(p[3].session.id(), true);
        assert_eq!(st.stage_session_id(), Some(p[3].session.id()));
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    exit_watch_stage(&mut m.lock());
    assert_all_panes_restored(&m, &p);
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert_all_panes_restored(&m, &p);
}

#[tokio::test]
async fn multi_view_quality_targets_count_only_visible_panes() {
    // 6개 중 2개만 고르면 화면은 2분할 — 보조 패인 화질 목표는 6개 격자·'패인 많음(360p)' 상한이 아니라
    // 2분할 크기로 정한다.
    let (m, ids) = six_over_multi_limit(None).await;
    {
        let mut st = m.lock();
        st.set_grid_layout(true);
        st.set_grid_layout_mode(MultiLiveGridLayoutMode::Preset);
    }
    m.lock().set_multi_view_sessions(&[ids[0], ids[1]]);
    m.lock().select_session(ids[0], true);
    m.lock().update_pane_sizes(1600, 900);
    let st = m.read();
    assert_eq!(st.multi_view_session_ids().unwrap().len(), 2);
    let secondary = st.session(ids[1]).unwrap();
    assert!(secondary.player().is_muted(), "보조 패인은 소리 없음");
    let h = secondary.player().multi_live_quality_target().height;
    assert!(
        h > 360,
        "보이는 2분할 보조 패인이 숨은 세션까지 센 6개 기준으로 360p 에 묶이면 안 된다: {h}"
    );
}

#[test]
fn multi_view_change_rebalances_rate_budget_and_latency_margin() {
    // 상한(기본 4)을 넘는 6개 중 일부만 보일 때 — 보기가 바뀌면 선택이 그대로여도 재생 속도 배분·메인 지연
    // 여유를 다시 맞추고, 계획에서 빠진(숨은·혼자 보이는) 세션의 덮어쓰기는 지운다.
    let m = manager();
    let p = panes(6, "view-rate");
    let id = ids(&p);
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(id[0]));
    st.apply_rate_budget();
    assert!(
        st.multi_view_session_ids().is_some(),
        "상한을 넘어 일부만 보인다"
    );
    let rate = |i: usize| *p[i].player.rate_override.lock().unwrap();
    let margin = |i: usize| *p[i].player.latency_margin.lock().unwrap();
    assert!((rate(0).unwrap() - 1.072).abs() < 1e-9);
    assert_eq!(margin(0), 1.0, "4개 보일 때 메인 여유");

    // 선택(id0)을 두고 id1 만 함께 — 선택이 그대로라 select 를 거치지 않아도 2개 기준으로 다시 나눈다.
    st.set_multi_view_sessions(&[id[0], id[1]]);
    assert_eq!(margin(0), 0.0, "2개면 메인 여유 없음");
    assert!(
        (rate(1).unwrap() - 1.048).abs() < 1e-9,
        "보이는 비선택 몫: {:?}",
        rate(1)
    );
    for i in 2..6 {
        assert_eq!(rate(i), None, "숨은 세션 덮어쓰기는 지운다");
    }
    // 하나만 고르면(계획 없음) 보이는 세션의 덮어쓰기도 지운다 — 숨은 첫 세션만 지우고 남기지 않는다.
    st.set_multi_view_sessions(&[id[3]]);
    assert_eq!(st.selected_session_id(), Some(id[3]));
    for i in 0..6 {
        assert_eq!(rate(i), None, "세션 {i}");
    }
}

// ===== 6차: 방송 재개·시작 실패 뒤 복구 =====
async fn settle_tasks() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
}

fn session_with(
    backend: &Arc<FakeBackend>,
    player: &Arc<FakePlayer>,
    id: &str,
) -> Arc<MultiLiveSession> {
    MultiLiveSession::with_live_info(
        id,
        "이름",
        None,
        live(id, LiveStatus::Open),
        backend.clone(),
        player.clone(),
        Arc::new(FakeChat::default()),
    )
}

/// 시청 기록 시작을 기다리는 동안 시작이 취소되고(닫기) 세션이 멈춰도 만든 기록을 잃지 않고 닫는다 — 예전엔 저장소에
/// endedAt 이 빈(시청 중) 고아 행이 남았다.
#[tokio::test]
async fn cancelled_start_closes_the_watch_record_it_opened() {
    let backend = Arc::new(FakeBackend::default());
    backend.watch_records.store(true, Ordering::SeqCst);
    backend.hold_watch_start.store(true, Ordering::SeqCst);
    let player = FakePlayer::new(Some(Arc::new(FakeEngine::default())));
    let session = session_with(&backend, &player, "w1");
    let starting = session.clone();
    let task = tokio::spawn(async move { starting.start(1).await });
    for _ in 0..200 {
        if backend.watch_start_entered.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(backend.watch_start_entered.load(Ordering::SeqCst));
    task.abort();
    let _ = task.await;
    session.stop().await;
    backend.watch_release.notify_one();
    for _ in 0..200 {
        if !backend.watch_ended.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let started = backend.watch_started.lock().unwrap().clone();
    assert_eq!(started.len(), 1);
    assert_eq!(
        *backend.watch_ended.lock().unwrap(),
        started,
        "취소된 시작이 연 기록을 닫지 않았다(endedAt NULL 고아 행)"
    );
}

/// 기록 시작이 끝나기 전에 시작 작업이 취소돼도, 세션이 그대로(같은 세대)면 기록을 세션에 적어 이어 간다 — 닫을 때 닫힌다.
#[tokio::test]
async fn watch_record_survives_a_cancelled_start_in_the_same_generation() {
    let backend = Arc::new(FakeBackend::default());
    backend.watch_records.store(true, Ordering::SeqCst);
    backend.hold_watch_start.store(true, Ordering::SeqCst);
    let player = FakePlayer::new(Some(Arc::new(FakeEngine::default())));
    let session = session_with(&backend, &player, "w2");
    let starting = session.clone();
    let task = tokio::spawn(async move { starting.start(1).await });
    for _ in 0..200 {
        if backend.watch_start_entered.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    task.abort();
    let _ = task.await;
    backend.watch_release.notify_one();
    for _ in 0..200 {
        if session.read().watch_started_at().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let started = backend.watch_started.lock().unwrap().clone();
    assert_eq!(session.read().watch_started_at(), started.first().copied());
    assert!(backend.watch_ended.lock().unwrap().is_empty());
    session.stop().await;
    assert_eq!(*backend.watch_ended.lock().unwrap(), started);
}

/// 방송이 잠깐 꺼졌다가(2분 안) 다시 켜지면 패인을 다시 시작한다 — 예전엔 '방송 종료'로 멈춘 채 남았다.
#[tokio::test(start_paused = true)]
async fn brief_close_then_reopen_restarts_the_pane() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "r1");
    session.start(1).await;
    backend.status_closed.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    assert_eq!(session.load_state(), MultiLiveLoadState::Offline);
    backend.status_closed.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    settle_tasks().await;
    assert!(
        session.load_state().is_playing(),
        "{:?}",
        session.load_state()
    );
    assert_eq!(player.starts.lock().unwrap().len(), 2);
}

/// 재생이 먼저 방송 종료를 확인했으면(코디네이터 `StreamEnded`) 다음 상태 폴링을 기다리지 않고 방송 종료로 둔다 — 예전엔 최대 60초
/// (배경 180초) 재생 중으로 남았다. 그 뒤는 폴링이 알아챈 종료와 같다(다시 켜지면 다시 시작).
#[tokio::test(start_paused = true)]
async fn stream_ended_phase_marks_the_pane_offline_without_waiting_for_the_poll() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "r4");
    session.start(1).await;
    assert!(session.load_state().is_playing());
    backend.status_closed.store(true, Ordering::SeqCst);
    player.report_phase(StreamPhase::StreamEnded);
    settle_tasks().await;
    assert_eq!(session.load_state(), MultiLiveLoadState::Offline);
    assert!(session.read().is_offline);
    assert_eq!(player.stops.load(Ordering::SeqCst), 1, "스트림을 세운다");
    assert_eq!(
        backend.poll_status_calls.load(Ordering::SeqCst),
        0,
        "폴링 전에 바뀐다"
    );
    backend.status_closed.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    settle_tasks().await;
    assert!(
        session.load_state().is_playing(),
        "{:?}",
        session.load_state()
    );
    assert_eq!(player.starts.lock().unwrap().len(), 2);
}

/// 2분 넘게 꺼져 재생 정보가 없는 방송 — 오류가 아니라 방송 종료로 두고, 다시 켜지면 시작한다.
#[tokio::test(start_paused = true)]
async fn long_close_waits_offline_and_restarts_on_reopen() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "r2");
    session.start(1).await;
    backend.status_closed.store(true, Ordering::SeqCst);
    backend.closed.lock().unwrap().insert("r2".into());
    backend.plan_error.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    tokio::time::sleep(Duration::from_secs(130)).await;
    settle_tasks().await;
    assert_eq!(
        session.load_state(),
        MultiLiveLoadState::Offline,
        "유예 뒤에도 방송 종료"
    );
    assert!(session.read().has_poll_task(), "꺼진 동안에도 상태를 본다");
    backend.status_closed.store(false, Ordering::SeqCst);
    backend.closed.lock().unwrap().clear();
    backend.plan_error.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(121)).await;
    settle_tasks().await;
    assert!(
        session.load_state().is_playing(),
        "{:?}",
        session.load_state()
    );
    assert_eq!(player.starts.lock().unwrap().len(), 2);
}

/// 다시 시작할 때 정보 받기가 일시 실패해도(오프라인) 돌아오면 다시 시작한다 — 예전엔 오류 카드에 영영 남았다.
#[tokio::test(start_paused = true)]
async fn failed_restart_recovers_when_the_network_returns() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "r3");
    session.start(1).await;
    backend.detail_error.store(true, Ordering::SeqCst);
    session.retry().await;
    settle_tasks().await;
    assert!(
        matches!(session.load_state(), MultiLiveLoadState::Error(_)),
        "{:?}",
        session.load_state()
    );
    assert!(
        session.read().has_poll_task(),
        "실패 뒤에도 상태 폴링이 살아 있다"
    );
    backend.detail_error.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    settle_tasks().await;
    assert!(
        session.load_state().is_playing(),
        "{:?}",
        session.load_state()
    );
}

/// 포커스 → 균등으로 바꾸면 같은 무대 크기로 패인 크기를 다시 낸다 — 예전엔 보조 패인이 포커스 때 좁은 크기(360p 상한)로 남았다.
#[tokio::test(start_paused = true)]
async fn layout_switch_resubmits_pane_geometry() {
    let m = manager();
    let p = panes(2, "geo");
    let id = ids(&p);
    {
        let mut st = m.lock();
        st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
        st.set_grid_layout(true);
        st.apply_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
        st.select_session(id[0], true);
        st.report_stage_size((1920.0, 1080.0));
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    settle_tasks().await;
    let rev = m.read().pane_geometry_revision();
    m.lock()
        .apply_grid_layout_mode(MultiLiveGridLayoutMode::Preset);
    assert!(
        m.read().pane_geometry_revision() > rev,
        "배치를 바꿨는데 패인 크기를 다시 내지 않았다"
    );
}

#[tokio::test]
async fn replace_open_removes_chosen_session_only_after_new_one_is_added() {
    // 라이브 상한이 찬 채 둘러본 채널과 바꾸는 열기 — 새 채널이 꺼졌으면 아무것도 빼지 않고,
    // 들어서면 고른 세션(가장 오래 안 본 세션이 아니어도)을 뺀다.
    let backend = Arc::new(FakeBackend::default());
    backend.closed.lock().unwrap().insert("off".into());
    let ml = MultiLiveSettings {
        max_concurrent_sessions: 4,
        max_live_channels: 4,
        ..MultiLiveSettings::default()
    };
    let (m, _) = live_manager_with(backend, Arc::new(FakePool::default()), ml);
    let live = AddSessionOptions {
        start_immediately: false,
        live_view: true,
        ..AddSessionOptions::default()
    };
    assert!(m.add_session("a", live, None).await.is_new_session());
    assert!(m.add_session("b", live, None).await.is_new_session());
    assert!(m.add_session("x", live, None).await.is_new_session());
    assert!(m.add_session("y", live, None).await.is_new_session());
    let b = m.read().session_for_channel("b").unwrap().id();
    let swap = AddSessionOptions {
        replace_session_id: Some(b),
        ..live
    };
    assert_eq!(
        m.add_session("off", swap, None).await,
        MultiLiveAddSessionResult::NotLive
    );
    assert_eq!(
        m.read().sessions().len(),
        4,
        "꺼진 채널로는 밀어내지 않는다"
    );
    assert!(m.read().session_for_channel("b").is_some());

    assert!(m.add_session("c", swap, None).await.is_new_session());
    let st = m.read();
    let mut channels: Vec<String> = st
        .sessions()
        .iter()
        .map(|s| s.channel_id().to_string())
        .collect();
    channels.sort();
    assert_eq!(channels, ["a", "c", "x", "y"].map(String::from).to_vec());
}

/// 상한 5 를 a·b·w·x·y 로 채운 매니저와 b 를 바꾸는 엄격한 옵션 — 상한은 4 아래로 내려가지 않는다(MAX_SESSIONS).
async fn full_manager() -> (
    Arc<MultiLiveManager>,
    Arc<FakePool>,
    Arc<FakeBackend>,
    AddSessionOptions,
) {
    let backend = Arc::new(FakeBackend::default());
    let pool = Arc::new(FakePool::default());
    let (m, _) = live_manager_with(backend.clone(), pool.clone(), limit(5));
    let open = AddSessionOptions {
        start_immediately: false,
        ..AddSessionOptions::default()
    };
    // 멀티라이브(그리드)로 둔다 — 시청 전환 규칙으로 저절로 밀려나지 않게.
    for id in ["a", "b", "w", "x", "y"] {
        assert!(m.add_session(id, open, None).await.is_new_session());
        m.lock().set_grid_layout(true);
    }
    let b = m.read().session_for_channel("b").unwrap().id();
    let swap = AddSessionOptions {
        replace_session_id: Some(b),
        strict_replace: true,
        ..open
    };
    (Arc::new(m), pool, backend, swap)
}

fn limit(max: i64) -> MultiLiveSettings {
    MultiLiveSettings {
        max_concurrent_sessions: max,
        max_live_channels: 4,
        ..MultiLiveSettings::default()
    }
}

fn set_limit(m: &MultiLiveManager, backend: &Arc<FakeBackend>, max: i64) {
    let settings = Arc::new(FakeSettings { ml: limit(max) });
    m.lock()
        .configure(Some(backend.clone()), Some(settings), None, None, None);
}

fn open_channels(m: &MultiLiveManager) -> Vec<String> {
    let mut out: Vec<String> = m
        .read()
        .sessions()
        .iter()
        .map(|s| s.channel_id().to_string())
        .collect();
    out.sort();
    out
}

#[tokio::test]
async fn strict_replace_swaps_only_the_chosen_session() {
    let (m, _, backend, swap) = full_manager().await;
    backend.closed.lock().unwrap().insert("off".into());
    assert_eq!(
        m.add_session("off", swap, None).await,
        MultiLiveAddSessionResult::NotLive
    );
    assert_eq!(open_channels(&m), ["a", "b", "w", "x", "y"]);
    assert!(m.add_session("c", swap, None).await.is_new_session());
    assert_eq!(open_channels(&m), ["a", "c", "w", "x", "y"]);
    // 고른 세션이 이미 닫혔다 — 다른 세션을 대신 닫지도, 새로 넣지도 않는다
    assert_eq!(
        m.add_session("d", swap, None).await,
        MultiLiveAddSessionResult::ReplaceTargetGone
    );
    assert_eq!(open_channels(&m), ["a", "c", "w", "x", "y"]);
}

#[tokio::test]
async fn strict_replace_keeps_unrelated_sessions_when_the_target_closes_midway() {
    for strict in [true, false] {
        let (m, pool, backend, swap) = full_manager().await;
        let swap = AddSessionOptions {
            strict_replace: strict,
            ..swap
        };
        pool.hold_acquire.store(true, Ordering::SeqCst);
        let job = tokio::spawn({
            let m = m.clone();
            async move { m.add_session("c", swap, None).await }
        });
        pool.acquire_entered.notified().await;
        // 엔진을 기다리는 사이 고른 세션을 닫고 다른 채널이 그 자리를 채운다
        let target = swap.replace_session_id.unwrap();
        m.remove_session(target).await;
        let plain = AddSessionOptions {
            replace_session_id: None,
            strict_replace: false,
            ..swap
        };
        // 추가하는 중인 채널도 자리를 차지하므로 상한을 잠시 넓혀 채운다
        set_limit(&m, &backend, 6);
        assert!(m.add_session("z", plain, None).await.is_new_session());
        set_limit(&m, &backend, 5);
        let released = pool.released.load(Ordering::SeqCst);
        pool.acquire_release.notify_one();
        let result = job.await.unwrap();
        if strict {
            assert_eq!(result, MultiLiveAddSessionResult::ReplaceTargetGone);
            assert_eq!(open_channels(&m), ["a", "w", "x", "y", "z"]);
            assert_eq!(
                pool.released.load(Ordering::SeqCst),
                released + 1,
                "받아 둔 엔진을 돌려준다"
            );
        } else {
            // 자동 바꾸기는 예전 그대로 — 자리를 만들려고 가장 오래 안 본 세션을 닫는다
            assert!(result.is_new_session());
            assert_eq!(open_channels(&m).len(), 5);
            assert!(open_channels(&m).contains(&"c".to_string()));
        }
    }
}

#[tokio::test]
async fn strict_replace_loses_nothing_when_the_limit_changes_midway() {
    for (max, expect) in [
        (4, vec!["a", "b", "w", "x", "y"]), // 줄었다 — 넣지 못하고 모두 그대로
        (6, vec!["a", "b", "c", "w", "x", "y"]), // 늘었다 — 닫을 까닭이 없다
    ] {
        let (m, pool, backend, swap) = full_manager().await;
        pool.hold_acquire.store(true, Ordering::SeqCst);
        let job = tokio::spawn({
            let m = m.clone();
            async move { m.add_session("c", swap, None).await }
        });
        pool.acquire_entered.notified().await;
        set_limit(&m, &backend, max);
        pool.acquire_release.notify_one();
        let result = job.await.unwrap();
        assert_eq!(result.is_new_session(), max == 6, "{result:?}");
        assert_eq!(open_channels(&m), expect);
    }
}

/// 자동 재시작 중 스트림 시작이 한 번 실패해도(매니페스트 시간 초과) 상태 폴링이 살아 있어 다시 시작한다 —
/// 예전엔 폴링이 끊긴 채 오류 카드에 영영 남았다.
#[tokio::test(start_paused = true)]
async fn failed_stream_start_keeps_polling_and_recovers() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "r4");
    session.start(1).await;
    player.fail_starts.store(1, Ordering::SeqCst);
    session.retry().await;
    settle_tasks().await;
    assert!(
        matches!(session.load_state(), MultiLiveLoadState::Error(_)),
        "{:?}",
        session.load_state()
    );
    assert!(
        session.read().has_poll_task(),
        "시작 실패 뒤에도 상태 폴링이 살아 있다"
    );
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    settle_tasks().await;
    assert!(
        session.load_state().is_playing(),
        "{:?}",
        session.load_state()
    );
    assert_eq!(player.starts.lock().unwrap().len(), 3);
}

/// 시작 실패 뒤 첫 확인은 5초 — 예전엔 평소 상태 폴링(60초)을 다 기다려, 회선이 곧 돌아와도 오류 화면에 1분 가까이 남았다.
/// 실패가 이어지면 간격이 늘고, 그동안 스냅샷은 '곧 스스로 다시 연결한다'(auto_retry)를 알린다.
#[tokio::test(start_paused = true)]
async fn failed_start_retries_soon_with_backoff() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "r6");
    player.fail_starts.store(2, Ordering::SeqCst);
    session.start(1).await;
    assert!(session.snapshot().auto_retry);
    tokio::time::sleep(Duration::from_secs(4)).await;
    settle_tasks().await;
    assert_eq!(player.starts.lock().unwrap().len(), 1);
    tokio::time::sleep(Duration::from_secs(2)).await;
    settle_tasks().await;
    assert_eq!(player.starts.lock().unwrap().len(), 2, "5초 뒤 첫 재시도");
    assert!(session.snapshot().auto_retry);
    tokio::time::sleep(Duration::from_secs(7)).await;
    settle_tasks().await;
    assert_eq!(player.starts.lock().unwrap().len(), 2, "두 번째는 10초");
    tokio::time::sleep(Duration::from_secs(5)).await;
    settle_tasks().await;
    assert_eq!(player.starts.lock().unwrap().len(), 3);
    assert!(session.load_state().is_playing());
    assert!(!session.snapshot().auto_retry);
}

/// 선택하지 않은 패인도 화면에 보인다 — 시작에 실패하면 3분(비선택 상태 확인 주기)이 아니라 5초 뒤부터 다시 연다.
#[tokio::test(start_paused = true)]
async fn failed_start_of_an_unselected_pane_retries_soon() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "r8");
    session.set_background_mode(true);
    player.fail_starts.store(1, Ordering::SeqCst);
    session.start(1).await;
    assert!(session.is_background());
    assert!(session.snapshot().auto_retry);
    tokio::time::sleep(Duration::from_secs(6)).await;
    settle_tasks().await;
    assert_eq!(player.starts.lock().unwrap().len(), 2, "5초 뒤 첫 재시도");
    assert!(session.load_state().is_playing());
}

/// 멈춰 둔 오류 패인은 스스로 다시 연결하지 않으므로 그렇게 알리지도 않는다.
#[tokio::test(start_paused = true)]
async fn held_failed_start_does_not_announce_auto_retry() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "r7");
    player.fail_starts.store(1, Ordering::SeqCst);
    session.start(1).await;
    session.set_user_paused_hold(true);
    assert!(!session.snapshot().auto_retry);
    tokio::time::sleep(Duration::from_secs(30)).await;
    settle_tasks().await;
    assert_eq!(player.starts.lock().unwrap().len(), 1);
}

/// 늘 실패하는 시작은 예산(10번)까지만 다시 연다 — 1분마다 끝없이 매니페스트를 다시 받지 않는다.
#[tokio::test(start_paused = true)]
async fn failing_stream_start_retries_stop_at_budget() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "r5");
    player.fail_starts.store(usize::MAX, Ordering::SeqCst);
    session.start(1).await;
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_secs(61)).await;
        settle_tasks().await;
    }
    let starts = player.starts.lock().unwrap().len();
    assert_eq!(starts, 1 + 10, "첫 시작 + 예산 10번");
    assert_eq!(
        session.load_state(),
        MultiLiveLoadState::Error("자동 재연결을 멈췄습니다".into())
    );
    assert!(!session.snapshot().auto_retry, "더는 스스로 열지 않는다");
    // 사람이 다시 시도하면 예산이 새로 생긴다.
    session.retry().await;
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    assert!(player.starts.lock().unwrap().len() >= starts + 2);
}

/// 한 채널 크게 — 감춘 패인은 로딩을 멈추고(들리는 패인은 이어 감) 키운 패인은 무대 크기를 받는다. 예전엔 화면에서만
/// 감춰 네 패인이 모두 그리드 크기로 받고 디코딩했다.
#[test]
fn zoomed_single_pane_suspends_hidden_panes_and_takes_the_stage_size() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    st.set_grid_layout(true);
    st.select_session(p[2].session.id(), true);
    assert_eq!(suspended(&p), vec![false; 4], "확대 전에는 모두 디코딩");
    st.set_zoom_session(Some(p[2].session.id()));
    assert_eq!(st.zoom_session_id(), Some(p[2].session.id()));
    assert_eq!(
        suspended(&p),
        vec![true, true, false, true],
        "감춘 세 패인은 멈춘다(디코딩 4 → 1)"
    );
    let size = |st: &cview_app_core::viewmodels::multi_live::manager::ManagerState, i: usize| {
        let u = st.pane_size_updates(1920, 1080);
        let u = u
            .iter()
            .find(|u| u.session_id == p[i].session.id())
            .unwrap();
        (u.width, u.height)
    };
    assert_eq!(size(&st, 2), (1920, 1080), "키운 패인은 무대 전체");
    assert_eq!(size(&st, 0), (0, 0));
    // 여러 소리로 감춘 패인 소리를 켜 두었으면 그 패인은 소리를 위해 작게 이어 간다.
    st.toggle_multi_audio_mode();
    st.toggle_session_audio(p[0].session.id());
    st.reconcile_decode_budget();
    assert_eq!(suspended(&p), vec![false, true, false, true]);
    assert_eq!(size(&st, 0), (854, 480));
    st.set_zoom_session(None);
    assert_eq!(suspended(&p), vec![false; 4], "풀면 모두 다시 디코딩");
}

/// 확대는 멀티라이브 그리드에서만 — 라이브 단독 보기로 넘어가면 풀리고, 닫힌 세션으로는 걸리지 않는다.
#[test]
fn zoom_is_cleared_outside_the_grid_and_ignores_closed_sessions() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    st.set_grid_layout(true);
    st.set_zoom_session(Some(Uuid::new_v4()));
    assert_eq!(st.zoom_session_id(), None);
    assert_eq!(suspended(&p), vec![false; 4]);
    st.set_zoom_session(Some(p[0].session.id()));
    assert!(suspended(&p)[1]);
    st.set_grid_layout(false);
    assert_eq!(
        st.zoom_session_id(),
        None,
        "단독 보기로 넘어가면 확대를 푼다"
    );
    assert!(!suspended(&p)[1], "확대로 멈춘 패인을 되살린다");
}

/// [56차 R] 확대 요청 순번 — 해제가 먼저 적용된 뒤 늦게 닿은 옛 확대 요청은 버린다(감사 1645-P01). 예전엔 늦은 확대가
/// 덮어 확대가 남고, 그리드에 다시 보이는 보조 패인이 확대 중 디코드 규칙에 묶여 멈췄다.
#[test]
fn stale_zoom_request_does_not_override_newer_unzoom() {
    let (m, p) = decode_setup();
    let mut st = m.lock();
    st.set_grid_layout(true);
    let a = p[2].session.id();
    // 화면 순서: 확대(1) → 해제(2). Rust 에는 해제가 먼저 닿는다.
    assert!(st.set_zoom_session_seq(None, 2));
    assert!(
        !st.set_zoom_session_seq(Some(a), 1),
        "옛 순번의 확대는 버린다"
    );
    assert_eq!(st.zoom_session_id(), None, "확대가 남지 않는다");
    assert_eq!(st.zoom_request_seq(), 2, "적용 순번은 해제의 것");
    assert_eq!(suspended(&p), vec![false; 4], "보조 패인은 계속 디코딩");
    // 더 새 순번은 적용하고, 같은 순번 재전송도 같은 결과로 받는다.
    assert!(st.set_zoom_session_seq(Some(a), 3));
    assert_eq!(st.zoom_session_id(), Some(a));
    assert!(st.set_zoom_session_seq(Some(a), 3));
    assert!(suspended(&p)[1]);
    assert!(st.set_zoom_session_seq(None, 4));
    assert_eq!(suspended(&p), vec![false; 4]);
}

/// [56차 R] 무대 크기 보고 하나는 패인 크기를 한 번만 낸다(감사 1427-P02) — 예전엔 명령의 즉시 갱신(반올림)과 200ms 뒤
/// 예약 갱신(버림)이 1px 다른 크기를 두 번 냈다. 무대 크기가 그대로여도 다시 보고하면 패인 크기는 다시 낸다.
#[tokio::test(start_paused = true)]
async fn stage_size_report_submits_pane_geometry_once() {
    let m = manager();
    let p = panes(2, "stage-once");
    {
        let mut st = m.lock();
        st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
        st.set_grid_layout(true);
        st.apply_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
        st.select_session(p[0].session.id(), true);
    }
    let rev = m.read().pane_geometry_revision();
    m.lock().apply_stage_size(1253.75, 753.75, None);
    tokio::time::sleep(Duration::from_millis(500)).await;
    settle_tasks().await;
    assert_eq!(
        m.read().pane_geometry_revision(),
        rev + 1,
        "보고 한 번에 제출 한 번"
    );
    m.lock().select_session(p[1].session.id(), true);
    let rev = m.read().pane_geometry_revision();
    m.lock().apply_stage_size(1253.75, 753.75, None);
    assert_eq!(
        m.read().pane_geometry_revision(),
        rev + 1,
        "같은 무대 크기라도 다시 보고하면 패인 크기를 낸다(선택이 바뀌었을 수 있다)"
    );
}

/// 무대 크기 보고 — NaN·무한대·음수·터무니없이 큰 값은 버린다. 예전엔 NaN 이 `<= 0` 비교를 지나 무대 크기로 남았고,
/// 무한대는 패인 크기를 i64 최대값으로 만들었다.
#[test]
fn non_finite_stage_sizes_are_ignored() {
    let m = manager();
    let p = panes(2, "stage-bad");
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_grid_layout(true);
    for (w, h) in [
        (f64::NAN, 600.0),
        (800.0, f64::NAN),
        (f64::INFINITY, 600.0),
        (800.0, f64::INFINITY),
        (-800.0, 600.0),
        (1e12, 600.0),
    ] {
        st.apply_stage_size(w, h, None);
        assert_eq!(st.last_reported_stage_size(), None, "{w}×{h} 를 받았다");
    }
    st.apply_stage_size(1600.0, 900.0, None);
    assert_eq!(st.last_reported_stage_size(), Some((1600.0, 900.0)));
    assert!(!policy::is_valid_stage_size(f64::INFINITY, 1.0));
    assert!(policy::is_valid_stage_size(7680.0, 4320.0));
}

/// [56차 R] 포커스 맞바꾸기는 레이아웃 선호를 한 번만 읽는다(감사 1343-C05) — 세션 순서는 저장 대상이 아니라 두 번째 저장은
/// 같은 파일을 다시 읽어 비교만 했다.
#[test]
fn focus_swap_reads_layout_prefs_once() {
    let prefs = Arc::new(MemoryLayoutPrefsStore::default());
    let m = manager_with(Arc::new(FakePool::default()), prefs.clone());
    let p = [pane("sv-A"), pane("sv-B"), pane("sv-C")];
    let id = |i: usize| p[i].session.id();
    let mut st = m.lock();
    st.set_sessions(p.iter().map(|x| x.session.clone()).collect());
    st.set_selected_session_id(Some(id(0)));
    st.set_grid_layout(true);
    st.set_grid_layout_mode(MultiLiveGridLayoutMode::Focus);
    st.set_focus_main_session_id(Some(id(0)));
    st.save_state();
    let (reads, writes) = (prefs.read_count(), prefs.write_count());
    st.select_session_from_pane(id(2));
    let order: Vec<_> = st.sessions().iter().map(|x| x.id()).collect();
    assert_eq!(order, vec![id(2), id(1), id(0)], "맞바꾸기는 그대로");
    assert_eq!(prefs.read_count() - reads, 1, "맞바꾸기 한 번에 읽기 한 번");
    assert_eq!(prefs.write_count(), writes, "같은 값이면 쓰지 않는다");
}

/// 사람이 멈춘 패인은 50분 주기 URL 재취득을 미룬다 — 예전엔 새 스트림을 열어 저절로 다시 재생(소리 포함)했다.
/// 다시 재생하면 1분 안에 미뤄 둔 재취득을 한다.
#[tokio::test(start_paused = true)]
async fn paused_pane_defers_proactive_refresh_until_it_plays_again() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "p1");
    session.start(1).await;
    assert_eq!(player.starts.lock().unwrap().len(), 1);
    *player.phase.lock().unwrap() = StreamPhase::Paused;
    for _ in 0..70 {
        tokio::time::sleep(Duration::from_secs(60)).await;
        settle_tasks().await;
    }
    assert_eq!(
        player.starts.lock().unwrap().len(),
        1,
        "멈춘 동안(70분) 다시 열지 않는다"
    );
    *player.phase.lock().unwrap() = StreamPhase::Playing;
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    assert_eq!(
        player.starts.lock().unwrap().len(),
        2,
        "다시 재생하면 재취득"
    );
}

/// 멈춘 패인은 엔진 오류 주기 확인으로 다시 시작하지 않는다.
#[tokio::test(start_paused = true)]
async fn paused_pane_is_not_restarted_by_the_engine_health_poll() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "p2");
    session.start(1).await;
    *player.phase.lock().unwrap() = StreamPhase::Paused;
    for _ in 0..5 {
        tokio::time::sleep(Duration::from_secs(61)).await;
        settle_tasks().await;
    }
    assert_eq!(player.starts.lock().unwrap().len(), 1);
    // 오류 단계는 예전처럼 두 번 확인한 뒤 다시 시작한다.
    *player.phase.lock().unwrap() = StreamPhase::Error("x".into());
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_secs(61)).await;
        settle_tasks().await;
    }
    assert_eq!(player.starts.lock().unwrap().len(), 2);
}

/// 29차: 사람이 멈춰 둔 패인은 방송이 끝났다 다시 켜져도 저절로 다시 재생하지 않는다 — '이어 보기'(resume_held)로 기다리고,
/// 다시 재생하면 그때 다시 시작한다. 예전엔 `stop_stream` 이 코디네이터의 멈춤을 지워 소리까지 저절로 났다.
#[tokio::test(start_paused = true)]
async fn paused_pane_stays_paused_when_ended_stream_reopens() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "p29");
    session.start(1).await;
    assert_eq!(player.starts.lock().unwrap().len(), 1);
    session.set_user_paused_hold(true);
    // 꺼짐 → 2분 유예(다시 열지 않음) → 다시 켜짐
    backend.status_closed.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    assert_eq!(session.load_state(), MultiLiveLoadState::Offline);
    tokio::time::sleep(Duration::from_secs(130)).await;
    settle_tasks().await;
    assert_eq!(
        player.starts.lock().unwrap().len(),
        1,
        "유예가 지나도 멈춘 패인은 다시 열지 않는다"
    );
    backend.status_closed.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    settle_tasks().await;
    assert_eq!(
        player.starts.lock().unwrap().len(),
        1,
        "다시 켜져도 저절로 재생하지 않는다"
    );
    assert_eq!(session.load_state(), MultiLiveLoadState::Offline);
    assert!(session.snapshot().resume_held, "'이어 보기'를 기다린다");
    assert!(
        session.read().has_poll_task(),
        "기다리는 동안에도 상태를 본다"
    );
    // 또 꺼지면 '이어 보기'를 거둔다
    backend.status_closed.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    assert!(!session.snapshot().resume_held);
    backend.status_closed.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    assert!(session.snapshot().resume_held);
    // 사람이 다시 재생 → 다시 시작
    session.set_user_paused_hold(false);
    settle_tasks().await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    settle_tasks().await;
    assert!(
        session.load_state().is_playing(),
        "{:?}",
        session.load_state()
    );
    assert_eq!(player.starts.lock().unwrap().len(), 2);
    assert!(!session.snapshot().resume_held);
}

/// 29차: 멈추지 않은 패인·다시 재생한 패인은 예전처럼 다시 켜지면 저절로 이어 본다.
#[tokio::test(start_paused = true)]
async fn unpaused_pane_still_restarts_on_reopen() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "p29b");
    session.start(1).await;
    session.set_user_paused_hold(true);
    session.set_user_paused_hold(false);
    backend.status_closed.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    backend.status_closed.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    settle_tasks().await;
    assert!(
        session.load_state().is_playing(),
        "{:?}",
        session.load_state()
    );
    assert_eq!(player.starts.lock().unwrap().len(), 2);
    assert!(!session.snapshot().resume_held);
}

/// 폴링 한 번(61초)과 자동 재시작이 끝날 시간을 보낸다.
async fn one_poll() {
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
}

/// 자동 종료는 이미 끝난 방송의 패인도 멈춘다 — 방송이 꺼진 **뒤에** 멈춤이 와도 다시 켜질 때 저절로 재생하지 않는다.
#[tokio::test(start_paused = true)]
async fn pane_held_after_the_stream_ended_waits_on_reopen() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "h1");
    session.start(1).await;
    backend.status_closed.store(true, Ordering::SeqCst);
    one_poll().await;
    assert_eq!(session.load_state(), MultiLiveLoadState::Offline);
    session.set_user_paused_hold(true);
    tokio::time::sleep(Duration::from_secs(130)).await;
    settle_tasks().await;
    backend.status_closed.store(false, Ordering::SeqCst);
    one_poll().await;
    one_poll().await;
    assert_eq!(player.starts.lock().unwrap().len(), 1);
    assert!(session.snapshot().resume_held, "'이어 보기'를 기다린다");
}

/// 시작에 실패해 오류 카드에 있는 패인을 멈추면 상태 폴링이 다시 열지 않는다(재시도 예산도 그대로) — 예전엔 자동 종료 뒤 자는 동안
/// 저절로 다시 재생했다. 멈춤이 풀리면 다음 폴이 다시 시작한다.
#[tokio::test(start_paused = true)]
async fn held_failed_start_waits_until_released() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "h2");
    player.fail_starts.store(1, Ordering::SeqCst);
    session.start(1).await;
    let failed = session.load_state();
    assert!(matches!(failed, MultiLiveLoadState::Error(_)), "{failed:?}");
    session.set_user_paused_hold(true);
    for _ in 0..12 {
        one_poll().await;
    }
    assert_eq!(
        player.starts.lock().unwrap().len(),
        1,
        "멈춘 동안 열지 않는다"
    );
    assert_eq!(session.load_state(), failed, "예산을 쓰지 않는다");
    assert!(session.read().has_poll_task());
    session.set_user_paused_hold(false);
    one_poll().await;
    assert!(
        session.load_state().is_playing(),
        "{:?}",
        session.load_state()
    );
    assert_eq!(player.starts.lock().unwrap().len(), 2);
}

/// 네트워크가 돌아와 앱이 스스로 다시 연결해도 멈춰 둔 오류 패인은 그대로 둔다. 사람이 누르면 연다.
#[tokio::test(start_paused = true)]
async fn automatic_retry_leaves_held_pane_alone() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "h3");
    player.fail_starts.store(1, Ordering::SeqCst);
    session.start(1).await;
    session.set_user_paused_hold(true);
    session.retry_unless_held().await;
    assert_eq!(player.starts.lock().unwrap().len(), 1);
    assert!(session.read().user_paused_hold());
    session.set_user_paused_hold(false);
    session.retry_unless_held().await;
    assert_eq!(player.starts.lock().unwrap().len(), 2);
    assert!(session.load_state().is_playing());
    session.set_user_paused_hold(true);
    session.retry().await;
    assert_eq!(player.starts.lock().unwrap().len(), 3, "사람이 누른 길");
    assert!(!session.read().user_paused_hold());
}

/// 재생하다 오류로 끝난 패인(엔진 단계 Error)도 멈춰 두면 엔진 오류 확인이 다시 시작하지 않는다.
#[tokio::test(start_paused = true)]
async fn held_errored_pane_is_not_restarted_by_the_engine_health_poll() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "h3");
    session.start(1).await;
    *player.phase.lock().unwrap() = StreamPhase::Error("x".into());
    session.set_user_paused_hold(true);
    // 60분 — 50~55분마다 도는 주소 재취득도 멈춘 패인을 열지 않는다.
    for _ in 0..60 {
        one_poll().await;
    }
    assert_eq!(player.starts.lock().unwrap().len(), 1);
    session.set_user_paused_hold(false);
    for _ in 0..3 {
        one_poll().await;
    }
    assert_eq!(player.starts.lock().unwrap().len(), 2);
}

/// 방송 중 바뀐 제목은 상태 폴링이 반영한다 — 예전엔 세션이 다시 시작될 때까지 옛 제목이 남았다. 제목이 없는 응답은 앞 제목을
/// 지우지 않고, 제목 때문에 다시 시작하지 않는다.
#[tokio::test(start_paused = true)]
async fn poll_updates_the_live_title() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "t1");
    session.start(1).await;
    one_poll().await;
    assert_eq!(session.snapshot().live_title, "t1 방송", "None 이면 그대로");
    *backend.status_title.lock().unwrap() = Some("2부 시작".into());
    one_poll().await;
    assert_eq!(session.snapshot().live_title, "2부 시작");
    assert!(
        matches!(session.load_state(), MultiLiveLoadState::Playing { live_title, .. } if live_title == "2부 시작"),
        "{:?}",
        session.load_state()
    );
    *backend.status_title.lock().unwrap() = None;
    one_poll().await;
    assert_eq!(session.snapshot().live_title, "2부 시작");
    assert_eq!(player.starts.lock().unwrap().len(), 1);
}

/// 열린 방송인데 재생 정보가 잠깐 비어 시작하지 못해도 상태 폴링이 다시 시작한다 — 예전엔 이 갈래만 폴링이 없어 오류 카드에
/// 영영 남았다.
#[tokio::test(start_paused = true)]
async fn plan_failure_on_an_open_stream_keeps_polling_and_recovers() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "n1");
    backend.plan_error.store(true, Ordering::SeqCst);
    session.start(1).await;
    assert!(matches!(session.load_state(), MultiLiveLoadState::Error(_)));
    assert!(session.read().has_poll_task(), "실패 뒤에도 상태를 본다");
    backend.plan_error.store(false, Ordering::SeqCst);
    one_poll().await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    settle_tasks().await;
    assert!(
        session.load_state().is_playing(),
        "{:?}",
        session.load_state()
    );
    assert_eq!(player.starts.lock().unwrap().len(), 1);
}

/// 재생 정보가 계속 비면 예산(10번)에서 멈춘다.
#[tokio::test(start_paused = true)]
async fn plan_failure_retries_stop_at_budget() {
    let backend = Arc::new(FakeBackend::default());
    let player = FakePlayer::new(None);
    let session = session_with(&backend, &player, "n2");
    backend.plan_error.store(true, Ordering::SeqCst);
    session.start(1).await;
    for _ in 0..30 {
        one_poll().await;
    }
    // 첫 시작은 미리 받은 정보를 쓴다 — 상세 요청은 재시도 횟수와 같다.
    assert_eq!(backend.detail_calls.load(Ordering::SeqCst), 10);
    assert_eq!(
        session.load_state(),
        MultiLiveLoadState::Error("자동 재연결을 멈췄습니다".into())
    );
}

/// 성인 방송은 인증 없이는 다시 물어도 풀리지 않는다 — 폴링하지 않고 까닭 문구를 남긴다.
#[tokio::test(start_paused = true)]
async fn adult_plan_failure_keeps_its_reason_without_polling() {
    let backend = Arc::new(FakeBackend::default());
    let mut info = live("n3", LiveStatus::Open);
    info.adult = true;
    let session = MultiLiveSession::with_live_info(
        "n3",
        "이름",
        None,
        info,
        backend.clone(),
        FakePlayer::new(None),
        Arc::new(FakeChat::default()),
    );
    backend.plan_error.store(true, Ordering::SeqCst);
    session.start(1).await;
    assert!(!session.read().has_poll_task());
    for _ in 0..3 {
        one_poll().await;
    }
    assert_eq!(backend.detail_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        session.load_state(),
        MultiLiveLoadState::Error("HLS 스트림 URL을 찾을 수 없습니다.".into())
    );
}

/// 30차: '모두 다시 연결'은 패인을 하나씩 기다리지 않는다 — 앞 패인의 방송 정보 받기가 매달려도 뒤 패인은 곧바로(조금 띄워)
/// 다시 연다. 예전엔 명령이 패인마다 `retry().await` 해, 뒤 패인은 앞 패인이 시간 제한에 걸릴 때까지 시작조차 하지 않았다.
#[tokio::test(start_paused = true)]
async fn retry_all_does_not_wait_for_a_stuck_pane() {
    let stuck_backend = Arc::new(FakeBackend::default());
    let ok_backend = Arc::new(FakeBackend::default());
    let stuck_player = FakePlayer::new(None);
    let ok_player = FakePlayer::new(None);
    let stuck = session_with(&stuck_backend, &stuck_player, "r30-stuck");
    let ok = session_with(&ok_backend, &ok_player, "r30-ok");
    stuck.start(1).await;
    ok.start(1).await;
    let m = manager();
    m.lock().set_sessions(vec![stuck.clone(), ok.clone()]);
    stuck_backend.hang.store(true, Ordering::SeqCst);
    let job = {
        let m = m.clone();
        tokio::spawn(async move { m.retry_all().await })
    };
    tokio::time::sleep(Duration::from_secs(1)).await;
    settle_tasks().await;
    assert_eq!(
        ok_player.starts.lock().unwrap().len(),
        2,
        "뒤 패인은 앞 패인을 기다리지 않고 다시 연다"
    );
    assert!(ok.load_state().is_playing(), "{:?}", ok.load_state());
    assert_eq!(
        stuck_player.starts.lock().unwrap().len(),
        1,
        "매달린 패인은 아직 방송 정보를 기다린다"
    );
    assert!(!job.is_finished());
    stuck_backend.hang.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(61)).await;
    settle_tasks().await;
    job.await.unwrap();
    assert_eq!(stuck_player.starts.lock().unwrap().len(), 2);
}
