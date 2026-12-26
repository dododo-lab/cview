//! `Sources/CViewNetworking/ChzzkAPIClient+LiveCollection.swift` 포팅 — 채팅 토큰, 라이브 수집,
//! 사용자 상태(메모 + 공유 요청), 팔로잉 목록.
//!
//! 나눈 파일: `chat`(채팅 프로필 카드·접속 토큰), `catalog`(인기·전체 라이브 수집), `status`(라이브 상태·사용자 상태의
//! 메모와 공유 요청), `following`(팔로잉 목록·상세).

mod catalog;
mod chat;
mod following;
mod status;

pub use catalog::TraversalOptions;
pub use following::{FOLLOWING_PAGE_SIZE, FOLLOWING_ROW_LIMIT, following_max_pages};
pub use status::LIVE_STATUS_SHARE_AGE;
