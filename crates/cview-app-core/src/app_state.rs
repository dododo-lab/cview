//! `Sources/CViewApp/AppState.swift`(+`AppState+Auth.swift`) 중 앱 셸이 쓰는 인증 경계 상태.
//!
//! 원본 `AppState` 의 나머지(설정·저장소 복구·사용자 프로필·사이드바·분리 창·워크스페이스 스냅샷,
//! `+LiveSections`·`+LocalDataHygiene`·`+MultiLive`·`+StoreRecovery`)는 cview-app 이 따로 구현해
//! 여기에 두지 않는다.

use uuid::Uuid;

/// 앱 전역 인증 상태.
#[derive(Debug)]
pub struct AppState {
    pub is_logged_in: bool,
    /// 인증 경계마다 바뀐다. 늦게 끝난 비동기 단계는 이 값이 달라졌으면 결과를 버린다.
    pub authentication_ui_epoch: Uuid,
    pub is_auth_initialized: bool,
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

impl AppState {
    pub fn new() -> Self {
        Self {
            is_logged_in: false,
            authentication_ui_epoch: Uuid::new_v4(),
            is_auth_initialized: false,
        }
    }

    /// 인증 경계 — 에포크를 바꾸고 로그인 상태를 내린다. 새 에포크를 돌려준다.
    pub fn begin_authentication_ui_transition(&mut self) -> Uuid {
        self.authentication_ui_epoch = Uuid::new_v4();
        self.is_logged_in = false;
        self.authentication_ui_epoch
    }

    pub fn is_current_epoch(&self, epoch: Uuid) -> bool {
        self.authentication_ui_epoch == epoch
    }

    /// 로그인 흐름의 인증 결과 반영. 에포크가 바뀌었으면 false(이후 단계를 멈춘다).
    pub fn apply_login_result(&mut self, epoch: Uuid, authenticated: bool) -> bool {
        if !self.is_current_epoch(epoch) {
            return false;
        }
        self.is_logged_in = authenticated;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auth_boundary_rotates_epoch_and_drops_stale_login() {
        let mut s = AppState::new();
        s.is_logged_in = true;
        let before = s.authentication_ui_epoch;

        let epoch = s.begin_authentication_ui_transition();
        assert_ne!(epoch, before);
        assert!(!s.is_current_epoch(before));
        assert!(!s.is_logged_in, "경계에서 로그인 상태를 내린다");

        assert!(s.apply_login_result(epoch, true));
        assert!(s.is_logged_in);

        // 늦게 도착한 옛 로그인 흐름은 새 경계 뒤 아무것도 바꾸지 않는다.
        let next = s.begin_authentication_ui_transition();
        assert!(!s.apply_login_result(epoch, true));
        assert!(!s.is_logged_in);
        assert!(s.apply_login_result(next, false));
    }
}
