//! 재생 정지(요청 세대로 늦은 시작·정지를 가른다)와 종료 정리.

use super::lock;
use super::{AppServices, VIEWER_WATCH_SOURCE};

/// 재생 요청(시작·정지)의 세대와, 마지막으로 시작을 요청한 창.
///
/// 재생 엔진은 하나라 시작 요청은 들어오는 순간 앞 재생을 갈아 끼운다 — 그래서 준비 중(라이브 상세를 기다리는 동안)에도
/// 재생의 주인은 그 창이다. 예전엔 준비가 끝나야 바뀌는 명령 대상 창(`windows::player_target`)으로 정지를 갈라, 앞 재생을
/// 가졌던 창을 닫으면 다른 창이 준비하던 재생이 취소되고, 준비 중인 창을 닫으면 취소되지 않아 없는 창에서 재생이 시작됐다.
#[derive(Default)]
pub(super) struct PlayerRequests {
    generation: u64,
    /// 시작을 요청한 적이 없으면 비어 있다.
    owner: String,
}

impl PlayerRequests {
    fn next(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.generation
    }

    fn start(&mut self, owner: &str) -> u64 {
        self.owner = owner.to_string();
        self.next()
    }

    /// `caller` 창이 보낸 정지 — 재생의 주인이 아니면 세대를 올리지 않는다(다른 창의 재생·준비를 건드리지 않는다).
    fn stop_from(&mut self, caller: &str) -> Option<u64> {
        (self.owner == caller).then(|| self.next())
    }

    /// `generation` 이 마지막으로 연 요청인가 — 그 뒤 다른 시작·정지가 오면 `false`.
    fn is_latest(&self, generation: u64) -> bool {
        self.generation == generation
    }
}

impl AppServices {
    /// 재생 정지 — 어느 창의 재생이든 멈춘다(종료 정리).
    pub async fn stop_player(&self) {
        let generation = lock(&self.player_requests).next();
        self.stop_player_for_request(generation).await;
    }

    /// `owner` 창의 재생 시작 — 이때부터 이 창만 재생을 멈출 수 있다.
    pub(crate) fn begin_player_start(&self, owner: &str) -> u64 {
        lock(&self.player_requests).start(owner)
    }

    /// `caller` 창의 재생 정지(닫기 포함). 다른 창이 재생하거나 준비 중이면 `None`.
    pub(crate) fn begin_player_stop_from(&self, caller: &str) -> Option<u64> {
        lock(&self.player_requests).stop_from(caller)
    }

    pub(crate) fn is_current_player_request(&self, generation: u64) -> bool {
        lock(&self.player_requests).is_latest(generation)
    }

    /// 새 시작 요청이 앞 재생을 정리할 때에는 그 요청의 세대를 그대로 유지한다.
    pub(crate) async fn stop_player_for_request(&self, generation: u64) -> bool {
        let mut channel = self.player_channel.lock().await;
        if !self.is_current_player_request(generation) {
            return false;
        }
        if channel.take().is_some() {
            self.player.stop_stream().await;
        }
        self.watch_events.end(VIEWER_WATCH_SOURCE);
        // 녹화도 중지 단추처럼 끝낸다(fMP4 면 `.mp4` 로 바로잡기).
        crate::commands::recording::finish_recording(self);
        *lock(&self.playing_stream) = None;
        self.end_watch_record();
        true
    }

    /// 종료 정리 — 재생·채팅을 멈추고 대기 중인 설정 저장을 마친다.
    pub async fn shutdown(&self) {
        // 남은 시청 세션의 `WATCH_ENDED` 전송은 로컬 정리와 함께 돈다 — 네트워크가 늦어도 플레이어 정지·
        // 시청 기록 종료·설정 저장이 밀리지 않는다(보고자는 바깥 종료 상한보다 짧게 기다린다).
        tokio::join!(self.watch_events.end_all(), self.shutdown_local());
    }

    async fn shutdown_local(&self) {
        // 녹화 파일부터 닫는다 — 뒤의 네트워크 정리가 종료 상한(3초)을 넘겨도 파일은 마무리돼 있다.
        crate::commands::recording::finish_live_recording(self);
        self.stop_player().await;
        self.chat.disconnect().await;
        let sessions: Vec<_> = lock(&self.chat_sessions)
            .drain()
            .map(|(_, vm)| vm)
            .collect();
        for vm in sessions {
            vm.disconnect().await;
        }
        self.settings.flush_pending_save().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 보조 창 닫기 — 닫히는 순간 세대를 잡고, 채팅 정리를 기다린 뒤 그 세대로만 멈춘다. 그사이 메인 창에서 연 재생은
    /// 더 새 세대라 멈추지 않는다(예전엔 기다린 뒤 `stop_player` 가 그때 새 세대를 매겨 방금 연 재생을 멈췄다).
    #[test]
    fn window_close_stop_is_skipped_when_a_newer_start_follows() {
        let mut requests = PlayerRequests::default();
        requests.start("player-1");
        let closing = requests.stop_from("player-1").unwrap(); // 창이 닫히는 순간
        let started = requests.start("main"); // 정리를 기다리는 동안 메인 창에서 재생 시작
        assert!(!requests.is_latest(closing), "닫기 정리가 새 재생을 멈췄다");
        assert!(requests.is_latest(started));

        let closing = requests.stop_from("main").unwrap(); // 그 뒤 아무 요청이 없으면 닫기 정리가 멈춘다
        assert!(requests.is_latest(closing));
    }

    /// 재생을 멈출 수 있는 것은 마지막으로 시작을 요청한 창뿐이다 — 준비 중이어도 그렇다.
    #[test]
    fn only_the_last_window_that_started_can_stop() {
        let mut requests = PlayerRequests::default();
        assert_eq!(requests.stop_from("main"), None);
        requests.start("player-1");
        let pending = requests.start("main");
        assert_eq!(requests.stop_from("player-1"), None);
        assert!(
            requests.is_latest(pending),
            "앞 창의 정지가 준비를 취소했다"
        );
        assert!(requests.stop_from("main").is_some());
        assert!(!requests.is_latest(pending));
    }
}
