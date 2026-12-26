//! WebView hls.js 플레이어를 감싼 엔진 — `Sources/CViewPlayer/HLSJSPlayerEngine.swift` 의 최소 대응.
//!
//! 명령(네이티브 → JS)은 [`JsCommand::call`] — 페이지 함수 이름과 JSON 인자 — 을 명령 싱크로 보낸다. Tauri 앱에서
//! 싱크는 `player://command` 이벤트를 메인 창으로 보내고, 프런트엔드가 플레이어 iframe 에서 허용 목록의 그 함수를
//! 부른다(Swift `evaluateJavaScript` 대응, 스크립트 eval 없음). 반대 방향(JS → 네이티브)은 `player_message` 명령으로
//! 들어와 [`EngineSnapshot::apply`] 가 상태를 갱신하고 코디네이터에 넘길 신호를 돌려준다.
//!
//! 저지연 PID 제어면([`HlsEngineControl`](cview_player::coordinator::HlsEngineControl))과 뷰모델 설정면
//! ([`LivePlayerEngine`](cview_app_core::viewmodels::player::engine::LivePlayerEngine))도 같은 명령으로
//! 구현한다. 저지연 명령은 세대 토큰이 현재 세션과 다르면 버린다(늦게 착지한 rate/seek 차단).
//! 이퀄라이저·비디오 보정·녹화는 페이지 쪽 명령이 없어 기본 no-op 이다.
//!
//! 하위 모듈: `snapshot`(JS 메시지 → 상태·신호), `playback`(재생 프로토콜·소스 싣기), `control`(저지연 제어면),
//! `settings`(뷰모델 설정면). 바깥 경로(`crate::engine::…`)는 아래 `pub use` 로 그대로 둔다.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use cview_player::hlsjs::{
    HlsJsMatchWebV2Config, HlsJsStreamingProfile, JsCall, JsCommand, JsMessage,
};

mod control;
mod playback;
mod settings;
mod snapshot;
#[cfg(test)]
mod tests;

pub use snapshot::{EngineSignal, EngineSnapshot};

/// 잠금 — 다른 스레드가 쥔 채 패닉했어도(독) 값을 그대로 쓴다. 이 엔진의 잠금은 모두 이 규칙이다.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 페이지 함수 호출 한 건을 플레이어 페이지로 보내는 싱크.
pub type CommandSink = Arc<dyn Fn(JsCall) + Send + Sync>;

/// 뷰모델이 정한 재생 설정 — 다음 `loadSource` 에 싣거나 즉시 명령으로 보낸다.
#[derive(Debug, Clone)]
struct EngineConfig {
    profile: HlsJsStreamingProfile,
    prefer_source_quality: bool,
    force_highest_quality: bool,
    /// HEVC(H.265) 변형 허용 — 페이지 기본값(켬)과 같으면 따로 보내지 않는다.
    hevc_enabled: bool,
    match_web_v2: Option<HlsJsMatchWebV2Config>,
    live_latency_correction: bool,
    sharp_pixel: bool,
}

/// 화질 상한의 세 소유자 — 사용자 설정 천장, 멀티라이브 매니저 상한, 정책 상한(커넥터 없는 Windows 의
/// P2P 전용 트랙 제외). 페이지에는 합친 값을 보낸다.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct QualityCaps {
    user_height: i64,
    managed_height: i64,
    managed_bitrate_kbps: i64,
    policy_height: i64,
}

impl QualityCaps {
    /// 0 은 상한 없음 — 여럿 있으면 가장 낮은 쪽.
    fn effective_height(&self) -> i64 {
        [self.user_height, self.managed_height, self.policy_height]
            .into_iter()
            .filter(|h| *h > 0)
            .min()
            .unwrap_or(0)
    }
}

/// WebView hls.js 엔진.
pub struct WebViewHlsEngine {
    sink: CommandSink,
    config: Mutex<EngineConfig>,
    snapshot: Mutex<EngineSnapshot>,
    volume: Mutex<f32>,
    /// 저지연 제어 세대 토큰.
    latency_generation: AtomicU64,
    /// 로딩 정지 의도. 페이지의 `loadSource` 가 정지를 풀므로 `play` 가 다시 건다(Swift `pendingSuspended`).
    suspend_intent: AtomicBool,
    quality_caps: Mutex<QualityCaps>,
    /// 마지막 `play`(페이지 `loadSource` = 새 Hls·MSE) 시각 — 디버그 로그용(44차 R1).
    loaded_at: Mutex<Option<std::time::Instant>>,
}

impl std::fmt::Debug for WebViewHlsEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebViewHlsEngine")
            .field("config", &*self.cfg())
            .finish_non_exhaustive()
    }
}

impl WebViewHlsEngine {
    pub fn new(
        sink: CommandSink,
        profile: HlsJsStreamingProfile,
        prefer_source_quality: bool,
    ) -> Self {
        Self {
            sink,
            config: Mutex::new(EngineConfig {
                profile,
                prefer_source_quality,
                force_highest_quality: false,
                hevc_enabled: true,
                match_web_v2: None,
                live_latency_correction: true,
                sharp_pixel: false,
            }),
            snapshot: Mutex::new(EngineSnapshot {
                rate: 1.0,
                buffer_health: 1.0,
                ..Default::default()
            }),
            volume: Mutex::new(1.0),
            latency_generation: AtomicU64::new(0),
            suspend_intent: AtomicBool::new(false),
            quality_caps: Mutex::new(QualityCaps::default()),
            loaded_at: Mutex::new(None),
        }
    }

    fn snap(&self) -> MutexGuard<'_, EngineSnapshot> {
        lock(&self.snapshot)
    }

    fn cfg(&self) -> MutexGuard<'_, EngineConfig> {
        lock(&self.config)
    }

    /// 현재 hls.js 프로필.
    pub fn streaming_profile(&self) -> HlsJsStreamingProfile {
        self.cfg().profile
    }

    fn generation(&self) -> u64 {
        self.latency_generation.load(Ordering::SeqCst)
    }

    fn bump_generation(&self) -> u64 {
        self.latency_generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn match_web_v2_object(
        &self,
        config: Option<HlsJsMatchWebV2Config>,
    ) -> Option<serde_json::Value> {
        config.map(|c| c.js_object(self.generation()))
    }

    /// 다음 `play` 에 실을 볼륨만 기억한다(명령은 보내지 않는다).
    pub fn set_volume_silently(&self, volume: f32) {
        *lock(&self.volume) = volume.clamp(0.0, 1.0);
    }

    /// fragment 로딩을 멈추고 의도를 기억한다 — 다음 `play` 뒤에도 유지된다.
    pub fn suspend_loading(&self) {
        self.suspend_intent.store(true, Ordering::SeqCst);
        self.send(JsCommand::SuspendLoading);
    }

    pub fn resume_loading(&self) {
        self.suspend_intent.store(false, Ordering::SeqCst);
        self.send(JsCommand::ResumeLoading);
    }

    /// 명령 없이 정지 의도만 지운다(풀 반납 등 `stop` 직후).
    pub fn clear_suspend_intent(&self) {
        self.suspend_intent.store(false, Ordering::SeqCst);
    }

    /// 멀티라이브 매니저 상한(0 = 없음). 사용자 천장과 합쳐 보낸다.
    pub fn set_managed_quality_caps(&self, max_height: i64, max_bitrate_kbps: i64) {
        self.update_quality_caps(|c| {
            c.managed_height = max_height.max(0);
            c.managed_bitrate_kbps = max_bitrate_kbps.max(0);
        });
    }

    /// 정책 상한(0 = 없음) — 다음 `play` 전에 건다. 사용자 화질 선택·최고 화질 고정보다 우선한다.
    pub fn set_policy_quality_ceiling_height(&self, height: i64) {
        self.update_quality_caps(|c| c.policy_height = height.max(0));
    }

    /// 지금 걸린 정책 상한(0 = 없음).
    pub fn policy_quality_ceiling_height(&self) -> i64 {
        lock(&self.quality_caps).policy_height
    }

    fn update_quality_caps(&self, change: impl FnOnce(&mut QualityCaps)) {
        let caps = {
            let mut c = lock(&self.quality_caps);
            change(&mut c);
            *c
        };
        self.send(JsCommand::SetAdaptiveCaps {
            max_resolution: caps.effective_height(),
            max_bitrate: caps.managed_bitrate_kbps,
        });
    }

    /// 명령 한 건을 보낸다.
    pub fn send(&self, command: JsCommand) {
        (self.sink)(command.call());
        // 디버그 로그가 켜진 세션은 소스를 실을 때 지연 표본(초마다 `player.latency`)도 켠다 — 꺼져 있으면 비용이 없다.
        if matches!(command, JsCommand::LoadSource { .. }) && crate::perf_log::enabled() {
            (self.sink)(JsCommand::SetLatencyTrace(true).call());
        }
    }

    /// JS → 네이티브 메시지 반영.
    pub fn handle_message(&self, message: &JsMessage) -> Option<EngineSignal> {
        self.snap().apply(message)
    }

    pub fn snapshot(&self) -> EngineSnapshot {
        self.snap().clone()
    }

    /// (첫 재생 전인가, 마지막 `play` 뒤 지난 초) — 디버그 로그(`multilive.stage`)가 쓴다(44차 R1).
    ///
    /// 첫 재생 전(`cold`)은 `loadSource` 뒤 `playStarted` 가 아직 없다는 뜻이다. 멀티라이브에서는 대개 쉬는 패인이
    /// 주기 재생 주소 재취득(50~55분)으로 새 Hls·MSE 를 받고 매니페스트만 읽은 채 다시 쉰 상태다 — 고르면 재개는
    /// 같은 `resumeLoading` 이지만 SourceBuffer 부터 만든다(`codecDiagnostics bufferCreated`).
    pub fn load_state_for_log(&self) -> (bool, Option<f64>) {
        // `playing` 은 오류·정지에도 거짓이 되므로 따로 둔 이력으로 본다 — 재생했다가 멈춘 엔진을 첫 재생 전으로 세지 않게.
        let cold = !self.snap().started_since_load;
        let age = lock(&self.loaded_at).map(|t| t.elapsed().as_secs_f64());
        (cold, age)
    }

    /// 스냅샷 일부만 읽는다 — 값 하나를 위해 전송 표본(최대 128건)까지 통째로 복제하지 않게.
    pub fn read_snapshot<T>(&self, f: impl FnOnce(&EngineSnapshot) -> T) -> T {
        f(&self.snap())
    }
}
