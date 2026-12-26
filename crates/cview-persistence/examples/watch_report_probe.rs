//! 통계 기간 리포트 측정 — DB 읽기와 집계를 나눠 잰다(성능 측정용, 앱에는 들어가지 않는다).
//!
//! `cargo run --release -p cview-persistence --example watch_report_probe -- [행 수] [반복] [unique]`
//!
//! 메모리 DB 에 결정적인 합성 시청 기록을 넣는다(지금 시각 고정 2026-12-04 21:00 KST). 기록은 오래된 것부터 넣어
//! `id` 순서 = 시작 시각 순서다. 길이는 0초·5분·40분·1.5시간·3시간·7시간(자정·여러 시간 칸에 걸침)을 돌려 쓰고,
//! 카테고리 40개 + 없음·빈 값·글자 그대로의 "분류 없음", 채널 150개, 마지막 기록은 진행 중이다.
//!
//! 출력: 기간마다 `read`(전체 행 읽기 — 리포트와 같은 쿼리 모양), `build`(읽어 둔 행으로 `build_report` 만),
//! `report`(`DataStore::watch_report` = 읽기 + 집계)의 중앙값·p95(ms), 그리고 리포트 JSON 의 FNV-1a 해시를
//! 서울(고정 오프셋)과 뉴욕(서머타임) 달력으로 각각 찍는다. 해시는 변경 전후 출력이 같은지 견주는 데 쓴다.
//! `canon` 해시는 채널 순위에서 초·이름이 같은 채널끼리의 순서를 채널 ID 로 고정한 JSON 의 해시다 — 채널 집계는
//! `HashMap` 순회 순서를 따르므로 그런 동률의 순서는 실행마다 달라질 수 있다(앱 코드는 그대로, 측정 비교만 고정).
//! `ties` 는 상위 채널 목록 안에서 초·이름이 같은 이웃 쌍의 수다. 상위 15위 경계의 동률은 canon 으로도 못 고치므로
//! 전후 비교는 세 번째 인자 `unique`(채널마다 다른 이름 → 정렬이 전순서)로 낸 원래 해시를 쓴다.
//! 공개 API 만 써서 기준 커밋(0e30837)에도 그대로 붙여 돌릴 수 있다.

use std::sync::Arc;
use std::time::Instant;

use chrono::TimeZone;
use cview_persistence::DataStore;
use cview_persistence::models::watch_history::WatchHistory;
use cview_persistence::time::{Calendar, Date};
use cview_persistence::watch_report::{ReportPeriod, WatchReport, build_report};

const PERIODS: [&str; 5] = ["today", "7d", "30d", "90d", "all"];

fn fnv1a(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// 채널 동률 순서를 채널 ID 로 고정한 JSON 과, 상위 목록 안 동률 이웃 쌍의 수.
fn canon(r: &WatchReport) -> (String, usize) {
    let mut v = serde_json::to_value(r).unwrap();
    let chans = v["channels"].as_array_mut().unwrap();
    let key = |c: &serde_json::Value| {
        (
            c["seconds"].as_f64().unwrap(),
            c["name"].as_str().unwrap().to_string(),
            c["channelId"].as_str().unwrap().to_string(),
        )
    };
    let ties = chans
        .windows(2)
        .filter(|w| {
            let (a, b) = (key(&w[0]), key(&w[1]));
            a.0 == b.0 && a.1 == b.1
        })
        .count();
    chans.sort_by(|a, b| {
        let (a, b) = (key(a), key(b));
        b.0.partial_cmp(&a.0)
            .unwrap()
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    (serde_json::to_string(&v).unwrap(), ties)
}

fn stats(mut v: Vec<f64>) -> (f64, f64) {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p95 = v[((v.len() as f64 * 0.95).ceil() as usize)
        .saturating_sub(1)
        .min(v.len() - 1)];
    (v[v.len() / 2], p95)
}

fn time_ms<T>(reps: usize, mut f: impl FnMut() -> T) -> (f64, f64) {
    std::hint::black_box(f());
    let mut v = Vec::with_capacity(reps);
    for _ in 0..reps {
        let s = Instant::now();
        std::hint::black_box(f());
        v.push(s.elapsed().as_secs_f64() * 1000.0);
    }
    stats(v)
}

fn fixture(n: usize, now: Date, unique_names: bool) -> Vec<WatchHistory> {
    const LENS: [f64; 6] = [0.0, 300.0, 2400.0, 5400.0, 10800.0, 25200.0];
    (0..n)
        .map(|k| {
            // k = 0 이 가장 오래된 기록. 47분 간격(겹치는 시청도 생긴다), 끝 기록은 지금 7분 전에 시작.
            let back = (n - 1 - k) as i64 * 47 + 7;
            let start = now - chrono::Duration::minutes(back);
            let category = match k % 43 {
                40 => None,
                41 => Some(String::new()),
                42 => Some("분류 없음".to_string()),
                c => Some(format!("카테고리{c:02}")),
            };
            let mut r = WatchHistory::new(
                format!("ch{}", k % 150),
                if unique_names {
                    // 채널마다 다른 이름(앞에 채널 번호) — 이름이 바뀌는 흐름은 그대로 두고 채널 사이 이름 동률만 없앤다.
                    format!("채널{}-{}", k % 150, (k / 7) % 5)
                } else {
                    format!("채널{}", (k / 7) % 150)
                },
                None,
                category,
                start,
            );
            if k == n - 1 {
                // 진행 중 — 1분 전 체크포인트.
                r.duration = 360.0;
                r.updated_at = Some(now - chrono::Duration::seconds(60));
                r.ended_at = None;
            } else {
                let secs = LENS[(k * 7919) % LENS.len()];
                r.duration = secs;
                r.ended_at = Some(start + chrono::Duration::milliseconds((secs * 1000.0) as i64));
                r.updated_at = r.ended_at;
            }
            r
        })
        .collect()
}

fn main() {
    let mut args = std::env::args().skip(1);
    let n: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(20_000);
    let reps: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(15);
    // 세 번째 인자 `unique` — 채널 이름 동률이 없는 입력(정렬이 전순서라 리포트가 실행마다 같다; 전후 해시 비교용).
    let unique_names = args.next().as_deref() == Some("unique");
    let seoul = chrono::FixedOffset::east_opt(9 * 3600).unwrap();
    let now: Date = seoul
        .with_ymd_and_hms(2026, 12, 4, 21, 0, 0)
        .unwrap()
        .with_timezone(&chrono::Utc);
    let store = DataStore::open_in_memory().expect("open");
    store.set_calendar(Arc::new(seoul));
    store
        .insert_watch_history_rows(&fixture(n, now, unique_names))
        .expect("insert");
    println!(
        "rows {} reps {reps} names {}",
        store.table_row_count("WatchHistory").unwrap(),
        if unique_names { "unique" } else { "shared" }
    );
    let (read_med, read_p95) = time_ms(reps, || store.all_watch_history_rows().unwrap());
    println!("read           median {read_med:8.3}ms  p95 {read_p95:8.3}ms");
    let records = store.all_watch_history_rows().unwrap();
    let cal: &dyn Calendar = &seoul;
    for p in PERIODS {
        let period = ReportPeriod::parse(p).unwrap();
        let (b_med, b_p95) = time_ms(reps, || build_report(&records, period, now, cal));
        let (r_med, r_p95) = time_ms(reps, || store.watch_report(period, now).unwrap());
        let report = store.watch_report(period, now).unwrap();
        let seoul_hash = fnv1a(&serde_json::to_string(&report).unwrap());
        let (canon_json, ties) = canon(&report);
        println!(
            "{p:5} build median {b_med:8.3}ms p95 {b_p95:8.3}ms | report median {r_med:8.3}ms p95 {r_p95:8.3}ms | hash seoul {seoul_hash:016x}"
        );
        println!("{p:5} canon seoul {:016x} ties {ties}", fnv1a(&canon_json));
    }
    // 서머타임 달력(뉴욕) — 같은 행, 출력 해시만.
    store.set_calendar(Arc::new(chrono_tz::America::New_York));
    for p in PERIODS {
        let period = ReportPeriod::parse(p).unwrap();
        let report = store.watch_report(period, now).unwrap();
        let h = fnv1a(&serde_json::to_string(&report).unwrap());
        let (canon_json, ties) = canon(&report);
        println!(
            "{p:5} canon new_york {:016x} ties {ties}",
            fnv1a(&canon_json)
        );
        println!("{p:5} hash new_york {h:016x}");
    }
}
