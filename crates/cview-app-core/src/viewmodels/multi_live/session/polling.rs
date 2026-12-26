//! 방송 상태 폴링 루프와 주기적 URL 재취득(CDN 토큰 만료 예방).

use std::sync::Weak;
use std::time::Duration;

use tokio::time::Instant;

use cview_player::coordinator::StreamPhase;

use super::super::deps::LiveMetadata;
use super::super::policy::proactive_refresh_delay_secs;
use super::{
    BACKGROUND_POLL_INTERVAL, MultiLiveLoadState, MultiLiveSession, OFFLINE_RETRY_GRACE,
    POLL_MAX_TOTAL_RETRIES, RETRIES_EXHAUSTED_MESSAGE, start_retry_delay,
};
use crate::viewmodels::support::{TaskSlot, cancel_slot};

impl MultiLiveSession {
    pub(super) fn start_polling(&self) {
        self.start_status_polling();
        self.schedule_proactive_refresh();
    }

    /// 방송 상태 폴링만 — 재생하지 않는 패인(꺼진 방송·시작 실패)이 다시 켜지는 것을 알아챈다.
    pub(super) fn start_status_polling(&self) {
        let weak = self.this.clone();
        let mut st = self.obs.lock();
        cancel_slot(&mut st.poll_task);
        st.poll_task = Some(TaskSlot::spawn(move |_| poll_loop(weak)));
    }

    /// 방송이 끝났다 — 방송 종료로 두고 스트림을 세운 뒤, 유예가 지나면 한 번 다시 시작해 본다. 이미 종료면 아무것도 하지 않는다.
    /// 상태 폴링과, 재생이 먼저 종료를 알아챘을 때([`StreamPhase::StreamEnded`])가 함께 쓴다.
    pub(super) async fn mark_offline(&self) {
        let newly_offline = {
            let mut st = self.obs.lock();
            // 멈춰 둔 채 다시 켜졌던 방송이 또 꺼졌다 — '이어 보기'를 거둔다.
            if st.resume_held {
                st.resume_held = false;
            }
            if st.is_offline {
                false
            } else {
                st.is_offline = true;
                st.load_state = MultiLiveLoadState::Offline;
                true
            }
        };
        if !newly_offline {
            return;
        }
        self.finish_watch_tracking().await;
        let w = self.this.clone();
        tokio::spawn(async move {
            if let Some(s) = w.upgrade() {
                s.player.stop_stream().await;
            }
        });
        let w = self.this.clone();
        let mut st = self.obs.lock();
        cancel_slot(&mut st.offline_retry_task);
        st.offline_retry_task = Some(TaskSlot::spawn(move |_| async move {
            tokio::time::sleep(OFFLINE_RETRY_GRACE).await;
            let Some(s) = w.upgrade() else { return };
            // 사람이 멈춰 둔 패인은 다시 열지 않는다 — 다시 켜졌는지는 상태 폴링이 보고 '이어 보기'로 기다린다.
            let skip = {
                let st = s.obs.read();
                !st.is_offline || st.user_paused_hold
            };
            if skip || s.backend().is_none() {
                return;
            }
            s.schedule_automatic_retry("offline grace elapsed");
        }));
    }

    fn schedule_proactive_refresh(&self) {
        let delay = Duration::from_secs_f64(proactive_refresh_delay_secs(rand::random::<f64>()));
        let weak = self.this.clone();
        let mut st = self.obs.lock();
        cancel_slot(&mut st.refresh_task);
        st.refresh_task = Some(TaskSlot::spawn(move |_| async move {
            tokio::time::sleep(delay).await;
            loop {
                // 세션이 사라졌으면 끝낸다 — 예전엔 '꺼짐'으로 보고 1분마다 영영 깨어났다.
                let Some(s) = weak.upgrade() else { break };
                // 꺼진 방송·사람이 멈춘 패인은 기다린다 — 멈춘 패인의 URL 을 다시 받으면 새 스트림이 저절로 재생(소리 포함)됐다.
                // 다시 재생할 때 URL 이 만료됐으면 코디네이터가 새 URL 로 다시 붙는다.
                // 오류로 끝난 패인은 멈춰도 단계가 Error 로 남으므로 멈춤 표시도 본다(자동 종료).
                let held = {
                    let st = s.obs.read();
                    st.is_offline || st.user_paused_hold
                };
                let wait = held || s.player.stream_phase() == StreamPhase::Paused;
                if wait {
                    drop(s);
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    continue;
                }
                if s.backend().is_none() {
                    break;
                }
                tracing::debug!("멀티라이브 주기적 URL 재취득 — CDN 토큰 만료 예방");
                if let Some(engine) = s.player.engine() {
                    engine.reset_retries();
                }
                s.schedule_player_only_refresh("CDN token refresh");
                return;
            }
        }));
    }
}

async fn poll_loop(weak: Weak<MultiLiveSession>) {
    let mut consecutive_errors = 0u32;
    let mut missed_polls = 0u32;
    loop {
        let interval = match weak.upgrade() {
            Some(s) if s.obs.read().is_background => BACKGROUND_POLL_INTERVAL,
            Some(s) => s
                .backend()
                .map_or(Duration::from_secs(60), |b| b.foreground_poll_interval()),
            None => break,
        };
        // 시작에 실패한 패인은 평소 주기를 기다리지 않고 점점 늘어나는 간격으로 확인한다. 상태조차 받지 못하면 그만큼 더 늦춘다.
        // 쉬는(메뉴를 떠난) 패인과 멈춰 둔 패인은 평소 주기 그대로다. `is_background` 는 화면 밖이 아니라 '선택하지 않은' 패인이다
        // — 예전엔 그것까지 빼, 화면에 보이는 비선택 패인이 '자동으로 다시 연결합니다'라고 알린 채 3분을 기다렸다.
        let interval = match weak.upgrade() {
            Some(s) => {
                let st = s.obs.read();
                if st.retry_on_poll && !st.user_paused_hold && !st.is_menu_suspended {
                    interval.min(start_retry_delay(
                        st.start_failures.saturating_add(missed_polls),
                    ))
                } else {
                    interval
                }
            }
            None => break,
        };
        tokio::time::sleep(interval).await;
        let Some(s) = weak.upgrade() else { break };
        let Some(backend) = s.backend() else { break };
        if s.obs.read().is_menu_suspended {
            continue;
        }
        match backend.live_status_for_poll(&s.channel_id).await {
            Ok(status) => {
                missed_polls = 0;
                s.apply_live_info_metadata(&LiveMetadata::from(&status));
                if status.is_closed {
                    s.mark_offline().await;
                } else {
                    // 방송이 (다시) 열려 있다 — 꺼졌던 패인이나 일시 오류로 시작하지 못한 패인은 다시 시작한다.
                    // 예전엔 잠깐 꺼졌다 2분 안에 다시 켜지면 is_offline 만 풀고 '방송 종료'로 멈춘 채 남았다.
                    let (restart, exhausted) = {
                        let mut st = s.obs.lock();
                        let was_offline =
                            st.is_offline && st.load_state == MultiLiveLoadState::Offline;
                        // 사람이 멈춰 둔 채 끝난 방송이 다시 켜졌다 — 저절로 다시 재생(소리 포함)하지 않는다. 방송 종료
                        // 상태로 두고 '이어 보기'를 기다린다(다시 재생하면 set_user_paused_hold 가 다시 시작한다).
                        if was_offline && st.user_paused_hold {
                            if !st.resume_held {
                                st.resume_held = true;
                                tracing::info!("멀티라이브 멈춘 패인 — 방송 재개, 이어 보기 대기");
                            }
                            drop(st);
                            consecutive_errors = 0;
                            continue;
                        }
                        st.is_offline = false;
                        // 사람이(또는 자동 종료가) 멈춰 둔 패인은 시작 실패여도 다시 열지 않는다 — 재시도 예산도 쓰지 않고, 멈춤이 풀리면
                        // 다음 폴이 다시 시작한다. 예전엔 오류 카드에 멈춘 패인이 자는 동안 저절로 재생(소리 포함)했다.
                        let failed_start = st.retry_on_poll
                            && !st.user_paused_hold
                            && matches!(st.load_state, MultiLiveLoadState::Error(_));
                        // 시작 실패 재시도는 엔진 오류 재시도와 같은 예산(15분에 10번)을 쓴다 — 늘 실패하는 방송(재생 정보는 있으나
                        // 매니페스트가 계속 거부됨)을 1분마다 끝없이 다시 열지 않게.
                        let exhausted =
                            !was_offline && failed_start && st.spend_poll_retry(Instant::now());
                        if exhausted {
                            st.retry_on_poll = false;
                            st.retries_exhausted = true;
                            st.load_state =
                                MultiLiveLoadState::Error(RETRIES_EXHAUSTED_MESSAGE.into());
                        }
                        (was_offline || (failed_start && !exhausted), exhausted)
                    };
                    if exhausted {
                        tracing::error!(
                            "멀티라이브 시작 재시도 한도 초과({POLL_MAX_TOTAL_RETRIES}회) — 재시도 중단"
                        );
                        break;
                    }
                    if restart {
                        s.schedule_automatic_retry("live reopened");
                        return;
                    }
                }
            }
            Err(e) => {
                missed_polls = missed_polls.saturating_add(1);
                tracing::debug!("멀티라이브 상태 폴링 실패: {e:?}");
            }
        }
        // 꺼진 방송, 그리고 사람이 멈춘 패인은 엔진 오류로 다시 시작하지 않는다 — 다시 시작하면 저절로 재생(소리 포함)됐다.
        // 멈춘 패인은 다시 재생할 때 엔진이 오류면 그때 코디네이터가 다시 붙는다.
        // 오류 상태에서 멈추면 엔진 단계는 Paused 가 되지 않고 Error 로 남는다 — 멈춤 표시(user_paused_hold)도 함께 본다.
        let held = {
            let st = s.obs.read();
            st.is_offline || st.user_paused_hold
        };
        if held || s.player.stream_phase() == StreamPhase::Paused {
            consecutive_errors = 0;
            continue;
        }
        // 재연결을 다 쓰고 멈춘 패인도 오류로 본다 — 마지막 시도가 치명 오류 없이 시간만 넘겨 끝나면(CDN 요청이 8초 넘게 멈춤)
        // 엔진 오류가 비어, 예전엔 방송이 열려 있어도 '재연결 최대 횟수 초과'에 영영 남았다(수동 재시도·네트워크 복귀 전까지).
        let in_error = s.player.engine().is_some_and(|e| e.is_in_error_state())
            || matches!(s.player.stream_phase(), StreamPhase::Error(_));
        if !in_error {
            consecutive_errors = 0;
            continue;
        }
        consecutive_errors += 1;
        tracing::warn!("멀티라이브 엔진 ERROR ({consecutive_errors}연속)");
        if consecutive_errors < 2 {
            continue;
        }
        let exceeded = {
            let mut st = s.obs.lock();
            if st.spend_poll_retry(Instant::now()) {
                st.retries_exhausted = true;
                st.load_state = MultiLiveLoadState::Error(RETRIES_EXHAUSTED_MESSAGE.into());
                true
            } else {
                false
            }
        };
        if exceeded {
            tracing::error!(
                "멀티라이브 최대 재시도 초과({POLL_MAX_TOTAL_RETRIES}회) — 재시도 중단"
            );
            s.finish_watch_tracking().await;
            break;
        }
        s.schedule_automatic_retry("engine health check");
        return;
    }
}
