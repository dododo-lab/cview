//! `SettingsForwardCompatibilityTests.swift` · `NetworkResourceSettingsTests.swift` 의 계약을 옮겼다.
use super::*;
use crate::models::stream_proxy::StreamProxyMode;

#[test]
fn tray_hiding_is_off_for_older_saved_settings() {
    // 이 설정 전에 저장된 값에는 키가 없다 — 예전처럼 닫으면 닫히고 최소화하면 최소화된다.
    let g: GeneralSettings = serde_json::from_str(r#"{"showInMenuBar":true}"#).unwrap();
    assert!(!g.close_to_tray && !g.minimize_to_tray && !g.hide_dock_in_tray);
    assert!(!g.hides_to_tray());
    let on: GeneralSettings =
        serde_json::from_str(r#"{"minimizeToTray":true,"hideDockInTray":true}"#).unwrap();
    assert!(on.minimize_to_tray && on.hide_dock_in_tray && on.hides_to_tray());
    let json = serde_json::to_value(GeneralSettings::default()).unwrap();
    for key in ["closeToTray", "minimizeToTray", "hideDockInTray"] {
        assert_eq!(json[key], false, "{key}");
    }
}

#[test]
fn auto_check_updates_defaults_on_for_older_saved_settings() {
    // 이 항목이 생기기 전에 저장된 일반 설정에도 자동 확인이 켜져야 한다.
    let g: GeneralSettings =
        serde_json::from_str(r#"{"launchAtLogin":true,"alwaysOnTop":false}"#).unwrap();
    assert!(g.auto_check_updates);
    assert!(g.auto_install_updates && g.update_with_manager);
    assert!(g.launch_at_login);
    let off: GeneralSettings = serde_json::from_str(r#"{"autoCheckUpdates":false}"#).unwrap();
    assert!(!off.auto_check_updates);
    let off: GeneralSettings = serde_json::from_str(r#"{"autoInstallUpdates":false}"#).unwrap();
    assert!(!off.auto_install_updates && off.auto_check_updates);
    assert_eq!(
        serde_json::to_value(GeneralSettings::default()).unwrap()["autoCheckUpdates"],
        serde_json::json!(true)
    );
}

#[test]
fn hevc_defaults_on_for_older_saved_settings() {
    // 이 항목이 생기기 전에 저장된 플레이어 설정도 HEVC 를 허용한다(실제 사용은 플레이어가 하드웨어 디코딩을 확인해 정한다).
    let p: PlayerSettings = serde_json::from_str(r#"{"forceHighestQuality":true}"#).unwrap();
    assert!(p.hevc_enabled);
    let off: PlayerSettings = serde_json::from_str(r#"{"hevcEnabled":false}"#).unwrap();
    assert!(!off.hevc_enabled);
    assert_eq!(
        serde_json::to_value(PlayerSettings::default()).unwrap()["hevcEnabled"],
        serde_json::json!(true)
    );
}

#[test]
fn empty_json_decodes_to_defaults() {
    assert_eq!(
        serde_json::from_str::<PlayerSettings>("{}").unwrap(),
        PlayerSettings::default()
    );
    assert_eq!(
        serde_json::from_str::<GeneralSettings>("{}").unwrap(),
        GeneralSettings::default()
    );
    assert_eq!(
        serde_json::from_str::<AppearanceSettings>("{}").unwrap(),
        AppearanceSettings::default()
    );
    assert_eq!(
        serde_json::from_str::<NetworkSettings>("{}").unwrap(),
        NetworkSettings::default()
    );
}

#[test]
fn present_but_wrong_type_is_an_error() {
    assert!(serde_json::from_str::<PlayerSettings>(r#"{"autoPlay":"yes"}"#).is_err());
    assert!(serde_json::from_str::<NetworkSettings>(r#"{"retryCount":"3"}"#).is_err());
}

#[test]
fn unknown_keys_are_ignored() {
    let s: PlayerSettings =
        serde_json::from_str(r#"{"preferredEngine":"VLC","audioDelay":1.0,"volumeLevel":0.5}"#)
            .unwrap();
    assert_eq!(s.volume_level, 0.5);
}

#[test]
fn player_settings_round_trip() {
    let mut s = PlayerSettings::default();
    s.apply_latency_preset(LatencyPreset::UltraLow);
    s.equalizer_preset = Some("록".into());
    let back: PlayerSettings = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
    assert_eq!(back, s);
}

#[test]
fn player_settings_clamps_on_decode() {
    let s: PlayerSettings = serde_json::from_str(
        r#"{"latencyPidKd":0.9,"streamAlertScale":3.0,"liveRewindWindowMinutes":45,"liveRewindDiskBudgetMB":1}"#,
    )
    .unwrap();
    assert_eq!(s.latency_pid_kd, 0.5);
    assert_eq!(s.stream_alert_scale, 1.7);
    assert_eq!(s.live_rewind_window_minutes, 30);
    assert_eq!(s.live_rewind_disk_budget_mb, 128);
    // 예전 디스크 한도(기본 5GiB 등)는 메모리 기본값으로, 예전 창 60분은 가장 가까운 30분으로.
    let legacy: PlayerSettings =
        serde_json::from_str(r#"{"liveRewindWindowMinutes":60,"liveRewindDiskBudgetMB":5120}"#)
            .unwrap();
    assert_eq!(legacy.live_rewind_window_minutes, 30);
    assert_eq!(legacy.live_rewind_disk_budget_mb, 256);
    assert_eq!(PlayerSettings::sanitized_rewind_budget(1_024), 512);
}

#[test]
fn sharpness_level_is_lenient() {
    let lvl = |json: &str| {
        serde_json::from_str::<PlayerSettings>(json)
            .unwrap()
            .sharpness_level
    };
    assert_eq!(lvl(r#"{"sharpnessLevel":2}"#), Some(2));
    assert_eq!(lvl(r#"{"sharpnessLevel":9}"#), Some(3));
    assert_eq!(lvl(r#"{"sharpnessLevel":-1}"#), Some(0));
    assert_eq!(lvl(r#"{"sharpnessLevel":0.4}"#), Some(0));
    assert_eq!(lvl(r#"{"sharpnessLevel":2.6}"#), Some(3));
    // 숫자가 아니면 None 으로 흡수 — 디코딩은 성공해야 한다(실패하면 그 세션의 설정 저장이 막힌다).
    for bad in [r#""high""#, "true", "{}", "null", "[]"] {
        assert_eq!(
            lvl(&format!(r#"{{"sharpnessLevel":{bad}}}"#)),
            None,
            "{bad}"
        );
    }
    let s: PlayerSettings =
        serde_json::from_str(r#"{"sharpnessEnlargedOnly":"x","volumeLevel":0.5}"#).unwrap();
    assert!(!s.sharpness_enlarged_only);
    assert_eq!(s.volume_level, 0.5);
    let on: PlayerSettings = serde_json::from_str(r#"{"sharpnessEnlargedOnly":true}"#).unwrap();
    assert!(on.sharpness_enlarged_only);
}

#[test]
fn sharpness_reset_is_explicit_off_and_none_is_not_serialized() {
    // 기본값(player 행이 없는 사용자 포함)은 None — 화면이 예전 값에서 이전한다.
    assert_eq!(PlayerSettings::default().sharpness_level, None);
    // 초기화는 명시적 끔 — 화면이 예전 값(구버전 거울)에서 다시 켜지 않는다. 나머지는 기본값과 같다.
    let d = PlayerSettings::reset_defaults();
    assert_eq!(d.sharpness_level, Some(0));
    assert_eq!(
        PlayerSettings {
            sharpness_level: None,
            ..d.clone()
        },
        PlayerSettings::default()
    );
    let v = serde_json::to_value(&d).unwrap();
    assert_eq!(v["sharpnessLevel"], serde_json::json!(0));
    assert_eq!(v["sharpnessEnlargedOnly"], serde_json::json!(false));
    // 키가 없는 저장본(구버전)은 None — 다시 쓸 때도 키를 만들지 않는다.
    let old: PlayerSettings = serde_json::from_str(r#"{"videoUpscaling":true}"#).unwrap();
    assert_eq!(old.sharpness_level, None);
    assert!(old.video_upscaling);
    assert!(
        serde_json::to_value(&old)
            .unwrap()
            .get("sharpnessLevel")
            .is_none()
    );
    // 왕복
    let s = PlayerSettings {
        sharpness_level: Some(3),
        sharpness_enlarged_only: true,
        ..Default::default()
    };
    let back: PlayerSettings = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
    assert_eq!(back, s);
}

#[test]
fn removed_proxy_mode_is_absorbed() {
    let s: PlayerSettings =
        serde_json::from_str(r#"{"streamProxyMode":"directVLCAdaptive"}"#).unwrap();
    assert_eq!(s.stream_proxy_mode, StreamProxyMode::LocalProxy);
}

#[test]
fn standard_latency_preset_from_settings_screen_is_absorbed() {
    // 설정 화면이 보냈던 "standard" 는 어떤 프리셋으로도 읽히지 않았다.
    let s: PlayerSettings = serde_json::from_str(r#"{"latencyPreset":"standard"}"#).unwrap();
    assert_eq!(s.latency_preset, "default");
    assert_eq!(s.current_preset(), LatencyPreset::Standard);
    for p in LatencyPreset::ALL {
        let raw = format!(r#"{{"latencyPreset":"{}"}}"#, p.raw_value());
        let s: PlayerSettings = serde_json::from_str(&raw).unwrap();
        assert_eq!(s.current_preset(), p);
    }
}

#[test]
fn latency_presets() {
    let mut s = PlayerSettings::default();
    assert_eq!(s.current_preset(), LatencyPreset::MatchWeb);
    s.apply_latency_preset(LatencyPreset::WebSync);
    assert_eq!(s.latency_preset, "webSync");
    assert_eq!(s.latency_target, 6.0);
    let before = s.clone();
    s.apply_latency_preset(LatencyPreset::Custom);
    assert_eq!(s.latency_preset, "custom");
    assert_eq!(s.latency_target, before.latency_target);
    s.latency_preset = "bogus".into();
    assert_eq!(s.current_preset(), LatencyPreset::MatchWeb);
    assert_eq!(LatencyPreset::Standard.raw_value(), "default");
}

#[test]
fn network_effective_values() {
    let s = NetworkSettings {
        request_rate_limit: 100,
        max_concurrent_api_requests: 0,
        api_resource_timeout: 1,
        retry_count: 50,
        ..NetworkSettings::default()
    };
    assert_eq!(s.effective_api_rate_limit(), 30);
    assert_eq!(s.effective_api_concurrency(), 1);
    assert_eq!(s.effective_api_timeout(), 5);
    assert_eq!(s.effective_api_attempts(), 10);
}

#[test]
fn network_presets_detect() {
    assert_eq!(
        NetworkSettings::default().matching_preset(),
        NetworkPreset::Balanced
    );
    assert_eq!(
        NetworkPreset::Stability.settings().matching_preset(),
        NetworkPreset::Stability
    );
    assert_eq!(
        NetworkPreset::Performance.settings().matching_preset(),
        NetworkPreset::Performance
    );
    let custom = NetworkSettings {
        retry_count: 7,
        ..NetworkSettings::default()
    };
    assert_eq!(custom.matching_preset(), NetworkPreset::Custom);
    let auto = NetworkSettings {
        auto_preset: true,
        ..NetworkPreset::Performance.settings()
    };
    assert_eq!(auto.matching_preset(), NetworkPreset::Auto);
}

#[test]
fn network_auto_choice() {
    assert_eq!(
        NetworkPreset::auto_choice(0, false),
        NetworkPreset::Balanced
    );
    assert_eq!(
        NetworkPreset::auto_choice(1, false),
        NetworkPreset::Balanced
    );
    assert_eq!(
        NetworkPreset::auto_choice(3, false),
        NetworkPreset::Performance
    );
    assert_eq!(
        NetworkPreset::auto_choice(3, true),
        NetworkPreset::Stability
    );
    // 구 저장본(키 없음)은 자동이 꺼진 채로 읽힌다.
    let old: NetworkSettings = serde_json::from_str(r#"{"retryCount":3}"#).unwrap();
    assert!(!old.auto_preset);
}

#[test]
fn appearance_clamps_sidebar() {
    let a: AppearanceSettings =
        serde_json::from_str(r#"{"sidebarWidth":999,"sidebarScale":0.1}"#).unwrap();
    assert_eq!(a.sidebar_width, sidebar::MAX_WIDTH);
    assert_eq!(a.sidebar_scale, sidebar::SCALE_MIN);
    assert_eq!(
        serde_json::to_value(FrameRateMode::Fixed60).unwrap(),
        "fixed60"
    );
}

#[test]
fn appearance_ui_scale_defaults_and_clamps() {
    // 구 저장본(키 없음)은 100%.
    let old: AppearanceSettings = serde_json::from_str(r#"{"compactMode":true}"#).unwrap();
    assert_eq!(old.ui_scale, ui_scale::DEFAULT);
    let big: AppearanceSettings = serde_json::from_str(r#"{"uiScale":9}"#).unwrap();
    assert_eq!(big.ui_scale, ui_scale::MAX);
    let small: AppearanceSettings = serde_json::from_str(r#"{"uiScale":0.2}"#).unwrap();
    assert_eq!(small.ui_scale, ui_scale::MIN);
    assert_eq!(ui_scale::clamped(f64::NAN), ui_scale::DEFAULT);
    assert!(ui_scale::STEPS.contains(&ui_scale::DEFAULT));
    assert!(ui_scale::STEPS.windows(2).all(|w| w[0] < w[1]));
    assert_eq!(ui_scale::step(1.0, 1), 1.1);
    assert_eq!(ui_scale::step(1.0, -1), 0.9);
    assert_eq!(ui_scale::step(1.3, 1), 1.4);
    assert_eq!(ui_scale::step(1.3, -1), 1.25);
    assert_eq!(ui_scale::step(2.0, 1), 2.0);
    assert_eq!(ui_scale::step(0.8, -1), 0.8);
    assert_eq!(ui_scale::step(1.75, 0), 1.0);
    assert_eq!(serde_json::to_value(&old).unwrap()["uiScale"], 1.0);
}

#[test]
fn chat_design_style_saved_values() {
    assert_eq!(
        ChatDesignStyle::from_saved(Some("kakao")),
        ChatDesignStyle::Kakao
    );
    assert_eq!(
        ChatDesignStyle::from_saved(Some("calm")),
        ChatDesignStyle::Unified
    );
    assert_eq!(ChatDesignStyle::from_saved(None), ChatDesignStyle::Unified);
    assert!(ChatDesignStyle::Kakao.uses_line_chrome());
    assert!(ChatDesignStyle::Dashboard.uses_event_rail());
}

#[test]
fn experimental_flags() {
    ExperimentalPlaybackFlags::set_server_time_machine(true);
    assert!(ExperimentalPlaybackFlags::server_time_machine());
    ExperimentalPlaybackFlags::set_server_time_machine(false);
    assert!(!ExperimentalPlaybackFlags::match_web_v2(Some(false)));
}

#[test]
fn screenshot_format() {
    assert_eq!(ScreenshotFormat::Jpeg.file_extension(), "jpeg");
    assert_eq!(
        serde_json::to_string(&ScreenshotFormat::Png).unwrap(),
        "\"png\""
    );
}

#[test]
fn usage_monitor_defaults_and_clamps() {
    // 예전 설정 파일(키 없음)은 기본값 — 측정·머리줄 표시 켜짐, 1초, 15분.
    let old: AppearanceSettings = serde_json::from_str(r#"{"debugMode":true}"#).unwrap();
    assert!(old.usage_monitor && old.usage_in_header);
    assert_eq!(old.usage_interval_ms, 1_000);
    assert_eq!(old.usage_history_minutes, 15);
    // 범위 밖은 맞추고, 숫자가 아니면 기본값(나머지 외관 값은 지킨다).
    let odd: AppearanceSettings = serde_json::from_str(
        r#"{"usageIntervalMs":50,"usageHistoryMinutes":9999,"compactMode":true}"#,
    )
    .unwrap();
    assert_eq!(odd.usage_interval_ms, usage_limits::INTERVAL_MIN_MS);
    assert_eq!(odd.usage_history_minutes, usage_limits::HISTORY_MAX_MIN);
    assert!(odd.compact_mode);
    let junk: AppearanceSettings =
        serde_json::from_str(r#"{"usageIntervalMs":"fast","usageHistoryMinutes":null}"#).unwrap();
    assert_eq!(junk.usage_interval_ms, usage_limits::INTERVAL_DEFAULT_MS);
    assert_eq!(
        junk.usage_history_minutes,
        usage_limits::HISTORY_DEFAULT_MIN
    );
    let v = serde_json::to_value(AppearanceSettings::default()).unwrap();
    assert_eq!(v["usageMonitor"], true);
    assert_eq!(v["usageInHeader"], true);
    assert_eq!(v["usageIntervalMs"], 1_000);
    assert_eq!(v["usageHistoryMinutes"], 15);
}
