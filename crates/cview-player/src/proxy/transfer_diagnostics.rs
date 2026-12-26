//! `Sources/CViewPlayer/ProxyTransferDiagnostics.swift` 포팅 — 전송 하나의 네이티브 타이밍.
//!
//! URL·쿠키·키·채널명은 남기지 않는다. "processed" 는 로컬 처리(hyper 에 넘김)를 뜻하며
//! 플레이어 전달을 뜻하지 않는다. URLSession 트랜잭션 메트릭(프로토콜·재사용 연결)은 reqwest 에
//! 해당 API 가 없어 비워 둔다.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// 전송 진단 레코드.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyTransferDiagnostic {
    pub id: Uuid,
    pub generation: u64,
    pub kind: String,
    pub status: u16,
    pub mime_corrected: bool,
    pub header_wait: f64,
    pub body_time: f64,
    pub first_forward_delay: f64,
    pub send_drain_time: f64,
    pub upstream_bytes: i64,
    pub enqueued_bytes: i64,
    pub processed_bytes: i64,
    pub peak_pending_bytes: i64,
    pub outcome: String,
    pub protocols: Vec<String>,
    pub reused_connections: i64,
    pub transactions: i64,
}

impl ProxyTransferDiagnostic {
    pub fn new(generation: u64, kind: &str) -> Self {
        Self {
            id: Uuid::new_v4(),
            generation,
            kind: kind.to_string(),
            status: 0,
            mime_corrected: false,
            header_wait: 0.0,
            body_time: 0.0,
            first_forward_delay: 0.0,
            send_drain_time: 0.0,
            upstream_bytes: 0,
            enqueued_bytes: 0,
            processed_bytes: 0,
            peak_pending_bytes: 0,
            outcome: "pending".into(),
            protocols: Vec::new(),
            reused_connections: 0,
            transactions: 0,
        }
    }
}

/// 완료 레코드를 받는 쪽.
pub type PublishFn = Arc<dyn Fn(ProxyTransferDiagnostic) + Send + Sync>;

struct TraceState {
    value: ProxyTransferDiagnostic,
    first_body: Option<f64>,
    last_body: Option<f64>,
    first_forward: Option<f64>,
    last_processed: Option<f64>,
    pending: i64,
    finished: bool,
}

/// 전송 하나의 추적기. 끝났고(`finish`) 대기 바이트가 0 일 때 레코드를 발행한다.
pub struct ProxyTransferTrace {
    state: Mutex<TraceState>,
    publish: PublishFn,
    start: Instant,
}

impl ProxyTransferTrace {
    pub fn new(generation: u64, kind: &str, publish: PublishFn) -> Self {
        Self {
            state: Mutex::new(TraceState {
                value: ProxyTransferDiagnostic::new(generation, kind),
                first_body: None,
                last_body: None,
                first_forward: None,
                last_processed: None,
                pending: 0,
                finished: false,
            }),
            publish,
            start: Instant::now(),
        }
    }

    fn now(&self) -> f64 {
        self.start.elapsed().as_secs_f64()
    }

    fn with<R>(&self, f: impl FnOnce(&mut TraceState) -> R) -> R {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut s)
    }

    pub fn response(&self, status: u16, kind: &str, mime_corrected: bool) {
        let now = self.now();
        self.with(|s| {
            s.value.status = status;
            // 같은 버퍼에 다시 쓴다(요청마다 문자열 할당을 하나 줄인다).
            s.value.kind.clear();
            s.value.kind.push_str(kind);
            s.value.mime_corrected = mime_corrected;
            s.value.header_wait = now.max(0.0);
        });
    }

    pub fn received(&self, count: usize) {
        let now = self.now();
        self.with(|s| {
            let first = *s.first_body.get_or_insert(now);
            s.last_body = Some(now);
            s.value.upstream_bytes += count as i64;
            s.value.body_time = (now - first).max(0.0);
        });
    }

    pub fn enqueued(&self, count: usize) {
        let now = self.now();
        self.with(|s| {
            if s.first_forward.is_none() {
                s.first_forward = Some(now);
                s.value.first_forward_delay = (now - s.first_body.unwrap_or(now)).max(0.0);
            }
            s.value.enqueued_bytes += count as i64;
            s.pending += count as i64;
            s.value.peak_pending_bytes = s.value.peak_pending_bytes.max(s.pending);
        });
    }

    pub fn processed(&self, count: usize, succeeded: bool) {
        let now = self.now();
        let result = self.with(|s| {
            s.pending = (s.pending - count as i64).max(0);
            s.last_processed = Some(now);
            if succeeded {
                s.value.processed_bytes += count as i64;
            } else {
                s.value.outcome = "downstreamError".into();
            }
            Self::completed(s)
        });
        if let Some(r) = result {
            (self.publish)(r);
        }
    }

    /// 넘겼지만 받는 쪽이 처리했는지 모르는 바이트를 대기에서 거둔다(처리량에는 넣지 않는다) — 본문 도중 클라이언트가
    /// 떠난 경우(39차 A-PLAY05). 예전엔 마지막 프레임이 대기로 남아 종료 레코드가 발행되지 않았다(중단 수만 올랐다).
    pub fn discard_pending(&self, count: usize) {
        self.with(|s| s.pending = (s.pending - count as i64).max(0));
    }

    pub fn finish(&self, outcome: &str) {
        let result = self.with(|s| {
            s.finished = true;
            if s.value.outcome != "downstreamError" {
                s.value.outcome.clear();
                s.value.outcome.push_str(outcome);
            }
            Self::completed(s)
        });
        if let Some(r) = result {
            (self.publish)(r);
        }
    }

    /// 아직 넘기지 못한 대기 바이트.
    pub fn pending(&self) -> i64 {
        self.with(|s| s.pending)
    }

    fn completed(s: &mut TraceState) -> Option<ProxyTransferDiagnostic> {
        if !s.finished || s.pending != 0 {
            return None;
        }
        if let (Some(received), Some(processed)) = (s.last_body, s.last_processed) {
            s.value.send_drain_time = (processed - received).max(0.0);
        }
        Some(s.value.clone())
    }
}

/// 최근 256 건 보관소 — 같은 id 는 갱신한다.
///
/// 고리(`VecDeque`)로 둔다 — 예전엔 `Vec` 이라 가득 찬 뒤(패인마다 요청 256번, LL-HLS 면 1~2분)에는 요청마다
/// `remove(0)` 으로 레코드 255개(약 46KB)를 앞으로 당겼고, 로그 표본 판정에 id 를 문자열로 만들었다(요청마다 할당).
#[derive(Default)]
pub struct TransferRecords {
    records: Mutex<VecDeque<ProxyTransferDiagnostic>>,
}

/// 보관소 요약 — 재생 정보 칸(1초마다)이 쓰는 개수·결과별 수. 레코드를 복제하지 않고 센다.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TransferRecordsSummary {
    pub len: usize,
    /// (결과, 수) — 넣은 순서대로 처음 본 결과부터.
    pub outcomes: Vec<(String, usize)>,
}

impl TransferRecords {
    pub const CAPACITY: usize = 256;

    /// 레코드를 넣는다. 로그로 남길 만하면 `true`.
    pub fn insert(&self, record: ProxyTransferDiagnostic) -> bool {
        let mut r = self.records.lock().unwrap_or_else(|e| e.into_inner());
        // 같은 id 의 갱신은 방금 넣은 레코드다 — 뒤에서부터 찾는다.
        if let Some(existing) = r.iter_mut().rev().find(|x| x.id == record.id) {
            *existing = record;
            return false;
        }
        if r.len() >= Self::CAPACITY {
            r.pop_front();
        }
        // 표본: id 를 16진 문자열로 썼을 때 끝 글자가 '0' — 마지막 바이트의 아래 4비트가 0 인 것과 같다.
        let log =
            record.outcome != "success" || r.len() < 3 || record.id.as_bytes()[15] & 0x0f == 0;
        r.push_back(record);
        log
    }

    pub fn snapshot(&self) -> Vec<ProxyTransferDiagnostic> {
        self.records
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .cloned()
            .collect()
    }

    /// 개수와 결과별 수 — `snapshot()` 으로 256건을 통째로 복제해 세던 것(레코드마다 문자열 2개·배열 1개)을 잠금 안에서 센다.
    pub fn summary(&self) -> TransferRecordsSummary {
        let r = self.records.lock().unwrap_or_else(|e| e.into_inner());
        let mut outcomes: Vec<(String, usize)> = Vec::new();
        for rec in r.iter() {
            match outcomes.iter_mut().find(|(o, _)| *o == rec.outcome) {
                Some((_, n)) => *n += 1,
                None => outcomes.push((rec.outcome.clone(), 1)),
            }
        }
        TransferRecordsSummary {
            len: r.len(),
            outcomes,
        }
    }

    pub fn clear(&self) {
        self.records
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}

#[cfg(test)]
mod tests {
    //! `StreamCorrectionProxyTests.terminalMetricsWaitForPendingSendsAndDoNotCountFailuresAsProcessed` 포팅.
    use super::*;

    #[test]
    fn terminal_metrics_wait_for_pending_sends() {
        let records = Arc::new(Mutex::new(Vec::new()));
        let r = records.clone();
        let trace =
            ProxyTransferTrace::new(5, "media", Arc::new(move |rec| r.lock().unwrap().push(rec)));
        trace.received(1_000);
        trace.enqueued(600);
        trace.enqueued(400);
        trace.finish("success");
        assert!(records.lock().unwrap().is_empty());
        trace.processed(600, true);
        assert!(records.lock().unwrap().is_empty());
        trace.processed(400, false);
        let last = records.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last.peak_pending_bytes, 1_000);
        assert_eq!(last.processed_bytes, 600);
        assert_eq!(last.outcome, "downstreamError");
        assert_eq!(last.generation, 5);
    }

    /// [39차 A-PLAY05] 본문 도중 떠난 클라이언트 — 마지막 프레임을 대기에서 거두면 `clientAbort` 레코드가 한 번 나가고,
    /// 그 프레임은 처리량에 넣지 않는다. 예전엔 대기가 남아 레코드가 나가지 않았다.
    #[test]
    fn pass39_client_abort_after_enqueue_publishes_once() {
        let records = Arc::new(Mutex::new(Vec::new()));
        let r = records.clone();
        let trace =
            ProxyTransferTrace::new(1, "media", Arc::new(move |rec| r.lock().unwrap().push(rec)));
        trace.received(65_536);
        trace.enqueued(65_536);
        // 고치기 전 경로 — finish 만 부르면 대기 65_536 이 남아 아무것도 나가지 않는다.
        trace.discard_pending(65_536);
        trace.finish("clientAbort");
        let recs = records.lock().unwrap();
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0].outcome, "clientAbort");
        assert_eq!(recs[0].enqueued_bytes, 65_536);
        assert_eq!(recs[0].processed_bytes, 0);
    }

    #[test]
    fn records_update_in_place() {
        let store = TransferRecords::default();
        let mut rec = ProxyTransferDiagnostic::new(1, "media");
        rec.outcome = "success".into();
        assert!(store.insert(rec.clone()));
        rec.transactions = 2;
        assert!(!store.insert(rec.clone()));
        assert_eq!(store.snapshot().len(), 1);
        assert_eq!(store.snapshot()[0].transactions, 2);
    }

    fn record(outcome: &str) -> ProxyTransferDiagnostic {
        let mut r = ProxyTransferDiagnostic::new(1, "media");
        r.outcome = outcome.into();
        r
    }

    /// 32차: 고리 보관소 — 가득 차면 가장 오래된 것부터 빠지고 순서는 넣은 순서 그대로(예전 `Vec` + `remove(0)` 과 같다).
    #[test]
    fn ring_keeps_the_latest_256_in_order() {
        let store = TransferRecords::default();
        let mut model: Vec<ProxyTransferDiagnostic> = Vec::new();
        for i in 0..600 {
            let mut r = record(if i % 7 == 0 { "retry" } else { "success" });
            r.transactions = i;
            store.insert(r.clone());
            if model.len() >= 256 {
                model.remove(0);
            }
            model.push(r);
            // 가끔 방금 것을 갱신한다(같은 id).
            if i % 5 == 0 {
                let mut again = model.last().unwrap().clone();
                again.processed_bytes = 99;
                assert!(!store.insert(again.clone()));
                *model.last_mut().unwrap() = again;
            }
        }
        assert_eq!(store.snapshot(), model);
    }

    /// 로그 표본 판정은 예전 문자열 비교(`simple().to_string().ends_with('0')`)와 같다.
    #[test]
    fn log_sampling_matches_the_string_rule() {
        for _ in 0..4000 {
            let id = Uuid::new_v4();
            assert_eq!(
                id.as_bytes()[15] & 0x0f == 0,
                id.simple().to_string().ends_with('0')
            );
        }
        let store = TransferRecords::default();
        for _ in 0..3 {
            assert!(store.insert(record("success")), "처음 세 건은 늘 남긴다");
        }
        assert!(store.insert(record("retry")), "실패는 늘 남긴다");
    }

    /// 요약은 기록을 모두 복제해 센 것과 같다.
    #[test]
    fn summary_counts_like_a_snapshot() {
        let store = TransferRecords::default();
        for i in 0..300 {
            let outcome = ["success", "retry", "clientAbort", "success", "httpError"][i % 5];
            store.insert(record(outcome));
        }
        let snap = store.snapshot();
        let s = store.summary();
        assert_eq!(s.len, snap.len());
        assert_eq!(s.len, 256);
        for (outcome, n) in &s.outcomes {
            assert_eq!(*n, snap.iter().filter(|r| &r.outcome == outcome).count());
        }
        assert_eq!(s.outcomes.iter().map(|(_, n)| n).sum::<usize>(), 256);
        store.clear();
        assert_eq!(store.summary(), TransferRecordsSummary::default());
    }
}
