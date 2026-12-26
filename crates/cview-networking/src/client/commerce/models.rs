//! 응답 모델 — 치즈 잔액·유료 약관·채팅 후원 설정·구독 상태와 티어.

use serde::{Deserialize, Deserializer, Serialize};

use super::min_amount_or_default;

// MARK: - 응답 모델

/// 치즈 잔액.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CheeseBalance {
    pub coin_balance: i64,
}

/// 유료 이용 약관 동의 여부.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PaidTermsAgreement {
    pub agree: bool,
}

/// `null` 이면 기본값 — 정해 두지 않은 칸을 서버가 `null` 로 준다.
fn null_as_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

/// 채널의 채팅 후원 설정.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatDonationSetting {
    /// 스트리머가 채팅 후원을 받는가.
    #[serde(deserialize_with = "null_as_default")]
    pub donation_active: bool,
    /// 최소 후원액(0 이면 웹 기본 1,000).
    #[serde(deserialize_with = "null_as_default")]
    pub min_currency_pay_amount: i64,
}

impl ChatDonationSetting {
    /// 실제 최소 후원액. 순수 함수.
    pub fn min_amount(&self) -> i64 {
        min_amount_or_default(self.min_currency_pay_amount)
    }
}

/// 내 구독 상태(`subscribe/channels/{id}`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubscriptionStatus {
    /// 채널이 구독을 받지 않는다.
    pub subscription_disabled: bool,
    /// 지금 구독 중.
    pub subscribing: bool,
    pub info: Option<SubscriptionInfo>,
}

/// 구독 중일 때의 자세한 정보.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubscriptionInfo {
    pub tier_no: Option<i64>,
    pub tier_name: Option<String>,
    pub total_month: Option<i64>,
    /// 다음 결제(갱신) 시각 — 서버 문자열 그대로.
    pub next_publish_ymdt: Option<String>,
    pub status: Option<String>,
    /// `AUTO_RENEWAL` 등.
    pub renewal_type: Option<String>,
    pub last_badge_image_url: Option<String>,
    pub payment_platform_type: Option<String>,
}

/// 구독 티어 목록(`channels/{id}/subscription/tiers`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubscriptionTiers {
    /// 앞에서부터 1티어, 2티어(웹은 `list[tier - 1]` 로 읽는다).
    pub subscription_tier_info_list: Vec<SubscriptionTier>,
    pub tts_benefit_max_count: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubscriptionTier {
    pub tier_name: Option<String>,
    pub subscription_month_price_list: Vec<SubscriptionMonthPrice>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubscriptionMonthPrice {
    /// 결제 개월 수.
    pub month: i64,
    /// 그 기간의 총 결제 금액(원).
    pub price: i64,
    /// 한 달 기준 금액(원).
    pub monthly_pricing: Option<i64>,
}

/// 선물 전용 상품. 일반 구독 할인 가격과 섞지 않는다.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GiftProducts {
    pub tier_info_list: SubscriptionTiers,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GiftRecipient {
    pub user_id_hash: String,
    pub nickname: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GiftValidity {
    pub invalid_candidate_list: Vec<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GiftOrder {
    pub channel_id: String,
    pub tier: i64,
    pub quantity: i64,
    pub anonymous: bool,
    pub manual: bool,
    pub total: i64,
    pub recipients: Vec<GiftRecipient>,
}

impl GiftOrder {
    pub fn matches_quote(&self, tiers: &SubscriptionTiers) -> bool {
        if !(1..=2).contains(&self.tier)
            || !(1..=100).contains(&self.quantity)
            || self.channel_id.trim().is_empty()
            || self.recipients.len() > 10
            || self.manual == self.recipients.is_empty()
            || (!self.recipients.is_empty() && self.quantity as usize != self.recipients.len())
        {
            return false;
        }
        let mut seen = std::collections::HashSet::new();
        if self.recipients.iter().any(|r| {
            r.nickname.trim().is_empty()
                || r.user_id_hash.trim().is_empty()
                || !seen.insert(&r.user_id_hash)
        }) {
            return false;
        }
        tiers
            .subscription_tier_info_list
            .get(self.tier as usize - 1)
            .and_then(|t| {
                t.subscription_month_price_list
                    .iter()
                    .find(|m| m.month == 1)
            })
            .is_some_and(|m| m.price > 0 && m.price.checked_mul(self.quantity) == Some(self.total))
    }

    pub(super) fn payload(&self, live_id: Option<i64>) -> serde_json::Value {
        let ids: Vec<_> = self.recipients.iter().map(|r| &r.user_id_hash).collect();
        let mut data = serde_json::json!({
            "channelId": self.channel_id, "tier": format!("TIER_{}", self.tier),
            "quantity": self.quantity, "isAnonymous": self.anonymous,
            "selectionType": if ids.is_empty() { "RANDOM" } else { "MANUAL" },
            "receiverUserIdHashs": ids,
        });
        if let Some(id) = live_id {
            data["liveId"] = id.into();
        }
        data
    }
}

#[cfg(test)]
mod gift_tests {
    use super::*;

    #[test]
    fn gift_quote_and_selection() {
        let products: GiftProducts = serde_json::from_str(
            r#"{"tierInfoList":{"subscriptionTierInfoList":[{"subscriptionMonthPriceList":[{"month":1,"price":5000}]}]}}"#,
        )
        .unwrap();
        let tiers = products.tier_info_list;
        let mut order = GiftOrder {
            channel_id: "channel".into(),
            tier: 1,
            quantity: 2,
            anonymous: true,
            manual: false,
            total: 10000,
            recipients: vec![],
        };
        assert!(order.matches_quote(&tiers));
        assert_eq!(order.payload(None)["selectionType"], "RANDOM");
        assert!(order.payload(None).get("liveId").is_none());
        let user = GiftRecipient {
            user_id_hash: "one".into(),
            nickname: "하나".into(),
        };
        order.manual = true;
        assert!(!order.matches_quote(&tiers));
        order.recipients.push(user.clone());
        assert!(!order.matches_quote(&tiers));
        order.recipients.push(user);
        assert!(!order.matches_quote(&tiers));
        order.recipients[1].user_id_hash = "two".into();
        assert!(order.matches_quote(&tiers));
        let body = order.payload(Some(42));
        assert_eq!(body["selectionType"], "MANUAL");
        assert_eq!(
            body["receiverUserIdHashs"],
            serde_json::json!(["one", "two"])
        );
        assert_eq!(body["liveId"], 42);
        assert_eq!(body["isAnonymous"], true);
        order.total = 9999;
        assert!(!order.matches_quote(&tiers));
        order.quantity = 11;
        order.total = 55000;
        order.recipients = (0..11)
            .map(|i| GiftRecipient {
                user_id_hash: i.to_string(),
                nickname: i.to_string(),
            })
            .collect();
        assert!(!order.matches_quote(&tiers));
        order.manual = false;
        order.recipients.clear();
        assert!(order.matches_quote(&tiers));
        for n in [0, 101] {
            order.quantity = n;
            order.total = n * 5000;
            assert!(!order.matches_quote(&tiers));
        }
    }
}
