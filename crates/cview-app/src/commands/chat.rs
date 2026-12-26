//! 채팅 명령 — 연결/해제/전송. 상태기계는 app-core `ChatViewModel` 이 맡고, 엔진 이벤트는
//! 뷰모델이 꺼내는 순간 `chat://event` 로도 흘려보낸다(`state.rs` 의 엔진 어댑터).

use cview_app_core::viewmodels::chat::ChatViewModel;
use cview_app_core::viewmodels::chat::connection::ConnectRequest;
use cview_app_core::viewmodels::chat::interaction::MessageSendOutcome;
use serde::Serialize;
use tauri::State;

use super::{CmdResult, CommandError};
use crate::state::AppServices;

/// 채팅 한 줄 최대 길이 (치지직 웹 입력 제한).
pub const MAX_CHAT_LENGTH: usize = 100;

/// 전송할 채팅 정리 — 공백만이면 `None`, 길면 자른다.
pub fn sanitize_outgoing(text: &str) -> Option<String> {
    let t = text.trim();
    (!t.is_empty()).then(|| t.chars().take(MAX_CHAT_LENGTH).collect())
}

/// `chat_connect` 응답.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectedDto {
    pub chat_channel_id: String,
    /// 로그인 쿠키로 받은 SEND 토큰인가(아니면 읽기 전용).
    pub can_send: bool,
    /// 로그인은 돼 있는데 사용자 정보(uid)를 받지 못해 보낼 수 없는가 — 방 제한과 다른 까닭이라 프런트가 따로 알리고 다시 붙는다.
    pub identity_unavailable: bool,
}

/// 채팅 연결. 기존 연결은 뷰모델이 끊는다.
///
/// `op` — 프런트엔드가 세션마다 붙이는 요청 순번(`ChatOpGate`). 더 새 연결·해제 요청이 먼저 돌았으면
/// 아무것도 하지 않고 물러난다(응답은 읽기 전용 성공 — 호출부는 자기 순번으로 이미 무시한다).
#[tauri::command]
pub async fn chat_connect(
    window: tauri::Window,
    services: State<'_, AppServices>,
    chat_channel_id: String,
    channel_id: Option<String>,
    session: Option<String>,
    op: Option<u64>,
) -> CmdResult<ChatConnectedDto> {
    let key = crate::state::chat_session_key(session.as_deref()).to_string();
    let superseded = || ChatConnectedDto {
        chat_channel_id: chat_channel_id.clone(),
        can_send: false,
        identity_unavailable: false,
    };
    if chat_channel_id.trim().is_empty() {
        let detached = services.chat_ops.run_if_latest(&key, op, || {
            services
                .existing_chat_vm(session.as_deref())
                .map(|vm| vm.detach())
        });
        if let Some(Some(d)) = detached {
            d.await;
        }
        return Err(CommandError("채팅 채널 정보가 없습니다".into()));
    }
    // 순번 확인·세션 뷰모델 고르기·이전 연결 떼기·연결 순번 잡기를 한 잠금 안에서 — 동시에 도는 다른 연결·해제
    // 요청과 보낸 순서대로 한 줄로 선다(`ChatOpGate`).
    let prologue = services.chat_ops.run_if_latest(&key, op, || {
        if let Some(k) = session
            .as_deref()
            .filter(|k| !k.is_empty() && *k != crate::state::MAIN_CHAT_SESSION)
        {
            services.note_chat_session_window(k, window.label());
        }
        let chat = services.chat_vm(session.as_deref(), window.label());
        // 가려진 창에서 새로 연 세션(트레이에 숨긴 메인 창에 메뉴 막대로 멀티라이브 칸을 더함·가려진 채팅 창의 채널 바꾸기)도
        // 그 창의 다른 세션처럼 백그라운드로 — 예전엔 창이 다시 보였다 숨을 때까지 전속력으로 파싱해 줄마다 보냈다(36차).
        // 창 상태를 읽고 적용하는 동안 창 표시 잠금을 쥔다 — 창이 다시 보이는 순간의 chat_set_background_all(false) 가
        // 읽기와 적용 사이에 끼어 이 세션을 앞으로 바꾼 뒤 여기서 백그라운드를 덮어쓰지 않게(PR #210 리뷰). 그 호출은 이
        // 잠금을 기다렸다가 이 세션(이미 세션 표에 있다)까지 다시 맞춘다.
        // 앞(보이는) 창이면 앞으로 바로잡는다(PR #210 4차 리뷰) — 이 세션 뷰모델의 백그라운드 요청은 창 상태만 정하므로,
        // 다른 창 전환이 잘못 걸어 둔 백그라운드(또는 같은 세션을 다시 쓰는 경우의 옛 상태)가 남지 않게. 같은 값이면 아무 일도 없다.
        with_window_background(window.label(), |background| {
            chat.lock().set_background_mode(background);
        });
        // 다른 채널로 바꾸면 이전 연결은 바로 끊는다 — 토큰을 받는 동안 이전 채널 메시지가 새 채널 채팅창
        // (화면은 이미 비우고 새 채널로 바꿨다)에 섞여 들어오지 않게. 같은 채널 재연결은 기록을 지키려 그대로 둔다.
        let switching =
            chat.lock().active_chat_channel_id().as_deref() != Some(chat_channel_id.as_str());
        let detached = switching.then(|| chat.detach());
        // 토큰·사용자 정보를 받는 동안 다른 채널 요청이 올 수 있다(멀티라이브 패인 전환, 지난 구성 다시 열기).
        // 받기 전에 순번을 잡아 두고 마지막 요청만 연결한다 — 먼저 보낸 요청이 늦게 끝나 새 채널을 덮지 않게.
        let ticket = chat.begin_connect_request();
        (chat, ticket, detached, switching)
    });
    let Some((chat, ticket, detached, switching)) = prologue else {
        tracing::debug!("채팅 연결 요청 {chat_channel_id} ({key}) — 더 새 요청이 먼저 와 건너뜀");
        return Ok(superseded());
    };
    if let Some(d) = detached {
        d.await;
    }
    // 기다리는 동안 더 새 요청이 왔거나, 해제가 이 세션 뷰모델을 표에서 지웠으면 물러난다 — 지워진 뷰모델에
    // 연결하면 다음 해제로도 끊기지 않는 고아 연결이 된다.
    let still_current = |services: &AppServices| {
        chat.is_current_connect_request(ticket)
            && services.chat_ops.is_latest(&key, op)
            && services.is_live_chat_vm(session.as_deref(), &chat)
    };

    let token = match services.api.chat_access_token(&chat_channel_id).await {
        Ok(t) => t,
        Err(e) => {
            if !still_current(&services) {
                return Ok(superseded());
            }
            // 같은 채널 재연결(네트워크 복귀·로그인 변경)이면 지금 연결과 그 재연결 루프를 그대로 둔다 — 예전엔 토큰 한 번 실패에
            // 잘 붙어 있던(또는 스스로 다시 붙던) 채팅을 떼어 '연결 실패'로 멈췄다. 다른 채널로 바꾸는 중이면 앞 연결은 이미 뗐다.
            if !switching {
                return Err(e.into());
            }
            let Some(detached) = chat.detach_if_current(ticket) else {
                return Ok(superseded());
            };
            detached.await;
            return Err(e.into());
        }
    };
    // 토큰을 기다리는 동안 채널을 닫았거나 더 새 요청이 왔으면 사용자 정보를 묻지 않고 물러난다(40차) — 예전엔 실패 경로만
    // 바로 확인해, 성공하면 버릴 연결을 위해 user_status 를 한 번 더 물었다.
    if !still_current(&services) {
        return Ok(superseded());
    }
    let logged_in = services.auth.is_authenticated();
    // 사용자 정보 조회가 한 번 실패했다고(잠자기 복귀·네트워크 복구 순간) 로그인 사용자를 '보낼 수 없는 방'으로 두지 않게 —
    // 짧게 한 번 더 묻는다. 그래도 없으면 `identity_unavailable` 로 알려 프런트가 까닭을 바로 보이고 다시 붙는다.
    let (uid, nickname) = if logged_in {
        let mut found = (None, None);
        for attempt in 0..2 {
            if attempt > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(700)).await;
                if !still_current(&services) {
                    return Ok(superseded());
                }
            }
            if let Ok(s) = services.api.user_status().await
                && s.user_id_hash.is_some()
            {
                found = (s.user_id_hash, s.nickname);
                break;
            }
        }
        found
    } else {
        (None, None)
    };

    if !still_current(&services) {
        tracing::debug!("채팅 연결 요청 {chat_channel_id} — 더 새 요청이 있어 건너뜀");
        return Ok(superseded());
    }

    {
        let mut s = chat.lock();
        if s.connection_request_generation != ticket {
            return Ok(superseded());
        }
        s.current_user_uid = uid.clone();
        s.current_user_nickname = nickname;
    }
    let request = ConnectRequest {
        chat_channel_id: chat_channel_id.clone(),
        access_token: token.access_token,
        extra_token: token.extra_token,
        uid: uid.clone(),
        channel_id,
        channel_name: None,
        token_provider: Some(ChatViewModel::make_token_provider(
            services.api.clone(),
            chat_channel_id.clone(),
        )),
    };
    // 연결 실패는 엔진의 재연결 루프가 맡는다 — 상태는 이벤트로 온다.
    let vm = chat.clone();
    tauri::async_runtime::spawn(async move { vm.connect_if_current(ticket, request).await });

    Ok(ChatConnectedDto {
        chat_channel_id,
        can_send: logged_in && uid.is_some(),
        identity_unavailable: logged_in && uid.is_none(),
    })
}

#[tauri::command]
pub async fn chat_disconnect(
    services: State<'_, AppServices>,
    session: Option<String>,
    op: Option<u64>,
) -> CmdResult<()> {
    // 늦게 돈 해제가 그 뒤에 보낸 연결을 끊지 않게 — 순번 확인과 떼어 내기를 한 잠금 안에서(`ChatOpGate`).
    let key = crate::state::chat_session_key(session.as_deref());
    let detached = services.chat_ops.run_if_latest(key, op, || {
        if key == crate::state::MAIN_CHAT_SESSION {
            futures_util::future::Either::Left(services.chat.detach())
        } else {
            futures_util::future::Either::Right(services.detach_chat_session(key))
        }
    });
    if let Some(d) = detached {
        d.await;
    }
    Ok(())
}

/// 보낼 글에 쓴 이모티콘의 그림 주소 — 화면(이모티콘 선택기)이 아는 표에서 글에 든 것만, 네이버 이미지 서버(https)의 것만 남긴다.
/// 이 표는 메시지에 실려 보는 사람 모두의 화면이 그 주소로 그림을 받는다 — 다른 서버 주소를 실으면 추적 픽셀이 된다. 순수 함수.
fn outgoing_emojis(
    text: &str,
    known: std::collections::HashMap<String, String>,
) -> Vec<(String, String)> {
    known
        .into_iter()
        .filter(|(id, url)| {
            !id.is_empty()
                && text.contains(&format!("{{:{id}:}}"))
                && url.starts_with("https://")
                && crate::image_service::is_allowed_image_url(url)
        })
        .collect()
}

/// 채팅 전송. `/` 명령은 뷰모델이 로컬에서 처리한다. `emojis` 는 글에 쓴 이모티콘의 `id → 그림 주소`([`outgoing_emojis`]).
#[tauri::command]
pub async fn chat_send(
    services: State<'_, AppServices>,
    text: String,
    session: Option<String>,
    chat_channel_id: Option<String>,
    emojis: Option<std::collections::HashMap<String, String>>,
) -> CmdResult<()> {
    let chat = services
        .existing_chat_vm(session.as_deref())
        .ok_or_else(|| CommandError("채팅 연결이 종료되었습니다".into()))?;
    let Some(text) = sanitize_outgoing(&text) else {
        return Err(CommandError("메시지를 입력하세요".into()));
    };
    if !services.auth.is_authenticated() {
        return Err(CommandError("로그인 후 채팅 참여 가능".into()));
    }
    let emojis = outgoing_emojis(&text, emojis.unwrap_or_default());
    if !emojis.is_empty() {
        chat.lock().note_picked_emoticons(emojis);
    }
    let outcome = match chat_channel_id {
        Some(channel) => chat.send_message_for_channel(&text, &channel).await,
        None => chat.send_message(&text).await,
    };
    match outcome {
        MessageSendOutcome::Sent | MessageSendOutcome::HandledLocally => Ok(()),
        MessageSendOutcome::SessionChanged => Err(CommandError(
            "채팅 연결이 바뀌었습니다. 다시 보내 주세요".into(),
        )),
        MessageSendOutcome::Failed => Err(CommandError(
            chat.lock()
                .error_message
                .take()
                .unwrap_or_else(|| "메시지를 보내지 못했습니다".into()),
        )),
    }
}

/// 최근 채팅 다시 받기 — 놓친 줄만(이미 받은 줄은 엔진이 거른다), `/clear` 뒤면 최근 50줄. 결과는 `chat://event` 의
/// `messages`(`recent: true`)로 온다.
#[tauri::command]
pub async fn chat_reload_recent(
    services: State<'_, AppServices>,
    session: Option<String>,
) -> CmdResult<()> {
    let chat = services
        .existing_chat_vm(session.as_deref())
        .ok_or_else(|| CommandError("채팅 연결이 종료되었습니다".into()))?;
    chat.reload_recent_messages().await.map_err(CommandError)
}

/// 창이 가려지거나(최소화·다른 창에 덮임) 다시 보일 때 — 그 창이 연 채팅 세션 전부(메인 창: 기본·멀티채팅·멀티라이브 칸,
/// 채팅 창·플레이어 창: 그 창의 세션)를 한꺼번에 백그라운드로 바꾼다. 백그라운드면 핑 간격을 늘리고 새 채팅을 1초씩 모아
/// 화면에 보낸다(바쁜 채널 × 칸 수만큼의 IPC 를 줄인다). 예전엔 이 모드를 켜는 길이 없어 가려진 창에서도 채팅을 전속력으로
/// 파싱해 보냈다.
///
/// 부른 창의 세션만 바꾼다(36차) — 예전엔 어느 창이 불러도 모든 창의 세션을 바꿔, 메인 창을 트레이에 숨기고 15초가 지나면
/// 앞에 띄워 둔 채팅 창도 1초씩 몰아 받았고(줄이 1초마다 뭉텅이로), 채팅 창을 최소화하면 보고 있는 메인 창 시청 채팅이 그랬다.
/// 반대로 숨은 창이 보이면 다른 숨은 창의 세션까지 전속력으로 되돌렸다.
#[tauri::command]
pub async fn chat_set_background_all(
    window: tauri::Window,
    services: State<'_, AppServices>,
    enabled: bool,
) -> CmdResult<()> {
    use tauri::Manager;
    let label = window.label().to_string();
    // 닫힌 창의 표시는 지운다 — 같은 이름으로 다시 만든 창이 숨은 창으로 시작하지 않게. 창 목록은 잠금 밖에서 읽는다.
    let alive = window.app_handle().webview_windows();
    // 표시 바꾸기와 세션 적용을 한 잠금 안에서 — chat_connect 가 같은 잠금으로 새 세션에 적용하므로 둘이 겹쳐도 마지막 창 상태가
    // 남는다(PR #210 리뷰: 예전엔 읽기·적용이 따로라 보이는 창의 새 세션이 1초 묶음으로 남을 수 있었다).
    update_window_background(
        &label,
        enabled,
        |l| alive.contains_key(l),
        || {
            for chat in chats_of_window(&services, &label) {
                chat.lock().set_background_mode(enabled);
            }
        },
    );
    Ok(())
}

/// 백그라운드(가려진 지 15초 넘음)인 창 이름 — `chat_set_background_all` 이 적고 `chat_connect` 가 새 세션에 따른다.
static BACKGROUND_WINDOWS: std::sync::Mutex<std::collections::BTreeSet<String>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());

/// 창이 닫혔을 때 — 백그라운드 표시를 지운다(36차, 검토 지적). 한 개만 여는 창(멀티채팅 등)은 다시 열어도 이름이 같아,
/// 가린 채 닫으면 남은 표시 때문에 다시 연 창의 세션이 모두 백그라운드로 시작했다(JS 는 숨긴 적이 없어 풀지도 않는다).
/// 예전엔 다음 `chat_set_background_all` 이 돌 때만 지웠는데, 메인 창이 보이는 동안은 그 호출이 오지 않았다.
pub fn forget_background_window(label: &str) {
    BACKGROUND_WINDOWS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(label);
}

#[cfg(test)]
fn window_in_background(label: &str) -> bool {
    with_window_background(label, |b| b)
}

/// 창 표시 잠금을 쥔 채 그 창이 백그라운드인지 넘겨 `apply` 를 돌린다(chat_connect).
/// 잠금 순서: 창 표시 → 세션 표·세션 뷰모델(이 순서로만 잡는다).
fn with_window_background<T>(label: &str, apply: impl FnOnce(bool) -> T) -> T {
    let set = BACKGROUND_WINDOWS.lock().unwrap_or_else(|e| e.into_inner());
    apply(set.contains(label))
}

/// 창 표시를 바꾸고(살아 있지 않은 창 표시는 지운다) 같은 잠금 안에서 `apply` 로 그 창 세션에 적용한다(chat_set_background_all).
fn update_window_background<T>(
    label: &str,
    enabled: bool,
    alive: impl Fn(&str) -> bool,
    apply: impl FnOnce() -> T,
) -> T {
    let mut set = BACKGROUND_WINDOWS.lock().unwrap_or_else(|e| e.into_inner());
    if enabled {
        set.insert(label.to_string());
    } else {
        set.remove(label);
    }
    set.retain(|l| alive(l));
    apply()
}

/// 이 세션이 그 창의 것인가 — 보조 창(채팅·플레이어 창)이 연 세션은 `chat_connect` 가 창 이름을 적어 둔다(`owner`).
/// 적힌 것이 없으면 메인 창 세션이다(기본·멀티채팅·멀티라이브 칸). 순수 함수.
pub fn session_of_window(owner: Option<&str>, window: &str) -> bool {
    match owner {
        Some(w) => w == window,
        None => window == crate::MAIN_WINDOW,
    }
}

/// 그 창이 연 채팅 세션 뷰모델(메인 창이면 기본 세션 포함).
fn chats_of_window(services: &AppServices, window: &str) -> Vec<ChatViewModel> {
    let mut chats = Vec::new();
    if session_of_window(None, window) {
        chats.push(services.chat.clone());
    }
    chats.extend(pick_window_sessions(
        &services.chat_session_windows,
        &services.chat_sessions,
        window,
        || {},
    ));
    chats
}

/// 세션 표에서 그 창의 세션을 고른다 — 소유자 표 잠금을 세션 표를 다 돌 때까지 쥔다(PR #210 4차 리뷰). 예전엔 소유자 표를
/// 복제한 뒤 놓아, 그 사이 보조 창이 소유자를 적고 세션을 만들면 복제본에 없는 그 세션을 소유자 없는(메인 창) 세션으로 보고
/// 메인 창 전환에 휩쓸어 백그라운드로 만들었다. `chat_connect` 는 소유자를 적은 뒤에 세션을 만들므로, 소유자 표를 쥔 동안 보이는
/// 세션은 소유자가 이미 적혀 있다.
/// 잠금 순서: 창 표시 → 소유자 표 → 세션 표 → 세션 뷰모델(다른 곳은 소유자 표·세션 표를 겹쳐 잡지 않는다).
/// `between` — 두 잠금 사이(검사가 경합 순서를 끼워 넣는다).
fn pick_window_sessions<V: Clone>(
    owners: &std::sync::Mutex<std::collections::HashMap<String, String>>,
    sessions: &std::sync::Mutex<std::collections::HashMap<String, V>>,
    window: &str,
    between: impl FnOnce(),
) -> Vec<V> {
    let owners = owners.lock().unwrap_or_else(|e| e.into_inner());
    between();
    let sessions = sessions.lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .iter()
        .filter(|(key, _)| session_of_window(owners.get(*key).map(String::as_str), window))
        .map(|(_, vm)| vm.clone())
        .collect()
}

/// 모든 채팅 세션(기본 + 멀티채팅)에 깨움을 전한다 — 잠자기에서 깨어났거나 네트워크가 돌아왔을 때 부른다.
/// 연결된 채팅은 즉시 확인 핑으로 죽은 연결을 빨리 끊고, 재연결 대기 중인 채팅은 기다리지 않고 바로 다시 시도한다.
/// 어느 스레드에서 불러도 된다(실제 일은 비동기 런타임에서 한다). 깨운 세션 수를 돌려준다.
///
/// 멀티라이브 패인 채팅은 따로 소켓이 없다 — 프런트엔드가 `chat_connect` 로 연 세션이 여기 포함된다.
pub fn nudge_all_chats(services: &AppServices) -> usize {
    let mut chats = vec![services.chat.clone()];
    chats.extend(
        services
            .chat_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned(),
    );
    let count = chats.len();
    tauri::async_runtime::spawn(async move {
        for chat in chats {
            chat.nudge();
        }
    });
    count
}

/// `chat_connection_info` 응답 — 엔진만 아는 연결 진단.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectionInfoDto {
    /// `disconnected` / `connecting` / `connected` / `reconnecting` / `failed` (`chat://event` 의 state 와 같다).
    pub state: String,
    pub detail: Option<String>,
    pub buffered_messages: usize,
    /// 서버에서 마지막으로 무엇이든 받은 뒤 지난 초(연결 전이면 null).
    pub last_inbound_secs: Option<f64>,
    /// 이만큼 조용하면 자동으로 다시 연결한다(초, 연결 전이면 null).
    pub silence_limit_secs: Option<f64>,
    pub background_mode: bool,
    pub reconnect_attempts_remaining: i64,
    pub has_session: bool,
}

/// 엔진 진단 → 화면 DTO. 순수 함수.
pub fn connection_info_dto(d: &cview_chat::ChatEngineDiagnostics) -> ChatConnectionInfoDto {
    let (state, detail) = match crate::dto::ChatEventDto::from_state(&d.connection_state) {
        crate::dto::ChatEventDto::State { state, detail } => (state, detail),
        _ => (String::new(), None),
    };
    // 소수 첫째 자리까지만 — 화면은 '3.2초 전' 정도만 쓴다.
    let round = |v: f64| (v * 10.0).round() / 10.0;
    ChatConnectionInfoDto {
        state,
        detail,
        buffered_messages: d.buffered_messages,
        last_inbound_secs: d.last_inbound_secs.map(round),
        silence_limit_secs: d.silence_limit_secs.map(round),
        background_mode: d.background_mode,
        reconnect_attempts_remaining: d.reconnect_attempts_remaining,
        has_session: d.has_session,
    }
}

/// 채팅 연결 진단(마지막 수신 뒤 지난 시간·남은 재연결 횟수 등). 연결한 적이 없거나 해제됐으면 null.
#[tauri::command]
pub fn chat_connection_info(
    services: State<'_, AppServices>,
    session: Option<String>,
) -> CmdResult<Option<ChatConnectionInfoDto>> {
    Ok(services
        .existing_chat_vm(session.as_deref())
        .and_then(|chat| chat.connection_diagnostics())
        .as_ref()
        .map(connection_info_dto))
}

#[cfg(test)]
mod tests {

    #[test]
    fn user_card_live_flag_prefers_the_fresh_live_detail() {
        use cview_core::models::live::LiveStatus;
        // 채널 정보 캐시는 '방송 안 함'인데 막 켰다 → 방송 중
        assert!(super::card_open_live(false, Some(LiveStatus::Open)));
        // 캐시는 '방송 중'인데 끝났다 → 방송 안 함
        assert!(!super::card_open_live(true, Some(LiveStatus::Close)));
        // 라이브 상세를 못 받았으면 채널 정보 값
        assert!(super::card_open_live(true, None));
        assert!(!super::card_open_live(false, None));
    }
    use super::*;

    #[test]
    fn connection_info_maps_state_and_rounds_seconds() {
        use cview_core::models::chat::ChatConnectionState;
        let d = cview_chat::ChatEngineDiagnostics {
            connection_state: ChatConnectionState::Reconnecting { attempt: 3 },
            buffered_messages: 42,
            last_inbound_secs: Some(12.345),
            silence_limit_secs: Some(75.0),
            background_mode: true,
            reconnect_attempts_remaining: 7,
            has_session: false,
        };
        let dto = connection_info_dto(&d);
        assert_eq!(dto.state, "reconnecting");
        assert_eq!(dto.detail.as_deref(), Some("3"));
        assert_eq!(dto.last_inbound_secs, Some(12.3));
        assert_eq!(dto.silence_limit_secs, Some(75.0));
        assert_eq!(dto.buffered_messages, 42);
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["reconnectAttemptsRemaining"], 7);
        assert_eq!(json["lastInboundSecs"], 12.3);
        let idle = connection_info_dto(&cview_chat::ChatEngineDiagnostics {
            connection_state: ChatConnectionState::Disconnected,
            last_inbound_secs: None,
            silence_limit_secs: None,
            ..d
        });
        assert_eq!(idle.state, "disconnected");
        assert!(serde_json::to_value(&idle).unwrap()["lastInboundSecs"].is_null());
    }

    /// 보낼 글의 이모티콘 표 — 글에 쓴 것만, 네이버 이미지 서버(https)의 것만.
    #[test]
    fn outgoing_emojis_keep_only_used_naver_images() {
        let known = std::collections::HashMap::from(
            [
                ("d_1", "https://ssl.pstatic.net/static/d_1.png"),
                ("d_2", "https://ssl.pstatic.net/static/d_2.png"),
                ("d_3", "https://tracker.example/pixel.png"),
                ("d_4", "http://ssl.pstatic.net/static/d_4.png"),
                ("", "https://ssl.pstatic.net/static/x.png"),
            ]
            .map(|(id, url)| (id.to_string(), url.to_string())),
        );
        let used = outgoing_emojis("안녕 {:d_1:} {:d_3:}{:d_4:} {::}", known);
        assert_eq!(
            used,
            [(
                "d_1".to_string(),
                "https://ssl.pstatic.net/static/d_1.png".to_string()
            )]
        );
    }

    /// 36차 — 창이 가려져 백그라운드로 바꿀 때 그 창의 세션만 고른다(예전엔 모든 창의 세션).
    #[test]
    fn background_mode_targets_only_the_calling_windows_sessions() {
        let main = crate::MAIN_WINDOW;
        // 메인 창 세션(기본·멀티채팅·멀티라이브 칸 — 적힌 창 없음)은 메인 창 것
        assert!(session_of_window(None, main));
        assert!(!session_of_window(None, "chat-1"));
        // 채팅 창이 연 세션은 그 창 것 — 메인 창이 숨어도 앞에 둔 채팅 창은 그대로, 채팅 창이 숨어도 메인 창 시청 채팅은 그대로
        assert!(session_of_window(Some("chat-1"), "chat-1"));
        assert!(!session_of_window(Some("chat-1"), main));
        assert!(!session_of_window(Some("chat-1"), "player-2"));
        // 세션 표에서 고르기 — 메인 창이 숨으면 mc·ml 만, 채팅 창이 숨으면 win- 만
        let owners: std::collections::HashMap<&str, Option<&str>> = [
            ("mc-a", None),
            ("ml", None),
            ("win-1", Some("chat-1")),
            ("pw-2", Some("player-2")),
        ]
        .into_iter()
        .collect();
        let pick = |w: &str| {
            let mut v: Vec<&str> = owners
                .iter()
                .filter(|(_, o)| session_of_window(**o, w))
                .map(|(k, _)| *k)
                .collect();
            v.sort_unstable();
            v
        };
        assert_eq!(pick(main), vec!["mc-a", "ml"]);
        assert_eq!(pick("chat-1"), vec!["win-1"]);
        assert_eq!(pick("player-2"), vec!["pw-2"]);
    }

    /// 36차 검토 — 가린 채(백그라운드) 닫은 창을 같은 이름으로 다시 열면 백그라운드가 아니다.
    #[test]
    fn closed_background_window_reopens_in_foreground() {
        let label = "test-multichat-reopen";
        update_window_background(label, true, |_| true, || ());
        assert!(window_in_background(label));
        // 창 닫힘(windows.rs Destroyed)
        forget_background_window(label);
        assert!(
            !window_in_background(label),
            "다시 연 창이 백그라운드로 시작한다"
        );
        // 다른 창의 표시는 그대로
        BACKGROUND_WINDOWS
            .lock()
            .unwrap()
            .insert("test-other".into());
        forget_background_window(label);
        assert!(window_in_background("test-other"));
        forget_background_window("test-other");
    }

    /// PR #210 리뷰 — 새 세션 적용(chat_connect)과 창이 다시 보이는 해제(chat_set_background_all(false))가 겹쳐도
    /// 마지막 창 상태(앞)가 세션에 남는다. 적용 도중(잠금 안) 해제가 끼면, 해제는 적용이 끝날 때까지 기다렸다가 다시 맞춘다.
    #[test]
    fn connect_apply_and_unhide_are_serialized() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        let label = "test-race-window";
        update_window_background(label, true, |_| true, || ());
        let vm_background = Arc::new(AtomicBool::new(false)); // 새 세션의 백그라운드 모드
        let unhide_done = Arc::new(AtomicBool::new(false));
        let (tx, rx) = std::sync::mpsc::channel();
        let vm = vm_background.clone();
        let done = unhide_done.clone();
        let other = std::thread::spawn(move || {
            rx.recv().unwrap(); // chat_connect 가 창 상태를 읽은 뒤
            update_window_background(label, false, |_| true, || vm.store(false, Ordering::SeqCst));
            done.store(true, Ordering::SeqCst);
        });
        with_window_background(label, |background| {
            assert!(background);
            tx.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(50));
            // 해제는 아직 끼지 못한다(예전엔 여기서 끼어 앞으로 바꾼 뒤 아래 적용이 백그라운드로 덮었다)
            assert!(
                !unhide_done.load(Ordering::SeqCst),
                "적용 도중에 창 해제가 끼었다"
            );
            vm_background.store(true, Ordering::SeqCst);
        });
        other.join().unwrap();
        assert!(
            !vm_background.load(Ordering::SeqCst),
            "보이는 창의 새 세션이 백그라운드로 남았다"
        );
        assert!(!window_in_background(label));
    }

    /// PR #210 4차 리뷰 — 메인 창 전환이 세션을 고르는 사이 보조 창이 소유자를 적고 세션을 만들어도, 그 세션을 메인 창 것으로
    /// 고르지 않는다(예전엔 소유자 표를 복제해 놓은 뒤라 새 세션을 소유자 없는 메인 세션으로 보고 백그라운드로 만들었다).
    #[test]
    fn main_window_pick_does_not_sweep_a_session_registered_meanwhile() {
        use std::collections::HashMap;
        use std::sync::{Arc, Mutex};
        let owners: Arc<Mutex<HashMap<String, String>>> = Arc::default();
        let sessions: Arc<Mutex<HashMap<String, &'static str>>> = Arc::default();
        sessions.lock().unwrap().insert("mc-a".into(), "mc-a");
        let (o, s) = (owners.clone(), sessions.clone());
        let mut other = None;
        let picked = pick_window_sessions(&owners, &sessions, crate::MAIN_WINDOW, || {
            // 보조 창의 chat_connect — 소유자를 적고(note_chat_session_window) 세션을 만든다(chat_vm)
            other = Some(std::thread::spawn(move || {
                o.lock().unwrap().insert("win-1".into(), "chat-1".into());
                s.lock().unwrap().insert("win-1".into(), "win-1");
            }));
            std::thread::sleep(std::time::Duration::from_millis(50));
        });
        other.unwrap().join().unwrap();
        assert_eq!(picked, vec!["mc-a"], "보조 창 세션을 메인 창 것으로 골랐다");
        // 그 뒤에 고르면 소유자대로
        assert_eq!(
            pick_window_sessions(&owners, &sessions, "chat-1", || {}),
            vec!["win-1"]
        );
        assert_eq!(
            pick_window_sessions(&owners, &sessions, crate::MAIN_WINDOW, || {}),
            vec!["mc-a"]
        );
    }

    #[test]
    fn outgoing_text_is_trimmed_and_capped() {
        assert_eq!(sanitize_outgoing("   "), None);
        assert_eq!(sanitize_outgoing(" 안녕 "), Some("안녕".into()));
        assert_eq!(
            sanitize_outgoing(&"ㅋ".repeat(150))
                .unwrap()
                .chars()
                .count(),
            MAX_CHAT_LENGTH
        );
    }
}

/// 채널의 주간 후원 랭킹(상위 `count`명).
#[tauri::command]
pub async fn chat_donation_ranking(
    services: State<'_, AppServices>,
    channel_id: String,
    count: Option<i64>,
) -> CmdResult<Vec<crate::dto::DonationRankDto>> {
    let count = count.unwrap_or(10).clamp(1, 50);
    let response = services
        .api
        .weekly_donation_ranking(&channel_id, count, false)
        .await?;
    let mut list: Vec<_> = response
        .rank_list
        .iter()
        .map(crate::dto::DonationRankDto::from_item)
        .collect();
    list.sort_by_key(|r| r.rank);
    Ok(list)
}

/// 채널에서 쓸 수 있는 이모티콘 팩(기본 + 채널·구독) — 이모티콘 선택기·자동완성용.
#[tauri::command]
pub async fn chat_emoticons(
    services: State<'_, AppServices>,
    channel_id: String,
) -> CmdResult<Vec<cview_core::models::chat::EmoticonPack>> {
    let bundle = cview_networking::bootstrap::load_merged_emoticons(
        &services.api,
        &channel_id,
        &std::collections::HashMap::new(),
        &[],
    )
    .await;
    Ok(bundle
        .packs
        .into_iter()
        .filter(|p| p.emoticons.as_ref().is_some_and(|e| !e.is_empty()))
        .collect())
}

/// 채팅 닉네임 말풍선 — 프로필 카드·채널 정보·내 팔로우 상태.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatUserCardDto {
    /// 채팅 프로필 카드(칭호·배지·이 채널 팔로우 날짜·구독 개월) — 못 받으면 None.
    pub profile: Option<cview_core::models::chat::ChatProfileCard>,
    /// 이 사용자의 채널(userIdHash = channelId) — 채널이 없거나 못 받으면 None.
    pub channel: Option<crate::dto::ChannelDto>,
    /// 내가 이 사용자 채널을 팔로우하는가 — 비로그인이거나 응답이 알려 주지 않으면 None.
    pub following: Option<bool>,
    pub logged_in: bool,
    /// 로그인한 나 자신인가.
    pub is_self: bool,
}

/// 말풍선의 '방송 중' — 라이브 상세를 받았으면 그 상태, 못 받았으면 채널 정보 값. 순수 함수.
pub fn card_open_live(
    cached_open_live: bool,
    live: Option<cview_core::models::live::LiveStatus>,
) -> bool {
    match live {
        Some(status) => status == cview_core::models::live::LiveStatus::Open,
        None => cached_open_live,
    }
}

#[tauri::command]
pub async fn chat_user_card(
    services: State<'_, AppServices>,
    user_id: String,
    chat_channel_id: Option<String>,
) -> CmdResult<ChatUserCardDto> {
    let user_id = user_id.trim().to_string();
    if user_id.is_empty() {
        return Err(CommandError("사용자 정보가 없습니다".into()));
    }
    let logged_in = services.auth.is_authenticated();
    let api = &services.api;
    let chat_channel_id = chat_channel_id.filter(|c| !c.trim().is_empty());
    let profile = async {
        match &chat_channel_id {
            Some(cc) => api.chat_profile_card(cc, &user_id).await.ok(),
            None => None,
        }
    };
    let channel = api.channel_info(&user_id);
    let follow = async {
        if logged_in {
            api.channel_follow_status(&user_id)
                .await
                .ok()
                .and_then(|s| s.following)
        } else {
            None
        }
    };
    let me = async {
        if logged_in {
            api.user_status().await.ok().and_then(|s| s.user_id_hash)
        } else {
            None
        }
    };
    // 방송 중인지는 라이브 상세(60초 캐시)로 본다 — 채널 정보의 openLive 는 5분(묵은 값 1시간) 캐시라, 말풍선이 막 켠 방송의
    // '방송 보기'를 빠뜨리거나 끝난 방송에 '방송 보기'를 띄웠다(채널 화면 channel_detail_for 와 같은 처리).
    let live = async {
        api.live_detail(&user_id, false)
            .await
            .ok()
            .map(|l| l.status)
    };
    let (profile, channel, following, me, live) = tokio::join!(profile, channel, follow, me, live);
    let channel = match (channel, &profile) {
        (Ok(c), _) => {
            let mut dto = crate::dto::ChannelDto::from(&c);
            dto.open_live = card_open_live(dto.open_live, live);
            Some(dto)
        }
        (Err(_), Some(_)) => None,
        (Err(e), None) => return Err(e.into()),
    };
    Ok(ChatUserCardDto {
        profile,
        channel,
        following,
        logged_in,
        is_self: me.as_deref() == Some(user_id.as_str()),
    })
}
