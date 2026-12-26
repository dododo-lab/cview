//! 채널 상세·VOD·클립·개인 데이터(즐겨찾기·메모·북마크·최근 시청)·파일 저장 명령.
//!
//! 원본 화면: `ChannelInfoView`, `ChannelVODClipTab`, `PopularClipsView`, `VODBrowseView`,
//! `RecentFavoritesView`, `ChannelMemoSheet`, 북마크 단축키, 스크린샷·채팅 내보내기 저장.
//! 하위 크레이트 모델(`VodInfo`, `ClipInfo`, `ChannelInfo` …)은 이미 camelCase 로 직렬화되므로
//! 그대로 내보내고, 페이지 응답만 [`PageDto`] 로 평평하게 만든다.
//!
//! 하위 모듈: `channel`(채널 화면), `video`(인기 클립·다시보기 검색·클립 재생), `following`(팔로우·팔로잉),
//! `saved`(즐겨찾기·최근 시청·메모), `bookmark`(스트림 북마크), `files`(파일 저장), `external`(외부 앱으로 열기).
//! 바깥 경로(`commands::content::…`, `generate_handler!` 목록 포함)는 아래 `pub use` 로 그대로 둔다 — Tauri 명령은
//! 숨은 `__cmd__…` 매크로도 함께 다시 내보내야 하므로 모듈 전체(`*`)를 내보낸다.

use serde::Serialize;

use super::CommandError;

mod bookmark;
mod channel;
mod external;
mod files;
mod following;
mod saved;
#[cfg(test)]
mod tests;
mod video;

pub use bookmark::*;
pub use channel::*;
pub use external::*;
pub use files::*;
pub use following::*;
pub use saved::*;
pub use video::*;

/// 페이지 응답.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageDto<T> {
    pub items: Vec<T>,
    pub total_count: Option<i64>,
    /// 다음 페이지가 있다 — 전체 개수를 알면 `시작 위치 + 받은 개수 < 전체`, 모르면 요청한 크기만큼 왔는지로 추정.
    pub has_more: bool,
}

impl<T> PageDto<T> {
    /// `start` 는 이 페이지 앞에 있는 항목 수(offset, 또는 page × size).
    pub fn new(items: Vec<T>, total_count: Option<i64>, start: i64, requested: i64) -> Self {
        let received = items.len() as i64;
        let has_more = match total_count {
            // 빈 페이지면 total 이 남아 있어도 멈춘다(오래된 total 로 빈 요청을 되풀이하지 않게).
            Some(total) => received > 0 && start.saturating_add(received) < total,
            None => received >= requested,
        };
        Self {
            items,
            total_count,
            has_more,
        }
    }
}

/// 0부터 세는 페이지 번호의 시작 위치.
fn page_start(page: i64, size: i64) -> i64 {
    page.saturating_mul(size)
}

fn store_err(e: impl std::fmt::Display) -> CommandError {
    CommandError(format!("저장소 오류: {e}"))
}
