use super::*;

use std::collections::HashMap;

use async_trait::async_trait;
use cview_app_core::services::live_watch_events::LiveWatchReporter;
use cview_app_core::viewmodels::multi_live::deps::{
    ChatConnectionKind, LaunchPlan, LaunchPlanError, MultiLiveChat, MultiLiveEnginePool,
    MultiLiveHlsEngine, MultiLivePlayer, MultiLiveSessionBackend, MultiLiveSessionFactory,
    MultiLiveStreamRequest, SharedHlsEngine, WatchRecordStart,
};
use cview_app_core::viewmodels::multi_live::layout::LayoutPrefsStore;
use cview_app_core::viewmodels::multi_live::{
    MultiLiveAddSessionResult, MultiLiveDeps, MultiLiveFocusDirection, MultiLiveGridLayoutMode,
    MultiLiveLayoutRatios, MultiLiveLoadState, MultiLiveManager,
};
use cview_auth::CookieManager;
use cview_core::models::settings::PlayerSettings;
use cview_networking::ChzzkApiClient;
use cview_persistence::{DataStore, SettingsStore};
use cview_player::coordinator::StreamPhase;
use cview_player::policy::SessionTier;

use crate::playback::PlaybackPlanError;

struct NoWatchApi;

#[async_trait]
impl cview_app_core::services::live_watch_events::WatchEventApi for NoWatchApi {
    async fn live_watch_status(
        &self,
        _: &str,
    ) -> Result<cview_networking::client_watch::LiveWatchStatus, cview_core::error::ApiError> {
        unreachable!("재생하지 않은 테스트는 시청 이벤트를 보내지 않는다")
    }
    async fn current_live_id(&self, _: &str) -> Result<i64, cview_core::error::ApiError> {
        unreachable!("재생하지 않은 테스트는 시청 이벤트를 보내지 않는다")
    }
    async fn post_live_watch_event(
        &self,
        _: &cview_networking::client_watch::LiveWatchEvent,
    ) -> Result<(), cview_core::error::ApiError> {
        unreachable!("재생하지 않은 테스트는 시청 이벤트를 보내지 않는다")
    }
}

#[tokio::test]
async fn shell_backend_writes_watch_history() {
    let store = DataStore::open_in_memory().unwrap();
    let backend = ShellBackend {
        api: ChzzkApiClient::new(cview_networking::ClientConfig::new(Arc::new(
            cview_networking::ReqwestTransport::new().unwrap(),
        ))),
        settings: SettingsStore::new(
            None,
            None,
            Arc::new(cview_persistence::settings_store::MemoryDefaults::default()),
        ),
        registry: Arc::default(),
        auth_key_channels: Arc::default(),
        data_store: Some(store.clone()),
    };
    let record = WatchRecordStart {
        channel_id: "c1".into(),
        channel_name: "채널".into(),
        thumbnail_url: None,
        avatar_url: Some("https://example.com/a.png".into()),
        category_name: Some("게임".into()),
    };
    let started = backend
        .start_watch_record(&record)
        .await
        .expect("저장소가 있으면 기록을 시작한다(예전엔 None)")
        .unwrap();
    assert_eq!(
        backend.checkpoint_watch_record("c1", started).await,
        Some(Ok(true))
    );
    assert_eq!(
        backend.end_watch_record("c1", started).await,
        Some(Ok(true))
    );
    let rows = store.all_watch_history_rows().unwrap();
    assert_eq!(rows.len(), 1);
    assert!(rows[0].ended_at.is_some());
    // 카테고리도 남긴다 — 예전엔 이 경로의 기록이 늘 '분류 없음'이었다.
    assert_eq!(rows[0].category_name.as_deref(), Some("게임"));
    // 아바타도 채널 행에 남긴다(보관함·사이드바 최근 본 채널).
    let ch = store.fetch_recent_items(5).unwrap();
    assert_eq!(
        ch[0].image_url.as_deref(),
        Some("https://example.com/a.png")
    );
}

fn test_pane(settings: &PlayerSettings) -> Arc<PanePlayer> {
    let engine = Arc::new(PaneEngine::new(0, Arc::new(|_, _| {})));
    let cookies = Arc::new(CookieManager::new(
        Arc::new(cview_auth::secret_store::KeychainService::in_memory()),
        Arc::new(cview_auth::cookie::CookieJar::new()),
    ));
    PanePlayer::new(
        Some(engine),
        cookies,
        Arc::new(Mutex::new(HashMap::new())),
        settings,
        LiveWatchReporter::new(Arc::new(NoWatchApi)),
    )
}

fn test_stream_request(settings: PlayerSettings) -> MultiLiveStreamRequest {
    MultiLiveStreamRequest {
        channel_id: "테스트 채널".into(),
        stream_url: "http://127.0.0.1:9/live.m3u8".into(),
        channel_name: "테스트".into(),
        live_title: "라이브 검사".into(),
        player_settings: settings,
        plan: LaunchPlan::default(),
        match_web_v2_source_eligible: true,
    }
}

#[tokio::test]
async fn pane_start_honors_player_settings() {
    let settings = PlayerSettings {
        low_latency_mode: false,
        stream_proxy_mode: cview_core::models::stream_proxy::StreamProxyMode::None,
        ..Default::default()
    };
    let pane = test_pane(&settings);
    pane.start_stream(test_stream_request(settings.clone()))
        .await;
    let coordinator = pane.vm.read().coordinator().cloned().unwrap();
    assert!(
        !coordinator.configuration().enable_low_latency,
        "끄기로 설정한 저지연 제어가 켜졌다"
    );
    assert_eq!(
        coordinator.configuration().stream_proxy_mode,
        settings.stream_proxy_mode
    );
    pane.stop_stream().await;
}

#[tokio::test]
async fn pane_reconnect_checks_stream_ended_probe() {
    let pane = test_pane(&PlayerSettings::default());
    pane.set_stream_ended_probe(Some(Arc::new(|| Box::pin(async { true }))));
    pane.start_stream(test_stream_request(PlayerSettings::default()))
        .await;
    let coordinator = pane.vm.read().coordinator().cloned().unwrap();
    coordinator.trigger_reconnect("방송 종료 검사", false);
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    assert_eq!(
        coordinator.phase(),
        StreamPhase::StreamEnded,
        "종료된 방송에 재연결을 시도했다"
    );
    pane.stop_stream().await;
}

/// 페이지의 '라이브 끝에 멈춤' 신호(`streamEndSuspected`)가 폴링·재연결을 기다리지 않고 방송 종료로 이어진다.
#[tokio::test]
async fn suspected_stream_end_message_ends_the_pane() {
    let pane = test_pane(&PlayerSettings::default());
    pane.set_stream_ended_probe(Some(Arc::new(|| Box::pin(async { true }))));
    pane.start_stream(test_stream_request(PlayerSettings::default()))
        .await;
    let coordinator = pane.vm.read().coordinator().cloned().unwrap();
    let message =
        serde_json::json!({"type": "streamEndSuspected", "data": {"kind": "endlist", "heldMs": 0}});
    let (_, message) = cview_player::hlsjs::JsMessage::parse(&message, 0.0).unwrap();
    pane.handle_page_message(&message).await;
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    assert_eq!(coordinator.phase(), StreamPhase::StreamEnded);
    pane.stop_stream().await;
}

type SentLog = Arc<Mutex<Vec<(u32, String)>>>;

fn pool() -> (Arc<PanePool>, SentLog) {
    let sent = Arc::new(Mutex::new(Vec::new()));
    let log = sent.clone();
    let pool = Arc::new(PanePool::new(Arc::new(
        move |slot, call: cview_player::hlsjs::JsCall| {
            log.lock().unwrap().push((slot, call.to_string()));
        },
    )));
    (pool, sent)
}

struct NoFactory;
impl MultiLiveSessionFactory for NoFactory {
    fn make_player(&self, _e: Option<SharedHlsEngine>) -> Arc<dyn MultiLivePlayer> {
        unreachable!()
    }
    fn make_chat(&self) -> Arc<dyn MultiLiveChat> {
        unreachable!()
    }
}

async fn menu_test_manager(n: usize) -> (MultiLiveManager, Vec<Arc<PaneEngine>>, Vec<uuid::Uuid>) {
    let (pool, _) = pool();
    pool.set_max_pool_size(n).await;
    let manager = MultiLiveManager::new(MultiLiveDeps::new(pool.clone(), Arc::new(NoFactory)));
    manager.lock().is_terminating = true;
    let cookies = Arc::new(CookieManager::new(
        Arc::new(cview_auth::secret_store::KeychainService::in_memory()),
        Arc::new(cview_auth::cookie::CookieJar::new()),
    ));
    let mut engines = Vec::new();
    let mut ids = Vec::new();
    for i in 0..n {
        let e = pool.acquire().await.unwrap();
        let pe = pool.find_active(&e).unwrap();
        let player = PanePlayer::new(
            Some(pe.clone()),
            cookies.clone(),
            Arc::new(Mutex::new(HashMap::new())),
            &PlayerSettings::default(),
            LiveWatchReporter::new(Arc::new(NoWatchApi)),
        );
        let session = cview_app_core::viewmodels::multi_live::MultiLiveSession::new(
            format!("c{i}"),
            player,
            Arc::new(PaneChat::default()),
        );
        ids.push(session.id());
        manager.lock().push_session(session);
        engines.push(pe);
    }
    manager.lock().set_grid_layout(true);
    manager.lock().select_session(ids[0], true);
    (manager, engines, ids)
}

/// 예전 시청 화면(멀티라이브 접힘) 5초 이상 → 닫기(접기 풀기) → 멀티라이브로 돌아옴(가림 풀기) — 보조 패인도 모두 재개.
#[tokio::test]
async fn panes_resume_after_viewer_longer_than_occlusion_delay() {
    let (manager, engines, ids) = menu_test_manager(4).await;
    {
        let mut st = manager.lock();
        st.park_video_surfaces_for_resident_menu_leave();
        st.release_video_surfaces_for_menu_leave(); // 2.5초 뒤
        st.set_window_occluded(true); // 5초 뒤
    }
    manager.lock().restore_video_surfaces_for_menu_enter(); // onViewerClosed → multilive_park(false)
    manager.lock().set_window_occluded(false); // navigate('multilive') → 가림 풀기
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let st = manager.read();
    for (i, e) in engines.iter().enumerate() {
        assert_eq!(st.decode_active(ids[i]), Some(true), "pane{i}");
        assert!(
            !e.is_loading_suspended(),
            "pane{i} 이 숨김 단계로 얼어 있다"
        );
    }
}

#[tokio::test]
async fn pool_reuses_released_slots_and_respects_max() {
    let (pool, _) = pool();
    pool.set_max_pool_size(2).await;
    let a = pool.acquire().await.unwrap();
    let b = pool.acquire().await.unwrap();
    assert!(pool.acquire().await.is_none(), "최대 슬롯을 넘지 않는다");
    let slot_a = pool.find_active(&a).unwrap().slot();
    assert_ne!(slot_a, pool.find_active(&b).unwrap().slot());
    pool.release(a).await;
    assert_eq!(pool.total_active_count().await, 1);
    let c = pool.acquire().await.unwrap();
    assert_eq!(
        pool.find_active(&c).unwrap().slot(),
        slot_a,
        "놓은 슬롯을 다시 쓴다"
    );
    pool.discard(c).await;
    pool.drain().await;
    assert_eq!(pool.total_active_count().await, 0);
}

#[tokio::test]
async fn hidden_tier_and_manager_suspend_do_not_undo_each_other() {
    let (pool, _) = pool();
    let engine = pool.acquire().await.unwrap();
    let pane = pool.find_active(&engine).unwrap();
    pane.set_gpu_render_tier(SessionTier::Hidden);
    engine.suspend_loading();
    engine.resume_loading();
    assert!(
        engine.is_loading_suspended(),
        "숨김 단계가 남아 있으면 예산 재개로 풀리지 않는다"
    );
    pane.set_gpu_render_tier(SessionTier::Visible);
    assert!(!engine.is_loading_suspended());
    engine.suspend_loading();
    pane.set_gpu_render_tier(SessionTier::Hidden);
    pane.set_gpu_render_tier(SessionTier::Visible);
    assert!(
        engine.is_loading_suspended(),
        "보이게 돌아와도 예산 정지는 유지한다"
    );
}

#[tokio::test]
async fn pool_reuses_discarded_slot_numbers() {
    let (pool, _) = pool();
    pool.set_max_pool_size(3).await;
    let a = pool.acquire().await.unwrap();
    let b = pool.acquire().await.unwrap();
    let slot_a = pool.find_active(&a).unwrap().slot();
    pool.discard(a).await;
    pool.trim_idle(0).await;
    let c = pool.acquire().await.unwrap();
    assert_eq!(
        pool.find_active(&c).unwrap().slot(),
        slot_a,
        "버린 엔진의 슬롯 번호를 다시 써서 iframe 이 쌓이지 않는다"
    );
    assert_ne!(slot_a, pool.find_active(&b).unwrap().slot());
}

#[tokio::test]
async fn engine_commands_carry_slot_and_caps() {
    let (pool, sent) = pool();
    let engine = pool.acquire().await.unwrap();
    let slot = pool.find_active(&engine).unwrap().slot();
    engine.set_max_resolution_height(480);
    engine.set_max_resolution_height(480);
    engine.set_max_bitrate(1500);
    assert_eq!(engine.max_adaptive_height(), 480);
    assert_eq!(engine.max_adaptive_bitrate(), 1500);
    let log = sent.lock().unwrap().clone();
    assert_eq!(log.len(), 2, "같은 상한은 다시 보내지 않는다");
    assert!(log.iter().all(|(s, _)| *s == slot));
    engine.suspend_loading();
    assert!(engine.is_loading_suspended());
    engine.resume_loading();
    assert!(!engine.is_loading_suspended());
    pool.release(engine.clone()).await;
    assert_eq!(engine.max_adaptive_height(), 0, "풀로 돌아가면 상한을 푼다");
}

#[test]
fn focus_layout_update_validates_and_clamps() {
    assert_eq!(
        focus_layout_update(Some("top"), Some(0.99)),
        (
            Some(MultiLiveFocusDirection::Top),
            Some(MultiLiveLayoutRatios::FOCUS_MAX)
        )
    );
    assert_eq!(
        focus_layout_update(Some("sideways"), Some(0.1)),
        (None, Some(MultiLiveLayoutRatios::FOCUS_MIN))
    );
    assert_eq!(focus_layout_update(None, Some(f64::NAN)), (None, None));
}

#[test]
fn file_layout_store_round_trips() {
    let dir = std::env::temp_dir().join(format!("cview-ml-prefs-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = FileLayoutPrefsStore::new(&dir);
    assert!(store.get("multiLiveLayoutPrefs").is_none());
    store.set("multiLiveLayoutPrefs", b"{}".to_vec());
    assert_eq!(
        store.get("multiLiveLayoutPrefs").as_deref(),
        Some(&b"{}"[..])
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn layout_names_round_trip() {
    for mode in [
        MultiLiveGridLayoutMode::Preset,
        MultiLiveGridLayoutMode::Focus,
    ] {
        assert_eq!(layout_from_name(layout_name(mode)), Some(mode));
    }
    assert_eq!(layout_from_name("x"), None);
}

#[test]
fn add_results_map_to_messages() {
    assert!(add_result_message(&MultiLiveAddSessionResult::ActivatedExisting).is_none());
    assert!(add_result_message(&MultiLiveAddSessionResult::MaxSessionsReached).is_some());
    assert_eq!(
        add_result_message(&MultiLiveAddSessionResult::ApiError {
            message: "x".into()
        }),
        Some("x".into())
    );
}

#[test]
fn pane_state_serializes_with_kind() {
    let v =
        serde_json::to_value(PaneStateDto::from(&MultiLiveLoadState::Error("e".into()))).unwrap();
    assert_eq!(v["kind"], "error");
    assert_eq!(v["message"], "e");
    assert_eq!(
        launch_plan_error(&PlaybackPlanError::NoHlsUrl),
        LaunchPlanError::NoHlsUrl
    );
}

/// 메뉴를 떠나 채팅이 정지됐다 돌아와도 채널 ID 가 남아 프런트엔드가 같은 채팅을 다시 붙인다.
#[tokio::test]
async fn pane_chat_keeps_channel_across_menu_suspend() {
    let chat = PaneChat::default();
    assert_eq!(chat.connection_state(), ChatConnectionKind::Disconnected);
    chat.reconnect().await;
    assert_eq!(
        chat.connection_state(),
        ChatConnectionKind::Disconnected,
        "연결한 적이 없으면 되살릴 채널도 없다"
    );
    chat.set_chat_channel_id("chat-a");
    assert_eq!(chat.connection_state(), ChatConnectionKind::Other);

    chat.disconnect().await; // SuspendChat
    assert_eq!(chat.connection_state(), ChatConnectionKind::Disconnected);
    assert_eq!(
        chat.chat_channel_id().as_deref(),
        Some("chat-a"),
        "정지 중에도 상태 DTO 의 chatChannelId 는 비지 않는다"
    );
    assert!(chat.has_last_connection_config());

    chat.reconnect().await; // Restore
    assert_eq!(chat.connection_state(), ChatConnectionKind::Other);
    assert_eq!(chat.chat_channel_id().as_deref(), Some("chat-a"));

    chat.disconnect().await; // retry: 끊고 새 채널로 다시 연결
    chat.set_chat_channel_id("chat-b");
    assert_eq!(chat.connection_state(), ChatConnectionKind::Other);
    assert_eq!(chat.chat_channel_id().as_deref(), Some("chat-b"));
}

/// 상태 응답의 제목 — 열린 방송의 비지 않은 제목만 옮긴다(끝난 방송·빈 응답이 앞 제목을 지우지 않게).
#[test]
fn live_status_snapshot_carries_only_open_titles() {
    use cview_core::models::live::LiveStatus;
    let mut info = cview_core::models::LiveInfo::new(1, " 2부 시작 ");
    info.status = LiveStatus::Open;
    let title = |i: &_| super::backend::live_status_snapshot(i).live_title;
    assert_eq!(title(&info).as_deref(), Some("2부 시작"));
    info.live_title = "  ".into();
    assert_eq!(title(&info), None);
    info.live_title = "끝난 방송".into();
    info.status = LiveStatus::Close;
    assert_eq!(title(&info), None);
}
