//! `Sources/CViewApp/Actions/CViewAction.swift` 중 딥링크가 쓰는 라이브 열기 방식.
//!
//! 원본의 단일 액션 모델(`CViewAction`·레지스트리)은 앱 셸이 프런트엔드 명령으로 따로 구현해 옮기지 않았다.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LiveOpenMode {
    /// 단일 시청.
    Watch,
    /// 멀티라이브 추가.
    Multi,
    /// 채팅만.
    ChatOnly,
}

impl LiveOpenMode {
    pub fn raw_value(self) -> &'static str {
        match self {
            Self::Watch => "watch",
            Self::Multi => "multi",
            Self::ChatOnly => "chatOnly",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_values_are_stable() {
        assert_eq!(LiveOpenMode::Watch.raw_value(), "watch");
        assert_eq!(LiveOpenMode::Multi.raw_value(), "multi");
        assert_eq!(LiveOpenMode::ChatOnly.raw_value(), "chatOnly");
        assert_eq!(
            serde_json::to_string(&LiveOpenMode::ChatOnly).unwrap(),
            "\"chatOnly\""
        );
    }
}
