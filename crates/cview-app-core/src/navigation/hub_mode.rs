//! 라이브 허브 모드.
//!
//! 원본: `Sources/CViewApp/ViewModels/FollowingViewState.swift` 의 `FollowingHubMode` 와
//! `Views/Search/LiveDiscoveryWorkspace.swift` 의 `LiveDiscoverySection`.
//!
//! 딥링크(`cview://following?mode=…`)가 이 값을 쓴다.

use serde::{Deserialize, Serialize};

/// 라이브 메뉴(상주 라이브 화면)의 모드. ⚠ rawValue 는 영속 키라 바꾸지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FollowingHubMode {
    #[serde(rename = "탐색")]
    Explore,
    #[serde(rename = "시청")]
    Watch,
    #[serde(rename = "멀티")]
    Multi,
    #[serde(rename = "검색")]
    Search,
    #[serde(rename = "인기")]
    Popular,
    #[serde(rename = "카테고리")]
    Category,
}

impl FollowingHubMode {
    pub const ALL: [Self; 6] = [
        Self::Explore,
        Self::Watch,
        Self::Multi,
        Self::Search,
        Self::Popular,
        Self::Category,
    ];

    /// 상주 라이브 화면이 전환하는 모드 — 사이드바의 라이브·시청·멀티라이브 행.
    pub const TOP_LEVEL_MODES: [Self; 3] = [Self::Explore, Self::Watch, Self::Multi];

    pub fn raw_value(self) -> &'static str {
        match self {
            Self::Explore => "탐색",
            Self::Watch => "시청",
            Self::Multi => "멀티",
            Self::Search => "검색",
            Self::Popular => "인기",
            Self::Category => "카테고리",
        }
    }

    pub fn from_raw(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|m| m.raw_value() == raw)
    }

    pub fn discovery_section(self) -> Option<LiveDiscoverySection> {
        match self {
            Self::Search => Some(LiveDiscoverySection::Search),
            Self::Popular => Some(LiveDiscoverySection::Popular),
            Self::Category => Some(LiveDiscoverySection::Category),
            _ => None,
        }
    }

    /// URL/단축어에서 쓰는 **영문** 토큰.
    pub fn deep_link_token(self) -> &'static str {
        match self {
            Self::Explore => "explore",
            Self::Watch => "watch",
            Self::Multi => "multi",
            Self::Search => "search",
            Self::Popular => "popular",
            Self::Category => "category",
        }
    }

    /// URL 토큰에서 복원. 영문 토큰(대소문자 무시)과 한글 rawValue 를 둘 다 받는다.
    pub fn from_deep_link_token(token: &str) -> Option<Self> {
        let lowered = token.to_lowercase();
        if let Some(m) = Self::ALL
            .into_iter()
            .find(|m| m.deep_link_token() == lowered)
        {
            return Some(m);
        }
        Self::from_raw(token)
    }

    /// 스테이지 전체를 점유하는 모드인가.
    pub fn occupies_full_stage(self) -> bool {
        matches!(self, Self::Search | Self::Popular | Self::Category)
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Explore => "개요",
            Self::Watch => "시청",
            Self::Multi => "멀티",
            Self::Search => "검색",
            Self::Popular => "방송&클립",
            Self::Category => "카테고리",
        }
    }

    pub fn icon(self) -> &'static str {
        match self {
            Self::Explore => "safari",
            Self::Watch => "play.rectangle",
            Self::Multi => "square.grid.2x2",
            Self::Search => "magnifyingglass",
            Self::Popular => "dot.radiowaves.left.and.right",
            Self::Category => "rectangle.3.group.fill",
        }
    }

    /// 상주 라이브 화면(`FollowingView`) 안에서 전환되는 모드인가.
    pub fn is_live_workspace_mode(self) -> bool {
        self.discovery_section().is_none()
    }
}

/// 라이브 밖 발견 화면(검색·인기·카테고리).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LiveDiscoverySection {
    Search,
    Popular,
    Category,
}

impl LiveDiscoverySection {
    pub fn mode(self) -> FollowingHubMode {
        match self {
            Self::Search => FollowingHubMode::Search,
            Self::Popular => FollowingHubMode::Popular,
            Self::Category => FollowingHubMode::Category,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deep_link_tokens_round_trip_and_accept_korean_raw() {
        for mode in FollowingHubMode::ALL {
            assert_eq!(
                FollowingHubMode::from_deep_link_token(mode.deep_link_token()),
                Some(mode)
            );
            assert_eq!(
                FollowingHubMode::from_deep_link_token(mode.raw_value()),
                Some(mode)
            );
        }
        assert_eq!(
            FollowingHubMode::from_deep_link_token("MULTI"),
            Some(FollowingHubMode::Multi)
        );
        assert_eq!(FollowingHubMode::from_deep_link_token("nope"), None);
    }

    #[test]
    fn serde_uses_korean_raw_values() {
        let json = serde_json::to_string(&FollowingHubMode::Popular).unwrap();
        assert_eq!(json, "\"인기\"");
    }

    #[test]
    fn deep_link_tokens_accept_case_and_korean_and_display_names() {
        assert_eq!(
            FollowingHubMode::from_deep_link_token("WATCH"),
            Some(FollowingHubMode::Watch)
        );
        assert_eq!(
            FollowingHubMode::from_deep_link_token("카테고리"),
            Some(FollowingHubMode::Category)
        );
        assert!(FollowingHubMode::Popular.occupies_full_stage());
        assert!(!FollowingHubMode::Multi.occupies_full_stage());
        assert_eq!(FollowingHubMode::Explore.display_name(), "개요");
    }

    #[test]
    fn discovery_modes_are_not_live_workspace() {
        assert!(FollowingHubMode::Explore.is_live_workspace_mode());
        assert!(!FollowingHubMode::Category.is_live_workspace_mode());
        assert!(FollowingHubMode::Search.occupies_full_stage());
    }
}
