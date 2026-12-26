//! 레이턴시 프리셋 (Swift `PlayerSettings.LatencyPreset`).

/// 레이턴시 프리셋 값 묶음 (Swift 튜플).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LatencyPresetValues {
    pub target: f64,
    pub max: f64,
    pub min: f64,
    pub max_rate: f64,
    pub min_rate: f64,
    pub catch_up: f64,
    pub slow_down: f64,
    pub kp: f64,
    pub ki: f64,
    pub kd: f64,
}

/// 레이턴시 프리셋 정의 (Swift `PlayerSettings.LatencyPreset`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LatencyPreset {
    MatchWeb,
    WebSync,
    Standard,
    UltraLow,
    Custom,
}

impl LatencyPreset {
    pub const ALL: [LatencyPreset; 5] = [
        Self::MatchWeb,
        Self::WebSync,
        Self::Standard,
        Self::UltraLow,
        Self::Custom,
    ];

    pub fn raw_value(self) -> &'static str {
        match self {
            Self::MatchWeb => "matchWeb",
            Self::WebSync => "webSync",
            Self::Standard => "default",
            Self::UltraLow => "ultraLow",
            Self::Custom => "custom",
        }
    }

    pub fn from_raw(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.raw_value() == raw)
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::MatchWeb => "웹 동기화",
            Self::WebSync => "안정 동기화 (6초)",
            Self::Standard => "기본",
            Self::UltraLow => "초저지연",
            Self::Custom => "사용자 지정",
        }
    }

    pub fn icon(self) -> &'static str {
        match self {
            Self::MatchWeb => "antenna.radiowaves.left.and.right",
            Self::WebSync => "globe",
            Self::Standard => "gauge.with.dots.needle.50percent",
            Self::UltraLow => "bolt.fill",
            Self::Custom => "slider.horizontal.3",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::MatchWeb => "치지직 웹과 동일한 재생 위치 (권장)",
            Self::WebSync => "보수적 동기화 (6초 지연 — 안정 우선)",
            Self::Standard => "안정적인 재생 (3초 지연)",
            Self::UltraLow => "최소 지연, 끊김 가능 (1.5초 지연)",
            Self::Custom => "모든 파라미터를 직접 조정",
        }
    }

    /// 프리셋 기본 값. [지연 정합 2026-08-11] hls.js 기저(`hls.latency`) 값 —
    /// ⚠ `LowLatencyController.Configuration` 과 **쌍으로** 검증된다. 한쪽만 바꾸지 말 것.
    pub fn values(self) -> LatencyPresetValues {
        let (target, max, min, max_rate, min_rate, catch_up, slow_down, kp, ki, kd) = match self {
            // [웹 지연 맞춤 2026-11-12] 치지직 웹 플레이어의 liveSyncDuration 2초(LL 끝 기준). 배속은 컨트롤러가
            // 아니라 웹과 같은 전방 버퍼 규칙이 맡는다(`WEB_MATCH_HLSJS`, buffer_paced) — PID 값은 "직접 조정"의 시작값.
            Self::MatchWeb => (2.0, 20.0, 1.0, 1.03, 0.97, 0.55, 0.55, 0.35, 0.03, 0.02),
            // 직접 조정은 종전 웹 패리티 PID 값에서 시작한다.
            Self::Custom => (3.0, 8.0, 1.5, 1.03, 0.97, 0.55, 0.55, 0.35, 0.03, 0.02),
            Self::WebSync => (6.0, 12.0, 3.0, 1.08, 0.93, 1.0, 0.8, 0.5, 0.05, 0.03),
            Self::Standard => (3.0, 8.0, 1.0, 1.15, 0.90, 1.2, 0.5, 0.8, 0.12, 0.06),
            Self::UltraLow => (1.5, 8.0, 0.5, 1.20, 0.85, 1.0, 0.3, 1.0, 0.15, 0.08),
        };
        LatencyPresetValues {
            target,
            max,
            min,
            max_rate,
            min_rate,
            catch_up,
            slow_down,
            kp,
            ki,
            kd,
        }
    }
}
