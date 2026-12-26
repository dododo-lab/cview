//! `StreamCoordinator+Recovery.swift`(복구 supervisor) · `+Reconnection.swift`(네트워크 경로 복구 판정) 포팅.

use futures_util::future::BoxFuture;

use super::{StreamCoordinator, StreamPhase};
use crate::policy::manifest_refresh_policy;
use crate::policy::{RecoveryDecision, RecoverySignal};

/// signal → decision 매핑.
pub fn decide_recovery(signal: &RecoverySignal) -> RecoveryDecision {
    match signal {
        RecoverySignal::StreamEndedConfirmed => RecoveryDecision::MarkEnded,
        // hls.js 는 자체 ABR 로 variant 를 다시 고르므로 재연결 시 마스터를 재해석한다.
        RecoverySignal::EngineError { .. } => RecoveryDecision::Reconnect,
        RecoverySignal::PlaybackStall { .. } => RecoveryDecision::Reconnect,
        // 403/401 — 토큰 만료 가능성.
        RecoverySignal::UpstreamAuthFailure { .. } => RecoveryDecision::Reconnect,
        // 갱신 cycle 이 다음 시도를 예약하므로 4회까지는 무시, 5회째 재연결로 승격.
        RecoverySignal::ManifestRefreshFailure { count } => {
            if manifest_refresh_policy::should_escalate(*count) {
                RecoveryDecision::Reconnect
            } else {
                RecoveryDecision::Ignore {
                    reason: format!("manifest refresh retry-cycle ({count}/5)"),
                }
            }
        }
    }
}

fn reason_text(signal: &RecoverySignal) -> String {
    match signal {
        RecoverySignal::EngineError { engine, detail } => {
            format!("engine error ({engine:?}): {detail}")
        }
        RecoverySignal::PlaybackStall { source } => format!("playback stall ({source})"),
        RecoverySignal::ManifestRefreshFailure { count } => {
            format!("manifest refresh {count}회 연속 실패")
        }
        RecoverySignal::UpstreamAuthFailure { status } => {
            format!("upstream auth failure (HTTP {status})")
        }
        RecoverySignal::StreamEndedConfirmed => "stream ended confirmed".into(),
    }
}

/// 오프라인에서 복구됐을 때 재연결 루프가 할 일.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NetworkRecoveryAction {
    Ignore,
    SkipReconnectBackoff,
    RestartAfterExhaustion,
    ResetStallTracking,
}

/// 네트워크 경로 종류 (Swift `AVPlayerNetworkMonitor.InterfaceType`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum InterfaceType {
    WiredEthernet,
    Wifi,
    Cellular,
    Other,
    Offline,
}

/// 오프라인 → 온라인만 재연결을 앞당긴다. 인터페이스 전환·정상 재생 중 경로 변경은 대상이 아니다.
pub fn network_recovery_decision(
    previous: InterfaceType,
    current: InterfaceType,
    phase: &StreamPhase,
    user_paused: bool,
    has_stream_url: bool,
    suspend_intent: bool,
) -> NetworkRecoveryAction {
    if !has_stream_url || user_paused || suspend_intent {
        return NetworkRecoveryAction::Ignore;
    }
    if previous != InterfaceType::Offline || current == InterfaceType::Offline {
        return NetworkRecoveryAction::Ignore;
    }
    match phase {
        StreamPhase::Reconnecting => NetworkRecoveryAction::SkipReconnectBackoff,
        StreamPhase::Error(_) => NetworkRecoveryAction::RestartAfterExhaustion,
        StreamPhase::Playing | StreamPhase::Buffering => NetworkRecoveryAction::ResetStallTracking,
        _ => NetworkRecoveryAction::Ignore,
    }
}

impl StreamCoordinator {
    /// 외부 복구 신호를 평가해 결정을 실행한다. 호출 측은 cooldown·phase·종료 확인을 다루지 않는다.
    pub async fn handle_recovery_signal(&self, signal: RecoverySignal) -> RecoveryDecision {
        let decision = decide_recovery(&signal);
        self.apply_decision(&decision, &signal).await;
        decision
    }

    fn apply_decision<'a>(
        &'a self,
        decision: &'a RecoveryDecision,
        signal: &'a RecoverySignal,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            match decision {
                RecoveryDecision::Ignore { reason } => {
                    tracing::debug!("recovery: ignore ({reason}) signal={signal:?}");
                }
                RecoveryDecision::RefreshManifest => self.refresh_master_manifest().await,
                RecoveryDecision::Reconnect => self.trigger_reconnect(&reason_text(signal), false),
                RecoveryDecision::MarkEnded => self.handle_stream_ended(),
                RecoveryDecision::FailUserVisible(msg) => {
                    self.update_phase(StreamPhase::Error(msg.clone()))
                }
            }
        })
    }

    /// 앱의 경로 감시자가 부른다(Swift 는 `AVPlayerNetworkMonitor` 구독).
    ///
    /// 앞 경로를 모르면(이 재생을 오프라인 동안 시작했거나 `stop_stream` 이 기억을 지운 뒤) 온라인 신호를 오프라인에서의
    /// 복구로 본다 — 웹뷰의 `online` 은 오프라인에서 돌아올 때만 온다. 예전엔 첫 신호를 기록만 하고 버려, 끊긴 동안 연
    /// 채널·멀티라이브 패인은 네트워크가 돌아와도 재연결 백오프를 다 기다리거나(최대 15초) 소진된 오류 카드에 남았다.
    ///
    /// 오프라인에서 돌아오면 프록시의 상류 연결 풀도 버린다 — 끊기기 전 경로(옛 Wi-Fi·VPN 주소)에 묶인 keep-alive 연결을
    /// 다시 쓰면 요청이 응답 없이 읽기 시간 제한(15초)까지 매달렸다.
    pub fn handle_transport_path_change(&self, current: InterfaceType) {
        let (previous, phase, paused, has_url, engine, proxy_active) = {
            let mut s = self.st();
            let previous = s.last_network_interface.replace(current);
            (
                previous.unwrap_or(InterfaceType::Offline),
                s.phase.clone(),
                s.user_paused,
                s.stream_url.is_some(),
                s.engine.clone(),
                s.is_proxy_active,
            )
        };
        if previous == InterfaceType::Offline && current != InterfaceType::Offline && proxy_active {
            self.inner.proxy.reset_session();
        }
        let suspend = engine
            .as_ref()
            .is_some_and(|e| e.is_suspend_intent_active());
        let action = network_recovery_decision(previous, current, &phase, paused, has_url, suspend);
        let note_recovered = || {
            if let Some(h) = engine.as_ref().and_then(|e| e.hls()) {
                h.note_network_transport_recovered();
            }
        };
        match action {
            NetworkRecoveryAction::Ignore => {}
            NetworkRecoveryAction::SkipReconnectBackoff => {
                tracing::info!("StreamCoordinator: 네트워크 복구 — 재연결 백오프 생략");
                self.inner.reconnection.request_immediate_retry();
                note_recovered();
            }
            NetworkRecoveryAction::RestartAfterExhaustion => {
                tracing::info!("StreamCoordinator: 네트워크 복구 — 소진된 재연결 재시작");
                self.trigger_reconnect("network recovered", true);
            }
            NetworkRecoveryAction::ResetStallTracking => note_recovered(),
        }
    }

    /// 잠자기에서 깼다(앱이 시계 건너뜀으로 알아챈다) — OS 가 알린 회선 복귀·전환도 같은 처리를 한다.
    ///
    /// - 프록시 상류 연결 풀을 버린다 — 잠든 동안 서버·NAT 가 닫은 keep-alive 연결을 다시 쓰면 첫 요청들이 응답 없이
    ///   읽기 시간 제한(15초)까지 매달려, 깬 뒤 영상이 그만큼 더 멈춰 있었다. 진행 중인 요청은 제 연결을 그대로 쓴다.
    /// - 재연결 중이면 남은 백오프를 건너뛴다 — 단조 시계는 잠든 동안 멈춰, 잠들기 직전 시작한 대기(최대 15초)를
    ///   깬 뒤에 처음부터 다 기다렸다.
    ///
    /// 재생 중인 엔진 점검은 [`Self::recover_from_background`] 가 따로 한다. 정지·종료·일시정지 상태는 건드리지 않는다.
    pub fn handle_system_wake(&self) {
        let (phase, proxy_active, paused, has_url) = {
            let s = self.st();
            (
                s.phase.clone(),
                s.is_proxy_active,
                s.user_paused,
                s.stream_url.is_some(),
            )
        };
        if !has_url {
            return;
        }
        if proxy_active {
            self.inner.proxy.reset_session();
        }
        if phase == StreamPhase::Reconnecting && !paused {
            tracing::info!("StreamCoordinator: 잠자기·회선 복귀 — 재연결 백오프 생략");
            self.inner.reconnection.request_immediate_retry();
        }
    }

    pub(crate) fn unsubscribe_network_monitor(&self) {
        self.st().last_network_interface = None;
    }
}
