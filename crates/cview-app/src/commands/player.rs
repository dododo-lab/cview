//! 라이브 재생 명령 — 라이브 상세 → playback JSON → app-core `PlayerViewModel` → WebView hls.js.
//!
//! 재생 상태기계는 `cview_app_core::viewmodels::player::PlayerViewModel` 이 맡는다. 뷰모델은
//! `StreamCoordinator` 를 만들어(저지연 PID 제어 포함) 로컬 프록시 URL 을 엔진
//! ([`crate::engine::WebViewHlsEngine`])에 넘기고, 엔진의 `play` 가 `loadSource(...)` 스크립트를
//! `player://command` 로 보낸다. 페이지의 `postToSwift` 메시지는 `player_message` 로 돌아와
//! 뷰모델의 엔진 콜백(첫 프레임·재버퍼·오류)으로 들어간다. 코디네이터 이벤트는 뷰모델 콜백 탭이
//! `player://event` 로 내보낸다(`state.rs`).

use std::sync::Arc;

use cview_app_core::viewmodels::player::{PlayerViewModel, StartStreamRequest};
use cview_core::models::live::LiveStatus;
use cview_core::models::player::{PlayerError, PlayerPhase};
use cview_player::coordinator::{InterfaceType, StreamPhase};
use cview_player::hlsjs::JsMessage;
use cview_player::policy::{PlaybackCookie, PlaybackKeyAccess};
use serde_json::Value;
use tauri::State;

use super::{CmdResult, CommandError};
use crate::dto::{LiveDetailDto, PlaybackStartedDto, PlayerEventDto};
use crate::engine::EngineSignal;
use crate::playback;
use crate::state::AppServices;

pub use crate::state::PLAYER_PROFILE;

/// 라이브 재생 시작.
#[tauri::command]
pub async fn player_start(
    window: tauri::Window,
    services: State<'_, AppServices>,
    channel_id: String,
) -> CmdResult<PlaybackStartedDto> {
    start_player(&services, window.label(), channel_id).await
}

async fn start_player(
    services: &AppServices,
    window_label: &str,
    channel_id: String,
) -> CmdResult<PlaybackStartedDto> {
    let generation = services.begin_player_start(window_label);
    if !services.stop_player_for_request(generation).await {
        return Err(CommandError("재생 요청이 취소되었습니다".into()));
    }

    let info = services.api.live_detail(&channel_id, true).await?;
    if !services.is_current_player_request(generation) {
        return Err(CommandError("재생 요청이 취소되었습니다".into()));
    }
    if info.status != LiveStatus::Open {
        return Err(CommandError("현재 방송 중이 아닙니다".into()));
    }
    let plan = playback::resolve(&info)?;
    let player_settings = services.settings.player();

    let cookies = services.cookies.clone();
    let access = PlaybackKeyAccess::new(
        plan.requires_authenticated_key,
        Arc::new(move || {
            cookies
                .auth_cookies()
                .into_iter()
                .map(|c| PlaybackCookie {
                    name: c.name,
                    value: c.value,
                    domain: c.domain,
                    path: c.path,
                    expires: c.expires,
                })
                .collect()
        }),
    );

    let mut request = StartStreamRequest::new(channel_id.clone(), plan.stream_url.clone());
    request.channel_name = info
        .channel
        .as_ref()
        .map(|c| c.channel_name.clone())
        .unwrap_or_default();
    request.live_title = info.live_title.clone();
    request.thumbnail_url = info.resolved_live_image_url().cloned();
    request.player_settings = Some(player_settings);
    request.playback_key_access = access;

    let connector_limited_height =
        crate::live_connector::policy_height(plan.p2p_general_max_height);
    let mut channel = services.player_channel.lock().await;
    if !services.is_current_player_request(generation) {
        return Err(CommandError("재생 요청이 취소되었습니다".into()));
    }
    // 최신 요청이 재생을 확정한 창만 명령을 받는다(보조 플레이어 창 포함).
    crate::windows::set_player_target(window_label);
    services
        .engine
        .set_policy_quality_ceiling_height(connector_limited_height);

    // 재생 시작 전에 등록해 둔다 — 첫 `watchActivity` 가 시작 명령보다 먼저 올 수 있다.
    services.watch_events.begin(
        crate::state::VIEWER_WATCH_SOURCE,
        &channel_id,
        Some(info.live_id),
    );
    services.player.start_stream(request).await;
    if !services.is_current_player_request(generation) {
        services.watch_events.end(crate::state::VIEWER_WATCH_SOURCE);
        services.player.stop_stream().await;
        return Err(CommandError("재생 요청이 취소되었습니다".into()));
    }
    let phase = services.player.read().stream_phase.clone();
    if let StreamPhase::Error(message) = phase {
        services.watch_events.end(crate::state::VIEWER_WATCH_SOURCE);
        services.player.stop_stream().await;
        return Err(CommandError(format!(
            "재생을 시작하지 못했습니다: {message}"
        )));
    }
    *channel = Some(channel_id.clone());

    services.begin_watch_record(&info);
    *services
        .playing_stream
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some((
        plan.stream_url.clone(),
        info.channel
            .as_ref()
            .map(|c| c.channel_name.clone())
            .unwrap_or_else(|| channel_id.clone()),
        // 오디오 전용 방송은 그 재생목록의 암호화 여부로 본다(재생 계획이 이미 골라 둔 값).
        plan.requires_authenticated_key,
    ));
    drop(channel);

    Ok(PlaybackStartedDto {
        live: LiveDetailDto::from_live_info(&info, &channel_id),
        audio_only: plan.is_audio_only,
        requires_authenticated_proxy: plan.requires_authenticated_key,
        connector_limited_height,
    })
}

#[tauri::command]
pub async fn player_stop(window: tauri::Window, services: State<'_, AppServices>) -> CmdResult<()> {
    stop_player_from(&services, window.label()).await;
    Ok(())
}

/// 재생 정지는 마지막으로 재생을 시작한(준비 중 포함) 창이 보낼 때만 한다. 재생 엔진은 하나라 새 플레이어 창이 재생을
/// 가져가면 앞 창의 시청 화면은 멈춘 채 남는데, 예전엔 그 창을 ⌘W 로 닫으면 보낸 정지가 새 창의 재생(과 채팅)까지 멈췄다.
async fn stop_player_from(services: &AppServices, caller: &str) {
    if let Some(generation) = services.begin_player_stop_from(caller) {
        services.stop_player_for_request(generation).await;
    }
}

/// 플레이어 페이지 메시지는 지금 재생을 가진 창의 것만 엔진에 적용한다(40차 T-P01) — 재생 엔진은 하나라, 다른 창이 재생을
/// 가져간 뒤 앞 창에서 늦게 온 `fatalError`·`metrics`·`watchActivity{ended}` 가 새 창의 재생을 오류로 바꾸고 지표를 덮고
/// 시청 기록을 끝냈다. `ready` 는 그대로 받는다 — 새 창의 페이지가 `player_start` 가 창을 넘겨받기 전에 준비를 알릴 수 있다.
fn message_from_player_owner(caller: &str, target: &str, message: &JsMessage) -> bool {
    caller == target || matches!(message, JsMessage::Ready { .. })
}

/// 볼륨(0~1) — 설정에도 저장하고 열린 설정 화면 슬라이더에 알린다.
#[tauri::command]
pub async fn player_set_volume(
    app: tauri::AppHandle,
    services: State<'_, AppServices>,
    volume: f32,
) -> CmdResult<()> {
    let volume = volume.clamp(0.0, 1.0);
    services.player.set_volume(volume);
    services.settings.update_player(|p| p.volume_level = volume);
    let _ = tauri::Emitter::emit(
        &app,
        "settings://player",
        serde_json::to_value(services.settings.player()).unwrap_or(Value::Null),
    );
    Ok(())
}

/// 플레이어 페이지 `postToSwift(type, data)` 메시지 (`{ type, data }`).
#[tauri::command]
pub async fn player_message(
    window: tauri::Window,
    services: State<'_, AppServices>,
    message: Value,
) -> CmdResult<()> {
    log_player_page_message("viewer", &message);
    let Some((_, parsed)) = JsMessage::parse(&message, now_seconds()) else {
        return Ok(());
    };
    if !message_from_player_owner(window.label(), &crate::windows::player_target(), &parsed) {
        return Ok(());
    }
    let signal = services.engine.handle_message(&parsed);
    if matches!(parsed, JsMessage::SurfaceFirstFrame { .. }) {
        services.player.engine_surface_presented();
    }
    if let JsMessage::WatchActivity { active, ended } = parsed {
        let source = crate::state::VIEWER_WATCH_SOURCE;
        if ended {
            // 방송 종료 화면에 머물러도 시청은 끝났다 — 다음 재생(`player_start`)이 새 세션을 연다.
            services.watch_events.end(source);
        } else {
            services.watch_events.set_active(source, active);
        }
    }
    if let Some(EngineSignal::Fatal(message)) = &signal {
        (services.sinks.player_event)(PlayerEventDto::Error {
            message: message.clone(),
        });
    }
    apply_engine_signal(&services.player, signal).await;
    apply_match_web_v2_event(&services.player, &parsed).await;
    Ok(())
}

/// 페이지의 v2 폴백(`v2Event{kind:'fallback'}`)을 뷰모델에 넘긴다 — 예전엔 아무도 받지 않아, 페이지는 v1 프로파일로
/// 다시 실었는데 코디네이터는 v2 백오프 루프에 머물러 지연 보정(배속·시크)이 끝까지 돌지 않았다.
/// 단독 시청 화면과 멀티라이브 패인 공용.
pub async fn apply_match_web_v2_event(player: &PlayerViewModel, message: &JsMessage) {
    if let Some(reason) = match_web_v2_fallback_reason(message) {
        tracing::warn!("matchWeb v2 폴백 신호: {reason}");
        player.engine_match_web_v2_fallback(reason).await;
    }
}

fn match_web_v2_fallback_reason(message: &JsMessage) -> Option<&str> {
    use cview_player::hlsjs::bridge::{MatchWebV2EventKind, MatchWebV2Message};
    match message {
        JsMessage::MatchWebV2(envelope) => match &envelope.message {
            MatchWebV2Message::Event {
                kind: MatchWebV2EventKind::Fallback,
                reason,
                ..
            } => Some(reason.as_deref().unwrap_or("unknown")),
            _ => None,
        },
        _ => None,
    }
}

/// 잠자기에서 깼다(화면이 시계 건너뜀으로 알아챈다) — 단독 시청 화면과 멀티라이브 패인의 재생 상태를 점검해 복구한다.
/// 예전엔 깬 뒤를 아무도 알리지 않아, 멈춘 영상이 페이지의 멈춤 판정(약 48초)이 오류로 올라갈 때까지 그대로였고 패인은
/// 주기 재취득 타이머(잠자는 동안 흐르지 않음)를 기다렸다. 판정은 보수적이다 — 멀쩡히 재생 중이면 매니페스트만 새로 받는다.
/// 프록시의 낡은 상류 연결을 버리고, 재연결 중이면 남은 백오프를 건너뛴다(`StreamCoordinator::handle_system_wake`).
#[tauri::command]
pub async fn player_system_wake(
    app: tauri::AppHandle,
    services: State<'_, AppServices>,
    shell: State<'_, crate::multi_live::MultiLiveShell>,
) -> CmdResult<()> {
    tracing::info!("잠자기 복귀 — 재생 상태 점검");
    services.player.system_did_wake();
    for pane in shell.registry.players() {
        pane.view_model().system_did_wake();
    }
    network_recovered(&app);
    Ok(())
}

/// 마지막으로 연결 복구를 돌린 때(유닉스 ms) — 잠자기 복귀·웹뷰 online·OS 회선 전환이 몇 초 사이에 겹쳐 온다.
static LAST_RECOVERY_MS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
/// 겹쳐 온 복구 신호를 하나로 보는 간격.
const RECOVERY_DEBOUNCE_MS: i64 = 5_000;
/// 간격 안에 온 신호를 간격이 끝난 뒤 한 번 돌리려고 기다리는 중인가.
static RECOVERY_TRAILING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 잠자기 복귀·네트워크 복귀·회선 전환 — 플레이어 밖의 네트워크 쪽도 한꺼번에 깨운다.
///
/// macOS 의 단조 시계·tokio 타이머는 잠든 시간을 세지 않아, 예전엔 이 신호가 플레이어에만 가서
/// - 채팅은 반쯤 열린 소켓을 핑 주기(최대 ~67초) 동안 못 알아챘고 재연결 백오프(최대 30초·소진 뒤 60초)를 다 기다렸다.
/// - 팔로잉 '새로 받기'가 잠들기 전 목록을 재사용 창 안이라며 다시 내주었다.
/// - 방송 시작 알림은 남은 주기(최대 15분)를 다 기다렸다.
/// - API·이미지 연결 풀에 옛 회선에 묶인 연결이 남아 첫 요청들이 타임아웃까지 기다렸다.
/// - 녹화기·다운로더가 옛 연결 풀·긴 백오프에 묶여 있었다([`cview_player::net_recovery`]).
pub fn network_recovered(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    use tauri::Manager;
    let now = chrono::Utc::now().timestamp_millis();
    let last = LAST_RECOVERY_MS.load(Ordering::Relaxed);
    if recovery_debounced(now, last)
        || LAST_RECOVERY_MS
            .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
    {
        // 버리지 않고 간격이 끝나면 한 번 더 — 와이파이 → 핫스팟처럼 5초 안에 회선이 또 바뀌면, 앞 복구가 새로 만든
        // 연결은 이미 사라진 회선에 묶여 있다. 예전엔 그 신호를 버려 다음 요청들이 시간 초과까지 기다렸다.
        if !RECOVERY_TRAILING.swap(true, Ordering::Relaxed) {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(recovery_trailing_wait(now, last)).await;
                RECOVERY_TRAILING.store(false, Ordering::Relaxed);
                network_recovered(&app);
            });
        }
        return;
    }
    tracing::info!("연결 복구 — 팔로잉·알림·채팅·HTTP 연결 깨우기");
    let Some(services) = app.try_state::<AppServices>() else {
        return;
    };
    // 옛 회선에 묶인 API 연결을 버린다(새 연결은 다음 요청이 맺는다). 이미지 연결은 짧은 유휴 시간·keepalive 로 스스로 정리된다.
    services.api.reset_connections();
    // [D4] 녹화기·다운로더도 — 연결 풀을 새로 만들고, 재시도 대기를 건너뛰며, 실패 수를 비운다. 예전엔 이 신호가 가지 않아
    //   회선이 돌아온 뒤에도 옛 연결에서 시간 초과를 되풀이하거나 긴 백오프를 다 기다렸다. 녹화기의 폴링 루프는 이 신호로
    //   다음 폴 대기를 건너뛰고 실패 수를 비운다(`StreamRecordingService::network_recovered`).
    cview_player::net_recovery::notify();
    // 끊긴 동안 실패한 이미지의 늘어난 대기(최대 10분)도 푼다.
    if let Some(images) = app.try_state::<std::sync::Arc<crate::image_service::ImageService>>() {
        images.forget_transient_failures();
    }
    services.following.invalidate_reuse();
    crate::system::wake_live_notifications();
    let chats = crate::commands::chat::nudge_all_chats(&services);
    tracing::debug!(chats, "채팅 깨움");
}

/// 앞 복구에서 5초가 안 됐는가 — 벽시계가 뒤로 갔으면(시계 맞춤) 간격이 음수라 겹친 신호로 보지 않는다(40차 T-X36).
/// 예전엔 음수 간격도 '5초 미만'이라, 시계가 앞 복구 시각을 다시 지날 때까지 모든 복구 신호를 버렸다.
fn recovery_debounced(now_ms: i64, last_ms: i64) -> bool {
    (0..RECOVERY_DEBOUNCE_MS).contains(&(now_ms - last_ms))
}

/// 겹친 복구 신호를 다시 돌릴 때까지 기다릴 시간 — 앞 복구에서 [`RECOVERY_DEBOUNCE_MS`] 가 지나는 때.
fn recovery_trailing_wait(now_ms: i64, last_ms: i64) -> std::time::Duration {
    let left = (last_ms + RECOVERY_DEBOUNCE_MS - now_ms).clamp(1, RECOVERY_DEBOUNCE_MS);
    std::time::Duration::from_millis(left.unsigned_abs())
}

/// 이 창이 지금 재생을 쥔 창인가. 다른 창에 재생을 넘겨준 뒤 남은 화면의 재생 단추·자동 종료·되감기가, 예전엔 넘겨받은
/// 창의 재생을 멈추거나(소리와 함께) 다시 틀었다. 순수 함수.
fn owns_player(window: &str, target: &str) -> bool {
    window == target
}

/// 단독 시청 화면이 멈추거나 다시 재생했다(페이지 안 일시정지) — 코디네이터가 멈춘 동안 재연결로 저절로 재생하지 않게 알린다.
#[tauri::command]
pub async fn player_set_paused(
    window: tauri::Window,
    services: State<'_, AppServices>,
    paused: bool,
) -> CmdResult<()> {
    if !owns_player(window.label(), &crate::windows::player_target()) {
        return Ok(());
    }
    services.player.set_user_paused(paused).await;
    Ok(())
}

/// 단독 시청 화면의 라이브 되감기 상태.
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindStateDto {
    /// 되감을 수 있는 길이(초) — 로컬 기록(인메모리 링) 또는 서버 타임머신.
    pub window_seconds: f64,
    /// 되감는 중인가.
    pub time_shifting: bool,
    /// 로컬 기록 재생목록(`/_ts/`)을 재생 중인가 — 라이브로 돌아가려면 다시 실어야 한다.
    pub local_timeshift: bool,
}

fn rewind_state(player: &PlayerViewModel) -> RewindStateDto {
    let s = player.read();
    RewindStateDto {
        window_seconds: s.rewind_window_duration(),
        time_shifting: s.is_time_shifting,
        local_timeshift: s
            .coordinator()
            .is_some_and(|c| c.is_local_timeshift_active()),
    }
}

/// 라이브 되감기 — 라이브 끝 기준 `seconds_behind` 초 전으로. 재생 목록(hls.js 버퍼) 범위 밖이면 시청 화면이 부른다.
/// 로컬 기록이 있으면 그 재생목록으로 갈아타고(이미 되감는 중이면 재로드 없이 옮긴다), 서버 타임머신이면 그 안에서 옮긴다.
#[tauri::command]
pub async fn player_seek_rewind(
    window: tauri::Window,
    services: State<'_, AppServices>,
    seconds_behind: f64,
) -> CmdResult<RewindStateDto> {
    if !owns_player(window.label(), &crate::windows::player_target()) {
        return Ok(RewindStateDto {
            window_seconds: 0.0,
            time_shifting: false,
            local_timeshift: false,
        });
    }
    if seconds_behind.is_finite() {
        services.player.seek_rewind(seconds_behind).await;
    }
    Ok(rewind_state(&services.player))
}

/// 라이브 되감기 상태(되감을 수 있는 길이·되감는 중인가).
#[tauri::command]
pub async fn player_rewind_state(services: State<'_, AppServices>) -> CmdResult<RewindStateDto> {
    Ok(rewind_state(&services.player))
}

/// 로컬 기록을 되감아 보는 중이면 라이브로 돌아간다(원래 라이브 주소를 다시 싣는다) — 돌아갔으면 true.
/// 아니면 아무것도 하지 않고 false — 시청 화면이 페이지 안에서 라이브 끝으로 옮긴다(`seekToLiveEdge`).
#[tauri::command]
pub async fn player_exit_rewind(
    window: tauri::Window,
    services: State<'_, AppServices>,
) -> CmdResult<bool> {
    if !owns_player(window.label(), &crate::windows::player_target()) {
        return Ok(false);
    }
    let local = rewind_state(&services.player).local_timeshift;
    if local {
        services.player.jump_to_live();
    }
    Ok(local)
}

/// 재생 진단 정보 — 지연 제어(목표·배속·백오프), 로컬 프록시(요청·오류·응답 시간·최근 전송 결과), 재연결 상태.
/// `channel_id` 가 없으면 단독 시청 화면, 있으면 그 채널을 재생 중인 멀티라이브 패인(없으면 단독 시청 화면이 그 채널일 때).
/// 재생 중이 아니면 `None`. 이미 모아 둔 계측만 읽는다(새 요청 없음).
#[tauri::command]
pub async fn player_stream_diagnostics(
    services: State<'_, AppServices>,
    shell: State<'_, crate::multi_live::MultiLiveShell>,
    channel_id: Option<String>,
) -> CmdResult<Option<cview_player::coordinator::StreamDiagnostics>> {
    let Some(channel_id) = channel_id else {
        return Ok(services.player.stream_diagnostics());
    };
    let pane =
        shell.registry.players().into_iter().find(|p| {
            p.view_model().read().current_channel_id.as_deref() == Some(channel_id.as_str())
        });
    if let Some(pane) = pane {
        return Ok(pane.view_model().stream_diagnostics());
    }
    let viewer_matches =
        services.player.read().current_channel_id.as_deref() == Some(channel_id.as_str());
    Ok(viewer_matches
        .then(|| services.player.stream_diagnostics())
        .flatten())
}

/// 웹뷰의 `online`/`offline` — 단일 시청 화면과 멀티라이브 패인의 코디네이터에 경로 변화를 알린다.
///
/// 이 신호가 없으면 오프라인 → 온라인 복구를 코디네이터가 모른다. 그래서 재연결 중이면 남은 백오프
/// (최대 15초)를 다 기다렸고, 오래 끊겨 재연결이 소진(`Error`)됐으면 네트워크가 돌아와도 오류 카드에
/// 그대로 머물렀다. 경로 종류는 웹뷰가 알려 주지 않으므로 온라인은 `Other` 로 넘긴다 — 판정
/// ([`cview_player::coordinator::network_recovery_decision`])은 오프라인 ↔ 온라인 전이만 본다.
#[tauri::command]
pub async fn player_network_path(
    app: tauri::AppHandle,
    services: State<'_, AppServices>,
    shell: State<'_, crate::multi_live::MultiLiveShell>,
    online: bool,
) -> CmdResult<()> {
    let interface = if online {
        InterfaceType::Other
    } else {
        InterfaceType::Offline
    };
    tracing::info!(online, "네트워크 경로 변화");
    services.player.network_path_changed(interface);
    for pane in shell.registry.players() {
        pane.view_model().network_path_changed(interface);
    }
    if online {
        network_recovered(&app);
    }
    Ok(())
}

/// 엔진 신호를 뷰모델에 넘긴다(단일 시청 화면·멀티라이브 패인 공용).
pub async fn apply_engine_signal(player: &PlayerViewModel, signal: Option<EngineSignal>) {
    match signal {
        Some(EngineSignal::Playing) => {
            player.engine_rebuffer_changed(false);
            player.engine_state_changed(&PlayerPhase::Playing).await;
        }
        Some(EngineSignal::Buffering) => player.engine_rebuffer_changed(true),
        Some(EngineSignal::Fatal(message)) => {
            tracing::warn!("hls.js 치명 오류: {message}");
            player
                .engine_state_changed(&PlayerPhase::Error(PlayerError::DecodingFailed(message)))
                .await;
        }
        Some(EngineSignal::StreamEndSuspected) => player.engine_stream_end_suspected(),
        None => {}
    }
}

pub fn now_seconds() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// `player.event` 로 남기는 플레이어 페이지 메시지 종류(`recovery` = 멈춤 복구 기록).
fn is_logged_page_event(kind: &str) -> bool {
    matches!(
        kind,
        "fatalError"
            | "error"
            | "playbackState"
            | "levels"
            | "forcedHeight"
            | "playStarted"
            | "codecDiagnostics"
            | "hevc"
            | "recovery"
            | "streamEndSuspected"
    )
}

/// 디버그 로그 — 플레이어 페이지의 오류·버퍼링·화질 신호(지표 메시지는 화면 수집기가 10초 표본으로 남긴다).
pub fn log_player_page_message(source: &str, message: &Value) {
    if !crate::perf_log::enabled() {
        return;
    }
    let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
    if kind == "latencyTrace" {
        crate::perf_log::emit(
            "player.latency",
            serde_json::json!({ "source": source, "data": message.get("data").cloned().unwrap_or(Value::Null) }),
        );
        return;
    }
    if is_logged_page_event(kind) {
        crate::perf_log::emit(
            "player.event",
            serde_json::json!({ "source": source, "type": kind, "data": message.get("data").cloned().unwrap_or(Value::Null) }),
        );
    }
}

#[cfg(test)]
mod tests {
    /// 멈춤 복구 기록은 디버그 로그에 남고, 요청마다 나오는 진단·지표는 남지 않는다.
    #[test]
    fn recovery_records_are_logged_but_routine_diagnostics_are_not() {
        assert!(is_logged_page_event("recovery"));
        for kind in ["diagnostic", "diagnosticBatch", "metrics", ""] {
            assert!(!is_logged_page_event(kind), "{kind}");
        }
    }

    #[test]
    fn pass40_recovery_debounce_ignores_clock_going_back() {
        assert!(recovery_debounced(10_000, 8_000));
        assert!(!recovery_debounced(20_000, 8_000));
        assert!(
            !recovery_debounced(8_000 - 3_600_000, 8_000),
            "시계가 한 시간 뒤로 가자 복구 신호를 버렸다"
        );
    }

    #[test]
    fn overlapping_recovery_waits_only_for_the_rest_of_the_window() {
        let wait = |now, last| recovery_trailing_wait(now, last).as_millis();
        assert_eq!(wait(10_000, 8_000), 3_000);
        assert_eq!(wait(8_000, 8_000), 5_000);
        // 기다린 뒤에는 더 이상 겹친 신호가 아니다
        assert!(!recovery_debounced(10_000 + 3_000, 8_000));
        // 다른 신호와 동시에 들어와 앞 시각이 낡았어도 곧바로(또는 최대 간격 안에) 돈다
        assert_eq!(wait(90_000, 8_000), 1);
        assert_eq!(wait(1_000, 8_000), 5_000);
    }

    #[test]
    fn pass40_late_page_messages_from_previous_window_are_ignored() {
        let parse = |v: serde_json::Value| JsMessage::parse(&v, 0.0).unwrap().1;
        let fatal = parse(serde_json::json!({"type": "fatalError", "data": {"message": "x"}}));
        let ended = parse(
            serde_json::json!({"type": "watchActivity", "data": {"active": false, "ended": true}}),
        );
        let metrics = parse(serde_json::json!({"type": "metrics", "data": {}}));
        let ready = parse(serde_json::json!({"type": "ready", "data": {"hlsSupported": true}}));
        for m in [&fatal, &ended, &metrics] {
            assert!(
                !message_from_player_owner("player-1", "player-2", m),
                "앞 창의 늦은 메시지가 새 창의 재생에 적용됐다: {m:?}"
            );
            assert!(message_from_player_owner("player-2", "player-2", m));
        }
        assert!(message_from_player_owner("player-1", "player-2", &ready));
    }

    /// 페이지의 v2 폴백 메시지를 알아본다 — 다른 v2 사건(seek·warn)·다른 메시지는 폴백이 아니다.
    #[test]
    fn v2_fallback_message_is_recognised() {
        let msg = |data: Value| {
            JsMessage::parse(&serde_json::json!({"type": "v2Event", "data": data}), 0.0)
                .map(|(_, m)| m)
                .expect("v2Event 파싱")
        };
        let fallback =
            msg(serde_json::json!({"kind": "fallback", "reason": "noIngest", "sessionId": 3}));
        assert_eq!(match_web_v2_fallback_reason(&fallback), Some("noIngest"));
        let warn = msg(serde_json::json!({"kind": "warn", "reason": "x"}));
        assert_eq!(match_web_v2_fallback_reason(&warn), None);
        let other = JsMessage::parse(&serde_json::json!({"type": "ready", "data": {}}), 0.0)
            .map(|(_, m)| m);
        if let Some(other) = other {
            assert_eq!(match_web_v2_fallback_reason(&other), None);
        }
    }

    use super::*;
    use async_trait::async_trait;
    use cview_networking::transport::{HttpRequest, HttpResponse, HttpTransport, TransportError};
    use tokio::sync::Notify;

    struct EmptyWebView;

    #[async_trait]
    impl cview_auth::WebViewDataStore for EmptyWebView {
        async fn all_cookies(&self) -> Vec<cview_auth::StoredCookie> {
            Vec::new()
        }
        async fn delete_cookie(&self, _: &cview_auth::StoredCookie) {}
        async fn remove_all_website_data(&self) {}
    }

    #[derive(Default)]
    struct DelayedLiveApi {
        entered: Notify,
        release: Notify,
    }

    #[async_trait]
    impl HttpTransport for DelayedLiveApi {
        async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            let slow = request.url.path().contains("/slow/");
            if slow {
                self.entered.notify_one();
                self.release.notified().await;
            }
            let channel = if slow { "slow" } else { "fast" };
            let playback = serde_json::json!({"media":[{
                "mediaId":"HLS", "protocol":"HLS", "path":format!("http://127.0.0.1:9/{channel}.m3u8")
            }]}).to_string();
            let response = serde_json::json!({"code":200,"content":{
                "liveId":1,"liveTitle":"재생 순서 검사","status":"OPEN","livePlaybackJson":playback,
                "channel":{"channelId":channel,"channelName":"테스트"}
            }});
            Ok(HttpResponse::new(
                200,
                serde_json::to_vec(&response).unwrap(),
            ))
        }
    }

    async fn services() -> (tempfile::TempDir, Arc<AppServices>, Arc<DelayedLiveApi>) {
        let dir = tempfile::tempdir().unwrap();
        let mut services = AppServices::initialize(
            dir.path(),
            "app.cview.test.live-order",
            Arc::new(EmptyWebView),
            crate::state::ShellSinks::noop(),
        )
        .await;
        let transport = Arc::new(DelayedLiveApi::default());
        services.api = cview_networking::ChzzkApiClient::new(cview_networking::ClientConfig::new(
            transport.clone(),
        ));
        (dir, Arc::new(services), transport)
    }

    #[tokio::test]
    async fn latest_channel_request_wins_when_live_detail_arrives_out_of_order() {
        let (_dir, services, api) = services().await;
        let slow = {
            let services = services.clone();
            tokio::spawn(async move { start_player(&services, "main", "slow".into()).await })
        };
        api.entered.notified().await;
        start_player(&services, "main", "fast".into())
            .await
            .unwrap();
        api.release.notify_one();
        let old = slow.await.unwrap();
        assert!(old.is_err(), "늦은 라이브 상세가 이전 채널을 다시 재생했다");
        assert_eq!(
            services.player_channel.lock().await.as_deref(),
            Some("fast")
        );
        assert_eq!(
            services.player.read().current_channel_id.as_deref(),
            Some("fast")
        );
        services.stop_player().await;
    }

    #[tokio::test]
    async fn closing_viewer_cancels_pending_live_detail() {
        let (_dir, services, api) = services().await;
        let pending = {
            let services = services.clone();
            tokio::spawn(async move { start_player(&services, "main", "slow".into()).await })
        };
        api.entered.notified().await;
        services.stop_player().await;
        api.release.notify_one();
        let old = pending.await.unwrap();
        assert!(old.is_err(), "시청 화면을 닫은 뒤 뒤늦게 재생을 시작했다");
        assert!(services.player_channel.lock().await.is_none());
        assert_eq!(services.player.read().stream_phase, StreamPhase::Idle);
        assert!(services.playing_stream.lock().unwrap().is_none());
        assert_eq!(services.watch_events.session_count(), 0);
    }

    /// 앞 재생을 가졌던 보조 창을 닫아도(정지를 보내도) 메인 창이 준비하던 재생은 시작된다.
    #[tokio::test]
    async fn closing_previous_window_keeps_pending_start_of_another() {
        let (_dir, services, api) = services().await;
        services.begin_player_start("player-1");
        let pending = {
            let services = services.clone();
            tokio::spawn(async move { start_player(&services, "main", "slow".into()).await })
        };
        api.entered.notified().await;
        stop_player_from(&services, "player-1").await;
        api.release.notify_one();
        assert!(
            pending.await.unwrap().is_ok(),
            "앞 창을 닫은 정지가 메인 창의 재생 준비를 취소했다"
        );
        assert_eq!(
            services.player_channel.lock().await.as_deref(),
            Some("slow")
        );
        services.stop_player().await;
    }

    /// 메인 창이 재생하던 중 보조 창이 준비하면 — 메인 창의 정지는 준비를 건드리지 않고, 준비하던 창을 닫으면 취소한다
    /// (예전엔 반대여서 없는 창에서 재생이 시작됐다).
    #[tokio::test]
    async fn pending_start_belongs_to_the_window_that_asked() {
        let (_dir, services, api) = services().await;
        start_player(&services, "main", "fast".into())
            .await
            .unwrap();
        let pending = {
            let services = services.clone();
            tokio::spawn(async move { start_player(&services, "player-2", "slow".into()).await })
        };
        api.entered.notified().await;
        assert!(
            services.begin_player_stop_from("main").is_none(),
            "메인 창의 정지가 보조 창의 재생 준비를 취소했다"
        );
        stop_player_from(&services, "player-2").await;
        api.release.notify_one();
        assert!(
            pending.await.unwrap().is_err(),
            "준비 중에 닫은 창에서 재생이 시작됐다"
        );
        assert!(services.player_channel.lock().await.is_none());
        assert_eq!(services.player.read().stream_phase, StreamPhase::Idle);
        assert_eq!(services.watch_events.session_count(), 0);
    }
}
