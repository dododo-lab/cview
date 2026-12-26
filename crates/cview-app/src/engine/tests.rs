use cview_app_core::viewmodels::player::engine::LivePlayerEngine;
use cview_core::protocols::PlayerEngineProtocol;
use cview_player::coordinator::{CoordinatedEngine, HlsEngineControl};
use serde_json::json;
use url::Url;

use super::*;

fn engine() -> (WebViewHlsEngine, Arc<Mutex<Vec<String>>>) {
    let sent = Arc::new(Mutex::new(Vec::new()));
    let log = sent.clone();
    // 호출은 `setRate(1.0)` 꼴 표기로 비교한다(JsCall Display — 실행되지 않는 로그 표기).
    let sink: CommandSink = Arc::new(move |c: JsCall| log.lock().unwrap().push(c.to_string()));
    (
        WebViewHlsEngine::new(sink, HlsJsStreamingProfile::LowLatency, true),
        sent,
    )
}

fn parse(v: serde_json::Value) -> JsMessage {
    JsMessage::parse(&v, 0.0).unwrap().1
}

#[tokio::test]
async fn play_sends_load_source_script() {
    let (e, sent) = engine();
    e.play(&Url::parse("http://127.0.0.1:1234/a.m3u8").unwrap())
        .await
        .unwrap();
    let sent = sent.lock().unwrap();
    assert_eq!(sent[0], "setMatchWebV2Config(null)");
    assert_eq!(
        sent[1],
        r#"loadSource("http://127.0.0.1:1234/a.m3u8", "lowLatency", false, true, false, true)"#
    );
    assert_eq!(sent[2], "setVolume(1.0)");
}

/// 로컬 되감기는 `timeshift` 프로필로 싣고, 라이브 복귀(`play`)는 설정한 라이브 프로필로 돌아간다.
#[tokio::test]
async fn play_timeshift_loads_with_timeshift_profile() {
    let (e, sent) = engine();
    let ts = Url::parse("http://127.0.0.1:1234/_ts/s/index.m3u8?start=30.000").unwrap();
    e.play_timeshift(&ts).await.unwrap();
    e.play(&Url::parse("http://127.0.0.1:1234/a.m3u8").unwrap())
        .await
        .unwrap();
    let sent = sent.lock().unwrap();
    let loads: Vec<&String> = sent
        .iter()
        .filter(|s| s.starts_with("loadSource("))
        .collect();
    assert_eq!(
        loads[0],
        r#"loadSource("http://127.0.0.1:1234/_ts/s/index.m3u8?start=30.000", "timeshift", false, true, false, true)"#
    );
    assert!(loads[1].contains(r#""lowLatency""#), "{}", loads[1]);
}

#[tokio::test]
async fn view_model_settings_ride_on_next_load_source() {
    let (e, sent) = engine();
    e.set_streaming_profile(HlsJsStreamingProfile::WebParity);
    e.set_force_highest_quality(true);
    assert!(e.force_highest_quality());
    assert!(e.is_hlsjs());
    e.play(&Url::parse("http://127.0.0.1:1/b.m3u8").unwrap())
        .await
        .unwrap();
    let sent = sent.lock().unwrap();
    assert!(sent.contains(&"setLockTopLevel(true)".to_string()));
    assert!(
        sent.iter().any(|s| s
            == r#"loadSource("http://127.0.0.1:1/b.m3u8", "webParity", false, true, true, true)"#)
    );
    assert_eq!(e.effective_live_target_latency_seconds(), 2.0);
}

#[tokio::test]
async fn hevc_off_is_sent_before_every_load_source() {
    let (e, sent) = engine();
    // 기본(켬)은 페이지 기본값과 같아 보내지 않는다.
    e.set_hevc_enabled(true);
    assert!(sent.lock().unwrap().is_empty());
    e.set_hevc_enabled(false);
    e.set_hevc_enabled(false);
    assert_eq!(*sent.lock().unwrap(), vec!["setHevcEnabled(false)"]);
    sent.lock().unwrap().clear();
    e.play(&Url::parse("http://127.0.0.1:1/h.m3u8").unwrap())
        .await
        .unwrap();
    {
        let sent = sent.lock().unwrap();
        let off = sent.iter().position(|s| s == "setHevcEnabled(false)");
        let load = sent.iter().position(|s| s.starts_with("loadSource("));
        assert!(off.is_some() && off < load, "{sent:?}");
    }
    sent.lock().unwrap().clear();
    e.set_hevc_enabled(true);
    assert_eq!(*sent.lock().unwrap(), vec!["setHevcEnabled(true)"]);
}

#[test]
fn hidden_samples_are_actionable_only_with_precise_timers() {
    let (e, _) = engine();
    assert!(!e.latency_sample_is_actionable(), "지표 전에는 쓰지 않는다");
    let metrics = |hidden: bool, precise: bool| {
        parse(json!({"type":"metrics","data":{
            "currentTime": 10.0, "latency": 2.4, "hidden": hidden, "preciseTimers": precise
        }}))
    };
    e.handle_message(&metrics(false, false));
    assert!(e.latency_sample_is_actionable());
    // 가려진 페이지의 1초 정렬 타이머 값은 낡을 수 있다.
    e.handle_message(&metrics(true, false));
    assert!(!e.latency_sample_is_actionable());
    // 가려졌어도 정밀 타이머로 재생 중이면 보이는 창과 같이 보정한다.
    e.handle_message(&metrics(true, true));
    assert!(e.latency_sample_is_actionable());
}

#[tokio::test]
async fn latency_commands_are_gated_by_generation() {
    let (e, sent) = engine();
    assert!(e.hls().is_some());
    let stale = e.begin_latency_control_session();
    let current = e.begin_latency_control_session();
    assert!(!e.is_latency_control_session_current(stale));
    e.set_rate_for_latency(1.5, stale);
    e.seek_to_latency(3.0, stale);
    assert!(sent.lock().unwrap().is_empty());
    e.set_rate_for_latency(1.5, current);
    e.seek_to_latency(3.0, current);
    e.set_latency_owned_by_controller(true, current);
    e.set_controller_target_latency(4.5, current);
    // metrics 를 받기 전이면 적용 확인을 기다리지 않는다.
    assert!(e.set_rate_awaiting_application(1.0, current).await);
    assert!(!e.set_rate_awaiting_application(1.0, stale).await);
    let sent = sent.lock().unwrap();
    assert_eq!(
        *sent,
        vec![
            "setRate(1.5)",
            "seekToLatency(3.0)",
            "setLatencyOwnedByController(true)",
            "setControllerTargetLatency(4.5)",
            "setRate(1.0)",
        ]
    );
}

#[tokio::test]
async fn suspend_intent_survives_load_source() {
    let (e, sent) = engine();
    e.suspend_loading();
    assert!(e.is_suspend_intent_active());
    assert!(HlsEngineControl::is_loading_suspended(&e));
    sent.lock().unwrap().clear();
    e.play(&Url::parse("http://127.0.0.1:1/c.m3u8").unwrap())
        .await
        .unwrap();
    {
        let sent = sent.lock().unwrap();
        let load = sent
            .iter()
            .position(|s| s.starts_with("loadSource("))
            .unwrap();
        let suspend = sent.iter().position(|s| s == "suspendLoading()").unwrap();
        assert!(suspend > load, "정지는 loadSource 뒤에 다시 건다: {sent:?}");
    }
    e.resume_loading();
    assert!(!e.is_suspend_intent_active());
    sent.lock().unwrap().clear();
    e.play(&Url::parse("http://127.0.0.1:1/c.m3u8").unwrap())
        .await
        .unwrap();
    assert!(!sent.lock().unwrap().iter().any(|s| s == "suspendLoading()"));
}

#[tokio::test]
async fn policy_ceiling_wins_and_is_resent_on_play() {
    let (e, sent) = engine();
    e.set_user_quality_ceiling_height(1080);
    e.set_policy_quality_ceiling_height(720);
    e.set_managed_quality_caps(480, 0);
    e.set_managed_quality_caps(0, 0);
    assert_eq!(e.policy_quality_ceiling_height(), 720);
    e.play(&Url::parse("http://127.0.0.1:1/c.m3u8").unwrap())
        .await
        .unwrap();
    let sent = sent.lock().unwrap();
    assert_eq!(
        sent[..4],
        [
            "setAdaptiveCaps(1080, 0)",
            "setAdaptiveCaps(720, 0)",
            "setAdaptiveCaps(480, 0)",
            "setAdaptiveCaps(720, 0)",
        ]
    );
    let caps = sent
        .iter()
        .rposition(|s| s == "setAdaptiveCaps(720, 0)")
        .unwrap();
    let load = sent
        .iter()
        .position(|s| s.starts_with("loadSource("))
        .unwrap();
    assert!(caps > 3 && caps < load, "{sent:?}");
}

#[test]
fn user_ceiling_keeps_managed_caps() {
    let (e, sent) = engine();
    e.set_managed_quality_caps(480, 1500);
    e.set_user_quality_ceiling_height(0);
    e.set_user_quality_ceiling_height(1080);
    e.set_user_quality_ceiling_height(360);
    e.set_managed_quality_caps(0, 0);
    assert_eq!(
        *sent.lock().unwrap(),
        vec![
            "setAdaptiveCaps(480, 1500)",
            "setAdaptiveCaps(480, 1500)",
            "setAdaptiveCaps(480, 1500)",
            "setAdaptiveCaps(360, 1500)",
            "setAdaptiveCaps(360, 0)",
        ]
    );
}

#[test]
fn messages_drive_signals() {
    let (e, _) = engine();
    assert_eq!(
        e.handle_message(&parse(json!({"type":"ready","data":{}}))),
        None
    );
    assert!(e.snapshot().page_ready);
    assert_eq!(
        e.handle_message(&parse(
            json!({"type":"playStarted","data":{"muted":false,"volume":1}})
        )),
        Some(EngineSignal::Playing)
    );
    assert!(e.is_playing());
    assert_eq!(
        e.handle_message(&parse(
            json!({"type":"playbackState","data":{"state":"stalled"}})
        )),
        Some(EngineSignal::Buffering)
    );
    assert!(!e.is_playing());
    assert_eq!(
        e.handle_message(&parse(
            json!({"type":"playbackState","data":{"state":"playing"}})
        )),
        Some(EngineSignal::Playing)
    );
    e.handle_message(&parse(json!({"type":"metrics","data":{
        "currentTime": 12.5, "latency": 3.2, "seekableStart": 1.0, "seekableEnd": 20.0
    }})));
    assert_eq!(e.current_time(), 12.5);
    assert_eq!(e.seekable_range(), Some(1.0..=20.0));
    e.handle_message(&parse(json!({"type":"metrics","data":{
        "currentTime": 13.0, "bufferAheadSeconds": 4.5, "currentLevelBitrateBps": 6_000_000
    }})));
    let snap = e.snapshot();
    assert_eq!(
        snap.buffer_ahead_seconds, 4.5,
        "대역폭 코디네이터는 버퍼를 초로 받는다"
    );
    assert_eq!(snap.bitrate, 6_000_000.0);
    let fatal = e.handle_message(&parse(
        json!({"type":"fatalError","data":{"type":"networkError","details":"manifestLoadError"}}),
    ));
    assert_eq!(
        fatal,
        Some(EngineSignal::Fatal(
            "networkError: manifestLoadError".into()
        ))
    );
    assert!(e.is_in_error_state());
    e.reset_retries();
    assert!(!e.is_in_error_state());
}
