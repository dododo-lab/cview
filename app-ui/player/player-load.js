// 재생 페이지(player.html) — 목표 지연 주입(컨트롤러 소유)·첫 바이트 예산·loadSource(hls.js 세션 구성).
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// [지연 정합 2026-08-11] **목표 지연의 단일 소유자는 Swift 다.**
//   종전에는 목표가 두 곳에 따로 있었다 — Swift `LowLatencyController.Configuration.targetLatency`
//   (PID 가 겨냥) 와 여기 `PROFILES[...].liveSyncDuration`(리싱크/seek 이 겨냥). 프리셋에 따라
//   두 값이 갈라져(standard: Swift 3.0 vs JS 6.0) 가림/복귀 리싱크가 재생 위치를 6.0s 로
//   되돌리면 PID 가 3.0s 를 향해 캐치업 배속을 거는 진동이 생겼다. 또 재버퍼 시 Swift 가
//   목표를 +0.75s(최대 +3.0s) 뒤로 물리는 적응형 백오프도 JS 리싱크가 매번 되돌렸다.
//   이제 Swift 가 **실효 목표**(백오프 포함)를 주입하고, JS 의 모든 목표 소비자가 그것을 쓴다.
//   ⚠ 이건 '목표값 공유' 지 제어 이중화가 아니다. JS 자기보정(maybeCorrectLatency)의
//     on/off 소유권 게이트(`setLatencyOwnedByController`)는 그대로다 — 2026-07 에 이중제어를
//     끝낸 장치이므로 되살리지 말 것.
//   ⚠ 0 = 주입 없음(컨트롤러 미보유 세션: 저지연 off · 비선택 멀티라이브 패인 · 시작 전).
//     그때는 프로파일 `liveSyncDuration` 폴백으로 종전과 동일하게 동작한다.
//   ⚠ loadSource 에서 리셋하지 않는다 — STAGE-4 내부 full-reload 가 loadSource 를 다시 부르는데,
//     거기서 지우면 Swift 가 다음 변화 때까지 재주입하지 않아 목표가 조용히 프로파일 값으로
//     되돌아간다(콜드 setter 유실 유형). 수명은 세션 소유권과 같다 — 풀 반납/소유권 반납 시
//     Swift 가 명시적으로 0 을 넣는다.
let _controllerTarget = 0;
function setControllerTargetLatency(seconds) {
    const v = Number(seconds);
    _controllerTarget = (isFinite(v) && v > 0) ? v : 0;
    // hls.js 1.7의 공식 setter는 내부 stallCount를 지우고 liveSyncPosition 계산에도 같은
    // 목표를 적용한다. 앱 리싱크만 별도 목표를 쓰면 hls.js 내부 max-latency/seek가 다시
    // 프로파일 위치로 되돌리는 이중 제어가 남는다.
    if (hls) {
        const cfg = PROFILES[currentProfile] || PROFILES.lowLatency;
        const target = webHiddenAdjustedTarget(_controllerTarget > 0 ? _controllerTarget : cfg.liveSyncDuration);
        // Identical goals must retain hls.js's stall backoff; the setter resets stallCount.
        if (!Number.isFinite(hls.config.liveSyncDuration) || Math.abs(hls.config.liveSyncDuration - target) > 0.001) {
            hls.targetLatency = target;
        }
        if (_liveLatencyCorrectionEnabled) {
            setLiveMaxLatency(Math.max(cfg.liveMaxLatencyDuration, target + 4.0));
        }
    }
}

// [정밀 점검 2026-09-25] 컨트롤러가 없는 세션의 **구조적 지연 하한** — 실측 세그먼트 길이 + 1.0s.
//   Swift `LowLatencyController.structuralMinimumTarget` 과 같은 규칙이다. 그 하한은 주입
//   (`_controllerTarget`)으로만 JS 에 오는데, 비선택 멀티라이브 패인·저지연 off 세션은 주입값이 0 이라
//   프로파일 목표(3.0s)를 그대로 겨냥했다. 4.17s 세그먼트 채널에서는 3.75s 까지 당기는 보정 seek 이
//   다음 세그먼트 도착 전에 전방 버퍼를 0 으로 만들어 10~20초마다 짧은 정지가 반복됐다(짧은 정지는
//   `_lastPlaybackInstabilityAt` 을 세우지 않아 grace 도 없었다). 표본 3개 전에는 하한을 두지 않는다
//   — 소스 교체 직후 옛 채널 값이 남지 않도록 `_fragDurations` 는 loadSource 에서 비워진다.
const STRUCTURAL_TARGET_MARGIN_S = 1.0;
function structuralLatencyFloor() {
    if (v2LlActive() || webLlActive()) { const p = v2PartDuration(); return p > 0.05 ? p + STRUCTURAL_TARGET_MARGIN_S : 0; }
    if (_fragDurations.length < 3) return 0;
    const d = fragDurationMedian();
    return (d > 0.1 && d < 30) ? d + STRUCTURAL_TARGET_MARGIN_S : 0;
}

function configuredLiveTargetLatency() {
    // 주입된 컨트롤러 실효 목표가 최우선(Swift 쪽에서 이미 구조적 하한을 포함한다).
    if (_controllerTarget > 0) return _controllerTarget;
    const cfg = PROFILES[currentProfile] || PROFILES.lowLatency;
    const configured = cfg.liveSyncDuration;
    const fallback = hls && hls.targetLatency;
    const base = (configured > 0) ? configured : ((fallback > 0) ? fallback : 0);
    if (!(base > 0)) return 0;
    return Math.max(base, structuralLatencyFloor());
}

// 자동 보정용 목표.
// [지연 정합 2026-08-11] **주입 세션은 아래 grace 를 타지 않는다**(첫 줄 조기 반환).
//   아래 설명은 이제 컨트롤러가 없는 세션(저지연 off · 비선택 멀티라이브 패인)에만 해당한다:
// 최근 실제 스톨 뒤 20초 동안만 hls.js의 보수적 targetLatency를 최대
// +3초까지 존중하고, 이후에는 설정된 프로파일 목표로 복귀한다. seek 자체는 아래 버퍼 reserve
// 가드와 0.75초 step/cooldown을 계속 사용하므로 기준 복귀가 새 stall을 만들지 않는다.
function correctionTargetLatency() {
    if (v2OwnsLatency()) return v2HlsEquivalentTarget();
    // [지연 정합 2026-08-11] 컨트롤러 목표가 주입된 세션은 **그 값이 곧 답**이다.
    //   아래 grace 는 hls.js 가 스톨마다 자기 targetLatency 를 +1s 씩 부풀리는 것을 20초간
    //   존중하는 장치인데, 주입 세션에서는 같은 역할을 Swift 의 적응형 백오프
    //   (재버퍼 +0.75s, 최대 +3.0s, 45s 무사고마다 한 단계 감쇠)가 **이미** 하고 있고 그
    //   값이 주입값에 포함돼 있다. 둘을 겹쳐 쓰면 목표를 흔드는 주체가 다시 둘이 된다.
    //   ⚠ 되돌릴 조건: Swift 백오프를 끄거나 제거한다면 이 조기 반환도 함께 지울 것 —
    //     그때는 스톨 직후 목표를 물려 줄 주체가 아무도 없어진다.
    const injected = _controllerTarget;
    if (injected > 0) return injected;
    const nominal = configuredLiveTargetLatency();
    const adaptive = hls && hls.targetLatency;
    if (!(nominal > 0)) return (adaptive > 0) ? adaptive : 0;
    if (_lastPlaybackInstabilityAt > 0 &&
        Date.now() - _lastPlaybackInstabilityAt < STALL_TARGET_GRACE_MS && adaptive > nominal) {
        return Math.min(adaptive, nominal + MAX_STALL_TARGET_BACKOFF_S);
    }
    return nominal;
}

function markPlaybackInstability() {
    releaseFallbackCatchup('playbackInstability');
    webNoteUnhealthy('playbackInstability');
    _lastPlaybackInstabilityAt = Date.now();
    // 이전 playing 구간의 5초 clean timer가 방금 소비한 복구 예산을 지우지 못하게 한다.
    if (_stallResetTimer) { clearTimeout(_stallResetTimer); _stallResetTimer = null; }
}

// [Rebuffer fix 2026-07-26] fragment first-byte 예산 (ms) — 프로파일 목표 지연에서 파생.
//   라이브에서는 엣지 너머 데이터를 미리 받을 수 없으므로 **전방 버퍼의 상한이 곧 목표 지연**
//   이다(webParity 3.0s → 실제 전방 버퍼는 세그먼트 주기로 1~3s 진동, 평균 ≈2s). 따라서
//   first-byte 를 목표보다 오래 기다리는 예산은 재버퍼를 막지 못하고 길이만 늘린다 — 버퍼가
//   마르기 전에 포기하고 새 연결로 재시도(timeoutRetry 즉시·6회)하는 편이 항상 빠르다.
//   하한 2s: chzzk 엣지 실측 TTFB 는 보통 0.5s 미만이라 4배 여유. 상한 4s: 종전 값 유지 —
//   목표가 큰 프로파일(mirror 6s 등)은 버퍼가 지연을 흡수하므로 성급한 중단이 오히려 손해다.
const FIRST_BYTE_BUDGET_MIN_MS = 2000;
const FIRST_BYTE_BUDGET_MAX_MS = 4000;

// [PLAYLIST-TTFB 2026-09-08] 플레이리스트(미디어/마스터) 전용 first-byte 예산.
//
// 위 `firstByteBudgetMs` 는 **fragment 전용**이다 — 그 근거(전방 버퍼가 마르기 전에 포기)는
// 세그먼트에만 성립한다. 플레이리스트 갱신이 늦어도 이미 버퍼된 fragment 재생은 계속되므로,
// 같은 예산을 물리면 정상 CDN 왕복을 타임아웃으로 오판할 뿐이다(실측 `levelLoadTimeOut` 245건).
// 값은 hls.js 1.7.1 `playlistLoadPolicy` 기본값과 동일하게 둔다 — 임의 튜닝이 아니라
// "상속을 끊고 상류 기본값으로 되돌린다" 는 것이 이 상수의 전부다.
const PLAYLIST_FIRST_BYTE_BUDGET_MS = 10000;
function firstByteBudgetMs(targetSeconds) {
    const target = (targetSeconds > 0) ? targetSeconds : 6.0;
    return Math.round(Math.min(
        FIRST_BYTE_BUDGET_MAX_MS,
        Math.max(FIRST_BYTE_BUDGET_MIN_MS, target * 1000 * 0.65)
    ));
}

// ─── 소스 로드 ─────────────────────────────────────────
// 현재 재생 중인 source URL — STAGE 4 (full reload) 에서 사용.
let _currentSourceURL = null;
let _currentSourceProfile = null;
// 화질 정책은 소스 생성 전에 필요하며, 내부 stall full-reload에서도 그대로 유지한다.
let _lockTopLevel = false;
let _preferSourceQuality = false;
// 수동 화질은 Hls 인스턴스보다 수명이 길다. 매니페스트가 오기 전 setter 호출, STAGE-4
// 내부 reload, WebContent 재생성에서도 MANIFEST_PARSED가 동일 의도를 다시 적용한다.
let _forcedHeight = 0;
// 같은 높이에 여러 bitrate variant가 있을 때 고를 목표(kbps). 0은 기존 최고 bitrate 규칙.
// `_forcedHeight`와 한 setter에서 함께 갱신해 1080p/8M 의도가 중간 상태로 갈라지지 않는다.
let _forcedTargetBitrateKbps = 0;
// [Stability 2026-07] waiting 타이머를 모듈 글로벌로 승격 — stall 리스너를 지속 <video> 에
//   1회만 등록(하단 init)하기 위함. loadSource 마다 리스너를 달던 누수를 제거.
let _waitingTimer = null;

function loadSource(url, profile, preserveRecoveryBudget, preferSourceQuality, lockTopLevel) {
    // 외부/레거시 2~5인자 호출은 기존 autoplay=true 계약을 유지한다. 내부 STAGE-4만
    // preserveRecoveryBudget=true로 들어오므로 현재 pause/play 의도를 그대로 승계한다.
    const shouldPlayAfterLoad = arguments.length >= 6
        ? arguments[5] !== false
        : (preserveRecoveryBudget ? _wantsPlaying : true);
    // 새 방송(바깥에서 부른 loadSource)은 자동부터 — 내부 다시 불러오기(STAGE-4)는 손으로 고른 화질을 잇는다.
    if (!preserveRecoveryBudget) clearUserManualLevel();
    const watchSerialBefore = _watchSessionSerial;
    destroyHls();
    // [30차] 내부 다시 불러오기는 같은 시청 세션이다(시청 번호를 되돌린다 — 'emptied' 리스너 주석).
    if (preserveRecoveryBudget) _watchSessionSerial = watchSerialBefore;
    // [29차] 첫 재생 시간·재버퍼 집계는 바깥에서 부른 로드(새 방송·재연결·채널 바꿈)마다 새로 잰다. 내부 다시 불러오기
    //   (STAGE-4)는 같은 시작의 연속이라 시계를 잇는다.
    if (!preserveRecoveryBudget) resetPlaybackTimings(shouldPlayAfterLoad);
    _requestSequence = 0;
    _requestDiagnostics = Object.create(null);
    _networkTransfers = [];
    _attachedMediaSourceKind = 'unknown';
    // Swift가 재생 시작 시 정책을 함께 넘겨 페이지 준비 시점과 무관하게 첫 fragment부터
    // 올바른 화질을 고르게 한다. 내부 stall full-reload(인자 생략)는 기존 정책을 보존한다.
    if (typeof preferSourceQuality === 'boolean') {
        _preferSourceQuality = preferSourceQuality;
    }
    if (typeof lockTopLevel === 'boolean') {
        _lockTopLevel = lockTopLevel;
    }
    currentProfile = profile || 'lowLatency';
    _timeshiftMode = (currentProfile === 'timeshift');
    // [matchWeb v2] 이 로드가 v2 인가. 폴백 래치: 내부 재로드(STAGE-4·폴백 재로드)는 이전 폴백을 잇는다.
    const v2Prev = _v2;
    v2Teardown('reload');
    if (preserveRecoveryBudget && v2Prev.state === 'fallback') {
        _v2 = v2FreshSession(false);
        _v2.state = 'fallback'; _v2.fallbackReason = v2Prev.fallbackReason; _v2.sessionId = v2Prev.sessionId;
    } else {
        _v2 = v2FreshSession(!!_v2Config && currentProfile === 'webParity');
    }
    _currentSourceURL = url;
    _currentSourceProfile = currentProfile;
    _stallStage = 0;
    _stallAttempts = 0;
    _lastStallRecoveryTime = 0;
    _stallRecoveryHistory = [];
    _firstPlayDone = false;
    _firstPlayRejectReports = 0;
    // 소스 교체 = 세션 교체. 전역 표면 무장이 다음 채널로 새지 않게 여기서 회수한다.
    cancelSurfaceShown();
    // [잔여수정 2026-08-12 STALL-6] 새 hls 인스턴스는 아직 프레임을 뽑은 적이 없다.
    //   (STAGE-4 내부 리로드도 마찬가지이므로 예산 보존 갈래와 무관하게 항상 되돌린다.)
    _hasEverPlayed = false;
    // [검증 2026-08-13 NEW-2] 콜드 시계는 **이어서** 잰다 — 이미 콜드였다면(≠0) 그 시작점을
    //   유지하고, 프레임을 뽑은 적 있는 세션(0)이 여기로 들어오면 지금부터 콜드다.
    //   외부 loadSource(채널 스왑/재연결)는 아래 `!preserveRecoveryBudget` 갈래에서 새로 센다.
    if (_coldSessionSince === 0) _coldSessionSince = Date.now();
    if (!preserveRecoveryBudget) {
        // 새 소스 = 새 곤경이다. 이전 채널이 못 뽑은 시간을 물려주지 않는다.
        //   ⚠ 실측상 이 한 줄만 지워도 회귀 테스트는 초록이다 — 같은 갈래의 `_stage4History`
        //     리셋(STALL-3)이 포기 조건의 다른 조항을 이미 무너뜨리기 때문이다(중복 방어).
        //     그래도 남기는 이유: 포기 조건에서 `_stage4History` 조항이 빠지거나 STALL-3 의
        //     리셋 위치가 바뀌는 순간 이 줄만이 문턱이 된다. "이게 실제 방어선" 이라고
        //     적으면 거짓이므로, 중복이라는 사실을 그대로 적어 둔다.
        _coldSessionSince = Date.now();
        _fatalRecoveryHistory = [];
        _v2SeekTimes = [];  // [matchWeb v2] 분당 시크 한도는 스트림별 — 채널 스왑·풀 재사용이 이전 채널 몫을 물려받지 않게
        _consecutiveFatalRecoveries = 0;
        _lastPlaybackInstabilityAt = 0;
        // [잔여수정 2026-08-12 STALL-3] **STAGE-4 스트라이크도 외부 소스 교체에서는 버린다.**
        //   시간 창만으로 이력을 지우면 첫 프레임을
        //   못 뽑고 끝난 세션의 스트라이크가 채널 스왑/재연결 뒤에도 그대로 남았다. 그러면 새
        //   세션의 **첫** STAGE-4 가 4번째로 계산돼 리로드를 한 번도 못 해보고
        //   `STALL_RECOVERY_EXHAUSTED` → destroyHls → Swift 재연결 → 다시 즉시 소진, 이라는
        //   짧은 루프(윈도우 60s 만료로 자연 해소)가 된다. 그만큼 검은 화면이 길어진다.
        //   ⚠ 예산 보존 갈래에 넣지 말 것 — STAGE-4 자신의 내부 리로드가
        //     `loadSource(url, profile, true)` 라, 여기 넣으면 만료 URL 무한 리로드 차단
        //     (60s 안에 3회 초과 시 fatalError)이 통째로 무력화된다.
        _stage4History = [];
        // [세그먼트 길이 2026-09-19] **실측 프래그먼트 링도 소스 수명을 따른다.**
        //   `_fragDurations` 의 중앙값은 `fragDurationSeconds` 로 Swift 에 실려
        //   `LowLatencyController.structuralMinimumTarget`(= 길이 + 1.0s)의 입력이 된다.
        //   지우지 않으면 4.16s 세그먼트 채널에서 2.0s 채널로 스왑한 뒤에도 32칸이 옛
        //   채널 샘플이라 지연 하한이 5.16s 로 굳고, 새 채널이 설정(3.0s)보다 ~2.2s 뒤에서
        //   재생된다 — 새 프래그먼트 17개(~35s)가 중앙값을 밀어낼 때까지 안 풀린다.
        //   TTFB/총시간 링도 같은 수명의 진단값이라 함께 비운다.
        //   ⚠ 예산 보존 갈래(STAGE-4 내부 리로드)에 넣지 말 것 — 같은 플레이리스트를
        //     이어서 재는 중이라 그때 비우면 매 복구마다 하한이 사라진다.
        //   ⚠ 같은 채널의 재연결·화질 전환도 이 갈래로 들어와 한두 tick 동안 하한이 0 이
        //     된다. 그 구간은 어차피 `destroyHls()` 직후라 재생 자체가 재수립 중이고,
        //     첫 프래그먼트가 버퍼되면 곧바로 복구된다 — 옛 채널 값을 물고 있는 쪽이 나쁘다.
        _fragDurations = [];
        _partDurations = []; _v2LastFragSn = -1;
        _fragTTFB = [];
        _fragTotal = [];
        _partTTFB = []; _partTotal = [];
        // [끊김 원인 계측 2026-09-19] 플레이리스트 진행 카운터도 소스 수명이다.
        //   `_plLastEndSN` 은 **고수위**라, 방송이 오래된 채널(endSN 수만)에서 막 시작한
        //   채널(endSN 수백)로 옮기면 새 채널의 모든 LEVEL_UPDATED 가
        //   `endSN > _plLastEndSN` 에 걸려 떨어진다 → `_plLastAdvanceAt` 이 영영 갱신되지
        //   않아 `pl_age_ms` 가 무한히 자라고 `pl_stale` 이 1.0 로 향한다. 플레이리스트가
        //   정상 전진하는데도 "원본/CDN 이 세그먼트를 안 낸다" 는 **바로 그 신호**가 되어,
        //   이 계측이 가르려던 두 원인(원본측 vs 클라이언트측)을 거꾸로 짚게 만든다.
        _plLastEndSN = -1;
        _plLastAdvanceAt = 0;
        _plLastUpdateAt = 0;
        _plUpdateIntervals = [];
        _plTargetDuration = 0;
        _plStaleUpdates = 0;
        _plTotalUpdates = 0;
        _plLevel = -1;
        _plLastPartSn = -1; _plLastPartIndex = -1; _plLastEdge = -1; _plLastCC = -1;
        _plMediaAdvanceAt = 0; _plSegmentStaleUpdates = 0;
        resetDecoderPressure(true);
        video.playbackRate = 1.0;
        _requestedPlaybackRate = 1.0;
        // [59차] 웹식 따라잡기의 '끊긴 뒤 30초 쉼'도 앞 방송 몫이다 — 예전엔 앞 채널이 끊긴 직후 채널을 바꾸면 새 채널이
        //   남은 시간 동안 1.03배 따라잡기를 하지 못했다. 내부 다시 불러오기(STAGE-4)는 같은 끊김의 연속이라 그대로 둔다.
        _webSkipUntil = 0;
    }
    if (_stallResetTimer) { clearTimeout(_stallResetTimer); _stallResetTimer = null; }
    _recoveryInFlight = false;
    _isSeeking = false;
    _programmaticSeekGeneration = 0;
    _resyncInFlight = false;     // [BG Latency] 풀 재사용 세션의 하드 리싱크 상태 초기화
    _lastResync = 0;
    // [Stability 2026-07] pooled 재사용: 새 hls 인스턴스는 결코 suspended 가 아니므로 stale
    //   carry-over 를 해제한다. 안 하면 재사용된 엔진(특히 .hidden 백그라운드 pane)의
    //   stall/네트워크 자가복구가 영구 비활성화된다.
    _suspended = false;
    _qualitySyncPendingOnResume = false;
    // Swift transport intent를 source load와 함께 원자적으로 넘긴다. play()의 MainActor hop
    // 전에 pause가 들어온 경우에도 새 소스는 준비하되 첫 fragment가 사용자의 pause를
    // 뒤집어 자동 재생하지 않는다. 인자를 생략하는 내부 STAGE-4 reload는 기존 의도를 보존.
    _wantsPlaying = shouldPlayAfterLoad;
    _wantsPlayingBeforeSuspend = shouldPlayAfterLoad;
    _deferredFatalRecoveryAction = null;
    const cfg = PROFILES[currentProfile] || PROFILES.lowLatency;
    const effectiveLiveTarget = configuredLiveTargetLatency() || cfg.liveSyncDuration;
    const v2Load = _v2.llRequested;
    const v2HlsTarget = v2Load ? v2HlsTargetS() : 0;
    // [웹 지연 맞춤 2026-11-12] 웹과 같은 LL-HLS 세션인가(v2 는 제 경로를 그대로 쓴다).
    _webLl = webLlFreshSession(!v2Load && webLlEligible());
    const llLoad = v2Load || _webLl.requested;

    if (!Hls.isSupported()) {
        // MSE 미지원 시 네이티브 HLS 폴백
        video.src = url;
        if (_wantsPlaying) video.play().catch(() => {});
        postToSwift('error', {
            fatal: true, recoverable: false,
            type: 'NOT_SUPPORTED', details: 'MSE not supported'
        });
        return;
    }

    // [v5 / 2026-05-10] chzzk 적합 정밀 튜닝.
    const sourceEpoch = _loaderEpoch;
    const MetricsLoader = createMetricsLoader(Hls.DefaultConfig && Hls.DefaultConfig.loader);
    hls = new Hls({
        ...(MetricsLoader ? { loader: MetricsLoader } : {}),
        // ─── LL-HLS 비활성 (chzzk 미지원) ─────────────────
        // [데드코드 정리 2026-08-11] 프로파일 필드 → 전역 상수. 4개 프로파일 전부
        //   같은 값이라 프로파일별로 둘 이유가 없었고, `cfg.lowLatencyMode` 주석이
        //   이미 "모든 프로파일 false" 라고 적고 있었다.
        // [matchWeb v2] v2 와 [웹 지연 맞춤 2026-11-12] 웹식(webParity) 세션은 LL. 치지직 LLHLS 에는 EXT-X-PART·SERVER-CONTROL 이 있다(2026-09-27 실측).
        //   웹 플레이어도 같은 재생목록을 lowLatencyMode 로 받는다 — 파트(≈1s)가 도착하는 대로 버퍼가 차서 세그먼트(2~4.17s)를
        //   통째로 기다리지 않는다.
        //   가려진 창에서 싣는 웹식 세션도 정밀 타이머(bg-timers.js)를 쓸 수 있으면 LL 로 싣는다. 쓸 수 없을 때만
        //   LL 을 끈 채 시작한다 — webStabilityMode 주석.
        lowLatencyMode: v2Load || (_webLl.requested && !webStabilityMode()),
        // 1.7부터 MMS 선택지가 생겼다. 기존 MSE 재생 경로를 명시해 업그레이드 자체가
        // 버퍼/seek 백엔드 변경까지 동반하지 않게 한다.
        preferManagedMediaSource: false,
        // ─── [hls.js 포크 2026-10-04] CView 패치 옵션 (third_party/hlsjs/patches/CHANGES.md) ───
        //   업스트림 번들에서는 아래 키들이 아무 일도 하지 않는다 — 포크 번들에서만 동작한다.
        //   · 0001 liveSyncReference 'segment': 지연 목표·liveSyncPosition 상한·멈춤 증가 상한을 TARGETDURATION(10s)
        //     대신 실제 세그먼트(2s) 단위로 계산한다. 시작 위치가 끝 − 10s 에 묶이던 원인 수정.
        //   · 0002 liveReloadReference 'segment': 재생목록이 안 바뀐 뒤 재요청 대기 5s → 약 1s.
        //   · 0003 blockingReloadOutsideLowLatency false: LL 이 아닌 세션(v1)은 _HLS_msn/_part 를 보내지 않는다 —
        //     보조 채널 블로킹 재생목록 400 의 근원. v2(LL) 는 그대로 블로킹을 쓴다.
        //   · 0003 blockingReloadFallback true: 지시자 요청의 400 은 hls.js 가 지시자 없이 즉시 다시 묻는다
        //     (2단계에서 앱 로더의 plainPlaylistOnce 를 대체). 3회 거절되면 그 인스턴스는 블로킹을 끈다.
        //   · 0004 liveSyncStallDecayMs 20000: 멈춤으로 +1s 씩 늘어난 목표를 20s 마다 하나씩 되돌린다
        //     (correctionTargetLatency 의 20s 존중 창과 같은 값). 같은 목표 재대입도 멈춤 이력을 지우지 않는다.
        liveSyncReference: 'segment',
        liveReloadReference: 'segment',
        blockingReloadOutsideLowLatency: false,
        blockingReloadFallback: true,
        liveSyncStallDecayMs: 20000,
        //   · 0005 loadUnbufferedTailParts true: LL 파트 로드가 세그먼트 경계에서 멈추지 않게 한다. 꼬리 파트가 짧거나(4.17s
        //     세그먼트 채널의 0.03~0.17s 마지막 파트) 버퍼 끝이 받은 끝보다 몇 ms 모자라면, hls.js 는 그 세그먼트를 "다 받음"으로
        //     보면서 반복 로드로 판정해 다음 조각을 받지 않았다 — 그 파트가 재생목록에서 빠질 때까지 ≈12s 끊김(2026-11-13 실측,
        //     792acf: 4분에 1회 12.6s, 7초 만에 9.7s). 남은 꼬리 파트를 받고, 다 받았으면 받은 끝에서 다음 조각을 고른다.
        //     LL 이 아닌 세션(파트를 받지 않음)에는 영향이 없다.
        loadUnbufferedTailParts: true,
        //   · 0007 protectInFlightFragment true: 뒤 버퍼 정리(BUFFER_FLUSHED)가 받거나 해석 중인 조각의 추적 항목을 지우지 않게
        //     한다. 정리가 파트의 transmux 완료와 flush 사이에 끝나면 elementaryStreams 까지 비워져 정상 파트가 "Found no media"
        //     → 세그먼트 전체 GAP(≈1초 건너뜀)이 되고, GAP 처리가 수동 화질 고정을 풀어 비메인 패인이 10초쯤 1080p 로 튀었다
        //     (0.4.30 실시간 로그 2026-12-18 10:59·11:08, 파트 내용은 styp,moof,mdat,emsg 로 정상).
        protectInFlightFragment: true,
        // [고정 상한 2026-12-18] 오류 벌점 만료(업스트림 기본 0 = 영구). 조각·재생목록이 한 번 실패한 레벨은 loadError 가 남아
        //   ABR 상향과 오류 대체 후보에서 빠지는데, 그 벌점은 그 레벨이 다시 버퍼에 붙어야만 지워진다 — 뽑히지 않으니 지워질
        //   일도 없어 세션 끝까지 남았다. 고정 패인은 아래 레벨이 모두 벌점이면 대체 후보가 0 번 밑에서 맨 위(1080p)로 넘어갔다.
        //   45초가 지나면 다시 후보가 된다(죽은 레벨 재시도 간격 — 고정 복귀 시계 retryReleasedLevelLock 의 30초~5분과 별개).
        errorPenaltyExpireMs: 45000,
        // [레벨 전환 유지 2026-12-18] 포크 0008 — 앞 버퍼가 저지연 길이(4초, CAP_SWITCH_KEEP_MAX_AHEAD_S) 이하이면 다른 레벨
        //   재생목록이 도착해도 받던 조각을 끊지 않는다. 업스트림은 늘 끊어, 화질 상한을 loadLevel(버퍼 유지)로 바꿔도 라이브
        //   끝 근처에서는 받던 1080p 조각이 360p 재생목록 도착 순간 취소되고(details "aborted") 같은 구간을 360p 로 다시 기다리는
        //   동안 앞 버퍼 2.8초가 바닥나 약 2초 멈췄다(0.4.33 05:26:50 창 가림 60초 상한). 되감기처럼 앞 버퍼가 길면 예전대로 끊는다.
        levelSwitchKeepFragMaxBuffer: CAP_SWITCH_KEEP_MAX_AHEAD_S,
        // [v6] duration(초) 기반 라이브 싱크 — TARGETDURATION(10s) 인플레이션 면역.
        //   count 계열 키와 혼용하면 hls.js 가 throw 하므로 duration 만 전달한다.
        liveSyncDuration: v2Load ? v2HlsTarget : effectiveLiveTarget,
        // 타임머신에서는 max-latency 자동 점프를 꺼 사용자가 고른 DVR 위치를 보존한다.
        liveMaxLatencyDuration: _liveLatencyCorrectionEnabled
            ? (v2Load
                ? Math.max(_v2Config ? _v2Config.liveMaxLatencySec : V2_LIVE_MAX_LATENCY_S, v2HlsTarget + 4.0)
                : Math.max(cfg.liveMaxLatencyDuration, effectiveLiveTarget + 4.0))
            : Number.POSITIVE_INFINITY,
        backBufferLength: cfg.liveBackBufferLength,

        // ─── 버퍼 관리 ─────────────────────────────────────
        maxBufferLength: cfg.maxBufferLength,
        maxMaxBufferLength: cfg.maxMaxBufferLength,
        maxBufferSize: cfg.maxBufferSize,
        maxBufferHole: 0.5,                         // chzzk 의 작은 IDR 갭에 적합 (전 프로파일 공통)
        // 작은 갭 자동 nudge — hls.js 내장.
        nudgeOffset: 0.2,
        nudgeMaxRetry: 3,
        // 큰 buffer 영역(currentTime ~ end) 에서 watchdog 주기 (s).
        // [2026-07] 3→2 (hls.js 기본값): 버퍼는 앞에 있는데 playhead 가 정지한 디코드 stall
        //   (연속 버퍼라 hls.js 의 _trySkipBufferHole 이 0 반환 → 유일 복구는 _tryNudgeBuffer)
        //   에서 nudge 를 1s 빨리 발화해 프리즈를 단축한다. 2 미만 금지 — 자가회복 중인
        //   playhead 를 오검출해 불필요한 nudge(가시적 skip)를 유발한다.
        //   ⚠ [2026-12-18] 1.7.x _tryFixBufferStall 은 버퍼 구간이 둘 이상이거나 다음 구간(nextStart)이 있을 때만 넛지한다 —
        //     한 구간 안에서 시계만 멈춘 정지는 보고(bufferStalledError)만 한다. 그 경우는 앱이 맡는다(noteBufferStalledError).
        highBufferWatchdogPeriod: 2,

        // ─── 디코딩 / fetch 동작 ─────────────────────────
        // [v5] stretchShortVideoTrack: false — chzzk 는 정확한 PDT 사용,
        //     stretch 가 오히려 AV desync 유발하던 문제 회피.
        stretchShortVideoTrack: false,
        // [v5] progressive: false — partial fragment 디코드 시도가 chzzk 의
        //     fMP4 packed 세그먼트에서 incomplete decode 로 stall 유발.
        progressive: false,
        // Worker thread 디코딩 — 메인 스레드 부담 분산.
        enableWorker: true,
        // hls.js FPSController의 별도 5초 타이머/autoLevelCapping 소유권은 쓰지 않는다.
        // 아래 collectMetrics의 기존 2초 tick에서 같은 프레임 카운터를 읽어 외부 캡과 합성한다.
        capLevelOnFPSDrop: false,
        // 시작 quality 자동 (ABR).
        startLevel: -1,
        // [v5] capLevelToPlayerSize: false — WKWebView 사이즈 0 / 작은 사이즈에서
        //     불필요하게 낮은 quality 선택되던 문제 회피.
        capLevelToPlayerSize: false,

        // ─── ABR ─────────────────────────────────────────
        // [v5] testBandwidth: false — 시작 시 bandwidth test 로 인한 초기 지연 제거.
        //     abrEwmaDefaultEstimate 로 시작 추정값 직접 제공.
        testBandwidth: false,
        // 원본 우선 정책은 첫 fragment를 1080p로 시작할 수 있는 추정치를 제공한다.
        // 이후에는 계속 자동 ABR이므로 네트워크/버퍼 위기 시 즉시 하향할 수 있다.
        // 자동 균형 정책은 기존의 보수적인 4Mbps 시작값을 유지한다.
        abrEwmaDefaultEstimate: _preferSourceQuality ? 12000000 : 4000000,
        abrEwmaDefaultEstimateMax: _preferSourceQuality ? 20000000 : 8000000,
        abrBandWidthFactor: 0.95,
        abrBandWidthUpFactor: _preferSourceQuality ? 0.9 : 0.7,
        // [HEVC 2026-11-22] 포크 0006 — 오디오가 같으면 영상 코덱 계열(HEVC ↔ H.264)을 넘어 오르내린다. HEVC 를 뺀(못 쓰는)
        //   세션은 사다리가 H.264 하나라 아무 차이가 없다. 자세한 정책은 `applyHevcPolicyToLevels` 위 주석.
        abrSwitchVideoCodec: true,

        // ─── 네트워크 ─────────────────────────────────────
        // hls.js 1.7 정식 load-policy API. deprecated manifest/level 키의 기존 의미를
        // 보존하면서 경고와 내부 호환 변환을 없앤다.
        manifestLoadPolicy: {
            default: {
                maxTimeToFirstByteMs: 15000,
                maxLoadTimeMs: 15000,
                timeoutRetry: { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
                errorRetry: { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
            },
        },
        // [PLAYLIST-TTFB 2026-09-08] **플레이리스트는 fragment 의 first-byte 예산을
        //   상속하지 않는다.** 종전에는 `firstByteBudgetMs(effectiveLiveTarget)` 를 그대로
        //   재사용했는데, webParity(목표 3.0s)에서 그 값은
        //   `min(4000, max(2000, 3000*0.65)) = 2000`ms 다. 로그가 정확히 그 값을 보여준다 —
        //   `chunklist.m3u8` 요청 후 **정확히 2.000초** 뒤 `levelLoadTimeOut`, 전체 245건.
        //
        //   `firstByteBudgetMs` 의 근거(아래 [Rebuffer fix 2026-07-26])는 "전방 버퍼가 마르기
        //   전에 포기하고 **즉시**(retryDelayMs 0·6회) 새 연결로 재시도한다" 인데, 플레이리스트
        //   재시도는 250ms·지수 백오프·4회라 그 전제가 성립하지 않는다. 게다가 플레이리스트가
        //   늦어도 **이미 버퍼된 fragment 재생은 계속된다** — 버퍼 고갈 논증이 전이되지 않는다.
        //   로드정책 API 마이그레이션 **이전**의 폐기 키(레벨 로딩 타임아웃)는 실효값이
        //   12,000ms 였고, 마이그레이션이 이를 문서 없이 2,000ms 로 줄인 것이다.
        //   ⚠ 그 폐기 키 이름을 주석에 그대로 쓰지 말 것 —
        //     `HLSJS171OptimizationTests` 가 HTML 전문에서 그 토큰의 부재를 단언한다.
        //
        //   ⚠ 아래 `fragLoadPolicy` 의 `maxTimeToFirstByteMs` 는 **절대 같이 늘리지 말 것.**
        //     그쪽 4,000ms 고정이 바로 [Rebuffer fix 2026-07-26] 이 고친 회귀다.
        //   ⚠ `maxLoadTimeMs: 12000` 과 `timeoutRetry.maxNumRetry: 4` 는 유지 — 죽은
        //     플레이리스트 감지 상한은 이 둘이 잡는다.
        //   [matchWeb v2 2026-09-27] 단, v2 LL 세션만 first-byte 예산을 V2_LL_PLAYLIST_TTFB_MS(3 s)로 조인다.
        //     "버퍼된 fragment 재생은 계속된다" 는 위 전제는 LL 블로킹 재로드에는 성립하지 않는다 — 파트
        //     도착이 재생목록 갱신에 묶여 있어, 늦은 블로킹 응답(실측 8 s 타임아웃까지 대기)이 곧 재버퍼다.
        //     이 세션의 비블로킹 레벨 재생목록 로드(초기·재시도·레벨 전환)도 3 s 를 받는다(총 12 s 는 그대로).
        //     v1·폴백 재로드는 종전 값 그대로다.
        playlistLoadPolicy: {
            default: {
                maxTimeToFirstByteMs: llLoad ? V2_LL_PLAYLIST_TTFB_MS : PLAYLIST_FIRST_BYTE_BUDGET_MS,
                maxLoadTimeMs: 12000,
                timeoutRetry: { maxNumRetry: 4, retryDelayMs: 250, maxRetryDelayMs: 2000 },
                errorRetry: { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
            },
        },
        // [2026-07] fragLoadingTimeOut(deprecated) 은 hls.js 내부에서 maxLoadTimeMs 와
        //   maxTimeToFirstByteMs 에 '같은 값' 을 써버린다. 15000 이면 first-byte 대기까지
        //   15s 가 되어, CDN 엣지가 첫 바이트를 늦게 주는 세그먼트 하나에 ~15s 프리즈(얇은
        //   3s 라이브 버퍼) 후에야 재시도했다. first-byte(4s)와 총 다운로드(20s)를 분리한다.
        //   errorRetry 는 종전 실효값(6회/500ms, maxRetryDelayMs 기본 8000)과 동일 — DVR-403
        //   등 HTTP 오류 재시도 경로 불변. timeoutRetry 는 first-byte 재시도를 즉시(0ms).
        // [Rebuffer fix 2026-07-26] first-byte 예산을 **프로파일 목표에서 파생**시킨다
        //   (firstByteBudgetMs, 아래). 고정 4000 은 webParity 에서 전방 버퍼(평균 ≈2s,
        //   1~3s 진동)보다 길어, first-byte 가 늦는 세그먼트 하나가 재시도 전에 이미 버퍼를
        //   비워 버렸다 — 즉 4s 예산은 '재버퍼를 막는' 게 아니라 '재버퍼를 4s 이상으로
        //   늘리는' 값이었다. 반대로 목표가 큰 프로파일(mirror 6s)은 버퍼가 흡수하므로 성급한 중단이
        //   손해다. 목표의 65% 를 [2s, 4s] 로 클램프해 두 요구를 함께 만족시킨다.
        fragLoadPolicy: {
            default: {
                maxTimeToFirstByteMs: firstByteBudgetMs(effectiveLiveTarget),
                maxLoadTimeMs: 20000,
                timeoutRetry: { maxNumRetry: 6, retryDelayMs: 0, maxRetryDelayMs: 0 },
                // [PROXY-CORS 2026-09-04] `maxRetryDelayMs` 8000 → 2000.
                //   로컬 프록시의 오류 응답에 CORS 헤더를 붙이면서 502/400 이 비로소
                //   **진짜 HTTP 오류**로 인식된다(종전에는 상태 0 으로 보여 이 예산이 통째로
                //   건너뛰어졌다). 예산이 살아난 것은 이득이지만, 8000 상한이면 6회 재시도의
                //   총합이 ≈15초가 되어 채널 종료·CDN 영구 장애에서 '재연결 중' 표시까지
                //   체감 지연이 그만큼 늘어난다. 상한을 2000 으로 낮춰 총합을 ≈5초로 묶는다.
                //   ⚠ `maxNumRetry`(6) 는 건드리지 말 것 — 위 [2026-07] 주석이 밝힌 DVR-403
                //     등 HTTP 오류 재시도 경로의 실효값이라 줄이면 다른 결함이 되살아난다.
                errorRetry: { maxNumRetry: 6, retryDelayMs: 500, maxRetryDelayMs: 2000 },
            },
        },

        // ─── chzzk 헤더 정책 (E2) ────────────────────────
        // Upstream Referer/authentication headers are owned by the Swift proxy.

        // [matchWeb v2] v2 는 배속을 절대 바꾸지 않는다 — hls.js LL 배속 추격도 끈다.
        // [웹 지연 맞춤] 웹식 세션도 hls.js 의 지연 기반 추격(시그모이드)을 끄고 웹과 같은 버퍼 규칙(webCatchupTick)을 쓴다.
        ...(llLoad ? { maxLiveSyncPlaybackRate: 1 } : {}),
        debug: false,
    });
    // 콜드 `.ready`와 STAGE-4 reload는 setter가 hls 생성 전에 호출될 수 있다. 생성자에
    // 같은 값을 넣고 공식 setter도 적용해 LatencyController의 내부 목표와 stallCount를
    // 앱의 실효 목표에 확실히 맞춘다.
    if (_controllerTarget > 0) hls.targetLatency = effectiveLiveTarget;
    if (v2Load) hls.targetLatency = v2HlsTarget;

    // ─── [CODEC-DIAG 2026-09-08] 코덱 협상 진단 ─────────
    //
    // 목적: "chzzk 매니페스트가 어떤 CODECS 를 주는가 / hls.js 가 어떤 mimeType 으로
    //   SourceBuffer 를 만들었는가 / 오디오가 muxed 인가 분리인가 / 어떤 MediaSource
    //   구현이 선택됐는가" 를 **사후에 판정할 수 있게** 한다. 이 정보가 없어서 코덱 조사가
    //   "코덱 오류 로그가 0건" 이라는 음성 증거에만 의존해야 했다.
    //
    // 볼륨 계약: MEDIA_ATTACHED·MANIFEST_PARSED·BUFFER_CREATED 증거가 모이면 한 번 보낸다.
    //   도착 순서는 보장되지 않으므로 각 핸들러가 같은 게이트를 확인한다.
    //   최대 볼륨 로그인 `playback_metrics` 에는 코덱 필드를 얹지 않는다.
    //
    // ⚠ 게이트는 **loadSource 지역 플래그**다. 전역으로 두면 STAGE-4 전체 리로드나 채널
    //   스왑 뒤에 영원히 침묵한다 — 그때가 바로 코덱 구성이 바뀔 수 있는 순간이다.
    var _codecDiagTracks = '';
    var _codecDiagLevels = '';
    var _codecDiagLevelCount = -1;
    var _codecDiagSent = false;
    function maybeSendCodecDiagnostics(reason) {
        if (sourceEpoch !== _loaderEpoch) return;
        if (_codecDiagSent) return;
        // 양쪽 소스가 다 모이기 전에는 보내지 않는다(반쪽 정보는 판정에 쓸 수 없다).
        if (!_codecDiagTracks || _codecDiagLevelCount < 0 || _attachedMediaSourceKind === 'unknown') return;
        _codecDiagSent = true;
        var mseKind = _attachedMediaSourceKind;
        var audioTrackCount = -1;
        try { audioTrackCount = (hls && hls.audioTracks) ? hls.audioTracks.length : -1; } catch (e) {}
        var current = -1;
        try { current = hls ? hls.currentLevel : -1; } catch (e) {}
        postToSwift('codecDiagnostics', {
            reason: reason,
            mseKind: mseKind,
            tracks: _codecDiagTracks,
            levels: _codecDiagLevels,
            levelCount: _codecDiagLevelCount,
            currentLevel: current,
            audioTracks: audioTrackCount,
            hevc: hevcSummary()
        });
    }

    // ─── 이벤트 핸들러 ──────────────────────────────────
    // [v5 / 2026-05-10] play() 트리거를 MANIFEST_PARSED → FRAG_BUFFERED 로 이동.
    //   기존: manifest 받자마자 play() → fragment 미도착으로 즉시 stall.
    //   수정: 첫 fragment 가 buffer 에 추가된 후에 play() → 안정적 시작.
    hls.on(Hls.Events.MEDIA_ATTACHED, function(event, data) {
        if (sourceEpoch !== _loaderEpoch) return;
        const source = data && data.mediaSource;
        const name = source && source.constructor && source.constructor.name;
        _attachedMediaSourceKind = (name === 'MediaSource' || name === 'ManagedMediaSource') ? name : 'unknown';
        maybeSendCodecDiagnostics('mediaAttached');
    });
    hls.on(Hls.Events.MANIFEST_PARSED, function(event, data) {
        noteStartupMilestone('manifestMs');
        // [Quality Lock / 2026-07-09] 최고 화질 유지 — 매니페스트 파싱 직후(초기/내부 풀
        // 리로드 공통) 최상위 레벨로 고정. startLevel:-1 + abrEwmaDefaultEstimate(4Mbps)
        // 조합은 480p/720p 로 시작하고, 라이브 엣지 CDN 페이싱 탓에 측정 BW 가
        // 8Mbps×(1/abrBandWidthUpFactor 0.7)=11.4Mbps 를 못 넘어 1080p 업스위치가
        // 사실상 막혀 있었다 (실측: UI 1080p 표시 중 실제 360p 25/480p 2/1080p 10 fetch).
        // 해상도/비트레이트 제약은 같은 autoLevelCapping 값을 사용한다. 각각을
        // 독립적으로 대입하면 나중 호출이 앞선 제약을 덮어쓰므로, 레벨 정보가
        // 준비된 이 시점에 두 조건의 교집합으로 한 번만 계산한다.
        // [HEVC 2026-11-22] 화질 정책이 레벨을 고르기 **전에** HEVC 를 남길지 정한다(못 쓰면 여기서 뺀다).
        applyHevcPolicyToLevels();
        applyAdaptiveLevelCap();
        // [LOCK-RESTORE 2026-09-08] 새 매니페스트 = 새 레벨 ladder → 포기 판정도 무효다.
        //   여기서 예산을 되돌려야 STAGE-4 리로드·채널 스왑 뒤 고정이 다시 지켜진다.
        resetManualLockRestoreBudget();
        if (_userLevelHeld && !_singleLiveChoice) {
            // 내부 재로드(STAGE 4·복귀 시크 어긋남) — 메뉴에서 직접 고른 화질·'자동'을 매니저 목표로 덮지 않는다(바깥 loadSource 는 표시를 먼저 지운다).
            if (_userManualLevel >= 0) applyUserManualLevel(false);
        } else applyQualityPolicy(false);
        // [데드코드 정리 2026-08-11] postToSwift('manifestParsed', ...) 제거 — Swift 소비자가
        //   0이었다(엔진 이벤트 switch 의 default break 로 버려졌다). 레벨 목록이 필요한 UI 는
        //   requestAvailableLevels → 'levels' 메시지를 따로 쓴다.
        // [CODEC-DIAG 2026-09-08] 그 교훈대로 **새 메시지 타입을 만들지 않고** 여기서는
        //   수집만 한다. 실제 송신은 `maybeSendCodecDiagnostics` 가 BUFFER_CREATED 와 합쳐
        //   세션당 1회만 보내며, Swift 쪽 `case .codecDiagnostics` 소비자가 먼저 존재한다.
        //   ⚠ 읽기만 한다 — 여기서 `hls.currentLevel` 에 **대입하지 말 것**(즉시 레벨 전환이자
        //     로딩 재개 트리거다. 바로 아래 `_suspended` 가드가 그 이유를 적고 있다).
        try {
            _codecDiagLevels = (data.levels || []).map(function(l) {
                var a = l.attrs || {};
                return (l.height || '?') + 'p/' + Math.round((l.bitrate || 0) / 1000) + 'k/' +
                       (a.CODECS || l.videoCodec || '?') + (l.frameRate ? '/' + l.frameRate : '');
            }).join(' ');
            _codecDiagLevelCount = (data.levels || []).length;
            maybeSendCodecDiagnostics('manifestParsed');
        } catch (e) {}
        // [매니페스트 창 2026-09-04] **정지 중이면 여기서 다시 멈춘다.**
        //   hls.js 는 MANIFEST_LOADED 에서 `checkAutostartLoad` 로 `startLoad()` 를 자동
        //   호출한다(`autoStartLoad` 기본 true). 매니페스트 창에서 정지된 패인은 위
        //   `suspendLoading` 이 stopLoad 를 건너뛰므로, 이 자동 시작을 취소할 주체가
        //   여기뿐이다. 레벨은 이미 파싱됐으니 재개는 `startLoad` 로 충분하다.
        //   ⚠ 위 화질 캡 적용(`hls.currentLevel` 대입 = 즉시 레벨 전환) **뒤에** 두어야
        //     한다 — 앞에 두면 캡 적용이 로딩을 다시 켠다.
        if (_suspended) {
            try { hls.stopLoad(); } catch (e) {}
        }
    });
    function attemptFirstPlay() {
        // [잔여수정 2026-08-11 STALL-9/SELF-3] **정지된 패인은 스스로 재생하지 않는다.**
        //   `_suspended` 는 메뉴 이탈 완전정지·디코드 예산 차단으로 **의도적으로** 멈춘
        //   상태다. 이 가드가 없어서 4s 안전망(아래)과 정지 직전 append 로 도착한
        //   FRAG_BUFFERED 가 정지시킨 패인에 video.play() 를 걸었고, JS `_suspended`=true 인데
        //   비디오만 재생 중인 어긋난 상태를 만들었다(자가복구 3종·metrics·CT 모니터가 전부
        //   정지 상태라 아무도 감지하지 못한다). 게다가 MultiLiveManager 는 `_decodeActive=false`
        //   로 기억하므로 예산 왕복 전까지 재정지 호출조차 오지 않는다.
        //   ⚠ 되돌릴 때: 이 가드를 지우려면 `suspendLoading` 이 `_firstPlayTimer` 를 취소하는
        //     방식으로 바꿔야 하는데, 그건 첫 play 가 거부됐을 때의 재시도 경로(아래 catch
        //     주석)를 죽여 8채널 부하에서 pos=0 영구 정지를 되살린다. 가드 쪽이 정답이다.
        if (_suspended || !_wantsPlaying) return;
        if (_firstPlayDone) return;
        if (_pendingFrameConfirmation) return;
        video.muted = true;
        const playHls = hls;
        const frameGeneration = armFrameConfirmation();
        video.play().then(function() {
            // video.play() Promise는 source 교체로 취소되지 않는다. A의 늦은 resolve가 B의
            // 재시도 타이머/핸들을 반납하지 못하도록 Hls 인스턴스 소유권을 확인한다.
            if (!playHls || hls !== playHls) return;
            // Promise resolve는 요청 수락만 확정한다. Swift playing과 복구예산 반납은
            // requestVideoFrameCallback(또는 구형 WebKit의 playing 폴백)이 담당한다.
            _wantsPlaying = true;
        }).catch(function(err) {
            if (!playHls || hls !== playHls) return;
            cancelFrameConfirmation(true, frameGeneration);
            // [8ch autoplay fix 2026-07-17] 첫 play() 실패(8채널 동시 로드 부하로 WebKit 이 muted
            //   autoplay 도 거부) 시 _firstPlayDone 을 확정하지 않는다 → 다음 FRAG_BUFFERED 나 4s
            //   안전망(setTimeout)이 attemptFirstPlay 를 재호출해 재시도한다. video.play() 는 이미
            //   재생 중이면 즉시 resolve(멱등)라 반복 호출이 안전하다. 기존엔 시도 '전에'
            //   _firstPlayDone=true 로 고정 + canplay 1회 재시도(빈 catch)뿐이라, 부하로 첫 play 와
            //   canplay 재시도가 모두 rejected 되면 pos=0 에 영구 정지했고 STAGE_4_FULL_RELOAD 후에도
            //   attemptFirstPlay 가 스킵되어 복구 불가(LOOP_DETECTED → 검은 패인)였다.
            notePlayRejected('attemptFirstPlay', err);
            // [First-play 2026-09-04] **안전망을 다시 무장한다.**
            //   거부 시 남는 재시도 주체가 종전에는 FRAG_BUFFERED 하나뿐이었다. 그런데
            //   FRAG_BUFFERED 는 영원히 오지 않는다: 재생이 멈춰 있으면 버퍼가 소모되지
            //   않으므로 hls.js 는 `maxBufferLength`(webParity 12s)까지 채운 뒤 fragment
            //   요청을 멈춘다. 4s 안전망(setTimeout)은 1회성이라 그 시점엔 이미 소진돼 있고,
            //   무신호 정지 자가복구(`recoverSilentlyPausedPane`)는 `_firstPlayRetry` 가
            //   살아 있는 첫 play 세션을 **명시적으로 제외**한다("첫 play 는 자기 상태
            //   기계가 소유한다"). 결과는 버퍼가 가득 찬 채 영구 정지된 검은 패인이었다.
            //   ⚠ `armFrameConfirmation` 의 5s 타임아웃 재무장이 대신 막아 주지 못한다 —
            //     바로 위 `cancelFrameConfirmation(true, …)` 이 그 대기를 이미 끝냈다.
            //   ⚠ `!_suspended` 는 **중복 방어**다 — `suspendLoading` 이 `_wantsPlaying` 을
            //     이미 false 로 내리므로 이 절만 지워도 회귀 테스트는 초록이다(뮤테이션 실측).
            //     그래도 남기는 이유: 재시도 대상이 정지 패인인지의 판단을 `_wantsPlaying`
            //     한 값에만 의존시키면, 그 대입이 한 곳이라도 빠지는 순간 정지된 패인이
            //     4초마다 스스로 되살아난다(STALL-9/SELF-3 가 막으려던 상태).
            if (_firstPlayRetry && _wantsPlaying && !_suspended) {
                const retry = _firstPlayRetry;
                if (_firstPlayTimer) clearTimeout(_firstPlayTimer);
                _firstPlayTimer = setTimeout(retry, 4000);
            }
            if (_firstPlayRejectReports < FIRST_PLAY_MAX_REJECT_REPORTS) {
                _firstPlayRejectReports++;
                postToSwift('error', {
                    fatal: false, type: 'AUTOPLAY_BLOCKED',
                    details: err.message || 'autoplay rejected'
                });
            }
        });
    }
    // [좀비 로더 방지] 정지(_suspended) 상태에서 어떤 경로로든 세그먼트 로드가 재개되면 즉시 차단한다.
    hls.on(Hls.Events.FRAG_LOADING, function() {
        if (sourceEpoch !== _loaderEpoch || !_suspended) return;
        if (hasParsedLevels()) { try { hls.stopLoad(); } catch (e) {} }
    });
    // 첫 fragment buffer 도착 시 play.
    hls.on(Hls.Events.LEVEL_UPDATED, function(event, data) {
        if (sourceEpoch !== _loaderEpoch) return;
        // [좀비 로더 방지] 정지(_suspended) 중 hls.js 내부 레벨 갱신이 살아나면 즉시 stopLoad 로 다시 멈춘다.
        if (_suspended) {
            if (hasParsedLevels()) { try { hls.stopLoad(); } catch (e) {} }
            return;
        }
        // [끊김 원인 계측 2026-09-12 / 2차] 위 상태 블록의 주석 참조.
        const det = data && data.details;
        if (!det) return;
        v2OnLevelUpdated(det);
        webLlOnLevelUpdated(det);
        const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        if (_plLastUpdateAt > 0) {
            _plUpdateIntervals.push(now - _plLastUpdateAt);
            if (_plUpdateIntervals.length > 32) _plUpdateIntervals.shift();
        }
        _plLastUpdateAt = now;
        _plTargetDuration = det.targetduration || 0;
        // [끊김 원인 계측 2026-09-19] 레벨이 바뀌면 다른 플레이리스트다 — 고수위를 리셋한다.
        //   (선언부 `_plLevel` 주석 참조. 리셋이 없으면 SN 기준이 낮은 레벨로 전환된 직후
        //    모든 갱신이 stale 로 세어져 계측이 원인을 거꾸로 짚는다.)
        const plLevel = (data && typeof data.level === 'number') ? data.level : -1;
        const latestFragment = det.fragmentHint || (det.fragments && det.fragments[det.fragments.length - 1]);
        const cc = latestFragment && Number.isFinite(latestFragment.cc) ? latestFragment.cc : -1;
        const endSN = Number.isFinite(det.endSN) ? det.endSN : -1;
        if (plLevel !== _plLevel || (cc >= 0 && _plLastCC >= 0 && cc !== _plLastCC) ||
            (endSN >= 0 && endSN < _plLastEndSN)) {
            _plLevel = plLevel;
            _plLastEndSN = -1;
            _plLastPartSn = -1; _plLastPartIndex = -1; _plLastEdge = -1;
        }
        _plLastCC = cc;
        _plTotalUpdates += 1;
        // [2026-09-25 되감기] 오래된 조각이 밀려나도 재생 위치가 재생목록 안에 남게 한다.
        if (_timeshiftMode) guardTimeshiftOldestEdge(det);
        const partSn = Number.isFinite(det.lastPartSn) ? det.lastPartSn : -1;
        const partIndex = Number.isFinite(det.lastPartIndex) ? det.lastPartIndex : -1;
        const edge = Number.isFinite(det.edge) ? det.edge : -1;
        const mediaAdvanced = endSN > _plLastEndSN || partSn > _plLastPartSn ||
            (partSn === _plLastPartSn && partIndex > _plLastPartIndex) || edge > _plLastEdge + 0.001;
        if (endSN > _plLastEndSN) {
            _plLastEndSN = endSN;
            _plLastAdvanceAt = now;
        } else {
            _plSegmentStaleUpdates += 1;
        }
        if (mediaAdvanced) _plMediaAdvanceAt = now;
        else _plStaleUpdates += 1;
        _plLastPartIndex = partSn > _plLastPartSn ? partIndex : Math.max(_plLastPartIndex, partIndex);
        _plLastPartSn = Math.max(_plLastPartSn, partSn);
        _plLastEdge = Math.max(_plLastEdge, edge);
        streamEndOnLevelUpdated(det, mediaAdvanced);
    });

    hls.on(Hls.Events.FRAG_BUFFERED, function(event, data) {
        if (sourceEpoch !== _loaderEpoch) return;
        noteStartupMilestone('firstFragmentMs');
        // [끊김 원인 계측 2026-09-12] 프래그먼트 로딩 타이밍 누적.
        //
        //   끊김(hls.js `bufferStalledError`)이 293건인데, 그것이 (a) 상류가 느려서인지
        //   (b) 프록시 홉이 비용을 더해서인지 가를 관측값이 없다. `stats.loading` 은
        //   **브라우저가 본 전체 시간**(브라우저→프록시→CDN)이고, 프록시가 재는
        //   `recordSegmentFetchSample` 은 **상류만**(프록시→CDN)이다. 둘을 나란히 놓으면
        //   프록시 홉 비용이 뺄셈으로 분리된다.
        //
        //   ⚠ `FRAG_LOADED` 로 옮기지 말 것 — 그 이벤트는 "다운로드 완료 ≠ append" 이므로
        //     이 파일에서 쓰지 않기로 한 결정이 있고 `HLSJSPlaybackStabilityResourceTests`
        //     가 그것을 고정한다. `stats.loading` 은 여기서도 그대로 읽힌다.
        //   ⚠ 개별 프래그먼트를 로그로 흘리지 말 것 — 2초마다 분위수만 보낸다.
        (function() {
            if (data && data.part) { v2OnPartBuffered(data); return; }
            const st = data && data.frag && data.frag.stats;
            if (!st || !st.loading) return;
            const ls = st.loading.start, lf = st.loading.first, le = st.loading.end;
            if (!(ls > 0) || !(lf >= ls) || !(le >= lf)) return;
            _fragTTFB.push(lf - ls);
            _fragTotal.push(le - ls);
            if (_fragTTFB.length > 64) { _fragTTFB.shift(); _fragTotal.shift(); }
            const fd = data.frag.duration;
            if (typeof fd === 'number' && isFinite(fd) && fd > 0.1 && fd < 30) {
                _fragDurations.push(fd); _fragDurationsVer += 1;
                if (_fragDurations.length > 32) _fragDurations.shift();
            }
        })();

        // 다운로드 완료만으로는 복구 성공이 아니다. SourceBuffer에 main fragment가 실제 append된
        // 뒤에만 연속 fatal 예산을 반납한다. 30초 슬라이딩 예산은 아래 5초 clean-progress에서만
        // 지워 flaky 스트림의 무한 recoverMediaError 루프를 막는다.
        if (data && data.frag && data.frag.type === 'main' && !data.frag.gap &&
            typeof data.frag.sn === 'number' && Number.isFinite(data.frag.sn)) {
            _consecutiveFatalRecoveries = 0;
        }
        if (data) noteErrorRelockBuffered(data.frag);
        skipTinyBufferHole('fragBuffered');   // [작은 구멍 2026-12-18] 굶은 채 다음 구간이 붙었으면 그 사이 작은 구멍을 건넌다
        attemptFirstPlay();
    });
    // 안전망 — fragment 가 안 도착해도 manifest 후 4초 뒤엔 play 시도.
    //
    // [hls.js 최적화 2026-08-11 JS-3] **타이머를 전역 핸들로 보관해 취소 가능하게 했다.**
    //   종전에는 취소 경로가 없어, `loadSource` 가 다시 도는 채널 스왑·재연결·STAGE_4
    //   내부 리로드마다 옛 타이머가 살아남았다. `_firstPlayDone` 은 loadSource **클로저
    //   지역 변수**라 새 스코프가 생기고, 옛 타이머는 옛 플래그를 보므로 가드가 듣지 않는다.
    //   그리고 `attemptFirstPlay` 에는 `_suspended` 가드가 없어 **디코드 예산으로 정지시킨
    //   패인이 t+4s 에 스스로 되살아난다**(video.play() → 디코드 재개 + 'playStarted' 승격).
    //   8패인 콜드스타트에서 예산(K=4)으로 즉시 suspend 되는 4개가 정확히 이 경우다.
    //   ⚠ 취소는 **성공(_firstPlayDone=true) 또는 destroy 시점에만** 해야 한다. 첫 play 가
    //     거부됐을 때의 재시도 경로(위 catch 주석)를 없애면 8채널 부하에서 pos=0 영구 정지가
    //     되살아난다.
    if (_firstPlayTimer) { clearTimeout(_firstPlayTimer); }
    _firstPlayTimer = setTimeout(attemptFirstPlay, 4000);
    // [잔여수정 2026-08-11 STALL-9] 재개 경로가 부를 수 있도록 이 세션의 시도 함수를 공개한다.
    //   (전역 선언부 주석 참조 — 정지 중 소진된 안전망을 재개 때 다시 태우는 유일한 통로다.)
    _firstPlayRetry = attemptFirstPlay;

    // [UsageOpt CPU 2026-08-06] LEVEL_SWITCHED 브릿지 송신 제거.
    //   Swift 소비자 0 · 엔진 switch default break — ABR 전환마다 데드 IPC였다
    //   (`onHLSJSEvent` 팬아웃 훅 자체는 2026-08-11 데드코드로 삭제).

    // [LOCK-RESTORE 2026-09-08] **오류 1건이 수동 화질 고정을 조용히 해제한다.**
    //
    //   증상(로그 실측, 동일 채널): `qualityLock=true forcedTarget=1080p/8000kbps` 로 시작해
    //   1080p → 13초 뒤 720p → 16초 뒤 480p → … → 95초 만에 144p, 이후 10분간 미복구.
    //   세그먼트 요청 분포가 144p 137건 대 1080p 57건이었고, 그동안 UI 는 계속 1080p 고정을
    //   표시했다 — 사용자가 보는 값과 실제 재생 화질이 갈라진 채 유지된다.
    //
    //   원인: hls.js `LevelController.onError` 는
    //     `autoLevelEnabled || config.preserveManualLevelOnError || (loadLevel = -1)`
    //   를 실행한다. 수동 고정 세션에서는 앞의 둘이 모두 false 라 **고정이 풀린다.**
    //   앱이 고정을 다시 거는 지점은 `MANIFEST_PARSED` 와 setter 뿐이므로, 리로드 없는
    //   레벨 전환 뒤에는 아무도 되돌리지 않는다.
    //
    //   ⚠ `preserveManualLevelOnError: true` 를 config 에 넣지 말 것. 한 줄이라 유혹적이지만,
    //     고정된 레벨 자체가 죽었을 때(변형 404 · CDN 차단 · 실제 코덱 오류) hls.js 의 폴백을
    //     통째로 봉쇄해 재생 불가 + fatal 승격이 된다. 아래처럼 **예산과 포기 경로를 가진**
    //     핸들러만 안전하다.
    //   ⚠ 이 핸들러는 Swift 로 아무것도 보내지 않는다(예산 소진 시 1회 ACK 제외).
    //     위 [UsageOpt CPU 2026-08-06] 의 "ABR 전환마다 데드 IPC" 결정을 되돌리지 않는다.
    hls.on(Hls.Events.LEVEL_SWITCHED, function() {
        if (!hls || _suspended) return;
        // 고정이 아니어도 메뉴에서 손으로 고른 화질이 풀렸으면 되건다([USER-LEVEL]).
        if (_singleLiveChoice || _userLevelHeld || !(_forcedHeight > 0 || _lockTopLevel)) {
            if (_userManualLevel >= 0 && hls.autoLevelEnabled) restoreUserManualLevel();
            return;
        }
        // 이미 포기한 세션은 다음 MANIFEST_PARSED 까지 재시도하지 않는다.
        if (_lockAbandoned) return;
        // ⚠ 감지는 `hls.autoLevelEnabled` 로 한다. `hls.currentLevel` 은 streamController 의
        //   재생 중 fragment 레벨이라 "고정이 풀렸다" 를 못 본다. `autoLevelEnabled`
        //   (= `manualLevelIndex === -1`) 만이 정확한 신호이고, 앱 자신의 캡 클램프
        //   (FORCED-CAP 경로 — `manualLevelIndex` 를 유지한다)와도 구분된다.
        if (!hls.autoLevelEnabled) return;
        restoreManualLevelLock();
    });

    hls.on(Hls.Events.ERROR, function(event, data) {
        if (sourceEpoch !== _loaderEpoch) return;
        // [HEVC 2026-11-22] HEVC 를 받다 코덱·디코드 오류가 나면 이 페이지에서는 HEVC 를 빼고 H.264 쌍둥이로 간다.
        //   아래 복구(recoverMediaError·startLoad)는 그대로 — 이제 H.264 레벨에서 이어 간다.
        if (isHevcCodecFailure(data)) noteHevcPlaybackFailure(data.details, data.frag && data.frag.level);
        let recoverable = false;
        let recoveryAction = null;
        // hls.js 1.7.1 ErrorController가 이 이벤트에서 이미 recoverMediaError를 실행했는지는
        // details가 아니라 errorAction ResetMediaSource(16) 플래그가 증거다. 처음부터 fatal인
        // mediaSourceRequiresReset에는 errorAction이 없어 내부 reset 없이 stopLoad만 실행된다.
        const hlsAlreadyResetMediaSource = !!(
            data.errorAction && ((data.errorAction.flags || 0) & 16)
        );
        if (data.fatal) {
            if (_suspended) {
                // suspend 중에도 오류 종류와 예산을 보존한다. 단순 startLoad로 뭉개면 처음부터
                // fatal인 MEDIA_SOURCE_REQUIRES_RESET의 손상된 MSE가 재개 뒤 그대로 남는다.
                let deferredAction = null;
                if (data.type === Hls.ErrorTypes.NETWORK_ERROR && takeFatalRecoverySlot()) {
                    deferredAction = 'startLoad';
                } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR &&
                           hlsAlreadyResetMediaSource && takeFatalRecoverySlot()) {
                    deferredAction = 'restartAfterHlsReset';
                } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && takeFatalRecoverySlot()) {
                    deferredAction = 'recoverAndRestart';
                }
                markPlaybackInstability();
                if (deferredAction) {
                    // recoverAndRestart가 가장 강한 조치다. 뒤따른 network 오류가 이를 낮추지 않는다.
                    if (_deferredFatalRecoveryAction !== 'recoverAndRestart' ||
                        deferredAction === 'recoverAndRestart') {
                        _deferredFatalRecoveryAction = deferredAction;
                    }
                    recoverable = true;
                    recoveryAction = 'deferredUntilResume';
                }
            } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR && takeFatalRecoverySlot()) {
                markPlaybackInstability();
                recoverable = true;
                recoveryAction = 'startLoad';
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && hlsAlreadyResetMediaSource &&
                       takeFatalRecoverySlot()) {
                // 1.7 ErrorController.onErrorOut는 recoverMediaError() 직후 fatal이면 stopLoad()도
                // 호출한다. MediaSource를 또 교체하지 않고, 뒤에서 로더만 다시 켜 단일 복구
                // 소유권과 진행성을 모두 보장한다.
                markPlaybackInstability();
                recoverable = true;
                recoveryAction = 'restartAfterHlsReset';
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && takeFatalRecoverySlot()) {
                markPlaybackInstability();
                recoverable = true;
                recoveryAction = 'recoverAndRestart';
            } else {
                markPlaybackInstability();
            }
            // [매니페스트 창 2026-09-04] **레벨이 없으면 `startLoad` 계열은 전부 no-op 이다.**
            //   치명 매니페스트 오류(manifestLoadError/manifestLoadTimeOut/manifestParsingError)
            //   가 정확히 이 상태에서 나는데, 종전에는 `startLoad()` 를 부르고 Swift 에
            //   `recoverable: true` 로 보고했다. Swift 는 recoverable fatal 에 `isInErrorState`
            //   를 세우지 않으므로(엔진 `setupCallbacks` 의 `fatal && !recoverable` 분기)
            //   재연결도 오류 카드도 뜨지 않는다. 게다가 no-op 복구는 **새 오류를 만들지
            //   않아** `FATAL_CONSECUTIVE_MAX` 승격조차 영원히 걸리지 않는다 — 오류 1건 뒤
            //   완전한 침묵, 즉 영구 검은 패인이다.
            //   → 마스터 재요청(`reloadManifest`)이 유일한 진짜 복구다. 소스 URL 이 없어
            //     그마저 불가능하면 **회복 불가로 낮춰** Swift 재연결에 넘긴다.
            //   ⚠ 이 판정은 반드시 아래 `postToSwift('error', …)` **앞**에 있어야 한다 —
            //     `recoverable` 값이 Swift 의 오류 상태 승격을 좌우하기 때문이다.
            if (recoverable && recoveryAction !== 'deferredUntilResume' && !hasParsedLevels()) {
                if (_currentSourceURL) {
                    recoveryAction = 'reloadManifest';
                } else {
                    recoverable = false;
                    recoveryAction = null;
                }
            }
        }

        const stats = data.stats || (data.part && data.part.stats) || (data.frag && data.frag.stats);
        // 해석 오류('Found no media'·'Failed to find demuxer')에는 그 조각의 마지막 파트 상자 요약을 싣는다 — 받은 바이트에
        //   moof·표본이 있었는지, init 과 트랙 ID 가 맞았는지를 다음 발생 때 바로 본다(2026-12-18, 원인 미상의 1초 건너뜀).
        const boxes = data.details === Hls.ErrorDetails.FRAG_PARSING_ERROR && data.frag
            ? recentMediaBoxes(data.frag.sn, data.frag.level) : null;
        postPlaybackDiagnostic('error', Object.assign(playbackDiagnosticFields(), diagnosticError(data.error),
            data.context && (data.context._cviewRequestFields || playlistRequestFields(data.context)), {
            requestID: data.context && data.context._cviewRequestID,
            fatal: data.fatal,
            recoverable: recoverable,
            type: data.type,
            details: data.details,
            reason: typeof data.reason === 'string' ? data.reason.slice(0, 2048) : undefined,
            httpStatus: diagnosticNumber(data.response && data.response.code) ?? diagnosticNumber(data.networkDetails && data.networkDetails.status),
            recoveryAction: recoveryAction || (data.fatal ? 'none' : 'hlsInternal'),
            deferredRecovery: _deferredFatalRecoveryAction,
            hlsResetMediaSource: hlsAlreadyResetMediaSource,
            errorAction: diagnosticNumber(data.errorAction && data.errorAction.action),
            errorActionFlags: diagnosticNumber(data.errorAction && data.errorAction.flags),
            fragmentSN: data.frag && data.frag.sn,
            fragmentLevel: data.frag && data.frag.level,
            partIndex: data.part && data.part.index,
            bytes: diagnosticNumber(stats && stats.loaded),
            statsSource: data.stats ? 'event' : data.part ? 'part' : data.frag ? 'frag' : undefined,
            partBoxes: boxes ? boxes.boxes : undefined,
            partBoxesIndex: boxes ? boxes.part : undefined,
            partBoxesBytes: boxes ? boxes.bytes : undefined,
            mediaErrorCode: diagnosticNumber(video.error && video.error.code),
        }));
        // [고정 상한 2026-12-18] 비치명 오류가 매니저 고정을 풀었으면(ErrorController loadLevel = -1) 바로 되건다 — 아래 치명 처리와 무관.
        if (!data.fatal) relockAfterLevelError(data);
        if (!data.fatal) noteBufferStalledError(data);   // 작은 구멍·버퍼 안 시계 정지(player-recovery.js)

        if (data.fatal) {
            if (recoverable) _recoveryCounts.fatal += 1;   // [30차] 치명 오류를 복구로 넘긴 횟수(정지 중 미룬 것 포함)
            if (recoveryAction === 'reloadManifest') {
                // 마스터 매니페스트 재요청. `startLoad` 계열이 no-op 인 유일한 상태의
                //   탈출구다(위 분류 절 주석 참조). autoStartLoad 가 MANIFEST_LOADED 에서
                //   fragment 로딩을 이어 받는다.
                reloadManifestSource();
            } else if (recoveryAction === 'startLoad') {
                hls.startLoad();
            } else if (recoveryAction === 'restartAfterHlsReset') {
                hls.startLoad(video.currentTime > 0 ? video.currentTime : -1);
            } else if (recoveryAction === 'recoverAndRestart') {
                const resumePosition = video.currentTime > 0 ? video.currentTime : -1;
                hls.recoverMediaError();
                // ErrorController.onErrorOut는 앱 handler보다 먼저 fatal stopLoad를 실행한다.
                // recoverMediaError()는 그 시점의 started=false를 보고 로더를 재개하지 않으므로
                // 일반 fatal과 처음부터 fatal인 MSE reset 모두 명시적으로 다시 시작해야 한다.
                hls.startLoad(resumePosition);
            } else if (recoveryAction !== 'deferredUntilResume') {
                destroyHls();
                postToSwift('fatalError', {
                    type: data.type,
                    details: data.details + ' (recovery budget exhausted or unsupported)'
                });
            }
            // [Media recovery 2026-09-04] **MSE 재부착은 <video> 를 일시정지로 남긴다.**
            //   `hls.recoverMediaError()` 는 내부에서 media 를 detach 후 재부착하고,
            //   hls.js 가 먼저 같은 일을 한 `restartAfterHlsReset` 갈래도 마찬가지다.
            //   그런데 이 두 갈래는 로더만 다시 켜고 **재생을 다시 걸지 않았다.**
            //   그러면 패인은 마지막 프레임에 얼어붙고, 되살릴 주체는 무신호 정지 자가복구
            //   (`recoverSilentlyPausedPane`)뿐인데 그마저 CT 모니터가 `!document.hidden`
            //   일 때만 부른다 — **가려진 패인은 노출될 때까지 영구 정지**, 노출돼 있어도
            //   3초 프리즈다.
            //   같은 부작용을 아는 형제 경로 두 곳(STAGE-3 복구, 정지-지연 재개)은 이미
            //   복구 뒤 `video.play()` 를 건다. 이 갈래만 빠져 있었다.
            //   ⚠ `!_suspended` 는 **중복 방어**다 — 정지 중 치명 오류는 위 분류 절이
            //     `deferredUntilResume` 으로 보내므로 이 두 값이 애초에 서지 않는다(이 절만
            //     지워도 회귀 테스트는 초록이다 — 뮤테이션 실측). 그래도 남기는 이유:
            //     '정지된 패인에 재생을 걸지 않는다' 는 이 파일 전체의 불변식이고, 분류 절의
            //     정지 분기가 한 갈래라도 새로 열리는 순간 여기가 유일한 문턱이 된다.
            if ((recoveryAction === 'recoverAndRestart' ||
                 recoveryAction === 'restartAfterHlsReset') &&
                _wantsPlaying && !_suspended && video.paused) {
                const recoveryFrameGeneration = armFrameConfirmation();
                video.play().catch(function(e) {
                    cancelFrameConfirmation(true, recoveryFrameGeneration);
                    notePlayRejected('fatalMediaRecovery', e);
                });
            }
        }
    });

    // [Stall fix v3 / 2026-05-10] sourceBuffer.mode='sequence' 강제 제거.
    //   기존: 타임스탬프 갭 자동 해소 목적이었으나, 라이브 seek/restart 시 sequence mode 가
    //   타임스탬프를 재정렬해 같은 구간을 replay 하는 무한 루프 유발 (chzzk 의 정확한 PDT
    //   기반 라이브 매니페스트에서는 'segments' default 가 더 안전).
    //   대신 maxBufferHole / nudgeOffset 으로 작은 갭 처리.
    hls.on(Hls.Events.BUFFER_CREATED, function(event, data) {
        try {
            // [CODEC-DIAG 2026-09-08] **같은 루프에서** 코덱 협상 결과를 수집한다.
            //   여기가 "hls.js 가 실제로 어떤 mimeType 으로 SourceBuffer 를 만들었는가" 를
            //   알 수 있는 유일한 지점이다. 종전에는 순회하면서 아무것도 남기지 않았다.
            //   ⚠ 아래 mode 보장은 [Stall fix v3] 불변식 — 건드리지 말고 수집만 얹는다.
            var parts = [];
            for (var type in data.tracks) {
                var t = data.tracks[type];
                var sb = t && t.buffer;
                // 명시적으로 'segments' 모드 보장 (default 이지만 안전).
                if (sb && sb.mode === 'sequence') sb.mode = 'segments';
                parts.push(type + ':' + (t && (t.codec || t.levelCodec) || '?') +
                           '/' + (t && t.container || '?') +
                           '/' + (sb && sb.mode || '?'));
            }
            _codecDiagTracks = parts.join(' ');
            maybeSendCodecDiagnostics('bufferCreated');
        } catch(e) {}
    });

    // [BUF-1 2026-08-11] 새 Hls 인스턴스는 프로파일 기본 버퍼값으로 시작한다.
    //   런타임 캡(멀티라이브 비선택 패인 6 / 8MB)이 있으면 **소스를 붙이기 전에** 되돌린다.
    //   ⚠ 이 한 줄이 warm loadSource · 재연결 · 채널 스왑 · STAGE-4 리로드를 모두 덮는다.
    applyBufferCapOverride();

    // [matchWeb v2] ingest 추출(ID3 PRIV)은 v2 세션에서만 구독한다 — v1 의 CPU 경로는 그대로다.
    if (v2Load && Hls.Events && Hls.Events.FRAG_PARSING_METADATA) {
        hls.on(Hls.Events.FRAG_PARSING_METADATA, v2OnMetadata);
    }
    hls.loadSource(url);
    hls.attachMedia(video);

    // [Stability 2026-07] stall 감지 <video> 리스너(waiting/seeking/seeked/playing)는 지속
    //   <video> 요소에 1회만 등록한다(파일 하단 init 블록). loadSource 는 재접속·STAGE-4
    //   reload·채널 스왑마다 재호출되므로, 여기서 등록하면 동일 리스너가 무한 누적된다.

    // [Stall fix v3] currentTime polling 시작.
    startCTMonitor();

    startMetrics();
}
