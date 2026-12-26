//! 로컬 타임시프트(라이브 되감기) **인메모리 링 녹화기** — [`TimeshiftBackend`] 구현.
//!
//! 프록시가 hls.js 에 넘기는 라이브 조각을 메모리 링에 모아 두었다가, 되감으면 `/_ts/<sid>/…` 로 다시 서빙한다.
//! 디스크에 쓰지 않는다 — 기록은 재생이 끝나거나 기록을 끄면 사라진다.
//!
//! ## 흐름
//! - **재생목록 관찰**([`TimeshiftBackend::observe_playlist`]): hls.js 가 받은 미디어 재생목록을 파싱해
//!   조각 키 → (미디어 시퀀스·길이·init·불연속 번호·PDT·LL 파트) 표를 화질(variant)별로 갖는다. 키는
//!   [`StreamRecordingService::recording_key`] 와 같은 방식 — 호스트와 휘발성 토큰 쿼리(`hdnts`·`hdntl`·`__bgda__` 등)를
//!   빼서, 토큰이 바뀌어 다시 받은 재생목록에서도 같은 조각은 같은 키다.
//! - **복사(tee)**: hls.js 가 아직 기록하지 않은 완성 세그먼트·init·LL 파트를 받으면 프록시가 그 바이트를 넘긴다
//!   ([`TimeshiftBackend::tee_destination`]·[`TimeshiftBackend::commit`]). 200 전체 응답만 온다([`super::timeshift::TimeshiftTee`]).
//! - **LL-HLS 파트**: 라이브 끝에서 hls.js(저지연 모드)는 완성 세그먼트 대신 `#EXT-X-PART` 만 받는다. 파트를 버리면
//!   라이브 끝에서는 아무것도 기록되지 않으므로, 파트는 작은 캐시에 모았다가 그 세그먼트가 재생목록에 완성으로 오르고
//!   파트가 모두 모였으면 순서대로 이어 붙여 세그먼트 하나로 기록한다(fMP4 파트는 `moof`+`mdat` 묶음이라 이어 붙인 것이
//!   곧 세그먼트다). 되감기 재생목록은 **완성 세그먼트만** 싣는다 — 되감은 재생은 라이브 끝을 쫓지 않아 파트 단위 지연이
//!   필요 없고, 파트를 싣지 않아야 hls.js 가 되감기 재생목록을 보통 라이브 목록처럼 다룬다.
//! - **직접 받기**: 파트가 빠졌거나(재생 시작이 세그먼트 중간·`BYTERANGE` 파트는 구간 요청이라 복사하지 않는다)
//!   hls.js 가 아예 받지 않은(되감는 동안 라이브 목록을 받지 않는다) 세그먼트는, 코디네이터가 허용할 때만
//!   ([`TimeshiftBackend::set_upstream_fetch_enabled`] — 재생·버퍼링 중이거나 라이브를 멈췄고, 로딩을 멈추지 않았을 때) 백그라운드 작업이
//!   같은 프록시 세션으로 상류에서 받는다. 되감는 동안에는 마지막 라이브 재생목록 주소를 직접 다시 읽어 기록을 잇는다.
//! - **링**: 시퀀스 순서로만 덧붙인다. 늦게 온 조각은 잠깐(최대 [`STAGING_TIMEOUT`]) 대기열에서 앞 조각을 기다리고,
//!   앞 조각이 오지 않으면 빈틈 뒤에 `#EXT-X-DISCONTINUITY` 를 넣는다. 덧붙인 뒤에는 오래된 것부터 버린다 —
//!   기록 길이가 `max_duration` 을 넘거나 바이트가 한도(설정값과 [`MEMORY_BUDGET_CEILING`] 중 작은 값)를 넘으면.
//! - **서빙**: [`TimeshiftBackend::local_playlist`] 는 `ENDLIST` 없는 라이브형 재생목록이다. hls.js 가 목표 길이마다 다시
//!   읽어 늘어난 기록을 따라간다. 링이 앞에서 버리므로 `EVENT` 유형은 붙이지 않고(EVENT 는 앞을 지우면 안 된다)
//!   `MEDIA-SEQUENCE`·`DISCONTINUITY-SEQUENCE` 를 앞으로 밀어 슬라이딩 창으로 알린다. 조각 주소는 재생목록 기준 상대 주소
//!   (`seg/<n>.m4v`·`init/<n>.mp4`)라 `/_ts/<sid>/index.m3u8` 에서 그대로 풀린다. 시작 위치는 `EXT-X-START` 의 음수
//!   `TIME-OFFSET`(엣지 기준 몇 초 전)으로 준다 — 플레이어의 STAGE-4 재로드(`timeshiftReloadURL`)도 같은 `start=` 를 쓴다.
//!
//! 기록하지 않는 것: AES 로 암호화한 조각(키를 다시 서빙해야 한다), `BYTERANGE` 세그먼트·init(복사는 구간 요청을 받지 않는다),
//! `#EXT-X-GAP` 조각. 화질 사이의 미디어 시퀀스는 같은 시각이면 같은 번호라고 본다(치지직 패키저처럼 화질을 맞춘 경우) —
//! 같은 번호는 먼저 온 화질 하나만 남기고, 화질·init 이 바뀌는 자리에는 불연속을 넣는다.
//!
//! 동시성: 프록시의 여러 연결과 백그라운드 작업이 부르므로 상태 하나를 `Mutex` 로 짧게 잠근다(바이트는 `Bytes` 로 들고 있다가
//! 잠금 밖에서 복사한다). 메모리는 링 한도 + 대기열·파트 캐시의 작은 고정 상한으로 묶인다.
//!
//! 하위 모듈(모두 `State` 의 `impl`): 재생목록 관찰·LL 파트(`ingest`) · 대기열 → 링(`ring`) ·
//! 직접 받기·서빙(`serve`). 이 파일에는 자료 구조·상수·녹화기와 [`TimeshiftBackend`] 구현이 남는다.

mod ingest;
mod ring;
mod serve;

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::{DateTime, Utc};
use url::Url;

use super::timeshift::{TeeDestination, TeeTarget, TimeshiftBackend};
use super::{Inner, LocalStreamProxy};
use crate::coordinator::{TimeshiftRecorderFactory, TimeshiftRecordingConfig};
use crate::manifest::HlsByteSpan;
use crate::recording::StreamRecordingService;

/// 메모리 녹화기의 바이트 상한 — 설정의 한도가 더 커도 여기서 자른다.
pub const MEMORY_BUDGET_CEILING: i64 = 512 * 1024 * 1024;
/// 바이트 하한 — 손상된 설정(0·음수)으로 링이 늘 비지 않게.
const MEMORY_BUDGET_FLOOR: i64 = 16 * 1024 * 1024;
/// 늦게 온 조각이 앞 조각을 기다리는 최대 시간.
pub const STAGING_TIMEOUT: Duration = Duration::from_secs(6);
/// 대기열 상한(개수·바이트) — 넘으면 기다리지 않고 빈틈으로 넘긴다.
const STAGING_MAX_COUNT: usize = 12;
const STAGING_MAX_BYTES: usize = 48 * 1024 * 1024;
/// LL 파트 캐시 상한(개수·바이트) — 넘으면 오래된 파트부터 버린다.
const PART_CACHE_MAX_COUNT: usize = 96;
const PART_CACHE_MAX_BYTES: usize = 24 * 1024 * 1024;
/// 완성으로 오른 세그먼트를 직접 받기 전에 hls.js 복사·파트 조립을 기다리는 시간.
const FETCH_GRACE: Duration = Duration::from_millis(1_500);
/// 같은 조각·init 을 직접 받는 최대 시도 횟수.
const MAX_FETCH_ATTEMPTS: u8 = 3;
/// 백그라운드 작업 주기.
const WORKER_TICK: Duration = Duration::from_millis(300);
/// 이만큼 관찰되지 않은 화질 표는 버린다.
const VARIANT_STALE: Duration = Duration::from_secs(60);
/// 재생목록의 마지막 시퀀스가 기록 끝보다 이만큼 작으면 방송이 다시 시작한 것으로 본다(번호가 처음부터).
const RESTART_BACKJUMP: i64 = 30;
/// 쓰지 않는 init 을 이만큼 넘게 들고 있으면 정리한다.
const INIT_KEEP: usize = 6;

/// 조각 식별 키 — 호스트·휘발성 토큰을 뺀 경로 + 남은 쿼리.
pub fn segment_key(url: &Url) -> String {
    StreamRecordingService::recording_key(url, &HlsByteSpan::Whole)
}

/// 화질(미디어 재생목록) 식별 키 — 차단 재로드 쿼리(`_HLS_msn`·`_HLS_part`·`_HLS_skip`)는 요청마다 바뀌어 뺀다.
fn variant_key(url: &Url) -> String {
    segment_key(&without_hls_directives(url))
}

/// `_HLS_*` 재로드 지시 쿼리를 뺀 주소.
fn without_hls_directives(url: &Url) -> Url {
    let Some(query) = url.query() else {
        return url.clone();
    };
    let kept: Vec<&str> = query
        .split('&')
        .filter(|p| !p.is_empty() && !p.starts_with("_HLS_"))
        .collect();
    let mut out = url.clone();
    if kept.is_empty() {
        out.set_query(None);
    } else {
        out.set_query(Some(&kept.join("&")));
    }
    out
}

/// 파서의 파트 id(`"<시퀀스>-<번호>"`)에서 소속 세그먼트 시퀀스.
fn part_owner(id: &str) -> Option<i64> {
    id.split('-').next()?.parse().ok()
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 재생목록에서 본 완성 세그먼트 하나.
#[derive(Debug, Clone)]
struct SegMeta {
    seq: i64,
    key: String,
    url: Url,
    duration: f64,
    init: Option<i64>,
    continuity: i64,
    pdt: Option<DateTime<Utc>>,
    variant: u32,
    /// 이어 붙여 세그먼트를 만들 파트 키(순서대로). 조립할 수 없으면 비어 있다.
    parts: Vec<String>,
    first_seen: Instant,
}

/// 화질 하나의 마지막 재생목록.
struct VariantState {
    id: u32,
    key: String,
    segments: Vec<SegMeta>,
    /// 복사를 받을 파트 키 → 소속 세그먼트 시퀀스.
    part_keys: HashMap<String, i64>,
    target_duration: f64,
    last_seen: Instant,
}

struct InitEntry {
    id: i64,
    key: String,
    url: Url,
    data: Option<Bytes>,
    attempts: u8,
}

/// 앞 조각을 기다리는 조각.
struct Staged {
    meta: SegMeta,
    data: Bytes,
    at: Instant,
}

/// 링에 들어간 조각.
#[derive(Debug, Clone)]
struct RingEntry {
    local_id: i64,
    seq: i64,
    duration: f64,
    init: Option<i64>,
    continuity: i64,
    variant: u32,
    pdt: Option<DateTime<Utc>>,
    /// 링 기준 불연속 번호 — 앞 조각과 다르면 그 앞에 `#EXT-X-DISCONTINUITY`.
    disc_seq: i64,
    data: Bytes,
}

/// 백그라운드 작업 하나.
#[derive(Debug, Clone)]
enum Job {
    Init { id: i64, url: Url },
    Segment(SegMeta),
    Playlist(Url),
}

/// 멈춘 장면은 멈춘 순간의 기록 끝보다 조금(지연만큼) 앞이다 — 그 앞으로 남겨 둘 조각 수.
const PAUSED_KEEP_SEGMENTS: i64 = 8;

struct State {
    stopped: bool,
    max_duration: f64,
    budget: usize,
    fetch_enabled: bool,
    /// 라이브를 멈춘 때의 다음 조각 번호 — 정리가 이 근처까지 오면 직접 받기를 그친다.
    paused_at: Option<i64>,

    variants: Vec<VariantState>,
    current_variant: Option<u32>,
    next_variant_id: u32,
    inits: Vec<InitEntry>,
    next_init_id: i64,
    /// 처음 본 재생목록의 마지막 시퀀스 — 그 이하는 직접 받지 않는다(복사로만). 붙자마자 상류 창 전체를 받지 않게.
    floor_seq: Option<i64>,

    tee_tokens: HashMap<i64, SegMeta>,
    next_token: i64,
    /// 받는 중(복사·직접)인 시퀀스.
    busy: HashSet<i64>,
    failed: HashMap<i64, u8>,

    parts: HashMap<String, Bytes>,
    part_order: VecDeque<String>,
    part_bytes: usize,

    staging: BTreeMap<i64, Staged>,
    staging_bytes: usize,

    ring: VecDeque<RingEntry>,
    ring_bytes: usize,
    ring_duration: f64,
    tail_seq: Option<i64>,
    next_local_id: i64,
    disc_seq: i64,
    served_id: Option<i64>,

    /// 마지막으로 본 라이브 재생목록(현재 화질) 주소와 시각 — 되감는 동안 직접 다시 읽는다.
    last_playlist: Option<Url>,
    last_observed: Option<Instant>,
    last_poll: Option<Instant>,
}

impl State {
    fn new(config: &TimeshiftRecordingConfig) -> Self {
        Self {
            stopped: false,
            max_duration: sanitize_duration(config.max_duration),
            budget: sanitize_budget(config.budget_limit_bytes),
            fetch_enabled: false,
            paused_at: None,
            variants: Vec::new(),
            current_variant: None,
            next_variant_id: 0,
            inits: Vec::new(),
            next_init_id: 0,
            floor_seq: None,
            tee_tokens: HashMap::new(),
            next_token: 0,
            busy: HashSet::new(),
            failed: HashMap::new(),
            parts: HashMap::new(),
            part_order: VecDeque::new(),
            part_bytes: 0,
            staging: BTreeMap::new(),
            staging_bytes: 0,
            ring: VecDeque::new(),
            ring_bytes: 0,
            ring_duration: 0.0,
            tail_seq: None,
            next_local_id: 0,
            disc_seq: 0,
            served_id: None,
            last_playlist: None,
            last_observed: None,
            last_poll: None,
        }
    }

    /// 이 시퀀스를 아직 받아야 하는가(기록·대기·받는 중이 아님).
    fn is_wanted(&self, seq: i64) -> bool {
        !self.stopped
            && self.tail_seq.is_none_or(|t| seq > t)
            && !self.staging.contains_key(&seq)
            && !self.busy.contains(&seq)
    }

    fn current(&self) -> Option<&VariantState> {
        let id = self.current_variant?;
        self.variants.iter().find(|v| v.id == id)
    }

    fn init_ready(&self, init: Option<i64>) -> bool {
        match init {
            None => true,
            Some(id) => self.inits.iter().any(|i| i.id == id && i.data.is_some()),
        }
    }

    fn init_id_for(&mut self, url: &Url) -> i64 {
        let key = segment_key(url);
        if let Some(i) = self.inits.iter_mut().find(|i| i.key == key) {
            // 토큰이 바뀐 새 주소로 직접 받게 갱신한다.
            i.url = url.clone();
            return i.id;
        }
        let id = self.next_init_id;
        self.next_init_id += 1;
        self.inits.push(InitEntry {
            id,
            key,
            url: url.clone(),
            data: None,
            attempts: 0,
        });
        id
    }
}

fn sanitize_duration(seconds: f64) -> f64 {
    if seconds.is_finite() && seconds > 0.0 {
        seconds
    } else {
        60.0
    }
}

/// 설정 한도를 메모리 녹화기에 맞게 자른다 — [`MEMORY_BUDGET_FLOOR`]..=[`MEMORY_BUDGET_CEILING`].
pub fn sanitize_budget(bytes: i64) -> usize {
    bytes.clamp(MEMORY_BUDGET_FLOOR, MEMORY_BUDGET_CEILING) as usize
}

/// 인메모리 링 녹화기.
pub struct TimeshiftRingRecorder {
    session_id: String,
    state: Mutex<State>,
}

impl TimeshiftRingRecorder {
    /// 백그라운드 작업 없이 만든다(테스트·복사만 쓰는 경우).
    pub fn new(config: &TimeshiftRecordingConfig) -> Self {
        Self {
            session_id: uuid::Uuid::new_v4().simple().to_string(),
            state: Mutex::new(State::new(config)),
        }
    }

    /// 만들고, tokio 런타임 안이면 직접 받기 작업을 띄운다. 작업은 녹화기·프록시를 약하게만 잡는다 —
    /// 녹화기는 프록시 안에 붙으므로 강하게 잡으면 서로를 붙든다.
    pub fn start(config: &TimeshiftRecordingConfig, proxy: &LocalStreamProxy) -> Arc<Self> {
        let recorder = Arc::new(Self::new(config));
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(run_worker(
                Arc::downgrade(&recorder),
                Arc::downgrade(&proxy.inner),
            ));
        }
        recorder
    }

    fn st(&self) -> MutexGuard<'_, State> {
        lock(&self.state)
    }

    fn is_stopped(&self) -> bool {
        self.st().stopped
    }

    /// 지금 기록한 바이트(진단·테스트).
    pub fn recorded_bytes(&self) -> usize {
        self.st().ring_bytes
    }

    /// 지금 기록한 조각 수(진단·테스트).
    pub fn recorded_segments(&self) -> usize {
        self.st().ring.len()
    }

    /// 재생목록 본문을 받아들인다(백그라운드 재로드용 — hls.js 관찰과 같은 길).
    fn ingest(&self, text: &str, url: &Url, base_url: Option<&Url>) {
        self.st().ingest(text, url, base_url, Instant::now());
    }
}

/// 앱이 코디네이터에 넘길 팩토리.
pub fn memory_ring_recorder_factory() -> TimeshiftRecorderFactory {
    Arc::new(
        |config: &TimeshiftRecordingConfig, proxy: &LocalStreamProxy| {
            let recorder: Arc<dyn TimeshiftBackend> = TimeshiftRingRecorder::start(config, proxy);
            recorder
        },
    )
}

async fn run_worker(recorder: Weak<TimeshiftRingRecorder>, proxy: Weak<Inner>) {
    loop {
        tokio::time::sleep(WORKER_TICK).await;
        let Some(rec) = recorder.upgrade() else {
            return;
        };
        if rec.is_stopped() {
            return;
        }
        let job = rec.st().next_job(Instant::now());
        let Some(job) = job else {
            continue;
        };
        let Some(inner) = proxy.upgrade() else {
            return;
        };
        let proxy = LocalStreamProxy { inner };
        match job {
            Job::Init { id, url } => {
                let (body, resp) = proxy.upstream_fetch(&url, None).await;
                let data = body.filter(|_| resp.status == 200).map(Bytes::from);
                rec.st().finish_init(id, data, Instant::now());
            }
            Job::Segment(meta) => {
                let (body, resp) = proxy.upstream_fetch(&meta.url, None).await;
                let data = body.filter(|_| resp.status == 200).map(Bytes::from);
                rec.st().finish_segment(meta, data, Instant::now());
            }
            Job::Playlist(url) => {
                let (body, resp) = proxy.upstream_fetch(&url, None).await;
                if resp.status == 200
                    && let Some(text) = body.as_deref().and_then(|b| std::str::from_utf8(b).ok())
                {
                    rec.ingest(text, &url, resp.url.as_ref());
                }
            }
        }
    }
}

impl TimeshiftBackend for TimeshiftRingRecorder {
    fn session_id(&self) -> String {
        self.session_id.clone()
    }

    fn local_playlist(&self, start_offset: Option<f64>) -> Option<String> {
        let mut st = self.st();
        st.flush(Instant::now());
        st.playlist(start_offset)
    }

    fn local_segment(&self, seq: i64) -> Option<Vec<u8>> {
        let data = self.st().segment(seq)?;
        Some(data.to_vec())
    }

    fn local_init(&self, id: i64) -> Option<Vec<u8>> {
        let data = self
            .st()
            .inits
            .iter()
            .find(|i| i.id == id)
            .and_then(|i| i.data.clone())?;
        Some(data.to_vec())
    }

    fn observe_playlist(&self, text: &str, url: &Url, from_client: bool, base_url: Option<&Url>) {
        if !from_client {
            return;
        }
        let now = Instant::now();
        let mut st = self.st();
        if st.ingest(text, url, base_url, now) {
            st.last_playlist = Some(without_hls_directives(url));
            st.last_observed = Some(now);
        }
    }

    fn tee_destination(&self, upstream_url: &Url) -> Option<TeeDestination> {
        let key = segment_key(upstream_url);
        let mut st = self.st();
        if st.stopped {
            return None;
        }
        if let Some(i) = st.inits.iter().find(|i| i.key == key) {
            return i
                .data
                .is_none()
                .then_some(TeeDestination::Slot(TeeTarget::InitSegment { id: i.id }));
        }
        // 현재 화질을 먼저 본다.
        let current = st.current_variant;
        let mut order: Vec<usize> = (0..st.variants.len()).collect();
        order.sort_by_key(|&i| Some(st.variants[i].id) != current);
        let mut segment = None;
        let mut part = None;
        for &i in &order {
            let v = &st.variants[i];
            if let Some(m) = v.segments.iter().find(|m| m.key == key) {
                segment = Some(m.clone());
                break;
            }
            if let Some(&owner) = v.part_keys.get(&key) {
                part = Some(owner);
                break;
            }
        }
        if let Some(meta) = segment {
            if !st.is_wanted(meta.seq) {
                return None;
            }
            let token = st.next_token;
            st.next_token = st.next_token.wrapping_add(1);
            st.busy.insert(meta.seq);
            st.tee_tokens.insert(token, meta);
            return Some(TeeDestination::Slot(TeeTarget::Segment { seq: token }));
        }
        let owner = part?;
        (st.is_wanted(owner) && !st.parts.contains_key(&key))
            .then_some(TeeDestination::Part { key })
    }

    fn commit(&self, destination: &TeeDestination, data: Vec<u8>) {
        let now = Instant::now();
        let mut st = self.st();
        if st.stopped {
            return;
        }
        match destination {
            TeeDestination::Slot(TeeTarget::Segment { seq: token }) => {
                let Some(meta) = st.tee_tokens.remove(token) else {
                    return;
                };
                st.busy.remove(&meta.seq);
                st.stage(meta, Bytes::from(data), now);
            }
            TeeDestination::Slot(TeeTarget::InitSegment { id }) => {
                if let Some(i) = st.inits.iter_mut().find(|i| i.id == *id)
                    && !data.is_empty()
                {
                    i.data.get_or_insert_with(|| Bytes::from(data));
                }
            }
            TeeDestination::Part { key } => {
                st.insert_part(key.clone(), Bytes::from(data));
                // 세그먼트가 완성으로 오른 뒤에 마지막 파트가 끝났을 수 있다.
                st.try_assemble(now);
            }
        }
        st.flush(now);
    }

    fn abandon(&self, destination: &TeeDestination) {
        if let TeeDestination::Slot(TeeTarget::Segment { seq: token }) = destination {
            let mut st = self.st();
            if let Some(meta) = st.tee_tokens.remove(token) {
                st.busy.remove(&meta.seq);
            }
        }
    }

    fn stop(&self) {
        self.st().reset();
    }

    fn recorded_duration(&self) -> f64 {
        let st = self.st();
        if st.stopped { 0.0 } else { st.ring_duration }
    }

    fn update_limits(&self, max_duration: f64, budget_limit_bytes: i64) {
        let mut st = self.st();
        st.max_duration = sanitize_duration(max_duration);
        st.budget = sanitize_budget(budget_limit_bytes);
        st.evict();
    }

    fn set_upstream_fetch_enabled(&self, enabled: bool) {
        self.st().fetch_enabled = enabled;
    }

    fn set_live_paused(&self, paused: bool) {
        let mut st = self.st();
        st.paused_at = paused.then(|| st.paused_at.unwrap_or(st.next_local_id));
    }

    fn clear_served_position(&self) {
        let mut st = self.st();
        st.served_id = None;
        // 되감아 보던 자리 때문에 미뤄 둔 정리를 지금 한다.
        st.evict();
    }
}

#[cfg(test)]
mod tests;
