//! 미션 후원 — 채널 설정·진행 중 미션 목록·미션 제안·상금 더하기.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    MAX_DONATION, MAX_DONATION_TEXT, MAX_MISSION_SECONDS, MIN_MISSION_SECONDS, group,
    min_amount_or_default,
};

/// 채널의 미션 후원 설정(`donations/mission-setting`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MissionDonationSetting {
    pub donation_active: bool,
    pub min_currency_pay_amount: i64,
    pub max_currency_pay_amount: i64,
    /// 실패 시 스트리머에게 가는 응원 비율(%).
    pub fail_cheering_rate: i64,
}

impl MissionDonationSetting {
    /// 실제 최소 상금. 순수 함수.
    pub fn min_amount(&self) -> i64 {
        min_amount_or_default(self.min_currency_pay_amount)
    }

    /// 실제 최대 상금(웹 기본 300만). 순수 함수.
    pub fn max_amount(&self) -> i64 {
        if self.max_currency_pay_amount > 0 {
            self.max_currency_pay_amount.min(MAX_DONATION)
        } else {
            MAX_DONATION
        }
    }
}

/// 진행 중 미션 목록 한 쪽.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MissionPage {
    pub data: Vec<MissionItem>,
}

/// 미션 한 건 — 웹이 두 가지 이름(목록 `totalAmount`·채팅 `totalPayAmount`)을 쓴다.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MissionItem {
    pub mission_donation_id: String,
    pub mission_text: Option<String>,
    /// `APPROVED`(진행 중)·`PENDING`(수락 대기)·`EXPIRED`·`COMPLETED`.
    pub status: Option<String>,
    /// `ALONE`·`GROUP`(함께 상금을 더할 수 있다) 등.
    #[serde(alias = "missionType")]
    pub mission_donation_type: Option<String>,
    #[serde(alias = "totalPayAmount")]
    pub total_amount: i64,
    #[serde(alias = "payAmount")]
    pub amount: i64,
    pub participation_count: i64,
    #[serde(alias = "durationTime")]
    pub mission_duration_time: i64,
    pub mission_created_time: Option<String>,
    pub mission_end_time: Option<String>,
    pub anonymous: bool,
    pub user: Option<MissionUser>,
}

/// 미션을 제안한 사람.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MissionUser {
    pub nickname: Option<String>,
}

/// 미션 제안 한 건.
#[derive(Debug, Clone, PartialEq)]
pub struct MissionDonation {
    pub channel_id: String,
    pub live_id: i64,
    pub amount: i64,
    pub text: String,
    pub duration_seconds: i64,
    pub anonymous: bool,
    pub replace_prohibited_word: bool,
}

impl MissionDonation {
    /// 보내기 전 검사. 순수 함수.
    pub fn validate(&self, setting: &MissionDonationSetting) -> Result<(), String> {
        if self.channel_id.trim().is_empty() || self.live_id <= 0 {
            return Err("방송 중인 채널에만 미션을 제안할 수 있습니다".into());
        }
        if self.text.trim().is_empty() {
            return Err("미션 내용을 적어 주세요".into());
        }
        if self.text.chars().count() > MAX_DONATION_TEXT {
            return Err(format!(
                "미션 내용은 {MAX_DONATION_TEXT}자까지 쓸 수 있습니다"
            ));
        }
        if self.amount < setting.min_amount() {
            return Err(format!(
                "상금은 {}치즈부터입니다",
                group(setting.min_amount())
            ));
        }
        if self.amount > setting.max_amount() {
            return Err(format!(
                "상금은 {}치즈까지입니다",
                group(setting.max_amount())
            ));
        }
        if !(MIN_MISSION_SECONDS..=MAX_MISSION_SECONDS).contains(&self.duration_seconds) {
            return Err("미션 시간이 올바르지 않습니다".into());
        }
        Ok(())
    }

    /// `POST mission-donate` 본문 — 웹 `Cp(...)` 와 같은 모양. 순수 함수.
    pub fn body(&self) -> Value {
        json!({
            "channelId": self.channel_id,
            "liveId": self.live_id,
            "isAnonymous": self.anonymous,
            "donationType": "MISSION",
            "payType": "CURRENCY",
            "payAmount": self.amount,
            "donationText": self.text.trim(),
            "missionDurationTime": self.duration_seconds,
            "replaceProhibitWord": self.replace_prohibited_word,
        })
    }
}

/// 진행 중 미션에 상금 더하기.
#[derive(Debug, Clone, PartialEq)]
pub struct MissionParticipation {
    pub channel_id: String,
    pub live_id: i64,
    pub mission_donation_id: String,
    pub amount: i64,
    pub anonymous: bool,
}

impl MissionParticipation {
    /// 보내기 전 검사. 순수 함수.
    pub fn validate(&self, setting: &MissionDonationSetting) -> Result<(), String> {
        if self.channel_id.trim().is_empty() || self.live_id <= 0 {
            return Err("방송 중인 채널의 미션에만 참여할 수 있습니다".into());
        }
        if self.mission_donation_id.trim().is_empty() {
            return Err("참여할 미션을 골라 주세요".into());
        }
        if self.amount < setting.min_amount() {
            return Err(format!(
                "{}치즈부터 더할 수 있습니다",
                group(setting.min_amount())
            ));
        }
        if self.amount > setting.max_amount() {
            return Err(format!(
                "{}치즈까지 더할 수 있습니다",
                group(setting.max_amount())
            ));
        }
        Ok(())
    }

    /// `POST mission-participation-donate` 본문 — 웹 `US(...)` 와 같은 모양. 순수 함수.
    pub fn body(&self) -> Value {
        json!({
            "channelId": self.channel_id,
            "liveId": self.live_id,
            "donationType": "MISSION_PARTICIPATION",
            "payType": "CURRENCY",
            "payAmount": self.amount,
            "relatedMissionDonationId": self.mission_donation_id,
            "isAnonymous": self.anonymous,
        })
    }
}
