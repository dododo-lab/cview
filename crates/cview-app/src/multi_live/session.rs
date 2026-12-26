//! 패인 채팅([`PaneChat`])·등록부([`PaneRegistry`])·세션 팩토리([`ShellSessionFactory`]).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use cview_app_core::services::live_watch_events::LiveWatchReporter;
use cview_app_core::viewmodels::multi_live::deps::{
    ChatConnectionKind, MultiLiveChat, MultiLivePlayer, MultiLiveSessionFactory, SharedHlsEngine,
};
use cview_auth::CookieManager;
use cview_persistence::SettingsStore;

use super::engine::PanePool;
use super::player::{AuthKeyChannels, PanePlayer};
use super::{lock, same_object};

// MARK: - 채팅

/// 패인 채팅 — 채팅 채널 ID 만 기억한다.
///
/// 매니저는 다른 메뉴로 나가 2.5초가 지나면 패인 채팅을 끊고(`SuspendChat` → `disconnect`) 돌아오면
/// `reconnect` 로 되살린다. 예전에는 끊을 때 채널 ID 를 지우고 `reconnect` 는 아무것도 하지 않아, 라이브 시청
/// 화면에 잠깐 다녀오면 상태 DTO 의 `chatChannelId` 가 영영 비어 멀티라이브 채팅(선택 패인·멀티채팅)이 끊긴 채
/// 남았다. 이제 채널 ID 는 남기고 연결 여부만 내린다 — 실제 소켓은 프런트엔드 채팅 패널이 가진다.
#[derive(Default)]
pub struct PaneChat {
    chat_channel_id: Mutex<Option<String>>,
    suspended: AtomicBool,
}

impl PaneChat {
    pub fn chat_channel_id(&self) -> Option<String> {
        lock(&self.chat_channel_id).clone()
    }

    pub(super) fn set_chat_channel_id(&self, chat_channel_id: &str) {
        *lock(&self.chat_channel_id) = Some(chat_channel_id.to_string());
        self.suspended.store(false, Ordering::SeqCst);
    }
}

#[async_trait]
impl MultiLiveChat for PaneChat {
    fn connection_state(&self) -> ChatConnectionKind {
        if lock(&self.chat_channel_id).is_some() && !self.suspended.load(Ordering::SeqCst) {
            ChatConnectionKind::Other
        } else {
            ChatConnectionKind::Disconnected
        }
    }
    fn has_last_connection_config(&self) -> bool {
        lock(&self.chat_channel_id).is_some()
    }
    fn set_background_mode(&self, _background: bool) {}
    fn set_user(&self, _uid: Option<String>, _nickname: Option<String>) {}
    fn set_live_metadata(
        &self,
        _viewer_count: Option<i64>,
        _accumulate_count: Option<i64>,
        _open_date: Option<DateTime<Utc>>,
    ) {
    }
    fn restore_owner_presentation(&self, _background: bool) {}
    async fn disconnect(&self) {
        self.suspended.store(true, Ordering::SeqCst);
    }
    async fn reconnect(&self) {
        if lock(&self.chat_channel_id).is_some() {
            self.suspended.store(false, Ordering::SeqCst);
        }
    }
}

// MARK: - 팩토리·백엔드·설정

/// 만든 플레이어·채팅 등록부 — 페이지 메시지 라우팅과 상태 DTO 에 쓴다.
#[derive(Default)]
pub struct PaneRegistry {
    players: Mutex<Vec<Arc<PanePlayer>>>,
    chats: Mutex<Vec<Arc<PaneChat>>>,
}

impl PaneRegistry {
    /// 등록된 패인 플레이어 전부(잠금 밖에서 쓰도록 복사본).
    pub fn players(&self) -> Vec<Arc<PanePlayer>> {
        lock(&self.players).clone()
    }

    pub fn player_for_slot(&self, slot: u32) -> Option<Arc<PanePlayer>> {
        lock(&self.players)
            .iter()
            .find(|p| p.slot() == Some(slot))
            .cloned()
    }

    pub fn player_of(&self, player: &Arc<dyn MultiLivePlayer>) -> Option<Arc<PanePlayer>> {
        lock(&self.players)
            .iter()
            .find(|p| same_object(player, p))
            .cloned()
    }

    pub fn chat_of(&self, chat: &Arc<dyn MultiLiveChat>) -> Option<Arc<PaneChat>> {
        lock(&self.chats)
            .iter()
            .find(|c| same_object(chat, c))
            .cloned()
    }

    /// 매니저에 남은 세션의 것만 남긴다.
    pub fn retain(&self, players: &[Arc<dyn MultiLivePlayer>], chats: &[Arc<dyn MultiLiveChat>]) {
        lock(&self.players).retain(|p| players.iter().any(|x| same_object(x, p)));
        lock(&self.chats).retain(|c| chats.iter().any(|x| same_object(x, c)));
    }
}

/// 세션 팩토리.
pub struct ShellSessionFactory {
    pub(super) pool: Arc<PanePool>,
    pub(super) registry: Arc<PaneRegistry>,
    pub(super) cookies: Arc<CookieManager>,
    pub(super) settings: SettingsStore,
    pub(super) auth_key_channels: AuthKeyChannels,
    pub(super) watch_events: LiveWatchReporter,
}

impl MultiLiveSessionFactory for ShellSessionFactory {
    fn make_player(&self, engine: Option<SharedHlsEngine>) -> Arc<dyn MultiLivePlayer> {
        let pane = engine.as_ref().and_then(|e| self.pool.find_active(e));
        let player = PanePlayer::new(
            pane,
            self.cookies.clone(),
            self.auth_key_channels.clone(),
            &self.settings.player(),
            self.watch_events.clone(),
        );
        lock(&self.registry.players).push(player.clone());
        player
    }
    fn make_chat(&self) -> Arc<dyn MultiLiveChat> {
        let chat = Arc::new(PaneChat::default());
        lock(&self.registry.chats).push(chat.clone());
        chat
    }
}
