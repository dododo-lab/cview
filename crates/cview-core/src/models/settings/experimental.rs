//! 실험 재생 스위치 — 설정 저장소를 들고 있지 않은 곳이 읽는다.

use std::sync::atomic::{AtomicBool, Ordering};

// MARK: - 실험 재생 스위치

static SERVER_TIME_MACHINE: AtomicBool = AtomicBool::new(false);
static MATCH_WEB_V2_SETTING: AtomicBool = AtomicBool::new(false);

/// 설정 저장소를 들고 있지 않은 곳이 읽는 실험 스위치 (Swift `ExperimentalPlaybackFlags`).
/// 설정이 바뀔 때마다 저장소가 갱신한다. 기본은 꺼짐.
pub struct ExperimentalPlaybackFlags;

impl ExperimentalPlaybackFlags {
    /// [실험] 치지직 공식 타임머신 재생.
    pub fn server_time_machine() -> bool {
        SERVER_TIME_MACHINE.load(Ordering::Relaxed)
    }

    pub fn set_server_time_machine(value: bool) {
        SERVER_TIME_MACHINE.store(value, Ordering::Relaxed);
    }

    /// 설정 저장소가 기록하는 웹 동기화 v2 **설정 값**(덮어쓰기 적용 전).
    pub fn match_web_v2_setting_value() -> bool {
        MATCH_WEB_V2_SETTING.load(Ordering::Relaxed)
    }

    pub fn set_match_web_v2_setting_value(value: bool) {
        MATCH_WEB_V2_SETTING.store(value, Ordering::Relaxed);
    }

    /// [실험] 웹 동기화 v2 — 읽을 때마다 덮어쓰기(`override_value`)를 적용한다.
    pub fn match_web_v2(override_value: Option<bool>) -> bool {
        crate::models::match_web_v2::MatchWebV2Flag::resolve_enabled(
            Self::match_web_v2_setting_value(),
            override_value,
        )
    }
}
