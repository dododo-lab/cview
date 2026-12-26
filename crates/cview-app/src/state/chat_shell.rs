//! 채팅 엔진 어댑터 — 뷰모델이 꺼내는 엔진 이벤트를 `chat://event` 로도 흘리고, 백그라운드면 새 채팅을 묶어 보낸다.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cview_app_core::viewmodels::chat::{ChatEngineFactory, ChatEngineHandle, LiveChatEngine};
use cview_auth::CookieManager;
use cview_chat::engine::{ChatCookie, CookieProvider};
use cview_chat::{ChatEngineConfiguration, ChatEngineEvent};
use cview_core::models::chat::{ChatMessage, EmojiMap};

use super::lock;
use crate::dto::{ChatEventDto, ChatMessageDto, TaggedChatEvent};

/// 채팅 엔진 어댑터 — 뷰모델이 이벤트를 꺼낼 때 같은 이벤트를 `chat://event` 로도 흘린다.
/// 엔진 이벤트 큐는 소비자가 하나뿐이라 뷰모델과 셸이 따로 구독할 수 없다.
/// 이벤트에는 이 엔진의 채팅 채널 ID 를 붙인다 — 채널을 바꾼 뒤 늦게 온 이전 채널 이벤트를 프런트엔드가 버린다.
struct TappedChatEngine {
    inner: LiveChatEngine,
    /// 이 연결의 내 사용자 ID(로그인했을 때) — 다른 사람 제재 이벤트를 화면으로 보내지 않는 데 쓴다.
    uid: Option<String>,
    /// 화면으로 보내는 통로 — 백그라운드일 때 새 채팅 묶음을 짧게 모은다.
    shell: Arc<ShellChatBatch>,
}

/// 백그라운드 채팅 묶음 간격 — 이 동안 온 새 채팅을 한 번의 `chat://event` 로 보낸다.
pub(crate) const BACKGROUND_CHAT_BATCH: std::time::Duration = std::time::Duration::from_secs(1);

/// 화면으로 가는 채팅 이벤트 통로. 포그라운드면 받은 그대로 보내고, 백그라운드면 새 채팅(`messages`, `recent: false`)만
/// [`BACKGROUND_CHAT_BATCH`] 동안 모아 한 번에 보낸다 — 보이지 않는 창의 웹뷰를 채팅 한 줄마다 깨우지 않게.
/// 그 밖의 이벤트(상태·가리기·공지·최근 채팅 등)는 모은 것을 먼저 비운 뒤 즉시 보내 순서를 지킨다. 보내기는 모두
/// `pending` 잠금 안에서 해 수신 작업과 타이머가 끼어들어도 순서가 뒤집히지 않는다.
pub(crate) struct ShellChatBatch {
    chat_channel_id: String,
    sink: Arc<dyn Fn(TaggedChatEvent) + Send + Sync>,
    background: std::sync::atomic::AtomicBool,
    pending: Mutex<PendingShellMessages>,
}

#[derive(Default)]
struct PendingShellMessages {
    messages: Vec<ChatMessageDto>,
    timer_armed: bool,
    /// 묶음 세대 — 비울 때마다 늘린다. 타이머는 자기 세대의 묶음만 비운다(39차 C10): 가리기·공지 같은 즉시 이벤트가 묶음을
    /// 먼저 비우면 그 묶음의 타이머가 남아, 그사이 시작한 다음 묶음을 앞당겨(1초 → 수십 ms) 보냈다.
    generation: u64,
}

impl ShellChatBatch {
    pub(crate) fn new(
        chat_channel_id: String,
        sink: Arc<dyn Fn(TaggedChatEvent) + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            chat_channel_id,
            sink,
            background: std::sync::atomic::AtomicBool::new(false),
            pending: Mutex::new(PendingShellMessages::default()),
        })
    }

    fn lock_pending(&self) -> std::sync::MutexGuard<'_, PendingShellMessages> {
        lock(&self.pending)
    }

    fn send(&self, event: ChatEventDto) {
        (self.sink)(TaggedChatEvent {
            event,
            chat_channel_id: self.chat_channel_id.clone(),
        });
    }

    /// 이벤트 하나를 화면으로 보낸다(백그라운드 새 채팅은 모은다).
    pub(crate) fn deliver(self: &Arc<Self>, event: ChatEventDto) {
        let background = self.background.load(Ordering::SeqCst);
        // 묶음 타이머는 tokio 런타임에서만 띄울 수 있다 — 없으면(예외적) 모으지 않고 바로 보낸다.
        let can_batch = background && tokio::runtime::Handle::try_current().is_ok();
        let mut pending = self.lock_pending();
        let event = match event {
            ChatEventDto::Messages {
                messages,
                recent: false,
            } if can_batch => {
                pending.messages.extend(messages);
                if !pending.timer_armed {
                    pending.timer_armed = true;
                    let generation = pending.generation;
                    let this = self.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(BACKGROUND_CHAT_BATCH).await;
                        let mut pending = this.lock_pending();
                        if pending.generation == generation {
                            this.flush_locked(&mut pending);
                        }
                    });
                }
                return;
            }
            other => other,
        };
        self.flush_locked(&mut pending);
        self.send(event);
    }

    /// 모아 둔 새 채팅을 지금 보낸다.
    pub(crate) fn flush(&self) {
        let mut pending = self.lock_pending();
        self.flush_locked(&mut pending);
    }

    fn flush_locked(&self, pending: &mut PendingShellMessages) {
        pending.timer_armed = false;
        pending.generation = pending.generation.wrapping_add(1);
        if pending.messages.is_empty() {
            return;
        }
        let messages = std::mem::take(&mut pending.messages);
        self.send(ChatEventDto::Messages {
            messages,
            recent: false,
        });
    }

    /// 백그라운드 전환. 포그라운드로 돌아오면 모은 것을 바로 보낸다.
    pub(crate) fn set_background(&self, enabled: bool) {
        self.background.store(enabled, Ordering::SeqCst);
        if !enabled {
            self.flush();
        }
    }
}

/// 엔진 이벤트를 화면(`chat://event`)으로도 보낼까. 채팅 제한(94015)은 채팅방 전원에게 대상 ID 와 함께 오므로
/// 내 것이 아니면 보내지 않는다 — 예전엔 누가 제한되든 내 채팅창에 "채팅 이용이 제한되었습니다"가 떴다
/// (뷰모델은 이미 내 것만 받는다, `event_listen.rs`).
pub(crate) fn forward_to_shell(event: &ChatEngineEvent, my_uid: Option<&str>) -> bool {
    match event {
        ChatEngineEvent::UserPenalized { user_id, .. } => {
            my_uid.is_some_and(|me| !me.is_empty() && me == user_id)
        }
        _ => true,
    }
}

#[async_trait]
impl ChatEngineHandle for TappedChatEngine {
    async fn connect(&self) {
        self.inner.connect().await;
    }
    async fn disconnect(&self) {
        // 끊기 전에 받은 채팅은 예전처럼 화면에 닿게 — 모아 둔 것을 먼저 보낸다.
        self.shell.flush();
        self.inner.disconnect().await;
    }
    async fn send_message(&self, text: &str, emojis: &EmojiMap) -> Result<i64, String> {
        self.inner.send_message(text, emojis).await
    }
    fn set_background_mode(&self, enabled: bool) {
        self.inner.set_background_mode(enabled);
        self.shell.set_background(enabled);
    }
    fn nudge(&self) {
        self.inner.nudge();
    }
    fn clear_messages(&self) {
        self.inner.clear_messages();
    }
    fn messages(&self) -> Vec<ChatMessage> {
        self.inner.messages()
    }
    async fn reload_recent_messages(&self) -> Result<(), String> {
        self.inner.reload_recent_messages().await
    }
    fn diagnostics(&self) -> Option<cview_chat::ChatEngineDiagnostics> {
        self.inner.diagnostics()
    }
    async fn next_event(&self) -> Option<ChatEngineEvent> {
        let event = self.inner.next_event().await;
        if let Some(e) = event
            .as_ref()
            .filter(|e| forward_to_shell(e, self.uid.as_deref()))
        {
            self.shell.deliver(ChatEventDto::from_engine(e));
        }
        event
    }
}

pub(super) fn chat_engine_factory(
    cookies: Arc<CookieManager>,
    sink: Arc<dyn Fn(TaggedChatEvent) + Send + Sync>,
) -> ChatEngineFactory {
    Arc::new(move |config: ChatEngineConfiguration| {
        let cookies = cookies.clone();
        let provider: CookieProvider = Arc::new(move || {
            cookies
                .auth_cookies()
                .into_iter()
                .map(|c| ChatCookie {
                    name: c.name,
                    value: c.value,
                    domain: c.domain,
                })
                .collect()
        });
        let chat_channel_id = config.chat_channel_id.clone();
        let uid = config.uid.clone();
        Arc::new(TappedChatEngine {
            inner: LiveChatEngine::new(config.cookie_provider(Some(provider))),
            uid,
            shell: ShellChatBatch::new(chat_channel_id, sink.clone()),
        }) as Arc<dyn ChatEngineHandle>
    })
}
