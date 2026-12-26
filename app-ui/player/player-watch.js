// 재생 페이지(player.html) — 시청 집계 활동(재생·중단·화면 숨김)과 PiP 창 단추 의도.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// [시청 집계 2026-11-04] 치지직 시청 이벤트용 "실제로 보고 있는가" 신호 — `watchActivity { active, ended }`.
//   치지직 웹은 영상 `playing` 에 시작·재개, `pause` 에 일시정지, 끝나면 종료를 보낸다(재버퍼링은 일시정지가
//   아니다). 앱은 일시정지를 **사용자 의도**(`_wantsPlaying`, 정지 중엔 정지 전 값)로 본다 — 사용자가 멈추면
//   바로 알린다. 앱 내부 사정으로 영상이 멈춘 것(멀티라이브 디코드 예산·창 가림의 `suspendLoading`, WebKit 의
//   자동 정지)과 화면에서 빠진 것(창 가림, 메뉴 이동·한 채널 크게 같은 CSS 숨김 — PiP 는 예외)은 재버퍼링처럼
//   WATCH_INTERRUPT_GRACE_MS 동안은 시청으로 두고, 그보다 길면 안 보는 것으로 알린다.
//   CSS 숨김은 `visibilitychange` 를 내지 않아 WATCH_POLL_MS 마다 직접 본다. 부모의 메뉴 전환 통지
//   (`setWatchSurfaceHidden`)는 화면 표시가 끝난 뒤 다시 보게만 한다. 전송·주기는 네이티브가 맡는다.
const WATCH_INTERRUPT_GRACE_MS = 15000;
const WATCH_POLL_MS = 2000;
let _watchActive = null;
let _watchHasPlayed = false;
let _watchInterrupted = false;
let _watchInterruptedLong = false;
let _watchInterruptTimer = null;
function watchInPip() {
    return video.webkitPresentationMode === 'picture-in-picture' || document.pictureInPictureElement === video;
}
/** 사용자가 재생을 원하는가 — 내부 정지(`suspendLoading`)는 의도를 정지 전 값으로 남긴다. */
function watchIntendsPlay() {
    return _suspended ? _wantsPlayingBeforeSuspend : _wantsPlaying;
}
/** 사용자 의도와 무관하게 지금 보이거나 재생되지 않는가. */
function watchInterrupted() {
    // [29차] 값싼 상태부터 — 멈춘·정지된 패인은 답이 이미 '중단'이라 2초마다 부모 문서 레이아웃
    //   (`frameElement.getClientRects`)을 묻지 않는다. 결과는 종전 순서와 같다.
    return _suspended || video.paused || (isSurfaceHidden() && !watchInPip());
}
function reportWatchActivity() {
    const active = _watchHasPlayed && !video.ended && watchIntendsPlay() && !_watchInterruptedLong;
    if (active === _watchActive) return;
    _watchActive = active;
    postToSwift('watchActivity', { active, ended: false });
}
/** 중단이 시작·해제될 때만 유예 타이머를 걸거나 풀고, 지금 상태를 알린다. */
function refreshWatchActivity() {
    const interrupted = watchInterrupted();
    if (interrupted !== _watchInterrupted) {
        _watchInterrupted = interrupted;
        clearTimeout(_watchInterruptTimer);
        _watchInterruptTimer = null;
        _watchInterruptedLong = false;
        if (interrupted) {
            _watchInterruptTimer = setTimeout(function() {
                _watchInterruptedLong = true;
                reportWatchActivity();
            }, WATCH_INTERRUPT_GRACE_MS);
        }
    }
    reportWatchActivity();
}
// 상태 일부(`_suspended` 등)가 뒤 파일에 있다 — 문서 수신기는 다 실린 뒤 건다(player-core.js 머리말 ②).
atBoot(function() { document.addEventListener('visibilitychange', refreshWatchActivity); });
// 아직 재생한 적 없는(또는 비운 — 닫혀 풀로 간 패인·정지) 플레이어는 알릴 것이 없다 — 2초마다 부모 문서
// 레이아웃(`frameElement.getClientRects`)을 묻지 않는다. 재생이 시작되면 `playing` 이 곧바로 다시 본다.
// [39차 B-PLAY08] 폴 자체도 재생한 적 있는 동안만 건다 — 예전엔 문서 초기화에서 무조건 걸어, 한 번도 재생하지 않은
//   (또는 끝난·비운) iframe 도 2초마다 깨어나 바로 돌아갔다. `_watchHasPlayed` 가 바뀌는 곳마다 watchPollSync() 를 부른다.
let _watchPollTimer = null;
function watchPollSync() {
    if (_watchHasPlayed && _watchPollTimer === null) {
        _watchPollTimer = setInterval(function() { if (_watchHasPlayed) refreshWatchActivity(); }, WATCH_POLL_MS);
    } else if (!_watchHasPlayed && _watchPollTimer !== null) {
        clearInterval(_watchPollTimer);
        _watchPollTimer = null;
    }
}
/** 부모: 메뉴 이동으로 이 플레이어가 화면에서 빠졌다/돌아왔다 — 부모가 화면을 다 바꾼 뒤 다시 본다. */
window.setWatchSurfaceHidden = function() {
    setTimeout(refreshWatchActivity, 0);
};
// [30차] 시청 세션 번호 — 바깥 loadSource·stop·회복 불가 파괴(destroyHls)마다 오른다. 내부 다시 불러오기(STAGE-4)는
//   같은 시청의 연속이라 번호를 잇는다. 'emptied' 가 "시청 끝"인지 "같은 세션 안의 MSE 재부착"인지를 이 번호로 가른다.
let _watchSessionSerial = 0;
let _watchPlayedSerial = -1;
video.addEventListener('playing', function() { _watchHasPlayed = true; _watchPlayedSerial = _watchSessionSerial; watchPollSync(); refreshWatchActivity(); });
// [30차] 재생 중 복구(recoverMediaError·치명 미디어 오류 복구·STAGE-4 다시 불러오기)는 hls.js 가 <video> 를 떼었다 붙여
//   'emptied' 를 낸다. 예전엔 그때마다 '재생한 적 없음'으로 돌려 곧바로 watchActivity{active:false} 를 보냈다 — 재버퍼링처럼
//   15초 유예를 주기로 한 앱 내부 정지가 치지직 시청 집계에 일시정지/재개 쌍으로 찍혔다. 같은 세션이면 유예 규칙(pause →
//   watchInterrupted)에 맡긴다. 세션이 바뀌었으면(채널 바꿈·정지·회복 불가) 종전처럼 비운다.
video.addEventListener('emptied', function() {
    if (!(_watchHasPlayed && hls && _watchPlayedSerial === _watchSessionSerial)) _watchHasPlayed = false;
    watchPollSync();
    refreshWatchActivity();
});
// 영상 끝(방송 종료)은 일시정지가 아니라 시청 끝이다 — 네이티브가 `WATCH_ENDED` 로 세션을 닫는다.
video.addEventListener('ended', function() {
    if (!_watchHasPlayed) return;
    _watchHasPlayed = false;
    watchPollSync();
    _watchActive = false;
    postToSwift('watchActivity', { active: false, ended: true });
});
for (const event of ['pause', 'enterpictureinpicture', 'leavepictureinpicture',
                     'webkitpresentationmodechanged']) {
    video.addEventListener(event, refreshWatchActivity);
}
// 첫 확인은 스크립트가 다 뜬 뒤 — `_suspended` 는 뒤 파일(player-loading.js)에서 선언된다.
atBoot(function() { setTimeout(refreshWatchActivity, 0); });

// ─── [PiP 단추 29차 2026-11-30] PiP 창의 재생/일시정지 단추를 사용자 의도로 받는다 ───
//   WebKit PiP 창의 단추는 페이지의 pause()/play() 를 거치지 않고 <video> 를 바로 멈추거나 튼다. 그래서
//   (1) PiP 에서 멈춤: `_wantsPlaying` 이 참으로 남아 무신호 정지 자가복구(recoverSilentlyPausedPane)가 3초 뒤
//       저절로 다시 재생했다(앱 창이 보이는 동안 — 멈춤 단추가 듣지 않는 것처럼 보였다).
//   (2) 앱에서 멈춘 뒤 PiP 에서 재생: 'playing' 리스너가 의도 없는 낡은 이벤트로 보고 버려, 재버퍼 보고·지연 보정·
//       웹식 따라잡기·가려진 창 정밀 타이머(bgTimersReconcile)가 모두 꺼진 채 재생했고 시청 집계도 '멈춤'에 남았다.
//   페이지가 시키지 않은 PiP 중 전이만 받는다 — 페이지 pause()·정지·파괴는 이벤트가 오기 전에 의도를 먼저 내리고,
//   페이지의 모든 video.play() 는 의도를 먼저 세우므로 아래 조건에 걸리지 않는다. MSE 재부착(복구) 중의 일시정지는
//   readyState 가 비어 있어 걸러진다. PiP 창을 X 로 닫을 때 WebKit 이 거는 일시정지도 닫은 직후 잠깐은 같은 단추로 본다.
//   바깥(시청 화면·멀티라이브)에는 'transportIntent' 로 알린다 — 앱 브리지 FORWARDED 밖이라 IPC 는 없고, 화면이 듣고
//   코디네이터(player_set_paused·multilive_set_paused)에 알릴 수 있다.
const PIP_LEAVE_GRACE_MS = 800;
let _pipLeftAt = 0;
function pipOwnsTransport() {
    return watchInPip() || (_pipLeftAt > 0 && monotonicNow() - _pipLeftAt < PIP_LEAVE_GRACE_MS);
}
function postTransportIntent(paused, deferred) {
    postToSwift('transportIntent', { paused: paused, source: 'pip', deferred: !!deferred });
}
function adoptPipPause() {
    if (!hls || !video.paused || video.ended || _suspended || !_wantsPlaying) return false;
    if (_recoveryInFlight || _resyncInFlight || video.readyState < 2 || !pipOwnsTransport()) return false;
    notePauseIntent();
    refreshWatchActivity();
    bgTimersReconcile();
    postTransportIntent(true, false);
    return true;
}
function adoptPipPlay() {
    if (!hls || video.paused || _wantsPlaying || !pipOwnsTransport()) return false;
    const hlsBefore = hls;
    if (_pauseParked) play();   // 일시정지가 재운 로더 — 여기서 깨우고 아래 평소 길로 간다
    else clearPausePark();
    if (hls !== hlsBefore) {
        // 오래 재운 로더는 깨우며 새로 실었다(RESUME_RELOAD) — 요소가 비워져 멈췄으니 여기서 첫 장 확인을 걸면 새 인스턴스의
        //   첫 재생(attemptFirstPlay)을 막는다. 첫 재생은 새 인스턴스가 맡는다(재생 의도는 loadSource 가 세웠다).
        refreshWatchActivity();
        bgTimersReconcile();
        postTransportIntent(false, false);
        return true;
    }
    if (_suspended) {
        // 로딩을 멈춘 패인(디코드 예산·메뉴 이탈)은 남은 버퍼만 흘리다 얼어붙는다 — 의도만 남기고 재개가 소유한다
        //   (play() 의 정지 갈래와 같은 규약). 바깥이 재개하면 resumeLoading 이 이어 튼다.
        _wantsPlayingBeforeSuspend = true;
        try { video.pause(); } catch (e) {}
        postTransportIntent(false, true);
        return true;
    }
    _wantsPlaying = true;
    _pausedWhileWantingPlayAt = 0;
    noteStartupPlayIntent();
    // 앱 단추의 play() 와 같은 첫 장 확인 — 합성된 첫 장이 'playStarted' 로 코디네이터를 재생 중으로 돌린다.
    armFrameConfirmation();
    refreshWatchActivity();
    bgTimersReconcile();
    postTransportIntent(false, false);
    return true;
}
video.addEventListener('pause', adoptPipPause);
// 'play' 는 'playing' 보다 먼저 온다 — 의도를 먼저 세워 두어야 'playing' 리스너가 이 재생을 받아들인다.
video.addEventListener('play', adoptPipPlay);
// [29차] PiP 로 들어가고 나올 때 영상이 다른 층으로 옮겨 가며 버린 합성 프레임은 디코더 부담이 아니다 — iframe 크기는
//   그대로라 ResizeObserver 가 보지 못해, 전환 직후 2초 창이 '버린 프레임 10%↑' 로 잡혀 PiP 에 들어가자마자 화질
//   상한이 한 단계 내려갈 수 있었다. 창 크기 변화와 같은 정착 규약(250ms)으로 표본만 버린다(캡은 그대로).
let _pipWasActive = false;
function notePipPresentation() {
    const inPip = watchInPip();
    if (_pipWasActive && !inPip) _pipLeftAt = monotonicNow();
    _pipWasActive = inPip;
    noteHostGeometryChange();
}
for (const event of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged']) {
    video.addEventListener(event, notePipPresentation);
}
