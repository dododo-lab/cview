//! `Sources/CViewApp/Navigation` 포팅 중 남은 것 — 딥링크 파싱과 라이브 허브 모드.
//!
//! | Swift | Rust |
//! |---|---|
//! | `DeepLinkRouter.swift` 의 URL 파싱 | [`deep_link`] |
//! | `ViewModels/FollowingViewState.swift` 의 허브 모드 enum | [`hub_mode`] |
//!
//! 라우터(`AppRouter`)·사이드바 목적지는 앱 셸(app-ui)이 따로 구현해 옮기지 않았다.

pub mod deep_link;
pub mod hub_mode;

pub use deep_link::{DeepLink, PopularTab};
pub use hub_mode::{FollowingHubMode, LiveDiscoverySection};
