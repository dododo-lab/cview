//! 외관 설정 — 모션 품질·프레임 상한·사이드바·화면 크기·사용률 범위·앱 테마·투명도.

use serde::{Deserialize, Deserializer, Serialize};

// MARK: - 외관 설정

/// 사용자 체감 모션 품질.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MotionQualityTier {
    /// implicit spring · stagger · hover · 장식 pulse 모두 off
    Reduced,
    /// 기본 — 게이트 존중
    #[default]
    Balanced,
    /// 게이트가 허용할 때 풍부한 hover·장식 모션
    Rich,
}

impl MotionQualityTier {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Reduced => "절약",
            Self::Balanced => "균형",
            Self::Rich => "풍부",
        }
    }
}

/// 연속 효과의 프레임 상한 (`Sources/CViewCore/Performance/DisplayRefreshRate.swift` 의 `FrameRateMode`).
/// 외관 설정이 저장하는 값이라 여기 둔다.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FrameRateMode {
    /// 60fps 고정.
    #[serde(rename = "fixed60")]
    Fixed60,
    /// 적응형(기본) — 디스플레이 주사율을 따라가되 120fps 를 넘지 않는다.
    #[default]
    Adaptive,
}

impl FrameRateMode {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Fixed60 => "60Hz 고정",
            Self::Adaptive => "적응형 (최대 120Hz)",
        }
    }
}

/// 사이드바 레이아웃 상수 (`DesignTokens.Layout` 의 사이드바 부분).
/// `max`→`min` 순서는 의도적이다 — NaN 입력이 하한으로 흡수된다(`clamp` 는 NaN 을 그대로 둔다).
#[allow(clippy::manual_clamp)]
pub mod sidebar {
    pub const MIN_WIDTH: f64 = 180.0;
    pub const DEFAULT_WIDTH: f64 = 204.0;
    pub const MAX_WIDTH: f64 = 300.0;
    pub const SCALE_MIN: f64 = 0.8;
    pub const SCALE_DEFAULT: f64 = 1.0;
    pub const SCALE_MAX: f64 = 1.4;

    pub fn clamped_width(width: f64) -> f64 {
        width.max(MIN_WIDTH).min(MAX_WIDTH)
    }

    pub fn clamped_scale(scale: f64) -> f64 {
        scale.max(SCALE_MIN).min(SCALE_MAX)
    }
}

/// 화면 크기(웹뷰 확대 배율) — 4K 를 1배율로 쓰거나 Retina 에서 글자·단추를 키우고 줄일 때.
#[allow(clippy::manual_clamp)]
pub mod ui_scale {
    pub const MIN: f64 = 0.8;
    pub const DEFAULT: f64 = 1.0;
    pub const MAX: f64 = 2.0;
    /// 메뉴 "확대·축소"가 오가는 단계.
    pub const STEPS: [f64; 9] = [0.8, 0.9, 1.0, 1.1, 1.25, 1.4, 1.5, 1.75, 2.0];

    /// 확대(`dir` > 0)·축소(< 0)·실제 크기(0) — 단계 사이 값(설정에서 직접 고른 값)이면 그 방향의 다음 단계로.
    pub fn step(current: f64, dir: i32) -> f64 {
        let cur = clamped(current);
        match dir.signum() {
            0 => DEFAULT,
            1 => STEPS
                .iter()
                .copied()
                .find(|&s| s > cur + 1e-6)
                .unwrap_or(MAX),
            _ => STEPS
                .iter()
                .rev()
                .copied()
                .find(|&s| s < cur - 1e-6)
                .unwrap_or(MIN),
        }
    }

    /// 범위 밖·숫자 아님은 기본값으로.
    pub fn clamped(scale: f64) -> f64 {
        if scale.is_finite() {
            scale.max(MIN).min(MAX)
        } else {
            DEFAULT
        }
    }
}

/// 외관 설정.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppearanceSettings {
    pub theme: AppTheme,
    pub transparency_mode: TransparencyMode,
    pub motion_quality: MotionQualityTier,
    pub frame_rate_mode: FrameRateMode,
    #[serde(deserialize_with = "de_sidebar_width")]
    pub sidebar_width: f64,
    #[serde(deserialize_with = "de_sidebar_scale")]
    pub sidebar_scale: f64,
    pub compact_mode: bool,
    /// 화면 크기 — 앱 전체(모든 창)의 웹뷰 확대 배율. [`ui_scale`] 범위.
    #[serde(deserialize_with = "de_ui_scale")]
    pub ui_scale: f64,
    #[serde(rename = "maxMemoryMB")]
    pub max_memory_mb: i64,
    pub debug_mode: bool,
    /// 앱 사용률 측정·기록(설정 › 성능) — 끄면 표본을 멈추고 사이드바 표시도 숨긴다.
    pub usage_monitor: bool,
    /// 사이드바 아래에 실시간 사용률을 보인다(측정이 켜져 있을 때). 이름은 머리줄 칩 시절(v0.2.10) 그대로 — 저장된 설정 호환.
    pub usage_in_header: bool,
    /// 사용률 표본 간격(ms) — [`usage_limits`] 범위로 맞춘다.
    #[serde(deserialize_with = "de_usage_interval")]
    pub usage_interval_ms: u32,
    /// 사용률 기록을 남기는 기간(분) — [`usage_limits`] 범위로 맞춘다.
    #[serde(deserialize_with = "de_usage_history")]
    pub usage_history_minutes: u32,
}

impl Default for AppearanceSettings {
    fn default() -> Self {
        Self {
            theme: AppTheme::Dark,
            transparency_mode: TransparencyMode::System,
            motion_quality: MotionQualityTier::Balanced,
            frame_rate_mode: FrameRateMode::Adaptive,
            sidebar_width: sidebar::DEFAULT_WIDTH,
            sidebar_scale: sidebar::SCALE_DEFAULT,
            compact_mode: false,
            ui_scale: ui_scale::DEFAULT,
            max_memory_mb: 512,
            debug_mode: false,
            usage_monitor: true,
            usage_in_header: true,
            usage_interval_ms: usage_limits::INTERVAL_DEFAULT_MS,
            usage_history_minutes: usage_limits::HISTORY_DEFAULT_MIN,
        }
    }
}

/// 앱 사용률 측정 간격·기록 기간의 범위.
pub mod usage_limits {
    pub const INTERVAL_MIN_MS: u32 = 1_000;
    pub const INTERVAL_DEFAULT_MS: u32 = 1_000;
    pub const INTERVAL_MAX_MS: u32 = 10_000;
    pub const HISTORY_MIN_MIN: u32 = 1;
    pub const HISTORY_DEFAULT_MIN: u32 = 15;
    pub const HISTORY_MAX_MIN: u32 = 120;

    pub fn interval_ms(v: i64) -> u32 {
        v.clamp(i64::from(INTERVAL_MIN_MS), i64::from(INTERVAL_MAX_MS)) as u32
    }

    pub fn history_minutes(v: i64) -> u32 {
        v.clamp(i64::from(HISTORY_MIN_MIN), i64::from(HISTORY_MAX_MIN)) as u32
    }
}

/// 숫자면 범위로 맞추고, 숫자가 아니면(문자·null) 기본값 — 설정 파일 하나가 틀려도 외관 전체를 잃지 않게.
fn de_usage_interval<'de, D: Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    Ok(serde_json::Value::deserialize(d)?
        .as_f64()
        .filter(|v| v.is_finite())
        .map(|v| usage_limits::interval_ms(v.round() as i64))
        .unwrap_or(usage_limits::INTERVAL_DEFAULT_MS))
}

fn de_usage_history<'de, D: Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    Ok(serde_json::Value::deserialize(d)?
        .as_f64()
        .filter(|v| v.is_finite())
        .map(|v| usage_limits::history_minutes(v.round() as i64))
        .unwrap_or(usage_limits::HISTORY_DEFAULT_MIN))
}

fn de_sidebar_width<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    Ok(sidebar::clamped_width(f64::deserialize(d)?))
}

fn de_ui_scale<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    Ok(ui_scale::clamped(f64::deserialize(d)?))
}

fn de_sidebar_scale<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    Ok(sidebar::clamped_scale(f64::deserialize(d)?))
}

/// 앱 테마.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppTheme {
    System,
    Light,
    #[default]
    Dark,
}

impl AppTheme {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::System => "시스템",
            Self::Light => "라이트",
            Self::Dark => "다크",
        }
    }
}

/// 투명도 모드 — 시스템 "투명도 줄이기" 접근성 설정 존중이 기본.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransparencyMode {
    #[default]
    System,
    Full,
    Reduced,
}

impl TransparencyMode {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::System => "시스템",
            Self::Full => "선명하게",
            Self::Reduced => "불투명",
        }
    }
}
