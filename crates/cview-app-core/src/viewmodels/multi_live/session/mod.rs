//! 멀티라이브 세션 — 한 채널의 플레이어·채팅·상태 폴링·시청 기록.
//!
//! 원본: `Sources/CViewApp/ViewModels/MultiLiveSession.swift`.
//! `PlayerViewModel`·`ChatViewModel` 은 [`MultiLivePlayer`]·[`MultiLiveChat`] 로,
//! `ChzzkAPIClient`·`AppState` 는 [`MultiLiveSessionBackend`] 로 받는다.
//! Swift 의 `await previousTask?.value` 는 세대 카운터 재확인으로 대신한다.

//!
//! 역할별 하위 모듈: 시작·타임머신 전환(`start`) · 채팅 연결·시청 기록(`chat_watch`) ·
//! 정지·재시도·배경/메뉴 전환(`lifecycle`) · 상태 폴링·주기 URL 재취득(`polling`).
//! 이 파일에는 상태·스냅샷 정의와 생성·접근자·메타데이터 반영이 남는다.

mod chat_watch;
mod lifecycle;
mod polling;
mod start;

use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::Serialize;
use tokio::time::Instant;
use url::Url;
use uuid::Uuid;

use cview_core::models::{LiveInfo, LiveStatus, format_compact_count, format_viewer_count};

use super::deps::{LiveMetadata, MultiLiveChat, MultiLivePlayer, MultiLiveSessionBackend};
use crate::viewmodels::support::{Observed, TaskSlot, cancel_slot};

/// 세션 로드 상태.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(tag = "state", content = "detail", rename_all = "camelCase")]
pub enum MultiLiveLoadState {
    #[default]
    Idle,
    Loading,
    #[serde(rename_all = "camelCase")]
    Playing {
        channel_name: String,
        live_title: String,
    },
    Offline,
    Error(String),
}

impl MultiLiveLoadState {
    pub fn is_playing(&self) -> bool {
        matches!(self, Self::Playing { .. })
    }
}

/// 폴링 재시도 상한·예산 초기화 간격.
pub const POLL_MAX_TOTAL_RETRIES: u32 = 10;
pub const POLL_BUDGET_RESET_INTERVAL: Duration = Duration::from_secs(15 * 60);
pub const BACKGROUND_POLL_INTERVAL: Duration = Duration::from_secs(180);
pub const OFFLINE_RETRY_GRACE: Duration = Duration::from_secs(120);
/// 자동 재시도를 모두 써서 멈춘 패인의 오류 문구.
pub const RETRIES_EXHAUSTED_MESSAGE: &str = "자동 재연결을 멈췄습니다";

/// 시작에 실패한 패인을 다시 확인할 때까지의 간격 — 5·10·20·40초, 그다음부터 60초. `failures` 는 이어진 실패 수(1부터).
/// 예전엔 첫 실패도 평소 상태 폴링 주기(60초)를 다 기다려, 잠깐 끊긴 회선이 곧 돌아와도 오류 화면에 1분 가까이 남았다.
pub fn start_retry_delay(failures: u32) -> Duration {
    let doublings = failures.saturating_sub(1).min(4);
    Duration::from_secs((5u64 << doublings).min(60))
}

/// 세션 관찰 상태.
#[derive(Debug, Default)]
pub struct SessionState {
    pub channel_name: String,
    pub live_title: String,
    /// 방송 카테고리(시청 기록에 남긴다).
    pub category_name: Option<String>,
    pub thumbnail_url: Option<Url>,
    pub profile_image_url: Option<Url>,
    /// 인증 마크 종류(`"partner"` · `"challenger"` · `"official"`).
    pub verified_badge: Option<String>,
    viewer_count: i64,
    formatted_viewer_count: String,
    pub accumulate_count: i64,
    pub open_date: Option<DateTime<Utc>>,
    pub is_offline: bool,
    pub is_audio_only: bool,
    pub is_watch_party: bool,
    pub load_state: MultiLiveLoadState,
    pub time_machine_desired: bool,
    time_machine_eligible: bool,
    time_machine_active: bool,
    time_machine_suppressed: bool,
    is_background: bool,
    is_menu_suspended: bool,
    chat_managed_by_multi_chat: bool,
    prefetched_live_info: Option<LiveInfo>,
    lifecycle_generation: u64,
    invalidated: bool,
    chat_connection_generation: u64,
    poll_total_retries: u32,
    poll_last_retry_at: Option<Instant>,
    watch_started_at: Option<DateTime<Utc>>,
    start_task: Option<TaskSlot>,
    poll_task: Option<TaskSlot>,
    refresh_task: Option<TaskSlot>,
    offline_retry_task: Option<TaskSlot>,
    chat_connection_task: Option<TaskSlot>,
    watch_checkpoint_task: Option<TaskSlot>,
    /// 시작이 일시 오류(정보 받기 실패)로 끝났다 — 상태 폴링이 방송이 열린 것을 보면 다시 시작한다.
    retry_on_poll: bool,
    /// 이어진 시작 실패 수 — 다시 확인하는 간격([`start_retry_delay`])을 정한다. 시작에 성공하거나 사람이 다시 열면 0.
    start_failures: u32,
    /// 자동 재시도 예산을 다 썼다 — 사람이 다시 열거나 회선이 바뀔 때까지 그대로 둔다.
    retries_exhausted: bool,
    /// 사람이 이 패인을 멈췄다(패인 ⏸·Space·시스템 재생 단추·PiP) — 방송이 끝나 스트림을 거둔 뒤에도 기억한다.
    /// 코디네이터의 `user_paused` 는 `stop_stream` 이 지워, 예전엔 끝난 방송이 다시 켜지면 멈춰 둔 패인이 저절로
    /// 다시 재생(소리 포함)했다(28차 남은 한계).
    user_paused_hold: bool,
    /// 멈춰 둔 채 끝난 방송이 다시 켜졌다 — 다시 시작하지 않고 기다린다(화면이 '이어 보기'를 보인다).
    resume_held: bool,
}

impl SessionState {
    pub fn viewer_count(&self) -> i64 {
        self.viewer_count
    }

    pub fn set_viewer_count(&mut self, n: i64) {
        if self.viewer_count != n {
            self.viewer_count = n;
            self.formatted_viewer_count = format_viewer_count(n);
        }
    }

    pub fn formatted_viewer_count(&self) -> &str {
        if self.formatted_viewer_count.is_empty() {
            "0"
        } else {
            &self.formatted_viewer_count
        }
    }

    pub fn formatted_accumulate_count(&self) -> String {
        // [63차] 누적 시청은 축약 유지(동시 시청자만 정확한 숫자).
        format_compact_count(self.accumulate_count)
    }

    pub fn time_machine_eligible(&self) -> bool {
        self.time_machine_eligible
    }

    pub fn time_machine_active(&self) -> bool {
        self.time_machine_active
    }

    pub fn is_background(&self) -> bool {
        self.is_background
    }

    pub fn is_menu_suspended(&self) -> bool {
        self.is_menu_suspended
    }

    pub fn is_lifecycle_invalidated(&self) -> bool {
        self.invalidated
    }

    pub fn has_poll_task(&self) -> bool {
        self.poll_task.is_some()
    }

    pub fn watch_started_at(&self) -> Option<DateTime<Utc>> {
        self.watch_started_at
    }

    pub fn is_chat_presentation_managed_by_multi_chat(&self) -> bool {
        self.chat_managed_by_multi_chat
    }

    /// 사람이 멈춰 둔 패인인가(방송이 끝난 뒤에도 기억한다).
    pub fn user_paused_hold(&self) -> bool {
        self.user_paused_hold
    }

    /// 멈춰 둔 채 끝난 방송이 다시 켜져 '이어 보기'를 기다리는가.
    pub fn resume_held(&self) -> bool {
        self.resume_held
    }

    /// 오류로 멈췄지만 앱이 곧 스스로 다시 연결하는가 — 화면이 기다리면 되는지, 직접 눌러야 하는지 알려 준다.
    pub fn auto_retry(&self) -> bool {
        matches!(self.load_state, MultiLiveLoadState::Error(_))
            && self.poll_task.is_some()
            && !self.retries_exhausted
            && !self.user_paused_hold
    }

    /// 시작이 일시 오류로 끝났다 — 상태 폴링이 다시 시작한다.
    fn note_start_failure(&mut self) {
        self.retry_on_poll = true;
        self.start_failures = self.start_failures.saturating_add(1);
    }

    /// 자동 재시도 예산 하나를 쓴다 — 마지막 시도가 [`POLL_BUDGET_RESET_INTERVAL`] 보다 오래전이면 먼저 새로 채운다.
    /// 한도([`POLL_MAX_TOTAL_RETRIES`])를 넘겼으면 true. 시작 실패 재시도와 엔진 오류 재시도가 같은 예산을 쓴다.
    fn spend_poll_retry(&mut self, now: Instant) -> bool {
        if self
            .poll_last_retry_at
            .is_some_and(|last| now.duration_since(last) > POLL_BUDGET_RESET_INTERVAL)
        {
            self.poll_total_retries = 0;
        }
        self.poll_total_retries += 1;
        self.poll_last_retry_at = Some(now);
        self.poll_total_retries > POLL_MAX_TOTAL_RETRIES
    }

    fn cancel_all_tasks(&mut self) {
        cancel_slot(&mut self.start_task);
        cancel_slot(&mut self.chat_connection_task);
        cancel_slot(&mut self.poll_task);
        cancel_slot(&mut self.refresh_task);
        cancel_slot(&mut self.offline_retry_task);
    }
}

/// 라이브 응답의 채널 인증 마크 종류.
fn live_badge(live: &LiveInfo) -> Option<String> {
    live.channel
        .as_ref()
        .and_then(|c| c.verified_badge())
        .map(str::to_string)
}

/// 직렬화 스냅샷.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiLiveSessionSnapshot {
    pub id: Uuid,
    pub channel_id: String,
    pub channel_name: String,
    pub live_title: String,
    pub thumbnail_url: Option<String>,
    pub profile_image_url: Option<String>,
    /// 인증 마크 종류(`"partner"` · `"challenger"` · `"official"`).
    pub verified_badge: Option<String>,
    pub viewer_count: i64,
    pub formatted_viewer_count: String,
    pub accumulate_count: i64,
    pub formatted_accumulate_count: String,
    pub open_date: Option<DateTime<Utc>>,
    pub is_offline: bool,
    pub is_audio_only: bool,
    pub is_watch_party: bool,
    pub is_background: bool,
    pub is_muted: bool,
    pub load_state: MultiLiveLoadState,
    /// 멈춰 둔 채 끝난 방송이 다시 켜졌다 — 저절로 다시 재생하지 않고 '이어 보기'를 기다린다.
    pub resume_held: bool,
    /// 오류로 멈췄지만 앱이 곧 스스로 다시 연결한다.
    pub auto_retry: bool,
}

/// 멀티라이브 세션.
pub struct MultiLiveSession {
    id: Uuid,
    channel_id: String,
    player: Arc<dyn MultiLivePlayer>,
    chat: Arc<dyn MultiLiveChat>,
    backend: Mutex<Option<Arc<dyn MultiLiveSessionBackend>>>,
    started_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    obs: Observed<SessionState>,
    this: Weak<MultiLiveSession>,
}

impl std::fmt::Debug for MultiLiveSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MultiLiveSession")
            .field("id", &self.id)
            .field("channel_id", &self.channel_id)
            .finish()
    }
}

impl MultiLiveSession {
    /// `init(channelId:engine:)` — 플레이어·채팅은 호출 측이 만든다.
    pub fn new(
        channel_id: impl Into<String>,
        player: Arc<dyn MultiLivePlayer>,
        chat: Arc<dyn MultiLiveChat>,
    ) -> Arc<Self> {
        let channel_id = channel_id.into();
        Arc::new_cyclic(|this| Self {
            id: Uuid::new_v4(),
            channel_id,
            player,
            chat,
            backend: Mutex::new(None),
            started_hook: Mutex::new(None),
            obs: Observed::new(SessionState::default()),
            this: this.clone(),
        })
    }

    /// 편의 init — 이름·프로필·미리 받은 LiveInfo·백엔드.
    pub fn with_live_info(
        channel_id: impl Into<String>,
        channel_name: impl Into<String>,
        profile_image_url: Option<Url>,
        live_info: LiveInfo,
        backend: Arc<dyn MultiLiveSessionBackend>,
        player: Arc<dyn MultiLivePlayer>,
        chat: Arc<dyn MultiLiveChat>,
    ) -> Arc<Self> {
        let session = Self::new(channel_id, player, chat);
        {
            let mut st = session.obs.lock();
            st.channel_name = channel_name.into();
            st.profile_image_url = profile_image_url;
            st.live_title = live_info.live_title.clone();
            st.verified_badge = live_badge(&live_info);
            st.thumbnail_url = live_info.live_image_url.clone();
            st.prefetched_live_info = Some(live_info);
        }
        *session.backend.lock().unwrap_or_else(|e| e.into_inner()) = Some(backend);
        session
    }

    pub fn id(&self) -> Uuid {
        self.id
    }

    pub fn channel_id(&self) -> &str {
        &self.channel_id
    }

    pub fn player(&self) -> &Arc<dyn MultiLivePlayer> {
        &self.player
    }

    pub fn chat(&self) -> &Arc<dyn MultiLiveChat> {
        &self.chat
    }

    pub fn lock(&self) -> crate::viewmodels::support::ObservedGuard<'_, SessionState> {
        self.obs.lock()
    }

    pub fn read(&self) -> crate::viewmodels::support::ObservedGuard<'_, SessionState> {
        self.obs.read()
    }

    pub fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.obs.subscribe()
    }

    pub fn channel_name(&self) -> String {
        self.obs.read().channel_name.clone()
    }

    pub fn load_state(&self) -> MultiLiveLoadState {
        self.obs.read().load_state.clone()
    }

    pub fn is_muted(&self) -> bool {
        self.player.is_muted()
    }

    pub fn time_machine_desired(&self) -> bool {
        self.obs.read().time_machine_desired
    }

    pub fn set_time_machine_desired_flag(&self, desired: bool) {
        self.obs.lock().time_machine_desired = desired;
    }

    pub fn is_background(&self) -> bool {
        self.obs.read().is_background
    }

    pub fn set_backend(&self, backend: Option<Arc<dyn MultiLiveSessionBackend>>) {
        *self.backend.lock().unwrap_or_else(|e| e.into_inner()) = backend;
    }

    fn backend(&self) -> Option<Arc<dyn MultiLiveSessionBackend>> {
        self.backend
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 시작 완료 후 호출 (`appState.multiLiveManager.reconcilePictureEnhancement()`).
    pub fn set_started_hook(&self, hook: Option<Arc<dyn Fn() + Send + Sync>>) {
        *self.started_hook.lock().unwrap_or_else(|e| e.into_inner()) = hook;
    }

    pub fn snapshot(&self) -> MultiLiveSessionSnapshot {
        let st = self.obs.read();
        MultiLiveSessionSnapshot {
            id: self.id,
            channel_id: self.channel_id.clone(),
            channel_name: st.channel_name.clone(),
            live_title: st.live_title.clone(),
            thumbnail_url: st.thumbnail_url.as_ref().map(|u| u.to_string()),
            profile_image_url: st.profile_image_url.as_ref().map(|u| u.to_string()),
            verified_badge: st.verified_badge.clone(),
            viewer_count: st.viewer_count,
            formatted_viewer_count: st.formatted_viewer_count().to_string(),
            accumulate_count: st.accumulate_count,
            formatted_accumulate_count: st.formatted_accumulate_count(),
            open_date: st.open_date,
            is_offline: st.is_offline,
            is_audio_only: st.is_audio_only,
            is_watch_party: st.is_watch_party,
            is_background: st.is_background,
            is_muted: self.player.is_muted(),
            load_state: st.load_state.clone(),
            resume_held: st.resume_held,
            auto_retry: st.auto_retry(),
        }
    }

    fn apply_live_info_metadata(&self, info: &LiveMetadata) {
        let (viewers, accumulate, open_date) = {
            let mut st = self.obs.lock();
            st.set_viewer_count(info.concurrent_user_count);
            if info.accumulate_count > 0 && st.accumulate_count != info.accumulate_count {
                st.accumulate_count = info.accumulate_count;
            }
            if let Some(d) = info.open_date
                && st.open_date != Some(d)
            {
                st.open_date = Some(d);
            }
            // 방송 중 바뀐 제목 — 예전엔 시작 때만 넣어, 패인 윗줄·채널 고르기에 세션이 다시 시작될 때까지(최대 한 시간 가까이)
            // 옛 제목이 남았다. 재생 상태가 들고 있는 제목도 함께 맞춘다(상태 종류는 그대로).
            if let Some(title) = info.live_title.as_ref()
                && st.live_title != *title
            {
                st.live_title = title.clone();
                if let MultiLiveLoadState::Playing { live_title, .. } = &mut st.load_state {
                    *live_title = title.clone();
                }
            }
            (
                info.concurrent_user_count,
                (info.accumulate_count > 0).then_some(info.accumulate_count),
                info.open_date,
            )
        };
        self.chat
            .set_live_metadata(Some(viewers), accumulate, open_date);
    }

    /// 제거 직전 — 이후 시작/재시도/폴링을 모두 막는다.
    pub fn invalidate_for_removal(&self) {
        let mut st = self.obs.lock();
        if st.invalidated {
            return;
        }
        st.invalidated = true;
        st.lifecycle_generation = st.lifecycle_generation.wrapping_add(1);
        st.chat_connection_generation = st.chat_connection_generation.wrapping_add(1);
        st.cancel_all_tasks();
    }
}

/// LiveInfo 상태가 OPEN 인지.
pub fn live_is_open(info: &LiveInfo) -> bool {
    info.status == LiveStatus::Open
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poll_retry_budget_exhausts_after_max_and_refills_after_interval() {
        let mut st = SessionState::default();
        let t0 = Instant::now();
        for i in 0..POLL_MAX_TOTAL_RETRIES {
            assert!(!st.spend_poll_retry(t0), "{}번째는 한도 안", i + 1);
        }
        assert!(st.spend_poll_retry(t0), "한도를 넘기면 true");
        // 간격 안의 시도는 계속 넘긴 상태다.
        assert!(st.spend_poll_retry(t0 + POLL_BUDGET_RESET_INTERVAL));
        // 마지막 시도에서 간격을 넘겨 지나면 새로 채운다.
        let later = t0 + POLL_BUDGET_RESET_INTERVAL * 2 + Duration::from_secs(1);
        assert!(!st.spend_poll_retry(later));
        assert_eq!(st.poll_total_retries, 1);
        assert_eq!(st.poll_last_retry_at, Some(later));
    }
}
