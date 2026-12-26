//! 채팅 세션 — 세션 키 정규화, 세션별 연결·해제 요청 순번([`ChatOpGate`]), 추가 채팅 세션(멀티채팅) 뷰모델 표.

use std::sync::{Arc, Mutex};

use cview_app_core::viewmodels::chat::{ChatDeps, ChatViewModel};

use super::AppServices;
use super::chat_shell::chat_engine_factory;
use super::lock;
use crate::dto::TaggedChatEvent;

/// 기본 채팅 세션 키.
pub const MAIN_CHAT_SESSION: &str = "main";

/// 명령 인자의 세션 키를 정규화한다 — 없거나 빈 값은 기본 세션.
pub fn chat_session_key(session: Option<&str>) -> &str {
    session
        .filter(|k| !k.is_empty())
        .unwrap_or(MAIN_CHAT_SESSION)
}

/// 세션별 채팅 연결·해제 요청 순번 — 프런트엔드가 마지막으로 보낸 요청이 이긴다.
///
/// Tauri 비동기 명령은 런타임 작업으로 따로 돌아 보낸 순서대로 실행된다는 보장이 없다. 패인 전환처럼
/// `chat_disconnect` 바로 뒤에 `chat_connect` 를 보내면 해제가 늦게 돌아 방금 연 연결을 끊거나, 해제가
/// 세션 뷰모델을 표에서 지운 뒤 연결이 지워진 뷰모델에 붙어(표에 없는 고아 연결) 다음 해제로도 끊기지 않고
/// 이전 채널 메시지를 같은 세션 키로 계속 흘렸다. 프런트엔드가 요청마다 단조 증가 순번(`op`)을 붙이고,
/// 셸은 이미 본 순번보다 오래된 요청을 버린다. 순번 없는 호출(`None`)은 예전처럼 늘 받는다.
///
/// [39차] 순번은 벽시계(`Date.now() * 1000`, 마이크로초 단위)에서 시작한다 — 시계를 뒤로 돌린 뒤 웹뷰를 다시 불러오면
/// 새 문서의 순번이 앞 문서가 남긴 값보다 작아, 그 세션의 연결·해제가 시계가 따라잡을 때까지(예: 1시간) 모두 버려졌다
/// (`canSend: false` 성공 응답). 보낸 순서가 뒤집힌 요청은 실제로 수 밀리초~수 초 차이라, 본 값보다 [`Self::STALE_WINDOW`]
/// 넘게 작은 순번은 늦은 요청이 아니라 새 시계 기준(다시 불러온 문서)으로 보고 받는다. 같은 까닭으로 그 창보다 오래된
/// 항목은 기억할 까닭이 없어 표가 커지면 덜어 낸다 — 예전엔 보조 창·멀티채팅 채널을 열고 닫을 때마다 세션 키가 쌓였다.
#[derive(Default)]
pub struct ChatOpGate {
    pub(super) last: Mutex<std::collections::HashMap<String, u64>>,
}

impl ChatOpGate {
    /// 늦게 도착한 요청으로 볼 순번 차이(30초, 마이크로초 단위). 이보다 더 작으면 시계가 뒤로 간 새 문서의 요청이다.
    pub const STALE_WINDOW: u64 = 30_000_000;
    /// 표가 이 크기를 넘으면 지금 순번보다 [`Self::STALE_WINDOW`] 넘게 오래된 항목을 덜어 낸다.
    const PRUNE_AT: usize = 64;

    /// `op` 가 이 세션의 최신 요청이면 순번을 기록하고 `f` 를 잠금 안에서 돌린다. 더 새(같은) 순번을 이미
    /// 받았으면 `None`. 연결·해제의 동기 부분(세대 올리기·순번 잡기·세션 표 고치기)을 여기서 하면 여러 작업
    /// 스레드에서 동시에 돌아도 요청이 보낸 순서대로 한 줄로 선다. `f` 안에서 이 게이트를 다시 부르지 않는다.
    pub fn run_if_latest<R>(
        &self,
        session: &str,
        op: Option<u64>,
        f: impl FnOnce() -> R,
    ) -> Option<R> {
        let mut last = lock(&self.last);
        if let Some(op) = op {
            if last
                .get(session)
                .is_some_and(|&seen| seen >= op && seen - op <= Self::STALE_WINDOW)
            {
                return None;
            }
            last.insert(session.to_string(), op);
            if last.len() > Self::PRUNE_AT {
                let floor = op.saturating_sub(Self::STALE_WINDOW);
                last.retain(|k, seen| k == session || *seen >= floor);
            }
        }
        Some(f())
    }

    /// 받아들인 뒤 기다리는 동안(토큰 받기) 더 새 요청이 오지 않았는가.
    pub fn is_latest(&self, session: &str, op: Option<u64>) -> bool {
        let Some(op) = op else { return true };
        let last = lock(&self.last);
        last.get(session).is_none_or(|&seen| seen == op)
    }
}

// 웹뷰 라벨은 JS 입력이 아닌 chat_connect 호출 창에서 가져온다.
// 창이 닫힌 뒤 늦게 도착한 이벤트도 메인 창으로 재라우팅하지 않는다.
pub(super) fn session_sink(
    emit: super::SessionChatSink,
    owner: &str,
    key: &str,
) -> Arc<dyn Fn(TaggedChatEvent) + Send + Sync> {
    let owner = owner.to_owned();
    let key = key.to_owned();
    Arc::new(move |dto| emit(&owner, &key, dto))
}

impl AppServices {
    /// 세션 키 → 채팅 뷰모델. 없거나 `main` 이면 기본 세션, 아니면 없을 때 새로 만든다.
    pub fn chat_vm(&self, session: Option<&str>, owner: &str) -> ChatViewModel {
        let Some(key) = session.filter(|k| !k.is_empty() && *k != MAIN_CHAT_SESSION) else {
            return self.chat.clone();
        };
        let mut map = lock(&self.chat_sessions);
        if let Some(vm) = map.get(key) {
            return vm.clone();
        }
        let sink = session_sink(self.sinks.chat_session_event.clone(), owner, key);
        let vm = ChatViewModel::with_deps(ChatDeps {
            engine_factory: chat_engine_factory(self.cookies.clone(), sink),
            // 웹 화면이 엔진 이벤트를 직접 받는다 — 뷰모델 메시지 버퍼는 읽는 곳이 없다.
            track_messages: false,
            ..ChatDeps::default()
        });
        map.insert(key.to_string(), vm.clone());
        vm
    }

    /// 전송처럼 새 연결을 만들면 안 되는 명령은 이미 살아 있는 세션만 찾는다.
    pub fn existing_chat_vm(&self, session: Option<&str>) -> Option<ChatViewModel> {
        let key = chat_session_key(session);
        if key == MAIN_CHAT_SESSION {
            return Some(self.chat.clone());
        }
        lock(&self.chat_sessions).get(key).cloned()
    }

    /// `vm` 이 아직 이 세션 키의 뷰모델인가. 기다리는 동안 `drop_chat_session` 이 지웠다면 `false` —
    /// 그대로 연결하면 표에 없는 고아 연결이 된다.
    pub fn is_live_chat_vm(&self, session: Option<&str>, vm: &ChatViewModel) -> bool {
        let key = chat_session_key(session);
        if key == MAIN_CHAT_SESSION {
            return vm.same_as(&self.chat);
        }
        lock(&self.chat_sessions)
            .get(key)
            .is_some_and(|v| v.same_as(vm))
    }

    /// 추가 채팅 세션을 끊고 지운다.
    pub async fn drop_chat_session(&self, session: &str) {
        self.detach_chat_session(session).await;
    }

    /// [`Self::drop_chat_session`] 의 동기 부분 — 표에서 지우고 엔진을 떼어 낸다. 돌려준 future 가 소켓을 닫는다.
    pub fn detach_chat_session(
        &self,
        session: &str,
    ) -> impl std::future::Future<Output = ()> + Send + 'static + use<> {
        lock(&self.chat_session_windows).remove(session);
        let vm = lock(&self.chat_sessions).remove(session);
        let detached = vm.map(|vm| vm.detach());
        async move {
            if let Some(d) = detached {
                d.await;
            }
        }
    }

    /// 이 추가 채팅 세션을 연 창을 기록한다(메인 창 세션은 기록하지 않는다).
    pub fn note_chat_session_window(&self, session: &str, window_label: &str) {
        if window_label == crate::MAIN_WINDOW {
            return;
        }
        lock(&self.chat_session_windows).insert(session.to_string(), window_label.to_string());
    }

    /// 창이 사라지면 그 창이 연 추가 채팅 세션을 모두 끊는다(웹소켓·핑·감시 작업이 죽은 창으로 계속 보내지 않게).
    ///
    /// [39차] 표에서 떼어 내기는 부른 자리에서 바로(동기) 하고, 돌려준 future 는 떼어 낸 엔진의 소켓만 닫는다. 예전엔 창 파괴
    /// 이벤트가 비동기 작업에 넘긴 뒤 그 작업이 돌 때(또는 앞 세션 소켓을 닫기를 기다린 뒤) 같은 이름의 세션을 찾아 지워,
    /// 그사이 같은 이름으로 다시 연 멀티채팅 창(하나만 두는 창 — 이름·세션 키가 같다)의 새 연결을 끊을 수 있었다.
    pub fn detach_chat_sessions_of_window(
        &self,
        window_label: &str,
        recovery_id: Option<u64>,
    ) -> impl std::future::Future<Output = ()> + Send + 'static + use<> {
        let sessions: Vec<String> = lock(&self.chat_session_windows)
            .iter()
            .filter(|(_, w)| w.as_str() == window_label)
            .map(|(s, _)| s.clone())
            .collect();
        let detached: Vec<_> = sessions
            .iter()
            .map(|s| self.detach_chat_session(s))
            .collect();
        // 새 문서가 먼저 시작될 수 있어 해제 시점의 복구 번호를 보존한다.
        let trace = recovery_id.filter(|_| !detached.is_empty()).map(|id| {
            serde_json::json!({
                "window": window_label, "recovery_id": id, "count": detached.len()
            })
        });
        if let Some(data) = &trace {
            crate::perf_log::emit("ui.chat_detached", data.clone());
        }
        async move {
            futures_util::future::join_all(detached).await;
            if let Some(data) = trace {
                crate::perf_log::emit("ui.chat_close_finished", data);
            }
        }
    }
}
