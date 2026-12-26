//! 치즈 후원·구독·치즈 충전 명령 — `cview_networking::commerce` 를 화면에 잇는다.
//!
//! - 후원은 앱에서 바로 보낸다(치즈 잔액에서 빠진다). 서버 거절(치즈 부족·금칙어·제재)은 오류가 아니라
//!   `DonateOutcome { sent: false, code, message }` 로 돌려 화면이 금칙어 바꿔 보내기 등을 고를 수 있게 한다.
//! - 구독·충전은 실제 결제라 치지직이 주는 네이버페이 주소를 결제 창으로 연다(`crate::payment`).
//!   결제 정보는 앱이 만지지 않는다.
//! - 영상·미션 후원도 치즈만 나가는 후원이라 채팅 후원과 같은 길로 보낸다. 금액은 화면 값을 믿지 않고 채널 설정으로
//!   다시 계산해 화면이 보인 금액(`expected_amount`)과 다르면 보내지 않는다 — 보인 것보다 많이 나가는 일이 없게.

use cview_core::models::live::LiveStatus;
use cview_networking::ChzzkApiClient;
use cview_networking::commerce::{
    ChatDonation, ChatDonationSetting, CommerceError, DonationVideoInfo, MAX_DONATION,
    MAX_DONATION_TEXT, MAX_MISSION_SECONDS, MAX_VIDEO_TEXT, MIN_MISSION_SECONDS, MIN_VIDEO_SECONDS,
    MissionDonation, MissionItem, MissionParticipation, SubscriptionStatus, SubscriptionTiers,
    VideoDonation, is_donation_video_url,
};
use serde::Serialize;
use tauri::{AppHandle, State};

use super::{CmdResult, CommandError};
use crate::payment::{PaymentKind, begin_payment, open_payment_window};
use crate::state::AppServices;

/// 웹 충전 화면의 최소·최대 충전량(`Mk`·`Nk` 근처 값 — 서버가 다시 검사한다).
const MIN_CHARGE: i64 = 1_000;
const MAX_CHARGE: i64 = 1_000_000;

impl From<CommerceError> for CommandError {
    fn from(e: CommerceError) -> Self {
        Self(e.to_string())
    }
}

fn require_login(services: &AppServices) -> CmdResult<()> {
    if crate::is_public_edition() {
        return Err(CommandError(
            "외부 배포판에서는 후원·구독 기능을 지원하지 않습니다".into(),
        ));
    }
    if services.auth.is_authenticated() {
        Ok(())
    } else {
        Err(CommandError(
            "치즈 후원·구독은 네이버 로그인이 필요합니다".into(),
        ))
    }
}

/// 후원 창에 필요한 것 한 번에.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DonationPanel {
    pub balance: Option<i64>,
    /// 유료 약관 동의 — 모르면 null.
    pub terms_agreed: Option<bool>,
    pub donation_active: bool,
    pub min_amount: i64,
    pub max_amount: i64,
    pub max_text: usize,
    pub is_live: bool,
}

#[tauri::command]
pub async fn donation_panel(
    services: State<'_, AppServices>,
    channel_id: String,
) -> CmdResult<DonationPanel> {
    require_login(&services)?;
    let api = &services.api;
    let (balance, terms, setting, live) = tokio::join!(
        api.cheese_balance(),
        api.paid_terms_agreement(),
        api.chat_donation_setting(&channel_id),
        api.live_detail(&channel_id, true),
    );
    // 로그인이 풀렸으면 그걸 먼저 알린다.
    if let Err(e @ CommerceError::Api(cview_core::error::ApiError::Unauthorized)) = &balance {
        return Err(e.clone().into());
    }
    let setting = donation_setting(setting)?;
    Ok(DonationPanel {
        balance: balance.ok().map(|b| b.coin_balance),
        terms_agreed: terms.ok().map(|t| t.agree),
        donation_active: setting.donation_active,
        min_amount: setting.min_amount(),
        max_amount: MAX_DONATION,
        max_text: MAX_DONATION_TEXT,
        is_live: live.is_ok_and(|l| l.status == LiveStatus::Open && l.live_id > 0),
    })
}

/// 후원 결과.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DonateOutcome {
    pub sent: bool,
    /// 서버 거절 코드(9012 금칙어 등).
    pub code: Option<i64>,
    pub message: Option<String>,
    /// 보낸 뒤 남은 치즈(읽지 못하면 null).
    pub balance: Option<i64>,
}

/// 직접 후원(채팅·영상·미션 제안·미션 참여)은 한 번에 하나 — 단추를 두 번 누르거나 여러 창에서 함께 보내 치즈가 두 번 나가지 않게.
static DONATING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 후원을 보낼 자리. 들고 있는 동안(확인부터 결과까지) 다른 후원을 시작하지 못한다 — 기다렸다 보내지 않고 바로 거절한다.
fn reserve_donation() -> CmdResult<tokio::sync::MutexGuard<'static, ()>> {
    DONATING
        .try_lock()
        .map_err(|_| CommandError("다른 후원을 보내는 중입니다 — 끝난 뒤 다시 해 주세요".into()))
}

/// 채팅 후원 설정 — 서버가 거절하면(후원을 열지 않은 채널) 꺼진 것으로 보고, 받지 못했으면(시간 초과·서버 오류) 오류를 그대로 돌려준다.
/// 예전엔 둘 다 '꺼짐'이라, 조회가 한 번 실패하면 "지금 채팅 후원을 받지 않습니다"라고 사실처럼 알리고 다시 묻지도 않았다. 순수 함수.
fn donation_setting(
    result: Result<ChatDonationSetting, CommerceError>,
) -> Result<ChatDonationSetting, CommerceError> {
    match result {
        Err(CommerceError::Rejected { status, .. }) if status < 500 => {
            Ok(ChatDonationSetting::default())
        }
        other => other,
    }
}

#[tauri::command]
pub async fn donate_cheese(
    services: State<'_, AppServices>,
    channel_id: String,
    amount: i64,
    text: String,
    anonymous: bool,
    replace_prohibited_word: Option<bool>,
) -> CmdResult<DonateOutcome> {
    require_login(&services)?;
    let _sending = reserve_donation()?;
    let api = &services.api;
    // 확인부터 보내기까지 같은 로그인으로만 — 사이에 계정이 바뀌면 보내지 않는다.
    let account = api.commerce_account().await;
    // 방송 번호는 화면 값을 믿지 않고 지금 다시 받는다(방송이 바뀌었으면 새 방송으로).
    let (live, setting) = tokio::join!(
        api.live_detail(&channel_id, true),
        api.chat_donation_setting(&channel_id),
    );
    let live = live?;
    if live.status != LiveStatus::Open {
        return Err(CommandError("방송이 끝나 후원할 수 없습니다".into()));
    }
    let setting = donation_setting(setting)?;
    if !setting.donation_active {
        return Err(CommandError(
            "이 채널은 지금 채팅 후원을 받지 않습니다".into(),
        ));
    }
    let donation = ChatDonation {
        channel_id: channel_id.clone(),
        live_id: live.live_id,
        amount,
        text,
        anonymous,
        replace_prohibited_word: replace_prohibited_word.unwrap_or(false),
    };
    donation
        .validate(setting.min_amount())
        .map_err(CommandError)?;
    let sent = api.donate_chat(account, &donation).await;
    if sent.is_ok() {
        tracing::info!(channel = %channel_id, amount, "치즈 후원 보냄");
    }
    outcome(api, sent).await
}

/// 보낸 결과 → 화면 결과. 서버 거절은 오류가 아니라 `sent: false`(금칙어 고치기 등), 보냈으면 남은 치즈를 다시 읽는다.
async fn outcome(
    api: &ChzzkApiClient,
    sent: Result<(), CommerceError>,
) -> CmdResult<DonateOutcome> {
    match sent {
        Ok(()) => {
            let balance = api.cheese_balance().await.ok().map(|b| b.coin_balance);
            Ok(DonateOutcome {
                sent: true,
                code: None,
                message: None,
                balance,
            })
        }
        Err(e) => rejected(e),
    }
}

/// 거절이면 `sent: false` 결과, 그 밖(네트워크·로그인)은 오류. 순수 함수.
fn rejected(e: CommerceError) -> CmdResult<DonateOutcome> {
    match e {
        CommerceError::Rejected { .. } => Ok(DonateOutcome {
            sent: false,
            code: e.code(),
            message: Some(e.to_string()),
            balance: None,
        }),
        e => Err(e.into()),
    }
}

/// 지금 방송 번호 — 방송 중이 아니면 오류(화면 값을 믿지 않고 지금 다시 받는다).
async fn open_live_id(api: &ChzzkApiClient, channel_id: &str) -> CmdResult<i64> {
    let live = api.live_detail(channel_id, true).await?;
    if live.status != LiveStatus::Open || live.live_id <= 0 {
        return Err(CommandError("방송이 끝나 후원할 수 없습니다".into()));
    }
    Ok(live.live_id)
}

// MARK: - 영상 후원

/// 영상 후원 창에 필요한 것.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoDonationPanel {
    pub balance: Option<i64>,
    pub terms_agreed: Option<bool>,
    pub is_live: bool,
    pub active: bool,
    /// 구독자 전용으로 받는가(웹 설정 그대로 — 판정은 서버가 한다).
    pub subscriber_only: bool,
    /// 초당 치즈 — 없으면 앱에서 가격을 계산할 수 없어 치지직 웹으로 보낸다.
    pub price_per_second: Option<i64>,
    pub min_amount: i64,
    pub max_amount: i64,
    pub min_seconds: i64,
    /// 한 번에 틀 수 있는 최대 길이(초, 0 이면 모름).
    pub max_seconds: i64,
    pub max_text: usize,
}

#[tauri::command]
pub async fn video_donation_panel(
    services: State<'_, AppServices>,
    channel_id: String,
) -> CmdResult<VideoDonationPanel> {
    require_login(&services)?;
    let api = &services.api;
    let (balance, terms, setting, live) = tokio::join!(
        api.cheese_balance(),
        api.paid_terms_agreement(),
        api.video_donation_setting(&channel_id),
        api.live_detail(&channel_id, true),
    );
    if let Err(e @ CommerceError::Api(cview_core::error::ApiError::Unauthorized)) = &balance {
        return Err(e.clone().into());
    }
    let setting = setting?;
    Ok(VideoDonationPanel {
        balance: balance.ok().map(|b| b.coin_balance),
        terms_agreed: terms.ok().map(|t| t.agree),
        is_live: live.is_ok_and(|l| l.status == LiveStatus::Open && l.live_id > 0),
        active: setting.donation_active,
        subscriber_only: setting.is_allow_for_subscriber,
        price_per_second: setting.pay_amount_per_second.filter(|p| *p > 0),
        min_amount: setting.min_amount(),
        max_amount: MAX_DONATION,
        min_seconds: MIN_VIDEO_SECONDS,
        max_seconds: setting.max_duration_length.max(0),
        max_text: MAX_VIDEO_TEXT,
    })
}

/// 영상 미리보기 — 화면이 썸네일·제목·길이를 먼저 보인다.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoPreview {
    pub source: &'static str,
    pub duration: i64,
    pub title: Option<String>,
    /// https 주소만(아니면 비운다).
    pub thumbnail_url: Option<String>,
    pub channel_name: Option<String>,
    pub adult: bool,
}

/// 서버 영상 정보 → 화면 미리보기. 순수 함수.
fn video_preview(info: DonationVideoInfo) -> VideoPreview {
    let clip = info
        .video_type
        .as_deref()
        .is_some_and(|t| t.to_ascii_uppercase().contains("CLIP"));
    VideoPreview {
        source: if clip { "chzzk" } else { "youtube" },
        duration: info.duration.max(0),
        title: info.title.filter(|t| !t.trim().is_empty()),
        thumbnail_url: info
            .thumbnail_image_url
            .filter(|u| u.trim_start().starts_with("https://")),
        channel_name: info.channel_name.filter(|t| !t.trim().is_empty()),
        adult: info.adult,
    }
}

fn check_video_url(url: &str) -> CmdResult<()> {
    if is_donation_video_url(url) {
        return Ok(());
    }
    Err(CommandError(
        "YouTube(watch·youtu.be·shorts) 또는 치지직 클립 주소만 보낼 수 있습니다".into(),
    ))
}

/// 재생 구간의 길이(초) — 화면 값이라 서버에 묻기 전에 본다. 시작이 음수이거나 길이를 셀 수 없으면(넘침·끝이 앞섬) 오류. 순수 함수.
fn video_seconds(start_second: i64, end_second: i64) -> CmdResult<i64> {
    (start_second >= 0)
        .then(|| end_second.checked_sub(start_second))
        .flatten()
        .filter(|seconds| *seconds > 0)
        .ok_or_else(|| CommandError("영상 재생 구간이 올바르지 않습니다".into()))
}

#[tauri::command]
pub async fn video_donation_lookup(
    services: State<'_, AppServices>,
    channel_id: String,
    url: String,
) -> CmdResult<VideoPreview> {
    require_login(&services)?;
    check_video_url(&url)?;
    let info = services.api.donation_video_info(&channel_id, &url).await?;
    Ok(video_preview(info))
}

/// 영상 후원을 보낸다. `expected_amount` 는 화면이 보인 금액 — 지금 설정으로 다시 계산한 값과 다르면 보내지 않는다.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn donate_video(
    services: State<'_, AppServices>,
    channel_id: String,
    url: String,
    start_second: i64,
    end_second: i64,
    description: String,
    anonymous: bool,
    expected_amount: i64,
    replace_prohibited_word: Option<bool>,
) -> CmdResult<DonateOutcome> {
    require_login(&services)?;
    check_video_url(&url)?;
    let seconds = video_seconds(start_second, end_second)?;
    let _sending = reserve_donation()?;
    let api = &services.api;
    let account = api.commerce_account().await;
    let (live_id, setting, info) = tokio::join!(
        open_live_id(api, &channel_id),
        api.video_donation_setting(&channel_id),
        api.donation_video_info(&channel_id, &url),
    );
    let live_id = live_id?;
    let setting = setting?;
    if !setting.donation_active {
        return Err(CommandError(
            "이 채널은 지금 영상 후원을 받지 않습니다".into(),
        ));
    }
    let info = info?;
    let Some(amount) = setting.price(seconds) else {
        return Err(CommandError(
            "영상 후원 가격을 받지 못했습니다 — 치지직에서 보내 주세요".into(),
        ));
    };
    if amount != expected_amount {
        return Err(CommandError(format!(
            "영상 후원 가격이 바뀌었습니다({}치즈) — 다시 확인해 주세요",
            amount
        )));
    }
    let donation = VideoDonation {
        channel_id: channel_id.clone(),
        live_id,
        amount,
        video_url: url,
        start_second,
        end_second,
        description,
        anonymous,
        replace_prohibited_word: replace_prohibited_word.unwrap_or(false),
    };
    donation
        .validate(info.duration, setting.max_duration_length)
        .map_err(CommandError)?;
    let sent = api.donate_video(account, &donation).await;
    if sent.is_ok() {
        tracing::info!(channel = %channel_id, amount, "영상 후원 보냄");
    }
    outcome(api, sent).await
}

// MARK: - 미션 후원

/// 화면용 미션 한 건.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionView {
    pub id: String,
    pub text: String,
    /// `APPROVED`(진행 중)·`PENDING`(수락 대기).
    pub status: String,
    pub total_amount: i64,
    pub participation_count: i64,
    pub duration_seconds: i64,
    pub end_time: Option<String>,
    /// 제안한 사람(익명이면 '익명').
    pub by: String,
    /// 상금을 더할 수 있는가(진행 중인 미션만).
    pub joinable: bool,
}

/// 서버 미션 → 화면 미션. 진행 중·대기만 남긴다. 순수 함수.
fn mission_views(items: Vec<MissionItem>) -> Vec<MissionView> {
    items
        .into_iter()
        .filter(|m| !m.mission_donation_id.trim().is_empty())
        .filter_map(|m| {
            let status = m.status.clone().unwrap_or_default().to_ascii_uppercase();
            if status != "APPROVED" && status != "PENDING" {
                return None;
            }
            let by = if m.anonymous {
                "익명".to_string()
            } else {
                m.user
                    .and_then(|u| u.nickname)
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or_else(|| "익명".into())
            };
            Some(MissionView {
                joinable: status == "APPROVED",
                id: m.mission_donation_id,
                text: m.mission_text.unwrap_or_default(),
                status,
                total_amount: m.total_amount.max(m.amount).max(0),
                participation_count: m.participation_count.max(0),
                duration_seconds: m.mission_duration_time.max(0),
                end_time: m.mission_end_time,
                by,
            })
        })
        .collect()
}

/// 미션 후원 창에 필요한 것.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionPanel {
    pub balance: Option<i64>,
    pub terms_agreed: Option<bool>,
    pub is_live: bool,
    pub active: bool,
    pub min_amount: i64,
    pub max_amount: i64,
    pub max_text: usize,
    pub min_seconds: i64,
    pub max_seconds: i64,
    /// 실패해도 스트리머에게 가는 응원 비율(%).
    pub fail_cheering_rate: i64,
    pub missions: Vec<MissionView>,
}

#[tauri::command]
pub async fn mission_panel(
    services: State<'_, AppServices>,
    channel_id: String,
) -> CmdResult<MissionPanel> {
    require_login(&services)?;
    let api = &services.api;
    let (balance, terms, setting, live, missions) = tokio::join!(
        api.cheese_balance(),
        api.paid_terms_agreement(),
        api.mission_donation_setting(&channel_id),
        api.live_detail(&channel_id, true),
        api.active_missions(&channel_id),
    );
    if let Err(e @ CommerceError::Api(cview_core::error::ApiError::Unauthorized)) = &balance {
        return Err(e.clone().into());
    }
    let setting = setting?;
    Ok(MissionPanel {
        balance: balance.ok().map(|b| b.coin_balance),
        terms_agreed: terms.ok().map(|t| t.agree),
        is_live: live.is_ok_and(|l| l.status == LiveStatus::Open && l.live_id > 0),
        active: setting.donation_active,
        min_amount: setting.min_amount(),
        max_amount: setting.max_amount(),
        max_text: MAX_DONATION_TEXT,
        min_seconds: MIN_MISSION_SECONDS,
        max_seconds: MAX_MISSION_SECONDS,
        fail_cheering_rate: setting.fail_cheering_rate.clamp(0, 100),
        missions: mission_views(missions.map(|p| p.data).unwrap_or_default()),
    })
}

/// 새 미션을 제안한다(상금은 수락 전까지 보류).
#[tauri::command]
pub async fn donate_mission(
    services: State<'_, AppServices>,
    channel_id: String,
    amount: i64,
    text: String,
    duration_seconds: i64,
    anonymous: bool,
    replace_prohibited_word: Option<bool>,
) -> CmdResult<DonateOutcome> {
    require_login(&services)?;
    let _sending = reserve_donation()?;
    let api = &services.api;
    let account = api.commerce_account().await;
    let (live_id, setting) = tokio::join!(
        open_live_id(api, &channel_id),
        api.mission_donation_setting(&channel_id),
    );
    let live_id = live_id?;
    let setting = setting?;
    if !setting.donation_active {
        return Err(CommandError(
            "이 채널은 지금 미션 후원을 받지 않습니다".into(),
        ));
    }
    let mission = MissionDonation {
        channel_id: channel_id.clone(),
        live_id,
        amount,
        text,
        duration_seconds,
        anonymous,
        replace_prohibited_word: replace_prohibited_word.unwrap_or(false),
    };
    mission.validate(&setting).map_err(CommandError)?;
    let sent = api.donate_mission(account, &mission).await;
    if sent.is_ok() {
        tracing::info!(channel = %channel_id, amount, "미션 후원 제안");
    }
    outcome(api, sent).await
}

/// 진행 중 미션에 상금을 더한다.
#[tauri::command]
pub async fn join_mission(
    services: State<'_, AppServices>,
    channel_id: String,
    mission_id: String,
    amount: i64,
    anonymous: bool,
) -> CmdResult<DonateOutcome> {
    require_login(&services)?;
    let _sending = reserve_donation()?;
    let api = &services.api;
    let account = api.commerce_account().await;
    let (live_id, setting) = tokio::join!(
        open_live_id(api, &channel_id),
        api.mission_donation_setting(&channel_id),
    );
    let live_id = live_id?;
    let setting = setting?;
    let join = MissionParticipation {
        channel_id: channel_id.clone(),
        live_id,
        mission_donation_id: mission_id,
        amount,
        anonymous,
    };
    join.validate(&setting).map_err(CommandError)?;
    let sent = api.join_mission(account, &join).await;
    if sent.is_ok() {
        tracing::info!(channel = %channel_id, amount, "미션 참여");
    }
    outcome(api, sent).await
}

#[tauri::command]
pub async fn gift_panel(
    services: State<'_, AppServices>,
    channel_id: String,
) -> CmdResult<SubscriptionTiers> {
    require_login(&services)?;
    let api = &services.api;
    let (products, terms) =
        tokio::join!(api.gift_products(&channel_id), api.paid_terms_agreement());
    if !terms?.agree {
        return Err(CommandError(
            "치지직에서 유료 이용 약관을 확인한 뒤 다시 시도해 주세요.".into(),
        ));
    }
    Ok(products?.tier_info_list)
}

#[tauri::command]
pub async fn gift_candidates(
    services: State<'_, AppServices>,
    channel_id: String,
    nickname: String,
) -> CmdResult<Vec<cview_networking::commerce::GiftRecipient>> {
    require_login(&services)?;
    let name = nickname.trim();
    if name.is_empty() || name.chars().count() > 40 {
        return Err(CommandError("닉네임을 확인해 주세요.".into()));
    }
    Ok(services.api.gift_candidates(&channel_id, name).await?)
}

#[tauri::command]
pub async fn gift_begin(
    app: AppHandle,
    services: State<'_, AppServices>,
    order: cview_networking::commerce::GiftOrder,
) -> CmdResult<()> {
    let _start = begin_payment(&app).map_err(CommandError)?;
    // 가격 확인부터 결제 시작까지 같은 로그인으로만 — 사이에 계정이 바뀌면 보내지 않는다.
    let account = services.api.commerce_account().await;
    let channel = &order.channel_id;
    let tiers = gift_panel(services.clone(), channel.clone()).await?;
    if !order.matches_quote(&tiers) {
        return Err(CommandError(
            "선물 대상이나 금액이 달라졌습니다. 다시 확인해 주세요.".into(),
        ));
    }
    let api = &services.api;
    let live = api.live_detail(channel, true).await.ok();
    let live_id = live
        .filter(|l| l.status == LiveStatus::Open && l.live_id > 0)
        .map(|l| l.live_id);
    let url = api.gift_payment_url(account, &order, live_id).await?;
    open_payment_window(&app, url, PaymentKind::Gift, Some(order.channel_id)).map_err(CommandError)
}

/// 구독 창에 필요한 것.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionPanel {
    pub status: SubscriptionStatus,
    pub tiers: SubscriptionTiers,
    pub terms_agreed: Option<bool>,
}

#[tauri::command]
pub async fn subscription_panel(
    services: State<'_, AppServices>,
    channel_id: String,
) -> CmdResult<SubscriptionPanel> {
    require_login(&services)?;
    let api = &services.api;
    let (status, tiers, terms) = tokio::join!(
        api.subscription_status(&channel_id),
        api.subscription_tiers(&channel_id),
        api.paid_terms_agreement(),
    );
    Ok(SubscriptionPanel {
        status: status?,
        tiers: tiers.unwrap_or_default(),
        terms_agreed: terms.ok().map(|t| t.agree),
    })
}

/// 구독 결제 창을 연다.
#[tauri::command]
pub async fn subscription_begin(
    app: AppHandle,
    services: State<'_, AppServices>,
    channel_id: String,
    tier: i64,
    month: i64,
) -> CmdResult<()> {
    require_login(&services)?;
    if !(1..=2).contains(&tier) || !(1..=12).contains(&month) {
        return Err(CommandError("구독 티어나 기간이 올바르지 않습니다".into()));
    }
    let _start = begin_payment(&app).map_err(CommandError)?;
    let url = services
        .api
        .subscription_payment_url(&channel_id, tier, month)
        .await?;
    open_payment_window(&app, url, PaymentKind::Subscription, Some(channel_id))
        .map_err(CommandError)
}

/// 치즈 충전 결제 창을 연다.
#[tauri::command]
pub async fn cheese_charge_begin(
    app: AppHandle,
    services: State<'_, AppServices>,
    quantity: i64,
) -> CmdResult<()> {
    require_login(&services)?;
    if !(MIN_CHARGE..=MAX_CHARGE).contains(&quantity) {
        return Err(CommandError(format!(
            "충전은 {MIN_CHARGE}~{MAX_CHARGE}치즈 사이로 해 주세요"
        )));
    }
    let _start = begin_payment(&app).map_err(CommandError)?;
    let url = services.api.cheese_charge_payment_url(quantity).await?;
    open_payment_window(&app, url, PaymentKind::CheeseCharge, None).map_err(CommandError)
}

/// 치즈 잔액만.
#[tauri::command]
pub async fn cheese_balance(services: State<'_, AppServices>) -> CmdResult<i64> {
    require_login(&services)?;
    Ok(services.api.cheese_balance().await?.coin_balance)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cview_core::error::ApiError;
    use cview_networking::commerce::{CODE_PROHIBITED_WORD, MissionUser};

    /// 앞 후원이 끝나기 전의 두 번째 후원은 기다리지 않고 거절된다.
    #[test]
    fn donations_are_sent_one_at_a_time() {
        let first = reserve_donation().unwrap();
        assert!(reserve_donation().is_err());
        drop(first);
        assert!(reserve_donation().is_ok());
    }

    #[test]
    fn video_range_is_checked_without_overflow() {
        assert_eq!(video_seconds(10, 40).unwrap(), 30);
        for (start, end) in [
            (-1, 10),
            (10, 10),
            (10, 5),
            (0, i64::MIN),
            (i64::MIN, i64::MAX),
            (i64::MAX, i64::MIN),
        ] {
            assert!(video_seconds(start, end).is_err(), "{start}..{end}");
        }
        assert!(check_video_url("https://youtu.be/xyz123").is_ok());
        assert!(check_video_url("https://evil.example/v").is_err());
    }

    /// 후원 설정을 못 받은 것은 '꺼짐'이 아니다 — 서버가 거절한 채널만 꺼진 것으로 본다.
    #[test]
    fn a_failed_donation_setting_lookup_is_not_reported_as_off() {
        let rejected = |status| {
            Err(CommerceError::Rejected {
                status,
                code: 404,
                message: "없음".into(),
            })
        };
        assert!(!donation_setting(rejected(404)).unwrap().donation_active);
        assert!(donation_setting(rejected(503)).is_err());
        assert!(donation_setting(Err(CommerceError::Api(ApiError::InvalidResponse))).is_err());
    }

    #[test]
    fn rejection_is_an_outcome_but_network_failure_is_an_error() {
        let r = rejected(CommerceError::Rejected {
            status: 400,
            code: CODE_PROHIBITED_WORD,
            message: "금칙어".into(),
        })
        .unwrap();
        assert!(!r.sent);
        assert_eq!(r.code, Some(CODE_PROHIBITED_WORD));
        assert_eq!(r.message.as_deref(), Some("금칙어"));
        assert!(rejected(CommerceError::Api(ApiError::Unauthorized)).is_err());
    }

    #[test]
    fn video_preview_keeps_only_safe_fields() {
        let p = video_preview(DonationVideoInfo {
            video_type: Some("CHZZK_CLIP".into()),
            duration: 62,
            title: Some("  ".into()),
            thumbnail_image_url: Some("http://insecure/x.jpg".into()),
            ..Default::default()
        });
        assert_eq!(p.source, "chzzk");
        assert_eq!(p.duration, 62);
        assert!(p.title.is_none());
        assert!(p.thumbnail_url.is_none());
        let p = video_preview(DonationVideoInfo {
            video_type: Some("YOUTUBE".into()),
            thumbnail_image_url: Some("https://i.ytimg.com/x.jpg".into()),
            ..Default::default()
        });
        assert_eq!(p.source, "youtube");
        assert!(p.thumbnail_url.is_some());
    }

    #[test]
    fn mission_views_keep_active_and_hide_anonymous_names() {
        let item = |id: &str, status: &str, anonymous: bool| MissionItem {
            mission_donation_id: id.into(),
            mission_text: Some("노래".into()),
            status: Some(status.into()),
            total_amount: 3000,
            anonymous,
            user: Some(MissionUser {
                nickname: Some("치즈".into()),
            }),
            ..Default::default()
        };
        let v = mission_views(vec![
            item("a", "APPROVED", false),
            item("b", "PENDING", true),
            item("c", "EXPIRED", false),
            item("", "APPROVED", false),
        ]);
        assert_eq!(v.len(), 2);
        assert!(v[0].joinable);
        assert_eq!(v[0].by, "치즈");
        assert!(!v[1].joinable);
        assert_eq!(v[1].by, "익명");
        assert_eq!(v[1].total_amount, 3000);
    }
}
