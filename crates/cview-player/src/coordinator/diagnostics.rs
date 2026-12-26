//! 재생 진단 스냅샷 — 코디네이터·저지연 컨트롤러·로컬 프록시·재연결 핸들러가 이미 들고 있는 값을 한 장으로 모은다.
//!
//! 화면의 "재생 정보"(지연·배속·화질·프록시 요청/오류·응답 시간·재연결)가 한 번의 명령으로 읽는다. 새 측정은 하지 않고
//! 이미 있는 계측만 읽으므로 부르는 비용이 작다(잠금 몇 번, 최근 전송 기록 최대 수십 개 훑기).

use serde::Serialize;

use super::{StreamCoordinator, StreamPhase, StreamQualityInfo};

/// 저지연 제어 상태.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatencyControlDiagnostics {
    /// `idle`·`synced`·`catchingUp`·`slowingDown`·`seekRequired`.
    pub sync_state: &'static str,
    pub playback_rate: f64,
    /// 프리셋 목표(초).
    pub target_latency: f64,
    /// 재버퍼 백오프·구조적 하한을 반영한 실제 목표(초).
    pub effective_target_latency: f64,
    /// 재버퍼 백오프로 더한 몫(초).
    pub backoff_seconds: f64,
    /// 지금 허용하는 최대 배속(쿨다운·진동·예산 반영).
    pub effective_max_rate: f64,
    pub ewma_latency: f64,
    /// 최근 60초 재버퍼 횟수.
    pub recent_rebuffers: usize,
    pub oscillation_capped: bool,
    pub sync_running: bool,
}

/// 로컬 프록시 계측.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyDiagnostics {
    pub active: bool,
    pub total_requests: i64,
    pub error_count: i64,
    pub error_rate: f64,
    pub bytes_received: i64,
    pub bytes_served: i64,
    pub active_connections: i64,
    pub consecutive_403: i64,
    pub avg_response_ms: f64,
    pub max_response_ms: f64,
    pub avg_segment_fetch_ms: f64,
    pub avg_segment_ttfb_ms: f64,
    pub segment_samples: i64,
    /// 최근 전송 기록 수와 결과별 수(성공·재시도·클라이언트 이탈·상류 오류·HTTP 오류 등).
    pub recent_transfers: usize,
    pub recent_outcomes: Vec<OutcomeCount>,
    /// 이 재생 동안 조각 요청이 평소 주기보다 크게 끊긴 횟수 — hls.js 가 요청하지 않음 / 상류가 재생목록을 붙잡음.
    /// 끊김이 이 기기·페이지 탓인지 CDN 탓인지 가르는 단서.
    pub supply_gaps_client: i64,
    pub supply_gaps_upstream: i64,
    /// 첫 바이트 1.5초·전송 3초를 넘긴 조각 수.
    pub slow_segments: i64,
    /// 상류 연결 풀을 새로 만든 횟수(재연결·잠자기 복귀·네트워크 복구).
    pub connection_resets: usize,
    /// 상류(CDN)가 본문 도중 끊은 조각 수 — 영상이 잠깐 멈췄는데 첫 바이트·전송 시간은 멀쩡할 때의 단서.
    pub truncated_segments: i64,
    /// 응답 도중 hls.js 가 떠난 요청 수(화질 전환·탐색·멈춤으로 버린 조각). 많으면 받은 뒤 버리는 낭비가 크다.
    pub client_aborts: i64,
}

/// 전송 결과 하나의 수.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OutcomeCount {
    pub outcome: String,
    pub count: usize,
}

/// 재생 진단 한 장.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamDiagnostics {
    pub channel_id: String,
    pub phase: StreamPhase,
    pub uptime_seconds: f64,
    pub quality: Option<StreamQualityInfo>,
    pub user_paused: bool,
    pub time_shift_active: bool,
    pub reconnecting: bool,
    pub reconnect_attempt: u32,
    pub reconnect_max_attempts: u32,
    pub manifest_refresh_failures: i64,
    pub latency: Option<LatencyControlDiagnostics>,
    pub proxy: ProxyDiagnostics,
}

fn sync_state_name(state: crate::SyncState) -> &'static str {
    match state {
        crate::SyncState::Idle => "idle",
        crate::SyncState::Synced => "synced",
        crate::SyncState::CatchingUp => "catchingUp",
        crate::SyncState::SlowingDown => "slowingDown",
        crate::SyncState::SeekRequired => "seekRequired",
    }
}

/// 결과별 수 — 많은 순, 같으면 이름 순.
fn sort_outcomes(mut counts: Vec<OutcomeCount>) -> Vec<OutcomeCount> {
    counts.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| a.outcome.cmp(&b.outcome))
    });
    counts
}

/// 보관소 요약의 (결과, 수) 를 진단 모양으로.
fn outcome_counts(pairs: Vec<(String, usize)>) -> Vec<OutcomeCount> {
    sort_outcomes(
        pairs
            .into_iter()
            .map(|(outcome, count)| OutcomeCount { outcome, count })
            .collect(),
    )
}

/// 결과 이름들을 센다 — 예전 진단 경로(레코드 전체 복제 뒤 세기)와 같은 결과인지 보는 기준.
#[cfg(test)]
fn count_outcomes<'a>(outcomes: impl Iterator<Item = &'a str>) -> Vec<OutcomeCount> {
    let mut counts: Vec<OutcomeCount> = Vec::new();
    for outcome in outcomes {
        match counts.iter_mut().find(|c| c.outcome == outcome) {
            Some(c) => c.count += 1,
            None => counts.push(OutcomeCount {
                outcome: outcome.to_string(),
                count: 1,
            }),
        }
    }
    sort_outcomes(counts)
}

impl StreamCoordinator {
    /// 재생 진단 스냅샷.
    pub fn diagnostics(&self) -> StreamDiagnostics {
        let (phase, quality, uptime, user_paused, time_shift, refresh_failures, proxy_active) = {
            let s = self.st();
            (
                s.phase.clone(),
                s.current_quality.clone(),
                s.start_time.map_or(0.0, |t| t.elapsed().as_secs_f64()),
                s.user_paused,
                s.time_shift_active,
                s.manifest_refresh_fail_count,
                s.is_proxy_active,
            )
        };
        let latency = self.inner.low_latency.as_ref().map(|c| {
            let snapshot = c.snapshot(0.0);
            LatencyControlDiagnostics {
                sync_state: sync_state_name(snapshot.sync_state),
                playback_rate: snapshot.playback_rate,
                target_latency: snapshot.target_latency,
                effective_target_latency: c.effective_target_latency(),
                backoff_seconds: c.latency_backoff_seconds(),
                effective_max_rate: c.effective_max_rate(),
                ewma_latency: snapshot.ewma_latency,
                recent_rebuffers: snapshot.oscillation_count,
                oscillation_capped: snapshot.is_oscillation_capped,
                sync_running: c.has_sync_task(),
            }
        });
        let stats = self.inner.proxy.network_stats();
        let supply = self.inner.proxy.inner.telemetry.supply_totals();
        // 재생 정보 칸은 1초마다 묻는다 — 레코드 256건을 복제하지 않고 개수·결과별 수만 센다(32차).
        let transfers = self.inner.proxy.transfer_summary();
        let reconnection = &self.inner.reconnection;
        StreamDiagnostics {
            channel_id: self.inner.config.channel_id.clone(),
            phase,
            uptime_seconds: uptime,
            quality,
            user_paused,
            time_shift_active: time_shift,
            reconnecting: reconnection.is_reconnecting(),
            reconnect_attempt: reconnection.current_attempt(),
            reconnect_max_attempts: reconnection.config().max_retries,
            manifest_refresh_failures: refresh_failures,
            latency,
            proxy: ProxyDiagnostics {
                active: proxy_active,
                total_requests: stats.total_requests,
                error_count: stats.error_count,
                error_rate: stats.error_rate(),
                bytes_received: stats.total_bytes_received,
                bytes_served: stats.total_bytes_served,
                active_connections: stats.active_connections,
                consecutive_403: stats.consecutive_403_count,
                avg_response_ms: stats.avg_response_time * 1000.0,
                max_response_ms: stats.max_response_time * 1000.0,
                avg_segment_fetch_ms: stats.avg_segment_fetch_duration * 1000.0,
                avg_segment_ttfb_ms: stats.avg_segment_ttfb * 1000.0,
                segment_samples: stats.segment_sample_count,
                recent_transfers: transfers.len,
                recent_outcomes: outcome_counts(transfers.outcomes),
                supply_gaps_client: supply.gaps_client,
                supply_gaps_upstream: supply.gaps_upstream,
                slow_segments: supply.slow_segments,
                connection_resets: self.inner.proxy.upstream_session_resets(),
                truncated_segments: supply.truncated_bodies,
                client_aborts: supply.client_aborts,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outcomes_are_counted_most_first() {
        let got = count_outcomes(
            [
                "success",
                "retry",
                "success",
                "clientAbort",
                "success",
                "retry",
            ]
            .into_iter(),
        );
        let pairs: Vec<(&str, usize)> = got.iter().map(|c| (c.outcome.as_str(), c.count)).collect();
        assert_eq!(
            pairs,
            vec![("success", 3), ("retry", 2), ("clientAbort", 1)]
        );
        assert!(count_outcomes(std::iter::empty()).is_empty());
    }

    /// 32차: 진단의 결과별 수(보관소 요약)는 예전 경로(레코드 복제 뒤 세기)와 같다 — 순서까지.
    #[test]
    fn summary_outcomes_match_counting_a_snapshot() {
        use crate::proxy::transfer_diagnostics::{ProxyTransferDiagnostic, TransferRecords};
        let store = TransferRecords::default();
        for i in 0..290 {
            let mut r = ProxyTransferDiagnostic::new(1, "media");
            r.outcome = [
                "success",
                "retry",
                "clientAbort",
                "upstreamError",
                "success",
                "retry",
            ][i % 6]
                .into();
            store.insert(r);
        }
        let snap = store.snapshot();
        let old = count_outcomes(snap.iter().map(|t| t.outcome.as_str()));
        assert_eq!(outcome_counts(store.summary().outcomes), old);
    }

    #[test]
    fn idle_coordinator_reports_a_quiet_snapshot() {
        let c = StreamCoordinator::new(
            super::super::Configuration::new("abcdef123"),
            crate::policy::PlaybackKeyAccess::anonymous(),
        );
        let d = c.diagnostics();
        assert_eq!(d.channel_id, "abcdef123");
        assert_eq!(d.phase, StreamPhase::Idle);
        assert!(!d.reconnecting);
        assert_eq!(d.reconnect_attempt, 0);
        assert_eq!(d.reconnect_max_attempts, 10);
        let latency = d.latency.clone().expect("저지연 기본 켜짐");
        assert_eq!(latency.sync_state, "idle");
        assert_eq!(latency.playback_rate, 1.0);
        assert!(!latency.sync_running);
        assert_eq!(d.proxy.total_requests, 0);
        assert!(d.proxy.recent_outcomes.is_empty());
        let json = serde_json::to_value(&d).unwrap();
        assert_eq!(json["phase"]["phase"], "idle");
        assert!(json["proxy"]["avgSegmentTtfbMs"].is_number());
        assert_eq!(json["latency"]["syncState"], "idle");
        assert_eq!(json["proxy"]["supplyGapsClient"], 0);
        assert_eq!(json["proxy"]["connectionResets"], 0);
        assert_eq!(json["proxy"]["truncatedSegments"], 0);
        assert_eq!(json["proxy"]["clientAborts"], 0);
    }
}
