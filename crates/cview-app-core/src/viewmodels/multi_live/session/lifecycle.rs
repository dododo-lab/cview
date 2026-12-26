//! 메뉴 쉼/복귀·정지·재시도·자동 재시작 예약·배경/음소거 전환.

use std::sync::Arc;

use futures_util::future::BoxFuture;

use super::super::deps::{LiveMetadata, MultiLiveSessionBackend};
use super::{MultiLiveLoadState, MultiLiveSession};
use crate::viewmodels::support::{TaskSlot, cancel_slot, slot_is};

impl MultiLiveSession {
    pub fn suspend_polling_for_menu_leave(&self) {
        self.obs.lock().is_menu_suspended = true;
    }

    pub fn resume_polling_for_menu_return(&self) {
        {
            let mut st = self.obs.lock();
            if !st.is_menu_suspended {
                return;
            }
            st.is_menu_suspended = false;
        }
        let weak = self.this.clone();
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::spawn(async move {
                if let Some(s) = weak.upgrade() {
                    s.poll_live_status_once().await;
                }
            });
        }
    }

    async fn poll_live_status_once(&self) {
        let Some(backend) = self.backend() else {
            return;
        };
        if let Ok(status) = backend.live_status(&self.channel_id).await {
            self.apply_live_info_metadata(&LiveMetadata::from(&status));
        }
    }

    pub async fn stop(&self) {
        {
            let mut st = self.obs.lock();
            st.lifecycle_generation = st.lifecycle_generation.wrapping_add(1);
            st.time_machine_suppressed = false;
            st.time_machine_active = false;
            st.chat_connection_generation = st.chat_connection_generation.wrapping_add(1);
            st.cancel_all_tasks();
        }
        self.player.stop_stream().await;
        self.chat.disconnect().await;
        self.finish_watch_tracking().await;
        self.obs.lock().load_state = MultiLiveLoadState::Idle;
    }

    pub async fn retry(&self) {
        let generation = {
            let mut st = self.obs.lock();
            if st.invalidated {
                return;
            }
            st.lifecycle_generation = st.lifecycle_generation.wrapping_add(1);
            cancel_slot(&mut st.start_task);
            // 사람이(또는 멈춘 패인 다시 열기가) 다시 시도하면 자동 재시도 예산도 새로 — 한도를 넘긴 뒤 '다시 시도'를 누르면
            // 첫 폴에서 곧바로 다시 포기하지 않게.
            st.poll_total_retries = 0;
            st.start_failures = 0;
            // 사람이 다시 열었다 — 멈춰 둔 뜻은 끝난다(새 스트림은 재생한다).
            st.user_paused_hold = false;
            st.resume_held = false;
            st.lifecycle_generation
        };
        self.player.stop_stream().await;
        if !self.generation_live(generation) {
            return;
        }
        let (Some(backend), Some(this)) = (self.backend(), self.this.upgrade()) else {
            return;
        };
        this.perform_retry(backend).await;
    }

    /// 네트워크 복귀처럼 앱이 스스로 하는 다시 연결 — 멈춰 둔 패인(자동 종료)은 그대로 둔다. [`Self::retry`] 는 사람이 누른
    /// 것이라 멈춤을 지우므로, 이 길로 오면 자는 동안 저절로 재생했다.
    pub async fn retry_unless_held(&self) {
        if !self.obs.lock().user_paused_hold {
            self.retry().await;
        }
    }

    /// 사람이 패인을 멈추거나 다시 재생했다(`multilive_set_paused`). 멈춘 동안 방송이 끝나고 다시 켜지면 저절로 다시
    /// 시작하지 않고 `resume_held` 로 기다린다 — 다시 재생하면(이 함수에 `false`) 그때 다시 시작한다.
    pub fn set_user_paused_hold(&self, paused: bool) {
        let restart = {
            let mut st = self.obs.lock();
            if st.invalidated {
                return;
            }
            if st.user_paused_hold != paused {
                st.user_paused_hold = paused;
            }
            let restart = !paused && st.resume_held;
            if restart {
                st.resume_held = false;
            }
            restart
        };
        if restart {
            self.schedule_automatic_retry("resume after reopen while paused");
        }
    }

    pub(super) fn schedule_automatic_retry(&self, reason: &'static str) {
        let mut st = self.obs.lock();
        if st.invalidated {
            return;
        }
        cancel_slot(&mut st.start_task);
        let weak = self.this.clone();
        st.start_task = Some(TaskSlot::spawn(move |id| async move {
            let Some(s) = weak.upgrade() else { return };
            if s.obs.read().invalidated {
                return;
            }
            let Some(backend) = s.backend() else { return };
            tracing::info!("멀티라이브 자동 재시작 예약 reason={reason}");
            s.clone().perform_retry(backend).await;
            let mut st = s.obs.lock();
            if slot_is(&st.start_task, id) {
                st.start_task = None;
            }
        }));
    }

    pub(super) fn schedule_player_only_refresh(&self, reason: &'static str) {
        let mut st = self.obs.lock();
        if st.invalidated {
            return;
        }
        cancel_slot(&mut st.start_task);
        let weak = self.this.clone();
        st.start_task = Some(TaskSlot::spawn(move |id| async move {
            let Some(s) = weak.upgrade() else { return };
            if s.obs.read().invalidated {
                return;
            }
            let Some(backend) = s.backend() else { return };
            let playing = s.obs.read().load_state.is_playing();
            if !playing {
                tracing::info!("멀티라이브 자동 재시작 예약 reason={reason}");
                s.clone().perform_retry(backend).await;
            } else {
                tracing::info!("멀티라이브 플레이어 URL 재취득 reason={reason}");
                let generation = {
                    let mut st = s.obs.lock();
                    st.lifecycle_generation = st.lifecycle_generation.wrapping_add(1);
                    cancel_slot(&mut st.poll_task);
                    cancel_slot(&mut st.refresh_task);
                    st.lifecycle_generation
                };
                s.player.stop_stream().await;
                if !s.generation_live(generation) {
                    return;
                }
                s.clone().start_using(backend, 1, true).await;
            }
            let mut st = s.obs.lock();
            if slot_is(&st.start_task, id) {
                st.start_task = None;
            }
        }));
    }

    fn perform_retry(
        self: Arc<Self>,
        backend: Arc<dyn MultiLiveSessionBackend>,
    ) -> BoxFuture<'static, ()> {
        Box::pin(async move {
            let generation = {
                let mut st = self.obs.lock();
                if st.invalidated {
                    return;
                }
                st.lifecycle_generation = st.lifecycle_generation.wrapping_add(1);
                cancel_slot(&mut st.poll_task);
                cancel_slot(&mut st.refresh_task);
                cancel_slot(&mut st.offline_retry_task);
                st.chat_connection_generation = st.chat_connection_generation.wrapping_add(1);
                cancel_slot(&mut st.chat_connection_task);
                st.lifecycle_generation
            };
            if !self.generation_live(generation) {
                return;
            }
            self.player.stop_stream().await;
            if !self.generation_live(generation) {
                return;
            }
            self.chat.disconnect().await;
            if !self.generation_live(generation) {
                return;
            }
            {
                let mut st = self.obs.lock();
                st.load_state = MultiLiveLoadState::Idle;
                st.is_offline = false;
            }
            self.clone().start_using(backend, 1, false).await;
        })
    }

    pub async fn refresh_stream(&self) {
        if self.obs.read().invalidated {
            return;
        }
        self.stop().await;
        if self.obs.read().invalidated {
            return;
        }
        let (Some(backend), Some(this)) = (self.backend(), self.this.upgrade()) else {
            return;
        };
        this.start_using(backend, 1, false).await;
    }

    pub fn set_background_mode(&self, background: bool) {
        let managed = {
            let mut st = self.obs.lock();
            if st.is_background != background {
                st.is_background = background;
            }
            st.chat_managed_by_multi_chat
        };
        if !managed {
            self.chat.set_background_mode(background);
        }
    }

    pub fn set_chat_presentation_managed_by_multi_chat(&self, managed: bool) {
        let background = {
            let mut st = self.obs.lock();
            if st.chat_managed_by_multi_chat == managed {
                return;
            }
            st.chat_managed_by_multi_chat = managed;
            if managed {
                return;
            }
            st.is_background
        };
        self.chat.restore_owner_presentation(background);
    }

    pub fn set_muted(&self, muted: bool) {
        self.player.set_muted(muted);
    }
}
