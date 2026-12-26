// CView 메인 — 화면 이동·뒤로 가기 기록·초점 되돌리기·라이브 메뉴 보기 전환·새로고침(app.js 에서 나눔, 2026-12-08).
import { refreshSegmentGliders } from './motion.js';
import { syncHibernation } from './page-hibernate.js';
import { LIVE_MODES } from './live-mode.js';
import { saveWorkspace } from './workspace.js';
import { setMenuHidden } from './background-saver.js';
import { notePerfNavigate } from './perf-collector.js';
import { withRefreshVeil, cancelRefreshVeil } from './refresh-veil.js';
import { pages, viewer, AUX, insights } from './app-state.js';
import { sidebar, refreshSidebarList } from './app-sidebar.js';
import { mlAudioSuspended, audioOwner, setAudioOwner, setMultiLiveParked, syncWindowOcclusion, clearAudioOwner } from './app-audio.js';
import { isWatching, enterWatch, exitWatch, exitHiddenFullscreen, liveListHidden, keepTransient } from './app-watch.js';
import { ESC_LAYERS } from './app-escape.js';

/** 지금 화면 id — navigateTo 만 바꾼다(다른 파일은 읽기만). */
let current = null;
/** 다시보기·클립에 들어가기 전의 소리 주인 — 떠날 때 되돌린다(navigateTo). */
let ownerBeforeMedia = null;

// [56차 D] 시작 화면이 덮고 있는 동안 받은 화면 이동(⌘, · 메뉴 '설정' 등)은 바로 하지 않고 마지막 것 하나를 맡아 둔다 —
// 예전엔 뒤에서 설정으로 옮긴 뒤 시작 흐름의 홈 이동이 덮어, 같은 키를 다시 눌러야 했다. 고지를 물어야 하면 버린다.
let booting = true;
let bootNav = null;
let bootNavArrived = () => {};

// 사이드바 라이브 메뉴를 누르면 마지막으로 본 보기(라이브·멀티라이브)로 간다.
let lastLiveMode = 'live';
/** 라이브 메뉴로 들어가는 모든 길(사이드바·메뉴 막대·팔레트·허브 링크)이 같은 곳으로 — 마지막으로 본 보기. */
function openLiveMenu() {
  return navigate(lastLiveMode);
}

/**
 * 머리줄 [라이브 | 멀티라이브] 전환.
 * 멀티라이브 → 라이브: 포커스 레이아웃이면 메인 패인, 아니면 선택한 패인의 채널을 같은 세션 그대로(다시 연결 없이)
 * 라이브 무대에 올린다. 나머지 채널은 라이브 머리줄의 채널 고르기로 바꿔 본다.
 * 멀티라이브가 비어 있으면 예전처럼 라이브 화면(재생 중인 방송·이어 볼 채널)으로 간다.
 * 예전 시청 화면에서 보던 방송이 있으면 그 화면으로만 돌아간다(멀티라이브 패인으로 바꾸지 않는다).
 * 두 보기는 한 메뉴라 서로를 뒤로 가기 기록에 쌓지 않는다(⌘[ 는 라이브 메뉴 전의 화면으로).
 */
function switchLiveMode(mode) {
  if (mode === 'live' && current === 'multilive' && !isWatching() && !viewer.isPlaying) {
    const st = pages.multilive.state;
    const sessions = (st.sessions || []).filter((x) => x.slot != null);
    const mainId = (st.layout === 'focus' && st.focusMainId) || st.selectedId;
    const pick = sessions.find((x) => x.id === mainId) || sessions[0];
    if (pick) return enterWatch(pick.id, { push: false });
  }
  return navigate(mode, {}, { push: false });
}

// 내비게이션 스택 — 원본 AppRouter. 화면마다 파라미터(채널 ID 등)를 가진다.
const backStack = [];
let currentParams = {};
const BACK_MAX = 50;

/** 화면 안 요소에 있는 초점 — 뒤로 가기 기록에 남겨 돌아올 때 되돌린다. */
function focusInside(page) {
  const a = document.activeElement;
  return page && page.root && a && a !== page.root && page.root.contains(a) ? a : null;
}
/**
 * 화면을 옮긴 뒤 초점 — 뒤로 가기면 떠날 때 있던 요소로 되돌리고, 앞으로 가며 초점이 숨은 화면에 남았으면 새 화면 제목으로
 * 옮긴다. 예전엔 카드에서 Enter 로 채널을 열면 초점이 숨은 카드에 남았고, ⌘[ 로 돌아오면 초점이 body 로 떨어져 다음 Tab 이
 * 사이드바 맨 위부터였다(키보드로 쓰던 자리를 잃음).
 */
function settleFocus(before, target, fromPanel = false) {
  // fromPanel — 인사이트 패널에서 옮긴 것도(화면이 바뀌면 패널 내용을 새로 그려 누른 줄이 사라진다)
  const wasInPage = before && before !== document.body && (fromPanel || Object.values(pages).some((p) => p.root && p.root.contains(before)));
  requestAnimationFrame(() => {
    if (target && target.isConnected && !target.closest('[hidden]')) { target.focus({ preventScroll: true }); return; }
    const a = document.activeElement;
    // 같은 화면이 다른 모습으로 바뀌며(멀티라이브 → 라이브 단독 보기) CSS 로 숨은 단추도 떠난 것으로 본다
    if (a && a !== document.body && !a.closest('[hidden]') && (a !== before || (!fromPanel && a.getClientRects().length))) return; // 새 화면이 스스로 초점을 옮겼다(검색란 등)
    if (!wasInPage) return; // 사이드바·메뉴에서 옮긴 것 — 그 자리에 둔다
    const page = Object.values(pages).find((p) => p.root && !p.root.hidden && !p.root.closest('[hidden]'));
    const title = page && page.root.querySelector('.page-title, h1'); // [69차] 홈·채널·다시보기는 h1 만 있다
    if (!title) return;
    if (!title.hasAttribute('tabindex')) title.setAttribute('tabindex', '-1');
    title.focus({ preventScroll: true });
  });
}

async function navigate(route, params = {}, opts = {}) {
  if (booting && !opts.boot) {
    const splash = document.getElementById('splash');
    if (splash && !splash.classList.contains('leaving')) { bootNav = { route, params, opts }; bootNavArrived(); return; }
  }
  const before = document.activeElement;
  const fromPanel = Boolean(before?.closest?.('.insight-panel')); // 옮기는 동안 떨어져 나가니 먼저 본다
  await navigateTo(route, params, opts);
  settleFocus(before, opts.focus, fromPanel);
}

// 화면 이동 순번 — 기다리는 사이(멀티라이브로 돌아가며 무대 비우기) 다른 화면으로 옮겼으면 앞선 이동의 뒷일을 하지 않는다.
let navSeq = 0;
async function navigateTo(route, params = {}, { push = true, back = false } = {}) {
  // 예전 통계 진입점(메뉴 막대·팔레트·작업 공간)은 홈 리포트로 모은다. 보조 통계 창은 그대로 지원한다.
  if (route === 'stats' && AUX !== 'stats') { route = 'home'; params = { ...params, view: 'report' }; }
  // 인기 클립은 보관함에서 방송&클립 › 클립 탭으로 옮겼다 — 예전 경로(저장된 작업 공간·뒤로 가기 기록·옛 진입점)도 그리로.
  if (route === 'library' && params && params.tab === 'clips') { route = 'popular'; params = { tab: 'clips' }; }
  if (!pages[route]) return;
  notePerfNavigate(route); // [56차 D] 도는 전환 표본은 옮기기 전 화면까지로 끊어 보낸다(디버그 로그가 꺼져 있으면 비교 하나)
  const nav = ++navSeq;
  cancelRefreshVeil(); // 새로고침 덮개는 그 화면 것 — 옮기면 바로 걷는다
  // 같은 화면을 같은 값으로 다시 연 것이면 기록을 쌓지 않는다. 화면이 기록에 더 남기는 값(채널 화면의 탭 — routeParams)이
  // 있어도 새로 넘긴 값이 지금 값의 일부면 같은 화면이다 — 예전엔 뒤로 가기로 돌아온 채널을 아바타·말풍선으로 다시 열면
  // 기록이 하나 더 쌓여 ⌘[ 를 두 번 눌러야 했다.
  const now = current === route ? liveParams() : null;
  // 값 없이 같은 화면을 다시 연 것(사이드바·⌘1 로 지금 화면을 또 누름)도 같다 — 홈은 지금 보기(view)를, 방송&클립은
  // 아무것도 남기지 않아 예전엔 빈 값과 달라 보여 누를 때마다 기록이 쌓였고 ⌘[ 가 몇 번씩 제자리였다.
  const same = Boolean(now) && (JSON.stringify(currentParams) === JSON.stringify(params)
    || !Object.keys(params).length
    || Object.keys(params).every((k) => JSON.stringify(now[k]) === JSON.stringify(params[k])) && Object.keys(params).length > 0);
  if (push && current && !same) {
    // 초점 요소는 약한 참조로 — 목록을 다시 그려 떨어져 나간 요소(과 그 하위 트리)를 기록이 최대 50개까지 붙잡지 않게(39차 R06).
    const f = focusInside(pages[current]);
    backStack.push({ route: current, params: liveParams(), focus: f && typeof WeakRef === 'function' ? new WeakRef(f) : f });
    if (backStack.length > BACK_MAX) backStack.shift();
  }
  current = route;
  // 방송&클립은 고른 탭·기간을 스스로 기억한다 — 연 때의 탭·기간을 경로에 남기면 ⌘R·재연결·작업 공간 복원이 사용자가 바꾼 탭을 되돌렸다.
  currentParams = route === 'popular' ? {} : route === 'home' ? { view: params.view || pages.home.view } : params;
  if (route === 'multilive') keepTransient(); // 멀티라이브 화면에서 본 패인은 남긴다
  if (LIVE_MODES.includes(route)) lastLiveMode = route;
  sidebar.setActive(LIVE_MODES.includes(route) ? 'live' : route);
  refreshSidebarList();
  const watching = isWatching();
  if (insights) insights.show(route === 'live' && viewer && (viewer.isPlaying || watching) ? 'live' : route);
  // 보던 방송 — 보통 경로는 멀티라이브 단독 보기(무대 패인)다. 예전엔 예전 시청 화면(viewer)만 적어, 다음 실행의
  // '지난번에 보던 방송 · 이어 보기'가 거의 뜨지 않았다(그 화면은 멀티라이브가 가득 찼을 때만 쓴다).
  if (!AUX) saveWorkspace(route, currentParams, viewer && viewer.isPlaying ? viewer.channelId : (watching ? pages.multilive.watch?.session?.channelId || null : null));
  // 라이브 메뉴는 재생 중이면 시청 화면, 아니면 이어 볼 채널 목록이다.
  // 멀티라이브에 있는 채널을 라이브로 볼 때(시청 모드)는 멀티라이브 화면을 단독 무대로 보여 준다.
  const showViewer = route === 'live' && viewer.isPlaying;
  const showWatch = route === 'live' && !showViewer && watching;
  for (const [id, page] of Object.entries(pages)) {
    // 홈 안 리포트의 표시 여부는 HomePage가 고른다. 먼저 숨기면 같은 홈 안 이동에서도 스크롤이 초기화된다.
    if (id === 'stats' && page.embedded && route === 'home' && !showViewer) continue;
    page.root.hidden = showViewer || id !== (showWatch ? 'multilive' : route);
  }
  // 숨긴 화면 안의 요소가 전체 화면이면 풀어 준다 — 단독 보기 '영상+채팅 전체 화면'(⌃⌘F)에서 ⌘W·× 로 닫으면
  // 숨은 멀티라이브 화면이 전체 화면으로 남아 검은 화면만 보였다(시청 화면 viewer.close 는 이미 푼다).
  exitHiddenFullscreen(Object.values(pages).map((p) => p.root));
  // 무대 채널 칩 미리보기는 body 에 떠 있다 — 단축키로 다른 화면에 가면(마우스를 움직이지 않아) 닫히지 않고 새 화면 위에 남아
  // 미리보기 영상을 계속 받았다.
  if (pages.multilive?.root.hidden) {
    pages.multilive.chipPeek?.close();
    // [54차 D] 정보 칸의 사진 덮개(body, z 1000)도 — 남으면 새 화면을 가리고 Tab 을 사진 닫기 버튼으로 되돌렸다.
    document.querySelector('.mwi-lightbox:not(.closing)')?.dismiss?.();
  }
  // 숨은 탐색 페이지는 잠시 뒤 이미지 비트맵을 놓고, 보이게 된 페이지는 그리기 전에 되돌린다(page-hibernate.js).
  syncHibernation(pages);
  // 멀티라이브 화면 자체인가 — 라이브 단독 보기(showWatch)도 같은 화면을 쓰므로 그때는 멀티라이브 안내를 띄우지 않는다.
  if (pages.multilive) pages.multilive.onMultiRoute = route === 'multilive';
  refreshSegmentGliders(); // 숨어 있는 동안 고른 칸이 바뀐 세그먼트(전환 버튼 등)의 판을 제자리로
  syncWindowOcclusion(); // 멀티라이브 화면을 떠나면(잠시 뒤) 보이지 않는 패인 디코드를 멈추고, 돌아오면 바로 되돌린다
  if (showViewer) {
    setMenuHidden(viewer.player.iframe, false);
    viewer.reveal();
    setAudioOwner('live');
    setMultiLiveParked(true);
    return;
  }
  viewer.hide();
  if (route === 'media') {
    if (audioOwner !== 'media') { ownerBeforeMedia = audioOwner; setAudioOwner('media'); }
  } else if (audioOwner === 'media') {
    const back = ownerBeforeMedia;
    ownerBeforeMedia = null;
    clearAudioOwner(); // 같은 주인으로 돌아가도 소리 켜기가 다시 돌게
    if (back) setAudioOwner(back); else { viewer.suspendAudio(false); mlAudioSuspended(false); }
  }
  // 다른 메뉴로 옮겨 뒤에서 소리만 나는 라이브 시청 화면은 화질을 낮춰 보이지 않는 1080p 디코딩을 줄인다(PiP 중이면 그대로).
  if (viewer.isPlaying) setMenuHidden(viewer.player.iframe, true);
  if (showWatch) {
    setMultiLiveParked(false);
    setAudioOwner('multilive');
    pages.multilive.show();
    return;
  }
  if (route === 'multilive') {
    if (watching) {
      await exitWatch();
      // 무대를 비우는 사이 다른 화면(설정 등)으로 옮겼다 — 숨은 멀티라이브에 소리를 돌리거나 show() 로 다시 그리지 않는다
      // (예전엔 늦게 온 응답 뒤 설정 화면 뒤에서 멀티라이브가 소리를 가져가고 채팅을 되살렸다, 39차 R02). 무대 상태는 exitWatch 가 이미 반영했다.
      if (nav !== navSeq) return;
    }
    setMultiLiveParked(false);
    setAudioOwner('multilive');
    pages.multilive.reviveChatIfDropped();
  }
  // 파라미터는 받겠다고 표시한 화면(채널 상세 등)에만 넘긴다 — 목록 화면의 show(refresh) 와 겹치지 않게.
  if (pages[route].acceptsParams) pages[route].show(params, { back });
  else pages[route].show();
}

/** 뒤로 가기 (`⌘[`, 마우스 뒤로 버튼). 스택이 비면 홈. */
/** 지우기·초기화 확인 모달(confirm.js)이 떠 있는가 — 떠 있으면 뒤로 가지 않는다. 예전엔 ⌘[·마우스 뒤로가 화면만 바꾸고
 * 확인창과 기다리는 동작은 남았다(40차 T-D04). */
function confirmOpen() {
  // [65차] 확인 창뿐 아니라 모든 시트·명령 팔레트 — ⌘[·마우스 뒤로·메뉴 '뒤로'가 단축키·정보·프리셋 시트나 팔레트를 연 채 아래
  //   화면을 바꿔, 시트가 다른 화면 위에 남고 닫으면 숨은 화면으로 초점을 돌리려다 body 로 떨어졌다.
  return Boolean(document.querySelector(ESC_LAYERS));
}

function goBack() {
  const prev = backStack.pop();
  if (prev) navigate(prev.route, prev.params, { push: false, back: true, focus: prev.focus && typeof prev.focus.deref === 'function' ? prev.focus.deref() : prev.focus });
  // 보조 창은 자기 화면 하나로 열린다(기록 없음) — 비었을 때 홈으로 가면 채팅·통계 창이 사이드바 없는 홈이 되고 되돌아갈 길도
  // 없었다(마우스 뒤로 단추 한 번에). 보조 창 안에서 쌓인 기록(통계 → 채널 → 뒤로)은 그대로 돌아간다.
  else if (!AUX && current !== 'home') navigate('home', {}, { push: false });
}

function openChannelPage(channelId, tab = null) {
  if (channelId) navigate('channel', tab ? { channelId, tab } : { channelId });
}

// 영상이 주인공인 화면은 새로고침 덮개로 흐리지 않는다(다시 불러올 목록이 없고 영상 흐림은 무겁다).
const NO_REFRESH_VEIL = new Set(['multilive', 'multichat', 'media', 'chat']);
/** 지금 화면의 경로 인자 — 화면 안에서 바꾼 것(검색창에 새로 낸 검색어·고른 카테고리)을 덧씌운다. 예전엔 들어올 때의
 *  인자만 써서 ⌘R·네트워크 재연결·'다시 시도'·뒤로 가기가 검색어와 카테고리를 처음 값으로 되돌렸다. */
function liveParams() {
  const page = pages[current];
  return page && page.routeParams ? { ...currentParams, ...page.routeParams() } : currentParams;
}

/** 지금 화면을 다시 불러온다. `veil` 은 사용자가 직접 고른 새로고침(⌘R·메뉴·팔레트) — 로고 덮개(refresh-veil.js)를 띄운다.
 *  `refresh: false` 는 캐시가 아직 새것이면 그대로 쓰는 다시 부르기(네트워크 복구) — softReloadOk 인 화면에서만 쓴다. */
function reloadCurrent({ veil = false, refresh = true } = {}) {
  const page = pages[current];
  // 라이브 메뉴에서 무대·시청 화면이 앞에 있으면 뒤에 숨은 목록은 다시 불러오지 않는다.
  if (!page || liveListHidden()) return undefined;
  const run = () => (page.acceptsParams ? page.show({ ...liveParams(), refresh }) : page.show(refresh));
  return veil && !NO_REFRESH_VEIL.has(current) ? withRefreshVeil(page.root, run) : run();
}

/** 시작 흐름(app.js main)이 맡아 둔 화면 이동 상태를 바꾼다. */
function setBooting(v) { booting = v; }
function setBootNav(v) { bootNav = v; }
function setBootNavArrived(fn) { bootNavArrived = fn; }

export {
  current,
  bootNav,
  openLiveMenu,
  switchLiveMode,
  currentParams,
  navigate,
  navSeq,
  confirmOpen,
  goBack,
  openChannelPage,
  liveParams,
  reloadCurrent,
  setBooting,
  setBootNav,
  setBootNavArrived,
};
