//! 멀티라이브 명령 — 세션 추가/제거/선택, 레이아웃, 스테이지 크기, 패인 플레이어 메시지.
//!
//! 상태는 `multilive://state`(`MultiLiveStateDto`)로 흘려보낸다(`lib.rs` 의 감시 작업). 명령은
//! 바뀐 상태를 바로 돌려줘 프런트엔드가 이벤트를 기다리지 않아도 된다.

use cview_app_core::viewmodels::multi_live::AddSessionOptions;
use cview_player::hlsjs::JsMessage;
use serde_json::Value;
use tauri::State;
use uuid::Uuid;

use super::player::now_seconds;
use super::{CmdResult, CommandError};
use crate::multi_live::{
    MultiLiveShell, MultiLiveStateDto, add_result_message, focus_layout_update, layout_from_name,
};
use cview_app_core::viewmodels::multi_live::MultiLiveLayoutRatios;
use cview_app_core::viewmodels::multi_live::policy::GridShape;

fn parse_id(id: &str) -> CmdResult<Uuid> {
    Uuid::parse_str(id).map_err(|_| CommandError("세션 ID 가 올바르지 않습니다".into()))
}

#[tauri::command]
pub async fn multilive_state(shell: State<'_, MultiLiveShell>) -> CmdResult<MultiLiveStateDto> {
    Ok(shell.state_dto())
}

/// 채널을 패인으로 추가한다. 이미 있으면 그 패인을 선택한다. 단독 시청 화면은 멈추지 않는다 —
/// 소리는 화면이 `multilive_set_audio_suspended` 로 한쪽만 내게 한다.
/// `live` — 라이브 단독 보기에 담는 추가(카드로 열기·머리줄 채널 추가)라 라이브 단독 보기 상한을 따른다.
/// `replace` — 상한이 찼을 때 새 세션이 들어선 뒤에 뺄 세션(둘러본 채널). 추가가 실패하면 그대로 남는다.
/// `strict` — 그사이 `replace` 세션이 닫혔으면 다른 세션을 대신 닫지 않고 추가를 그만둔다(포커스 추천의 '메인 교체').
#[tauri::command]
pub async fn multilive_add(
    shell: State<'_, MultiLiveShell>,
    channel_id: String,
    live: Option<bool>,
    replace: Option<String>,
    strict: Option<bool>,
) -> CmdResult<MultiLiveStateDto> {
    enforce_hub_mode(&shell);
    let replace_session_id = replace.as_deref().map(parse_id).transpose()?;
    let options = AddSessionOptions {
        live_view: live.unwrap_or(false),
        replace_session_id,
        strict_replace: strict.unwrap_or(false),
        ..AddSessionOptions::default()
    };
    let result = shell.manager.add_session(&channel_id, options, None).await;
    // 상한이 차 바꿔 끼운 채널의 패인을 등록부에서도 뺀다 — 예전엔 남아 쌓였고, 그 채널을 다시 열면 '재생 정보'가 낡은 패인을
    // 먼저 찾아 재생 중인데도 비어 보였다.
    shell.prune_registry();
    enforce_hub_mode(&shell);
    tracing::info!(channel_id = %channel_id, ?result, "멀티라이브 세션 추가");
    if let Some(message) = add_result_message(&result) {
        return Err(CommandError(message));
    }
    Ok(shell.state_dto())
}

#[tauri::command]
pub async fn multilive_remove(
    shell: State<'_, MultiLiveShell>,
    session_id: String,
) -> CmdResult<MultiLiveStateDto> {
    let id = parse_id(&session_id)?;
    shell.manager.remove_session(id).await;
    shell.prune_registry();
    enforce_hub_mode(&shell);
    Ok(shell.state_dto())
}

/// 패인 선택 — 오디오·채팅·고화질이 이 패인을 따라간다.
#[tauri::command]
pub async fn multilive_select(
    shell: State<'_, MultiLiveShell>,
    session_id: String,
    keep_main: Option<bool>,
) -> CmdResult<MultiLiveStateDto> {
    let id = parse_id(&session_id)?;
    if keep_main.unwrap_or(false) {
        shell.manager.lock().select_session(id, false);
    } else {
        shell.manager.lock().select_session_from_pane(id);
    }
    Ok(shell.state_dto())
}

/// 멀티라이브에서 볼 채널 고르기 — 라이브 단독 보기에 멀티라이브 상한보다 많이 담아 왔을 때 어떤 세션을
/// 함께 재생할지 고른다(상한까지, 고른 순서대로). 고르지 않은 세션은 닫지 않고 라이브 머리줄에 남는다.
#[tauri::command]
pub async fn multilive_set_view(
    shell: State<'_, MultiLiveShell>,
    session_ids: Vec<String>,
) -> CmdResult<MultiLiveStateDto> {
    let ids = session_ids
        .iter()
        .map(|id| parse_id(id))
        .collect::<CmdResult<Vec<_>>>()?;
    shell.manager.lock().set_multi_view_sessions(&ids);
    Ok(shell.state_dto())
}

/// 라이브 메뉴에서 이 세션만 보기(`Some`) / 멀티라이브로 돌아가기(`None`) — 원본 시청·멀티 허브 모드.
///
/// 같은 세션(플레이어·채팅 소켓)을 그대로 무대에 올리므로 다시 연결하지 않는다. 무대가 있으면 매니저의
/// 시청 디코드 규칙(`watch_mode_allows_decode`)이 무대·직전 무대·선택·PiP·소리 패인만 디코딩하고
/// 나머지는 로딩을 멈춘다. 돌아가면 모든 패인이 다시 디코딩한다(레이아웃은 그대로).
#[tauri::command]
pub async fn multilive_watch(
    shell: State<'_, MultiLiveShell>,
    session_id: Option<String>,
) -> CmdResult<MultiLiveStateDto> {
    {
        let mut st = shell.manager.lock();
        if let Some(id) = session_id.as_deref() {
            let id = parse_id(id)?;
            // (감사 AL) 그새 닫힌 세션이면 아무것도 바꾸지 않고 알린다 — 예전엔 선택만 조용히 건너뛰고 그리드를 끈 채
            //   없는 세션을 무대로 적어(set_stage_session) 빈 단독 보기·watching 표시가 남았다.
            if st.session(id).is_none() {
                return Err(CommandError("이미 닫힌 채널입니다".into()));
            }
            st.select_session(id, true);
            st.set_grid_layout(false);
            st.set_stage_session(Some(id));
        }
        shell
            .watching
            .store(session_id.is_some(), std::sync::atomic::Ordering::SeqCst);
    }
    enforce_hub_mode(&shell);
    shell.log_stage_transition(if session_id.is_some() {
        "watch"
    } else {
        "unwatch"
    });
    Ok(shell.state_dto())
}

/// 멀티라이브 패인을 잠시 접는다(`true`, 원본 `parkVideoSurfacesForResidentMenuLeave`) — 다른 채널을 라이브
/// 시청 화면에서 보는 동안. 일시정지 뒤 2.5초가 지나면 로딩·폴링·채팅까지 멈춘다. `false` 면 되살린다
/// (`restoreVideoSurfacesForMenuEnter`).
#[tauri::command]
pub async fn multilive_park(shell: State<'_, MultiLiveShell>, parked: bool) -> CmdResult<()> {
    {
        let mut st = shell.manager.lock();
        if parked {
            st.park_video_surfaces_for_resident_menu_leave();
        } else {
            st.restore_video_surfaces_for_menu_enter();
        }
    }
    shell.log_stage_transition(if parked { "park" } else { "unpark" });
    Ok(())
}

/// 메인 창이 가려졌다(`true`, 최소화·다른 창 뒤·다른 Space) / 다시 보인다(`false`) — 원본 창 가림 디코드 정지.
/// 가려진 동안 선택·PiP·들리는 패인만 디코드한다. 보이지 않는 패인을 계속 디코드하면 WebKit 웹 콘텐츠
/// 프로세스 메모리가 가려진 시간만큼 쌓였다(5패인 27시간 1.1~1.4GB).
#[tauri::command]
pub async fn multilive_set_window_occluded(
    shell: State<'_, MultiLiveShell>,
    occluded: bool,
) -> CmdResult<()> {
    let changed = {
        let mut st = shell.manager.lock();
        let before = st.is_window_occluded();
        st.set_window_occluded(occluded);
        before != st.is_window_occluded()
    };
    if changed {
        shell.log_stage_transition(if occluded { "occlude" } else { "unocclude" });
    }
    Ok(())
}

#[tauri::command]
pub async fn multilive_set_layout(
    shell: State<'_, MultiLiveShell>,
    layout: String,
) -> CmdResult<MultiLiveStateDto> {
    let mode = layout_from_name(&layout)
        .ok_or_else(|| CommandError(format!("알 수 없는 레이아웃: {layout}")))?;
    {
        let mut st = shell.manager.lock();
        // 빈 멀티라이브에서 바꾼 배치가 첫 채널을 넣을 때(초기 선호 적용) 덮이지 않게, 바꾸기 전에 초기 선호를 먼저 적용한다 —
        // 예전엔 고른 '포커스'가 기본 레이아웃으로 돌아가고, 기억한 포커스 방향·비율을 빈 화면 값으로 덮어 잃었다.
        st.apply_initial_layout_prefs_if_needed();
        st.apply_grid_layout_mode(mode);
        st.save_state();
    }
    Ok(shell.state_dto())
}

/// 멀티라이브 무대(패인 영역) 크기와 화면이 고른 2·3분할 모양 — 패인 크기 기반 화질 상한에 쓴다.
#[tauri::command]
pub async fn multilive_stage_size(
    shell: State<'_, MultiLiveShell>,
    width: f64,
    height: f64,
    shape: Option<GridShape>,
    focus_ratio: Option<f64>,
) -> CmdResult<()> {
    // NaN·무한대·터무니없이 큰 값은 매니저 잠금을 잡기 전에 버린다(매니저도 다시 거른다).
    if cview_app_core::viewmodels::multi_live::policy::is_valid_stage_size(width, height) {
        let mut st = shell.manager.lock();
        st.set_screen_focus_ratio(focus_ratio);
        st.apply_stage_size(width, height, shape);
    }
    Ok(())
}

/// 전부 닫는다.
#[tauri::command]
pub async fn multilive_stop_all(shell: State<'_, MultiLiveShell>) -> CmdResult<MultiLiveStateDto> {
    shell.manager.stop_all().await;
    shell.prune_registry();
    enforce_hub_mode(&shell);
    Ok(shell.state_dto())
}

/// 멀티 허브 모드 규칙 — 앱이 시청 모드(`multilive_watch`)에 들어가 있지 않으면 그리드를 켜고 무대를 비운다.
/// 원본 매니저는 세션이 1개 이하가 되면 그리드를 끄고, 꺼진 상태에서 추가한 패인을 무대로 올린다(원본에선 단독
/// 무대가 자연스럽다). 이 앱은 라이브 메뉴로 들어갈 때만 시청 모드이므로, 그대로 두면 모두 닫고 다시 추가한
/// 첫 패인이 '라이브'로 바뀌고 다른 패인 디코드가 시청 규칙에 묶인다. 무대 세션이 닫혀도 시청 모드를 끝낸다.
fn enforce_hub_mode(shell: &MultiLiveShell) {
    let mut st = shell.manager.lock();
    if shell.watching.load(std::sync::atomic::Ordering::SeqCst) {
        let alive = st
            .stage_session_id()
            .is_some_and(|stage| st.sessions().iter().any(|s| s.id() == stage));
        if alive {
            return;
        }
        shell
            .watching
            .store(false, std::sync::atomic::Ordering::SeqCst);
    }
    if st.stage_session_id().is_some() {
        st.set_stage_session(None);
    }
    if !st.is_grid_layout() {
        st.set_grid_layout(true);
    }
}

/// 패인을 사람이 멈추거나 다시 재생했다(패인 ▶︎/⏸·Space·시스템 재생 단추·자동 종료) — 패인 코디네이터도 알게 한다.
/// 예전엔 페이지만 멈춰, 멈춘 동안 토큰 만료·네트워크 오류 재연결이나 주기 URL 재취득(50분)이 오면 패인이 저절로 다시
/// 재생(소리 포함)했다. 라이브 단독 보기도 패인이라 21차의 시청 화면 고침(`player_set_paused`)이 닿지 않았다.
#[tauri::command]
pub async fn multilive_set_paused(
    shell: State<'_, MultiLiveShell>,
    session_id: String,
    paused: bool,
) -> CmdResult<()> {
    let id = parse_id(&session_id)?;
    let session = shell.manager.read().session(id).cloned();
    let Some(session) = session else {
        return Ok(());
    };
    // 세션도 기억한다 — 멈춘 동안 방송이 끝났다 다시 켜지면 저절로 다시 재생하지 않고 '이어 보기'를 기다린다(29차).
    session.set_user_paused_hold(paused);
    if let Some(pane) = shell.registry.player_of(session.player()) {
        pane.view_model().set_user_paused(paused).await;
    }
    Ok(())
}

/// 한 채널 크게(그리드에서 패인 더블클릭) — 키운 세션(`Some`)을 알리면 감춘 패인은 로딩을 멈추고(들리는 패인·선택·PiP 는
/// 이어 감) 키운 패인은 무대 크기로 화질을 고른다. `None` 이면 푼다. 라이브 단독 보기(무대)에서는 무대 규칙이 먼저다.
///
/// [56차 R] `seq` — 화면이 매기는 요청 순번. 화면은 앞 요청의 응답을 기다리지 않고 반대 요청을 보내므로, 이미 적용한
/// 순번보다 오래된 요청은 버린다(응답 DTO `zoomSeq` 로 화면이 확인). 순번 없는 호출은 예전처럼 늘 적용한다.
/// 응답 상태는 바꾼 잠금 안에서 만든다 — 놓았다 다시 읽으면 그 사이 다른 확대 요청의 결과가 이 응답으로 나갔다.
#[tauri::command]
pub async fn multilive_set_zoom(
    shell: State<'_, MultiLiveShell>,
    session_id: Option<String>,
    seq: Option<u64>,
) -> CmdResult<MultiLiveStateDto> {
    let id = session_id.as_deref().map(parse_id).transpose()?;
    let (applied, dto) = shell.update_with_state_dto(|st| match seq {
        Some(seq) => st.set_zoom_session_seq(id, seq),
        None => {
            st.set_zoom_session(id);
            true
        }
    });
    if applied {
        shell.log_stage_transition(if id.is_some() { "zoom" } else { "unzoom" });
    }
    Ok(dto)
}

/// 패인 플레이어 페이지의 `postToSwift` 메시지.
#[tauri::command]
pub async fn multilive_player_message(
    shell: State<'_, MultiLiveShell>,
    slot: u32,
    message: Value,
) -> CmdResult<()> {
    crate::commands::player::log_player_page_message(&format!("pane{slot}"), &message);
    let Some((_, parsed)) = JsMessage::parse(&message, now_seconds()) else {
        return Ok(());
    };
    if let Some(player) = shell.registry.player_for_slot(slot) {
        player.handle_page_message(&parsed).await;
    }
    Ok(())
}

/// 포커스 레이아웃 — 메인 위치(`left`/`right`/`top`/`bottom`)와 메인 비율. 바꾼 뒤 저장한다.
#[tauri::command]
pub async fn multilive_set_focus_layout(
    shell: State<'_, MultiLiveShell>,
    direction: Option<String>,
    ratio: Option<f64>,
) -> CmdResult<MultiLiveStateDto> {
    let (direction, ratio) = focus_layout_update(direction.as_deref(), ratio);
    {
        let mut st = shell.manager.lock();
        // 빈 멀티라이브에서 바꾼 배치가 첫 채널을 넣을 때(초기 선호 적용) 덮이지 않게, 바꾸기 전에 초기 선호를 먼저 적용한다 —
        // 예전엔 고른 '포커스'가 기본 레이아웃으로 돌아가고, 기억한 포커스 방향·비율을 빈 화면 값으로 덮어 잃었다.
        st.apply_initial_layout_prefs_if_needed();
        if let Some(d) = direction {
            st.set_focus_direction(d);
        }
        if let Some(r) = ratio {
            let mut ratios: MultiLiveLayoutRatios = st.layout_ratios();
            ratios.focus_ratio = r;
            st.set_layout_ratios(ratios);
        }
        st.save_state();
    }
    Ok(shell.state_dto())
}

/// 단독 시청 화면이 재생하는 동안 멀티라이브 소리를 끈다(`true`). `false` 면 오디오 패인을 되살린다.
#[tauri::command]
pub async fn multilive_set_audio_suspended(
    shell: State<'_, MultiLiveShell>,
    suspended: bool,
) -> CmdResult<()> {
    shell.manager.lock().set_audio_suspended(suspended);
    Ok(())
}

/// 패인 다시 연결 — `session_id` 가 없으면 모든 패인(MUL-08, MUL-12). `auto` 는 앱이 스스로 하는 다시 연결(네트워크 복귀).
#[tauri::command]
pub async fn multilive_retry(
    shell: State<'_, MultiLiveShell>,
    session_id: Option<String>,
    auto: Option<bool>,
) -> CmdResult<MultiLiveStateDto> {
    match session_id.as_deref() {
        Some(id) => {
            let id = parse_id(id)?;
            let target = shell.manager.read().session(id).cloned();
            match target {
                Some(s) if auto == Some(true) => s.retry_unless_held().await,
                Some(s) => s.retry().await,
                None => {}
            }
        }
        // 모든 패인 — 하나씩 기다리지 않고 함께(앞 패인이 매달려도 뒤 패인이 기다리지 않게, 30차).
        None => shell.manager.retry_all().await,
    }
    Ok(shell.state_dto())
}

/// 패인 끌어 놓기 — 대상 자리로 옮기거나 서로 바꾼다(MUL-07, 원본 MLTabReorderDropDelegate).
#[tauri::command]
pub async fn multilive_reorder(
    shell: State<'_, MultiLiveShell>,
    dragged_id: String,
    target_id: String,
) -> CmdResult<MultiLiveStateDto> {
    let dragged = parse_id(&dragged_id)?;
    let target = parse_id(&target_id)?;
    {
        let mut st = shell.manager.lock();
        // 끌어 놓기는 늘 보이는 패인끼리다 — '한 채널 크게'(감춘 패인 디코드 정지용 확대)를 원본 더블탭 메인처럼 쓰지 않는다.
        let mut zoom = None;
        st.drop_tile(dragged, target, &mut zoom);
    }
    Ok(shell.state_dto())
}

/// 다중 오디오 — `toggle_mode` 면 여러 패인 소리 모드를 켜고 끄고, 아니면 그 패인 소리를 토글(MUL-09).
#[tauri::command]
pub async fn multilive_audio(
    shell: State<'_, MultiLiveShell>,
    session_id: Option<String>,
    toggle_mode: bool,
) -> CmdResult<MultiLiveStateDto> {
    {
        let mut st = shell.manager.lock();
        if toggle_mode {
            st.toggle_multi_audio_mode();
        } else if let Some(id) = session_id.as_deref() {
            st.toggle_session_audio(parse_id(id)?);
        }
    }
    Ok(shell.state_dto())
}

/// 그리드 비율(사용자 배치) — 열·행 비율(0.2~0.8). 레이아웃을 사용자 지정으로 바꾸고 저장한다(MUL-06).
#[tauri::command]
pub async fn multilive_set_ratios(
    shell: State<'_, MultiLiveShell>,
    horizontal: Option<f64>,
    vertical: Option<f64>,
) -> CmdResult<MultiLiveStateDto> {
    {
        let mut st = shell.manager.lock();
        // 빈 멀티라이브에서 바꾼 배치가 첫 채널을 넣을 때(초기 선호 적용) 덮이지 않게, 바꾸기 전에 초기 선호를 먼저 적용한다 —
        // 예전엔 고른 '포커스'가 기본 레이아웃으로 돌아가고, 기억한 포커스 방향·비율을 빈 화면 값으로 덮어 잃었다.
        st.apply_initial_layout_prefs_if_needed();
        let mut r: MultiLiveLayoutRatios = st.layout_ratios();
        if let Some(h) = horizontal.filter(|v| v.is_finite()) {
            r.horizontal_ratio = MultiLiveLayoutRatios::clamped(h);
        }
        if let Some(v) = vertical.filter(|v| v.is_finite()) {
            r.vertical_ratio = MultiLiveLayoutRatios::clamped(v);
        }
        st.set_layout_ratios(r);
        st.apply_grid_layout_mode(
            cview_app_core::viewmodels::multi_live::MultiLiveGridLayoutMode::Custom,
        );
        st.save_state();
    }
    Ok(shell.state_dto())
}

// MARK: - 채널 프리셋 (MUL-14, 원본 ChannelPresetPicker)

fn preset_store(
    app: &tauri::AppHandle,
) -> CmdResult<cview_app_core::services::channel_preset_store::ChannelPresetStore> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| CommandError(e.to_string()))?;
    Ok(
        cview_app_core::services::channel_preset_store::ChannelPresetStore::new(
            cview_app_core::services::channel_preset_store::ChannelPresetStore::default_path(&dir),
        ),
    )
}

#[tauri::command]
pub async fn preset_list(
    app: tauri::AppHandle,
) -> CmdResult<Vec<cview_app_core::services::channel_preset_store::Preset>> {
    preset_store(&app)?
        .load_all()
        .map_err(|e| CommandError(e.to_string()))
}

/// 그 종류에 맞는 배치 이름만 남긴다 — 알 수 없는 이름은 버린다(불러올 때 지금 배치를 그대로 둔다).
/// 멀티라이브의 시네마는 메인이 위·아래인 포커스라 배치 이름에는 없고 화면(ml-sessions.js)이 가른다.
fn preset_layout(
    kind: cview_app_core::services::channel_preset_store::PresetKind,
    layout: Option<String>,
) -> Option<String> {
    use cview_app_core::services::channel_preset_store::PresetKind;
    layout.filter(|l| match kind {
        PresetKind::Live => l == "cinema" || layout_from_name(l).is_some(),
        PresetKind::Chat => matches!(l.as_str(), "tabs" | "grid" | "merged"),
    })
}

/// `kind` — `live`(멀티라이브)·`chat`(멀티채팅). 없으면 멀티라이브.
#[tauri::command]
pub async fn preset_save(
    app: tauri::AppHandle,
    name: String,
    channels: Vec<String>,
    id: Option<String>,
    layout: Option<String>,
    kind: Option<cview_app_core::services::channel_preset_store::PresetKind>,
) -> CmdResult<cview_app_core::services::channel_preset_store::Preset> {
    use cview_app_core::services::channel_preset_store::{Preset, PresetKind};
    let name = name.trim();
    if name.is_empty() || channels.is_empty() {
        return Err(CommandError("이름과 채널이 필요합니다".into()));
    }
    let kind = kind.unwrap_or(PresetKind::Live);
    let mut preset = Preset::new(name, channels, kind).with_layout(preset_layout(kind, layout));
    if let Some(id) = id.as_deref() {
        preset = preset.with_id(
            Uuid::parse_str(id)
                .map_err(|_| CommandError("프리셋 ID 가 올바르지 않습니다".into()))?,
        );
    }
    preset_store(&app)?
        .save(&preset)
        .map_err(|e| CommandError(e.to_string()))
}

#[tauri::command]
pub async fn preset_delete(app: tauri::AppHandle, id: String) -> CmdResult<()> {
    preset_store(&app)?
        .delete(parse_id(&id)?)
        .map_err(|e| CommandError(e.to_string()))
}

#[cfg(test)]
mod preset_tests {
    use super::preset_layout;
    use cview_app_core::services::channel_preset_store::PresetKind;

    #[test]
    fn layout_names_are_checked_per_kind() {
        let keep = |kind, name: &str| preset_layout(kind, Some(name.into())).is_some();
        for name in ["grid", "focus", "custom", "cinema"] {
            assert!(keep(PresetKind::Live, name), "멀티라이브 {name}");
        }
        for name in ["tabs", "grid", "merged"] {
            assert!(keep(PresetKind::Chat, name), "멀티채팅 {name}");
        }
        assert!(!keep(PresetKind::Live, "merged"));
        assert!(!keep(PresetKind::Chat, "cinema"));
        assert_eq!(preset_layout(PresetKind::Chat, None), None);
    }
}
