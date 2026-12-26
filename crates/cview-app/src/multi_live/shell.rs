//! 멀티라이브 셸([`MultiLiveShell`]) — Tauri 관리 상태와 프런트엔드 상태 DTO 만들기.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use cview_app_core::services::live_watch_events::LiveWatchReporter;
use cview_app_core::viewmodels::multi_live::deps::MultiLiveHlsEngine;
use cview_app_core::viewmodels::multi_live::{
    ManagerState, MultiLiveAddSessionResult, MultiLiveDeps, MultiLiveManager,
};
use cview_auth::CookieManager;
use cview_networking::ChzzkApiClient;
use cview_persistence::{DataStore, SettingsStore};

use super::SlotCommandSink;
use super::backend::{ShellBackend, ShellSettings};
use super::bandwidth::SinglePlayerBandwidth;
use super::dto::{MultiLivePaneDto, MultiLiveStateDto, PaneStateDto};
use super::engine::PanePool;
use super::layout::{FileLayoutPrefsStore, layout_name};
use super::player::AuthKeyChannels;
use super::session::{PaneRegistry, ShellSessionFactory};
use crate::engine::WebViewHlsEngine;

/// 멀티라이브 셸 상태 — Tauri 관리 상태.
pub struct MultiLiveShell {
    pub manager: MultiLiveManager,
    pub pool: Arc<PanePool>,
    pub registry: Arc<PaneRegistry>,
    /// 라이브 메뉴 단독 보기 중(`multilive_watch(Some)`) — 아니면 멀티 허브 규칙(그리드·무대 없음)을 지킨다.
    pub watching: AtomicBool,
    rev: AtomicU64,
    last_state: Mutex<Option<MultiLiveStateDto>>,
}

impl MultiLiveShell {
    // 앱 서비스 핸들을 하나씩 받는다 — 묶음 구조체를 새로 만들 만큼 호출처(앱 초기화 한 곳)가 많지 않다.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        api: ChzzkApiClient,
        cookies: Arc<CookieManager>,
        settings: SettingsStore,
        sink: SlotCommandSink,
        data_dir: &std::path::Path,
        watch_events: LiveWatchReporter,
        data_store: Option<DataStore>,
        single_player: Arc<WebViewHlsEngine>,
    ) -> Self {
        let pool = Arc::new(PanePool::new(sink));
        let registry = Arc::new(PaneRegistry::default());
        let auth_key_channels: AuthKeyChannels = Arc::default();
        let factory = Arc::new(ShellSessionFactory {
            pool: pool.clone(),
            registry: registry.clone(),
            cookies,
            settings: settings.clone(),
            auth_key_channels: auth_key_channels.clone(),
            watch_events,
        });
        let mut deps = MultiLiveDeps::new(pool.clone(), factory);
        deps.layout_prefs = Arc::new(FileLayoutPrefsStore::new(data_dir));
        deps.external_bandwidth = Some(Arc::new(SinglePlayerBandwidth(single_player)));
        let manager = MultiLiveManager::new(deps);
        let backend = Arc::new(ShellBackend {
            api,
            settings: settings.clone(),
            registry: registry.clone(),
            auth_key_channels,
            data_store,
        });
        manager.lock().configure(
            Some(backend),
            Some(Arc::new(ShellSettings(settings))),
            None,
            None,
            None,
        );
        // 원본 멀티 허브 모드는 그리드(`isGridLayout = true`)다. 라이브 메뉴 단독 보기(`multilive_watch`)만
        // 그리드를 끄고 무대를 세운다 — 꺼진 채로 두면 새로 추가한 패인이 선택될 때 무대로 올라간다.
        manager.lock().set_grid_layout(true);
        Self {
            manager,
            pool,
            registry,
            watching: AtomicBool::new(false),
            rev: AtomicU64::new(0),
            last_state: Mutex::new(None),
        }
    }

    /// 매니저에서 사라진 세션의 등록부 항목을 정리한다.
    pub fn prune_registry(&self) {
        let st = self.manager.read();
        let players: Vec<_> = st.sessions().iter().map(|s| s.player().clone()).collect();
        let chats: Vec<_> = st.sessions().iter().map(|s| s.chat().clone()).collect();
        // 매니저 잠금을 쥔 채 지운다 — 놓으면 그 사이 끝난 다른 추가의 새 패인이 이 목록에 없어 함께 지워진다(영상이 붙지 않는다).
        // 잠금 순서(매니저 → 등록부)는 패인을 만들 때와 같다.
        self.registry.retain(&players, &chats);
        drop(st);
    }

    /// 프런트엔드 상태 — 내용이 바뀔 때만 오르는 `rev` 를 붙인다. 화면은 상태를 이벤트·명령 응답·1초 주기
    /// 세 경로로 순서 없이 받으므로, 늦게 온 낡은 상태(재사용된 슬롯을 '닫힌 패인'으로 보고 멈추게 하던 것)를
    /// `rev` 로 걸러 낸다.
    ///
    /// 상태를 읽는 일과 `rev` 를 매기는 일은 `last_state` 잠금 안에서 함께 한다. 따로 하면 1초 주기 방출이
    /// 메인 전환 *전* 상태를 읽어 둔 사이 `multilive_select` 가 새 상태에 `rev` 를 매기고, 그 뒤 주기 방출이
    /// 낡은 상태를 '바뀐 것'으로 보고 더 큰 `rev` 를 붙여 보냈다 — 화면이 이전 메인으로 되돌아가던 원인.
    pub fn state_dto(&self) -> MultiLiveStateDto {
        let mut last = self.last_state.lock().unwrap_or_else(|e| e.into_inner());
        let st = self.manager.read();
        let dto = self.state_dto_raw(&st);
        drop(st);
        self.stamp_rev(&mut last, dto)
    }

    /// 매니저를 바꾸고 *같은 잠금 안에서* 상태를 만든다 — 바꾼 뒤 잠금을 놓았다 다시 읽으면 그 사이 다른 명령이 바꾼 상태가
    /// 이 명령의 응답으로 나간다(56차 R — `multilive_set_zoom`). 잠금 순서는 `state_dto` 와 같다(`last_state` → 매니저).
    pub fn update_with_state_dto<T>(
        &self,
        f: impl FnOnce(&mut ManagerState) -> T,
    ) -> (T, MultiLiveStateDto) {
        let mut last = self.last_state.lock().unwrap_or_else(|e| e.into_inner());
        let mut st = self.manager.lock();
        let out = f(&mut st);
        let dto = self.state_dto_raw(&st);
        drop(st);
        (out, self.stamp_rev(&mut last, dto))
    }

    fn stamp_rev(
        &self,
        last: &mut Option<MultiLiveStateDto>,
        mut dto: MultiLiveStateDto,
    ) -> MultiLiveStateDto {
        let changed = last.as_ref() != Some(&dto);
        if changed {
            *last = Some(dto.clone());
            self.rev.fetch_add(1, Ordering::SeqCst);
        }
        dto.rev = self.rev.load(Ordering::SeqCst);
        dto
    }

    /// 라이브 무대 세우기/해제·접기 직후 패인마다의 상태를 디버그 로그(`multilive.stage`)에 남긴다(리뷰 C-1).
    ///
    /// 무대 왕복 뒤 검은 패인이 '매니저가 로딩을 멈춰 둔 것'인지 '페이지(WebKit)가 멈춘 것'인지 가르려면
    /// 그 순간의 디코드 판정·로딩 정지·재생 의도를 패인 슬롯과 함께 봐야 한다. `ui.player`(화면 수집기)의
    /// `where: paneN` 과 같은 슬롯 번호, `player.net` 과 같은 채널 앞 6자를 쓴다. 꺼져 있으면 비용이 없다.
    pub fn log_stage_transition(&self, action: &str) {
        if !crate::perf_log::enabled() {
            return;
        }
        let st = self.manager.read();
        let panes: Vec<serde_json::Value> = st
            .sessions()
            .iter()
            .map(|s| {
                let engine = self
                    .registry
                    .player_of(s.player())
                    .and_then(|p| p.pane_engine());
                let load = engine.as_ref().map(|e| e.engine().load_state_for_log());
                serde_json::json!({
                    "where": engine.as_ref().map(|e| format!("pane{}", e.slot)),
                    "tag": s.channel_id().chars().take(6).collect::<String>(),
                    "decode": st.decode_active(s.id()),
                    "loading_suspended": engine.as_ref().map(|e| e.is_loading_suspended()),
                    "playback_desired": engine.as_ref().map(|e| e.is_playback_desired()),
                    // 44차 R1 — 첫 재생 전(새 Hls·MSE, 아직 조각 없음)인가와 마지막 loadSource 뒤 지난 초.
                    // 고른 패인이 cold=true 면 재개가 SourceBuffer 부터 만드는 길이다(주기 주소 재취득 뒤).
                    "cold": load.map(|(cold, _)| cold),
                    "load_age_s": load.and_then(|(_, age)| age).map(|a| (a * 10.0).round() / 10.0),
                    "muted": s.player().is_muted(),
                    "stage": st.stage_session_id() == Some(s.id()),
                    "selected": st.selected_session_id() == Some(s.id()),
                })
            })
            .collect();
        crate::perf_log::emit(
            "multilive.stage",
            serde_json::json!({
                "action": action,
                "grid": st.is_grid_layout(),
                "watching": self.watching.load(Ordering::SeqCst),
                "panes": panes,
            }),
        );
    }

    fn state_dto_raw(&self, st: &ManagerState) -> MultiLiveStateDto {
        let selected = st.selected_session_id();
        let multi_view = st.multi_view_session_ids();
        let sessions = st
            .sessions()
            .iter()
            .map(|s| {
                let snap = s.snapshot();
                let pane = self.registry.player_of(s.player());
                let engine = pane.as_ref().and_then(|p| p.pane_engine());
                let audible = st.is_audible(s);
                MultiLivePaneDto {
                    id: snap.id.to_string(),
                    slot: engine.as_ref().map(|e| e.slot),
                    channel_id: snap.channel_id,
                    channel_name: snap.channel_name,
                    live_title: snap.live_title,
                    thumbnail_url: snap.thumbnail_url,
                    profile_image_url: snap.profile_image_url,
                    verified_badge: snap.verified_badge,
                    viewer_count_text: snap.formatted_viewer_count,
                    accumulate_count: snap.accumulate_count,
                    accumulate_count_text: snap.formatted_accumulate_count,
                    open_date: snap.open_date.map(|d| d.to_rfc3339()),
                    is_muted: snap.is_muted,
                    is_audible: audible,
                    is_audio_only: snap.is_audio_only,
                    state: PaneStateDto::from(&snap.load_state),
                    chat_channel_id: self
                        .registry
                        .chat_of(s.chat())
                        .and_then(|c| c.chat_channel_id()),
                    max_height_cap: engine.as_ref().map(|e| e.max_height_cap()).unwrap_or(0),
                    decode_suspended: st.decode_active(s.id()) == Some(false)
                        || engine.as_ref().is_some_and(|e| e.is_loading_suspended()),
                    in_multi_view: multi_view.as_ref().is_none_or(|v| v.contains(&s.id())),
                    resume_held: snap.resume_held,
                    auto_retry: snap.auto_retry,
                }
            })
            .collect();
        MultiLiveStateDto {
            sessions,
            selected_id: selected.map(|u| u.to_string()),
            focus_main_id: st
                .focus_main_session_id()
                .or(selected)
                .map(|u| u.to_string()),
            can_add: st.can_add_session(),
            max_sessions: st.effective_max_sessions(),
            can_add_live: st.can_add_session_for(true),
            max_live_sessions: st.max_live_view_sessions(),
            max_multi_sessions: st.max_multi_live_sessions(),
            layout: layout_name(st.grid_layout_mode()).to_string(),
            focus_direction: st.focus_direction().raw_value().to_string(),
            focus_ratio: st.layout_ratios().focus_ratio,
            horizontal_ratio: st.layout_ratios().horizontal_ratio,
            vertical_ratio: st.layout_ratios().vertical_ratio,
            multi_audio: st.is_multi_audio_mode(),
            watch_id: st.stage_session_id().map(|u| u.to_string()),
            zoom_id: st.zoom_session_id().map(|u| u.to_string()),
            zoom_seq: st.zoom_request_seq(),
            rev: 0,
        }
    }
}

/// 추가 결과 → 사용자 문구. 성공이면 `None`.
pub fn add_result_message(result: &MultiLiveAddSessionResult) -> Option<String> {
    use MultiLiveAddSessionResult as R;
    match result {
        R::Added { .. } | R::ActivatedExisting | R::Cancelled => None,
        R::MaxSessionsReached => Some("더 이상 추가할 수 없습니다 (최대 세션 수)".into()),
        R::AlreadyInProgress => Some("이미 추가하는 중입니다".into()),
        R::LiveDetailTimeout => Some("방송 정보를 불러오는 데 시간이 너무 오래 걸립니다".into()),
        R::NotLive => Some("현재 방송 중이 아닙니다".into()),
        R::ApiUnavailable => Some("API 클라이언트를 사용할 수 없습니다".into()),
        R::EngineUnavailable => Some("플레이어를 더 만들 수 없습니다".into()),
        R::ReplaceTargetGone => Some("바꾸려던 방송이 이미 닫혀 교체하지 않았습니다".into()),
        R::ApiError { message } => Some(message.clone()),
    }
}
