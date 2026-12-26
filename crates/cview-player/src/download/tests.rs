use super::*;

#[test]
fn pass40_whole_content_range_only() {
    assert!(content_range_is_whole("bytes 0-999/1000"));
    assert!(!content_range_is_whole("bytes 0-499/1000"));
    assert!(!content_range_is_whole("bytes 500-999/1000"));
    assert!(!content_range_is_whole("bytes 0-999/*"));
    assert!(!content_range_is_whole("garbage"));
}

/// [40차 T-P08] 범위를 묻지 않은 GET 에 일부만 담은 206 이 오면 완료가 아니다. 전체를 담은 206 은 받는다.
#[tokio::test]
async fn pass40_partial_206_on_full_get_is_not_completed() {
    let base = serve_raw(|line| {
        let whole = line.contains("/whole.mp4");
        let mut r = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Length: 4\r\nContent-Range: bytes 0-3/{}\r\nConnection: close\r\n\r\n",
            if whole { 4 } else { 1000 }
        )
        .into_bytes();
        r.extend_from_slice(b"abcd");
        (r, false)
    })
    .await;
    let dir = std::env::temp_dir().join(format!("cview-dl-206-{}", uuid::Uuid::new_v4()));
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    let part = dir.join("part.mp4");
    let r = dl
        .download_file(
            &Url::parse(&format!("{base}/part.mp4")).unwrap(),
            &part,
            Arc::new(|_, _| {}),
        )
        .await;
    assert_eq!(r, Err(DownloadError::BadResponse(206)));
    assert!(!part.exists() && !part_path(&part).exists());
    let whole = dir.join("whole.mp4");
    let r = dl
        .download_file(
            &Url::parse(&format!("{base}/whole.mp4")).unwrap(),
            &whole,
            Arc::new(|_, _| {}),
        )
        .await;
    assert_eq!(r, Ok(4));
    let _ = std::fs::remove_dir_all(&dir);
}

/// [40차 T-P07] HLS 마지막 조각을 받은 뒤 들어온 취소는 완료로 확정하지 않는다(부분 파일도 지운다) — 조각 사이 검사는 더 없다.
#[tokio::test]
async fn pass40_cancel_after_last_segment_is_not_completed() {
    let base = serve_raw(|line| {
        if line.contains("/index.m3u8") {
            ok_body(b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\na.ts\n#EXT-X-ENDLIST\n")
        } else {
            ok_body(b"abcd")
        }
    })
    .await;
    let dir = std::env::temp_dir().join(format!("cview-dl-late-cancel-{}", uuid::Uuid::new_v4()));
    let out = dir.join("v.ts");
    let cancel = Arc::new(AtomicBool::new(false));
    let dl = VideoDownloader::new(cancel.clone());
    let c = cancel.clone();
    // 마지막(유일한) 조각의 진행 알림 때 취소한다.
    let r = dl
        .download_hls(
            &Url::parse(&format!("{base}/index.m3u8")).unwrap(),
            &out,
            Arc::new(move |p, _| {
                if p >= 1.0 {
                    c.store(true, Ordering::Relaxed);
                }
            }),
        )
        .await;
    assert_eq!(r, Err(DownloadError::Cancelled));
    assert!(!out.exists() && !part_path(&out).exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn part_and_iv_rules() {
    assert_eq!(
        part_path(Path::new("/a/b.mp4")),
        PathBuf::from("/a/b.mp4.part")
    );
    let iv = sequence_iv(0x0102);
    assert_eq!(&iv[..14], &[0u8; 14]);
    assert_eq!(&iv[14..], &[1, 2]);
}

#[test]
fn child_urls_inherit_signed_query() {
    let parent = Url::parse("https://cdn.example.com/hls/master.m3u8?_lsu_sa_=sig").unwrap();
    let child = Url::parse("https://cdn.example.com/hls/720.m3u8").unwrap();
    assert_eq!(
        inherit_query(&child, &parent).as_str(),
        "https://cdn.example.com/hls/720.m3u8?_lsu_sa_=sig"
    );
    let own = Url::parse("https://cdn.example.com/hls/a.ts?x=1").unwrap();
    assert_eq!(inherit_query(&own, &parent), own);
    let other = Url::parse("https://other.example.com/a.ts").unwrap();
    assert_eq!(inherit_query(&other, &parent), other);
}

#[test]
fn byte_ranges_continue_from_previous_end() {
    let r = ByteRange {
        length: 100,
        offset: Some(10),
    };
    assert_eq!(range_header(&r, None), ("bytes=10-109".into(), 110));
    let r2 = ByteRange {
        length: 50,
        offset: None,
    };
    assert_eq!(range_header(&r2, Some(110)), ("bytes=110-159".into(), 160));
}

/// 본문 1000바이트만 보내고 연결을 붙잡은 채 멈추는 서버.
/// 연결만 받고 응답 머리를 보내지 않는 서버.
async fn serve_silent() -> Url {
    use tokio::io::AsyncReadExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let _ = stream.read(&mut buf).await;
                tokio::time::sleep(Duration::from_secs(60)).await;
            });
        }
    });
    Url::parse(&format!("http://{addr}/v.mp4")).unwrap()
}

/// 응답 머리를 받기 전에 멈춘 요청도 취소가 바로 듣는다.
#[tokio::test]
async fn cancel_works_before_the_response_head_arrives() {
    let url = serve_silent().await;
    let dir = std::env::temp_dir().join(format!("cview-dl-head-{}", std::process::id()));
    let out = dir.join("v.mp4");
    let cancel = Arc::new(AtomicBool::new(false));
    let dl = VideoDownloader::new(cancel.clone());
    let c = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        c.store(true, Ordering::Relaxed);
    });
    let r = tokio::time::timeout(
        Duration::from_secs(5),
        dl.download_file(&url, &out, Arc::new(|_, _| {})),
    )
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        matches!(r, Ok(Err(DownloadError::Cancelled))),
        "취소 5초 뒤에도 끝나지 않았다: {r:?}"
    );
}

async fn serve_stalling_mp4() -> Url {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let mut resp = b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n".to_vec();
                resp.extend_from_slice(&[1u8; 1000]);
                let _ = stream.write_all(&resp).await;
                tokio::time::sleep(Duration::from_secs(60)).await;
            });
        }
    });
    Url::parse(&format!("http://{addr}/v.mp4")).unwrap()
}

/// 본문 도중 멈춘 연결에서도 취소가 바로 듣는다 — 예전엔 다음 조각이 올 때까지 '받는 중'으로 남았다.
#[tokio::test]
async fn cancel_works_while_the_body_stalls() {
    let url = serve_stalling_mp4().await;
    let dir = std::env::temp_dir().join(format!("cview-dl-stall-{}", std::process::id()));
    let out = dir.join("v.mp4");
    let cancel = Arc::new(AtomicBool::new(false));
    let dl = VideoDownloader::new(cancel.clone());
    let c = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        c.store(true, Ordering::Relaxed);
    });
    let r = tokio::time::timeout(
        Duration::from_secs(5),
        dl.download_file(&url, &out, Arc::new(|_, _| {})),
    )
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        matches!(r, Ok(Err(DownloadError::Cancelled))),
        "취소 5초 뒤에도 끝나지 않았다: {r:?}"
    );
}

/// 재생목록은 바로 주고, 조각 요청에는 응답 머리를 보내지 않는 서버.
async fn serve_hls_with_silent_segment() -> Url {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                if req.lines().next().unwrap_or("").contains("/index.m3u8") {
                    let body =
                        "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\na.ts\n#EXT-X-ENDLIST\n";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    return;
                }
                tokio::time::sleep(Duration::from_secs(60)).await;
            });
        }
    });
    Url::parse(&format!("http://{addr}/index.m3u8")).unwrap()
}

/// HLS 조각을 기다리는 동안에도 취소가 바로 듣는다 — 예전엔 시도 사이에만 봐서 최대 30초 '받는 중'으로 남았고,
/// 종료 때(3초 대기)는 빈 파일과 `.part` 가 남았다.
#[tokio::test]
async fn hls_cancel_works_while_a_segment_is_in_flight() {
    let url = serve_hls_with_silent_segment().await;
    let dir = std::env::temp_dir().join(format!("cview-dl-hls-seg-{}", std::process::id()));
    let out = dir.join("v.ts");
    let cancel = Arc::new(AtomicBool::new(false));
    let dl = VideoDownloader::new(cancel.clone());
    let c = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        c.store(true, Ordering::Relaxed);
    });
    let r = tokio::time::timeout(
        Duration::from_secs(5),
        dl.download_hls(&url, &out, Arc::new(|_, _| {})),
    )
    .await;
    let part_left = part_path(&out).exists();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        matches!(r, Ok(Err(DownloadError::Cancelled))),
        "취소 5초 뒤에도 끝나지 않았다: {r:?}"
    );
    assert!(!part_left, "취소 뒤 .part 가 남았다");
}

/// 재생목록 응답이 오지 않아도 취소가 바로 듣는다.
#[tokio::test]
async fn hls_cancel_works_while_the_playlist_stalls() {
    let url = serve_silent().await;
    let dir = std::env::temp_dir().join(format!("cview-dl-hls-pl-{}", std::process::id()));
    let out = dir.join("v.ts");
    let cancel = Arc::new(AtomicBool::new(false));
    let dl = VideoDownloader::new(cancel.clone());
    let c = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        c.store(true, Ordering::Relaxed);
    });
    let r = tokio::time::timeout(
        Duration::from_secs(5),
        dl.download_hls(&url, &out, Arc::new(|_, _| {})),
    )
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        matches!(r, Ok(Err(DownloadError::Cancelled))),
        "취소 5초 뒤에도 끝나지 않았다: {r:?}"
    );
}

async fn serve_byte_range_hls(mode: &'static str) -> (Url, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let playlist_url = Url::parse(&format!("http://{addr}/index.m3u8")).unwrap();
    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                if first_line.contains("/index.m3u8") {
                    let body = "#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-TARGETDURATION:4\n\
                                #EXT-X-BYTERANGE:2@0\n#EXTINF:2.0,\nmedia.mp4\n\
                                #EXT-X-BYTERANGE:2\n#EXTINF:2.0,\nmedia.mp4\n\
                                #EXT-X-ENDLIST\n";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    return;
                }
                let full = b"ABCD";
                match mode {
                    "200-full" => {
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            full.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.write_all(full).await;
                    }
                    "206-partial" => {
                        let range_line = req
                            .lines()
                            .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                            .unwrap_or("");
                        let (s, e) = if range_line.contains("0-1") {
                            (0usize, 1usize)
                        } else {
                            (2usize, 3usize)
                        };
                        let slice = &full[s..=e];
                        let resp = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {s}-{e}/4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            slice.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.write_all(slice).await;
                    }
                    _ => {
                        // 잘못된 206: 요청은 2바이트인데 전체 4바이트를 내려보낸다.
                        let resp = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            full.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.write_all(full).await;
                    }
                }
            });
        }
    });
    (playlist_url, handle)
}

#[tokio::test]
async fn hls_byte_range_handles_206_and_200_identically_and_rejects_bad_206() {
    let dir = std::env::temp_dir().join(format!("cview-dl-range-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();

    // 1) 정상 206 부분 응답 → 정확히 "ABCD" 4바이트
    let (url_206, h1) = serve_byte_range_hls("206-partial").await;
    let out_206 = dir.join("ok_206.mp4");
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    let received_before = cview_core::utils::traffic::received_bytes();
    let n_206 = dl
        .download_hls(&url_206, &out_206, Arc::new(|_, _| {}))
        .await
        .unwrap();
    h1.abort();
    assert_eq!(n_206, 4);
    assert_eq!(std::fs::read(&out_206).unwrap(), b"ABCD");
    // 다운로드가 받은 바이트(재생목록 + 조각 4바이트)도 앱 트래픽 계측에 들어간다 — 다른 테스트가 함께 늘릴 수 있어
    // '적어도'만 본다.
    assert!(cview_core::utils::traffic::received_bytes() >= received_before + 4 + 50);

    // 2) Range 를 무시하고 200 으로 전체 "ABCD" 를 돌려주는 서버 → 요청 구간만 잘라 같은 "ABCD" 4바이트
    let (url_200, h2) = serve_byte_range_hls("200-full").await;
    let out_200 = dir.join("ok_200.mp4");
    let n_200 = dl
        .download_hls(&url_200, &out_200, Arc::new(|_, _| {}))
        .await
        .unwrap();
    h2.abort();
    assert_eq!(n_200, 4);
    assert_eq!(std::fs::read(&out_200).unwrap(), b"ABCD");

    // 3) 요청 구간 길이와 다른 206 응답 → 완료 처리하지 않고 중단하며 부분 파일도 정리한다
    let (url_bad, h3) = serve_byte_range_hls("206-wrong-len").await;
    let out_bad = dir.join("bad_206.mp4");
    let err = dl
        .download_hls(&url_bad, &out_bad, Arc::new(|_, _| {}))
        .await;
    h3.abort();
    assert_eq!(err, Err(DownloadError::BadResponse(206)));
    assert!(!out_bad.exists());
    assert!(!part_path(&out_bad).exists());

    let _ = std::fs::remove_dir_all(&dir);
}

/// 요청 첫 줄을 보고 응답 바이트를 고르는 시험 서버. `hold` 면 응답을 쓴 뒤 연결을 끊지 않고 60초 붙든다.
async fn serve_raw(route: fn(&str) -> (Vec<u8>, bool)) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let (resp, hold) = route(req.lines().next().unwrap_or(""));
                let _ = stream.write_all(&resp).await;
                if hold {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
            });
        }
    });
    format!("http://{addr}")
}

fn ok_body(body: &[u8]) -> (Vec<u8>, bool) {
    let mut r = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .into_bytes();
    r.extend_from_slice(body);
    (r, false)
}

/// [39차 B-PLAY03] 빈 본문(200 · 길이 0)과 모두 빈틈(GAP)인 목록은 완료가 아니다 — 예전엔 0바이트 파일을 완료로 남겼다.
#[tokio::test]
async fn pass39_empty_downloads_fail_and_leave_no_files() {
    let base = serve_raw(|line| {
        if line.contains("/gap.m3u8") {
            ok_body(b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-GAP\n#EXTINF:4.0,\na.ts\n#EXT-X-GAP\n#EXTINF:4.0,\nb.ts\n#EXT-X-ENDLIST\n")
        } else {
            ok_body(b"")
        }
    })
    .await;
    let dir = std::env::temp_dir().join(format!("cview-dl-empty-{}", uuid::Uuid::new_v4()));
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    let mp4 = dir.join("v.mp4");
    let r = dl
        .download_file(
            &Url::parse(&format!("{base}/v.mp4")).unwrap(),
            &mp4,
            Arc::new(|_, _| {}),
        )
        .await;
    assert_eq!(r, Err(DownloadError::Empty));
    assert!(!mp4.exists() && !part_path(&mp4).exists());
    let ts = dir.join("v.ts");
    let r = dl
        .download_hls(
            &Url::parse(&format!("{base}/gap.m3u8")).unwrap(),
            &ts,
            Arc::new(|_, _| {}),
        )
        .await;
    assert_eq!(r, Err(DownloadError::Empty));
    assert!(!ts.exists() && !part_path(&ts).exists());
    let _ = std::fs::remove_dir_all(&dir);
}

/// [39차 B-PLAY06] 길이를 모르는 MP4 도 받은 바이트를 알린다 — 예전엔 진행 콜백이 0회라 받는 내내 '0 B' 였다.
#[tokio::test]
async fn pass39_unknown_length_mp4_reports_bytes() {
    let base = serve_raw(|_| {
        let mut r = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_vec();
        r.extend_from_slice(&[7u8; 5000]);
        (r, false)
    })
    .await;
    let dir = std::env::temp_dir().join(format!("cview-dl-nolen-{}", uuid::Uuid::new_v4()));
    let out = dir.join("v.mp4");
    let seen = Arc::new(std::sync::Mutex::new(Vec::<(f64, u64)>::new()));
    let log = seen.clone();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    let n = dl
        .download_file(
            &Url::parse(&format!("{base}/v.mp4")).unwrap(),
            &out,
            Arc::new(move |p, b| log.lock().unwrap().push((p, b))),
        )
        .await
        .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(n, 5000);
    let seen = seen.lock().unwrap();
    assert!(!seen.is_empty(), "길이 모름 응답에 진행 콜백이 없다");
    assert_eq!(seen.last().unwrap().1, 5000);
    assert!(seen.iter().all(|(p, _)| *p == 0.0));
}

/// [39차 A-PLAY03] Range 를 무시한 200 은 구간 끝까지만 읽는다 — 서버가 본문 뒤쪽을 보내지 않고 붙들어도(큰 자원의
/// 나머지를 받는 중과 같다) 필요한 구간을 다 받았으면 바로 끝난다. 예전엔 본문 끝(EOF)까지 기다렸다.
#[tokio::test]
async fn pass39_ignored_range_200_stops_after_the_needed_bytes() {
    let base = serve_raw(|line| {
        if line.contains("/index.m3u8") {
            ok_body(b"#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-TARGETDURATION:4\n#EXT-X-BYTERANGE:2@0\n#EXTINF:2.0,\nmedia.mp4\n#EXT-X-BYTERANGE:2\n#EXTINF:2.0,\nmedia.mp4\n#EXT-X-ENDLIST\n")
        } else {
            // 64MiB 라고 알리고 앞 4바이트만 보낸 채 붙든다.
            let mut r = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", 64 * 1024 * 1024).into_bytes();
            r.extend_from_slice(b"ABCD");
            (r, true)
        }
    })
    .await;
    let dir = std::env::temp_dir().join(format!("cview-dl-early-{}", uuid::Uuid::new_v4()));
    let out = dir.join("v.mp4");
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    let r = tokio::time::timeout(
        Duration::from_secs(10),
        dl.download_hls(
            &Url::parse(&format!("{base}/index.m3u8")).unwrap(),
            &out,
            Arc::new(|_, _| {}),
        ),
    )
    .await;
    let data = std::fs::read(&out).ok();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        matches!(r, Ok(Ok(4))),
        "필요한 구간을 받고도 끝나지 않았다: {r:?}"
    );
    assert_eq!(data.as_deref(), Some(&b"ABCD"[..]));
}

// MARK: - [D1] 이어받기·백오프·서명 만료

/// 요청 전체(머리 포함)와 같은 경로의 몇 번째 요청인지(1부터)를 보고 응답을 고르는 시험 서버. 요청 기록도 남긴다.
type Responder = Arc<dyn Fn(&str, usize) -> Vec<u8> + Send + Sync>;

struct Served {
    base: String,
    log: Arc<std::sync::Mutex<Vec<String>>>,
}

impl Served {
    /// 그 경로(쿼리 제외)로 온 요청의 머리 전체.
    fn requests(&self, path: &str) -> Vec<String> {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|r| request_path(r) == path)
            .cloned()
            .collect()
    }
}

fn request_path(req: &str) -> &str {
    let target = req
        .lines()
        .next()
        .unwrap_or("")
        .split(' ')
        .nth(1)
        .unwrap_or("");
    target.split('?').next().unwrap_or("")
}

fn range_of(req: &str) -> Option<String> {
    req.lines()
        .find(|l| l.to_ascii_lowercase().starts_with("range:"))
        .map(|l| l[6..].trim().to_string())
}

async fn serve_with(respond: Responder) -> Served {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let log = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let hits = Arc::new(std::sync::Mutex::new(HashMap::<String, usize>::new()));
    let (l, h) = (log.clone(), hits.clone());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let (log, hits, respond) = (l.clone(), h.clone(), respond.clone());
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = request_path(&req).to_string();
                let hit = {
                    let mut hits = hits.lock().unwrap();
                    let c = hits.entry(path).or_insert(0);
                    *c += 1;
                    *c
                };
                log.lock().unwrap().push(req.clone());
                let resp = respond(&req, hit);
                let _ = stream.write_all(&resp).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    Served {
        base: format!("http://{addr}"),
        log,
    }
}

fn http(status: &str, headers: &[(&str, String)], body: &[u8]) -> Vec<u8> {
    let mut r = format!("HTTP/1.1 {status}\r\nConnection: close\r\n");
    for (k, v) in headers {
        r.push_str(&format!("{k}: {v}\r\n"));
    }
    if !headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("content-length"))
    {
        r.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    r.push_str("\r\n");
    let mut out = r.into_bytes();
    out.extend_from_slice(body);
    out
}

fn fast_retry() -> RetryPolicy {
    RetryPolicy {
        base: Duration::from_millis(10),
        max: Duration::from_millis(20),
        total: Duration::from_millis(60),
    }
}

fn temp_dir(tag: &str) -> PathBuf {
    std::env::temp_dir().join(format!("cview-dl-{tag}-{}", uuid::Uuid::new_v4()))
}

const THREE_SEGMENTS: &[u8] = b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:4.0,\na.m4s\n#EXTINF:4.0,\nb.m4s\n#EXTINF:4.0,\nc.m4s\n#EXT-X-ENDLIST\n";

/// 조각 하나가 계속 실패하면 백오프 상한에서 끝나되 `.part`·상태 파일을 남기고, 다시 받으면 실패한 조각부터 잇는다 —
/// 예전엔 조각 하나만 실패해도 받은 것을 모두 지우고 처음부터 다시 받아야 했다. init 은 두 번 쓰지 않는다.
#[tokio::test]
async fn hls_failure_keeps_part_and_resumes_from_the_failed_segment() {
    let broken = Arc::new(AtomicBool::new(true));
    let b = broken.clone();
    let served = serve_with(Arc::new(move |req, _| match request_path(req) {
        "/v/index.m3u8" => http("200 OK", &[], THREE_SEGMENTS),
        "/v/init.mp4" => http("200 OK", &[], b"INIT"),
        "/v/a.m4s" => http("200 OK", &[], b"AAAA"),
        "/v/b.m4s" if b.load(Ordering::Relaxed) => http("503 Service Unavailable", &[], b"busy"),
        "/v/b.m4s" => http("200 OK", &[], b"BBBB"),
        "/v/c.m4s" => http("200 OK", &[], b"CCCC"),
        _ => http("404 Not Found", &[], b""),
    }))
    .await;
    let dir = temp_dir("hls-resume");
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v/index.m3u8", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false))).with_retry_policy(fast_retry());
    let first = dl.download_hls(&url, &out, Arc::new(|_, _| {})).await;
    assert_eq!(first, Err(DownloadError::BadResponse(503)));
    assert!(!out.exists());
    assert!(
        has_resumable_part(&out),
        "다시 받으면 될 실패인데 .part 를 지웠다"
    );
    assert_eq!(std::fs::read(part_path(&out)).unwrap(), b"INITAAAA");
    assert!(
        served.requests("/v/b.m4s").len() >= 2,
        "백오프로 다시 시도하지 않았다"
    );

    broken.store(false, Ordering::Relaxed);
    let seen = Arc::new(std::sync::Mutex::new(Vec::<f64>::new()));
    let log = seen.clone();
    let n = dl
        .download_hls(
            &url,
            &out,
            Arc::new(move |p, _| log.lock().unwrap().push(p)),
        )
        .await
        .unwrap();
    let data = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(data, b"INITAAAABBBBCCCC");
    assert_eq!(n, data.len() as u64);
    assert_eq!(
        served.requests("/v/a.m4s").len(),
        1,
        "이어받기가 받은 조각을 다시 받았다"
    );
    assert_eq!(
        served.requests("/v/init.mp4").len(),
        1,
        "이어받기가 init 을 다시 받았다"
    );
    assert!(!part_path(&out).exists() && !resume_state_path(&out).exists());
    // 이어받은 위치(3조각 중 1개)부터 진행률을 알린다.
    assert!((seen.lock().unwrap()[0] - 1.0 / 3.0).abs() < 1e-9);
}

/// `.part` 가 상태 파일보다 길면(마지막 기록 뒤 반쯤 쓴 바이트) 잘라 내고 잇는다 — 조각 경계가 어긋나지 않게.
/// 목록이 바뀌었으면(지문이 다르다) 남은 `.part` 를 쓰지 않고 처음부터 받는다.
#[tokio::test]
async fn hls_resume_trims_tail_and_ignores_a_different_playlist() {
    let served = serve_with(Arc::new(|req, _| match request_path(req) {
        "/v/index.m3u8" => http("200 OK", &[], THREE_SEGMENTS),
        "/v/other.m3u8" => http(
            "200 OK",
            &[],
            b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nc.m4s\n#EXT-X-ENDLIST\n",
        ),
        "/v/init.mp4" => http("200 OK", &[], b"INIT"),
        "/v/a.m4s" => http("200 OK", &[], b"AAAA"),
        "/v/b.m4s" => http("200 OK", &[], b"BBBB"),
        "/v/c.m4s" => http("200 OK", &[], b"CCCC"),
        _ => http("404 Not Found", &[], b""),
    }))
    .await;
    let dir = temp_dir("hls-trim");
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v/index.m3u8", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    // 첫 조각까지 쓴 상태 + 둘째 조각 반쪽.
    let segments = dl.media_segments(&url).await.unwrap();
    let mut state = ResumeState::fresh("hls", &hls_fingerprint(&segments));
    state.bytes = 8;
    state.next_index = 1;
    state.media = true;
    std::fs::write(part_path(&out), b"INITAAAABB").unwrap();
    std::fs::write(resume_state_path(&out), serde_json::to_vec(&state).unwrap()).unwrap();
    dl.download_hls(&url, &out, Arc::new(|_, _| {}))
        .await
        .unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), b"INITAAAABBBBCCCC");
    assert!(served.requests("/v/a.m4s").is_empty());

    // 다른 목록의 상태 파일은 쓰지 않는다.
    let other = dir.join("o.mp4");
    std::fs::write(part_path(&other), b"INITAAAA").unwrap();
    std::fs::write(
        resume_state_path(&other),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
    let other_url = Url::parse(&format!("{}/v/other.m3u8", served.base)).unwrap();
    dl.download_hls(&other_url, &other, Arc::new(|_, _| {}))
        .await
        .unwrap();
    let data = std::fs::read(&other).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(data, b"CCCC");
}

/// 조각이 403(서명 만료)이면 주소를 새로 받아 재생목록을 다시 읽고 같은 조각부터 잇는다.
#[tokio::test]
async fn hls_expired_signature_refreshes_the_playlist_and_continues() {
    let served = serve_with(Arc::new(|req, _| {
        let fresh = req.lines().next().unwrap_or("").contains("sig=new");
        match request_path(req) {
            "/v/index.m3u8" => http("200 OK", &[], THREE_SEGMENTS),
            "/v/init.mp4" => http("200 OK", &[], b"INIT"),
            "/v/a.m4s" => http("200 OK", &[], b"AAAA"),
            // 둘째 조각부터는 새 서명이어야 한다.
            "/v/b.m4s" | "/v/c.m4s" if !fresh => http("403 Forbidden", &[], b"expired"),
            "/v/b.m4s" => http("200 OK", &[], b"BBBB"),
            "/v/c.m4s" => http("200 OK", &[], b"CCCC"),
            _ => http("404 Not Found", &[], b""),
        }
    }))
    .await;
    let dir = temp_dir("hls-403");
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v/index.m3u8?sig=old", served.base)).unwrap();
    let fresh = Url::parse(&format!("{}/v/index.m3u8?sig=new", served.base)).unwrap();
    let refreshes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let r = refreshes.clone();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false))).with_refresher(Arc::new(
        move || {
            r.fetch_add(1, Ordering::Relaxed);
            let fresh = fresh.clone();
            Box::pin(async move { Some(fresh) })
        },
    ));
    dl.download_hls(&url, &out, Arc::new(|_, _| {}))
        .await
        .unwrap();
    let data = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(
        data, b"INITAAAABBBBCCCC",
        "init 을 다시 썼거나 조각이 빠졌다"
    );
    assert_eq!(refreshes.load(Ordering::Relaxed), 1);
    assert_eq!(served.requests("/v/a.m4s").len(), 1);
}

/// MP4 가 받는 도중 끊기면 받은 곳부터 `Range` 로 다시 요청해 잇는다(206).
#[tokio::test]
async fn mp4_resumes_with_range_after_a_cut() {
    let body: Vec<u8> = (0..200u32).map(|i| (i % 251) as u8).collect();
    let full = body.clone();
    let served = serve_with(Arc::new(move |req, hit| match range_of(req) {
        // 처음에는 길이 200 이라 알리고 80 바이트만 보낸 채 끊는다.
        None if hit == 1 => {
            let mut r = http("200 OK", &[("Content-Length", "200".into())], b"");
            r.extend_from_slice(&full[..80]);
            r
        }
        None => http("200 OK", &[], &full),
        Some(range) => {
            let start: usize = range
                .trim_start_matches("bytes=")
                .trim_end_matches('-')
                .parse()
                .unwrap();
            http(
                "206 Partial Content",
                &[("Content-Range", format!("bytes {start}-199/200"))],
                &full[start..],
            )
        }
    }))
    .await;
    let dir = temp_dir("mp4-range");
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v.mp4", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false))).with_retry_policy(fast_retry());
    let n = dl
        .download_file(&url, &out, Arc::new(|_, _| {}))
        .await
        .unwrap();
    let data = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(n, 200);
    assert_eq!(data, body);
    let reqs = served.requests("/v.mp4");
    assert_eq!(reqs.len(), 2);
    assert_eq!(range_of(&reqs[1]).as_deref(), Some("bytes=80-"));
}

/// 남은 `.part` 를 이어받으려는데 서버가 Range 를 무시하고 200 전체를 주면 처음부터 쓴다(앞부분이 두 번 붙지 않는다).
/// 다른 주소(파일)의 `.part` 는 쓰지 않는다.
#[tokio::test]
async fn mp4_resume_restarts_when_the_server_ignores_range() {
    let served = serve_with(Arc::new(|_, _| http("200 OK", &[], b"0123456789"))).await;
    let dir = temp_dir("mp4-norange");
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v.mp4?sig=1", served.base)).unwrap();
    let mut state = ResumeState::fresh("file", &url_identity(&url));
    state.bytes = 4;
    std::fs::write(part_path(&out), b"0123").unwrap();
    std::fs::write(resume_state_path(&out), serde_json::to_vec(&state).unwrap()).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    let n = dl
        .download_file(&url, &out, Arc::new(|_, _| {}))
        .await
        .unwrap();
    assert_eq!(n, 10);
    assert_eq!(std::fs::read(&out).unwrap(), b"0123456789");
    assert_eq!(
        range_of(&served.requests("/v.mp4")[0]).as_deref(),
        Some("bytes=4-"),
        "남은 .part 를 잇지 않았다"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// 여러 번 실패해 이번 받기가 끝나도 MP4 의 받은 부분은 남고, 다음 받기가 `Range` 로 잇는다.
#[tokio::test]
async fn mp4_failure_keeps_part_for_the_next_download() {
    let down = Arc::new(AtomicBool::new(true));
    let d = down.clone();
    let served = serve_with(Arc::new(move |req, _| {
        if range_of(req).is_none() {
            // 길이 10 이라 알리고 4 바이트만 보낸 채 끊는다.
            let mut r = http("200 OK", &[("Content-Length", "10".into())], b"");
            r.extend_from_slice(b"0123");
            return r;
        }
        if d.load(Ordering::Relaxed) {
            return http("502 Bad Gateway", &[], b"");
        }
        http(
            "206 Partial Content",
            &[("Content-Range", "bytes 4-9/10".into())],
            b"456789",
        )
    }))
    .await;
    let dir = temp_dir("mp4-keep");
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v.mp4", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false))).with_retry_policy(fast_retry());
    let first = dl.download_file(&url, &out, Arc::new(|_, _| {})).await;
    assert_eq!(first, Err(DownloadError::BadResponse(502)));
    assert!(has_resumable_part(&out));
    down.store(false, Ordering::Relaxed);
    let n = dl
        .download_file(&url, &out, Arc::new(|_, _| {}))
        .await
        .unwrap();
    let data = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(n, 10);
    assert_eq!(data, b"0123456789");
}

/// 취소는 이어받기용 부분 파일도 지운다(사용자가 그만둔 받기).
#[tokio::test]
async fn cancel_discards_resumable_part() {
    let served = serve_with(Arc::new(|_, _| http("503 Service Unavailable", &[], b""))).await;
    let dir = temp_dir("cancel-part");
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v.mp4", served.base)).unwrap();
    let mut state = ResumeState::fresh("file", &url_identity(&url));
    state.bytes = 4;
    std::fs::write(part_path(&out), b"0123").unwrap();
    std::fs::write(resume_state_path(&out), serde_json::to_vec(&state).unwrap()).unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let dl = VideoDownloader::new(cancel.clone());
    let c = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        c.store(true, Ordering::Relaxed);
    });
    let r = tokio::time::timeout(
        Duration::from_secs(5),
        dl.download_file(&url, &out, Arc::new(|_, _| {})),
    )
    .await;
    let left = part_path(&out).exists() || resume_state_path(&out).exists();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(matches!(r, Ok(Err(DownloadError::Cancelled))), "{r:?}");
    assert!(!left, "취소 뒤 이어받기 파일이 남았다");
}

/// [D4] 네트워크 복구 신호가 오면 긴 백오프를 다 기다리지 않고 바로 다시 시도한다.
#[tokio::test]
async fn recovery_signal_skips_the_backoff_wait() {
    let served = serve_with(Arc::new(|_, hit| {
        if hit == 1 {
            http("503 Service Unavailable", &[], b"")
        } else {
            http("200 OK", &[], b"done")
        }
    }))
    .await;
    let dir = temp_dir("recovery");
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v.mp4", served.base)).unwrap();
    let dl =
        VideoDownloader::new(Arc::new(AtomicBool::new(false))).with_retry_policy(RetryPolicy {
            base: Duration::from_secs(60),
            max: Duration::from_secs(60),
            total: Duration::from_secs(600),
        });
    tokio::spawn(async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        crate::net_recovery::notify();
    });
    let r = tokio::time::timeout(
        Duration::from_secs(10),
        dl.download_file(&url, &out, Arc::new(|_, _| {})),
    )
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        matches!(r, Ok(Ok(4))),
        "복구 신호에도 백오프를 다 기다렸다: {r:?}"
    );
}

#[test]
fn backoff_grows_to_the_cap_and_stops_at_the_total() {
    let mut b = Backoff::new(RetryPolicy {
        base: Duration::from_secs(1),
        max: Duration::from_secs(30),
        total: Duration::from_secs(100),
    });
    let mut delays = Vec::new();
    while let Some(d) = b.next_delay() {
        delays.push(d.as_secs());
        b.attempt += 1;
        b.waited += d;
    }
    assert_eq!(delays, vec![1, 2, 4, 8, 16, 30, 30, 9]);
    b.reset();
    assert_eq!(b.next_delay(), Some(Duration::from_secs(1)));
}

#[test]
fn fingerprint_ignores_signatures_but_not_segments() {
    let parser = HlsManifestParser::new();
    let parse = |text: &str, base: &str| {
        parser
            .parse_media_playlist(text, &Url::parse(base).unwrap())
            .unwrap()
            .segments
    };
    let list = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts?sig=1\n#EXTINF:4,\nb.ts?sig=1\n";
    let resigned = list.replace("sig=1", "sig=2");
    let shorter = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts?sig=1\n";
    let a = hls_fingerprint(&parse(list, "https://cdn.example.com/v/index.m3u8"));
    assert_eq!(
        a,
        hls_fingerprint(&parse(&resigned, "https://cdn.example.com/v/index.m3u8"))
    );
    assert_ne!(
        a,
        hls_fingerprint(&parse(shorter, "https://cdn.example.com/v/index.m3u8"))
    );
    assert_eq!(
        content_range_start("bytes 80-199/200"),
        Some((80, Some(200)))
    );
    assert_eq!(content_range_start("bytes 80-199/*"), Some((80, None)));
    assert_eq!(content_range_start("bytes */200"), None);
}

// MARK: - 1.0 뒤 결함

/// 서버가 Range 를 무시하고 늘 같은 곳에서 끊으면 재시도 상한에서 끝난다 — 예전엔 0부터 다시 받는 바이트도 진척으로 세어
/// 끝없이 되풀이했다.
#[tokio::test]
async fn mp4_gives_up_when_every_restart_is_cut_at_the_same_place() {
    let served = serve_with(Arc::new(|_, _| {
        let mut r = http("200 OK", &[("Content-Length", "10".into())], b"");
        r.extend_from_slice(b"0123");
        r
    }))
    .await;
    let dir = temp_dir("mp4-loop");
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v.mp4", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false))).with_retry_policy(fast_retry());
    let r = tokio::time::timeout(
        Duration::from_secs(10),
        dl.download_file(&url, &out, Arc::new(|_, _| {})),
    )
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        matches!(r, Ok(Err(DownloadError::Network(_)))),
        "끝없이 다시 받았다: {r:?}"
    );
}

/// 길이가 다른 두 파일을 번갈아 주는 서버(배포 중인 서버 둘)에서도 재시도 상한에서 끝난다.
#[tokio::test]
async fn mp4_gives_up_when_two_servers_keep_swapping_the_file() {
    let served = serve_with(Arc::new(|req, hit| {
        if range_of(req).is_some() {
            return http(
                "206 Partial Content",
                &[("Content-Range", format!("bytes 4-7/{}", 8 + hit % 2))],
                b"4567",
            );
        }
        // 처음부터 받을 때의 길이는 다음 이어받기의 길이와 늘 다르다.
        let total = 8 + hit % 2;
        let mut r = http("200 OK", &[("Content-Length", total.to_string())], b"");
        r.extend_from_slice(b"0123");
        r
    }))
    .await;
    let dir = temp_dir("mp4-swap");
    let url = Url::parse(&format!("{}/v.mp4", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false))).with_retry_policy(fast_retry());
    let r = tokio::time::timeout(
        Duration::from_secs(10),
        dl.download_file(&url, &dir.join("v.mp4"), Arc::new(|_, _| {})),
    )
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        matches!(r, Ok(Err(DownloadError::Network(_)))),
        "끝없이 다시 받았다: {r:?}"
    );
}

/// 서명 만료로 새로 받은 주소가 다른 파일이거나, 같은 주소라도 전체 길이가 달라졌으면 앞부분에 잇지 않고 처음부터 받는다.
#[tokio::test]
async fn mp4_does_not_join_two_different_files() {
    let served = serve_with(Arc::new(|req, hit| {
        match (request_path(req), range_of(req).is_some()) {
            // 앞부분만 주고 끊은 뒤, 이어받기에는 만료로 답한다.
            ("/old.mp4", false) => {
                let mut r = http("200 OK", &[("Content-Length", "8".into())], b"");
                r.extend_from_slice(b"AAAA");
                r
            }
            ("/old.mp4", true) => http("403 Forbidden", &[], b""),
            ("/new.mp4", true) => http(
                "206 Partial Content",
                &[("Content-Range", "bytes 4-7/8".into())],
                b"BBBB",
            ),
            ("/new.mp4", false) => http("200 OK", &[], b"BBBBBBBB"),
            // 받는 사이 파일이 바뀌었다 — 길이 8 → 6.
            ("/changed.mp4", false) if hit == 1 => {
                let mut r = http("200 OK", &[("Content-Length", "8".into())], b"");
                r.extend_from_slice(b"AAAA");
                r
            }
            ("/changed.mp4", true) => http(
                "206 Partial Content",
                &[("Content-Range", "bytes 4-5/6".into())],
                b"CC",
            ),
            _ => http("200 OK", &[], b"CCCCCC"),
        }
    }))
    .await;
    let dir = temp_dir("mp4-mix");
    let next = Url::parse(&format!("{}/new.mp4", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)))
        .with_retry_policy(fast_retry())
        .with_refresher(Arc::new(move || {
            let next = next.clone();
            Box::pin(async move { Some(next) })
        }));
    let mut got = Vec::new();
    for name in ["old.mp4", "changed.mp4"] {
        let out = dir.join(name);
        let url = Url::parse(&format!("{}/{name}", served.base)).unwrap();
        dl.download_file(&url, &out, Arc::new(|_, _| {}))
            .await
            .unwrap();
        got.push(std::fs::read(&out).unwrap());
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(got[0], b"BBBBBBBB", "두 파일이 섞였다");
    assert_eq!(got[1], b"CCCCCC", "길이가 바뀐 파일을 이어 붙였다");
}

/// 이어받기 상태를 적지 못해도(백신·색인기가 잡음) 받기는 계속되고, 실패로 끝나도 앞 기록이 있으면 받은 파일을 남긴다.
#[tokio::test]
async fn unwritable_resume_state_does_not_lose_the_download() {
    let served = serve_with(Arc::new(|req, _| match request_path(req) {
        "/v/index.m3u8" => http("200 OK", &[], THREE_SEGMENTS),
        "/v/init.mp4" => http("200 OK", &[], b"INIT"),
        _ => http("200 OK", &[], b"DATA"),
    }))
    .await;
    let dir = temp_dir("state-fail");
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("v.mp4");
    // 상태 파일의 임시 이름을 폴더로 막아 둔다 — 쓰기가 늘 실패한다.
    let mut tmp = resume_state_path(&out).into_os_string();
    tmp.push(".tmp");
    std::fs::create_dir_all(PathBuf::from(&tmp).join("x")).unwrap();
    let url = Url::parse(&format!("{}/v/index.m3u8", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    let r = dl.download_hls(&url, &out, Arc::new(|_, _| {})).await;
    assert_eq!(r, Ok(16));
    assert_eq!(std::fs::read(&out).unwrap(), b"INITDATADATADATA");

    // 앞 기록(4바이트)이 있는 채로 마지막 기록만 실패 — 부분 파일을 지우지 않는다.
    let kept = dir.join("k.mp4");
    let mut state = ResumeState::fresh("file", "f");
    state.bytes = 4;
    std::fs::write(part_path(&kept), b"0123").unwrap();
    std::fs::write(
        resume_state_path(&kept),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
    let mut part = PartFile::open(&kept, "file", "f").await.unwrap();
    part.write(b"4567").await.unwrap();
    let mut tmp = resume_state_path(&kept).into_os_string();
    tmp.push(".tmp");
    std::fs::create_dir_all(PathBuf::from(&tmp).join("x")).unwrap();
    part.keep().await;
    let resumable = has_resumable_part(&kept);
    let _ = std::fs::remove_dir_all(&dir);
    assert!(resumable, "상태 파일 쓰기 실패로 받은 파일을 지웠다");
}

/// 서명 만료 뒤 새 재생목록을 잠깐 못 읽으면(404·오류 화면) 받은 조각을 남겨 다음 받기가 잇고, 주소를 새로 받는 동안에도
/// 취소가 곧바로 듣는다.
#[tokio::test]
async fn hls_refresh_trouble_keeps_the_part_and_hears_cancel() {
    let served = serve_with(Arc::new(|req, hit| match request_path(req) {
        "/v/index.m3u8" if hit == 1 => http("200 OK", &[], THREE_SEGMENTS),
        "/v/index.m3u8" => http("404 Not Found", &[], b""),
        "/v/init.mp4" => http("200 OK", &[], b"INIT"),
        "/v/a.m4s" => http("200 OK", &[], b"AAAA"),
        "/w/index.m3u8" => http("200 OK", &[], THREE_SEGMENTS),
        _ => http("403 Forbidden", &[], b""),
    }))
    .await;
    let dir = temp_dir("refresh-404");
    let out = dir.join("v.mp4");
    let url = Url::parse(&format!("{}/v/index.m3u8", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false))).with_retry_policy(fast_retry());
    let r = dl.download_hls(&url, &out, Arc::new(|_, _| {})).await;
    assert_eq!(r, Err(DownloadError::BadResponse(403)));
    assert!(has_resumable_part(&out), "받은 조각을 버렸다");

    let cancel = Arc::new(AtomicBool::new(false));
    let c = cancel.clone();
    let dl = VideoDownloader::new(cancel).with_refresher(Arc::new(move || {
        c.store(true, Ordering::Relaxed);
        Box::pin(std::future::pending())
    }));
    let url = Url::parse(&format!("{}/w/index.m3u8", served.base)).unwrap();
    let r = tokio::time::timeout(
        Duration::from_secs(5),
        dl.download_hls(&url, &dir.join("w.mp4"), Arc::new(|_, _| {})),
    )
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(matches!(r, Ok(Err(DownloadError::Cancelled))), "{r:?}");
}

/// 요청 실패 글에 서명이 붙은 주소가 들어가지 않는다(로그·실패 이력에 남는다).
#[tokio::test]
async fn network_errors_do_not_carry_the_signed_url() {
    let err = reqwest::Client::new()
        .get("http://127.0.0.1:1/v.mp4?sig=secret")
        .send()
        .await
        .unwrap_err();
    let text = network_error(err).to_string();
    assert!(
        !text.contains("secret") && !text.contains("v.mp4"),
        "{text}"
    );
}

/// 다 받은 뒤 최종 이름으로 바꾸지 못해도 받은 파일을 남긴다 — 다음 받기는 조각을 하나도 다시 받지 않고 마친다.
#[tokio::test]
async fn failed_final_rename_keeps_the_finished_part() {
    let served = serve_with(Arc::new(|req, _| match request_path(req) {
        "/v/index.m3u8" => http("200 OK", &[], THREE_SEGMENTS),
        "/v/init.mp4" => http("200 OK", &[], b"INIT"),
        _ => http("200 OK", &[], b"DATA"),
    }))
    .await;
    let dir = temp_dir("rename-fail");
    let out = dir.join("v.mp4");
    // 최종 이름 자리를 비어 있지 않은 폴더로 막는다 — 이름 바꾸기가 늘 실패한다.
    std::fs::create_dir_all(out.join("x")).unwrap();
    let url = Url::parse(&format!("{}/v/index.m3u8", served.base)).unwrap();
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    let r = dl.download_hls(&url, &out, Arc::new(|_, _| {})).await;
    assert!(matches!(r, Err(DownloadError::WriteFailed(_))), "{r:?}");
    assert!(has_resumable_part(&out), "다 받은 파일을 지웠다");

    std::fs::remove_dir_all(&out).unwrap();
    let before = served.log.lock().unwrap().len();
    let r = dl.download_hls(&url, &out, Arc::new(|_, _| {})).await;
    assert_eq!(r, Ok(16));
    assert_eq!(std::fs::read(&out).unwrap(), b"INITDATADATADATA");
    let again = served.log.lock().unwrap()[before..]
        .iter()
        .filter(|req| request_path(req).ends_with(".m4s"))
        .count();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(again, 0, "이미 받은 조각을 다시 받았다");
}

/// 쓰기 실패(디스크 가득)는 마지막으로 적어 둔 위치까지 남긴다. 적어 둔 위치가 없으면 지운다.
#[tokio::test]
async fn write_failure_keeps_the_last_saved_position() {
    let dir = temp_dir("disk-full");
    let dl = VideoDownloader::new(Arc::new(AtomicBool::new(false)));
    let full = || DownloadError::WriteFailed("디스크 가득".into());
    let out = dir.join("v.mp4");
    let r = dl
        .run_part(&out, "file", "f", async |part| {
            part.write(b"0123").await?;
            part.checkpoint().await?;
            part.write(b"45").await?;
            Err(full())
        })
        .await;
    assert_eq!(r, Err(full()));
    let part = PartFile::open(&out, "file", "f").await.unwrap();
    assert!(part.resumed, "적어 둔 위치까지 남기지 않았다");
    assert_eq!(part.bytes(), 4);
    drop(part);

    let fresh = dir.join("w.mp4");
    let r = dl
        .run_part(&fresh, "file", "f", async |part| {
            part.write(b"01").await?;
            Err(full())
        })
        .await;
    assert_eq!(r, Err(full()));
    let left = part_path(&fresh).exists();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(!left, "이을 수 없는 부분 파일이 남았다");
}
