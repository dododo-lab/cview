// CView 메인 — 소리 주인(라이브·멀티라이브·다시보기)·광고 소리·멀티라이브 접기·창 가림 디코드 정지(app.js 에서 나눔, 2026-12-08).
import { api } from './api.js';
import { setAdAudioHooks } from './ads.js';
import { pages, viewer, AUX } from './app-state.js';
import { onDataSaver } from './data-saver.js';

// 단독 라이브와 멀티라이브는 동시에 소리를 내지 않는다 — 마지막으로 연 쪽이 소리를 가진다.
// 멀티라이브 매니저(Rust)는 메인 창 것 하나뿐이다. 보조 창(플레이어·채팅·멀티채팅·통계)이 여기에 음소거·접기를
// 보내면 메인 창은 자기 소리 주인을 그대로 들고 있어 창을 닫아도 되돌리지 않았다(메인 멀티라이브가 계속 무음·정지).
const mlAudioSuspended = (on) => { if (!AUX) api.multiLiveSetAudioSuspended(on).catch(() => {}); };
let audioOwner = null;
function setAudioOwner(owner) {
  if (owner === audioOwner) return;
  audioOwner = owner;
  if (owner === 'live') {
    viewer.suspendAudio(false);
    mlAudioSuspended(true);
  } else if (owner === 'multilive') {
    viewer.suspendAudio(true);
    mlAudioSuspended(false);
  } else if (owner === 'media') {
    // 다시보기·클립을 보는 동안은 뒤의 라이브·멀티라이브 소리를 끈다 — 예전엔 광고 동안만 껐다가 다시보기가 시작되면 되살려
    // 두 소리가 함께 났다. 떠나면 앞의 주인으로 돌린다(navigateTo).
    viewer.suspendAudio(true);
    mlAudioSuspended(true);
  }
}


// 광고가 나오는 동안은 보던 방송 소리를 잠시 끄고, 끝나면 소리 주인 규칙대로 되돌린다.
// 광고가 나오는 영상 영역(target)의 소리는 ads.js 가 그 플레이어에서 따로 막는다 — 시청 화면 광고면 시청 화면은 건드리지 않는다.
setAdAudioHooks({
  hold(target) {
    if (target !== 'viewer') viewer.suspendAudio(true);
    mlAudioSuspended(true);
  },
  release(target) {
    if (target !== 'viewer') viewer.suspendAudio(audioOwner === 'multilive' || audioOwner === 'media');
    mlAudioSuspended(audioOwner === 'live' || audioOwner === 'media');
  },
});

let multiLiveParked = false;
function setMultiLiveParked(on) {
  if (AUX) return; // 메인 창 멀티라이브만 접는다(위 mlAudioSuspended 와 같은 까닭)
  const hasSessions = Boolean(pages.multilive && (pages.multilive.state.sessions || []).length);
  if (on && !hasSessions) return;
  if (on === multiLiveParked) return;
  multiLiveParked = on;
  // 보내지 못했으면 되돌린다 — 다음 접기·풀기가 '이미 그 상태'로 보고 건너뛰지 않게(40차 T-X14)
  api.multiLivePark(on).catch(() => { if (multiLiveParked === on) multiLiveParked = !on; });
}
// 창 가림 — 메인 창이 가려지면(최소화·다른 창 뒤·다른 Space, `document.hidden`) 선택·PiP·들리는 패인 밖의
// 멀티라이브 패인 디코드를 멈추고, 다시 보이면 바로 되돌린다(원본 창 가림 디코드 정지). 보이지 않는 패인을
// 계속 디코드하면 WebKit 웹 콘텐츠 프로세스 메모리가 가려진 시간만큼 쌓였다(5패인 27시간 190MB → 1.1~1.4GB).
// 창은 보여도 멀티라이브 화면을 떠나 다른 메뉴(홈·팔로잉·설정…)를 보는 동안도 같다 — 예전엔 보이지 않는 패인을 그대로
// 디코드해, 4패인을 뒤에 둔 채 홈을 보면 멀티라이브 화면을 볼 때와 거의 같은 CPU 를 썼다(사용률 측정 32.5 → 14.8,
// 코어 하나 = 100, tools/usage-bench). 소리는 이어진다 — 선택·들리는 패인은 계속 재생한다(화질 상한만, setOffscreen).
// 잠깐 다른 창·메뉴로 넘어갔다 오는 정도로는 멈추지 않게 조금 기다린다. 보조 창에는 멀티라이브가 없다.
const OCCLUDE_DELAY_MS = 5000;
// null — 아직 보낸 적 없음. 페이지를 다시 불러오면(웹 콘텐츠 복구 등) 매니저에 남은 가림 상태를 첫 값으로 덮는다.
let windowOccluded = null;
let occludeTimer = 0;
// [55차 R] 가림 명령은 한 번에 하나만 보낸다 — Rust 비동기 명령은 잠금을 얻은 순서로 적용돼, 5초 유예 끝의 true 와 곧바로
// 이은 false 가 뒤집히면 Rust 는 가림, 화면은 풀림으로 남아 돌아온 보조 패인 영상이 멎었다. 끝나면 최신 희망값이 다를 때만 잇는다.
let occludedConfirmed = null;
let occludedInFlight = false;
function flushWindowOccluded() {
  const on = windowOccluded;
  if (occludedInFlight || on === null || on === occludedConfirmed) return;
  occludedInFlight = true;
  api.multiLiveSetWindowOccluded(on).then(() => { occludedConfirmed = on; }, () => {
    occludedConfirmed = null;
    if (windowOccluded === on) windowOccluded = null;
  }).finally(() => { occludedInFlight = false; flushWindowOccluded(); });
}
function sendWindowOccluded(on) {
  if (on === windowOccluded) return;
  windowOccluded = on;
  // 계속 재생하는 패인(선택·들리는)은 보이지 않는 동안 화질 상한 — 나머지는 아래 명령으로 Rust 가 멈춘다.
  if (pages.multilive) pages.multilive.setOffscreen(on);
  flushWindowOccluded();
}
/**
 * 멈출 멀티라이브 패인이 화면 밖에 있나 — 패인이 있고, 창이 가려졌거나 멀티라이브(단독 보기 무대 포함) 화면이 숨었다.
 * 패인이 없으면 보낼 까닭이 없다(빈 멀티라이브로 메뉴를 옮길 때마다 명령이 나가지 않게).
 */
function multiLiveOffscreen() {
  const ml = pages.multilive;
  if (!ml || !(ml.state.sessions || []).length) return false;
  return document.hidden || ml.root.hidden;
}
/**
 * 화면 밖이 되면 OCCLUDE_DELAY_MS 뒤에 가림을, 화면에 돌아오면 바로 풀기를 보낸다. 화면 밖인 동안 다시 불려도
 * (다른 메뉴로 옮기기·창 숨김 토글·멀티라이브 상태 알림) 기다리던 타이머를 새로 걸지 않는다 — 처음 떠난 때부터 잰다.
 */
function syncWindowOcclusion() {
  // 화면 밖 상한을 기다리는 중이면 창 가림 여부로 지연을 다시 정한다(ml-pane-runtime refreshOffscreenCap).
  if (windowOccluded === true) pages.multilive?.refreshOffscreenCap?.();
  if (!multiLiveOffscreen()) {
    clearTimeout(occludeTimer);
    occludeTimer = 0;
    sendWindowOccluded(false);
    return;
  }
  if (windowOccluded === true || occludeTimer) return;
  occludeTimer = setTimeout(() => {
    occludeTimer = 0;
    if (multiLiveOffscreen()) sendWindowOccluded(true);
  }, OCCLUDE_DELAY_MS);
}
if (!AUX) {
  document.addEventListener('visibilitychange', syncWindowOcclusion);
  syncWindowOcclusion();
  onDataSaver(() => pages.multilive?.refreshOffscreenCap?.());
}

/** 소리 주인을 비운다 — 다음 setAudioOwner 가 같은 주인이어도 다시 돈다(app-nav·app-watch). */
function clearAudioOwner() { audioOwner = null; }

export {
  mlAudioSuspended,
  audioOwner,
  setAudioOwner,
  setMultiLiveParked,
  syncWindowOcclusion,
  clearAudioOwner,
};
