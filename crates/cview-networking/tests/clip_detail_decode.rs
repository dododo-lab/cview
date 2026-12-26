//! 2026-12 치지직 클립 상세 응답 회귀 — `optionalProperty.makerChannel` 이 `channelId` 만 주면서(채널 이름 없음)
//! `ClipDetail` 디코딩이 통째로 실패해 `content` 가 nil → 클립 재생 화면이 '표시할 내용이 없습니다'로 막혔다.
//! 곁가지 채널 칸은 모양이 바뀌어도 버리고 나머지(재생에 필요한 videoId·소유 채널)는 살린다.
use cview_core::models::ClipDetail;
use cview_networking::response::ChzzkResponse;

#[test]
fn clip_detail_with_id_only_maker_channel_still_decodes() {
    let body = include_bytes!("fixtures/clip_detail_2026_12.json");
    let r: ChzzkResponse<ClipDetail> = serde_json::from_slice(body).expect("응답 디코딩");
    let d = r.content.expect("content 가 nil 이면 클립 재생이 막힌다");
    assert_eq!(d.clip_uid, "nk6f2ZAqNd");
    assert!(d.video_id.as_deref().is_some_and(|v| !v.is_empty()));
    let p = d.optional_property.as_ref().expect("optionalProperty");
    assert!(
        p.maker_channel.is_none(),
        "채널 이름이 없는 makerChannel 은 버린다"
    );
    let owner = p.owner_channel.as_ref().expect("ownerChannel 은 그대로");
    assert_eq!(owner.channel_id, "018cae1c3731f3d0665def8e63f0f5fc");
}

#[test]
fn clip_detail_with_broken_optional_property_still_decodes() {
    // optionalProperty 자체가 기대와 다른 모양이어도 클립 상세는 살린다.
    let body =
        br#"{"code":200,"message":null,"content":{"clipUID":"x","clipTitle":"t","duration":3,
        "videoId":"V","optionalProperty":{"ownerChannel":"oops","commentCount":"many"}}}"#;
    let r: ChzzkResponse<ClipDetail> = serde_json::from_slice(body).expect("응답 디코딩");
    let d = r.content.expect("content");
    assert_eq!(d.video_id.as_deref(), Some("V"));
}
