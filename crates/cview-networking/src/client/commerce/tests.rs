use super::requests::decode_commerce_response;
use super::*;
use serde_json::Value;

fn donation() -> ChatDonation {
    ChatDonation {
        channel_id: "abc123".into(),
        live_id: 42,
        amount: 1000,
        text: "  응원합니다 ".into(),
        anonymous: true,
        replace_prohibited_word: false,
    }
}

#[test]
fn donation_body_matches_web_shape() {
    let b = donation().body();
    assert_eq!(b["channelId"], "abc123");
    assert_eq!(b["liveId"], 42);
    assert_eq!(b["isAnonymous"], true);
    assert_eq!(b["donationType"], "CHAT");
    assert_eq!(b["payType"], "CURRENCY");
    assert_eq!(b["payAmount"], 1000);
    assert_eq!(b["donationText"], "응원합니다");
    assert_eq!(b["useSpeech"], false);
    let extras: Value = serde_json::from_str(b["extras"].as_str().unwrap()).unwrap();
    assert_eq!(extras["chatType"], "STREAMING");
    assert_eq!(extras["streamingChannelId"], "abc123");
}

#[test]
fn donation_validation() {
    assert!(donation().validate(1000).is_ok());
    let mut d = donation();
    d.amount = 999;
    assert_eq!(
        d.validate(1000).unwrap_err(),
        "1,000치즈부터 후원할 수 있습니다"
    );
    d.amount = MAX_DONATION + 1;
    assert!(d.validate(1000).is_err());
    let mut d = donation();
    d.live_id = 0;
    assert!(d.validate(1000).is_err());
    let mut d = donation();
    d.text = "가".repeat(MAX_DONATION_TEXT + 1);
    assert!(d.validate(1000).is_err());
}

#[test]
fn min_amount_defaults_to_web_value() {
    assert_eq!(ChatDonationSetting::default().min_amount(), 1000);
    // 정해 두지 않은 칸은 null 로 온다 — 형식 오류로 보지 않는다
    let unset: ChatDonationSetting =
        serde_json::from_str(r#"{"donationActive":null,"minCurrencyPayAmount":null}"#).unwrap();
    assert_eq!(unset, ChatDonationSetting::default());
    let partly: ChatDonationSetting =
        serde_json::from_str(r#"{"donationActive":true,"minCurrencyPayAmount":null}"#).unwrap();
    assert!(partly.donation_active && partly.min_amount() == 1000);
    let s = ChatDonationSetting {
        donation_active: true,
        min_currency_pay_amount: 2000,
    };
    assert_eq!(s.min_amount(), 2000);
}

#[test]
fn decode_success_and_rejections() {
    let ok: CheeseBalance = decode_commerce_response(
        200,
        br#"{"code":200,"message":null,"content":{"coinBalance":12345}}"#,
        || {},
    )
    .unwrap();
    assert_eq!(ok.coin_balance, 12345);

    let err = decode_commerce_response::<Value>(
        400,
        br#"{"code":9012,"message":"","content":null}"#,
        || {},
    )
    .unwrap_err();
    assert_eq!(err.code(), Some(CODE_PROHIBITED_WORD));
    assert_eq!(err.to_string(), "금칙어가 들어 있어 보낼 수 없습니다");

    // 200 응답에도 code 가 200 이 아니면 거절이다.
    let err = decode_commerce_response::<Value>(
        200,
        r#"{"code":4000,"message":"치즈가 부족합니다"}"#.as_bytes(),
        || {},
    )
    .unwrap_err();
    assert_eq!(err.to_string(), "치즈가 부족합니다");

    let mut expired = false;
    let err = decode_commerce_response::<Value>(401, b"", || expired = true).unwrap_err();
    assert!(expired);
    assert_eq!(err, CommerceError::Api(ApiError::Unauthorized));

    let err = decode_commerce_response::<Value>(502, b"<html>", || {}).unwrap_err();
    assert_eq!(err, CommerceError::Api(ApiError::http(502)));
}

#[test]
fn unit_content_accepts_null() {
    let v: () = decode_commerce_response(200, br#"{"code":200,"content":null}"#, || {}).unwrap();
    assert_eq!(v, ());
}

#[test]
fn payment_url_must_be_naver_https() {
    assert!(checked_payment_url("https://pay.naver.com/x?y=1").is_ok());
    assert!(checked_payment_url("https://naver.com/").is_ok());
    assert!(checked_payment_url("http://pay.naver.com/").is_err());
    assert!(checked_payment_url("https://evilnaver.com/").is_err());
    assert!(checked_payment_url("https://naver.com.evil.io/").is_err());
    assert!(checked_payment_url("javascript:alert(1)").is_err());
}

#[test]
fn subscription_models_tolerate_missing_fields() {
    let s: SubscriptionStatus = serde_json::from_str(
        r#"{"subscribing":true,"info":{"tierNo":2,"tierName":"골드","totalMonth":3}}"#,
    )
    .unwrap();
    assert!(s.subscribing);
    assert_eq!(s.info.unwrap().tier_no, Some(2));
    let t: SubscriptionTiers = serde_json::from_str(
        r#"{"subscriptionTierInfoList":[{"subscriptionMonthPriceList":[{"month":1,"price":4900,"monthlyPricing":4900}]}]}"#,
    )
    .unwrap();
    assert_eq!(
        t.subscription_tier_info_list[0].subscription_month_price_list[0].price,
        4900
    );
}

#[test]
fn payment_url_rejects_embedded_credentials_and_other_ports() {
    assert!(checked_payment_url("https://pay.naver.com:443/x").is_ok());
    assert!(checked_payment_url("https://pay.naver.com:8443/x").is_err());
    assert!(checked_payment_url("https://user@pay.naver.com/x").is_err());
    assert!(checked_payment_url("https://user:pw@pay.naver.com/x").is_err());
}

fn video() -> VideoDonation {
    VideoDonation {
        channel_id: "abc".into(),
        live_id: 7,
        amount: 3000,
        video_url: " https://youtu.be/xyz123 ".into(),
        start_second: 10,
        end_second: 40,
        description: " 노래 ".into(),
        anonymous: false,
        replace_prohibited_word: false,
    }
}

#[test]
fn video_body_matches_web_shape() {
    let b = video().body();
    assert_eq!(b["donationType"], "VIDEO");
    assert_eq!(b["payType"], "CURRENCY");
    assert_eq!(b["payAmount"], 3000);
    assert_eq!(b["donationVideoUrl"], "https://youtu.be/xyz123");
    assert_eq!(b["startSecond"], 10);
    assert_eq!(b["endSecond"], 40);
    assert_eq!(b["videoDescription"], "노래");
    assert!(b.get("donationText").is_none());
    let extras: Value = serde_json::from_str(b["extras"].as_str().unwrap()).unwrap();
    assert_eq!(extras["streamingChannelId"], "abc");
}

#[test]
fn video_validation() {
    assert!(video().validate(300, 60).is_ok());
    let mut short = video();
    short.end_second = 12;
    assert!(short.validate(300, 60).is_err());
    let mut long = video();
    long.end_second = 200;
    assert_eq!(
        long.validate(300, 60).unwrap_err(),
        "이 채널은 60초까지 받습니다"
    );
    assert!(video().validate(30, 0).is_err()); // 영상 길이를 넘는 구간
    let mut bad = video();
    bad.video_url = "https://example.com/watch?v=1".into();
    assert!(bad.validate(300, 60).is_err());
    let mut no_live = video();
    no_live.live_id = 0;
    assert!(no_live.validate(300, 60).is_err());
}

#[test]
fn video_price_follows_web_rule() {
    let s = VideoDonationSetting {
        donation_active: true,
        pay_amount_per_second: Some(100),
        min_currency_pay_amount: 2000,
        ..Default::default()
    };
    assert_eq!(s.price(30), Some(3000));
    assert_eq!(s.price(5), Some(2000)); // 최소액 아래면 최소액
    assert_eq!(VideoDonationSetting::default().price(30), None);
    // 필드가 빠져도 읽힌다.
    let s: VideoDonationSetting = serde_json::from_str(r#"{"donationActive":false}"#).unwrap();
    assert!(!s.donation_active);
    assert_eq!(s.min_amount(), DEFAULT_MIN_DONATION);
}

#[test]
fn donation_video_urls() {
    assert!(is_donation_video_url(
        "https://www.youtube.com/watch?v=abc&t=42"
    ));
    assert!(is_donation_video_url("https://youtube.com/shorts/abc"));
    assert!(is_donation_video_url("https://youtu.be/abc"));
    assert!(is_donation_video_url("https://chzzk.naver.com/clips/AbC1"));
    assert!(!is_donation_video_url("https://youtube.com/watch"));
    assert!(!is_donation_video_url("https://youtube.com/shorts/"));
    assert!(!is_donation_video_url(
        "https://youtube.com.evil.io/watch?v=a"
    ));
    assert!(!is_donation_video_url("javascript:alert(1)"));
    assert!(!is_donation_video_url("https://chzzk.naver.com/live/abc"));
}

#[test]
fn video_info_tolerates_missing_fields() {
    let v: DonationVideoInfo =
        serde_json::from_str(r#"{"videoType":"YOUTUBE","duration":252,"videoTitle":"노래"}"#)
            .unwrap();
    assert_eq!(v.duration, 252);
    assert_eq!(v.title.as_deref(), Some("노래"));
    let v: DonationVideoInfo = serde_json::from_str("{}").unwrap();
    assert_eq!(v.duration, 0);
    assert!(v.title.is_none());
}

fn mission_setting() -> MissionDonationSetting {
    MissionDonationSetting {
        donation_active: true,
        min_currency_pay_amount: 1000,
        ..Default::default()
    }
}

#[test]
fn mission_body_and_validation() {
    let m = MissionDonation {
        channel_id: "abc".into(),
        live_id: 9,
        amount: 5000,
        text: " 1등 하기 ".into(),
        duration_seconds: 600,
        anonymous: true,
        replace_prohibited_word: false,
    };
    let b = m.body();
    assert_eq!(b["donationType"], "MISSION");
    assert_eq!(b["payAmount"], 5000);
    assert_eq!(b["missionDurationTime"], 600);
    assert_eq!(b["donationText"], "1등 하기");
    assert_eq!(b["isAnonymous"], true);
    assert!(m.validate(&mission_setting()).is_ok());
    let mut cheap = m.clone();
    cheap.amount = 500;
    assert_eq!(
        cheap.validate(&mission_setting()).unwrap_err(),
        "상금은 1,000치즈부터입니다"
    );
    let mut blank = m.clone();
    blank.text = "  ".into();
    assert!(blank.validate(&mission_setting()).is_err());
    let mut quick = m;
    quick.duration_seconds = 10;
    assert!(quick.validate(&mission_setting()).is_err());
}

#[test]
fn mission_join_body_and_validation() {
    let j = MissionParticipation {
        channel_id: "abc".into(),
        live_id: 9,
        mission_donation_id: "m-1".into(),
        amount: 1000,
        anonymous: false,
    };
    let b = j.body();
    assert_eq!(b["donationType"], "MISSION_PARTICIPATION");
    assert_eq!(b["relatedMissionDonationId"], "m-1");
    assert_eq!(b["payAmount"], 1000);
    assert!(j.validate(&mission_setting()).is_ok());
    let mut none = j;
    none.mission_donation_id = String::new();
    assert!(none.validate(&mission_setting()).is_err());
}

#[test]
fn mission_models_accept_both_field_names() {
    let p: MissionPage = serde_json::from_str(
        r#"{"data":[{"missionDonationId":"a","missionText":"노래","totalAmount":3000,"status":"APPROVED","missionDurationTime":300},
                    {"missionDonationId":"b","totalPayAmount":7000,"durationTime":60,"missionType":"GROUP"}]}"#,
    )
    .unwrap();
    assert_eq!(p.data[0].total_amount, 3000);
    assert_eq!(p.data[1].total_amount, 7000);
    assert_eq!(p.data[1].mission_duration_time, 60);
    assert_eq!(p.data[1].mission_donation_type.as_deref(), Some("GROUP"));
    let s: MissionDonationSetting = serde_json::from_str("{}").unwrap();
    assert_eq!(s.min_amount(), 1000);
    assert_eq!(s.max_amount(), MAX_DONATION);
}

#[test]
fn new_rejection_codes_have_messages() {
    for code in [
        CODE_MISSION_WAIT,
        CODE_MISSION_FULL,
        CODE_MISSION_ENDED,
        CODE_VIDEO_QUOTA,
        CODE_VIDEO_UNAVAILABLE,
        CODE_VIDEO_ENCODING,
    ] {
        assert!(!rejection_message(code, None).contains(&code.to_string()));
    }
}

#[test]
fn groups_thousands() {
    assert_eq!(group(0), "0");
    assert_eq!(group(1000), "1,000");
    assert_eq!(group(3_000_000), "3,000,000");
}
