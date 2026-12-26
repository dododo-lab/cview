//! 썸네일 디스크 캐시(`ImageCache`) 시간 재기(성능 측정용, 앱에는 들어가지 않는다).
//!
//! `cargo run --release -p cview-persistence --example image_cache_probe -- [채워 둘 항목 수]`
//!
//! 임시 폴더에 항목을 채운 뒤, 한 화면 분량(60장)을 여러 번 다시 읽는 적중과 새 항목 넣기를 잰다.
//! 출력 줄 모양은 `perf_probe` 와 같다(`scripts/perf-gate.py` 가 읽는다).
use cview_persistence::hot_lru::ByteLru;
use cview_persistence::image_cache::{DEFAULT_CAP_BYTES, ImageCache, ImageKind, ImageMeta};
use std::time::Instant;

fn time<T>(name: &str, n: u32, mut f: impl FnMut() -> T) {
    let _ = f();
    let mut v = Vec::new();
    for _ in 0..n {
        let s = Instant::now();
        std::hint::black_box(f());
        v.push(s.elapsed().as_secs_f64() * 1000.0);
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "{name:32} median {:8.3}ms  min {:8.3}ms",
        v[v.len() / 2],
        v[0]
    );
}

fn main() {
    let entries: usize = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(5_000);
    let dir = std::env::temp_dir().join(format!("cview-image-cache-probe-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let cache = ImageCache::open(&dir, DEFAULT_CAP_BYTES).expect("open");
    let meta = ImageMeta {
        content_type: "image/jpeg".into(),
        ..ImageMeta::default()
    };
    let blob = vec![0x5au8; 24 * 1024];
    let url = |i: usize| format!("https://livecloud-thumb.akamaized.net/probe/{i}/image_480.jpg");
    let base_ms: i64 = 1_700_000_000_000;
    for i in 0..entries {
        cache
            .put(&url(i), ImageKind::Live, &meta, &blob, base_ms + i as i64)
            .expect("put");
    }
    println!("entries {entries}");
    // 같은 화면 60장을 다시 읽는다 — 시각은 실제처럼 조금씩만 흐른다.
    let mut clock = base_ms + entries as i64;
    time("get 60 hits (same screen)", 30, || {
        for i in 0..60 {
            clock += 5;
            std::hint::black_box(cache.get(&url(i), clock).expect("get"));
        }
    });
    let mut next = entries;
    time("put 20 new", 15, || {
        for _ in 0..20 {
            next += 1;
            clock += 5;
            cache
                .put(&url(next), ImageKind::Live, &meta, &blob, clock)
                .expect("put");
        }
    });
    time("mark_fresh 20", 15, || {
        for i in 0..20 {
            clock += 5;
            cache.mark_fresh(&url(i), clock).expect("mark_fresh");
        }
    });
    // 주소 만들기 비용을 빼려고 미리 만든다.
    let urls: Vec<String> = (0..2100).map(url).collect();
    time("key 60 urls", 30, || {
        for u in &urls[..60] {
            std::hint::black_box(ImageCache::key(u));
        }
    });
    let _ = std::fs::remove_dir_all(&dir);

    // 앱 메모리 이미지 표(`image_service` 의 16 MiB LRU) — 8 KiB 아바타·썸네일 2000장으로 가득 찬 상태.
    let mut hot: ByteLru<std::sync::Arc<Vec<u8>>> = ByteLru::default();
    let small = std::sync::Arc::new(vec![0u8; 8 * 1024]);
    let cap = 16 * 1024 * 1024;
    for u in urls.iter().take(2000) {
        hot.put(u, small.clone(), small.len(), 2 * 1024 * 1024, cap);
    }
    // 표 곳곳에 흩어진 항목을 한 화면만큼 다시 읽는다(769 는 2000 과 서로소라 모든 자리를 돈다).
    let mut probe_i = 0usize;
    time("hot get 60 hits (2000 entries)", 30, || {
        for _ in 0..60 {
            probe_i = (probe_i + 769) % 2000;
            std::hint::black_box(hot.get(&urls[probe_i]));
        }
    });
    let mut hot_next = 2000usize;
    time("hot put 20 new (full)", 30, || {
        for _ in 0..20 {
            hot_next += 1;
            let u = url(hot_next);
            hot.put(&u, small.clone(), small.len(), 2 * 1024 * 1024, cap);
        }
    });
    println!("hot entries {} bytes {}", hot.len(), hot.bytes());
}
