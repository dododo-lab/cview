//! 녹화 조각 받기 측정 — 받은 바이트·조각 완료 시간·최대 RSS(성능 측정용, 앱에는 들어가지 않는다).
//!
//! `cargo run --release -p cview-player --example recording_range_probe -- <경우> [반복]`
//!
//! 루프백 가짜 CDN(같은 프로세스, 본문은 위치로 만든 무늬라 원본 64MiB 를 메모리에 두지 않는다)에서 조각 하나짜리 목록을
//! `StreamRecordingService::poll_once` 로 한 번 녹화한다. 경우:
//!
//! - `ignored-start` · `ignored-mid`: Range 를 무시한 200 — 64 MiB 자원의 앞(0)·가운데(32 MiB) 1 MiB 구간.
//! - `honored-206`: 같은 1 MiB 구간을 206 으로(대조군).
//! - `whole-2m`: 구간 없는 2 MiB 조각 200(평소 라이브 조각, 대조군).
//! - `final-404`: 1 MiB 본문을 단 404(최종 실패 — 본문을 읽는지).
//!
//! 출력: 반복마다 `received`(앱 트래픽 계측이 센 바이트 = 클라이언트가 읽은 바이트), `server_sent`(서버가 소켓에 넘긴
//! 바이트 — 커널 버퍼 포함), `file`(기록한 바이트), `ms`(poll 한 번), 끝에 중앙값과 `VmHWM` 증가(Linux, 프로세스 최대 RSS
//! — 경우마다 프로세스를 따로 띄운다). 공개 API 만 써서 기준 커밋(0e30837)에도 그대로 붙여 돌릴 수 있다.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use cview_player::recording::StreamRecordingService;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

const MIB: u64 = 1024 * 1024;
const RESOURCE: u64 = 64 * MIB;

#[derive(Clone, Copy)]
enum Case {
    IgnoredStart,
    IgnoredMid,
    Honored206,
    Whole2M,
    Final404,
}

impl Case {
    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "ignored-start" => Self::IgnoredStart,
            "ignored-mid" => Self::IgnoredMid,
            "honored-206" => Self::Honored206,
            "whole-2m" => Self::Whole2M,
            "final-404" => Self::Final404,
            _ => return None,
        })
    }

    fn playlist(self) -> String {
        let seg = match self {
            Self::IgnoredStart => format!("#EXT-X-BYTERANGE:{}@0\nmedia.mp4", MIB),
            Self::IgnoredMid | Self::Honored206 => {
                format!("#EXT-X-BYTERANGE:{}@{}\nmedia.mp4", MIB, 32 * MIB)
            }
            Self::Whole2M | Self::Final404 => "seg.ts".to_string(),
        };
        format!("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n{seg}\n")
    }
}

fn byte_at(pos: u64) -> u8 {
    (pos % 251) as u8
}

/// `[from, to)` 무늬를 64 KiB 씩 보낸다 — 보낸 만큼 `sent` 에 더한다. 상대가 끊으면 멈춘다.
async fn send_pattern(stream: &mut tokio::net::TcpStream, from: u64, to: u64, sent: &AtomicU64) {
    let mut buf = vec![0u8; 64 * 1024];
    let mut pos = from;
    while pos < to {
        let n = (to - pos).min(buf.len() as u64) as usize;
        for (i, b) in buf[..n].iter_mut().enumerate() {
            *b = byte_at(pos + i as u64);
        }
        if stream.write_all(&buf[..n]).await.is_err() {
            return;
        }
        sent.fetch_add(n as u64, Ordering::Relaxed);
        pos += n as u64;
    }
}

async fn serve(case: Case, sent: Arc<AtomicU64>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let sent = sent.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split(' ').nth(1))
                    .unwrap_or("")
                    .to_string();
                let range = req
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("range")
                            .then(|| v.trim().to_string())
                    })
                    .and_then(|v| {
                        let (a, b) = v.strip_prefix("bytes=")?.split_once('-')?;
                        Some((a.parse::<u64>().ok()?, b.parse::<u64>().ok()?))
                    });
                if path.ends_with(".m3u8") {
                    let body = case.playlist();
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(head.as_bytes()).await;
                    let _ = stream.write_all(body.as_bytes()).await;
                    return;
                }
                let (status, from, to, extra) = match case {
                    Case::IgnoredStart | Case::IgnoredMid => ("200 OK", 0, RESOURCE, String::new()),
                    Case::Honored206 => {
                        let (a, b) = range.unwrap_or((0, RESOURCE - 1));
                        (
                            "206 Partial Content",
                            a,
                            b + 1,
                            format!("Content-Range: bytes {a}-{b}/{RESOURCE}\r\n"),
                        )
                    }
                    Case::Whole2M => ("200 OK", 0, 2 * MIB, String::new()),
                    Case::Final404 => ("404 Not Found", 0, MIB, String::new()),
                };
                let head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\n{extra}Connection: close\r\n\r\n",
                    to - from
                );
                if stream.write_all(head.as_bytes()).await.is_err() {
                    return;
                }
                send_pattern(&mut stream, from, to, &sent).await;
            });
        }
    });
    format!("http://{addr}")
}

/// Linux 프로세스 최대 RSS(KiB). 다른 OS 는 `None`.
fn vm_hwm_kib() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    status
        .lines()
        .find(|l| l.starts_with("VmHWM:"))?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

fn median(v: &mut [f64]) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[v.len() / 2]
}

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let name = args.next().unwrap_or_else(|| "ignored-start".into());
    let Some(case) = Case::parse(&name) else {
        eprintln!("경우: ignored-start | ignored-mid | honored-206 | whole-2m | final-404");
        std::process::exit(2);
    };
    let reps: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(5);
    let sent = Arc::new(AtomicU64::new(0));
    let base = serve(case, sent.clone()).await;
    let url = Url::parse(&format!("{base}/live/chunklist.m3u8")).unwrap();
    let dir = std::env::temp_dir().join(format!("cview-rec-probe-{}", std::process::id()));
    let hwm_before = vm_hwm_kib();
    let (mut times, mut recv, mut sents, mut files) = (vec![], vec![], vec![], vec![]);
    for rep in 0..reps {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        // 재시도 대기 0 — 받기 비용만 잰다(최종 404 는 어차피 한 번에 끝난다).
        let service = StreamRecordingService::with_options(client, false, Duration::ZERO);
        let output = dir.join(format!("out-{rep}.ts"));
        service.start_recording(&url, &output).unwrap();
        let r0 = cview_core::utils::traffic::received_bytes();
        let s0 = sent.load(Ordering::Relaxed);
        let t0 = Instant::now();
        service.poll_once(&url).await;
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        // 서버 쪽 쓰기 작업이 끊긴 연결을 알아차릴 짬.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let received = cview_core::utils::traffic::received_bytes() - r0;
        let server_sent = sent.load(Ordering::Relaxed) - s0;
        service.stop_recording();
        let file = std::fs::metadata(&output).map(|m| m.len()).unwrap_or(0);
        println!(
            "{name} rep={rep} received={received} server_sent={server_sent} file={file} ms={ms:.2}"
        );
        times.push(ms);
        recv.push(received as f64);
        sents.push(server_sent as f64);
        files.push(file as f64);
    }
    let _ = std::fs::remove_dir_all(&dir);
    let hwm_after = vm_hwm_kib();
    let hwm = match (hwm_before, hwm_after) {
        (Some(a), Some(b)) => format!("{} KiB (시작 {a} → 끝 {b})", b - a),
        _ => "n/a".into(),
    };
    println!(
        "{name} median received={:.0} server_sent={:.0} file={:.0} ms={:.2} vmhwm_delta={hwm}",
        median(&mut recv),
        median(&mut sents),
        median(&mut files),
        median(&mut times)
    );
}
