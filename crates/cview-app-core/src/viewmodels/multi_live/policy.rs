//! 멀티라이브 매니저의 순수 정책 (정적 함수·MRU 원장·포커스 화질).
//!
//! 원본: `Sources/CViewApp/ViewModels/MultiLiveManager.swift` 의 `nonisolated static` 함수들,
//! `MultiLiveManager+FocusQuality.swift` 의 `MultiLiveFocusQualityPolicy`,
//! `MultiLiveManager+CoordinationSnapshot.swift` 의 `gridPaneSize`·`shouldIncludeInBandwidthActiveSet`,
//! `MultiLiveManager+RateBudget.swift` 의 배분 계산, `MultiLiveManager+Bandwidth.swift` 의 비트레이트 평활.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use cview_player::coordinator::StreamPhase;
use cview_player::hlsjs::profile::HlsJsForcedQualityTarget;

use super::session::MultiLiveLoadState;

/// `PerfTuning.MultiLive` 중 매니저가 쓰는 값.
pub mod tuning {
    use std::time::Duration;

    pub const SETTINGS_LOAD_POLL: Duration = Duration::from_millis(100);
    pub const SETTINGS_LOAD_MAX_RETRIES: usize = 10;
    pub const LIVE_DETAIL_TIMEOUT: Duration = Duration::from_secs(5);
    pub const WATCH_PREWARM_DELAY: Duration = Duration::from_millis(2_500);
    pub const STAGE_HANDOFF_TIMEOUT: Duration = Duration::from_millis(2_000);
    /// `PerfTuning.UI.residentMenuFullSuspendDelayMs`.
    pub const RESIDENT_MENU_FULL_SUSPEND_DELAY: Duration = Duration::from_millis(2_500);
    pub const TIME_MACHINE_REVERT_DELAY: Duration = Duration::from_secs(5);
}

pub const MAX_SESSIONS: usize = 4;
pub const DECODE_BUDGET_K: usize = 4;
pub const ZAP_REQUEST_MAX_AGE_SECS: f64 = 15.0;
pub const ZAP_REQUEST_CAP: usize = 8;
/// 단독 시청(`stage_session_id.is_some()`) 중 화면에 보이지 않는 백그라운드 상시 디코드 세션 수.
/// 실사용 디버그 로그 기준 2개 상시 디코드는 단독 1080p 대비 CPU +17%p(GPU·WebContent 각 2배),
/// RSS +400~800MB 를 유발하므로 0으로 두어 스테이지·PiP·소리 켜진 세션·2초 핸드오프 직전 세션만 디코드한다.
pub const WATCH_KEEP_ALIVE_WARM_COUNT: usize = 0;

pub fn effective_decode_budget(
    session_count: usize,
    configured_max_sessions: usize,
    memory_pressure_override: Option<usize>,
) -> usize {
    if let Some(o) = memory_pressure_override {
        return o.max(1);
    }
    session_count.max(configured_max_sessions).max(1)
}

pub fn should_bypass_bandwidth_caps(
    force_highest_quality: bool,
    forced_height_active: bool,
) -> bool {
    force_highest_quality || forced_height_active
}

pub fn has_session_capacity(active_count: i64, pending_count: i64, maximum: i64) -> bool {
    active_count.max(0) + pending_count.max(0) < maximum.max(1)
}

pub fn should_include_in_bandwidth_active_set(
    phase: &StreamPhase,
    suspend_intent_active: bool,
    in_error_state: bool,
) -> bool {
    phase.requires_playback_resources() && !suspend_intent_active && !in_error_state
}

pub fn needs_restart(load_state: &MultiLiveLoadState, stream_phase: &StreamPhase) -> bool {
    match load_state {
        MultiLiveLoadState::Idle | MultiLiveLoadState::Offline | MultiLiveLoadState::Error(_) => {
            return true;
        }
        MultiLiveLoadState::Loading => return false,
        MultiLiveLoadState::Playing { .. } => {}
    }
    matches!(
        stream_phase,
        StreamPhase::Idle | StreamPhase::StreamEnded | StreamPhase::Error(_)
    )
}

/// MRU 원장 후보.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EvictionCandidate {
    pub id: Uuid,
    pub tick: u64,
    pub is_audible: bool,
}

/// 보호되지 않고 가청도 아닌 세션 중 tick 이 가장 오래된 세션.
pub fn watch_eviction_victim(
    ordered: &[EvictionCandidate],
    pinned: &HashSet<Uuid>,
) -> Option<Uuid> {
    // Swift `min(by:)` 는 동률이면 첫 원소를 남긴다.
    let mut best: Option<&EvictionCandidate> = None;
    for c in ordered
        .iter()
        .filter(|c| !pinned.contains(&c.id) && !c.is_audible)
    {
        if best.is_none_or(|b| c.tick < b.tick) {
            best = Some(c);
        }
    }
    best.map(|c| c.id)
}

/// 최근 시청 원장.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MruLedger {
    counter: u64,
    ticks: HashMap<Uuid, u64>,
}

impl MruLedger {
    pub fn counter(&self) -> u64 {
        self.counter
    }

    pub fn tick(&self, id: Uuid) -> u64 {
        self.ticks.get(&id).copied().unwrap_or(0)
    }

    pub fn touch(&mut self, id: Uuid) {
        self.counter = self.counter.wrapping_add(1);
        self.ticks.insert(id, self.counter);
    }

    pub fn note_added(&mut self, id: Uuid, restoring: bool) {
        if !restoring {
            self.touch(id);
        }
    }

    pub fn forget(&mut self, id: Uuid) {
        self.ticks.remove(&id);
    }

    pub fn remove_all(&mut self) {
        self.ticks.clear();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecodeRankInput {
    pub id: Uuid,
    pub insertion_index: usize,
    pub tick: u64,
}

pub fn rank_inputs(ids: &[Uuid], mru: &MruLedger) -> Vec<DecodeRankInput> {
    ids.iter()
        .enumerate()
        .map(|(index, id)| DecodeRankInput {
            id: *id,
            insertion_index: index,
            tick: mru.tick(*id),
        })
        .collect()
}

/// 선택 → PiP → 포커스 메인 → 가청 → 최근 시청 → 삽입 순.
pub fn rank_for_decode_budget(
    inputs: &[DecodeRankInput],
    selected: Option<Uuid>,
    pip: Option<Uuid>,
    focus_main: Option<Uuid>,
    audible: &HashSet<Uuid>,
) -> Vec<Uuid> {
    use std::cmp::Ordering;
    let mut sorted = inputs.to_vec();
    sorted.sort_by(|a, b| {
        if a.id == b.id {
            return Ordering::Equal;
        }
        for pinned in [selected, pip, focus_main].into_iter().flatten() {
            if a.id == pinned {
                return Ordering::Less;
            }
            if b.id == pinned {
                return Ordering::Greater;
            }
        }
        if !audible.is_empty() {
            let (aa, ba) = (audible.contains(&a.id), audible.contains(&b.id));
            if aa != ba {
                return if aa {
                    Ordering::Less
                } else {
                    Ordering::Greater
                };
            }
        }
        if a.tick != b.tick {
            return b.tick.cmp(&a.tick);
        }
        a.insertion_index.cmp(&b.insertion_index)
    });
    sorted.into_iter().map(|i| i.id).collect()
}

/// 화면이 고른 2·3분할 모양 — `ml-cards.js` `gridShape` 가 만들어 무대 크기와 함께 보낸다(`multilive_stage_size`).
///
/// 2개와 3개는 놓는 방향이 둘이다. 예전엔 Rust 가 무대 비율로 따로 어림했는데, 화면은 패인 아래 막대와 칸 사이 간격까지 빼고
/// 골라 비율 1.35~1.80 에서 서로 다른 방향을 봤다 — 3개의 옆 두 패인을 실제보다 크게 보고 화질을 높게 받았다(채팅을 접은
/// 1280×720 창, 배율 2 에서 360p 면 될 칸에 720p). 이제 그린 쪽이 보낸 모양을 쓴다.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridShape {
    /// 2개를 위아래로 쌓는다(`ml-stack`).
    pub stack_two: bool,
    /// 3개에서 첫 패인을 위에 전체 폭으로 둘 때(`ml-top3`) 아랫줄이 쓰는 무대 높이의 몫. 0 이면 첫 패인이 왼쪽이다.
    pub three_low: f64,
}

impl GridShape {
    /// 아랫줄 몫이 0 이상 1 미만인가. 아니면 받지 않고 어림으로 돌아간다.
    pub fn is_valid(&self) -> bool {
        (0.0..1.0).contains(&self.three_low)
    }
}

/// 균등 격자 패인 크기 — 화면(`multilive.css` 의 `ml-n1`~`ml-n4`·`ml-nmany`·`ml-nlots`, `multilive.js`)과 같은 규칙.
///
/// - 1개: 무대 전체.
/// - 2개: 좌우 반씩 또는 위아래 반씩(`ml-stack`).
/// - 3개: 열 `2fr 1fr`·2행 — 보이는 순서의 첫 패인(`ml-first`)은 2/3 폭·전체 높이, 나머지는 1/3 폭·반 높이. 또는 첫 패인을
///   위에 전체 폭으로 두고 둘을 아래에 나란히 둔다(`ml-top3`).
/// - 4개: 2×2.
/// - 5~9개: 3열 × ceil(n/3)행(`ml-nmany`) — 7~8개는 3행이다(예전엔 5개 이상을 늘 2행으로 봐 높이를 크게 잡았다).
/// - 10개 이상: 4열 × ceil(n/4)행(`ml-nlots`).
///
/// `first` 는 보이는 순서의 첫 패인인가(3개일 때만 크기가 다르다). `shape` 는 화면이 고른 2·3분할 모양 — 아직 받지 못했으면
/// 무대 비율로 어림한다(16:9 영상의 넓이 합이 큰 쪽. 막대와 간격은 빼지 않아 화면과 다를 수 있다).
pub fn grid_cell_size(
    count: usize,
    first: bool,
    stage: (f64, f64),
    shape: Option<GridShape>,
) -> (f64, f64) {
    let (w, h) = stage;
    let (columns, rows) = match count {
        0 | 1 => return (w, h),
        2 => {
            let fit = |cw: f64, ch: f64| cw.min(ch * 16.0 / 9.0);
            let stack =
                shape.map_or_else(|| fit(w, h / 2.0) > fit(w / 2.0, h) + 1.0, |s| s.stack_two);
            return if stack { (w, h / 2.0) } else { (w / 2.0, h) };
        }
        3 => {
            let low = match shape {
                Some(s) => (s.three_low > 0.0).then_some(h * s.three_low),
                None => estimated_three_low(w, h),
            };
            return match (low, first) {
                (Some(low), true) => (w, h - low),
                (Some(low), false) => (w / 2.0, low),
                (None, true) => (w * 2.0 / 3.0, h),
                (None, false) => (w / 3.0, h / 2.0),
            };
        }
        4 => (2, 2),
        5..=9 => (3, count.div_ceil(3)),
        _ => (4, count.div_ceil(4)),
    };
    (w / columns as f64, h / rows as f64)
}

/// 화면이 모양을 보내기 전에 쓰는 3분할 어림 — 첫 패인을 위에 두는 쪽이 세 영상의 넓이 합이 크면 그때의 아랫줄 높이.
fn estimated_three_low(w: f64, h: f64) -> Option<f64> {
    let low = (w / 2.0 * 9.0 / 16.0 * 1.24).min(h * 0.42);
    let area = |cw: f64, ch: f64| cw.min(ch * 16.0 / 9.0).powi(2);
    let above = area(w, h - low) + 2.0 * area(w / 2.0, low);
    let beside = area(w * 2.0 / 3.0, h) + 2.0 * area(w / 3.0, h / 2.0);
    (above > beside * 1.01).then_some(low)
}

/// 사용자 배치를 쓸 수 있는 패인 수 상한 — 화면의 `CUSTOM_MAX_PANES`(ml-shared.js)와 같다. 넘으면 균등 격자로 그린다.
pub const CUSTOM_MAX_PANES: usize = 4;

/// 사용자 배치 패인 크기 — 화면(`ml-layout.js` `applyCustomGrid`)과 같은 규칙. 열은 `horizontal`, 3개부터 행은 `vertical` 로
/// 나누고, 3개면 첫 패인이 왼쪽 열 전체를 쓴다. 2개는 무대가 세로로 길어도 늘 좌우다. 이 배치를 쓰지 않는 수면 `None`.
///
/// `index` 는 보이는 순서(0부터), `stage` 는 무대 픽셀, `ratios` 는 (열, 행) 비율.
pub fn custom_cell_size(
    count: usize,
    index: usize,
    stage: (f64, f64),
    ratios: (f64, f64),
) -> Option<(f64, f64)> {
    if !(2..=CUSTOM_MAX_PANES).contains(&count) {
        return None;
    }
    let (w, h) = stage;
    let (left, right) = (w * ratios.0, w * (1.0 - ratios.0));
    let (top, bottom) = (h * ratios.1, h * (1.0 - ratios.1));
    Some(match (count, index) {
        (2 | 3, 0) => (left, h),
        (2, _) => (right, h),
        (3, 1) => (right, top),
        (3, _) => (right, bottom),
        (_, i) => (
            if i % 2 == 0 { left } else { right },
            if i < 2 { top } else { bottom },
        ),
    })
}

/// 화면이 보고한 무대 크기(픽셀)를 받아도 되는가 — 유한한 양수이고 터무니없이 크지 않다(8K 를 넉넉히 넘는 10만 픽셀 이하).
pub fn is_valid_stage_size(width: f64, height: f64) -> bool {
    const MAX: f64 = 100_000.0;
    width.is_finite()
        && height.is_finite()
        && width > 0.0
        && height > 0.0
        && width <= MAX
        && height <= MAX
}

/// 그리드 패인 크기 추정(정수 픽셀) — 첫 패인이 아닌 패인 기준. 규칙은 [`grid_cell_size`](화면이 모양을 보내기 전의 어림).
pub fn grid_pane_size(count: usize, width: i64, height: i64) -> (i64, i64) {
    grid_pane_size_at(count, false, width, height)
}

/// [`grid_pane_size`] 에 보이는 순서의 첫 패인인지를 더한 것.
pub fn grid_pane_size_at(count: usize, first: bool, width: i64, height: i64) -> (i64, i64) {
    let (w, h) = grid_cell_size(count, first, (width as f64, height as f64), None);
    (w as i64, h as i64)
}

/// 디코드 정지 사유.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DecodeSuspensionReason {
    WindowOcclusion,
    ThermalPressure,
}

/// 패인 정지 원인 (패인 위 안내 문구).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PaneSuspensionCause {
    Thermal,
    Occlusion,
    MemoryPressure,
    DecodeBudget,
}

impl PaneSuspensionCause {
    pub fn message(self) -> Option<&'static str> {
        match self {
            Self::Thermal => Some("발열로 일시 정지 — 선택하면 재생됩니다"),
            Self::MemoryPressure => Some("메모리 절약 중 — 선택하면 재생됩니다"),
            Self::DecodeBudget => Some("동시 재생 한도 — 선택하면 재생됩니다"),
            Self::Occlusion => None,
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            Self::Thermal => "thermometer.high",
            Self::MemoryPressure => "memorychip",
            Self::DecodeBudget | Self::Occlusion => "pause.circle",
        }
    }
}

/// `MultiLiveFocusQualityPolicy`.
pub mod focus_quality {
    use super::HlsJsForcedQualityTarget;

    pub const THERMAL_SECONDARY_MAX_HEIGHT: i64 = 360;
    const TIERS: [i64; 3] = [360, 480, 720];
    /// 패인이 이만큼 이상이면 보조 패인을 360p 로 묶는다(메인·PiP 는 그대로).
    /// 실측(2026-10-24, M1 Max, 5패인 1080p + 480p×4): CPU 합계 41.5%(WebKit GPU 20%)·WindowServer 40.9%.
    /// 보조가 작게 보이는 배치라 360p 와 480p 의 차이는 거의 안 보이는데 디코딩·합성량은 패인 수만큼 쌓인다.
    pub const MANY_PANES_THRESHOLD: usize = 4;
    pub const MANY_PANES_SECONDARY_MAX_HEIGHT: i64 = 360;

    /// 패인 수에 따른 보조 상한 — [`MANY_PANES_THRESHOLD`] 이상이면 소리 없는 보조를 360p·1Mbps 로.
    /// 소리 나는 보조(여러 소리·소리만 옮긴 패인)는 듣는 채널이라 480p 하한을 그대로 둔다.
    pub fn cap_secondary_for_pane_count(
        target: HlsJsForcedQualityTarget,
        session_count: usize,
        audible: bool,
    ) -> HlsJsForcedQualityTarget {
        if audible
            || session_count < MANY_PANES_THRESHOLD
            || target.height <= MANY_PANES_SECONDARY_MAX_HEIGHT
        {
            return target;
        }
        HlsJsForcedQualityTarget {
            height: MANY_PANES_SECONDARY_MAX_HEIGHT,
            target_bitrate_kbps: 1_000,
        }
    }

    /// 보조 패인 목표 — 360/480/720 계단, ±15% 히스테리시스, 가청 480 하한, 발열 360 상한.
    pub fn secondary_target(
        pane_size: Option<(f64, f64)>,
        previous_height: i64,
        audible: bool,
        thermal_cap: bool,
    ) -> HlsJsForcedQualityTarget {
        let required = pane_size.map_or(360.0, |(w, h)| h.min(w * 9.0 / 16.0));
        let mut height = TIERS
            .iter()
            .copied()
            .find(|t| *t as f64 >= required)
            .unwrap_or(720);
        if let Some(previous) = TIERS.iter().position(|t| *t == previous_height) {
            // 올라갈 때는 이전 높이의 +15% 이내, 내려갈 때는 이전 바로 아래 계단의 −15% 이내면 유지.
            // 새 계단을 기준으로 재면 두 계단 내려갈 때(720 → 360) 작은 패인이 720p 에 남는다.
            let below = TIERS[previous.saturating_sub(1)] as f64;
            let hold_up = height > previous_height && required <= previous_height as f64 * 1.15;
            let hold_down = height < previous_height && required >= below * 0.85;
            if hold_up || hold_down {
                height = previous_height;
            }
        }
        if audible {
            height = height.max(480);
        }
        if thermal_cap {
            height = height.min(THERMAL_SECONDARY_MAX_HEIGHT);
        }
        let kbps = match height {
            360 => 1_000,
            480 => 2_000,
            _ => 4_000,
        };
        HlsJsForcedQualityTarget {
            height,
            target_bitrate_kbps: kbps,
        }
    }

    /// 보조 패인 크기 (포인트).
    pub fn secondary_pane_size(
        stage: (f64, f64),
        count: usize,
        focus: bool,
        horizontal: bool,
        ratio: f64,
    ) -> (f64, f64) {
        let (w, h) = stage;
        if focus {
            let peers = count.saturating_sub(1).max(1) as f64;
            let share = 1.0 - ratio.clamp(0.1, 0.9);
            return if horizontal {
                (w * share, h / peers)
            } else {
                (w / peers, h * share)
            };
        }
        // 균등 격자 — 패인 크기 추정(`grid_pane_size`)과 같은 규칙. 화면이 고른 모양과 첫 패인이 다른(3개) 경우는 호출자가
        // [`super::grid_cell_size`] 로 따로 구한다.
        super::grid_cell_size(count, false, (w, h), None)
    }
}

/// 메인(선택) 패인의 목표 지연 여유(초) — 함께 재생하는 패인이 많으면 대역폭을 나눠 써 다음 조각이 늦게 온다.
/// 실측(2026-10-20~24, 10초 표본): 메인 패인 멈춤은 10분당 패인 1~3개 1.7~6.6회, 4개 16회, 5~7개 29~36회였고,
/// 메인 지연 3~4초 구간 14.7회 → 4~5초 6.0회로 1초 여유에 절반 아래로 줄었다(CPU 는 늘 150% 미만, CDN 첫 바이트
/// 20~90ms — 대역폭 경쟁이 원인). 단독·3개 이하는 웹과 같은 3초 그대로 둔다.
pub fn main_pane_latency_margin(session_count: usize) -> f64 {
    match session_count {
        0..=3 => 0.0,
        4 | 5 => 1.0,
        _ => 1.5,
    }
}

/// `applyRateBudget` 배분 — 총 +12%, 선택 세션 60%(+7.2%), 나머지 균등.
/// 세션이 2 미만이면 `None` (재정의 해제).
pub fn rate_budget_plan(session_ids: &[Uuid], selected: Option<Uuid>) -> Option<Vec<(Uuid, f64)>> {
    if session_ids.len() < 2 {
        return None;
    }
    let total_budget = 0.12;
    let selected_budget = total_budget * 0.6;
    let remaining_budget = total_budget - selected_budget;
    let non_selected = (session_ids.len() - 1).max(1) as f64;
    let per_non_selected = remaining_budget / non_selected;
    Some(
        session_ids
            .iter()
            .map(|id| {
                let rate = if Some(*id) == selected {
                    1.0 + selected_budget
                } else {
                    1.0 + per_non_selected
                };
                (*id, rate)
            })
            .collect(),
    )
}

/// hls.js 비트레이트 캡 결정 (`applyBandwidthAdvices` 의 평활 규칙).
/// 반환값이 `Some(kbps)` 이면 그 값으로 적용하고 기록한다.
pub fn smoothed_bitrate_cap_kbps(
    max_allowed_bitrate_bps: f64,
    emergency_downgrade: bool,
    last_kbps: Option<f64>,
) -> Option<f64> {
    let raw_kbps = (max_allowed_bitrate_bps / 1000.0).max(1.0);
    if emergency_downgrade || max_allowed_bitrate_bps <= 0.0 {
        return Some(raw_kbps);
    }
    match last_kbps {
        Some(last) if last > 0.0 => {
            let smoothed = 0.4 * raw_kbps + 0.6 * last;
            let rel_delta = (smoothed - last).abs() / last.max(1.0);
            (rel_delta >= 0.12).then_some(smoothed)
        }
        _ => Some(raw_kbps),
    }
}

/// `MultiLiveSession.proactiveRefreshDelay` — 50분 + 0~5분 지터.
pub fn proactive_refresh_delay_secs(jitter_fraction: f64) -> f64 {
    let fraction = jitter_fraction.clamp(0.0, 1.0);
    50.0 * 60.0 + fraction * 5.0 * 60.0
}
