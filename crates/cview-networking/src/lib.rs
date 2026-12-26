//! CViewNetworking 포팅: CHZZK API 클라이언트 (`Sources/CViewNetworking`).
//!
//! - [`endpoint`]: 엔드포인트 정의 (`APIEndpoint.swift`)
//! - [`response`]: 응답 래퍼·목록/팔로잉 타입 (`APIResponse.swift`)
//! - [`validator`]: 방어적 디코딩 (`ResponseValidator.swift`)
//! - [`cache`]: 응답 캐시 (`ResponseCache.swift`)
//! - [`gate`]: 전송 속도·동시 수 제한 (`APIRequestGate.swift`)
//! - [`client`]: API 클라이언트 (`ChzzkAPIClient*.swift`)
//! - [`client_ads`]: 치지직 프리롤 광고(노출 여부·GFP 일정·워터폴)
//! - [`collector`]: 전체 라이브 커서 수집 (`ChzzkAPIClient+LiveCollection.swift`)
//! - [`bootstrap`]: 채팅 세션 부트스트랩 (`ChatSessionBootstrap.swift`)
//! - [`transport`]: HTTP 전송 추상화(reqwest + rustls)
//!
//! 포팅하지 않은 것: 이미지 캐시, 인증서 핀닝(TODO), 요청 장부·픽스처·장애 주입.

#![forbid(unsafe_code)]

pub mod bootstrap;
pub mod cache;
pub mod client;
pub mod client_ads;
mod client_content;
mod client_live;
pub mod client_watch;
pub mod collector;
pub mod constants;
pub mod endpoint;
pub mod gate;
pub mod headers;
pub mod observer;
pub mod response;
pub mod transport;
pub mod validator;
mod wait;

pub use cache::ResponseCache;
pub use client::commerce::{
    self as commerce, ChatDonation, ChatDonationSetting, CheeseBalance, CommerceError,
    DonationVideoInfo, MissionDonation, MissionDonationSetting, MissionItem, MissionParticipation,
    PaidTermsAgreement, SubscriptionStatus, SubscriptionTiers, VideoDonation, VideoDonationSetting,
};
pub use client::{AgedResponse, ChzzkApiClient, ClientConfig, ResponseBody};
pub use client_content::{CHANNEL_POSTS_PAGE_SIZE, emoticon_family};
pub use client_live::{
    FOLLOWING_PAGE_SIZE, FOLLOWING_ROW_LIMIT, LIVE_STATUS_SHARE_AGE, TraversalOptions,
    following_max_pages,
};
pub use endpoint::{ChzzkEndpoint, TopLivesSortType};
pub use response::{ChzzkResponse, PagedContent};
pub use transport::{
    HttpRequest, HttpResponse, HttpTransport, RequestRoute, ReqwestTransport, TransportError,
};
