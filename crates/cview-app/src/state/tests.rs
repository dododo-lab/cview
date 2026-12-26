use std::sync::{Arc, Mutex};

use cview_chat::ChatEngineEvent;
use cview_core::models::chat::ChatMessage;
use cview_persistence::DataStore;
use cview_player::coordinator::StreamPhase;

use super::chat_shell::{BACKGROUND_CHAT_BATCH, ShellChatBatch, forward_to_shell};
use super::store::open_store;
use super::watch::{
    WATCH_CHECKPOINT_INTERVAL, WATCH_ERROR_GRACE_TICKS, recover_interrupted_watch_records,
    spawn_watch_checkpoints,
};
use super::*;
use crate::dto::{ChatEventDto, TaggedChatEvent};

#[test]
fn additional_chat_keeps_its_window_and_order() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let output = seen.clone();
    let emit: SessionChatSink = Arc::new(move |owner, session, dto| {
        output
            .lock()
            .unwrap()
            .push((owner.to_owned(), session.to_owned(), dto.chat_channel_id));
    });
    let main = chat_sessions::session_sink(emit.clone(), "main", "mc:a");
    let aux = chat_sessions::session_sink(emit, "multichat", "mc-multichat:a");
    for seq in 0..20 {
        for sink in [&main, &aux] {
            sink(TaggedChatEvent {
                event: shell_messages(&["a", "b"], false),
                chat_channel_id: seq.to_string(),
            });
        }
    }
    let events = seen.lock().unwrap();
    assert_eq!(events.len(), 40);
    for (i, (owner, session, seq)) in events.iter().enumerate() {
        let expected = if i % 2 == 0 {
            ("main", "mc:a")
        } else {
            ("multichat", "mc-multichat:a")
        };
        assert_eq!((owner.as_str(), session.as_str()), expected);
        assert_eq!(seq, &(i / 2).to_string());
    }
}

#[test]
fn only_my_penalty_reaches_the_chat_screen() {
    let pen = |u: &str| ChatEngineEvent::UserPenalized {
        user_id: u.into(),
        duration: 60,
    };
    assert!(forward_to_shell(&pen("me"), Some("me")));
    assert!(
        !forward_to_shell(&pen("other"), Some("me")),
        "다른 사람 제한은 내 채팅창에 띄우지 않는다"
    );
    assert!(!forward_to_shell(&pen("other"), None), "비로그인");
    assert!(!forward_to_shell(&pen(""), Some("")));
    assert!(forward_to_shell(&ChatEngineEvent::Kicked, None));
    assert!(forward_to_shell(&ChatEngineEvent::Connected, Some("me")));
}

fn shell_batch() -> (Arc<ShellChatBatch>, Arc<Mutex<Vec<ChatEventDto>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let s = seen.clone();
    let batch = ShellChatBatch::new(
        "cid".into(),
        Arc::new(move |e: TaggedChatEvent| {
            assert_eq!(e.chat_channel_id, "cid");
            s.lock().unwrap().push(e.event);
        }),
    );
    (batch, seen)
}

fn shell_messages(ids: &[&str], recent: bool) -> ChatEventDto {
    ChatEventDto::from_engine(&if recent {
        ChatEngineEvent::RecentMessages(
            ids.iter()
                .map(|i| ChatMessage::with_id(*i, "n", "t"))
                .collect::<Vec<_>>()
                .into(),
        )
    } else {
        ChatEngineEvent::NewMessages(
            ids.iter()
                .map(|i| ChatMessage::with_id(*i, "n", "t"))
                .collect::<Vec<_>>()
                .into(),
        )
    })
}

fn shell_kinds(seen: &Mutex<Vec<ChatEventDto>>) -> Vec<String> {
    seen.lock()
        .unwrap()
        .iter()
        .map(|e| match e {
            ChatEventDto::Messages { messages, recent } => format!(
                "{}{}",
                if *recent { "recent:" } else { "msgs:" },
                messages.len()
            ),
            ChatEventDto::Blinded { .. } => "blind".into(),
            ChatEventDto::State { state, .. } => format!("state:{state}"),
            _ => "other".into(),
        })
        .collect()
}

/// 포그라운드는 그대로, 백그라운드는 새 채팅을 1초 모아 한 번에 — 다른 이벤트는 모은 것을 먼저 비우고 바로 보낸다.
#[tokio::test(start_paused = true)]
async fn background_chat_events_are_batched_in_order() {
    let (batch, seen) = shell_batch();
    batch.deliver(shell_messages(&["a"], false));
    assert_eq!(shell_kinds(&seen), ["msgs:1"], "포그라운드는 바로 보낸다");

    batch.set_background(true);
    batch.deliver(shell_messages(&["b"], false));
    batch.deliver(shell_messages(&["c", "d"], false));
    assert_eq!(
        shell_kinds(&seen),
        ["msgs:1"],
        "백그라운드 새 채팅은 모은다"
    );

    // 가리기는 모은 것을 먼저 비운 뒤 바로 나간다(가릴 줄이 화면에 먼저 있어야 한다).
    batch.deliver(ChatEventDto::Blinded {
        message_id: "c".into(),
        blind_text: None,
    });
    assert_eq!(shell_kinds(&seen), ["msgs:1", "msgs:3", "blind"]);

    batch.deliver(shell_messages(&["e"], false));
    batch.deliver(shell_messages(&["r"], true));
    assert_eq!(
        shell_kinds(&seen),
        ["msgs:1", "msgs:3", "blind", "msgs:1", "recent:1"],
        "최근 채팅도 모은 것 뒤에 바로 나간다"
    );

    // 타이머로 비우기.
    batch.deliver(shell_messages(&["f", "g"], false));
    tokio::time::sleep(BACKGROUND_CHAT_BATCH + std::time::Duration::from_millis(50)).await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        shell_kinds(&seen).last().map(String::as_str),
        Some("msgs:2")
    );

    // 포그라운드로 돌아오면 남은 것을 바로 보낸다.
    batch.deliver(shell_messages(&["h"], false));
    let before = shell_kinds(&seen).len();
    batch.set_background(false);
    assert_eq!(shell_kinds(&seen).len(), before + 1);
    batch.deliver(shell_messages(&["i"], false));
    assert_eq!(shell_kinds(&seen).len(), before + 2);
}

/// [39차 correctness C10] 즉시 이벤트(가리기)가 묶음을 먼저 비운 뒤 새로 시작한 묶음은 제 타이머(1초)대로 나간다 —
/// 예전엔 비운 묶음의 옛 타이머가 남아 다음 묶음을 앞당겨(1초 → 50ms) 보냈다.
#[tokio::test(start_paused = true)]
async fn pass39_flushed_batch_timer_does_not_cut_the_next_batch_short() {
    use std::time::Duration;
    async fn settle() {
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
    }
    let (batch, seen) = shell_batch();
    batch.set_background(true);
    batch.deliver(shell_messages(&["a"], false)); // 0ms — A 의 타이머(1000ms)
    tokio::time::sleep(Duration::from_millis(900)).await;
    batch.deliver(ChatEventDto::Blinded {
        message_id: "a".into(),
        blind_text: None,
    });
    assert_eq!(shell_kinds(&seen), ["msgs:1", "blind"], "A·가리기 순서");
    tokio::time::sleep(Duration::from_millis(50)).await;
    batch.deliver(shell_messages(&["b"], false)); // 950ms — B 의 타이머(1950ms)
    tokio::time::sleep(Duration::from_millis(100)).await; // 1050ms — A 의 타이머가 지났다
    settle().await;
    assert_eq!(
        shell_kinds(&seen),
        ["msgs:1", "blind"],
        "B 가 옛 타이머로 앞당겨 나갔다"
    );
    tokio::time::sleep(Duration::from_millis(950)).await; // 2000ms
    settle().await;
    assert_eq!(shell_kinds(&seen), ["msgs:1", "blind", "msgs:1"]);
    tokio::time::sleep(Duration::from_secs(2)).await;
    settle().await;
    assert_eq!(shell_kinds(&seen).len(), 3, "B 는 한 번만");
}

#[test]
fn startup_closes_watch_records_left_open_by_a_crash() {
    let store = DataStore::open_in_memory().unwrap();
    let started = chrono::Utc::now() - chrono::Duration::minutes(30);
    store
        .start_watch_record("c1", "채널", None, None, started)
        .unwrap();
    recover_interrupted_watch_records(Some(&store));
    let rows = store.all_watch_history_rows().unwrap();
    assert!(
        rows[0].ended_at.is_some(),
        "비정상 종료로 남은 기록이 '시청 중'으로 남았다"
    );
}

#[tokio::test(start_paused = true)]
async fn viewer_watch_records_are_checkpointed_while_watching() {
    let store = DataStore::open_in_memory().unwrap();
    let started = store
        .start_watch_record("c1", "채널", None, None, chrono::Utc::now())
        .unwrap();
    spawn_watch_checkpoints(store.clone(), "c1".into(), started, || StreamPhase::Playing);
    let before = store.all_watch_history_rows().unwrap()[0].updated_at;
    tokio::time::sleep(WATCH_CHECKPOINT_INTERVAL + std::time::Duration::from_secs(1)).await;
    for _ in 0..50 {
        tokio::task::yield_now().await;
        if store.all_watch_history_rows().unwrap()[0].updated_at != before {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_ne!(
        store.all_watch_history_rows().unwrap()[0].updated_at,
        before,
        "보는 동안 체크포인트가 저장되지 않았다"
    );
}

/// 방송이 끝나면 다음 체크포인트에서 기록을 닫는다 — 종료 화면을 띄워 둔 동안 시간이 쌓이지 않는다.
#[tokio::test(start_paused = true)]
async fn viewer_watch_record_closes_when_the_stream_ends() {
    let store = DataStore::open_in_memory().unwrap();
    let started = store
        .start_watch_record("c1", "채널", None, None, chrono::Utc::now())
        .unwrap();
    spawn_watch_checkpoints(store.clone(), "c1".into(), started, || {
        StreamPhase::StreamEnded
    });
    tokio::time::sleep(WATCH_CHECKPOINT_INTERVAL + std::time::Duration::from_secs(1)).await;
    for _ in 0..50 {
        tokio::task::yield_now().await;
        if store.all_watch_history_rows().unwrap()[0]
            .ended_at
            .is_some()
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert!(
        store.all_watch_history_rows().unwrap()[0]
            .ended_at
            .is_some(),
        "방송이 끝났는데 시청 기록이 열린 채 남았다"
    );
}

/// 오류는 끝 상태가 아니다 — 네트워크가 돌아오면 다시 연결되므로 유예 동안은 기록을 열어 두고, 그보다 길면 닫는다.
#[tokio::test(start_paused = true)]
async fn viewer_watch_record_waits_out_a_transient_error() {
    let store = DataStore::open_in_memory().unwrap();
    let started = store
        .start_watch_record("c1", "채널", None, None, chrono::Utc::now())
        .unwrap();
    spawn_watch_checkpoints(store.clone(), "c1".into(), started, || {
        StreamPhase::Error("network".into())
    });
    let settle = || async {
        for _ in 0..20 {
            tokio::task::yield_now().await;
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    };
    tokio::time::sleep(WATCH_CHECKPOINT_INTERVAL * 2 + std::time::Duration::from_secs(1)).await;
    settle().await;
    assert!(
        store.all_watch_history_rows().unwrap()[0]
            .ended_at
            .is_none(),
        "잠깐의 오류에 시청 기록이 닫혀 복구 뒤 시청이 통계에서 빠진다"
    );
    for _ in 0..WATCH_ERROR_GRACE_TICKS {
        tokio::time::sleep(WATCH_CHECKPOINT_INTERVAL).await;
        settle().await;
    }
    assert!(
        store.all_watch_history_rows().unwrap()[0]
            .ended_at
            .is_some(),
        "오류가 오래 이어졌는데 시청 기록이 열린 채 남았다"
    );
}

/// 이 스토어의 서버 보관 구역.
fn archive_scope(store: &DataStore) -> String {
    store
        .archive_snapshot_if_changed(None)
        .unwrap()
        .unwrap()
        .scope
}

/// 구역이 생기기 전에 만든 스토어는 예전 보관본에 이어 쓰고(다시 올리지 않는다), 새로 만든 스토어는 자기 구역을 가진다.
#[test]
fn only_new_stores_get_their_own_archive_scope() {
    let dir = tempfile::tempdir().unwrap();
    drop(DataStore::open(store_path(dir.path())).unwrap());
    assert_eq!(archive_scope(&open_store(dir.path()).unwrap()), "");

    let fresh = tempfile::tempdir().unwrap();
    let scope = archive_scope(&open_store(fresh.path()).unwrap());
    assert!(scope.starts_with("store-"), "{scope}");
    assert_eq!(archive_scope(&open_store(fresh.path()).unwrap()), scope);
}

#[test]
fn restoring_a_backup_keeps_the_newer_mirrored_settings() {
    use cview_persistence::store_backup::{BackupReason, StoreBackup};
    let dir = tempfile::tempdir().unwrap();
    let path = store_path(dir.path());
    let backup = StoreBackup::new(&path);
    let scope_before;
    {
        let store = open_store(dir.path()).unwrap();
        scope_before = archive_scope(&store);
        store
            .save_setting("general", &serde_json::json!({ "v": "A" }))
            .unwrap();
        assert!(
            store
                .backup_online(&backup, BackupReason::Manual, "test", None)
                .is_some()
        );
        // 백업 뒤 설정을 B 로 — 스토어와 미러 둘 다.
        store
            .save_setting("general", &serde_json::json!({ "v": "B" }))
            .unwrap();
    }
    let mut mirror = std::collections::HashMap::new();
    mirror.insert("general".to_string(), br#"{"v":"B"}"#.to_vec());
    assert!(cview_persistence::SettingsSnapshotFile::write(
        &mirror,
        1.0,
        Some(&dir.path().join(SETTINGS_SNAPSHOT_FILE_NAME))
    ));
    std::fs::write(
        &path,
        b"this is not a sqlite database at all, just garbage bytes",
    )
    .unwrap();
    for side in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(path.with_file_name(format!("{STORE_FILE_NAME}{side}")));
    }
    let store = open_store(dir.path()).expect("백업으로 되돌려 열려야 한다");
    assert_ne!(
        archive_scope(&store),
        scope_before,
        "되돌린 옛 내용이 최신 서버 보관본을 덮는다"
    );
    let general: Option<serde_json::Value> = store.load_setting("general").unwrap();
    assert_eq!(
        general,
        Some(serde_json::json!({ "v": "B" })),
        "옛 백업의 설정이 최신 미러를 이겼다"
    );
}

#[test]
fn corrupt_store_is_moved_aside_and_fresh_store_opens() {
    let dir = tempfile::tempdir().unwrap();
    let path = store_path(dir.path());
    std::fs::write(
        &path,
        b"this is not a sqlite database at all, just garbage bytes",
    )
    .unwrap();
    let store = open_store(dir.path());
    let store = store.expect("손상 파일이 있어도 새 스토어로 열려야 한다");
    assert!(
        archive_scope(&store).starts_with("store-"),
        "새 스토어가 잃어버린 기록의 서버 보관본을 지운다"
    );
    let moved = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .any(|e| e.file_name().to_string_lossy().contains(".corrupt-"));
    assert!(moved, "손상 파일은 지우지 않고 옆으로 옮긴다");
}

#[test]
fn chat_op_gate_last_request_wins() {
    let gate = ChatOpGate::default();
    let ran = |gate: &ChatOpGate, key: &str, op| gate.run_if_latest(key, op, || ()).is_some();
    // 해제(1) 뒤 연결(2)을 보냈는데 연결이 먼저 돌았다 — 늦게 온 해제는 버린다.
    assert!(ran(&gate, "ml", Some(2)));
    assert!(
        !ran(&gate, "ml", Some(1)),
        "오래된 해제가 새 연결을 끊지 않는다"
    );
    assert!(gate.is_latest("ml", Some(2)));
    // 토큰을 받는 동안 더 새 요청이 오면 먼저 받은 연결은 물러난다.
    assert!(ran(&gate, "ml", Some(3)));
    assert!(!gate.is_latest("ml", Some(2)));
    assert!(!ran(&gate, "ml", Some(3)), "같은 순번은 한 번만");
    // 세션 키마다 따로 센다.
    assert!(ran(&gate, "mlx:a", Some(1)));
    assert!(ran(&gate, MAIN_CHAT_SESSION, Some(1)));
    // 순번 없는 호출은 늘 받는다(예전 호출부).
    assert!(ran(&gate, "ml", None));
    assert!(gate.is_latest("ml", None));
}

/// 여러 작업 스레드에서 순번이 뒤섞여 들어와도 잠금 안 구간은 받아들인 순번이 늘어나는 순서로만 돈다.
#[test]
fn chat_op_gate_serializes_admitted_sections() {
    let gate = Arc::new(ChatOpGate::default());
    let order = Arc::new(Mutex::new(Vec::new()));
    let threads: Vec<_> = (1..=64u64)
        .rev()
        .map(|op| {
            let (gate, order) = (gate.clone(), order.clone());
            std::thread::spawn(move || {
                gate.run_if_latest("ml", Some(op), || order.lock().unwrap().push(op));
            })
        })
        .collect();
    for t in threads {
        t.join().unwrap();
    }
    let order = order.lock().unwrap();
    assert!(!order.is_empty());
    assert!(
        order.windows(2).all(|w| w[0] < w[1]),
        "받아들인 요청은 순번 순: {order:?}"
    );
    assert!(gate.is_latest("ml", Some(*order.last().unwrap())));
}

/// [39차] 시계를 1시간 뒤로 돌린 뒤 다시 불러온 문서의 요청은 받고, 뒤집혀 늦게 온 요청(수 초 차이)은 여전히 버린다.
/// 오래된 세션 키는 표가 커지면 덜어 낸다.
#[test]
fn chat_op_gate_pass39_clock_rollback_and_prune() {
    let gate = ChatOpGate::default();
    let ran = |gate: &ChatOpGate, key: &str, op| gate.run_if_latest(key, op, || ()).is_some();
    let hour = 3_600_000_000u64;
    let t0 = 1_800_000_000_000_000u64; // 2027년 무렵의 Date.now()*1000
    assert!(ran(&gate, "main", Some(t0)));
    // 2초 전에 보낸 해제가 늦게 왔다 — 예전처럼 버린다.
    assert!(!ran(&gate, "main", Some(t0 - 2_000_000)));
    // 시계를 1시간 뒤로 돌리고 다시 불러온 문서 — 예전엔 모두 버렸다.
    assert!(
        ran(&gate, "main", Some(t0 - hour)),
        "시계 역행 뒤 새 문서의 연결"
    );
    assert!(gate.is_latest("main", Some(t0 - hour)));
    assert!(ran(&gate, "main", Some(t0 - hour + 1)), "이어지는 해제");
    assert!(
        !ran(&gate, "main", Some(t0 - hour)),
        "같은 문서의 늦은 요청은 버린다"
    );
    // 세션 키 100개를 연 뒤 — 지금보다 30초 넘게 오래된 키는 덜어 낸다.
    for i in 0..100u64 {
        assert!(ran(&gate, &format!("chat-{i}"), Some(t0 + i)));
    }
    let now = t0 + 10 * 60_000_000;
    assert!(ran(&gate, "chat-new", Some(now)));
    let len = gate.last.lock().unwrap().len();
    assert!(len <= 2, "오래된 세션 키가 남았다: {len}");
}

#[test]
fn chat_session_key_defaults_to_main() {
    assert_eq!(chat_session_key(None), MAIN_CHAT_SESSION);
    assert_eq!(chat_session_key(Some("")), MAIN_CHAT_SESSION);
    assert_eq!(chat_session_key(Some("ml")), "ml");
}

#[test]
fn release_app_keeps_its_keychain_service() {
    assert_eq!(
        keychain_service_name("app.cview.rust"),
        KEYCHAIN_SERVICE_NAME
    );
    assert_ne!(
        keychain_service_name("app.cview.rust.test"),
        KEYCHAIN_SERVICE_NAME
    );
}

#[test]
fn keychain_service_is_separate_from_swift_app() {
    assert_ne!(
        KEYCHAIN_SERVICE_NAME,
        cview_auth::secret_store::DEFAULT_SERVICE_NAME
    );
}
