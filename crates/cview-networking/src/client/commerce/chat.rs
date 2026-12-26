//! 채팅 치즈 후원 — 보내기 전 검사와 `POST donate` 본문.

use serde_json::{Value, json};

use super::{MAX_DONATION, MAX_DONATION_TEXT, donation_extras, group};

// MARK: - 요청 모델

/// 채팅 치즈 후원 한 건.
#[derive(Debug, Clone, PartialEq)]
pub struct ChatDonation {
    pub channel_id: String,
    pub live_id: i64,
    pub amount: i64,
    pub text: String,
    pub anonymous: bool,
    /// 금칙어를 `*` 로 바꿔 보내기(웹의 '금칙어 바꿔 보내기').
    pub replace_prohibited_word: bool,
}

impl ChatDonation {
    /// 보내기 전 검사 — 서버까지 가지 않고 막을 수 있는 것. 순수 함수.
    pub fn validate(&self, min_amount: i64) -> Result<(), String> {
        if self.channel_id.trim().is_empty() || self.live_id <= 0 {
            return Err("방송 중인 채널에만 후원할 수 있습니다".into());
        }
        if self.amount < min_amount.max(1) {
            return Err(format!("{}치즈부터 후원할 수 있습니다", group(min_amount)));
        }
        if self.amount > MAX_DONATION {
            return Err(format!(
                "한 번에 {}치즈까지 후원할 수 있습니다",
                group(MAX_DONATION)
            ));
        }
        if self.text.chars().count() > MAX_DONATION_TEXT {
            return Err(format!(
                "후원 메시지는 {MAX_DONATION_TEXT}자까지 쓸 수 있습니다"
            ));
        }
        Ok(())
    }

    /// `POST donate` 본문 — 웹 `Sp({... donationType: 'CHAT', payType: 'CURRENCY' ...})` 와 같은 모양. 순수 함수.
    /// 읽어 주기(TTS)는 쓰지 않는다(`useSpeech: false`).
    pub fn body(&self) -> Value {
        json!({
            "channelId": self.channel_id,
            "liveId": self.live_id,
            "isAnonymous": self.anonymous,
            "donationType": "CHAT",
            "payType": "CURRENCY",
            "payAmount": self.amount,
            "donationText": self.text.trim(),
            "donationImageUrl": "",
            "donationVideoUrl": "",
            "replaceProhibitWord": self.replace_prohibited_word,
            "useSpeech": false,
            "extras": donation_extras(&self.channel_id),
        })
    }
}
