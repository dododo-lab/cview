//! 일반 설정·데이터 절약 방식.

use serde::{Deserialize, Serialize};

// MARK: - 일반 설정

/// 일반 설정.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GeneralSettings {
    pub launch_at_login: bool,
    pub show_in_menu_bar: bool,
    pub notifications_enabled: bool,
    /// [NOTIF-1] 알림 종류별 전역 스위치
    pub notify_on_live_start: bool,
    pub notify_on_category_change: bool,
    pub notify_on_title_change: bool,
    pub auto_refresh_interval: f64,
    pub auto_refresh_enabled: bool,
    pub always_on_top: bool,
    pub restore_window_on_launch: bool,
    /// 새 버전 자동 확인 — 실행 직후와 몇 시간마다 업데이트 서버를 조용히 확인해 앱 안에서 알린다.
    pub auto_check_updates: bool,
    /// 새 버전 자동 설치 — 미리 받아 두고 다음에 앱을 열 때 설치한다(재생·녹화 중에는 하지 않는다).
    pub auto_install_updates: bool,
    /// 업데이트를 설치 도구(macOS Homebrew · Windows winget)로 할지 — 끄면 앱이 직접 받아 설치한다.
    pub update_with_manager: bool,
    /// 메인 창 닫기(빨간 단추·Alt+F4·Windows 닫기 단추)를 종료 대신 메뉴 막대·알림 영역으로 숨기기.
    /// 숨겨도 재생·채팅·알림은 계속된다. 끄면 예전처럼 창을 닫는다.
    pub close_to_tray: bool,
    /// 메인 창 최소화를 Dock·작업 표시줄 대신 메뉴 막대·알림 영역으로 숨기기.
    pub minimize_to_tray: bool,
    /// (macOS) 메뉴 막대로 숨겨 있는 동안 Dock 아이콘도 숨기기 — 창을 다시 열면 Dock 아이콘이 돌아온다.
    pub hide_dock_in_tray: bool,
    /// 처음 실행 고지(비영리·비공식·오픈소스 안내)에 동의한 문구 버전. 0 이면 아직 동의하지 않았다.
    /// 화면(notice.js `NOTICE_VERSION`)보다 낮으면 실행할 때 다시 묻는다. 설정 초기화·가져오기로는 바뀌지 않는다.
    pub notice_accepted_version: u32,
    /// 고지에 동의한 때(유닉스 밀리초). 동의하지 않았으면 없음.
    pub notice_accepted_at: Option<i64>,
    /// 데이터 절약 — 켜지면 호버 미리보기를 끄고 썸네일·영상 화질을 낮추고 목록 갱신을 늦춘다.
    /// 자동이면 휴대폰 핫스팟·테더링(비싼 회선)이나 macOS 저데이터 모드일 때만 켠다.
    pub data_saver: DataSaverMode,
}

/// 데이터 절약 방식.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DataSaverMode {
    /// 비싼 회선(핫스팟·테더링)이나 저데이터 모드일 때만.
    #[default]
    Auto,
    /// 늘 켬.
    On,
    /// 늘 끔.
    Off,
}

impl DataSaverMode {
    /// 지금 절약해야 하는가 — `conserve` 는 OS 가 알려 준 비싼·제한 회선 여부. 순수 함수.
    pub fn active(self, conserve: bool) -> bool {
        match self {
            Self::Auto => conserve,
            Self::On => true,
            Self::Off => false,
        }
    }
}

impl GeneralSettings {
    /// 고지 동의 기록만 `from` 의 값으로 둔다 — 설정 초기화·가져오기가 이 설치의 동의를 지우거나
    /// 다른 컴퓨터의 백업으로 덮어쓰지 않게.
    pub fn with_notice_from(mut self, from: &GeneralSettings) -> Self {
        self.notice_accepted_version = from.notice_accepted_version;
        self.notice_accepted_at = from.notice_accepted_at;
        self
    }

    /// 창을 닫거나 최소화할 때 메뉴 막대·알림 영역으로 숨기는 경우가 있는가.
    pub fn hides_to_tray(&self) -> bool {
        self.close_to_tray || self.minimize_to_tray
    }
}

impl Default for GeneralSettings {
    fn default() -> Self {
        Self {
            launch_at_login: false,
            show_in_menu_bar: true,
            notifications_enabled: true,
            notify_on_live_start: true,
            notify_on_category_change: false,
            notify_on_title_change: false,
            auto_refresh_interval: 60.0,
            auto_refresh_enabled: true,
            always_on_top: false,
            restore_window_on_launch: true,
            auto_check_updates: true,
            auto_install_updates: true,
            update_with_manager: true,
            close_to_tray: false,
            minimize_to_tray: false,
            hide_dock_in_tray: false,
            notice_accepted_version: 0,
            notice_accepted_at: None,
            data_saver: DataSaverMode::Auto,
        }
    }
}
