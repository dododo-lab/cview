//! 플레이어 핫패스 시간·할당 재기(성능 측정용, 앱에는 들어가지 않는다).
//!
//! `cargo run --release -p cview-player --example player_probe`
//!
//! - 프록시 재생목록 재작성: LL-HLS 미디어 재생목록(조각 6개·파트 24개·프리로드 힌트·렌디션 보고)을 0.5~1초마다
//!   패인마다 다시 받는다 — 받을 때마다 URI 를 모두 프록시 주소로 바꾼다.
//! - 세그먼트 경로 판정: 프록시 요청마다 한 번.
//! - 미디어 재생목록 파싱: 같은 재생목록.
//! - 대역폭 코디네이터 한 tick: 패인 4개 × 전송 표본 128개를 보고하고 분배를 계산한다(멀티라이브 8초마다).
//! - 공급 공백 계측: 프록시가 세그먼트·LL 파트 요청마다 한 번(패인마다 초당 1~3번).
//! - 프록시 응답 판정: 요청마다 종류(재생목록·블로킹·키·미디어)를 가르고, 받은 머리로 재생목록인지·보낼 `Content-Type` 을 정한다.
//! - 프록시 요청 경로: 요청 경로의 토큰 정규화와 상류 URL 만들기(요청마다 한 번).
//! - (32차) 페이지 지표 IPC: 2초마다 패인마다 오는 `metrics` 메시지 JSON 을 풀고(`serde_json`) `JsMessage` 로 읽기.
//!   LL-HLS 30초 창 = 조각 15개 + 파트 60개. 예전 페이지는 75행을, 지금 페이지는 Rust 가 쓰는 조각 15행만 싣는다.
//! - (32차) 프록시 전송 기록: 요청 하나의 기록(만들기·응답·받기·넘기기·끝)과 보관소 넣기 — 보관소가 가득 찬(256) 평상시.
//! - (32차) 전송 기록 요약: 재생 정보 칸이 1초마다 묻는 개수·결과별 수.
//! - (35차) 녹화 조각 키: 녹화 폴(1~2초)마다 재생목록의 조각 수(여기 15개)만큼 `recording_key` 를 만든다.
//! - (35차) 녹화·다운로드 조각 본문 넘기기: 받은 1080p 2초 조각(2 MiB)을 파일 쓰기로 넘길 때 — 예전엔 `to_vec` 으로 한 번 더
//!   복사했고, 지금은 받은 버퍼(`Bytes::slice_ref`·`Vec` 그대로)를 넘긴다.
//!
//! 출력 줄 모양은 `perf_probe` 와 같다(`scripts/perf-gate.py` 가 `median` 줄을 읽는다). `allocs` 줄은 한 번 부를 때의
//! 힙 할당 횟수다(게이트는 읽지 않는다).
// 지표 메시지 모양(json! 한 덩어리)이 매크로 기본 재귀 한도를 넘는다.
#![recursion_limit = "512"]
use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use cview_player::HlsManifestParser;
use cview_player::bandwidth_coordinator::{
    BandwidthCoordinatorConfig, MultiLiveBandwidthCoordinator, StreamBandwidthSample,
};
use cview_player::hlsjs::network_metrics::StreamTransferSample;
use cview_player::policy::media_response_policy as mrp;
use cview_player::policy::playback_key_access::is_key_url;
use cview_player::proxy::LocalStreamProxy;
use cview_player::proxy::routing;
use cview_player::proxy::telemetry::ProxyTelemetry;
use url::Url;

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

fn allocs<T>(name: &str, mut f: impl FnMut() -> T) {
    let _ = f();
    let before = ALLOCS.load(Ordering::Relaxed);
    std::hint::black_box(f());
    let n = ALLOCS.load(Ordering::Relaxed) - before;
    println!("{name:40} allocs {n}");
}

fn time<T>(name: &str, n: u32, inner: u32, mut f: impl FnMut() -> T) {
    let _ = f();
    let mut v = Vec::new();
    for _ in 0..n {
        let s = Instant::now();
        for _ in 0..inner {
            std::hint::black_box(f());
        }
        v.push(s.elapsed().as_secs_f64() * 1000.0);
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "{name:40} median {:8.3}ms  min {:8.3}ms",
        v[v.len() / 2],
        v[0]
    );
}

/// 치지직 LL-HLS 미디어 재생목록 모양 — 조각마다 파트 4개, 끝에 진행 중 조각의 파트·프리로드 힌트.
fn ll_playlist() -> String {
    let mut lines = vec![
        "#EXTM3U".to_string(),
        "#EXT-X-VERSION:9".into(),
        "#EXT-X-TARGETDURATION:2".into(),
        "#EXT-X-PART-INF:PART-TARGET=0.5".into(),
        "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.5,HOLD-BACK=6.0".into(),
        "#EXT-X-MEDIA-SEQUENCE:48210".into(),
        "#EXT-X-MAP:URI=\"1080p_init_0.m4v\"".into(),
    ];
    for seg in 0..6 {
        let sn = 48210 + seg;
        lines.push(format!(
            "#EXT-X-PROGRAM-DATE-TIME:2026-11-29T12:00:{:02}.000Z",
            seg * 2
        ));
        for part in 0..4 {
            lines.push(format!(
                "#EXT-X-PART:DURATION=0.5,URI=\"1080p_{sn}_{part}.m4v\"{}",
                if part == 0 { ",INDEPENDENT=YES" } else { "" }
            ));
        }
        lines.push("#EXTINF:2.000,".into());
        lines.push(format!("1080p_{sn}.m4v"));
    }
    for part in 0..2 {
        lines.push(format!(
            "#EXT-X-PART:DURATION=0.5,URI=\"1080p_48216_{part}.m4v\""
        ));
    }
    lines.push("#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"1080p_48216_2.m4v\"".into());
    lines.push(
        "#EXT-X-RENDITION-REPORT:URI=\"../720p/chunklist.m3u8\",LAST-MSN=48216,LAST-PART=1".into(),
    );
    lines.join("\n") + "\n"
}

fn bandwidth_samples(ids: &[uuid::Uuid], now: f64) -> Vec<StreamBandwidthSample> {
    ids.iter()
        .enumerate()
        .map(|(i, id)| {
            let mut s = StreamBandwidthSample::new(*id, 3_000_000.0, 4.0, 0.3, 2.0);
            s.transfers = (0..128)
                .map(|k| {
                    let start = now - 20.0 + k as f64 * 0.15 + i as f64 * 0.01;
                    StreamTransferSample::new(
                        format!("p{i}-{k}"),
                        64_000.0,
                        start,
                        start + 0.02,
                        start + 0.12,
                        0.5,
                    )
                })
                .collect();
            s
        })
        .collect()
}

/// 페이지 `collectMetrics` 가 보내는 `metrics` 메시지 모양 — 전송 표본은 조각 `segments` 개·파트 `parts` 개.
fn metrics_message(segments: usize, parts: usize) -> String {
    let mut transfers = Vec::new();
    for k in 0..segments {
        let age = 29.0 - k as f64 * 2.0;
        transfers.push(serde_json::json!({
            "id": format!("3:{}", 100 + k), "bytes": 1_250_000.0 + k as f64, "requestAge": age,
            "firstByteAge": age - 0.05, "endAge": age - 0.4, "mediaDuration": 2.0, "isPart": false,
        }));
    }
    for k in 0..parts {
        let age = 29.5 - k as f64 * 0.5;
        transfers.push(serde_json::json!({
            "id": format!("3:{}", 500 + k), "bytes": 310_000.0 + k as f64, "requestAge": age,
            "firstByteAge": age - 0.03, "endAge": age - 0.45, "mediaDuration": 0.5, "isPart": true,
        }));
    }
    let requests: Vec<serde_json::Value> = [
        "part",
        "segment",
        "playlist-blocking",
        "playlist",
        "init",
        "manifest",
    ]
    .iter()
    .map(|k| {
        serde_json::json!({
            "kind": k, "success": 120, "error": 0, "timeout": 0, "abort": 1, "ttfbP90": 0.08,
            "totalP90": 0.45, "firstByteBudgetMs": 10000, "totalBudgetMs": 20000,
        })
    })
    .collect();
    serde_json::json!({
        "type": "metrics",
        "data": {
            "videoWidth": 1920, "videoHeight": 1080, "videoFilterApplied": false, "sharpPixelScaling": false,
            "sharpen": 0, "pictureAutoEnhance": false, "pictureUpscaleActive": false, "sharpnessLevel": -1,
            "sharpnessPath": "legacy", "bandwidthEstimateBps": 24_000_000.0, "currentLevelBitrateBps": 8_000_000.0,
            "videoCodec": "H.264", "latency": 2.4, "playbackRate": 1.0, "bufferHealth": 0.8, "bufferAheadSeconds": 2.4,
            "fragTtfbP50": 0.05, "fragTtfbP90": 0.09, "fragTotalP50": 0.4, "fragTotalP90": 0.6, "fragSamples": 15,
            "networkMetrics": {
                "mediaSourceKind": "ManagedMediaSource", "partSamples": 60, "partTtfbP90": 0.04, "partTotalP90": 0.5,
                "playlistMediaAgeMs": 320.0, "playlistSegmentStaleRatio": 0.0, "requests": requests,
                "transfers": transfers,
            },
            "fragDurationSeconds": 2.0, "plEndSnAgeMs": 400.0, "plReloadP50Ms": 500, "plReloadP90Ms": 900,
            "plTargetDuration": 2, "plStaleRatio": 0.1, "droppedFramesDelta": 0, "decodedFramesDelta": 120,
            "displayCompositedFramesTotal": 9000, "droppedFrameRatio": 0.0, "decodedFramesTotal": 9000,
            "droppedFramesTotal": 3, "zeroDecodeWindows": 0, "decoderPressureCap": -1, "currentTime": 1234.5,
            "paused": false, "hidden": false, "preciseTimers": false, "mediaDuration": 30.0, "seekableStart": 1210.0,
            "seekableEnd": 1240.0, "timeshift": false, "startupFirstFrameMs": 900, "startupFirstFragmentMs": 600,
            "rebufferCount": 0, "rebufferSeconds": 0, "longestRebufferSeconds": 0, "stallRecoveries": 0,
            "fullReloads": 0, "fatalRecoveries": 0, "pip": false, "ingestLatencyMs": -1, "pdtLatencyMs": -1,
            "llActive": true, "partDurationSeconds": 0.5, "v2State": "", "v2TargetMs": -1, "v2HlsTargetMs": -1,
            "v2SeekCount": 0, "v2LastSeekLossMs": -1, "v2LossCompMs": -1, "ingestHlsOffsetMs": -1,
        }
    })
    .to_string()
}

fn main() {
    let playlist = ll_playlist();
    let request =
        Url::parse("https://ex-nlive-streaming.navercdn.com/live/abc/hdntl=exp=1~acl=*%2F*~hmac=0/1080p/chunklist.m3u8?_HLS_msn=48216&_HLS_part=2")
            .unwrap();
    let proxy = LocalStreamProxy::default();
    println!(
        "playlist {} B, {} lines",
        playlist.len(),
        playlist.lines().count()
    );

    let rewrite = || {
        proxy
            .rewritten_playlist(playlist.as_bytes(), &request, Some(&request))
            .map(|b| b.len())
    };
    allocs("proxy rewrite LL playlist", rewrite);
    time("proxy rewrite LL playlist (x100)", 30, 100, rewrite);

    let paths = [
        "/live/abc/1080p/1080p_48216_2.m4v",
        "/live/abc/1080p/chunklist.m3u8?_HLS_msn=48216&_HLS_part=2",
        "/_p_/b.pstatic.net/live/abc/1080p/1080p_48216.m4s?hdntl=exp%3D1",
    ];
    let classify = || {
        paths
            .iter()
            .filter(|p| routing::path_looks_like_segment(p))
            .count()
    };
    allocs("segment path check (3 paths)", classify);
    time("segment path check (x10000)", 30, 10_000, classify);

    let parser = HlsManifestParser::new();
    let parse = || {
        parser
            .parse_media_playlist(&playlist, &request)
            .map(|m| m.segments.len())
            .unwrap_or(0)
    };
    allocs("parse LL media playlist", parse);
    time("parse LL media playlist (x100)", 30, 100, parse);

    let ids: Vec<uuid::Uuid> = (0..4).map(|_| uuid::Uuid::new_v4()).collect();
    let active: HashSet<uuid::Uuid> = ids.iter().copied().collect();
    let mut coordinator = MultiLiveBandwidthCoordinator::new(BandwidthCoordinatorConfig::default());
    for (i, id) in ids.iter().enumerate() {
        coordinator.register_stream_at(*id, i == 0, 100.0);
    }
    let now = 100.0;
    let samples = bandwidth_samples(&ids, now);
    let mut tick = || {
        coordinator.report_snapshot_at(&samples, &active, now);
        coordinator.compute_advice_at(now).len()
    };
    allocs("bandwidth tick (4 panes x 128 transfers)", &mut tick);
    time("bandwidth tick (x100)", 30, 100, &mut tick);

    // 0.5초 간격 파트 요청 — 기록 창(8개)이 찬 뒤의 평상시.
    let telemetry = ProxyTelemetry::default();
    let mut at = 0.0;
    let mut arrive = || {
        at += 0.5;
        telemetry.note_segment_request_arrived(at).is_some()
    };
    for _ in 0..16 {
        arrive();
    }
    allocs("segment request gap check", &mut arrive);
    time("segment request gap check (x1000)", 30, 1000, &mut arrive);

    // 프록시가 미디어 파트 하나를 받을 때의 판정(attempt → send_upstream → content_type 순서 그대로).
    let segment = Url::parse(
        "https://ex-nlive-streaming.navercdn.com/live/abc/hdntl=exp=1~acl=*%2F*~hmac=0/1080p/1080p_48216_2.m4v",
    )
    .unwrap();
    let classify_response = || {
        let playlist = mrp::playlist_path(&segment);
        let blocking = mrp::is_blocking_playlist(&segment);
        let key = is_key_url(&segment);
        let redirect_key = is_key_url(&segment);
        let is_playlist = mrp::is_playlist(200, Some("video/mp2t"), Some(&segment), &segment);
        let content_type = mrp::content_type(200, Some("video/mp2t"), Some(&segment), &segment);
        (
            playlist,
            blocking,
            key,
            redirect_key,
            is_playlist,
            content_type.len(),
        )
    };
    allocs("proxy response classify (media)", classify_response);
    time(
        "proxy response classify (x10000)",
        30,
        10_000,
        classify_response,
    );

    let request_path = "/live/abc/hdntl=exp=1~acl=*%2F*~hmac=0/1080p/1080p_48216_2.m4v";
    let route_request = || {
        let path = routing::canonicalize_akamai_token_path(request_path);
        routing::upstream_url(&path, "ex-nlive-streaming.navercdn.com").map(|u| u.as_str().len())
    };
    allocs("proxy request route (media)", route_request);
    time("proxy request route (x10000)", 30, 10_000, route_request);

    // ── 32차: 페이지 지표 IPC(풀기 + 읽기) ──
    for (label, segments, parts) in [("75 rows: old page", 15, 60), ("15 rows: page now", 15, 0)] {
        let json = metrics_message(segments, parts);
        println!("metrics message ({label}) {} B", json.len());
        let decode = || {
            let value: serde_json::Value = serde_json::from_str(&json).unwrap();
            cview_player::hlsjs::JsMessage::parse(&value, 1_000.0).is_some()
        };
        allocs(&format!("metrics IPC decode+parse ({label})"), decode);
        time(
            &format!("metrics IPC decode+parse ({label}) (x100)"),
            30,
            100,
            decode,
        );
    }

    // ── 32차: 프록시 전송 기록(요청마다) — 보관소가 가득 찬 평상시 ──
    let records_proxy = LocalStreamProxy::default();
    let request_trace = || {
        let trace = records_proxy.make_transfer_trace("media");
        trace.response(200, "media", false);
        trace.received(310_000);
        trace.enqueued(310_000);
        trace.processed(310_000, true);
        trace.finish("success");
    };
    for _ in 0..300 {
        request_trace();
    }
    allocs("proxy transfer trace (records full)", request_trace);
    time("proxy transfer trace (x1000)", 30, 1000, request_trace);
    let summary = || {
        let s = records_proxy.transfer_summary();
        s.len + s.outcomes.len()
    };
    allocs("transfer records summary (256)", summary);
    time("transfer records summary (x100)", 30, 100, summary);

    // ── 35차: 녹화 폴의 조각 키(15조각) ──
    let segment_urls: Vec<Url> = (0..15)
        .map(|i| {
            Url::parse(&format!(
                "https://ex-nlive-streaming.navercdn.com/live/abc/hdntl=exp=1~acl=*%2F*~hmac=0/1080p/1080p_{}.m4v?_HLS_msn={}&hdnts=exp%3D1",
                48200 + i,
                48200 + i
            ))
            .unwrap()
        })
        .collect();
    let keys = || {
        segment_urls
            .iter()
            .map(|u| {
                cview_player::recording::StreamRecordingService::recording_key(
                    u,
                    &cview_player::HlsByteSpan::Whole,
                )
                .len()
            })
            .sum::<usize>()
    };
    allocs("recording keys (15-segment poll)", keys);
    time("recording keys (15-segment poll) (x100)", 30, 100, keys);

    // ── 35차: 녹화·다운로드 조각 본문 넘기기(2 MiB) ──
    let body = bytes::Bytes::from(vec![7u8; 2 * 1024 * 1024]);
    let copy_out = || {
        cview_player::HlsByteSpan::recordable_body(Some(&body[..]), 200, None, None)
            .map(|s| s.to_vec())
    };
    allocs("segment body handoff 2MiB (old: to_vec)", copy_out);
    time(
        "segment body handoff 2MiB (old: to_vec) (x10)",
        30,
        10,
        copy_out,
    );
    let share = || {
        cview_player::HlsByteSpan::recordable_body(Some(&body[..]), 200, None, None)
            .map(|s| body.slice_ref(s))
    };
    allocs("segment body handoff 2MiB (now: slice_ref)", share);
    time(
        "segment body handoff 2MiB (now: slice_ref) (x10)",
        30,
        10,
        share,
    );
}
