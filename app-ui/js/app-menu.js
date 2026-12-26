// CView 메인 — 앱 메뉴 동작(MENU_ACTIONS)·단축키·화면 크기·오프라인·잠자기 복귀(app.js 에서 나눔, 2026-12-08).
import { api, listen, isTauri } from './api.js';
import { toast } from './dom.js';
import { showShortcuts, showAbout, showUpdateCheck } from './app-sheets.js';
import { setTheme, resolvedTheme } from './theme.js';
import { chatPrefs, updateChatPrefs } from './chat-prefs.js';
import { showWelcome } from './onboarding.js';
import { showNoticeReview, showLicenses, openProjectLink, noticeOpen } from './notice.js';
import { HUBS, hubFlash } from './workspace.js';
import { cancelPendingChatRecovery, deferWakeChatRecovery, reconnectFailedChats, reconnectChatsAfterWake } from './chat.js';
import { IS_WINDOWS } from './platform.js';
import { syncTray } from './tray-state.js';
import { pages, viewer, AUX } from './app-state.js';
import { login, isLoggedIn } from './app-auth.js';
import { sidebar, refreshSidebarFollowingIfStale } from './app-sidebar.js';
import { current, openLiveMenu, navigate, goBack, confirmOpen, reloadCurrent } from './app-nav.js';
import { isWatching, activeWatch, closeWatch } from './app-watch.js';
import { togglePalette } from './app-input.js';
import { friendlyError } from './cards.js';

// ── 메뉴·단축키·정보·오프라인 (SYS-01·02·03·09·12) ─────────────────
/** 메뉴 막대와 같은 재생 대상 고르기(메인 창 시작 때 채움) — 앱 메뉴의 재생 동작이 다시보기·멀티라이브 그리드에서도 듣게. */
let playbackFallback = null;

function activeChat() {
  if (viewer.isOpen) return viewer.chat;
  if (current === 'multilive' || activeWatch()) return pages.multilive.chat;
  if (current === 'chat' && pages.chat) return pages.chat.chat; // 채팅만 보기·채팅 창 — ⇧⌘K 지우기·다시 연결
  return null;
}

const noPlayback = () => toast('재생 중인 방송이 없습니다');
const MENU_ACTIONS = {
  'nav-home': () => navigate('home'),
  'nav-following': () => navigate('following'),
  'nav-popular': () => navigate('popular'),
  'nav-multilive': () => navigate('multilive'),
  'nav-live': () => openLiveMenu(),
  'nav-library': () => navigate('library'),
  'nav-categories': () => navigate('categories'),
  'nav-multichat': () => navigate('multichat'),
  search: () => navigate('search'),
  palette: () => togglePalette(),
  back: () => { if (!confirmOpen()) goBack(); },
  refresh: () => reloadCurrent({ veil: true }),
  'toggle-sidebar': () => { if (!AUX) sidebar.toggle(); },
  'theme-toggle': () => setTheme(resolvedTheme() === 'dark' ? 'light' : 'dark'),
  'zoom-in': () => zoomStep(1),
  'zoom-out': () => zoomStep(-1),
  'zoom-reset': () => zoomStep(0),
  settings: () => navigate('settings'),
  about: () => showAbout(),
  'check-update': () => showUpdateCheck(),
  shortcuts: () => showShortcuts(),
  'report-issue': () => api.openExternal('https://github.com/dododo-lab/cview-rust/issues').catch((e) => toast(friendlyError(e))),
  'notification-settings': () => api.openNotificationSettings().catch((e) => toast(friendlyError(e))),
  'open-logs': async () => { try { const i = await api.appInfo(); await api.revealPath(i.dataDir); } catch (e) { toast(friendlyError(e)); } },
  // 시청 화면·단독 보기가 아니면(다시보기·멀티라이브 그리드) 메뉴 막대와 같은 대상으로 — 예전엔 다시보기에서 재생 메뉴
  // (재생/일시정지·음소거·⌥⌘P PiP)가 아무 일도 하지 않거나 '재생 중인 방송이 없습니다'만 띄웠다.
  'play-pause': () => {
    if (viewer.isOpen) viewer.controls.togglePlay();
    else if (activeWatch()) activeWatch().togglePlay();
    else playbackFallback?.('play-pause');
  },
  // 메뉴 막대·알림 영역 메뉴의 '음소거'도 여기로 온다 — 바뀐 상태를 아이콘 메뉴에 바로 알린다.
  mute: () => {
    if (viewer.isOpen) viewer.toggleMute();
    else if (activeWatch()) activeWatch().toggleMute();
    else { playbackFallback?.('mute'); return; }
    syncTray();
  },
  // 대상이 없으면 알린다 — 메뉴 항목이 늘 켜져 있어, 예전엔 눌러도 아무 일 없이 끝났다(PiP 만 알렸다).
  'go-live': () => (viewer.isOpen ? viewer.controls.goLive() : activeWatch() ? activeWatch().goLive() : noPlayback()),
  screenshot: () => (activeWatch() ? activeWatch().screenshot() : viewer.isPlaying ? viewer.controls.screenshot() : noPlayback()),
  bookmark: () => (activeWatch() ? activeWatch().bookmark() : viewer.isPlaying ? viewer.controls.bookmark() : noPlayback()),
  'window-player': async () => {
    // [65차] 플레이어 창(?w=player)에서는 빈 새 창만 연다 — 아래 '보던 방송을 새 창으로 옮기기'를 따르면 viewer.close() →
    //   onViewerClosed 가 이 창을 닫고 같은 채널로 기본 크기 창을 다시 열어, ⌘N(새 플레이어 창)이 보던 창을 닫는 셈이었다.
    if (AUX === 'player') { api.windowOpen('player').catch((er) => toast(friendlyError(er))); return; }
    const w = activeWatch();
    if (w && w.channelId) {
      // 단독 보기의 채널을 새 창으로 — 새 창이 열린 뒤 이 창에서는 닫는다(열기 실패 시 보던 방송 유지).
      const id = w.channelId;
      try {
        await api.windowOpen('player', { channelId: id });
        await closeWatch({ remove: true, undo: false });
      } catch (er) { toast(friendlyError(er)); }
    } else if (viewer.isPlaying) {
      // 녹화 마무리·정지를 끝낸 뒤 새 창을 연다 — 기다리지 않으면 늦은 playerStop 이 새 창의 재생을 멈출 수 있다.
      const id = viewer.channelId;
      await viewer.close();
      api.windowOpen('player', { channelId: id }).catch((er) => toast(friendlyError(er)));
    } else api.windowOpen('player').catch((er) => toast(friendlyError(er)));
  },
  'window-chat': () => {
    const id = viewer.isOpen ? viewer.channelId : (activeWatch()?.channelId || (current === 'chat' ? pages.chat.channelId : null));
    api.windowOpen('chat', id ? { channelId: id } : null).catch((er) => toast(friendlyError(er)));
  },
  'window-multichat': () => api.windowOpen('multichat').catch((er) => toast(friendlyError(er))),
  'window-stats': () => api.windowOpen('stats').catch((er) => toast(friendlyError(er))),
  pip: () => {
    const w = activeWatch();
    if (w) w.togglePip();
    else if (viewer.isPlaying) viewer.controls.togglePip();
    else if (playbackFallback) playbackFallback('pip');
    else toast('재생 중인 방송이 없습니다');
  },
  welcome: () => showWelcome({ force: true, onLogin: isLoggedIn() ? null : login }), // [69차] 로그인돼 있으면 '지금 로그인' 없이
  // 도움말 › 프로젝트 — 이용 고지·오픈소스 라이선스는 시트, 문의는 메일 앱, 저장소는 기본 브라우저(notice.js).
  notice: () => showNoticeReview(),
  licenses: () => showLicenses(),
  contact: () => openProjectLink('contact'),
  'github-repo': () => openProjectLink('repo'),
  fullscreen: () => {
    if (viewer.isOpen) viewer.controls.fullscreen(false);
    else if (activeWatch()) activeWatch().fullscreen(false);
    else if (current === 'media' && pages.media?.video) pages.media.toggleFullscreen?.();
    else noPlayback();
  },
  'fullscreen-chat': () => (viewer.isOpen ? viewer.controls.fullscreen(true) : activeWatch() ? activeWatch().fullscreen(true) : noPlayback()),
  // 보조 창(채팅·멀티채팅·통계, 방송 없는 플레이어 창)은 닫을 시청 화면이 없으면 창을 닫는다 — ⌘W 를 이 메뉴가 가져가서
  // 예전엔 이 창들을 단축키로 닫을 수 없었다.
  'close-viewer': () => (viewer.isOpen ? viewer.close() : activeWatch() ? closeWatch() : AUX && api.windowCloseSelf().catch(() => {})),
  // 멀티채팅(화면·창)은 모든 채널 채팅을 지운다 — 예전엔 대상이 없어 ⇧⌘K 가 아무 일도 안 했다(감사 UX-C12)
  'chat-clear': () => {
    if (current === 'multichat' && pages.multichat) {
      if (pages.multichat.clearAllByUser) pages.multichat.clearAllByUser();
      else {
        const mc = pages.multichat;
        for (const c of mc.channels || []) c.panel?.clear(true);
        if (mc.layout === 'merged' && mc.mergedList) { mc.lines?.reset?.(); mc.mergedList.innerHTML = '<div class="empty">채팅을 지웠습니다</div>'; }
      }
      return;
    }
    if (current === 'multilive' && !isWatching() && pages.multilive?.mergedChat?.on) {
      pages.multilive.mergedChat.clearAllByUser?.();
      return;
    }
    const c = activeChat();
    if (c) c.clear(true); else toast('열린 채팅이 없습니다');
  },
  'chat-reconnect': () => {
    if (current === 'multichat' && pages.multichat) { pages.multichat.reconnectAll?.(); return; }
    if (current === 'multilive' && !isWatching() && pages.multilive?.mergedChat?.on) { pages.multilive.mergedChat.reconnectAll?.(); return; }
    const c = activeChat();
    if (c) c.reconnect(); else toast('열린 채팅이 없습니다');
  },
  'chat-autoscroll': () => {
    const on = !chatPrefs().autoScroll;
    updateChatPrefs({ autoScroll: on });
    toast(on ? '자동 스크롤을 켰습니다' : '자동 스크롤을 껐습니다', 1200);
  },
};

/** 화면 크기 한 단계(메뉴·단축키) — 저장·모든 창 적용은 Rust, 화면은 설정 변경 알림으로 따라온다. */
async function zoomStep(dir) {
  if (!isTauri) return;
  try {
    // 모든 창의 화면(썸네일 배율·설정 슬라이더)은 Rust 가 보내는 settings://appearance 로 따라온다.
    const settings = await api.uiZoomStep(dir);
    const scale = Number(settings && settings.appearance && settings.appearance.uiScale) || 1;
    toast(`화면 크기 ${Math.round(scale * 100)}%`, 1200);
  } catch (e) { toast(friendlyError(e)); }
}

// 보조 창(?w=…)은 사이드바 없이 한 화면만 그린다 — 화면 이동 메뉴·단축키를 그 창에서 따르면 채팅·통계 창이 사이드바 없는
// 홈이나(보조 창은 멀티라이브를 그리지 않아) 빈 멀티라이브로 바뀌고, 그 화면의 단추가 메인 창 멀티라이브를 바꿨다.
// 이 동작들은 메인 창을 앞으로 가져와 그 창에서 연다.
const MAIN_ROUTE_ACTIONS = {
  'nav-home': 'home', 'nav-following': 'following', 'nav-popular': 'popular', 'nav-multilive': 'multilive',
  'nav-live': 'live', 'nav-library': 'library', 'nav-categories': 'categories', 'nav-multichat': 'multichat',
  search: 'search', settings: 'settings',
};
function openInMainWindow(route, params = {}) {
  api.trayControl({ kind: 'open-route', route, params }).catch((e) => toast(friendlyError(e)));
}
/** 화면 이동 — 보조 창이면 메인 창에서(명령 팔레트도 같은 규칙, MAIN_ROUTE_ACTIONS 참고). */
function goRoute(route, params = {}) {
  // [65차] 통계 창의 통계 항목(팔레트 '데이터 관리 · 백업'·'시청 리포트')은 그 창 안에서 탭만 바꾼다 — 예전엔 메인 창이 앞으로
  //   튀어나와 홈 리포트로 바뀌고, 보던 통계 창은 그대로 남았다.
  if (AUX && !(AUX === 'stats' && route === 'stats')) openInMainWindow(route, params); else navigate(route, params);
}

function installMenuAndShortcuts() {
  // 메뉴 이벤트는 모든 창에 간다 — 앞에 있는 창만 실행한다.
  listen('menu://action', (p) => {
    const run = p && MENU_ACTIONS[p.id];
    // 처음 실행 고지가 떠 있는 동안은 메뉴 막대 동작도 받지 않는다(동의 전에 앱을 쓰지 않게).
    if (!run || !document.hasFocus() || noticeOpen()) return;
    if (AUX && MAIN_ROUTE_ACTIONS[p.id]) { openInMainWindow(MAIN_ROUTE_ACTIONS[p.id]); return; }
    run();
  });
  // 메뉴가 없는 환경(브라우저 미리보기 등)과 ⌘/ 보조.
  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    if (e.altKey && e.metaKey) {
      const hub = HUBS.find(([k]) => e.code === `Digit${k}`);
      if (hub) {
        e.preventDefault();
        if (AUX) { openInMainWindow(hub[1]); return; }
        if (hub[1] === 'live') openLiveMenu(); else navigate(hub[1]);
        hubFlash(hub[2]);
        return;
      }
    }
    // 화면 크기 — macOS 는 메뉴 단축키가 먼저 가져간다. 메뉴 막대가 없는 Windows 는 여기서.
    if (IS_WINDOWS && !e.altKey && (e.key === '+' || (!e.shiftKey && ['=', '-', '0'].includes(e.key)))) {
      e.preventDefault(); zoomStep(e.key === '0' ? 0 : e.key === '-' ? -1 : 1); return;
    }
    if (e.key === '/') { e.preventDefault(); showShortcuts(); }
    else if (e.key === ',') { e.preventDefault(); if (AUX) openInMainWindow('settings'); else navigate('settings'); }
  });
  // 오프라인 배너 (SYS-12)
  const banner = document.createElement('div');
  banner.className = 'offline-banner';
  banner.innerHTML = '<span>오프라인입니다 — 네트워크가 돌아오면 자동으로 다시 불러옵니다</span>';
  // 띠가 떠 있는 동안 .content 에 is-offline — 화면·인사이트를 띠 아래로 내린다(CSS). :has() 로 하면 WebKit 이 띠를 걷은 뒤
  //   화면 위치를 다시 계산하지 않아 34px 내려간 채 남았다.
  const content = document.querySelector('.content');
  const setOffline = (on) => { banner.hidden = !on; content.classList.toggle('is-offline', on); };
  content.prepend(banner);
  setOffline(navigator.onLine === false);
  window.addEventListener('offline', () => {
    setOffline(true);
    if (isTauri && !AUX) api.playerNetworkPath(false).catch(() => {});
  });
  // 잠자기 복귀 — 시계가 크게 건너뛰면(타이머는 잠자는 동안 멈춘다) 재생·채팅을 점검한다. 창이 가려져 타이머가 느려지는
  // 경우(백그라운드 절약)와 구별하려고 문턱을 넉넉히 둔다(잘못 알아채도 점검만 하고, 멀쩡한 재생은 건드리지 않는다).
  if (isTauri && !AUX) {
    let lastTick = Date.now();
    setInterval(() => {
      const now = Date.now();
      const gap = now - lastTick;
      lastTick = now;
      if (gap < WAKE_GAP_MS) return;
      console.info(`[app] 잠자기 복귀 추정(${Math.round(gap / 1000)}초 건너뜀) — 재생·채팅 점검`);
      // 네트워크가 먼저 돌아오도록 잠깐 기다린 뒤 — 깨자마자는 DNS·Wi-Fi 가 아직이다.
      setTimeout(() => {
        if (navigator.onLine === false) { // online 이벤트 쪽이 복구한다
          if (gap >= WAKE_CHAT_GAP_MS) deferWakeChatRecovery();
          return;
        }
        api.playerSystemWake().catch(() => {});
        if (gap >= WAKE_CHAT_GAP_MS) reconnectChatsAfterWake(); else reconnectFailedChats();
        refreshSidebarFollowingIfStale();
      }, ONLINE_SETTLE_MS);
    }, 10 * 1000);
  }
  // 네트워크가 흔들리면(VPN·Wi-Fi 전환) online 이 짧은 간격으로 여러 번 온다 — 복구 작업은 잠잠해진 뒤 한 번만.
  let onlineTimer = 0;
  let chatTimer = 0;
  const cancelRecovery = () => {
    clearTimeout(onlineTimer);
    onlineTimer = 0;
    clearTimeout(chatTimer);
    cancelPendingChatRecovery();
  };
  window.addEventListener('offline', cancelRecovery);
  // 회선만 바뀌면 WebKit의 online이 오지 않는다. Rust가 기존 소켓과 플레이어를 깨우므로
  // 여기서는 연결을 시작하지 못한 채팅만 보완하고 일반 복구 알림·목록 갱신은 생략한다.
  window.addEventListener('cview:path-change', ({ detail }) => {
    if (!detail?.online) { cancelRecovery(); return; }
    if (onlineTimer) return;
    clearTimeout(chatTimer);
    chatTimer = setTimeout(() => {
      if (navigator.onLine !== false) reconnectFailedChats();
    }, ONLINE_SETTLE_MS);
  });
  window.addEventListener('online', () => {
    setOffline(false);
    clearTimeout(chatTimer);
    clearTimeout(onlineTimer);
    onlineTimer = setTimeout(() => {
      onlineTimer = 0;
      if (navigator.onLine === false) return;
      // 플레이어 재연결도 잠잠해진 뒤 한 번 — 예전엔 online 이 오자마자 보내, VPN·Wi-Fi 가 흔들리는 동안(DNS 가 덜 돌아옴)
      // 모든 패인이 함께 재연결을 시도해 시도를 같이 날렸다.
      // [66차] 재연결 알림·플레이어 경로 알림은 창 하나에서만(보조 창은 앞에 있을 때만), 그리고 곧 '네트워크가 돌아와 … 다시
      //   연결합니다'(멀티라이브 오류 패인·시작에 실패한 시청)가 뜰 화면이면 일반 알림을 건너뛴다 — 예전엔 열린 창마다, 한 창에서도
      //   서로 다른 토스트 두 개가 겹쳐 떴다.
      const lead = !AUX || document.hasFocus();
      if (isTauri && !AUX) api.playerNetworkPath(true).catch(() => {});
      const ownNotice = (current === 'multilive' && pages.multilive && pages.multilive.recoverablePaneIds().length > 0)
        || Boolean(viewer && viewer.isOpen && viewer.startFailed);
      if (lead && !ownNotice) toast('다시 연결되었습니다', 1500);
      // 자동 복구 — 덮개 없이. 실패는 화면이 스스로 안내한다(처리되지 않은 거부로 남기지 않는다).
      // 재생·채팅·편집 화면은 스스로 복구한다(영상 오류 안내·실패한 채팅만 다시 연결) — 다시 불러오면 보던 다시보기가
      // 광고부터 다시 열리고, 채팅 창 목록이 지워지고, 설정에 치던 글이 사라졌다. 목록 화면만 새로 받는다.
      // 캐시를 건너뛰지 않는다(softReloadOk 인 화면) — 끊긴 동안 실패했거나 55초가 지난 목록은 어차피 다시 받고(Rust 인기·팔로잉
      // 재사용 창, 홈 loadedAt 은 실패하면 0), 잠깐 끊겼다 돌아온 것이면 받은 지 얼마 안 된 목록을 그대로 쓴다. 다른 화면은 refresh 그대로
      // (검색은 refresh 없이 부르면 다시 찾지 않는다).
      if (pages[current] && !viewer.isOpen && autoReloadOnOnline(current)) Promise.resolve(reloadCurrent({ refresh: !softReloadOk(current) })).catch(() => {});
      // 끊긴 동안 실패한 사이드바 팔로잉·채팅도 바로 다시 — 다음 주기(2분)·수동 "다시 연결"을 기다리지 않게.
      refreshSidebarFollowingIfStale();
      reconnectFailedChats();
    }, ONLINE_SETTLE_MS);
  });
}

/** 네트워크가 돌아왔을 때 이 화면을 다시 불러올까 — 목록 화면은 늘, 재생·채팅 화면은 열다 실패해 비어 있을 때만,
 *  멀티라이브·멀티채팅·설정은 하지 않는다(스스로 복구하거나 다시 받을 것이 없다). */
function autoReloadOnOnline(route) {
  if (route === 'multichat' || route === 'multilive' || route === 'settings') return false;
  // [66차] 통계·홈 시청 리포트는 이 기기 기록이라 다시 받을 것이 없다 — 예전엔 Wi-Fi·VPN 이 흔들릴 때마다 통째로 다시 그려
  //   스크롤·순위 줄 초점·열린 말풍선이 사라지고 회전 표시가 깜빡였다.
  if (route === 'stats') return false;
  if (route === 'home' && pages.home && pages.home.view === 'report') return false;
  if (route === 'media') return Boolean(pages.media.body.querySelector('.empty.error'));
  if (route === 'chat') return !pages.chat.chat.active;
  return true;
}

/** 네트워크 복구 때 refresh 없이 다시 불러도 되는 화면 — 끊긴 동안 실패했거나 낡은 목록을 refresh 없이도 다시 받는 것을 코드로
 *  확인한 경로만(홈 라이브 보기·팔로잉 라이브 탭·인기 라이브 탭·카테고리·라이브 메뉴 — 모두 followingLives/popularLives). */
function softReloadOk(route) {
  if (route === 'home') return pages.home.view !== 'report';
  if (route === 'following') return pages.following.tab === 'live';
  if (route === 'popular') return pages.popular.tab !== 'clips';
  return route === 'categories' || route === 'live';
}

/** online 이벤트가 잠잠해지기를 기다리는 시간. */
const ONLINE_SETTLE_MS = 800;
/** 잠자기 복귀로 볼 시계 건너뜀 — 가린 창의 타이머 늦춤(분 단위 안팎)보다 넉넉히. 채팅 다시 붙기(목록을 비운다)는 더 길게 잔 때만. */
const WAKE_GAP_MS = 90 * 1000;
const WAKE_CHAT_GAP_MS = 180 * 1000;

/** main() 이 메뉴 막대와 같은 재생 대상 고르기를 넣는다. */
function setPlaybackFallback(fn) { playbackFallback = fn; }

export {
  MENU_ACTIONS,
  goRoute,
  installMenuAndShortcuts,
  setPlaybackFallback,
};
