//! VOD 캐시 조회·구독 사본 반영 측정(성능 측정용, 앱에는 들어가지 않는다).
//!
//! `cargo run --release -p cview-persistence --example vod_cache_probe -- <경우> [크기] [반복]`
//!
//! - `fetch [전체 행]`: 문서의 합성 재현 — 가장 오래된 정확 일치(`channel-a`) 100행, 가장 최신의 부분 일치(`channel-ab`)
//!   600행, 나머지는 다른 태그. `fetch_cached_vods("channel-a", 40)`. **앱은 이 함수를 부르지 않는다**(테스트만) — 조회
//!   모양 비교용이다.
//! - `subs-read [채널 수]`: 앱 경로 — 계정 둘(UUID 범위, 길이가 같아 서로 접두어가 되지 않는다)에 채널마다 24행씩.
//!   `fetch_subscription_vods(계정 A, 24)`(계정마다 한 번 읽는다).
//! - `subs-apply [채널 수]`: 앱 경로 — 같은 사본에 채널마다 page 0(새 영상 12개 + 기존 최신 12개)을 반영한다
//!   (`apply_subscription_vod_pages`, 팔로잉 목록 있음). 반복마다 새 메모리 DB 에 다시 채우고 반영만 잰다.
//! - `subs-sql [채널] [반복] [다중 태그 %]`: 구독 읽기 SQL 변형 세 가지(예전 instr+Rust 재확인·지금 정확 토큰 SQL·
//!   `sources = ?1` 빠른 통과)를 같은 DB 에서 번갈아 잰다 — 조회 단계만이며 결과 행 수·해시가 같아야 한다.
//! - `plan`: 번들 SQLite 버전과 예전·지금 조회 SQL 의 `EXPLAIN QUERY PLAN`(같은 표 정의를 새 메모리 DB 에 만든다).
//!
//! 출력: 중앙값·p95(ms)와 결과의 FNV-1a 해시(변경 전후 같은지 견준다). 공개 API 만 써서 기준 커밋(0e30837)에도
//! 그대로 붙여 돌릴 수 있다.

use std::collections::{BTreeMap, HashSet};
use std::time::Instant;

use chrono::TimeZone;
use cview_persistence::DataStore;
use cview_persistence::models::{CachedVod, CachedVodData};
use cview_persistence::store::vod_cache::SubscriptionVodPage;
use cview_persistence::time::Date;

const PER_CHANNEL: usize = 24;
const SCOPE_A: &str = "6F9619FF-8B86-D011-B42D-00C04FC964FF";
const SCOPE_B: &str = "6F9619FF-8B86-D011-B42D-00C04FC964FA";

fn fnv1a(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn stats(mut v: Vec<f64>) -> (f64, f64) {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p95 = v[((v.len() as f64 * 0.95).ceil() as usize)
        .saturating_sub(1)
        .min(v.len() - 1)];
    (v[v.len() / 2], p95)
}

fn base() -> Date {
    chrono::Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap()
}

fn vod(
    no: i64,
    sources: &[&str],
    channel: Option<&str>,
    published_min: Option<i64>,
) -> CachedVodData {
    let mut v = CachedVodData::new(no, format!("VOD {no}"));
    v.duration = 600;
    v.read_count = no % 1000;
    v.publish_date = published_min.map(|m| base() + chrono::Duration::minutes(m));
    v.channel_id = channel.map(str::to_string);
    v.channel_name = channel.map(|c| format!("{c} 이름"));
    v.content_hash = format!("h{no}");
    v.sources = sources.iter().map(|s| s.to_string()).collect();
    v.fetched_at = base();
    v
}

fn fetch_case(total: usize, reps: usize) {
    let s = DataStore::open_in_memory().unwrap();
    let mut items = Vec::with_capacity(total);
    for i in 0..100_i64 {
        items.push(vod(i + 1, &["channel-a"], None, Some(i)));
    }
    for i in 0..600_i64 {
        items.push(vod(100_000 + i, &["channel-ab"], None, Some(1_000_000 + i)));
    }
    let rest = total.saturating_sub(700);
    for i in 0..rest as i64 {
        let tag = format!("channel-z{}", i % 97);
        items.push(vod(
            1_000_000 + i,
            &[tag.as_str()],
            None,
            Some(100 + i % 900_000),
        ));
    }
    for chunk in items.chunks(5_000) {
        s.upsert_cached_vods(chunk).unwrap();
    }
    let run = || s.fetch_cached_vods("channel-a", 40).unwrap();
    let first = run();
    let ids: Vec<String> = first.iter().map(|v| v.video_no.to_string()).collect();
    let mut times = Vec::new();
    for _ in 0..reps {
        let t = Instant::now();
        std::hint::black_box(run());
        times.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    let (med, p95) = stats(times);
    println!(
        "fetch rows={total} returned={} first={} last={} median {med:.3}ms p95 {p95:.3}ms hash {:016x}",
        first.len(),
        ids.first().map(String::as_str).unwrap_or("-"),
        ids.last().map(String::as_str).unwrap_or("-"),
        fnv1a(&ids.join(","))
    );
    println!(
        "fetch candidates: substring(instr)={} exact-token={} (합성 입력 — 예전 경로는 첫 쿼리 200행 + 다시 읽기 700행을 풀고, 지금은 40행)",
        700, 100
    );
}

fn tag(scope: &str) -> String {
    CachedVod::subscription_tag(scope).unwrap()
}

/// 계정 A·B 에 채널마다 24행. A 의 videoNo 는 채널 c 에서 c*1000 + k(k 클수록 최신).
fn seed_subscriptions(s: &DataStore, channels: usize) {
    let (a, b) = (tag(SCOPE_A), tag(SCOPE_B));
    let mut items = Vec::new();
    for c in 0..channels as i64 {
        let ch = format!("ch{c}");
        for k in 0..PER_CHANNEL as i64 {
            items.push(vod(
                c * 1000 + k,
                &[a.as_str()],
                Some(&ch),
                Some(c * 10 + k * 60),
            ));
            items.push(vod(
                50_000_000 + c * 1000 + k,
                &[b.as_str()],
                Some(&ch),
                Some(c * 10 + k * 60),
            ));
        }
    }
    for chunk in items.chunks(5_000) {
        s.upsert_cached_vods(chunk).unwrap();
    }
}

fn subs_hash(s: &DataStore) -> (usize, u64) {
    let rows: BTreeMap<String, Vec<i64>> = s
        .fetch_subscription_vods(&tag(SCOPE_A), PER_CHANNEL)
        .unwrap()
        .into_iter()
        .map(|(k, v)| (k, v.iter().map(|x| x.video_no).collect()))
        .collect();
    let n = rows.values().map(Vec::len).sum();
    (n, fnv1a(&format!("{rows:?}")))
}

fn subs_read_case(channels: usize, reps: usize) {
    let s = DataStore::open_in_memory().unwrap();
    seed_subscriptions(&s, channels);
    let a = tag(SCOPE_A);
    let mut times = Vec::new();
    std::hint::black_box(s.fetch_subscription_vods(&a, PER_CHANNEL).unwrap());
    for _ in 0..reps {
        let t = Instant::now();
        std::hint::black_box(s.fetch_subscription_vods(&a, PER_CHANNEL).unwrap());
        times.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    let (med, p95) = stats(times);
    let (n, h) = subs_hash(&s);
    println!(
        "subs-read channels={channels} table_rows={} returned={n} median {med:.3}ms p95 {p95:.3}ms hash {h:016x}",
        s.table_row_count("CachedVOD").unwrap()
    );
}

fn pages(channels: usize) -> Vec<SubscriptionVodPage> {
    (0..channels as i64)
        .map(|c| {
            let ch = format!("ch{c}");
            // 새 영상 12개(더 최신) + 기존 최신 12개(k = 12..24).
            let mut items: Vec<CachedVodData> = (0..12)
                .map(|n| {
                    vod(
                        c * 1000 + 100 + n,
                        &[],
                        Some(&ch),
                        Some(c * 10 + 10_000 + n),
                    )
                })
                .collect();
            items
                .extend((12..24).map(|k| vod(c * 1000 + k, &[], Some(&ch), Some(c * 10 + k * 60))));
            SubscriptionVodPage::new(ch, 0, items)
        })
        .collect()
}

fn subs_apply_case(channels: usize, reps: usize) {
    let a = tag(SCOPE_A);
    let pages = pages(channels);
    let followed: HashSet<String> = (0..channels).map(|c| format!("ch{c}")).collect();
    let mut times = Vec::new();
    let mut last = None;
    for rep in 0..=reps {
        let s = DataStore::open_in_memory().unwrap();
        seed_subscriptions(&s, channels);
        let t = Instant::now();
        let changed = s
            .apply_subscription_vod_pages(&a, &pages, Some(&followed), PER_CHANNEL)
            .unwrap();
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        if rep > 0 {
            times.push(ms);
        }
        last = Some((s, changed));
    }
    let (s, changed) = last.unwrap();
    let (med, p95) = stats(times);
    let (n, h) = subs_hash(&s);
    println!(
        "subs-apply channels={channels} changed={changed} kept={n} table_rows={} median {med:.3}ms p95 {p95:.3}ms hash {h:016x}",
        s.table_row_count("CachedVOD").unwrap()
    );
}

fn plan_case() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    // schema.rs `V2_USER_SCHEMA_V1_SQL` 의 CachedVOD 정의 그대로.
    conn.execute_batch(
        "CREATE TABLE CachedVOD (
            id INTEGER PRIMARY KEY, videoNo INTEGER NOT NULL UNIQUE, videoId TEXT,
            videoTitle TEXT NOT NULL, thumbnailImageURL TEXT, duration INTEGER NOT NULL,
            readCount INTEGER NOT NULL, publishDate TIMESTAMP, channelId TEXT, channelName TEXT,
            channelImageURL TEXT, contentHash TEXT NOT NULL, sources TEXT NOT NULL,
            fetchedAt TIMESTAMP NOT NULL);
         CREATE INDEX CachedVOD_fetchedAt ON CachedVOD(fetchedAt);",
    )
    .unwrap();
    let version: String = conn
        .query_row("SELECT sqlite_version()", [], |r| r.get(0))
        .unwrap();
    println!("plan sqlite_version {version} (rusqlite bundled)");
    let order = "ORDER BY publishDate IS NULL, publishDate DESC, fetchedAt DESC, videoNo DESC";
    let exact = "instr(sources, ?1) > 0 AND instr(',' || sources || ',', ',' || ?1 || ',') > 0";
    let queries = [
        (
            "old fetch",
            format!("SELECT id FROM CachedVOD WHERE instr(sources, ?1) > 0 {order} LIMIT 200"),
        ),
        (
            "old fetch refetch",
            format!("SELECT id FROM CachedVOD WHERE instr(sources, ?1) > 0 {order}"),
        ),
        (
            "new fetch",
            format!("SELECT id FROM CachedVOD WHERE {exact} {order} LIMIT 40"),
        ),
        (
            "old subscription",
            "SELECT id FROM CachedVOD WHERE instr(sources, ?1) > 0 ORDER BY id ASC".to_string(),
        ),
        (
            "new subscription",
            format!("SELECT id FROM CachedVOD WHERE {exact} ORDER BY id ASC"),
        ),
    ];
    for (name, sql) in queries {
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let rows: Vec<String> = stmt
            .query_map(["channel-a"], |r| r.get::<_, String>(3))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        println!("plan {name:18} {}", rows.join(" | "));
    }
}

/// `subscription_rows` 의 SQL 변형 세 가지를 같은 메모리 DB 에서 번갈아 잰다(앱 경로의 조회 단계만 떼어 냄).
/// 행은 열 14개를 모두 읽어 `Value` 로 풀고(앱의 행 해석 비용과 같은 몫), 예전 변형만 Rust 토큰 재확인을 더 한다.
/// `multi_pct` 는 계정 A 행 가운데 `sources` 에 다른 계정 태그가 함께 붙은(CSV 2개) 행의 비율(%).
fn subs_sql_case(channels: usize, reps: usize, multi_pct: usize) {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE CachedVOD (
            id INTEGER PRIMARY KEY, videoNo INTEGER NOT NULL UNIQUE, videoId TEXT,
            videoTitle TEXT NOT NULL, thumbnailImageURL TEXT, duration INTEGER NOT NULL,
            readCount INTEGER NOT NULL, publishDate TIMESTAMP, channelId TEXT, channelName TEXT,
            channelImageURL TEXT, contentHash TEXT NOT NULL, sources TEXT NOT NULL,
            fetchedAt TIMESTAMP NOT NULL);
         CREATE INDEX CachedVOD_fetchedAt ON CachedVOD(fetchedAt);",
    )
    .unwrap();
    let (a, b) = (tag(SCOPE_A), tag(SCOPE_B));
    let both = format!("{b},{a}");
    {
        let tx = conn.unchecked_transaction().unwrap();
        let mut ins = tx
            .prepare(
                "INSERT INTO CachedVOD (videoNo, videoId, videoTitle, thumbnailImageURL, duration, readCount,
                 publishDate, channelId, channelName, channelImageURL, contentHash, sources, fetchedAt)
                 VALUES (?1, ?2, ?3, ?4, 600, 10, ?5, ?6, ?7, ?8, ?9, ?10, ?5)",
            )
            .unwrap();
        let mut n = 0usize;
        for c in 0..channels as i64 {
            for k in 0..PER_CHANNEL as i64 {
                for (no, src) in [(c * 1000 + k, &a), (50_000_000 + c * 1000 + k, &b)] {
                    let src = if src == &a && n % 100 < multi_pct {
                        &both
                    } else {
                        src
                    };
                    if src != &b {
                        n += 1;
                    }
                    ins.execute(rusqlite::params![
                        no,
                        format!("vid-{no}"),
                        format!("제목 {no} — 다시보기"),
                        format!("https://img.example/{no}.jpg"),
                        1_700_000_000 + c * 10 + k * 60,
                        format!("ch{c}"),
                        format!("채널 {c}"),
                        format!("https://img.example/ch{c}.jpg"),
                        format!("{no:016x}"),
                        src,
                    ])
                    .unwrap();
                }
            }
        }
        drop(ins);
        tx.commit().unwrap();
    }
    let cols = "id, videoNo, videoId, videoTitle, thumbnailImageURL, duration, readCount, publishDate, \
                channelId, channelName, channelImageURL, contentHash, sources, fetchedAt";
    let exact = "instr(sources, ?1) > 0 AND instr(',' || sources || ',', ',' || ?1 || ',') > 0";
    let variants = [
        (
            "old(instr+Rust)",
            format!("SELECT {cols} FROM CachedVOD WHERE instr(sources, ?1) > 0 ORDER BY id ASC"),
            true,
        ),
        (
            "now(exact SQL)",
            format!("SELECT {cols} FROM CachedVOD WHERE {exact} ORDER BY id ASC"),
            false,
        ),
        (
            "eq-fast(=?1 OR exact)",
            format!("SELECT {cols} FROM CachedVOD WHERE sources = ?1 OR ({exact}) ORDER BY id ASC"),
            false,
        ),
    ];
    let run = |sql: &str, rust_filter: bool| -> (usize, u64) {
        let mut stmt = conn.prepare_cached(sql).unwrap();
        let mut rows = stmt.query([a.as_str()]).unwrap();
        let (mut n, mut h) = (0usize, 0u64);
        while let Some(r) = rows.next().unwrap() {
            let vals: Vec<rusqlite::types::Value> = (0..14).map(|i| r.get(i).unwrap()).collect();
            if rust_filter {
                let rusqlite::types::Value::Text(src) = &vals[12] else {
                    unreachable!()
                };
                if !src.split(',').any(|t| t == a) {
                    continue;
                }
            }
            let rusqlite::types::Value::Integer(no) = vals[1] else {
                unreachable!()
            };
            n += 1;
            h = h.wrapping_mul(31).wrapping_add(no as u64);
        }
        (n, h)
    };
    let mut times: Vec<Vec<f64>> = vec![Vec::new(); variants.len()];
    let mut results = vec![(0usize, 0u64); variants.len()];
    for (i, (_, sql, f)) in variants.iter().enumerate() {
        results[i] = run(sql, *f);
    }
    for rep in 0..reps {
        // 변형 순서를 반복마다 돌려 캐시·순서 효과를 나눈다.
        for j in 0..variants.len() {
            let i = (j + rep) % variants.len();
            let (_, sql, f) = &variants[i];
            let t = Instant::now();
            std::hint::black_box(run(sql, *f));
            times[i].push(t.elapsed().as_secs_f64() * 1000.0);
        }
    }
    for (i, (name, _, _)) in variants.iter().enumerate() {
        let (med, p95) = stats(times[i].clone());
        println!(
            "subs-sql channels={channels} multi={multi_pct}% variant={name} rows={} median {med:.3}ms p95 {p95:.3}ms hash {:016x}",
            results[i].0, results[i].1
        );
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let case = args.next().unwrap_or_else(|| "fetch".into());
    let size: Option<usize> = args.next().and_then(|s| s.parse().ok());
    let reps: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(15);
    match case.as_str() {
        "fetch" => fetch_case(size.unwrap_or(20_000), reps),
        "subs-read" => subs_read_case(size.unwrap_or(200), reps),
        "subs-apply" => subs_apply_case(size.unwrap_or(200), reps),
        "plan" => plan_case(),
        "subs-sql" => {
            let multi: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(0);
            subs_sql_case(size.unwrap_or(200), reps, multi)
        }
        _ => {
            eprintln!("경우: fetch | subs-read | subs-apply | plan | subs-sql");
            std::process::exit(2);
        }
    }
}
