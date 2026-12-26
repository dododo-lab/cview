//! 채팅 메시지 → 화면 DTO 변환 비용 재기(성능 측정용, 앱에는 들어가지 않는다) — 34차.
//!
//! 실제 치지직 93101 모양 프레임(`parse_probe` 와 같은 모양: 활동 배지·구독 배지·5개마다 이모티콘)을 파싱한
//! 메시지 10개를 `ChatEventDto::from_engine` 으로 바꾸는 비용(채팅 이벤트마다 도는 경로)과, 이어서 JSON 으로
//! 직렬화하는 비용(Tauri emit 이 하는 일)을 잰다. 메시지당 할당 횟수도 함께 찍는다.
//!
//! `cargo run --release -p cview-app --example chat_dto_probe`
//!
//! 출력: `이름  median  X.XXXms  min  Y.YYYms` (perf-gate 형식, 10개 묶음 1000번 시간) + `allocs/msg` 줄.
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use cview_app::dto::ChatEventDto;
use cview_chat::{ChatEngineEvent, ChatEvent, ChatMessageParser};
use cview_core::models::chat::ChatMessage;

/// 할당 횟수를 세는 전역 할당기.
struct Counting;
static ALLOCS: AtomicU64 = AtomicU64::new(0);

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

fn frame(n: usize) -> String {
    let one = |i: usize| {
        let profile = serde_json::json!({"userIdHash": format!("hash{i:032}"), "nickname": format!("시청자{i}"), "profileImageUrl": "https://nng-phinf.pstatic.net/MjAyMzEy/profile.png", "userRoleCode": "common_user", "badge": {"imageUrl": "https://ssl.pstatic.net/static/nng/glive/badge/manager.png"}, "title": {"name": "열혈", "color": "#FFAA00"}, "verifiedMark": false, "activityBadges": [{"badgeNo": 1, "badgeId": "subscription", "imageUrl": "https://ssl.pstatic.net/static/nng/glive/badge/sub.png", "activated": true}, {"badgeNo": 2, "badgeId": "donation", "imageUrl": "https://ssl.pstatic.net/static/nng/glive/badge/don.png", "activated": true}], "streamingProperty": {"realTimeDonationRanking": {"badge": null}, "subscription": {"accumulativeMonth": 3, "tier": 1, "badge": {"imageUrl": "https://x/sub.png"}}, "nicknameColor": {"colorCode": "CC000"}}});
        let extras = serde_json::json!({"chatType": "STREAMING", "osType": "PC", "extraToken": "abcdefghijklmnopqrstuvwxyz0123456789", "streamingChannelId": "abcdef0123456789", "emojis": if i.is_multiple_of(5) { serde_json::json!({"d_1": "https://ssl.pstatic.net/static/nng/glive/icon/d_1.png"}) } else { serde_json::json!({}) }});
        serde_json::json!({"svcid": "game", "cid": "N1abcd", "mbrCnt": 1234, "uid": format!("hash{i:032}"), "profile": profile.to_string(), "msg": format!("채팅 메시지 {i} ㅋㅋㅋㅋ 가나다라 {{:d_1:}}"), "msgTypeCode": 1, "msgStatusType": "NORMAL", "extras": extras.to_string(), "ctime": 1731700000000i64 + i as i64, "utime": 1731700000000i64 + i as i64, "msgTid": null, "msgTime": 1731700000000i64 + i as i64})
    };
    serde_json::json!({"svcid": "game", "ver": "1", "cmd": 93101, "tid": null, "cid": "N1abcd", "bdy": (0..n).map(one).collect::<Vec<_>>()}).to_string()
}

fn messages(n: usize) -> Vec<ChatMessage> {
    let events = ChatMessageParser::new().parse_events(&frame(n)).unwrap();
    events
        .into_iter()
        .find_map(|e| match e {
            ChatEvent::Messages(list) => Some(list),
            _ => None,
        })
        .expect("93101 프레임은 메시지 이벤트를 낸다")
}

fn bench(name: &str, iters: usize, mut f: impl FnMut()) {
    for _ in 0..iters / 10 {
        f();
    }
    let mut times: Vec<f64> = (0..7)
        .map(|_| {
            let s = Instant::now();
            for _ in 0..iters {
                f();
            }
            s.elapsed().as_secs_f64() * 1e3
        })
        .collect();
    times.sort_by(f64::total_cmp);
    println!(
        "{name:<34} median {:>9.3}ms  min {:>9.3}ms",
        times[times.len() / 2],
        times[0]
    );
}

fn main() {
    let n = 10;
    let event = ChatEngineEvent::NewMessages(messages(n).into());
    assert_eq!(
        match &event {
            ChatEngineEvent::NewMessages(l) => l.len(),
            _ => 0,
        },
        n
    );

    let before = ALLOCS.load(Ordering::Relaxed);
    let dto = std::hint::black_box(ChatEventDto::from_engine(&event));
    let dto_allocs = ALLOCS.load(Ordering::Relaxed) - before;
    let before = ALLOCS.load(Ordering::Relaxed);
    let json = std::hint::black_box(serde_json::to_string(&dto).unwrap());
    let json_allocs = ALLOCS.load(Ordering::Relaxed) - before;
    drop(dto);
    println!(
        "allocs/msg  dto {:.1}  json {:.1}  (json {} B / {n} msgs)",
        dto_allocs as f64 / n as f64,
        json_allocs as f64 / n as f64,
        json.len()
    );

    bench("chat dto 10 msgs (x1000)", 1000, || {
        std::hint::black_box(ChatEventDto::from_engine(std::hint::black_box(&event)));
    });
    bench("chat dto+json 10 msgs (x1000)", 1000, || {
        let dto = ChatEventDto::from_engine(std::hint::black_box(&event));
        std::hint::black_box(serde_json::to_string(&dto).unwrap());
    });
}
