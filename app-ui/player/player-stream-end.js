// 재생 페이지(player.html) — 방송 끝: 마지막 장면 유지, 다시 실은 소스의 시작 위치, 앱에 종료 확인 부탁.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// [방송 끝 2026-12-19] 방송이 끝나면 화면이 약 15초 멈췄다가 이미 본 마지막 30초가 처음부터 다시 재생됐다(1.1.1 로그).
//   ① 끝날 무렵 목록 응답이 끊겨 버퍼가 마르고, ② 멈춤 복구가 같은 자리에서 세 번 걸려 4단계(전체 재로드)로 갔고, ③ 새 인스턴스가
//   받은 첫 목록이 끝난 목록(ENDLIST)이면 hls.js 는 라이브로 보지 않아 0초에서 시작한다(오래 쉬던 패인의 RESUME_RELOAD 도 같다).
//   앱은 다음 상태 폴링(최대 60초)까지 종료를 몰랐다.
//   그래서
//   · 라이브를 끝까지 본 자리에서 목록이 끝났거나(endlist) 응답은 오는데 늘지 않으면(stale) 복구 단계를 올리지 않고 마지막 장면을 둔다.
//   · 그때 앱에 확인을 부탁한다(streamEndSuspected). **종료 판정은 앱이 한다** — 여기서는 멈추지도 '방송 종료'를 그리지도 않는다.
//   · 다시 실은 소스가 끝난 목록이거나 그대로인 목록이면 이미 본 자리 앞에서 시작하지 않는다.
//   목록이 늘고 있거나 응답이 아예 없는 막힘은 여기에 걸리지 않는다 — 기존 단계 복구가 그대로 돈다.
//   되감기(timeshift)와 서버 타임머신(_liveLatencyCorrectionEnabled 끔)은 끝난 목록을 앞에서부터 보는 재생이라 모두 빠진다.
const STREAM_END_NEAR_S = 1.0;             // 목록 끝에서 이 안이면 끝까지 본 자리 — 마지막 조각 꼬리가 안 붙어도
const STREAM_END_LAST_FRAME_S = 0.25;      // 마지막 장면 하나 — 끝에서 시작할 때 그만큼 앞, 이만큼 남기고 멈춘 것도 끝
const STREAM_END_REPORT_MS = 6000;         // 확인 부탁 간격 — 방송 상태 API 가 재생목록보다 늦게 바뀐다
const STREAM_END_UNCONFIRMED_MS = 45000;   // 끝난 목록인데 앱이 이만큼 종료로 보지 않으면 재연결(새 재생 주소)을 맡긴다
const STALE_LIST_MIN_MS = 5000;            // 새 조각이 이만큼 없고
const STALE_LIST_RESPONSE_MS = 10000;      // 그래도 목록 응답은 이 안에 왔으면 '멈춘 목록'
const STALE_LIST_HOLD_MS = 60000;          // 멈춘 목록을 이만큼 기다렸으면 기존 전체 재로드로 간다
let _streamEnd = null;                     // 끝에 멈춰 있는 동안 { hls, kind, since, reportedAt, gaveUp }
let _seenMark = null;                      // 마지막으로 본 자리 { path, sn, offset } — 조각 번호라 새 인스턴스(0초부터 다시 셈)에서도 같은 곳
let _endStartEpoch = -1;

/** 끝난 목록 'endlist' · 응답은 오는데 늘지 않는 목록 'stale' · 그 밖(늘고 있거나 응답이 없음) null. */
function streamEndKind(now) {
    if (!hls || _timeshiftMode || !_liveLatencyCorrectionEnabled) return null;
    const details = hls.latestLevelDetails;
    if (!details || !details.fragments || !details.fragments.length) return null;
    if (!details.live) return 'endlist';
    return _plMediaAdvanceAt > 0 && _plLastUpdateAt > _plMediaAdvanceAt && now - _plMediaAdvanceAt >= STALE_LIST_MIN_MS &&
        now - _plLastUpdateAt < STALE_LIST_RESPONSE_MS ? 'stale' : null;
}
/** 라이브가 끝나 'ended' 가 된 자리인가 — 여기서 video.play() 를 부르면 HTML 규정대로 맨 앞으로 되감아 다시 튼다. */
function endedAtStreamEnd() {
    return video.ended && streamEndKind(monotonicNow()) === 'endlist';
}
/** 라이브 끝에 멈춰 있으면 참(복구하지 않는다). 처음과 그 뒤 일정 간격으로 앱에 종료 확인을 부탁한다. */
function holdStreamEnd() {
    const now = monotonicNow();
    const kind = _suspended || !(_wantsPlaying || video.ended) ? null : streamEndKind(now);
    // WebKit 은 마지막 프레임 하나(약 0.08초)를 남기고 멈추면 readyState 를 3으로 둔다 — 그만큼 끝이면 준비 상태를 보지 않는다.
    const left = kind ? hls.latestLevelDetails.edge - video.currentTime : Infinity;
    const atEnd = kind && (video.ended || left <= STREAM_END_LAST_FRAME_S || (video.readyState <= 2 && left <= STREAM_END_NEAR_S));
    if (!atEnd || (kind === 'stale' && now - _plMediaAdvanceAt > STALE_LIST_HOLD_MS)) {
        _streamEnd = null;
        return false;
    }
    if (!_streamEnd || _streamEnd.hls !== hls || _streamEnd.kind !== kind) {
        _streamEnd = { hls: hls, kind: kind, since: now, reportedAt: -Infinity, gaveUp: false };
    }
    const held = _streamEnd;
    if (kind === 'endlist' && !held.gaveUp && now - held.since > STREAM_END_UNCONFIRMED_MS) {
        // 방송은 열려 있다는데 이 목록은 끝났다(송출을 다시 시작해 재생 주소가 바뀜) — 마지막 장면은 새 소스가 실릴 때까지 둔다.
        held.gaveUp = true;
        postToSwift('fatalError', { type: 'STREAM_END_UNCONFIRMED',
            details: 'ENDLIST held ' + Math.round((now - held.since) / 1000) + 's' });
    } else if (!held.gaveUp && now - held.reportedAt >= STREAM_END_REPORT_MS) {
        held.reportedAt = now;
        postToSwift('streamEndSuspected', { kind: kind, heldMs: Math.round(now - held.since),
            sinceMediaMs: _plMediaAdvanceAt > 0 ? Math.round(now - _plMediaAdvanceAt) : -1, ended: video.ended });
    }
    return true;
}
video.addEventListener('ended', holdStreamEnd);

/** 재생 주소에서 질의(토큰)를 뺀 경로 — 같은 방송인지 본다. */
function streamPath(url) {
    return String(url || '').split(/[?#]/)[0];
}
/** destroyHls 첫머리 — 이 인스턴스에서 본 자리를 조각 번호로 적는다. */
function noteSeenPosition() {
    const details = hls && hls.latestLevelDetails;
    const at = video.currentTime;
    if (!_hasEverPlayed || _timeshiftMode || !details || !details.fragments || !details.fragments.length || !(at > 0)) return;
    const frags = details.fragments;
    let i = frags.length - 1;
    while (i > 0 && frags[i].start > at) i--;
    // 마지막 조각 뒤는 아직 파트만 나온 다음 조각이다.
    const past = i === frags.length - 1 && at > frags[i].end;
    const mark = { path: streamPath(_currentSourceURL), sn: frags[i].sn + (past ? 1 : 0), offset: at - (past ? frags[i].end : frags[i].start) };
    const old = _seenMark;
    if (old && old.path === mark.path && (old.sn > mark.sn || (old.sn === mark.sn && old.offset > mark.offset))) return;
    _seenMark = mark;
}
/** 이 목록에서 이미 본 자리(초). 모르거나, 이 목록보다 앞이거나, 번호를 새로 센 방송이면 -1. */
function seenPositionIn(details) {
    const mark = _seenMark;
    if (!mark || mark.path !== streamPath(_currentSourceURL)) return -1;
    const last = details.fragments[details.fragments.length - 1];
    if (mark.sn === last.sn + 1) return last.end + mark.offset;
    const frag = details.fragments[mark.sn - details.fragments[0].sn];
    return frag && frag.sn === mark.sn ? frag.start + mark.offset : -1;
}
/** 새 인스턴스가 시작할 자리(초) — hls.js 기본 자리(라이브 끝 − 목표, 끝난 목록은 0초)를 그대로 쓸 때는 -1. */
function streamEndStartPosition(details, advanced) {
    if (_timeshiftMode || !_liveLatencyCorrectionEnabled || _hasEverPlayed ||
        !details || !details.fragments || !details.fragments.length || !Number.isFinite(details.edge)) return -1;
    const sync = details.edge - (hls.targetLatency || configuredLiveTargetLatency());
    const seen = seenPositionIn(details);
    // 라이브 목록은 새 조각 없이 그대로일 때만 — 늘었으면 지금처럼 라이브 끝 − 목표에서 시작한다.
    if (details.live && (advanced || seen < sync + 0.5)) return -1;
    return Math.max(0, Math.min(Math.max(seen, sync), details.edge - STREAM_END_LAST_FRAME_S));
}
/** LEVEL_UPDATED — 소스마다 첫 목록에서 한 번, 첫 조각을 고르기 전에 시작 자리를 옮긴다. 끝난 목록이면 바로 끝인지도 본다. */
function streamEndOnLevelUpdated(details, advanced) {
    if (_endStartEpoch !== _loaderEpoch) {
        _endStartEpoch = _loaderEpoch;
        const position = streamEndStartPosition(details, advanced);
        if (position >= 0) {
            runtimeDiagnostic('stream_end_start', 'debug', { live: !!details.live, position: position, edge: details.edge });
            hls.startLoad(position);
        }
    }
    if (!details.live) holdStreamEnd();
}
