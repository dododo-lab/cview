//! 포커스·그리드 화질 목표 조정과 화질 개선 적용.
//!
//! 원본: `Sources/CViewApp/ViewModels/MultiLiveManager+FocusQuality.swift`
//! (`MultiLiveFocusQualityPolicy` 자체는 `policy::focus_quality`).

use uuid::Uuid;

use cview_core::models::settings::PlayerSettings;
use cview_player::hlsjs::profile::HlsJsForcedQualityTarget;

use super::ManagerState;
use crate::viewmodels::multi_live::layout::MultiLiveGridLayoutMode;
use crate::viewmodels::multi_live::policy::focus_quality;

impl ManagerState {
    pub(super) fn reconcile_grid_presentation(&mut self, previously_grid: bool) {
        if self.is_grid_layout == previously_grid {
            return;
        }
        if self.is_grid_layout {
            self.set_stage_session(None);
        }
        let zoom_cleared = !self.is_grid_layout && self.double_tap_zoom_session_id.is_some();
        if zoom_cleared {
            self.double_tap_zoom_session_id = None;
        }
        self.reconcile_focus_quality(None);
        if zoom_cleared {
            // 한 채널 크게로 멈춰 둔 패인을 되살린다(단독 보기 규칙이 다시 고른다).
            self.reconcile_decode_budget();
        }
    }

    /// 1080p 목표를 받는 메인 — 포커스 그리드는 포커스 메인, 없으면(그 외 배치 포함) 선택 세션, 그것도 없으면 첫 세션.
    /// 화면(`focusMainId` = 포커스 메인 → 선택)과 같은 순서라야 크게 보이는 패인이 1080p 를 받는다.
    pub fn quality_main_session_id(&self) -> Option<Uuid> {
        let focus = self.is_grid_layout && self.grid_layout_mode == MultiLiveGridLayoutMode::Focus;
        self.focus_main_session_id
            .filter(|id| focus && self.contains(*id))
            .or(self.selected_session_id.filter(|id| self.contains(*id)))
            .or_else(|| self.sessions.first().map(|s| s.id()))
    }

    pub fn thermal_secondary_quality_cap_active(&self) -> bool {
        self.thermal_secondary_quality_cap_active
    }

    pub fn set_thermal_secondary_quality_cap(&mut self, active: bool) {
        if self.thermal_secondary_quality_cap_active == active {
            return;
        }
        self.thermal_secondary_quality_cap_active = active;
        self.reconcile_focus_quality(None);
        tracing::info!(
            "thermal_secondary_quality_cap active={active} sessions={}",
            self.sessions.len()
        );
    }

    pub(super) fn reconcile_rewind_recording(&self) {
        let main = self.rewind_main_session_id();
        for s in &self.sessions {
            let desired = Some(s.id()) == main;
            if s.player().rewind_recording_desired() != desired {
                s.player().set_rewind_recording_desired(desired);
            }
        }
    }

    /// 역할별 화질 목표 — 메인/PiP 1080p, 보조는 패인 크기 기반.
    pub fn reconcile_focus_quality(&mut self, stage_size: Option<(f64, f64)>) {
        if self.is_updating_session_selection || self.sessions.is_empty() {
            return;
        }
        self.reconcile_rewind_recording();
        self.reconcile_picture_enhancement();
        let main = self.quality_main_session_id();
        let size = stage_size.or(self.last_reported_stage_size);
        // 상한을 넘어 일부만 보이면 보이는 패인 수로 나눈다(숨은 세션은 재생을 멈췄다).
        let pane_count = self.visible_pane_count();
        let focus_layout =
            self.is_grid_layout && self.grid_layout_mode == MultiLiveGridLayoutMode::Focus;
        let pane_size = size.map(|stage| {
            focus_quality::secondary_pane_size(
                stage,
                pane_count,
                focus_layout,
                self.focus_direction.is_horizontal(),
                self.drawn_focus_ratio(),
            )
        });
        let view = self.multi_view_session_ids();
        let thermal_cap = self.thermal_secondary_quality_cap_active;
        let zoomed = self.active_zoom_session_id();
        let warm_candidate = if self.is_grid_layout {
            None
        } else {
            self.watch_warm_candidate_id()
        };
        for s in self.sessions.clone() {
            let id = Some(s.id());
            // 확대한 패인은 메인이 아니어도 무대 전체를 쓴다 — 메인을 고정하고 서브를 키우면 360p 로 남았다.
            let primary = id == main || id == self.pip_session_id || id == zoomed;
            let secondary_pane_size = if self.is_grid_layout {
                // 포커스가 아니면 패인마다 칸이 다를 수 있다(3개의 첫 패인, 사용자 배치) — 패인 크기 제출과 같은 칸으로 계단을 고른다.
                if focus_layout {
                    pane_size
                } else {
                    size.map(|stage| self.cell_size(s.id(), view.as_deref(), pane_count, stage))
                }
            } else if id == warm_candidate {
                Some(size.unwrap_or((0.0, 0.0)))
            } else {
                Some((0.0, 0.0))
            };
            let target = if primary {
                HlsJsForcedQualityTarget::MULTI_LIVE_1080P_8MBPS
            } else {
                // 패인이 4개 이상이면 소리 없는 보조는 360p 로 — 메인은 그대로 1080p
                focus_quality::cap_secondary_for_pane_count(
                    focus_quality::secondary_target(
                        secondary_pane_size,
                        s.player().multi_live_quality_target().height,
                        !s.player().is_muted(),
                        thermal_cap,
                    ),
                    pane_count,
                    !s.player().is_muted(),
                )
            };
            if !s.player().set_multi_live_quality_target(target) {
                continue;
            }
            self.release_bandwidth_caps_immediately(s.id());
            tracing::info!(
                "focus_quality session={} role={} target_height={} target_kbps={}",
                s.id(),
                if primary { "main" } else { "secondary" },
                target.height,
                target.target_bitrate_kbps
            );
        }
    }

    /// 고른 세션이 화질 메인이 되면 1080p 목표를 **로딩 재개보다 먼저** 건다(44차 R3).
    ///
    /// 예전 순서는 `select_session` → 무대·디코드 예산이 쉬던 패인을 재개(`resumeLoading` → `startLoad` 로 지금
    /// 레벨 조각 요청) → 맨 끝 `reconcile_focus_quality` 가 1080p 를 보냄이었다. 페이지는 그때 영상이 아직 멈춰
    /// 있어(재생은 재개 100ms 뒤) `requestManualLevel` 이 `currentLevel` 즉시 전환을 탔고, 막 낸 조각 요청을
    /// 끊고(`aborted`) 버퍼를 비운 뒤 1080p 재생목록·조각을 다시 받았다. 실측(v0.3.10~0.3.13, 쉬던 패인 재개)에서
    /// 앞 레벨이 1080p 가 아니던 15건은 3초 안 끊김 8건(53%)·playStarted 중앙 0.89s, 이미 1080p 이던 18건은
    /// 2건(11%)·0.64s 였다. 목표를 먼저 걸면 쉬는 페이지는 `_qualitySyncPendingOnResume` 로 기억했다가 재개 때
    /// **로더를 다시 켜기 전에** 레벨을 바꾸므로 끊을 요청이 없고, 처음부터 1080p 조각을 받는다.
    /// 디코드 중이던 패인은 지금처럼 버퍼가 있으면 `nextLevel`(플러시 없음)로 바뀐다. 나머지 세션의 목표는
    /// 맨 끝 `reconcile_focus_quality` 가 그대로 맞춘다(같은 목표는 다시 보내지 않는다).
    pub(super) fn prime_main_quality_target(&mut self, id: Uuid) {
        if self.sessions.is_empty() || self.quality_main_session_id() != Some(id) {
            return;
        }
        let Some(session) = self.session(id).cloned() else {
            return;
        };
        let target = HlsJsForcedQualityTarget::MULTI_LIVE_1080P_8MBPS;
        if session.player().set_multi_live_quality_target(target) {
            tracing::info!(
                "focus_quality session={id} role=main target_height={} target_kbps={} primed=before_resume",
                target.height,
                target.target_bitrate_kbps
            );
        }
    }

    /// (자동 개선, 업스케일) — 둘 다 메인 세션만.
    /// 자동 개선은 켜져 있는 동안 영상에 CSS 필터를 걸어 영상 프레임마다 GPU 로 거르고, 2초마다 프레임을
    /// 읽어 간다. 작은 보조 패인에서는 보정이 거의 보이지 않는데 패인 수만큼 그 비용이 늘었다(GPU 최적화
    /// 2026-10-24). 메인이 바뀌면 `reconcile_focus_quality` 가 다시 나눈다.
    ///
    /// ⚠ 지금은 잠든 경로다 — Tauri 엔진(WebViewHlsEngine)이 `set_picture_enhancement` 를 구현하지 않아
    /// 페이지에 닿지 않고, 실제 적용은 화면(JS)이 한다. `video_upscaling` 은 이제 선명도(`sharpness_level`)의
    /// 구버전 호환 거울일 뿐이니, 엔진에 연결하면 JS(무대 패인 기준)와 다른 기준으로 업스케일이 켜져 서로 다툰다.
    pub fn picture_enhancement(&self, session_id: Uuid, ps: &PlayerSettings) -> (bool, bool) {
        let main = Some(session_id) == self.rewind_main_session_id();
        (
            ps.auto_picture_enhancement && main,
            ps.video_upscaling && main,
        )
    }

    pub fn reconcile_picture_enhancement(&self) {
        let Some(settings) = &self.settings else {
            return;
        };
        let ps = settings.player();
        for s in &self.sessions {
            let (auto, upscale) = self.picture_enhancement(s.id(), &ps);
            s.player().apply_picture_enhancement(auto, upscale);
        }
    }
}
