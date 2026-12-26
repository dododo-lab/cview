//! 네트워크 복구 신호 — 잠자기 복귀·오프라인 → 온라인·회선 전환을 녹화기·다운로더에 알린다.
//!
//! 앱(`commands::player::network_recovered`)이 한 번 [`notify`] 하면 세대 번호가 하나 는다. 받는 쪽은
//! - 세대가 바뀌었으면 옛 회선에 묶인 연결 풀(reqwest 클라이언트)을 버리고 새로 만든다([`generation`]).
//! - 재시도 백오프를 기다리는 중이면 남은 대기를 건너뛰고 곧바로 다시 시도한다([`subscribe`] 의 `changed`).
//! - 실패 수를 비운다(복구 전 실패로 포기 문턱에 다가가 있지 않게).
//!
//! 예전엔 이 신호가 API·채팅·영상 프록시에만 가서, 녹화기·다운로더는 회선이 돌아온 뒤에도 옛 연결에서 시간 초과를
//! 되풀이하거나 긴 백오프를 다 기다렸다(녹화기는 `OnceLock` 클라이언트를 앱이 끝날 때까지 썼다).

use std::sync::LazyLock;

use tokio::sync::watch;

static GENERATION: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::channel(0).0);

/// 복구 신호를 보낸다 — 세대를 하나 올린다. 받는 쪽이 없어도 된다.
pub fn notify() {
    GENERATION.send_modify(|g| *g = g.wrapping_add(1));
}

/// 지금 세대 — 클라이언트를 만든 세대와 다르면 연결 풀을 새로 만든다.
pub fn generation() -> u64 {
    *GENERATION.borrow()
}

/// 세대가 바뀔 때 깨는 수신기. 만든 때의 세대는 이미 본 것으로 친다.
pub fn subscribe() -> watch::Receiver<u64> {
    GENERATION.subscribe()
}

/// `delay` 만큼 기다리되 그사이 복구 신호가 오면 바로 돌아온다. 복구로 깼으면 true.
pub async fn sleep_or_recovered(delay: std::time::Duration, rx: &mut watch::Receiver<u64>) -> bool {
    tokio::select! {
        () = tokio::time::sleep(delay) => false,
        changed = rx.changed() => changed.is_ok(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn notify_bumps_generation_and_wakes_sleepers() {
        let mut rx = subscribe();
        let before = generation();
        let sleeper =
            tokio::spawn(async move { sleep_or_recovered(Duration::from_secs(30), &mut rx).await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        notify();
        let woke = tokio::time::timeout(Duration::from_secs(5), sleeper)
            .await
            .expect("복구 신호에 깨지 않았다")
            .unwrap();
        assert!(woke);
        assert!(generation() != before);
    }
}
