//! 페이지 상태 사본([`EngineSnapshot`]) — JS → 네이티브 메시지를 반영하고 코디네이터에 넘길 신호([`EngineSignal`])를 돌려준다.

use cview_player::hlsjs::JsMessage;
use cview_player::hlsjs::network_metrics::StreamTransferSample;

/// JS 메시지가 코디네이터에 주는 신호.
#[derive(Debug, Clone, PartialEq)]
pub enum EngineSignal {
    /// 첫 프레임 표시 또는 재버퍼 종료 — `report_engine_playing`.
    Playing,
    /// 재버퍼 시작.
    Buffering,
    /// 복구 불가 오류.
    Fatal(String),
    /// 라이브 끝에 멈췄다 — 방송 종료인지 확인해 달라.
    StreamEndSuspected,
}

/// JS 가 보고한 엔진 상태.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct EngineSnapshot {
    pub page_ready: bool,
    pub playing: bool,
    pub stalled: bool,
    pub current_time: f64,
    pub duration: f64,
    pub rate: f32,
    pub latency: f64,
    pub buffer_health: f64,
    pub seekable: Option<(f64, f64)>,
    pub error: Option<String>,
    /// 마지막 metrics 시점에 페이지가 가려져 있었는가.
    pub hidden: bool,
    /// 마지막 metrics 시점에 영상이 일시정지돼 있었는가(사용자 정지·PiP 단추 — 정지 중에는 회선을 거의 쓰지 않는다).
    pub paused: bool,
    /// 가려졌어도 정밀 타이머로 재생 중이었는가 — 그러면 지연 표본을 보이는 창과 같이 쓴다.
    pub precise_timers: bool,
    /// 실측 프래그먼트 길이(초). 0 이면 미측정.
    pub segment_duration: f64,
    /// 실측 LL 파트 길이(초). LL 로 파트를 받지 않으면 0.
    pub part_duration: f64,
    /// 이번 재생에서 metrics 를 받았는가.
    pub has_metrics: bool,
    /// 재생 위치 앞 버퍼(초).
    pub buffer_ahead_seconds: f64,
    /// 현재 재생 레벨 비트레이트(bps).
    pub bitrate: f64,
    /// 마지막 metrics 의 body 전송 표본(시각은 UNIX 초).
    pub transfers: Vec<StreamTransferSample>,
    /// 마지막 `play`(loadSource) 뒤 `PlayStarted` 를 한 번이라도 받았는가 — `playing` 과 달리 오류·정지에도
    /// 남는 이력이다(`play` 가 스냅샷을 초기화할 때만 거짓으로 돌아간다). 디버그 로그의 cold 판정용(PR #223 리뷰).
    pub started_since_load: bool,
}

impl EngineSnapshot {
    /// JS 메시지를 반영한다. 코디네이터에 알릴 것이 있으면 신호를 돌려준다.
    pub fn apply(&mut self, message: &JsMessage) -> Option<EngineSignal> {
        match message {
            JsMessage::Ready { .. } => {
                self.page_ready = true;
                None
            }
            JsMessage::PlayStarted { .. } => {
                self.playing = true;
                self.started_since_load = true;
                self.stalled = false;
                self.error = None;
                Some(EngineSignal::Playing)
            }
            JsMessage::PlaybackState { stalled } => {
                self.stalled = *stalled;
                if *stalled {
                    Some(EngineSignal::Buffering)
                } else if self.playing {
                    Some(EngineSignal::Playing)
                } else {
                    None
                }
            }
            JsMessage::Metrics(s) => {
                self.current_time = s.current_time;
                self.duration = s.media_duration;
                self.rate = s.playback_rate;
                self.latency = s.latency;
                self.buffer_health = s.buffer_health;
                self.seekable = (s.seekable_end > s.seekable_start)
                    .then_some((s.seekable_start, s.seekable_end));
                self.hidden = s.hidden;
                self.paused = s.paused;
                self.precise_timers = s.precise_timers;
                self.segment_duration = s.frag_duration_seconds;
                self.part_duration = s.part_duration_seconds;
                self.buffer_ahead_seconds = s.buffer_ahead_seconds;
                self.bitrate = s.bitrate;
                self.transfers = s.network_metrics.transfers.clone();
                self.has_metrics = true;
                None
            }
            JsMessage::FatalError {
                error_type,
                details,
            } => {
                let text = if details.is_empty() {
                    error_type.clone()
                } else {
                    format!("{error_type}: {details}")
                };
                self.playing = false;
                self.error = Some(text.clone());
                Some(EngineSignal::Fatal(text))
            }
            JsMessage::StreamEndSuspected { .. } => Some(EngineSignal::StreamEndSuspected),
            _ => None,
        }
    }
}
