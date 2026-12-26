//! 멀티라이브 셸 — app-core `MultiLiveManager` 에 Tauri/WebView 어댑터를 붙인다.
//!
//! 원본: `Sources/CViewApp/ViewModels/MultiLive*.swift`, `Sources/CViewPlayer/MultiLiveEnginePool.swift`.
//! 세션·선택·오디오 라우팅·대역폭 분배·레이아웃 판단은 매니저가 하고, 여기서는
//!
//! - 패인 엔진([`PaneEngine`]) — 슬롯 번호가 붙은 [`WebViewHlsEngine`]. 명령은 `multilive://command`
//!   `{ slot, script }` 로 나가고 프런트엔드의 같은 슬롯 iframe 이 실행한다.
//! - 엔진 풀([`PanePool`]) — 슬롯을 만들고 되돌려 받으면 멈춰 두었다가 다시 쓴다.
//! - 패인 플레이어([`PanePlayer`]) — 패인마다 `PlayerViewModel`(코디네이터·프록시·저지연 제어 포함).
//! - 채팅([`PaneChat`]) — 채팅 채널 ID 만 기억한다. 실제 연결은 프런트엔드가 선택 패인의 채널로
//!   기존 채팅 패널(`chat_connect`)을 다시 붙인다(오디오와 채팅이 포커스를 따라간다).
//! - 백엔드([`ShellBackend`]) — 라이브 상세·재생 계획·상태 조회.
//!
//! 하위 모듈: `engine`(패인 엔진·풀), `player`(패인 플레이어), `session`(채팅·등록부·팩토리),
//! `backend`(백엔드·설정 공급자), `layout`(레이아웃 저장·이름), `bandwidth`(단독 플레이어 대역폭),
//! `shell`(셸 상태), `dto`(프런트엔드 상태). 바깥 경로(`crate::multi_live::…`)는 아래 `pub use` 로 그대로 둔다.
//!
//! [`WebViewHlsEngine`]: crate::engine::WebViewHlsEngine

use std::sync::{Arc, Mutex, MutexGuard};

mod backend;
mod bandwidth;
mod dto;
mod engine;
mod layout;
mod player;
mod session;
mod shell;
#[cfg(test)]
mod tests;

pub use backend::{ShellBackend, ShellSettings, launch_plan_error};
pub use dto::{MultiLivePaneDto, MultiLiveStateDto, PaneStateDto, SlotCommandPayload};
pub use engine::{PaneEngine, PanePool};
pub use layout::{FileLayoutPrefsStore, focus_layout_update, layout_from_name, layout_name};
pub use player::PanePlayer;
pub use session::{PaneChat, PaneRegistry, ShellSessionFactory};
pub use shell::{MultiLiveShell, add_result_message};

/// 패인 슬롯 명령 싱크 — `(slot, 페이지 함수 호출)`.
pub type SlotCommandSink = Arc<dyn Fn(u32, cview_player::hlsjs::JsCall) + Send + Sync>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// `Arc<dyn Trait>` 와 구체 `Arc<T>` 가 같은 객체인가(데이터 포인터 비교).
fn same_object<A: ?Sized, B>(a: &Arc<A>, b: &Arc<B>) -> bool {
    std::ptr::eq(Arc::as_ptr(a) as *const u8, Arc::as_ptr(b) as *const u8)
}
