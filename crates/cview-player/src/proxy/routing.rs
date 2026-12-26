//! `Sources/CViewPlayer/LocalStreamProxy+Routing.swift`·`+Requests.swift`·`+Upstream.swift`·`+Response.swift`
//! 의 순수 라우팅/재작성 부분 포팅.
//!
//! - `/_p_/HOST/path` 크로스CDN 라우팅과 상류 URL 검증
//! - Akamai `hdntl` 경로 토큰 정규화
//! - 재생목록 URI 재작성(RFC 3986 참조 해석, URI 속성 태그)
//!
//! 모든 함수는 주 CDN 호스트(`target_host`)를 인자로 받는다 — 상태가 없어 테스트가 쉽다.

use cview_core::utils::media_url_policy;
use url::Url;

/// 크로스CDN 라우팅 접두사.
pub const CROSS_CDN_PREFIX: &str = "/_p_/";

/// 프록시 주소의 앞부분 — `http://127.0.0.1:PORT/<경로 토큰>`(끝 `/` 없음).
pub fn proxy_base(port: u16, path_token: &str) -> String {
    format!("http://127.0.0.1:{port}/{path_token}")
}

/// 요청 대상 `/<토큰>/나머지` 의 토큰을 상수 시간으로 확인하고 `/나머지` 를 돌려준다.
/// 토큰이 비었거나(꺼진 프록시) 없거나 틀리면 `None`. 절대형 요청 대상(`http://…`)도 `/` 로 시작하지 않아 `None`.
pub fn strip_path_token<'a>(path: &'a str, path_token: &str) -> Option<&'a str> {
    if path_token.is_empty() {
        return None;
    }
    let rest = path.strip_prefix('/')?;
    // 길이가 모자라면 틀린 토큰과 같다. 비교는 바이트 단위라 UTF-8 경계와 무관하다.
    let candidate = rest.as_bytes().get(..path_token.len())?;
    let ok = super::constant_time_eq(candidate, path_token.as_bytes());
    if !ok || rest.as_bytes().get(path_token.len()) != Some(&b'/') {
        return None;
    }
    // 앞 토큰 바이트가 ASCII 16진과 같고 다음이 `/` 라 여기는 문자 경계다.
    Some(&rest[path_token.len()..])
}

/// 원본 URL 을 로컬 프록시 URL 로(`base` 는 [`proxy_base`]). 허용 외 URL 이면 `None`.
pub fn proxy_url(original: &Url, base: &str, target_host: &str) -> Option<String> {
    if base.is_empty() || !media_url_policy::allows(original) {
        return None;
    }
    let host = original.host_str()?;
    let path = if original.path().is_empty() {
        "/"
    } else {
        original.path()
    };
    let query = original
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let prefix = if !target_host.is_empty() && host == target_host {
        String::new()
    } else {
        format!("/_p_/{host}")
    };
    Some(format!("{base}{prefix}{path}{query}"))
}

/// 요청 대상 경로를 상류 URL 로. 권한(authority)을 URL 생성 전에 검증한다.
pub fn upstream_url(path: &str, target_host: &str) -> Option<Url> {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('#')
        || path.contains('\\')
        || path.bytes().any(|b| b <= 32 || b == 127)
    {
        return None;
    }
    // 요청마다 부른다 — 호스트·경로를 따로 복사하지 않고 원문 조각으로 주소를 한 번만 만든다(예전엔 둘을 String 으로 복사했다).
    let (host, resource) = match path.strip_prefix(CROSS_CDN_PREFIX) {
        Some(rest) => {
            let boundary = rest.find(['/', '?']).unwrap_or(rest.len());
            (&rest[..boundary], &rest[boundary..])
        }
        None => (target_host, path),
    };
    if !media_url_policy::is_allowed_host(host) {
        return None;
    }
    let slash = if resource.starts_with('/') { "" } else { "/" };
    let url = Url::parse(&format!("https://{host}{slash}{resource}")).ok()?;
    media_url_policy::allows(&url).then_some(url)
}

/// 요청줄에서 경로를 꺼낸다 — `METHOD SP target SP HTTP/1.x` 의 origin-form 만.
pub fn extract_path(request: &str, method: &str) -> Option<String> {
    let first = request.split("\r\n").next()?;
    let parts: Vec<&str> = first.splitn(3, ' ').collect();
    if parts.len() != 3 || parts[0] != method || !matches!(parts[2], "HTTP/1.1" | "HTTP/1.0") {
        return None;
    }
    Some(parts[1].to_string())
}

/// 경로가 미디어 세그먼트인지 — 계측 전용.
/// 프록시 요청마다 부른다 — 예전엔 경로 전체를 소문자로 복사하고 확장자마다 `"{ext}?"` 를 만들어 요청 하나에 힙 할당이
/// 7번 났다. 지금은 바이트를 그대로 대소문자 무시로 비교해 할당이 없다(판정은 같다).
pub fn path_looks_like_segment(path: &str) -> bool {
    let bytes = path.as_bytes();
    if contains_ignore_ascii_case(bytes, b".m3u8") {
        return false;
    }
    const EXTS: [&[u8]; 6] = [b".m4s", b".m4v", b".ts", b".mp4", b".cmfv", b".cmfa"];
    EXTS.iter().any(|ext| {
        ends_with_ignore_ascii_case(bytes, ext)
            || bytes
                .windows(ext.len() + 1)
                .any(|w| w[ext.len()] == b'?' && w[..ext.len()].eq_ignore_ascii_case(ext))
    })
}

fn contains_ignore_ascii_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

fn ends_with_ignore_ascii_case(haystack: &[u8], suffix: &[u8]) -> bool {
    haystack.len() >= suffix.len()
        && haystack[haystack.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
}

/// Akamai `hdntl` 경로 토큰 정규화 — WKWebView 가 인코딩한 `~ = *` 를 되돌리고 `%2f` 를 `%2F` 로.
/// 쿼리는 건드리지 않는다.
pub fn canonicalize_akamai_token_path(request_path: &str) -> String {
    if !request_path.contains('%') {
        return request_path.to_string();
    }
    match request_path.find('?') {
        Some(q) => normalized_token_path(&request_path[..q]) + &request_path[q..],
        None => normalized_token_path(request_path),
    }
}

/// [`canonicalize_akamai_token_path`] 의 소유 판 — 바꿀 이스케이프가 없으면 받은 문자열을 그대로 돌려준다.
/// 프록시가 요청마다 부른다. 예전엔 바꿀 것이 없어도(대부분의 요청) 경로 전체를 한 번 더 복사했다.
pub fn canonicalize_akamai_token_path_owned(request_path: String) -> String {
    let path = request_path.split('?').next().unwrap_or("");
    let bytes = path.as_bytes();
    let needs = bytes.iter().enumerate().any(|(i, &b)| {
        b == b'%'
            && i + 2 < bytes.len()
            && token_escape_replacement(bytes[i + 1], bytes[i + 2]).is_some()
    });
    if needs {
        canonicalize_akamai_token_path(&request_path)
    } else {
        request_path
    }
}

/// 네 가지 토큰 이스케이프만 바꾸는 단일 UTF-8 패스.
pub fn normalized_token_path(path: &str) -> String {
    let input = path.as_bytes();
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        if input[i] == b'%'
            && i + 2 < input.len()
            && let Some(r) = token_escape_replacement(input[i + 1], input[i + 2])
        {
            if r == b'/' {
                out.extend_from_slice(b"%2F");
            } else {
                out.push(r);
            }
            i += 3;
            continue;
        }
        out.push(input[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| path.to_string())
}

fn token_escape_replacement(a: u8, b: u8) -> Option<u8> {
    match (a, b) {
        (b'7', b'e') | (b'7', b'E') => Some(b'~'),
        (b'3', b'd') | (b'3', b'D') => Some(b'='),
        (b'2', b'a') | (b'2', b'A') => Some(b'*'),
        (b'2', b'f') => Some(b'/'),
        _ => None,
    }
}

// MARK: - 재생목록 URI 재작성

/// `URI="…"` 속성으로 다른 자원을 가리키는 태그.
pub const URI_ATTRIBUTE_TAGS: [&str; 8] = [
    "#EXT-X-MAP:",
    "#EXT-X-KEY:",
    "#EXT-X-SESSION-KEY:",
    "#EXT-X-MEDIA:",
    "#EXT-X-I-FRAME-STREAM-INF:",
    "#EXT-X-PART:",
    "#EXT-X-PRELOAD-HINT:",
    "#EXT-X-RENDITION-REPORT:",
];

/// 줄 URI 와 URI 속성만 변환한다. 주석·미지원 속성은 원문 보존.
fn transform_playlist_uris(content: &str, transform: impl Fn(&str) -> Option<String>) -> String {
    content
        .split('\n')
        .map(|line| {
            let trimmed = line.trim();
            if URI_ATTRIBUTE_TAGS.iter().any(|t| trimmed.starts_with(t)) {
                if let Some((s, e)) = uri_attribute_value_range(line)
                    && let Some(v) = transform(&line[s..e])
                {
                    return format!("{}{}{}", &line[..s], v, &line[e..]);
                }
                return line.to_string();
            }
            if trimmed.is_empty() || trimmed.starts_with('#') {
                return line.to_string();
            }
            transform(trimmed).unwrap_or_else(|| line.to_string())
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 절대 `https://` 허용 CDN URI 의 authority 만 프록시로 바꾼다.
pub fn rewrite_m3u8_urls(content: &str, proxy_base: &str, target_host: &str) -> String {
    transform_playlist_uris(content, |uri| {
        absolute_proxy_reference(uri, proxy_base, target_host)
    })
}

/// 재생목록 URI 하나 — 절대 `https://` 허용 CDN URI 면 프록시 주소, 아니면 `None`.
fn absolute_proxy_reference(uri: &str, proxy_base: &str, target_host: &str) -> Option<String> {
    if !uri
        .as_bytes()
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"https://"))
    {
        return None;
    }
    let url = Url::parse(uri).ok()?;
    if !media_url_policy::allows(&url) {
        return None;
    }
    let host = url.host_str()?;
    let rest = &uri[8..];
    let tail_start = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let tail = &rest[tail_start..];
    let path = if tail.starts_with('/') {
        tail.to_string()
    } else {
        format!("/{tail}")
    };
    let route = if host == target_host {
        String::new()
    } else {
        format!("/_p_/{host}")
    };
    Some(format!("{proxy_base}{route}{path}"))
}

/// 프록시가 내보낼 재생목록 — [`rewrite_m3u8_urls`] 다음 [`make_relative_urls_absolute`] 와 결과가 같은 한 번 훑기.
///
/// LL-HLS 미디어 재생목록은 패인마다 0.5~1초마다 다시 받는다. 예전엔 두 번 훑으며 두 번 모두 줄마다 새 문자열을 만들고
/// (`Vec<String>` + `join`), 상대 URI 마다 기준 경로를 다시 쪼개 `format!` 을 세 번 했다(파트 24개짜리 목록 하나에 힙 할당 571번).
/// 지금은 출력 버퍼 하나에 바로 쓰고, 기준 경로·`?`·`#` 기준은 한 번만 계산하며, 점 세그먼트 검사용 버퍼를 줄마다 다시 쓴다.
/// 첫 훑기가 바꾼 URI 는 `http://` 로 시작해 둘째 훑기가 건드리지 않으므로, URI 마다 `절대 → 상대` 순으로 한 번 보면 같다.
pub fn rewrite_playlist_for_proxy(
    content: &str,
    proxy_base: &str,
    base_path: &str,
    response_proxy_url: Option<&str>,
    target_host: &str,
) -> String {
    let (route, directory) = match base_path.strip_prefix(CROSS_CDN_PREFIX) {
        Some(rest) => {
            let slash = rest.find('/').unwrap_or(rest.len());
            let route = &base_path[..CROSS_CDN_PREFIX.len() + slash];
            (
                route,
                if slash == rest.len() {
                    "/"
                } else {
                    &rest[slash..]
                },
            )
        }
        None => ("", base_path),
    };
    let without_fragment = response_proxy_url.map(|full| full.split('#').next().unwrap_or(full));
    let ctx = ReferenceContext {
        proxy_base,
        target_host,
        base_path,
        route,
        directory,
        query_base: without_fragment.map(|w| w.split('?').next().unwrap_or(w)),
        fragment_base: without_fragment,
    };
    let mut out = String::with_capacity(content.len() + content.len() / 2 + 64);
    let mut scratch = String::new();
    for (index, line) in content.split('\n').enumerate() {
        if index > 0 {
            out.push('\n');
        }
        let trimmed = line.trim();
        if URI_ATTRIBUTE_TAGS.iter().any(|t| trimmed.starts_with(t)) {
            if let Some((s, e)) = uri_attribute_value_range(line) {
                let mark = out.len();
                out.push_str(&line[..s]);
                if ctx.write(&mut out, &line[s..e], &mut scratch) {
                    out.push_str(&line[e..]);
                    continue;
                }
                out.truncate(mark);
            }
            out.push_str(line);
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') {
            out.push_str(line);
            continue;
        }
        let mark = out.len();
        if !ctx.write(&mut out, trimmed, &mut scratch) {
            out.truncate(mark);
            out.push_str(line);
        }
    }
    out
}

/// [`rewrite_playlist_for_proxy`] 가 한 번 계산해 두는 기준.
struct ReferenceContext<'a> {
    proxy_base: &'a str,
    target_host: &'a str,
    base_path: &'a str,
    /// 크로스CDN 기준이면 `/_p_/HOST`, 아니면 빈 문자열.
    route: &'a str,
    directory: &'a str,
    query_base: Option<&'a str>,
    fragment_base: Option<&'a str>,
}

impl ReferenceContext<'_> {
    /// URI 하나를 바꿔 `out` 에 쓴다. 바꾸지 않으면 false(`out` 에는 아무것도 쓰지 않는다).
    fn write(&self, out: &mut String, uri: &str, scratch: &mut String) -> bool {
        if let Some(absolute) = absolute_proxy_reference(uri, self.proxy_base, self.target_host) {
            out.push_str(&absolute);
            return true;
        }
        let base = if uri.starts_with('?') {
            self.query_base
        } else if uri.starts_with('#') {
            self.fragment_base
        } else {
            None
        };
        if let Some(base) = base {
            out.push_str(base);
            out.push_str(uri);
            return true;
        }
        if uri.is_empty() || uri.starts_with('?') || uri.starts_with('#') || has_uri_scheme(uri) {
            return false;
        }
        if uri.starts_with("//") {
            return match proxied_playlist_reference(
                uri,
                self.proxy_base,
                self.base_path,
                self.target_host,
            ) {
                Some(v) => {
                    out.push_str(&v);
                    true
                }
                None => false,
            };
        }
        out.push_str(self.proxy_base);
        out.push_str(self.route);
        scratch.clear();
        if !uri.starts_with('/') {
            scratch.push_str(self.directory);
        }
        scratch.push_str(uri);
        if has_dot_segments(scratch) {
            out.push_str(&remove_dot_segments(scratch));
        } else {
            out.push_str(scratch);
        }
        true
    }
}

/// URL 문자열의 디렉터리 경로("/a/b/") — 쿼리 제거, 실제 '/' 기준.
pub fn extract_directory_path(url: &str) -> String {
    let Some(p) = url.find("://") else {
        return "/".into();
    };
    let rest = &url[p + 3..];
    let Some(start) = rest.find('/') else {
        return "/".into();
    };
    let mut path = &rest[start..];
    if let Some(q) = path.find('?') {
        path = &path[..q];
    }
    match path.rfind('/') {
        Some(i) => path[..=i].to_string(),
        None => "/".into(),
    }
}

fn host_of(url: &str) -> Option<String> {
    Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
}

/// 재생목록 상대 URI 의 기준 경로 — 최종 응답 URL 기준. 주 CDN 이 아니면 크로스CDN 접두사.
pub fn playlist_base_path(
    request_url: &str,
    response_url: Option<&Url>,
    target_host: &str,
) -> String {
    let base = response_url.map_or_else(|| request_url.to_string(), |u| u.as_str().to_string());
    let dir = extract_directory_path(&base);
    match host_of(&base) {
        Some(host) if host != target_host => format!("/_p_/{host}{dir}"),
        _ => dir,
    }
}

/// 재생목록 안의 URI 참조 하나를 프록시 절대 URL 로. `None` 이면 원문 유지.
pub fn proxied_playlist_reference(
    uri: &str,
    proxy_base: &str,
    base_path: &str,
    target_host: &str,
) -> Option<String> {
    if uri.is_empty() || uri.starts_with('?') || uri.starts_with('#') || has_uri_scheme(uri) {
        return None;
    }
    let mut route = String::new();
    let mut directory = base_path.to_string();
    if let Some(rest) = base_path.strip_prefix(CROSS_CDN_PREFIX) {
        let slash = rest.find('/').unwrap_or(rest.len());
        route = format!("/_p_/{}", &rest[..slash]);
        directory = if slash == rest.len() {
            "/".into()
        } else {
            rest[slash..].to_string()
        };
    }
    if let Some(rest) = uri.strip_prefix("//") {
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority = &rest[..end];
        let tail = &rest[end..];
        let path = if tail.starts_with('/') {
            tail.to_string()
        } else {
            format!("/{tail}")
        };
        let prefix = if authority == target_host {
            String::new()
        } else {
            format!("/_p_/{authority}")
        };
        return Some(format!(
            "{proxy_base}{prefix}{}",
            remove_dot_segments(&path)
        ));
    }
    if uri.starts_with('/') {
        return Some(format!("{proxy_base}{route}{}", remove_dot_segments(uri)));
    }
    Some(format!(
        "{proxy_base}{route}{}",
        remove_dot_segments(&format!("{directory}{uri}"))
    ))
}

/// 모든 상대 URI 를 절대 프록시 URL 로. `?`·`#` 참조는 최종 재생목록 파일명을 유지한다.
pub fn make_relative_urls_absolute(
    content: &str,
    proxy_base: &str,
    base_path: &str,
    response_proxy_url: Option<&str>,
    target_host: &str,
) -> String {
    transform_playlist_uris(content, |uri| {
        if (uri.starts_with('?') || uri.starts_with('#'))
            && let Some(full) = response_proxy_url
        {
            let without_fragment = full.split('#').next().unwrap_or(full);
            let base = if uri.starts_with('?') {
                without_fragment
                    .split('?')
                    .next()
                    .unwrap_or(without_fragment)
            } else {
                without_fragment
            };
            return Some(format!("{base}{uri}"));
        }
        proxied_playlist_reference(uri, proxy_base, base_path, target_host)
    })
}

/// 태그 속성 목록에서 이름이 정확히 `URI` 인 따옴표 값의 바이트 범위(따옴표 제외).
pub fn uri_attribute_value_range(line: &str) -> Option<(usize, usize)> {
    let colon = line.find(':')?;
    let mut cursor = colon + 1;
    while let Some(eq_rel) = line[cursor..].find('=') {
        let equals = cursor + eq_rel;
        let name = line[cursor..equals].trim_matches(' ');
        cursor = equals + 1;
        if line[cursor..].starts_with('"') {
            let value_start = cursor + 1;
            let close = value_start + line[value_start..].find('"')?;
            if name == "URI" {
                return Some((value_start, close));
            }
            cursor = close + 1;
        }
        let comma = cursor + line[cursor..].find(',')?;
        cursor = comma + 1;
    }
    None
}

/// RFC 3986 §3.1 스킴으로 시작하는지 — `:` 가 첫 `/`·`?`·`#` 보다 앞에 있어야 한다.
pub fn has_uri_scheme(uri: &str) -> bool {
    let mut saw_letter = false;
    for b in uri.bytes() {
        match b {
            b':' => return saw_letter,
            b'a'..=b'z' | b'A'..=b'Z' => saw_letter = true,
            b'0'..=b'9' | b'+' | b'-' | b'.' => {
                if !saw_letter {
                    return false;
                }
            }
            _ => return false,
        }
    }
    false
}

/// 쿼리 앞 경로에 `.`·`..` 세그먼트가 있는가([`remove_dot_segments`] 가 손댈 것이 있는가).
fn has_dot_segments(path_and_query: &str) -> bool {
    let q = path_and_query.find('?').unwrap_or(path_and_query.len());
    let path = &path_and_query[..q];
    path.contains("/./") || path.contains("/../") || path.ends_with("/.") || path.ends_with("/..")
}

/// RFC 3986 §5.2.4 점 세그먼트 제거 — 쿼리는 바이트 그대로.
pub fn remove_dot_segments(path_and_query: &str) -> String {
    if !has_dot_segments(path_and_query) {
        return path_and_query.to_string();
    }
    let q = path_and_query.find('?').unwrap_or(path_and_query.len());
    let path = &path_and_query[..q];
    let segments: Vec<&str> = path.split('/').skip(1).collect();
    let mut output: Vec<&str> = Vec::new();
    for seg in &segments {
        match *seg {
            "." => {}
            ".." => {
                output.pop();
            }
            s => output.push(s),
        }
    }
    let mut resolved = format!("/{}", output.join("/"));
    if matches!(segments.last(), Some(&".") | Some(&"..")) && !resolved.ends_with('/') {
        resolved.push('/');
    }
    resolved + &path_and_query[q..]
}

#[cfg(test)]
mod tests {
    //! `PrecisionReview0926PlaylistURIResolutionTests`·`ProxySecurityTests`·`ProxyTokenNormalizationTests`·
    //! `ProxySupplyGapTelemetryTests`(경로 판정)·`ProxyPlaylistRedirectBaseTests` 포팅.
    use super::*;

    const BASE: &str = "http://127.0.0.1:1234";
    const HOST: &str = "a.navercdn.com";

    fn rewrite(line: &str, base_path: &str) -> String {
        make_relative_urls_absolute(line, BASE, base_path, None, HOST)
    }

    fn target(abs: &str) -> &str {
        &abs[BASE.len()..]
    }

    #[test]
    fn root_relative_on_root_playlist() {
        let base = playlist_base_path("https://a.navercdn.com/index.m3u8", None, HOST);
        assert_eq!(base, "/");
        let out = rewrite("/segments/a.m4s", &base);
        assert_eq!(out, "http://127.0.0.1:1234/segments/a.m4s");
        assert_eq!(
            upstream_url(target(&out), HOST).unwrap().as_str(),
            "https://a.navercdn.com/segments/a.m4s"
        );
    }

    #[test]
    fn root_relative_variants() {
        assert_eq!(
            rewrite("/segments/a.m4s", "/live/dir/"),
            "http://127.0.0.1:1234/segments/a.m4s"
        );
        assert_eq!(
            rewrite(
                "#EXT-X-MAP:URI=\"/init/a_init.m4v\",BYTERANGE=\"720@0\"",
                "/live/dir/"
            ),
            "#EXT-X-MAP:URI=\"http://127.0.0.1:1234/init/a_init.m4v\",BYTERANGE=\"720@0\""
        );
        assert_eq!(
            rewrite("/segments/a.m4s", "/_p_/b.pstatic.net/edge/7/"),
            "http://127.0.0.1:1234/_p_/b.pstatic.net/segments/a.m4s"
        );
    }

    #[test]
    fn dot_segments_resolve_against_upstream_path() {
        assert_eq!(
            rewrite("../../seg.m4s?t=1", "/_p_/b.pstatic.net/edge/"),
            "http://127.0.0.1:1234/_p_/b.pstatic.net/seg.m4s?t=1"
        );
        assert_eq!(
            rewrite("../c/seg.m4s", "/live/a/b/"),
            "http://127.0.0.1:1234/live/a/c/seg.m4s"
        );
        assert_eq!(
            rewrite("./seg.m4s?x=/../y", "/live/"),
            "http://127.0.0.1:1234/live/seg.m4s?x=/../y"
        );
    }

    #[test]
    fn network_path_reference() {
        let allowed = rewrite("//b.pstatic.net/x/seg.m4s", "/live/");
        assert_eq!(allowed, "http://127.0.0.1:1234/_p_/b.pstatic.net/x/seg.m4s");
        assert_eq!(
            rewrite("//a.navercdn.com/x/seg.m4s", "/live/"),
            "http://127.0.0.1:1234/x/seg.m4s"
        );
        assert_eq!(
            upstream_url(target(&allowed), HOST).unwrap().as_str(),
            "https://b.pstatic.net/x/seg.m4s"
        );
        let evil = rewrite("//evil.com/x", "/live/");
        assert_eq!(evil, "http://127.0.0.1:1234/_p_/evil.com/x");
        assert!(upstream_url(target(&evil), HOST).is_none());
    }

    #[test]
    fn uri_attributes_on_other_tags() {
        let base = "/_p_/b.pstatic.net/edge/7/";
        let cases = [
            (
                "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"ko\",URI=\"/audio/chunklist.m3u8\"",
                "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"ko\",URI=\"http://127.0.0.1:1234/_p_/b.pstatic.net/audio/chunklist.m3u8\"",
            ),
            (
                "#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,CODECS=\"avc1.4d401f,mp4a.40.2\",URI=\"iframe.m3u8\"",
                "#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,CODECS=\"avc1.4d401f,mp4a.40.2\",URI=\"http://127.0.0.1:1234/_p_/b.pstatic.net/edge/7/iframe.m3u8\"",
            ),
            (
                "#EXT-X-KEY:METHOD=AES-128,URI=\"../key.bin\",IV=0x1",
                "#EXT-X-KEY:METHOD=AES-128,URI=\"http://127.0.0.1:1234/_p_/b.pstatic.net/edge/key.bin\",IV=0x1",
            ),
            (
                "#EXT-X-PART:DURATION=0.5,URI=\"/segments/p1.m4s\",INDEPENDENT=YES",
                "#EXT-X-PART:DURATION=0.5,URI=\"http://127.0.0.1:1234/_p_/b.pstatic.net/segments/p1.m4s\",INDEPENDENT=YES",
            ),
            (
                "#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"/segments/p2.m4s\"",
                "#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"http://127.0.0.1:1234/_p_/b.pstatic.net/segments/p2.m4s\"",
            ),
            (
                "#EXT-X-RENDITION-REPORT:URI=\"../8/chunklist.m3u8\",LAST-MSN=10",
                "#EXT-X-RENDITION-REPORT:URI=\"http://127.0.0.1:1234/_p_/b.pstatic.net/edge/8/chunklist.m3u8\",LAST-MSN=10",
            ),
        ];
        for (line, expected) in cases {
            assert_eq!(rewrite(line, base), expected);
        }
    }

    #[test]
    fn uri_attribute_boundaries() {
        for line in [
            "#EXT-X-DATERANGE:ID=\"ad\",X-ASSET-URI=\"/ads/a.m3u8\"",
            "#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID=\"cc\",NAME=\"x\",INSTREAM-ID=\"CC1\"",
            "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://key-id\",KEYFORMAT=\"com.apple.streamingkeydelivery\"",
            "#EXT-X-MEDIA:TYPE=AUDIO,NAME=\",URI=x\",GROUP-ID=\"a\"",
        ] {
            assert_eq!(rewrite(line, "/live/"), line);
        }
        let line = "#EXT-X-MEDIA:X-URI=\"a\",URI=\"b\"";
        let (s, e) = uri_attribute_value_range(line).unwrap();
        assert_eq!(&line[s..e], "b");
    }

    #[test]
    fn unchanged_common_cases() {
        assert_eq!(
            rewrite("http_0.m4s", "/live/"),
            "http://127.0.0.1:1234/live/http_0.m4s"
        );
        assert_eq!(
            rewrite("seg.m4s?token=a%2Bb", "/live/1080p/"),
            "http://127.0.0.1:1234/live/1080p/seg.m4s?token=a%2Bb"
        );
        let token = "hdntl=exp=1~acl=*%2F*~hmac=abc/720p_0.m4s";
        assert_eq!(
            rewrite(token, "/live/"),
            format!("http://127.0.0.1:1234/live/{token}")
        );
        assert_eq!(
            rewrite("#EXT-X-MAP:URI=\"init.mp4\"", "/_p_/b.pstatic.net/edge/"),
            "#EXT-X-MAP:URI=\"http://127.0.0.1:1234/_p_/b.pstatic.net/edge/init.mp4\""
        );
        assert_eq!(
            rewrite("https://evil.com/a.m4s", "/live/"),
            "https://evil.com/a.m4s"
        );
        assert_eq!(
            rewrite("HTTPS://evil.com/a.m4s", "/live/"),
            "HTTPS://evil.com/a.m4s"
        );
        assert_eq!(
            rewrite("#EXTM3U\n#EXTINF:1.0,\n\nseg.m4s", "/live/"),
            "#EXTM3U\n#EXTINF:1.0,\n\nhttp://127.0.0.1:1234/live/seg.m4s"
        );
    }

    #[test]
    fn dot_segment_removal() {
        assert_eq!(remove_dot_segments("/a/b/c/./../../g"), "/a/g");
        assert_eq!(remove_dot_segments("/a/../../g"), "/g");
        assert_eq!(remove_dot_segments("/a/b/."), "/a/b/");
        assert_eq!(remove_dot_segments("/a/b/.."), "/a/");
        assert_eq!(remove_dot_segments("/.."), "/");
        assert_eq!(remove_dot_segments("/a/./b?q=/../x"), "/a/b?q=/../x");
        assert_eq!(remove_dot_segments("/a//b.m4s"), "/a//b.m4s");
    }

    #[test]
    fn scheme_detection() {
        assert!(has_uri_scheme("https://a/b"));
        assert!(has_uri_scheme("skd://key"));
        assert!(has_uri_scheme("data:text/plain,x"));
        assert!(!has_uri_scheme("a/b:c.m4s"));
        assert!(!has_uri_scheme("http_0.m4s"));
        assert!(!has_uri_scheme("1a:b"));
        assert!(!has_uri_scheme("seg.m4s?x=a:b"));
    }

    #[test]
    fn rejects_cross_cdn_authority() {
        for host in [
            "evil.com",
            "127.0.0.1",
            "[::1]",
            "169.254.169.254",
            "navercdn.com.evil.com",
            "evilnavercdn.com",
            "nlive-streaming.evil.com",
            "cdn.navercdn.com@evil.com",
            "cdn.navercdn.com:8080",
            "%65x.navercdn.com",
            "cdn.navercdn.com#evil",
        ] {
            assert!(
                upstream_url(&format!("/_p_/{host}/index.m3u8"), "").is_none(),
                "{host}"
            );
        }
        assert!(upstream_url("//evil.com/a", HOST).is_none());
    }

    #[test]
    fn preserves_signed_paths_and_queries() {
        let path = "/_p_/ex-nlive-streaming.navercdn.com/v/hdntl=exp=1~acl=*%2F*~hmac=abc/seg.m4s?sig=a%2Bb%3D";
        assert_eq!(
            upstream_url(path, "").unwrap().as_str(),
            "https://ex-nlive-streaming.navercdn.com/v/hdntl=exp=1~acl=*%2F*~hmac=abc/seg.m4s?sig=a%2Bb%3D"
        );
    }

    #[test]
    fn rewrites_only_whole_allowed_authorities() {
        let manifest = "https://video.pstatic.net/a.m3u8\nhttps://video.pstatic.net.evil.com/b.m3u8\nhttps://video.pstatic.net@evil.com/c.m3u8";
        assert_eq!(
            rewrite_m3u8_urls(manifest, BASE, ""),
            "http://127.0.0.1:1234/_p_/video.pstatic.net/a.m3u8\nhttps://video.pstatic.net.evil.com/b.m3u8\nhttps://video.pstatic.net@evil.com/c.m3u8"
        );
    }

    #[test]
    fn accepts_only_get_origin_form() {
        assert_eq!(
            extract_path("GET /index.m3u8 HTTP/1.1\r\nHost: localhost\r\n", "GET").as_deref(),
            Some("/index.m3u8")
        );
        assert!(extract_path("POST /index.m3u8 HTTP/1.1\r\n", "GET").is_none());
    }

    /// 대소문자 무시 치환(원본 테스트의 `replacingOccurrences(options: .caseInsensitive)`).
    fn replace_ci(s: &str, pat: &str, rep: &str) -> String {
        let lower = s.to_ascii_lowercase();
        let mut out = String::new();
        let mut i = 0;
        while i < s.len() {
            if lower[i..].starts_with(pat) {
                out.push_str(rep);
                i += pat.len();
            } else {
                let ch = s[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
        }
        out
    }

    fn legacy(path: &str) -> String {
        let s = replace_ci(path, "%7e", "~");
        let s = replace_ci(&s, "%3d", "=");
        let s = replace_ci(&s, "%2a", "*");
        s.replace("%2f", "%2F")
    }

    #[test]
    fn token_substitutions_match_legacy() {
        for a in 32u8..=126 {
            for b in 32u8..=126 {
                let path = format!(
                    "/방송/hdntl=%{}/seg.m4s",
                    String::from_utf8(vec![a, b]).unwrap()
                );
                assert_eq!(normalized_token_path(&path), legacy(&path), "{path}");
            }
        }
        for path in [
            "/%",
            "/%2",
            "/%257e",
            "/%%7E%3D%2A%2f%2F",
            "/%7%7e",
            "/%00%20%3F",
        ] {
            assert_eq!(normalized_token_path(path), legacy(path), "{path}");
        }
        let path = "/_p_/livecloud.pstatic.net/hdntl%3Dexp%3d1%7Eacl%3d%2A%2fch%2F%2a/seg.m4s";
        let query = "?hdnts=exp%3d1%7eacl%2a%2f&sig=%3D%2F";
        assert_eq!(
            canonicalize_akamai_token_path(&format!("{path}{query}")),
            format!("{}{query}", legacy(path))
        );
        assert_eq!(
            canonicalize_akamai_token_path(&format!("/seg.m4s{query}")),
            format!("/seg.m4s{query}")
        );
    }

    #[test]
    fn segment_path_detection() {
        for p in [
            "/chzzk/lip1_kr/x/1080p/1080p_0_0_0.m4s",
            "/chzzk/lip1_kr/x/1080p/1080p_0_0_0.m4v",
            "/x/1080p_0_0.m4s?hdntl=exp%3D1",
            "/x/seg_12345.ts",
        ] {
            assert!(path_looks_like_segment(p), "{p}");
        }
        for p in [
            "/chzzk/lip1_kr/x/chunklist.m3u8",
            "/chzzk/lip1_kr/x/playlist.m3u8?token=1",
            "/chzzk/lip1_kr/x/",
            "/",
        ] {
            assert!(!path_looks_like_segment(p), "{p}");
        }
    }

    #[test]
    fn playlist_base_path_follows_redirects() {
        assert_eq!(
            playlist_base_path(
                "https://a.cdn.example/live/1080p/chunklist.m3u8?token=x",
                None,
                "a.cdn.example"
            ),
            "/live/1080p/"
        );
        let final_url = Url::parse("https://b.cdn.example/edge/7/chunklist.m3u8?token=y").unwrap();
        assert_eq!(
            playlist_base_path(
                "https://a.cdn.example/live/1080p/chunklist.m3u8",
                Some(&final_url),
                "a.cdn.example"
            ),
            "/_p_/b.cdn.example/edge/7/"
        );
    }

    /// 한 번 훑기가 예전 두 번 훑기(`rewrite_m3u8_urls` → `make_relative_urls_absolute`)와 바이트까지 같다.
    #[test]
    fn single_pass_rewrite_matches_two_pass() {
        let lines = [
            "#EXTM3U",
            "#EXT-X-VERSION:9",
            "",
            "  ",
            "#EXTINF:2.000,",
            "1080p_48216.m4v",
            "  seg.m4s?token=a%2Bb  ",
            "../c/seg.m4s",
            "./seg.m4s?x=/../y",
            "/segments/a.m4s",
            "/a/./b/../c.m4s",
            "//b.pstatic.net/x/seg.m4s",
            "//a.navercdn.com/x/seg.m4s",
            "//evil.com/x",
            "https://video.pstatic.net/a.m3u8",
            "HTTPS://video.pstatic.net/b.m3u8?t=1",
            "https://a.navercdn.com/live/c.m3u8",
            "https://a.navercdn.com?only=query",
            "https://evil.com/a.m4s",
            "https://video.pstatic.net@evil.com/c.m3u8",
            "skd://key",
            "data:text/plain,x",
            "?_HLS_msn=1&_HLS_part=2",
            "#fragment",
            "hdntl=exp=1~acl=*%2F*~hmac=abc/720p_0.m4s",
            "방송/조각.m4s",
            "#EXT-X-MAP:URI=\"init.mp4\",BYTERANGE=\"720@0\"",
            "#EXT-X-MAP:URI=\"https://video.pstatic.net/init.mp4\"",
            "#EXT-X-PART:DURATION=0.5,URI=\"../p1.m4s\",INDEPENDENT=YES",
            "#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"?_HLS_part=3\"",
            "#EXT-X-RENDITION-REPORT:URI=\"../8/chunklist.m3u8\",LAST-MSN=10",
            "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://key-id\"",
            "#EXT-X-MEDIA:TYPE=AUDIO,NAME=\",URI=x\",GROUP-ID=\"a\"",
            "#EXT-X-DATERANGE:ID=\"ad\",X-ASSET-URI=\"/ads/a.m3u8\"",
            "  #EXT-X-PART:URI=\"p.m4s\"",
            "\r",
            "seg_crlf.m4s\r",
        ];
        let content = lines.join("\n") + "\n";
        for base_path in [
            "/",
            "/live/1080p/",
            "/_p_/b.pstatic.net/edge/7/",
            "/_p_/b.pstatic.net",
            "/a/../b/",
        ] {
            for response in [
                None,
                Some("http://127.0.0.1:1234/live/1080p/chunklist.m3u8?t=1#f"),
                Some("http://127.0.0.1:1234/x.m3u8"),
            ] {
                for host in [HOST, "", "video.pstatic.net"] {
                    let two_pass = make_relative_urls_absolute(
                        &rewrite_m3u8_urls(&content, BASE, host),
                        BASE,
                        base_path,
                        response,
                        host,
                    );
                    let one_pass =
                        rewrite_playlist_for_proxy(&content, BASE, base_path, response, host);
                    assert_eq!(
                        one_pass, two_pass,
                        "base={base_path} response={response:?} host={host}"
                    );
                }
            }
        }
    }

    #[test]
    fn proxy_url_routes_cross_cdn() {
        let base = proxy_base(9000, "00112233445566778899aabbccddeeff");
        let same = Url::parse("https://a.navercdn.com/live/x.m3u8?t=1").unwrap();
        assert_eq!(
            proxy_url(&same, &base, HOST).unwrap(),
            "http://127.0.0.1:9000/00112233445566778899aabbccddeeff/live/x.m3u8?t=1"
        );
        let other = Url::parse("https://b.pstatic.net/live/x.m3u8").unwrap();
        assert_eq!(
            proxy_url(&other, &base, HOST).unwrap(),
            "http://127.0.0.1:9000/00112233445566778899aabbccddeeff/_p_/b.pstatic.net/live/x.m3u8"
        );
        assert!(proxy_url(&same, "", HOST).is_none());
        assert!(proxy_url(&Url::parse("https://evil.com/x").unwrap(), &base, HOST).is_none());
    }

    /// [B8] 경로 토큰 — 맞는 토큰 뒤 `/` 일 때만 떼어 내고, 없거나 틀리거나 경계가 어긋나면 거절.
    #[test]
    fn path_token_must_match_exactly() {
        const T: &str = "00112233445566778899aabbccddeeff";
        assert_eq!(
            strip_path_token(&format!("/{T}/live/a.m3u8?x=1"), T),
            Some("/live/a.m3u8?x=1")
        );
        assert_eq!(
            strip_path_token(&format!("/{T}/_p_/b.pstatic.net/s.m4s"), T),
            Some("/_p_/b.pstatic.net/s.m4s")
        );
        assert_eq!(
            strip_path_token(&format!("/{T}/_ts/sid/index.m3u8"), T),
            Some("/_ts/sid/index.m3u8")
        );
        // 토큰 없음·틀림·한 글자 모자람·경계 없음·꺼진 프록시(빈 토큰)·절대형.
        assert_eq!(strip_path_token("/live/a.m3u8", T), None);
        assert_eq!(strip_path_token("/_p_/b.pstatic.net/s.m4s", T), None);
        assert_eq!(
            strip_path_token("/00112233445566778899aabbccddeefe/live/a.m3u8", T),
            None
        );
        assert_eq!(strip_path_token(&format!("/{}/a", &T[..31]), T), None);
        assert_eq!(strip_path_token(&format!("/{T}"), T), None);
        assert_eq!(strip_path_token(&format!("/{T}x/a"), T), None);
        assert_eq!(strip_path_token(&format!("/{T}?a"), T), None);
        assert_eq!(strip_path_token("/live/a.m3u8", ""), None);
        assert_eq!(strip_path_token("//a", ""), None);
        assert_eq!(
            strip_path_token(&format!("http://video.pstatic.net/{T}/a"), T),
            None
        );
        // 다중 바이트 문자 앞에서 잘려도 패닉 없이 거절.
        assert_eq!(
            strip_path_token("/가나다라마바사아자차카타파하가나다라마바사", T),
            None
        );
    }

    #[test]
    fn constant_time_eq_compares_whole_slices() {
        assert!(super::super::constant_time_eq(b"abc", b"abc"));
        assert!(!super::super::constant_time_eq(b"abc", b"abd"));
        assert!(!super::super::constant_time_eq(b"abc", b"ab"));
        assert!(super::super::constant_time_eq(b"", b""));
    }
}
