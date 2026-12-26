//! 엔진 이벤트와 이벤트 스트림.
//!
//! Swift 는 `AsyncStream<ChatEngineEvent>(bufferingPolicy: .bufferingNewest(2000))` 를
//! init 에서 만들어 구독 전 이벤트도 보존했다. 같은 의미를 위해 상한이 있는 drop-oldest
//! 큐 + `Notify` 로 구현한다(tokio `broadcast` 는 구독 전 이벤트를 잃고, `mpsc` 는 가장
//! 새로운 것을 버린다).

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

use cview_core::models::chat::{ChatConnectionState, ChatMessage};

/// UI 계층으로 내보내는 엔진 이벤트.
#[derive(Debug, Clone, PartialEq)]
// 공지 한 건은 드물고 나머지는 Vec/String 이라 Box 로 API 를 비틀 이유가 없다.
#[allow(clippy::large_enum_variant)]
pub enum ChatEngineEvent {
    Connected,
    Disconnected {
        reason: String,
    },
    Reconnecting,
    StateChanged(ChatConnectionState),
    /// 새로 들어온 메시지 배치. 엔진 버퍼와 같은 할당을 나눈다(36차) — 소비자는 읽기만 하면 복제하지 않는다.
    NewMessages(Arc<Vec<ChatMessage>>),
    /// 최근 채팅(접속 직후). 빈 배치도 backlog 보류를 푸는 완료 신호다.
    RecentMessages(Arc<Vec<ChatMessage>>),
    Donations(Arc<Vec<ChatMessage>>),
    Notice(ChatMessage),
    NoticeCleared,
    /// 삭제된 메시지 id 와 서버가 알려준 삭제 사유 본문(있을 때).
    MessageBlinded {
        message_id: String,
        blind_text: Option<String>,
    },
    Kicked,
    UserPenalized {
        user_id: String,
        duration: i64,
    },
    /// cmd 13101 `retCode != 0` — 서버가 내 메시지를 버렸다. `tid` 가 `None` 이면 아무것도 지우지 말 것.
    SendRejected {
        tid: Option<i64>,
        ret_code: i64,
        message: Option<String>,
    },
    SystemMessage(String),
    MessagesCleared,
}

/// 버퍼 상한 (Swift `.bufferingNewest(2000)`).
pub const EVENT_BUFFER_LIMIT: usize = 2000;

#[derive(Debug, Default)]
struct QueueState {
    items: VecDeque<ChatEngineEvent>,
    closed: bool,
}

#[derive(Debug, Default)]
pub(crate) struct EventQueue {
    state: Mutex<QueueState>,
    notify: Notify,
}

impl EventQueue {
    pub(crate) fn push(&self, event: ChatEngineEvent) {
        {
            let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if s.closed {
                return;
            }
            if s.items.len() >= EVENT_BUFFER_LIMIT {
                // 39차(core B04): 가득 차면 가장 오래된 일반 채팅 배치부터 버린다 — 예전엔 맨 앞 이벤트를 버려, 소비가
                // 멈춘 사이 채팅 배치가 쌓이면 이미 화면에 있는 줄의 가리기(`MessageBlinded`)·연결 상태 같은 드문 제어
                // 이벤트가 밀려나 가린 줄이 화면에 그대로 남았다. 버린 배치의 줄은 화면에 없으니 뒤 순서는 그대로다.
                // 채팅 배치가 하나도 없을 때만(제어 이벤트로 가득) 예전처럼 맨 앞을 버린다. 꽉 찼을 때만 훑는다.
                match s
                    .items
                    .iter()
                    .position(|e| matches!(e, ChatEngineEvent::NewMessages(_)))
                {
                    Some(i) => {
                        s.items.remove(i);
                    }
                    None => {
                        s.items.pop_front();
                    }
                }
            }
            s.items.push_back(event);
        }
        self.notify.notify_one();
    }

    pub(crate) fn close(&self) {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).closed = true;
        self.notify.notify_waiters();
        self.notify.notify_one();
    }

    fn try_pop(&self) -> Result<Option<ChatEngineEvent>, ()> {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match s.items.pop_front() {
            Some(e) => Ok(Some(e)),
            None if s.closed => Err(()),
            None => Ok(None),
        }
    }
}

/// 엔진 이벤트 수신 핸들 (Swift `events()` 가 돌려주던 `AsyncStream`).
///
/// 단일 소비자를 전제로 한다 — 복제본들은 같은 큐를 나눠 읽는다.
#[derive(Debug, Clone)]
pub struct ChatEventStream {
    pub(crate) queue: Arc<EventQueue>,
}

impl ChatEventStream {
    /// 다음 이벤트. 엔진이 해제되고 큐가 비면 `None`.
    pub async fn recv(&self) -> Option<ChatEngineEvent> {
        loop {
            let notified = self.queue.notify.notified();
            match self.queue.try_pop() {
                Ok(Some(event)) => return Some(event),
                Err(()) => return None,
                Ok(None) => notified.await,
            }
        }
    }

    /// 기다리지 않고 꺼낸다.
    pub fn try_recv(&self) -> Option<ChatEngineEvent> {
        self.queue.try_pop().ok().flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blinded(id: &str) -> ChatEngineEvent {
        ChatEngineEvent::MessageBlinded {
            message_id: id.into(),
            blind_text: None,
        }
    }

    /// 39차(core B04): 소비가 멈춘 사이 가리기 1개 뒤에 채팅 배치 2,000개가 쌓여도 가리기는 남는다 — 예전엔 2,000번째
    /// 배치가 맨 앞의 가리기를 밀어내, 이미 화면에 있는 줄이 가려지지 않았다. 상한은 그대로이고 남은 순서도 그대로다.
    #[test]
    fn pass39_b04_full_queue_drops_chat_batches_before_control_events() {
        let q = EventQueue::default();
        q.push(ChatEngineEvent::NewMessages(Arc::new(Vec::new())));
        q.push(blinded("m1"));
        for _ in 0..EVENT_BUFFER_LIMIT {
            q.push(ChatEngineEvent::NewMessages(Arc::new(Vec::new())));
        }
        let mut events = Vec::new();
        while let Ok(Some(e)) = q.try_pop() {
            events.push(e);
        }
        assert_eq!(events.len(), EVENT_BUFFER_LIMIT);
        assert_eq!(events[0], blinded("m1"), "가리기 이벤트가 밀려났다");
        assert!(
            events[1..]
                .iter()
                .all(|e| matches!(e, ChatEngineEvent::NewMessages(_)))
        );

        // 제어 이벤트만으로 가득하면 예전처럼 맨 앞부터 버린다.
        let q = EventQueue::default();
        for i in 0..=EVENT_BUFFER_LIMIT {
            q.push(blinded(&i.to_string()));
        }
        assert_eq!(q.try_pop(), Ok(Some(blinded("1"))));
    }
}
