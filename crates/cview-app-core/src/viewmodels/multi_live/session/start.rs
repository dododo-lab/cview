//! 세션 시작(`start(using:…)`)과 타임머신 스트림 전환·스트림 단계 동기화.

use std::sync::Arc;

use futures_util::future::BoxFuture;

use cview_core::models::match_web_v2::MatchWebV2Flag;
use cview_player::coordinator::StreamPhase;

use super::super::deps::{
    LaunchPlan, LiveInfoFetcher, LiveMetadata, MultiLiveBackendError, MultiLiveSessionBackend,
    MultiLiveStreamRequest, StreamEndedProbe,
};
use super::{MultiLiveLoadState, MultiLiveSession, live_badge, live_is_open};
use crate::viewmodels::support::cancel_slot;

impl MultiLiveSession {
    /// `start(paneCount:)`.
    pub async fn start(&self, pane_count: usize) {
        {
            let st = self.obs.read();
            if st.invalidated || st.load_state == MultiLiveLoadState::Loading {
                return;
            }
        }
        let Some(backend) = self.backend() else {
            self.obs.lock().load_state = MultiLiveLoadState::Error("API 클라이언트 없음".into());
            self.finish_watch_tracking().await;
            return;
        };
        let Some(this) = self.this.upgrade() else {
            return;
        };
        this.start_using(backend, pane_count, false).await;
    }

    pub(super) fn generation_is(&self, generation: u64) -> bool {
        let st = self.obs.read();
        st.lifecycle_generation == generation
    }

    pub(super) fn generation_live(&self, generation: u64) -> bool {
        let st = self.obs.read();
        st.lifecycle_generation == generation && !st.invalidated
    }

    /// `start(using:appState:paneCount:reuseChat:)`.
    pub fn start_using(
        self: Arc<Self>,
        backend: Arc<dyn MultiLiveSessionBackend>,
        pane_count: usize,
        reuse_chat: bool,
    ) -> BoxFuture<'static, ()> {
        Box::pin(async move { self.start_inner(backend, pane_count, reuse_chat).await })
    }

    async fn start_inner(
        self: Arc<Self>,
        backend: Arc<dyn MultiLiveSessionBackend>,
        pane_count: usize,
        reuse_chat: bool,
    ) {
        let (generation, prefetched) = {
            let mut st = self.obs.lock();
            if st.invalidated || st.load_state == MultiLiveLoadState::Loading {
                return;
            }
            st.lifecycle_generation = st.lifecycle_generation.wrapping_add(1);
            st.load_state = MultiLiveLoadState::Loading;
            st.retry_on_poll = false;
            st.retries_exhausted = false;
            (st.lifecycle_generation, st.prefetched_live_info.take())
        };
        self.set_backend(Some(backend.clone()));
        {
            let weak = self.this.clone();
            let b = Arc::downgrade(&backend);
            self.player
                .set_on_playback_state_changed(Some(Arc::new(move || {
                    if let Some(b) = b.upgrade() {
                        b.note_playback_activity();
                    }
                    if let Some(s) = weak.upgrade() {
                        s.sync_load_state_with_stream_phase();
                    }
                })));
        }
        let tm_enabled = backend.time_machine_playback_enabled();
        let channel_id = self.channel_id.clone();
        let viewer_fut = async {
            if tm_enabled {
                backend.viewer_cheat_key(&channel_id).await
            } else {
                None
            }
        };
        let live_fut = async {
            match prefetched {
                Some(info) => Ok(info),
                None => backend.live_detail(&channel_id).await,
            }
        };
        let (cheat_key, live) = tokio::join!(viewer_fut, live_fut);
        let live = match live {
            Ok(l) => l,
            Err(MultiLiveBackendError::Cancelled) => {
                let mut st = self.obs.lock();
                if st.lifecycle_generation == generation {
                    st.load_state = MultiLiveLoadState::Idle;
                }
                return;
            }
            Err(MultiLiveBackendError::Message(m)) => {
                if !self.generation_is(generation) {
                    return;
                }
                {
                    let mut st = self.obs.lock();
                    st.load_state = MultiLiveLoadState::Error(m);
                    st.note_start_failure();
                }
                self.finish_watch_tracking().await;
                // 정보 받기 실패(오프라인·5xx·시간 초과)는 일시적이다 — 상태 폴링을 살려 둬 돌아오면 다시 시작한다.
                // 예전엔 자동 재시작(엔진 오류·CDN 토큰 갱신·오프라인 유예)이 폴링을 끊은 뒤 여기서 끝나, 네트워크가
                // 돌아와도 패인이 오류 카드에 영영 남았다(영상·채팅·상태 폴링 모두 멈춤).
                self.start_status_polling();
                return;
            }
        };
        if !self.generation_is(generation) {
            return;
        }
        let mut plan = match backend.build_plan(&live, &channel_id) {
            Ok(p) => p,
            Err(e) => {
                let closed = !live_is_open(&live);
                // 열린 방송인데 재생 정보가 비었다 — 일시적일 수 있어 정보 받기·스트림 시작 실패처럼 상태 폴링을 살려 다시 시작한다
                // (횟수는 폴링의 재시도 예산이 막는다). 예전엔 이 갈래만 폴링이 없어 오류 카드에 영영 남았다.
                // 성인 방송은 인증 없이는 다시 물어도 풀리지 않는다 — 까닭 문구를 남기고 멈춘다.
                let retry = !closed && !live.adult;
                {
                    let mut st = self.obs.lock();
                    if closed {
                        // 꺼진 방송(재생 정보 없음) — 오류가 아니라 방송 종료로 두고 상태 폴링으로 다시 켜지기를 기다린다.
                        // 예전엔 오류로 끝나고 폴링도 없어, 2분 넘게 꺼졌다 켜진 방송·꺼진 채 불러온 구성을 되살리지 못했다.
                        st.is_offline = true;
                        st.load_state = MultiLiveLoadState::Offline;
                    } else {
                        st.load_state = MultiLiveLoadState::Error(e.message().into());
                        if retry {
                            st.note_start_failure();
                        }
                    }
                }
                self.finish_watch_tracking().await;
                if closed || retry {
                    self.start_status_polling();
                }
                return;
            }
        };
        let is_cheat_key_user = cheat_key == Some(true);
        let mut is_time_machine_available = false;
        let live_plan = plan.clone();
        let (suppressed, desired) = {
            let mut st = self.obs.lock();
            st.time_machine_eligible = tm_enabled && is_cheat_key_user && live.time_machine_active;
            (st.time_machine_suppressed, st.time_machine_desired)
        };
        if tm_enabled && is_cheat_key_user && live.time_machine_active && !suppressed && desired {
            let json = if live.time_machine_playback {
                live.live_playback_json.clone()
            } else {
                backend.time_machine_playback_json(&channel_id).await
            };
            if let Some(tm_plan) = json.and_then(|j| backend.enabling_time_machine(&plan, &j)) {
                plan = tm_plan;
                is_time_machine_available = true;
            }
        }
        if !self.generation_is(generation) {
            return;
        }
        self.player
            .configure_time_machine_access(is_cheat_key_user, is_time_machine_available);
        let is_watch_party = live.is_watch_party();
        let (channel_name, live_title, is_audio_only) = {
            let mut st = self.obs.lock();
            st.time_machine_active = is_time_machine_available;
            st.is_audio_only = plan.is_audio_only;
            st.is_watch_party = is_watch_party;
            st.channel_name = if plan.channel_name.is_empty() {
                channel_id.clone()
            } else {
                plan.channel_name.clone()
            };
            st.live_title = plan.live_title.clone();
            st.category_name = live
                .live_category_value
                .clone()
                .filter(|c| !c.trim().is_empty());
            if let Some(badge) = live_badge(&live) {
                st.verified_badge = Some(badge);
            }
            st.thumbnail_url = live.live_image_url.clone();
            (
                st.channel_name.clone(),
                st.live_title.clone(),
                st.is_audio_only,
            )
        };
        self.apply_live_info_metadata(&LiveMetadata::from(&live));
        let ps = backend.player_settings();
        self.obs.lock().load_state = MultiLiveLoadState::Playing {
            channel_name: channel_name.clone(),
            live_title: live_title.clone(),
        };
        {
            let b = Arc::downgrade(&backend);
            let cid = channel_id.clone();
            let probe: StreamEndedProbe = Arc::new(move || {
                let b = b.clone();
                let cid = cid.clone();
                Box::pin(async move {
                    let Some(api) = b.upgrade() else {
                        return false;
                    };
                    api.live_status(&cid).await.is_ok_and(|s| s.is_closed)
                })
            });
            self.player.set_stream_ended_probe(Some(probe));
            // 재연결 때 새 재생 URL — 예전엔 패인이 URL 을 다시 받지 않아, 노트북을 오래 덮었다 열면(주기 재취득 타이머는 잠자는
            // 동안 흐르지 않는다) 만료된 URL 로 10번 모두 실패하고 '재연결 최대 횟수 초과'에 머물렀다.
            let b = Arc::downgrade(&backend);
            let cid = channel_id.clone();
            let fetch: LiveInfoFetcher = Arc::new(move || {
                let b = b.clone();
                let cid = cid.clone();
                Box::pin(async move { b.upgrade()?.live_detail(&cid).await.ok() })
            });
            self.player.set_live_info_fetcher(Some(fetch));
        }
        if !reuse_chat && let Some(chat_channel_id) = live.chat_channel_id.clone() {
            self.schedule_chat_connection(backend.clone(), chat_channel_id);
        }
        let request = |plan: &LaunchPlan, audio_only: bool| MultiLiveStreamRequest {
            channel_id: channel_id.clone(),
            stream_url: plan.stream_url.clone(),
            channel_name: channel_name.clone(),
            live_title: live_title.clone(),
            player_settings: ps.clone(),
            plan: plan.clone(),
            match_web_v2_source_eligible: MatchWebV2Flag::source_eligible(
                is_watch_party,
                audio_only,
            ),
        };
        self.player
            .start_stream(request(&plan, is_audio_only))
            .await;
        if !self.generation_is(generation) {
            return;
        }
        if self.player.error_message().is_some() && is_time_machine_available {
            tracing::warn!("멀티라이브 타임머신 스트림 시작 실패 — 일반 라이브로 폴백");
            {
                let mut st = self.obs.lock();
                st.time_machine_suppressed = true;
                st.time_machine_active = false;
                st.is_audio_only = live_plan.is_audio_only;
            }
            self.player
                .configure_time_machine_access(is_cheat_key_user, false);
            self.player
                .start_stream(request(&live_plan, live_plan.is_audio_only))
                .await;
            if !self.generation_is(generation) {
                return;
            }
        }
        if let Some(error) = self.player.error_message() {
            {
                let mut st = self.obs.lock();
                st.load_state = MultiLiveLoadState::Error(error);
                st.note_start_failure();
            }
            self.finish_watch_tracking().await;
            // 스트림 시작 실패(매니페스트 받기 시간 초과·5xx·CDN 403)도 일시적일 수 있다 — 상태 폴링을 살려 둬 방송이 열려 있으면
            // 다시 시작한다. 예전엔 자동 재시작(엔진 오류·CDN 토큰 갱신)이 폴링을 끊은 뒤 여기서 끝나, 그 순간 네트워크가 흔들리면
            // 패인이 오류 카드에 영영 남았다(정보 받기 실패 경로만 폴링을 살렸다).
            self.start_status_polling();
            return;
        }
        self.begin_watch_tracking(&backend, generation).await;
        if !self.generation_is(generation) {
            return;
        }
        self.player.apply_started_settings(&ps);
        let hook = self
            .started_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(hook) = hook {
            hook();
        }
        self.obs.lock().start_failures = 0;
        self.start_polling();
        let should_switch = {
            let st = self.obs.read();
            st.lifecycle_generation == generation
                && st.time_machine_eligible
                && !st.time_machine_suppressed
                && st.time_machine_active != st.time_machine_desired
        };
        if should_switch {
            let weak = self.this.clone();
            tokio::spawn(async move {
                if let Some(s) = weak.upgrade() {
                    s.perform_time_machine_stream_switch(pane_count).await;
                }
            });
        }
    }

    /// 스테이지 여부에 따른 타임머신 희망 전환.
    pub async fn set_time_machine_desired(&self, desired: bool, pane_count: usize) {
        {
            let mut st = self.obs.lock();
            if st.invalidated || st.time_machine_desired == desired {
                return;
            }
            st.time_machine_desired = desired;
        }
        if let Some(this) = self.this.upgrade() {
            this.perform_time_machine_stream_switch(pane_count).await;
        }
    }

    fn perform_time_machine_stream_switch(
        self: Arc<Self>,
        pane_count: usize,
    ) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let generation = {
                let mut st = self.obs.lock();
                if st.invalidated || !st.time_machine_eligible {
                    return;
                }
                if st.time_machine_desired && st.time_machine_suppressed {
                    return;
                }
                if st.time_machine_active == st.time_machine_desired || !st.load_state.is_playing()
                {
                    return;
                }
                st.lifecycle_generation = st.lifecycle_generation.wrapping_add(1);
                cancel_slot(&mut st.start_task);
                st.lifecycle_generation
            };
            let Some(backend) = self.backend() else {
                return;
            };
            tracing::info!(
                "멀티라이브 타임머신 스트림 {} 전환",
                if self.time_machine_desired() {
                    "활성"
                } else {
                    "해제"
                }
            );
            self.player.stop_stream().await;
            if !self.generation_live(generation) {
                return;
            }
            self.clone().start_using(backend, pane_count, true).await;
        })
    }

    fn sync_load_state_with_stream_phase(&self) {
        let phase = self.player.stream_phase();
        let tm_available =
            matches!(phase, StreamPhase::Error(_)) && self.player.is_time_machine_available();
        let mut st = self.obs.lock();
        match phase {
            StreamPhase::Error(message) => {
                if tm_available {
                    st.time_machine_suppressed = true;
                }
                if st.load_state.is_playing() {
                    st.load_state = MultiLiveLoadState::Error(message);
                }
            }
            StreamPhase::Playing
                if matches!(st.load_state, MultiLiveLoadState::Error(_)) && !st.is_offline =>
            {
                st.load_state = MultiLiveLoadState::Playing {
                    channel_name: st.channel_name.clone(),
                    live_title: st.live_title.clone(),
                };
            }
            // 재생이 먼저 방송 종료를 확인했다 — 예전엔 다음 상태 폴링(전경 60초·배경 180초)까지 재생 중으로 남았다.
            StreamPhase::StreamEnded if st.load_state.is_playing() && !st.is_offline => {
                drop(st);
                let weak = self.this.clone();
                if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                    runtime.spawn(async move {
                        let Some(s) = weak.upgrade() else { return };
                        // 그사이 다시 시작했으면 새 재생을 끝내지 않는다.
                        if s.player.stream_phase() == StreamPhase::StreamEnded {
                            s.mark_offline().await;
                        }
                    });
                }
            }
            _ => {}
        }
    }
}
