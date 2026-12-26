//! 대역폭 코디네이션 루프와 hls.js 캡 적용.
//!
//! 원본: `Sources/CViewApp/ViewModels/MultiLiveManager+Bandwidth.swift`.

use std::time::Duration;

use uuid::Uuid;

use cview_player::bandwidth_coordinator::{
    BandwidthAdvice, BandwidthCoordinatorConfig, StreamPaneSizeUpdate, cap_level_by_pane_size,
};
use cview_player::policy::constants::multi_live_bw_defaults as bw;

use super::ManagerState;
use crate::viewmodels::multi_live::policy::{
    should_bypass_bandwidth_caps, smoothed_bitrate_cap_kbps,
};
use crate::viewmodels::support::{TaskSlot, cancel_slot, slot_is};

impl ManagerState {
    pub fn synchronize_bandwidth_selection(&mut self) {
        self.bandwidth_selection_revision = self.bandwidth_selection_revision.wrapping_add(1);
        let revision = self.bandwidth_selection_revision;
        self.core
            .bw()
            .replace_selected_stream(self.selected_session_id, revision);
    }

    /// 패인 크기를 몇 번 제출했는가 — 레이아웃·보기가 바뀌어 다시 계산했는지 확인할 때.
    pub fn pane_geometry_revision(&self) -> u64 {
        self.pane_geometry_revision
    }

    pub fn submit_pane_geometry(&mut self, updates: Vec<StreamPaneSizeUpdate>) {
        self.pane_geometry_revision = self.pane_geometry_revision.wrapping_add(1);
        let revision = self.pane_geometry_revision;
        self.core.bw().update_pane_sizes(&updates, revision);
        self.apply_pane_size_caps_now(&updates);
    }

    /// 패인 크기가 바뀐 즉시 높이 상한을 건다 — 코디네이션 루프가 돌고 있을 때만.
    ///
    /// 루프는 첫 반복도 주기(약 8초)만큼 잔 뒤에 돌아, 멀티라이브 시작·패인 추가·레이아웃 변경 직후 그동안 작은 패인이
    /// 1080p 를 받고 디코드했다. 높이 상한은 패인 크기만으로 정해지므로(측정 불필요) 여기서 바로 건다. 대역폭(비트레이트)
    /// 상한은 측정이 필요해 루프에 맡긴다. 루프와 같은 규칙 — 화질 메인·PiP·선택 패인, 화질을 고정한 패인은 건드리지 않는다
    /// (루프가 다음 반복에서 푼다).
    fn apply_pane_size_caps_now(&mut self, updates: &[StreamPaneSizeUpdate]) {
        if self.bw_coordinator_task.is_none() || self.sessions.len() < 2 {
            return;
        }
        let capping = self
            .settings
            .as_ref()
            .is_some_and(|s| s.multi_live().level_capping_enabled);
        if !capping {
            return;
        }
        let quality_main = self.quality_main_session_id();
        for u in updates {
            let sid = u.session_id;
            if Some(sid) == quality_main
                || Some(sid) == self.pip_session_id
                || Some(sid) == self.selected_session_id
            {
                continue;
            }
            let Some(h) = self.session(sid).and_then(|s| s.player().engine()) else {
                continue;
            };
            if should_bypass_bandwidth_caps(h.force_highest_quality(), h.forced_height_active()) {
                continue;
            }
            let last = self.last_applied_cap_height.get(&sid).copied().unwrap_or(0);
            if let Some(height) = pane_cap_to_apply(last, u.width, u.height) {
                h.set_max_resolution_height(height);
                self.last_applied_cap_height.insert(sid, height);
                tracing::info!("hls.js pane cap(즉시): session={sid} maxHeight={height}p");
            }
        }
    }

    pub fn update_bandwidth_coordinator_config(&self) {
        let Some(settings) = &self.settings else {
            return;
        };
        let ml = settings.multi_live();
        let config = BandwidthCoordinatorConfig {
            safety_factor: bw::SAFETY_FACTOR,
            min_per_stream_bitrate: bw::MIN_PER_STREAM_BITRATE,
            history_size: bw::HISTORY_SIZE,
            low_buffer_threshold: bw::LOW_BUFFER_THRESHOLD,
            high_buffer_threshold: bw::HIGH_BUFFER_THRESHOLD,
            enable_level_capping: ml.level_capping_enabled,
            selected_session_weight: ml.selected_session_bw_weight,
            emergency_buffer_threshold: bw::EMERGENCY_BUFFER_THRESHOLD,
            ..BandwidthCoordinatorConfig::default()
        };
        self.core.bw().apply_config(config);
    }

    /// 설정이 켜져 있으면 지터 있는 주기 루프를 시작한다.
    pub fn start_bandwidth_coordination(&mut self) {
        let enabled = self
            .settings
            .as_ref()
            .is_some_and(|s| s.multi_live().bandwidth_coordination_enabled);
        if !enabled || self.bw_coordinator_task.is_some() {
            return;
        }
        self.bandwidth_loop_generation = self.bandwidth_loop_generation.wrapping_add(1);
        let loop_generation = self.bandwidth_loop_generation;
        self.update_bandwidth_coordinator_config();
        let this = self.this.clone();
        self.bw_coordinator_task = Some(TaskSlot::spawn(move |tid| async move {
            loop {
                let Some(shared) = this.upgrade() else { return };
                let base = shared
                    .core
                    .deps
                    .pacing
                    .base_interval_secs(bw::UPDATE_INTERVAL_SECS);
                let jitter = (rand::random::<f64>() * 0.36 - 0.18) * base;
                let secs = (base + jitter).max(2.0);
                drop(shared);
                tokio::time::sleep(Duration::from_secs_f64(secs)).await;
                let Some(shared) = this.upgrade() else { return };
                let snapshot = {
                    let st = shared.obs.read();
                    if !slot_is(&st.bw_coordinator_task, tid) {
                        return;
                    }
                    st.collect_coordination_snapshot()
                };
                let active_session_ids = snapshot.active_session_ids;
                let samples: Vec<_> = snapshot
                    .metrics
                    .into_iter()
                    .map(|m| m.into_sample())
                    .collect();
                // 매니저 밖 단독 재생(보조 플레이어 창 등)의 소비량 — 코디네이터 잠금 밖에서 읽는다(엔진 스냅샷 잠금).
                let external = shared
                    .core
                    .deps
                    .external_bandwidth
                    .as_ref()
                    .and_then(|source| source.sample());
                let advices = {
                    let mut coordinator = shared.core.bw();
                    coordinator.report_snapshot(&samples, &active_session_ids);
                    coordinator.report_external_stream(external.as_ref());
                    coordinator.compute_advice()
                };
                let mut st = shared.obs.lock();
                if st.bandwidth_loop_generation != loop_generation
                    || st.sessions.len() < 2
                    || !slot_is(&st.bw_coordinator_task, tid)
                {
                    if st.bandwidth_loop_generation == loop_generation {
                        st.bw_coordinator_task = None;
                    }
                    return;
                }
                st.apply_bandwidth_advices(&advices);
                st.apply_rate_budget();
            }
        }));
        // 루프를 등록한 뒤에 패인 크기를 제출한다 — 제출이 곧바로 높이 상한을 건다(`apply_pane_size_caps_now`).
        // 예전엔 먼저 제출해 루프의 첫 반복(약 8초 뒤)까지 상한이 걸리지 않았다.
        self.update_estimated_pane_sizes();
        tracing::debug!("MultiLive: 대역폭 코디네이션 시작");
    }

    pub fn stop_bandwidth_coordination(&mut self) {
        self.bandwidth_loop_generation = self.bandwidth_loop_generation.wrapping_add(1);
        cancel_slot(&mut self.bw_coordinator_task);
        let ids: Vec<Uuid> = self.sessions.iter().map(|s| s.id()).collect();
        for id in ids {
            self.release_bandwidth_caps_immediately(id);
        }
        tracing::info!("MultiLive: 대역폭 코디네이션 중지");
    }

    pub fn release_bandwidth_caps_immediately(&mut self, session_id: Uuid) {
        let Some(hls) = self.session(session_id).and_then(|s| s.player().engine()) else {
            return;
        };
        hls.set_max_resolution_height(0);
        self.last_applied_cap_height.insert(session_id, 0);
        hls.set_max_bitrate(0);
        self.last_applied_hls_kbps.remove(&session_id);
    }

    /// 코디네이터 권고 적용 — 메인·PiP·선택은 캡 해제, 수동 화질은 긴급 강등만 허용.
    pub fn apply_bandwidth_advices(&mut self, advices: &[BandwidthAdvice]) {
        let quality_main = self.quality_main_session_id();
        for advice in advices {
            let sid = advice.session_id;
            let Some(session) = self.session(sid).cloned() else {
                continue;
            };
            if Some(sid) == quality_main || Some(sid) == self.pip_session_id {
                self.release_bandwidth_caps_immediately(sid);
                continue;
            }
            let hls = session.player().engine();
            if let Some(h) = &hls
                && should_bypass_bandwidth_caps(h.force_highest_quality(), h.forced_height_active())
                && !advice.emergency_downgrade
            {
                if h.max_adaptive_height() > 0
                    || h.max_adaptive_bitrate() > 0
                    || self.last_applied_cap_height.get(&sid).copied().unwrap_or(0) > 0
                    || self.last_applied_hls_kbps.contains_key(&sid)
                {
                    self.release_bandwidth_caps_immediately(sid);
                }
                continue;
            }
            if Some(sid) == self.selected_session_id {
                if let Some(h) = &hls {
                    h.set_max_resolution_height(0);
                    h.set_max_bitrate(0);
                }
                self.last_applied_cap_height.insert(sid, 0);
                self.last_applied_hls_kbps.remove(&sid);
                continue;
            }
            let Some(h) = hls else {
                continue;
            };
            // 상한이 풀렸으면(0) 걸었던 높이 상한도 푼다 — 예전엔 0 을 건너뛰어, '패인 크기 화질 제한'을 꺼도 걸린 360/480p 가
            // 패인이 바뀔 때까지 남았다.
            if advice.capped_max_height == 0 {
                if self.last_applied_cap_height.get(&sid).copied().unwrap_or(0) > 0 {
                    h.set_max_resolution_height(0);
                    self.last_applied_cap_height.insert(sid, 0);
                }
            } else if advice.capped_max_height > 0 {
                let last = self.last_applied_cap_height.get(&sid).copied().unwrap_or(0);
                if last != advice.capped_max_height {
                    h.set_max_resolution_height(advice.capped_max_height);
                    self.last_applied_cap_height
                        .insert(sid, advice.capped_max_height);
                    tracing::info!(
                        "hls.js pane cap: session={sid} maxHeight={}p",
                        advice.capped_max_height
                    );
                }
            }
            if !advice.has_bandwidth_estimate {
                if h.max_adaptive_bitrate() > 0 || self.last_applied_hls_kbps.contains_key(&sid) {
                    h.set_max_bitrate(0);
                    self.last_applied_hls_kbps.remove(&sid);
                }
                continue;
            }
            if let Some(kbps) = smoothed_bitrate_cap_kbps(
                advice.max_allowed_bitrate,
                advice.emergency_downgrade,
                self.last_applied_hls_kbps.get(&sid).copied(),
            ) {
                h.set_max_bitrate(kbps as i64);
                self.last_applied_hls_kbps.insert(sid, kbps);
            }
        }
    }
}

/// 비선택 패인에 지금 걸어야 할 높이 상한 — 패인 크기로 정한 값([`cap_level_by_pane_size`])이 마지막으로 건 값과 다를 때만.
fn pane_cap_to_apply(last_applied: i64, width: i64, height: i64) -> Option<i64> {
    let cap = cap_level_by_pane_size(width.max(0), height.max(0), false);
    (cap > 0 && cap != last_applied).then_some(cap)
}

#[cfg(test)]
mod tests {
    use super::pane_cap_to_apply;

    #[test]
    fn pane_cap_applies_only_on_change() {
        // 작은 패인은 처음 바로 360p.
        assert_eq!(pane_cap_to_apply(0, 480, 270), Some(360));
        // 같은 값이면 다시 걸지 않는다.
        assert_eq!(pane_cap_to_apply(360, 480, 270), None);
        // 패인이 커지면 곧바로 올린다.
        assert_eq!(pane_cap_to_apply(360, 1200, 680), Some(720));
        assert_eq!(pane_cap_to_apply(720, 2560, 1440), Some(1080));
        // 음수 크기는 0 으로 본다(숨긴 패인과 같다).
        assert_eq!(pane_cap_to_apply(0, -1, -1), Some(360));
    }
}
