//! 스크린샷 포맷·플레이어 설정 — 저장본 디코딩 규칙(클램프·관대한 값)을 함께 둔다.

use serde::{Deserialize, Deserializer, Serialize};

use super::LatencyPreset;
use crate::models::live::StreamQuality;
use crate::models::stream_proxy::StreamProxyMode;

// MARK: - 스크린샷 포맷

/// 스크린샷 저장 포맷.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScreenshotFormat {
    #[default]
    Png,
    Jpeg,
}

impl ScreenshotFormat {
    pub const ALL: [ScreenshotFormat; 2] = [ScreenshotFormat::Png, ScreenshotFormat::Jpeg];

    pub fn display_name(self) -> &'static str {
        match self {
            ScreenshotFormat::Png => "PNG",
            ScreenshotFormat::Jpeg => "JPEG",
        }
    }

    pub fn file_extension(self) -> &'static str {
        match self {
            ScreenshotFormat::Png => "png",
            ScreenshotFormat::Jpeg => "jpeg",
        }
    }
}

// MARK: - 플레이어 설정

/// 플레이어 설정.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlayerSettings {
    pub quality: StreamQuality,
    pub low_latency_mode: bool,
    /// 레거시 호환 필드. 실제 캐치업 상한은 latency preset 의 `latency_max_rate` 가 단독 소유한다.
    pub catchup_rate: f64,
    pub buffer_duration: f64,
    pub volume_level: f32,
    /// [Persistence 2026-04-18] 마지막 음소거 상태 — 재실행 시 복원
    pub start_muted: bool,
    pub auto_play: bool,
    /// 백그라운드 및 비활성 상태에서도 라이브 방송 재생을 유지할지 여부
    pub continue_playback_in_background: bool,
    /// 항상 최고 화질(1080p60) 유지
    pub force_highest_quality: bool,
    /// 스트림 Content-Type 교정 / 인터셉트 모드
    pub stream_proxy_mode: StreamProxyMode,
    pub screenshot_path: String,
    pub screenshot_format: ScreenshotFormat,
    /// 이퀄라이저 프리셋 이름 (`None` = 비활성화)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub equalizer_preset: Option<String>,
    /// 이퀄라이저 프리앰프 (dB, -20~+20)
    pub equalizer_pre_amp: f32,
    /// 이퀄라이저 밴드 값 (dB, -20~+20, 최대 10밴드)
    pub equalizer_bands: Vec<f32>,
    pub video_adjust_enabled: bool,
    pub video_brightness: f32,
    pub video_contrast: f32,
    pub video_saturation: f32,
    pub video_hue: f32,
    pub video_gamma: f32,
    /// 픽셀 그대로 확대(nearest-neighbor) — 아주 예전 이름이 '선명한 화면'이었다.
    /// 지금의 선명한 화면(언샤프)·업스케일은 `sharpness_level` 하나로 합쳤다.
    pub sharp_pixel_scaling: bool,
    /// 자동 밝기·색 보정(화면에서 어두운·뿌연 장면을 천천히 맞춘다)
    pub auto_picture_enhancement: bool,
    /// 구버전 호환 거울 — 예전 '업스케일' 스위치. 새 앱은 동작에 읽지 않고(`sharpness_level` 이 맡는다)
    /// 설정 이전·구버전으로 되돌렸을 때의 모습(선명도 '크게 볼 때만'이면 true)에만 쓴다.
    pub video_upscaling: bool,
    /// 선명도(0 끔·1 약·2 중·3 강) — 예전 '선명한 화면'(채널별)과 '업스케일'(전역)을 합친 값.
    /// 저장본에 키가 없거나 player 행이 아예 없으면 `None`(기본값) — 화면(app-ui/js/sharpness.js)이 예전 값에서
    /// 한 번 옮겨 쓴다. 설정 초기화는 [`PlayerSettings::reset_defaults`] 로 `Some(0)` = 명시적 끔을 쓴다
    /// (초기화 뒤 예전 값·구버전 거울에서 다시 살아나지 않게).
    /// 숫자는 반올림해 0..=3 으로 맞추고, 숫자가 아니면 `None` 으로 흡수한다(도메인 디코딩 실패 → 저장 차단 방지).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "de_sharpness_level"
    )]
    pub sharpness_level: Option<u8>,
    /// 선명도를 '영상보다 크게 볼 때(단독 보기 무대·시청 화면)'에만 건다 — 여러 패인 보기는 원본 그대로.
    #[serde(deserialize_with = "de_lenient_bool")]
    pub sharpness_enlarged_only: bool,
    /// 하드웨어 디코딩 — **현재 어떤 엔진도 읽지 않는다.** 저장 호환을 위해 필드만 유지.
    pub hardware_decoding: bool,
    /// 1080p 를 HEVC(H.265)로 받는다 — 치지직이 같은 화질을 HEVC 와 H.264 로 함께 내는 방송에서, 플레이어가 하드웨어 HEVC
    /// 디코딩을 확인한 웹뷰에서만 HEVC 를 쓰고 아니면 H.264 로 둔다. 끄면 언제나 H.264 만 쓴다. 저장본에 키가 없으면 켬.
    pub hevc_enabled: bool,
    /// 화면 비율 (`None` = 기본, "16:9" 등)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aspect_ratio: Option<String>,
    /// 레이턴시 프리셋 ("matchWeb", "webSync", "default", "ultraLow", "custom")
    #[serde(deserialize_with = "de_latency_preset")]
    pub latency_preset: String,
    pub latency_target: f64,
    pub latency_max: f64,
    pub latency_min: f64,
    pub latency_max_rate: f64,
    pub latency_min_rate: f64,
    pub latency_catch_up_threshold: f64,
    pub latency_slow_down_threshold: f64,
    pub latency_pid_kp: f64,
    pub latency_pid_ki: f64,
    /// [UIUX 2026-09-20 C65] 디코드 시 0.5 로 상한 클램프.
    #[serde(deserialize_with = "de_kd")]
    pub latency_pid_kd: f64,
    /// 후원/구독 알림 오버레이의 정규화 앵커 X (0...1)
    pub stream_alert_anchor_x: f64,
    /// 후원/구독 알림 오버레이의 정규화 앵커 Y (0...1)
    pub stream_alert_anchor_y: f64,
    /// 후원/구독 알림 오버레이 크기 배율(0.7~1.7) — 디코드 시 클램프.
    #[serde(deserialize_with = "de_alert_scale")]
    pub stream_alert_scale: f64,
    /// 시청 중인 라이브를 메모리에 기록해 되감을 수 있게 한다(로컬 타임시프트, 단독 시청 화면).
    pub live_rewind_enabled: bool,
    /// 되감을 수 있는 최대 길이(분). 5/10/30 — 선택지 밖 값은 가장 가까운 선택지로.
    #[serde(deserialize_with = "de_rewind_window")]
    pub live_rewind_window_minutes: i64,
    /// 되감기 기록에 쓸 메모리 한도(MiB). 128/256/512 — 저장 키는 예전 디스크 기록 때 이름 그대로 둔다(호환).
    #[serde(
        rename = "liveRewindDiskBudgetMB",
        deserialize_with = "de_rewind_budget"
    )]
    pub live_rewind_disk_budget_mb: i64,
    /// [실험] 치지직 공식 타임머신(치트키 전용) 재생.
    pub experimental_server_time_machine: bool,
    /// [실험] 웹 동기화 v2.
    #[serde(rename = "experimentalMatchWebV2")]
    pub experimental_match_web_v2: bool,
}

impl Default for PlayerSettings {
    fn default() -> Self {
        let v = LatencyPreset::MatchWeb.values();
        Self {
            quality: StreamQuality::Source,
            low_latency_mode: true,
            catchup_rate: 1.05,
            buffer_duration: 2.0,
            volume_level: 1.0,
            start_muted: false,
            auto_play: true,
            continue_playback_in_background: true,
            force_highest_quality: false,
            stream_proxy_mode: StreamProxyMode::LocalProxy,
            screenshot_path: "~/Pictures/CView Screenshots".into(),
            screenshot_format: ScreenshotFormat::Png,
            equalizer_preset: None,
            equalizer_pre_amp: 0.0,
            equalizer_bands: Vec::new(),
            video_adjust_enabled: false,
            video_brightness: 1.0,
            video_contrast: 1.0,
            video_saturation: 1.0,
            video_hue: 0.0,
            video_gamma: 1.0,
            sharp_pixel_scaling: false,
            auto_picture_enhancement: false,
            video_upscaling: false,
            sharpness_level: None,
            sharpness_enlarged_only: false,
            hardware_decoding: true,
            hevc_enabled: true,
            aspect_ratio: None,
            latency_preset: LatencyPreset::MatchWeb.raw_value().into(),
            latency_target: v.target,
            latency_max: v.max,
            latency_min: v.min,
            latency_max_rate: v.max_rate,
            latency_min_rate: v.min_rate,
            latency_catch_up_threshold: v.catch_up,
            latency_slow_down_threshold: v.slow_down,
            latency_pid_kp: v.kp,
            latency_pid_ki: v.ki,
            latency_pid_kd: v.kd,
            stream_alert_anchor_x: 0.5,
            stream_alert_anchor_y: 0.08,
            stream_alert_scale: 1.0,
            live_rewind_enabled: true,
            live_rewind_window_minutes: 10,
            live_rewind_disk_budget_mb: 256,
            experimental_server_time_machine: false,
            experimental_match_web_v2: false,
        }
    }
}

fn de_kd<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    Ok(f64::deserialize(d)?.min(0.5))
}

/// 지연 프리셋 — 설정 화면이 '표준'을 `"standard"` 로 보내 저장돼 있었다(Rust 이름은 `"default"`).
/// 그 값은 어떤 프리셋으로도 읽히지 않아 재생이 '직접 조정' 슬라이더 값으로 돌았다. 읽을 때 맞춘다.
fn de_latency_preset<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let raw = String::deserialize(d)?;
    Ok(if raw == "standard" {
        LatencyPreset::Standard.raw_value().into()
    } else {
        raw
    })
}

fn de_alert_scale<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    Ok(f64::deserialize(d)?.clamp(0.7, 1.7))
}

/// 선명도 단계 — 숫자면 반올림해 0..=3, 숫자가 아니면(null·문자열 등) `None`(화면이 다시 정한다).
fn de_sharpness_level<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u8>, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    Ok(v.as_f64()
        .filter(|x| x.is_finite())
        .map(|x| x.round().clamp(0.0, 3.0) as u8))
}

/// 불리언이 아니면 false — 새 키 하나 때문에 player 도메인 전체가 디코딩 실패하지 않게.
fn de_lenient_bool<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(serde_json::Value::deserialize(d)?
        .as_bool()
        .unwrap_or(false))
}

fn de_rewind_window<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    Ok(PlayerSettings::sanitized_rewind_window(i64::deserialize(
        d,
    )?))
}

fn de_rewind_budget<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    Ok(PlayerSettings::sanitized_rewind_budget(i64::deserialize(
        d,
    )?))
}

fn nearest(choices: &[i64], value: i64, fallback: i64) -> i64 {
    // Swift `min(by:)` 은 동률이면 앞의 것을 고른다 — `min_by_key` 와 같다.
    choices
        .iter()
        .copied()
        .min_by_key(|c| (c - value).abs())
        .unwrap_or(fallback)
}

impl PlayerSettings {
    /// 설정 초기화 값 — 기본값과 같되 선명도는 명시적 끔(`Some(0)`). 기본값(`None`)이면 화면이
    /// 예전 값(구버전 거울)에서 선명도를 다시 이전해 초기화가 먹지 않는다.
    pub fn reset_defaults() -> Self {
        Self {
            sharpness_level: Some(0),
            ..Self::default()
        }
    }

    /// 되감기 창 선택지(분). 기록은 메모리 링이라 한도(아래)에 먼저 닿으면 그만큼만 남는다
    /// (1080p 약 8Mbps 면 256MiB ≈ 4분, 512MiB ≈ 8분).
    pub const LIVE_REWIND_WINDOW_CHOICES: [i64; 3] = [5, 10, 30];
    /// 되감기 메모리 한도 선택지(MiB). 녹화기도 512MiB 에서 한 번 더 자른다
    /// (`cview_player::proxy::timeshift_ring::MEMORY_BUDGET_CEILING`).
    pub const LIVE_REWIND_DISK_BUDGET_CHOICES: [i64; 3] = [128, 256, 512];
    /// 예전 디스크 기록 때의 한도(2GiB 이상)는 메모리 한도로 옮기지 않고 기본값으로 돌린다 — 가장 가까운 값(512)으로
    /// 맞추면 고른 적 없는 사용자(예전 기본 5GiB)까지 최대 메모리를 쓴다.
    const LEGACY_DISK_BUDGET_MIN_MB: i64 = 2_048;
    const DEFAULT_REWIND_BUDGET_MB: i64 = 256;

    /// 선택지 밖의 값(손상·구버전)은 가장 가까운 선택지로 맞춘다.
    pub fn sanitized_rewind_window(minutes: i64) -> i64 {
        nearest(&Self::LIVE_REWIND_WINDOW_CHOICES, minutes, 10)
    }

    pub fn sanitized_rewind_budget(megabytes: i64) -> i64 {
        if megabytes >= Self::LEGACY_DISK_BUDGET_MIN_MB {
            return Self::DEFAULT_REWIND_BUDGET_MB;
        }
        nearest(
            &Self::LIVE_REWIND_DISK_BUDGET_CHOICES,
            megabytes,
            Self::DEFAULT_REWIND_BUDGET_MB,
        )
    }

    /// 현재 선택된 프리셋 (알 수 없는 값은 `MatchWeb`).
    pub fn current_preset(&self) -> LatencyPreset {
        LatencyPreset::from_raw(&self.latency_preset).unwrap_or(LatencyPreset::MatchWeb)
    }

    /// 프리셋 값을 현재 설정에 적용. `Custom` 은 이름만 바꾸고 값은 건드리지 않는다.
    pub fn apply_latency_preset(&mut self, preset: LatencyPreset) {
        self.latency_preset = preset.raw_value().into();
        if preset == LatencyPreset::Custom {
            return;
        }
        let v = preset.values();
        self.latency_target = v.target;
        self.latency_max = v.max;
        self.latency_min = v.min;
        self.latency_max_rate = v.max_rate;
        self.latency_min_rate = v.min_rate;
        self.latency_catch_up_threshold = v.catch_up;
        self.latency_slow_down_threshold = v.slow_down;
        self.latency_pid_kp = v.kp;
        self.latency_pid_ki = v.ki;
        self.latency_pid_kd = v.kd;
    }
}
