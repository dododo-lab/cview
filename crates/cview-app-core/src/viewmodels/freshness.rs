//! 섹션 신선도 표시.
//!
//! 원본: `Sources/CViewApp/Views/Components/FreshnessCaption.swift`(`DataOrigin`·`FreshnessDisplay`).

use serde::Serialize;

use cview_core::utils::data_freshness::{self, FreshnessBand, FreshnessPolicy};
use cview_core::utils::time::Date;

/// 값이 어디서 왔는가.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DataOrigin {
    Snapshot,
    Network,
}

/// 섹션 머리 캡션과 시청자 수 흐림 여부.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshnessDisplay {
    pub caption: Option<String>,
    pub viewers_stale: bool,
}

impl FreshnessDisplay {
    pub const NONE: Self = Self {
        caption: None,
        viewers_stale: false,
    };

    pub fn make(
        fetched_at: Option<&Date>,
        origin: DataOrigin,
        policy: &FreshnessPolicy,
        now: &Date,
    ) -> Self {
        let Some(fetched_at) = fetched_at else {
            return Self::NONE;
        };
        let restored = origin == DataOrigin::Snapshot;
        let band = data_freshness::band(Some(fetched_at), policy, now);
        Self {
            caption: data_freshness::section_caption(Some(fetched_at), restored, policy, now),
            viewers_stale: restored || band != FreshnessBand::Fresh,
        }
    }
}

#[cfg(test)]
mod tests {
    use chrono::{Duration as ChronoDuration, TimeZone, Utc};

    use super::*;

    #[test]
    fn freshness_display_rules() {
        let now = Utc.timestamp_opt(1_700_000_000, 0).unwrap();
        assert_eq!(
            FreshnessDisplay::make(None, DataOrigin::Network, &FreshnessPolicy::POPULAR, &now),
            FreshnessDisplay::NONE
        );
        let fresh = FreshnessDisplay::make(
            Some(&now),
            DataOrigin::Network,
            &FreshnessPolicy::POPULAR,
            &now,
        );
        assert_eq!(fresh, FreshnessDisplay::NONE);
        let restored_young = FreshnessDisplay::make(
            Some(&now),
            DataOrigin::Snapshot,
            &FreshnessPolicy::POPULAR,
            &now,
        );
        assert!(restored_young.viewers_stale);
        let old = now - ChronoDuration::seconds(12 * 60);
        let stale = FreshnessDisplay::make(
            Some(&old),
            DataOrigin::Network,
            &FreshnessPolicy::POPULAR,
            &now,
        );
        assert!(stale.viewers_stale);
        assert_eq!(stale.caption.as_deref(), Some("12분 전 기준"));
    }
}
