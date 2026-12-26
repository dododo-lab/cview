//! 시스템 연동 — 원본 NotificationService / BackgroundUpdateService / MentionNotificationService /
//! DeepLinkRouter·DeepLinkInbox / SingleInstanceGuard / UpdateService.
//!
//! - 알림(SYS-04): 로그인 상태에서 팔로잉 목록을 주기적으로 받아 직전 폴과 비교해 방송 시작·카테고리 변경·
//!   제목 변경을 알린다. 전역 스위치(일반 설정)와 채널별 설정(채널 알림)을 모두 따른다. 첫 폴은 기준선만 잡는다.
//! - 멘션 알림(SYS-05): 프런트가 멘션을 감지하면 `notify_send` 로 보낸다(창이 앞에 있을 때는 프런트가 거른다).
//! - 딥 링크(SYS-06): `cview://…` 를 파싱해 `deeplink://open` 으로 보낸다. 프런트가 준비되기 전에 온 링크는
//!   쌓아 두었다가 `deeplink_take_pending` 으로 건넨다.
//! - 단일 인스턴스(SYS-07): 두 번째 실행은 기존 창을 앞으로 가져오고 인자 속 링크를 넘긴다.
//! - 업데이트 확인(SYS-08): 업데이트 피드의 최신 릴리스와 현재 버전을 비교한다. 설치는 [`crate::updater`].
//!
//! 하위 모듈: `deep_link`(딥 링크·두 번째 실행), `notify`(알림 한 건·권한), `live_notify`(팔로잉 변화 알림 루프),
//! `update_check`(업데이트 피드·릴리스 노트). 바깥 경로(`crate::system::…`, `generate_handler!` 목록 포함)는 아래
//! `pub use` 로 그대로 둔다 — Tauri 명령의 숨은 `__cmd__…` 매크로까지 내보내려고 모듈 전체(`*`)를 내보낸다.

mod deep_link;
mod live_notify;
mod notify;
#[cfg(test)]
mod tests;
mod update_check;

pub use deep_link::*;
pub use live_notify::*;
pub use notify::*;
pub use update_check::*;
