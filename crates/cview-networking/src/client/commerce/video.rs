//! 영상 후원 — 채널 설정·영상 정보·보내기 전 검사·본문·보낼 수 있는 주소 판정.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use super::{
    MAX_DONATION, MAX_VIDEO_TEXT, MIN_VIDEO_SECONDS, donation_extras, min_amount_or_default,
};

/// 채널의 영상 후원 설정(`donations/video-setting`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VideoDonationSetting {
    pub donation_active: bool,
    /// 구독자 전용인가(웹 설정 이름 그대로).
    pub is_allow_for_subscriber: bool,
    /// 한 번에 틀 수 있는 최대 길이(초, 0 이면 모름).
    pub max_duration_length: i64,
    pub min_currency_pay_amount: i64,
    /// 초당 치즈(없으면 웹도 가격을 계산하지 않는다).
    pub pay_amount_per_second: Option<i64>,
}

impl VideoDonationSetting {
    /// 실제 최소 후원액. 순수 함수.
    pub fn min_amount(&self) -> i64 {
        min_amount_or_default(self.min_currency_pay_amount)
    }

    /// 재생 초 → 치즈 — 웹 `Math.max(초 × 초당, 최소액)`. 초당 가격이 없으면 None. 순수 함수.
    pub fn price(&self, seconds: i64) -> Option<i64> {
        let per = self.pay_amount_per_second.filter(|p| *p > 0)?;
        Some(seconds.max(0).saturating_mul(per).max(self.min_amount()))
    }
}

/// 영상 정보(`service/v2/donation/videos`) — 모르는 필드는 비워 둔다(#216 교훈: 선택 필드 위주).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DonationVideoInfo {
    /// `YOUTUBE`·`CHZZK_CLIP` 등.
    pub video_type: Option<String>,
    /// 영상 길이(초).
    pub duration: i64,
    #[serde(alias = "videoTitle", alias = "clipTitle")]
    pub title: Option<String>,
    #[serde(alias = "thumbnailUrl", alias = "videoThumbnailImageUrl")]
    pub thumbnail_image_url: Option<String>,
    #[serde(alias = "author", alias = "ownerChannelName")]
    pub channel_name: Option<String>,
    pub adult: bool,
    pub kr_only_viewing: bool,
}

/// 영상 후원 한 건.
#[derive(Debug, Clone, PartialEq)]
pub struct VideoDonation {
    pub channel_id: String,
    pub live_id: i64,
    pub amount: i64,
    pub video_url: String,
    pub start_second: i64,
    pub end_second: i64,
    /// 영상 설명(웹 `videoDescription`, 40자).
    pub description: String,
    pub anonymous: bool,
    pub replace_prohibited_word: bool,
}

impl VideoDonation {
    /// 보내기 전 검사 — `video_len`(영상 길이, 0 이면 모름)·`max_seconds`(채널 상한, 0 이면 모름). 순수 함수.
    pub fn validate(&self, video_len: i64, max_seconds: i64) -> Result<(), String> {
        if self.channel_id.trim().is_empty() || self.live_id <= 0 {
            return Err("방송 중인 채널에만 후원할 수 있습니다".into());
        }
        if !is_donation_video_url(&self.video_url) {
            return Err("YouTube 또는 치지직 클립 주소만 보낼 수 있습니다".into());
        }
        if self.start_second < 0 || self.end_second <= self.start_second {
            return Err("재생 구간이 올바르지 않습니다".into());
        }
        let len = self.end_second - self.start_second;
        if len < MIN_VIDEO_SECONDS {
            return Err(format!("{MIN_VIDEO_SECONDS}초 이상 틀어야 합니다"));
        }
        if max_seconds > 0 && len > max_seconds {
            return Err(format!("이 채널은 {max_seconds}초까지 받습니다"));
        }
        if video_len > 0 && self.end_second > video_len {
            return Err("재생 구간이 영상 길이를 넘습니다".into());
        }
        if self.amount <= 0 || self.amount > MAX_DONATION {
            return Err("후원 금액이 올바르지 않습니다".into());
        }
        if self.description.chars().count() > MAX_VIDEO_TEXT {
            return Err(format!("영상 설명은 {MAX_VIDEO_TEXT}자까지 쓸 수 있습니다"));
        }
        Ok(())
    }

    /// `POST donate` 본문 — 웹 영상 후원(`donationType: 'VIDEO'`)과 같은 모양. 순수 함수.
    pub fn body(&self) -> Value {
        json!({
            "channelId": self.channel_id,
            "liveId": self.live_id,
            "isAnonymous": self.anonymous,
            "donationType": "VIDEO",
            "payType": "CURRENCY",
            "payAmount": self.amount,
            "donationVideoUrl": self.video_url.trim(),
            "extras": donation_extras(&self.channel_id),
            "startSecond": self.start_second,
            "endSecond": self.end_second,
            "videoDescription": self.description.trim(),
            "replaceProhibitWord": self.replace_prohibited_word,
        })
    }
}

/// 영상 후원으로 보낼 수 있는 주소인가 — 유튜브(watch·youtu.be·shorts)·치지직 클립만. 순수 함수.
pub fn is_donation_video_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw.trim()) else {
        return false;
    };
    if url.scheme() != "https" && url.scheme() != "http" {
        return false;
    }
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let host = host
        .strip_prefix("www.")
        .or_else(|| host.strip_prefix("m."))
        .unwrap_or(&host);
    let path = url.path();
    match host {
        "youtube.com" | "music.youtube.com" => {
            (path == "/watch" && url.query_pairs().any(|(k, v)| k == "v" && !v.is_empty()))
                || (path.starts_with("/shorts/") && path.len() > "/shorts/".len())
        }
        "youtu.be" => path.len() > 1,
        "chzzk.naver.com" => {
            (path.starts_with("/clips/") && path.len() > "/clips/".len())
                || path.starts_with("/embed/clip/")
        }
        _ => false,
    }
}
