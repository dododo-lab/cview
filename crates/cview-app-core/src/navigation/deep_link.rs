//! `Sources/CViewApp/Navigation/DeepLinkRouter.swift` 포팅.
//!
//! 지원 URL Scheme:
//! - `cview://live?channelId=XYZ[&mode=watch|multi|chatonly]`
//! - `cview://channel?channelId=XYZ`
//! - `cview://following[?mode=explore|watch|multi|search|popular|category]`
//! - `cview://popular[?tab=live|clips]` — 방송&클립 화면(방송·클립 탭)
//! - `cview://multilive`, `cview://home`, `cview://search[?q=keyword]`, `cview://clip?id=UID`,
//!   `cview://login`
//!
//! 파싱만 옮긴다 — 적용(`DeepLinkRouter.apply`)은 앱 셸(cview-app `system::deep_link`)이 프런트엔드로 넘겨 한다.

use std::collections::HashSet;

use url::Url;

use super::hub_mode::FollowingHubMode;
use crate::actions::cview_action::LiveOpenMode;

/// URL Scheme 으로 들어온 명령.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeepLink {
    Live {
        channel_id: String,
        mode: LiveOpenMode,
    },
    Channel {
        channel_id: String,
    },
    Following {
        mode: Option<FollowingHubMode>,
    },
    /// 방송&클립 화면. `tab` 이 없으면 마지막으로 고른 탭.
    Popular {
        tab: Option<PopularTab>,
    },
    MultiLive,
    Home,
    Search {
        query: Option<String>,
    },
    Clip {
        uid: String,
    },
    Login,
}

/// 방송&클립 화면의 탭.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PopularTab {
    /// 인기 라이브(방송).
    Live,
    /// 인기 클립.
    Clips,
}

impl PopularTab {
    /// URL 토큰(대소문자 무시) — `live`·`broadcast`·`방송`, `clips`·`clip`·`클립`.
    pub fn from_token(token: &str) -> Option<Self> {
        match token.trim().to_lowercase().as_str() {
            "live" | "lives" | "broadcast" | "broadcasts" | "방송" => Some(Self::Live),
            "clips" | "clip" | "클립" => Some(Self::Clips),
            _ => None,
        }
    }

    /// 프런트에 넘기는 토큰.
    pub fn token(self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::Clips => "clips",
        }
    }
}

/// `%XX` 디코딩(`+` 는 그대로 — `URLComponents.queryItems` 와 같다). 잘못된 UTF-8 은 None.
fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            if let Ok(b) = u8::from_str_radix(hex, 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

/// `URLComponents.queryItems` — 이름과 (있으면) 디코딩된 값.
fn query_items(url: &Url) -> Vec<(String, Option<String>)> {
    let Some(query) = url.query() else {
        return Vec::new();
    };
    if query.is_empty() {
        return Vec::new();
    }
    query
        .split('&')
        .map(|pair| match pair.split_once('=') {
            Some((name, value)) => (
                percent_decode(name).unwrap_or_else(|| name.to_string()),
                percent_decode(value),
            ),
            None => (
                percent_decode(pair).unwrap_or_else(|| pair.to_string()),
                None,
            ),
        })
        .collect()
}

impl DeepLink {
    /// `cview://...` 문자열을 파싱한다.
    pub fn parse(raw: &str) -> Option<Self> {
        Url::parse(raw).ok().and_then(|u| Self::from_url(&u))
    }

    /// `init?(url:)`.
    pub fn from_url(url: &Url) -> Option<Self> {
        if url.scheme().to_lowercase() != "cview"
            || url.as_str().len() > 4096
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        let path = url.path();
        if !(path.is_empty() || path == "/") {
            return None;
        }

        let host = url.host_str().unwrap_or("").to_lowercase();
        let items = query_items(url);
        let names: Vec<String> = items.iter().map(|(n, _)| n.to_lowercase()).collect();
        let unique: HashSet<&String> = names.iter().collect();
        if unique.len() != names.len()
            || (names.iter().any(|n| n == "q") && names.iter().any(|n| n == "query"))
            || (names.iter().any(|n| n == "id") && names.iter().any(|n| n == "uid"))
        {
            return None;
        }
        let q = |name: &str| -> Option<String> {
            let lowered = name.to_lowercase();
            items
                .iter()
                .find(|(n, _)| n.to_lowercase() == lowered)
                .and_then(|(_, v)| v.clone())
        };
        let channel_id = q("channelId");

        match host.as_str() {
            "live" => {
                let id = channel_id.filter(|id| Self::is_valid_identifier(id))?;
                let mode = match q("mode").map(|m| m.to_lowercase()).as_deref() {
                    Some("multi") => LiveOpenMode::Multi,
                    Some("chatonly") | Some("chat-only") | Some("chat") => LiveOpenMode::ChatOnly,
                    _ => LiveOpenMode::Watch,
                };
                Some(Self::Live {
                    channel_id: id,
                    mode,
                })
            }
            "channel" => {
                let id = channel_id.filter(|id| Self::is_valid_identifier(id))?;
                Some(Self::Channel { channel_id: id })
            }
            "following" => Some(Self::Following {
                mode: q("mode").and_then(|m| FollowingHubMode::from_deep_link_token(&m)),
            }),
            "popular" => Some(Self::Popular {
                tab: q("tab").and_then(|t| PopularTab::from_token(&t)),
            }),
            "multilive" => Some(Self::MultiLive),
            "home" | "" => Some(Self::Home),
            "search" => {
                let raw = q("q").or_else(|| q("query"));
                let trimmed = raw.map(|r| r.trim().to_string());
                if trimmed.as_ref().map_or(0, |t| t.chars().count()) > 512 {
                    return None;
                }
                Some(Self::Search {
                    query: trimmed.filter(|t| !t.is_empty()),
                })
            }
            "clip" => {
                let uid = q("id")
                    .or_else(|| q("uid"))
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                if !Self::is_valid_identifier(&uid) {
                    return None;
                }
                Some(Self::Clip { uid })
            }
            "login" => Some(Self::Login),
            _ => None,
        }
    }

    fn is_valid_identifier(value: &str) -> bool {
        !value.is_empty()
            && value.len() <= 128
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    }
}

#[cfg(test)]
mod tests {
    //! 원본: `Tests/CViewAppTests/DeepLinkSecurityTests.swift` (+ 파싱 계약).
    use super::*;

    #[test]
    fn rejects_ambiguous_or_unsafe_ids() {
        let long = format!("cview://live?channelId={}", "a".repeat(129));
        for value in [
            "cview://live?channelId=../secret",
            "cview://channel?channelId=a%2Fb",
            "cview://clip?id=a%3Fb",
            "cview://clip?id=abc&uid=def",
            "cview://live?channelId=a&CHANNELID=b",
            "cview://user@home",
            "cview://home:1234",
            "cview://home/ignored",
            long.as_str(),
        ] {
            assert_eq!(DeepLink::parse(value), None, "{value}");
        }
    }

    #[test]
    fn parses_supported_forms() {
        assert_eq!(
            DeepLink::parse("cview://live?channelId=abc&mode=chat-only"),
            Some(DeepLink::Live {
                channel_id: "abc".into(),
                mode: LiveOpenMode::ChatOnly
            })
        );
        assert_eq!(
            DeepLink::parse("CVIEW://following?mode=popular"),
            Some(DeepLink::Following {
                mode: Some(FollowingHubMode::Popular)
            })
        );
        assert_eq!(
            DeepLink::parse("cview://following?mode=%EC%B9%B4%ED%85%8C%EA%B3%A0%EB%A6%AC"),
            Some(DeepLink::Following {
                mode: Some(FollowingHubMode::Category)
            })
        );
        assert_eq!(
            DeepLink::parse("cview://search?q=%20%20"),
            Some(DeepLink::Search { query: None })
        );
        assert_eq!(
            DeepLink::parse("cview://search?query=hi"),
            Some(DeepLink::Search {
                query: Some("hi".into())
            })
        );
        assert_eq!(
            DeepLink::parse("cview://popular?tab=clips"),
            Some(DeepLink::Popular {
                tab: Some(PopularTab::Clips)
            })
        );
        assert_eq!(
            DeepLink::parse("cview://popular?tab=LIVE"),
            Some(DeepLink::Popular {
                tab: Some(PopularTab::Live)
            })
        );
        assert_eq!(
            DeepLink::parse("cview://popular?tab=nope"),
            Some(DeepLink::Popular { tab: None })
        );
        assert_eq!(
            DeepLink::parse("cview://popular"),
            Some(DeepLink::Popular { tab: None })
        );
        assert_eq!(DeepLink::parse("cview://"), Some(DeepLink::Home));
        assert_eq!(DeepLink::parse("cview://home/"), Some(DeepLink::Home));
        assert_eq!(DeepLink::parse("https://home"), None);
        assert_eq!(DeepLink::parse("cview://unknown"), None);
        assert_eq!(DeepLink::parse("cview://login"), Some(DeepLink::Login));
        assert_eq!(
            DeepLink::parse("cview://clip?uid=X_1-2"),
            Some(DeepLink::Clip {
                uid: "X_1-2".into()
            })
        );
    }
}
