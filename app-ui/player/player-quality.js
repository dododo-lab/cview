// 재생 페이지(player.html) — 대역폭·높이 상한 합성·데이터 절약·디코더 압박·적응 상한·원본 화질 우선.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// hls.js는 해상도와 비트레이트 모두 autoLevelCapping 하나로 제한한다. 따라서 두
// 제약을 각각 설정하면 마지막 호출만 살아남는다. 예를 들어 720p → 2 Mbps 순서에서는
// 1080p 저비트레이트 variant가 다시 허용되고, 반대 순서에서는 720p 고비트레이트
// variant가 허용된다. 원본 한계를 저장한 뒤 둘 다 만족하는 최고 레벨만 적용한다.
const _adaptiveLevelCap = { maxKbps: 0, maxHeight: 0 };
// [BG-SAVER 2026-10-20] 창이 오래 안 보이면 앱이 거는 백그라운드 높이 상한(0 = 없음). 소리는 계속 나야 해서
//   재생은 멈출 수 없으니 보이지 않는 1080p 디코딩만 줄인다. 다른 높이 캡과 함께 더 작은 쪽을 쓴다.
let _backgroundCapHeight = 0;
function effectiveCapHeight() {
    const a = _adaptiveLevelCap.maxHeight, b = _backgroundCapHeight;
    return a > 0 && b > 0 ? Math.min(a, b) : (a || b);
}
// [NET-1 2026-11-30] 데이터 절약(핫스팟·저데이터 모드·설정) 높이 상한 — 앱(data-saver.js → background-saver.js)이 건다.
//   백그라운드 상한과 따로 들고 둘 중 작은 쪽을 _backgroundCapHeight 로 쓴다(이 값을 보는 곳은 모두 그대로 따른다).
let _hiddenSaverHeight = 0;
let _dataSaverHeight = 0;
function _saverHeight() {
    const a = _hiddenSaverHeight, b = _dataSaverHeight;
    return a > 0 && b > 0 ? Math.min(a, b) : (a || b);
}
function setDataSaverCap(maxHeight, singleLive) {
    // 단독 보기에서 나가면 같은 문서를 쓰는 그리드의 화질 목표로 복귀한다.
    const leaving = singleLive === false && _singleLiveChoice !== null;
    if (leaving) clearUserManualLevel();
    _dataSaverHeight = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : 0;
    applySaverHeight(_saverHeight(), leaving);
}
function setBackgroundSaver(maxHeight) {
    _hiddenSaverHeight = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : 0;
    applySaverHeight(_saverHeight());
}
// [가림 전환 2026-12-18] 절약 상한(창 가림·데이터 절약)이 바꾸는 수동 레벨은 버퍼를 비우지 않는 loadLevel 로 바꾼다
//   (capSwitchKeepsBuffer). nextLevel 은 앞 버퍼가 1.5×조각 받기 시간보다 길면 받던 조각을 끊고 앞 버퍼를 비워, 저지연 버퍼(2~3초)에서
//   새 화질 재생목록을 맞추는 동안 바닥나거나 구멍을 건너뛰었다(0.4.29 00:58 버퍼 0.24초·bufferSeekOverHole). 이미 받은 버퍼를
//   다 재생한 뒤 새 화질로 넘어간다. 단독 보기에서 나가는 강제 전환(force)은 그대로 둔다.
let _softLevelSwitch = false;
function applySaverHeight(next, force) {
    if (!force && next === _backgroundCapHeight) return;
    _backgroundCapHeight = next;
    _softLevelSwitch = !force;
    try {
        applyAdaptiveLevelCap();
        applyQualityPolicy(true, force);
    } finally {
        _softLevelSwitch = false;
    }
}
// 새로 뜬 플레이어(시청 화면·멀티라이브 패인)는 부모 문서의 데이터 절약 표시를 읽어 처음부터 상한을 잡는다 —
// 앱은 켜고 끌 때만 알려 준다(background-saver.js applyDataSaverToPlayers). 레벨이 아직 없으니 값만 둔다.
try {
    const host = window.parent && window.parent !== window ? window.parent.document.documentElement : null;
    if (host && host.dataset.dataSaver === 'on') {
        const frame = window.frameElement;
        _dataSaverHeight = frame?.hasAttribute('data-live-saver-height')
            ? Number(frame.dataset.liveSaverHeight) : (frame?.id === 'player-frame' ? 720 : 480);
        _backgroundCapHeight = _saverHeight();
    }
} catch { /* 다른 출처·단독 실행 */ }
let _decoderPressureCap = -1;
let _lastFrameQuality = null;
let _highDropWindows = 0;
let _healthyFrameWindows = 0;
/// [ALIAS-ZERO 2026-09-08] 연속된 '델타 0' 창 수. 1~2 는 폴링 앨리어싱(무시),
/// 3 이상은 실제 디코드 정지로 보고 종전 리셋 동작을 되살린다.
let _zeroDecodeWindows = 0;
let _hostGeometryTransitioning = false;
let _hostGeometrySettleTimer = null;
let _hostResizeObserver = null;

function resetDecoderPressure(clearCap) {
    _zeroDecodeWindows = 0;
    _lastFrameQuality = null;
    _highDropWindows = 0;
    _healthyFrameWindows = 0;
    if (clearCap) _decoderPressureCap = -1;
}

// WKWebView viewport/IOSurface 크기 변경에서 발생한 compositor drop은 디코더 성능 저하가
// 아니다. ResizeObserver는 실제 inner viewport 변화만 보며, 250ms trailing settle로 창 드래그,
// 최대화, 전체화면, 패인 재배치를 모두 한 계약으로 묶는다. 기존 decoder cap은 보존하고
// sampling baseline만 양 경계에서 지워 resize 누적 drop이 다음 2초 창으로 새지 않게 한다.
function beginHostGeometryTransition() {
    _hostGeometryTransitioning = true;
    resetDecoderPressure(false);
}
function endHostGeometryTransition() {
    _hostGeometryTransitioning = false;
    resetDecoderPressure(false);
}
function noteHostGeometryChange(entries) {
    // [52차] 그리기 전에(ResizeObserver 는 렌더링 갱신 안에서 돈다) 새 창 크기에 맞춘다.
    // [53차] 크기는 관찰 항목(contentRect)에서 읽는다 — clientWidth 를 읽으면 부모 문서(멀티라이브)에 막 바뀐 스타일이 남아 있을 때
    //   패인마다 부모 스타일·배치를 다시 강제했다(v0.3.27 화면 프로세스 표본: ResizeObserver 콜백 → clientHeight → resolveStyle).
    const e = entries && entries.length ? entries[entries.length - 1] : null;
    const r = e && e.contentRect;
    _fitVideoBox(r ? r.width : -1, r ? r.height : -1); // -1: 관찰 항목이 없는 resize 이벤트 — 새로 잰다
    beginHostGeometryTransition();
    if (_hostGeometrySettleTimer !== null) clearTimeout(_hostGeometrySettleTimer);
    _hostGeometrySettleTimer = setTimeout(function() {
        _hostGeometrySettleTimer = null;
        endHostGeometryTransition();
    }, 250);
}

// 고정 영상 상자(_fitVideoBox, player-picture.js)를 부른다 — 첫 관찰은 다 실린 뒤(player-core.js 머리말 ②).
atBoot(function() {
    if (typeof ResizeObserver === 'function' && document.documentElement) {
        _hostResizeObserver = new ResizeObserver(noteHostGeometryChange);
        _hostResizeObserver.observe(document.documentElement);
    } else if (window && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', noteHostGeometryChange, { passive: true });
    }
});

// 별도 FPS 타이머를 만들지 않고 기존 2초 metrics tick에 합친다. 두 구간 연속 10% 이상
// 드롭일 때 한 단계 내리고, 30초간 2% 이하일 때만 한 단계 복원해 cap 출렁임을 막는다.
function updateDecoderPressure() {
    // [프레임 계측 2026-09-22] `decodedTotal`/`droppedTotal` 은 **누적** 카운터다.
    //   델타만 로그에 있으면 아래 ALIAS-ZERO 주석이 설명하는 양자화 0 창과 **진짜 디코드
    //   정지**가 콘솔에서 구분되지 않는다(둘 다 `frames=0`). 누적값이 함께 있으면
    //   0 창인데도 누적이 계단식으로 오르는지 보고 즉시 판별된다.
    //   미지원은 0 이 아닌 -1 — `displayCompositedTotal` 과 같은 규약이다.
    let result = {
        droppedDelta: 0, decodedDelta: 0, droppedRatio: 0, displayCompositedTotal: null,
        decodedTotal: -1, droppedTotal: -1
    };
    if (!video.getVideoPlaybackQuality) return result;
    const q = video.getVideoPlaybackQuality();
    // WebKit 확장 카운터는 환경에 따라 노출되지 않는다. 미지원은 0이 아닌 null.
    // 기존 품질 조회를 재사용하며 추가 프레임 콜백/타이머를 만들지 않는다.
    if (Number.isSafeInteger(q.displayCompositedVideoFrames) && q.displayCompositedVideoFrames >= 0) {
        result.displayCompositedTotal = q.displayCompositedVideoFrames;
    }
    const sample = {
        dropped: Number(q.droppedVideoFrames) || 0,
        total: Number(q.totalVideoFrames) || 0,
    };
    // 델타 성립 여부(첫 틱·카운터 리셋)와 무관하게 누적은 항상 보고한다.
    result.decodedTotal = sample.total;
    result.droppedTotal = sample.dropped;
    if (_lastFrameQuality && sample.total >= _lastFrameQuality.total &&
        sample.dropped >= _lastFrameQuality.dropped) {
        result.droppedDelta = sample.dropped - _lastFrameQuality.dropped;
        result.decodedDelta = sample.total - _lastFrameQuality.total;
        if (result.decodedDelta > 0) {
            result.droppedRatio = result.droppedDelta / result.decodedDelta;
        }
    }
    _lastFrameQuality = sample;

    const locked = _singleLiveChoice ? _userManualLevel >= 0 : (_lockTopLevel || _forcedHeight > 0);
    if (_hostGeometryTransitioning || !hls || _suspended || document.hidden || video.paused || locked) {
        _highDropWindows = 0;
        _healthyFrameWindows = 0;
        if (locked && _decoderPressureCap >= 0) {
            _decoderPressureCap = -1;
            applyAdaptiveLevelCap();
        }
        return result;
    }
    // [ALIAS-ZERO 2026-09-08] WebKit `totalVideoFrames` 는 2.0s 폴링보다 **굵은 양자**로
    //   갱신된다(실측 ≈2.25s). 그래서 정상 60fps 재생 중에도 9틱에 한 번쯤 델타가 정확히 0 인
    //   창이 나온다 — 디코드 정지가 아니다.
    //   실측 근거: 재생 중(가림/일시정지 아님) 표본의 8.1%가 델타 0 이고 그중 93%가 **길이 1
    //   고립**이며, 같은 9틱 묶음의 누적은 1080프레임/18.036s = **정확히 60fps**(손실 0)다.
    //
    //   이 창이 아래 `< 20` 가드에 걸려 `_healthyFrameWindows` 를 지워 왔다. 복원 조건은
    //   연속 15창(30초)이라, 9틱마다 리셋되면 **복원이 원리적으로 성립하지 않는다** —
    //   decoder-pressure 캡이 한 번 내려가면 세션 끝까지 화질이 고착된다(실측 유지 12분 17초).
    //
    //   ⚠ 하향(`_highDropWindows`)에는 영향이 없다 — 델타 0 창은 드롭 비율 판정 자체에
    //     들어가지 않으므로 캡을 **내리는** 경로는 종전과 동일하다.
    //   ⚠ 3연속(=6초) 이상이면 실제 정지이므로 종전대로 리셋한다.
    //   ⚠ `< 20` 블록 자체는 지우지 말 것 — `HLSJS171OptimizationTests.swift` 의
    //     `decoderPressureRequiresTrulyConsecutiveVisibleWindows` 가 `decodedDelta = 10` 창으로
    //     "저표본 창은 연속성을 끊는다" 를 못박는다. `=== 0` 만 카브아웃한다.
    if (result.decodedDelta === 0) {
        _zeroDecodeWindows += 1;
        if (_zeroDecodeWindows >= 3) {
            _highDropWindows = 0;
            _healthyFrameWindows = 0;
        }
        return result;
    }
    _zeroDecodeWindows = 0;
    if (result.decodedDelta < 20) {
        _highDropWindows = 0;
        _healthyFrameWindows = 0;
        return result;
    }

    if (result.droppedRatio >= 0.10) {
        _highDropWindows += 1;
        _healthyFrameWindows = 0;
        if (_highDropWindows >= 2) {
            const levels = hls.levels || [];
            const current = hls.currentLevel >= 0 ? hls.currentLevel : hls.nextAutoLevel;
            if (levels.length && current > 0) {
                const nextCap = Math.max(0, current - 1);
                _decoderPressureCap = _decoderPressureCap >= 0
                    ? Math.min(_decoderPressureCap, nextCap) : nextCap;
                applyAdaptiveLevelCap();
                hls.nextLoadLevel = Math.min(hls.nextLoadLevel < 0 ? nextCap : hls.nextLoadLevel, nextCap);
            }
            _highDropWindows = 0;
        }
    } else if (result.droppedRatio <= 0.02) {
        _highDropWindows = 0;
        if (_decoderPressureCap >= 0) {
            _healthyFrameWindows += 1;
            if (_healthyFrameWindows >= 15) {
                const top = (hls.levels || []).length - 1;
                _decoderPressureCap = _decoderPressureCap < top ? _decoderPressureCap + 1 : -1;
                applyAdaptiveLevelCap();
                _healthyFrameWindows = 0;
            }
        }
    } else {
        _highDropWindows = 0;
        _healthyFrameWindows = 0;
    }
    return result;
}

/// [FORCED-CAP 2026-09-04] 적응 캡(대역폭/해상도)을 만족하는 **가장 높은 레벨 인덱스**.
///
/// `applyAdaptiveLevelCap` 과 같은 규칙을 쓰되 결과를 `autoLevelCapping` 에 넣는 대신
/// 돌려준다 — 수동 고정(ABR off) 상태에서는 `autoLevelCapping` 이 무시되기 때문이다
/// (hls.js 의 `nextLoadLevel` 이 `manualLevelIndex` 를 그대로 쓴다).
/// 캡이 하나도 없으면 -1(제한 없음). 어느 레벨도 만족하지 못하면 최저 레벨 —
/// 무제한으로 되돌리는 것보다 대역폭 예산을 지키는 쪽이 안전하다(위 함수와 같은 폴백).
/// ⚠ decoder-pressure 캡은 **일부러 제외**한다. [UsageOpt B6] 가 세운 "수동 고정 >
///   decoder-pressure" 불변식이며, 대역폭 부족과 디코더 부하는 원인이 다르다.
function adaptiveCapCeilingIndex(levels) {
    const hasBitrateCap = _adaptiveLevelCap.maxKbps > 0;
    const capHeight = effectiveCapHeight();
    const hasHeightCap = capHeight > 0;
    if (!hasBitrateCap && !hasHeightCap) return -1;
    if (!levels || !levels.length) return -1;
    for (let i = levels.length - 1; i >= 0; i--) {
        const level = levels[i];
        const fitsBitrate = !hasBitrateCap
            || ((Number(level.bitrate) || 0) / 1000) <= _adaptiveLevelCap.maxKbps;
        const fitsHeight = !hasHeightCap
            || (Number(level.height) || 0) <= capHeight;
        if (fitsBitrate && fitsHeight) return i;
    }
    return 0;
}

/// [고정 상한 2026-12-18] 강제 높이·최고 화질 고정(매니저 정책) 중의 자동 상한 — 고정 목표 레벨 인덱스, 없으면 -1.
///
/// 고정 중에는 `autoLevelCapping` 이 무시되는 줄 알았지만, 오류 복구가 고정을 푸는 순간부터는 이 값이 유일한 울타리다.
/// hls.js ErrorController `getLevelSwitchAction` 은 GAP·조각 실패 때 `loadLevel = -1` 로 고정을 풀고
/// minAutoLevel..maxAutoLevel(상한이 없으면 맨 위) 안에서 대체 레벨을 고른다. 후보는 지금 레벨 바로 아래부터 내려가다
/// 0 다음엔 맨 위로 넘어가므로, 아래 레벨이 벌점 중이거나 목표가 맨 아래면 1080p 를 골랐다. LEVEL_SWITCHED 복원은 그
/// 조각이 재생된 뒤에야 다시 거니, 비메인 패인이 그동안 1080p 를 받고 디코딩했다(Rust `should_bypass_bandwidth_caps` 가
/// 고정 패인의 대역폭·높이 캡을 0 으로 풀어 다른 상한도 없다).
///   · 사용자가 메뉴에서 직접 고른 화질·'자동'(_userLevelHeld)과 단독 보기 선택은 매니저 고정이 아니라 뺀다.
///   · 목표 아래에 고를 레벨이 없으면(맨 아래) 바로 위 하나를 남긴다. 대체 후보가 하나도 없으면 ErrorController 가
///     MoveAllAlternatesMatchingHost 로 끝나고, 스트림 컨트롤러는 라이브 마지막 조각 오류를 재시도 끝에 치명으로 올린다
///     (`onFragmentOrKeyLoadError` 의 noAlternate 갈래). 한 단계 위 대체는 1080p 튐보다 훨씬 작고 곧 되건다.
function levelLockCapIndex(levels) {
    if (!hls || !levels || !levels.length || _singleLiveChoice || _userLevelHeld ||
        !(_forcedHeight > 0 || _lockTopLevel)) return -1;
    const target = lockTargetLevel(levels);
    if (target < 0) return -1;
    const lowest = Math.max(0, Number(hls.minAutoLevel) || 0);
    return target > lowest ? target : Math.min(target + 1, levels.length - 1);
}

function applyAdaptiveLevelCap() {
    if (!hls) return;
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    const levels = hls.levels || [];
    const hasBitrateCap = _adaptiveLevelCap.maxKbps > 0;
    const capHeight = effectiveCapHeight();
    const hasHeightCap = capHeight > 0;
    const hasDecoderCap = _decoderPressureCap >= 0;
    const lockCap = levelLockCapIndex(levels);

    if (!hasBitrateCap && !hasHeightCap && !hasDecoderCap) {
        hls.autoLevelCapping = lockCap;
        return;
    }

    // 아직 매니페스트가 없으면 MANIFEST_PARSED에서 재시도한다. 여기서 -1을 쓰면
    // 잠깐이나마 무제한 ABR로 전환될 수 있어 현재 cap을 보존한다.
    if (!levels.length) return;

    // 어느 제약도 정확히 만족하지 않는 드문 매니페스트는 가장 낮은 레벨로 제한한다.
    // -1(무제한)으로 되돌리는 것보다 대역폭 예산을 지키는 안전한 폴백이다.
    let selectedLevel = 0;
    for (let i = levels.length - 1; i >= 0; i--) {
        const level = levels[i];
        const fitsBitrate = !hasBitrateCap || (level.bitrate / 1000) <= _adaptiveLevelCap.maxKbps;
        const fitsHeight = !hasHeightCap || level.height <= capHeight;
        if (fitsBitrate && fitsHeight) {
            selectedLevel = i;
            break;
        }
    }
    if (hasDecoderCap) selectedLevel = Math.min(selectedLevel, _decoderPressureCap);
    if (lockCap >= 0) selectedLevel = Math.min(selectedLevel, lockCap);
    hls.autoLevelCapping = selectedLevel;
}

function setAdaptiveCaps(maxHeight, maxKbps) {
    const nextHeight = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : 0;
    const nextKbps = Number.isFinite(maxKbps) && maxKbps > 0 ? maxKbps : 0;
    // [ABR 2026-07] 동일값 재적용 생략 — 멀티라이브 코디네이터가 매 틱 setMax* 를 호출하는데
    //   preferSourceQuality 세션에선 매번 requestPreferredSourceLevel 이 nextLoadLevel 을 캡 상단으로
    //   재강제해 ABR 의 버퍼 안전 하향과 싸웠다(얇은 3s webParity 버퍼에서 up-flap 유발).
    //   MANIFEST_PARSED/setPreferSourceQuality 경로는 이 setter 를 안 거치므로 영향 없음.
    if (nextHeight === _adaptiveLevelCap.maxHeight && nextKbps === _adaptiveLevelCap.maxKbps) return;
    // 두 값이 모두 확정된 뒤 한 번만 레벨을 고른다. 한 축씩 적용하면 360→720→1080
    // 중간 요청마다 currentLevel이 전체 버퍼를 비워 디코더/합성 작업이 중복된다.
    _adaptiveLevelCap.maxHeight = nextHeight;
    _adaptiveLevelCap.maxKbps = nextKbps;
    // [좀비 로더 방지] 정지 중에는 정책 값만 기록하고 resumeLoading 시 1회 반영한다.
    //   hls.currentLevel / nextLevel / nextLoadLevel 대입은 stopLoad() 로 멈춘 로더를 다시 켠다.
    if (_suspended) {
        _qualitySyncPendingOnResume = true;
        return;
    }
    applyAdaptiveLevelCap();
    // [FORCED-CAP 2026-09-04] 수동 고정 중이면 고정 목표도 새 캡으로 다시 고른다.
    //   `autoLevelCapping` 은 ABR 이 꺼진 세션에서 무시되므로 위 호출만으로는 아무 일도
    //   일어나지 않는다. 캡 해제(0) 도 같은 경로로 원래 목표를 복원한다.
    applyQualityPolicy(true);
}

function setMaxBitrate(maxKbps) {
    setAdaptiveCaps(_adaptiveLevelCap.maxHeight, maxKbps);
}

function setMaxResolution(maxHeight) {
    setAdaptiveCaps(maxHeight, _adaptiveLevelCap.maxKbps);
}

// [Quality Lock / 2026-07-09] "최고 화질 유지" — 최상위 레벨 고정 (VLC forceHighestQuality /
// AVPlayer variant 직접 전달과 동일 정책의 hls.js 구현). 플래그는 모듈 전역이라 스톨 복구
// STAGE 4 의 내부 full-reload 후에도 MANIFEST_PARSED 에서 자동 재적용된다.
// on=false → ABR 자동 복귀 (autoLevelCapping 은 별도 소유자 유지).
// 원본 우선(구조 허용) 정책. 최고 레벨을 첫 요청으로 선택하되 currentLevel을 고정하지
// 않으므로 hls.js ABR이 버퍼 위기 시 하향할 수 있다. autoLevelCapping이 있으면 그 범위
// 안의 최고 레벨을 선택한다. 멀티라이브는 별도 `_forcedHeight` 목표가 우선하므로 이 경로로
// 패인별 화질을 낮추지 않는다.
function requestPreferredSourceLevel() {
    // 수동 currentLevel 고정이 가장 강한 정책이다. prefer가 nextLoadLevel을 다시 쓰면
    // 멀티라이브 1080p/8M 고정과 다음 fragment 선택이 서로 싸운다.
    if (!hls || _lockTopLevel || _forcedHeight > 0 || _userManualLevel >= 0 || _singleLiveChoice) return;
    if (_suspended) { _qualitySyncPendingOnResume = true; return; }
    const levels = hls.levels || [];
    if (!levels.length) return;
    const cap = hls.autoLevelCapping;
    const target = cap >= 0 ? Math.min(cap, levels.length - 1) : levels.length - 1;
    if (target >= 0) hls.nextLoadLevel = target;
}

function setPreferSourceQuality(on) {
    _preferSourceQuality = !!on;
    if (hls) {
        hls.config.abrEwmaDefaultEstimate = _preferSourceQuality ? 12000000 : 4000000;
        hls.config.abrEwmaDefaultEstimateMax = _preferSourceQuality ? 20000000 : 8000000;
        hls.config.abrBandWidthUpFactor = _preferSourceQuality ? 0.9 : 0.7;
    }
    if (_preferSourceQuality) requestPreferredSourceLevel();
}
