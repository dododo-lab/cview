//! `Sources/CViewPlayer/MediaResponsePolicy.swift` 포팅.
//!
//! 응답 메타데이터가 우선이고 URL 경로는 일반 CDN 헤더일 때의 폴백일 뿐이다.
//! 암호화된 바이트를 들여다보거나 컨테이너를 추측하려고 미디어 조각을 붙잡지 않는다.

use url::Url;

use super::playback_key_access::is_key_url;

/// 재생목록 본문 상한(2 MiB).
pub const MAXIMUM_PLAYLIST_BYTES: usize = 2 * 1024 * 1024;

/// 응답 본문을 `max` 바이트까지만 읽는다 — 넘으면(알린 길이로든 실제로든) 그 자리에서 끊고 `Err`.
/// 재생목록·마스터 매니페스트처럼 작아야 하는 응답에 쓴다. 예전엔 마스터 갱신·녹화 재생목록을 길이 제한 없이
/// 통째로 메모리에 받아, 잘못된 응답(오류 페이지가 아닌 큰 파일·끝나지 않는 본문)이 30초 동안 메모리를 끝없이 채울 수 있었다.
pub(crate) async fn read_body_capped(
    mut response: reqwest::Response,
    max: usize,
) -> Result<Vec<u8>, String> {
    if response.content_length().is_some_and(|l| l as usize > max) {
        return Err("응답이 너무 큽니다".into());
    }
    let mut data = Vec::new();
    // 오류 글에 주소를 싣지 않는다 — 재생 주소의 질의에는 서명·키가 들어 있다
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| e.without_url().to_string())?
    {
        if chunk.len() > max - data.len() {
            return Err("응답이 너무 큽니다".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

/// `Content-Type` 의 미디어 타입 부분(소문자, 파라미터 제거).
pub fn media_type(value: Option<&str>) -> String {
    value
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .map_or_else(
            || "application/octet-stream".into(),
            |s| s.trim_matches([' ', '\t']).to_lowercase(),
        )
}

/// URL 마지막 경로 요소의 확장자(소문자). Foundation `pathExtension` 과 같다.
pub fn path_extension(url: &Url) -> String {
    raw_path_extension(url).to_lowercase()
}

/// [`path_extension`] 의 원문(대소문자 그대로) — 할당 없이 비교할 때 쓴다.
fn raw_path_extension(url: &Url) -> &str {
    let last = url
        .path_segments()
        .and_then(|mut s| s.next_back())
        .unwrap_or("");
    match last.rfind('.') {
        Some(i) if i > 0 && i + 1 < last.len() => &last[i + 1..],
        _ => "",
    }
}

/// 확장자가 `candidates`(소문자) 중 하나인가 — 대소문자 무시, 할당 없음.
fn extension_is(url: &Url, candidates: &[&str]) -> bool {
    let ext = raw_path_extension(url);
    candidates.iter().any(|c| ext.eq_ignore_ascii_case(c))
}

/// `Content-Type` 의 미디어 타입 부분이 `candidates`(소문자) 중 하나인가 — [`media_type`] 과 같은 판정, 할당 없음.
fn media_type_is(value: Option<&str>, candidates: &[&str]) -> bool {
    let mime = value
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or("")
        .trim_matches([' ', '\t']);
    candidates.iter().any(|c| mime.eq_ignore_ascii_case(c))
}

pub fn playlist_path(url: &Url) -> bool {
    extension_is(url, &["m3u8", "m3u"])
}

/// 200 응답이 재생목록인가.
pub fn is_playlist(
    status: u16,
    content_type: Option<&str>,
    response_url: Option<&Url>,
    requested_url: &Url,
) -> bool {
    if status != 200 {
        return false;
    }
    // 미디어 조각마다 부른다 — 예전엔 타입을 소문자로 복사해 비교했다(할당 없이 같은 판정).
    if media_type_is(
        content_type,
        &[
            "application/vnd.apple.mpegurl",
            "application/x-mpegurl",
            "audio/mpegurl",
            "audio/x-mpegurl",
        ],
    ) {
        return true;
    }
    media_type_is(content_type, &["application/octet-stream", "text/plain"])
        && (playlist_path(response_url.unwrap_or(requested_url)) || playlist_path(requested_url))
}

/// 머리만으로는 재생목록인지 모르는 200 응답인가 — 경로가 `.m3u8`/`.m3u` 인데 `Content-Type` 이 없거나 목록 밖이다
/// (`binary/octet-stream`·`text/html` 등). 본문이 `#EXTM3U` 로 시작하면 재생목록으로 고쳐 쓰고, 영상 조각이면 502(응답
/// 뒤바뀜), 그 밖은 받은 그대로 넘긴다. 예전엔 이런 응답을 미디어로 그대로 흘려 보내 URI 를 프록시 주소로 바꾸지 않았고, 상대 경로 조각은 프록시를
/// 우회하거나(인증·Referer 없음) 403 으로 끝났다.
pub fn needs_playlist_sniff(
    status: u16,
    content_type: Option<&str>,
    response_url: Option<&Url>,
    requested_url: &Url,
) -> bool {
    playlist_decision(status, content_type, response_url, requested_url).1
}

/// `(is_playlist, needs_playlist_sniff)` 를 한 번에 — 프록시 응답 경로가 미디어 조각마다 두 판정을 따로 불러
/// `is_playlist` 를 두 번 돌렸다(39차 B-PLAY09). 답은 두 함수를 따로 부른 것과 같다.
pub fn playlist_decision(
    status: u16,
    content_type: Option<&str>,
    response_url: Option<&Url>,
    requested_url: &Url,
) -> (bool, bool) {
    if status != 200 {
        return (false, false);
    }
    if is_playlist(status, content_type, response_url, requested_url) {
        return (true, false);
    }
    let sniff =
        playlist_path(response_url.unwrap_or(requested_url)) || playlist_path(requested_url);
    (false, sniff)
}

/// 클라이언트로 보낼 `Content-Type` — fMP4 를 잘못 표시하는 CDN 을 교정한다.
pub fn content_type(
    status: u16,
    content_type: Option<&str>,
    response_url: Option<&Url>,
    requested_url: &Url,
) -> String {
    let original = content_type.unwrap_or("application/octet-stream");
    if !(200..300).contains(&status) || is_key_url(requested_url) {
        return original.to_string();
    }
    if !media_type_is(
        Some(original),
        &["video/mp2t", "video/quicktime", "application/octet-stream"],
    ) {
        return original.to_string();
    }
    let url = response_url.unwrap_or(requested_url);
    if extension_is(url, &["cmfa", "m4a"]) {
        "audio/mp4".into()
    } else if extension_is(url, &["m4s", "m4v", "mp4", "cmfv"]) {
        "video/mp4".into()
    } else {
        original.to_string()
    }
}

/// LL-HLS 블로킹 재생목록 요청(`_HLS_msn` 쿼리)인가.
pub fn is_blocking_playlist(url: &Url) -> bool {
    url.query_pairs().any(|(k, _)| k == "_HLS_msn")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn playlist_detection() {
        let req = u("https://a.pstatic.net/live/x.m3u8");
        assert!(is_playlist(
            200,
            Some("application/vnd.apple.mpegurl"),
            None,
            &u("https://a/x.bin")
        ));
        assert!(is_playlist(
            200,
            Some("text/plain; charset=utf-8"),
            None,
            &req
        ));
        assert!(!is_playlist(206, Some("application/x-mpegURL"), None, &req));
        assert!(!is_playlist(200, Some("video/mp4"), None, &req));
        assert!(!is_playlist(200, None, None, &u("https://a/x.ts")));
    }

    #[test]
    fn playlist_sniff_only_for_unlabelled_m3u8_200() {
        let req = u("https://a.pstatic.net/live/x.m3u8");
        // 타입이 없으면 이미 octet-stream 으로 보고 재생목록으로 처리한다(is_playlist) — 볼 필요 없다.
        assert!(is_playlist(200, None, None, &req));
        assert!(!needs_playlist_sniff(200, None, None, &req));
        // 목록 밖 타입이면 본문을 봐야 한다.
        assert!(needs_playlist_sniff(
            200,
            Some("binary/octet-stream"),
            None,
            &req
        ));
        assert!(needs_playlist_sniff(200, Some("text/html"), None, &req));
        // 리다이렉트 뒤 응답 주소만 .m3u8 이어도.
        assert!(needs_playlist_sniff(
            200,
            Some("binary/octet-stream"),
            Some(&req),
            &u("https://a.pstatic.net/live/x")
        ));
        // 머리로 이미 재생목록이면 볼 필요 없다.
        assert!(!needs_playlist_sniff(
            200,
            Some("application/vnd.apple.mpegurl"),
            None,
            &req
        ));
        assert!(!needs_playlist_sniff(200, Some("text/plain"), None, &req));
        // 200 이 아니거나 재생목록 경로가 아니면 보지 않는다.
        assert!(!needs_playlist_sniff(404, None, None, &req));
        assert!(!needs_playlist_sniff(206, None, None, &req));
        assert!(!needs_playlist_sniff(
            200,
            None,
            None,
            &u("https://a/x.m4s")
        ));
    }

    #[test]
    fn content_type_correction() {
        let seg = u("https://a.pstatic.net/live/seg.m4s");
        assert_eq!(
            content_type(200, Some("video/MP2T"), None, &seg),
            "video/mp4"
        );
        assert_eq!(
            content_type(
                200,
                Some("application/octet-stream"),
                None,
                &u("https://a/x.m4a")
            ),
            "audio/mp4"
        );
        assert_eq!(
            content_type(200, Some("video/mp2t"), None, &u("https://a/x.ts")),
            "video/mp2t"
        );
        assert_eq!(
            content_type(404, Some("video/mp2t"), None, &seg),
            "video/mp2t"
        );
        assert_eq!(
            content_type(200, Some("text/html"), None, &seg),
            "text/html"
        );
        let key = u("https://api.chzzk.naver.com/service/v1/encryption/lives/1/aes_key");
        assert_eq!(
            content_type(200, Some("application/octet-stream"), None, &key),
            "application/octet-stream"
        );
    }

    #[test]
    fn blocking_and_extension() {
        assert!(is_blocking_playlist(&u(
            "https://a/x.m3u8?_HLS_msn=10&_HLS_part=1"
        )));
        assert!(!is_blocking_playlist(&u("https://a/x.m3u8?msn=10")));
        assert_eq!(path_extension(&u("https://a/b/c.M3U8?x=1")), "m3u8");
        assert_eq!(path_extension(&u("https://a/b/")), "");
    }

    /// [39차 B-PLAY09] 한 번에 내는 판정은 두 함수를 따로 부른 것과 같다.
    #[test]
    fn pass39_playlist_decision_matches_separate_calls() {
        let urls = [
            Url::parse("https://h.example/a/chunklist.m3u8").unwrap(),
            Url::parse("https://h.example/a/seg_1.m4s").unwrap(),
            Url::parse("https://h.example/a/list.M3U").unwrap(),
        ];
        let types = [
            None,
            Some("video/mp4"),
            Some("application/vnd.apple.mpegurl"),
            Some("text/plain"),
            Some("application/octet-stream; charset=x"),
            Some("text/html"),
        ];
        for status in [200u16, 206, 404] {
            for ct in types {
                for req in &urls {
                    for resp in [None, Some(&urls[0]), Some(&urls[1])] {
                        assert_eq!(
                            playlist_decision(status, ct, resp, req),
                            (
                                is_playlist(status, ct, resp, req),
                                status == 200
                                    && !is_playlist(status, ct, resp, req)
                                    && (playlist_path(resp.unwrap_or(req)) || playlist_path(req))
                            ),
                            "{status} {ct:?} {req} {resp:?}"
                        );
                    }
                }
            }
        }
    }
}
