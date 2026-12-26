//! 채팅 설정 열거형(`SettingsModels+Chat.swift`).

use serde::{Deserialize, Serialize};

// MARK: - 채팅 설정 열거형

/// 채팅 표시 모드.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatDisplayMode {
    /// 사이드 패널 (기본)
    #[default]
    Side,
    /// 비디오 오버레이
    Overlay,
    /// 숨김
    Hidden,
}

impl ChatDisplayMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::Side => "사이드",
            Self::Overlay => "화면 위",
            Self::Hidden => "숨김",
        }
    }
}

/// 시청·멀티라이브 채팅에 공통으로 적용하는 시각 디자인.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatDesignStyle {
    #[default]
    Unified,
    Chzzk,
    Hybrid,
    Kakao,
    Imessage,
    /// 과거 저장값 및 디자인 비교 렌더에만 남긴다.
    Calm,
    Compact,
    Dashboard,
}

impl ChatDesignStyle {
    pub const SELECTABLE: [ChatDesignStyle; 5] = [
        Self::Unified,
        Self::Chzzk,
        Self::Hybrid,
        Self::Kakao,
        Self::Imessage,
    ];

    pub fn uses_conversation_cards(self) -> bool {
        matches!(self, Self::Unified | Self::Hybrid)
    }

    pub fn uses_event_rail(self) -> bool {
        self.uses_conversation_cards() || self == Self::Dashboard
    }

    pub fn uses_messenger_bubbles(self) -> bool {
        matches!(self, Self::Kakao | Self::Imessage)
    }

    pub fn uses_line_chrome(self) -> bool {
        self == Self::Chzzk || self.uses_messenger_bubbles()
    }

    /// 저장 문자열 → 선택 가능한 스타일(아니면 `Unified`). `ChatSettings` 디코더 규칙.
    pub fn from_saved(raw: Option<&str>) -> Self {
        Self::SELECTABLE
            .into_iter()
            .find(|s| Some(s.raw_value()) == raw)
            .unwrap_or(Self::Unified)
    }

    pub fn raw_value(self) -> &'static str {
        match self {
            Self::Unified => "unified",
            Self::Chzzk => "chzzk",
            Self::Hybrid => "hybrid",
            Self::Kakao => "kakao",
            Self::Imessage => "imessage",
            Self::Calm => "calm",
            Self::Compact => "compact",
            Self::Dashboard => "dashboard",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Unified => "Chat Lounge",
            Self::Chzzk => "치지직 스타일",
            Self::Hybrid => "Chat Lounge × CHZZK",
            Self::Kakao => "카카오톡형 말풍선",
            Self::Imessage => "iMessage형 말풍선",
            Self::Calm => "A · 차분한 레일",
            Self::Compact => "B · 고밀도 대화",
            Self::Dashboard => "C · 채널·이벤트 관제",
        }
    }
}

/// 채팅 메시지 row 정렬 모드.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatMessageAlignment {
    #[default]
    Auto,
    Leading,
    Trailing,
}

impl ChatMessageAlignment {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Auto => "자동 (자연스러운 흐름)",
            Self::Leading => "왼쪽",
            Self::Trailing => "오른쪽",
        }
    }
}
