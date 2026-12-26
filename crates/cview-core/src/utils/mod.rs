//! `Sources/CViewCore/Utilities` 의 순수 로직 포팅 (+ `Networking/ChzzkThumbnailTier.swift`).
//!
//! 플랫폼 종속 유틸(`Logging`·`PowerSourceMonitor`·`CursorHelper`·`DiagnosticResourceSampler` 등)은
//! 옮기지 않는다 — 로깅은 `tracing` 으로 대체한다.

pub mod broadcast_display;
pub mod catalog_sweep;
pub mod data_freshness;
pub mod ewma;
pub mod fast_date_parser;
pub mod following_poll;
pub mod levenshtein;
pub mod live_detail_refresh;
pub mod media_url_policy;
pub mod multi_chat_panel_width;
pub mod naver_cookie_policy;
pub mod perf_tuning;
pub mod pid;
pub mod refresh_schedule;
pub mod relative_time;
pub mod split_resize;
pub mod stable_hash;
pub mod system_load;
pub mod thumbnail_tier;
pub mod time;
pub mod traffic;
pub mod value_shapes;
pub mod watch_duration;

pub use ewma::EwmaCalculator;
pub use pid::PidController;
pub use refresh_schedule::{RefreshContext, RefreshDemand, RefreshJobId, RefreshSchedule};
pub use system_load::SystemLoadMode;
