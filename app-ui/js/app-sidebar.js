// CView 메인 — 사이드바 그리기·아래 채널 목록·팔로잉 주기 갱신(app.js 에서 나눔, 2026-12-08).
import { api } from './api.js';
import { recentChannels } from './cards.js';
import { Sidebar } from './sidebar.js';
import { buildSidebarList, sidebarListKind, sidebarListNeeds } from './sidebar-lists.js';
import { LIVE_MODES } from './live-mode.js';
import { autoRefreshOn } from './prefs-effects.js';
import { pages, ROUTES, AUX } from './app-state.js';
import { isLoggedIn } from './app-auth.js';
import { current, openLiveMenu, navigate } from './app-nav.js';
import { closeFloatingOnSheet } from './app-escape.js';

let sidebar = null;

function renderNav() {
  sidebar = new Sidebar(document.querySelector('.sidebar'), { routes: ROUTES, onNavigate: (route) => (route === 'live' ? openLiveMenu() : navigate(route)) });
  closeFloatingOnSheet();
}

// 사이드바 아래 채널 목록 — 메뉴마다 다른 목록(sidebar-lists.js). 팔로잉은 Rust FollowingStore 가 60초 안의 결과를
// 재사용하므로 주기 호출이 가볍다. 인기·최근 본 채널은 그 목록을 쓰는 메뉴에 들어갈 때만 불러온다.
const SIDEBAR_FOLLOWING_MS = 120000;
// 갱신이 실패했으면(네트워크 끊김 등) 2분을 다 기다리지 않고 이 간격으로 다시 해 본다.
const SIDEBAR_FOLLOWING_RETRY_MS = 20000;
const SIDEBAR_EXTRA_MS = 60000;
let followingTimer = 0;
const sideData = { following: null, favorites: new Set(), popular: null, popularAt: 0, recent: null, recentAt: 0 };
let sideListSeq = 0;
function sidebarRoute() {
  return LIVE_MODES.includes(current) ? 'live' : current;
}
function paintSidebarList() {
  const multichatIds = new Set(((pages.multichat && pages.multichat.channels) || []).map((c) => c.channelId));
  sidebar.setList(buildSidebarList(sidebarRoute(), { ...sideData, multichatIds }));
}
/** 지금 메뉴의 목록을 바로 그리고, 그 목록에 필요한 인기·최근 기록이 없거나 오래됐으면 불러와 다시 그린다. */
async function refreshSidebarList() {
  paintSidebarList();
  const seq = ++sideListSeq;
  const need = sidebarListNeeds(sidebarListKind(sidebarRoute()));
  const now = Date.now();
  const jobs = [];
  if (need.popular && now - sideData.popularAt > SIDEBAR_EXTRA_MS) {
    jobs.push(api.popularLives(50, false).then((l) => { sideData.popular = l; sideData.popularAt = Date.now(); }).catch(() => {}));
  }
  // 최근 본 채널은 방금 본 채널이 바로 올라오게 메뉴에 들어올 때마다 다시 읽는다(로컬 DB라 가볍다).
  if (need.recent) {
    // 그새 지우기(RECENT_CLEARED_EVENT)나 새 조회가 있었으면 늦은 응답을 넣지 않는다 — 지운 기록이 사이드바에 되살아났다(40차 T-X07).
    jobs.push(api.recentChannels(20).then((l) => { if (seq !== sideListSeq) return; sideData.recent = l; sideData.recentAt = Date.now(); }).catch(() => {
      if (!sideData.recent) sideData.recent = recentChannels().map((r) => ({ ...r, lastWatched: r.at }));
    }));
  }
  if (!jobs.length) return;
  await Promise.all(jobs);
  if (seq === sideListSeq) paintSidebarList();
}
let sideFollowSeq = 0;
// 창이 가려졌거나 오프라인이라 미룬 갱신이 있는가 · 마지막으로 받으러 간 시각 — 다시 보이면(visibilitychange) 둘 중 하나면 한 번 받는다.
let sideFollowDeferred = false;
let sideFollowAt = 0;
// [55차 D] 마지막으로 받아 온(성공) 시각 — 잠자기 복귀·online 복구의 자동 갱신은 방금(복귀 처리에서) 받았으면 건너뛴다.
//   예전엔 한 번의 복귀에 visibilitychange·잠자기 감지·online 세 갈래가 각각 팔로잉·즐겨찾기를 다시 받았다.
let sideFollowOkAt = 0;
const SIDE_FOLLOW_FRESH_MS = 5000;
const refreshSidebarFollowingIfStale = () => { if (Date.now() - sideFollowOkAt > SIDE_FOLLOW_FRESH_MS) refreshSidebarFollowing(); };
async function refreshSidebarFollowing() {
  clearTimeout(followingTimer);
  const seq = ++sideFollowSeq;
  // 보조 창(?w=…)은 사이드바를 숨긴다(app.css :root[data-window] .sidebar) — 2분마다 팔로잉 목록을 받아 그릴 곳이 없다.
  if (AUX) return;
  // 가려진 창·오프라인에서는 받지 않고 표시만 해 둔다 — 예전엔 창을 내려 둔 채로도 2분마다(실패하면 20초마다) 받았다.
  // 주기 타이머도 멈춘다(다시 보이거나 online 복구가 다시 부른다).
  if (isLoggedIn() && (document.hidden || navigator.onLine === false)) {
    sideFollowDeferred = true;
    return;
  }
  sideFollowDeferred = false;
  sideFollowAt = Date.now();
  let failed = false;
  if (!isLoggedIn()) {
    sideData.following = null;
    sidebar.setLiveCount(null);
  } else {
    try {
      // 즐겨찾기 채널을 위로 (DAT-02) — 홈 등 기본 목록
      const [lives, favs] = await Promise.all([api.followingLives(false), api.favoritesList().catch(() => [])]);
      // 그 사이 로그아웃했거나 더 새 갱신이 시작됐으면 버린다 — 예전엔 로그아웃 직후 늦게 온 이전 계정 목록이
      // 로그아웃 상태 사이드바에 다시 그려져 다음 주기(2분)까지 남았다.
      if (seq !== sideFollowSeq || !isLoggedIn()) return;
      sideData.following = lives;
      sideData.favorites = new Set(favs.map((f) => f.channelId));
      sideFollowOkAt = Date.now();
    } catch {
      // 한 번 실패했다고(잠깐의 네트워크 끊김) 보던 목록을 지우지 않는다 — 예전엔 사이드바 팔로잉 목록과 개수가
      // 사라진 채 다음 주기(2분)까지, 네트워크가 돌아온 뒤에도 비어 있었다. 받은 적이 없을 때만 비운다.
      failed = true;
    }
    sidebar.setLiveCount(sideData.following ? sideData.following.length : null);
    // 홈 맨 위 "방송 중인 팔로잉"도 같은 주기로 고친다 — 바뀐 칸만(홈 전체를 다시 그리지 않아 깜박이지 않는다)
    if (!failed && sideData.following && pages.home) {
      try { pages.home.updateLiveFollowing(sideData.following, sideData.favorites); } catch (e) { console.warn('홈 팔로잉 갱신 실패', e); }
    }
  }
  paintSidebarList();
  // 여러 호출이 겹쳐도 주기 타이머는 하나만(예전엔 겹친 호출마다 타이머가 늘었다).
  clearTimeout(followingTimer);
  // [54차 D] 주기 갱신은 '목록 자동 새로고침'을 따른다 — 꺼도 2분마다 사이드바 숫자·홈 '방송 중인 팔로잉'이 바뀌었다(WCAG 2.2.2).
  //   실패 재시도(20초)는 복구라 그대로 둔다. 다시 켜면 자동 새로고침 주기(refreshCurrent)가 이 함수를 불러 주기를 되살린다.
  if (failed || autoRefreshOn()) followingTimer = setTimeout(refreshSidebarFollowing, failed ? SIDEBAR_FOLLOWING_RETRY_MS : SIDEBAR_FOLLOWING_MS);
}
if (!AUX) {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !sidebar) return;
    // [54차 D] 오래돼서 다시 받는 것은 자동 갱신이라 설정을 따른다(가려져 미룬 갱신은 그대로 받는다)
    if (sideFollowDeferred || (autoRefreshOn() && sideFollowAt && Date.now() - sideFollowAt >= SIDEBAR_FOLLOWING_MS)) refreshSidebarFollowing();
  });
}

/** 진행 중인 최근 시청 조회의 늦은 응답을 버린다(최근 기록 지우기 — app.js main). */
function bumpSideListSeq() { sideListSeq += 1; }

export {
  sidebar,
  renderNav,
  sideData,
  paintSidebarList,
  refreshSidebarList,
  refreshSidebarFollowingIfStale,
  refreshSidebarFollowing,
  bumpSideListSeq,
};
