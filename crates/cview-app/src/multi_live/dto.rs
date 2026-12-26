//! 프런트엔드로 보내는 멀티라이브 상태·명령 페이로드.

use cview_app_core::viewmodels::multi_live::MultiLiveLoadState;
use serde::Serialize;

/// 패인 상태.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum PaneStateDto {
    Idle,
    Loading,
    Playing,
    Offline,
    Error { message: String },
}

impl From<&MultiLiveLoadState> for PaneStateDto {
    fn from(s: &MultiLiveLoadState) -> Self {
        match s {
            MultiLiveLoadState::Idle => Self::Idle,
            MultiLiveLoadState::Loading => Self::Loading,
            MultiLiveLoadState::Playing { .. } => Self::Playing,
            MultiLiveLoadState::Offline => Self::Offline,
            MultiLiveLoadState::Error(message) => Self::Error {
                message: message.clone(),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiLivePaneDto {
    pub id: String,
    /// 플레이어 iframe 슬롯 — 엔진이 없으면 `None`.
    pub slot: Option<u32>,
    pub channel_id: String,
    pub channel_name: String,
    pub live_title: String,
    /// 라이브 썸네일(`{type}` 치환됨) — 라이브 머리줄 칩의 미리보기 말풍선이 영상 전에 먼저 보여 준다.
    pub thumbnail_url: Option<String>,
    pub profile_image_url: Option<String>,
    /// 인증 마크 종류(`"partner"` · `"challenger"` · `"official"`).
    pub verified_badge: Option<String>,
    pub viewer_count_text: String,
    /// 누적 시청자 수 — 아직 모르면 0.
    pub accumulate_count: i64,
    pub accumulate_count_text: String,
    /// 방송 시작 시각(RFC 3339) — 경과 시간 표시용.
    pub open_date: Option<String>,
    pub is_muted: bool,
    pub is_audible: bool,
    pub is_audio_only: bool,
    pub state: PaneStateDto,
    pub chat_channel_id: Option<String>,
    /// 대역폭 코디네이터가 건 높이 상한(0 = 없음).
    pub max_height_cap: i64,
    /// 디코드 예산·가림·시청 모드로 로딩을 멈춘 패인 — 화면의 첫 프레임 감시가 다시 연결하지 않게.
    pub decode_suspended: bool,
    /// 멀티라이브 보기에 올린 패인인가 — 라이브 단독 보기에서 멀티라이브 상한보다 많이 담아 온 채 멀티라이브로
    /// 돌아오면 고른(없으면 최근에 본) 채널만 `true`, 나머지는 멀티라이브에서 숨는다. 그 밖에는 늘 `true`.
    pub in_multi_view: bool,
    /// 사람이 멈춰 둔 채 끝난 방송이 다시 켜졌다 — 저절로 다시 재생하지 않고 화면의 '이어 보기'를 기다린다.
    pub resume_held: bool,
    /// 오류로 멈췄지만 앱이 곧 스스로 다시 연결한다 — 화면이 기다리면 되는지 직접 눌러야 하는지 알려 준다.
    pub auto_retry: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiLiveStateDto {
    pub sessions: Vec<MultiLivePaneDto>,
    pub selected_id: Option<String>,
    /// 포커스 레이아웃의 메인 패인(없으면 선택 패인).
    pub focus_main_id: Option<String>,
    /// 지금 보기(라이브 단독 보기면 라이브, 아니면 멀티라이브)에 더 넣을 수 있는가와 그 상한.
    pub can_add: bool,
    pub max_sessions: usize,
    /// 라이브 단독 보기에 담는 추가(카드로 열기·머리줄 채널 추가) — 지금 어느 보기든 이 상한을 따른다.
    pub can_add_live: bool,
    pub max_live_sessions: usize,
    /// 멀티라이브 보기 상한.
    pub max_multi_sessions: usize,
    pub layout: String,
    /// 포커스 메인 위치 — `left` / `right` / `top` / `bottom`.
    pub focus_direction: String,
    /// 포커스 메인 패인 비율(0.45~0.85).
    pub focus_ratio: f64,
    /// 사용자 배치 그리드의 열·행 비율(0.2~0.8).
    pub horizontal_ratio: f64,
    pub vertical_ratio: f64,
    /// 여러 패인 소리 모드.
    pub multi_audio: bool,
    /// 라이브 메뉴에서 단독으로 보는(무대에 올린) 세션 — 원본 `FollowingHubMode.watch` 의 stage.
    pub watch_id: Option<String>,
    /// 멀티라이브 그리드에서 '한 채널 크게'로 키운 세션(`multilive_set_zoom`) — 감춘 패인은 로딩을 멈춘다.
    pub zoom_id: Option<String>,
    /// [56차 R] 마지막으로 적용한 확대 요청 순번 — 화면이 보낸 요청이 적용됐는지(또는 더 새 요청에 밀렸는지) 안다.
    pub zoom_seq: u64,
    /// 상태 순번 — 내용이 바뀔 때만 오른다(같은 내용 비교에서는 0 으로 둔 값끼리 비교).
    pub rev: u64,
}

/// `multilive://command` 페이로드 — `{ slot, command: { "fn", "args" } }`.
#[derive(Debug, Clone, Serialize)]
pub struct SlotCommandPayload {
    pub slot: u32,
    pub command: cview_player::hlsjs::JsCall,
}
