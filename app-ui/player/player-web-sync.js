// 재생 페이지(player.html) — matchWeb 버퍼 페이싱 따라잡기·복귀 측정·정밀 타이머 조정·지연 추적.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// ─── [웹 지연 맞춤 2026-11-12] 치지직 웹과 같은 LL-HLS·따라잡기 ───
//   근거: chzzk.naver.com glive 번들(index-cg6y1ITV.js · player-vendor--LFjXL31.js, 2026-11-12)과 실행 중 hls 인스턴스 설정.
//     · hls.js 1.6.13-alpha.17(네이버 포크), LLHLS 재생목록을 lowLatencyMode 로 받는다(파트 ≈1.0s, PART-HOLD-BACK 3.05s).
//     · liveSyncDuration 2(LL 끝 기준), liveSyncOnStallIncrease 1, liveMaxLatencyDuration 없음, maxBufferLength 30.
//     · 따라잡기는 지연이 아니라 **전방 버퍼**로 정한다: 라이브 구간(seekable 끝 − 재생 위치 < 20s)에서
//       배속 1 이고 전방 버퍼 > 4s 가 3s 넘게 이어지면 1.03, 1.03 이고 ≤ 2s 가 3s 넘게 이어지면 1. 늦추기는 없다.
//       끊김·불건전 조각 뒤 30s 동안은 따라잡지 않는다(1.03 이면 1 로).
//   그래서 웹은 시작한 자리(LL 끝 − 2s 근처)에서 그대로 재생하고, 끊김으로 밀린 만큼은 버퍼가 4s 를 넘을 때만
//   천천히 회수한다. 이 섹션은 그 규칙을 그대로 옮긴다 — Rust 컨트롤러(WEB_MATCH_HLSJS, buffer_paced)는
//   배속을 건드리지 않고 목표 자리(시작·복귀·리싱크)와 큰 어긋남 안전망만 맡는다.
//   ⚠ 사용자 배속(setRate 로 1 이 아닌 값)이 있으면 손대지 않는다 — 웹의 `_isUserCustomRate` 와 같다.
const WEB_CATCHUP_RATE = 1.03;            // 웹 maxLiveSyncPlaybackRate
const WEB_CATCHUP_START_BUFFER_S = 4;     // 웹 maxLiveSyncBufferLength
const WEB_CATCHUP_STOP_BUFFER_S = 2;      // 웹 minLiveSyncBufferLength
const WEB_CATCHUP_HOLD_MS = 3000;         // 웹 minDurationToRetainAfterLiveSync / AfterCatchup
const WEB_LIVE_RANGE_S = 20;              // 웹 explictInLiveRange
const WEB_UNHEALTHY_SKIP_MS = 30000;      // 웹 unhealthyWindowMs
const WEB_CATCHUP_TICK_MS = 250;
let _webLl = webLlFreshSession(false);
let _webCatchupRate = 0;                  // 웹 규칙이 건 배속(0 = 걸지 않음)
let _webRateChangedAt = 0;
let _webSkipUntil = 0;
let _webLastTick = 0;
// [백그라운드 지연 2026-11-25] **복귀 보정.** 가려진 창이 다시 보일 때 WebKit 은 영상 레이어를 다시 붙이며 재생 시계를
//   0.4~0.65초 멈칫한다(Tart VM 실측: 복귀 뒤 2초 동안 currentTime 이 1.3~1.4초만 진행, seeking·waiting 없음, 디코드
//   프레임은 계속 증가 — 수정 전 코드에서도 같았다). 웹 규칙(전방 버퍼 4초 초과 때만 1.03배)으로는 버퍼가 얇으면 이 손실이
//   그대로 남아 복귀 뒤 웹보다 그만큼 늦었다. 그래서 복귀 뒤 2.5초 동안 실제로 잃은 시간을 재고, 0.15초가 넘으면 그만큼만
//   1.03배로 되찾는다(최대 30초, 전방 버퍼 1.5초 이하가 되면 멈춤). 끊김·시크·다시 가려짐이면 그만둔다 — 그건 웹 규칙 몫이다.
const WEB_RETURN_MEASURE_MS = 2500;
const WEB_RETURN_MIN_LOST_S = 0.15;
const WEB_RETURN_MAX_MS = 30000;
const WEB_RETURN_MIN_BUFFER_S = 1.5;
let _webReturn = null;   // { at, ct, rate, until, owns }
function webReturnArm() {
    _webReturn = (_webLl.requested && hls && !video.paused && !_suspended && !_timeshiftMode)
        ? { at: Date.now(), ct: video.currentTime, rate: video.playbackRate, until: 0, owns: false } : null;
}
function webReturnCancel(reason) {
    const r = _webReturn;
    _webReturn = null;
    if (r && r.owns) releaseWebCatchup(reason);
}
// 웹 따라잡기 틱 안에서 복귀 보정을 돈다. 참이면 이번 틱의 배속은 복귀 보정이 정했다.
function webReturnTick(now, ahead) {
    const r = _webReturn;
    if (!r) return false;
    if (!r.until) {
        if (now - r.at < WEB_RETURN_MEASURE_MS) return false;
        const lost = (now - r.at) / 1000 * r.rate - (video.currentTime - r.ct);
        runtimeDiagnostic('latency_return_lag', 'debug', {lostSeconds: lost});
        if (!(lost > WEB_RETURN_MIN_LOST_S)) { _webReturn = null; return false; }
        r.until = now + Math.min(WEB_RETURN_MAX_MS, lost / (WEB_CATCHUP_RATE - 1) * 1000);
        r.lost = lost;
    }
    if (now >= r.until || ahead <= WEB_RETURN_MIN_BUFFER_S) {
        webReturnCancel('returnDone');
        return false;
    }
    if (r.owns) {
        // 다른 주체가 배속을 바꿨으면 손을 뗀다.
        if (Math.abs(video.playbackRate - WEB_CATCHUP_RATE) > 0.001) { _webCatchupRate = 0; _webReturn = null; return false; }
        return true;
    }
    if (_webCatchupRate > 0) return false;                  // 웹 규칙이 이미 1.03배로 되찾는 중
    if (Math.abs(video.playbackRate - 1.0) > 0.001) return false;
    r.owns = true;
    _webCatchupRate = WEB_CATCHUP_RATE;
    _webRateChangedAt = now;
    video.playbackRate = WEB_CATCHUP_RATE;
    runtimeDiagnostic('latency_catchup_changed', 'debug', {
        reason: 'web:returnLag', playbackRate: video.playbackRate, bufferAhead: ahead, lostSeconds: r.lost,
    });
    return true;
}
function webLlFreshSession(requested) {
    return { requested: !!requested, partTarget: 0, startAdjusted: false };
}
// 웹식으로 실을 세션인가 — 기본 프리셋 "웹과 같게"(webParity). 되감기(timeshift)·다른 프리셋은 종전 그대로.
function webLlEligible() {
    return currentProfile === 'webParity' && !_timeshiftMode;
}
function webLlActive() { return _webLl.requested && _webLl.partTarget > 0; }
function webLlOnLevelUpdated(det) {
    if (!_webLl.requested || !det) return;
    _webLl.partTarget = (typeof det.partTarget === 'number' && det.partTarget > 0) ? det.partTarget : 0;
    if (!det.fragments || !det.fragments.length || v2Active()) return;
    // LL 에서는 FRAG_BUFFERED 가 파트 단위라 세그먼트 길이는 재생목록에서 모은다(v2 와 같은 고수위 방식).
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
    // 가려진 채 시작했으면 세그먼트 길이를 알게 된 지금 안정 목표를 건다.
    if (webStabilityMode()) {
        webOnVisibilityChange();
        // 아직 첫 프레임 전이면 그 자리(끝 − 목표)에서 로드를 다시 시작한다 — 웹 자리에서 시작했다가 LL 을 끄면
        //   다음 세그먼트가 완성될 때까지 한 번 끊긴다.
        if (!_suspended && !_webLl.startAdjusted && !_hasEverPlayed && hls && Number.isFinite(det.edge)) {
            _webLl.startAdjusted = true;
            const pos = det.edge - (hls.targetLatency || 0);
            if (pos > 0) { try { hls.startLoad(pos); } catch (e) {} }
        }
    }
}
// [웹 지연 맞춤 2026-11-12] **가려진 창**: WebKit 은 숨은 페이지의 타이머를 점점 느리게 돌려 LL 파트 갱신(≈1s)을
//   제때 못 한다. 실측(2026-11-12, 4.17s 세그먼트 채널): 가려진 지 2분 20초 뒤 끊기기 시작했고, 끊김마다 hls.js 가
//   liveSyncPosition(끝 − 2s)으로 다시 붙어 얇은 버퍼에서 또 끊기는 고리가 30초 넘게 이어졌다(처음부터 가려진 채
//   열면 4분에 3회·40초). 가려진 창에서는 화면을 웹과 맞춰 볼 수 없고 소리만 이어지면 되므로 **안정 우선**으로 돈다:
//   LL 을 끄고(세그먼트 단위·비블로킹 재로드), hls.js 목표(끊김 뒤 다시 붙는 자리)를 세그먼트 + 1s 아래로 내리지 않는다.
//   재생 위치를 일부러 옮기지는 않는다. 다시 보이면 LL·원래 목표로 되돌리고, visibilitychange 의 forceLiveResync 가
//   웹 자리(끝 − 2s)로 옮긴다. Rust 에는 계속 파트 길이를 보고해 컨트롤러 목표(복귀 자리)는 웹 값을 유지한다.
// [LL 긴 세그먼트 2026-11-13] 4.17s 세그먼트 채널에 두었던 "긴 세그먼트 안정 우선"(LL 끔, 세그먼트 + 1s) 분기는 없앴다.
//   같은 채널을 웹(네이버 hls.js 1.6.13)과 앱(1.7.4-cview)에 나란히 틀고 hls.js 이벤트·프록시 요청을 모두 기록해 보니
//   요청 흐름(블로킹 재로드 ≈1.0s 주기, 새 파트 즉시 로드, 화질별 MSN 차이는 렌디션 리포트로 처리)은 웹과 같았고, 끊김은
//   hls.js 1.7 의 LL 파트 로드가 **세그먼트 경계에서 다음 조각을 고르지 못하고 멈추는 것**이었다 — 세그먼트 꼬리 파트가
//   짧거나(0.03~0.17s) 버퍼 끝이 파트 끝보다 몇 ms 모자라면 fragment-tracker(0.2s 여유)는 그 세그먼트를 "다 받음"으로 보고,
//   반복 로드 판정이 로드를 막아 그 파트가 재생목록에서 빠질 때까지(≈12s) 아무것도 받지 않았다. 2s 세그먼트는 꼬리 파트가
//   없어(1s × 2) 거의 걸리지 않는다. 포크 패치 0005(loadUnbufferedTailParts, 아래 hls 설정)로 고쳤다.
//   → 키(10초 앞으로)가 seekable 끝 − 0.5s(LL 끝 바로 앞)로 잘려 전방 버퍼가 0.6s 로 줄던 것도 라이브 목표 자리로 가게 했다
//   (ml-watch·viewer-extras).
//   가려진 창의 안정 우선은 그대로 둔다(WebKit 타이머 감속은 세그먼트 길이와 무관하다).
// 안정 우선으로 돌 때인가 — 가려진 창인데 정밀 타이머(bg-timers.js)를 쓸 수 없을 때.
// [백그라운드 지연 2026-11-25] 가려진 창도 보이는 창과 똑같이(LL·웹 목표·웹 따라잡기) 돈다. 위 주석의 끊김은
//   WebKit 이 숨은 페이지의 DOM 타이머를 1초 경계로 모아 hls.js 의 LL 일정(100ms 틱·파트 재로드 예약·setTimeout 0)이
//   1초씩 밀려서였다(Tart VM 실측 250ms 타이머 → ≈1000ms). 이제 가려진 재생 중에는 bg-timers.js 가 이 페이지의
//   타이머를 Worker 로 돌려 제때 쏜다. 그래서 숨김 동안 지연이 웹 목표에 머물고, 돌아올 때 LL 전환·점프도 없다.
//   Worker 를 만들 수 없는 문서에서만 종전 안정 우선(LL 끔·세그먼트 + 1초)으로 돈다.
function webStabilityMode() {
    return _webLl.requested && document.hidden && !bgTimersPrecise();
}
function webHiddenFloor() {
    if (!webStabilityMode() || _fragDurations.length < 3) return 0;
    const d = fragDurationMedian();
    return (d > 0.1 && d < 30) ? d + STRUCTURAL_TARGET_MARGIN_S : 0;
}
function webHiddenAdjustedTarget(target) {
    return Math.max(target, webHiddenFloor());
}
function webOnVisibilityChange() {
    if (!_webLl.requested || !hls) return;
    const ll = !webStabilityMode();
    if (hls.lowLatencyMode !== ll) {
        try { hls.lowLatencyMode = ll; } catch (e) {}
        runtimeDiagnostic('web_ll_mode', 'debug', {lowLatencyMode: ll});
    }
    const cfg = PROFILES[currentProfile] || PROFILES.lowLatency;
    const base = _controllerTarget > 0 ? _controllerTarget : cfg.liveSyncDuration;
    const next = webHiddenAdjustedTarget(base);
    if (Math.abs((hls.targetLatency || 0) - next) > 0.001) {
        try { hls.targetLatency = next; } catch (e) {}
    }
}
function webNoteUnhealthy(reason) {
    if (!_webLl.requested) return;
    _webReturn = null;
    _webSkipUntil = Date.now() + WEB_UNHEALTHY_SKIP_MS;
    releaseWebCatchup(reason || 'unhealthy');
}
function releaseWebCatchup(reason) {
    if (!(_webCatchupRate > 0)) return;
    const owned = _webCatchupRate;
    _webCatchupRate = 0;
    _webRateChangedAt = Date.now();
    // 다른 주체가 이미 바꾼 배속은 덮지 않는다.
    if (Math.abs(video.playbackRate - owned) < 0.001) video.playbackRate = 1.0;
    runtimeDiagnostic('latency_catchup_changed', 'debug', {reason: 'web:' + reason, playbackRate: video.playbackRate});
}
function webForwardBuffer() {
    const range = bufferedRangeContaining(video.currentTime);
    return range ? Math.max(0, range.end - video.currentTime) : 0;
}
function webCatchupTick(force) {
    if (!_webLl.requested || !hls || !video || v2OwnsLatency()) return;
    const now = Date.now();
    if (!force && now - _webLastTick < WEB_CATCHUP_TICK_MS) return;
    _webLastTick = now;
    if (Math.abs(_requestedPlaybackRate - 1.0) > 0.001) return;   // 사용자 배속
    if (video.paused || video.seeking || _isSeeking || _recoveryInFlight || _suspended ||
        (document.hidden && !bgTimersActive()) ||
        !_liveLatencyCorrectionEnabled || _timeshiftMode) {
        if (_webReturn && (video.seeking || _isSeeking || document.hidden || video.paused)) webReturnCancel('inactive');
        releaseWebCatchup('inactive');
        return;
    }
    if (now < _webSkipUntil) { releaseWebCatchup('unhealthy'); return; }
    if (video.seekable && video.seekable.length > 0) {
        const se = video.seekable.end(video.seekable.length - 1);
        if (!(se - video.currentTime < WEB_LIVE_RANGE_S)) { releaseWebCatchup('outsideLiveRange'); return; }
    }
    const ahead = webForwardBuffer();
    if (webReturnTick(now, ahead)) return;
    const held = now - _webRateChangedAt > WEB_CATCHUP_HOLD_MS;
    if (_webCatchupRate > 0) {
        // 다른 주체(컨트롤러 1.0 복원·사용자)가 배속을 바꿨으면 손을 뗀다.
        if (Math.abs(video.playbackRate - _webCatchupRate) > 0.001) {
            _webCatchupRate = 0;
            _webRateChangedAt = now;
            return;
        }
        if (ahead <= WEB_CATCHUP_STOP_BUFFER_S && held) releaseWebCatchup('bufferLow');
        return;
    }
    if (Math.abs(video.playbackRate - 1.0) > 0.001) return;
    if (ahead > WEB_CATCHUP_START_BUFFER_S && held) {
        _webCatchupRate = WEB_CATCHUP_RATE;
        _webRateChangedAt = now;
        video.playbackRate = WEB_CATCHUP_RATE;
        runtimeDiagnostic('latency_catchup_changed', 'debug', {
            reason: 'web:bufferHigh', playbackRate: video.playbackRate, bufferAhead: ahead,
            latencySeconds: hls.latency,
        });
    }
}
video.addEventListener('timeupdate', function() { webCatchupTick(false); });
// 진짜 끊김(재생 의도가 있는데 데이터가 모자라 멈춤)은 웹처럼 따라잡기를 30s 쉬게 한다.
video.addEventListener('waiting', function() {
    if (!_isSeeking && !video.seeking && _wantsPlaying && _hasEverPlayed) webNoteUnhealthy('waiting');
});

// ─── [백그라운드 지연 2026-11-25] 가려진 재생 중 정밀 타이머 ───
//   bg-timers.js 가 이 페이지의 모든 타이머를 소유한다. 정밀 모드(Worker 타이머)는 **가려진 채 실제로 재생 중일 때만**
//   켠다 — 정지·일시정지(사용자·WebKit 가 소리 없는 영상을 멈춤)·로딩 정지(멀티라이브 디코드 예산 등)·소스 없음이면
//   원래 타이머(가려진 페이지에서는 1초 정렬)로 두어 그 절감을 그대로 남긴다. 판정은 가시성·재생/정지·정지/재개·
//   파괴 때 하고, `timeupdate`(재생 중 초당 4회)에서도 값싸게 다시 본다.
function bgTimersPrecise() {
    const t = window.__cviewBgTimers;
    return !!(t && t.available());
}
function bgTimersActive() {
    const t = window.__cviewBgTimers;
    return !!(t && t.active());
}
let _bgTimersFallbackApplied = false;
function bgTimersReconcile() {
    const t = window.__cviewBgTimers;
    if (!t) return;
    const want = document.hidden && !!hls && !_suspended && _wantsPlaying && !video.paused;
    if (!want) _bgTimersFallbackApplied = false;
    if (want === t.active()) return;
    // [30차] Worker 를 쓸 수 없는 문서(만들기 실패·실행 중 죽음)에서는 다시 묻지 않는다 — 예전엔 가려진 재생 중 timeupdate
    //   (초당 4번)마다 setActive 실패 → webOnVisibilityChange 를 되풀이했다. 안정 우선 전환은 한 번 가려진 재생 구간에 한 번이면
    //   된다(멈춤·정지·다시 보임으로 구간이 끝나면 다시 한다).
    if (want && !t.available()) {
        if (!_bgTimersFallbackApplied) { _bgTimersFallbackApplied = true; webOnVisibilityChange(); }
        return;
    }
    const on = t.setActive(want);
    if (want && !on) { _bgTimersFallbackApplied = true; webOnVisibilityChange(); }   // Worker 를 못 만들었다 — 안정 우선으로 내린다.
}
video.addEventListener('timeupdate', bgTimersReconcile);
video.addEventListener('pause', bgTimersReconcile);
video.addEventListener('emptied', bgTimersReconcile);

// ─── [백그라운드 지연 계측 2026-11-25] 라이브 끝과의 거리·배속을 초마다 기록 ───
//   디버그 로그(설정 "디버그 로그" 또는 CVIEW_DEBUG_LOG=1)가 켜진 세션에서만 앱이 `setLatencyTrace(true)` 를 부른다.
//   꺼져 있으면 이 섹션은 리스너 하나가 null 을 보고 돌아갈 뿐이다. 표본은 `timeupdate`(미디어 시계, DOM 타이머 정렬을
//   받지 않음)에서 1초 간격으로 뽑아 가려진 창에서도 같은 간격으로 남는다. 벽시계 지연 `wall` = Date.now() − hls.playingDate
//   — 치지직 웹 측정과 같은 식이라 같은 기계 시계로 앱·웹을 바로 비교할 수 있다.
//   `gap` 은 지난 표본 뒤 250ms 간격 타이머가 실제로 잰 가장 긴 간격(ms) — 숨은 페이지 타이머 감속을 보여 준다.
let _latencyTrace = null;
function setLatencyTrace(on) {
    if (!on) {
        if (_latencyTrace) clearInterval(_latencyTrace.probe);
        _latencyTrace = null;
        return;
    }
    if (_latencyTrace) return;
    const tr = { last: 0, probeAt: performance.now(), gap: 0, waits: 0, seeks: 0, probe: 0 };
    tr.probe = setInterval(function() {
        const n = performance.now();
        if (n - tr.probeAt > tr.gap) tr.gap = n - tr.probeAt;
        tr.probeAt = n;
    }, 250);
    _latencyTrace = tr;
}
function latencyTraceSample() {
    const tr = _latencyTrace;
    if (!tr || !hls || !video) return;
    const now = Date.now();
    if (now - tr.last < 1000) return;
    tr.last = now;
    const pd = hls.playingDate;
    const r3 = function(v) { return (typeof v === 'number' && isFinite(v)) ? Math.round(v * 1000) / 1000 : null; };
    let edge = null;
    if (video.seekable && video.seekable.length > 0) edge = video.seekable.end(video.seekable.length - 1) - video.currentTime;
    postToSwift('latencyTrace', {
        t: now,
        hidden: document.hidden ? 1 : 0,
        wall: r3(pd ? (now - pd.getTime()) / 1000 : null),
        latency: r3(hls.latency),
        target: r3(hls.targetLatency),
        ahead: r3(webForwardBuffer()),
        edge: r3(edge),
        rate: r3(video.playbackRate),
        ll: hls.lowLatencyMode ? 1 : 0,
        waits: tr.waits,
        seeks: tr.seeks,
        ct: r3(video.currentTime),
        frames: (video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : null),
        gap: Math.round(tr.gap),
        bgTimers: (typeof bgTimersActive === 'function' && bgTimersActive()) ? 1 : 0,
    });
    tr.gap = 0;
}
video.addEventListener('timeupdate', latencyTraceSample);
video.addEventListener('waiting', function() { if (_latencyTrace) _latencyTrace.waits++; });
video.addEventListener('seeking', function() { if (_latencyTrace) _latencyTrace.seeks++; });
// 시크가 끼면 복귀 손실을 잴 수 없다(위치가 옮겨졌다) — 복귀 보정을 그만둔다.
video.addEventListener('seeking', function() { if (_webReturn) webReturnCancel('seek'); });
