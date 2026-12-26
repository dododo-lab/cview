// 재생 페이지(player.html) — matchWebV2 인제스트 타임스탬프 동기화(시크 계획·허가·안전망).
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// ─── [matchWeb v2 2026-09-27] 웹 동기화 v2 — LL + ingest 드문 시크 ───
//   설계: docs/hlsjs-chzzk-web-parity-research-2026-09-27.md §7. 설정 플래그(기본 꺼짐)를 켠
//   matchWeb 세션(프로파일 webParity)에서만 켜진다. 켜지면
//     · hls.js 를 LL-HLS(lowLatencyMode)로 싣고,
//     · ID3 PRIV(com.navercorp.nmss.timestamp)의 ingest-utc 로 **ingest 지연** L 을 재고
//       (웹 표시 지연과 같은 식: L = (now − ingestUtc)/1000 − (currentTime − cue.pts)),
//     · L 이 목표 T 근처에 머물도록 **드물게 시크**한다(시작 1회 + 정상 상태 30 s 쿨다운·분당 2회).
//   ⚠ 배속은 절대 바꾸지 않는다. 재버퍼 백오프는 Swift 가 계산해 setMatchWebV2Targets 로 주입한다.
//   ⚠ Swift 없이도 혼자 동작한다 — 토큰이 오지 않으면 5 s 뒤 거두고 재시도 한도 뒤 멈춘다(시크 0회).
//   불변식 C1~C7(명세 §0.3)을 지킨다 — Swift 쪽 테스트는 이 불변식에만 기댄다.
//   ⚠ 이 섹션의 함수는 v2 세션(`_v2.enabled`)에서만 실제 일을 한다. v1 세션의 CPU 경로·hls.js
//     설정은 바뀌지 않는다([UsageOpt CPU 2026-08-06] 결정 유지).
const V2_HLS_BASE_TARGET_S = 2.0;        // 설정 누락 시 H_base
const V2_INGEST_TARGET_S = 3.3;          // 설정 누락 시 T_base
const V2_LIVE_MAX_LATENCY_S = 16;        // liveMaxLatencyDuration 하한(안전망)
const V2_ACC_DEADBAND_S = 0.15;          // 정확도 데드밴드(start·return·retry)
const V2_UX_DEADBAND_S = 0.6;            // UX 데드밴드(steady·stall)
const V2_UX_CONFIRM_CHECKS = 3;          // 정상 상태 연속 초과 횟수
const V2_STEADY_WINDOW_MS = 10000;       // 정상 상태 중앙값 창
const V2_SEEK_COOLDOWN_MS = 30000;       // 정상 상태 시크 간 최소 간격
const V2_WARMUP_STABLE_MS = 3000;        // 재생 안정 3 s 뒤 측정
const V2_MEASURE_WINDOW_MS = 1000;       // 측정 창(중앙값)
const V2_SAMPLE_MS = 250;                // 측정 표본 간격(측정 계열 상태에서만 도는 타이머)
const V2_POST_SEEK_MS = 3000;            // 시크 뒤 재측정 대기
const V2_CLAMP_RETRY_MS = 10000;         // 버퍼 클램프로 못 한 시크 재시도
const V2_LOSS_COMP_INIT_S = 0.44;        // 시크 멈춤 손실 보정 초기값
const V2_LOSS_COMP_MIN_S = 0.25;
const V2_LOSS_COMP_MAX_S = 0.75;
const V2_LOSS_RING = 5;
const V2_LOSS_SAMPLE_MIN_S = 0.10;       // 이 범위 밖 손실 표본은 버린다
const V2_LOSS_SAMPLE_MAX_S = 1.20;
const V2_MAX_SEEKS_PER_MIN = 2;
const V2_CLOCK_ERR_S = 2.0;              // 이보다 큰 오차는 시계/스트림 이상 의심
const V2_CLOCK_CHECKS = 5;
const V2_CLOCK_CLEAR_CHECKS = 3;
const V2_K_MIN_SAMPLES = 5;
const V2_K_SHIFT_S = 1.0;
const V2_K_NEGATIVE_S = -0.3;            // K 중앙값이 이보다 작으면 시계가 느린 것(물리적으로 K>0)
const V2_DEFAULT_K_S = 0.2;
const V2_DELIVERY_MIN_S = -0.3;          // 수신 − current-utc 중앙값 허용 범위
const V2_DELIVERY_MAX_S = 6.0;
const V2_FAIL_REDUCE_RATIO = 0.8;
const V2_FAIL_LIMIT = 2;
const V2_FAIL_BUMP_S = 0.5;
const V2_FAIL_BUMP_MAX_S = 1.5;
const V2_RESERVE_PART_MARGIN_S = 0.5;    // 시크 뒤 앞 버퍼 ≥ max(파트+0.5, 세그먼트×0.5)
const V2_RESERVE_SEGMENT_RATIO = 0.5;
const V2_MIN_APPLIED_S = 0.02;
const V2_BIG_ERR_MIN_APPLIED_S = 1.0;
const V2_NO_INGEST_FALLBACK_MS = 10000;
const V2_CUE_RING = 64;
const V2_CUE_MAX_AGE_S = 30;
const V2_SAMPLE_MIN_S = 0.3;             // 유효 L 범위
const V2_SAMPLE_MAX_S = 30;
const V2_TOKEN_WAIT_MS = 5000;
const V2_TOKEN_RETRY_BASE_MS = 2000;     // 〔c1-9〕 start/return/retry/stall 토큰 대기 초과 → 재측정 예약
const V2_TOKEN_RETRY_JITTER_MS = 2000;   //   + Math.random() × 이 값
const V2_TOKEN_RETRY_MAX = 3;            //   교란 주기당 최대 재시도
const V2_SELF_SEEK_GRACE_MS = 1500;      // 〔c1-4〕 자기 시크 뒤 스톨 보고·소프트 가드·정지 감지 유예
const V2_MEDIA_STALL_S = 0.25;           // 〔c1-3〕 틱 사이 (벽시계 − 미디어 전진) 문턱
const V2_STALL_KIND_WINDOW_MS = 15000;   // 〔c1-5〕 스톨 뒤 이 시간 안의 'return' 은 'stall' 로 본다
const V2_DELIVERY_EDGE_SN = 1;           // 〔c1-13〕 frag.sn ≥ endSN − 1 인 조각만 전달 지연 표본
const V2_PRIV_OWNER = 'com.navercorp.nmss.timestamp';
// v2 LL 세션의 재생목록 first-byte 예산(명세 §4.3-4 개정, 2026-09-27 WebKit 실측). 3×PART-TARGET(치지직 1 s)에서
//   온 고정값이다 — 치지직은 세그먼트가 2 s 인데도 TARGETDURATION 을 10 으로 알려, hls.js 의 블로킹 재로드
//   타임아웃 max(3·PART-TARGET, 0.8·TARGETDURATION) 이 8 s 로 부푼다. hls.js 가 블로킹 재로드에
//   min(그 값, 이 예산) 을 쓰므로 PART-TARGET 이 더 작은 스트림은 알아서 더 작게 잘린다. 블로킹 보류가 ≈1 s 라
//   네트워크 여유는 ≈2 s 다. 타임아웃 뒤 hls.js 는 곧바로 delivery-directives 없는 재요청을 낸다.
const V2_LL_PLAYLIST_TTFB_MS = 3000;
// 파생 상수(명세 표에 없는 구현 세부) — 표본 링 길이·페이로드 상한과, 표본이 모이지 않아 멈춘 상태의 안전망.
const V2_DELIVERY_RING = 15;             // 전달 지연 표본은 최근 15개
const V2_K_RING = 30;                    // K 표본은 최근 30개
const V2_PRIV_MAX_BYTES = 4096;          // PRIV 페이로드 상한(4 KB)
const V2_STUCK_WINDOWS = 4;              // 측정·재측정 창이 표본 3개를 못 모은 채 이 배수만큼 지나면 포기

let _v2Config = null;              // (스텁과 같은 이름) Swift sticky 설정. null = v2 꺼짐
let _v2InjectedIngestTarget = 0;   // (스텁과 같은 이름) Swift 주입 T(백오프 포함). 0 = _v2Config.ingestTargetSec
let _v2SeekRequestSeq = 0;         // 페이지 수명 단조 증가
let _v2SeekTimes = [];             // 최근 시크 시각(ms) — 내부 재로드는 넘어 유지, 외부 loadSource 에서만 비움
let _v2LossRing = [];              // 실측 손실(초) — 페이지 수명
let _partDurations = [];           // 파트 길이 링(32) — 외부 loadSource 갈래에서 비운다
let _v2LastFragSn = -1;            // 〔c1-14d〕 LEVEL_UPDATED 세그먼트 길이 수집 고수위 — 외부 loadSource 에서만 리셋
let _v2 = v2FreshSession(false);
function v2FreshSession(enabled) {
    return { enabled: enabled, llRequested: enabled, state: enabled ? 'warmup' : 'off',
        sessionId: (enabled && _v2Config && _v2Config.sessionId) || 0,
        kind: 'start', startDecided: false, lastStallAt: 0,
        partTarget: 0, levelSeen: false, cues: [], deliveries: [], kSamples: [], k0: NaN,
        steady: [], overCount: 0, clockCount: 0, clockClear: 0, lastSeekAt: 0, seekCount: 0,
        lastLossS: NaN, fails: 0, tBump: 0, retryAt: 0, retryKind: '', tokenRetries: 0,
        stableSince: 0, firstFrameAt: 0, noCuePlayMs: 0, ingestSeen: false,
        lastTick: null,               // {at, ct, seekGen, guardsOk} — 미디어 시계 정지 감지용
        selfSeekUntil: 0,
        sampleTimer: null, measure: null, pending: null, post: null, ownSeekGen: -1,
        fallbackReason: '', fallbackReloadPending: false, warned: {}, lastRateWarnAt: 0 };
}

function v2PageGen() {
    return (typeof window !== 'undefined' && typeof window.__cviewPageGen === 'number')
        ? window.__cviewPageGen : 0;
}

// ── 순수 헬퍼 ──
function v2Active() { return _v2.enabled && _v2.state !== 'fallback' && _v2.state !== 'off'; }
function v2OwnsLatency() { return v2Active(); }
function v2Median(arr) {
    if (!arr || !arr.length) return NaN;
    const s = arr.slice().sort(function(a, b) { return a - b; });
    const m = s.length >> 1;
    // ⚠ 짝수 개면 가운데 두 값의 평균 — 기존 `_quantile` 은 위쪽 값을 골라 쓰지 않는다.
    return (s.length % 2) ? s[m] : (s[m - 1] + s[m]) / 2;
}
function v2Ms(sec) {
    return (typeof sec === 'number' && isFinite(sec)) ? Math.round(sec * 1000) : null;
}
function v2TargetS() {
    return (_v2InjectedIngestTarget > 0 ? _v2InjectedIngestTarget
        : (_v2Config ? _v2Config.ingestTargetSec : V2_INGEST_TARGET_S)) + _v2.tBump;
}
function v2HlsTargetS() {   // H_eff
    return _controllerTarget > 0 ? _controllerTarget : (_v2Config ? _v2Config.hlsTargetSec : V2_HLS_BASE_TARGET_S);
}
function v2KS() { return isFinite(_v2.k0) ? _v2.k0 : V2_DEFAULT_K_S; }
function v2HlsEquivalentTarget() { return Math.max(0.5, v2TargetS() - v2KS()); }   // T − K
function v2DesiredHlsTarget() {   // 정렬 목표 A 〔c1-6〕
    return _v2.startDecided ? Math.max(v2HlsTargetS(), v2HlsEquivalentTarget()) : v2HlsTargetS();
}
// 뒤로 가는 시크 뒤 hls.latency 상한. K ≥ 0 이라 hls.latency ≤ L 이므로, 목표 T 에 맞는 자리의
//   hls.latency 는 T 를 넘을 수 없다 〔c1-12〕.
function v2HlsBackLimitS() { return v2TargetS() + V2_UX_DEADBAND_S; }
function v2PartDuration() {
    if (_partDurations.length >= 3) return v2Median(_partDurations);
    // [웹 지연 맞춤] 끝에서 조금 떨어져 재생하면 hls.js 는 완성된 세그먼트를 통째로 받아 파트 표본이 안 모인다 —
    //   그때는 재생목록의 PART-TARGET 을 쓴다.
    if (_v2.partTarget > 0) return _v2.partTarget;
    return _webLl.partTarget > 0 ? _webLl.partTarget : 0;
}
function v2SegmentDuration() { return _fragDurations.length >= 3 ? v2Median(_fragDurations) : 2.0; }
function v2ReserveS() {
    const part = v2PartDuration();
    const seg = v2SegmentDuration();
    return Math.max((part > 0 ? part : seg / 2) + V2_RESERVE_PART_MARGIN_S, V2_RESERVE_SEGMENT_RATIO * seg);
}
function v2LossComp() {
    if (!_v2LossRing.length) return V2_LOSS_COMP_INIT_S;
    return Math.min(V2_LOSS_COMP_MAX_S, Math.max(V2_LOSS_COMP_MIN_S, v2Median(_v2LossRing)));
}
function v2LlActive() { return _v2.llRequested && _v2.partTarget > 0; }
// 모든 v2 메시지는 이 함수로만 보낸다(C5 — sessionId·pageGen 공통 키).
function v2Post(type, data) {
    data.sessionId = _v2.sessionId;
    data.pageGen = v2PageGen();
    postToSwift(type, data);
}
// hls.js 목표를 정렬 목표 A 로 맞춘다. setter 는 값이 같아도 stallCount 를 0 으로 만든다 〔c1-7〕.
function v2ApplyHlsTarget() {
    if (!hls || !v2Active()) return;
    const a = v2DesiredHlsTarget();
    hls.targetLatency = a;
    if (_liveLatencyCorrectionEnabled) {
        setLiveMaxLatency(Math.max(_v2Config ? _v2Config.liveMaxLatencySec : V2_LIVE_MAX_LATENCY_S, a + 4.0));
    }
}
function v2NumIn(v, lo, hi, dflt) {
    return (typeof v === 'number' && isFinite(v) && v >= lo && v <= hi) ? v : dflt;
}

// ── Swift → JS 설정 API (§3.1) ──
function setMatchWebV2Config(cfg) {
    if (cfg && typeof cfg === 'object' && cfg.enabled === true) {
        // 다음 loadSource 부터 LL·목표가 적용된다(진행 중 세션은 그대로).
        _v2Config = {
            enabled: true,
            sessionId: (typeof cfg.sessionId === 'number' && Number.isInteger(cfg.sessionId) && cfg.sessionId >= 0)
                ? cfg.sessionId : 0,
            hlsTargetSec: v2NumIn(cfg.hlsTargetSec, 1.0, 6.0, V2_HLS_BASE_TARGET_S),
            ingestTargetSec: v2NumIn(cfg.ingestTargetSec, 1.5, 8.0, V2_INGEST_TARGET_S),
            liveMaxLatencySec: v2NumIn(cfg.liveMaxLatencySec, 8, Number.MAX_VALUE, V2_LIVE_MAX_LATENCY_S),
            seekTokenRequired: cfg.seekTokenRequired !== false,
        };
        return;
    }
    _v2Config = null;
    _v2InjectedIngestTarget = 0;
    // 진행 중 세션은 제어기를 즉시 멈춘다(이미 fallback 이면 그 래치를 그대로 둔다).
    if (v2Active()) {
        v2CancelPending('off');
        _v2.post = null;
        _v2.measure = null;
        _v2.state = 'off';
        v2UpdateSampleTimer();
    }
}
function setMatchWebV2Targets(hlsTargetSec, ingestTargetSec) {
    setControllerTargetLatency(hlsTargetSec);
    const t = Number(ingestTargetSec);
    _v2InjectedIngestTarget = (isFinite(t) && t > 0) ? t : 0;
    if (v2Active()) v2ApplyHlsTarget();
}
function grantMatchWebV2Seek(requestId) {
    const n = Number(requestId);
    v2OnGrant(isFinite(n) ? n : 0);
}

// ── ID3 PRIV → ingest 추출 (§4.4) ──
//   ⚠ TextDecoder 를 쓰지 않는다(JSC 하니스에 없다). 페이로드는 ASCII JSON 이라 직접 변환한다.
function v2Syncsafe(u8, i) {
    if ((u8[i] | u8[i + 1] | u8[i + 2] | u8[i + 3]) & 0x80) return -1;
    return (u8[i] << 21) | (u8[i + 1] << 14) | (u8[i + 2] << 7) | u8[i + 3];
}
function v2ParseNmssPriv(u8) {
    try {
        if (!u8 || typeof u8.length !== 'number' || u8.length < 10) return null;
        if (u8[0] !== 0x49 || u8[1] !== 0x44 || u8[2] !== 0x33) return null;   // 'ID3'
        const ver = u8[3];
        if (ver !== 3 && ver !== 4) return null;
        const tagSize = v2Syncsafe(u8, 6);
        if (tagSize < 0) return null;
        const end = Math.min(u8.length, 10 + tagSize);
        let pos = 10;
        if (u8[5] & 0x40) {   // 확장 헤더: v4 는 syncsafe(자기 포함), v3 는 빅엔디안(자기 제외)
            const ext = (ver === 4) ? v2Syncsafe(u8, 10)
                : (((u8[10] << 24) >>> 0) + (u8[11] << 16) + (u8[12] << 8) + u8[13] + 4);
            if (!(ext > 0)) return null;
            pos += ext;
        }
        while (pos + 10 <= end) {
            if (u8[pos] === 0) return null;   // 패딩 — 더 볼 프레임이 없다
            const id = String.fromCharCode(u8[pos], u8[pos + 1], u8[pos + 2], u8[pos + 3]);
            const size = (ver === 4) ? v2Syncsafe(u8, pos + 4)
                : (((u8[pos + 4] << 24) >>> 0) + (u8[pos + 5] << 16) + (u8[pos + 6] << 8) + u8[pos + 7]);
            const body = pos + 10;
            if (!(size > 0) || body + size > end) return null;   // 크기 0·오염·잘림
            if (id === 'PRIV') {
                let o = body;
                while (o < body + size && u8[o] !== 0) o++;
                if (o >= body + size) return null;
                let owner = '';
                for (let i = body; i < o; i++) owner += String.fromCharCode(u8[i]);
                if (owner === V2_PRIV_OWNER) {
                    let stop = body + size;
                    while (stop > o + 1 && u8[stop - 1] === 0) stop--;
                    if (stop - (o + 1) > V2_PRIV_MAX_BYTES) return null;
                    let text = '';
                    for (let i = o + 1; i < stop; i++) {
                        if (u8[i] > 0x7e) return null;
                        text += String.fromCharCode(u8[i]);
                    }
                    const j = JSON.parse(text);
                    const ingestUtc = Number(j && j['ingest-utc']);
                    if (!isFinite(ingestUtc)) return null;
                    return { ingestUtc: ingestUtc, currentUtc: Number(j['current-utc']) };
                }
            }
            pos = body + size;
        }
        return null;
    } catch (e) {
        return null;
    }
}
function v2PushCue(c) {
    const cues = _v2.cues;
    if (cues.length && c.pts < cues[cues.length - 1].pts - 60) cues.length = 0;   // 타임라인 리셋
    let i = cues.length;
    while (i > 0 && cues[i - 1].pts > c.pts + 0.001) i--;
    if (i > 0 && Math.abs(cues[i - 1].pts - c.pts) <= 0.001) {
        cues[i - 1] = c;
        return;
    }
    cues.splice(i, 0, c);
    if (cues.length > V2_CUE_RING) cues.shift();
}
function v2PushDelivery(d) {
    if (!isFinite(d)) return;
    _v2.deliveries.push(d);
    if (_v2.deliveries.length > V2_DELIVERY_RING) _v2.deliveries.shift();
}
function v2OnMetadata(event, data) {
    if (!v2Active() || !data || !data.samples) return;
    const nowMs = Date.now();
    const nearEdge = !!(data.part) || !!(data.frag && data.details && typeof data.frag.sn === 'number'
        && typeof data.details.endSN === 'number' && data.frag.sn >= data.details.endSN - V2_DELIVERY_EDGE_SN);
    for (let i = 0; i < data.samples.length; i++) {
        const s = data.samples[i];
        const bytes = s && s.data, pts = s && s.pts;
        if (!bytes || typeof pts !== 'number' || !isFinite(pts)) continue;
        const priv = v2ParseNmssPriv(bytes);
        if (!priv || !(Math.abs(priv.ingestUtc - nowMs) < 86400000)) continue;
        v2PushCue({ pts: pts, ingestUtc: priv.ingestUtc });
        if (nearEdge && isFinite(priv.currentUtc)) v2PushDelivery((nowMs - priv.currentUtc) / 1000);
    }
}
// ingest 지연 L(초). 재생 위치 이하의 가장 최근 cue 로 잰다. 없거나 범위 밖이면 null.
function v2IngestLatencyAt(nowMs) {
    if (!video) return null;
    const ct = video.currentTime;
    const cues = _v2.cues;
    for (let i = cues.length - 1; i >= 0; i--) {
        const c = cues[i];
        if (c.pts > ct + 0.05) continue;
        if (ct - c.pts > V2_CUE_MAX_AGE_S) return null;
        const L = (nowMs - c.ingestUtc) / 1000 - (ct - c.pts);
        return (L >= V2_SAMPLE_MIN_S && L <= V2_SAMPLE_MAX_S) ? L : null;
    }
    return null;
}
function v2PdtLatencyAt(nowMs) {
    const pd = hls && hls.playingDate;
    return (pd && typeof pd.getTime === 'function' && isFinite(pd.getTime()))
        ? (nowMs - pd.getTime()) / 1000 : null;
}
// LL 파트 FRAG_BUFFERED(v2 세션에서만 온다 — v1 은 LL 을 싣지 않아 data.part 가 없다).
//   ⚠ `_fragDurations` 에는 넣지 않는다 — 파트 이벤트의 frag.duration 은 진행 중 세그먼트의 부분 합일 수 있다.
function v2OnPartBuffered(data) {
    const st = (data.part && data.part.stats) || data.stats;
    if (st && st.loading) {
        const ls = st.loading.start, lf = st.loading.first, le = st.loading.end;
        if (ls > 0 && lf >= ls && le >= lf) {
            _partTTFB.push(lf - ls);
            _partTotal.push(le - ls);
            if (_partTTFB.length > 64) { _partTTFB.shift(); _partTotal.shift(); }
        }
    }
    const pd = data.part && data.part.duration;
    if (typeof pd === 'number' && isFinite(pd) && pd > 0.05 && pd < 10) {
        _partDurations.push(pd);
        if (_partDurations.length > 32) _partDurations.shift();
    }
}
function v2OnLevelUpdated(det) {
    if (!v2Active() || !det) return;
    _v2.partTarget = (typeof det.partTarget === 'number' && det.partTarget > 0) ? det.partTarget : 0;
    if (!_v2.levelSeen && det.live !== false) {
        _v2.levelSeen = true;
        if (!(det.partTarget > 0)) { v2Fallback('noParts'); return; }
    }
    if (!v2LlActive() || !det.fragments || !det.fragments.length) return;
    // 세그먼트 길이는 재생목록에서 모은다(고수위로 중복 없이 — 내부 재로드를 넘어 유지).
    const frags = det.fragments;
    for (let i = Math.max(0, frags.length - 5); i < frags.length; i++) {
        const f = frags[i];
        if (!f || typeof f.sn !== 'number' || !(f.sn > _v2LastFragSn)) continue;
        _v2LastFragSn = f.sn;
        const d = f.duration;
        if (typeof d === 'number' && isFinite(d) && d > 0.1 && d < 30) {
            _fragDurations.push(d); _fragDurationsVer += 1;
            if (_fragDurations.length > 32) _fragDurations.shift();
        }
    }
}

// ── 가드·교란 (§4.5) ──
function v2HardGuardsOk() {
    return !!(hls && video && _liveLatencyCorrectionEnabled && !_timeshiftMode && _wantsPlaying
        && !video.paused && !document.hidden && !_suspended && !_recoveryInFlight
        && Math.abs(video.playbackRate - 1) < 0.001
        && (!_isSeeking || _seekGeneration === _v2.ownSeekGen));
}
function v2SoftGuardsOk() { return video.readyState >= 3 && !_stallReported; }
// 자기 시크 유예(1.5 s) 안에서는 소프트 가드 실패(자기 시크의 WebKit 멈춤)를 교란으로 보지 않는다 〔c1-4〕.
function v2GuardsOk(now) { return v2HardGuardsOk() && (v2SoftGuardsOk() || now < _v2.selfSeekUntil); }
const V2_KIND_PRIORITY = { stall: 3, 'return': 2, retry: 1, start: 1 };
function v2StrongerKind(a, b) {
    return ((V2_KIND_PRIORITY[b] || 0) > (V2_KIND_PRIORITY[a] || 0)) ? b : a;
}
function v2CancelPending(why) {
    const p = _v2.pending;
    if (!p) return;
    _v2.pending = null;
    v2Post('v2Event', { kind: 'seekSkipped', requestId: p.id, why: why });
}
function v2InvalidatePost() {
    const p = _v2.post;
    if (!p) return;
    _v2.post = null;
    v2Post('v2Event', { kind: 'seekResult', lossMs: null, errBeforeMs: v2Ms(p.errBefore), errAfterMs: null,
        lossCompMs: v2Ms(v2LossComp()), valid: false });
}
// 교란 — 재생 위치나 재생 연속성이 v2 밖의 이유로 바뀌었다. 재측정부터 다시 한다.
//   keepStart: 첫 판정 전(kind 'start')의 seeking·paused 탈출·미디어 시계 정지 감지는 kind 를 올리지 않는다 —
//   실제 WebKit 에서는 hls.js 시작 시크(seekToStartPos)의 seeking 과 첫 프레임 전 paused 가 거의 항상 끼어
//   'start' 가 'return' 으로 바뀐다(판정·데드밴드는 같고 라벨만 틀린다). WebKit 은 첫 프레임 뒤에도 약 0.3 s
//   currentTime 을 멈추므로(표본 간격보다 길면) 정지 감지기도 같은 시작 잡음을 낸다(실측 LL 패인 18개 중 13개).
//   교란 자체(측정·토큰 취소, stableSince 재설정)는 그대로다. 부수 효과: 첫 판정 전의 진짜 가림·멈춤도
//   document.hidden 을 거치지 않으면 라벨이 'start' 로 남는다(데드밴드·재시도는 같아 동작 차이는 없다).
function v2NoteDisturbance(kind, now, keepStart) {
    if (!v2Active()) return;
    const s = _v2;
    let k = kind;
    if (k === 'return' && s.lastStallAt && now - s.lastStallAt < V2_STALL_KIND_WINDOW_MS) k = 'stall';   // 〔c1-5〕
    if (k === 'return' && keepStart && !s.startDecided && s.kind === 'start') k = 'start';
    if (k === 'stall') s.lastStallAt = now;
    const undecided = s.state === 'warmup' || s.state === 'measure' || s.state === 'awaitToken' || s.state === 'paused';
    s.kind = undecided ? v2StrongerKind(s.kind, k) : k;
    v2CancelPending('disturbed');
    v2InvalidatePost();
    s.measure = null;
    s.deliveries = [];                 // 〔c1-13〕
    s.tokenRetries = 0;
    s.retryAt = 0;
    s.retryKind = '';
    // 교란 전 위치의 정상 상태 표본은 새 위치를 대표하지 않는다(명세 밖 보수적 추가).
    s.steady = [];
    s.overCount = 0;
    s.clockCount = 0;
    s.clockClear = 0;
    s.state = 'warmup';
    s.stableSince = now;
    v2UpdateSampleTimer();
}
function v2OnSeeking() {
    if (!v2Active()) return;
    // 사용자 시크·하드 리싱크·STAGE 복구·넛지·liveMaxLatency 점프·seekToLatency 가 모두 여기로 온다.
    if (_seekGeneration !== _v2.ownSeekGen) v2NoteDisturbance('return', Date.now(), true);
}
// 첫 프레임 — 첫 metrics 틱이 첫 프레임 전이라 paused 로 들어갔으면(표본 타이머 없음) 다음 틱(+2 s)까지
//   기다리지 않고 지금 한 번 돈다. 결정 전에만 한다.
function v2OnFirstFrame() {
    if (v2Active() && hls && !_v2.startDecided && _v2.state === 'paused') v2Tick(Date.now(), false);
}
function v2OnVisibilityChange() {
    if (document.visibilityState === 'visible') v2NoteDisturbance('return', Date.now());
}
function v2OnPlaybackResumed() {
    if (v2Active()) v2ApplyHlsTarget();   // hls.js stallCount 팽창 되돌림 〔c1-7〕
}
function v2OnResumeLoading() {
    if (!_v2.fallbackReloadPending) return;
    _v2.fallbackReloadPending = false;
    v2ScheduleFallbackReload();
}
// 자기 시크 유예 안이면 스톨 보고를 유예 끝으로 미룬다(버리지 않는다) 〔c1-4〕.
function v2DeferStallReport() {
    if (!v2Active() || Date.now() >= _v2.selfSeekUntil) return false;
    _stallReportTimer = setTimeout(function() { _stallReportTimer = null; checkStallNow(); },
        Math.max(50, _v2.selfSeekUntil - Date.now()));
    return true;
}
// 하드 리싱크 흡수 〔c1-6〕 — 버퍼 안의 복귀는 재측정 + v2 정밀 시크 한 번으로 끝낸다(멈춤 두 번 방지).
//   버퍼가 굶었거나 갭 건너편이면 false → 기존 하드 리싱크가 목표 T−K 로 간다.
function v2AbsorbResync() {
    if (!v2Active() || !video) return false;
    const ct = video.currentTime;
    const range = bufferedRangeContaining(ct);
    if (!range || video.readyState < 3) return false;
    if (range.end - ct < RESYNC_RELOAD_MIN_BUFFER_S) return false;
    v2NoteDisturbance('return', Date.now());
    return true;
}

// ── 표본 타이머 (측정 계열 상태에서만 돈다 — 정상 상태의 추가 타이머는 0개) ──
function v2StopSampleTimer() {
    if (_v2.sampleTimer) { clearInterval(_v2.sampleTimer); _v2.sampleTimer = null; }
}
function v2UpdateSampleTimer() {
    const st = _v2.state;
    const want = !!hls && v2Active() &&
        (st === 'warmup' || st === 'measure' || st === 'awaitToken' || st === 'postSeek');
    if (!want) { v2StopSampleTimer(); return; }
    if (_v2.sampleTimer) return;
    const sess = _v2;
    sess.sampleTimer = setInterval(function() {
        if (_v2 !== sess) { clearInterval(sess.sampleTimer); sess.sampleTimer = null; return; }
        v2Tick(Date.now(), false);
    }, V2_SAMPLE_MS);
}

// ── 제어기 상태 기계 (§4.6) ──
function v2Tick(now, fromMetrics) {
    if (!v2Active() || !hls || !video) return;
    const s = _v2;
    if (!s.firstFrameAt && _hasEverPlayed) s.firstFrameAt = now;
    const ok = v2GuardsOk(now);
    const ct = video.currentTime;
    const last = s.lastTick;
    // 미디어 시계 정지 감지 〔c1-3〕 — document.hidden 을 거치지 않는 WebKit 멈춤과 가림.
    if (ok && last && last.guardsOk && last.seekGen === _seekGeneration && now >= s.selfSeekUntil
        && s.stableSince <= last.at && (now - last.at) / 1000 - (ct - last.ct) > V2_MEDIA_STALL_S) {
        v2NoteDisturbance('return', now, true);   // 첫 판정 전 첫 프레임 정지는 시작 잡음(keepStart)
    }
    // noIngest 는 "유효 cue 0개"(§3.5) — cue 가 파싱돼도 유효한 L 을 한 번도 못 만들면(pts 기준 어긋남,
    //   ingest-utc 오프셋 등) 제어 공백이므로 같이 센다. 유효 L 을 한 번 얻으면 세션 수명 동안 멈춘다.
    if (!s.ingestSeen && v2IngestLatencyAt(now) != null) { s.ingestSeen = true; s.noCuePlayMs = 0; }
    if (ok && last && last.guardsOk && s.firstFrameAt && !s.ingestSeen) {
        s.noCuePlayMs += Math.min(2500, now - last.at);
    }
    s.lastTick = { at: now, ct: ct, seekGen: _seekGeneration, guardsOk: ok };
    if (s.noCuePlayMs >= V2_NO_INGEST_FALLBACK_MS) { v2Fallback('noIngest'); return; }
    if (!ok) {
        if (s.state !== 'paused') v2EnterPaused();
        return;
    }
    if (s.state === 'paused') v2NoteDisturbance('return', now, true);
    if (fromMetrics && hls.targetLatency != null && Math.abs(hls.targetLatency - v2DesiredHlsTarget()) > 0.01) {
        v2ApplyHlsTarget();   // hls.js stallCount 팽창 되돌림 〔c1-7〕
    }
    switch (s.state) {
    case 'warmup':
        if (s.firstFrameAt && s.cues.length >= 1 &&
            now - Math.max(s.stableSince, s.firstFrameAt) >= V2_WARMUP_STABLE_MS) v2EnterMeasure(now);
        break;
    case 'measure':
        v2Sample(s.measure, now);
        if (now - s.measure.startedAt >= V2_MEASURE_WINDOW_MS && s.measure.samples.length >= 3) {
            v2DecideFromMeasure(now);
        } else if (now - s.measure.startedAt >= V2_MEASURE_WINDOW_MS * V2_STUCK_WINDOWS) {
            s.measure = null;   // 유효 표본이 모이지 않는다 — 판정 없이 정상 상태 점검에 맡긴다
            s.state = 'steady';
        }
        break;
    case 'awaitToken':
        if (!s.pending) s.state = 'steady';
        else if (now - s.pending.requestedAt > V2_TOKEN_WAIT_MS) v2OnTokenTimeout(now);
        break;
    case 'postSeek': {
        const p = s.post;
        if (!p) { s.state = 'steady'; break; }
        if (now - p.at >= V2_POST_SEEK_MS) {
            v2Sample(p, now);
            if (now - p.at >= V2_POST_SEEK_MS + V2_MEASURE_WINDOW_MS && p.samples.length >= 3) {
                v2FinishPostSeek(now);
            } else if (now - p.at >= V2_POST_SEEK_MS + V2_MEASURE_WINDOW_MS * V2_STUCK_WINDOWS) {
                v2InvalidatePost();
                s.steady = [];
                s.state = 'steady';
            }
        }
        break;
    }
    case 'steady':
    case 'clockSuspect':
        if (fromMetrics) v2SteadyCheck(now);
        break;
    }
    v2UpdateSampleTimer();
}
function v2EnterMeasure(now) {   // 진입 즉시 표본 1개 → 1 s 창이 끝날 때 표본 5개(0,250,500,750,1000)
    _v2.measure = { kind: _v2.kind || 'return', startedAt: now, samples: [], lastAt: -1 };
    _v2.state = 'measure';
    v2Sample(_v2.measure, now);
}
function v2Sample(obj, now) {
    if (!obj || obj.lastAt === now) return;   // 같은 시각의 metrics·표본 틱이 겹쳐도 한 번만
    const L = v2IngestLatencyAt(now);
    if (L == null) return;
    obj.lastAt = now;
    obj.samples.push(L);
    if (Math.abs(L - v2TargetS()) <= V2_CLOCK_ERR_S) v2RecordK(L);
}
function v2DecideFromMeasure(now) {
    const s = _v2;
    const L = v2Median(s.measure.samples);
    const err = L - v2TargetS();
    const kind = s.measure.kind;
    s.measure = null;
    const firstDecision = !s.startDecided;
    s.startDecided = true;
    if (firstDecision) v2ApplyHlsTarget();   // 정렬 목표 A = max(H, T−K) 로 〔c1-6〕
    const deadband = (kind === 'stall') ? V2_UX_DEADBAND_S : V2_ACC_DEADBAND_S;
    if (Math.abs(err) > V2_CLOCK_ERR_S && !v2BigErrIsGenuine(L)) {
        v2Warn('clock', v2ClockWarnFields(err));
        s.state = 'steady';
        return;
    }
    if (v2ClockSuspect()) {
        v2Warn('clock', v2ClockWarnFields(err));
        s.state = 'clockSuspect';
        return;
    }
    if (Math.abs(err) < deadband) { s.state = 'steady'; return; }
    v2PlanAndRequest(kind, err, L, now);
}
function v2PlanAndRequest(reason, err, L, now) {
    const s = _v2;
    _v2SeekTimes = _v2SeekTimes.filter(function(t) { return now - t < 60000; });
    if (_v2SeekTimes.length >= V2_MAX_SEEKS_PER_MIN) {
        v2WarnRateLimited(now, err);
        // 한도에 걸린 start/return/retry/stall 판정은 한도 창이 풀리는 순간(바로 위 filter 로 60 s 밖 기록을
        //   걸러 낸 _v2SeekTimes[0] + 60 s) 같은 kind 로 다시 본다(명세 밖 보강, 2026-09-27 WebKit 실측).
        //   그러지 않으면 정확도 데드밴드 판정이 정상 상태 경로(UX 데드밴드·확인 3회·30 s 쿨다운)로 넘어가
        //   보정이 늦거나 끝내 일어나지 않는다. 재측정도 이 한도를 다시 거치므로 분당 2회는 그대로다.
        //   'steady' 는 제외한다 — 재측정 kind 로 쓰면 정확도 데드밴드가 걸려 의미가 바뀌고, 앞서 예약한
        //   retryAt 을 덮어쓰지도 않는다(기존 6 s 주기로 충분하다).
        if (reason !== 'steady') {
            s.retryAt = _v2SeekTimes[0] + 60000;
            s.retryKind = reason;
        }
        s.state = 'steady';
        return;
    }
    const plan = v2PlanSeek(err);
    const verdict = v2PlanVerdict(reason, err, plan);
    if (verdict === 'retry') {
        s.retryAt = now + V2_CLAMP_RETRY_MS;
        s.retryKind = 'retry';
        s.state = 'steady';
        return;
    }
    if (verdict !== 'ok') { s.state = 'steady'; return; }
    if (_v2Config && _v2Config.seekTokenRequired === false) {
        v2ExecuteSeek(0, reason, err, L, plan, now);
        return;
    }
    const id = ++_v2SeekRequestSeq;
    s.pending = { id: id, reason: reason, errS: err, requestedAt: now };
    s.state = 'awaitToken';
    v2Post('v2SeekTokenRequest', { requestId: id, reason: reason, errMs: v2Ms(err) });
}
// 요청 시점과 부여 시점이 같은 규칙을 쓴다. 'ok' | 'none' | 'retry'.
function v2PlanVerdict(reason, err, plan) {
    if (!plan) return 'none';
    const big = Math.abs(err) > V2_CLOCK_ERR_S;
    const limit = (reason === 'steady' || reason === 'stall') ? V2_UX_DEADBAND_S : V2_ACC_DEADBAND_S;
    // 방향 반전으로 멈춘 계획(applied 0)은 명세 식이면 '작은 역방향 + 클램프 잔차' 다 — 같은 규칙으로 retry.
    if (plan.reversed) {
        return (!big && Math.abs(plan.residual) >= limit &&
            (reason === 'start' || reason === 'return' || reason === 'retry')) ? 'retry' : 'none';
    }
    if (Math.abs(plan.applied) < V2_MIN_APPLIED_S) return 'none';
    if (!big && plan.clamped && Math.abs(plan.residual) >= limit) {
        return (reason === 'start' || reason === 'return' || reason === 'retry') ? 'retry' : 'none';
    }
    if (big && plan.clamped && Math.abs(plan.applied) < V2_BIG_ERR_MIN_APPLIED_S) return 'none';
    return 'ok';
}
// 순수(테스트 대상). 앞(+)으로 move 초 → 기대 ΔL = −move + loss. 항상 현재 버퍼 range 안이다.
function v2PlanSeek(err) {
    if (!hls || !video) return null;
    const ct = video.currentTime;
    const range = bufferedRangeContaining(ct);
    if (!range) return null;
    const loss = v2LossComp();
    const move = err + loss;
    let lo = range.start + 0.15;
    let hi = range.end - v2ReserveS();
    const lat = hls.latency;
    if (isFinite(lat) && lat > 0) {
        hi = Math.min(hi, ct + Math.max(0, lat - v2HlsTargetS()));        // 앞: 시크 뒤 hls.latency ≥ H
        lo = Math.max(lo, ct - Math.max(0, v2HlsBackLimitS() - lat));     // 뒤: 시크 뒤 hls.latency ≤ T+0.6 〔c1-12〕
    }
    if (hi <= lo) return null;
    const want = ct + move;
    let target = Math.min(hi, Math.max(lo, want));
    // 클램프가 방향을 뒤집으면(예: 앞 버퍼가 예약보다 얇은데 앞으로 가야 함) 움직이지 않는다(명세 밖 보수적 추가).
    //   판정은 v2PlanVerdict 가 reversed 로 명세 식의 retry 를 그대로 살린다.
    const reversed = (move > 0 && target < ct) || (move < 0 && target > ct);
    if (reversed) target = ct;
    const applied = target - ct;
    return { target: target, applied: applied, move: move, loss: loss, reversed: reversed,
        clamped: Math.abs(target - want) > 0.001,
        residual: err - (applied - loss), fwdBefore: range.end - ct, fwdAfter: range.end - target };
}
function v2OnGrant(id) {
    const s = _v2;
    if (!s.pending || s.pending.id !== id) {
        v2Post('v2Event', { kind: 'seekSkipped', requestId: id, why: 'stale' });
        return;
    }
    const p = s.pending;
    s.pending = null;
    const now = Date.now();
    const skip = function(why) { v2Post('v2Event', { kind: 'seekSkipped', requestId: id, why: why }); };
    if (!v2Active() || !v2GuardsOk(now)) {
        skip('guard');
        v2NoteDisturbance('return', now);
        v2UpdateSampleTimer();
        return;
    }
    const L = v2IngestLatencyAt(now);
    if (L == null) { skip('noSample'); s.state = 'steady'; v2UpdateSampleTimer(); return; }
    const err = L - v2TargetS();
    const deadband = (p.reason === 'steady' || p.reason === 'stall') ? V2_UX_DEADBAND_S : V2_ACC_DEADBAND_S;
    if (Math.abs(err) < deadband) { skip('withinDeadband'); s.state = 'steady'; v2UpdateSampleTimer(); return; }
    const plan = v2PlanSeek(err);
    if (v2PlanVerdict(p.reason, err, plan) !== 'ok') {
        skip('clamped');
        s.state = 'steady';
        v2UpdateSampleTimer();
        return;
    }
    v2ExecuteSeek(id, p.reason, err, L, plan, now);
}
function v2OnTokenTimeout(now) {   // 〔c1-9〕
    const s = _v2;
    const p = s.pending;
    s.pending = null;
    v2Post('v2Event', { kind: 'seekSkipped', requestId: p.id, why: 'tokenTimeout' });
    s.state = 'steady';
    if (p.reason !== 'steady' && s.tokenRetries < V2_TOKEN_RETRY_MAX) {
        s.tokenRetries++;
        s.retryAt = now + V2_TOKEN_RETRY_BASE_MS + Math.floor(Math.random() * V2_TOKEN_RETRY_JITTER_MS);
        s.retryKind = p.reason;   // start/return/retry/stall 을 그대로 잇는다(데드밴드도 같다)
    }
}
function v2ExecuteSeek(id, reason, err, L, plan, now) {
    const s = _v2;
    const hlsLatency = hls ? hls.latency : NaN;
    const gen = beginSeek();
    _programmaticSeekGeneration = gen;
    s.ownSeekGen = gen;
    performPlaybackSeek(plan.target, 'matchWebV2');
    if (_wantsPlaying) video.play().catch(function(e) { notePlayRejected('v2Seek', e); });
    scheduleSeekRelease(gen, 400);
    s.selfSeekUntil = now + V2_SELF_SEEK_GRACE_MS;   // 〔c1-4〕
    _v2SeekTimes.push(now);
    s.seekCount++;
    s.lastSeekAt = now;
    s.retryAt = 0;
    s.retryKind = '';
    s.overCount = 0;
    s.tokenRetries = 0;
    s.post = { at: now, Lbefore: L, applied: plan.applied, errBefore: err, samples: [], lastAt: -1 };
    s.state = 'postSeek';
    v2ApplyHlsTarget();   // stallCount 초기화 〔c1-7〕
    v2Post('v2Event', { kind: 'seek', requestId: id, reason: reason, errMs: v2Ms(err), moveMs: v2Ms(plan.move),
        appliedMs: v2Ms(plan.applied), clamped: !!plan.clamped, lossCompMs: v2Ms(plan.loss),
        fwdBeforeMs: v2Ms(plan.fwdBefore), fwdAfterMs: v2Ms(plan.fwdAfter),
        targetMs: v2Ms(v2TargetS()), hlsLatencyMs: v2Ms(hlsLatency) });
    v2UpdateSampleTimer();
    // ⚠ 배속은 절대 건드리지 않는다 — 위치만 옮긴다.
}
function v2FinishPostSeek(now) {
    const s = _v2;
    const p = s.post;
    const Lafter = v2Median(p.samples);
    const loss = (Lafter - p.Lbefore) + p.applied;
    const valid = loss >= V2_LOSS_SAMPLE_MIN_S && loss <= V2_LOSS_SAMPLE_MAX_S;
    if (valid) {
        _v2LossRing.push(loss);
        if (_v2LossRing.length > V2_LOSS_RING) _v2LossRing.shift();
    }
    s.lastLossS = loss;
    const errAfter = Lafter - v2TargetS();
    // 착지 실패는 시크의 효과를 반영한 표본으로만 센다(명세 밖 보강, 2026-09-27 WebKit 실측 rerun/C #4).
    //   음수·극소(< V2_LOSS_SAMPLE_MIN_S) 손실은 물리적으로 시크 효과가 아니다(사후 창 안 원천 ingest
    //   재기준·클램프 착지 오버슈트 같은 외부 변화) — fails 를 올리지도 되돌리지도 않는다. 이것이 없으면
    //   원천 재기준 두 번이 세션 내내 T 를 +0.5 s 올린다. 비대칭: 위쪽 재기준(L 증가)은 손실이 커져
    //   WebKit 멈춤과 구별할 수 없으므로 여전히 센다. NaN(사후 표본 없음)은 종전대로 판정한다(리셋).
    if (!(loss < V2_LOSS_SAMPLE_MIN_S)) {
        if (Math.abs(errAfter) > Math.max(V2_ACC_DEADBAND_S, V2_FAIL_REDUCE_RATIO * Math.abs(p.errBefore))) s.fails++;
        else s.fails = 0;
    }
    if (s.fails >= V2_FAIL_LIMIT) {
        s.tBump = Math.min(s.tBump + V2_FAIL_BUMP_S, V2_FAIL_BUMP_MAX_S);
        s.fails = 0;
        v2Warn('targetBumped', { tBumpMs: v2Ms(s.tBump) });
        v2ApplyHlsTarget();
    }
    v2Post('v2Event', { kind: 'seekResult', lossMs: v2Ms(loss), errBeforeMs: v2Ms(p.errBefore),
        errAfterMs: v2Ms(errAfter), lossCompMs: v2Ms(v2LossComp()), valid: valid });
    s.post = null;
    s.steady = [];
    s.state = 'steady';
    v2ApplyHlsTarget();
}
function v2SteadyCheck(now) {
    const s = _v2;
    if (s.retryAt && now >= s.retryAt) {
        const k = s.retryKind || 'retry';
        s.retryAt = 0;
        s.retryKind = '';
        s.kind = k;
        v2EnterMeasure(now);
        return;
    }
    const L = v2IngestLatencyAt(now);
    if (L == null) return;
    s.steady.push({ t: now, L: L });
    while (s.steady.length && s.steady[0].t < now - V2_STEADY_WINDOW_MS) s.steady.shift();
    if (Math.abs(L - v2TargetS()) <= V2_CLOCK_ERR_S) v2RecordK(L);
    if (s.steady.length < 4) return;
    const Lm = v2Median(s.steady.map(function(e) { return e.L; }));
    const err = Lm - v2TargetS();
    if ((Math.abs(err) > V2_CLOCK_ERR_S && !v2BigErrIsGenuine(Lm)) || v2ClockSuspect()) {
        s.clockCount++;
        s.clockClear = 0;
        if (s.clockCount >= V2_CLOCK_CHECKS && s.state !== 'clockSuspect') {
            s.state = 'clockSuspect';
            v2Warn('clock', v2ClockWarnFields(err));
        }
        s.overCount = 0;
        return;
    }
    s.clockCount = 0;
    if (s.state === 'clockSuspect') {
        if (++s.clockClear < V2_CLOCK_CLEAR_CHECKS) return;
        s.state = 'steady';
        s.clockClear = 0;
    }
    s.overCount = (Math.abs(err) > V2_UX_DEADBAND_S) ? s.overCount + 1 : 0;
    if (s.overCount >= V2_UX_CONFIRM_CHECKS && (s.lastSeekAt === 0 || now - s.lastSeekAt >= V2_SEEK_COOLDOWN_MS)) {
        s.overCount = 0;
        s.kind = 'steady';
        v2PlanAndRequest('steady', err, Lm, now);
    }
}
// 호출자가 |L − T| ≤ 2 를 이미 확인했다 — 틀린 시계가 K0 를 오염시키지 않게 〔c1-12〕.
function v2RecordK(L) {
    const s = _v2;
    const lat = hls && hls.latency;
    if (!(lat > 0)) return;
    s.kSamples.push(L - lat);
    if (s.kSamples.length > V2_K_RING) s.kSamples.shift();
    if (!isFinite(s.k0) && s.kSamples.length >= V2_K_MIN_SAMPLES) {
        const m = v2Median(s.kSamples.slice(0, V2_K_MIN_SAMPLES));
        if (m >= V2_K_NEGATIVE_S) { s.k0 = m; v2ApplyHlsTarget(); }   // K0 확정 → A 재적용
    }
    if (isFinite(s.k0) && s.kSamples.length >= V2_K_MIN_SAMPLES) {
        const recent = v2Median(s.kSamples.slice(-V2_K_MIN_SAMPLES));
        if (Math.abs(recent - s.k0) > V2_K_SHIFT_S) v2Warn('offsetShift', { kMs: v2Ms(recent) });   // 모니터링만
    }
}
// K0 전이면 기본 K 로 본다 〔2026-12-18〕 — 예전엔 K0 를 요구했는데 K0 는 |L−T| ≤ 2 초 표본에서만 배우므로, 시작하자마자
//   2초 넘게 밀린 세션은 실제 밀림이 영영 시계 이상으로 판정돼 보정되지 않았다(실제 로그: 지연 6~9초인 채 시크 0회).
//   시계가 틀리면 L 만 어긋나고 hls.latency 는 그대로라 아래 ±0.5 초에서 지금처럼 걸러진다.
function v2BigErrIsGenuine(L) {
    const lat = hls ? hls.latency : NaN;
    return lat > 0
        && Math.abs((L - lat) - v2KS()) <= V2_K_SHIFT_S * 0.5
        && (lat - v2HlsEquivalentTarget()) >= 1.0;
}
function v2ClockSuspect() {   // 시계 무관 교차 점검 두 개
    const s = _v2;
    const dm = v2Median(s.deliveries);
    const byDelivery = s.deliveries.length >= 5 && (dm < V2_DELIVERY_MIN_S || dm > V2_DELIVERY_MAX_S);
    const byOffset = s.kSamples.length >= V2_K_MIN_SAMPLES &&
        v2Median(s.kSamples.slice(-V2_K_MIN_SAMPLES)) < V2_K_NEGATIVE_S;
    return byDelivery || byOffset;
}
function v2EnterPaused() {
    const s = _v2;
    v2CancelPending('guard');
    v2InvalidatePost();
    s.measure = null;
    // 결정 뒤 상태에서 멈추면 지난 주기의 kind(예: 오래전 stall)가 새 주기로 새지 않게 비운다.
    if (s.state === 'steady' || s.state === 'clockSuspect' || s.state === 'postSeek') s.kind = '';
    s.state = 'paused';
    v2StopSampleTimer();
}
function v2Warn(reason, fields) {
    const s = _v2;
    if (reason !== 'rateLimited') {
        if (s.warned[reason]) return;
        s.warned[reason] = true;
    }
    const f = fields || {};
    // 빠진 숫자 키는 null 로 채운다(키 집합은 reason 과 무관하게 같다).
    v2Post('v2Event', { kind: 'warn', reason: reason,
        errMs: (f.errMs != null) ? f.errMs : null,
        kMs: (f.kMs != null) ? f.kMs : null,
        delayMs: (f.delayMs != null) ? f.delayMs : null,
        tBumpMs: (f.tBumpMs != null) ? f.tBumpMs : null });
}
// 시계 경고의 진단 값 — 어느 교차 점검이 걸렸는지 사후에 가를 수 있게 전달 지연·K 중앙값을 싣는다.
function v2ClockWarnFields(err) {
    const s = _v2;
    return { errMs: v2Ms(err),
        delayMs: s.deliveries.length >= 5 ? v2Ms(v2Median(s.deliveries)) : null,
        kMs: s.kSamples.length >= V2_K_MIN_SAMPLES ? v2Ms(v2Median(s.kSamples.slice(-V2_K_MIN_SAMPLES))) : null };
}
function v2WarnRateLimited(now, err) {
    const s = _v2;
    if (s.lastRateWarnAt && now - s.lastRateWarnAt < 60000) return;   // rateLimited 만 60 s 에 1회
    s.lastRateWarnAt = now;
    v2Warn('rateLimited', { errMs: v2Ms(err) });
}

// ── 폴백·정리 (§3.5) ──
//   세션 끝까지 래치한다. v1 설정으로 내부 재로드하고(선택지 a), 내부 재로드(STAGE-4·폴백 재로드)는
//   loadSource 안의 v2 판정이 이 래치를 먼저 본다.
function v2Fallback(reason) {
    if (!v2Active()) return;
    const s = _v2;
    v2CancelPending('off');
    s.post = null;
    s.measure = null;
    v2StopSampleTimer();
    s.state = 'fallback';
    s.fallbackReason = reason;
    v2Post('v2Event', { kind: 'fallback', reason: reason });   // sessionId 는 아직 현재 세션 값
    v2ScheduleFallbackReload();
}
// 이벤트 핸들러 안에서 hls 를 파괴하지 않도록 setTimeout(0) 으로 미룬다. 정지된 패인은 되살리지 않는다 —
//   재개(resumeLoading 끝의 v2OnResumeLoading)가 다시 예약한다.
function v2ScheduleFallbackReload() {
    const s = _v2;
    if (_suspended) { s.fallbackReloadPending = true; return; }
    const h = hls;
    setTimeout(function() {
        if (_v2 !== s || s.state !== 'fallback' || !hls || hls !== h || !_currentSourceURL) return;
        if (_suspended) { s.fallbackReloadPending = true; return; }
        loadSource(_currentSourceURL, _currentSourceProfile, true);
    }, 0);
}
function v2Teardown(why) {
    const s = _v2;
    v2StopSampleTimer();
    v2CancelPending('teardown');
    s.post = null;
    s.measure = null;
    // 폴백 래치는 남긴다 — 바로 뒤의 loadSource 가 그 값을 읽는다.
    if (s.enabled && s.state !== 'fallback') s.state = 'off';
}

// ── 관측 (§4.8·§4.9) ──
function v2MetricsFields() {
    // [웹 지연 맞춤 2026-11-12] partDurationSeconds 는 v2 가 아닌 웹식 LL 세션도 싣는다 — Rust 구조적 하한의
    //   입력(파트를 받으면 버퍼가 파트 단위로 찬다). 이 객체는 metrics 끝에 펼쳐지므로 여기서 정해야 덮이지 않는다.
    const off = { ingestLatencyMs: -1, pdtLatencyMs: -1, llActive: false,
        partDurationSeconds: webLlActive() ? v2PartDuration() : 0,
        v2State: '', v2TargetMs: -1, v2HlsTargetMs: -1, v2SeekCount: 0, v2LastSeekLossMs: -1,
        v2LossCompMs: -1, ingestHlsOffsetMs: -1 };
    const s = _v2;
    if (s.state === 'fallback') { off.v2State = 'fallback'; return off; }
    if (!s.enabled) return off;
    if (s.state === 'off') { off.v2State = 'off'; return off; }
    const now = Date.now();
    const L = v2IngestLatencyAt(now);
    const pdt = v2PdtLatencyAt(now);
    const ht = hls ? hls.targetLatency : null;
    return {
        ingestLatencyMs: L == null ? -1 : v2Ms(L),
        pdtLatencyMs: pdt == null ? -1 : v2Ms(pdt),
        llActive: v2LlActive(),
        partDurationSeconds: v2PartDuration(),
        v2State: s.state,
        v2TargetMs: v2Ms(v2TargetS()),
        v2HlsTargetMs: (typeof ht === 'number' && isFinite(ht)) ? v2Ms(ht) : -1,
        v2SeekCount: s.seekCount,
        v2LastSeekLossMs: isFinite(s.lastLossS) ? v2Ms(s.lastLossS) : -1,
        v2LossCompMs: v2Ms(v2LossComp()),
        ingestHlsOffsetMs: isFinite(s.k0) ? v2Ms(s.k0) : -1,
    };
}
// 테스트·하니스용 읽기 전용 스냅샷. 프로덕션 호출자는 없다.
function matchWebV2Snapshot() {
    const s = _v2;
    let L = null;
    try { L = v2IngestLatencyAt(Date.now()); } catch (e) { L = null; }
    const snap = { state: s.state, enabled: s.enabled, sessionId: s.sessionId, kind: s.kind,
        startDecided: s.startDecided, targetS: v2TargetS(), hlsTargetS: v2HlsTargetS(),
        desiredHlsTargetS: v2DesiredHlsTarget(), L: L, k0: s.k0, lossCompS: v2LossComp(),
        seekCount: s.seekCount, cues: s.cues.length, deliveries: s.deliveries.length,
        pendingId: s.pending ? s.pending.id : 0, retryAt: s.retryAt, retryKind: s.retryKind,
        tokenRetries: s.tokenRetries, selfSeekUntil: s.selfSeekUntil, noCuePlayMs: s.noCuePlayMs,
        fallbackReason: s.fallbackReason, fallbackReloadPending: s.fallbackReloadPending, tBump: s.tBump };
    for (const k in snap) {
        if (typeof snap[k] === 'number' && isNaN(snap[k])) snap[k] = null;
    }
    return snap;
}
