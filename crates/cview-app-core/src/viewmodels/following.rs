//! 라이브 허브(팔로잉 메뉴)가 멀티라이브 매니저를 다루는 면.
//!
//! 원본 `Sources/CViewApp/ViewModels/FollowingViewState.swift` 의 화면 상태는 앱 셸(cview-app·app-ui)이
//! 따로 구현해 옮기지 않았다. 매니저가 구현하는 [`FollowingWorkspaceHost`] 만 남긴다.

use uuid::Uuid;

/// `MultiLiveManager` 중 라이브 허브가 쓰는 면.
pub trait FollowingWorkspaceHost: Send + Sync {
    fn session_ids(&self) -> Vec<Uuid>;
    fn session_channel_ids(&self) -> Vec<String>;
    fn session_id_for_channel(&self, channel_id: &str) -> Option<Uuid>;
    fn selected_session_id(&self) -> Option<Uuid>;
    fn presented_frame_tick(&self, session_id: Uuid) -> u64;
    fn is_adding_channel(&self, channel_id: &str) -> bool;
    fn is_grid_layout(&self) -> bool;
    fn set_grid_layout(&self, grid: bool);
    /// `gridLayoutMode == .focus`.
    fn is_focus_layout(&self) -> bool;
    fn focus_main_session_id(&self) -> Option<Uuid>;
    fn select_session(&self, id: Uuid, promote_to_focus_main: bool);
    fn set_stage_session(&self, id: Option<Uuid>);
    fn is_audible(&self, session_id: Uuid) -> bool;
    fn toggle_session_audio(&self, session_id: Uuid);
    fn note_zap_requested(&self, channel_id: &str);
    fn forget_zap_request(&self, channel_id: &str);
    fn complete_watch_zap(&self, channel_id: &str, reason: &str);
    fn activate_new_watch_audio(&self, channel_id: &str);
    fn restart_session_if_stalled(&self, channel_id: &str);
    fn restore_video_surface_for_watch(&self, channel_id: &str);
    fn park_video_surfaces_for_resident_menu_leave(&self);
    fn defer_peer_surface_restore(&self);
    fn restore_video_surfaces_for_menu_enter(&self);
    fn complete_deferred_peer_restore(&self);
}
