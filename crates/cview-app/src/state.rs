//! Tauri 관리 상태 — 하위 크레이트 서비스와 `cview-app-core` 뷰모델을 한데 묶는다
//! (Swift `AppDependencies` 의 최소판).
//!
//! 화면 로직은 app-core 쪽에 있다: 팔로잉은 [`FollowingStore`], 인기는 [`AllBroadcastsViewModel`],
//! 검색은 [`SearchViewModel`], 채팅은 [`ChatViewModel`], 재생은 [`PlayerViewModel`]. 명령 계층
//! (`commands`)은 그 상태를 기존 DTO 로 바꿔 돌려준다. 전역 상태 규칙은 app-core [`AppState`].
//!
//! 하위 모듈: `chat_shell`(채팅 엔진 어댑터 — 화면으로 흘리기·백그라운드 묶음), `chat_sessions`(세션 키·요청 순번·추가 채팅 세션),
//! `init`(서비스 만들기·인증 경계), `lifecycle`(재생 정지·종료 정리), `watch`(시청 기록·체크포인트), `store`(스토어 열기·복구).
//! 바깥 경로(`crate::state::…`)는 아래 `pub use` 로 그대로 둔다.

use std::sync::{Arc, Mutex, MutexGuard};

use cview_app_core::app_state::AppState;
use cview_app_core::caching::following_store::FollowingStore;
use cview_app_core::services::live_watch_events::LiveWatchReporter;
use cview_app_core::viewmodels::all_broadcasts::AllBroadcastsViewModel;
use cview_app_core::viewmodels::chat::ChatViewModel;
use cview_app_core::viewmodels::player::PlayerViewModel;
use cview_app_core::viewmodels::search::SearchViewModel;
use cview_auth::{AuthManager, ChzzkOAuthService, CookieManager};
use cview_core::error::ApiError;
use cview_networking::ChzzkApiClient;
use cview_persistence::{DataStore, SettingsStore};
use cview_player::hlsjs::HlsJsStreamingProfile;
use tauri::async_runtime::JoinHandle;

use crate::dto::{PlayerEventDto, TaggedChatEvent};
use crate::engine::{CommandSink, WebViewHlsEngine};

mod chat_sessions;
mod chat_shell;
mod init;
mod lifecycle;
mod store;
#[cfg(test)]
mod tests;
mod watch;

pub use chat_sessions::{ChatOpGate, MAIN_CHAT_SESSION, chat_session_key};
pub use store::store_path;

/// 잠금 — 다른 스레드가 쥔 채 패닉했어도(독) 값을 그대로 쓴다. 이 모듈의 동기 잠금은 모두 이 규칙이다.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 스토어 파일 이름 (Swift `CView_v2.store`).
pub const STORE_FILE_NAME: &str = "CView_v2.store";
/// 설정 외부 미러 파일 이름.
pub const SETTINGS_SNAPSHOT_FILE_NAME: &str = "settings.json";

/// 플레이어 페이지 hls.js 기본 프로필(뷰모델이 설정의 지연 프리셋으로 덮어쓴다).
pub const PLAYER_PROFILE: HlsJsStreamingProfile = HlsJsStreamingProfile::LowLatency;
/// 단독 시청 화면의 시청 이벤트 화면 키(멀티라이브 패인은 `pane-<번호>`).
pub const VIEWER_WATCH_SOURCE: &str = "viewer";

pub type SessionChatSink = Arc<dyn Fn(&str, &str, TaggedChatEvent) + Send + Sync>;

/// 셸이 프런트엔드로 내보내는 통로 — `lib.rs` 가 `AppHandle` 로 만든다.
#[derive(Clone)]
pub struct ShellSinks {
    /// `player://command` — 플레이어 페이지 함수 호출(`{ fn, args }`).
    pub player_command: CommandSink,
    /// `player://event`.
    pub player_event: Arc<dyn Fn(PlayerEventDto) + Send + Sync>,
    /// `chat://event`.
    pub chat_event: Arc<dyn Fn(TaggedChatEvent) + Send + Sync>,
    /// `chat://session-event` — 추가 채팅 세션(멀티채팅) `{ session, event }`.
    pub chat_session_event: SessionChatSink,
}

impl ShellSinks {
    /// 아무 데도 보내지 않는 통로(테스트).
    pub fn noop() -> Self {
        Self {
            player_command: Arc::new(|_| {}),
            player_event: Arc::new(|_| {}),
            chat_event: Arc::new(|_| {}),
            chat_session_event: Arc::new(|_, _, _| {}),
        }
    }
}

/// 앱 전역 서비스.
pub struct AppServices {
    pub api: ChzzkApiClient,
    pub auth: AuthManager,
    pub cookies: Arc<CookieManager>,
    pub oauth: Arc<ChzzkOAuthService>,
    pub data_store: Option<DataStore>,
    pub(crate) server_data: Option<Arc<crate::server_data::ServerData>>,
    pub settings: SettingsStore,
    /// app-core 전역 상태(로그인·저장소·인증 경계).
    pub app_state: Mutex<AppState>,
    /// 팔로잉 폴 단일 비행 스토어.
    pub following: FollowingStore,
    /// 마지막 팔로잉 폴 실패(성공하면 비운다).
    pub following_error: Arc<Mutex<Option<ApiError>>>,
    /// 인기(전체방송) 목록.
    pub popular: AllBroadcastsViewModel,
    /// 통합 검색.
    pub search: SearchViewModel,
    /// 채팅(기본 세션 — 시청 화면·멀티라이브·채팅만 보기).
    pub chat: ChatViewModel,
    /// 추가 채팅 세션(멀티채팅) — 세션 키별 뷰모델(선행 작업 2: 채팅 다중 세션화).
    pub chat_sessions: Mutex<std::collections::HashMap<String, ChatViewModel>>,
    /// 추가 채팅 세션 → 그 세션을 연 창 라벨. 보조 창이 OS 닫기로 사라져도 세션을 정리하려고.
    pub chat_session_windows: Mutex<std::collections::HashMap<String, String>>,
    /// 세션별 채팅 연결·해제 요청 순번.
    pub chat_ops: ChatOpGate,
    /// 라이브 재생.
    pub player: PlayerViewModel,
    /// 플레이어 페이지 엔진(앱 수명 동안 하나, 뷰모델에 주입돼 있다).
    pub engine: Arc<WebViewHlsEngine>,
    /// 재생 시작·정지 직렬화 — 지금 재생 중인 채널.
    pub player_channel: tokio::sync::Mutex<Option<String>>,
    /// 라이브 상세를 기다리는 시작 요청도 다음 시작·닫기로 취소한다.
    player_requests: Mutex<lifecycle::PlayerRequests>,
    /// 지금 단독 재생 중인 원본 스트림 주소와 채널 이름(녹화용).
    /// 단독 시청 화면이 재생 중인 스트림 — (주소, 채널 이름, 인증 키가 필요한 암호화 방송인가). 녹화가 쓴다.
    /// 재연결이 새 재생 주소를 받으면 그 주소로 바꾼다 — 예전엔 시작 때 주소만 남아, 오래 본 뒤나 주소를 다시 받은 재연결
    /// 뒤에 녹화를 시작하면 만료된 토큰으로 재생목록이 거절돼 곧바로 '재생목록을 잃어' 멈췄다.
    pub playing_stream: Arc<Mutex<Option<(url::Url, String, bool)>>>,
    /// 방송 녹화(원본 StreamRecordingService).
    pub recorder: cview_player::recording::StreamRecordingService,
    /// 라이브 단독 보기(멀티라이브 무대 패인) 녹화.
    pub live_recording: crate::commands::recording::LiveRecording,
    /// 진행 중인 시청 기록 — (채널, 시작 시각). 정지할 때 끝낸다(원본 WatchHeartbeatCenter).
    pub watch_record: Mutex<Option<(String, chrono::DateTime<chrono::Utc>)>>,
    /// 치지직 시청 이벤트(시청자 수·계정 시청 기록 반영). 멀티라이브 패인과 같은 보고자를 쓴다.
    pub watch_events: LiveWatchReporter,
    pub sinks: ShellSinks,
    /// 열린 로그인 창 작업.
    pub login_task: Mutex<Option<JoinHandle<()>>>,
}

impl std::fmt::Debug for AppServices {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppServices")
            .field("auth", &self.auth)
            .field("data_store", &self.data_store)
            .finish_non_exhaustive()
    }
}

/// 이 앱의 보안 저장소 서비스명. Swift 앱(`com.cview.auth`)과 같은 키체인 항목을 쓰면 서명이 다른
/// 이 앱이 읽을 때마다 macOS 가 키체인 비밀번호를 묻는다 — 번들 ID 를 따라 따로 둔다.
#[cfg_attr(not(test), allow(dead_code))]
pub const KEYCHAIN_SERVICE_NAME: &str = "app.cview.rust.auth";

/// 번들 ID 를 따르는 키체인 서비스명 — 배포 앱(`app.cview.rust`)은 [`KEYCHAIN_SERVICE_NAME`] 그대로이고,
/// 다른 ID 로 만든 시험 빌드는 자기 항목을 쓴다(배포 앱의 항목을 읽다가 키체인 암호 창을 띄우지 않게).
pub fn keychain_service_name(identifier: &str) -> String {
    format!("{identifier}.auth")
}
