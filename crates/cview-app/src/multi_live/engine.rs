//! 패인 엔진([`PaneEngine`])과 슬롯 엔진 풀([`PanePool`]).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cview_app_core::viewmodels::multi_live::deps::{
    MultiLiveEnginePool, MultiLiveHlsEngine, SharedHlsEngine,
};
use cview_core::models::settings_ui::MultiLiveSettings;
use cview_core::protocols::PlayerEngineProtocol;
use cview_player::hlsjs::JsCommand;
use cview_player::hlsjs::network_metrics::StreamTransferSample;
use cview_player::policy::SessionTier;

use super::{SlotCommandSink, lock, same_object};
use crate::engine::{CommandSink, WebViewHlsEngine};
use crate::state::PLAYER_PROFILE;

// MARK: - 엔진

/// 매니저가 패인 엔진에 건 화질·버퍼 상한.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct PaneCaps {
    max_height: i64,
    max_bitrate_kbps: i64,
}

/// 슬롯 번호가 붙은 WebView hls.js 엔진.
pub struct PaneEngine {
    pub(super) slot: u32,
    pub(super) engine: Arc<WebViewHlsEngine>,
    caps: Mutex<PaneCaps>,
    playback_desired: AtomicBool,
    /// 정지 이유 두 가지 — 숨김 단계(`SessionTier::Hidden`)와 매니저 정지(디코드 예산·메뉴 이탈).
    /// 둘 중 하나라도 남아 있으면 정지를 유지한다: 한쪽의 재개가 다른 쪽 정지를 풀면 숨은 패인이 다시 받아 온다.
    tier_suspended: AtomicBool,
    manager_suspended: AtomicBool,
}

impl PaneEngine {
    pub(super) fn new(slot: u32, sink: SlotCommandSink) -> Self {
        let command: CommandSink = Arc::new(move |call| sink(slot, call));
        Self {
            slot,
            engine: Arc::new(WebViewHlsEngine::new(command, PLAYER_PROFILE, false)),
            caps: Mutex::new(PaneCaps::default()),
            playback_desired: AtomicBool::new(true),
            tier_suspended: AtomicBool::new(false),
            manager_suspended: AtomicBool::new(false),
        }
    }

    pub fn slot(&self) -> u32 {
        self.slot
    }

    pub fn engine(&self) -> &Arc<WebViewHlsEngine> {
        &self.engine
    }

    /// 매니저가 마지막으로 건 높이 상한(0 = 없음).
    pub fn max_height_cap(&self) -> i64 {
        lock(&self.caps).max_height
    }

    fn send_caps(&self, caps: PaneCaps) {
        self.engine
            .set_managed_quality_caps(caps.max_height, caps.max_bitrate_kbps);
    }

    /// 풀로 돌아올 때 — 재생을 멈추고 상한을 푼다.
    fn reset(&self) {
        PlayerEngineProtocol::stop(self.engine.as_ref());
        *lock(&self.caps) = PaneCaps::default();
        self.engine.set_managed_quality_caps(0, 0);
        self.engine.clear_suspend_intent();
        self.playback_desired.store(true, Ordering::SeqCst);
        self.tier_suspended.store(false, Ordering::SeqCst);
        self.manager_suspended.store(false, Ordering::SeqCst);
    }
}

impl MultiLiveHlsEngine for PaneEngine {
    fn is_playing(&self) -> bool {
        PlayerEngineProtocol::is_playing(self.engine.as_ref())
    }
    fn is_suspend_intent_active(&self) -> bool {
        PlayerEngineProtocol::is_suspend_intent_active(self.engine.as_ref())
    }
    fn is_in_error_state(&self) -> bool {
        PlayerEngineProtocol::is_in_error_state(self.engine.as_ref())
    }
    fn is_loading_suspended(&self) -> bool {
        PlayerEngineProtocol::is_suspend_intent_active(self.engine.as_ref())
    }
    fn is_playback_desired(&self) -> bool {
        self.playback_desired.load(Ordering::SeqCst)
    }
    // 대역폭 틱마다 패인당 다섯 번 불린다 — 스냅샷 전체(전송 표본 최대 128건)를 매번 복제하지 않고 필요한 값만.
    fn buffer_ahead_seconds(&self) -> f64 {
        self.engine.read_snapshot(|s| s.buffer_ahead_seconds)
    }
    fn current_bitrate(&self) -> f64 {
        self.engine.read_snapshot(|s| s.bitrate)
    }
    fn rate(&self) -> f64 {
        self.engine.read_snapshot(|s| f64::from(s.rate))
    }
    fn transfers(&self) -> Vec<StreamTransferSample> {
        self.engine.read_snapshot(|s| s.transfers.clone())
    }
    fn measured_segment_duration(&self) -> f64 {
        self.engine.read_snapshot(|s| s.segment_duration)
    }
    fn force_highest_quality(&self) -> bool {
        use cview_app_core::viewmodels::player::engine::LivePlayerEngine;
        LivePlayerEngine::force_highest_quality(self.engine.as_ref())
    }
    fn forced_height_active(&self) -> bool {
        false
    }
    fn max_adaptive_height(&self) -> i64 {
        lock(&self.caps).max_height
    }
    fn max_adaptive_bitrate(&self) -> i64 {
        lock(&self.caps).max_bitrate_kbps
    }
    fn set_max_resolution_height(&self, height: i64) {
        let caps = {
            let mut c = lock(&self.caps);
            if c.max_height == height {
                return;
            }
            c.max_height = height;
            *c
        };
        tracing::debug!(slot = self.slot, height, "멀티라이브 패인 높이 상한");
        self.send_caps(caps);
    }
    fn set_max_bitrate(&self, kbps: i64) {
        let caps = {
            let mut c = lock(&self.caps);
            if c.max_bitrate_kbps == kbps {
                return;
            }
            c.max_bitrate_kbps = kbps;
            *c
        };
        self.send_caps(caps);
    }
    /// 원본 GPU 렌더 단계 — 이 앱에서는 숨김(메뉴 이탈 뒤 해제)만 의미가 있다: 로딩을 멈추고(뒤 버퍼 유지),
    /// 보이는 단계로 돌아오면 그 정지만 푼다.
    fn set_gpu_render_tier(&self, tier: SessionTier) {
        if tier == SessionTier::Hidden {
            if !self.tier_suspended.swap(true, Ordering::SeqCst) {
                self.engine.suspend_loading();
            }
        } else if self.tier_suspended.swap(false, Ordering::SeqCst)
            && !self.manager_suspended.load(Ordering::SeqCst)
        {
            self.engine.resume_loading();
        }
    }
    fn set_video_surface_visible(&self, _visible: bool) {}
    fn pause(&self) {
        self.playback_desired.store(false, Ordering::SeqCst);
        PlayerEngineProtocol::pause(self.engine.as_ref());
    }
    fn resume(&self) {
        self.playback_desired.store(true, Ordering::SeqCst);
        PlayerEngineProtocol::resume(self.engine.as_ref());
    }
    fn resume_loading(&self) {
        self.manager_suspended.store(false, Ordering::SeqCst);
        if !self.tier_suspended.load(Ordering::SeqCst) {
            self.engine.resume_loading();
        }
    }
    fn suspend_loading(&self) {
        self.manager_suspended.store(true, Ordering::SeqCst);
        self.engine.suspend_loading();
    }
    fn set_buffer_caps(&self, max_len: f64, max_max_len: f64, max_size: i64, back_len: f64) {
        self.engine.send(JsCommand::SetBufferCaps {
            max_len,
            max_max_len,
            max_size,
            back_len,
        });
    }
    /// 페이지가 다음 한 장을 칠하면(또는 3초 뒤) `surfaceFirstFrame` 을 보낸다.
    fn arm_surface_presented_probe(&self) {
        self.engine.send(JsCommand::NoteSurfaceShown);
    }
    fn reset_retries(&self) {
        PlayerEngineProtocol::reset_retries(self.engine.as_ref());
    }
}

// MARK: - 엔진 풀

/// 슬롯 엔진 풀 (`MultiLiveEnginePool`).
pub struct PanePool {
    sink: SlotCommandSink,
    max: Mutex<usize>,
    active: Mutex<Vec<Arc<PaneEngine>>>,
    idle: Mutex<Vec<Arc<PaneEngine>>>,
}

impl PanePool {
    pub fn new(sink: SlotCommandSink) -> Self {
        Self {
            sink,
            max: Mutex::new(MultiLiveSettings::default().max_concurrent_sessions.max(1) as usize),
            active: Mutex::new(Vec::new()),
            idle: Mutex::new(Vec::new()),
        }
    }

    /// 사용 중인 슬롯 엔진(구체 타입).
    pub fn find_active(&self, engine: &SharedHlsEngine) -> Option<Arc<PaneEngine>> {
        lock(&self.active)
            .iter()
            .find(|e| same_object(engine, e))
            .cloned()
    }

    fn take_active(&self, engine: &SharedHlsEngine) -> Option<Arc<PaneEngine>> {
        let mut active = lock(&self.active);
        let index = active.iter().position(|e| same_object(engine, e))?;
        Some(active.remove(index))
    }

    pub fn active_slots(&self) -> Vec<u32> {
        lock(&self.active).iter().map(|e| e.slot).collect()
    }
}

#[async_trait]
impl MultiLiveEnginePool for PanePool {
    async fn set_max_pool_size(&self, size: usize) {
        *lock(&self.max) = size.max(1);
    }
    async fn acquire(&self) -> Option<SharedHlsEngine> {
        if lock(&self.active).len() >= *lock(&self.max) {
            return None;
        }
        let mut active = lock(&self.active);
        let mut idle = lock(&self.idle);
        // 번호가 가장 낮은 쉬는 엔진부터 — 프런트는 쉬는 칸 가운데 번호가 낮은 둘만 iframe(플레이어 페이지)을 데워 두고 나머지를
        // 30초 뒤 지운다(multilive.js reclaimIdlePanes). 예전엔 마지막에 놓인 엔진(번호가 높은 칸)을 먼저 꺼내, 다시 열 때
        // 지워진 칸을 골라 플레이어 페이지를 처음부터 불러왔다(첫 화면이 늦음).
        let lowest = idle
            .iter()
            .enumerate()
            .min_by_key(|(_, e)| e.slot)
            .map(|(i, _)| i);
        let engine = lowest.map(|i| idle.remove(i)).unwrap_or_else(|| {
            // 버린 엔진의 슬롯 번호를 다시 쓴다 — 프런트는 슬롯마다 iframe 을 하나 두고 지우지 않으므로,
            // 번호가 늘기만 하면 채널을 넣고 뺄 때마다 빈 플레이어 iframe 이 쌓인다.
            let mut slot = 1;
            while active.iter().chain(idle.iter()).any(|e| e.slot == slot) {
                slot += 1;
            }
            Arc::new(PaneEngine::new(slot, self.sink.clone()))
        });
        active.push(engine.clone());
        Some(engine)
    }
    async fn release(&self, engine: SharedHlsEngine) {
        if let Some(e) = self.take_active(&engine) {
            e.reset();
            lock(&self.idle).push(e);
        }
    }
    async fn discard(&self, engine: SharedHlsEngine) {
        if let Some(e) = self.take_active(&engine) {
            e.reset();
        }
    }
    async fn release_slot(&self) {}
    async fn total_active_count(&self) -> usize {
        lock(&self.active).len()
    }
    async fn trim_idle(&self, keep_per_type: usize) {
        // 남기는 것도 번호가 낮은 쪽(프런트가 데워 두는 칸과 같게).
        let mut idle = lock(&self.idle);
        idle.sort_by_key(|e| e.slot);
        idle.truncate(keep_per_type);
    }
    async fn drain(&self) {
        let engines: Vec<_> = lock(&self.active).drain(..).collect();
        for e in engines {
            e.reset();
        }
        lock(&self.idle).clear();
    }
    async fn warmup(&self, _count: usize) {}
}
