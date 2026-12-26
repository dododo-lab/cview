//! 채팅 엔진 수신 경로 시간 재기(성능 측정용, 앱에는 들어가지 않는다) — 실제 치지직 93101 모양 프레임을 미리 파싱해 두고,
//! 엔진이 받은 메시지를 디듑·버퍼(500 + 여유)에 넣고 새 메시지 이벤트로 내보내는 데(`append_messages`) 드는 메시지당 시간과
//! 할당 수를 잰다. 소비자처럼 이벤트를 꺼내 버리는 비용도 넣는다.
//!
//! 36차: 버퍼에 넣으며 메시지를 통째로 복제하던 것·배치 안 디듑용 id 복제를 없앴다. 필터·차단이 켜져 있을 때 채팅 처리가
//! 통과한 메시지를 복제하던 것(`filter_messages`)과 빌려 읽는 것(`visible_messages`)도 함께 잰다.
//! 37차: 금지어(키워드 필터)가 켜졌을 때 본문 소문자 복사를 건너뛰는 판정도 잰다.
//!
//! `cargo run --release -p cview-chat --example engine_probe`
use cview_chat::{
    ChatEngine, ChatEngineConfiguration, ChatEvent, ChatMessageParser, ChatModerationService,
};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

/// 할당 횟수를 세는 전역 할당자(측정용).
struct Counting;
static ALLOCS: AtomicUsize = AtomicUsize::new(0);
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}
#[global_allocator]
static GLOBAL: Counting = Counting;

/// `parse_probe` 와 같은 모양의 프레임 — 메시지마다 시각이 달라 id 가 겹치지 않는다.
fn frame(start: usize, n: usize) -> String {
    let one = |i: usize| {
        let profile = serde_json::json!({"userIdHash": format!("hash{i:032}"), "nickname": format!("시청자{i}"), "profileImageUrl": "https://nng-phinf.pstatic.net/MjAyMzEy/profile.png", "userRoleCode": "common_user", "badge": null, "title": null, "verifiedMark": false, "activityBadges": [{"badgeNo": 1, "badgeId": "subscription", "imageUrl": "https://ssl.pstatic.net/static/nng/glive/badge/sub.png", "activated": true}], "streamingProperty": {"realTimeDonationRanking": {"badge": null}, "subscription": {"accumulativeMonth": 3, "tier": 1, "badge": {"imageUrl": "https://x/sub.png"}}, "nicknameColor": {"colorCode": "CC000"}}});
        let extras = serde_json::json!({"chatType": "STREAMING", "osType": "PC", "extraToken": "abcdefghijklmnopqrstuvwxyz0123456789", "streamingChannelId": "abcdef0123456789", "emojis": if i.is_multiple_of(5) { serde_json::json!({"d_1": "https://ssl.pstatic.net/static/nng/glive/icon/d_1.png"}) } else { serde_json::json!({}) }});
        serde_json::json!({"svcid": "game", "cid": "N1abcd", "mbrCnt": 1234, "uid": format!("hash{i:032}"), "profile": profile.to_string(), "msg": format!("채팅 메시지 {i} ㅋㅋㅋㅋ 가나다라 {{:d_1:}}"), "msgTypeCode": 1, "msgStatusType": "NORMAL", "extras": extras.to_string(), "ctime": 1731700000000i64 + i as i64, "utime": 1731700000000i64 + i as i64, "msgTid": null, "msgTime": 1731700000000i64 + i as i64})
    };
    serde_json::json!({"svcid": "game", "ver": "1", "cmd": 93101, "tid": null, "cid": "N1abcd", "bdy": (start..start + n).map(one).collect::<Vec<_>>()}).to_string()
}

fn main() {
    let parser = ChatMessageParser::new();
    const PER_FRAME: usize = 10;
    const FRAMES: usize = 2000;
    let parsed: Vec<Vec<ChatEvent>> = (0..FRAMES)
        .map(|f| {
            parser
                .parse_events(&frame(f * PER_FRAME, PER_FRAME))
                .unwrap()
        })
        .collect();
    assert!(matches!(parsed[0][0], ChatEvent::Messages(ref m) if m.len() == PER_FRAME));
    let total = FRAMES * PER_FRAME;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let _guard = rt.enter();

    let run = |events: Vec<Vec<ChatEvent>>| -> (f64, usize, usize) {
        let engine = ChatEngine::new(ChatEngineConfiguration::new("probe", "token"));
        let stream = engine.events();
        let allocs = ALLOCS.load(Ordering::Relaxed);
        let s = Instant::now();
        let mut delivered = 0;
        for frame in events {
            engine.ingest_events_for_probe(frame);
            while let Some(ev) = stream.try_recv() {
                if let cview_chat::ChatEngineEvent::NewMessages(m) = &ev {
                    delivered += m.len();
                }
                std::hint::black_box(ev);
            }
        }
        let us = s.elapsed().as_secs_f64() * 1e6 / total as f64;
        let a = ALLOCS.load(Ordering::Relaxed) - allocs;
        // 버퍼 상한(500 + 여유 256)이 지켜지는지 함께 본다.
        assert!(engine.messages().len() <= 500 + 256);
        (us, a, delivered)
    };

    // 예열
    run(parsed.clone());
    let mut best = f64::MAX;
    let mut allocs = 0;
    let mut runs = Vec::with_capacity(7);
    for _ in 0..7 {
        let input = parsed.clone();
        let (us, a, delivered) = run(input);
        assert_eq!(delivered, total, "새 메시지가 빠졌다");
        runs.push(us);
        if us < best {
            best = us;
            allocs = a;
        }
    }
    println!(
        "engine ingest {total} msgs ({PER_FRAME}/frame): {best:.3} µs/msg, {:.1} allocs/msg",
        allocs as f64 / total as f64
    );
    // 성능 게이트용(perf-gate.py _MEDIAN 형식) — µs/msg 는 곧 메시지 1000개당 ms.
    print_median("engine ingest (per 1000 msgs)", &mut runs);

    // 필터·차단이 켜진 채팅 처리 — 한 사람을 차단해 두고 배치마다 통과한 메시지를 고른다.
    let batches: Vec<Vec<cview_core::models::chat::ChatMessage>> = parsed
        .iter()
        .map(|f| match &f[0] {
            ChatEvent::Messages(m) => m.clone(),
            _ => unreachable!(),
        })
        .collect();
    let svc = ChatModerationService::default();
    svc.block_user("hash00000000000000000000000000000003");
    let measure = |label: &str, f: &dyn Fn(&[cview_core::models::chat::ChatMessage]) -> usize| {
        let mut best = f64::MAX;
        let mut allocs = 0;
        let mut runs = Vec::with_capacity(7);
        for _ in 0..7 {
            let a0 = ALLOCS.load(Ordering::Relaxed);
            let s = Instant::now();
            let mut kept = 0;
            for b in &batches {
                kept += f(b);
            }
            let us = s.elapsed().as_secs_f64() * 1e6 / total as f64;
            assert_eq!(kept, total - 1);
            runs.push(us);
            if us < best {
                best = us;
                allocs = ALLOCS.load(Ordering::Relaxed) - a0;
            }
        }
        println!(
            "moderation {label}: {best:.3} µs/msg, {:.1} allocs/msg",
            allocs as f64 / total as f64
        );
        print_median(&format!("moderation {label} (per 1000 msgs)"), &mut runs);
    };
    measure("filter_messages(복제)", &|b| {
        std::hint::black_box(svc.filter_messages(b)).len()
    });
    measure("visible_messages(빌림)", &|b| {
        std::hint::black_box(svc.visible_messages(b)).len()
    });
    // 37차: 금지어(키워드 필터)를 켠 채팅 처리 — 예전엔 메시지마다 본문을 소문자 새 문자열로 만들었다.
    svc.set_keyword_filter(vec!["광고".into(), "SPAM".into(), "도배".into()], true);
    measure("visible_messages(금지어)", &|b| {
        std::hint::black_box(svc.visible_messages(b)).len()
    });
}

/// perf-gate.py 가 읽는 형식("이름   median 1.234ms  min 1.000ms")으로 한 줄 — 값은 µs/msg(= 메시지 1000개당 ms).
fn print_median(label: &str, runs: &mut [f64]) {
    runs.sort_by(|a, b| a.total_cmp(b));
    let median = runs[runs.len() / 2];
    println!("{label}   median {median:.4}ms  min {:.4}ms", runs[0]);
}
