// 재생 페이지(player.html) — 수동 화질 고정·재고정 예산·최고 화질 고정·버퍼 상한.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// [LOCK-RESTORE 2026-09-08] 오류로 풀린 수동 고정을 되건다. 호출부는 LEVEL_SWITCHED·비치명 ERROR(relockAfterLevelError)·
//   2초 재시도 시계(retryReleasedLevelLock).
//
// 세 가지가 설계의 핵심이다:
//  ① `currentLevel` 로 되걸지 않는다 — 그 대입은 hls.js 에서 무조건
//     `immediateLevelSwitch`(진행 중 fragment abort + 버퍼 전체 플러시)라 가시적 재버퍼가
//     된다. [재고정 2026-12-18] 저지연 버퍼(4초 이하)를 재생 중이면 `loadLevel`(버퍼 그대로), 되감기처럼 앞 버퍼가
//     길 때만 `nextLevel`(nextLevelSwitch — 다음 조각부터 앞 버퍼를 지운다)로 건다.
//  ② 목표는 `applyForcedHeight` 와 **같은 식**으로 구한다 — `selectForcedQualityLevel` +
//     `adaptiveCapCeilingIndex` 클램프. 식을 복제하면 [FORCED-CAP 2026-09-04] 가 세운
//     "수동 고정도 대역폭 캡 아래로 내려온다" 불변식이 이 경로에서만 깨진다.
//  ③ **예산과 포기 경로가 필수다.** 고정 대상 렌디션이 실제로 죽었으면 재고정 ↔ 오류가
//     무한 핑퐁한다. 60초 창 3회로 제한하고, 소진되면 재고정을 포기하고 UI 에 알린다 —
//     "1080p 고정" 이라고 표시하면서 144p 를 재생하는 상태가 영향의 절반이다.
let _lockRestoreCount = 0;
let _lockRestoreWindowStart = 0;
let _lockAbandoned = false;
// [LOCK-RETRY 2026-12-17] 풀린 고정을 쉬었다 다시 거는 시계. 위 복원은 '재생 중인 조각의 레벨이 바뀔 때'만 불리는데,
//   복원한 1080p 가 또 실패하면 화면은 계속 720p 라 그 이벤트가 없다. hls.js 는 실패한 레벨을 자동 후보에서도 빼 두므로
//   회선이 나아져도 보이는 메인이 720p 에 남았다(포기한 뒤도 같다). 죽은 렌디션과 핑퐁하지 않게 실패할 때마다 두 배로
//   쉰다(30초 → 5분). 1080p 고정을 1분 지키면 처음 간격으로 돌아간다.
//   ⚠ 걸기 전에 그 레벨 재생목록을 따로 받아 본다. 재생목록이 죽은 채 고정하면 hls.js 가 재시도를 다 쓸 때까지(10초 넘게)
//     다른 레벨을 받지 않아, 잘 나오던 720p 가 시도마다 멈춘다. (조각 실패는 벌점이 남아 첫 실패에 바로 풀린다.)
const LOCK_RETRY_MIN_MS = 30000;
const LOCK_RETRY_MAX_MS = 300000;
const LOCK_HEALTHY_MS = 60000;
const LOCK_PROBE_TIMEOUT_MS = 2000;
let _lockRetryDelay = LOCK_RETRY_MIN_MS;
let _lockReleasedAt = 0;   // 고정이 풀린 것을 처음 본 시각(0 = 걸려 있음)
let _lockHeldAt = 0;       // 다시 건 고정이 이어진 시작 시각(0 = 풀려 있음)
// 그리드 ⚙·시청 화면에서 사용자가 화질이나 '자동'을 직접 골랐다 — 오류로 풀려도 매니저 목표로 되걸지 않는다(고른 화질은
//   restoreUserManualLevel 이 되건다). 매니저·정책이 고정을 새로 걸면(applyForcedHeight·setLockTopLevel) 지워진다.
let _userLevelHeld = false;
// 직접 고른 '자동'은 매니저 고정이 아니다 — 고정 상한(levelLockCapIndex)도 함께 걷는다(selectAutoLevel(true) 는 상한을 먼저 다시 건다).
function holdUserAutoLevel() { _userLevelHeld = true; applyAdaptiveLevelCap(); }
// [CSP] 앱 화질 메뉴(시청 화면·멀티라이브 패인 ⚙·패인 재사용)의 '자동'·수동 고르기 — 예전엔 앱이 같은 일을 하는 스크립트 글
//   (viewer-controls-util.js AUTO_LEVEL_JS·manualLevelJs)을 eval 했다. 이제 명령 이름(selectAutoLevel·selectManualLevel)으로 부른다.
//   자동: 수동 고정을 풀고 상한을 -1 로 지우지 않고 앱 화질 상한·백그라운드 절약 상한을 다시 건다. userChosen 이면 사용자가 직접
//   고른 자동으로 표시한다(holdUserAutoLevel — 오류로 풀린 고정으로 보고 되걸지 않게).
function selectAutoLevel(userChosen) {
    setLockTopLevel(false);
    clearUserManualLevel();
    if (hls) { hls.loadLevel = -1; applyAdaptiveLevelCap(); }
    if (userChosen) holdUserAutoLevel();
}
function selectManualLevel(index) {
    setLockTopLevel(false);
    pickManualLevel(Number(index));
}
// [USER-LEVEL 2026-11-28] 화질 메뉴에서 손으로 고른 레벨(-1 이면 자동). 예전엔 메뉴 선택이 고정(_lockTopLevel·_forcedHeight)
//   이 아니라 위 복원 경로가 보지 않아, 그 레벨 조각이 재시도 끝에 실패하면 hls.js 가 말없이 자동으로 돌렸고(메뉴는 그대로
//   '1080p'), 멀티라이브에서 패인이 쉬는 동안 캡이 바뀌면 다시 깨어날 때 자동으로 풀렸다. 같은 예산(60초 3회)으로 되건다.
let _userManualLevel = -1;
// null은 패인 기본 정책. 단독 보기에서 '자동'을 직접 고르면 높이 0으로 기억한다.
let _singleLiveChoice = null;
let _userLevelRestoreCount = 0;
let _userLevelRestoreWindowStart = 0;
function pickSingleLiveLevel(target) {
    if (!hls || !Number.isInteger(target) || target < -1 || target >= hls.levels.length) return;
    _singleLiveChoice = { height: target < 0 ? 0 : hls.levels[target].height };
    if (target >= 0) {
        pickManualLevel(target);
    } else {
        _userManualLevel = -1;
        applyAdaptiveLevelCap();
        applyQualityPolicy(true);
    }
}

// 패인 역할·절약 상한 변경, 재개, 매니페스트 갱신 모두 같은 순서로 적용한다.
// 매니저의 목표는 보관해 두고 그리드로 돌아가면 최신 값을 쓴다.
function applyQualityPolicy(smooth, releaseManual = false) {
    if (!hls) return;
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    if (_singleLiveChoice) {
        // 같은 방송을 다시 싣거나 HEVC를 제외하면 레벨 번호가 이동할 수 있다.
        const height = _singleLiveChoice.height;
        if (_userManualLevel >= 0 && height > 0 && hls.levels.length && hls.levels[_userManualLevel]?.height !== height) {
            _userManualLevel = selectForcedQualityLevel(hls.levels, height, 0);
        }
        if (_userManualLevel >= 0) applyUserManualLevel(smooth);
        else if (hls.manualLevel >= 0) hls.loadLevel = -1;
    } else if (_forcedHeight > 0) applyForcedHeight();
    else if (_lockTopLevel) applyTopLevelLock(smooth);
    else if (_userManualLevel >= 0) applyUserManualLevel(smooth);
    else {
        if (releaseManual && hls.manualLevel >= 0) hls.loadLevel = -1;
        if (_preferSourceQuality) requestPreferredSourceLevel();
    }
}

function pickManualLevel(target) {
    // 매니저 목표와 같은 높이(메인에서 1080p)를 골랐으면 예외가 아니다 — 오류로 풀려도 목표대로 다시 걸어야 한다.
    const levels = (hls && hls.levels) || [];
    _userLevelHeld = !(_forcedHeight > 0 && levels.length &&
        levels[Number(target)]?.height === levels[lockTargetLevel(levels)]?.height);
    _userManualLevel = Number(target);
    _userLevelRestoreCount = 0;
    _userLevelRestoreWindowStart = 0;
    applyAdaptiveLevelCap();   // 직접 고른 화질이면 매니저 고정 상한을 걷는다(levelLockCapIndex)
    // 빠르게 되돌릴 때 currentLevel은 아직 이전 조각을 가리킨다. 재생 중에는 nextLevel로
    // 다음 조각까지 바꿔, 이미 받은 다른 화질이 버퍼 전체 길이만큼 계속 나오지 않게 한다.
    applyUserManualLevel(_singleLiveChoice && _wantsPlaying && !video.paused);
}
function clearUserManualLevel() {
    _userLevelHeld = false;
    _singleLiveChoice = null;
    _userManualLevel = -1;
}
/** [30차] 손으로 고른 레벨을 백그라운드 높이 상한(setBackgroundSaver) 아래로 맞춘 목표. 고른 게 없거나 범위 밖이면 -1. */
function userManualLevelTarget() {
    const levels = (hls && hls.levels) || [];
    let t = _userManualLevel;
    if (!(t >= 0) || t >= levels.length) return -1;
    // 단독 시청에서 직접 고른 값은 데이터 절약보다 우선한다. 창을 가리면 기존대로 낮춘다.
    const cap = _singleLiveChoice ? _hiddenSaverHeight : _backgroundCapHeight;
    if (cap > 0) {
        while (t > 0 && (Number(levels[t].height) || 0) > cap) t--;
    }
    return t;
}
/** 손으로 고른 화질을 (상한 아래로) 다시 건다. smooth 면 지금 버퍼를 버리지 않는 nextLevel 로만 바꾼다. */
function applyUserManualLevel(smooth) {
    if (!hls) return;
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    const t = userManualLevelTarget();
    if (t < 0) return;
    if (smooth) {
        if (hls.manualLevel !== t) { if (capSwitchKeepsBuffer()) hls.loadLevel = t; else hls.nextLevel = t; }
        return;
    }
    requestManualLevel(t);
}
function restoreUserManualLevel() {
    const levels = (hls && hls.levels) || [];
    if (_userManualLevel < 0 || _userManualLevel >= levels.length) { _userManualLevel = -1; return; }
    const now = Date.now();
    if (!_userLevelRestoreWindowStart || (now - _userLevelRestoreWindowStart) > 60000) {
        _userLevelRestoreWindowStart = now;
        _userLevelRestoreCount = 0;
    }
    _userLevelRestoreCount += 1;
    if (_userLevelRestoreCount > 3) {
        // 포기 — 자동에 맡기고 화질 목록을 다시 보내 메뉴가 '자동'을 보이게 한다.
        _userManualLevel = -1;
        getLevels();
        return;
    }
    requestManualLevel(userManualLevelTarget());
}
function resetManualLockRestoreBudget() {
    _lockRestoreCount = 0;
    _lockRestoreWindowStart = 0;
    _lockAbandoned = false;
    _lockRetryDelay = LOCK_RETRY_MIN_MS;
    _lockReleasedAt = 0;
    _lockHeldAt = 0;
}
/** 고정이 걸려 있어야 하는 상태인가(사용자가 고른 화질·자동, 쉬는 패인, 일시정지는 아니다). */
function wantsLevelLock() {
    return !!hls && !_suspended && !video.paused && !_singleLiveChoice && !_userLevelHeld &&
        (_forcedHeight > 0 || _lockTopLevel) && (hls.levels || []).length > 0;
}
/** 고정 목표 레벨 — 캡 아래로 맞춘다. */
function lockTargetLevel(levels) {
    const target = _forcedHeight > 0
        ? selectForcedQualityLevel(levels, _forcedHeight, _forcedTargetBitrateKbps)
        : levels.length - 1;   // _lockTopLevel
    const capCeiling = adaptiveCapCeilingIndex(levels);
    return capCeiling >= 0 && target > capCeiling ? capCeiling : target;
}
async function levelPlaylistAlive(uri) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), LOCK_PROBE_TIMEOUT_MS);
    try {
        const res = await fetch(uri, { signal: abort.signal, cache: 'no-store' });
        return res.ok && (await res.text()).includes('#EXTINF');
    } catch (e) {
        return false;
    } finally {
        clearTimeout(timer);
    }
}
/** collectMetrics(2초) 틱. 고정을 원하는데 풀려 있으면 쉬었다 다시 건다. */
function retryReleasedLevelLock(now) {
    if (_recoveryInFlight) return;
    if (!wantsLevelLock()) {
        _lockReleasedAt = 0;
        _lockHeldAt = 0;
        return;
    }
    if (!hls.autoLevelEnabled) {
        _lockReleasedAt = 0;
        if (!_lockHeldAt) _lockHeldAt = now;
        else if (now - _lockHeldAt > LOCK_HEALTHY_MS && hls.currentLevel === hls.manualLevel) _lockRetryDelay = LOCK_RETRY_MIN_MS;
        return;
    }
    _lockHeldAt = 0;
    if (!_lockReleasedAt) { _lockReleasedAt = now; return; }
    if (now - _lockReleasedAt < _lockRetryDelay) return;
    const level = hls.levels[lockTargetLevel(hls.levels)];
    if (!level || !level.uri) return;
    _lockReleasedAt = now;
    _lockRetryDelay = Math.min(LOCK_RETRY_MAX_MS, _lockRetryDelay * 2);
    const probed = hls;
    levelPlaylistAlive(level.uri).then(function(alive) {
        // 확인하는 사이 채널·목표·사용자 선택이 바뀌었거나 이미 다시 걸렸으면 손대지 않는다.
        if (!alive || hls !== probed || !wantsLevelLock() || !hls.autoLevelEnabled ||
            hls.levels[lockTargetLevel(hls.levels)] !== level) return;
        _lockRestoreCount = 0;
        _lockRestoreWindowStart = 0;
        _lockAbandoned = false;
        restoreManualLevelLock();
    });
}
/// `keepBuffer` — 버퍼를 건드리지 않는 loadLevel 로만 되건다(비치명 오류 직후 재고정, relockAfterLevelError).
function restoreManualLevelLock(keepBuffer = false) {
    if (!hls) return;
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    const levels = hls.levels || [];
    if (!levels.length) return;

    const now = Date.now();
    if (!_lockRestoreWindowStart || (now - _lockRestoreWindowStart) > 60000) {
        _lockRestoreWindowStart = now;
        _lockRestoreCount = 0;
    }
    _lockRestoreCount += 1;
    if (_lockRestoreCount > 3) {
        // 포기 — 자동 ABR 에 맡기고 UI 표시를 실제 화질과 일치시킨다.
        _lockAbandoned = true;
        const current = hls.currentLevel;
        const level = (current >= 0 && levels[current]) ? levels[current] : null;
        postToSwift('forcedHeight', {
            height: level ? level.height : 0,
            level: current,
            requested: _forcedHeight > 0 ? _forcedHeight : undefined,
            abandoned: true
        });
        return;
    }

    const target = lockTargetLevel(levels);
    if (target < 0) return;
    // ①: 플러시 없는 재고정. 다음 버퍼 조각이 이미 목표 레벨이어도 고정은 풀려 있으므로(manualLevel -1) 다시 건다.
    // [재고정 2026-12-18] 재생 중인 저지연 버퍼(4초 이하)는 loadLevel 로 — `nextLevel` 은 앞 버퍼가 1.5×조각 받기 시간보다
    //   길면 받던 조각을 끊고(details "aborted") 다음 조각부터 앞 버퍼를 지워, 2~3초짜리 버퍼가 바닥나 멈췄다(절약 상한의
    //   capSwitchKeepsBuffer 와 같은 판정). 되감기처럼 앞 버퍼가 길 때만 예전대로 nextLevel 로 빨리 바꾼다.
    if (keepBuffer || playingOnShortBuffer() || hls.nextLevel === target) hls.loadLevel = target;
    else hls.nextLevel = target;
}

// [고정 상한 2026-12-18] 비치명 오류가 풀어 버린 매니저 고정을 바로 되건다. 예전엔 LEVEL_SWITCHED(대체 레벨 조각이 **재생**될
//   때)에서야 되걸어, 그 사이 받은 대체 화질 조각이 앞 버퍼만큼 이어졌다. 상한(levelLockCapIndex)이 대체 레벨을 목표 이하로
//   묶으므로, ErrorController 가 대체 레벨로 그 자리 조각을 받게 했으면(GAP 메우기·실패 조각 대체) 그 조각 하나가 버퍼에 붙은
//   뒤에, 대체 없이 고정만 풀렸으면 곧바로 loadLevel 로 건다 — 둘 다 버퍼는 비우지 않는다. 예산(60초 3회)은 복원과 같이 쓴다.
const ERROR_RELOCK_FALLBACK_MS = 3000;
let _errorRelock = null;   // { hls, target, timer } — 대체 조각이 붙으면 되걸 예약
function cancelErrorRelock() {
    if (_errorRelock) clearTimeout(_errorRelock.timer);
    _errorRelock = null;
}
function relockAfterLevelError(data) {
    if (!data || data.fatal || _lockAbandoned || !wantsLevelLock() || !hls.autoLevelEnabled) return;
    // 대체 조각을 기다리는 중이면 뒤따른 오류(버퍼가 말라 나는 bufferStalledError 등)로 예약을 거두지 않는다 — 예전엔 대체
    //   없는 오류로 보고 방금 실패한 레벨로 바로 되걸어, 같은 자리에서 또 실패하고 되걸기 예산(60초 3회)을 다 썼다.
    if (_errorRelock && _errorRelock.hls === hls) return;
    const action = data.errorAction;
    const alternate = action && action.resolved && Number.isInteger(action.nextAutoLevel) && action.nextAutoLevel >= 0;
    cancelErrorRelock();
    if (!alternate) { restoreManualLevelLock(true); return; }
    const entry = _errorRelock = { hls: hls, target: lockTargetLevel(hls.levels), timer: 0 };
    entry.timer = setTimeout(function() { if (_errorRelock === entry) fireErrorRelock(); }, ERROR_RELOCK_FALLBACK_MS);
}
/** FRAG_BUFFERED(본 조각·파트) — 대체 레벨의 조각이 붙었으면 되건다. 목표 레벨 조각이면 다음을 기다린다(시간 안전망 3초). */
function noteErrorRelockBuffered(frag) {
    const entry = _errorRelock;
    if (!entry || !frag || frag.type !== 'main' || frag.level === entry.target) return;
    fireErrorRelock();
}
function fireErrorRelock() {
    const entry = _errorRelock;
    cancelErrorRelock();
    if (!entry || hls !== entry.hls || _lockAbandoned || !wantsLevelLock() || !hls.autoLevelEnabled) return;
    restoreManualLevelLock(true);
}

/** 버퍼를 비우지 않는 절약 전환을 쓸 앞 버퍼 상한(초) — 저지연 버퍼(2~3초)만. 되감기(timeshift, ~30초)처럼 길면 예전대로 비운다. */
const CAP_SWITCH_KEEP_MAX_AHEAD_S = 4;
/**
 * 절약 상한 때문에 바꾸는 중이고 재생 중인 짧은 버퍼가 있나 — 그러면 버퍼를 비우지 않고 다음 로드부터 바꾼다(player-quality.js
 * applySaverHeight). 앞 버퍼가 길면 loadLevel 은 그 버퍼를 다 재생한 뒤에야 새 화질이 나와(되감기 최대 ~30초) nextLevel 로 둔다.
 */
function capSwitchKeepsBuffer() {
    if (_resumeLevelSwitch) return true;
    return _softLevelSwitch && playingOnShortBuffer();
}
/** 재생 중이고 앞 버퍼가 저지연 길이(4초 이하)인가 — 레벨을 바꿔도 버퍼를 비우지 않는 쪽(loadLevel)이 나은 상태. */
function playingOnShortBuffer() {
    if (_suspended || !_wantsPlaying || video.paused) return false;
    const buffered = bufferedRangeContaining(video.currentTime, 0);
    if (!buffered) return false;
    const ahead = buffered.end - video.currentTime;
    return ahead > 0 && ahead <= CAP_SWITCH_KEEP_MAX_AHEAD_S;
}
// [재개 전환 2026-12-18] 쉬던 패인을 깨우며 보류한 화질을 반영하는 동안(syncPendingQualityPolicy) 참. 그때 영상은 아직 멈춰 있어
//   requestManualLevel 의 마지막 갈래(`currentLevel` 대입 = immediateLevelSwitch: 받던 조각 중단 + 버퍼 전체 삭제)를 탔고,
//   재개 직후 재생할 버퍼가 사라져 멈췄다. 재개 반영은 loadLevel 로만 바꾼다 — 남은 버퍼는 그대로 두고 다음 조각부터 새 화질.
let _resumeLevelSwitch = false;

function requestManualLevel(target) {
    if (!hls || target < 0 || hls.manualLevel === target) return;
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    const buffered = bufferedRangeContaining(video.currentTime, 0);
    // currentLevel은 현재 재생 fragment라 전환이 끝나기 전에는 이전 값이다.
    // 요청 상태(manualLevel)로 중복을 걸러 다운로드 취소/전체 버퍼 플러시를 반복하지 않는다.
    if (hls.currentLevel === target || _resumeLevelSwitch) hls.loadLevel = target;
    // 채널 선택의 360/480p ↔ 1080p 승격도 이 경로를 탄다. 재생 가능한 버퍼가
    // 있으면 현재 fragment를 유지하는 nextLevel로 전환한다. currentLevel setter는
    // video.pause + 전체 버퍼 삭제를 동반해 이미 준비된 채널도 다시 기다리게 했다.
    // 초기 로딩/실제 버퍼 고갈은 기존 즉시 전환을 유지한다.
    else if (!_suspended && _wantsPlaying && !video.paused &&
             buffered && buffered.end > video.currentTime) {
        if (capSwitchKeepsBuffer()) hls.loadLevel = target;
        else hls.nextLevel = target;
    } else hls.currentLevel = target;
}

function applyTopLevelLock(smooth) {
    if (!hls) return;
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    const levels = hls.levels || [];
    if (!levels.length) return;
    // hls.js levels 는 bitrate 오름차순 정렬 — 마지막이 최고 화질.
    let top = levels.length - 1;
    // [LOCK-CAP 2026-10-20] 높이 상한(앱 화질 캡 · 멀티라이브 패인 캡 · 백그라운드 절약) 아래 최고 레벨로.
    //   종전엔 고정이 캡을 통째로 무시해, 매니저가 비선택 패인에 360p 캡을 걸어도 4패인 모두 1080p 를
    //   디코딩했다. 비트레이트 캡은 종전대로 고정이 우선(대역폭 강등은 LEVEL_SWITCHED 복원 경로가 맡는다).
    //   requestManualLevel 은 버퍼가 있으면 nextLevel(플러시 없음)로 바꾸므로 소리가 끊기지 않는다.
    const capHeight = effectiveCapHeight();
    if (capHeight > 0) {
        while (top > 0 && (Number(levels[top].height) || 0) > capHeight) top--;
    }
    // 캡이 바뀌어 다시 고르는 경우(smooth)는 nextLevel 만 — 시작 직후 버퍼가 없을 때 currentLevel 경로를
    //   타면 즉시 전환이 영상을 멈춘 채 두는 것을 멀티라이브 4패인에서 확인했다.
    if (smooth) {
        if (hls.manualLevel !== top) { if (capSwitchKeepsBuffer()) hls.loadLevel = top; else hls.nextLevel = top; }
        return;
    }
    requestManualLevel(top);
}
function setLockTopLevel(on) {
    const wasLocked = _lockTopLevel;
    _lockTopLevel = !!on;
    if (_lockTopLevel) _userLevelHeld = false;
    // 사용자가 고정을 다시 걸면 새 시도다 — 이전 포기 상태를 끌고 가지 않는다.
    resetManualLockRestoreBudget();
    if (_singleLiveChoice) return;
    if (!hls) return;
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    if (_lockTopLevel) {
        resetDecoderPressure(true);
        applyAdaptiveLevelCap();
        if (_forcedHeight > 0) applyForcedHeight();
        else applyTopLevelLock();
    } else {
        // 이미 풀려 있으면 할 일이 없다 — 화질 메뉴는 고를 때마다 풀기부터 부르는데, 예전엔 그때마다 currentLevel = -1
        // (hls.js 즉시 전환 = 앞 버퍼 전체 삭제)을 해 720p·자동을 고를 때마다 저지연 버퍼 2~3초를 버리고 화면이 멈췄다.
        if (!wasLocked) return;
        if (_forcedHeight > 0) applyForcedHeight();
        else {
            // 자동으로 돌리기만 한다 — loadLevel 은 다음 조각부터 바꾼다(지금 버퍼는 그대로).
            hls.loadLevel = -1;
            applyAdaptiveLevelCap();
            if (_preferSourceQuality) requestPreferredSourceLevel();
        }
    }
}

// [hls.js 최적화 2026-08-11 BUF-1] 런타임 버퍼 캡을 **전역에 기억**한다.
//   종전에는 `hls.config` 에 직접 대입만 했는데, `loadSource` 가 매번 `new Hls({...})` 로
//   새 인스턴스를 만들면서 프로파일 기본값으로 되돌아갔다(webParity: maxBufferLength 12 /
//   maxBufferSize 40MB). 재적용 경로는 `.ready` 핸들러(페이지 콜드 로드)뿐이라
//   **warm 재사용 loadSource · 재연결 · 채널 스왑 · STAGE-4 내부 리로드**에서는 복구되지
//   않았고, 주기적 자기 치유도 없어 다음 선택 변경까지 유지됐다.
//   멀티라이브 비선택 패인의 의도값은 6 / 8MB 이므로 패인당 최대 32MB 차이,
//   8패인 중 비선택 7개면 WebContent 힙 **상한** 56MB → 280MB 가 된다.
//   (실점유는 라이브 엣지가 전방 버퍼를 제한하므로 상한만큼 벌어지지는 않는다.)
//   ⚠ `loadSource` 의 상태 리셋 블록과 같은 수명 규칙을 지킬 것 — 아래 `_bufferCapOverride`
//     리셋을 지우면 풀에서 재사용된 엔진이 옛 패인의 캡을 물고 시작한다.
let _bufferCapOverride = null;

function setBufferCaps(maxLen, maxMaxLen, maxSizeBytes, backLen) {
    _bufferCapOverride = { maxLen: maxLen, maxMaxLen: maxMaxLen, maxSize: maxSizeBytes, backLen: backLen || 0 };
    applyBufferCapOverride();
}

function applyBufferCapOverride() {
    if (!hls || !_bufferCapOverride) return;
    const c = _bufferCapOverride;
    if (c.maxLen > 0) hls.config.maxBufferLength = c.maxLen;
    if (c.maxMaxLen > 0) hls.config.maxMaxBufferLength = c.maxMaxLen;
    if (c.maxSize > 0) hls.config.maxBufferSize = c.maxSize;
    // 뒤 버퍼(멀티라이브 비선택 패인 2초) — hls.js 는 다음 조각을 붙일 때 이 값으로 지난 버퍼를 잘라 낸다.
    if (c.backLen > 0) hls.config.backBufferLength = c.backLen;
}
