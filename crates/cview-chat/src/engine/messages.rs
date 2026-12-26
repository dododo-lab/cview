//! 수신 메시지 처리 — 명령별 분기와 채팅·후원·공지·시스템 이벤트 변환.

use std::sync::Arc;
use std::time::Instant;

use cview_core::models::chat::{ChatConnectionState, ChatExtras, ChatMessage, MessageType};

use super::{BUFFER_TRIM_SLACK, ChatEngine, ChatEngineEvent, EngineInner, EngineState, abort};
use crate::error::{ChatError, ChatResult};
use crate::parser::ChatMessageParser;
use crate::protocol::ChatEvent;
use crate::websocket::WebSocketService;

impl EngineInner {
    pub(super) fn handle_parsed_result(
        &self,
        result: ChatResult<Vec<ChatEvent>>,
        raw: &str,
        ws: &WebSocketService,
        generation: u64,
    ) {
        let mut st = self.lock();
        if !Self::is_current_connection(&st, ws, generation) {
            return;
        }
        st.last_inbound_activity = Instant::now();
        match result {
            Ok(events) => {
                for event in events {
                    self.handle_parsed_event(&mut st, event);
                }
            }
            Err(error) => tracing::warn!(%error, len = raw.len(), "Failed to parse message"),
        }
    }

    pub(super) fn handle_parsed_event(&self, st: &mut EngineState, event: ChatEvent) {
        match event {
            ChatEvent::Connected { session_id } => {
                if !self.fulfill_connect_ack(st) {
                    tracing::debug!("Ignoring late/duplicate Chat CONNECT ack");
                    return;
                }
                st.session_id = Some(session_id);
                st.token_rejected = false;
                self.update_connection_state(
                    st,
                    ChatConnectionState::Connected { server_index: 0 },
                );
                // 핸들을 보관해 취소 가능하게 — 채널 전환 시 이전 요청이 새 소켓으로 나가지 않게.
                let generation = st.connection_generation;
                abort(&mut st.recent_messages_task);
                let weak = self.weak_self.clone();
                st.recent_messages_task = Some(tokio::spawn(async move {
                    if let Some(inner) = weak.upgrade() {
                        inner.fetch_recent_messages(generation).await;
                    }
                }));
                self.emit(ChatEngineEvent::Connected);
            }
            ChatEvent::ConnectionRejected { ret_code, ret_msg } => {
                let code = ret_code.map_or_else(|| "missing".into(), |c| c.to_string());
                let suffix = ret_msg
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| format!(": {s}"))
                    .unwrap_or_default();
                // 영구 거절(성인 인증·차단 등)의 실제 코드 값을 아직 모른다 — 무한 재시도를 막기 전에 코드부터 남긴다.
                tracing::warn!(%code, ret_msg = ?ret_msg, "Chat CONNECT rejected");
                // 토큰이 원인일 수 있다 — 다음 재연결은 재사용하지 않고 토큰을 다시 받는다.
                st.token_rejected = true;
                self.fail_connect_ack(
                    st,
                    ChatError::ConnectionFailed(format!("연결 응답 거절 (retCode={code}){suffix}")),
                );
            }
            ChatEvent::Messages(msgs) => {
                self.apply_repeated_blind_states(st, &msgs);
                let fresh = self.append_messages(st, msgs);
                if !fresh.is_empty() {
                    self.emit(ChatEngineEvent::NewMessages(fresh));
                }
            }
            ChatEvent::RecentMessages(msgs) => {
                self.apply_repeated_blind_states(st, &msgs);
                let fresh = self.append_messages(st, msgs);
                // 빈 응답도 backlog hold 를 해제하는 완료 신호이므로 반드시 전달한다.
                self.emit(ChatEngineEvent::RecentMessages(fresh));
            }
            ChatEvent::Donations(msgs) => {
                self.apply_repeated_blind_states(st, &msgs);
                let fresh = self.append_messages(st, msgs);
                if !fresh.is_empty() {
                    self.emit(ChatEngineEvent::Donations(fresh));
                }
            }
            // 공지는 상단 배너 전용 — 메시지 버퍼에 넣지 않는다.
            ChatEvent::Notice(msg) => self.emit(ChatEngineEvent::Notice(msg)),
            ChatEvent::NoticeCleared => self.emit(ChatEngineEvent::NoticeCleared),
            ChatEvent::Blind {
                message_id,
                user_id,
                message_time,
                blind_type,
            } => {
                // 클린봇이 가렸으면 그 안내를, 아니면 화면 기본 문구(관리자 삭제)를 쓴다.
                let blind_text = (blind_type.as_deref() == Some("CBOTBLIND"))
                    .then(|| ChatMessageParser::CLEAN_BOT_BLIND_TEXT.to_string());
                let targets = Self::blind_targets(st, &message_id, &user_id, message_time);
                if targets.is_empty() {
                    tracing::debug!("Blind for a message outside the buffer — ignored");
                    return;
                }
                for id in targets {
                    Self::mark_blinded(st, &id, blind_text.as_deref());
                    self.emit(ChatEngineEvent::MessageBlinded {
                        message_id: id,
                        blind_text: blind_text.clone(),
                    });
                }
            }
            ChatEvent::Kick { user_id } => {
                if ChatEngine::is_self_kick(&user_id, self.config.uid.as_deref()) {
                    self.emit(ChatEngineEvent::Kicked);
                } else {
                    tracing::debug!("Kick broadcast for another user — ignored");
                }
            }
            ChatEvent::Penalty { user_id, duration } => {
                self.emit(ChatEngineEvent::UserPenalized { user_id, duration });
            }
            ChatEvent::Ping => {
                // 단일 pong 태스크 — 새 ping 이 오면 이전 미완료 태스크를 취소.
                let pong = self.parser.build_pong();
                let socket = st.web_socket.clone();
                abort(&mut st.pong_response_task);
                st.pong_response_task = Some(tokio::spawn(async move {
                    if let Some(ws) = socket
                        && let Err(error) = ws.send(&pong).await
                    {
                        tracing::warn!(%error, "Pong send failed");
                    }
                }));
            }
            ChatEvent::Pong => {}
            ChatEvent::SendConfirmed {
                tid,
                ret_code,
                ret_msg,
            } => {
                if ret_code == 0 {
                    tracing::debug!("Chat send confirmed");
                } else {
                    tracing::warn!(ret_code, "Chat send failed");
                    self.emit(ChatEngineEvent::SendRejected {
                        tid,
                        ret_code,
                        message: ret_msg,
                    });
                }
            }
            ChatEvent::System(msg) => self.emit(ChatEngineEvent::SystemMessage(msg)),
            ChatEvent::Unknown { cmd } => tracing::debug!(cmd, "Unknown chat command"),
        }
    }

    /// 재연결 동안 놓친 삭제가 같은 id 의 HIDDEN/CBOTBLIND 스냅샷으로 올 수 있다.
    /// 원문으로 되돌리는 역방향 갱신은 허용하지 않는다.
    fn apply_repeated_blind_states(&self, st: &mut EngineState, messages: &[ChatMessage]) {
        for message in messages.iter().filter(|m| m.is_blinded && !m.id.is_empty()) {
            if !st.messages.contains_id(&message.id) {
                continue;
            }
            if st.messages.get(&message.id).is_none_or(|m| m.is_blinded) {
                continue;
            }
            if let Some(slot) = st.messages.get_mut(&message.id) {
                *slot = message.clone();
            }
            // 서버가 준 삭제 사유(클린봇/관리자)를 그대로 싣는다.
            self.emit(ChatEngineEvent::MessageBlinded {
                message_id: message.id.clone(),
                blind_text: Some(message.content.clone()),
            });
        }
    }

    /// id 디듑 후 버퍼에 붙이고 새로 들어간 것만 돌려준다. 빈 id 는 디듑하지 않는다. 돌려준 배치는 버퍼와 같은 할당이다
    /// (36차, [`super::buffer::MessageBuffer`]).
    pub(super) fn append_messages(
        &self,
        st: &mut EngineState,
        new_messages: Vec<ChatMessage>,
    ) -> Arc<Vec<ChatMessage>> {
        st.messages.append(
            new_messages,
            self.config.max_message_buffer,
            BUFFER_TRIM_SLACK,
        )
    }

    /// cmd 94008 이 가리킬 메시지 id 들. 서버 id 가 있으면 그것(버퍼 밖이어도 화면에는 남아 있을 수 있다),
    /// 없으면 버퍼에서 같은 작성자·같은 `msgTime`(ms) 의 아직 안 가린 메시지를 찾는다. 둘 다 못 하면 빈 목록 —
    /// 예전엔 빈 id 로 `MessageBlinded` 를 내보내, 실서버 가리기(본문에 messageId 없음)가 화면에 한 번도 닿지 않았다.
    fn blind_targets(
        st: &EngineState,
        message_id: &str,
        user_id: &str,
        message_time: Option<i64>,
    ) -> Vec<String> {
        if !message_id.is_empty() {
            return vec![message_id.to_owned()];
        }
        let Some(time) = message_time.filter(|_| !user_id.is_empty()) else {
            return Vec::new();
        };
        st.messages
            .iter()
            .filter(|m| {
                !m.is_blinded
                    && !m.id.is_empty()
                    && m.user_id.as_deref() == Some(user_id)
                    && m.timestamp.timestamp_millis() == time
            })
            .map(|m| m.id.clone())
            .collect()
    }

    /// 버퍼의 메시지를 제자리에서 가린다(원문·이모티콘·후원 정보를 비운다). 지우지 않고 남겨 두어야 재연결 뒤
    /// 최근 채팅에 같은 id 가 다시 와도 새 줄로 붙지 않는다.
    fn mark_blinded(st: &mut EngineState, id: &str, blind_text: Option<&str>) {
        // 이미 가린 메시지면 묶음을 떼어 내지(복제하지) 않는다.
        if st.messages.get(id).is_none_or(|m| m.is_blinded) {
            return;
        }
        let Some(m) = st.messages.get_mut(id) else {
            return;
        };
        let anonymous = m
            .extras
            .as_ref()
            .and_then(|e| e.is_anonymous)
            .unwrap_or(false);
        m.content = blind_text
            .unwrap_or(ChatMessageParser::ADMIN_BLIND_TEXT)
            .to_owned();
        m.is_blinded = true;
        m.r#type = MessageType::Normal;
        m.extras = anonymous.then(|| ChatExtras {
            is_anonymous: Some(true),
            ..ChatExtras::default()
        });
    }

    #[cfg(test)]
    pub(super) fn remove_message(st: &mut EngineState, id: &str) {
        st.messages.remove(id);
    }
}
