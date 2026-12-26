//! 디버그 로그 — 설정 "디버그 로그"(또는 `CVIEW_DEBUG_LOG=1`)가 켜져 있을 때만 정밀 데이터를 JSON 줄로 남긴다.
//!
//! - 위치: `<앱 데이터>/logs/debug.jsonl`, 10MB 마다 `debug.1.jsonl` … `debug.4.jsonl` 로 밀어 5개까지.
//! - 기록은 채널로 넘기고 별도 스레드가 모아 1초마다 쓴다 — 호출하는 쪽은 줄을 만들어 보내기만 한다.
//! - 꺼져 있으면 [`enabled`] 원자 깃발 하나만 보고 돌아간다(줄도 만들지 않는다).
//! - 쿠키·토큰·NID 같은 값은 키 이름으로 가린다([`redact`]). 요청 경로는 쿼리를 뺀다.
//!
//! 종류(`kind`): `startup.*`(시작 단계) · `net.request`(API 요청) · `process`(10초 표본: CPU·메모리·스레드,
//! 앱 + 웹뷰 도우미, 채팅 처리량) · `player.net`(10초 표본: 재생 중인 프록시마다 세그먼트 수·첫 바이트·전송 시간·
//! 느린 조각·공급 공백·오류·kbps) · `chat.state` · `ui.*`(화면 수집기: 프레임·DOM·IPC·플레이어·시작 표시).
//! 표로 바꾸기: `perf/tools/analyze-log.py <debug.jsonl>`.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::usage::procs::ProcessSet;

const FILE_NAME: &str = "debug.jsonl";
const MAX_BYTES: u64 = 10 * 1024 * 1024;
const KEEP_FILES: usize = 5;
const SAMPLE_EVERY: Duration = Duration::from_secs(10);

static ENABLED: AtomicBool = AtomicBool::new(false);
static PROCESS_START: OnceLock<Instant> = OnceLock::new();
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static SENDER: Mutex<Option<Sender<String>>> = Mutex::new(None);
static CHAT_MESSAGES: AtomicU64 = AtomicU64::new(0);
static CHAT_BATCHES: AtomicU64 = AtomicU64::new(0);
static SESSION_BATCHES: AtomicU64 = AtomicU64::new(0);
static SESSION_MESSAGES: AtomicU64 = AtomicU64::new(0);
static UI_EVENTS: AtomicU64 = AtomicU64::new(0);
/// 표본 스레드 — 꺼져 있는 동안 잠들어(park) 있다가 다시 켜면 깨운다.
static SAMPLER: Mutex<Option<std::thread::Thread>> = Mutex::new(None);

/// 프로세스 시작 시각을 잡는다(`run()` 맨 앞).
pub fn mark_process_start() {
    let _ = PROCESS_START.set(Instant::now());
}

fn uptime_ms() -> f64 {
    PROCESS_START
        .get()
        .map(|s| s.elapsed().as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// 켜져 있는지 — 기록을 만들기 전에 본다.
#[inline]
pub fn enabled() -> bool {
    ENABLED.load(Ordering::Acquire)
}

/// 환경 변수로 강제로 켰는지.
pub fn forced_by_env() -> bool {
    std::env::var("CVIEW_DEBUG_LOG").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

/// 로그 폴더.
pub fn log_dir() -> Option<&'static Path> {
    LOG_DIR.get().map(PathBuf::as_path)
}

/// 지금 쓰는 파일 경로.
pub fn log_file() -> Option<PathBuf> {
    log_dir().map(|d| d.join(FILE_NAME))
}

/// 켜고 끈다. 처음 켤 때 쓰기 스레드·표본 스레드를 띄우고 요청 관찰자를 건다.
pub fn set_enabled(data_dir: &Path, on: bool) {
    let _ = LOG_DIR.set(data_dir.join("logs"));
    if on == enabled() {
        return;
    }
    if on {
        let Some(dir) = log_dir() else { return };
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        let mut sender = SENDER.lock().unwrap_or_else(|e| e.into_inner());
        if sender.is_none() {
            let (tx, rx) = mpsc::channel::<String>();
            let path = dir.join(FILE_NAME);
            std::thread::Builder::new()
                .name("cview-debug-log".into())
                .spawn(move || writer_loop(&path, rx))
                .ok();
            *sender = Some(tx);
            if let Ok(h) = std::thread::Builder::new()
                .name("cview-debug-sampler".into())
                .spawn(sampler_loop)
            {
                *SAMPLER.lock().unwrap_or_else(|e| e.into_inner()) = Some(h.thread().clone());
            }
        }
        drop(sender);
        ENABLED.store(true, Ordering::Release);
        // 꺼져 있던 동안 잠든 표본 스레드를 깨운다.
        if let Some(t) = SAMPLER.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            t.unpark();
        }
        cview_networking::observer::set_request_observer(Some(std::sync::Arc::new(|r| {
            emit(
                "net.request",
                json!({
                    "method": r.method,
                    "path": r.path,
                    "status": r.status,
                    "error": r.error,
                    "ms": round1(r.duration_ms),
                    "bytes": r.bytes,
                    "cache_hit": r.cache_hit,
                }),
            );
        })));
        emit(
            "log.enabled",
            json!({ "version": env!("CARGO_PKG_VERSION"), "os": std::env::consts::OS }),
        );
    } else {
        emit("log.disabled", json!({}));
        cview_networking::observer::set_request_observer(None);
        ENABLED.store(false, Ordering::Release);
    }
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

/// 한 줄 남긴다. 꺼져 있으면 아무것도 하지 않는다.
/// 줄에 data 를 더한다. 줄의 머리 키(`ts`·`up_ms`·`kind`)는 data 가 덮지 못한다 — 화면 오류(`ui.error`)가 보내는
/// `kind: "error"` 가 줄 종류를 덮어, 로그에서 `ui.error` 로 찾을 수 없었다. 겹친 키는 `data_<키>` 로 남긴다. 순수 함수.
fn merge_data(line: &mut Map<String, Value>, data: Value) {
    if let Value::Object(map) = data {
        for (k, v) in map {
            if matches!(k.as_str(), "ts" | "up_ms" | "kind") {
                line.insert(format!("data_{k}"), v);
            } else {
                line.insert(k, v);
            }
        }
    }
}

pub fn emit(kind: &str, data: Value) {
    if !enabled() {
        return;
    }
    let mut line = Map::new();
    line.insert(
        "ts".into(),
        Value::String(
            chrono::Utc::now()
                .format("%Y-%m-%dT%H:%M:%S%.3fZ")
                .to_string(),
        ),
    );
    line.insert("up_ms".into(), json!(round1(uptime_ms())));
    line.insert("kind".into(), Value::String(kind.to_string()));
    merge_data(&mut line, redact(data));
    let Ok(text) = serde_json::to_string(&Value::Object(line)) else {
        return;
    };
    if let Some(tx) = SENDER.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let _ = tx.send(text);
    }
}

/// 비밀이 들어 있을 수 있는 키 이름이면 값을 가린다. 순수 함수.
pub fn redact(value: Value) -> Value {
    const SECRET: &[&str] = &[
        "cookie",
        "token",
        "nid",
        "auth",
        "secret",
        "password",
        "session_key",
    ];
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(k, v)| {
                    let lower = k.to_ascii_lowercase();
                    if SECRET.iter().any(|s| lower.contains(s)) {
                        (k, Value::String("[redacted]".into()))
                    } else {
                        (k, redact(v))
                    }
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(redact).collect()),
        other => other,
    }
}

// 연결 상태만 기록한다. 세션 키에는 채널 ID가, detail에는 서버 응답이 들어갈 수 있다.
// Reconnecting 신호 직후 시도별 StateChanged가 오므로 둘을 중복 집계하지 않는다.
pub fn record_chat(event: &crate::dto::ChatEventDto, session: Option<&str>) {
    use crate::dto::ChatEventDto;
    match event {
        ChatEventDto::Messages { messages, .. } => {
            count_chat_batch(messages.len(), session.is_some())
        }
        ChatEventDto::State { state, .. } if enabled() => {
            emit("chat.state", chat_state_fields(state, session));
        }
        _ => {}
    }
}

fn chat_state_fields(state: &str, session: Option<&str>) -> Value {
    let scope = match session {
        None => "main",
        Some("ml") => "live",
        Some(_) => "session",
    };
    json!({ "state": state, "scope": scope })
}

/// 채팅 묶음 하나(메시지 수) — 표본 때 초당 값으로 남긴다.
#[inline]
pub fn count_chat_batch(messages: usize, session: bool) {
    if enabled() {
        if session {
            SESSION_BATCHES.fetch_add(1, Ordering::Relaxed);
            SESSION_MESSAGES.fetch_add(messages as u64, Ordering::Relaxed);
        }
        CHAT_BATCHES.fetch_add(1, Ordering::Relaxed);
        CHAT_MESSAGES.fetch_add(messages as u64, Ordering::Relaxed);
    }
}

/// 화면이 보낸 수집 기록 수.
#[inline]
pub fn count_ui_event() {
    UI_EVENTS.fetch_add(1, Ordering::Relaxed);
}

/// 쓰기 스레드가 깨어난 횟수(검사용 — 놀고 있는 동안 늘지 않아야 한다).
#[cfg(test)]
static WRITER_WAKEUPS: AtomicU64 = AtomicU64::new(0);

/// 다음 줄을 기다린다 — 버퍼에 쓰지 않은 줄이 있을 때만 1초 뒤 깨어나 비우고, 비울 것이 없으면 줄이 올 때까지 잠든다.
/// 예전엔 늘 1초마다 깨어나, 디버그 로그를 한 번 켰다 끄면 앱이 끝날 때까지 초마다 스레드를 깨웠다(32차).
fn next_line(rx: &Receiver<String>, dirty: bool) -> Result<String, mpsc::RecvTimeoutError> {
    #[cfg(test)]
    WRITER_WAKEUPS.fetch_add(1, Ordering::Relaxed);
    if dirty {
        rx.recv_timeout(Duration::from_secs(1))
    } else {
        rx.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected)
    }
}

fn writer_loop(path: &Path, rx: Receiver<String>) {
    let open = |p: &Path| {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
            .ok()
            .map(std::io::BufWriter::new)
    };
    let mut out = open(path);
    let mut written = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let mut dirty = false;
    loop {
        match next_line(&rx, dirty) {
            Ok(line) => {
                if written + line.len() as u64 + 1 > MAX_BYTES {
                    if let Some(mut w) = out.take() {
                        let _ = w.flush();
                    }
                    rotate(path);
                    out = open(path);
                    written = 0;
                }
                if let Some(w) = out.as_mut()
                    && writeln!(w, "{line}").is_ok()
                {
                    written += line.len() as u64 + 1;
                    dirty = true;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Some(w) = out.as_mut() {
                    let _ = w.flush();
                }
                dirty = false;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    if let Some(mut w) = out {
        let _ = w.flush();
    }
}

/// debug.jsonl → debug.1.jsonl … 가장 오래된 것은 지운다.
fn rotate(path: &Path) {
    let name = |i: usize| path.with_file_name(format!("debug.{i}.jsonl"));
    let _ = std::fs::remove_file(name(KEEP_FILES - 1));
    for i in (1..KEEP_FILES - 1).rev() {
        let _ = std::fs::rename(name(i), name(i + 1));
    }
    let _ = std::fs::rename(path, name(1));
}

/// `ready` 가 참이 될 때까지 스레드를 재운다(가짜 깨어남은 다시 잔다). 깨우는 쪽은 상태를 바꾼 뒤 `unpark` 한다.
fn park_until(ready: impl Fn() -> bool) {
    while !ready() {
        std::thread::park();
    }
}

/// 10초 표본 — 앱과 그 도우미(사용량 화면과 같은 [`ProcessSet`])의 CPU·메모리·스레드, 채팅 처리량.
/// 예전엔 이름에 WebKit 이 들고 이 앱 뒤에 시작한 프로세스를 모두 세어, 나중에 켠 다른 앱의 웹뷰가 합계에 섞였다.
fn sampler_loop() {
    // 10초 표본은 찾아 둔 몇 개 프로세스의 CPU·메모리만 다시 읽는다
    // (시스템 전체 목록을 10초마다 새로 읽으면 그것만으로 앱 CPU 가 몇 % 올랐다).
    let mut set = ProcessSet::new();
    let mut tick: u64 = 0;
    loop {
        std::thread::sleep(SAMPLE_EVERY);
        if !enabled() {
            // 디버그 로그를 끄면 프로세스 표(60초마다 OS 전체를 읽은 것 — Windows 는 프로세스마다 핸들까지)를 놓는다.
            // 예전엔 한 번 켰다 끄면 앱이 끝날 때까지 쥐고 있었다. 다시 켜면 처음처럼 찾는다.
            if tick != 0 {
                set = ProcessSet::new();
                tick = 0;
            }
            // 다시 켤 때까지 잠든다(set_enabled 가 깨운다) — 예전엔 꺼진 뒤에도 10초마다 깨어났다(32차).
            park_until(enabled);
            continue;
        }
        // 60초마다(처음 포함) 도우미 PID 를 다시 찾는다 — 웹뷰가 프로세스를 새로 띄울 수 있다.
        let rows = set.rows(tick.is_multiple_of(6));
        tick += 1;
        let cpu: f64 = rows.iter().map(|r| f64::from(r.cpu)).sum();
        let rss: u64 = rows.iter().map(|r| r.rss).sum();
        let procs: Vec<Value> = rows
            .iter()
            .map(|r| {
                json!({
                    "name": r.name,
                    "pid": r.pid,
                    "cpu": round1(f64::from(r.cpu)),
                    "rss_mb": round1(r.rss as f64 / 1_048_576.0),
                    "threads": r.threads,
                })
            })
            .collect();
        let secs = SAMPLE_EVERY.as_secs_f64();
        emit(
            "process",
            json!({
                "cpu_total": round1(cpu),
                "rss_total_mb": round1(rss as f64 / 1_048_576.0),
                "procs": procs,
                "chat_msgs_per_s": round1(CHAT_MESSAGES.swap(0, Ordering::Relaxed) as f64 / secs),
                "chat_batches_per_s": round1(CHAT_BATCHES.swap(0, Ordering::Relaxed) as f64 / secs),
                "session_batches": SESSION_BATCHES.swap(0, Ordering::Relaxed),
                "session_messages": SESSION_MESSAGES.swap(0, Ordering::Relaxed),
                "ui_events_per_s": round1(UI_EVENTS.swap(0, Ordering::Relaxed) as f64 / secs),
            }),
        );
        // 재생 중인 프록시마다 세그먼트 수신 요약 — 멈춤이 상류(첫 바이트·전송) 탓인지
        // 요청 자체가 늦은(hls.js·재생목록 보류) 탓인지 가른다. 일이 없던 프록시는 남기지 않는다.
        let streams: Vec<Value> = cview_player::proxy::take_perf_windows()
            .into_iter()
            .map(|(tag, w)| {
                json!({
                    "tag": tag,
                    "segments": w.segments,
                    "ttfb_p50_ms": (w.ttfb_p50 * 1000.0).round(),
                    "ttfb_max_ms": (w.ttfb_max * 1000.0).round(),
                    "fetch_p50_ms": (w.fetch_p50 * 1000.0).round(),
                    "fetch_max_ms": (w.fetch_max * 1000.0).round(),
                    "slow": w.slow,
                    "gaps_client": w.gaps_client,
                    "gaps_upstream": w.gaps_upstream,
                    "errors": w.errors,
                    "kbps": round1(w.bytes as f64 * 8.0 / 1000.0 / secs),
                })
            })
            .collect();
        if !streams.is_empty() {
            emit("player.net", json!({ "streams": streams }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_cannot_overwrite_line_head_keys() {
        let mut line = Map::new();
        line.insert("kind".into(), json!("ui.error"));
        line.insert("ts".into(), json!("T"));
        merge_data(
            &mut line,
            json!({"kind": "unhandledrejection", "ts": 1, "message": "x"}),
        );
        assert_eq!(line["kind"], "ui.error");
        assert_eq!(line["ts"], "T");
        assert_eq!(line["data_kind"], "unhandledrejection");
        assert_eq!(line["data_ts"], 1);
        assert_eq!(line["message"], "x");
    }

    #[test]
    fn redact_hides_secret_keys_deeply() {
        let v = redact(
            json!({"path": "/a", "Cookie": "NID_SES=x", "inner": {"accessToken": "t", "n": 1}, "list": [{"nid_aut": "y"}]}),
        );
        assert_eq!(v["path"], "/a");
        assert_eq!(v["Cookie"], "[redacted]");
        assert_eq!(v["inner"]["accessToken"], "[redacted]");
        assert_eq!(v["inner"]["n"], 1);
        assert_eq!(v["list"][0]["nid_aut"], "[redacted]");
    }

    #[test]
    fn chat_state_uses_only_bounded_scope_names() {
        for (session, scope) in [
            (None, "main"),
            (Some("ml"), "live"),
            (Some("mc:private-channel"), "session"),
        ] {
            assert_eq!(
                chat_state_fields("connected", session),
                json!({"state": "connected", "scope": scope})
            );
        }
    }

    #[test]
    fn emit_is_noop_when_disabled() {
        // 꺼진 상태에서는 보내지도, 막히지도 않는다.
        assert!(!enabled());
        emit("x", json!({"a": 1}));
        count_chat_batch(3, true);
        assert_eq!(SESSION_MESSAGES.load(Ordering::Relaxed), 0);
        assert_eq!(CHAT_MESSAGES.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn writer_sleeps_while_idle() {
        // 줄 하나를 쓰고 비운 뒤에는 다음 줄이 올 때까지 깨어나지 않는다(예전: 1초마다 — 2.5초면 3번 더).
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let (tx, rx) = mpsc::channel::<String>();
        let p = path.clone();
        let before = WRITER_WAKEUPS.load(Ordering::Relaxed);
        let h = std::thread::spawn(move || writer_loop(&p, rx));
        tx.send("{\"a\":1}".into()).unwrap();
        std::thread::sleep(Duration::from_millis(3500));
        let woke = WRITER_WAKEUPS.load(Ordering::Relaxed) - before;
        // 첫 기다림 · 줄 받음 뒤 1초 기다림(비우기) · 다시 잠듦 = 3번. 예전 방식이면 3.5초 동안 5번.
        assert_eq!(woke, 3, "놀고 있는 동안 쓰기 스레드가 깨어났다");
        // 줄은 비워져 파일에 있다.
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"a\":1}\n");
        // 끊으면 끝난다.
        drop(tx);
        h.join().unwrap();
    }

    #[test]
    fn park_until_wakes_on_unpark_only_when_ready() {
        use std::sync::Arc;
        let flag = Arc::new(AtomicBool::new(false));
        let checks = Arc::new(AtomicU64::new(0));
        let (f, c) = (flag.clone(), checks.clone());
        let h = std::thread::spawn(move || {
            park_until(|| {
                c.fetch_add(1, Ordering::Relaxed);
                f.load(Ordering::Acquire)
            })
        });
        std::thread::sleep(Duration::from_millis(300));
        // 깨우지 않으면 잠든 채(처음 한 번 확인 — 운영체제의 드문 가짜 깨어남 하나는 봐준다).
        assert!(checks.load(Ordering::Relaxed) <= 2);
        // 준비 전 깨우면 확인만 하고 다시 잔다.
        h.thread().unpark();
        std::thread::sleep(Duration::from_millis(100));
        assert!(!h.is_finished());
        flag.store(true, Ordering::Release);
        h.thread().unpark();
        h.join().unwrap();
    }

    #[test]
    fn rotate_shifts_files() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join(FILE_NAME);
        std::fs::write(&p, "a").unwrap();
        rotate(&p);
        assert!(!p.exists());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("debug.1.jsonl")).unwrap(),
            "a"
        );
    }
}
