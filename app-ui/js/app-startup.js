// CView 메인 — 시작 화면 뒤 홈 불러오기·보조 창 첫 화면·cview:// 링크(app.js 에서 나눔, 2026-12-08).
import { isTauri } from './api.js';
import { splashStep } from './onboarding.js';
import { pages, AUX } from './app-state.js';
import { isLoggedIn, login } from './app-auth.js';
import { openLiveMenu, navigate, openChannelPage } from './app-nav.js';
import { openChannel, addToMultiLive } from './app-watch.js';

// 시작 로딩 화면이 홈 데이터를 기다리는 한도 — 네트워크가 느려도 이만큼 지나면 홈(스켈레톤)을 먼저 보여 주고
// 나머지는 홈이 스스로 채운다. 첫 화면 그림은 데이터가 온 뒤 조금만 더 기다린다(늦는 그림은 홈에서 떠오른다).
const STARTUP_DATA_MAX_MS = 8000;
const STARTUP_SLOW_MS = 3500;
const STARTUP_IMAGES_MAX_MS = 1500;
const STARTUP_LABELS = { following: '팔로잉 방송', popular: '인기 라이브', recent: '최근 시청' };

/** 앱 시작 — 홈의 첫 데이터(팔로잉·인기·최근 시청)와 첫 화면 썸네일이 준비될 때까지 로딩 화면에 진행을 보여 준다. */
async function loadHomeBehindSplash({ report = false } = {}) {
  const home = pages.home;
  const timeout = (ms) => new Promise((resolve) => setTimeout(() => resolve('timeout'), ms));
  // [56차 D] 시청 리포트로 시작하면 라이브 홈의 단계·네트워크 문구를 쓰지 않는다 — 리포트는 이 기기의 시청 기록을 모으는 일이라,
  //   예전엔 '인기 라이브 · 최근 시청' 45% 에 머물다 3.5초 뒤 '네트워크가 느려요'로 바뀌었다. 상한(8초)은 같다.
  if (report && home && isTauri) {
    splashStep('시청 리포트 불러오는 중…', 0.6);
    const slowReport = setTimeout(() => splashStep('시청 기록을 모으는 중이에요 — 조금만 기다려 주세요', 0.6), STARTUP_SLOW_MS);
    const r = await Promise.race([home.firstRender, timeout(STARTUP_DATA_MAX_MS)]);
    clearTimeout(slowReport);
    if (r !== 'timeout') splashStep('화면 그리는 중…', 0.9);
    return;
  }
  // 오프라인이면 기다릴 것이 없다 — 오프라인 배너와 홈의 실패 안내가 바로 보이게.
  if (!home || !isTauri || navigator.onLine === false) return;
  let pending = new Set(isLoggedIn() ? ['following', 'popular', 'recent'] : ['popular', 'recent']);
  let total = pending.size;
  let slow = false;
  let shown = 0.45; // 막대는 뒤로 가지 않는다(새 조회로 바뀌어 대기 항목이 다시 늘어도)
  const label = () => `${[...pending].map((k) => STARTUP_LABELS[k]).join(' · ')} 불러오는 중…`;
  const progress = () => (shown = Math.max(shown, 0.45 + 0.4 * ((total - pending.size) / total)));
  // [56차 D] 홈이 조회를 새로 시작하면(시작 중 로그인 만료 → 다시 조회) 대기 항목을 그 조회 기준으로 바꾼다 — 버려진 앞 조회의
  //   완료 알림은 홈(show)이 순번으로 걸러 보내지 않는다. 예전엔 앞 조회가 현재 조회의 진행률까지 올렸다.
  home.onLoadStart = (names) => {
    pending = new Set(names);
    total = pending.size || 1;
    splashStep(slow ? '네트워크가 느려요 — 조금만 기다려 주세요' : label(), progress());
  };
  home.onLoadStep = (name) => {
    if (!pending.delete(name)) return;
    if (pending.size) splashStep(slow ? '네트워크가 느려요 — 조금만 기다려 주세요' : label(), progress());
  };
  splashStep(label(), progress());
  const slowTimer = setTimeout(() => { slow = true; splashStep('네트워크가 느려요 — 조금만 기다려 주세요', progress()); }, STARTUP_SLOW_MS);
  const dataResult = await Promise.race([home.firstRender, timeout(STARTUP_DATA_MAX_MS)]);
  clearTimeout(slowTimer);
  home.onLoadStep = null;
  home.onLoadStart = null;
  if (dataResult === 'timeout') return;
  // 첫 화면에 보이는 썸네일 — 막 그린 홈 위에서 그림이 하나씩 떠오르지 않게 잠깐 더 기다린다.
  splashStep('화면 그리는 중…', 0.9);
  // 배치(크기·위치)가 정해진 뒤 고른다 — 두 프레임: 첫 프레임의 ResizeObserver 가 홈 맨 위 "방송 중인 팔로잉"의 접힌
  // 칸(칸 수에 맞춰 숨김)을 고친 뒤여야 한다. 한 프레임 뒤에 고르면 곧 숨겨질 칸의 아바타(lazy — 숨으면 받지 않는다)까지
  // 기다려 시작 화면이 그림 상한(1.5초)을 다 채웠다.
  // 고르기는 교차 관찰자의 첫 알림으로(home.aboveFoldImagesAsync) — 프레임 콜백에서 사각형을 읽으면 같은 프레임의 다른 쓰기 뒤라
  // 그 자리에서 레이아웃을 당길 때가 있었다(perf P01, 40차). 관찰자 알림은 레이아웃 뒤라 칸 숨김(첫 프레임의 크기 관찰)도 반영된다.
  // 알림이 늦으면(0.3초) 예전처럼 직접 재어 고른다 — 비워 두면 그림을 기다리지 않고 시작 화면을 걷어, 홈이 아직 떠오르는 중에
  // 보였다(WebKit live-following LF03·LF13 이 그 상태를 잡았다).
  // (감사 BO) 프레임이 멈춘 창(가려짐·최소화 — rAF 가 돌지 않음)에서는 두 프레임을 끝없이 기다려 시작 화면이 걷히지 않았다 — 0.3초 상한.
  // [55차 D] 상한이 먼저 끝나면 남은 프레임 예약을 걷는다 — 예전엔 복귀 뒤 첫 프레임에 끝난 대기의 두 번째 rAF 가 다시 걸렸다
  let rafId = 0;
  const doubleRaf = new Promise((r) => { rafId = requestAnimationFrame(() => { rafId = requestAnimationFrame(() => { rafId = 0; r(); }); }); });
  await Promise.race([doubleRaf, timeout(300)]);
  if (rafId) cancelAnimationFrame(rafId);
  const picked = await Promise.race([home.aboveFoldImagesAsync(), timeout(300)]);
  const images = (picked === 'timeout' ? home.aboveFoldImages() : picked).filter((img) => !img.complete);
  if (!images.length) return;
  // [56차 D] 고른 뒤 창을 줄여 칸이 '더 보기' 뒤로 숨으면(hidden) 그 그림은 기다리지 않는다 — 예전엔 고른 그림이 대기에 남아
  //   나머지가 다 준비돼도 상한(1.5초)을 채웠다. 숨김 속성만 보므로(레이아웃 읽기 없음) 대기 동안만 홈 본문을 관찰한다.
  const left = new Set(images);
  await new Promise((resolve) => {
    let timer = 0;
    let mo = null;
    const done = () => {
      clearTimeout(timer);
      mo?.disconnect();
      for (const img of images) { img.removeEventListener('load', settle); img.removeEventListener('error', settle); }
      resolve();
    };
    function settle(e) { left.delete(e.target); if (!left.size) done(); }
    for (const img of images) { img.addEventListener('load', settle); img.addEventListener('error', settle); }
    if (typeof MutationObserver === 'function') {
      mo = new MutationObserver(() => {
        for (const img of left) if (!img.isConnected || img.closest('[hidden]')) left.delete(img);
        if (!left.size) done();
      });
      mo.observe(home.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
    }
    timer = setTimeout(done, STARTUP_IMAGES_MAX_MS);
  });
}

/** 보조 창 첫 화면 (PLY-18·CHT-23·MUL-05·DAT-05). */
function openAuxWindow() {
  const q = new URLSearchParams(location.search);
  const channelId = q.get('channelId');
  if (AUX === 'player') { if (channelId) openChannel(channelId); else navigate('live', {}, { push: false }); }
  else if (AUX === 'chat') navigate('chat', channelId ? { channelId } : {}, { push: false });
  else if (AUX === 'multichat') navigate('multichat', {}, { push: false });
  else if (AUX === 'stats') navigate('stats', {}, { push: false });
}

/** `cview://` 링크 열기 — 원본 DeepLinkRouter.apply. */
const HUB_ROUTE = { 탐색: 'following', 시청: 'live', 멀티: 'multilive', 검색: 'search', 인기: 'popular', 카테고리: 'categories' };
function openDeepLink(p) {
  if (!p || !p.kind) return;
  switch (p.kind) {
    case 'live':
      if (p.mode === 'multi') addToMultiLive(p.channelId);
      else if (p.mode === 'chatonly') navigate('chat', { channelId: p.channelId });
      else openChannel(p.channelId);
      break;
    case 'channel': openChannelPage(p.channelId); break;
    case 'following': if (HUB_ROUTE[p.mode] === 'live') openLiveMenu(); else navigate(HUB_ROUTE[p.mode] || 'following'); break;
    case 'popular': navigate('popular', p.tab ? { tab: p.tab } : {}); break;
    case 'multilive': navigate('multilive'); break;
    case 'home': navigate('home'); break;
    case 'search': navigate('search', p.query ? { query: p.query } : {}); break;
    case 'clip': navigate('media', { kind: 'clip', id: p.uid }); break;
    case 'login': if (!isLoggedIn()) login(); break;
    default: break;
  }
}

export {
  loadHomeBehindSplash,
  openAuxWindow,
  openDeepLink,
};
