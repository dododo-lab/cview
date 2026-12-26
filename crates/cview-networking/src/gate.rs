//! `Sources/CViewNetworking/APIRequestGate.swift` 포팅 — JSON API 전송 속도·동시 수 제한.
//!
//! CDN 영상·WebSocket 은 이 대기열을 통과하지 않는다. 빈 큐에는 타이머가 없고, 슬롯이 차면
//! 완료 이벤트(허가 해제)로만 깨어난다. 허가는 RAII([`GatePermit`])로 해제된다.
//!
//! 줄은 둘이다([`RequestLane`]). 채널을 열면 이모티콘 팩 상세가 한꺼번에 줄을 서는데, 한 줄이던 때에는 그 직후 누른 채널의
//! 재생 요청도 그 뒤에 서서 팩 하나마다 0.1초(초당 10개)씩 늦어졌다. 이제 없어도 화면이 도는 요청은 뒷줄에 서고, 앞줄에
//! 기다리는 요청이 있으면 비켜 준다. 초당 시작 수·동시 수 한도는 두 줄을 합쳐 그대로다.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use cview_core::error::ApiError;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::Instant;

/// 요청이 서는 줄.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RequestLane {
    /// 사용자가 기다리는 요청(재생·채팅 접속·목록).
    #[default]
    Foreground,
    /// 늦어도 화면이 도는 꾸밈 요청(이모티콘 팩 상세·채팅 아바타).
    Background,
}

/// 뒷줄이 기다리는 동안 앞줄이 연달아 시작할 수 있는 수 — 넘으면 뒷줄 하나를 보내 굶지 않게 한다.
const FOREGROUND_STREAK_LIMIT: u32 = 4;

struct Waiter {
    id: u64,
    tx: oneshot::Sender<()>,
}

struct GateState {
    foreground: VecDeque<Waiter>,
    background: VecDeque<Waiter>,
    active: HashMap<u64, RequestLane>,
    /// 뒷줄이 기다리는 동안 앞줄이 연달아 시작한 수.
    foreground_streak: u32,
    rate: i64,
    limit: i64,
    next_start: Instant,
    timer: Option<JoinHandle<()>>,
    timer_generation: u64,
    policy_generation: u64,
    next_id: u64,
}

impl GateState {
    fn queued(&self) -> usize {
        self.foreground.len() + self.background.len()
    }

    /// 다음에 시작할 줄. 슬롯이 없거나 보낼 요청이 없으면 `None`.
    ///
    /// 뒷줄은 동시 수를 하나 남기고 쓴다(동시 수가 1이면 그대로 1) — 느린 꾸밈 요청이 슬롯을 다 쥐어 재생 요청이 그 응답을
    /// 기다리지 않게.
    fn next_lane(&self) -> Option<RequestLane> {
        let limit = self.limit.max(1) as usize;
        if self.active.len() >= limit {
            return None;
        }
        let background_active = self
            .active
            .values()
            .filter(|lane| **lane == RequestLane::Background)
            .count();
        let background_ready =
            !self.background.is_empty() && background_active < limit.saturating_sub(1).max(1);
        if self.foreground.is_empty() {
            return background_ready.then_some(RequestLane::Background);
        }
        if background_ready && self.foreground_streak >= FOREGROUND_STREAK_LIMIT {
            return Some(RequestLane::Background);
        }
        Some(RequestLane::Foreground)
    }

    fn pop(&mut self, lane: RequestLane) -> Option<Waiter> {
        match lane {
            RequestLane::Foreground => {
                self.foreground_streak = if self.background.is_empty() {
                    0
                } else {
                    self.foreground_streak + 1
                };
                self.foreground.pop_front()
            }
            RequestLane::Background => {
                self.foreground_streak = 0;
                self.background.pop_front()
            }
        }
    }

    /// 기다리던 요청을 줄에서 뺀다. 어느 줄에도 없으면 `false`.
    fn remove_waiter(&mut self, id: u64) -> bool {
        for queue in [&mut self.foreground, &mut self.background] {
            if let Some(index) = queue.iter().position(|w| w.id == id) {
                queue.remove(index);
                return true;
            }
        }
        false
    }
}

/// 게이트 상태 스냅샷(전송 수·취소·유휴 검증용).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GateSnapshot {
    pub active: usize,
    pub queued: usize,
    pub has_timer: bool,
    pub concurrent_limit: i64,
    pub starts_per_second: i64,
}

/// API 요청 게이트. 복제하면 같은 게이트를 공유한다.
#[derive(Clone)]
pub struct RequestGate {
    inner: Arc<Mutex<GateState>>,
}

impl Default for RequestGate {
    fn default() -> Self {
        Self::new()
    }
}

/// 획득한 전송 슬롯. drop 되면 슬롯을 돌려준다.
pub struct GatePermit {
    gate: RequestGate,
    id: u64,
}

impl Drop for GatePermit {
    fn drop(&mut self) {
        self.gate.release(self.id);
    }
}

impl RequestGate {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(GateState {
                foreground: VecDeque::new(),
                background: VecDeque::new(),
                active: HashMap::new(),
                foreground_streak: 0,
                rate: 10,
                limit: 4,
                next_start: Instant::now(),
                timer: None,
                timer_generation: 0,
                policy_generation: 0,
                next_id: 0,
            })),
        }
    }

    fn lock(&self) -> MutexGuard<'_, GateState> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 초당 시작 수(1–30)와 동시 수(1–12)를 바꾼다. `generation` 이 이전보다 작으면 무시한다.
    pub fn configure(&self, rate: i64, concurrent: i64, generation: Option<u64>) {
        let mut st = self.lock();
        if let Some(g) = generation {
            if g < st.policy_generation {
                return;
            }
            st.policy_generation = g;
        }
        st.rate = rate.clamp(1, 30);
        st.limit = concurrent.clamp(1, 12);
        if let Some(t) = st.timer.take() {
            t.abort();
        }
        st.timer_generation += 1;
        self.drain(&mut st);
    }

    /// 앞줄에서 슬롯을 기다린다([`Self::acquire_in`]).
    pub async fn acquire(&self) -> Result<GatePermit, ApiError> {
        self.acquire_in(RequestLane::Foreground).await
    }

    /// `lane` 에서 슬롯을 기다린다. 기다리는 동안 future 가 drop 되면 대기열에서 빠진다.
    pub async fn acquire_in(&self, lane: RequestLane) -> Result<GatePermit, ApiError> {
        let (tx, rx) = oneshot::channel();
        let id = {
            let mut st = self.lock();
            st.next_id += 1;
            let id = st.next_id;
            let waiter = Waiter { id, tx };
            match lane {
                RequestLane::Foreground => st.foreground.push_back(waiter),
                RequestLane::Background => st.background.push_back(waiter),
            }
            self.drain(&mut st);
            id
        };
        let mut guard = PendingGuard {
            gate: self.clone(),
            id,
            armed: true,
        };
        match rx.await {
            Ok(()) => {
                guard.armed = false;
                Ok(GatePermit {
                    gate: self.clone(),
                    id,
                })
            }
            Err(_) => Err(ApiError::Cancelled),
        }
    }

    fn release(&self, id: u64) {
        let mut st = self.lock();
        st.active.remove(&id);
        self.drain(&mut st);
    }

    /// 대기 중 취소. 이미 허가가 났는데 받지 못했으면 슬롯을 돌려준다.
    fn cancel(&self, id: u64) {
        let mut st = self.lock();
        if st.remove_waiter(id) {
            if st.queued() == 0 {
                if let Some(t) = st.timer.take() {
                    t.abort();
                }
                st.timer_generation += 1;
            }
        } else if st.active.remove(&id).is_some() {
            self.drain(&mut st);
        }
    }

    fn drain(&self, st: &mut GateState) {
        loop {
            if st.timer.is_some() {
                return;
            }
            let Some(lane) = st.next_lane() else {
                return;
            };
            let now = Instant::now();
            if now < st.next_start {
                let deadline = st.next_start;
                st.timer_generation += 1;
                let generation = st.timer_generation;
                let gate = self.clone();
                st.timer = Some(tokio::spawn(async move {
                    tokio::time::sleep_until(deadline).await;
                    gate.timer_fired(generation);
                }));
                return;
            }
            let Some(waiter) = st.pop(lane) else {
                return;
            };
            st.active.insert(waiter.id, lane);
            st.next_start = now + Duration::from_secs_f64(1.0 / st.rate as f64);
            if waiter.tx.send(()).is_err() {
                // 받는 쪽이 이미 떠났다 — 슬롯을 돌려준다.
                st.active.remove(&waiter.id);
            }
        }
    }

    /// 서버가 늦추라고 했다(429 Retry-After) — 기다리는 모든 요청의 다음 시작을 그때까지 미룬다. 예전엔 429 를 받은 요청만
    /// 쉬고 나머지는 계속 나가, 팔로잉 상세처럼 한꺼번에 도는 요청이 줄줄이 429 를 받아 서버의 요청을 무시했다.
    pub fn pause_for(&self, wait: Duration) {
        if wait.is_zero() {
            return;
        }
        let mut st = self.lock();
        let until = Instant::now() + wait;
        if until <= st.next_start {
            return;
        }
        st.next_start = until;
        if let Some(timer) = st.timer.take() {
            timer.abort();
        }
        st.timer_generation += 1;
        self.drain(&mut st);
    }

    fn timer_fired(&self, generation: u64) {
        let mut st = self.lock();
        if generation != st.timer_generation {
            return;
        }
        st.timer = None;
        self.drain(&mut st);
    }

    pub fn snapshot(&self) -> GateSnapshot {
        let st = self.lock();
        GateSnapshot {
            active: st.active.len(),
            queued: st.queued(),
            has_timer: st.timer.is_some(),
            concurrent_limit: st.limit,
            starts_per_second: st.rate,
        }
    }
}

struct PendingGuard {
    gate: RequestGate,
    id: u64,
    armed: bool,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        if self.armed {
            self.gate.cancel(self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    //! `APIRequestGateTests.swift` 포팅.
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn concurrency_limit_and_release() {
        let gate = RequestGate::new();
        gate.configure(30, 2, None);
        let a = gate.acquire().await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _b = gate.acquire().await.unwrap();
        let g2 = gate.clone();
        let third = tokio::spawn(async move { g2.acquire().await.map(|_| ()) });
        tokio::time::sleep(Duration::from_millis(100)).await;
        let snap = gate.snapshot();
        assert_eq!(snap.active, 2);
        assert_eq!(snap.queued, 1);
        assert!(!snap.has_timer, "슬롯이 차면 타이머 없이 해제를 기다린다");
        drop(a);
        third.await.unwrap().unwrap();
    }

    /// 429 로 멈추면(pause_for) 기다리던 요청도 그때까지 시작하지 않는다.
    #[tokio::test(start_paused = true)]
    async fn pause_holds_every_queued_request() {
        let gate = RequestGate::new();
        gate.configure(30, 4, None);
        drop(gate.acquire().await.unwrap());
        gate.pause_for(Duration::from_secs(10));
        let g2 = gate.clone();
        let waiting = tokio::spawn(async move { g2.acquire().await.map(|_| ()) });
        tokio::time::sleep(Duration::from_secs(9)).await;
        assert!(!waiting.is_finished(), "멈춘 동안 다른 요청이 시작했다");
        tokio::time::sleep(Duration::from_secs(2)).await;
        waiting.await.unwrap().unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn cancellation_removes_waiter() {
        let gate = RequestGate::new();
        gate.configure(30, 1, None);
        let _a = gate.acquire().await.unwrap();
        let g2 = gate.clone();
        let waiting = tokio::spawn(async move { g2.acquire().await.map(|_| ()) });
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(gate.snapshot().queued, 1);
        waiting.abort();
        let _ = waiting.await;
        assert_eq!(gate.snapshot().queued, 0);
        assert!(!gate.snapshot().has_timer);
    }

    #[tokio::test(start_paused = true)]
    async fn rate_spacing_and_clamps() {
        let gate = RequestGate::new();
        gate.configure(100, 100, None);
        assert_eq!(gate.snapshot().starts_per_second, 30);
        assert_eq!(gate.snapshot().concurrent_limit, 12);
        gate.configure(2, 4, Some(5));
        gate.configure(10, 4, Some(3));
        assert_eq!(
            gate.snapshot().starts_per_second,
            2,
            "이전 세대 설정은 무시"
        );
        let start = Instant::now();
        let _p1 = gate.acquire().await.unwrap();
        let _p2 = gate.acquire().await.unwrap();
        assert!(
            Instant::now() - start >= Duration::from_millis(500),
            "초당 2회 → 0.5초 간격"
        );
    }

    type StartLog = Arc<Mutex<Vec<(&'static str, Duration)>>>;

    /// 줄에 세운다 — 허가를 받으면 이름과 시각을 적고 `hold` 동안 쥔다.
    fn enqueue(
        gate: &RequestGate,
        lane: RequestLane,
        name: &'static str,
        hold: Duration,
        log: &StartLog,
    ) -> JoinHandle<()> {
        let (gate, log) = (gate.clone(), log.clone());
        let queued_at = Instant::now();
        tokio::spawn(async move {
            let _permit = gate.acquire_in(lane).await.unwrap();
            log.lock().unwrap().push((name, queued_at.elapsed()));
            tokio::time::sleep(hold).await;
        })
    }

    /// 뒷줄에 12개가 밀려 있어도 뒤에 온 앞줄 요청이 다음 차례에 나간다(한 줄이면 1.2초 뒤).
    #[tokio::test(start_paused = true)]
    async fn foreground_request_overtakes_queued_background_burst() {
        let gate = RequestGate::new();
        let log = StartLog::default();
        let hold = Duration::from_millis(20);
        let mut tasks: Vec<_> = (0..12)
            .map(|_| enqueue(&gate, RequestLane::Background, "bg", hold, &log))
            .collect();
        tokio::time::sleep(Duration::from_millis(1)).await;
        tasks.push(enqueue(&gate, RequestLane::Foreground, "play", hold, &log));
        for t in tasks {
            t.await.unwrap();
        }
        let log = log.lock().unwrap();
        assert_eq!(log.len(), 13, "뒷줄도 모두 나간다");
        let waited = log.iter().find(|(n, _)| *n == "play").unwrap().1;
        assert!(
            waited <= Duration::from_millis(110),
            "앞줄이 {waited:?} 기다렸다"
        );
    }

    /// 느린 뒷줄 요청은 슬롯 하나를 남긴다 — 앞줄이 그 응답을 기다리지 않는다. 동시 수가 1이면 뒷줄도 나간다.
    #[tokio::test(start_paused = true)]
    async fn background_requests_leave_one_slot_free() {
        let gate = RequestGate::new();
        gate.configure(30, 3, None);
        let mut held = Vec::new();
        for _ in 0..2 {
            held.push(gate.acquire_in(RequestLane::Background).await.unwrap());
        }
        let g2 = gate.clone();
        let third =
            tokio::spawn(async move { g2.acquire_in(RequestLane::Background).await.map(|_| ()) });
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!third.is_finished(), "뒷줄이 마지막 슬롯까지 썼다");
        let play = tokio::time::timeout(Duration::from_millis(100), gate.acquire()).await;
        assert!(play.is_ok(), "남겨 둔 슬롯을 앞줄이 쓰지 못했다");
        held.clear();
        third.await.unwrap().unwrap();

        let single = RequestGate::new();
        single.configure(30, 1, None);
        let permit = tokio::time::timeout(
            Duration::from_secs(1),
            single.acquire_in(RequestLane::Background),
        )
        .await;
        assert!(permit.is_ok(), "동시 수 1에서 뒷줄이 멈췄다");
    }

    /// 앞줄이 끊이지 않아도 뒷줄은 앞줄 네 개마다 하나씩 나간다.
    #[tokio::test(start_paused = true)]
    async fn background_lane_is_not_starved() {
        let gate = RequestGate::new();
        gate.configure(30, 1, None);
        let log = StartLog::default();
        let first = gate.acquire().await.unwrap();
        let hold = Duration::from_millis(10);
        let mut tasks = vec![enqueue(&gate, RequestLane::Background, "bg", hold, &log)];
        for _ in 0..10 {
            tasks.push(enqueue(&gate, RequestLane::Foreground, "fg", hold, &log));
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
        drop(first);
        for t in tasks {
            t.await.unwrap();
        }
        let log = log.lock().unwrap();
        let position = log.iter().position(|(n, _)| *n == "bg").unwrap();
        assert_eq!(position, FOREGROUND_STREAK_LIMIT as usize);
    }

    /// 뒷줄에서 기다리다 떠나도 자리가 남지 않는다.
    #[tokio::test(start_paused = true)]
    async fn cancelled_background_waiter_is_removed() {
        let gate = RequestGate::new();
        gate.configure(30, 1, None);
        let _held = gate.acquire().await.unwrap();
        let g2 = gate.clone();
        let waiting =
            tokio::spawn(async move { g2.acquire_in(RequestLane::Background).await.map(|_| ()) });
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(gate.snapshot().queued, 1);
        waiting.abort();
        let _ = waiting.await;
        assert_eq!(gate.snapshot().queued, 0);
        assert!(!gate.snapshot().has_timer);
    }
}
