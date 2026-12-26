//! 패인 픽셀 크기 계산·제출.
//!
//! 원본: `Sources/CViewApp/ViewModels/MultiLiveManager+PaneSizing.swift`.

use cview_player::bandwidth_coordinator::StreamPaneSizeUpdate;

use super::ManagerState;
use crate::viewmodels::multi_live::layout::MultiLiveGridLayoutMode;
use crate::viewmodels::multi_live::policy::{custom_cell_size, focus_quality, grid_cell_size};

impl ManagerState {
    /// 스테이지 크기가 없으면 창/화면 크기로 그리드 추정.
    pub fn update_estimated_pane_sizes(&mut self) {
        if let Some((w, h)) = self.last_reported_stage_size {
            self.update_pane_sizes(w as i64, h as i64);
            return;
        }
        let view = self.multi_view_session_ids();
        let count = view.as_ref().map_or(self.sessions.len(), Vec::len);
        if count == 0 {
            return;
        }
        let (sw, sh) = self.core.deps.fallback_screen_size;
        let updates = self
            .sessions
            .iter()
            .map(|s| {
                let hidden = view.as_ref().is_some_and(|v| !v.contains(&s.id()));
                let (pw, ph) = self.cell_pane_size(s.id(), view.as_deref(), count, (sw, sh));
                StreamPaneSizeUpdate {
                    session_id: s.id(),
                    width: if hidden { 0 } else { pw },
                    height: if hidden { 0 } else { ph },
                }
            })
            .collect();
        self.submit_pane_geometry(updates);
    }

    /// 역할별 패인 크기 — PiP 패널, 스테이지(전체/가청 854×480/숨김 0), 포커스, 그리드.
    pub fn update_pane_sizes(&mut self, stage_width: i64, stage_height: i64) {
        if self.sessions.is_empty() || stage_width <= 0 || stage_height <= 0 {
            return;
        }
        self.reconcile_focus_quality(Some((stage_width as f64, stage_height as f64)));
        let updates = self.pane_size_updates(stage_width, stage_height);
        if !updates.is_empty() {
            self.submit_pane_geometry(updates);
        }
    }

    /// 역할별 패인 크기 계산(제출하지 않음). 멀티라이브 상한을 넘어 숨긴 패인은 격자에 없다 — 보이는 수로
    /// 나누고, 숨긴 패인은 0×0.
    pub fn pane_size_updates(
        &self,
        stage_width: i64,
        stage_height: i64,
    ) -> Vec<StreamPaneSizeUpdate> {
        let view = self.multi_view_session_ids();
        let count = view.as_ref().map_or(self.sessions.len(), Vec::len);
        if count == 0 || stage_width <= 0 || stage_height <= 0 {
            return Vec::new();
        }
        let stage_id = self.stage_session_id;
        let focus_main = self.focus_main_session_id.or(self.selected_session_id);
        let focus_ratio = self.drawn_focus_ratio();
        let horizontal = self.focus_direction.is_horizontal();
        let mode = self.grid_layout_mode;
        let pip_id = self.pip_session_id;
        let (pip_w, pip_h) = self.core.deps.pip.panel_pixel_size();
        let zoom_id = self.active_zoom_session_id();
        self.sessions
            .iter()
            .map(|s| {
                let id = s.id();
                let (w, h) = if view.as_ref().is_some_and(|v| !v.contains(&id)) {
                    (0, 0)
                } else if pip_id == Some(id) && pip_w > 0.0 && pip_h > 0.0 {
                    (pip_w.round() as i64, pip_h.round() as i64)
                } else if let Some(zoom) = zoom_id {
                    // 한 채널 크게 — 키운 패인은 무대 전체, 감춘 패인은 소리만 낼 때 작게(단독 보기의 들리는 패인과 같다).
                    if id == zoom {
                        (stage_width, stage_height)
                    } else if self.is_audible(s) {
                        (854, 480)
                    } else {
                        (0, 0)
                    }
                } else if let Some(stage) = stage_id {
                    if id == stage {
                        (stage_width, stage_height)
                    } else if self.is_audible_session(s) {
                        (854, 480)
                    } else {
                        (0, 0)
                    }
                } else if mode == MultiLiveGridLayoutMode::Focus
                    && focus_main.is_some()
                    && count > 1
                {
                    // [55차 R] 위·아래 포커스는 메인이 높이를, 보조가 한 줄의 열을 나눠 갖는다 — 예전엔 방향과
                    // 상관없이 좌우 치수(폭 × (1-r), 높이 / 보조 수)를 보내 보조 상한이 한 단계 낮았다.
                    if Some(id) == focus_main {
                        if horizontal {
                            ((stage_width as f64 * focus_ratio) as i64, stage_height)
                        } else {
                            (stage_width, (stage_height as f64 * focus_ratio) as i64)
                        }
                    } else {
                        let (w, h) = focus_quality::secondary_pane_size(
                            (stage_width as f64, stage_height as f64),
                            count,
                            true,
                            horizontal,
                            focus_ratio,
                        );
                        (w as i64, h as i64)
                    }
                } else {
                    self.cell_pane_size(
                        id,
                        view.as_deref(),
                        count,
                        (stage_width as f64, stage_height as f64),
                    )
                };
                StreamPaneSizeUpdate {
                    session_id: id,
                    width: w,
                    height: h,
                }
            })
            .collect()
    }

    /// 포커스가 아닌 배치에서 이 패인의 칸 크기 — 화면은 세션 순서대로(상한을 넘으면 보기에 올린 것만) 칸을 채운다. 사용자
    /// 배치면 나눈 비율대로, 아니면 균등 격자([`grid_cell_size`], 2·3개를 놓는 방향은 화면이 보낸 모양). 예전엔 사용자 배치도
    /// 균등 격자로 봐, 3개일 때 오른쪽 두 패인의 칸을 실제보다 좁게 잡아 화질이 한 단계 낮았다.
    pub(super) fn cell_size(
        &self,
        id: uuid::Uuid,
        view: Option<&[uuid::Uuid]>,
        count: usize,
        stage: (f64, f64),
    ) -> (f64, f64) {
        let index = self
            .sessions
            .iter()
            .map(|s| s.id())
            .filter(|id| view.is_none_or(|v| v.contains(id)))
            .position(|x| x == id)
            .unwrap_or(count);
        let custom = (self.grid_layout_mode == MultiLiveGridLayoutMode::Custom)
            .then(|| {
                let r = &self.layout_ratios;
                custom_cell_size(count, index, stage, (r.horizontal_ratio, r.vertical_ratio))
            })
            .flatten();
        custom.unwrap_or_else(|| grid_cell_size(count, index == 0, stage, self.grid_shape))
    }

    fn cell_pane_size(
        &self,
        id: uuid::Uuid,
        view: Option<&[uuid::Uuid]>,
        count: usize,
        stage: (f64, f64),
    ) -> (i64, i64) {
        let (w, h) = self.cell_size(id, view, count, stage);
        (w as i64, h as i64)
    }

    pub fn is_pip_target_on_stage(&self) -> bool {
        let Some(pip) = self.core.deps.pip.active_session_id() else {
            return false;
        };
        self.stage_session_id == Some(pip)
    }

    /// 배치(균등·포커스·사용자)·포커스 방향·메인·비율이 바뀌면 같은 무대 크기로 패인 크기를 다시 낸다 — 무대 요소 크기는
    /// 그대로라 화면이 다시 보고하지 않는다. 예전엔 포커스에서 균등으로 바꿔도 보조 패인이 포커스 때의 좁은 크기
    /// (360p 상한)로 남았다.
    pub fn reapply_pane_sizes(&mut self) {
        self.reapply_pane_sizes_for_pip();
    }

    pub fn reapply_pane_sizes_for_pip(&mut self) {
        let Some((w, h)) = self.last_reported_stage_size else {
            return;
        };
        if w > 0.0 && h > 0.0 {
            self.update_pane_sizes(w as i64, h as i64);
        }
    }
}
