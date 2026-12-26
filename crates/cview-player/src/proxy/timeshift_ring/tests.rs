//! 인메모리 링 녹화기 단위 테스트 — 재생목록 파싱·정규화 키·링 축출·재생목록 생성·불연속/init·시작 위치·LL 파트 조립·직접 받기.

use super::*;

const DIR: &str = "https://video.pstatic.net/live/abc";

fn cfg(max_duration: f64) -> TimeshiftRecordingConfig {
    TimeshiftRecordingConfig {
        max_duration,
        budget_limit_bytes: 256 * 1024 * 1024,
    }
}

fn u(path: &str) -> Url {
    Url::parse(&format!("{DIR}/{path}")).unwrap()
}

fn list_url() -> Url {
    u("list.m3u8?hdnts=t1")
}

/// `first..first+count` 세그먼트(길이 `dur`)와 init 하나짜리 미디어 재생목록.
fn playlist(first: i64, count: i64, init: &str, dur: f64) -> String {
    let mut s = format!(
        "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:{first}\n#EXT-X-MAP:URI=\"{init}?hdnts=t1\"\n"
    );
    for seq in first..first + count {
        s.push_str(&format!(
            "#EXT-X-PROGRAM-DATE-TIME:2026-12-08T00:00:{:02}.000Z\n#EXTINF:{dur:.3},\nseg{seq}.m4v?hdnts=t1\n",
            seq % 60
        ));
    }
    s
}

/// hls.js 가 받은 것처럼 복사한다(토큰은 재생목록과 다르게 — 정규화 키로 맞아야 한다).
fn record(rec: &TimeshiftRingRecorder, path: &str, data: &[u8]) -> bool {
    let url = u(&format!("{path}?hdnts=t2&__bgda__=x"));
    match rec.tee_destination(&url) {
        Some(d) => {
            rec.commit(&d, data.to_vec());
            true
        }
        None => false,
    }
}

fn observe(rec: &TimeshiftRingRecorder, text: &str) {
    rec.observe_playlist(text, &list_url(), true, None);
}

fn recorder_with(first: i64, count: i64) -> TimeshiftRingRecorder {
    let rec = TimeshiftRingRecorder::new(&cfg(600.0));
    observe(&rec, &playlist(first, count, "init.mp4", 2.0));
    assert!(record(&rec, "init.mp4", b"INIT"));
    rec
}

#[test]
fn segment_key_ignores_host_and_volatile_tokens() {
    let a = Url::parse("https://a.pstatic.net/live/seg1.m4v?hdnts=1&x=1&__bgda__=q").unwrap();
    let b = Url::parse("https://b.navercdn.com/live/seg1.m4v?x=1&hdnts=2").unwrap();
    assert_eq!(segment_key(&a), segment_key(&b));
    let c = Url::parse("https://a.pstatic.net/live/seg1.m4v?x=2").unwrap();
    assert_ne!(segment_key(&a), segment_key(&c));
    let hdntl = Url::parse("https://a.pstatic.net/hdntl=exp~abc/live/seg1.m4v?x=1").unwrap();
    assert_eq!(segment_key(&a), segment_key(&hdntl));
    // 차단 재로드 지시는 화질 키에서 뺀다.
    let blocking =
        Url::parse("https://a.pstatic.net/live/list.m3u8?_HLS_msn=10&_HLS_part=2&v=1").unwrap();
    let plain = Url::parse("https://a.pstatic.net/live/list.m3u8?v=1").unwrap();
    assert_eq!(variant_key(&blocking), variant_key(&plain));
    assert_eq!(
        without_hls_directives(&blocking).as_str(),
        "https://a.pstatic.net/live/list.m3u8?v=1"
    );
}

#[test]
fn budget_is_capped_for_memory() {
    assert_eq!(sanitize_budget(5_120 * 1_048_576), 512 * 1024 * 1024);
    assert_eq!(sanitize_budget(0), 16 * 1024 * 1024);
    assert_eq!(sanitize_budget(256 * 1_048_576), 256 * 1024 * 1024);
}

#[test]
fn records_tee_in_order_and_serves_live_playlist() {
    let rec = recorder_with(10, 3);
    assert_eq!(
        rec.local_playlist(None),
        None,
        "기록 전에는 재생목록이 없다"
    );
    for seq in 10..13 {
        assert!(record(&rec, &format!("seg{seq}.m4v"), &[seq as u8; 4]));
    }
    // 이미 기록한 조각은 다시 복사하지 않는다.
    assert!(!record(&rec, "seg11.m4v", b"dup"));
    // 모르는 주소·재생목록은 복사하지 않는다.
    assert!(rec.tee_destination(&u("other.m4v")).is_none());
    assert_eq!(rec.recorded_duration(), 6.0);
    assert_eq!(rec.recorded_segments(), 3);

    let text = rec.local_playlist(None).unwrap();
    assert!(text.starts_with("#EXTM3U\n"));
    assert!(text.contains("#EXT-X-TARGETDURATION:2\n"));
    assert!(text.contains("#EXT-X-MEDIA-SEQUENCE:0\n"));
    assert!(text.contains("#EXT-X-DISCONTINUITY-SEQUENCE:0\n"));
    assert!(text.contains("#EXT-X-MAP:URI=\"init/0.mp4\"\n"));
    assert!(text.contains("#EXT-X-PROGRAM-DATE-TIME:2026-12-08T00:00:10.000Z\n"));
    assert!(text.contains("#EXTINF:2.000,\nseg/0.m4v\n"));
    assert!(text.contains("seg/2.m4v\n"));
    assert!(
        !text.contains("#EXT-X-ENDLIST"),
        "기록이 늘면 다시 읽게 열어 둔다"
    );
    assert!(!text.contains("#EXT-X-DISCONTINUITY\n"));
    assert!(!text.contains("#EXT-X-START"));
    assert_eq!(text.matches("#EXT-X-MAP").count(), 1);

    assert_eq!(rec.local_segment(1), Some(vec![11u8; 4]));
    assert_eq!(rec.local_segment(3), None);
    assert_eq!(rec.local_init(0), Some(b"INIT".to_vec()));
    assert_eq!(rec.local_init(1), None);
}

#[test]
fn start_offset_is_negative_time_offset_clamped_to_recording() {
    let rec = recorder_with(10, 3);
    for seq in 10..13 {
        record(&rec, &format!("seg{seq}.m4v"), b"x");
    }
    assert!(
        rec.local_playlist(Some(4.0))
            .unwrap()
            .contains("#EXT-X-START:TIME-OFFSET=-4.000,PRECISE=YES\n")
    );
    assert!(
        rec.local_playlist(Some(999.0))
            .unwrap()
            .contains("#EXT-X-START:TIME-OFFSET=-6.000,PRECISE=YES\n")
    );
}

#[test]
fn evicts_oldest_by_duration_and_slides_media_sequence() {
    let rec = TimeshiftRingRecorder::new(&cfg(4.0));
    observe(&rec, &playlist(10, 4, "init.mp4", 2.0));
    record(&rec, "init.mp4", b"I");
    for seq in 10..14 {
        record(&rec, &format!("seg{seq}.m4v"), b"abcd");
    }
    assert_eq!(rec.recorded_duration(), 4.0);
    assert_eq!(rec.recorded_segments(), 2);
    let text = rec.local_playlist(None).unwrap();
    assert!(text.contains("#EXT-X-MEDIA-SEQUENCE:2\n"), "{text}");
    assert!(!text.contains("seg/1.m4v"));
    assert_eq!(rec.local_segment(1), None, "버린 조각은 서빙하지 않는다");
    assert_eq!(rec.local_segment(3), Some(b"abcd".to_vec()));
    // 한도를 줄이면 바로 자른다(되감아 보던 자리 표식은 라이브 복귀로 지웠다).
    rec.clear_served_position();
    rec.update_limits(2.0, 1 << 30);
    assert_eq!(rec.recorded_segments(), 1);
}

#[test]
fn evicts_oldest_by_byte_budget() {
    let mut st = State::new(&cfg(600.0));
    st.budget = 10;
    let now = Instant::now();
    st.ingest(&playlist(1, 4, "init.mp4", 2.0), &list_url(), None, now);
    let init = st.inits[0].id;
    st.finish_init(init, Some(Bytes::from_static(b"I")), now);
    let metas = st.current().unwrap().segments.clone();
    for m in metas {
        st.stage(m, Bytes::from_static(b"1234"), now);
    }
    st.flush(now);
    assert_eq!(st.ring.len(), 2, "4바이트씩 — 10바이트 한도에 두 개");
    assert_eq!(st.ring_bytes, 8);
    assert_eq!(st.ring.front().unwrap().seq, 3);
}

#[test]
fn served_position_defers_duration_eviction_but_not_budget() {
    let mut st = State::new(&cfg(4.0));
    let now = Instant::now();
    st.ingest(&playlist(1, 6, "init.mp4", 2.0), &list_url(), None, now);
    let init = st.inits[0].id;
    st.finish_init(init, Some(Bytes::from_static(b"I")), now);
    let metas = st.current().unwrap().segments.clone();
    let mut metas = metas.into_iter();
    for m in metas.by_ref().take(2) {
        st.stage(m, Bytes::from_static(b"x"), now);
    }
    st.flush(now);
    assert!(st.segment(0).is_some(), "되감아 0번을 보는 중");
    for m in metas.by_ref().take(2) {
        st.stage(m, Bytes::from_static(b"x"), now);
    }
    st.flush(now);
    assert_eq!(
        st.ring.front().unwrap().local_id,
        0,
        "보는 자리는 길이 한도로 버리지 않는다"
    );
    assert_eq!(st.ring_duration, 8.0);
    // 두 배를 넘으면 버린다.
    for m in metas {
        st.stage(m, Bytes::from_static(b"x"), now);
    }
    st.flush(now);
    assert!(st.ring_duration <= 8.0);
    // 라이브로 돌아오면 미뤄 둔 정리를 한다.
    st.served_id = None;
    st.evict();
    assert_eq!(st.ring_duration, 4.0);
}

#[test]
fn late_segment_waits_for_in_flight_predecessor() {
    let rec = recorder_with(10, 3);
    record(&rec, "seg10.m4v", b"a");
    // 11 은 받는 중(복사 진행 중)인데 12 가 먼저 끝났다.
    let d11 = rec.tee_destination(&u("seg11.m4v")).unwrap();
    assert!(record(&rec, "seg12.m4v", b"c"));
    assert_eq!(rec.recorded_segments(), 1, "12 는 11 을 기다린다");
    rec.commit(&d11, b"b".to_vec());
    assert_eq!(rec.recorded_segments(), 3);
    let text = rec.local_playlist(None).unwrap();
    assert!(!text.contains("#EXT-X-DISCONTINUITY\n"), "{text}");
    assert_eq!(rec.local_segment(1), Some(b"b".to_vec()));
    assert_eq!(rec.local_segment(2), Some(b"c".to_vec()));
}

#[test]
fn gap_becomes_discontinuity() {
    let rec = recorder_with(10, 3);
    record(&rec, "seg10.m4v", b"a");
    let d11 = rec.tee_destination(&u("seg11.m4v")).unwrap();
    rec.abandon(&d11);
    // 직접 받기가 꺼져 있어 11 은 오지 않는다 — 12 를 바로 잇는다.
    record(&rec, "seg12.m4v", b"c");
    assert_eq!(rec.recorded_segments(), 2);
    let text = rec.local_playlist(None).unwrap();
    assert!(
        text.contains("seg/0.m4v\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI=\"init/0.mp4\"\n"),
        "{text}"
    );
    // 늦게 온 11 은 버린다(링은 순서대로만 늘어난다).
    assert!(!record(&rec, "seg11.m4v", b"b"));
}

#[test]
fn staged_segment_gives_up_waiting_after_timeout() {
    let mut st = State::new(&cfg(600.0));
    let now = Instant::now();
    st.ingest(&playlist(10, 3, "init.mp4", 2.0), &list_url(), None, now);
    let init = st.inits[0].id;
    st.finish_init(init, Some(Bytes::from_static(b"I")), now);
    let metas = st.current().unwrap().segments.clone();
    st.stage(metas[0].clone(), Bytes::from_static(b"a"), now);
    st.flush(now);
    st.busy.insert(11);
    st.stage(metas[2].clone(), Bytes::from_static(b"c"), now);
    st.flush(now);
    assert_eq!(st.ring.len(), 1);
    st.flush(now + STAGING_TIMEOUT + Duration::from_millis(1));
    assert_eq!(st.ring.len(), 2);
    assert_eq!(st.ring.back().unwrap().disc_seq, 1);
}

#[test]
fn init_change_and_variant_switch_insert_discontinuity_and_map() {
    let rec = recorder_with(10, 2);
    record(&rec, "seg10.m4v", b"a");
    record(&rec, "seg11.m4v", b"b");
    // 화질이 바뀌었다 — 다른 재생목록·다른 init, 시퀀스는 이어진다.
    let other = Url::parse(&format!("{DIR}/720/list.m3u8?hdnts=t1")).unwrap();
    let mut text = String::from(
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:11\n#EXT-X-MAP:URI=\"init720.mp4\"\n",
    );
    for seq in 11..13 {
        text.push_str(&format!("#EXTINF:2.0,\nlow{seq}.m4v\n"));
    }
    rec.observe_playlist(&text, &other, true, None);
    // 같은 시퀀스(11)는 이미 다른 화질로 있다.
    assert!(!record(&rec, "720/low11.m4v", b"dup"));
    assert!(record(&rec, "720/init720.mp4", b"I720"));
    assert!(record(&rec, "720/low12.m4v", b"c"));
    let text = rec.local_playlist(None).unwrap();
    assert!(
        text.contains(
            "seg/1.m4v\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI=\"init/1.mp4\"\n#EXTINF:2.000,\nseg/2.m4v\n"
        ),
        "{text}"
    );
    assert_eq!(rec.local_init(1), Some(b"I720".to_vec()));
}

#[test]
fn upstream_discontinuity_is_kept() {
    let rec = TimeshiftRingRecorder::new(&cfg(600.0));
    let text = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:5\n#EXT-X-MAP:URI=\"init.mp4\"\n\
                #EXTINF:2.0,\na5.m4v\n#EXT-X-DISCONTINUITY\n#EXTINF:2.0,\na6.m4v\n";
    observe(&rec, text);
    record(&rec, "init.mp4", b"I");
    record(&rec, "a5.m4v", b"5");
    record(&rec, "a6.m4v", b"6");
    let out = rec.local_playlist(None).unwrap();
    assert!(out.contains("seg/0.m4v\n#EXT-X-DISCONTINUITY\n"), "{out}");
}

#[test]
fn segment_waits_for_init_then_is_dropped() {
    let mut st = State::new(&cfg(600.0));
    let now = Instant::now();
    st.ingest(&playlist(10, 1, "init.mp4", 2.0), &list_url(), None, now);
    let m = st.current().unwrap().segments[0].clone();
    st.stage(m, Bytes::from_static(b"a"), now);
    st.flush(now);
    assert!(
        st.ring.is_empty(),
        "init 없이는 링에 넣지 않는다(재생할 수 없다)"
    );
    assert_eq!(st.staging.len(), 1);
    st.flush(now + STAGING_TIMEOUT * 2 + Duration::from_millis(1));
    assert!(st.staging.is_empty());
    assert!(st.ring.is_empty());
}

#[test]
fn ll_parts_are_assembled_into_completed_segment() {
    let rec = TimeshiftRingRecorder::new(&cfg(600.0));
    let head = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART-INF:PART-TARGET=1.0\n\
                #EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:2.0,\nseg10.m4v\n";
    let p1 = format!(
        "{head}#EXT-X-PART:DURATION=1.0,URI=\"s11.p0.m4v\",INDEPENDENT=YES\n\
         #EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"s11.p1.m4v\"\n"
    );
    observe(&rec, &p1);
    record(&rec, "init.mp4", b"I");
    assert!(record(&rec, "s11.p0.m4v", b"AA"));
    // 예고(preload hint) 파트도 받는다.
    assert!(record(&rec, "s11.p1.m4v", b"BB"));
    assert_eq!(rec.recorded_segments(), 0, "세그먼트가 완성되기 전");
    let p2 = format!(
        "{head}#EXT-X-PART:DURATION=1.0,URI=\"s11.p0.m4v\",INDEPENDENT=YES\n\
         #EXT-X-PART:DURATION=1.0,URI=\"s11.p1.m4v\"\n#EXTINF:2.0,\nseg11.m4v\n\
         #EXT-X-PART:DURATION=1.0,URI=\"s12.p0.m4v\",INDEPENDENT=YES\n"
    );
    observe(&rec, &p2);
    assert_eq!(rec.recorded_segments(), 1);
    assert_eq!(rec.local_segment(0), Some(b"AABB".to_vec()));
    // 조립한 세그먼트는 더 복사하지 않는다.
    assert!(!record(&rec, "seg11.m4v", b"full"));
    let st = rec.st();
    assert!(st.parts.contains_key(&segment_key(&u("s12.p0.m4v"))) || st.parts.is_empty());
    assert!(
        !st.parts.contains_key(&segment_key(&u("s11.p0.m4v"))),
        "쓴 파트는 비운다"
    );
}

#[test]
fn last_part_after_completion_still_assembles() {
    let rec = TimeshiftRingRecorder::new(&cfg(600.0));
    let text = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART-INF:PART-TARGET=1.0\n\
                #EXT-X-MEDIA-SEQUENCE:11\n#EXT-X-MAP:URI=\"init.mp4\"\n\
                #EXT-X-PART:DURATION=1.0,URI=\"s11.p0.m4v\",INDEPENDENT=YES\n\
                #EXT-X-PART:DURATION=1.0,URI=\"s11.p1.m4v\"\n#EXTINF:2.0,\nseg11.m4v\n";
    observe(&rec, text);
    record(&rec, "init.mp4", b"I");
    record(&rec, "s11.p0.m4v", b"A");
    assert_eq!(rec.recorded_segments(), 0);
    record(&rec, "s11.p1.m4v", b"B");
    assert_eq!(rec.local_segment(0), Some(b"AB".to_vec()));
}

#[test]
fn part_cache_is_bounded() {
    let mut st = State::new(&cfg(600.0));
    for i in 0..(PART_CACHE_MAX_COUNT + 10) {
        st.insert_part(format!("p{i}"), Bytes::from_static(b"xx"));
    }
    assert_eq!(st.parts.len(), PART_CACHE_MAX_COUNT);
    assert_eq!(st.part_bytes, PART_CACHE_MAX_COUNT * 2);
    assert!(!st.parts.contains_key("p0"), "오래된 것부터 버린다");
}

#[test]
fn unrecordable_segments_are_skipped() {
    let rec = TimeshiftRingRecorder::new(&cfg(600.0));
    let text = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-MAP:URI=\"init.mp4\"\n\
                #EXT-X-BYTERANGE:100@0\n#EXTINF:2.0,\nbig.m4v\n\
                #EXT-X-KEY:METHOD=AES-128,URI=\"https://nid.naver.com/key\"\n#EXTINF:2.0,\nenc.m4v\n";
    observe(&rec, text);
    assert!(rec.tee_destination(&u("big.m4v")).is_none());
    assert!(rec.tee_destination(&u("enc.m4v")).is_none());
    // 마스터 재생목록은 무시한다.
    observe(&rec, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nchunk.m3u8\n");
    assert_eq!(rec.st().variants.len(), 1);
}

#[test]
fn stream_restart_resets_sequence_baseline() {
    let rec = recorder_with(100, 2);
    record(&rec, "seg100.m4v", b"a");
    record(&rec, "seg101.m4v", b"b");
    // 방송이 다시 시작해 번호가 0 부터.
    observe(&rec, &playlist(0, 2, "init.mp4", 2.0));
    assert!(record(&rec, "seg0.m4v", b"c"));
    assert_eq!(rec.recorded_segments(), 3);
    let text = rec.local_playlist(None).unwrap();
    assert!(text.contains("seg/1.m4v\n#EXT-X-DISCONTINUITY\n"), "{text}");
    assert!(text.contains("seg/2.m4v\n"), "로컬 번호는 계속 늘어난다");
}

#[test]
fn stop_clears_everything() {
    let rec = recorder_with(10, 2);
    record(&rec, "seg10.m4v", b"a");
    assert!(rec.recorded_duration() > 0.0);
    rec.stop();
    assert_eq!(rec.recorded_duration(), 0.0);
    assert_eq!(rec.local_playlist(Some(1.0)), None);
    assert_eq!(rec.local_segment(0), None);
    assert_eq!(rec.local_init(0), None);
    assert_eq!(rec.recorded_bytes(), 0);
    observe(&rec, &playlist(11, 2, "init.mp4", 2.0));
    assert!(
        rec.tee_destination(&u("seg12.m4v")).is_none(),
        "멈춘 뒤에는 기록하지 않는다"
    );
}

#[test]
fn worker_fetches_missing_segments_only_when_enabled() {
    let mut st = State::new(&cfg(600.0));
    let t0 = Instant::now();
    st.ingest(&playlist(10, 2, "init.mp4", 2.0), &list_url(), None, t0);
    st.last_playlist = Some(list_url());
    st.last_observed = Some(t0);
    // 새 세그먼트 12 가 완성으로 올랐다(처음 본 목록의 10·11 은 직접 받지 않는다).
    st.ingest(&playlist(10, 3, "init.mp4", 2.0), &list_url(), None, t0);
    let later = t0 + FETCH_GRACE + Duration::from_millis(1);
    assert!(st.next_job(later).is_none(), "허용 전에는 받지 않는다");
    st.fetch_enabled = true;
    assert!(st.next_job(t0).is_none(), "복사·파트 조립을 잠깐 기다린다");
    let Some(Job::Segment(meta)) = st.next_job(later) else {
        panic!("세그먼트 작업이 아니다");
    };
    assert_eq!(meta.seq, 12);
    assert_eq!(meta.url.as_str(), format!("{DIR}/seg12.m4v?hdnts=t1"));
    // init 이 없으니 대기 → 다음 작업은 init.
    st.finish_segment(meta, Some(Bytes::from_static(b"S")), later);
    assert!(st.ring.is_empty());
    let Some(Job::Init { id, url }) = st.next_job(later) else {
        panic!("init 작업이 아니다");
    };
    assert_eq!(url.as_str(), format!("{DIR}/init.mp4?hdnts=t1"));
    st.finish_init(id, Some(Bytes::from_static(b"I")), later);
    assert_eq!(st.ring.len(), 1);
    // 실패는 횟수만큼만 다시 시도한다.
    st.ingest(&playlist(10, 4, "init.mp4", 2.0), &list_url(), None, t0);
    for _ in 0..MAX_FETCH_ATTEMPTS {
        let Some(Job::Segment(m)) = st.next_job(later) else {
            panic!("재시도");
        };
        st.finish_segment(m, None, later);
    }
    st.last_observed = Some(later);
    assert!(st.next_job(later).is_none());
}

#[test]
fn worker_polls_playlist_while_hlsjs_is_not_loading_it() {
    let mut st = State::new(&cfg(600.0));
    let t0 = Instant::now();
    st.ingest(&playlist(10, 2, "init.mp4", 2.0), &list_url(), None, t0);
    st.last_playlist = Some(list_url());
    st.last_observed = Some(t0);
    st.fetch_enabled = true;
    assert!(st.next_job(t0 + Duration::from_secs(1)).is_none());
    let t1 = t0 + Duration::from_secs(4);
    assert!(matches!(st.next_job(t1), Some(Job::Playlist(url)) if url == list_url()));
    assert!(st.next_job(t1).is_none(), "주기마다 한 번");
    assert!(matches!(
        st.next_job(t1 + Duration::from_secs(2)),
        Some(Job::Playlist(_))
    ));
}

#[tokio::test]
async fn factory_builds_recorder_with_session_id() {
    let proxy = LocalStreamProxy::default();
    let factory = memory_ring_recorder_factory();
    let a = factory(&cfg(60.0), &proxy);
    let b = factory(&cfg(60.0), &proxy);
    assert_eq!(a.session_id().len(), 32);
    assert_ne!(a.session_id(), b.session_id());
    assert_eq!(a.recorded_duration(), 0.0);
    a.stop();
    b.stop();
}

/// 라이브를 멈춘 동안에는 멈춘 장면이 밀려나기 직전까지만 직접 받는다 — 다시 틀면 이어 받는다.
#[test]
fn paused_live_stops_fetching_before_the_paused_scene_is_evicted() {
    let rec = TimeshiftRingRecorder::new(&cfg(40.0));
    let mut now = Instant::now();
    observe(&rec, &playlist(0, 1, "init.mp4", 2.0));
    record(&rec, "init.mp4", b"I");
    record(&rec, "seg0.m4v", b"abcd");
    for seq in 1..15 {
        observe(&rec, &playlist(seq, 1, "init.mp4", 2.0));
        record(&rec, &format!("seg{seq}.m4v"), b"abcd");
    }
    rec.set_upstream_fetch_enabled(true);
    rec.set_live_paused(true);
    let mut fetched = 0;
    for seq in 15..60 {
        observe(&rec, &playlist(seq, 1, "init.mp4", 2.0));
        now += Duration::from_secs(10);
        rec.set_live_paused(true); // 거듭 알려도 처음 멈춘 자리를 지킨다
        let mut st = rec.st();
        if let Some(Job::Segment(meta)) = st.next_job(now) {
            st.finish_segment(meta, Some(Bytes::from_static(b"abcd")), now);
            fetched += 1;
        }
    }
    let front = rec.st().ring.front().unwrap().local_id;
    assert!((5..15).contains(&fetched), "{fetched}");
    assert!(
        front <= 15 - PAUSED_KEEP_SEGMENTS,
        "멈춘 장면이 밀려났다: {front}"
    );
    rec.set_live_paused(false);
    assert!(rec.st().next_job(now).is_some(), "다시 틀면 받는다");
}
