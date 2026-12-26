//! 설정 도메인 모델 포팅:
//! - `Sources/CViewCore/Models/SettingsModels.swift` (스크린샷 포맷, 플레이어 설정, 실험 스위치)
//! - `Sources/CViewCore/Models/SettingsModels+AppConfig.swift` (일반/외관/네트워크 설정, 프리셋, 테마)
//! - `Sources/CViewCore/Models/SettingsModels+Chat.swift` 의 열거형(`ChatDisplayMode`·`ChatDesignStyle`·
//!   `ChatMessageAlignment`). `ChatSettings` 본체는 채팅 모델(`ChatBackgroundSettings`)에 의존하므로
//!   채팅 모델 포트(`models::chat`)가 들어온 뒤 옮긴다.
//!
//! [SET-3 2026-08-11] 저장본 호환 규칙(원본과 동일):
//! - **없는 키는 기본값**으로 채운다 — 구조체 단위 `#[serde(default)]`.
//! - **있는데 형식이 어긋난 값은 오류**다(Swift `decodeIfPresent` 와 같은 엄격도).
//! - 범위 밖 값은 디코딩 시 클램프한다(필드별 `deserialize_with`).
//!
//! 나눈 파일:
//! - `player`: 스크린샷 포맷·플레이어 설정과 그 디코딩 규칙
//! - `latency`: 레이턴시 프리셋
//! - `experimental`: 실험 재생 스위치
//! - `general`: 일반 설정·데이터 절약
//! - `appearance`: 외관 설정·모션·프레임·사이드바·화면 크기·사용률 범위·테마·투명도
//! - `network`: 네트워크 설정·프리셋
//! - `chat`: 채팅 설정 열거형

mod appearance;
mod chat;
mod experimental;
mod general;
mod latency;
mod network;
mod player;

pub use appearance::*;
pub use chat::*;
pub use experimental::*;
pub use general::*;
pub use latency::*;
pub use network::*;
pub use player::*;

#[cfg(test)]
mod tests;
