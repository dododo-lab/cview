//! `Sources/CViewPlayer/StreamRecordingService+Segments.swift` 포팅 — 녹화의 한 폴.
//!
//! - 순서 보존: 가운데 조각이 실패하면 그 폴의 뒤 조각을 쓰지 않는다 — 다음 폴이 그 조각부터 다시.
//!   같은 조각이 [`MAX_BLOCKED_POLLS`] 폴 연속 실패하면 건너뛴다(빈틈).
//! - 식별 키: 호스트·토큰만 빼고 그 밖의 쿼리·구간은 남긴다([`StreamRecordingService::recording_key`]).
//! - `#EXT-X-DISCONTINUITY` 조각 앞에는 MAP 경로가 같아도 init 을 다시 쓴다. 그 조각을 건너뛰면
//!   MAP 이 있는 다음 조각 앞에서 대신 쓴다.
//! - 미리 받기([D2]): 조각 하나를 받는 동안 다음 조각 하나를 함께 받아 둔다(동시 2개). 앞 조각이 막혀 폴이 멈춘 동안에도
//!   뒤 조각을 폴마다 하나씩 더 받아 두어, 막힌 조각을 건너뛸 때 그사이 목록 창에서 밀려난 조각도 순서대로 쓴다.
//!   예전엔 한 조각이 세 폴 막히는 동안 뒤 조각들이 창에서 밀려나 그만큼 더 잃었다.
//! - 빈틈([D2]): 건너뛴 조각·`EXT-X-GAP`·풀 수 없는 구간·창에서 밀려나 못 본 조각(시퀀스 번호가 건너뜀)을 센다.

use std::borrow::Cow;
use std::time::{Duration, Instant};

use bytes::Bytes;
use percent_encoding::percent_decode_str;
use url::Url;

use super::{RecordingState, StreamRecordingService};
use crate::manifest::HlsByteSpan;
use crate::manifest::byte_span::{BodyPush, BodyWindow, BodyWindowCollector};
use crate::manifest::parser::{InitSegment, Segment};

/// 같은 조각이 이만큼 폴 연속으로 실패하면 건너뛴다.
pub const MAX_BLOCKED_POLLS: u32 = 3;
/// 조각 다운로드 시도 횟수(한 폴 안).
const MAX_DOWNLOAD_ATTEMPTS: u32 = 3;
/// 재시도 대기 상한.
const MAX_RETRY_DELAY: Duration = Duration::from_secs(64);
/// 미리 받아 둘 조각 수 상한.
pub(crate) const PREFETCH_MAX_ENTRIES: usize = 4;
/// 미리 받아 둘 바이트 상한(조각 수 상한과 함께).
pub(crate) const PREFETCH_MAX_BYTES: usize = 64 * 1024 * 1024;
/// 시퀀스 번호가 이보다 크게 건너뛰면 빈틈으로 세지 않는다 — 방송을 다시 켜 번호가 새로 시작한 것으로 본다.
const MAX_COUNTED_HOLE: i64 = 900;
/// 이만큼 안에서 번호가 되돌아가면 CDN 이 준 옛 목록으로 본다(방송을 다시 켠 것이 아니다).
const STALE_LIST_WINDOW: i64 = 16;

/// 한 폴에서 처리할 조각 — 목록의 조각(빌림) 또는 목록 창에서 밀려난 미리 받은 조각(소유).
struct WorkItem<'a> {
    segment: Cow<'a, Segment>,
    span: HlsByteSpan,
    key: String,
}

impl WorkItem<'_> {
    /// 받을 필요가 있는 조각인가(빈틈·풀 수 없는 구간이 아니다).
    fn fetchable(&self) -> bool {
        let init_invalid = self
            .segment
            .init_segment
            .as_ref()
            .is_some_and(|i| HlsByteSpan::of_init(i) == HlsByteSpan::Invalid);
        self.span != HlsByteSpan::Invalid && !init_invalid && !self.segment.is_gap
    }
}

/// 재발급마다 바뀌지만 같은 파일을 가리키는 토큰·서명 쿼리 이름(소문자).
pub const VOLATILE_QUERY_NAMES: &[&str] = &[
    "hdnts",
    "hdnea",
    "hdntl",
    "__token__",
    "__bgda__",
    "token",
    "hmac",
    "signature",
    "sig",
    "expires",
    "policy",
    "key-pair-id",
];

/// 퍼센트 인코딩을 푼다 — 풀 것이 없으면 원문을 빌린다(예전엔 마디마다 `into_owned` 로 사본을 만들었다).
fn decode(s: &str) -> Cow<'_, str> {
    percent_decode_str(s).decode_utf8_lossy()
}

/// `s.to_lowercase().starts_with(prefix)` 와 같은 답 — `prefix` 는 ASCII 소문자. ASCII 글은 소문자 사본을 만들지 않고
/// 바이트로 견주고, 그 밖의 글(유니코드 소문자 규칙이 다를 수 있다)만 예전처럼 사본을 만든다.
fn lower_starts_with(s: &str, prefix: &str) -> bool {
    if s.is_ascii() {
        s.len() >= prefix.len()
            && s.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
    } else {
        s.to_lowercase().starts_with(prefix)
    }
}

/// `s.to_lowercase() == name` 과 같은 답 — `name` 은 ASCII 소문자. 비ASCII 는 예전처럼(켈빈 기호 `K` → `k` 같은 매핑).
fn lower_eq(s: &str, name: &str) -> bool {
    if s.is_ascii() {
        s.eq_ignore_ascii_case(name)
    } else {
        s.to_lowercase() == name
    }
}

/// `TimeshiftRing.fileKey(for:)` — 호스트·쿼리·`hdntl=` 경로 토큰을 뺀 경로 키.
///
/// [35차] 녹화 폴(1~2초)마다 재생목록의 조각 수만큼 부른다. 예전엔 경로 마디마다 풀어 쓴 사본·소문자 사본·`Vec`·`join` 을
/// 만들었다 — 결과 하나에 한 번만 할당한다. 결과 글은 예전과 같다(`file_key_matches_reference` 검사).
pub fn file_key(url: &Url) -> String {
    let path = url.path();
    let mut out = String::with_capacity(path.len());
    for c in path.split('/').filter(|c| !c.is_empty()) {
        let c = decode(c);
        if lower_starts_with(&c, "hdntl=") {
            continue;
        }
        if !out.is_empty() {
            out.push('/');
        }
        out.push_str(&c);
    }
    out
}

/// `TimeshiftRing.fileKey(for:span:)` — 구간이 있으면 `경로키#offset-length`.
pub fn file_key_with_span(url: &Url, span: &HlsByteSpan) -> String {
    match span {
        HlsByteSpan::Whole => file_key(url),
        HlsByteSpan::Range(r) => {
            format!("{}#{}-{}", file_key(url), r.offset.unwrap_or(0), r.length)
        }
        HlsByteSpan::Invalid => format!("{}#invalid", file_key(url)),
    }
}

impl StreamRecordingService {
    /// 녹화의 조각·init 식별 키 — 경로 키에 **토큰이 아닌 쿼리**를 원래 순서로 더한다.
    pub fn recording_key(url: &Url, span: &HlsByteSpan) -> String {
        let mut key = file_key_with_span(url, span);
        // [35차] 남길 쿼리를 키 뒤에 바로 붙인다 — 예전엔 이름마다 풀어 쓴 사본·소문자 사본과 `Vec`·`join`·`format!` 을 만들었다.
        let mut first = true;
        for item in url.query().unwrap_or("").split('&') {
            if item.is_empty() {
                continue;
            }
            let name = decode(item.split('=').next().unwrap_or(""));
            if VOLATILE_QUERY_NAMES.iter().any(|v| lower_eq(&name, v)) {
                continue;
            }
            key.push(if first { '?' } else { '&' });
            key.push_str(item);
            first = false;
        }
        key
    }

    fn still_recording(&self) -> bool {
        self.st().state == RecordingState::Recording
    }

    /// 목록을 한 번 받아 새 조각을 순서대로 기록한다(폴링 루프의 한 바퀴).
    ///
    /// 받은 목록이 오래 늘지 않으면(낡은 목록을 200 으로 계속 받음) 기억한 미디어 주소를 버리고, 그래도 멈춰 있으면 받기
    /// 실패로 센다 — [`super::State::MAX_FAILED_POLLS`] 를 채우면 녹화를 멈춘다. `#EXT-X-ENDLIST` 목록은 남은 조각을 다
    /// 쓴 뒤 바로 멈춘다(방송 종료).
    ///
    /// 녹화 중에 새 재생 주소를 받았으면 `playlist_url`(시작 주소) 대신 그것을 쓴다([`Self::refresh_playlist_url`]).
    pub async fn poll_once(&self, playlist_url: &Url) {
        let refreshed = self.st().refreshed_url.clone();
        let playlist_url = refreshed.as_ref().unwrap_or(playlist_url);
        let fetched = match self.fetch_parsed_segments(playlist_url).await {
            Ok(f) => f,
            Err(e) if e.unreachable => {
                tracing::warn!("Playlist 폴링 실패(서버에 닿지 않음): {e}");
                self.note_offline_poll(playlist_url).await;
                return;
            }
            Err(e) => {
                tracing::warn!("Playlist 폴링 실패: {e}");
                self.clear_offline();
                if !self.count_failed_poll() {
                    self.refresh_playlist_url(playlist_url).await;
                }
                return;
            }
        };
        self.clear_offline();
        if self.note_playlist_progress(&fetched) {
            tracing::warn!("Playlist 가 늘지 않음 — 받기 실패로 셉니다");
            if self.count_failed_poll() {
                return;
            }
            self.refresh_playlist_url(playlist_url).await;
        } else {
            self.st().failed_polls = 0;
        }
        let segments = &fetched.segments;
        let spans = HlsByteSpan::resolve(segments, |u| Self::recording_key(u, &HlsByteSpan::Whole));
        let items = self.work_items(segments, spans);
        let lost_before = self.st().lost_segments;
        let mut finished = true;
        for (i, item) in items.iter().enumerate() {
            if !self.still_recording() {
                return;
            }
            if self.st().downloaded.contains(&item.key) {
                continue;
            }
            // 이 조각을 처리하는 동안 아직 받지 않은 다음 조각 하나를 함께 받아 둔다(동시 2개).
            let next = items[i + 1..].iter().find(|n| self.wants_prefetch(n));
            let (recorded, ()) = tokio::join!(self.record_item(item), async {
                if let Some(n) = next {
                    self.prefetch(n).await;
                }
            });
            // 순서 보존 — 다음 폴이 여기부터.
            if !recorded {
                finished = false;
                break;
            }
        }
        if fetched.ended && finished {
            tracing::info!("녹화: 재생목록 끝(ENDLIST) — 남은 조각을 다 썼습니다");
            self.finish_at_end_list();
            return;
        }
        self.recover_lost_segments(lost_before, playlist_url).await;
    }

    /// 서버에 닿지 못한 폴 하나 — [`super::MAX_OFFLINE`] 까지는 녹화를 끝내지 않고 기다린다.
    ///
    /// 예전엔 서버가 거절한 것과 똑같이 세어, 공유기를 다시 켜는 30초 동안 녹화가 끝나 버렸다(방송은 계속되는데 나머지를 모두
    /// 잃었다). CDN 한 곳만 닿지 않을 수 있어 재생 주소도 새로 받아 보되, 오래 끊길수록 뜸하게(3·6·12·24…번째 폴) 묻는다.
    async fn note_offline_poll(&self, current: &Url) {
        let (since, polls) = {
            let mut s = self.st();
            s.offline_polls = s.offline_polls.saturating_add(1);
            let since = *s.offline_since.get_or_insert_with(Instant::now);
            (since, s.offline_polls)
        };
        if since.elapsed() >= super::MAX_OFFLINE {
            self.stop_for_offline();
            return;
        }
        let every = super::State::REFRESH_EVERY_FAILED_POLLS;
        if polls.is_multiple_of(every) && (polls / every).is_power_of_two() {
            self.request_new_url(current).await;
        }
    }

    /// 서버가 답했다(거절이라도) — 끊김 시간을 다시 센다.
    fn clear_offline(&self) {
        let mut s = self.st();
        s.offline_since = None;
        s.offline_polls = 0;
    }

    /// 이번 폴에 조각을 받지 못해 건너뛰었으면 마스터부터 다시 찾고 재생 주소를 새로 받는다. 그래도 이어지면 녹화를 끝낸다.
    ///
    /// 재생목록이 늘고 있으면 받기 실패로 세지 않아, 조각 토큰만 만료되면 주소를 새로 받지도 멈추지도 않은 채 빈틈만 늘었다.
    async fn recover_lost_segments(&self, lost_before: u32, current: &Url) {
        let lost = {
            let mut s = self.st();
            let lost = s.lost_segments;
            let every = super::State::REFRESH_EVERY_LOST_SEGMENTS;
            if lost <= lost_before || lost / every == lost_before / every {
                return;
            }
            s.resolved_media = None;
            lost
        };
        if lost >= super::State::MAX_LOST_SEGMENTS {
            self.stop_for_lost_segments();
            return;
        }
        self.request_new_url(current).await;
    }

    /// 이번 폴에 처리할 조각 — 목록 창에서 밀려난 미리 받은 조각(오래된 것부터) 다음에 목록의 조각.
    /// 목록 끝보다 뒤 번호의 미리 받은 조각(방송을 다시 켜 번호가 새로 시작)은 버린다.
    fn work_items<'a>(
        &self,
        segments: &'a [Segment],
        spans: Vec<HlsByteSpan>,
    ) -> Vec<WorkItem<'a>> {
        let mut items = Vec::with_capacity(segments.len());
        if let (Some(first), Some(last)) = (segments.first(), segments.last()) {
            let mut s = self.st();
            let stale: Vec<i64> = s.prefetched.range(last.id + 1..).map(|(k, _)| *k).collect();
            for id in stale {
                if let Some(p) = s.prefetched.remove(&id) {
                    s.prefetched_bytes = s.prefetched_bytes.saturating_sub(p.data.len());
                }
            }
            for p in s.prefetched.range(..first.id).map(|(_, p)| p) {
                items.push(WorkItem {
                    segment: Cow::Owned(p.segment.clone()),
                    span: p.span,
                    key: p.key.clone(),
                });
            }
        }
        items.extend(segments.iter().zip(spans).map(|(segment, span)| WorkItem {
            key: Self::recording_key(&segment.uri, &span),
            segment: Cow::Borrowed(segment),
            span,
        }));
        items
    }

    /// 미리 받을 조각인가 — 받을 수 있고, 아직 처리·미리 받기 전이며, 상한이 남았다.
    fn wants_prefetch(&self, item: &WorkItem<'_>) -> bool {
        if !item.fetchable() {
            return false;
        }
        let s = self.st();
        !s.downloaded.contains(&item.key)
            && !s.prefetched.contains_key(&item.segment.id)
            && s.prefetched.len() < PREFETCH_MAX_ENTRIES
            && s.prefetched_bytes < PREFETCH_MAX_BYTES
    }

    /// 조각 하나를 받아 둔다(쓰지 않는다). 실패하면 아무것도 남기지 않는다 — 차례가 오면 다시 받는다.
    async fn prefetch(&self, item: &WorkItem<'_>) {
        // 한 번만 시도한다 — 실패하면 어차피 차례가 왔을 때 다시 받는다. 예전엔 여기서도 재시도를 다 해, 막힌 조각 하나가 한 폴을
        // 두 배로 붙들어 그동안 목록을 새로 받지 못했다.
        let Some(data) = self
            .download_attempts(&item.segment.uri, item.span, 1)
            .await
        else {
            return;
        };
        let mut s = self.st();
        if s.state != RecordingState::Recording || s.downloaded.contains(&item.key) {
            return;
        }
        s.prefetched_bytes += data.len();
        if let Some(old) = s.prefetched.insert(
            item.segment.id,
            super::Prefetched {
                key: item.key.clone(),
                segment: item.segment.clone().into_owned(),
                span: item.span,
                data,
            },
        ) {
            s.prefetched_bytes = s.prefetched_bytes.saturating_sub(old.data.len());
        }
    }

    /// 미리 받아 둔 그 조각의 본문을 꺼낸다(키가 다르면 버린다).
    fn take_prefetched(&self, id: i64, key: &str) -> Option<Bytes> {
        let mut s = self.st();
        let p = s.prefetched.remove(&id)?;
        s.prefetched_bytes = s.prefetched_bytes.saturating_sub(p.data.len());
        (p.key == key).then_some(p.data)
    }

    /// 미리 받아 둔 그 조각을 버린다(건너뛴 조각).
    fn drop_prefetched(&self, id: i64) {
        let mut s = self.st();
        if let Some(p) = s.prefetched.remove(&id) {
            s.prefetched_bytes = s.prefetched_bytes.saturating_sub(p.data.len());
        }
    }

    /// 처리할 조각 앞에 시퀀스 번호가 건너뛰었으면(목록 창에서 밀려나 못 본 조각) 빈틈으로 센다. 번호가 되돌아갔거나
    /// 터무니없이 건너뛰었으면(방송을 다시 켬) 세지 않는다.
    fn note_sequence_hole(&self, segment: &Segment) {
        let mut s = self.st();
        let Some(last) = s.last_done_id else { return };
        let missing = segment.id - last - 1;
        if missing > 0 && missing <= MAX_COUNTED_HOLE {
            let each = if s.last_target_duration > 0.0 {
                s.last_target_duration
            } else {
                segment.duration
            };
            tracing::warn!("녹화: 조각 {missing}개가 목록에서 밀려나 빠졌습니다 (빈틈)");
            s.note_missing(each * missing as f64);
            // 한 번만 센다 — 이 조각이 막혀 다음 폴에 다시 와도 같은 건너뜀을 또 세지 않게.
            s.last_done_id = Some(segment.id - 1);
        }
    }

    /// 조각 처리가 끝났다(썼거나 건너뜀) — 다음 번호 건너뜀을 셀 기준.
    fn note_done(&self, segment: &Segment, written: bool) {
        let mut s = self.st();
        // CDN 이 잠깐 옛 목록을 주면 조금 낮은 번호를 처리하게 된다 — 기준을 되돌리면 이미 쓴 조각들을 빈틈으로 잘못 센다.
        // 크게 되돌아간 것만 번호가 새로 시작한 것(방송을 다시 켬)으로 본다.
        let stale = s
            .last_done_id
            .is_some_and(|last| segment.id < last && last - segment.id <= STALE_LIST_WINDOW);
        if !stale {
            s.last_done_id = Some(segment.id);
        }
        if written {
            s.in_gap = false;
        } else {
            s.note_missing(segment.duration);
        }
    }

    /// 받기 실패가 [`super::State::REFRESH_EVERY_FAILED_POLLS`] 번 이어질 때마다 재생 주소를 새로 받는다.
    ///
    /// 예전엔 시작 때 주소(토큰)를 끝까지 써서, 몇 시간짜리 녹화는 토큰이 만료되면 재생목록이 거절돼 방송이 계속되는데도
    /// '재생목록을 받을 수 없어 녹화를 멈췄습니다'로 끝났다. 다른 주소를 받으면 기억한 미디어 주소를 버리고 다음 폴부터 그것을 쓴다.
    /// 실패 수는 지우지 않는다 — 새 주소도 계속 실패하면(방송 종료) 원래대로 상한에서 멈춘다. 조각 키는 토큰을 빼고 세므로 겹쳐 쓰지 않는다.
    async fn refresh_playlist_url(&self, current: &Url) {
        {
            let s = self.st();
            if s.failed_polls == 0
                || !s
                    .failed_polls
                    .is_multiple_of(super::State::REFRESH_EVERY_FAILED_POLLS)
            {
                return;
            }
        }
        self.request_new_url(current).await;
    }

    /// 재생 주소를 새로 받아 다음 폴부터 쓴다. 새 주소가 없거나 지금 것과 같으면 그대로 둔다.
    async fn request_new_url(&self, current: &Url) {
        let refresher = self.st().refresher.clone();
        let Some(refresher) = refresher else { return };
        let Some(next) = refresher().await else {
            return;
        };
        let mut s = self.st();
        if s.state != RecordingState::Recording || &next == current {
            return;
        }
        tracing::info!("녹화: 재생 주소를 새로 받았습니다 — 다음 폴부터 새 주소로 받습니다");
        s.refreshed_url = Some(next);
        s.resolved_media = None;
    }

    /// 받기 실패 한 번을 센다 — 상한을 채워 녹화를 멈췄으면 true.
    fn count_failed_poll(&self) -> bool {
        let give_up = {
            let mut s = self.st();
            s.failed_polls += 1;
            s.failed_polls >= super::State::MAX_FAILED_POLLS
        };
        if give_up {
            self.stop_for_lost_playlist();
        }
        give_up
    }

    /// 조각 하나 — 이 폴을 계속해도 되면 true, 멈춰야 하면 false.
    async fn record_item(&self, item: &WorkItem<'_>) -> bool {
        let segment: &Segment = &item.segment;
        let span = item.span;
        let key = item.key.clone();
        self.note_sequence_hole(segment);
        // 풀 수 없는 BYTERANGE(조각·MAP)·빈틈(GAP) 조각 — 다시 받아도 같으니 순서를 막지 않는다. 한 번만 처리.
        // [39차 A-PLAY02] `EXT-X-GAP` 조각은 받지 않는다(다운로드 경로와 같게) — 예전엔 일반 조각처럼 요청해, 없는 조각이
        // 실패하는 동안 그 폴의 뒤 조각까지 최대 세 폴 미뤘다. 불연속 표시가 붙어 있으면 다음 조각 앞에서 init 을 다시 쓴다.
        if !item.fetchable() {
            {
                let mut s = self.st();
                s.downloaded.insert(key);
                if segment.discontinuity {
                    s.pending_init_restart = true;
                }
            }
            self.note_done(segment, false);
            return true;
        }
        if self.write_segment(segment, span, &key).await {
            {
                let mut s = self.st();
                if s.blocked.as_ref().is_some_and(|(k, _)| *k == key) {
                    s.blocked = None;
                }
                s.lost_segments = 0;
                s.downloaded.insert(key);
            }
            self.note_done(segment, true);
            return true;
        }
        {
            let mut s = self.st();
            let failures = match &s.blocked {
                Some((k, n)) if *k == key => n + 1,
                _ => 1,
            };
            if failures < MAX_BLOCKED_POLLS {
                s.blocked = Some((key, failures));
                return false;
            }
            tracing::warn!(
                "세그먼트 {failures}회 폴 연속 실패 — 건너뛰고 다음 조각부터 기록 (빈틈)"
            );
            s.blocked = None;
            s.lost_segments = s.lost_segments.saturating_add(1);
            // 불연속 조각을 init 없이 건너뛰면 인코더 재시작을 잊는다 — 기억해 둔다.
            if segment.discontinuity && s.init_rewritten_before.as_deref() != Some(key.as_str()) {
                s.pending_init_restart = true;
            }
            s.downloaded.insert(key);
        }
        self.drop_prefetched(segment.id);
        self.note_done(segment, false);
        true
    }

    /// init(필요할 때)과 조각을 받아 쓴다. init 을 못 받으면 조각도 미룬다.
    async fn write_segment(&self, segment: &Segment, span: HlsByteSpan, key: &str) -> bool {
        if let Some(init) = &segment.init_segment {
            let init_span = HlsByteSpan::of_init(init);
            let init_key = Self::recording_key(&init.uri, &init_span);
            let needs_init = {
                let s = self.st();
                let restart = (segment.discontinuity
                    && s.init_rewritten_before.as_deref() != Some(key))
                    || s.pending_init_restart;
                s.last_written_init_key.as_deref() != Some(init_key.as_str()) || restart
            };
            if needs_init {
                if !self.write_init(init, init_span, init_key).await {
                    return false;
                }
                let mut s = self.st();
                if segment.discontinuity {
                    s.init_rewritten_before = Some(key.to_string());
                }
                s.pending_init_restart = false;
            }
        }
        let prefetched = self.take_prefetched(segment.id, key);
        let data = match prefetched {
            Some(d) => Some(d),
            None => self.download(&segment.uri, span).await,
        };
        let Some(mut data) = data else {
            return false;
        };
        if let Some(enc) = &segment.encryption_info {
            match self.decrypt_segment(&data, enc).await {
                Ok(plain) => data = plain.into(),
                Err(e) => {
                    tracing::warn!("세그먼트 복호화 실패: {e}");
                    return false;
                }
            }
        }
        match self.write_data(data).await {
            Ok(()) => true,
            Err(e) => {
                tracing::warn!("세그먼트 쓰기 실패: {e}");
                false
            }
        }
    }

    async fn write_init(&self, init: &InitSegment, span: HlsByteSpan, key: String) -> bool {
        let Some(data) = self.download(&init.uri, span).await else {
            return false;
        };
        match self.write_data(data).await {
            Ok(()) => {
                self.st().last_written_init_key = Some(key);
                true
            }
            Err(e) => {
                tracing::warn!("init 세그먼트 쓰기 실패: {e}");
                false
            }
        }
    }

    /// 지수 백오프 재시도. 2xx 이고 구간이 맞는 본문만 돌려준다(4xx 본문은 쓰지 않는다).
    /// 최종 4xx 는 백오프 없이 이 폴에서 포기한다(다음 폴이 재시도).
    ///
    /// 본문은 [`Self::read_window`] 가 청크마다 창 안의 바이트만 한 번 복사해 모은다 — 큰 원본의 작은 구간이 원본 할당을
    /// 붙들지 않고, Range 를 무시한 200 도 구간 끝 뒤를 받지 않는다.
    async fn download(&self, url: &Url, span: HlsByteSpan) -> Option<Bytes> {
        self.download_attempts(url, span, MAX_DOWNLOAD_ATTEMPTS)
            .await
    }

    /// [`Self::download`] 를 최대 `attempts` 번.
    async fn download_attempts(
        &self,
        url: &Url,
        span: HlsByteSpan,
        attempts: u32,
    ) -> Option<Bytes> {
        let mut retry_delay = self.inner.retry_base_delay;
        let mut recovery = crate::net_recovery::subscribe();
        for attempt in 0..attempts {
            if !self.still_recording() {
                return None;
            }
            let mut request = self.inner.client().get(url.clone());
            if let Some(range) = span.range_header() {
                request = request.header(reqwest::header::RANGE, range);
            }
            match request.send().await {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let content_range = resp
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok());
                    // [코드 최적화 P1-1] 머리만 보고 판정한 뒤 본문을 청크로 읽는다 — 예전엔 `resp.bytes()` 로 본문 전체를
                    // 받은 뒤 잘랐다. 오류 상태·어긋난 206 은 본문을 받지 않고, Range 를 무시한 200 은 구간만 모아 그 끝에서
                    // 응답을 놓는다(다운로드 `read_body`·프록시 `next_frame` 과 같다).
                    let window = HlsByteSpan::body_window(status, span.byte_range(), content_range);
                    if let Some(window) = window {
                        match self.read_window(resp, window).await {
                            Some(b) => return Some(b),
                            // 녹화를 멈췄으면 그 조각은 기록하지 않고 재시도도 하지 않는다.
                            None if !self.still_recording() => return None,
                            None => {}
                        }
                    }
                    tracing::warn!(
                        "세그먼트 응답 거부 (HTTP {status}, 시도 {}/{attempts})",
                        attempt + 1
                    );
                    if HlsByteSpan::is_final_failure(status) {
                        return None;
                    }
                }
                // 주소의 질의에는 재생 서명이 있다 — 까닭만 남긴다
                Err(e) => tracing::warn!(
                    "세그먼트 다운로드 실패 (시도 {}/{attempts}): {}",
                    attempt + 1,
                    e.without_url()
                ),
            }
            if attempt + 1 >= attempts {
                break;
            }
            // 네트워크 복구 신호가 오면 남은 대기를 건너뛰고 첫 대기부터 다시 센다([D4]).
            if crate::net_recovery::sleep_or_recovered(retry_delay, &mut recovery).await {
                retry_delay = self.inner.retry_base_delay;
                continue;
            }
            retry_delay = (retry_delay * 2).min(MAX_RETRY_DELAY);
        }
        None
    }

    /// 본문에서 창 안의 바이트만 모은다 — 창을 다 채우면(Range 를 무시한 200) 나머지는 받지 않고 응답을 놓는다.
    /// 잘린 본문·읽기 오류·구간보다 긴 206·녹화 중지는 `None`. 받은 청크는 모두 앱 트래픽 계측에 센다
    /// (녹화는 프록시를 거치지 않고 CDN 에서 직접 받는다 — 거절한 본문도 받은 만큼은 센다).
    async fn read_window(&self, mut resp: reqwest::Response, window: BodyWindow) -> Option<Bytes> {
        let mut collector = BodyWindowCollector::new(window, resp.content_length());
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    cview_core::utils::traffic::add_received(chunk.len());
                    match collector.push(&chunk) {
                        BodyPush::More => {}
                        BodyPush::Done => break,
                        BodyPush::Reject => return None,
                    }
                    if !self.still_recording() {
                        return None;
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    tracing::debug!("세그먼트 본문 읽기 실패: {}", e.without_url());
                    return None;
                }
            }
        }
        collector.finish().map(Bytes::from)
    }
}
