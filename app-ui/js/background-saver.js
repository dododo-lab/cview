// 백그라운드 절약 — 창이 오래 안 보이면(최소화·⌘H·완전히 가려짐) 재생 중인 모든 플레이어의
// 자동 화질에 낮은 높이 상한을 건다. 소리는 계속 나야 해서 재생은 멈추지 않고, 보이지 않는 1080p
// 디코딩만 줄인다(perf/baseline.md (f)). 다시 보이면 바로 상한을 푼다. "최고 화질 유지" 고정은 건드리지 않는다.
import { api } from './api.js';
import { dataSaverActive, singleLiveSaverActive, focusMainSaverActive } from './data-saver.js';

const HIDDEN_DELAY_MS = 15000;
const BACKGROUND_HEIGHT = 360;

// 메뉴를 옮겨 화면에서 빠진 플레이어(예: 멀티라이브를 보는 동안의 라이브 시청 화면) — 창이 다시 보여도 상한을 유지한다.
const menuHidden = new WeakSet();
// 멀티라이브 화면을 떠나(또는 창이 가려져) 보이지 않는 패인 — 소리 때문에 계속 재생하는 패인(선택·들리는)도 화면에는
// 없으니 낮은 높이 상한을 건다. 나머지 패인은 Rust 가 디코드를 멈춘다(app.js sendWindowOccluded). 창이 다시 보여도
// 멀티라이브 화면이 아니면 상한을 유지한다 — 시청 집계(setWatchSurfaceHidden)는 건드리지 않는다.
const offscreen = new WeakSet();
// 멀티라이브 패인(라이브 메뉴 단독 보기 무대로 올린 패인 포함 — 같은 저지연 버퍼·1080p 강제 높이) — 화면 밖 상한은
// 멀티라이브(ml-pane-runtime setOffscreen)가 혼자 늦춰서 건다. 창 15초 절약(windowSaving)은
// 이 패인을 건너뛴다 — 예전엔 16초 가림에서 15초에 메인 1080p→360p, 1초 뒤 360p→1080p 로 두 번 바꿔 얇은 저지연 버퍼가 바닥났다.
const mlPanes = new WeakSet();
/** 멀티라이브 패인 iframe 을 만들 때 등록한다(처음 가려지기 전에 — 15초 경로가 먼저 돌 수 있다). */
export function markMultiLivePane(iframe) { if (iframe) mlPanes.add(iframe); }

/** PiP 로 떠 있는 영상 — 메인 창에서 빠져도 사용자는 보고 있으니 상한을 걸지 않는다. */
function inPip(iframe) {
  try {
    const d = iframe.contentDocument;
    const v = d && d.getElementById('video');
    return !!v && (v.webkitPresentationMode === 'picture-in-picture' || d.pictureInPictureElement === v);
  } catch { return false; }
}

// 창이 15초 넘게 가려져 백그라운드 상한을 건 상태인가(installBackgroundSaver) — PiP 를 닫은 뒤 상한을 다시 계산할 때 쓴다.
let windowSaving = false;
/** PiP 전환 이벤트를 이미 단 영상. */
const pipHooked = new WeakSet();
/** PiP 요청이 거절되거나 조용히 실패했을 때 상한을 되돌릴 때까지 기다리는 시간. */
const PIP_SETTLE_MS = 2000;

/** 이 플레이어(iframe)에 지금 걸어야 할 백그라운드 상한 — PiP 면 0, 화면에서 빠졌거나 창이 오래 가려졌으면 낮은 높이. */
function capFor(iframe) {
  if (inPip(iframe)) return 0;
  return menuHidden.has(iframe) || offscreen.has(iframe) || (windowSaving && !mlPanes.has(iframe)) ? BACKGROUND_HEIGHT : 0;
}

function reapply(iframe) {
  if (!iframe || !iframe.isConnected) return;
  try { iframe.contentWindow?.setBackgroundSaver?.(capFor(iframe)); } catch { /* 준비 전 */ }
}

/**
 * PiP 로 들어가고 나올 때마다 상한을 다시 맞춘다(39차) — 예전엔 PiP 를 띄우며 상한을 풀기만 하고, 화면 밖 패인(다른 메뉴로 옮긴
 * 멀티라이브)의 PiP 창을 닫거나 PiP 요청이 거절돼도 되돌리지 않아 보이지 않는 패인이 상한 없이(1080p) 계속 디코딩했다.
 * 영상(플레이어 페이지가 새로 뜨면 새 영상)마다 한 번만 단다.
 */
function watchPip(iframe) {
  let v = null;
  try { v = iframe?.contentDocument?.getElementById('video'); } catch { return; }
  if (!v || pipHooked.has(v)) return;
  pipHooked.add(v);
  const again = () => reapply(iframe);
  for (const ev of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged']) v.addEventListener(ev, again);
}

/** PiP 로 띄우는 영상 — 보고 있는 영상이니 걸려 있던 백그라운드 상한을 바로 푼다(viewer-controls.js togglePipFor). */
export function releaseForPip(video) {
  try { video?.ownerDocument?.defaultView?.setBackgroundSaver?.(0); } catch { /* 준비 전 */ }
  let iframe = null;
  try { iframe = video?.ownerDocument?.defaultView?.frameElement || null; } catch { /* 다른 출처 */ }
  if (!iframe) return;
  watchPip(iframe);
  // 거절(표준 API)·조용한 실패(WebKit)는 전환 이벤트가 오지 않는다 — 잠시 뒤 PiP 가 아니면 지금 상태의 상한으로 되돌린다.
  setTimeout(() => { if (!inPip(iframe)) reapply(iframe); }, PIP_SETTLE_MS);
}

/** 화면에서 빠진 플레이어에 백그라운드 상한을 바로 건다/푼다(PiP 중이면 걸지 않는다). */
export function setMenuHidden(iframe, on) {
  if (!iframe) return;
  if (on) menuHidden.add(iframe); else menuHidden.delete(iframe);
  if (on) watchPip(iframe);
  // [65차] 풀 때도 창이 오래 가려진 상한(windowSaving)·다른 이유는 지킨다 — 예전엔 0 으로 풀어 가려진 창에서 1080p 로 돌아갔다.
  const cap = capFor(iframe);
  try { iframe.contentWindow?.setBackgroundSaver?.(cap); } catch { /* 준비 전 */ }
  // 치지직 시청 집계 — 페이지가 화면 표시가 끝난 뒤 숨김 여부를 다시 본다(PiP 여부도 페이지가 본다).
  try { iframe.contentWindow?.setWatchSurfaceHidden?.(on); } catch { /* 준비 전 */ }
}

/** 멀티라이브 패인을 화면 밖으로(`on`) / 다시 화면으로 — 상한만 걸고 푼다(PiP 로 띄운 패인은 걸지 않는다). */
export function setPaneOffscreen(iframe, on) {
  if (!iframe) return;
  if (on) offscreen.add(iframe); else offscreen.delete(iframe);
  if (on) watchPip(iframe);
  // [65차] 풀 때도 창이 오래 가려진 상한(windowSaving)·다른 이유는 지킨다 — 예전엔 0 으로 풀어 가려진 창에서 1080p 로 돌아갔다.
  const cap = capFor(iframe);
  try { iframe.contentWindow?.setBackgroundSaver?.(cap); } catch { /* 준비 전 */ }
}

/**
 * 상한을 걸고 풀 플레이어. 걸 때(height > 0)는 PiP 영상을 빼고, 풀 때는 PiP 영상도 넣는다 —
 * 상한이 걸린 뒤 PiP 로 띄운 영상은 예전엔 풀 때도 빠져 360p 에 묶여 있었다.
 */
function players(release = false) {
  const out = [];
  for (const f of document.querySelectorAll('iframe')) {
    if (menuHidden.has(f) || offscreen.has(f) || mlPanes.has(f) || (!release && inPip(f))) continue;
    try {
      const w = f.contentWindow;
      if (w && typeof w.setBackgroundSaver === 'function') out.push(w);
    } catch { /* 다른 출처 */ }
  }
  return out;
}

export function installBackgroundSaver() {
  let timer = null;
  let applied = false;
  const apply = (height) => {
    windowSaving = height > 0;
    for (const w of players(height === 0)) {
      try { w.setBackgroundSaver(height); } catch { /* 페이지가 아직 준비 전 */ }
    }
    // 채팅도 — 가려진 동안은 핑을 늦추고 새 채팅을 1초씩 모아 받는다(Rust chat_set_background_all). 화면은 보이지 않으니
    // 줄마다 바로 그릴 까닭이 없다. 보이면 곧바로 되돌린다(모아 둔 줄은 그때 한꺼번에 온다).
    if (window.__TAURI__) api.chatSetBackgroundAll(height > 0).catch(() => {});
  };
  const arm = () => { timer = setTimeout(() => { applied = true; apply(BACKGROUND_HEIGHT); }, HIDDEN_DELAY_MS); };
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (document.hidden) {
      arm();
    } else if (applied) {
      applied = false;
      apply(0);
    }
  });
  // 시작할 때 한 번 맞춘다(37차). Rust 는 창마다 백그라운드 표시를 기억하는데(chat_set_background_all) 페이지를 다시 불러와도
  // (멈춤 감시 ui_watchdog 의 되살리기·WebKit 웹 콘텐츠 프로세스 종료 뒤 자동 다시 불러오기) 지우지 않는다 — 가려진 지 15초 넘어
  // 백그라운드였던 창이 다시 불러온 뒤 보이면 새 페이지는 applied 가 거짓이라 풀지 않아, 보이는 창의 채팅(다시 연결한 세션 포함)이
  // 계속 1초 묶음·느린 핑으로 남았다. 숨은 채 다시 불러온 페이지는 visibilitychange 가 오지 않아 15초 예약도 걸지 않았다.
  // 숨은 채 시작해도 먼저 푼다 — 15초 안에 다시 보이면 applied 가 거짓이라 visibilitychange 가 풀지 않아, 옛 페이지가 남긴
  // 백그라운드 표시가 보이는 창에 그대로 남았다(37차 검토). 숨은 채면 이어서 15초 예약을 건다(그 뒤 다시 백그라운드로).
  if (window.__TAURI__) api.chatSetBackgroundAll(false).catch(() => {});
  if (document.hidden) arm();
  // 상한을 건 뒤에 문서를 다 읽은 플레이어(새로 연 패인·다시 불러온 플레이어)도 같은 상한을 받게 한다(40차) — apply() 는 그 순간의
  // 플레이어에만 걸고, 플레이어는 시작할 때 데이터 절약 표시만 읽어, 창 절약 중 늦게 뜬 플레이어는 상한 없이(1080p) 돌았다.
  // iframe 의 load 는 버블되지 않아 잡는 단계로 받는다. 걸 상한이 없으면 아무것도 하지 않는다.
  document.addEventListener('load', (e) => {
    const f = e.target;
    if (f instanceof HTMLIFrameElement && capFor(f) > 0) reapply(f);
  }, true);
}

// ── 데이터 절약(data-saver.js) — 영상 화질 상한. 백그라운드 상한과 따로 들고 플레이어가 둘 중 작은 쪽을 쓴다(player.html). ──
/** 데이터 절약 중 화질 상한 — 시청 화면은 720p, 그 밖(멀티라이브 패인·보조 플레이어)은 480p. */
export const DATA_SAVER_VIEWER_HEIGHT = 720;
export const DATA_SAVER_PANE_HEIGHT = 480;

// 한 iframe이 단독 시청·포커스 메인·보조 화면을 오간다. 단독 시청의 수동 화질은 메인으로 넘기지 않는다.
export function setLiveRole(iframe, role) {
  if (!iframe || (iframe.dataset.liveRole || '') === role) return;
  if (role) iframe.dataset.liveRole = role;
  else delete iframe.dataset.liveRole;
  applyPlayerSaver(iframe, dataSaverActive());
}

function applyPlayerSaver(iframe, on) {
  const role = iframe.dataset.liveRole;
  const single = role === 'single';
  const viewer = iframe.id === 'player-frame' || single;
  const capped = single ? singleLiveSaverActive() : role === 'focus' ? focusMainSaverActive() : on;
  const height = capped ? (viewer ? DATA_SAVER_VIEWER_HEIGHT : DATA_SAVER_PANE_HEIGHT) : 0;
  // 플레이어가 아직 준비되지 않았거나 문서를 다시 읽을 때도 첫 조각부터 같은 상한으로 시작한다.
  if (role) iframe.dataset.liveSaverHeight = String(height);
  else if (iframe.hasAttribute('data-live-saver-height')) delete iframe.dataset.liveSaverHeight;
  try { iframe.contentWindow?.setDataSaverCap?.(height, single); } catch { /* 다른 출처·준비 전 */ }
}

/** 지금 있는 모든 플레이어에 데이터 절약 상한을 건다/푼다. 새로 뜨는 플레이어는 시작할 때 부모 문서의 표시를 읽는다. */
export function applyDataSaverToPlayers(on) {
  for (const f of document.querySelectorAll('iframe')) {
    applyPlayerSaver(f, on);
  }
}
