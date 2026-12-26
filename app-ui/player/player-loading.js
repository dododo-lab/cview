// 재생 페이지(player.html) — 화질 강제 고정·레벨 목록·로딩 정지/재개·지연 보정 소유권.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// [Phase E5 / 2026-05-09] 화질 강제 고정 / ABR 복귀.
//   forceHeight > 0: 해당 height variant 로 currentLevel 고정 (ABR off).
//   targetBitrateKbps > 0: 같은 height 중 목표 bitrate에 가장 가까운 variant 고정.
//   forceHeight <= 0: currentLevel = -1 (ABR on, 자동 적응).
function selectForcedQualityLevel(levels, forceHeight, targetBitrateKbps) {
    if (!levels || !levels.length || !(forceHeight > 0)) return -1;

    // 정확한 높이가 없으면 요청값 이하의 가장 높은 높이, 그것도 없으면 가용 최저 높이.
    // height 메타데이터가 전부 없을 때만 전체 ladder에서 bitrate로 선택한다.
    let selectedHeight = -1;
    let minimumKnownHeight = Number.POSITIVE_INFINITY;
    for (let i = 0; i < levels.length; i++) {
        const height = Number(levels[i].height) || 0;
        if (height <= 0) continue;
        minimumKnownHeight = Math.min(minimumKnownHeight, height);
        if (height <= forceHeight) selectedHeight = Math.max(selectedHeight, height);
    }
    if (selectedHeight < 0 && Number.isFinite(minimumKnownHeight)) {
        selectedHeight = minimumKnownHeight;
    }

    const targetBps = Number.isFinite(targetBitrateKbps) && targetBitrateKbps > 0
        ? targetBitrateKbps * 1000 : 0;
    const isCandidate = function(level) {
        if (selectedHeight < 0) return true;
        return (Number(level.height) || 0) === selectedHeight;
    };
    const isBetterVariant = function(candidate, current) {
        const candidateBitrate = Number(candidate.bitrate) || 0;
        const currentBitrate = Number(current.bitrate) || 0;
        const candidateFPS = Number(candidate.frameRate) || 0;
        const currentFPS = Number(current.frameRate) || 0;
        // Main/PiP source target: prefer the 60fps family before bitrate proximity.
        // 59.94 belongs to this family; a 30fps 8M variant must not beat 60fps 8.1M.
        if (forceHeight === 1080 && targetBitrateKbps === 8000) {
            const candidate60 = candidateFPS >= 59 && candidateFPS <= 61;
            const current60 = currentFPS >= 59 && currentFPS <= 61;
            if (candidate60 !== current60) return candidate60;
        }
        // [HEVC 2026-11-22] 같은 높이·같은 프레임 계열이면 남아 있는 HEVC 를 고른다 — 남아 있다는 것은 이 웹뷰가 하드웨어로
        //   풀 수 있다는 뜻이다(못 쓰면 MANIFEST_PARSED 에서 뺐다). 비트레이트 근접보다 먼저 본다: HEVC 가 같은 화질을 더 적은
        //   데이터로 낸다.
        if (Math.abs(candidateFPS - currentFPS) < 1) {
            const candidateHevc = isHevcCodec(candidate.videoCodec);
            if (candidateHevc !== isHevcCodec(current.videoCodec)) return candidateHevc;
        }
        if (targetBps > 0) {
            const candidateDistance = Math.abs(candidateBitrate - targetBps);
            const currentDistance = Math.abs(currentBitrate - targetBps);
            if (candidateDistance !== currentDistance) return candidateDistance < currentDistance;
            if (candidateFPS !== currentFPS) return candidateFPS > currentFPS;
            const candidateAtOrBelow = candidateBitrate <= targetBps;
            const currentAtOrBelow = currentBitrate <= targetBps;
            if (candidateAtOrBelow !== currentAtOrBelow) return candidateAtOrBelow;
            return false; // 완전 동률은 먼저 나온 index 유지 — 매 reload마다 선택 안정.
        }
        if (candidateBitrate !== currentBitrate) return candidateBitrate > currentBitrate;
        return candidateFPS > currentFPS;
    };

    let target = -1;
    for (let i = 0; i < levels.length; i++) {
        if (!isCandidate(levels[i])) continue;
        if (target < 0 || isBetterVariant(levels[i], levels[target])) target = i;
    }
    return target;
}

function applyForcedHeight() {
    if (!hls || _forcedHeight <= 0) return;
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    // 사용자 예외가 끝나면 매니저 고정 상한(levelLockCapIndex)을 다시 건다.
    if (_userLevelHeld) { _userLevelHeld = false; applyAdaptiveLevelCap(); }
    const forceHeight = _forcedHeight;
    const levels = hls.levels || [];
    if (!levels.length) return;
    let target = selectForcedQualityLevel(
        levels, forceHeight, _forcedTargetBitrateKbps);
    // [FORCED-CAP 2026-09-04] **수동 고정도 대역폭 캡 아래로 내려온다.**
    //   종전에는 고정 목표가 캡을 통째로 무시했다. 멀티라이브는 전 패인이 1080p/8Mbps 로
    //   고정되므로(그 자체가 이 경로다) 회선이 모자란 사용자에게 **자동 강등 경로가 하나도
    //   남지 않았다** — 코디네이터 캡도, 긴급 강등도, 사용자 화질 상한도 전부 무효였다.
    //   6패인 × 8Mbps 요구가 회선을 넘으면 전 패인이 주기적 `waiting` → 스톨 승격 →
    //   STAGE-4 리로드 → fatal → 재연결의 무한 반복이 된다.
    //   여기서 클램프하면 "ABR 을 끈 채 고정" 이라는 성질은 유지되고 **고정 대상만** 낮아진다.
    //   캡이 풀리면(setMaxBitrate(0)) 아래 setter 가 이 함수를 다시 불러 원래 목표로 복귀한다.
    const capCeiling = adaptiveCapCeilingIndex(levels);
    if (capCeiling >= 0 && target > capCeiling) target = capCeiling;
    if (target >= 0) {
        // 같은 레벨 재대입 생략 — `currentLevel` 대입은 hls.js 에서 무조건
        //   `immediateLevelSwitch`(진행 중 fragment abort + 버퍼 전체 플러시)다.
        //   캡이 매 틱 들어오는 멀티라이브에서 이 가드가 없으면 가시적 재버퍼가 반복된다.
        requestManualLevel(target);
        const applied = levels[target].height;
        const payload = {
            height: applied,
            level: target,
            bitrateKbps: Math.round((Number(levels[target].bitrate) || 0) / 1000)
        };
        if (applied !== forceHeight) payload.requested = forceHeight;
        if (_forcedTargetBitrateKbps > 0) {
            payload.requestedBitrateKbps = _forcedTargetBitrateKbps;
        }
        postToSwift('forcedHeight', payload);
    }
}

function setForcedHeight(forceHeight, targetBitrateKbps) {
    // 사용자가 화질을 다시 고르면 새 시도다 — 이전 포기 상태를 끌고 가지 않는다.
    resetManualLockRestoreBudget();
    const normalized = Number(forceHeight);
    _forcedHeight = Number.isFinite(normalized) && normalized > 0 ? normalized : 0;
    const normalizedBitrate = Number(targetBitrateKbps);
    _forcedTargetBitrateKbps = _forcedHeight > 0 &&
        Number.isFinite(normalizedBitrate) && normalizedBitrate > 0
        ? normalizedBitrate : 0;
    if (_singleLiveChoice) return;
    if (!hls) return;
    if (_forcedHeight > 0) _userLevelHeld = false;   // 쉬는 중에도 매니저의 새 목표가 사용자 예외를 끝낸다(syncPendingQualityPolicy)
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    if (_forcedHeight > 0) {
        resetDecoderPressure(true);
        applyAdaptiveLevelCap();
        applyForcedHeight();
    } else {
        hls.currentLevel = -1;
        applyAdaptiveLevelCap();
        if (_lockTopLevel) applyTopLevelLock();
        else if (_preferSourceQuality) requestPreferredSourceLevel();
        postToSwift('forcedHeight', { height: 0, level: -1 });
    }
}

// [Phase E5] 가용 levels 조회 — Swift UI picker 가 동적으로 옵션 표시할 수 있게.
function getLevels() {
    if (!hls) {
        postToSwift('levels', { levels: [], current: -1, capped: -1 });
        return;
    }
    const levels = (hls.levels || []).map(function(l, i) {
        return {
            index: i, width: l.width, height: l.height, bitrate: l.bitrate,
            name: l.name || (l.height + 'p'),
            // [HEVC 2026-11-22] 화면이 같은 높이의 HEVC·H.264 중 하나를 고르고 HEVC 표시를 단다.
            codec: videoCodecLabel(l.videoCodec)
        };
    });
    const playing = (hls.levels || [])[hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel];
    postToSwift('levels', {
        levels: levels,
        videoCodec: playing ? videoCodecLabel(playing.videoCodec) : '',
        hevc: hevcSummary(),
        current: hls.currentLevel,
        // 사용자가 고른 화질(-1 = 자동). current 는 지금 재생 중인 조각의 화질이라 자동에서도 0 이상이고,
        // 직접 고른 직후엔 아직 앞 화질이다 — 화면의 화질 단추·메뉴는 이 값을 본다.
        manual: _singleLiveChoice ? _userManualLevel : (typeof hls.manualLevel === 'number' ? hls.manualLevel : -1),
        capped: hls.autoLevelCapping
    });
}

// [Phase E3 / 2026-05-09] 비활성 세션용 fragment 다운로드 일시 정지.
//   • hls.stopLoad() — 진행 중 segment fetch 취소 + 신규 fragment 요청 중단.
//   • video.pause() — 디코드 중지.
//   • back-buffer 유지 — 복귀 시 즉시 재생 가능.
//   메모리 절약: 멀티 라이브 4세션 시 비선택 3개의 메모리/네트워크 거의 0.
let _suspended = false;
let _qualitySyncPendingOnResume = false;
function syncPendingQualityPolicy() {
    if (!_qualitySyncPendingOnResume || !hls || _suspended) return;
    _qualitySyncPendingOnResume = false;
    if (!hasParsedLevels()) return;
    // [재개 전환 2026-12-18] 여기서 바꾸는 레벨은 모두 loadLevel 로 — 멈춘 영상의 즉시 전환이 버퍼를 비웠다(_resumeLevelSwitch).
    _resumeLevelSwitch = true;
    try {
        applyAdaptiveLevelCap();
        if (_userLevelHeld && !_singleLiveChoice) {
            // 멈춰 둔 사이 메뉴에서 직접 고른 화질·'자동' — 매니저 목표로 덮지 않고 그대로 건다.
            if (_userManualLevel >= 0) applyUserManualLevel(true);
            else if (hls.manualLevel >= 0) hls.loadLevel = -1;
            return;
        }
        applyQualityPolicy(true, true);
    } finally {
        _resumeLevelSwitch = false;
    }
}
function suspendLoading() {
    clearPausePark();   // 이미 재운 로더라도 이제 Rust 의 정지다 — 사용자 play() 가 풀지 못한다(이 줄은 아래 문턱보다 앞)
    if (!hls || _suspended) return;
    endClockStall();   // 2초 안에 다시 깨어나도 쉰 시간을 '아직 시계가 멈춤'으로 읽지 않게(player-recovery.js)
    releaseFallbackCatchup('suspend');
    _wantsPlayingBeforeSuspend = _wantsPlaying;
    _suspended = true;
    cancelResumeReloadDeadline();
    _suspendedAt = monotonicNow();
    _suspendedAtWall = Date.now();
    _resumeGeneration += 1;
    noteStartupWait();   // [30차] 첫 장 전에 쉬는 패인 — 첫 재생 시간은 재개 때부터
    bgTimersReconcile();   // 로딩을 멈춘 패인은 가려져도 원래(1초 정렬) 타이머로
    cancelVisibilityResync();
    if (_resumeTimer) { clearTimeout(_resumeTimer); _resumeTimer = null; }
    cancelFrameConfirmation(true);
    // [매니페스트 창 2026-09-04] **레벨이 없으면 stopLoad 를 부르지 않는다.**
    //   `stopLoad` 는 진행 중인 마스터 매니페스트 요청을 파기하는데, 그 요청을 다시 낼
    //   주체가 없다(`PlaylistLoader.startLoad` 는 빈 함수 — 위 `hasParsedLevels` 주석).
    //   그래서 종전에는 `play(url:)` 이 `loadSource` 직후 같은 블록에서 보내는 이 정지가
    //   가림/디코드 예산 패인을 **영구 검은 화면**으로 만들었다(재개해도 no-op).
    //   대신 매니페스트 요청 하나는 끝내게 두고, 도착 즉시 MANIFEST_PARSED 말미의
    //   정지 재확인이 fragment 로딩(autoStartLoad)을 막는다. 비용은 플레이리스트 1회다.
    //   ⚠ 짝: 이 분기를 되돌리려면 MANIFEST_PARSED 의 `_suspended` 재정지도 함께 지워야
    //     한다 — 한쪽만 지우면 정지된 패인이 fragment 를 받거나(전자) 영구 사망한다(후자).
    if (hasParsedLevels()) {
        try { hls.stopLoad(); } catch (e) {}
    }
    try { video.pause(); } catch (e) {}
    // [잔여수정 2026-08-11 STALL-2] **진행 중인 하드 리싱크를 무효화한다.**
    //   `forceLiveResync` 는 LEVEL_UPDATED 를 1회 기다리되 최대 1.5초 뒤 강제 실행하는
    //   지연 콜백(`apply`)을 남긴다. 그 창 안에 디코드 예산/메뉴 이탈로 여기 들어오면,
    //   콜백의 유일한 유효성 검사인 세대 토큰이 그대로라 통과해 `applyResyncSeek()` 가
    //   **정지시킨 패인에 seek + play** 를 건다. 그 뒤엔 stopLoad 로 새 fragment 가 없고
    //   metrics/CT 모니터·Swift 워치독도 모두 해제된 상태라 감지 주체가 0이다.
    //   destroyHls(:정리 절) 와 같은 두 줄이며, **단일 지점**으로 둔 이유는 `apply` 안에서
    //   조건 분기하면 `_resyncInFlight` 를 내리는 것을 잊는 순간 재개 후 리싱크가 영구
    //   차단되기 때문이다.
    //   ⚠ 되돌릴 때: 이 두 줄을 지우려면 applyResyncSeek 의 `_suspended` 가드(보강)만으로는
    //     부족하다 — `_resyncInFlight` 가 true 로 남아 재개 후 첫 리싱크가 막힌다.
    _resyncGeneration += 1;
    _resyncInFlight = false;
    // [BG Latency 2026-09-04] **쿨다운도 함께 반납한다.**
    //   `HARD_RESYNC_COOLDOWN_MS`(6s)는 '연속 재생 중 하드 리싱크가 몰리는 것' 을 막는
    //   값이다. 그런데 정지는 그 연속성을 끊는다 — 그리고 `resumeLoading` 은 복귀 지연
    //   회수를 **전적으로 `forceLiveResync` 에 위임한다**(위 STALL-2 주석: "재개는
    //   resumeLoading 이 유일한 진입점이며 그 경로가 스스로 forceLiveResync 를 부르므로
    //   리싱크 커버리지 손실도 없다"). 쿨다운을 넘겨주면 6초 안에 재개된 패인 —
    //   멀티라이브 디코드 예산 회전이 정확히 그 주기다 — 의 재개 리싱크가 통째로 드롭돼,
    //   정지 동안 벌어진 지연을 그대로 안고 재생을 시작한다.
    _lastResync = 0;
    // [잔여수정 2026-08-12 STALL-7] **진행 중이던 seek 은 여기서 끝난 것으로 간주한다.**
    //   위 `hls.stopLoad()` 가 진행 중 fragment 요청을 취소하므로, 미버퍼 목표로 점프해 둔
    //   seek 은 이제 완료될 수 없다 → 'seeked' 가 오지 않는다. 정지 중에는 `_suspended` 가
    //   자가복구 3종을 어차피 막지만, 그대로 두면 **재개된 세션이 true 를 물려받아** 스톨
    //   복구·지연 보정·재버퍼 보고가 침묵한 채로 돌아간다.
    //   ⚠ 두 줄은 짝이다 — 타이머만 끊고 플래그를 남기면 워치독까지 사라져 고착이 영구화된다.
    clearSeekGuard();
    _isSeeking = false;
    // [잔여수정 2026-08-12 STALL-1] 의도적 완전정지 = '재생 중이어야 한다' 가 거짓.
    //   (재개는 `resumeLoading` 이 다시 세운다. 여기서 남겨 두면 재개 전 상태를 결함으로 읽는다.)
    _wantsPlaying = false;
    _pausedWhileWantingPlayAt = 0;
    // [SysUsage 4차 2026-07-25] 정지 패인의 텔레메트리 타이머 종료.
    //   기존엔 metrics(2s)/CT 모니터(1s) 가 destroyHls 에서만 멈춰, 정지된 패인이 계속
    //   getVideoPlaybackQuality + hls.levels/details 접근 + fragment 스캔 + 20여 필드
    //   postToSwift IPC 를 수행했다(8패인 정지 시 초당 ~12회 무의미 웨이크업).
    //   마지막 1회는 반드시 보내 paused:true 를 확정 전달한다 — Swift 스냅샷 핸들러가 이
    //   값으로 isPlaying=false 를 세우고 BW 코디네이터 보고에서 정지 패인을 제외한다.
    //   (순서 중요: _suspended=true + video.pause() 이후이므로 maybeCorrectLatency 는
    //    즉시 리턴 — seek 부작용 없음.)
    try { collectMetrics(); } catch (e) {}
    stopMetrics();
    stopCTMonitor();
    // [Rebuffer 신호 2026-07-26] 의도적 정지는 재버퍼가 아니다 — 대기 중 보고를 취소한다.
    discardStallReport();
    // [데드코드 정리 2026-08-11] postToSwift('suspended') 제거 — Swift 핸들러가 break 뿐이었다.
    //   정지/재개 상태의 권위는 Swift 가 이미 갖는다(pendingSuspended/isLoadingSuspended).
    //   ⚠ 위의 `try { collectMetrics(); }` 는 절대 지우지 말 것 — paused:true 를 확정 전달하는
    //     마지막 스냅샷이라 BW 코디네이터가 정지 패인을 제외하는 근거다.
}

// [긴 정지 뒤 재개 2026-12-18] 재생목록 창보다 오래 쉰 라이브는 이어 받지 않고 내부 재로드(STAGE 4 와 같은 길)로 다시 싣는다.
//   쉬는 동안 재생목록 요청도 멈추므로, 재개 때 받은 새 재생목록은 옛 것과 겹치는 조각이 없다. 그러면 hls.js 는
//   조각 번호 차 × 평균 조각 길이로 새 시각을 짐작하는데(level-helper `adjustSliding`), 7분 쉰 패인에서 이 짐작이
//   실제보다 약 20초 앞섰다(실제 로그 2026-12-18 13:21 — 라이브 끝 878.7초인데 899초로 보고 896초로 시크).
//   그 자리에는 영영 데이터가 붙지 않아 bufferAppendNoProgress → 'seeked' 미도착 → 19초 뒤 STAGE 4 로야 풀렸다.
//   짐작이 맞더라도 쉬기 전 버퍼를 잠깐 틀다 라이브 끝으로 건너뛰며 0.4~0.8초 멈췄으니, 새로 싣는 쪽이 낫다.
//   ⚠ 재생 의도가 있는 라이브만 — 멈춘 채 깨우기(시크·라이브 버튼)와 되감기는 지금 위치를 지켜야 한다.
const LONG_SUSPEND_FALLBACK_WINDOW_S = 30;
// 긴 정지 재로드의 첫 데이터 마감. 옛 주소·옛 프록시 연결로 다시 실은 요청이 상류에서 매달리면(실측 2026-12-18
//   05:35:09Z pane2 — 조각·재생목록이 21초 무응답, pane3 은 같은 나이 주소로 0.5초) JS 는 같은 프록시만 다시 부를 수
//   있어 풀 수 없다. 프록시가 먼저 포기하지도 않는다(hls.js 가 2~3초에 끊어 상류 한도 15·30초에 닿지 않는다).
//   그때 실제로 푼 것은 프록시 세션 초기화 + 캐시를 거치지 않은 새 재생 주소였고(20초 첫 프레임 감시의 재시도),
//   코디네이터 재연결이 첫 시도부터 둘 다 한다 — 그래서 마감 안에 미디어 조각이 하나도 안 오면 치명 오류로 넘긴다.
//   정상 재로드는 0.3~1.5초(다섯 패인 동시)라 8초는 넉넉하다. 느린 회선에서 첫 조각을 아직 받는 중이면(바이트가 늘면)
//   hls.js 조각 한도(20초)까지 기다린다 — 통째 조각은 다 받아야 FRAG_LOADED 가 온다(progressive:false).
const RESUME_RELOAD_NO_DATA_MS = 8000;
const RESUME_RELOAD_PROGRESS_CHECK_MS = 2000;
const RESUME_RELOAD_GIVEUP_MS = 20000;
let _resumeReloadCancel = null;
/// 다시 재우거나(suspendLoading) 인스턴스를 내리면(destroyHls) 마감을 거둔다 — 남기면 마감 안에 재웠다 깨운 패인을
///   막 다시 받는 중에 잘못 넘긴다. 다음 긴 재개가 새로 건다.
function cancelResumeReloadDeadline() {
    if (_resumeReloadCancel) _resumeReloadCancel();
}
function resumeReloadBytes(target) {
    const sc = target && target.streamController;
    const frag = sc && sc.fragCurrent;
    return frag && frag.stats && frag.stats.loaded > 0 ? frag.stats.loaded : 0;
}
function armResumeReloadDeadline(suspendedS) {
    cancelResumeReloadDeadline();
    const reloadHls = hls;
    if (!reloadHls) return;
    const armedAt = monotonicNow();
    let gotMedia = false;
    let lastBytes = 0;
    let timer = null;
    const onFrag = function(_event, data) {
        // 초기화 조각은 세지 않는다 — init 은 와도 미디어가 매달릴 수 있다.
        if (data && data.frag && data.frag.sn !== 'initSegment') {
            gotMedia = true;
            cancel();
        }
    };
    const cancel = function() {
        if (timer) clearTimeout(timer);
        timer = null;
        reloadHls.off(Hls.Events.FRAG_LOADED, onFrag);
        if (_resumeReloadCancel === cancel) _resumeReloadCancel = null;
    };
    const check = function() {
        timer = null;
        // 그새 인스턴스가 바뀌었거나(재연결·채널 바꿈), 멈췄거나, 이미 그렸으면 할 일이 없다.
        if (hls !== reloadHls || _suspended || !_wantsPlaying || gotMedia || _hasEverPlayed || video.readyState > 0) {
            cancel();
            return;
        }
        const bytes = resumeReloadBytes(reloadHls);
        if (bytes > lastBytes && monotonicNow() - armedAt < RESUME_RELOAD_GIVEUP_MS) {
            lastBytes = bytes;
            timer = setTimeout(check, RESUME_RELOAD_PROGRESS_CHECK_MS);
            return;
        }
        cancel();
        postToSwift('fatalError', {
            type: 'RESUME_RELOAD_NO_DATA',
            details: 'no media ' + ((monotonicNow() - armedAt) / 1000).toFixed(1) + 's after reload (suspended ' +
                suspendedS.toFixed(1) + 's, ' + bytes + ' bytes)',
        });
        // 재연결이 새로 싣기 전까지 CT 감시가 같은 보고를 되풀이하지 않게 멈춘다(STALL_RECOVERY_EXHAUSTED 와 같다).
        destroyHls();
    };
    reloadHls.on(Hls.Events.FRAG_LOADED, onFrag);
    _resumeReloadCancel = cancel;
    timer = setTimeout(check, RESUME_RELOAD_NO_DATA_MS);
}
//   쉰 시간은 단조 시계와 벽시계 중 큰 쪽 — 단조 시계(performance.now)는 Mac 이 잠든 동안 멈춰, 덮개를 닫았다 연 긴 정지를 짧게 잰다.
let _suspendedAt = 0;
let _suspendedAtWall = 0;
function suspendOutlivedPlaylist(suspendedS, shouldResumePlayback) {
    if (!shouldResumePlayback || !_liveLatencyCorrectionEnabled || _timeshiftMode || !hasParsedLevels() ||
        !_currentSourceURL || !_currentSourceProfile || _deferredFatalRecoveryAction) return false;
    const details = hls.latestLevelDetails;
    if (details && !details.live) return false;
    const window = details && details.totalduration > 0 ? details.totalduration : LONG_SUSPEND_FALLBACK_WINDOW_S;
    return suspendedS > window;
}

// [Phase E3] 활성 복귀 — fragment 다운로드 재개 + live edge seek + play.
/// `force` — 사용자가 멈춘 라이브도 깨운다(멈춘 채 되감기). 재생 의도는 바꾸지 않는다.
function resumeLoading(force = false) {
    if (!hls || !_suspended) return;
    // 사용자가 멈춘 라이브는 바깥 재개(창 복귀·디코드 예산)로 로더를 깨우지 않는다 — 깨우면 멈춘 채 다시 받으며 화면이 뛴다.
    if (!force && !_wantsPlayingBeforeSuspend && video.currentTime > 0 && hasParsedLevels() &&
        _liveLatencyCorrectionEnabled && !_deferredFatalRecoveryAction) {
        _pauseParked = true;
        return;
    }
    _pauseParked = false;
    _suspended = false;
    const shouldSyncQuality = _qualitySyncPendingOnResume;
    const resumeGeneration = ++_resumeGeneration;
    const resumeHls = hls;
    const shouldResumePlayback = _wantsPlayingBeforeSuspend;
    // [잔여수정 2026-08-12 STALL-1] 재개 = '이 패인은 재생 중이어야 한다'. 아래 100ms 콜백이
    //   실제로 forceLiveResync(→ paused 면 play) 또는 video.play() 를 무조건 거는 경로이므로,
    //   이 대입은 기존 동작을 그대로 서술할 뿐 정책을 새로 만들지 않는다(사용자 pause 상태의
    //   패인도 종전부터 재개 시 되살아났다). 여기서부터 거부는 결함으로 관측된다.
    _wantsPlaying = shouldResumePlayback;
    _pausedWhileWantingPlayAt = 0;
    if (shouldResumePlayback) noteStartupPlayIntent();
    // [SysUsage 4차 2026-07-25] 타이머 선(先)재무장 — startLoad 가 throw 해도 텔레메트리가
    //   죽지 않게 try 블록 앞에 둔다. 둘 다 stop-then-start 라 멱등이며, startCTMonitor 는
    //   _lastCT/_lastCTChangeAt 를 재설정하므로 복귀 첫 틱 stall 오탐이 발생하지 않는다.
    startCTMonitor();
    startMetrics();
    // 판정은 벽시계 기록으로 한다 — 단조 시계는 페이지가 열린 때부터 세어 쉰 시점의 값이 작을 수 있다.
    const suspendedS = _suspendedAtWall > 0
        ? Math.max(monotonicNow() - _suspendedAt, Date.now() - _suspendedAtWall) / 1000 : 0;
    _suspendedAt = 0;
    _suspendedAtWall = 0;
    try {
        if (suspendOutlivedPlaylist(suspendedS, shouldResumePlayback)) {
            postPlaybackDiagnostic('error', Object.assign(playbackDiagnosticFields(), {
                fatal: false, recoverable: true, type: 'RESUME_RELOAD',
                details: 'suspended ' + suspendedS.toFixed(1) + 's > playlist ' +
                    (hls.latestLevelDetails?.totalduration ?? LONG_SUSPEND_FALLBACK_WINDOW_S).toFixed(1) + 's',
            }));
            // 새 인스턴스가 첫 재생·화질·지연 목표를 처음부터 맡는다(아래 100ms 재개 예약은 걸지 않는다 — 인스턴스가 바뀌어 어차피 빠진다).
            loadSource(_currentSourceURL, _currentSourceProfile, true);
            armResumeReloadDeadline(suspendedS);
            return;
        }
        _resyncBaseEnd = lastBufferedEnd();
        prepareResumeLiveJump();   // [재개 순서 2026-12-18] 라이브가 멀어졌으면 옛 버퍼를 재생하지 않고 라이브 자리로 옮긴 뒤 재생
        const deferredAction = _deferredFatalRecoveryAction;
        _deferredFatalRecoveryAction = null;
        const resumePosition = video.currentTime > 0 ? video.currentTime : streamEndStartPosition(hls.latestLevelDetails, true);
        if (deferredAction === 'recoverAndRestart') {
            hls.recoverMediaError();
        }
        // [매니페스트 창 2026-09-04] **레벨이 없는 세션은 `startLoad` 로 못 깨운다.**
        //   정지가 매니페스트 창을 덮쳤거나(구버전 경로·외부 stopLoad) 정지 중 치명
        //   매니페스트 오류가 나면 이 인스턴스에는 레벨이 없다. 그 상태의 `startLoad` 는
        //   완전한 no-op 이라(빈 `PlaylistLoader.startLoad`) 재개해도 검은 화면이 유지되고,
        //   새 오류조차 나지 않아 아무도 알아채지 못한다. 마스터를 다시 요청해야 한다.
        if (!hasParsedLevels() && _currentSourceURL) {
            //   ⚠ `reloadManifestSource()` 대신 **직접** 부른다 — 실패를 아래 catch 로
            //     흘려 `RESUME_FAILED` 단일 보고 경로를 유지하기 위해서다(그 보고가
            //     Swift 의 1회 재발행을 켠다). 헬퍼는 예외를 삼킨다.
            hls.loadSource(_currentSourceURL);
        } else {
            // 정지 중 보류된 화질/캡 변경을 재개 시점에 1회 반영한다.
            // [54차 A] 화질 반영이 던져도 로더는 깨운다 — 예전엔 startLoad·100ms 재생 예약을 건너뛰고 `_suspended` 만 풀려
            //   다음 재개도 문턱에서 돌아가, 패인이 멈춘 채 남았다. 화질은 다음 정책 변경·ABR 이 다시 맞춘다.
            if (shouldSyncQuality) {
                try { syncPendingQualityPolicy(); }
                catch (e) { postToSwift('error', { fatal: false, type: 'RESUME_QUALITY_FAILED', details: String(e) }); }
            }
            // network / already-reset MSE / generic recovered MSE 모두 ErrorController의 stopLoad 뒤다.
            hls.startLoad(resumePosition);
        }
        if (_resumeTimer) clearTimeout(_resumeTimer);
        _resumeTimer = setTimeout(function() {
            _resumeTimer = null;
            // [잔여수정 2026-08-11 검증 STALL-2/9] **이 콜백도 지연 콜백이다.**
            //   재개 100ms 안에 다시 정지되면(디코드 예산 왕복·빠른 선택 전환) 아래 두 경로가
            //   모두 정지된 패인을 되살린다: `retry()` 는 attemptFirstPlay 의 가드가 막지만
            //   타임머신 분기의 `video.play()` 는 아무도 막지 않고, 4s 안전망도 정지된 패인을
            //   겨냥해 재무장된다. 진입부에서 한 번 더 확인하는 쪽이 단일 문턱이다.
            //   ⚠ 여기서 빠져나가도 손실이 없다 — 다음 `resumeLoading()` 이 같은 콜백을
            //     새로 예약한다(정지 중에는 재개가 반드시 다시 온다).
            if (_suspended || !_wantsPlaying || resumeGeneration !== _resumeGeneration ||
                hls !== resumeHls) return;
            // [잔여수정 2026-08-11 STALL-9] **첫 play 가 아직 확정되지 않았으면 여기서 재시도한다.**
            //   정지 중에는 위 STALL-9 가드가 `attemptFirstPlay` 를 거부하고, 4s 안전망은
            //   1회성이라 그때 소진된다. 이 줄이 없으면 '첫 play 전에 정지됐다가 재개된' 패인
            //   (8채널 콜드스타트의 예산 왕복이 정확히 그렇다)에 play 를 걸 주체가 사라진다.
            //   ⚠ forceLiveResync 보다 **먼저** 부른다 — 성공 시에만 `_pendingMuted/_pendingVolume`
            //     이 복원되므로, 뒤에 두면 리싱크의 play() 가 muted 상태를 굳혀 무음 재생이 된다.
            //   ⚠ 실패해도 안전망을 다시 무장한다(성공 시 attemptFirstPlay 가 스스로 해제).
            let firstPlayRetried = false;
            if (_firstPlayRetry) {
                const retry = _firstPlayRetry;
                try { retry(); } catch (e) {}
                firstPlayRetried = true;
                if (_firstPlayTimer) { clearTimeout(_firstPlayTimer); }
                _firstPlayTimer = setTimeout(retry, 4000);
            }
            // 라이브는 최신 레벨 갱신을 기다리는 gap-crossing 리싱크로 복귀. 타임머신은
            // 현재 DVR 위치에서 재생만 재개해 사용자 seek를 보존한다.
            if (_liveLatencyCorrectionEnabled) {
                // 위에서 로더를 이미 재개했다. 아직 빈 버퍼라는 이유로 100ms 만에
                // 다시 startLoad하면 방금 요청한 fragment를 취소한다. 최신 엣지 seek만 맡긴다.
                forceLiveResync(true);
                // [BG Latency 2026-09-04] **한 번 더, 신선한 지연으로 판정한다.**
                //   `forceLiveResync` 의 값싼 사전 점검은 `hls.latency` 를 읽는데, hls.js 는
                //   그 값을 `timeupdate`/advanced `LEVEL_UPDATED` 에서만 갱신한다. 정지 중에는
                //   둘 다 오지 않으므로 재개 100ms 시점의 값은 **정지 직전의 값**이다 —
                //   정지 동안 라이브 엣지가 아무리 멀어져도 '이미 목표 근처' 로 오판해
                //   gap-crossing 리싱크가 통째로 생략된다(재개마다 지연이 그대로 남는다).
                //   재개 직후 play() 가 걸리면 timeupdate 가 곧 도착하므로, 500ms 뒤 한 번 더
                //   부르면 그때는 신선한 값으로 올바르게 판정한다.
                //   ⚠ 첫 호출이 사전 점검에서 return 했다면 `_lastResync` 는 갱신되지 않으므로
                //     쿨다운에도 걸리지 않는다. 실제로 리싱크가 착수됐다면 `_resyncInFlight`
                //     가드가 두 번째 호출을 조용히 흘린다 — 어느 쪽이든 중복 seek 는 없다.
                //   ⚠ 지연 콜백이므로 위와 **같은 세대·정지 가드**를 반드시 다시 본다.
                setTimeout(function() {
                    if (_suspended || !_wantsPlaying ||
                        resumeGeneration !== _resumeGeneration || hls !== resumeHls) return;
                    if (_liveLatencyCorrectionEnabled) forceLiveResync(true);
                }, 500);
            }
            else if (!firstPlayRetried) {
                const frameGeneration = armFrameConfirmation();
                video.play().catch(function(e) {
                    cancelFrameConfirmation(true, frameGeneration);
                    notePlayRejected('resumeLoading', e);
                });
            }
        }, 100);
    } catch (e) {
        postToSwift('error', { fatal: false, type: 'RESUME_FAILED', details: String(e) });
    }
    // [데드코드 정리 2026-08-11] postToSwift('resumed') 제거 — 위와 동일(소비자 0).
    if (!shouldResumePlayback) armPausePark();   // 멈춘 채 새 소스를 실은 패인(주소 재취득)도 오래 받지 않는다
    v2OnResumeLoading();
}

// 자동 라이브 보정 전체 게이트 — 타임머신 진입/복귀 시 Swift가 호출한다.
function setLiveLatencyCorrectionEnabled(enabled) {
    releaseFallbackCatchup('correctionChanged');
    cancelVisibilityResync();
    _liveLatencyCorrectionEnabled = !!enabled;
    const cfg = PROFILES[currentProfile] || PROFILES.lowLatency;
    if (hls) {
        const target = configuredLiveTargetLatency() || cfg.liveSyncDuration;
        setLiveMaxLatency(_liveLatencyCorrectionEnabled
            ? Math.max(cfg.liveMaxLatencyDuration, target + 4.0)
            : Number.POSITIVE_INFINITY);
    }
    if (_liveLatencyCorrectionEnabled && v2Active()) v2ApplyHlsTarget();
    if (_liveLatencyCorrectionEnabled) {
        _lastResync = 0;
    } else {
        // 진행 중 비동기 resync를 무효화해 LEVEL_UPDATED/timeout이 DVR seek 뒤 발화하지 않게 한다.
        _resyncGeneration += 1;
        _resyncInFlight = false;
    }
    if (_liveLatencyCorrectionEnabled) {
        forceLiveResync();
        if (video.paused) armPausePark();
    } else if (_pauseParked) {
        // 되감기 진입 — 재운 로더를 깨워야 DVR 위치의 조각을 받는다. 재생 의도는 그대로다.
        resumeLoading();
    } else if (_pauseParkTimer) {
        clearPausePark();
    }
}

// [Dual-control 2026-07] Swift LowLatencyController 가 이 세션의 지연 보정을 소유하는지 설정.
//   true → JS 배속 보정을 반납하고 Swift PID(rate + 큰 드리프트 seek)에 위임.
//   forceLiveResync/visibilitychange/liveMaxLatencyDuration 은 건드리지 않는다(별도 게이트).
function setLatencyOwnedByController(owned) {
    releaseFallbackCatchup('ownershipChanged');
    _latencyOwnedByController = !!owned;
}
