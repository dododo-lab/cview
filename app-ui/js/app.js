// CView 메인 — 사이드바 라우팅, 인증 상태, 시청 화면 연결.
// 진입 모듈 — 화면 객체를 만들고 이벤트를 잇는 main() 과 시작. 역할별 코드는 app-*.js(2026-12-08 모듈 분할), 공유 상태는 app-state.js.
// 나눈 파일만 쓰는 모듈도 예전 차례대로 불러 둔다(이름 없는 import) — 모듈 평가·최상위 듣기 순서를 그대로 지킨다.
import { CHANNEL_SOCIAL_EVENT } from './channel-actions.js';
import { api, listen, listenHere, Events, isTauri } from './api.js';
import { setCommerceEnabled } from './support.js';
import { toast } from './dom.js';
import { showLaunchUpdate, showUpdateCheck } from './app-sheets.js';
import { installUpdateNotifier } from './update-notify.js';
import { installImageFade, installSegmentGlider, installMicroMotion } from './motion.js';
import { installLiveMotion } from './live-motion.js';
import { installHoverPreview } from './hover-preview.js';
import './ads.js';
import './live-connector.js';
import { bindCardOpen, fallbackAvatar, RECENT_CLEARED_EVENT, friendlyError } from './cards.js';
import { FollowingPage, PopularPage, SearchPage } from './pages.js';
import { lazyPage } from './lazy-page.js';
import { Viewer } from './viewer.js';
import { togglePipFor } from './viewer-controls.js';
import { HomePage } from './home.js';
import './sidebar.js';
import './sidebar-lists.js';
import { syncTheme } from './theme.js';
import { loadChatPrefs } from './chat-prefs.js';
import { MultiLivePage, bindMultiLiveAddButtons } from './multilive.js';
import './ml-motion.js';
import { hibernateHiddenNow } from './page-hibernate.js';
import { LivePage, liveIcon } from './live.js';
import { liveModeSwitch, bindLiveModeSwitch } from './live-mode.js';
import { decoratePageHeader } from './page-header.js';
import { ChannelPage } from './channel.js';
import { MediaPage, noteClipSource } from './media.js';
import { LibraryPage } from './library.js';
import { StatsPage } from './stats.js';
import { loadShortcuts } from './shortcuts.js';
import { InsightPanel } from './insight-panel.js';
import { installA11y } from './a11y.js';
import { splashStep, hideSplash, showWelcome } from './onboarding.js';
import { needsNotice, showNotice, noticeOpen } from './notice.js';
import { loadWorkspace, installSidebarExtras } from './workspace.js';
import { CategoriesPage } from './categories.js';
import './palette.js';
import { ChatOnlyPage } from './chat-only.js';
import { MultiChatPage } from './multichat.js';
import { installPrefsEffects } from './prefs-effects.js';
import { installBackgroundSaver, applyDataSaverToPlayers } from './background-saver.js';
import { installDataSaver, onDataSaver } from './data-saver.js';
import { installPerfCollector } from './perf-collector.js';
import './chat.js';
import { installUiHealth } from './ui-health.js';
import { installSidebarUsage } from './sidebar-usage.js';
import './chat-user-pop.js';
import { noteSaveDirs } from './platform.js';
import { installWindowControls } from './window-controls.js';
import './refresh-veil.js';
import { initSharpness, flushSharpnessNotice } from './sharpness.js';
import { installTrayState, syncTray } from './tray-state.js';
import { pages, viewer, ROUTES, AUX, setViewer, setInsights } from './app-state.js';
import { auth, isLoggedIn, renderAccount, onAuthChanged, login, logout } from './app-auth.js';
import { renderNav, sideData, paintSidebarList, refreshSidebarFollowing, bumpSideListSeq } from './app-sidebar.js';
import { syncWindowOcclusion } from './app-audio.js';
import { current, openLiveMenu, navigate, bootNav, switchLiveMode, goBack, liveParams, confirmOpen, openChannelPage, setBooting, setBootNavArrived, setBootNav } from './app-nav.js';
import { isWatching, openChannel, enterWatch, pendingWatch, syncLiveIndicators, liveListHidden, activeWatch, watchCloseBack, closeWatch, readdBrowsed, browsedWatch, onViewerClosed, browsingChannels, watchFromDrawer, addToMultiLive, queueMulti, setWatchCloseBack } from './app-watch.js';
import { palette, installLinkGuards, installCardMenu, installPalette } from './app-input.js';
import { watchPageWidths, closePopupsOnEscape, escapeTaken } from './app-escape.js';
import { MENU_ACTIONS, installMenuAndShortcuts, setPlaybackFallback } from './app-menu.js';
import { openAuxWindow, loadHomeBehindSplash, openDeepLink } from './app-startup.js';

/** 고지를 물어야 하는데 아직 동의하지 않았다(고지를 DOM 에 붙이기 전부터) — 트레이 동작 막기에 쓴다. */
let noticePending = false;

/** 전체 화면이면 신호등 자리를 비우지 않는다. */
function trackFullscreen() {
  const win = window.__TAURI__ && window.__TAURI__.window && window.__TAURI__.window.getCurrentWindow
    ? window.__TAURI__.window.getCurrentWindow() : null;
  if (!win) return;
  const sync = async () => {
    try { document.documentElement.classList.toggle('is-fullscreen', await win.isFullscreen()); } catch { /* 무시 */ }
  };
  win.onResized(sync);
  sync();
}

async function main() {
  installUiHealth(); // 멈춤 감시 신호·오류 기록 — 무엇보다 먼저(아래에서 실패해도 신호는 간다)
  installImageFade(); // 첫 화면 그림보다 먼저 — 놓친 load 로 썸네일이 투명하게 남지 않게
  document.addEventListener('error', fallbackAvatar, true); // 모든 화면의 아바타 — 못 받으면 첫 글자·바탕 원(cards.js)
  installSegmentGlider(); // 모든 세그먼트의 고른 칸 판이 미끄러지게
  installMicroMotion();
  installLiveMotion();
  installHoverPreview(); // 재생 썸네일 위에 잠시 머물면 소리 없이 미리보기
  trackFullscreen();
  installWindowControls(); // Windows — 제목 막대 대신 화면 오른쪽 위의 메뉴·최소화·최대화·닫기
  splashStep('화면 준비', 0.2);
  renderNav();
  const content = document.querySelector('.content');
  const page = (id) => content.querySelector(`[data-page="${id}"]`);
  pages.home = new HomePage(page('home'), { isLoggedIn, getAuth: () => auth });
  pages.following = new FollowingPage(page('following'), { isLoggedIn, getAuth: () => auth });
  pages.popular = new PopularPage(page('popular'), { isLoggedIn });
  pages.search = new SearchPage(page('search'), { isLoggedIn });
  // 설정은 처음 열 때 불러온다(lazy-page.js) — 설정 모듈 8개(~150KB)를 시작마다 받아 평가하지 않게. 사이드바 사용률이 보내는
  // cview:settings-group 은 첫 진입과 같은 차례에 와서, 모아 두었다가 화면을 만든 직후 다시 보낸다.
  pages.settings = lazyPage(page('settings'), () => import('./settings.js').then(({ SettingsPage }) => new SettingsPage(page('settings'), {
    getAuth: () => auth,
    onLogin: login,
    onLogout: logout,
  })), { label: '설정 화면', forward: ['refreshAccount'], replay: ['cview:settings-group'] });
  pages.multilive = new MultiLivePage(content, { isLoggedIn, onAddChannel: addToMultiLive, onOpenChannel: watchFromDrawer, onSessionsChanged: () => syncWindowOcclusion() });
  // 둘러본 채널 — 지난 구성 저장에서 뺀다. 넣는 중(browsedWatch 에 들기 전)인 채널도 둘러본 채널이다.
  pages.multilive.readdBrowsed = readdBrowsed;
  pages.multilive.isTransient = (sessionId, channelId) => browsedWatch.has(sessionId) || (channelId != null && browsingChannels.has(channelId));
  pages.live = new LivePage(content, { isLoggedIn, getAuth: () => auth, modeSwitch: !AUX });
  pages.categories = new CategoriesPage(content);
  pages.multichat = new MultiChatPage(content, { isLoggedIn, onPlay: openChannel, onChannelsChanged: () => { if (current === 'multichat') paintSidebarList(); } });
  // 채팅 창(?w=chat, 420px)에서 '▶ 영상 보기'는 플레이어 창을 연다 — 같은 창에 시청 화면을 열면 영상이 80px 로 눌리고 채팅이 겹쳤다.
  const chatOnlyPlay = AUX === 'chat' ? (id) => api.windowOpen('player', { channelId: id }).catch((er) => toast(friendlyError(er))) : openChannel;
  // 채팅 세션은 보조 창마다 따로 — 플레이어·통계 창이 메인 창의 기본 세션을 함께 쓰면, 메인 창 채팅 묶음이 열린 보조 창마다 배달됐다
  // 버려지고, 보조 창 카드의 '채팅만 열기'가 메인 창 채팅을 다른 채널로 바꿨다.
  pages.chat = new ChatOnlyPage(content, { isLoggedIn, onBack: goBack, onPlay: chatOnlyPlay, session: AUX ? `win-${Date.now()}` : null, standalone: AUX === 'chat' });
  pages.library = new LibraryPage(content, { isLoggedIn, onOpenChannel: openChannelPage });
  pages.stats = new StatsPage(AUX === 'stats' ? content : pages.home.panels, { onOpenChannel: openChannelPage, embedded: AUX !== 'stats' });
  if (AUX !== 'stats') pages.home.attachReport(pages.stats);
  pages.media = new MediaPage(content, { onBack: goBack, onOpenChannel: openChannelPage });
  watchPageWidths(content);
  // 보조 창(플레이어 창 등)에는 사이드바가 없다 — 채널 화면·카드의 '멀티라이브에 추가'로 그 창이 멀티라이브로 바뀌면
  // 보던 방송이 닫히고 돌아올 길이 ⌘[ 뿐이었다(감사 UX-H15 남은 부분). 시청 화면 ⋯ 처럼 보조 창에선 뺀다.
  pages.channel = new ChannelPage(content, { onBack: goBack, onPlay: openChannel, onAddMulti: AUX ? null : addToMultiLive });
  // 위 막대 ⋯ 의 '멀티라이브에 추가'·'새 창으로 분리'(보조 창 안에서는 없다) — viewer-topbar.js
  setViewer(new Viewer(document.getElementById('viewer'), {
    isLoggedIn, onClose: onViewerClosed,
    // 보조 창(플레이어 창 등)엔 사이드바가 없어 멀티라이브로 가면 돌아올 길이 없다 — 주석대로 보조 창에선 뺀다(감사 UX-H15).
    onAddMulti: AUX ? null : (id) => addToMultiLive(id),
    onPopout: AUX ? null : () => MENU_ACTIONS['window-player'](),
    // 플레이어 창의 채팅은 창마다 따로 — 예전엔 메인 창의 기본 세션을 함께 써서, 창을 닫아도 연결이 남았고(창 정리가
    // 기본 세션은 건드리지 않는다) 메인 창의 '채팅만 열기'가 같은 세션을 다른 채널로 바꿔 이 창의 채팅을 멈췄다.
    chatSession: AUX ? `pw-${Date.now()}` : null,
  }));
  if (!AUX) setInsights(new InsightPanel(content, { isLoggedIn }));
  if (!AUX) bindMultiLiveAddButtons(addToMultiLive);
  if (!AUX) {
    document.querySelector('.viewer-header .page-title').insertAdjacentHTML('afterend', liveModeSwitch('live'));
    bindLiveModeSwitch(switchLiveMode);
  }
  // 화면 머리줄 — 메뉴 아이콘 칩 + 제목 위·설명 아래(page-header.js). 멀티라이브(스스로 꾸민다)·시청 화면은 한 줄.
  // 라이브 목록도 한 줄 — 전환 버튼이 세 화면(목록·무대·멀티라이브)에서 같은 높이에 있게(설명은 본문 첫 줄로).
  for (const r of ROUTES) {
    if (pages[r.id] && r.id !== 'multilive') decoratePageHeader(pages[r.id].root.querySelector(':scope > .page-header'), r.icon, { compact: r.id === 'live' });
  }
  decoratePageHeader(document.querySelector('.viewer-header'), liveIcon, { compact: true });
  installBackgroundSaver();
  onDataSaver(applyDataSaverToPlayers);
  installDataSaver(); // OS 회선(핫스팟·저데이터 모드)을 묻고 따라간다 — 데이터 절약 자동 켜기
  installPerfCollector();
  // 메뉴 막대·알림 영역 메뉴와 macOS 팝오버의 '지금 시청 중'·재생 제어(tray-state.js, tray_popover.rs).
  // 메인 창이 숨어 있거나 다른 화면에 있어도 시청 화면·단독 보기·멀티라이브·다시보기를 일관되게 제어한다.
  if (!AUX) {
    const videoPip = (v) => Boolean(v && (v.webkitPresentationMode === 'picture-in-picture' || v.ownerDocument?.pictureInPictureElement === v));
    const trayPane = () => {
      const w = activeWatch();
      if (w?.pane) return w.pane;
      const ml = pages.multilive;
      if (ml && ml.nowPlayingSlot != null) return ml.panes.get(ml.nowPlayingSlot) || null;
      return null;
    };
    // 다시보기·클립을 보고 있으면 그 영상이 먼저다 — 예전엔 뒤에서 도는 라이브(시청 화면·멀티라이브 패인)를 먼저 골라,
    // 메뉴 막대 재생·음소거가 보고 있는 다시보기가 아니라 뒤의 라이브를 멈췄다.
    const mediaFront = () => (current === 'media' && !viewer.isOpen && pages.media?.video) || null;
    const readTrayMuted = () => {
      const mv = mediaFront();
      if (mv) return Boolean(mv.muted || mv.volume === 0);
      if (viewer.isOpen || (viewer.isPlaying && !trayPane())) return Boolean(viewer.sessionMuted);
      const pane = trayPane();
      if (pane?.controls?.el) return !pane.controls.el.classList.contains('audible');
      if (current === 'media' && pages.media?.video) return Boolean(pages.media.video.muted || pages.media.video.volume === 0);
      return null;
    };
    const readTrayPlayback = () => {
      const mv = mediaFront();
      if (mv) return { paused: Boolean(mv.paused), volume: mv.muted ? 0 : Math.round((Number(mv.volume) || 0) * 100), pip: videoPip(mv) };
      if (viewer.isOpen || (viewer.isPlaying && !trayPane())) {
        const v = viewer.controls?.video;
        return {
          paused: v ? Boolean(v.paused) : false,
          volume: viewer.sessionMuted ? 0 : Math.round(Number(viewer.volume?.value ?? 100)),
          pip: v ? videoPip(v) : false,
        };
      }
      const pane = trayPane();
      if (pane?.controls) {
        const c = pane.controls;
        const v = c.video;
        const audible = c.el?.classList.contains('audible');
        return {
          paused: v ? Boolean(v.paused) : false,
          volume: audible ? Math.round(Number(c.range?.value ?? 100)) : 0,
          pip: v ? videoPip(v) : false,
        };
      }
      if (current === 'media' && pages.media?.video) {
        const v = pages.media.video;
        return {
          paused: Boolean(v.paused),
          volume: v.muted ? 0 : Math.round((Number(v.volume) || 0) * 100),
          pip: videoPip(v),
        };
      }
      return null;
    };
    installTrayState({ muted: readTrayMuted, playback: readTrayPlayback });

    const onTrayControl = (p) => {
      if (!p || !p.kind) return;
      // 처음 실행 고지가 떠 있으면 화면을 옮기거나 방송을 여는 동작은 하지 않는다 — 예전엔 메뉴 막대 '멀티라이브 4채널'이
      // 고지 뒤에서 4개 방송을 소리와 함께 틀고, '업데이트 확인…' 시트가 고지 위에 떠 Esc 로도 닫히지 않았다.
      // (채널 열기·로그인 등 딥 링크 경로는 Rust 대기열이 이미 동의 뒤로 미룬다.)
      if ((noticeOpen() || noticePending) && TRAY_BLOCKED_BY_NOTICE.has(p.kind)) return;
      const pane = trayPane();
      switch (p.kind) {
        case 'play-pause':
          if (mediaFront()) { const v = mediaFront(); if (v.paused) v.play().catch(() => {}); else v.pause(); }
          else if (viewer.isOpen || (viewer.isPlaying && !pane)) viewer.controls.togglePlay();
          else if (activeWatch()) activeWatch().togglePlay();
          else if (pane?.controls) pane.controls.togglePlay();
          else if (current === 'media' && pages.media?.video) {
            const v = pages.media.video;
            if (v.paused) v.play().catch(() => {}); else v.pause();
          }
          setTimeout(syncTray, 120);
          break;
        case 'mute':
          if (mediaFront()) mediaFront().muted = !mediaFront().muted;
          else if (viewer.isOpen || (viewer.isPlaying && !pane)) viewer.toggleMute();
          else if (activeWatch()) activeWatch().toggleMute();
          else if (pane?.controls) {
            if (!pane.controls.toggleMute()) pages.multilive.makeAudible(pane);
          } else if (current === 'media' && pages.media?.video) {
            pages.media.video.muted = !pages.media.video.muted;
          }
          syncTray();
          setTimeout(syncTray, 120);
          break;
        case 'volume': {
          const val = Math.max(0, Math.min(100, Math.round(Number(p.value) || 0)));
          if (mediaFront()) {
            const v = mediaFront();
            v.volume = val / 100;
            v.muted = val === 0;
          } else if (viewer.isOpen || (viewer.isPlaying && !pane)) {
            viewer.volume.value = String(val);
            viewer.volume.style.setProperty('--fill', `${val}%`); // value 만 바꾸면 input 이벤트가 없어 채움이 옛 값에 남았다
            viewer.player.call('setVolume', val / 100);
            if (val > 0 && viewer.sessionMuted) viewer.setMuted(false);
            else if (val === 0 && !viewer.sessionMuted) viewer.setMuted(true);
            api.playerSetVolume(val / 100).catch(() => {});
          } else if (pane?.controls) {
            const c = pane.controls;
            if (val > 0 && !c.el.classList.contains('audible')) pages.multilive.makeAudible(pane);
            c.range.value = String(val);
            c.setGain(val / 100);
          } else if (current === 'media' && pages.media?.video) {
            const v = pages.media.video;
            v.volume = val / 100;
            v.muted = val === 0;
          }
          syncTray();
          break;
        }
        case 'pip':
          if (mediaFront()) togglePipFor(mediaFront());
          else if (activeWatch()) activeWatch().togglePip();
          else if (viewer.isOpen || (viewer.isPlaying && !pane)) viewer.controls.togglePip();
          else if (pane?.controls?.video) togglePipFor(pane.controls.video);
          else if (current === 'media' && pages.media?.video) togglePipFor(pages.media.video);
          else toast('재생 중인 방송이 없습니다');
          setTimeout(syncTray, 160);
          break;
        case 'navigate': {
          const params = p.params && typeof p.params === 'object' ? p.params : {};
          // 보조 창의 ⌘5·⌥⌘숫자·팔레트 '라이브'는 라이브 메뉴(마지막으로 본 라이브·멀티라이브) — 예전엔 늘 단독 라이브로 가
          // 마지막 보기를 덮었다.
          if (p.route === 'live' && !Object.keys(params).length) openLiveMenu();
          else if (p.route) navigate(p.route, params);
          break;
        }
        case 'show-now-playing':
          // 메뉴 막대·트레이 '지금 재생 중' — 재생 중인 화면으로(라이브 시청·단독 보기 → 라이브, 멀티라이브 칸 → 멀티라이브).
          // 다시보기 화면이면 이미 그 화면이라 그대로 둔다.
          if (current === 'media') break;
          if (viewer.isPlaying || isWatching()) { if (current !== 'live') navigate('live'); }
          else if (pane && current !== 'multilive') navigate('multilive');
          break;
        case 'queue-multi':
          if (Array.isArray(p.channelIds)) queueMulti(p.channelIds);
          break;
        case 'check-update':
          showUpdateCheck();
          break;
        // 알림 영역 메뉴 › 도움말(tray.rs help_menu_action) — 오픈소스 라이선스·이용 고지 시트.
        case 'menu':
          // 앱 메뉴(menu.rs needs_main_window) — 초점 있는 창이 없을 때 Rust 가 메인 창을 보이고 이리로 보낸다.
          if (MAIN_MENU_IDS.has(p.id) && !noticeOpen()) MENU_ACTIONS[p.id]();
          break;
        default:
          break;
      }
    };
    listenHere(Events.trayControl, onTrayControl);
    // 앱 메뉴의 재생 동작도 같은 대상을 쓴다 — 시청 화면·단독 보기가 아니면(다시보기·멀티라이브 그리드) 여기로.
    setPlaybackFallback((kind) => onTrayControl({ kind }));
  }
  // 사이드바 아래 앱 사용률(누르면 설정 › 성능) — 메인 창만. 명령이 없으면 그리지 않는다.
  if (!AUX) installSidebarUsage();

  for (const p of Object.values(pages)) {
    const body = p.root.querySelector('.page-body');
    if (body) bindCardOpen(body, openChannel);
  }
  // 사이드바 아래 목록 — 멀티채팅 메뉴에서는 채팅 추가, 카테고리 줄은 그 카테고리로, 나머지는 방송 열기.
  const sideList = document.getElementById('sidebar-live');
  bindCardOpen(sideList, async (channelId, data) => {
    if (data.sideAction === 'multichat' && pages.multichat) {
      await pages.multichat.add(channelId);
      paintSidebarList();
      return;
    }
    openChannel(channelId);
  });
  sideList.addEventListener('click', (e) => {
    const cat = e.target.closest('[data-side-category]');
    if (cat) navigate('categories', { category: cat.dataset.sideCategory });
  });
  document.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]');
    if (!action) return;
    if (action.dataset.action === 'login' && !action.closest('[data-page="settings"]')) login();
    if (action.dataset.action === 'logout' && !action.closest('[data-page="settings"]')) logout();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.fullscreenElement) {
      if (viewer.isOpen) { if (!escapeTaken(e)) viewer.close(); }
      // Esc 는 한 단계씩 — 화면 넓게(시네마)면 먼저 보통 보기로. 예전엔 넓게에서 바로 방송이 닫혔다.
      else if (activeWatch()) { if (!escapeTaken(e)) { if (pages.multilive.watchWide) { e.preventDefault(); pages.multilive.toggleWatchWide(false); } else closeWatch(); } }
      // [69차] 다시보기·클립도 라이브 시청처럼 Esc 로 닫는다(팝업이 먼저)
      // [73차] '다음 클립' 안내가 떠 있으면 Esc 는 그 안내만 닫는다 — 예전엔 클립 화면을 나가 옆 목록까지 잃었다.
      else if (current === 'media' && !escapeTaken(e)) { if (pages.media?.autoNextTimer || document.querySelector('.clip-next')) { e.preventDefault(); pages.media.cancelAutoNext(); } else goBack(); }
      else closePopupsOnEscape(e);
    }
    const typing = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA');
    if ((e.metaKey && e.key === '[') || (e.altKey && e.key === 'ArrowLeft' && !typing)) {
      e.preventDefault();
      if (!confirmOpen()) goBack();
    }
  });
  window.addEventListener('mouseup', (e) => { if (e.button === 3 && !confirmOpen()) goBack(); });
  window.addEventListener('cview:open-vod', (e) => e.detail && navigate('media', { kind: 'vod', id: e.detail.videoNo }));
  // [69차] 클립 화면 안에서 넘긴 것(옆 목록·이전·다음)은 기록을 갈아 끼운다 — 넘겨 본 만큼 뒤로 가기를 눌러야 했다.
  window.addEventListener('cview:open-clip', (e) => e.detail && navigate('media', { kind: 'clip', id: e.detail.clipUid }, { push: !(e.detail.replace && current === 'media') }));
  // 누른 클립 카드의 목록을 클립 화면의 '이어 볼 클립'으로(media.js noteClipSource) — 캡처라 각 화면의 열기 처리기보다 먼저 듣는다.
  document.addEventListener('click', (e) => { const c = e.target.closest?.('.media-card.clip[data-clip-uid], .ci-mini.clip[data-clip-uid]'); if (c && !c.closest('[data-page="media"]')) noteClipSource(c); }, true);
  window.addEventListener('cview:menu', (e) => { const run = MENU_ACTIONS[e.detail]; if (run && !noticeOpen()) run(); });
  window.addEventListener('cview:play', (e) => e.detail && openChannel(e.detail.channelId));
  window.addEventListener('cview:ml-watch', (e) => e.detail && enterWatch(e.detail.sessionId, { push: current !== 'multilive' }));
  window.addEventListener('cview:ml-watch-close', (e) => closeWatch(e.detail || {}));
  // 실패 화면의 "다시 시도" — 지금 화면을 다시 불러온다.
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-retry]');
    if (!btn) return;
    const page = pages[current];
    if (!page) return;
    const kb = btn === document.activeElement;
    // 검색처럼 입력으로 연 화면은 경로 매개변수에 검색어가 없다 — 제 retry 가 마지막 입력으로 다시 한다
    if (page.retry) await page.retry();
    else if (page.acceptsParams) await page.show(liveParams());
    else await page.show(true);
    if (kb && !btn.isConnected && !page.root.contains(document.activeElement)) {
      page.root.querySelector('[data-retry], button:not([disabled]), a[href], input:not([disabled]), [tabindex="0"]')?.focus({ preventScroll: true });
    }
  });
  // 라이브 무대의 채널이 닫힌 "순간"에만 화면을 옮긴다 — 조건만 보면 목록 화면에 머물 때도(1초마다 오는 알림)
  // 멀티라이브로 끌려가고, 채널을 여는 도중(무대에 오르기 전)에도 멀티라이브가 번쩍 보였다.
  let wasWatching = false;
  if (!AUX) listen(Events.multiLiveState, () => setTimeout(() => {
    syncLiveIndicators();
    const watching = isWatching();
    const ended = wasWatching && !watching;
    wasWatching = watching;
    if (pendingWatch) return;
    // 라이브 무대의 채널이 닫혔으면 멀티라이브(남은 패인이 있으면) 또는 이전 화면으로.
    if (ended && current === 'live' && !viewer.isPlaying) {
      if (watchCloseBack) { setWatchCloseBack(false); goBack(); }
      else if ((pages.multilive.state.sessions || []).length) navigate('multilive', {}, { push: false });
      else goBack();
    }
  }, 0));
  // OS 메모리 압박(memory_pressure.rs) — 숨은 탐색 페이지의 이미지를 바로 놓는다.
  if (!AUX) listenHere('app://memory-pressure', () => hibernateHiddenNow(pages));
  window.addEventListener('cview:navigate', (e) => e.detail && navigate(e.detail.route, e.detail.params || {}));
  window.addEventListener('cview:multi-queue', (e) => e.detail && queueMulti(e.detail.channelIds || []));
  installSidebarExtras({
    onRandomLive: async () => {
      try {
        const lives = isLoggedIn() ? await api.followingLives(false) : await api.popularLives(30, false);
        if (!lives.length) { toast('지금 방송 중인 채널이 없습니다'); return; }
        const pick = lives[Math.floor(Math.random() * lives.length)];
        toast(`${pick.channelName} 방송을 엽니다`, 1500);
        openChannel(pick.channelId);
      } catch (er) { toast(friendlyError(er)); }
    },
    onQueueMulti: async () => {
      try {
        const lives = isLoggedIn() ? await api.followingLives(false) : await api.popularLives(10, false);
        // '아무거나'와 같게 — 빈 목록이면 queueMulti 가 조용히 끝나 눌러도 아무 반응이 없었다
        if (!lives.length) { toast('지금 방송 중인 채널이 없습니다'); return; }
        queueMulti([...lives].sort((a, b) => b.viewerCount - a.viewerCount).slice(0, 4).map((l) => l.channelId));
      } catch (er) { toast(friendlyError(er)); }
    },
    onRefresh: () => MENU_ACTIONS.refresh(),
  });
  installCardMenu();
  installLinkGuards();
  installA11y();
  installPalette();
  installMenuAndShortcuts();
  installPrefsEffects({
    viewer,
    multilive: pages.multilive,
    refreshCurrent: () => {
      if (viewer.isOpen || palette.isOpen || liveListHidden()) return;
      // [58차] 홈의 시청 리포트는 목록이 아니다(이 기기 기록) — 자동 새로고침마다 '불러오는 중'으로 비웠다 다시 그려 스크롤·차트 초점을 잃었다
      const homeReport = current === 'home' && pages.home.view === 'report';
      if (!homeReport && ['home', 'following', 'popular', 'categories', 'live'].includes(current)) pages[current].show(current === 'categories' ? {} : false);
      refreshSidebarFollowing();
    },
  });
  window.addEventListener('cview:open-channel', (e) => openChannelPage(e.detail && e.detail.channelId));
  // 영상 위 채널 정보(아바타·채널명)를 누르면 채널 상세. [1.0] 아바타는 단추라 키보드(Enter·Space)도 이 click 으로 온다 —
  //   제목 줄은 안에 화질 배지 단추가 있어 단추로 감쌀 수 없어(대화형 요소 중첩) 마우스 지름길로 남긴다.
  document.querySelector('#viewer .stage-top').addEventListener('click', (e) => {
    if (e.target.closest('.viewer-avatar, .viewer-title') && viewer.channelId) openChannelPage(viewer.channelId);
  });

  listen(Events.authChanged, onAuthChanged);
  window.addEventListener('cview:login', login);
  // 팔로우·즐겨찾기가 어디서든 바뀌면(상단 바·채팅 말풍선·채널 화면·카드 메뉴) 사이드바·홈 팔로잉(즐겨찾기 순서)을 다시 읽는다.
  window.addEventListener(CHANNEL_SOCIAL_EVENT, () => {
    refreshSidebarFollowing();
    // [73차] '팔로우 제외' 목록은 다음에 쓸 때 새로 받는다(방금 팔로우·언팔로우한 채널)
    for (const p of [pages.search, pages.popular]) if (p) p.followedAt = 0;
  });
  window.addEventListener(RECENT_CLEARED_EVENT, () => {
    bumpSideListSeq(); // 진행 중인 최근 시청 조회의 늦은 응답을 버린다
    sideData.recent = [];
    sideData.recentAt = Date.now();
    paintSidebarList();
    if (pages.home) { pages.home.dbRecent = []; pages.home.loadedAt = 0; }
  });
  loadChatPrefs();
  loadShortcuts();
  // [66차] 로그인 실패는 창 하나에서만 — 모든 창이 받아 실패 한 번에 창 수만큼 떴다(보조 창은 앞에 있을 때만).
  listen(Events.loginFailed, (p) => p && p.message && (!AUX || document.hasFocus()) && toast(p.message));

  renderAccount();
  splashStep('계정·설정 확인', 0.35);
  if (!isTauri) toast('CView 앱(cargo run -p cview-app) 안에서 실행해야 데이터가 표시됩니다', 6000);
  // 계정 상태와 설정은 서로 기다릴 필요가 없어 함께 부른다(예전엔 차례로 기다렸다).
  // 계정은 서버 확인 없이 저장된 로그인만 본다(quick) — 서버 확인(/users/me) 한 번을 기다린 뒤에야 홈 요청이
  // 시작되던 것을 없앤다. 닉네임·만료 판정은 홈을 띄운 뒤 아래의 일반 확인과 auth://changed 가 채운다.
  const [authRes, settingsRes] = await Promise.allSettled(isTauri ? [api.authStatus(true), api.settingsGet()] : []);
  if (authRes && authRes.status === 'fulfilled') onAuthChanged(authRes.value);
  const settings = settingsRes && settingsRes.status === 'fulfilled' ? settingsRes.value : null;
  syncTheme(settings && settings.appearance && settings.appearance.theme);
  // 선명도(예전 선명한 화면 + 업스케일) — 받은 설정으로 정하고, 새 판 첫 실행이면 예전 값에서 한 번 옮긴다.
  // 보조 창도 같은 값을 쓴다(안내 토스트는 메인 창에서만 — 시작 화면이 걷힌 뒤 flushSharpnessNotice).
  initSharpness(settings && settings.player, { notice: !AUX });
  // 보조 창은 홈이 없다 — 스플래시(최소 0.4초)만 걷고 제 화면으로.
  // 고지에 동의하기 전 — 보조 창(메뉴 막대 '채팅' 등)은 열지 않는다. 메인 창의 고지에서 동의해야 쓸 수 있다
  // (예전엔 고지를 띄운 채 채팅 창을 열고 그 창의 '영상 보기'로 방송까지 볼 수 있었다).
  // 닫기 전에 메인 창(고지)을 앞으로 — 트레이로 숨겨 둔 메인 창이면 창이 아무 안내 없이 사라지기만 했다.
  if (AUX && settings && needsNotice(settings.general)) {
    try { await api.trayControl({ kind: 'show-main' }); } catch { /* 앱 밖 */ }
    api.windowCloseSelf().catch(() => {});
    return;
  }
  if (AUX) {
    setBooting(false); hideSplash(); openAuxWindow();
    // [66차] 보조 창도 서버 확인으로 닉네임을 받는다 — 빠른 확인(quick)에는 닉네임이 없고 auth://changed 는 시작·변경 때만 와서,
    //   나중에 연 채팅·플레이어 창은 내 닉네임이 끝내 비어 '나를 언급' 강조·멘션 알림·내 말 표시가 없었다.
    if (isTauri) {
      api.authStatus().then(onAuthChanged).catch(() => {});
      api.appInfo().then((info) => { noteSaveDirs(info); if (info && info.publicEdition) setCommerceEnabled(false); }).catch(() => {});
    }
    return;
  }
  // 작업 공간 복원 (NAV-16) — "실행 시 창 복원"이 켜져 있으면 마지막 화면으로. 방송은 자동 재생하지 않고 묻는다.
  const ws = settings?.general?.restoreWindowOnLaunch !== false ? loadWorkspace() : null;
  // 홈은 로딩 화면 뒤에서 먼저 불러 둔다 — 스켈레톤이 아니라 채워진 홈이 바로 보이게.
  // 마지막 화면이 홈 안 시청 리포트면 그 보기로 연다 — 예전엔 빈 값으로 열어 리포트를 건너뛰고 저장값까지 live 로 덮었다(40차 T-R05).
  const startReport = Boolean(ws && ws.route === 'home' && ws.params && ws.params.view === 'report');
  navigate('home', startReport ? { view: 'report' } : {}, { push: false, boot: true });
  if (isTauri) {
    api.authStatus().then(onAuthChanged).catch(() => {});
    api.appInfo().then((info) => { noteSaveDirs(info); if (info && info.publicEdition) setCommerceEnabled(false); }).catch(() => {});
  }
  // 고지를 물어야 하면 홈 데이터를 기다리지 않고 바로 고지를 띄운다 — 홈은 고지 뒤에서 채워진다. 예전엔 느린 망에서
  // 8초 안전 타이머(onboarding.js)가 시작 화면을 먼저 걷어, 그림을 기다리는 동안 고지 없이 홈을 누를 수 있었다.
  const askNotice = needsNotice(settings && settings.general);
  noticePending = askNotice; // 고지를 띄우기 전 틈(홈 이동 등)에도 트레이 동작을 막는다
  // 시작 목적지가 홈이 아니면(준비 전에 온 딥 링크 · 홈 아닌 마지막 화면) 홈 데이터·그림을 기다리지 않는다 — 예전엔 설정·보관함으로
  // 복원할 때도 시작 화면이 홈 인기 방송 응답(최대 8초)과 썸네일(1.5초)을 기다린 뒤에야 목적지로 갔다(39차 R01). 홈은 뒤에서 채운다.
  // 고지를 물어야 하면 예전처럼 고지 뒤에 정한다(동의 전에는 어떤 화면도 열지 않는다).
  let earlyLinks = [];
  if (!askNotice && isTauri) { try { earlyLinks = (await api.deeplinkTakePending()) || []; } catch { /* 없음 */ } }
  const restoreTo = !askNotice && !earlyLinks.length && ws && ws.route !== 'home' ? ws : null;
  if (!askNotice && !earlyLinks.length && !restoreTo && !bootNav) {
    // [56차 D] 기다리는 동안 사용자가 다른 화면을 고르면(⌘, 등) 홈 대기를 그만두고 그리로 — 대기 상한은 그대로다
    await Promise.race([loadHomeBehindSplash({ report: startReport }), new Promise((r) => { setBootNavArrived(r); })]);
  }
  setBooting(false);
  setBootNavArrived(() => {});
  const userNav = askNotice ? null : bootNav;
  setBootNav(null);
  // [56차 D] 시작 전에 받아 둔 딥 링크는 시작 화면을 걷기 전에 연다 — 예전엔 걷힌 뒤 두 번째 큐 읽기까지 기다려, 그 응답이
  //   늦으면 홈이 먼저 떠오른 다음 목적지로 한 번 더 옮겼다. 그 뒤에 온 링크는 아래 큐 읽기·이벤트가 맡는다.
  let linkOpened = false;
  const openLinks = (list) => { for (const p of list || []) { linkOpened = true; openDeepLink(p); } };
  openLinks(earlyLinks);
  // 시작 화면을 걷기 전에 목적지로 — 걷힌 뒤 옮기면 홈 스켈레톤이 잠깐 보였다.
  if (userNav) navigate(userNav.route, userNav.params, { ...userNav.opts, boot: false });
  else if (restoreTo) navigate(restoreTo.route, restoreTo.params || {});
  hideSplash();
  // 처음 실행(또는 고지 문구가 바뀐 뒤) — 비영리·비공식·오픈소스 고지에 동의해야 이어 간다. 동의하지 않으면 앱을 끝낸다.
  // 환영 안내는 동의한 뒤에 뜬다(두 창이 겹치지 않게).
  if (askNotice) await showNotice();
  noticePending = false;
  showWelcome({ onLogin: login });
  flushSharpnessNotice(); // 선명도 이전 안내(한 번) — 시작 화면 뒤에 가려지지 않게 여기서
  // 새 버전 알림 — 메인 창에서만. 조용히 확인하고 사이드바 줄·토스트로 알린다(창·포커스는 건드리지 않음).
  installUpdateNotifier(() => showUpdateCheck(), {
    showLaunch: showLaunchUpdate,
    // 멀티라이브 패인은 다른 화면에 있어도 이어서 재생한다 — 하나라도 있으면 재생 중으로 본다.
    isPlaying: () => Boolean(viewer?.isPlaying) || isWatching() || Boolean(pages.multilive?.state?.sessions?.length),
    openedByLink: () => linkOpened,
  });
  // 딥 링크 (SYS-06) — 준비 전에 온 링크가 있으면 작업 공간 복원보다 우선한다.
  // Rust 는 링크를 큐에 쌓은 뒤 이벤트도 보낸다(system.rs handle_urls). 이벤트 값을 바로 열면 진행 중인 아래 큐 읽기가 같은 링크를
  // 또 돌려줘 두 번 열렸다(40차 T-R07) — 이벤트는 '큐를 비워 열라'는 신호로만 쓴다. 큐 읽기는 한 번에 비우므로 한 링크는 한 번 열린다.
  listen(Events.deepLink, (p) => { api.deeplinkTakePending().then(openLinks, () => openLinks([p])); });
  let pendingLinks = [];
  try { pendingLinks = (await api.deeplinkTakePending()) || []; } catch { /* 없음 */ }
  if (pendingLinks.length || linkOpened) { openLinks(pendingLinks); return; }
  if (ws && ws.route !== 'home' && !restoreTo && !userNav) navigate(ws.route, ws.params || {});
  if (ws && ws.channelId) {
    toast('지난번에 보던 방송이 있어요', 8000, { label: '이어 보기', run: () => openChannel(ws.channelId) });
  }
}

// 고지가 떠 있는 동안 무시하는 트레이·메뉴 막대 동작 — 화면 이동·멀티라이브 추가·업데이트 시트. 재생 제어는 그대로 둔다.
const MAIN_MENU_IDS = new Set(['licenses', 'notice', 'about', 'check-update', 'settings', 'notification-settings']);
const TRAY_BLOCKED_BY_NOTICE = new Set(['navigate', 'show-now-playing', 'queue-multi', 'check-update']);

// 시작 중 예외가 나면 로딩 화면이 걷히지 않고 영원히 남았다(누구도 거부를 받지 않았다) — 걷고 다시 불러오기를 권한다.
if (window.__cviewBoot?.ready() !== false) {
  main().catch((e) => {
    console.error('CView 시작 실패', e);
    setBooting(false); // [56차 D] 맡아 둔 화면 이동 없이 — 이후 이동은 바로 한다
    // [54차 D] 만료되지 않는 복구 화면(index.html 부트 스크립트)으로 — 토스트는 10분 뒤 다시 불러오기 버튼까지 걷었다.
    if (window.__cviewBoot?.showFailure) { window.__cviewBoot.showFailure(); return; }
    hideSplash();
    toast('화면을 준비하지 못했습니다', 600000, { label: '다시 불러오기', run: () => location.reload() });
  });
}
