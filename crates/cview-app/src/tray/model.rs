//! 메뉴 모델(순수) — 화면 상태·방송 목록에서 메뉴 모양·툴팁·아이콘 크기·숨기기 규칙을 정한다.

use cview_core::models::settings::GeneralSettings;
use serde::{Deserialize, Serialize};

use super::{
    CATEGORY_CHARS, HIDE_LABEL, LIVE_PREFIX, MAX_FAVORITES, MAX_INLINE, MAX_INLINE_WITH_FAVORITES,
    MAX_MORE, NAME_CHARS, TITLE_CHARS,
};

/// 화면이 알려 주는 상태 — 지금 시청 중·음소거·재생·볼륨·PiP(app-ui/js/tray-state.js).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TrayFrontState {
    pub now_playing: Option<NowPlaying>,
    /// 음소거할 대상(단독 보기·시청 화면)이 있으면 그 상태, 없으면 `None`(메뉴에 음소거를 두지 않는다).
    pub muted: Option<bool>,
    /// 일시정지 여부(제어 가능한 재생 대상이 있을 때만 `Some`).
    pub paused: Option<bool>,
    /// 현재 볼륨 0..=100(조절 가능한 대상이 있을 때만 `Some`).
    pub volume: Option<u8>,
    /// 화면 속 화면(PiP) 상태(지원·재생 중일 때만 `Some`).
    pub pip: Option<bool>,
}

/// 시스템 '지금 재생 중'에 올린 것과 같은 정보(now-playing.js).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NowPlaying {
    /// `live` | `vod`
    pub kind: String,
    pub title: String,
    pub channel_name: String,
    pub channel_id: String,
    pub category: String,
    pub thumbnail_url: String,
    pub image_url: String,
}

/// 방송 중인 팔로잉 한 채널.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveEntry {
    pub channel_id: String,
    pub name: String,
    pub category: Option<String>,
    pub viewers: i64,
    pub favorite: bool,
}

/// 메뉴를 그리는 데 드는 모든 것.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TrayModel {
    pub logged_in: bool,
    /// 시청자 많은 순.
    pub lives: Vec<LiveEntry>,
    pub front: TrayFrontState,
    /// 메인 창이 지금 안 보인다(숨김·최소화) — "숨기기" 자리가 "열기"가 된다.
    pub window_hidden: bool,
}

/// 메뉴 항목 한 줄.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Entry {
    /// 누를 수 없는 머리말.
    Label(String),
    Item {
        id: String,
        label: String,
    },
    Check {
        id: String,
        label: String,
        checked: bool,
    },
    Submenu {
        label: String,
        items: Vec<Entry>,
    },
    Separator,
}

pub(super) fn item(id: impl Into<String>, label: impl Into<String>) -> Entry {
    Entry::Item {
        id: id.into(),
        label: label.into(),
    }
}

/// 공백을 하나로 모으고 글자 수(문자 단위)로 잘라 말줄임표를 붙인다. 순수 함수.
pub fn truncate(text: &str, max: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= max {
        return text;
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.truncate(out.trim_end().len());
    out.push('…');
    out
}

/// 방송 한 줄 — "이름 — 카테고리 · 시청자". 순수 함수.
pub fn live_label(name: &str, category: Option<&str>, viewers: i64) -> String {
    let viewers = cview_core::models::live_channel_item::format_viewer_count(viewers);
    let name = truncate(name, NAME_CHARS);
    match category.map(str::trim).filter(|c| !c.is_empty()) {
        Some(c) => format!("{name} — {} · {viewers}", truncate(c, CATEGORY_CHARS)),
        None => format!("{name} · {viewers}"),
    }
}

/// 지금 시청 중 한 줄 — "채널 — 제목"(다시보기는 앞에 표시). 순수 함수.
pub fn now_playing_label(now: &NowPlaying) -> String {
    let channel = truncate(&now.channel_name, NAME_CHARS);
    let title = truncate(&now.title, TITLE_CHARS);
    let body = if !channel.is_empty() && !title.is_empty() && title != channel {
        format!("{channel} — {title}")
    } else if !channel.is_empty() {
        channel
    } else if !title.is_empty() {
        title
    } else {
        "CView".to_string()
    };
    if now.kind == "vod" {
        format!("다시보기 · {body}")
    } else {
        body
    }
}

fn live_item(l: &LiveEntry) -> Entry {
    item(
        format!("{LIVE_PREFIX}{}", l.channel_id),
        live_label(&l.name, l.category.as_deref(), l.viewers),
    )
}

/// 메뉴 모양. 순수 함수 — 같은 모델이면 같은 결과라 바뀌었을 때만 OS 메뉴를 다시 만든다.
pub fn menu_spec(m: &TrayModel) -> Vec<Entry> {
    let mut out = Vec::new();

    // 지금 시청 중 — 누르면 창을 연다. 음소거는 대상이 있을 때만.
    if let Some(now) = &m.front.now_playing {
        out.push(Entry::Label("지금 시청 중".into()));
        out.push(item("tray-now", now_playing_label(now)));
        if let Some(muted) = m.front.muted {
            out.push(Entry::Check {
                id: "tray-mute".into(),
                label: "음소거".into(),
                checked: muted,
            });
        }
        out.push(Entry::Separator);
    }

    let (favorites, others): (Vec<&LiveEntry>, Vec<&LiveEntry>) =
        m.lives.iter().partition(|l| l.favorite);
    if !favorites.is_empty() {
        out.push(Entry::Label(format!(
            "즐겨찾기 · 방송 중 {}",
            favorites.len()
        )));
        out.extend(favorites.iter().take(MAX_FAVORITES).map(|l| live_item(l)));
        // 넘친 즐겨찾기도 열 수 있게 — 예전엔 머리말은 '방송 중 10'인데 9번째부터 메뉴 어디에도 없었다.
        let more: Vec<Entry> = favorites
            .iter()
            .skip(MAX_FAVORITES)
            .take(MAX_MORE)
            .map(|l| live_item(l))
            .collect();
        if !more.is_empty() {
            out.push(Entry::Submenu {
                label: format!("즐겨찾기 더 보기 ({})", favorites.len() - MAX_FAVORITES),
                items: more,
            });
        }
        out.push(Entry::Separator);
    }

    if !m.logged_in {
        out.push(Entry::Label("로그인하면 방송 중인 팔로잉이 보여요".into()));
    } else if m.lives.is_empty() {
        out.push(Entry::Label("방송 중인 팔로잉 없음".into()));
    } else if !others.is_empty() {
        let (label, inline) = if favorites.is_empty() {
            (format!("팔로잉 · 방송 중 {}", others.len()), MAX_INLINE)
        } else {
            (
                format!("다른 팔로잉 · 방송 중 {}", others.len()),
                MAX_INLINE_WITH_FAVORITES,
            )
        };
        out.push(Entry::Label(label));
        out.extend(others.iter().take(inline).map(|l| live_item(l)));
        let rest: Vec<Entry> = others
            .iter()
            .skip(inline)
            .take(MAX_MORE)
            .map(|l| live_item(l))
            .collect();
        if !rest.is_empty() {
            out.push(Entry::Submenu {
                label: format!("더 보기 ({})", others.len() - inline),
                items: rest,
            });
        }
    }
    // 즐겨찾기만 방송 중이면 위 묶음 끝의 구분선을 그대로 쓴다.
    if !matches!(out.last(), Some(Entry::Separator)) {
        out.push(Entry::Separator);
    }

    out.push(if m.window_hidden {
        item("tray-toggle", "CView 열기")
    } else {
        item("tray-toggle", HIDE_LABEL)
    });
    out.push(item("tray-multilive", "멀티라이브"));
    out.push(item("tray-settings", "설정…"));
    out.push(item("tray-update", "업데이트 확인…"));
    // 도움말 — Windows 에는 메뉴 막대가 없어 알림 영역 메뉴에서도 문의·저장소·라이선스·고지를 찾게 한다.
    out.push(Entry::Submenu {
        label: "도움말".into(),
        items: help_entries(),
    });
    out.push(Entry::Separator);
    out.push(item("tray-quit", "CView 종료"));
    out
}

/// 알림 영역 메뉴의 도움말 묶음 — 앱 메뉴 막대 도움말(menu.rs HELP)의 프로젝트 항목과 같은 이름. 순수 함수.
fn help_entries() -> Vec<Entry> {
    vec![
        item(
            "tray-contact",
            format!("문의하기 ({})", crate::menu::CONTACT_EMAIL),
        ),
        item("tray-repo", "GitHub 저장소"),
        item("tray-licenses", "오픈소스 라이선스…"),
        Entry::Separator,
        item("tray-notice", "이용 고지 다시 보기…"),
    ]
}

/// 알림 영역 도움말 항목 → 화면 메뉴 동작 id(app.js MENU_ACTIONS). 메일·저장소는 화면 없이 바로 연다. 순수 함수.
pub(super) fn help_menu_action(id: &str) -> Option<&'static str> {
    match id {
        "tray-licenses" => Some("licenses"),
        "tray-notice" => Some("notice"),
        _ => None,
    }
}

/// 아이콘 툴팁. 순수 함수.
pub fn tooltip(m: &TrayModel) -> String {
    match (&m.front.now_playing, m.lives.len()) {
        (Some(now), _) => format!("CView — {} 시청 중", now_playing_label(now)),
        (None, 0) => "CView".to_string(),
        (None, n) => format!("CView — 팔로잉 방송 중 {n}"),
    }
}

/// Windows 알림 영역 아이콘 크기(px) — 화면 배율의 작은 아이콘 크기(16 × 배율)보다 작지 않은 것 중 가장 작은 것.
/// 미리 그린 크기만 쓰고(작은 그림을 늘여 흐리게 하지 않게), 그보다 크면 가장 큰 것을 시스템이 줄인다. 순수 함수.
pub fn color_icon_px(scale: f64) -> u32 {
    const SIZES: [u32; 6] = [16, 20, 24, 32, 40, 48];
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let want = (16.0 * scale - 0.01).ceil() as u32;
    SIZES
        .into_iter()
        .find(|&s| s >= want)
        .unwrap_or(SIZES[SIZES.len() - 1])
}

/// 아이콘을 보일지 — 설정에서 켰거나, 창을 아이콘으로 숨겨 둔 동안(다시 열 길이 있어야 한다). 순수 함수.
pub fn tray_visible(general: &GeneralSettings, hidden_to_tray: bool) -> bool {
    general.show_in_menu_bar || hidden_to_tray
}

/// 창 이벤트가 숨기기로 이어지는가 — 닫기 요청은 설정 "닫으면 숨기기", 최소화는 "최소화하면 숨기기". 순수 함수.
pub fn should_hide(general: &GeneralSettings, close_requested: bool, minimized: bool) -> bool {
    (close_requested && general.close_to_tray) || (minimized && general.minimize_to_tray)
}
