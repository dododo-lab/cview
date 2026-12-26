// 재생 페이지(player.html) — 2초 주기 지표 수집·재생목록 통계·hls 파괴.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// ─── 메트릭 수집 (2초 주기) ─────────────────────────────
function startMetrics() {
    stopMetrics();
    metricsTimer = setInterval(collectMetrics, 2000);
}

function stopMetrics() {
    if (metricsTimer) { clearInterval(metricsTimer); metricsTimer = null; }
    flushPlaybackDiagnostics();
}

// [끊김 원인 계측 2026-09-12 / 2차] 플레이리스트 갱신 추적.
//
//   1차 계측으로 확정: 세그먼트는 0.1초에 도착하는데(회선 문제 아님) 재생헤드 정지 20/20건에
//   `공급 공백`(hls.js 가 요청 자체를 안 하는 구간)이 동반된다. 남은 질문은
//   **"플레이리스트가 새 세그먼트를 안 내주는가(원본측)" vs "알고도 안 가져가는가(클라이언트측)"** 다.
//   [2026-09-27] v2 LL 블로킹 재로드에서는 상류 재생목록 보류도 공백을 만든다 — 프록시가 그 원인을 따로 적는다.
//
//   치지직은 `EXT-X-TARGETDURATION=10` 을 선언하지만 실제 세그먼트는 2초다(이 파일 :479).
//   hls.js 는 라이브 플레이리스트 재로드 주기를 targetduration 에서 유도하므로, 선언값이
//   5배 크면 새 세그먼트를 **늦게 알게 된다**. 그것이 사실인지 여기서 잰다.
//
//   ⚠ 개별 갱신을 로그로 흘리지 말 것 — 2초마다 요약값만 보낸다.
let _plLastEndSN = -1;
let _plLastAdvanceAt = 0;      // endSN 이 마지막으로 **증가**한 시각
let _plUpdateIntervals = [];   // LEVEL_UPDATED 사이 간격(ms)
let _plLastUpdateAt = 0;
let _plTargetDuration = 0;
let _plStaleUpdates = 0;       // segment/part/edge 어느 것도 진전하지 않은 갱신
let _plSegmentStaleUpdates = 0;
let _plLastPartSn = -1;
let _plLastPartIndex = -1;
let _plLastEdge = -1;
let _plLastCC = -1;
let _plMediaAdvanceAt = 0;
let _plTotalUpdates = 0;
// [끊김 원인 계측 2026-09-19] 마지막으로 관측한 레벨 인덱스(-1 = 없음).
//   endSN(EXT-X-MEDIA-SEQUENCE)은 **렌디션마다 독립**이라, 레벨이 바뀌면 고수위 비교를
//   이어 갈 수 없다. 그대로 두면 SN 기준이 더 낮은 레벨로 승격/강등된 직후의 모든 갱신이
//   stale 로 잘못 세어져 `pl_stale` 이 1.0 로 향한다(채널 스왑과 같은 오진이 한 인스턴스
//   안에서 재현된다). 레벨 전환은 loadSource 를 거치지 않으므로 여기서 따로 판단한다.
let _plLevel = -1;

// [끊김 원인 계측 2026-09-12] 프래그먼트 로딩 타이밍 링(최근 64개)과 분위수 헬퍼.
let _fragTTFB = [];
let _fragTotal = [];
let _partTTFB = [];
let _partTotal = [];
// [세그먼트 길이 2026-09-12] 실측 프래그먼트 길이(초). 지연 목표의 구조적 하한이다 —
//   세그먼트는 **완성돼야** 재생할 수 있으므로 지연은 세그먼트 길이 밑으로 내려갈 수 없다.
//   ⚠ `EXT-X-TARGETDURATION` 을 대신 쓰지 말 것 — 치지직은 실제 2~4초 세그먼트에
//     10 을 선언한다(이 파일 :479). 선언값이 아니라 실제 길이여야 한다.
let _fragDurations = [];
function _quantile(arr, q) {
    if (!arr.length) return 0;
    const sorted = arr.slice().sort(function(a, b) { return a - b; });
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)));
    return sorted[idx];
}
// [30차 최적화] 한 링의 분위수 두 개(p50·p90)를 정렬 한 번으로 — 지표 틱이 같은 링을 두 번씩 복사·정렬했다. 값은 _quantile 과 같다.
function _quantilePair(arr, qa, qb) {
    if (!arr.length) return [0, 0];
    const sorted = arr.slice().sort(function(a, b) { return a - b; });
    const at = function(q) { return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)))]; };
    return [at(qa), at(qb)];
}
// [30차 최적화] 실측 세그먼트 길이 중앙값 — 링이 바뀔 때만 다시 정렬한다. 예전엔 지표 틱마다 지표 필드·구조적 지연 하한
//   (configuredLiveTargetLatency → structuralLatencyFloor, 틱 안에서 두세 번)·가린 창 하한이 저마다 복사·정렬했다.
//   ⚠ `_fragDurations` 에 넣는 곳은 `_fragDurationsVer` 를 함께 올린다(배열을 새로 대입하면 정체가 바뀌어 저절로 무효).
let _fragDurationsVer = 0;
let _fragMedianCache = { arr: null, ver: -1, len: -1, v: 0 };
function fragDurationMedian() {
    const c = _fragMedianCache;
    if (c.arr === _fragDurations && c.ver === _fragDurationsVer && c.len === _fragDurations.length) return c.v;
    const v = _quantile(_fragDurations, 0.5);
    _fragMedianCache = { arr: _fragDurations, ver: _fragDurationsVer, len: _fragDurations.length, v: v };
    return v;
}

function collectMetrics() {
    flushPlaybackDiagnostics();
    if (!video || !hls) return;

    // [화질 향상 2026-10-04] 자동 보정 표본·업스케일 필요 여부는 이 2초 틱에서만 본다(추가 타이머 없음).
    _sampleAutoEnhance();
    _reconcileUpscaler();

    // [v6.1] 목표 지연 자기보정 — 컨트롤러 없는 세션(멀티라이브/시청 모드) 포함.
    maybeCorrectLatency();
    webCatchupTick(true);
    v2Tick(Date.now(), true);
    retryReleasedLevelLock(Date.now());

    // 네트워크 가용량 추정과 현재 선택 레벨 소비량은 다른 값이다. 전자를 실제 재생
    // 비트레이트로 보고하면 멀티라이브 코디네이터가 여유 회선을 소비량으로 오인한다.
    const bandwidthEstimateBps = hls.bandwidthEstimate || 0;
    const activeLevelIndex = hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel;
    const activeLevel = (hls.levels || [])[activeLevelIndex];
    const currentLevelBitrateBps = activeLevel
        ? (activeLevel.realBitrate || activeLevel.bitrate || 0) : 0;

    // 레이턴시 (라이브)
    let latency = 0;
    if (hls.latency !== undefined && hls.latency !== null) {
        latency = hls.latency;
    }

    // 실제 currentTime 앞의 연속 버퍼 초. Swift 대역폭 코디네이터도 같은 원시값을 쓴다.
    let bufferLength = 0;
    const playbackRange = bufferedRangeContaining(video.currentTime);
    if (playbackRange) bufferLength = Math.max(0, playbackRange.end - video.currentTime);

    // 버퍼 건강도 (0-1). maxBufferLength는 메모리 상한이지 정상 라이브 전방 버퍼 목표가
    // 아니다. webParity 실측 전방 버퍼 2.7s를 12s 상한으로 나누던 기존 계산은 항상
    // 0.23 부근을 보고해 Swift catch-up을 영구 차단했다. liveSyncDuration을 기준으로
    // 정규화해 실제 고갈 위험을 표현한다.
    // [데드코드 정리 2026-08-11] `Math.min(maxBufferLength, liveSyncDuration)` 의 min() 항
    //   제거 — 모든 프로파일에서 liveSyncDuration < maxBufferLength 라 결과를 바꾼 적이 없다
    //   (webParity 3<12, ultraLow 4<6, mirror 6<30). hls.js 설정상 전방 버퍼 상한이 목표
    //   지연보다 작은 프로파일은 성립하지 않으므로 축약해도 안전하다.
    //   ⚠ 이 값은 런타임 setBufferCaps(hls.config 직접 대입)와는 의도적으로 무관하다
    //     (정규화 기준을 세션 중에 흔들지 않기 위함).
    // [지연 정합 2026-08-11] 분모를 프로파일 상수 → `configuredLiveTargetLatency()` 로 교체.
    //   라이브에서 전방 버퍼는 엣지 너머로 자라지 못하므로 **실효 목표 지연이 곧 전방 버퍼의
    //   상한**이다. Swift 목표가 주입돼 프로파일 값보다 작아지면(standard: 6.0→3.0) 분모만
    //   6.0 으로 남아 건강도가 영구히 ≈0.5 로 읽히고, PID 의 버퍼 댐핑(<0.6 → 가속 절반)이
    //   상시 발동한다 — 종전 maxBufferLength 분모가 0.23 을 보고해 캐치업을 영구 차단했던
    //   결함(위 주석)의 재판이다. 주입이 없으면 함수가 프로파일 값을 돌려주므로 동작 불변.
    const targetBuffer = Math.max(3, configuredLiveTargetLatency() || 4);
    const bufferHealth = Math.min(1.0, Math.max(0.0, bufferLength / targetBuffer));
    const frameQuality = updateDecoderPressure();

    // [UsageOpt CPU 2026-08-06] PDT fragment 역스캔 + PDT/liveSync 메트릭 송신 제거 —
    //   Swift 읽기 경로 0(parity 디버그는 hls.latency 만 사용).
    //   mediaDuration(Time Machine) · seekable 은 유지(O(1) 속성 읽기).
    let mediaDuration = 0;
    const level = activeLevel;
    if (level && level.details && level.details.totalduration) {
        mediaDuration = level.details.totalduration;
    }
    let seekableStart = 0;
    let seekableEnd = 0;
    // [2026-09-25 되감기] 라이브는 hls.js 가 **실제로 받을 수 있는** 재생목록 창을 보낸다.
    //   `liveDurationInfinity` 를 쓰지 않으므로 hls.js 는 `setLiveSeekableRange` 를 부르지 않고,
    //   WebKit 의 `video.seekable` 은 `[0, duration]` 이 된다 — 시작이 늘 0 이라 창이 시청 시간만큼
    //   부풀었다(재생목록은 약 30초인데 수십 분으로 읽힘). 그 범위로 되감으면 hls.js 가
    //   재생목록 밖이라며 라이브로 끌어당긴다. 창의 정본은 재생목록의 첫 조각 시작~엣지다.
    //   로컬 타임시프트 재생목록을 재생할 때도 같은 값이 곧 되감을 수 있는 구간이다.
    const windowDetails = (hls && hls.latestLevelDetails) || (level && level.details) || null;
    if (windowDetails && windowDetails.live && windowDetails.fragments
        && windowDetails.fragments.length > 0
        && isFinite(windowDetails.fragmentStart) && isFinite(windowDetails.edge)
        && windowDetails.edge > windowDetails.fragmentStart) {
        seekableStart = windowDetails.fragmentStart;
        seekableEnd = windowDetails.edge;
    } else if (video.seekable && video.seekable.length > 0) {
        seekableStart = video.seekable.start(0);
        seekableEnd = video.seekable.end(video.seekable.length - 1);
    }

    const fragTtfbQ = _quantilePair(_fragTTFB, 0.5, 0.9);
    const fragTotalQ = _quantilePair(_fragTotal, 0.5, 0.9);
    const plReloadQ = _quantilePair(_plUpdateIntervals, 0.5, 0.9);
    // [UsageOpt A5 2026-08-06] Swift 가 읽는 필드만 송신(PDT/liveSync 추가 슬림화 2026-08-06).
    postToSwift('metrics', {
        // 진단만을 위한 숫자/불리언. URL/채널명/미디어 내용은 보내지 않는다.
        videoWidth: video.videoWidth || 0,
        videoHeight: video.videoHeight || 0,
        videoFilterApplied: !!video.style.filter && video.style.filter !== 'none',
        sharpPixelScaling: !!_sharpPixelScaling,
        sharpen: _sharpen,
        pictureAutoEnhance: !!_pictureEnhance.auto,
        pictureUpscaleActive: !!(_upscaler && _upscaler.active),
        sharpnessLevel: _levelMode ? _sharpness.level : -1,
        sharpnessPath: _levelMode ? _plan.path : 'legacy',
        bandwidthEstimateBps: bandwidthEstimateBps,
        currentLevelBitrateBps: currentLevelBitrateBps,
        // [HEVC 2026-11-22] 지금 받는 레벨의 영상 코덱(HEVC·H.264) — 화질 메뉴 머리·배지 설명이 보인다.
        videoCodec: activeLevel ? videoCodecLabel(activeLevel.videoCodec) : '',
        latency: latency,
        playbackRate: video.playbackRate,
        bufferHealth: bufferHealth,
        bufferAheadSeconds: bufferLength,
        // [끊김 원인 계측 2026-09-12] 브라우저가 본 프래그먼트 로딩 시간(프록시 홉 포함), 초.
        fragTtfbP50: fragTtfbQ[0] / 1000,
        fragTtfbP90: fragTtfbQ[1] / 1000,
        fragTotalP50: fragTotalQ[0] / 1000,
        fragTotalP90: fragTotalQ[1] / 1000,
        fragSamples: _fragTTFB.length,
        networkMetrics: networkMetricsFields(),
        // [세그먼트 길이 2026-09-12] 중앙값을 쓴다 — 마지막 프래그먼트 하나는 광고 삽입이나
        //   불연속 경계에서 짧게 튈 수 있다.
        fragDurationSeconds: fragDurationMedian(),
        // [끊김 원인 계측 2026-09-12 / 2차] 플레이리스트가 새 세그먼트를 내준 지 얼마나 됐나.
        plEndSnAgeMs: _plLastAdvanceAt > 0
            ? (((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - _plLastAdvanceAt)
            : -1,
        plReloadP50Ms: plReloadQ[0],
        plReloadP90Ms: plReloadQ[1],
        plTargetDuration: _plTargetDuration,
        plStaleRatio: _plTotalUpdates > 0 ? (_plStaleUpdates / _plTotalUpdates) : 0,
        droppedFramesDelta: frameQuality.droppedDelta,
        decodedFramesDelta: frameQuality.decodedDelta,
        displayCompositedFramesTotal: frameQuality.displayCompositedTotal,
        droppedFrameRatio: frameQuality.droppedRatio,
        // [프레임 계측 2026-09-22] 누적 카운터 + 연속 0 창 수.
        //   `updateDecoderPressure()` 는 :3438 에서 이미 호출됐으므로 `_zeroDecodeWindows` 는
        //   이 틱의 갱신이 반영된 값이다. 3 이상이 곧 "진짜 정지" 판정선(:1932)이다.
        decodedFramesTotal: frameQuality.decodedTotal,
        droppedFramesTotal: frameQuality.droppedTotal,
        zeroDecodeWindows: _zeroDecodeWindows,
        decoderPressureCap: _decoderPressureCap,
        currentTime: video.currentTime,
        paused: video.paused,
        // [HIDDEN-STALL 2026-09-04] **가림 여부를 Swift 에 알린다.**
        //   JS CT 모니터는 `document.hidden` 을 pause 와 동일 취급해 '가림 중 CT 정지' 를
        //   정상으로 봉인한다(keepAlive 가림에서 오탐 복구가 나던 버그의 수정). 그런데
        //   Swift `checkStall` 에는 가시성 조건이 없고 스냅샷에 그 필드조차 없어, 같은
        //   구간을 **정반대로** 판정했다 — 스냅샷은 신선하고(collectMetrics 는 가림 중에도
        //   계속 돈다) playhead 만 멈춰 있으니 10초 뒤 '진짜 stall' 로 발화한다.
        //   그 뒤가 더 나쁘다: 재연결은 첫 프레임 확정으로만 성공 판정되는데 가림 중에는
        //   합성 프레임이 원리적으로 오지 않아, 예산을 다 태우고 오류 카드로 끝난다.
        hidden: !!(typeof document !== 'undefined' && document.hidden),
        // [백그라운드 지연 2026-11-25] 가려졌어도 정밀 타이머(bg-timers.js)로 재생 중이면 지연 값이 보이는 창과 같이 신선하다.
        preciseTimers: bgTimersActive(),
        mediaDuration: mediaDuration,
        seekableStart: seekableStart,
        seekableEnd: seekableEnd,
        // [2026-09-25 되감기] 로컬 타임시프트 재생목록을 재생 중이다(창 = 기록된 구간).
        timeshift: _timeshiftMode,
        // [29차] 첫 재생 시간(ms, 모르면 -1)·재버퍼 집계 — 이 로드(바깥 loadSource) 기준. Rust 는 모르는 키를 읽지 않는다.
        startupFirstFrameMs: _startupTiming.firstFrameMs,
        startupFirstFragmentMs: _startupTiming.firstFragmentMs,
        rebufferCount: _rebuffer.count,
        rebufferSeconds: Math.round(rebufferTotalMs(monotonicNow())) / 1000,
        // [30차 새 기능] 가장 길었던 재버퍼(초)·자가복구 횟수(단계별 합·전체 다시 불러오기·치명 오류 복구)·PiP 중인가 — 재생 정보 칸용.
        longestRebufferSeconds: Math.round(Math.max(_rebuffer.longestMs,
            _rebuffer.since > 0 ? monotonicNow() - _rebuffer.since : 0)) / 1000,
        stallRecoveries: _recoveryCounts.nudge + _recoveryCounts.reload + _recoveryCounts.decoder + _recoveryCounts.fullReload,
        fullReloads: _recoveryCounts.fullReload,
        fatalRecoveries: _recoveryCounts.fatal,
        pip: watchInPip(),
        ...v2MetricsFields(),
    });
}

// ─── 정리 ──────────────────────────────────────────────
function destroyHls() {
    noteSeenPosition();   // 다시 실을 소스가 이미 본 구간을 다시 틀지 않게(player-stream-end.js)
    cancelResumeReloadDeadline();
    releaseFallbackCatchup('destroy');
    clearPausePark();
    _resyncLanding = null;
    _resyncBaseEnd = null;
    _watchSessionSerial += 1;
    _pendingSeekDiagnostic = null;
    _activeSeekDiagnostic = null;
    _lastDiagnosticMediaTime = 0;
    _loaderEpoch += 1;
    stopMetrics();
    stopCTMonitor();  // [v3] polling timer 정지
    // [Rebuffer 신호 2026-07-26] 소스 교체/파괴는 재버퍼 종료가 아니다 — 보고 없이 상태만 버린다.
    //   (Swift 는 stopSync/재시작 경로에서 _isPausedForBuffering 을 스스로 정리한다.)
    discardStallReport();
    if (_stallResetTimer) { clearTimeout(_stallResetTimer); _stallResetTimer = null; }
    if (_waitingTimer) { clearTimeout(_waitingTimer); _waitingTimer = null; }
    cancelFrameConfirmation(true);
    _resumeGeneration += 1;
    cancelVisibilityResync();
    if (_resumeTimer) { clearTimeout(_resumeTimer); _resumeTimer = null; }
    // [JS-3 2026-08-11] 파괴 시 첫 play 안전망도 끊는다 — 안 끊으면 정지·파괴된 패인이
    //   t+4s 에 스스로 video.play() 를 걸어 디코드 예산을 새게 한다.
    //   ⚠ `_bufferCapOverride` 는 여기서 지우지 않는다. destroyHls 는 `loadSource` 본문
    //     안에서도 불리므로(리셋 단계), 여기서 지우면 BUF-1 수정이 무효가 된다.
    //     풀 반납 시의 정리는 Swift `resetForReuse` 가 명시적으로 한다.
    if (_firstPlayTimer) { clearTimeout(_firstPlayTimer); _firstPlayTimer = null; }
    // [잔여수정 2026-08-11 STALL-9] 파괴된 세션의 시도 함수도 함께 버린다 — 남겨 두면
    //   재개 경로가 옛 hls 인스턴스를 겨냥한 첫 play 를 다시 태운다.
    _firstPlayRetry = null;
    _recoveryInFlight = false;
    // [잔여수정 2026-08-12 STALL-4] 스톨 복구의 지연 콜백(STAGE 3 의 500ms seek+play,
    //   STAGE 4 의 100ms 리로드)도 여기서 함께 무효화한다.
    //   ⚠ 세대 증가와 `_recoveryInFlight = false` 는 **짝**이다(위 전역 선언부 주석 참조).
    //     한쪽만 남기지 말 것 — 세대만 올리면 취소된 콜백이 in-flight 를 반납하지 못해 복구가
    //     영구 차단되고, 플래그만 내리면 옛 콜백이 새 세션에 loadSource/seek 를 건다.
    //   ⚠ 핸들(clearTimeout)과 세대 토큰은 **같은 지점에서 함께 발동하는 중복 방어**다.
    //     뮤테이션 실측: 한쪽만 지우면 회귀 테스트가 여전히 초록이고, **둘 다** 지워야 3건이
    //     실패한다.
    //   ⚠ [정정 2026-08-13 NEW-2] 더 정확히 말하면, 현재 배선에서 세대 검사
    //     (`stageGeneration !== _recoveryGeneration`)는 **도달 불가능하다**. 세대를 올리는
    //     지점이 이 함수 하나뿐인데, 바로 위 줄이 유일한 스테이지 타이머 핸들을 먼저 끊기
    //     때문이다. 즉 지금 실제로 동작하는 문턱은 (a) 이 clearTimeout 과 (b) 콜백의
    //     `_suspended` 분기(suspendLoading 은 핸들을 끊지도 세대를 올리지도 않는 **유일한**
    //     경로라 여기만이 도달 가능하다) 둘이다. 그래도 세대 토큰을 남기는 이유는 하나다 —
    //     이 경로에 **핸들을 보관하지 않는** 지연 콜백이 추가되는 순간(그게 바로 STALL-4
    //     결함의 정체였다) 세대 검사만이 문턱이 된다. '살아 있는 두 번째 방어선' 이라고 적으면
    //     거짓이므로 도달 불가라는 사실을 그대로 남긴다.
    if (_stallStageTimer) { clearTimeout(_stallStageTimer); _stallStageTimer = null; }
    _recoveryGeneration += 1;
    _resyncGeneration += 1;
    v2Teardown('destroy');
    _resyncInFlight = false;
    // [잔여수정 2026-08-12 STALL-7] seek 워치독 타이머도 끊는다 — 남기면 파괴/풀 반납된
    //   패인에서 t+5s 에 깨어나 `SEEK_NEVER_COMPLETED` 유령 보고를 올린다(`_firstPlayTimer`
    //   를 여기서 끊는 것과 같은 규약).
    //   ⚠ 여기서는 `_isSeeking` 을 건드리지 않는다 — 플래그 리셋의 소유자는 `loadSource`
    //     (:이 함수 호출 직후) 다. 여기서 함께 내리면 위 clearSeekGuard 를 지워도 아무 관측
    //     차이가 없어져, 유령 보고를 막는 방어가 테스트로 고정되지 않는다.
    clearSeekGuard();
    if (_seekReleaseTimer) { clearTimeout(_seekReleaseTimer); _seekReleaseTimer = null; }
    _seekGeneration += 1;
    _programmaticSeekGeneration = 0;
    _pendingStallAfterSeek = false;
    // [잔여수정 2026-08-12 STALL-1] 인스턴스가 사라졌으면 '재생 중이어야 한다' 도 거짓이다.
    _wantsPlaying = false;
    _wantsPlayingBeforeSuspend = false;
    _deferredFatalRecoveryAction = null;
    _pausedWhileWantingPlayAt = 0;
    // [검증 2026-08-13 NEW-3] 거부 출처도 **세션 수명과 같다.** `_lastPlayRejection` 은
    //   `RESUME_PLAY_REJECTED` 의 details 에 "last reject: <경로> — <사유>" 로 실려 나가는데,
    //   그 문장의 의미는 '지금 이 패인이 멈춘 원인' 이다. 여기서 지우지 않으면 채널 스왑/
    //   STAGE-4 리로드/풀 반납(resetForReuse → destroyHls)을 넘어 살아남아, **다른 채널의**
    //   거부가 새 세션의 첫 보고에 원인으로 붙는다(기록해 둔 `at` 은 details 에 실리지 않아
    //   낡았다는 것을 알아낼 방법도 없다). 진단 문자열이 틀린 곳을 가리키면 없는 것보다 나쁘다.
    //   ⚠ `_wantsPlaying`/`_pausedWhileWantingPlayAt` 와 같은 지점에 두는 것이 계약이다 —
    //     세 값이 모두 '이 세션의 재생 의도' 라는 한 덩어리다.
    _lastPlayRejection = null;
    if (hls) {
        hls.destroy();
        hls = null;
    }
    bgTimersReconcile();
}

// [CSP] 앱 디버그 로그 표본(app-ui/js/perf-collector.js)이 읽는 값 — 예전엔 부모가 win.eval 로 전역 let(hls·_controllerTarget·
//   _watchSessionSerial)을 읽었다. 고전 스크립트의 let 은 window 속성이 아니라 함수로 내준다.
function watchSessionSerial() { return _watchSessionSerial; }
function perfProbe() {
    return {
        latency: hls && hls.latency != null ? hls.latency : null,
        level: hls ? hls.currentLevel : null,
        // 벽시계 지연 — 지금 보이는 장면의 EXT-X-PROGRAM-DATE-TIME 이 몇 초 전인가.
        wall: hls && hls.playingDate ? (Date.now() - hls.playingDate.getTime()) / 1000 : null,
        // 지금 겨누는 목표 지연 — 컨트롤러 주입값(백오프·메인 여유 포함), 없으면 hls.js 목표.
        target: _controllerTarget > 0 ? _controllerTarget : (hls ? hls.targetLatency : null),
    };
}
