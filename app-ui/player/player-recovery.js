// 재생 페이지(player.html) — 끊김(stall) 복구 단계·무신호 정지 자가복구·currentTime 감시.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// [Stall Recovery v3 / 2026-05-10] 강화 단일 state machine.
//
// 핵심 안전 장치:
//   • _recoveryInFlight 플래그 — 복구 진행 중 새 트리거 차단.
//   • 버퍼 분석 — video.buffered 에 실제 데이터 있는 위치만 seek.
//   • STAGE 4 윈도우 cooldown — 60s 안에 3회 초과 시 fatalError.
//   • currentTime 진행 polling — hls.js 이벤트 미발화 케이스 감지.
//
// [잔여수정 2026-08-12 STALL-8] **반환값 계약**: 이 트리거가 실제로 복구를 착수했으면
//   (= `_recoveryInFlight` 를 세웠으면) true, 게이트에 걸려 드롭됐으면 false 를 돌려준다.
//   CT 모니터가 자기 시계(`_lastCTChangeAt`)를 언제 소비할지 판단하는 데 쓴다 — 드롭된
//   트리거에도 시계를 리셋하면 재감지가 통째로 6초 밀린다.
//   ⚠ 다른 호출부(ERROR 핸들러 :bufferStalledError 계열, 'waiting' 리스너)는 반환값을
//     쓰지 않는다. 이 계약을 바꾸면 CT 모니터의 재시도 간격이 조용히 6s 로 되돌아간다.
// [작은 구멍 2026-12-18] 재생 위치 바로 앞의 maxBufferHole(0.5초) 이하 구멍은 멈추기 전에 건너뛴다. 렌디션이 바뀌는 경계
//   (1080p 마지막 조각 끝 124.011 ↔ 360p 첫 조각 시작 124.104)에 0.09초 구멍이 생기면, hls.js gap-controller 는 재생 위치의 조각을
//   추적표에서 못 찾을 때(appendedFragAtPosition 없음) 건너뛰기 대신 넛지를 highBufferWatchdogPeriod(2초) 뒤에야 걸어 약 2초
//   멈췄다(0.4.33 05:26:52.5 → 54.5 bufferNudgeOnStall). 'waiting'·조각 붙음·bufferStalledError·CT 감시에서 부른다.
//   재생 중인 구간 끝까지 0.1초 넘게 남았으면 손대지 않는다.
const TINY_HOLE_EDGE_S = 0.1;
const TINY_HOLE_LANDING_PAD_S = 0.05;
function skipTinyBufferHole(reason) {
    if (!hls || _suspended || !_wantsPlaying || video.paused || video.seeking || _isSeeking) return false;
    const maxHole = Number(hls.config && hls.config.maxBufferHole) || 0;
    if (!(maxHole > 0)) return false;
    const ct = video.currentTime;
    const ranges = video.buffered;
    let next = Infinity;
    try {
        for (let i = 0; i < ranges.length; i++) {
            const start = ranges.start(i);
            const end = ranges.end(i);
            if (ct >= start && ct < end - TINY_HOLE_EDGE_S) return false;   // 재생 중인 구간에 아직 여유가 있다
            if (start > ct && start < next) next = start;
        }
    } catch (e) { return false; }
    const gap = next - ct;
    if (!(gap > 0 && gap <= maxHole)) return false;
    runtimeDiagnostic('tiny_hole_skip', 'debug', Object.assign(positionDiagnosticFields(), {
        reason: reason, holeStart: ct, holeEnd: next, holeSeconds: gap,
    }));
    return performPlaybackSeek(next + TINY_HOLE_LANDING_PAD_S, 'tinyHole');
}

// [버퍼 안 시계 정지 2026-12-18] 새 MSE 로 시작(콜드·재개 다시 싣기)한 뒤 첫 프레임은 그렸는데 WebKit 재생 시계가 가지 않는 정지.
//   앞 버퍼 한 구간(약 5초)·readyState 4·paused false 인데 currentTime 이 멈추고 hls.js 는 비치명 bufferStalledError 만 낸다
//   (0.4.33 새 시작 101건 중 6건). 누구도 손대지 않아 12~13초 뒤 v2 지연 한도(16초)의 라이브 점프가 풀어 줄 때까지 멈췄다:
//   · gap-controller 는 버퍼 구간이 둘 이상이거나 다음 구간(nextStart)이 있을 때만 넛지한다 — 한 구간 안 정지는 보고만 한다
//     (1.7.5 _tryFixBufferStall 도 같다. 아래 highBufferWatchdogPeriod 설정 주석의 '유일 복구는 _tryNudgeBuffer' 는 이 경우 성립하지 않는다).
//   · CT 감시(triggerStallRecovery)는 앞 버퍼 1초 넘고 readyState ≥ 3 이면 정지로 보지 않는다(일부러 — keepAlive 오탐 방지).
//   · confirmRenderedFrame 은 첫 프레임(rVFC)을 이미 받아 통과했다.
//   bufferStalledError(비치명)가 그 조건이면 ① 버퍼 안 0.05초 앞으로 시크 → 2초 뒤에도 시계·디코드 프레임이 그대로면 ② 한 번 더 →
//   그래도면 ③ recoverMediaError(MSE 재부착) + 그 자리에서 다시 받기·재생. 작은 시크로 풀린다는 것은 추정이라 단계를 둔다.
//   원인 확정용으로 각 단계 진단(in_buffer_clock_stall)에 디코드 바이트(webkitVideo/AudioDecodedByteCount)·프레임 변화량을 남긴다.
//   같은 소스(_loaderEpoch)에서 3번까지. 작은 구멍(skipTinyBufferHole — 구간 끝 0.1초 안)·CT 감시(앞 버퍼 1초 이하)와 겹치지 않는다.
// [가림 중 시계 정지 2026-12-18] 0.4.34 실측: 단독 시청 패인(소리 켬·1080p)이 창이 가려진 동안 약 23초 소리·화면이 멈췄다 —
//   currentTime 은 그대로인데 버퍼는 늘고, bufferStalledError·waiting 보고가 없어 위 단계 복구가 시작되지 않았고
//   (게다가 '보임' 조건이 막았다) 16초 지연 한도 점프도 풀지 못했다. 그래서
//   · CT 감시도 시작한다 — currentTime 이 3초 넘게 그대로 && 같은 구간 앞 버퍼 1초 넘음 && 재생 의도·!paused·!seeking·
//     !_suspended·playbackRate > 0. 프레임(rVFC·디코드 프레임)은 가린 WebKit 에서 멈출 수 있어 판정에 쓰지 않는다.
//   · 가려져도 소리 나는 패인(음소거 아님·볼륨 > 0)은 본다. 가림·음소거 패인은 화면 밖 절약으로 일부러 멈출 수 있어 손대지 않는다.
//   · ③ recoverMediaError 뒤에도 그대로면(또는 같은 소스에서 3번을 다 쓰고 또 멈추면 — CT 감시만) 진단을 남기고
//     기존 전체 재로드(triggerStallRecovery 4단계 — 60초 3번 예산, 넘으면 STALL_RECOVERY_EXHAUSTED 로 앱 재연결)로 넘긴다.
// [시작 확인 2026-12-19] 멈춘 시작 5건(1.0.1)은 모두 첫 장의 자리에서 시계가 한 번도 가지 않았고 bufferStalledError 는 1.2~1.5초
//   뒤에야 왔다. 정상 시작은 첫 장 뒤 0.3초 안에 움직였다 — 첫 장을 확인하고 0.6초 뒤에도 그 자리면 보고를 기다리지 않고 복구한다.
const CLOCK_START_CHECK_MS = 600;
const CLOCK_START_MOVED_S = 0.02;
const CLOCK_STALL_CHECK_MS = 2000;
const CLOCK_STALL_CT_MS = 3000;
const CLOCK_STALL_SEEK_S = 0.05;
const CLOCK_STALL_MIN_AHEAD_S = 1;
const CLOCK_STALL_MAX_PER_SOURCE = 3;
const CLOCK_STALL_FORGET_MS = 300000;   // 이만큼 정지 없이 지나면 횟수를 다시 센다 — 몇 시간 보는 동안 네 번째부터 바로 전체 재로드되지 않게
let _clockStartTimer = 0;
let _clockStall = null;            // { epoch, hls, stage, from, sample, timer }
let _clockStallEpoch = -1;
let _clockStallCount = 0;
let _clockStallEndedAt = 0;
let _clockStallCapNoted = false;   // 'capped' 진단은 소스마다 한 번(bufferStalledError 는 자주 온다)
function clockStallSample() {
    let frames = NaN;
    try { if (video.getVideoPlaybackQuality) frames = video.getVideoPlaybackQuality().totalVideoFrames; } catch (e) {}
    return { ct: video.currentTime, frames: frames, at: monotonicNow(),
        videoBytes: Number(video.webkitVideoDecodedByteCount), audioBytes: Number(video.webkitAudioDecodedByteCount) };
}
function clockStallDelta(sample) {
    const now = clockStallSample();
    const delta = function(a, b) { return Number.isFinite(a) && Number.isFinite(b) ? a - b : undefined; };
    return { ctDelta: now.ct - sample.ct, framesDelta: delta(now.frames, sample.frames),
        videoDecodedBytesDelta: delta(now.videoBytes, sample.videoBytes),
        audioDecodedBytesDelta: delta(now.audioBytes, sample.audioBytes), elapsedMs: Math.round(now.at - sample.at) };
}
/** 소리가 나는 패인인가 — 가려져도 시계 정지를 본다(가림·음소거 패인은 화면 밖 절약으로 일부러 멈출 수 있다). */
function clockStallAudible() {
    return !video.muted && video.volume > 0;
}
/** 버퍼 안에서 시계만 멈춘 상태인가 — 재생 의도·(보임 또는 소리 남)·배속 > 0·데이터 충분·재생 위치를 담은 구간이 1초 넘게 남음. */
function inBufferClockStalled() {
    if (!hls || _suspended || !_wantsPlaying || video.paused || video.seeking || _isSeeking || _recoveryInFlight ||
        (isSurfaceHidden() && !clockStallAudible()) || !(video.playbackRate > 0) || video.readyState < 3) return false;
    const range = bufferedRangeContaining(video.currentTime, 0);
    return !!range && range.start <= video.currentTime && range.end - video.currentTime > CLOCK_STALL_MIN_AHEAD_S;
}
function endClockStall() {
    clearTimeout(_clockStartTimer);   // 멈췄다 다시 튼 재생을 옛 첫 장의 자리로 재지 않게
    _clockStartTimer = 0;
    const s = _clockStall;
    _clockStall = null;
    if (!s) return;
    _clockStallEndedAt = monotonicNow();
    if (s.timer) clearTimeout(s.timer);
}
/** hls ERROR(비치명 bufferStalledError) — 작은 구멍이면 건너고, 버퍼 안 시계 정지면 단계 복구를 시작한다. */
function noteBufferStalledError(data) {
    if (!data || data.fatal || data.details !== Hls.ErrorDetails.BUFFER_STALLED_ERROR) return;
    if (skipTinyBufferHole('bufferStalled')) return;
    startInBufferClockStall('bufferStalled');
}
/** 버퍼 안 시계 정지면 단계 복구를 시작한다(trigger: 'bufferStalled' | 'clockStart' | 'ctMonitor'). 착수했으면(전체 재로드로 넘김 포함) true. */
function startInBufferClockStall(trigger) {
    if (_clockStall || !inBufferClockStalled()) return false;
    if (_clockStallEpoch !== _loaderEpoch) { _clockStallEpoch = _loaderEpoch; _clockStallCount = 0; _clockStallCapNoted = false; }
    if (_clockStallCount && monotonicNow() - _clockStallEndedAt > CLOCK_STALL_FORGET_MS) { _clockStallCount = 0; _clockStallCapNoted = false; }
    if (_clockStallCount >= CLOCK_STALL_MAX_PER_SOURCE) {
        if (!_clockStallCapNoted) {
            _clockStallCapNoted = true;
            runtimeDiagnostic('in_buffer_clock_stall', 'warning', Object.assign(positionDiagnosticFields(), {
                stage: 0, outcome: 'capped', trigger: trigger, readyState: video.readyState }));
        }
        // 같은 소스에서 단계 복구를 다 쓰고 또 멈췄다 — 3초 무진행을 확인한 CT 감시만 전체 재로드로 넘긴다.
        return trigger === 'ctMonitor' && escalateClockStall(trigger, 0, 'capped');
    }
    _clockStallCount += 1;
    _clockStall = { epoch: _loaderEpoch, hls: hls, stage: 0, from: video.currentTime, sample: null, timer: 0,
        trigger: trigger, hidden: document.hidden };
    clockStallStep(_clockStall);
    return true;
}
/** 단계 복구로 안 풀린 시계 정지를 기존 전체 재로드(triggerStallRecovery 4단계 — 예산·치명 보고 포함)로 넘긴다. */
function escalateClockStall(trigger, stage, why) {
    // 멈춘 순간의 값을 먼저 떠 둔다 — 재로드가 소스를 놓으면 기록의 sourceEpoch·버퍼가 같은 멈춤의 앞 기록과 어긋났다.
    const at = Object.assign(playbackDiagnosticFields(), positionDiagnosticFields(), {
        stage: stage, why: why, trigger: trigger, hidden: document.hidden, readyState: video.readyState });
    const engaged = triggerStallRecovery('in_buffer_clock_stall');
    runtimeDiagnostic('in_buffer_clock_stall', 'warning', Object.assign(at, { outcome: engaged ? 'escalated' : 'escalationDropped' }));
    return engaged;
}
/** 첫 장(confirmRenderedFrame) 뒤 재생 시계가 실제로 가는지 한 번 확인한다. */
function watchClockStart() {
    clearTimeout(_clockStartTimer);
    const ownerHls = hls;
    const epoch = _loaderEpoch;
    const from = video.currentTime;
    _clockStartTimer = setTimeout(function() {
        _clockStartTimer = 0;
        if (ownerHls !== hls || epoch !== _loaderEpoch) return;
        if (Math.abs(video.currentTime - from) < CLOCK_START_MOVED_S) startInBufferClockStall('clockStart');
    }, CLOCK_START_CHECK_MS);
}
function clockStallValid(s) {
    return _clockStall === s && s.epoch === _loaderEpoch && s.hls === hls && !_suspended && _wantsPlaying && !video.paused &&
        !(isSurfaceHidden() && !clockStallAudible());
}
function clockStallStep(s) {
    s.stage += 1;
    s.sample = clockStallSample();
    const fields = Object.assign(positionDiagnosticFields(), { stage: s.stage, readyState: video.readyState,
        stalledAt: s.from, attempt: _clockStallCount, trigger: s.trigger, hidden: document.hidden });
    if (s.stage <= 2) {
        runtimeDiagnostic('in_buffer_clock_stall', 'warning', Object.assign(fields, { outcome: 'seek' }));
        performPlaybackSeek(video.currentTime + CLOCK_STALL_SEEK_S, 'inBufferClockStall');
    } else {
        runtimeDiagnostic('in_buffer_clock_stall', 'warning', Object.assign(fields, { outcome: 'recoverMediaError' }));
        const position = video.currentTime;
        // 재부착은 재생 위치를 다시 잡는다(0 → startLoad 자리) — 그 이동을 '풀림'으로 읽지 않게 기준 표본은 첫 판정 때 새로 잡는다.
        s.sample = null;
        hls.recoverMediaError();
        hls.startLoad(position > 0 ? position : -1);
        // MSE 재부착은 <video> 를 일시정지로 남긴다(치명 미디어 복구와 같은 재생 재개).
        if (video.paused) {
            const frameGeneration = armFrameConfirmation();
            video.play().catch(function(e) {
                cancelFrameConfirmation(true, frameGeneration);
                notePlayRejected('inBufferClockStall', e);
            });
        }
    }
    s.timer = setTimeout(function() { clockStallCheck(s); }, CLOCK_STALL_CHECK_MS);
}
function clockStallCheck(s) {
    s.timer = 0;
    if (_clockStall !== s) return;
    if (!clockStallValid(s)) { endClockStall(); return; }
    if (!s.sample) {
        // ③ 재부착 2초 뒤 자리를 기준으로 2초 더 본다.
        s.sample = clockStallSample();
        s.timer = setTimeout(function() { clockStallCheck(s); }, CLOCK_STALL_CHECK_MS);
        return;
    }
    const delta = clockStallDelta(s.sample);
    // 시크 자리(+0.05)보다 0.2초 넘게 갔으면 풀렸다. 디코드 프레임만 느는 것은 시크가 그린 한 장일 수 있어 보지 않는다.
    const moved = delta.ctDelta > CLOCK_STALL_SEEK_S + 0.2;
    // 그사이 다른 곳이 재생 위치를 뒤로 옮겼거나 앞 버퍼가 말랐으면(단순 버퍼링) 더는 '버퍼 안 시계 정지'가 아니다 — 단계를
    //   올리지 않고 끝낸다. 계속 멈춰 있으면 CT 감시가 처음부터 다시 본다.
    if (!moved && !video.seeking && (delta.ctDelta < -0.05 || !inBufferClockStalled())) {
        runtimeDiagnostic('in_buffer_clock_stall', 'debug', Object.assign(positionDiagnosticFields(), delta, {
            stage: s.stage, outcome: 'changed', stalledAt: s.from, trigger: s.trigger, readyState: video.readyState }));
        endClockStall();
        return;
    }
    if (moved || s.stage >= 3 || video.seeking) {
        const unresolved = !moved && !video.seeking;
        runtimeDiagnostic('in_buffer_clock_stall', moved ? 'debug' : 'warning', Object.assign(positionDiagnosticFields(), delta, {
            stage: s.stage, outcome: moved ? 'resolved' : (video.seeking ? 'seeking' : 'unresolved'), stalledAt: s.from,
            trigger: s.trigger, hidden: document.hidden }));
        endClockStall();
        // ③ MSE 재부착 뒤에도 시계가 그대로다 — 전체 재로드로 넘긴다.
        if (unresolved) escalateClockStall(s.trigger, s.stage, 'unresolved');
        return;
    }
    runtimeDiagnostic('in_buffer_clock_stall', 'warning', Object.assign(positionDiagnosticFields(), delta, {
        stage: s.stage, outcome: 'stillStalled', stalledAt: s.from }));
    clockStallStep(s);
}

function triggerStallRecovery(reason) {
    if (!hls) return false;
    if (_suspended) return false;    // [A4/A5 M2] 예산 suspend 된 패인은 self-resume 금지 (stage 2+ 가 startLoad 호출)
    if (_recoveryInFlight) return false;
    if (_isSeeking) return false;    // [v4] seek 중에는 절대 트리거 안 함
    if (video.paused) return false;  // 일시정지 중에는 stall 의미 없음

    // [v4] 진짜 stall 인지 다시 검증 — buffer 가 충분히 있고 readyState 가 정상이면
    // 잠깐의 hls.js 이벤트 발화일 수 있으므로 무시. 실제 stall 정의:
    //   readyState <= 2 (HAVE_CURRENT_DATA 이하) AND bufferAhead < 0.5s
    const currentPos = video.currentTime;
    let bufferedAhead = 0;
    try {
        for (let i = 0; i < video.buffered.length; i++) {
            const s = video.buffered.start(i);
            const e = video.buffered.end(i);
            if (currentPos >= s - 0.1 && currentPos <= e + 0.1) {
                bufferedAhead = Math.max(bufferedAhead, e - currentPos);
            }
        }
    } catch (e) {}

    // 진짜 stall 이 아니면 (앞 버퍼 충분 + 정상 readyState) 무시 → 끊김 방지.
    // ct_polling 으로 트리거된 케이스는 보다 보수적: bufferAhead > 1s 면 무시.
    const isCTPoll = reason && reason.indexOf('ct_polling') === 0;
    const isFrameConfirmationTimeout = reason === 'frame_confirmation_timeout';
    // 버퍼 안 시계 정지의 단계 복구(작은 시크 2번·recoverMediaError)가 안 풀었다 — 버퍼는 충분해 보여도 바로 전체 재로드.
    const isClockStallEscalation = reason === 'in_buffer_clock_stall';
    if (isFrameConfirmationTimeout || isClockStallEscalation) {
        // currentTime/버퍼가 전진해도 합성 프레임이 한 번도 확인되지 않은 특수 정체다.
        // 일반 buffer-health early return을 우회해 영구 spinner 대신 동일 복구 예산을 쓴다.
    } else if (isCTPoll) {
        if (bufferedAhead > 1.0 && video.readyState >= 3) return false;
    } else {
        if (bufferedAhead > 0.5 && video.readyState >= 3) return false;
    }

    const now = Date.now();
    if (now - _lastStallRecoveryTime < STALL_COOLDOWN_MS) return false;
    // [방송 끝 2026-12-19] 라이브를 끝까지 본 자리다 — 재로드하면 이미 본 구간을 다시 튼다. 마지막 장면을 두고 앱의 종료 판정을 기다린다.
    if (holdStreamEnd()) return true;

    // [검증 2026-08-13 NEW-2] **콜드 세션 포기** — 이 함수의 다른 모든 갈래보다 앞선다.
    //   여기까지 왔다는 것은 '진짜 스톨' 게이트(버퍼/readyState/쿨다운)를 전부 통과했다는 뜻이고,
    //   `!_hasEverPlayed` 는 이 hls 인스턴스가 프레임을 한 장도 못 뽑았다는 뜻이다. 그 상태가
    //   COLD_SESSION_GIVEUP_MS 를 넘겼으면 스테이지 승격이나 전체 리로드로 나아질 가망이
    //   없다(이미 STAGE-4 리로드를 한 번 이상 밟은 시점이다) — Swift 에 넘겨 **재연결**하게 한다.
    //   `STALL_RECOVERY_EXHAUSTED` 를 쓰는 이유: 이미 있는 에스컬레이션 계약이고, STALL-6 이
    //   도달 불가로 만든 바로 그 신호다. 소비자를 새로 만들면 상위 폴백 정책이 이원화된다.
    //   ⚠ `destroyHls()` 를 함께 불러야 한다 — 안 부르면 CT 모니터가 계속 돌면서 6s 마다
    //     같은 보고를 올린다(포기 신호가 초당 IPC 로 바뀐다).
    //   ⚠ `_stage4History.length` 조항을 빼지 말 것 — "전체 리로드를 **이미 해봤는데도** 안
    //     된다" 가 포기의 근거다. 이 조항이 없으면 로드 직후 예산으로 정지됐다가 한참 뒤
    //     재개된 패인이(그동안 프레임이 없으니 시계는 계속 흐른다) 재개 후 **첫** 스톨에서
    //     재시도 한 번 없이 포기로 떨어진다. `_stage4History` 는 내부 리로드를 넘어 살아남고
    //     외부 loadSource 에서만 비워지므로(STALL-3) 수명이 정확히 이 판단에 맞는다.
    if (!_hasEverPlayed && _coldSessionSince > 0 && _stage4History.length >= 1 &&
        now - _coldSessionSince > COLD_SESSION_GIVEUP_MS) {
        postToSwift('fatalError', {
            type: 'STALL_RECOVERY_EXHAUSTED',
            details: 'no first frame for ' + Math.round((now - _coldSessionSince) / 1000) +
                's — giving up'
        });
        destroyHls();
        _recoveryInFlight = false;
        // 착수해서 세션을 끝냈다 = engaged. (모니터는 destroyHls 가 이미 멈췄다.)
        return true;
    }

    // [Anti-escalation 2026-07] 30s+ 간격의 '격리된' 트리거는 이전 누적 단계를 계승하지 않는다.
    //   stage 는 순수 누적 _stallAttempts 로 정해지고(<=2 stage1 … >7 stage4), 유일한 감소
    //   경로는 'playing' 이벤트 뒤 5s 클린 진행뿐이다. 그런데 false stage-1 은 seek(nudge)라
    //   'playing' 을 안 내보내 카운터가 리셋되지 않는다 → 몇 분 간격의 양성 프리즈가 쌓여
    //   나중의 사소한 hiccup 이 stage2(하드 seek)/stage4(전체 리로드)로 과승격됐다. 30s =
    //   CT/waiting 재트리거 주기(6s)보다 충분히 크고 STAGE4 윈도우(60s)보다 작아, 진짜 연속
    //   장애는 그대로 승격하되 진짜 격리 hiccup 만 감쇠한다.
    if (_lastStallRecoveryTime > 0 && now - _lastStallRecoveryTime > 30000) {
        _stallStage = 0;
        _stallAttempts = 0;
        _stallRecoveryHistory = [];
    }
    markPlaybackInstability();
    _lastStallRecoveryTime = now;
    _stallAttempts++;
    _recoveryInFlight = true;

    _stallRecoveryHistory.push(currentPos);
    if (_stallRecoveryHistory.length > 3) _stallRecoveryHistory.shift();

    // 루프 감지 — 최근 3회 모두 같은 위치 ±0.5s.
    // [잔여수정 2026-08-12 STALL-6] **첫 프레임 이후에만 루프로 인정한다.**
    //   첫 프레임 전에는 `video.currentTime` 이 0 에 고정돼 있어 이 판정이 구조적으로 항상
    //   참이 된다(3번째 트리거에서 무조건 성립). 그래서 콜드스타트 — 8패인 부하로 첫
    //   fragment 가 6s 를 넘기는 상황 — 이 stage 2(`hls.startLoad(-1)`)/stage 3
    //   (`recoverMediaError`) 를 한 번도 밟지 않고 STAGE-4 전체 리로드만 반복했고, 한 사이클
    //   ≈18~22s 라 60s 윈도우 안에 예산 3회를 스스로 태워 `STALL_RECOVERY_EXHAUSTED` 로
    //   끝났다.
    //   ⚠ 이건 '루프 탈출구 제거' 가 아니다 — 첫 프레임 전에도 누적 `_stallAttempts > 7`
    //     갈래로 STAGE-4 에 도달한다(아래 else). 스테이지를 건너뛰지 않을 뿐이다.
    //   ⚠ 조건을 `currentPos > 0` 으로 갈음하지 말 것. 위치가 0 이 아닌 콜드스타트가 실재하고
    //     (부분 버퍼 + 시작 스냅 seek 가 헤드를 옮겨 둔 상태), 반대로 미디어 타임라인이 0 에서
    //     시작하는 스트림에서는 **첫 프레임 이후의 진짜 루프**를 위치가 0 근처라는 이유로
    //     놓친다. 판정 기준은 위치가 아니라 '프레임이 나온 적이 있는가' 다.
    let isLooping = false;
    if (_hasEverPlayed && _stallRecoveryHistory.length >= 3) {
        const first = _stallRecoveryHistory[0];
        const last = _stallRecoveryHistory[_stallRecoveryHistory.length - 1];
        if (Math.abs(last - first) < STALL_LOOP_TOLERANCE_S) isLooping = true;
    }

    if (isLooping) {
        _stallStage = 4;
    } else if (_stallAttempts <= 2) {
        _stallStage = 1;
    } else if (_stallAttempts <= 5) {
        _stallStage = 2;
    } else if (_stallAttempts <= 7) {
        _stallStage = 3;
    } else {
        _stallStage = 4;
    }
    if (isClockStallEscalation) _stallStage = 4;

    // [UsageOpt CPU 2026-08-06] STALL_RECOVERY 브릿지 IPC + bufAtCur 스캔 제거 —
    //   Swift 는 로그 후 discard 했고, 복구 state machine 은 bufferedAhead 만 사용.

    function endRecovery() {
        _recoveryInFlight = false;
    }

    // [잔여수정 2026-08-12 STALL-4] 이 복구가 속한 세대 + 단일 스테이지 타이머 핸들.
    //   한 시점에 in-flight 복구는 하나뿐(`_recoveryInFlight` 가 보장)이라 핸들도 하나면 된다.
    //   앞선 스테이지 타이머가 아직 살아 있다면 그건 destroyHls 없이 재진입한 경우가 아니므로
    //   정상적으로는 발생하지 않지만, 남아 있으면 끊고 덮어쓴다(핸들 유실 방지).
    const stageGeneration = _recoveryGeneration;
    if (_stallStageTimer) { clearTimeout(_stallStageTimer); _stallStageTimer = null; }
    // 지연 콜백이 "아직 같은 세션인가" 를 묻는 단일 문턱.
    //   · 세대가 바뀌었다 = loadSource(채널 스왑/재연결/STAGE-4 리로드) 또는 stop()/파괴가
    //     끼어들었다 → 그 지점들이 이미 `_recoveryInFlight` 를 내렸으므로 **여기서는 건드리지
    //     않고** 그냥 포기한다(내렸다가는 그 사이 시작된 새 세션의 in-flight 보호를 지운다).
    //   · 정지(`_suspended`)는 세대를 올리지 않는다 → 여기서 endRecovery() 로 정상 반납해야
    //     재개 후 복구가 다시 가능하다(반납을 잊으면 영구 차단 — STALL-2 의 `_resyncInFlight`
    //     굳음과 같은 함정).
    function stageCallbackIsStale() {
        if (stageGeneration !== _recoveryGeneration) return true;
        if (_suspended) { endRecovery(); return true; }
        return false;
    }

    // [30차 새 기능] 자가복구 집계(단계별 — 1 nudge·2 reload(startLoad)·3 decoder(recoverMediaError)·4 fullReload).
    const recoveryKey = ['', 'nudge', 'reload', 'decoder', 'fullReload'][_stallStage];
    if (recoveryKey) _recoveryCounts[recoveryKey] += 1;
    switch (_stallStage) {
        case 1:
            // [v4] 작은 갭 흡수 — 단, 버퍼가 현재 위치에 있으면 nudge 안 함 (불필요한 끊김 방지).
            // 진짜 stall 이면 (앞 버퍼 0 + readyState ≤ 2) play() 만 시도.
            try {
                if (bufferedAhead < 0.1) {
                    // 진짜 데이터 없음 — play() 만 호출 (자동 seek 안 함, hls.js 의 nudge 에 위임).
                    video.play().catch(function() {});
                } else {
                    // 버퍼는 있는데 정체 — 미세 nudge.
                    performPlaybackSeek(currentPos + 0.05, 'stallNudge');
                    video.play().catch(function() {});
                }
            } catch (e) {}
            _stallStageTimer = setTimeout(function() {
                _stallStageTimer = null;
                endRecovery();
            }, 500);
            break;

        case 2:
            // [v3] 안전 seek — buffered range 안에서만 점프, 아니면 startLoad 만.
            try {
                hls.startLoad(-1);
                let target = -1;
                if (hls.liveSyncPosition !== undefined && hls.liveSyncPosition > 0) {
                    target = hls.liveSyncPosition - STALL_RECOVERY_BUFFER_RESERVE_S;
                } else if (video.duration && isFinite(video.duration)) {
                    target = Math.max(0, video.duration - 2);
                }
                // target 위치에 실제 버퍼된 데이터 있는지 확인.
                let safeTarget = -1;
                if (target >= 0) {
                    for (let i = 0; i < video.buffered.length; i++) {
                        const s = video.buffered.start(i);
                        const e = video.buffered.end(i);
                        if (target >= s && target <= e) { safeTarget = target; break; }
                    }
                    // [STAGE2-BACKWARD 2026-09-04] **뒤로 가는 목표는 채택하지 않는다.**
                    //   hls.js 1.7.1 의 `liveSyncPosition` 은 `edge − TARGETDURATION` 을 플로어로
                    //   갖는다. 치지직은 실제 세그먼트가 2s 인데 TARGETDURATION 을 10 으로
                    //   발급하므로, 목표 지연 3~6s 프로파일에서 이 값은 **현재 위치보다 뒤**가
                    //   되기 쉽다. 그 자리로 seek 하면 스톨을 복구하는 대신 이미 본 구간을
                    //   되감아 재생하고 지연을 그만큼 키운다 — 스톨마다 반복되면 누적된다.
                    //   되감기를 버리면 아래 폴백(`latestBufferedRecoveryTarget`)이 이어받는다.
                    //   [hls.js 포크 2026-10-05] 포크에서는 플로어가 세그먼트(≈2s) 기준이라 후진 목표가 드물지만,
                    //     이미 본 구간을 되감지 않는 일반 방어로 유지한다.
                    //   ⚠ 이 가드를 폴백에까지 적용하지 말 것 — 그 경로의 후진은 '전방 런웨이를
                    //     남기려는 의도적 되감기' 이고, 긴 프리즈로 playhead 가 버퍼를 지나친
                    //     경우의 **유일한 탈출구**다.
                    if (safeTarget >= 0 && safeTarget < currentPos) safeTarget = -1;
                    // 데이터 없으면 — seek 하지 않음 (또 stall 만 만들 뿐)
                    if (safeTarget < 0) {
                        // 대신 가장 최근 range에서 충분한 전방 버퍼를 남긴 위치로 되감아
                        // 다음 세그먼트 다운로드 시간을 확보한다.
                        const recoveryTarget = latestBufferedRecoveryTarget();
                        // 시계가 가는 멈춤(watchFrozenPicture)은 옛 구간으로 되감지 않는다.
                        if (recoveryTarget != null && (reason !== 'frozen_picture' || recoveryTarget > currentPos - 3)) {
                            safeTarget = recoveryTarget;
                        }
                    }
                }
                if (safeTarget >= 0 && Math.abs(safeTarget - currentPos) > 0.3) {
                    performPlaybackSeek(safeTarget, 'stallBufferedTarget');
                }
                video.play().catch(function() {});
            } catch (e) {}
            _stallStageTimer = setTimeout(function() {
                _stallStageTimer = null;
                endRecovery();
            }, 800);
            break;

        case 3:
            // MSE recover — decode 큐 리셋.
            try {
                hls.recoverMediaError();
                _stallStageTimer = setTimeout(function() {
                    _stallStageTimer = null;
                    // [잔여수정 2026-08-12 STALL-4] 이 500ms 창에 채널 스왑/stop()/정지가 끼면
                    //   아래 seek + play 가 **갓 시작한 다른 세션**의 재생 위치를 건드리거나
                    //   정지시킨 패인을 되살린다. `!hls` 검사만으로는 '인스턴스가 교체됐다' 를
                    //   구분하지 못한다(hls 는 모듈 전역이라 새 인스턴스로 채워져 있다).
                    if (stageCallbackIsStale()) return;
                    if (!hls) { endRecovery(); return; }
                    // 마찬가지로 buffered range 안만 seek.
                    const recoveryTarget = latestBufferedRecoveryTarget();
                    if (recoveryTarget != null) performPlaybackSeek(recoveryTarget, 'stallDecoderRecovery');
                    video.play().catch(function() {});
                    endRecovery();
                }, 500);
            } catch (e) { endRecovery(); }
            break;

        case 4: {
            // [v3] 전체 재로드 — 단, 60s 윈도우 안에 3회 초과 시 fatalError.
            if (!reserveFullReload(Date.now())) {
                postToSwift('fatalError', {
                    type: 'STALL_RECOVERY_EXHAUSTED',
                    details: 'STAGE 4 fired ' + _stage4History.length + ' times in ' +
                        (STAGE4_WINDOW_MS / 1000) + 's — giving up'
                });
                destroyHls();
                _recoveryInFlight = false;
                // 예산 소진도 '실제로 착수한 트리거' 다 — CT 모니터가 시계를 소비해야 한다
                //   (모니터 자체는 destroyHls 가 이미 멈췄다).
                return true;
            }
            postToSwift('error', {
                fatal: false, type: 'STALL_RECOVERY',
                details: 'STAGE_4_FULL_RELOAD ' + _stage4History.length + '/' +
                    STAGE4_MAX_IN_WINDOW + ' in window'
            });
            // [2026-09-25 되감기] 타임시프트 중이면 처음 되감았던 위치가 아니라 **지금 보던 위치**로
            //   다시 싣는다(재로드한 새 인스턴스는 `EXT-X-START` 로 시작 위치를 정한다).
            const url = _timeshiftMode ? timeshiftReloadURL(_currentSourceURL) : _currentSourceURL;
            const profile = _currentSourceProfile;
            // 카운터 리셋 — 새 hls 가 다시 stage 1 부터 진행 가능.
            _stallStage = 0;
            _stallAttempts = 0;
            _stallRecoveryHistory = [];
            if (url && profile) {
                _stallStageTimer = setTimeout(function() {
                    _stallStageTimer = null;
                    // [잔여수정 2026-08-12 STALL-4] **이 100ms 창이 가장 위험하다.**
                    //   여기서 채널 B 로 스왑되면 이 콜백이 `loadSource(A_url, ...)` 를 실행해
                    //   앱은 B 를 재생 중이라고 믿는데 패인은 A 를 재생한다(로그도 오류도 없다).
                    //   stop() 이 끼면 정지된 패인이 스스로 되살아나 디코드/대역폭이 샌다.
                    if (stageCallbackIsStale()) return;
                    try { loadSource(url, profile, true); } catch (e) {}
                    endRecovery();
                }, 100);
            } else {
                endRecovery();
            }
            break;
        }
    }
    return true;
}

// [잔여수정 2026-08-12 STALL-1] **무신호로 일시정지된 패인의 자가 복구.**
//   호출 지점은 CT 모니터의 `video.paused` 분기 하나다 — 그 분기가 이 결함의 사각지대 그
//   자체이기 때문이다(시계를 매 틱 되감아 '무진행' 임계에 영원히 도달하지 못하게 한다).
//   여기서 '정당한 정지' 와 '거부당한 재생' 을 구분하지 않으면 이 상태를 묻는 주체가 0이다.
//
//   착수 조건(전부 AND — 하나라도 빠지면 알려진 회귀가 되살아난다):
//     · `_wantsPlaying`      — 앱이 재생을 지시했거나 실제로 재생 중이었다. 사용자 pause 는
//                              여기서 걸러진다(pause() 가 내린다).
//     · `!_suspended`        — 의도적 완전정지는 절대 되살리지 않는다(SELF-3/STALL-2/9 계열).
//                              현재는 suspendLoading 이 CT 모니터를 멈추므로 도달 자체가
//                              불가능하지만, 이 파일에서 그 계열 회귀는 전부 '지연 콜백이
//                              살아남아서' 생겼다 — 문턱을 값으로 남긴다.
//     · `!document.hidden`   — 호출부에서 이미 확인한다(가림/keepAlive 는 정지가 정상인 구간).
//     · `_firstPlayRetry === null` — **첫 play 재시도 경로와의 소유권 경계.** null 은 '이
//                              세션의 첫 play 가 확정됐다' 는 뜻이다(성공 시점에 지운다).
//                              비어 있으면 4s 안전망 / FRAG_BUFFERED / resumeLoading 이 이미
//                              재시도를 소유하고 있으므로, 여기서 겹쳐 걸면 8채널 콜드스타트에
//                              play() 폭풍이 된다.
//     · `!video.ended`       — **스트림이 끝나서 멈춘 것은 결함이 아니다.** 방송 종료로
//                              플레이리스트에 `#EXT-X-ENDLIST` 가 붙으면 duration 이 유한해지고
//                              재생이 끝에 닿아 `ended=true` · `paused=true` 가 된다. 그런데
//                              `_wantsPlaying` 은 'playing' 이 세운 채 그대로이므로 위 세 조건만
//                              으로는 이 상태가 '거부당한 재생' 과 구분되지 않는다. 그대로 두면
//                              HTMLMediaElement 의 play() 규정("ended 면 가장 이른 위치로 되감고
//                              재생") 때문에 3초마다 DVR 앞으로 되감아 **마지막 구간을 무한
//                              반복 재생**하고, 그때마다 RESUME_PLAY_REJECTED IPC 를 올린다.
//                              종료 처리의 권위는 Swift(오프라인 판정/재연결)에 있다.
//
//   ⚠ 복구는 `video.play()` **한 가지**다. 여기서 loadSource/seek/startLoad 로 확대하지 말 것 —
//     그건 스톨 상태 기계의 일이고, 그쪽은 이 상태를 벗어난 뒤 자기 임계로 스스로 판단한다.
function recoverSilentlyPausedPane(now) {
    // 재개 라이브 이동의 보류(최대 1.5+3초, prepareResumeLiveJump)도 정당한 정지다 — 그쪽이 착지 뒤 play() 를 소유한다.
    if (!_wantsPlaying || _suspended || _firstPlayRetry || video.ended || resumeLiveJumpPending()) {
        _pausedWhileWantingPlayAt = 0;
        return;
    }
    if (!_pausedWhileWantingPlayAt) {
        // 고착 구간의 시작 — 보고 예산도 여기서 새로 준다.
        _pausedWhileWantingPlayAt = now;
        _silentPauseReports = 0;
        return;
    }
    const stuckMs = now - _pausedWhileWantingPlayAt;
    if (stuckMs < SILENT_PAUSE_RECOVERY_MS) return;
    // 유지 시간 기준점을 지금으로 옮겨 다음 재시도까지 다시 같은 간격을 둔다(폭주 방지).
    _pausedWhileWantingPlayAt = now;
    // [검증 2026-08-13 NEW-3] **보고에는 상한을 둔다. 재시도에는 두지 않는다.**
    //   조건이 스스로 풀리지 않으면(play() 가 계속 거부되면 `video.paused` 가 계속 참이다)
    //   이 경로는 3초마다 영구히 반복된다. 그런데 `RESUME_PLAY_REJECTED` 의 Swift 소비자는
    //   `HLSJSVideoView` 의 debug 로그 하나뿐이고 엔진 switch 는 `default: break` 다 —
    //   8패인이면 초당 ~2.7회의 브릿지 웨이크업이 아무 관측 이득 없이 영구히 남는다.
    //   (이 파일은 소비자 없는 상시 IPC 를 반복해서 제거해 왔다 — '데드코드 정리 2026-08-11'.)
    //   진단에 필요한 것은 '이 상태에 빠졌다' 와 그 원인이지 초 단위 반복이 아니므로, 한
    //   고착 구간당 앞의 몇 건만 올린다. **복구 시도(`video.play()`)는 상한 밖**이다 —
    //   그걸 멈추면 패인이 영구히 검은 화면으로 남는다.
    //   예산 반납 지점은 위 '고착 구간의 시작' 한 곳이다(구간이 끝나면 래치가 0 이 되고,
    //   다음 구간의 첫 틱이 다시 0 으로 준다).
    if (_silentPauseReports < SILENT_PAUSE_MAX_REPORTS) {
        _silentPauseReports++;
        const rejection = _lastPlayRejection;
        postToSwift('error', {
            fatal: false, recoverable: true, type: 'RESUME_PLAY_REJECTED',
            details: 'paused ' + stuckMs + 'ms while playback was requested' +
                (rejection ? ' (last reject: ' + rejection.src + ' — ' + rejection.msg + ')' : ''),
        });
    }
    try {
        const frameGeneration = armFrameConfirmation();
        video.play().catch(function(e) {
            cancelFrameConfirmation(true, frameGeneration);
            notePlayRejected('silentPauseRecovery', e);
        });
    } catch (e) {}
}

// [FROZEN-PICTURE 2026-12-17] 재생 시계는 가는데 그 자리에 버퍼가 없고 새 프레임도 없는 패인을 되살린다.
//   실측(멀티라이브 4패인, 2분 쉰 보조 패인을 360p 로 재개): currentTime 은 1초씩 가고 hls.latency 도 정상(4.2초)으로
//   읽히는데 버퍼는 0, 화면은 76초 동안 옛 1080p 장면에 멈춰 있었다. 시계만 보는 아래 감시와 hls.latency 를 믿는
//   리싱크가 모두 정상으로 봤다. 받아 둔 구간이 있으면 그리로 옮기고, 없거나 그래도 안 풀리면 기존 스톨 복구에 맡긴다.
const FROZEN_PICTURE_MS = 3000;
let _frozenSince = 0;
let _frozenFrames = -1;
let _frozenSeekAt = 0;
function watchFrozenPicture(now, ct) {
    if (document.hidden || _isSeeking || _recoveryInFlight || _timeshiftMode || !_hasEverPlayed ||
        !video.getVideoPlaybackQuality || bufferedRangeContaining(ct)) {
        _frozenSince = 0;
        _frozenFrames = -1;
        return;
    }
    const frames = video.getVideoPlaybackQuality().totalVideoFrames;
    if (frames !== _frozenFrames) { _frozenSince = 0; _frozenFrames = frames; return; }
    if (!_frozenSince) { _frozenSince = now; return; }
    if (now - _frozenSince < FROZEN_PICTURE_MS) return;
    _frozenSince = now;   // 다음 시도까지 같은 간격을 둔다
    // 쉬기 전 옛 구간만 남아 있으면 그리로 되감지 않는다(받던 라이브 조각까지 취소된다).
    const latest = now - _frozenSeekAt > 30000 ? latestBufferedRecoveryTarget() : null;
    const target = latest != null && latest > ct - 3 ? latest : null;
    runtimeDiagnostic('frozen_picture', 'warning', { outcome: target == null ? 'stallRecovery' : 'seek' });
    if (target == null) { triggerStallRecovery('frozen_picture'); return; }
    _frozenSeekAt = now;
    performPlaybackSeek(target, 'frozenPicture');
}

// [Stall fix v3 / 2026-05-10] currentTime 진행 polling — hls.js 이벤트 누락 시 fallback.
// 1초 주기로 video.currentTime 변동 감지. 변동 없이 4초 지나면 stall 트리거.
function startCTMonitor() {
    stopCTMonitor();
    _lastCT = video.currentTime;
    _lastCTChangeAt = Date.now();
    _frozenSince = 0;
    _frozenSeekAt = 0;
    _ctMonitorTimer = setInterval(function() {
        const now = Date.now();
        // [방송 끝 2026-12-19] 끝에 멈춰 있는 동안은 정지가 정상이다 — 앱에 종료 확인만 부탁한다(player-stream-end.js).
        if (holdStreamEnd()) {
            _lastCT = video.currentTime; _lastCTChangeAt = now;
            _pausedWhileWantingPlayAt = 0;
            return;
        }
        // [2026-07] pause/가림 중에는 CT 시계를 계속 리셋한다. 안 하면 WKWebView occlusion·
        //   디스플레이 슬립 등으로 currentTime 이 멈춘 동안 _lastCTChangeAt 이 stale 이 되어,
        //   복귀 첫 틱에서 readyState=4(데이터 충분)인데도 '6s 무진행' 오탐 → 불필요한 nudge(skip).
        //   실제 stall 감지는 재생 중(paused=false · document 노출)에만 필요.
        // [UsageOpt CPU 2026-08-06] document.hidden 도 pause 와 동일 취급 — keepAlive 가림에서
        //   video.paused=false 인데 CT 가 멈춰 오탐 recovery(seek/startLoad/IPC)가 나던 버그.
        // [BG-STALL 2026-11-28] 가려졌어도 배경 재생 중(정밀 타이머 bgTimersActive)이면 멈춤을 본다 — 예전엔 가린 창에서는
        //   감시를 통째로 꺼, 소리만 듣던 창(배경 재생)이 멈춰도 2~4단계 복구로 올라가지 않고 창을 다시 볼 때까지 조용했다.
        //   keepAlive 오탐(데이터는 충분한데 CT 만 멈춤)을 피하려고 가린 동안은 데이터가 모자랄 때(readyState ≤ 2)만 본다.
        const hiddenWatch = document.hidden && bgTimersActive() && video.readyState <= 2;
        // [가림 중 시계 정지 2026-12-18] 가려져도 소리 나는 패인은 버퍼 안 시계 정지(startInBufferClockStall)만 본다 —
        //   위 keepAlive 오탐 때문에 일반 단계 복구(triggerStallRecovery)는 이 갈래에서 부르지 않는다.
        const hiddenClockWatch = document.hidden && !hiddenWatch && _wantsPlaying && clockStallAudible();
        if (!hls || video.paused || (document.hidden && !hiddenWatch && !hiddenClockWatch)) {
            _lastCT = video.currentTime; _lastCTChangeAt = now;
            // [잔여수정 2026-08-12 STALL-1] **이 되감기가 곧 사각지대다.** 위 두 줄 때문에
            //   일시정지 상태에서는 '6s 무진행' 이 영원히 성립하지 않으므로, 정지가 정당한지는
            //   여기서만 물을 수 있다. 가림(document.hidden)과 인스턴스 부재는 정지가 정상인
            //   구간이라 래치를 접어 둔다.
            if (hls && video.paused && !document.hidden) recoverSilentlyPausedPane(now);
            else _pausedWhileWantingPlayAt = 0;
            return;
        }
        // 재생 중이면 무신호 일시정지가 아니다 — 래치 해제.
        _pausedWhileWantingPlayAt = 0;
        const ct = video.currentTime;
        if (Math.abs(ct - _lastCT) > 0.05) {
            _lastCT = ct;
            _lastCTChangeAt = now;
            watchFrozenPicture(now, ct);
        } else if (skipTinyBufferHole('ctMonitor')) {
            _lastCTChangeAt = now;   // 작은 구멍을 건넜다 — 복구 단계로 올리지 않는다
        } else if (_clockStall) {
            // 버퍼 안 시계 정지 단계 복구 중 — 그 판정(2초 간격)에 맡긴다. 시계는 두어 끝난 뒤 바로 다시 본다.
        } else if (now - _lastCTChangeAt >= CLOCK_STALL_CT_MS && startInBufferClockStall('ctMonitor')) {
            // 앞 버퍼는 충분한데 시계만 3초 넘게 멈췄다 — bufferStalledError 가 없거나(가림 등) 놓쳐도 여기서 시작한다.
        } else if (!hiddenClockWatch && now - _lastCTChangeAt > CT_STALL_THRESHOLD_MS) {
            const stalledForMs = now - _lastCTChangeAt;
            // [잔여수정 2026-08-12 STALL-8] **시계는 트리거가 실제로 착수했을 때만 소비한다.**
            //   종전에는 호출 **앞**에서 무조건 `_lastCTChangeAt = now` 를 찍었다. 그런데
            //   `triggerStallRecovery` 는 `_recoveryInFlight` / 3s 쿨다운 / `_isSeeking` /
            //   '진짜 stall 아님' 게이트로 조용히 드롭될 수 있고, 드롭된 트리거를 재예약하는
            //   경로는 어디에도 없다('waiting' 리스너는 새 waiting 이벤트가 있어야 재무장).
            //   waiting(6s)과 CT 모니터(6s)가 같은 주기로 인터리브되므로, waiting 이 먼저
            //   복구를 시작한 직후의 CT 트리거는 매번 사라지고 재감지가 통째로 6초 밀렸다
            //   (체감 프리즈가 그만큼 길어진다).
            //   드롭된 경우엔 시계를 되돌리지도(매 1s 틱마다 재호출 = 낭비) 전부 소비하지도
            //   말고 짧은 재시도 간격만 준다.
            const engaged = triggerStallRecovery(
                'ct_polling:no_progress_' + (stalledForMs / 1000).toFixed(1) + 's');
            _lastCTChangeAt = engaged ? now : (now - CT_STALL_RETRY_CREDIT_MS);
        }
    }, 1000);
}
function stopCTMonitor() {
    if (_ctMonitorTimer) { clearInterval(_ctMonitorTimer); _ctMonitorTimer = null; }
}
