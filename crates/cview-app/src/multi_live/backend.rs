//! 세션 백엔드([`ShellBackend`]) — 라이브 상세·재생 계획·상태 조회·시청 기록 — 와 설정 공급자([`ShellSettings`]).

use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use cview_app_core::viewmodels::multi_live::deps::{
    LaunchPlan, LaunchPlanError, LiveStatusSnapshot, MultiLiveBackendError, MultiLiveChat,
    MultiLiveSessionBackend, MultiLiveSettingsSource, WatchRecordStart,
};
use cview_core::models::LiveInfo;
use cview_core::models::live::LiveStatus;
use cview_core::models::settings::PlayerSettings;
use cview_core::models::settings_ui::MultiLiveSettings;
use cview_networking::ChzzkApiClient;
use cview_persistence::{DataStore, SettingsStore};

use super::lock;
use super::player::{AuthKeyChannels, ChannelPlaybackFlags};
use super::session::PaneRegistry;
use crate::playback::{self, PlaybackPlanError};

/// 재생 계획 오류 → 멀티라이브 오류.
pub fn launch_plan_error(e: &PlaybackPlanError) -> LaunchPlanError {
    match e {
        PlaybackPlanError::NoHlsUrl => LaunchPlanError::NoHlsUrl,
        _ => LaunchPlanError::MissingPlaybackJson,
    }
}

/// 세션 백엔드.
pub struct ShellBackend {
    pub(super) api: ChzzkApiClient,
    pub(super) settings: SettingsStore,
    pub(super) registry: Arc<PaneRegistry>,
    pub(super) auth_key_channels: AuthKeyChannels,
    /// 시청 기록 저장소. 예전엔 넣지 않아 기록 시작·체크포인트·종료가 기본 구현(`None`)으로 빠졌다.
    /// 카드로 연 방송은 모두 이 길(라이브 단독 보기·멀티라이브)이라 통계·최근 시청·연속 시청에 남지 않았다.
    pub(super) data_store: Option<DataStore>,
}

#[async_trait]
impl MultiLiveSessionBackend for ShellBackend {
    async fn start_watch_record(
        &self,
        record: &WatchRecordStart,
    ) -> Option<Result<DateTime<Utc>, String>> {
        let store = self.data_store.as_ref()?;
        let record = record.clone();
        Some(
            store
                .off_main(move |s| {
                    let started = s.start_watch_record(
                        &record.channel_id,
                        &record.channel_name,
                        record.thumbnail_url.as_deref(),
                        record.category_name.as_deref(),
                        Utc::now(),
                    )?;
                    if let Some(avatar) = record.avatar_url.as_deref() {
                        let _ = s.note_channel_avatar(&record.channel_id, avatar);
                    }
                    Ok(started)
                })
                .await
                .map_err(|e| e.to_string()),
        )
    }
    async fn end_watch_record(
        &self,
        channel_id: &str,
        started_at: DateTime<Utc>,
    ) -> Option<Result<bool, String>> {
        let store = self.data_store.as_ref()?;
        let channel_id = channel_id.to_string();
        Some(
            store
                .off_main(move |s| s.end_watch_record(&channel_id, started_at, Utc::now()))
                .await
                .map_err(|e| e.to_string()),
        )
    }
    async fn checkpoint_watch_record(
        &self,
        channel_id: &str,
        started_at: DateTime<Utc>,
    ) -> Option<Result<bool, String>> {
        let store = self.data_store.as_ref()?;
        let channel_id = channel_id.to_string();
        Some(
            store
                .off_main(move |s| s.checkpoint_watch_record(&channel_id, started_at, Utc::now()))
                .await
                .map_err(|e| e.to_string()),
        )
    }
    async fn touch_watch_record(
        &self,
        channel_id: &str,
        started_at: DateTime<Utc>,
    ) -> Option<Result<bool, String>> {
        let store = self.data_store.as_ref()?;
        let channel_id = channel_id.to_string();
        Some(
            store
                .off_main(move |s| s.touch_watch_record(&channel_id, started_at, Utc::now()))
                .await
                .map_err(|e| e.to_string()),
        )
    }
    async fn live_detail(&self, channel_id: &str) -> Result<LiveInfo, MultiLiveBackendError> {
        self.api
            .live_detail(channel_id, true)
            .await
            .map_err(|e| MultiLiveBackendError::Message(e.to_string()))
    }
    fn build_plan(&self, live: &LiveInfo, channel_id: &str) -> Result<LaunchPlan, LaunchPlanError> {
        let plan = playback::resolve(live).map_err(|e| launch_plan_error(&e))?;
        lock(&self.auth_key_channels).insert(
            channel_id.to_string(),
            ChannelPlaybackFlags {
                requires_key: plan.requires_authenticated_key,
                connector_limited_height: crate::live_connector::policy_height(
                    plan.p2p_general_max_height,
                ),
            },
        );
        Ok(LaunchPlan {
            stream_url: plan.stream_url.to_string(),
            is_audio_only: plan.is_audio_only,
            channel_name: live
                .channel
                .as_ref()
                .map(|c| c.channel_name.clone())
                .unwrap_or_default(),
            live_title: live.live_title.clone(),
            is_time_machine: false,
        })
    }
    async fn live_status(
        &self,
        channel_id: &str,
    ) -> Result<LiveStatusSnapshot, MultiLiveBackendError> {
        let info = self
            .api
            .live_status(channel_id)
            .await
            .map_err(|e| MultiLiveBackendError::Message(e.to_string()))?;
        Ok(live_status_snapshot(&info))
    }
    async fn live_status_for_poll(
        &self,
        channel_id: &str,
    ) -> Result<LiveStatusSnapshot, MultiLiveBackendError> {
        let info = self
            .api
            .live_status_recent(channel_id, cview_networking::LIVE_STATUS_SHARE_AGE)
            .await
            .map_err(|e| MultiLiveBackendError::Message(e.to_string()))?;
        Ok(live_status_snapshot(&info))
    }
    async fn connect_chat(
        &self,
        chat: Arc<dyn MultiLiveChat>,
        chat_channel_id: &str,
        _stream_channel_id: &str,
        _channel_name: &str,
    ) -> Result<(), String> {
        if let Some(pane) = self.registry.chat_of(&chat) {
            pane.set_chat_channel_id(chat_channel_id);
        }
        Ok(())
    }
    fn player_settings(&self) -> PlayerSettings {
        self.settings.player()
    }
}

/// 설정 공급자.
pub struct ShellSettings(pub(super) SettingsStore);

impl MultiLiveSettingsSource for ShellSettings {
    fn multi_live(&self) -> MultiLiveSettings {
        self.0.multi_live()
    }
    fn player(&self) -> PlayerSettings {
        self.0.player()
    }
}

pub(super) fn live_status_snapshot(info: &LiveInfo) -> LiveStatusSnapshot {
    let is_closed = info.status != LiveStatus::Open;
    // 끝난 방송·제목이 빈 응답은 앞 제목을 지우지 않게 주지 않는다.
    let title = info.live_title.trim();
    LiveStatusSnapshot {
        is_closed,
        concurrent_user_count: info.concurrent_user_count,
        accumulate_count: info.accumulate_count,
        open_date: info.open_date,
        live_title: (!is_closed && !title.is_empty()).then(|| title.to_string()),
    }
}
