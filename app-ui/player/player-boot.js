// 재생 페이지(player.html) — 재버퍼 보고·시작 계측·영상/창 수신기 1회 등록·HEVC 판별 시작·준비 알림.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// 앞 파일들이 미뤄 둔 문서·창 수준 등록과 지연 호출을 등록 순서대로 건다(player-core.js 머리말 ②).
//   아래 업스케일 수신기(창 resize·visibilitychange)보다 먼저 — 단일 스크립트 시절의 등록 순서를 그대로 지킨다.
for (const fn of _bootHooks.splice(0)) fn();

// ─── [Rebuffer 신호 2026-07-26] 실제 재버퍼(waiting↔playing)를 Swift 로 보고 ──────────
//   Swift `LowLatencyController` 는 pauseForBuffering/resumeFromBuffering 계약 위에
//   PID 정지 · 적분(I)항 리셋 · 12s 쿨다운 · 60s 내 3회 진동 감지(가속 상한 1.03) 를 이미
//   구현해 두었는데, 그 신호는 VLC/AVPlayer 의 엔진 phase 이벤트로만 들어온다. hls.js 는
//   'playStarted' 외에 어떤 재생 상태도 올려보내지 않아 **그 보호 계층 전체가 죽은 코드**였다:
//   재버퍼 도중에도 PID 가 계속 지연 오차(정지 중이므로 매 초 +1s)를 적분해, 복귀 직후
//   최대 배속(webParity 1.05x)으로 이제 막 다시 채워진 얇은 버퍼를 곧바로 갉아먹었다.
//   → 한 번의 끊김이 다음 끊김을 부르는 진동. 여기서 그 계약을 hls.js 에도 연결한다.
//
//   오탐 방지: seek 유발 waiting(_isSeeking) · 일시정지 · 정지(_suspended) 는 재버퍼가
//   아니므로 제외하고, 짧은 hiccup 을 걸러내기 위해 디바운스 후에도 readyState<3 일 때만 보고.
const STALL_REPORT_DEBOUNCE_MS = 400;
let _stallReported = false;
let _stallReportTimer = null;

// ─── [29차 새 기능] 첫 재생 시간(TTFF)·재버퍼 집계 ───
//   바깥에서 부른 loadSource 부터 매니페스트 파싱·첫 조각 버퍼·첫 합성 프레임까지 걸린 ms 와, 그 로드 뒤 실제 재버퍼
//   (위 'stalled' 보고와 같은 판정 — 디바운스·seek 제외)의 횟수·누적·최장 시간. 이미 있는 이벤트에 숫자만 얹는다
//   (타이머·메시지 추가 없음). 2초 지표(metrics)에 실리고 `getPlaybackTimings()` 로도 읽는다 — 재생 정보 칸이 쓸 수 있다.
// [30차] 첫 장 시간의 기준점 — 멈춘 채 실은 로드(autoplay=false: 이어 보기·일시정지 중 방송 재시작)나 첫 장 전에 멈춘·정지된
//   로드는 **다시 재생을 요청한 때**부터 잰다. 예전엔 로드 시각부터 재서, 멈춰 둔 화면을 5분 뒤 틀면 재생 정보가
//   "첫 재생 300.12초" 를 보였다(멀티라이브 디코드 예산으로 첫 장 전에 쉰 패인도 같다). 매니페스트·첫 조각은 로드 기준 그대로다.
//   `waitIntent` 가 참이면 다음 재생 요청(play·PiP 재생·재개)이 `playAt` 을 찍는다.
let _startupTiming = { at: 0, autoplay: true, manifestMs: -1, firstFragmentMs: -1, firstFrameMs: -1, playAt: 0, waitIntent: false };
let _rebuffer = { count: 0, totalMs: 0, longestMs: 0, since: 0 };
// [30차 새 기능] 자가복구 집계 — 이 로드(바깥 loadSource) 뒤 스톨 복구 단계별·치명 오류 복구 횟수. 재생 정보가 "끊김을 몇 번
//   어떻게 넘겼나" 를 보일 수 있다. 숫자만 얹는다(타이머·메시지 없음).
let _recoveryCounts = { nudge: 0, reload: 0, decoder: 0, fullReload: 0, fatal: 0 };
function resetPlaybackTimings(autoplay) {
    _startupTiming = { at: monotonicNow(), autoplay: autoplay !== false, manifestMs: -1, firstFragmentMs: -1, firstFrameMs: -1,
        playAt: 0, waitIntent: autoplay === false };
    _rebuffer = { count: 0, totalMs: 0, longestMs: 0, since: 0 };
    _recoveryCounts = { nudge: 0, reload: 0, decoder: 0, fullReload: 0, fatal: 0 };
}
function noteStartupMilestone(key) {
    if (!(_startupTiming.at > 0) || _startupTiming[key] >= 0) return;
    const base = (key === 'firstFrameMs' && _startupTiming.playAt > 0) ? _startupTiming.playAt : _startupTiming.at;
    _startupTiming[key] = Math.round(monotonicNow() - base);
}
/** 첫 장 전에 멈췄다(사용자 일시정지·로딩 정지) — 다음 재생 요청부터 첫 장 시간을 다시 잰다. */
function noteStartupWait() {
    if (_startupTiming.at > 0 && _startupTiming.firstFrameMs < 0) _startupTiming.waitIntent = true;
}
/** 재생 요청 — 멈춘 채 기다리던 로드면 첫 장 시간의 기준점을 지금으로 옮긴다. */
function noteStartupPlayIntent() {
    if (!_startupTiming.waitIntent || _startupTiming.firstFrameMs >= 0) return;
    _startupTiming.waitIntent = false;
    _startupTiming.playAt = monotonicNow();
}
function closeRebuffer(now) {
    if (!(_rebuffer.since > 0)) return;
    const ms = Math.max(0, now - _rebuffer.since);
    _rebuffer.since = 0;
    _rebuffer.totalMs += ms;
    if (ms > _rebuffer.longestMs) _rebuffer.longestMs = ms;
}
function rebufferTotalMs(now) {
    return _rebuffer.totalMs + (_rebuffer.since > 0 ? Math.max(0, now - _rebuffer.since) : 0);
}
window.getPlaybackTimings = function() {
    const now = monotonicNow();
    const ongoing = _rebuffer.since > 0 ? Math.max(0, now - _rebuffer.since) : 0;
    return {
        autoplay: _startupTiming.autoplay,
        manifestMs: _startupTiming.manifestMs,
        firstFragmentMs: _startupTiming.firstFragmentMs,
        firstFrameMs: _startupTiming.firstFrameMs,
        rebufferCount: _rebuffer.count,
        rebufferMs: Math.round(rebufferTotalMs(now)),
        longestRebufferMs: Math.round(Math.max(_rebuffer.longestMs, ongoing)),
        rebuffering: _rebuffer.since > 0,
        sinceLoadMs: _startupTiming.at > 0 ? Math.round(now - _startupTiming.at) : -1,
        // [30차] 첫 장 시간을 재생 요청부터 쟀는가(멈춘 채 실었거나 첫 장 전에 멈춤·정지).
        firstFrameFromPlayIntent: _startupTiming.playAt > 0,
        recoveries: Object.assign({}, _recoveryCounts),
    };
};

function clearStallReportTimer() {
    if (_stallReportTimer) { clearTimeout(_stallReportTimer); _stallReportTimer = null; }
}

function scheduleStallReport() {
    if (_stallReported) {
        // [30차] 같은 재버퍼(보고는 아직 'stalled')를 멈췄다 다시 틀었는데 여전히 굶었다 — 횟수는 그대로, 시계만 다시 연다.
        if (!(_rebuffer.since > 0) && _wantsPlaying && !video.paused && !_suspended) _rebuffer.since = monotonicNow();
        return;
    }
    if (_stallReportTimer) return;
    if (_isSeeking) {
        _pendingStallAfterSeek = true;
        return;
    }
    _stallReportTimer = setTimeout(function() {
        _stallReportTimer = null;
        checkStallNow();
    }, STALL_REPORT_DEBOUNCE_MS);
}

// 디바운스가 끝난 정체 판정 — (감사 0920-P01) v2 자기 시크 유예 끝에서도 이것을 바로 부른다. 예전엔 유예 끝에
//   scheduleStallReport 로 디바운스(400ms)를 한 번 더 기다려 이미 굶은 정체의 로더·보고가 그만큼 늦었다.
function checkStallNow() {
    if (_stallReported) return;
    if (_isSeeking) {
        _pendingStallAfterSeek = true;
        return;
    }
    if (!hls || _suspended || video.paused) return;
    if (video.readyState >= 3) return;
    if (v2DeferStallReport()) return;
    _stallReported = true;
    _rebuffer.count += 1;
    _rebuffer.since = monotonicNow() - STALL_REPORT_DEBOUNCE_MS;   // 디바운스 동안도 이미 멈춰 있었다
    postToSwift('playbackState', { state: 'stalled', readyState: video.readyState });
    v2NoteDisturbance('stall', Date.now());
}

function reportPlaybackResumed() {
    clearStallReportTimer();
    if (!_stallReported) return;
    _stallReported = false;
    closeRebuffer(monotonicNow());
    postToSwift('playbackState', { state: 'playing' });
    v2OnPlaybackResumed();
}

// 보고 없이 상태만 버린다 — 정지/파괴처럼 Swift 쪽이 다른 경로로 이미 정리하는 전이용.
// (여기서 'playing' 을 쏘면 정지된 패인이 재생 중인 것처럼 보고된다.)
function discardStallReport() {
    clearStallReportTimer();
    closeRebuffer(monotonicNow());
    _stallReported = false;
    _pendingStallAfterSeek = false;
}

// ─── [화질 향상 2026-10-04] 업스케일 캔버스 수명 — 지속 <video>·창에 1회만 등록 ──
//   소스 교체(emptied)는 이전 채널의 마지막 프레임을 즉시 지우고, 영상·창 크기 변화는 확대 필요 여부를 다시 본다.
if (video && video.addEventListener) {
    video.addEventListener('emptied', _clearUpscaledFrame);
    video.addEventListener('resize', _reconcileUpscaler);
    video.addEventListener('resize', function() { _fitVideoBox(); }); // [54차] 영상 비율이 바뀌면 고정 상자 배율도 다시
}
if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('resize', _reconcileUpscaler, { passive: true });
}
if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', _reconcileUpscaler);
}

// ─── [Stall Recovery v4] 네이티브 stall 감지 리스너 — 지속 <video> 에 1회만 등록 ──
//   loadSource 는 STAGE-4 reload / 채널 스왑마다 재호출되므로 여기서 등록해 리스너 누적 방지.
//   핸들러 본문은 모듈 글로벌(hls/_waitingTimer/_stall*/_isSeeking/_lastCT…)만 참조하므로
//   등록 시점의 hls(=null)에 무관하게 이벤트 발생 시점의 현재 값을 읽는다.
video.addEventListener('waiting', function() {
    releaseFallbackCatchup('mediaWaiting');
    skipTinyBufferHole('waiting');   // [작은 구멍 2026-12-18] 0.5초 이하 구멍 앞에서 굶었으면 바로 건넌다(아래 보고·복구는 그대로)
    // [Rebuffer 신호 2026-07-26] Swift PID 에 '지금 굶었다' 를 알린다 (디바운스 후 재검증).
    scheduleStallReport();
    if (_waitingTimer) clearTimeout(_waitingTimer);
    _waitingTimer = setTimeout(function() {
        _waitingTimer = null;
        if (!hls || video.paused) return;
        if (video.readyState <= 2) {
            triggerStallRecovery('waiting:readyState=' + video.readyState);
        }
    }, WAITING_TIMEOUT_MS);
});
// [잔여수정 2026-08-12 STALL-7] 'seeked' 가 오지 않는 seek 의 유일한 탈출구.
//   (전역 `_seekGuardTimer` 선언부에 결함 설명, `SEEK_GUARD_TIMEOUT_MS` 선언부에 값의 근거.)
function armSeekGuard(generation) {
    if (_seekGuardTimer) clearTimeout(_seekGuardTimer);
    const guardedGeneration = generation == null ? _seekGeneration : generation;
    _seekGuardTimer = setTimeout(function() {
        _seekGuardTimer = null;
        if (guardedGeneration !== _seekGeneration) return;
        // 이미 정상적으로 풀렸으면(정상 'seeked' 또는 seekByDriftMs 의 400ms 해제) 무소식.
        if (!_isSeeking) return;
        finishSeek(guardedGeneration);
        if (reloadIfResyncMisplaced()) return;   // 2초 확인 때 아직 새 구간이 없던 복귀 시크를 한 번 더 본다
        // 무신호로 삼키지 않는다 — 이 패인은 방금까지 자가복구 3종이 침묵한 상태였다.
        postPlaybackDiagnostic('error', Object.assign(playbackDiagnosticFields(), nativeSeekDiagnosticFields('timeout'), {
            fatal: false, recoverable: true, type: 'SEEK_NEVER_COMPLETED',
            details: "'seeked' did not arrive within " + SEEK_GUARD_TIMEOUT_MS + 'ms',
        }));
    }, SEEK_GUARD_TIMEOUT_MS);
}
function clearSeekGuard() {
    if (_seekGuardTimer) { clearTimeout(_seekGuardTimer); _seekGuardTimer = null; }
}
video.addEventListener('seeking', function() {
    releaseFallbackCatchup('mediaSeeking');
    if (_programmaticSeekGeneration === _seekGeneration && _isSeeking) {
        _programmaticSeekGeneration = 0;
        armSeekGuard(_seekGeneration);
    } else {
        beginSeek();
    }
    v2OnSeeking();
});
video.addEventListener('seeked', function() {
    // 이전 seek의 queued 이벤트가 더 최신 seek를 200ms 뒤 조기 해제하지 못하게 한다.
    if (video.seeking) return;
    scheduleSeekRelease(_seekGeneration, 200);
});
video.addEventListener('playing', function() {
    // play가 큐에 넣은 native event보다 pause/stop이 먼저 실행될 수 있다. native event는
    // 현재 transport 의도를 소유하지 않으며, stale이면 상태/재버퍼 신호를 건드리지 않는다.
    if (_suspended || video.paused || !_wantsPlaying) return;
    // 최신 WebKit은 playing보다 강한 실제 합성 증거인 requestVideoFrameCallback을 쓴다.
    // 미지원 런타임에서만 이 이벤트가 첫 프레임 확인의 폴백이다.
    if (!video.requestVideoFrameCallback) confirmRenderedFrame();
    // [잔여수정 2026-08-12 STALL-1] 실제로 재생 중이라는 네이티브 사실 = 재생 의도도 참이다.
    //   (attemptFirstPlay 성공 콜백과 이중으로 세우는 이유는 위 `_hasEverPlayed` 와 같다 —
    //    Swift `play()`/리싱크 등 다른 경로로 먼저 재생이 성사된 세션도 덮어야 한다.)
    _wantsPlaying = true;
    _pausedWhileWantingPlayAt = 0;
    // [Rebuffer 신호 2026-07-26] 재버퍼 종료 — Swift 가 쿨다운(12s, 상한 1.03x)을 걸고 PID 재개.
    reportPlaybackResumed();
    if (_waitingTimer) { clearTimeout(_waitingTimer); _waitingTimer = null; }
    if (_stallResetTimer) clearTimeout(_stallResetTimer);
    const playingStartedAt = Date.now();
    const startCT = video.currentTime;
    _stallResetTimer = setTimeout(function() {
        const elapsed = (Date.now() - playingStartedAt) / 1000;
        const ctProgressed = video.currentTime - startCT;
        if (elapsed >= 5 && ctProgressed >= 4) {
            _stallStage = 0;
            _stallAttempts = 0;
            _stallRecoveryHistory = [];
            pruneReloadHistory(Date.now());
            _fatalRecoveryHistory = [];
            _consecutiveFatalRecoveries = 0;
        }
        _stallResetTimer = null;
    }, STALL_RESET_MS);
});

// [HEVC 2026-11-22] 미디어 요소 디코드 오류(3 DECODE · 4 SRC_NOT_SUPPORTED) — hls.js 는 이 이벤트를 듣지 않는다.
//   HEVC 를 재생 중이었으면 이 페이지에서 HEVC 를 끄고 H.264 로 간다(복구 자체는 이어지는 hls.js 오류 처리가 맡는다).
video.addEventListener('error', function() {
    const code = video.error && video.error.code;
    if (code === 3 || code === 4) noteHevcPlaybackFailure('mediaError' + code);
});
// [HEVC 2026-11-22] 페이지가 뜰 때 한 번 — 첫 매니페스트보다 늦으면 결과가 나온 뒤 적용한다.
probeHevcSupport();

// ─── Swift에서 호출 가능한 API 알림 ─────────────────────
postToSwift('ready', {
    hlsSupported: typeof Hls !== 'undefined' && Hls.isSupported(),
    pageGen: (typeof window.__cviewPageGen === 'number' ? window.__cviewPageGen : 0)
});
