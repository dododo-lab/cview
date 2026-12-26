// 재생 페이지(player.html) — 가시성 전환 리싱크·재생/일시정지/정지·이동·지연 보정·볼륨·배속.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// ─── 백그라운드/포그라운드 전환 감지 ────────────────────
function cancelVisibilityResync() {
    if (_visibilityResyncTimer !== null) clearTimeout(_visibilityResyncTimer);
    _visibilityResyncTimer = null;
}
// 따라잡기·정밀 타이머·v2 동기화(뒤 파일)를 부른다 — 다 실린 뒤 건다(player-core.js 머리말 ②).
atBoot(function() { document.addEventListener('visibilitychange', function() {
    bgTimersReconcile();
    // 정밀 타이머로 도는 가려진 재생은 따라잡기를 그대로 이어 간다(아래 webCatchupTick·maybeCorrectLatency).
    if (document.hidden && !bgTimersActive()) { releaseFallbackCatchup('hidden'); releaseWebCatchup('hidden'); }
    if (document.hidden) webReturnCancel('hidden'); else webReturnArm();
    webOnVisibilityChange();
    cancelVisibilityResync();
    // [C-1 2026-10-26] **재생 의도가 남은 채 멈춘 패인도 여기서 되살린다.** 창이 가려진 동안 WebKit 은
    //   소리 없는 영상을 멈추고, 그 사이 `resumeLoading` 이 오면(라이브 무대 해제·디코드 예산 복귀)
    //   100ms 콜백의 `forceLiveResync` 가 `document.hidden` 에서 엣지 이동을 건너뛴다 — 패인은 몇 분 전
    //   위치(라이브 창 밖)에 멈춘 채 남아 조각을 하나도 받지 못한다. 종전 조건(`!video.paused`)은 그
    //   패인을 복귀 때도 제외해, 다시 보여도 영구 검은 화면이었다. `forceLiveResync` 는 `_wantsPlaying`
    //   (사용자 pause 면 거짓)·`_suspended` 를 스스로 보고, 멈춰 있으면 play 를 건 뒤 지연을 재서 엣지로 옮긴다.
    if (document.visibilityState === 'visible' && hls &&
        !_suspended && _wantsPlaying && _liveLatencyCorrectionEnabled) {
        // 포그라운드 복귀: 오래된 buffered range를 건널 수 있는 하드 리싱크 사용.
        forceLiveResync();
        // keep-alive 재생은 resumeLoading을 거치지 않는다. 복귀 이벤트 시점의 latency는
        // 아직 오래된 값일 수 있어 timeupdate/LEVEL_UPDATED 이후 한 번만 재확인한다.
        const visibleHls = hls;
        const resumeGeneration = _resumeGeneration;
        _visibilityResyncTimer = setTimeout(function() {
            _visibilityResyncTimer = null;
            if (document.hidden || video.paused || _suspended || !_wantsPlaying ||
                !_liveLatencyCorrectionEnabled || hls !== visibleHls ||
                resumeGeneration !== _resumeGeneration) return;
            forceLiveResync();
        }, 500);
    }
    v2OnVisibilityChange();
}); });

// ─── 재생 제어 ─────────────────────────────────────────
// [잔여수정 2026-08-12 STALL-1] 재생 의도의 명시적 진입/이탈 지점. `_wantsPlaying` 을 세우고
//   내리는 곳은 이 둘 + resumeLoading/suspendLoading/destroyHls + 'playing' 이벤트가 전부다.
// [일시정지 보관 2026-12-18] 멈춘 라이브도 로더는 계속 돌아, hls.js synchronizeToLiveEdge 가 지연 한도(v2 16초)를 넘을
//   때마다 라이브 끝으로 옮겼다 — 멈춘 장면이 약 13초마다 바뀌고 1080p 패인은 멈춘 채 초당 약 1MB 를 끝없이 받았다(실제
//   로그 3분 반에 패인 셋). 짧은 멈춤(5초)은 버퍼로 바로 잇고, 그보다 길면 한도에 닿기 전에 `suspendLoading` 으로 로더를
//   재운다. 다시 틀면 `resumeLoading` 이 디코드 예산 복귀와 같은 길로 라이브 끝에 돌아온다.
//   `_pauseParked` 는 '이 정지는 사용자의 일시정지가 건 것'이라는 표시다 — Rust 가 건 정지는 play() 로 풀리지 않는다.
const PAUSE_PARK_DELAY_S = 5;
let _pauseParked = false;
let _pauseParkTimer = null;
function clearPausePark() {
    if (_pauseParkTimer) clearTimeout(_pauseParkTimer);
    _pauseParkTimer = null;
    _pauseParked = false;
    releaseLiveMaxLatency();
}
// 멈춘 채 되감은 동안에는 hls.js 의 지연 한도를 푼다 — 한도(16~24초)를 넘긴 자리로 되감으면 다음 재생목록에서
//   synchronizeToLiveEdge 가 라이브 끝으로 끌어가, 되감은 장면 대신 라이브가 떴다. 다시 틀거나 로더를 재울 때 되돌린다.
let _heldLiveMaxLatency = null;   // null 이 아니면 푼 상태, 값은 되돌릴 한도
function holdLiveMaxLatency() {
    if (!hls?.config || _heldLiveMaxLatency !== null || !_liveLatencyCorrectionEnabled) return;
    _heldLiveMaxLatency = hls.config.liveMaxLatencyDuration;
    hls.config.liveMaxLatencyDuration = Number.POSITIVE_INFINITY;
}
function releaseLiveMaxLatency() {
    if (_heldLiveMaxLatency !== null && hls?.config) hls.config.liveMaxLatencyDuration = _heldLiveMaxLatency;
    _heldLiveMaxLatency = null;
}
/// 한도를 바꾸는 곳은 모두 이 함수를 쓴다 — 푼 동안 온 새 한도는 되돌릴 값으로만 적는다.
function setLiveMaxLatency(seconds) {
    if (_heldLiveMaxLatency !== null) _heldLiveMaxLatency = seconds;
    else hls.config.liveMaxLatencyDuration = seconds;
}
function pauseParkAllowed() {
    if (!hls || _suspended || _wantsPlaying || !_liveLatencyCorrectionEnabled) return false;
    const details = hls.latestLevelDetails;
    return !details || details.live;
}
/// `fixedDelay` 를 주면 한도 계산 대신 그만큼 기다린다(멈춘 채 되감은 직후 — 지연이 한도에 가까워 0초가 되면 조각도 못 받고 다시 잔다).
function armPausePark(fixedDelay) {
    if (!pauseParkAllowed()) return;
    if (_pauseParkTimer) clearTimeout(_pauseParkTimer);
    const parkHls = hls;
    const room = hls.config?.liveMaxLatencyDuration - 2 - hls.latency;
    const delay = fixedDelay ?? (Number.isFinite(room) ? Math.min(Math.max(room, 0), PAUSE_PARK_DELAY_S) : PAUSE_PARK_DELAY_S);
    _pauseParkTimer = setTimeout(function() {
        _pauseParkTimer = null;
        if (hls !== parkHls || !video.paused || !pauseParkAllowed()) return;
        suspendLoading();
        _pauseParked = true;   // suspendLoading 이 표시를 지우므로 그 뒤에 세운다
    }, delay * 1000);
}
function play() {
    _wantsPlaying = true;
    const parked = _pauseParked;
    clearPausePark();
    if (parked) {
        _wantsPlayingBeforeSuspend = true;
        resumeLoading();
        return;
    }
    if (_suspended) {
        // [DEC-BG 2026-09-04] **정지된 패인에서 디코드를 시작하지 않는다.**
        //   로더가 멈춰 있으므로(`suspendLoading` 의 stopLoad) 여기서 `video.play()` 를 걸면
        //   남은 back-buffer 만 흘리고 얼어붙는다. 게다가 `confirmRenderedFrame` 이
        //   `_suspended` 에서 리턴하므로 `playStarted` 가 나가지 않아 Swift 는 `isPlaying`
        //   을 영원히 false 로 보고, 그 상태가 곧 배경 복귀 경로의 '재생 실패' 오판이었다.
        //   재생 의도는 바로 위/아래 두 줄에 기록되고, 실제 재생은 `resumeLoading` 의
        //   100ms 콜백(첫 play 재시도 → forceLiveResync)이 소유한다.
        //   ⚠ 되돌릴 때: `attemptFirstPlay` 의 `_suspended` 가드(STALL-9/SELF-3)와 짝이다.
        //     그 가드만 두고 여기를 열면 첫 play 가 끝난 세션에서 같은 어긋남이 되살아난다.
        _wantsPlayingBeforeSuspend = true;
        return;
    }
    if (endedAtStreamEnd()) return;   // 끝난 라이브를 다시 틀면 맨 앞으로 되감긴다(player-stream-end.js)
    noteStartupPlayIntent();
    // autoplay=false로 source를 준비한 세션도 동일한 first-play state machine을 거친다.
    // raw video.play()만 호출하면 closure-local 완료 상태와 retry 핸들이 남아 후속 fragment가
    // 다시 mute/play를 수행한다.
    if (_firstPlayRetry && !_firstPlayDone) {
        const retry = _firstPlayRetry;
        try { retry(); } catch (e) {}
        if (_firstPlayTimer) clearTimeout(_firstPlayTimer);
        _firstPlayTimer = setTimeout(retry, 4000);
        return;
    }
    const frameGeneration = armFrameConfirmation();
    video.play().catch(function(e) {
        cancelFrameConfirmation(true, frameGeneration);
        notePlayRejected('play', e);
    });
}
function pause() {
    notePauseIntent();
    video.pause();
}
/// 사용자 일시정지의 장부 — 재생 의도를 내리고 예약된 재개·리싱크·복구 콜백을 모두 끊는다. `<video>` 는 건드리지 않는다
/// (PiP 창 단추처럼 이미 멈춘 요소의 일시정지를 받아들일 때도 같은 장부를 쓴다 — adoptPipTransport).
function notePauseIntent() {
    endClockStall();   // 멈춘 시간을 '아직 시계가 멈춤'으로 읽지 않게(player-recovery.js)
    releaseFallbackCatchup('pause');
    releaseWebCatchup('pause');
    _wantsPlaying = false;
    if (_suspended) _wantsPlayingBeforeSuspend = false;
    _pausedWhileWantingPlayAt = 0;
    // JS 안에 이미 예약된 resume/resync/stall callback도 사용자 pause의 일부로 취소한다.
    _resumeGeneration += 1;
    cancelVisibilityResync();
    if (_resumeTimer) { clearTimeout(_resumeTimer); _resumeTimer = null; }
    _resyncGeneration += 1;
    _resyncInFlight = false;
    _recoveryGeneration += 1;
    if (_stallStageTimer) { clearTimeout(_stallStageTimer); _stallStageTimer = null; }
    _recoveryInFlight = false;
    // [54차 A] 'waiting' 의 6초 복구 예약도 — 남아 있으면 멈췄다 다시 튼 직후(재개 기준 수백 ms) 복구가 걸려 시도 횟수가 쌓였다.
    if (_waitingTimer) { clearTimeout(_waitingTimer); _waitingTimer = null; }
    cancelFrameConfirmation(true);
    // (감사 0234-P02) 디바운스 중인 정체 보고도 걷는다 — 멈춘 뒤 400ms 타이머가 남아 있다 다시 틀 때 섞였다. 이미 보낸 'stalled' 보고는 그대로.
    clearStallReportTimer();
    // [30차] 재버퍼 중 일시정지 — 사용자가 멈춘 시간은 재버퍼가 아니다. 예전엔 'stalled' 보고 뒤 멈추면 다시 'playing' 이
    //   올 때까지(몇 분이든) 재버퍼 누적·최장에 더해져 재생 정보가 "재버퍼 1번 · 312.4초" 를 보였다. 보고 상태는 그대로 두고
    //   (Rust 는 다음 'playing' 으로 재버퍼 끝을 안다) 시계만 닫는다 — 다시 틀었는데 아직 굶었으면 'waiting' 이 다시 연다.
    if (_stallReported) closeRebuffer(monotonicNow());
    // [30차] 첫 장 전에 멈췄으면 첫 재생 시간은 다시 틀 때부터 잰다(resetPlaybackTimings 주석).
    noteStartupWait();
    armPausePark();
}
// [68차] 멈추면 표면 첫 장 무장과 지연 추적 타이머도 놓는다 — 예전엔 표면을 다시 보인 뒤 3초 안에 멈춘 패인이 3초 뒤
//   surfaceFirstFrame{timedOut} 을 보냈고, 디버그 로그 세션의 250ms 지연 추적 타이머는 멈춘 뒤에도 페이지가 살아 있는 동안 돌았다
//   (다음 loadSource 가 다시 켠다). 내부 복구(destroyHls 만 부름)는 그대로 둔다.
function stop() { video.pause(); video.playbackRate = 1.0; destroyHls(); cancelSurfaceShown(); setLatencyTrace(false); }
let _parkedLiveSeekSerial = 0;
function seek(time) {
    _parkedLiveSeekSerial += 1;
    endClockStall();   // 뒤로 옮긴 자리를 '아직 시계가 멈춤'으로 읽지 않게(player-recovery.js)
    performPlaybackSeek(time, 'userSeek');
    // 재운 로더는 버퍼 밖으로 되감은 장면을 받을 수 없다 — 시크한 자리부터 받게 깨웠다가 다시 재운다(깨우기 전에 옮겨야 옛 자리를 받지 않는다).
    if (_pauseParked) resumeLoading(true);
    if (!_wantsPlaying && !_suspended) {
        holdLiveMaxLatency();
        armPausePark(PAUSE_PARK_DELAY_S);
    }
}
function seekToLiveEdge() {
    if (!hls) return;
    releaseLiveMaxLatency();
    if (_pauseParked) {
        // 재운 로더는 지금의 라이브 끝을 모른다 — 깨워 새 재생목록을 받은 뒤 옮기고 다시 재운다(멈춘 채 → 로 라이브까지 온 경우).
        const parkedHls = hls;
        const serial = ++_parkedLiveSeekSerial;
        parkedHls.once(Hls.Events.LEVEL_UPDATED, function() {
            if (hls !== parkedHls || _suspended || _wantsPlaying || serial !== _parkedLiveSeekSerial) return;
            if (parkedHls.liveSyncPosition > 0) performPlaybackSeek(parkedHls.liveSyncPosition, 'userLive');
        });
        resumeLoading(true);
        armPausePark(PAUSE_PARK_DELAY_S);
        return;
    }
    // 사용자가 명시적으로 '실시간'을 요청한 경로는 누적 stallCount가 아니라 프로파일의
    // 웹 패리티 기준으로 이동한다. 자동 복구는 correctionTargetLatency()가 grace를 담당한다.
    //   기존 liveSyncPosition 직행은 edge−TARGETDURATION(10s) 플로어에 걸려
    //   '엣지 복귀'가 오히려 10s+ 뒤로 점프했다 (웹 대비 상시 지연의 근본 원인).
    //   [hls.js 포크 2026-10-05] 포크에서는 플로어가 세그먼트 기준이라 결과가 같다 — 목표 지연을 앱이 정하는 경로로 유지.
    if (v2OwnsLatency()) { seekToLatency(v2HlsEquivalentTarget()); return; }
    const t = configuredLiveTargetLatency();
    seekToLatency(t);
}

// [BG Latency 2026-07-11] gap-crossing 하드 리싱크 — 백그라운드/가림/디스플레이 슬립으로
//   video.currentTime 이 프리즈된 동안 라이브 엣지는 계속 전진해 지연이 1:1 로 쌓인 뒤,
//   복귀해도 seekByDriftMs 가 '현재 buffered range 안'으로만 이동하도록 클램프돼(엣지 데이터는
//   갭 건너편의 별도 range) 지연을 회수하지 못하던 문제를 해소한다. 여기서는 video.currentTime
//   을 목표 위치(엣지−targetLatency)로 직접 점프시켜 hls.js 가 그 위치의 fragment 를 새로
//   로드(onMediaSeeking→tick)하게 한다. 이는 Swift lifecycle(가림/활성 전환/7s 백그라운드
//   루프)에서 evaluateJavaScript 로 구동되므로, 페이지 자체 setInterval 이 스로틀돼도 동작한다.
function forceLiveResync(loaderAlreadyStarted = false) {
    if (!hls || !video || !_liveLatencyCorrectionEnabled || !_wantsPlaying) return;
    // [SysUsage 4차 2026-07-25] 정지된 패인은 **되살리지 않는다**.
    //   기존엔 여기서 resumeLoading() 을 불러 fragment 다운로드·디코드·오디오를 전부 재개했는데,
    //   `_suspended` 는 메뉴 이탈 완전정지 또는 디코드 예산 차단으로 **의도적으로** 멈춘 상태다.
    //   백그라운드 지연 트리밍 루프(7s)가 이 경로로 정지된 패인을 되살려 완전정지를 무효화했고,
    //   Swift 쪽 `isLoadingSuspended` 는 true 로 남아 코디네이터가 이를 인지하지 못했다 →
    //   재개된 패인이 PDT/PID 없이(소유권만 잡힌 채) 재생돼 지연 보정 주체가 사라졌다.
    //   재개는 resumeLoading() 이 유일한 진입점이며, 그 경로가 startLoad 직후 스스로
    //   forceLiveResync() 를 호출하므로 리싱크 커버리지 손실도 없다.
    if (_suspended) return;
    // [재개 순서 2026-12-18] 재개 라이브 이동이 보류 중이면 옛 버퍼를 재생하지 않는다 — 그쪽이 착지 뒤 play() 한다(prepareResumeLiveJump).
    if (resumeLiveJumpPending() || endedAtStreamEnd()) return;
    // [잔여수정 2026-08-12 STALL-1] 거부를 무신호로 버리지 않는다(출처만 기록 — 보고는
    //   `recoverSilentlyPausedPane` 이 지속 상태를 확정할 때 한 번에 한다).
    // resumeLoading이 직전에 first-play를 재시도했다면 동일한 프레임 확인이 이미 pending이다.
    // 그 상태를 단일 권위로 삼아 중복 play()를 막되 공개 JS API의 무인자 계약은 보존한다.
    if (video.paused && !_pendingFrameConfirmation) {
        const frameGeneration = armFrameConfirmation();
        video.play().catch(function(e) {
        cancelFrameConfirmation(true, frameGeneration);
        notePlayRejected('forceLiveResync', e);
        });
    }
    // 가림 중에는 오디오 재개만 허용한다. 페이지의 지연 값과 seeked 이벤트가
    // 스로틀되므로 주기적인 startLoad/seek가 정상 로드를 취소하는 순환을 만든다.
    // visibilitychange가 실제 복귀 시 신선한 값으로 다시 보정한다.
    if (document.hidden) return;
    // 값싼 사전 점검 — 이미 목표 근처면 startLoad 재무장/재버퍼 없이 즉시 종료(정상 경로 무비용).
    const preLat = hls.latency, preTgt = correctionTargetLatency();
    if (preLat > 0 && preTgt > 0 && (preLat - preTgt) < BG_RESYNC_MIN_DRIFT_S) return;
    const now = Date.now();
    // 벽시계가 뒤로 갔으면(음수 간격) 쿨다운으로 보지 않는다 — 예전엔 시계가 앞 리싱크 시각을 다시 지날 때까지 막혔다(40차 T-X37).
    const sinceResync = now - _lastResync;
    if (_resyncInFlight || (sinceResync >= 0 && sinceResync < HARD_RESYNC_COOLDOWN_MS)) return;
    _resyncInFlight = true;
    if (!loaderAlreadyStarted) _resyncBaseEnd = lastBufferedEnd();   // 재개 경로는 resumeLoading 이 먼저 적었다
    const resyncHls = hls;
    const generation = ++_resyncGeneration;
    // 로더 재무장 + 레벨 플레이리스트 강제 갱신 → 엣지/age 가 stale 이 아니게 만든 뒤 seek.
    // [Rebuffer fix 2026-07-26] **로더가 이미 세그먼트를 채우는 중이면 재무장하지 않는다.**
    //   hls.startLoad() 는 내부에서 stopLoad() 를 먼저 실행해 진행 중인 fragment 요청을
    //   취소한다. webParity(3.0s) 처럼 얇은 라이브 버퍼에서는 그 취소가 곧바로 한 세그먼트
    //   구멍이 되어, 앱 활성/가림 복귀·7s 백그라운드 트리밍 틱마다 재버퍼링을 스스로 만들었다
    //   (드리프트 2s 만 넘으면 이 경로가 열린다 — 정상 재생 중에도 흔한 값).
    //   진짜로 굶은 경우(전방 버퍼 < 1s = 프리즈/정지 복귀)에만 재무장하고, 그 외에는 이미
    //   돌고 있는 플레이리스트 갱신(LEVEL_UPDATED, ≈세그먼트 주기)을 기다렸다 seek 만 한다.
    const preRange = bufferedRangeContaining(video.currentTime);
    const preAhead = preRange ? Math.max(0, preRange.end - video.currentTime) : 0;
    runtimeDiagnostic('resync_requested', 'debug', Object.assign(positionDiagnosticFields(), {
        resyncGeneration: generation, outcome: !loaderAlreadyStarted && preAhead < RESYNC_RELOAD_MIN_BUFFER_S
            ? 'reloadThenWait' : 'waitForPlaylist',
    }));
    if (!loaderAlreadyStarted && preAhead < RESYNC_RELOAD_MIN_BUFFER_S) {
        try { resyncHls.startLoad(-1); } catch (e) {}
    }
    let done = false;
    const apply = function() {
        if (done) return;
        done = true;
        try { resyncHls.off(Hls.Events.LEVEL_UPDATED, apply); } catch (e) {}
        // 소스/인스턴스가 바뀐 뒤 도착한 이전 콜백은 새 채널을 건드리지 않는다.
        if (generation !== _resyncGeneration || hls !== resyncHls || !_wantsPlaying) return;
        _resyncInFlight = false;
        // 대기 중 가려졌다면 실제 복귀 보정의 쿨다운을 소비하지 않는다.
        if (document.hidden) {
            runtimeDiagnostic('resync_decision', 'debug', {resyncGeneration: generation, outcome: 'hidden'});
            return;
        }
        runtimeDiagnostic('resync_decision', 'debug', {resyncGeneration: generation, outcome: 'apply'});
        applyResyncSeek();
        _lastResync = Date.now();
    };
    // 최신 레벨 갱신을 1회 기다렸다가 seek. 안전망: 1.5초 내 미발화 시 강제 실행.
    try { resyncHls.on(Hls.Events.LEVEL_UPDATED, apply); } catch (e) {}
    setTimeout(apply, 1500);
}

// [재개 순서 2026-12-18] 쉬던 패인의 짧은 재개(재생목록 창 안). 예전 순서는 ① 쉬기 전 위치에서 startLoad → ② 100ms 뒤
//   forceLiveResync 가 play() 로 옛 버퍼(쉬기 직전 2~3초)를 재생 — 그 순간 사전 점검이 읽는 hls.latency 는 쉬기 전 값이라 리싱크가
//   그냥 빠진다 → ③ 600ms 뒤 두 번째 호출이 LEVEL_UPDATED 를 기다려 버퍼 밖 라이브 자리로 시크 → 조각을 받는 동안 멈춤.
//   화면은 '옛 장면 1초 → 라이브로 건너뜀 → 0.4~0.8초 멈춤' 이었다(앱 로그 03:47:47 pane4 ct 1725.5 → 1초 뒤 1810.0, seeks·waits +1;
//   02:23:53 pane2/pane4 ct 56.7/51.9 → 150.9/150.5).
//   이제 재개 때 쉰 시간까지 넣은 지연(hls.js estimateLiveEdge 와 같은 edge + age − currentTime — age 는 벽시계로 늘어난다)을 미리 재,
//   목표보다 BG_RESYNC_MIN_DRIFT_S 넘게 뒤질 것이면 옛 버퍼를 재생하지 않는다. 새 재생목록(LEVEL_UPDATED)으로 라이브 목표를 정해
//   시크하고, 그 자리 첫 조각이 붙어 시크가 끝날 때(seeked·FRAG_BUFFERED) play() 한다 — 그동안 화면은 마지막 프레임이다.
//   (재생목록이 오기 전 시크는 MSE 라이브 seekable 끝 = 쉬기 전 재생목록 끝에 잘려 쓸모가 없다.)
//   ⚠ 소유 경계: 첫 play 가 확정되지 않은 세션(_firstPlayRetry — STALL-9)·치명 복구를 미뤄 둔 재개·되감기·v2(v2AbsorbResync 가
//     제 정밀 시크를 한다)·가린 창은 손대지 않는다. 재생목록 창보다 오래 쉬어 창 밖으로 밀린 경우(age ≥ totalduration)도 여기서
//     다루지 않는다 — 그 재개는 다시 싣는 쪽이 맡는다.
//   ⚠ 보류 중에는 forceLiveResync·무신호 정지 자가복구가 play() 를 걸지 않는다(resumeLiveJumpPending). 보류는 세대 토큰
//     (_resumeGeneration — suspendLoading·사용자 pause 가 올린다)과 인스턴스로 묶이고, 재생목록 1.5초·착지 3초 안전망으로 반드시 끝난다.
const RESUME_JUMP_PLAYLIST_TIMEOUT_MS = 1500;
const RESUME_JUMP_LANDING_TIMEOUT_MS = 3000;
const RESUME_JUMP_SEEKABLE_POLL_MS = 50;
let _resumeJump = null;   // { hls, generation, phase: 'playlist'|'landing', target, seekIssued, at, timer, poll, onUpdated, onBuffered }
function resumeLiveJumpPending() {
    const j = _resumeJump;
    return !!j && j.hls === hls && j.generation === _resumeGeneration && !_suspended;
}
function endResumeLiveJump() {
    const j = _resumeJump;
    _resumeJump = null;
    if (!j) return null;
    if (j.timer) clearTimeout(j.timer);
    if (j.poll) clearTimeout(j.poll);
    try { j.hls.off(Hls.Events.LEVEL_UPDATED, j.onUpdated); } catch (e) {}
    try { j.hls.off(Hls.Events.FRAG_BUFFERED, j.onBuffered); } catch (e) {}
    return j;
}
function resumeJumpStillValid(j) {
    return _resumeJump === j && hls === j.hls && j.generation === _resumeGeneration && !_suspended &&
        _wantsPlaying && _liveLatencyCorrectionEnabled;
}
/// resumeLoading 이 로더를 다시 켜기 **전에** 한 번 부른다. 보류를 시작했으면 true.
function prepareResumeLiveJump() {
    endResumeLiveJump();
    if (!hls || !video || !_wantsPlaying || !_liveLatencyCorrectionEnabled || _timeshiftMode || _firstPlayRetry ||
        _deferredFatalRecoveryAction || document.hidden || v2Active() || !hasParsedLevels()) return false;
    const details = hls.latestLevelDetails;
    const ct = video.currentTime;
    if (!details || !details.live || !(ct > 0)) return false;
    const age = Number(details.age) || 0;
    const playlistWindow = details.totalduration > 0 ? details.totalduration : 30;
    if (age >= playlistWindow) return false;
    const tgt = correctionTargetLatency();
    const predictedLatency = details.edge + age - ct;
    if (!(tgt > 0) || !(predictedLatency - tgt >= BG_RESYNC_MIN_DRIFT_S)) return false;
    const j = _resumeJump = { hls: hls, generation: _resumeGeneration, phase: 'playlist', target: NaN, seekIssued: false,
        at: monotonicNow(), timer: 0, poll: 0, onUpdated: null, onBuffered: null };
    j.onUpdated = function() { resumeJumpPlaylistArrived(j); };
    j.onBuffered = function() { resumeJumpCheckLanded(j); };
    try { hls.on(Hls.Events.LEVEL_UPDATED, j.onUpdated); } catch (e) {}
    j.timer = setTimeout(function() { resumeJumpTimedOut(j); }, RESUME_JUMP_PLAYLIST_TIMEOUT_MS);
    runtimeDiagnostic('resume_live_jump', 'debug', Object.assign(positionDiagnosticFields(), {
        outcome: 'hold', predictedLatency: predictedLatency, targetLatencySeconds: tgt, playlistAge: age,
    }));
    return true;
}
function resumeJumpPlaylistArrived(j) {
    if (_resumeJump !== j || j.phase !== 'playlist') return;
    if (!resumeJumpStillValid(j)) { endResumeLiveJump(); return; }
    try { j.hls.off(Hls.Events.LEVEL_UPDATED, j.onUpdated); } catch (e) {}
    if (j.timer) clearTimeout(j.timer);
    const details = hls.latestLevelDetails;
    const tgt = correctionTargetLatency();
    if (!details || !(tgt > 0)) { finishResumeLiveJump(j, 'noTarget'); return; }
    // applyResyncSeek 과 같은 목표(새 재생목록의 엣지 − 목표 지연). 상한은 재생목록 끝 − 0.5초 — seekable 끝(아래 대기)이 그
    //   끝까지 늘어나면 반드시 닿는 자리다(추정 엣지 edge + age 를 상한으로 두면 영영 닿지 않아 옛 장면에 남을 수 있다).
    const edge = details.edge + (Number(details.age) || 0);
    let target = Math.min(edge - tgt, details.edge - 0.5);
    const floor = hls.liveSyncPosition;
    if (!(target > 0) && floor > 0) target = floor;
    j.phase = 'landing';
    j.target = target;
    try { hls.on(Hls.Events.FRAG_BUFFERED, j.onBuffered); } catch (e) {}
    j.timer = setTimeout(function() { resumeJumpTimedOut(j); }, RESUME_JUMP_LANDING_TIMEOUT_MS);
    _lastResync = Date.now();   // 재개 100ms·600ms 의 forceLiveResync 가 같은 복귀를 다시 하지 않게(쿨다운)
    resumeJumpSeek(j);
}
/// 앱은 liveDurationInfinity 를 쓰지 않아 seekable 끝 = MediaSource.duration = 재생목록 끝이다. buffer-controller 는 새 재생목록의
/// 길이를 SourceBuffer 가 비었을 때(blockUntilOpen) 반영하므로, 그 전에 시크하면 쉬기 전 끝에 잘려 옛 장면에 착지한다 — 늘어날 때까지 기다린다.
function resumeJumpSeek(j) {
    j.poll = 0;
    if (_resumeJump !== j) return;
    if (!resumeJumpStillValid(j)) { endResumeLiveJump(); return; }
    const ct = video.currentTime;
    // hls.js 가 지연 한도(synchronizeToLiveEdge)로 먼저 옮겼거나 실제 지연이 작으면 시크하지 않고 착지만 기다린다.
    if (!(j.target > ct + BG_RESYNC_MIN_DRIFT_S)) { j.seekIssued = true; resumeJumpCheckLanded(j); return; }
    const ranges = video.seekable;
    const seekableEnd = ranges && ranges.length ? ranges.end(ranges.length - 1) : video.duration;
    if (Number.isFinite(seekableEnd) && seekableEnd < j.target) {
        j.poll = setTimeout(function() { resumeJumpSeek(j); }, RESUME_JUMP_SEEKABLE_POLL_MS);
        return;
    }
    j.seekIssued = true;
    armResyncLandingCheck();
    performPlaybackSeek(j.target, 'resumeLiveJump');
}
function resumeJumpCheckLanded(j) {
    if (_resumeJump !== j || j.phase !== 'landing' || !j.seekIssued) return;
    if (!resumeJumpStillValid(j)) { endResumeLiveJump(); return; }
    if (video.seeking || !bufferedRangeContaining(video.currentTime, 0)) return;
    finishResumeLiveJump(j, 'landed');
}
function resumeJumpTimedOut(j) {
    if (_resumeJump !== j) return;
    if (!resumeJumpStillValid(j)) { endResumeLiveJump(); return; }
    if (j.phase === 'playlist' || !j.seekIssued) {
        // 새 재생목록이나 늘어난 seekable 이 늦다 — 예전 길(옛 버퍼 재생 + LEVEL_UPDATED 를 기다리는 리싱크)로 넘긴다.
        endResumeLiveJump();
        runtimeDiagnostic('resume_live_jump', 'debug', { outcome: j.phase === 'playlist' ? 'playlistTimeout' : 'seekableTimeout' });
        _lastResync = 0;
        forceLiveResync(true);
        return;
    }
    finishResumeLiveJump(j, 'landingTimeout');   // 못 붙었어도 재생은 건다 — 그다음은 스톨 복구가 맡는다
}
function finishResumeLiveJump(j, outcome) {
    endResumeLiveJump();
    runtimeDiagnostic('resume_live_jump', 'debug', Object.assign(positionDiagnosticFields(), {
        outcome: outcome, seekTo: Number.isFinite(j.target) ? j.target : undefined, holdMs: Math.round(monotonicNow() - j.at),
    }));
    if (!video.paused || _pendingFrameConfirmation) return;
    const frameGeneration = armFrameConfirmation();
    video.play().catch(function(e) {
        cancelFrameConfirmation(true, frameGeneration);
        notePlayRejected('resumeLiveJump', e);
    });
}
// 착지 확인 — 시크가 끝나는 순간(그 자리 조각이 붙어 readyState 가 오른 뒤)이 가장 이르다.
video.addEventListener('seeked', function() {
    const j = _resumeJump;
    if (j) resumeJumpCheckLanded(j);
});

// [복귀 시크 어긋남 2026-12-18] 복귀 시크 뒤 새로 받은 미디어가 재생목록 시각과 전혀 다른 곳(실제 로그 +100초, +7000초)에
//   붙는 일이 있다. 시크 자리에는 버퍼가 영영 생기지 않아 5초 뒤 SEEK_NEVER_COMPLETED 기록만 남고 화면이 15~40초 멈췄다.
//   먼 구간으로 시크하면 hls.js 가 라이브 끝으로 다시 끌어와 왕복하므로, 어긋남이 확실할 때만 STAGE 4 와 같은 내부 재로드를
//   한 번 한다. 새 구간이 아직 없는 단순히 느린 로드는 건드리지 않는다(받던 조각이 취소된다).
const RESYNC_LANDING_CHECK_MS = 2000;
const RESYNC_LANDING_OFFSET_S = 5;
const RESYNC_LANDING_COOLDOWN_MS = 60000;
let _resyncLanding = null;
// 로더를 다시 켜기 **전**의 버퍼 끝. 쉬던 패인은 어긋난 조각이 복귀 시크보다 먼저 붙을 수 있어, 시크 직전 값으로는 늘어난 것을 모른다.
let _resyncBaseEnd = null;
let _lastLandingReloadAt = -Infinity;
function lastBufferedEnd() {
    const ranges = video.buffered;
    return ranges && ranges.length ? ranges.end(ranges.length - 1) : 0;
}
function armResyncLandingCheck() {
    const landing = _resyncLanding = { hls: hls, bufferedEnd: _resyncBaseEnd ?? lastBufferedEnd() };
    setTimeout(function() { if (_resyncLanding === landing) reloadIfResyncMisplaced(); }, RESYNC_LANDING_CHECK_MS);
}
function reloadIfResyncMisplaced() {
    const landing = _resyncLanding;
    if (!landing || hls !== landing.hls || !_wantsPlaying || _suspended || document.hidden || _timeshiftMode ||
        _recoveryInFlight || !video.seeking || bufferedRangeContaining(video.currentTime)) return false;
    const details = hls.latestLevelDetails;
    const ranges = video.buffered;
    if (!details || !ranges.length || !_currentSourceURL || !_currentSourceProfile) return false;
    if (!(ranges.start(ranges.length - 1) > details.edge + RESYNC_LANDING_OFFSET_S) ||
        !(lastBufferedEnd() > landing.bufferedEnd + 0.1)) return false;
    const now = monotonicNow();
    if (now - _lastLandingReloadAt < RESYNC_LANDING_COOLDOWN_MS) return false;
    if (!reserveFullReload(Date.now())) return false;
    _lastLandingReloadAt = now;
    _resyncLanding = null;
    postPlaybackDiagnostic('error', Object.assign(playbackDiagnosticFields(), {
        fatal: false, recoverable: true, type: 'RESYNC_MISPLACED_RELOAD',
        details: 'buffered ' + ranges.start(ranges.length - 1).toFixed(1) + ' past edge ' + details.edge.toFixed(1),
    }));
    loadSource(_currentSourceURL, _currentSourceProfile, true);
    return true;
}

// [BG Latency 2026-07-11] 하드 리싱크의 실제 seek — 신선한 엣지/targetLatency 기준.
//   엣지는 seekable.end 로 교차검증(과대추정 방지)하고, 목표는 liveSyncPosition 을 플로어로,
//   edge−0.5 를 상한으로 클램프해 '엣지 이후 미버퍼 void 로 seek → 영구 waiting' 을 막는다.
function applyResyncSeek() {
    // [잔여수정 2026-08-11 STALL-2] 정지/보정 해제 상태에서는 seek 하지 않는다(보강).
    //   1차 방어는 suspendLoading 의 세대 토큰 증가이고, 이건 그 뒤에도 이 함수가 다른
    //   경로로 불릴 수 있음을 감안한 마지막 문턱이다 — 여기서 seek+play 하면 '정지된 패인이
    //   스스로 되살아나는' 결함(2026-07-25 forceLiveResync 진입부 수정과 같은 계열)이 된다.
    if (_suspended || document.hidden || !_liveLatencyCorrectionEnabled || !_wantsPlaying) return;
    if (!hls || !video) return;
    if (v2AbsorbResync()) return;
    const lat = hls.latency, tgt = correctionTargetLatency();
    if (!(lat > 0) || !(tgt > 0)) return;
    if (lat - tgt < BG_RESYNC_MIN_DRIFT_S) return;
    let edge = video.currentTime + lat;
    if (video.seekable && video.seekable.length > 0) {
        const se = video.seekable.end(video.seekable.length - 1);
        if (se > 0) edge = Math.min(edge, se);
    }
    let target = edge - tgt;
    const floor = hls.liveSyncPosition;
    // 계산이 비정상(≤0 또는 엣지 이상)이면 항상 로드 가능한 liveSyncPosition 으로 폴백.
    if (!(target > 0) || target >= edge) {
        target = (floor > 0) ? floor : target;
    }
    target = Math.min(target, edge - 0.5);
    // [Rebuffer fix 2026-07-26] **전방 런웨이 보존.** `edge` 는 '추정' 라이브 엣지
    //   (playlist edge + age)라 실제로 다운로드된 버퍼 끝보다 최대 한 플레이리스트 갱신
    //   주기(≈세그먼트 1개)만큼 앞서 있다. 그래서 edge−0.5 상한만으로는 목표가 버퍼 끝을
    //   넘거나 끝에서 수백 ms 안쪽에 착지했고, 가림/활성 복귀 스냅마다 곧바로 waiting →
    //   버퍼링이 떴다(다른 모든 자동 seek 는 MIN_FORWARD_BUFFER_AFTER_SEEK_S 로 보호되는데
    //   이 경로만 clamp 를 통째로 우회했다).
    //   ⚠ 갭 건너편(장시간 프리즈로 stale 해진 버퍼) 점프는 그대로 허용해야 한다 — 그게 이
    //     함수의 존재 이유다. 따라서 목표가 '현재 range 끝 근처'로 들어올 때만 클램프한다.
    const liveRange = bufferedRangeContaining(video.currentTime);
    if (liveRange && target <= liveRange.end + BG_RESYNC_MIN_DRIFT_S) {
        target = Math.min(target, liveRange.end - MIN_FORWARD_BUFFER_AFTER_SEEK_S);
    }
    // 정상 재생 중 목표가 현재 버퍼보다 훨씬 멀어도 미버퍼 구간으로 점프하지 않는다.
    // 기존 2초 경계 밖은 무조건 갭 복구로 취급해, 지연 증가가 오히려 waiting을 만들었다.
    // 실제 정체(4초), 버퍼 고갈, 일시 정지 복귀에는 기존 갭 횡단 복구를 유지한다.
    const progressing = !video.paused && video.readyState >= 3 &&
        Date.now() - _lastCTChangeAt < 4000;
    if (liveRange && progressing &&
        liveRange.end - video.currentTime >= RESYNC_RELOAD_MIN_BUFFER_S) {
        target = Math.min(target, liveRange.end - MIN_FORWARD_BUFFER_AFTER_SEEK_S);
    }
    // 뒤로 가거나 미미한 이동이면 무개입(전방 점프만 지연을 회수).
    if (!(target > video.currentTime + 0.25)) return;
    armResyncLandingCheck();
    performPlaybackSeek(target, 'foregroundResync'); // 'seeking' 리스너가 시크 중 스톨 보고를 억제한다.
                                  // (STALL-7: 그 해제는 'seeked' 또는 armSeekGuard 워치독이 한다.)
    video.play().catch(function(e) { notePlayRejected('applyResyncSeek', e); });
}
// [v6.1 / 2026-07-09] 초기/저빈도 위치 자기보정 — collectMetrics(2s) 틱에서 호출.
// Unowned live panes converge with a stable 3% rate instead of seeking every eight seconds.
// Swift PID, matchWeb v2 and user rates retain ownership; targets and DVR positions stay intact.
let _fallbackCatchupRate = 0;
let _requestedPlaybackRate = 1.0;
function releaseFallbackCatchup(reason) {
    if (!(_fallbackCatchupRate > 0)) return;
    const ownedRate = _fallbackCatchupRate;
    _fallbackCatchupRate = 0;
    // Never overwrite a rate another owner has already applied.
    if (Math.abs(video.playbackRate - ownedRate) < 0.001) video.playbackRate = 1.0;
    runtimeDiagnostic('latency_catchup_changed', 'debug', {reason: reason, playbackRate: video.playbackRate});
}
function maybeCorrectLatency() {
    if (v2OwnsLatency() || _webLl.requested || !hls || !video || !_liveLatencyCorrectionEnabled || video.paused ||
        (document.hidden && !bgTimersActive()) ||
        _isSeeking || _recoveryInFlight || _suspended || _latencyOwnedByController ||
        Math.abs(_requestedPlaybackRate - 1.0) > 0.001) {
        releaseFallbackCatchup('inactiveOrOwned');
        return;
    }
    const t = correctionTargetLatency(), lat = hls.latency;
    if (!Number.isFinite(t) || !Number.isFinite(lat) || !(t > 0) || !(lat > 0)) {
        releaseFallbackCatchup('invalidLatency');
        return;
    }
    const drift = lat - t;
    const range = bufferedRangeContaining(video.currentTime);
    if (video.readyState < 3 || !range ||
        range.end - video.currentTime <= MIN_FORWARD_BUFFER_AFTER_SEEK_S + LATENCY_CATCHUP_BUFFER_MARGIN_S) {
        releaseFallbackCatchup('bufferReserve');
        return;
    }
    if (drift <= LATENCY_CATCHUP_STOP_DRIFT_S) {
        releaseFallbackCatchup('targetReached');
        return;
    }
    if (!_fallbackCatchupRate && (drift < LATENCY_CORRECTION_MIN_DRIFT_S ||
        Math.abs(video.playbackRate - 1.0) > 0.001)) return;
    if (_fallbackCatchupRate && Math.abs(video.playbackRate - _fallbackCatchupRate) > 0.001) {
        _fallbackCatchupRate = 0;
        return;
    }
    if (!_fallbackCatchupRate) {
        _fallbackCatchupRate = LATENCY_CATCHUP_RATE;
        video.playbackRate = LATENCY_CATCHUP_RATE;
        runtimeDiagnostic('latency_catchup_changed', 'debug', {
            reason: 'backlog', playbackRate: video.playbackRate, latencySeconds: lat,
            targetLatencySeconds: t, bufferAhead: range.end - video.currentTime,
        });
    }
}
// [v6 / 2026-07-09] 목표 지연(targetSec) 위치로 직접 seek.
//   hls.latency = (edge + age) − currentTime 이므로 drift = latency − target.
//   seekByDriftMs 의 buffered 클램프를 재사용해 미버퍼 위치 seek 을 방지 — 큰 격차는
//   (버퍼 확장 → 다음 제어 사이클 재-seek) 반복으로 안전하게 수렴한다.
function seekToLatency(targetSec) {
    // 탐색은 재생 의도를 바꾸지 않는다(형제 seekByDriftMs 와 같게) — 예전엔 세 갈래 모두 play() 를 불러,
    // 사용자가 일시정지한 동안 늘어난 지연을 Rust 지연 보정이 당기면 방송이 저절로 다시 재생됐다.
    if (!hls || !video || _suspended || endedAtStreamEnd()) return;
    const lat = hls.latency;
    if (!(lat > 0) || !(targetSec > 0)) {
        // 라이브 메타 미확보 — 기존 liveSyncPosition 폴백.
        if (hls.liveSyncPosition !== undefined && hls.liveSyncPosition > 0) {
            seekByDriftMs(
                (hls.liveSyncPosition - video.currentTime) * 1000,
                MIN_FORWARD_BUFFER_AFTER_SEEK_S
            );
        }
        if (_wantsPlaying) video.play().catch(function() {});
        return;
    }
    const driftMs = (lat - targetSec) * 1000;
    // [Micro-stutter 2026-08-08] 250→400ms — 데드존 근처의 잔차 seek 는 MSE 플러시만
    //   만들고 체감 위치는 안 바뀐다. rate PID 가 수렴할 여유를 남긴다.
    if (Math.abs(driftMs) < 400) {
        if (_wantsPlaying) video.play().catch(function() {});
        return;
    }
    const moved = seekByDriftMs(driftMs, MIN_FORWARD_BUFFER_AFTER_SEEK_S);
    if (!moved) {
        // 아직 목표 위치가 버퍼되지 않은 경우 로딩만 이어간다. 미버퍼 위치를 seek하면
        // 스스로 waiting을 만드는 악순환이므로 현재 프레임을 유지한다.
        // [Rebuffer fix 2026-09-04] **굶었을 때만 로더를 재무장한다.**
        //   형제 경로 `forceLiveResync` 가 [Rebuffer fix 2026-07-26] 로 이미 배운 것과 같은
        //   결함이 여기 남아 있었다: `hls.startLoad()` 는 내부에서 `stopLoad()` 를 먼저 돌려
        //   진행 중인 fragment 요청을 **취소**한다(hls.min.js StreamController.startLoad →
        //   stopLoad → fragmentLoader.abort/fragCurrent.abortRequests/resetTransmuxer).
        //   그런데 `seekByDriftMs` 가 false 를 돌려주는 조건은 '굶음' 이 아니라 **전방 버퍼
        //   ≤ 2.08s**(= MIN_FORWARD_BUFFER_AFTER_SEEK_S 2.0 + 0.08)다 — webParity(목표 3.0s,
        //   전방 버퍼 1~3s 진동)의 **정상 재생 구간이 통째로 들어온다.** 그래서 지연이 높을
        //   때 PID 가 이 경로를 부를 때마다 받는 중이던 세그먼트를 버리고 처음부터 다시
        //   받았고, 그 취소가 곧 한 세그먼트 구멍 → 재버퍼 → 지연 유지 → 재호출의 자기
        //   강화 루프였다.
        //   재무장이 정당한 구간은 형제와 같은 '진짜 굶음'(전방 < 1.0s)뿐이다.
        const range = bufferedRangeContaining(video.currentTime);
        const ahead = range ? Math.max(0, range.end - video.currentTime) : 0;
        if (ahead < RESYNC_RELOAD_MIN_BUFFER_S) {
            try { hls.startLoad(-1); } catch (e) {}
        }
        if (_wantsPlaying) video.play().catch(function() {});
    }
}
// [2026-05-24] PDT drift snap — drift>0 이면 앱이 웹보다 뒤 → 앞으로 seek.
function bufferedRangeContaining(position, tolerance) {
    const tol = (tolerance == null) ? 0.1 : tolerance;
    try {
        for (let i = 0; i < video.buffered.length; i++) {
            const start = video.buffered.start(i);
            const end = video.buffered.end(i);
            if (position >= start - tol && position <= end + tol) {
                return { start: start, end: end };
            }
        }
    } catch (e) {}
    return null;
}

function latestBufferedRecoveryTarget() {
    try {
        if (!video.buffered.length) return null;
        const index = video.buffered.length - 1;
        const start = video.buffered.start(index);
        const end = video.buffered.end(index);
        if (end - start <= 0.3) return null;
        // 짧은 range에서는 절반을 남기고, 충분히 길면 1.5초를 남겨 다음 세그먼트를
        // 기다릴 시간을 확보한다.
        const reserve = Math.min(
            STALL_RECOVERY_BUFFER_RESERVE_S,
            Math.max(0.15, (end - start) * 0.5)
        );
        return Math.max(start + 0.15, end - reserve);
    } catch (e) {
        return null;
    }
}

function beginSeek() {
    _isSeeking = true;
    _seekGeneration += 1;
    armSeekGuard(_seekGeneration);
    return _seekGeneration;
}

function finishSeek(generation) {
    if (generation != null && generation !== _seekGeneration) return;
    if (_seekReleaseTimer) { clearTimeout(_seekReleaseTimer); _seekReleaseTimer = null; }
    clearSeekGuard();
    _isSeeking = false;
    if (generation == null || _programmaticSeekGeneration === generation) {
        _programmaticSeekGeneration = 0;
    }
    _lastCT = video.currentTime;
    _lastCTChangeAt = Date.now();
    if (_pendingStallAfterSeek) {
        _pendingStallAfterSeek = false;
        scheduleStallReport();
    }
}

function scheduleSeekRelease(generation, delayMs) {
    if (_seekReleaseTimer) clearTimeout(_seekReleaseTimer);
    _seekReleaseTimer = setTimeout(function() {
        _seekReleaseTimer = null;
        if (generation !== _seekGeneration || video.seeking) return;
        finishSeek(generation);
    }, delayMs);
}

function seekByDriftMs(driftMs, minForwardBuffer, maxForwardStep) {
    if (!hls || !video || _suspended) return false;
    const seekGeneration = beginSeek();
    const driftSec = driftMs / 1000.0;
    const current = video.currentTime;
    const range = bufferedRangeContaining(current);
    if (!range) {
        finishSeek(seekGeneration);
        return false;
    }

    const reserve = (minForwardBuffer == null)
        ? MIN_FORWARD_BUFFER_AFTER_SEEK_S
        : Math.max(0, minForwardBuffer);
    const step = (maxForwardStep == null || !isFinite(maxForwardStep))
        ? driftSec
        : Math.min(driftSec, Math.max(0, maxForwardStep));
    let target = current + driftSec;
    if (driftSec > 0) target = current + step;
    // 현재 range 내부 + 전방 여유 보존. 여러 range의 양 끝을 합치지 않아 중간 hole로
    // seek하지 않으며, end-0.15s까지 밀던 기존 동작을 제거한다.
    const lowerBound = range.start + 0.15;
    // 전방 seek만 다음 세그먼트를 기다릴 reserve가 필요하다. 뒤로 이동하는 지연
    // 보정에 같은 상한을 강제하면 요청보다 훨씬 크게 되감기는 부작용이 생긴다.
    const upperBound = range.end - (driftSec > 0 ? reserve : 0.15);
    if (upperBound <= lowerBound || (driftSec > 0 && upperBound <= current + 0.08)) {
        finishSeek(seekGeneration);
        return false;
    }
    target = Math.max(lowerBound, Math.min(upperBound, target));
    if (Math.abs(target - current) < 0.08) {
        finishSeek(seekGeneration);
        return false;
    }
    _programmaticSeekGeneration = seekGeneration;
    performPlaybackSeek(target, 'driftAdjustment');
    // 탐색은 재생 의도를 바꾸지 않는다. 늦게 도착한 지연 보정이나 일시정지 상태의
    // 명시적 탐색이 사용자 pause를 해제하면 다른 패인의 오디오까지 다시 켜진다.
    if (_wantsPlaying) video.play().catch(function(e) { notePlayRejected('seekByDriftMs', e); });
    scheduleSeekRelease(seekGeneration, 400);
    return true;
}
function setVolume(vol) {
    _pendingVolume = Math.max(0, Math.min(1, vol));
    video.volume = _pendingVolume;
}
function setMuted(muted) {
    _pendingMuted = !!muted;
    video.muted = _adHold || _pendingMuted;
}
// 광고 동안 소리 막기 — 음소거 의도(_pendingMuted)는 그대로 두고, 풀면 그 의도로 돌아간다.
function setAdHold(on) {
    _adHold = !!on;
    if (_firstPlayDone || _adHold) video.muted = _adHold || _pendingMuted;
}
// [CSP] 앱(멀티라이브 패인 닫기·되돌리기)이 부르는 소리·미디어 정리 — 예전엔 같은 글을 스크립트 문자열로 보내 부모가 eval 했다
//   (메인 문서 CSP 'unsafe-eval'). 이제 app-ui/js/player.js PLAYER_COMMANDS 의 이름으로 부른다.
function muteVideo() { video.muted = true; }
function restoreIntendedMute() { video.muted = _adHold || _pendingMuted; }
function releaseMedia() { stop(); video.removeAttribute('src'); video.load(); }
function setRate(rate) {
    if (!Number.isFinite(rate) || !(rate > 0)) return;
    _requestedPlaybackRate = rate;
    _fallbackCatchupRate = 0;
    _webCatchupRate = 0;
    _webRateChangedAt = Date.now();
    // [UsageOpt CPU 2026-08-06] PID 가 유의 Δ 이상으로만 호출하지만, JS 측에서도 동일 rate
    //   재적용을 막아 evaluateJS→playbackRate setter 웨이크업을 한 번 더 줄인다.
    // [Micro-stutter 2026-08-08] 0.005→0.015 — WebKit playbackRate setter 는 오디오 클럭
    //   재샘플을 동반해 수 ms 히치를 낸다. Swift webParityHLSJS.rateSignificanceThreshold 와 동기.
    if (Math.abs(video.playbackRate - rate) < 0.015) return;
    video.playbackRate = rate;
}
