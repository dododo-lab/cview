//! 선택·스테이지(라이브 단독 보기) 전환과 웜 핸드오프·타임머신.

use std::collections::HashSet;
use std::sync::Arc;

use cview_player::coordinator::StreamPhase;
use cview_player::policy::SessionTier;
use tokio::time::Instant;
use uuid::Uuid;

use super::{ManagerState, spawn_detached};
use crate::viewmodels::multi_live::layout::MultiLiveGridLayoutMode;
use crate::viewmodels::multi_live::policy::{WATCH_KEEP_ALIVE_WARM_COUNT, tuning};
use crate::viewmodels::multi_live::session::MultiLiveSession;
use crate::viewmodels::support::{TaskSlot, cancel_slot, slot_is};

impl ManagerState {
    /// 패인을 눌러 고르기(`multilive_select`) — 포커스 배치(그리드, 단독 보기 아님)면 고른 패인과 옛 메인이 **자리를 맞바꾼다**.
    ///
    /// [46차] 예전엔 메인만 바꿔, 화면 순서(메인 + 나머지를 세션 순서대로)에서 옛 메인이 서브 줄 맨 앞에 끼어들었다. 고른 패인보다
    /// 앞에 있던 서브가 모두 한 칸씩 밀려 3~4개 패인이 함께 움직였다. 맞바꾸면 두 패인만 서로 자리를 바꾸고, 나머지 서브는
    /// 제자리다. 끌어서 메인 위에 놓기(`drop_tile` Swap)와 같은 규칙이다. 단독 보기 채널 고르기(`multilive_watch`)는 칩 순서가
    /// 바뀌지 않게 이 길을 타지 않는다.
    pub fn select_session_from_pane(&mut self, id: Uuid) {
        if !self.contains(id) {
            return;
        }
        let swap = if self.is_grid_layout
            && self.grid_layout_mode == MultiLiveGridLayoutMode::Focus
            && self.stage_session_id.is_none()
        {
            // 화면(DTO focusMainId·paneOrder)과 같은 순서로 지금 메인을 고른다 — drop_tile 과 같다.
            let main = self
                .focus_main_session_id
                .filter(|m| self.contains(*m))
                .or(self.selected_session_id.filter(|m| self.contains(*m)))
                .or_else(|| self.sessions.first().map(|s| s.id()));
            main.filter(|m| *m != id).and_then(|m| {
                let a = self.sessions.iter().position(|s| s.id() == m)?;
                let b = self.sessions.iter().position(|s| s.id() == id)?;
                Some((a, b))
            })
        } else {
            None
        };
        self.select_session(id, true);
        if let Some((a, b)) = swap {
            self.sessions.swap(a, b);
            self.sessions_did_change();
            // [56차 R] 저장은 select_session 이 이미 했다 — 세션 순서는 레이아웃 선호(JSON)에 없어 다시 저장하면 같은 파일을
            //   또 읽어 비교만 했다(감사 1343-C05).
        }
    }

    pub fn select_session(&mut self, id: Uuid, promote_to_focus_main: bool) {
        if !self.contains(id) {
            return;
        }
        let started = Instant::now();
        // 다음 로그로 길을 가르는 값(44차 R1) — 고르기 직전 이 패인이 로딩을 쉬고 있었나.
        let was_suspended = self
            .session(id)
            .and_then(|s| s.player().engine())
            .is_some_and(|e| e.is_loading_suspended());
        let mut promoted = false;
        self.is_updating_session_selection = true;
        let previous_id = self.selected_session_id;
        if promote_to_focus_main {
            self.set_focus_main_session_id(Some(id));
        }
        self.set_selected_session_id(Some(id));
        if self.is_multi_audio_mode {
            self.sync_audio_volumes();
        }
        self.synchronize_bandwidth_selection();
        self.release_bandwidth_caps_immediately(id);
        // 무대·디코드 예산이 이 패인의 로딩을 재개하기 전에 1080p 목표부터(44차 R3 — 함수 주석).
        self.prime_main_quality_target(id);
        if self.stage_session_id.is_some() {
            self.set_stage_session(Some(id));
        }
        self.apply_rate_budget();
        if previous_id != Some(id) {
            let prev = previous_id.and_then(|p| self.session(p).cloned());
            if let Some(prev) = &prev {
                prev.player().set_precision_sync_active(false);
            }
            if let Some(cur) = self.session(id) {
                cur.player().set_precision_sync_active(true);
            }
            if let Some(prev) = &prev {
                prev.set_background_mode(true);
            }
            if let Some(current) = self.session(id).cloned() {
                if !self.is_multi_audio_mode {
                    self.route_audio(id);
                }
                current.set_background_mode(false);
                let engine_playing = current.player().engine().is_some_and(|e| e.is_playing());
                if current.player().stream_phase() == StreamPhase::Buffering || !engine_playing {
                    current.player().promote_for_in_app_selection();
                    promoted = true;
                }
                if let Some(prev) = &prev
                    && let Some(hls) = prev.player().engine()
                {
                    hls.set_gpu_render_tier(SessionTier::Visible);
                    self.occlusion_suspended_session_ids.remove(&prev.id());
                    prev.player().sync_network_activity();
                }
                if let Some(hls) = current.player().engine() {
                    hls.set_gpu_render_tier(SessionTier::Active);
                    self.occlusion_suspended_session_ids.remove(&id);
                    current.player().sync_network_activity();
                }
            }
        }
        self.save_state();
        self.mru.touch(id);
        self.reconcile_decode_budget();
        self.is_updating_session_selection = false;
        self.reconcile_focus_quality(None);
        // `was_suspended=true promoted=true` 는 쉬던 엔진을 재개(resumeLoading)한 길이다 — 고를 때 새 loadSource 를
        // 하는 길은 없다. 새 Hls·MSE 는 쉬는 동안 주기 재생 주소 재취득(50~55분)이 이미 만들어 둔 것이다(44차 R1).
        tracing::info!(
            "live_selection session={id} duration_ms={} sessions={} was_suspended={was_suspended} promoted={promoted}",
            started.elapsed().as_secs_f64() * 1_000.0,
            self.sessions.len()
        );
    }

    pub fn select_by_channel_id(&mut self, channel_id: &str) {
        let Some(id) = self.session_for_channel(channel_id).map(|s| s.id()) else {
            return;
        };
        let promote = self.grid_layout_mode == MultiLiveGridLayoutMode::Focus;
        self.select_session(id, promote);
    }

    pub fn set_stage_session(&mut self, id: Option<Uuid>) {
        if self.stage_session_id == id {
            return;
        }
        let previous = self.stage_session_id;
        if let Some(p) = previous
            && Some(p) != id
        {
            self.previous_stage_session_id = Some(p);
        }
        if id.is_none() {
            self.previous_stage_session_id = None;
        }
        self.stage_session_id = id;
        self.reconcile_focus_quality(None);
        self.reconcile_decode_budget();
        self.reconcile_time_machine();
        if let Some((w, h)) = self.last_reported_stage_size {
            self.update_pane_sizes(w as i64, h as i64);
        }
        if let Some(id) = id {
            self.release_bandwidth_caps_immediately(id);
        }
        cancel_slot(&mut self.stage_handoff_hide_task);
        self.reconcile_hlsjs_pane_offscreen_surfaces();
        // 리뷰 C-1 — 무대 왕복 뒤 멈춘 패인이 매니저 판정(디코드 정지)인지 가르는 기록.
        let decode_off = self
            .sessions
            .iter()
            .filter(|s| self.decode_active.get(&s.id()) == Some(&false))
            .count();
        tracing::info!(
            "live_stage stage={id:?} previous={previous:?} warm={:?} grid={} decode_off={decode_off} sessions={}",
            self.previous_stage_session_id,
            self.is_grid_layout,
            self.sessions.len()
        );
        if previous.is_some() && id.is_some() {
            self.stage_handoff_started_at = Some(Instant::now());
            if let Some(incoming) = id.and_then(|i| self.session(i).cloned()) {
                self.stage_handoff_baseline_session_id = Some(incoming.id());
                self.stage_handoff_baseline_tick = incoming.player().presented_frame_tick();
                if let Some(hls) = incoming.player().engine() {
                    hls.arm_surface_presented_probe();
                }
            }
            let this = self.this.clone();
            let handoff_to = id;
            self.stage_handoff_hide_task = Some(TaskSlot::spawn(move |tid| async move {
                tokio::time::sleep(tuning::STAGE_HANDOFF_TIMEOUT).await;
                let Some(shared) = this.upgrade() else { return };
                let mut st = shared.obs.lock();
                if !slot_is(&st.stage_handoff_hide_task, tid) || st.stage_session_id != handoff_to {
                    return;
                }
                st.clear_stage_handoff_warm(handoff_to, "timeout");
            }));
        }
        if id.is_some() {
            self.prewarm_next_watch_engine();
        }
    }

    /// 스테이지 핸드오프 완료 — 이전 스테이지 웜 패인을 거둔다.
    pub fn clear_stage_handoff_warm(&mut self, expected_current: Option<Uuid>, reason: &str) {
        if expected_current.is_some() && self.stage_session_id != expected_current {
            return;
        }
        if self.previous_stage_session_id.is_none() {
            return;
        }
        self.previous_stage_session_id = None;
        cancel_slot(&mut self.stage_handoff_hide_task);
        let now = Instant::now();
        if let Some(started) = self.stage_handoff_started_at.take() {
            tracing::info!(
                "live_stage_handoff reason={reason} duration_ms={} sessions={}",
                now.duration_since(started).as_secs_f64() * 1_000.0,
                self.sessions.len()
            );
        }
        if let Some(channel_id) = self
            .stage_session_id
            .and_then(|s| self.session(s))
            .map(|s| s.channel_id().to_string())
        {
            self.complete_watch_zap(&channel_id, reason);
        }
        self.stage_handoff_baseline_session_id = None;
        self.stage_handoff_baseline_tick = 0;
        self.reconcile_hlsjs_pane_offscreen_surfaces();
        self.reconcile_focus_quality(None);
        self.reconcile_decode_budget();
    }

    pub fn watch_warm_candidate_id(&self) -> Option<Uuid> {
        if self.is_grid_layout {
            return None;
        }
        let stage = self.stage_session_id?;
        if let Some(previous) = self.previous_stage_session_id
            && previous != stage
        {
            return Some(previous);
        }
        // Swift `max(by:)` 는 동률이면 마지막 원소를 남긴다.
        let mut best: Option<(Uuid, u64)> = None;
        for s in self
            .sessions
            .iter()
            .filter(|s| s.id() != stage && Some(s.id()) != self.pip_session_id)
        {
            let tick = self.mru.tick(s.id());
            if best.is_none_or(|(_, t)| tick >= t) {
                best = Some((s.id(), tick));
            }
        }
        best.map(|(id, _)| id)
    }

    /// 한 채널 크게(멀티라이브 그리드에서 패인 더블클릭) — 화면은 그 패인만 무대 전체로 키우고 나머지 패인은 감춘다
    /// (`display: none`). 예전엔 매니저가 이를 몰라, 감춘 패인이 그리드 크기 화질로 계속 받아 디코딩했고 키운 패인은
    /// 그리드 한 칸 크기의 화질 상한에 묶였다. 이제 감춘 패인은 로딩을 멈추고(들리는 패인·PiP·선택 패인은 이어 감),
    /// 키운 패인은 무대 크기로 화질을 고른다. `None` 이면 풀고 예산대로 되돌린다.
    pub fn set_zoom_session(&mut self, id: Option<Uuid>) {
        let id = id.filter(|i| self.contains(*i));
        if self.double_tap_zoom_session_id == id {
            return;
        }
        self.set_double_tap_zoom_session_id(id);
        self.reconcile_decode_budget();
        self.reapply_pane_sizes();
        tracing::info!("live_zoom session={id:?} sessions={}", self.sessions.len());
    }

    /// 순번이 붙은 확대 요청(`multilive_set_zoom`) — 이미 적용한 순번보다 오래된 요청은 버리고 `false` 를 돌려준다.
    ///
    /// [56차 R] 화면은 확대 응답을 기다리지 않고 해제를 바로 보낸다(감사 1645-P01). 두 명령은 서로 다른 작업에서 돌아
    /// 순서가 뒤집힐 수 있다 — 해제가 먼저 적용된 뒤 늦게 닿은 확대가 덮으면 그리드에 다시 보이는 보조 패인이 확대 중 디코드
    /// 규칙에 묶여 멈춘다. 같은 순번은 다시 적용해도 같은 결과라 받는다.
    pub fn set_zoom_session_seq(&mut self, id: Option<Uuid>, seq: u64) -> bool {
        if seq < self.zoom_request_seq {
            tracing::info!(
                "live_zoom stale seq={seq} applied={} session={id:?}",
                self.zoom_request_seq
            );
            return false;
        }
        self.zoom_request_seq = seq;
        self.set_zoom_session(id);
        true
    }

    /// 마지막으로 적용한 확대 요청 순번(화면 DTO `zoomSeq`).
    pub fn zoom_request_seq(&self) -> u64 {
        self.zoom_request_seq
    }

    /// 화면이 알린 '한 채널 크게' 세션(닫힌 세션이면 `None`).
    pub fn zoom_session_id(&self) -> Option<Uuid> {
        self.double_tap_zoom_session_id
            .filter(|id| self.contains(*id))
    }

    /// 지금 적용되는 확대 — 그리드(멀티라이브 보기)이고 무대(라이브 단독 보기)가 없을 때만. 단독 보기는 무대 규칙을 따른다.
    pub(super) fn active_zoom_session_id(&self) -> Option<Uuid> {
        if !self.is_grid_layout || self.stage_session_id.is_some() {
            return None;
        }
        self.zoom_session_id()
    }

    /// 확대 중에 이 세션을 디코딩할까 — 키운 패인·선택·PiP·들리는 패인만(감춘 패인 소리는 끊지 않는다).
    pub(super) fn zoom_allows_decode(&self, id: Uuid) -> bool {
        let Some(zoom) = self.active_zoom_session_id() else {
            return true;
        };
        id == zoom
            || Some(id) == self.selected_session_id
            || Some(id) == self.pip_session_id
            || self.session(id).is_some_and(|s| self.is_audible(s))
    }

    pub fn watch_mode_allows_decode(&self, id: Uuid) -> bool {
        let keep = self.watch_keep_alive_session_ids();
        self.watch_mode_allows_decode_with(id, &keep)
    }

    pub(super) fn watch_mode_allows_decode_with(
        &self,
        id: Uuid,
        keep_alive: &HashSet<Uuid>,
    ) -> bool {
        if self.is_grid_layout || self.stage_session_id.is_none() {
            return true;
        }
        let some = Some(id);
        if some == self.stage_session_id || some == self.previous_stage_session_id {
            return true;
        }
        if some == self.selected_session_id || some == self.pip_session_id {
            return true;
        }
        if some == self.audio_session_id || keep_alive.contains(&id) {
            return true;
        }
        self.session(id).is_some_and(|s| self.is_audible_session(s))
    }

    pub fn watch_keep_alive_session_ids(&self) -> HashSet<Uuid> {
        let mut keep = HashSet::new();
        if self.is_grid_layout {
            return keep;
        }
        let Some(stage) = self.stage_session_id else {
            return keep;
        };
        if let Some(previous) = self.previous_stage_session_id
            && previous != stage
        {
            keep.insert(previous);
        }
        let remaining = WATCH_KEEP_ALIVE_WARM_COUNT.saturating_sub(keep.len());
        if remaining == 0 {
            return keep;
        }
        let mut ranked: Vec<&Arc<MultiLiveSession>> = self
            .sessions
            .iter()
            .filter(|s| {
                s.id() != stage && Some(s.id()) != self.pip_session_id && !keep.contains(&s.id())
            })
            .collect();
        ranked.sort_by_key(|s| std::cmp::Reverse(self.mru.tick(s.id())));
        for s in ranked.into_iter().take(remaining) {
            keep.insert(s.id());
        }
        keep
    }

    pub fn reconcile_hlsjs_pane_offscreen_surfaces(&self) {
        let stage = self.stage_session_id;
        let handoff_warm = self.previous_stage_session_id;
        for s in &self.sessions {
            let Some(hls) = s.player().engine() else {
                continue;
            };
            let id = Some(s.id());
            let keep_visible = id == stage || id == handoff_warm || id == self.pip_session_id;
            hls.set_video_surface_visible(!(stage.is_some() && !keep_visible));
        }
    }

    pub fn end_stage_session(&mut self, id: Uuid) {
        if self.stage_session_id == Some(id) {
            self.set_stage_session(None);
        }
    }

    fn reconcile_time_machine(&mut self) {
        let stage = self.stage_session_id;
        let pane_count = self.sessions.len();
        let sessions = self.sessions.clone();
        for s in sessions {
            if Some(s.id()) == stage {
                if let Some(t) = self.tm_revert_tasks.remove(&s.id()) {
                    t.cancel();
                }
                spawn_detached(async move { s.set_time_machine_desired(true, pane_count).await });
            } else {
                self.schedule_time_machine_revert(&s);
            }
        }
    }

    fn schedule_time_machine_revert(&mut self, session: &Arc<MultiLiveSession>) {
        if !session.time_machine_desired() {
            return;
        }
        let sid = session.id();
        if self.tm_revert_tasks.contains_key(&sid) {
            return;
        }
        let this = self.this.clone();
        let weak_session = Arc::downgrade(session);
        let task = TaskSlot::spawn(move |tid| async move {
            tokio::time::sleep(tuning::TIME_MACHINE_REVERT_DELAY).await;
            let (Some(shared), Some(session)) = (this.upgrade(), weak_session.upgrade()) else {
                return;
            };
            let pane_count = {
                let mut st = shared.obs.lock();
                if !st.tm_revert_tasks.get(&sid).is_some_and(|t| t.id() == tid) {
                    return;
                }
                st.tm_revert_tasks.remove(&sid);
                if st.stage_session_id == Some(sid) {
                    return;
                }
                st.sessions.len()
            };
            session.set_time_machine_desired(false, pane_count).await;
        });
        self.tm_revert_tasks.insert(sid, task);
    }

    pub fn has_active_streams(&self) -> bool {
        self.sessions
            .iter()
            .any(|s| s.player().stream_phase().requires_playback_resources())
    }
}
