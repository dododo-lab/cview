//! 서비스 만들기([`AppServices::initialize`])·app-core 전역 상태 잠금·인증 경계 넘기.

use std::path::Path;
use std::sync::{Arc, Mutex};

use cview_app_core::app_state::AppState;
use cview_app_core::caching::following_store::{FollowingPollSinkSlot, FollowingStore};
use cview_app_core::services::live_watch_events::LiveWatchReporter;
use cview_app_core::viewmodels::all_broadcasts::AllBroadcastsViewModel;
use cview_app_core::viewmodels::chat::{ChatDeps, ChatViewModel};
use cview_app_core::viewmodels::player::{PlayerCallbacks, PlayerViewModel};
use cview_app_core::viewmodels::search::{MemoryRecentSearchStore, SearchViewModel};
use cview_auth::{
    AuthManager, ChzzkOAuthService, CookieJar, CookieManager, KeychainService, OAuthConfig,
    WebViewDataStore,
};
use cview_core::models::live::LiveStatus;
use cview_core::utils::following_poll::FollowingPollOutcome;
use cview_networking::{ChzzkApiClient, ClientConfig, ReqwestTransport};
use cview_persistence::SettingsStore;
use cview_persistence::settings_store::MemoryDefaults;
use futures_util::FutureExt;

use super::chat_sessions::ChatOpGate;
use super::chat_shell::chat_engine_factory;
use super::lock;
use super::store::open_store;
use super::watch::recover_interrupted_watch_records;
use super::{AppServices, PLAYER_PROFILE, SETTINGS_SNAPSHOT_FILE_NAME, ShellSinks};
use crate::dto::PlayerEventDto;
use crate::engine::WebViewHlsEngine;

impl AppServices {
    /// 서비스를 만든다. tokio 런타임 안에서 불러야 한다(API 캐시 정리 작업을 띄운다).
    /// 인증 복원은 하지 않는다 — 호출자가 `auth.initialize()` 를 따로 부른다.
    ///
    /// `data_dir` 아래에 SQLite 스토어와 설정 미러를 둔다. 스토어를 열지 못하면 저장 없이 동작한다.
    pub async fn initialize(
        data_dir: &Path,
        keychain_service: &str,
        webview: Arc<dyn WebViewDataStore>,
        sinks: ShellSinks,
    ) -> Self {
        let keychain = Arc::new(KeychainService::new(keychain_service));
        let cookies = Arc::new(
            CookieManager::new(keychain.clone(), Arc::new(CookieJar::new()))
                .with_webview_store(webview),
        );
        let oauth = Arc::new(ChzzkOAuthService::new(OAuthConfig::chzzk(), keychain));
        let auth = AuthManager::new(cookies.clone(), oauth.clone(), None);

        let transport = match ReqwestTransport::new() {
            Ok(t) => t,
            Err(e) => panic!("HTTP 클라이언트를 만들 수 없습니다: {e}"),
        };
        let mut config = ClientConfig::new(Arc::new(transport));
        config.auth_provider = Some(Arc::new(auth.clone()));
        let api = ChzzkApiClient::new(config);

        let data_store = open_store(data_dir);
        recover_interrupted_watch_records(data_store.as_ref());
        let settings = SettingsStore::new(
            data_store.clone(),
            Some(data_dir.join(SETTINGS_SNAPSHOT_FILE_NAME)),
            Arc::new(MemoryDefaults::default()),
        );
        settings.load().await;
        api.update_network_settings(&settings.network());
        // 인증 복원(`AuthManager::initialize`)은 웹뷰 쿠키 저장소를 읽을 수 있어 메인 스레드를 막지 않도록
        // 앱 시작 뒤 별도 작업에서 한다(lib.rs).

        let app_state = AppState::new();

        let api_arc = Arc::new(api.clone());
        let following = FollowingStore::new(Some(api_arc.clone()));
        let following_error = Arc::new(Mutex::new(None));
        let error_slot = following_error.clone();
        following.set_sink(
            FollowingPollSinkSlot::Home,
            Some(Arc::new(move |outcome| {
                let error = match outcome {
                    FollowingPollOutcome::Success(_) => None,
                    FollowingPollOutcome::Failure(f) => Some(f.error),
                };
                *lock(&error_slot) = error;
                async {}.boxed()
            })),
        );
        let popular = AllBroadcastsViewModel::new(api_arc.clone());
        let search = SearchViewModel::new(api_arc, Arc::new(MemoryRecentSearchStore::default()));
        let chat = ChatViewModel::with_deps(ChatDeps {
            engine_factory: chat_engine_factory(cookies.clone(), sinks.chat_event.clone()),
            // 웹 화면이 엔진 이벤트를 직접 받는다 — 뷰모델 메시지 버퍼는 읽는 곳이 없다.
            track_messages: false,
            ..ChatDeps::default()
        });

        let engine = Arc::new(WebViewHlsEngine::new(
            sinks.player_command.clone(),
            PLAYER_PROFILE,
            false,
        ));
        let player = PlayerViewModel::new(None);
        player.inject_engine(engine.clone());
        // 라이브 되감기 — 로컬 프록시가 받은 조각을 인메모리 링에 기록한다(설정 liveRewind*·로컬 프록시일 때만 붙는다).
        player.set_timeshift_recorder_factory(Some(
            cview_player::proxy::timeshift_ring::memory_ring_recorder_factory(),
        ));
        player.apply_settings(&settings.player(), false);
        let player_event = sinks.player_event.clone();
        let watch_events = LiveWatchReporter::new(Arc::new(api.clone()));
        let ended_api = api.clone();
        let refresh_api = api.clone();
        let playing_stream: Arc<Mutex<Option<(url::Url, String, bool)>>> = Arc::default();
        let refreshed_stream = playing_stream.clone();
        player.set_callbacks(PlayerCallbacks {
            // 재연결 루프가 방송 종료를 알아야 "재연결 최대 횟수 초과" 대신 종료로 끝난다.
            on_check_stream_ended: Some(Arc::new(move |channel_id| {
                let api = ended_api.clone();
                async move {
                    api.live_status(&channel_id)
                        .await
                        .is_ok_and(|s| s.status != LiveStatus::Open)
                }
                .boxed()
            })),
            // 재연결이 처음 받은 마스터 URL(만료 토큰)만 다시 쓰지 않게 같은 채널의 재생 URL 을 새로 받는다.
            on_refresh_stream_url: Some(Arc::new(move |channel_id| {
                let api = refresh_api.clone();
                let stream = refreshed_stream.clone();
                async move {
                    let info = api.live_detail(&channel_id, true).await.ok()?;
                    let url = crate::playback::refreshed_stream_url(&info)?;
                    if let Some(playing) = lock(&stream).as_mut() {
                        playing.0 = url.clone();
                    }
                    Some(url)
                }
                .boxed()
            })),
            on_stream_event: Some(Arc::new(move |event| {
                if let Some(dto) = PlayerEventDto::from_stream_event(event) {
                    player_event(dto);
                }
            })),
            ..PlayerCallbacks::default()
        });

        Self {
            api,
            auth,
            cookies,
            oauth,
            data_store,
            server_data: crate::server_data::ServerData::open(data_dir),
            settings,
            app_state: Mutex::new(app_state),
            following,
            following_error,
            popular,
            search,
            chat,
            chat_sessions: Mutex::new(std::collections::HashMap::new()),
            chat_session_windows: Mutex::new(std::collections::HashMap::new()),
            chat_ops: ChatOpGate::default(),
            player,
            engine,
            player_channel: tokio::sync::Mutex::new(None),
            player_requests: Mutex::new(super::lifecycle::PlayerRequests::default()),
            watch_record: Mutex::new(None),
            watch_events,
            playing_stream,
            recorder: cview_player::recording::StreamRecordingService::new(),
            live_recording: crate::commands::recording::LiveRecording::default(),
            sinks,
            login_task: Mutex::new(None),
        }
    }

    /// app-core 전역 상태 잠금.
    pub fn app_state(&self) -> std::sync::MutexGuard<'_, AppState> {
        lock(&self.app_state)
    }

    /// 인증 상태 반영 — 로그인 여부가 바뀌었으면 app-core 인증 경계를 넘고 계정별 캐시를 비운다.
    /// 경계를 넘었으면 `true`.
    pub async fn sync_authentication(&self) -> bool {
        let authenticated = self.auth.is_authenticated();
        let crossed = {
            let mut st = self.app_state();
            st.is_auth_initialized = true;
            if st.is_logged_in == authenticated {
                false
            } else {
                let epoch = st.begin_authentication_ui_transition();
                st.apply_login_result(epoch, authenticated);
                true
            }
        };
        if crossed {
            self.following.reset_for_account_boundary();
            // [68차] 앞 계정의 팔로잉 오류도 버린다 — 경계에서 진행 중이던 조회가 취소(Cancelled, 결과 없음)로 끝나면 화면이 앞 계정의
            //   오류 문구를 보였다. 비어 있으면 명령이 한 번 더 받는다(live.rs following_lives).
            *lock(&self.following_error) = None;
            // 40차(network N05): 이전 계정의 시청 세션 ID·누적 시간을 새 쿠키로 이어 보내지 않는다.
            self.watch_events.restart_for_account();
            let mut chat = self.chat.lock();
            chat.current_user_uid = None;
            chat.current_user_nickname = None;
            drop(chat);
            // [62차] 추가 채팅 세션(멀티라이브 패인·채팅 창)도 앞 계정 신원을 버린다 — 예전엔 메인 세션만 비워, 로그아웃 뒤
            // 같은 방 다시 붙기가 토큰에서 실패하면(Rust 가 지금 연결을 지킨다) 패인 채팅이 앞 계정 uid 로 보내기가 열린 채 남았다.
            // 보내기는 uid 가 있어야 열린다(`can_send_chat`) — 다음에 성공한 연결이 새 신원으로 다시 채운다.
            let sessions: Vec<ChatViewModel> =
                lock(&self.chat_sessions).values().cloned().collect();
            for vm in sessions {
                let mut s = vm.lock();
                s.current_user_uid = None;
                s.current_user_nickname = None;
            }
        }
        crossed
    }
}
