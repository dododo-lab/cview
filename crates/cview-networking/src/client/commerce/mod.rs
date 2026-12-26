//! 치즈 후원·구독·치즈 충전 — 치지직 웹(`chzzk.naver.com`)의 유료 기능 API.
//!
//! 경로·본문은 치지직 웹 번들(2026-12, `index-*.js`)의 axios 호출을 그대로 옮겼다. 기본 주소는
//! `https://api.chzzk.naver.com/commercial/v1`(웹의 `LIVE_COMMERCIAL`), 후원 설정만 `service/v1`.
//!
//! | 기능 | 웹 함수 | 요청 |
//! |---|---|---|
//! | 치즈 잔액 | `yp` | `GET coin/balance` → `coinBalance` |
//! | 유료 약관 동의 여부 | `Pp` | `GET terms/common-paid/agree` → `agree` |
//! | 채팅 후원 설정 | `TS` | `GET service/v1/channels/{id}/donations/chat-setting` |
//! | 채팅 후원 | `Sp` | `POST donate` (JSON) |
//! | 내 구독 상태 | `Ef` | `GET subscribe/channels/{id}` |
//! | 구독 티어·가격 | `Df` | `GET channels/{id}/subscription/tiers` |
//! | 선물 가격 | `xf` | `GET channels/{id}/subscription/gift/tiers` |
//! | 받는 사람 검색·검증 | `Nte`·`Pte` | `GET subscription/gift/candidate/by-nickname`·`valid` |
//! | 선물 결제 창 | `bf` | `POST gift/subscription/purchase` → 결제 창 주소 |
//! | 구독 결제 시작 | `Of` | `POST subscribe/channels/{id}?tier=TIER_n&month=m` → 결제 창 주소 |
//! | 치즈 충전 시작 | `bp` | `POST coin/purchase/reserv?quantity=n&coinPurchaseRequestType=DIRECT` → 결제 창 주소 |
//! | 영상 후원 설정 | `ES` | `GET service/v1/channels/{id}/donations/video-setting` |
//! | 영상 정보 확인 | `kS` | `GET service/v2/donation/videos?videoURL=…&channelId=…` |
//! | 영상 후원 | `Sp` | `POST donate` (`donationType: VIDEO`, `startSecond`·`endSecond`·`donationVideoUrl`) |
//! | 미션 후원 설정 | `DS` | `GET service/v1/channels/{id}/donations/mission-setting` |
//! | 진행 중 미션 | `BS` | `GET service/v1/channels/{id}/donations/missions?page&size&mine&filterStatus=APPROVED&filterStatus=PENDING` |
//! | 미션 제안 | `Cp` | `POST mission-donate` (`donationType: MISSION`, `missionDurationTime` 초) |
//! | 미션 참여 | `US` | `POST mission-participation-donate` (`MISSION_PARTICIPATION`, `relatedMissionDonationId`) |
//!
//! 돈이 오가는 요청이라 일반 요청 경로(캐시·재시도)를 타지 않는다 — 한 번만 보내고, 서버가 돌려준
//! `code`·`message`(치즈 부족·금칙어·제재 등)를 그대로 [`CommerceError::Rejected`] 로 올린다.
//! 결제(구독·충전)는 네이버페이 화면이 필요해 여기서는 결제 창 주소만 받는다 — 앱이 그 주소를 창으로 연다.
//!
//! 나눈 파일: `models`(잔액·약관·채팅 후원 설정·구독 응답), `chat`(채팅 후원), `video`(영상 후원),
//! `mission`(미션 제안·참여), `requests`(요청·응답 해석·결제 창 주소 검사). 이 파일에는 상수·오류·공용 도우미를 둔다.

use cview_core::error::ApiError;
use serde_json::json;

mod chat;
mod mission;
mod models;
mod requests;
mod video;

pub use chat::*;
pub use mission::*;
pub use models::*;
pub use requests::{GiftAccount, checked_payment_url};
pub use video::*;

/// 웹 기본 최소 후원액(`minCurrencyPayAmount ?? 1e3`).
pub const DEFAULT_MIN_DONATION: i64 = 1_000;
/// 웹이 한 번에 받는 최대 후원액(`l > 3e6` 이면 막는다).
pub const MAX_DONATION: i64 = 3_000_000;
/// 후원 메시지 최대 길이(웹 입력 제한과 같은 100자).
pub const MAX_DONATION_TEXT: usize = 100;

/// 금칙어가 섞여 있다 — 웹은 `replaceProhibitWord: true` 로 다시 보낼지 묻는다.
pub const CODE_PROHIBITED_WORD: i64 = 9012;
/// 유료 기능을 쓰려면 본인 확인 등 추가 절차가 필요하다(웹은 별도 안내 창을 띄운다).
pub const CODE_VERIFICATION_REQUIRED: i64 = 6005;
/// 채널·계정 제재로 막혔다.
pub const CODE_RESTRICTED: i64 = 9021;
/// 미션 — 방금 제안했다(웹: 60초 뒤 다시).
pub const CODE_MISSION_WAIT: i64 = 6021;
/// 미션 — 진행 중 미션이 너무 많다(웹: 최대 10개).
pub const CODE_MISSION_FULL: i64 = 6022;
/// 미션 — 이미 끝난 미션이다.
pub const CODE_MISSION_ENDED: i64 = 6023;
/// 영상 — 유튜브 조회 한도를 넘었다.
pub const CODE_VIDEO_QUOTA: i64 = 7001;
/// 영상 — 볼 수 없는 영상이다.
pub const CODE_VIDEO_UNAVAILABLE: i64 = 7010;
/// 영상 — 아직 인코딩 중인 영상이다.
pub const CODE_VIDEO_ENCODING: i64 = 7011;
/// 영상 후원 — 웹이 막는 가장 짧은 재생 길이(초).
pub const MIN_VIDEO_SECONDS: i64 = 5;
/// 영상 후원 설명 최대 길이(웹 입력 제한 40자).
pub const MAX_VIDEO_TEXT: usize = 40;
/// 미션 제한 시간 범위(초) — 웹 기본 30분. 서버가 다시 검사한다.
pub const MIN_MISSION_SECONDS: i64 = 60;
pub const MAX_MISSION_SECONDS: i64 = 24 * 60 * 60;

/// 유료 요청 실패.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum CommerceError {
    /// 보내지 못했거나(네트워크·로그인) 응답을 읽지 못했다.
    #[error(transparent)]
    Api(#[from] ApiError),
    /// 서버가 거절했다 — `message` 는 치지직이 준 문구(없으면 코드별 기본 문구).
    #[error("{message}")]
    Rejected {
        status: u16,
        code: i64,
        message: String,
    },
    /// 앱이 정한 안내 — 보내기 전에 멈췄거나, 보낸 결과를 알 수 없을 때.
    #[error("{0}")]
    Notice(&'static str),
}

impl CommerceError {
    /// 서버 거절 코드(있으면).
    pub fn code(&self) -> Option<i64> {
        match self {
            CommerceError::Rejected { code, .. } => Some(*code),
            CommerceError::Api(_) | CommerceError::Notice(_) => None,
        }
    }
}

/// 서버 문구가 비었을 때 보일 기본 문구. 순수 함수.
pub fn rejection_message(code: i64, server: Option<&str>) -> String {
    if let Some(m) = server.map(str::trim).filter(|m| !m.is_empty()) {
        return m.to_string();
    }
    match code {
        CODE_PROHIBITED_WORD => "금칙어가 들어 있어 보낼 수 없습니다".into(),
        CODE_VERIFICATION_REQUIRED => {
            "유료 기능을 쓰려면 치지직 웹에서 본인 확인을 먼저 마쳐 주세요".into()
        }
        CODE_RESTRICTED => "이용이 제한되어 있어 진행할 수 없습니다".into(),
        CODE_MISSION_WAIT => "미션은 60초 뒤에 다시 제안할 수 있습니다".into(),
        CODE_MISSION_FULL => "진행 중인 미션이 많아 지금은 제안할 수 없습니다 — 최대 10개".into(),
        CODE_MISSION_ENDED => "이미 끝난 미션입니다".into(),
        CODE_VIDEO_QUOTA => "영상 정보를 지금 확인할 수 없습니다 — 잠시 뒤 다시 해 주세요".into(),
        CODE_VIDEO_UNAVAILABLE => "볼 수 없는 영상입니다 — 주소를 확인해 주세요".into(),
        CODE_VIDEO_ENCODING => "영상이 아직 처리 중입니다 — 잠시 뒤 다시 해 주세요".into(),
        _ => format!("요청을 처리하지 못했습니다 ({code})"),
    }
}

/// 채널 설정의 최소 금액 — 0 이하(설정 없음)면 웹 기본 최소 후원액. 순수 함수.
fn min_amount_or_default(configured: i64) -> i64 {
    if configured > 0 {
        configured
    } else {
        DEFAULT_MIN_DONATION
    }
}

/// 후원 본문의 `extras`(문자열 JSON) — 채팅·영상 후원이 같은 값을 쓴다. 순수 함수.
fn donation_extras(channel_id: &str) -> String {
    json!({
        "chatType": "STREAMING",
        "osType": "PC",
        "streamingChannelId": channel_id,
        "emojis": {},
    })
    .to_string()
}

/// 천 단위 쉼표. 순수 함수.
fn group(n: i64) -> String {
    let s = n.abs().to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if n < 0 { format!("-{out}") } else { out }
}

/// 경로 한 칸으로 안전하게 — 채널 ID 는 16진수지만 화면에서 온 값이라 `/`·`?` 를 막는다. 순수 함수.
fn path_segment(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect()
}

#[cfg(test)]
mod tests;
