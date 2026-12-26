//! 채팅 연결 예약·헤더 폴링 재시작과 시청 기록(시작·체크포인트·종료).

use std::sync::{Arc, Weak};

use chrono::{DateTime, Utc};

use super::super::deps::{MultiLiveSessionBackend, WatchRecordStart};
use super::MultiLiveSession;
use crate::viewmodels::support::{TaskSlot, cancel_slot};

impl MultiLiveSession {
    pub(super) fn schedule_chat_connection(
        &self,
        backend: Arc<dyn MultiLiveSessionBackend>,
        chat_channel_id: String,
    ) {
        let mut st = self.obs.lock();
        st.chat_connection_generation = st.chat_connection_generation.wrapping_add(1);
        let generation = st.chat_connection_generation;
        cancel_slot(&mut st.chat_connection_task);
        let weak = self.this.clone();
        let chat = self.chat.clone();
        let stream_channel_id = self.channel_id.clone();
        let display_name = st.channel_name.clone();
        let backend = Arc::downgrade(&backend);
        st.chat_connection_task = Some(TaskSlot::spawn(move |_| async move {
            let current = |w: &Weak<MultiLiveSession>| {
                w.upgrade().is_some_and(|s| {
                    let st = s.obs.read();
                    st.chat_connection_generation == generation && !st.invalidated
                })
            };
            if !current(&weak) {
                return;
            }
            let Some(api) = backend.upgrade() else {
                return;
            };
            let result = api
                .connect_chat(chat, &chat_channel_id, &stream_channel_id, &display_name)
                .await;
            if let Err(e) = result
                && current(&weak)
            {
                tracing::error!("멀티라이브 채팅 연결 실패: {e}");
            }
        }));
    }

    pub fn restart_chat_header_polling(&self) {
        let Some(backend) = self.backend() else {
            return;
        };
        if !self.chat.has_last_connection_config() {
            return;
        }
        backend.restart_chat_header_polling(&self.chat, &self.channel_id);
    }

    pub(super) async fn begin_watch_tracking(
        &self,
        backend: &Arc<dyn MultiLiveSessionBackend>,
        generation: u64,
    ) {
        let record = {
            let st = self.obs.read();
            if st.watch_started_at.is_some() {
                return;
            }
            WatchRecordStart {
                channel_id: self.channel_id.clone(),
                channel_name: st.channel_name.clone(),
                thumbnail_url: st.thumbnail_url.as_ref().map(|u| u.to_string()),
                avatar_url: st.profile_image_url.as_ref().map(|u| u.to_string()),
                category_name: st.category_name.clone(),
            }
        };
        // 기록 시작은 시작 작업과 떼어 끝까지 돌린다 — 저장소 쓰기(off_main 블로킹 작업)는 기다리던 쪽이 취소돼도 끝나므로,
        // 예전엔 기다리는 중 시작 작업이 취소되면(닫기·정지·다시 시도) 만든 기록의 시각을 잃어 DB 에 열린(endedAt NULL)
        // 기록만 남았다. 이제 결과는 늘 받아, 그때 이 세대가 아니면 바로 닫는다.
        let job = tokio::spawn(Self::start_watch_record_detached(
            self.this.clone(),
            backend.clone(),
            self.channel_id.clone(),
            record,
            generation,
        ));
        let _ = job.await;
    }

    /// 시청 기록을 열고, 지금 세대(그사이 정지·다시 시작이 없었다)이면 세션에 적고 체크포인트를 시작한다. 아니면 닫는다.
    async fn start_watch_record_detached(
        weak: Weak<MultiLiveSession>,
        backend: Arc<dyn MultiLiveSessionBackend>,
        channel_id: String,
        record: WatchRecordStart,
        generation: u64,
    ) {
        let started_at = match backend.start_watch_record(&record).await {
            None => return,
            Some(Ok(started_at)) => started_at,
            Some(Err(e)) => {
                tracing::error!("멀티라이브 시청 기록 시작 실패: {e}");
                return;
            }
        };
        // 세대 확인과 기록 적기는 한 잠금 안에서 — 정지(세대 올림 → finish_watch_tracking 이 꺼냄)와 엇갈려도 둘 중
        // 한쪽이 반드시 닫는다.
        let adopted = weak.upgrade().filter(|s| {
            let mut st = s.obs.lock();
            if st.lifecycle_generation != generation || st.watch_started_at.is_some() {
                return false;
            }
            st.watch_started_at = Some(started_at);
            true
        });
        match adopted {
            Some(session) => session.start_watch_checkpointing(&backend, started_at),
            None => {
                let _ = backend.end_watch_record(&channel_id, started_at).await;
            }
        }
    }

    fn start_watch_checkpointing(
        &self,
        backend: &Arc<dyn MultiLiveSessionBackend>,
        started_at: DateTime<Utc>,
    ) {
        let weak = self.this.clone();
        let api = Arc::downgrade(backend);
        let interval = backend.watch_checkpoint_interval();
        let channel_id = self.channel_id.clone();
        let mut st = self.obs.lock();
        cancel_slot(&mut st.watch_checkpoint_task);
        st.watch_checkpoint_task = Some(TaskSlot::spawn(move |_| async move {
            loop {
                tokio::time::sleep(interval).await;
                let Some(s) = weak.upgrade() else { break };
                let Some(api) = api.upgrade() else { break };
                let (still_tracking, suspended, playing) = {
                    let st = s.obs.read();
                    (
                        st.watch_started_at == Some(started_at),
                        st.is_menu_suspended,
                        st.load_state.is_playing(),
                    )
                };
                if !still_tracking {
                    break;
                }
                // 보지 않는 동안(메뉴로 쉼·일시정지·연결 끊김)은 시각만 옮긴다 — 예전엔 건너뛰기만 해서 다시 볼 때
                // 그 사이가 최대 5분(MAX_CHECKPOINT_GAP)씩 시청 시간으로 더해졌다.
                if suspended || !playing || !s.player.stream_phase().requires_playback_resources() {
                    if let Some(Ok(false)) = api.touch_watch_record(&channel_id, started_at).await {
                        break;
                    }
                    continue;
                }
                match api.checkpoint_watch_record(&channel_id, started_at).await {
                    None => break,
                    Some(Ok(false)) => break,
                    Some(Ok(true)) => {}
                    Some(Err(e)) => tracing::warn!("멀티라이브 시청 체크포인트 실패: {e}"),
                }
            }
        }));
    }

    pub(super) async fn finish_watch_tracking(&self) {
        let started_at = {
            let mut st = self.obs.lock();
            cancel_slot(&mut st.watch_checkpoint_task);
            st.watch_started_at.take()
        };
        let (Some(started_at), Some(backend)) = (started_at, self.backend()) else {
            return;
        };
        match backend.end_watch_record(&self.channel_id, started_at).await {
            None => {}
            Some(Ok(did_end)) => {
                if !did_end {
                    tracing::warn!("멀티라이브 종료 시청 기록 없음");
                }
                backend.nudge_watch_history_sync().await;
            }
            Some(Err(e)) => tracing::error!("멀티라이브 시청 기록 종료 실패: {e}"),
        }
    }
}
