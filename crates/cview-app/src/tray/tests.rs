/// 40차 T-I04 — 메뉴 사양이 같아도 팝오버가 보여 주는 일시정지·볼륨·PiP 가 바뀌면 sync 가 달라졌다고 본다(팝오버로 보낸다).
#[test]
fn pass40_popover_front_changes_are_not_swallowed_by_same_menu() {
    use super::{TrayModel, menu_spec, shown_of};
    let mut m = TrayModel::default();
    m.front.paused = Some(false);
    m.front.volume = Some(50);
    m.front.pip = Some(false);
    let base = shown_of(&m, 16, true);
    let changes: [fn(&mut TrayModel); 3] = [
        |m| m.front.paused = Some(true),
        |m| m.front.volume = Some(80),
        |m| m.front.pip = Some(true),
    ];
    for change in changes {
        let mut n = m.clone();
        change(&mut n);
        assert!(
            menu_spec(&n) == menu_spec(&m),
            "메뉴 사양은 같아야 이 검사가 뜻이 있다"
        );
        assert!(
            shown_of(&n, 16, true) != base,
            "팝오버 재생 상태 변화를 같은 것으로 봤다"
        );
    }
    assert!(shown_of(&m, 16, true) == base);
}

#[test]
fn logout_during_the_poll_does_not_restore_the_logged_in_tray() {
    use super::LiveEntry;
    use super::actions::{next_lives, settle_after_poll};
    let entry = LiveEntry {
        favorite: false,
        channel_id: "c1".into(),
        name: "채널".into(),
        category: None,
        viewers: 10,
    };
    // 폴 전 로그인 → 폴 중 로그아웃: 로그아웃으로 두고 폴 결과는 버린다.
    let (logged_in, polled) = settle_after_poll(true, false, Some(vec![entry.clone()]));
    assert!(!logged_in);
    assert!(next_lives(Vec::new(), logged_in, polled).is_empty());
    // 전후 모두 로그인 — 그대로.
    let (logged_in, polled) = settle_after_poll(true, true, Some(vec![entry]));
    assert!(logged_in);
    assert_eq!(polled.map(|v| v.len()), Some(1));
    // 폴 전 로그아웃 → 그새 로그인: 로그인으로 두되 폴하지 않았으니 앞 목록을 둔다(다음 주기·로그인 알림이 채운다).
    assert_eq!(settle_after_poll(false, true, None), (true, None));
}

#[test]
fn failed_poll_keeps_the_previous_tray_list() {
    use super::{LiveEntry, actions::next_lives};
    let a = LiveEntry {
        channel_id: "a".into(),
        name: "A".into(),
        category: None,
        viewers: 3,
        favorite: false,
    };
    assert_eq!(
        next_lives(vec![a.clone()], true, None),
        vec![a.clone()],
        "폴 실패에 비웠다"
    );
    assert_eq!(next_lives(vec![a.clone()], true, Some(vec![])), vec![]);
    assert_eq!(
        next_lives(vec![a], false, None),
        vec![],
        "로그아웃이면 비운다"
    );
}

#[test]
fn closing_main_closes_secondary_windows() {
    let labels = ["main", "chat-1", "player"];
    assert_eq!(
        super::window::secondary_windows_after_main_closed(labels.into_iter()),
        ["chat-1", "player"]
    );
    assert!(super::window::secondary_windows_after_main_closed(["main"].into_iter()).is_empty());
}

use super::model::{help_menu_action, item};
use super::*;

fn live(id: &str, viewers: i64, favorite: bool) -> LiveEntry {
    LiveEntry {
        channel_id: id.into(),
        name: format!("채널{id}"),
        category: Some("talk".into()),
        viewers,
        favorite,
    }
}

fn ids(spec: &[Entry]) -> Vec<String> {
    spec.iter()
        .map(|e| match e {
            Entry::Label(t) => format!("#{t}"),
            Entry::Item { id, .. } | Entry::Check { id, .. } => id.clone(),
            Entry::Submenu { label, items } => format!("[{label}:{}]", items.len()),
            Entry::Separator => "-".into(),
        })
        .collect()
}

#[test]
fn labels() {
    assert_eq!(
        live_label("한동숙", Some("마인크래프트"), 12_300),
        "한동숙 — 마인크래프트 · 12,300"
    );
    assert_eq!(live_label("a", None, 900), "a · 900");
    assert_eq!(live_label("a", Some("  "), 900), "a · 900");
    assert_eq!(truncate("가나다라마바사", 5), "가나다라…");
    assert_eq!(truncate("  여러   칸  ", 10), "여러 칸");
    assert_eq!(truncate("abc d", 5), "abc d");
    assert_eq!(truncate("abc defgh", 5), "abc…", "자른 끝 공백은 지운다");
}

#[test]
fn now_playing_labels() {
    let n = |kind: &str, title: &str, ch: &str| NowPlaying {
        kind: kind.into(),
        title: title.into(),
        channel_name: ch.into(),
        ..NowPlaying::default()
    };
    assert_eq!(
        now_playing_label(&n("live", "저녁 방송", "채널")),
        "채널 — 저녁 방송"
    );
    assert_eq!(now_playing_label(&n("live", "채널", "채널")), "채널");
    assert_eq!(now_playing_label(&n("live", "", "채널")), "채널");
    assert_eq!(now_playing_label(&n("live", "제목만", "")), "제목만");
    assert_eq!(
        now_playing_label(&n("vod", "다시 보기 제목", "채널")),
        "다시보기 · 채널 — 다시 보기 제목"
    );
    assert_eq!(now_playing_label(&n("live", "", "")), "CView");
}

#[test]
fn tray_help_submenu_matches_app_help_menu() {
    let spec = menu_spec(&TrayModel::default());
    let Some(Entry::Submenu { label, items }) = spec
        .iter()
        .find(|e| matches!(e, Entry::Submenu { label, .. } if label == "도움말"))
    else {
        panic!("도움말 하위 메뉴 없음");
    };
    assert_eq!(label, "도움말");
    assert_eq!(
        ids(items),
        [
            "tray-contact",
            "tray-repo",
            "tray-licenses",
            "-",
            "tray-notice"
        ]
    );
    assert!(items.contains(&item("tray-contact", "문의하기 (do@dododo.app)")));
    // 시트를 여는 항목은 화면 메뉴 동작으로, 메일·저장소는 화면 없이 바로 연다.
    assert_eq!(help_menu_action("tray-licenses"), Some("licenses"));
    assert_eq!(help_menu_action("tray-notice"), Some("notice"));
    assert_eq!(help_menu_action("tray-contact"), None);
    assert_eq!(help_menu_action("tray-repo"), None);
    assert!(crate::menu::is_known("licenses") && crate::menu::is_known("notice"));
}

#[test]
fn logged_out_menu_keeps_controls() {
    let spec = menu_spec(&TrayModel::default());
    assert_eq!(
        ids(&spec),
        [
            "#로그인하면 방송 중인 팔로잉이 보여요",
            "-",
            "tray-toggle",
            "tray-multilive",
            "tray-settings",
            "tray-update",
            "[도움말:5]",
            "-",
            "tray-quit"
        ]
    );
    assert!(spec.contains(&item("tray-toggle", HIDE_LABEL)));
    let hidden = menu_spec(&TrayModel {
        window_hidden: true,
        ..TrayModel::default()
    });
    assert!(hidden.contains(&item("tray-toggle", "CView 열기")));
}

#[test]
fn now_playing_and_mute_on_top() {
    let mut m = TrayModel {
        logged_in: true,
        ..TrayModel::default()
    };
    m.front.now_playing = Some(NowPlaying {
        kind: "live".into(),
        title: "t".into(),
        channel_name: "c".into(),
        ..NowPlaying::default()
    });
    assert_eq!(
        ids(&menu_spec(&m))[..4],
        ["#지금 시청 중", "tray-now", "-", "#방송 중인 팔로잉 없음"]
    );
    m.front.muted = Some(true);
    assert_eq!(
        menu_spec(&m)[2],
        Entry::Check {
            id: "tray-mute".into(),
            label: "음소거".into(),
            checked: true
        }
    );
}

#[test]
fn favorites_first_then_others_with_more_submenu() {
    let mut lives = vec![live("f1", 50, true), live("f2", 10, true)];
    lives.extend((0..9).map(|i| live(&format!("o{i}"), 100 - i, false)));
    let m = TrayModel {
        logged_in: true,
        lives,
        ..TrayModel::default()
    };
    assert_eq!(
        ids(&menu_spec(&m))[..12],
        [
            "#즐겨찾기 · 방송 중 2",
            "tray-live:f1",
            "tray-live:f2",
            "-",
            "#다른 팔로잉 · 방송 중 9",
            "tray-live:o0",
            "tray-live:o1",
            "tray-live:o2",
            "tray-live:o3",
            "tray-live:o4",
            "[더 보기 (4):4]",
            "-",
        ]
    );
}

#[test]
fn overflowing_favorites_go_to_a_more_submenu() {
    let lives: Vec<_> = (0..10)
        .map(|i| live(&format!("f{i}"), 100 - i, true))
        .collect();
    let m = TrayModel {
        logged_in: true,
        lives,
        ..TrayModel::default()
    };
    let got = ids(&menu_spec(&m));
    assert_eq!(got[0], "#즐겨찾기 · 방송 중 10");
    assert_eq!(
        got.iter().filter(|s| s.starts_with("tray-live:")).count(),
        8
    );
    assert!(
        got.contains(&"[즐겨찾기 더 보기 (2):2]".to_string()),
        "{got:?}"
    );
}

#[test]
fn following_only_and_favorites_only() {
    let m = TrayModel {
        logged_in: true,
        lives: (0..3).map(|i| live(&i.to_string(), 10, false)).collect(),
        ..TrayModel::default()
    };
    let got = ids(&menu_spec(&m));
    assert_eq!(got[0], "#팔로잉 · 방송 중 3");
    assert_eq!(got[4], "-");
    assert!(
        !got.iter().any(|s| s.starts_with("[더 보기")),
        "넘치지 않으면 더 보기 없음"
    );

    let m = TrayModel {
        logged_in: true,
        lives: vec![live("f", 1, true)],
        ..TrayModel::default()
    };
    let got = ids(&menu_spec(&m));
    assert_eq!(
        got[..4],
        ["#즐겨찾기 · 방송 중 1", "tray-live:f", "-", "tray-toggle"]
    );
    assert!(
        got.windows(2).all(|w| !(w[0] == "-" && w[1] == "-")),
        "구분선이 겹치지 않는다"
    );
}

#[test]
fn many_followings_capped() {
    let m = TrayModel {
        logged_in: true,
        lives: (0..100)
            .map(|i| live(&i.to_string(), 1000 - i, false))
            .collect(),
        ..TrayModel::default()
    };
    let sub = menu_spec(&m).into_iter().find_map(|e| match e {
        Entry::Submenu { label, items } => Some((label, items.len())),
        _ => None,
    });
    assert_eq!(sub, Some(("더 보기 (92)".to_string(), MAX_MORE)));
}

#[test]
fn tooltips() {
    let mut m = TrayModel::default();
    assert_eq!(tooltip(&m), "CView");
    m.lives = vec![live("a", 1, false), live("b", 1, false)];
    assert_eq!(tooltip(&m), "CView — 팔로잉 방송 중 2");
    m.front.now_playing = Some(NowPlaying {
        kind: "live".into(),
        title: "".into(),
        channel_name: "채널".into(),
        ..NowPlaying::default()
    });
    assert_eq!(tooltip(&m), "CView — 채널 시청 중");
}

#[test]
fn icon_size_follows_dpi() {
    assert_eq!(color_icon_px(1.0), 16);
    assert_eq!(color_icon_px(1.25), 20);
    assert_eq!(color_icon_px(1.5), 24);
    assert_eq!(color_icon_px(1.75), 32);
    assert_eq!(color_icon_px(2.0), 32);
    assert_eq!(color_icon_px(2.5), 40);
    assert_eq!(color_icon_px(3.0), 48);
    assert_eq!(color_icon_px(4.0), 48);
    assert_eq!(color_icon_px(0.0), 16);
    assert_eq!(color_icon_px(f64::NAN), 16);
}

#[test]
fn icons_decode_at_expected_sizes() {
    for live in [false, true] {
        for px in [16, 20, 24, 32, MENU_BAR_PX, 40, 48] {
            let img = icon_image(live, px).expect("아이콘");
            assert_eq!((img.width(), img.height()), (px, px));
        }
    }
}

#[test]
fn visibility_and_hide_rules() {
    let mut g = GeneralSettings {
        show_in_menu_bar: false,
        ..GeneralSettings::default()
    };
    assert!(!tray_visible(&g, false));
    assert!(
        tray_visible(&g, true),
        "숨겨 둔 동안에는 꺼 두었어도 보인다"
    );
    g.show_in_menu_bar = true;
    assert!(tray_visible(&g, false));

    let off = GeneralSettings::default();
    assert!(!should_hide(&off, true, false), "기본은 예전처럼 닫힌다");
    assert!(!should_hide(&off, false, true));
    let close = GeneralSettings {
        close_to_tray: true,
        ..GeneralSettings::default()
    };
    assert!(should_hide(&close, true, false));
    assert!(!should_hide(&close, false, true));
    let min = GeneralSettings {
        minimize_to_tray: true,
        ..GeneralSettings::default()
    };
    assert!(should_hide(&min, false, true));
    assert!(!should_hide(&min, true, false));
}

/// [65차] 알림 뒤 활성화로 숨긴 창을 다시 여는 판단 — 오래된 알림·팝오버·보이는 창이면 열지 않는다.
#[test]
fn pass65_reopen_on_activation_only_soon_after_notification() {
    use super::{NOTIFICATION_ACTIVATION_WINDOW, reopen_on_activation};
    use std::time::{Duration, Instant};
    let t0 = Instant::now();
    let soon = t0 + Duration::from_secs(3);
    assert!(
        reopen_on_activation(true, Some(t0), soon, false, false),
        "알림을 바로 누름"
    );
    assert!(
        reopen_on_activation(
            true,
            Some(t0),
            t0 + NOTIFICATION_ACTIVATION_WINDOW,
            false,
            false
        ),
        "경계 포함"
    );
    assert!(
        !reopen_on_activation(
            true,
            Some(t0),
            t0 + NOTIFICATION_ACTIVATION_WINDOW + Duration::from_secs(1),
            false,
            false
        ),
        "한참 뒤의 ⌘Tab 은 알림 누름이 아니다"
    );
    assert!(
        !reopen_on_activation(true, None, soon, false, false),
        "알림이 없었다"
    );
    assert!(
        !reopen_on_activation(false, Some(t0), soon, false, false),
        "창이 숨어 있지 않다"
    );
    assert!(
        !reopen_on_activation(true, Some(t0), soon, true, false),
        "메뉴 막대 팝오버를 여는 중"
    );
    assert!(
        !reopen_on_activation(true, Some(t0), soon, false, true),
        "떼어 낸 창 등 보이는 창이 있다"
    );
    // 시계가 거꾸로 읽혀도(알림 시각이 now 보다 뒤) 바로 누른 것으로 본다.
    assert!(reopen_on_activation(true, Some(soon), t0, false, false));
}

#[test]
fn menu_bar_templates_have_transparent_background_and_live_dot() {
    let decode = |bytes: &'static [u8]| {
        let image = tauri::image::Image::from_bytes(bytes).expect("메뉴 막대 템플릿");
        assert_eq!((image.width(), image.height()), (MENU_BAR_PX, MENU_BAR_PX));
        image
    };
    let idle = decode(include_bytes!("../../icons/tray/template-36.png"));
    let live = decode(include_bytes!("../../icons/tray/template-live-36.png"));
    for icon in [&idle, &live] {
        assert_eq!(icon.rgba()[3], 0);
        assert_eq!(icon.rgba()[(18 * 36 + 18) * 4 + 3], 255);
    }
    let dot = (7 * 36 + 30) * 4 + 3;
    assert_eq!(idle.rgba()[dot], 0);
    assert_eq!(live.rgba()[dot], 255);
}
