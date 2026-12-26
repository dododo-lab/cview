//! 인기 클립·다시보기 검색·클립 재생 정보·다시보기 상세.

use std::future::Future;

use cview_core::error::ApiError;
use cview_core::models::clip::ClipDetail;
use cview_core::models::search::{ClipInfo, VodInfo};
use serde::Serialize;
use tauri::State;

use super::PageDto;
use crate::commands::CmdResult;
use crate::state::AppServices;

/// 인기 클립 — 치지직 `/service/v1/home/recommended/clips` 는 `WITHIN_1_DAY` · `WITHIN_7_DAYS` 만 지원한다.
/// `order`: `POPULAR` / `RECOMMEND` (원본 ClipBrowserSupport.apiValue).
#[tauri::command]
pub async fn popular_clips(
    services: State<'_, AppServices>,
    filter: Option<String>,
    order: Option<String>,
    refresh: Option<bool>,
) -> CmdResult<Vec<ClipInfo>> {
    let filter = match filter.as_deref() {
        Some("WITHIN_1_DAY") => "WITHIN_1_DAY",
        _ => "WITHIN_7_DAYS",
    };
    // 새로고침(⌘R·'새로고침'·'다시 시도')은 응답 캐시를 거치지 않는다 — 예전엔 60초 안엔 같은 목록이 오는데 갱신 시각만
    // '방금'으로 바뀌었다(인기 라이브와 같게).
    Ok(services
        .api
        .home_popular_clips_with(
            filter,
            order.as_deref().unwrap_or("POPULAR"),
            refresh.unwrap_or(false),
        )
        .await?)
}

/// 다시보기 검색.
#[tauri::command]
pub async fn search_videos(
    services: State<'_, AppServices>,
    keyword: String,
    offset: Option<i64>,
    size: Option<i64>,
) -> CmdResult<PageDto<VodInfo>> {
    let size = size.unwrap_or(24).clamp(1, 50);
    let offset = offset.unwrap_or(0).max(0);
    // 다른 탭(채널·라이브·클립)과 같은 검색어로 — 예전엔 100자로 자르지 않은 원문을 보냈다.
    let keyword = crate::commands::live::normalize_keyword(&keyword).unwrap_or_default();
    let res = services.api.search_videos(&keyword, offset, size).await?;
    Ok(PageDto::new(res.data, res.total_count, offset, size))
}

/// 클립 재생 정보 — 상세 + 재생 URL(있으면) + 화면이 고를 재생 방식.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipPlayDto {
    pub detail: ClipDetail,
    pub stream_url: Option<String>,
    /// `embed`(치지직 임베드) · `stream`(앱이 `streamUrl` 을 바로 튼다 — 로그인한 19세 클립) · `notice`(안내만).
    pub playback: &'static str,
    /// `notice` 일 때 보일 한국어 안내.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    /// `notice` 단추 — `login`(로그인) · `retry`(다시 시도) · `external`(치지직에서 열기).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice_action: Option<&'static str>,
}

/// 19세 클립을 어떻게 다룰지 — 상세(`adult`·`userAdultStatus`)와 앱 로그인 상태로 가른다. 순수 함수.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AdultClipAccess {
    /// 19세 클립이 아니다 — 지금처럼 임베드.
    NotAdult,
    /// 로그인했다 — 인증 쿠키로 재생 정보를 받아 바로 튼다(`ADULT` 또는 서버가 상태를 주지 않음).
    Fetch,
    /// 앱에 로그인하지 않았다.
    NeedsLogin,
    /// 로그인했지만 성인 인증(본인 확인)이 안 된 계정이다.
    NeedsAdultAuth,
    /// 앱은 로그인 상태인데 서버는 로그인하지 않은 사용자로 본다 — 인증 쿠키가 만료됐다.
    SessionExpired,
}

pub(crate) fn adult_clip_access(detail: &ClipDetail, logged_in: bool) -> AdultClipAccess {
    if !detail.adult {
        return AdultClipAccess::NotAdult;
    }
    if !logged_in {
        return AdultClipAccess::NeedsLogin;
    }
    match detail.user_adult_status.as_deref() {
        Some("NOT_LOGIN_USER") => AdultClipAccess::SessionExpired,
        Some("NOT_ADULT") | Some("NOT_REAL_NAME_AUTH") => AdultClipAccess::NeedsAdultAuth,
        _ => AdultClipAccess::Fetch,
    }
}

/// 19세 클립 처리 결과.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AdultClipOutcome {
    /// 19세 클립이 아니다.
    Embed,
    /// 이 주소를 바로 튼다.
    Stream(url::Url),
    /// 안내만 — (문구, 단추).
    Notice(&'static str, &'static str),
}

pub(crate) const ADULT_NEEDS_LOGIN: &str =
    "19세 이상 클립입니다. 로그인하면 앱에서 바로 재생합니다.";
pub(crate) const ADULT_NEEDS_VERIFY: &str = "19세 이상 클립입니다. 성인 인증을 마친 계정만 볼 수 있습니다 — 치지직에서 본인 인증을 해 주세요.";
pub(crate) const ADULT_SESSION_EXPIRED: &str =
    "로그인이 만료되어 19세 이상 클립을 재생하지 못했습니다. 다시 로그인해 주세요.";
pub(crate) const ADULT_FETCH_FAILED: &str =
    "19세 이상 클립의 재생 정보를 받지 못했습니다. 잠시 뒤 다시 시도해 주세요.";

/// 인증된 재생 정보 요청의 실패를 안내로 — 401·403·로그인 필요는 인증 만료, 나머지는 일시 오류. 순수 함수.
pub(crate) fn adult_fetch_failure(err: &ApiError) -> AdultClipOutcome {
    match err {
        ApiError::Unauthorized
        | ApiError::HttpError {
            status_code: 401 | 403,
        } => AdultClipOutcome::Notice(ADULT_SESSION_EXPIRED, "login"),
        _ => AdultClipOutcome::Notice(ADULT_FETCH_FAILED, "retry"),
    }
}

/// 19세 클립이면 `fetch`(인증 쿠키를 붙인 inkey → 재생 정보)로 주소를 받는다. 로그인·성인 인증이 안 됐으면 요청하지 않고
/// 안내만 돌려준다.
pub(crate) async fn resolve_adult_clip<F, Fut>(
    access: AdultClipAccess,
    fetch: F,
) -> AdultClipOutcome
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<url::Url, ApiError>>,
{
    match access {
        AdultClipAccess::NotAdult => AdultClipOutcome::Embed,
        AdultClipAccess::NeedsLogin => AdultClipOutcome::Notice(ADULT_NEEDS_LOGIN, "login"),
        AdultClipAccess::NeedsAdultAuth => AdultClipOutcome::Notice(ADULT_NEEDS_VERIFY, "external"),
        AdultClipAccess::SessionExpired => AdultClipOutcome::Notice(ADULT_SESSION_EXPIRED, "login"),
        AdultClipAccess::Fetch => match fetch().await {
            Ok(url) => AdultClipOutcome::Stream(url),
            Err(e) => {
                tracing::warn!("19세 클립 재생 정보 실패: {e}");
                adult_fetch_failure(&e)
            }
        },
    }
}

/// `with_stream` — 재생 주소(inkey POST + 재생 정보 GET)까지 받는다. 40차(network N10): 클립 화면은 치지직 임베드(iframe)로
/// 재생하고 `streamUrl` 을 읽지 않아 기본은 받지 않는다 — 예전엔 쓰지 않는 두 요청을 기다린 뒤에야 임베드를 그렸다.
#[tauri::command]
pub async fn clip_play(
    services: State<'_, AppServices>,
    clip_uid: String,
    with_stream: Option<bool>,
) -> CmdResult<ClipPlayDto> {
    let detail = services.api.clip_detail(&clip_uid).await?;
    // 19세 클립 — 임베드(iframe)는 앱 로그인 쿠키가 없어 늘 '성인 인증' 안내에 막혔다. 로그인했으면 인증 쿠키를 붙인
    // 요청으로 재생 주소를 받아 앱이 바로 튼다.
    let access = adult_clip_access(&detail, services.auth.is_authenticated());
    if access != AdultClipAccess::NotAdult {
        let video_id = detail.video_id.clone().filter(|v| !v.is_empty());
        let outcome = resolve_adult_clip(access, || async {
            match video_id {
                Some(v) => services.api.clip_stream_url(&clip_uid, &v).await,
                None => Err(ApiError::EmptyContent),
            }
        })
        .await;
        match outcome {
            AdultClipOutcome::Stream(url) => {
                return Ok(ClipPlayDto {
                    stream_url: Some(crate::commands::preview::through_proxy(&url).await),
                    detail,
                    playback: "stream",
                    notice: None,
                    notice_action: None,
                });
            }
            AdultClipOutcome::Notice(msg, action) => {
                return Ok(ClipPlayDto {
                    detail,
                    stream_url: None,
                    playback: "notice",
                    notice: Some(msg.to_string()),
                    notice_action: Some(action),
                });
            }
            AdultClipOutcome::Embed => {}
        }
    }
    let stream_url = match detail.video_id.as_deref() {
        Some(video_id) if with_stream.unwrap_or(false) && !video_id.is_empty() => services
            .api
            .clip_stream_url(&clip_uid, video_id)
            .await
            .ok()
            .map(|u| u.to_string()),
        _ => None,
    };
    // 인키 경로가 막히면 상세의 재생 주소(videoPlayUrl → videoUrl)를 쓴다.
    let stream_url = stream_url.or_else(|| {
        detail
            .video_play_url
            .clone()
            .or_else(|| detail.video_url.clone())
            .filter(|u| u.starts_with("http"))
    });
    Ok(ClipPlayDto {
        detail,
        stream_url,
        playback: "embed",
        notice: None,
        notice_action: None,
    })
}

#[tauri::command]
pub async fn vod_detail(
    services: State<'_, AppServices>,
    video_no: i64,
) -> CmdResult<cview_core::models::VodDetail> {
    Ok(services.api.vod_detail(video_no).await?)
}
