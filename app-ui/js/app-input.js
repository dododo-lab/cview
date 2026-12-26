// CView 메인 — 링크·기본 메뉴 막기·카드 우클릭 메뉴·⌘K 명령 팔레트(app.js 에서 나눔, 2026-12-08).
import { channelSocialChanged } from './channel-actions.js';
import { api } from './api.js';
import { toast } from './dom.js';
import { onBeforeSheet } from './app-sheets.js';
import { setTheme, resolvedTheme } from './theme.js';
import { CommandPalette } from './palette.js';
import { showMenu } from './chat.js';
import { kbd, IS_WINDOWS } from './platform.js';
import { viewer, ROUTES, ROUTE_KEYS, AUX } from './app-state.js';
import { isLoggedIn, login, logout } from './app-auth.js';
import { sidebar } from './app-sidebar.js';
import { openLiveMenu, navigate, goBack, openChannelPage, reloadCurrent } from './app-nav.js';
import { openChannel, addToMultiLive } from './app-watch.js';
import { goRoute, MENU_ACTIONS } from './app-menu.js';
import { friendlyError } from './cards.js';

/**
 * 링크·기본 메뉴 막기.
 * - 가운데 클릭: `<a href>`(채널 소개 링크·광고 치트키 등)는 click 이 아니라 auxclick 을 받아, WebView2 가 앱 안에 관리되지 않는
 *   브라우저 창을 띄웠다(설정 › 정보는 이미 단추로 바꿨다). 기본 브라우저로 연다.
 * - Windows 오른쪽 클릭: 빈 곳(사이드바·머리줄)의 WebView2 기본 메뉴에 '새로 고침·인쇄'가 있어, F5·Ctrl+P 를 막아 둔 문서 새로
 *   고침(재생 멈춤·시작 화면)을 그대로 할 수 있었다. 입력란·고른 글자가 있을 때만 기본 메뉴(복사·붙여넣기)를 둔다.
 */
function installLinkGuards() {
  document.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) api.openExternal(href).catch(() => {});
  }, true);
  // 바깥 링크(채널 소개·커뮤니티 글) 오른쪽 클릭 — 웹뷰 기본 메뉴의 '링크 열기'는 앱 창 자체를 그 사이트로 바꾼다(macOS). 주소 표시줄도
  // 없이 앱 화면이 남의 페이지로 바뀌므로, 두 운영체제 모두 기본 브라우저로 여는 메뉴를 대신 띄운다.
  document.addEventListener('contextmenu', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    const href = (a && a.getAttribute('href')) || '';
    if (!/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    e.stopPropagation();
    if (a.closest('.ad-overlay')) return; // 광고 덮개가 메뉴보다 위다 — 막기만 한다(누르면 브라우저로 열린다)
    showMenu(e.clientX, e.clientY, [['open', '브라우저에서 열기'], ['copy', '링크 복사']], (act) => {
      if (act === 'open') api.openExternal(href).catch((er) => toast(friendlyError(er)));
      else navigator.clipboard.writeText(href).then(() => toast('링크를 복사했습니다', 1200), () => toast('링크를 복사하지 못했습니다'));
    });
  }, true);
  if (!IS_WINDOWS) return;
  document.addEventListener('contextmenu', (e) => {
    if (e.defaultPrevented) return; // 카드·채팅·칩 메뉴가 이미 받았다
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) return;
    if (String((window.getSelection && window.getSelection()) || '').trim()) return;
    e.preventDefault();
  });
}

/** 카드 우클릭 메뉴 — 원본 LiveCardActionMenu (NAV-10). */
function installCardMenu() {
  // 메뉴 키·Shift+F10 — macOS 에는 메뉴 키가 없고 WKWebView 는 Shift+F10 을 contextmenu 로 바꾸지 않아, 키보드로는 카드·사이드바
  // 줄의 채널 메뉴(채팅만 열기·즐겨찾기·링크 복사)를 열 수 없었다(멀티라이브 칩·팔로잉 띠는 이미 직접 받는다).
  // Windows(WebView2)는 브라우저가 contextmenu 를 내므로 여기서 또 내지 않는다.
  if (!IS_WINDOWS) {
    document.addEventListener('keydown', (e) => {
      if (e.defaultPrevented || !(e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) return;
      const t = e.target;
      const card = t && t.closest && t.closest('[data-channel-id], [data-open-channel-id][data-channel-name]');
      if (!card || t.closest('.chat, .ml-stage, input, textarea, select, [contenteditable="true"]')) return;
      e.preventDefault();
      const r = (t.getBoundingClientRect ? t : card).getBoundingClientRect();
      t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + Math.min(24, r.width / 2), clientY: r.bottom - 4 }));
    });
  }
  document.addEventListener('contextmenu', async (e) => {
    // [69차] 채널 화면을 여는 꺼진 줄(팔로잉 '전체 채널'·보관함 즐겨찾기·최근)도 — 검색의 같은 줄과 달리 메뉴가 없어 보관함에서
    //   즐겨찾기를 메뉴로 풀 수 없었다. data-channel-id 를 달면 카드 열기(재생)로 잡혀 data-open-channel-id 로 따로 받는다.
    const card = e.target.closest('[data-channel-id], [data-open-channel-id][data-channel-name]');
    if (!card || e.target.closest('.chat') || card.closest('.ml-stage')) return;
    e.preventDefault();
    const id = card.dataset.channelId || card.dataset.openChannelId;
    // 이름 칸이 없는 줄도 보이는 이름을 쓴다 — 예전엔 빈 이름으로 즐겨찾기 행이 생겨 보관함에 채널 id 만 보였다.
    const name = card.dataset.channelName || card.querySelector('.dense-name b, .card-title-name, .channel-name, .recent-name .ellipsis')?.textContent.trim() || '';
    const image = card.dataset.channelImage || null;
    let isFav = false;
    try { isFav = (await api.favoritesList()).some((f) => f.channelId === id); } catch { /* 무시 */ }
    // 방송 중이 아닌 채널 줄(검색 '채널' 결과 — data-open-live 가 빈 값)은 재생·멀티라이브·채팅을 빼고 링크는 채널 화면으로 —
    // 예전엔 같은 메뉴를 띄워 '재생'·'멀티라이브에 추가'가 '현재 방송 중이 아닙니다'로 실패하고 채팅만 열기는 빈 채팅을 열었다.
    // 사이드바 '최근 본 채널'의 오프라인 줄(.side-live.off)도 — data-open-live 가 없어 방송 중으로 판정됐다
    const offline = card.dataset.openLive === '' || !card.dataset.channelId || card.classList.contains('side-live') && card.classList.contains('off');
    const url = offline ? `https://chzzk.naver.com/${id}` : `https://chzzk.naver.com/live/${id}`;
    showMenu(e.clientX, e.clientY, [
      ...(offline ? [['channel', '채널 정보']] : [
        ['play', '재생'],
        ['multi', '멀티라이브에 추가'],
        ['channel', '채널 정보'],
        ['chat', '채팅만 열기'],
      ]),
      ['-'],
      ['fav', isFav ? '즐겨찾기 해제' : '즐겨찾기 추가'],
      ['copy', '링크 복사'],
      ['open', '치지직에서 열기'],
    ], async (a) => {
      if (a === 'play') openChannel(id);
      else if (a === 'multi') addToMultiLive(id);
      else if (a === 'channel') openChannelPage(id);
      else if (a === 'chat') { if (viewer.isPlaying) viewer.close(); navigate('chat', { channelId: id }); }
      else if (a === 'fav') {
        // 알림을 받아 사이드바·홈을 다시 읽는다(아래 CHANNEL_SOCIAL_EVENT) — 시청 상단 바 별도 함께 따라간다.
        try { await api.favoriteSet(id, !isFav, name, image); toast(isFav ? '즐겨찾기에서 뺐습니다' : '즐겨찾기에 추가했습니다', 1500); channelSocialChanged(id, { favorite: !isFav }); } catch (er) { toast(friendlyError(er)); }
      } else if (a === 'copy') navigator.clipboard.writeText(url).then(() => toast('링크를 복사했습니다', 1200), () => toast('링크를 복사하지 못했습니다'));
      else if (a === 'open') api.openExternal(url).catch((er) => toast(friendlyError(er)));
    });
  });
}

/** ⌘K 커맨드 팔레트 (NAV-12) — 사이드바의 ⌘K(검색 이동)보다 먼저 받는다. */
let palette = null;
function installPalette() {
  palette = new CommandPalette({
    isLoggedIn,
    onOpenChannel: openChannelPage,
    onPlay: openChannel,
    onSearch: (q) => goRoute('search', { query: q }),
    actions: () => [
      // 화면 목록(ROUTES)에 이미 '검색'이 있다 — 따로 더하면 팔레트에 두 번 떴다. 검색만 설명을 붙인다.
      // 힌트는 그 화면의 실제 단축키(menu.rs GO) — 예전엔 모두 '이동'이었다(감사 UX-H09).
      ...ROUTES.map((r) => ({ group: '화면', label: r.title, hint: ROUTE_KEYS[r.id] ? kbd(ROUTE_KEYS[r.id]) : '이동', run: () => (AUX ? goRoute(r.id) : r.id === 'live' ? openLiveMenu() : navigate(r.id)) })),
      { group: '보관함', label: '보관함 개요', hint: '한눈에', run: () => goRoute('library', { tab: 'overview' }) },
      { group: '방송&클립', label: '인기 방송', hint: '방송&클립', run: () => goRoute('popular', { tab: 'live' }) },
      { group: '방송&클립', label: '인기 클립', hint: '방송&클립', run: () => goRoute('popular', { tab: 'clips' }) },
      { group: '보관함', label: '이어 보기', hint: '다시보기', run: () => goRoute('library', { tab: 'continue' }) },
      { group: '보관함', label: '즐겨찾기', hint: '채널', run: () => goRoute('library', { tab: 'favorites' }) },
      { group: '보관함', label: '북마크', hint: '방송 장면', run: () => goRoute('library', { tab: 'bookmarks' }) },
      { group: '홈', label: '데이터 관리 · 백업', hint: '시청 리포트', run: () => goRoute('stats', { tab: 'data' }) },
      // 힌트는 메뉴(보기 › 다크/라이트 전환)와 같은 단축키
      { group: '동작', label: resolvedTheme() === 'dark' ? '라이트 테마로 전환' : '다크 테마로 전환', hint: kbd('⇧⌘L'), run: () => setTheme(resolvedTheme() === 'dark' ? 'light' : 'dark') },
      { group: '동작', label: '뒤로 가기', hint: kbd('⌘['), run: goBack },
      // 보조 창(채팅·통계·플레이어)은 사이드바가 없다 — 눌러도 보이는 것은 없고 메인 창이 저장한 접힘 상태만 뒤집혔다.
      ...(AUX ? [] : [{ group: '동작', label: '사이드바 접기/펼치기', hint: kbd('⌘\\'), run: () => sidebar.toggle() }]),
      { group: '동작', label: '현재 화면 새로고침', hint: kbd('⌘R'), run: () => reloadCurrent({ veil: true }) },
      ...(isLoggedIn() ? [{ group: '동작', label: '로그아웃', hint: '계정', run: logout }] : [{ group: '동작', label: '네이버 로그인', hint: '계정', run: login }]),
      // 윈도우·도움말 메뉴 항목 — Windows 는 메뉴 막대를 숨겨 팔레트가 주된 찾기 길이다. 이름·단축키는 menu.rs 와 같다.
      { group: '윈도우', label: '새 플레이어 창', hint: kbd('⌘N'), run: () => MENU_ACTIONS['window-player']() },
      { group: '윈도우', label: '채팅 창', hint: kbd('⇧⌘C'), run: () => MENU_ACTIONS['window-chat']() },
      { group: '윈도우', label: '멀티채팅 창', hint: kbd('⇧⌘M'), run: () => MENU_ACTIONS['window-multichat']() },
      { group: '윈도우', label: '통계 창', hint: kbd('⇧⌘T'), run: () => MENU_ACTIONS['window-stats']() },
      { group: '도움말', label: '키보드 단축키', hint: kbd('⌘/'), run: () => MENU_ACTIONS.shortcuts() },
      { group: '도움말', label: '데이터 폴더 열기', hint: '문제 해결', run: () => MENU_ACTIONS['open-logs']() },
    ],
  });
  // [54차 D] 팔레트가 열린 채 시트(단축키·정보·업데이트)를 열면 팔레트를 먼저 닫는다 — 초점을 원래 자리로 돌린 뒤 시트가 그 자리를
  //   '닫으면 돌아갈 곳'으로 적는다. 예전엔 팔레트가 시트 위에 보인 채 Tab·Esc 는 뒤의 시트로 갔다.
  onBeforeSheet(() => { if (palette.isOpen) palette.close({ instant: true }); });
  document.addEventListener('keydown', (e) => {
    // ⌘K 만(Windows 는 Ctrl+K) — 예전엔 Shift·⌃ 를 보지 않아 ⇧⌘K '채팅 지우기'가 팔레트를 여닫았고, macOS 채팅 입력란의
    // ⌃K(줄 끝까지 지우기)도 팔레트를 열었다.
    // [61차] Windows 도 metaKey 로 본다 — index.html 의 캡처 단계 재매핑이 Ctrl+K 를 metaKey=true·ctrlKey=false 로 바꿔 두어,
    //   예전 `IS_WINDOWS ? e.ctrlKey` 는 Windows 에서 늘 거짓이라 Ctrl+K 로 팔레트가 열리지 않았다. ctrlKey 가 남으면 ⌃⌘(Ctrl+Shift+Alt)다.
    if (e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      e.stopImmediatePropagation();
      togglePalette();
    }
  }, true);
}

/** 팔레트 여닫기(⌘K·메뉴 공통). 사진 크게 보기(.mwi-lightbox, z 1000)가 열려 있으면 열지 않는다 — 팔레트(z 150)가 사진 뒤에 열려
 *  입력 초점만 가져가고, 그 Enter 는 보이지 않는 후보를 실행했다(38차 D02). 사진을 닫으면 다시 열린다. */
function togglePalette() {
  if (palette.isOpen) { palette.close(); return; }
  if (document.querySelector('.mwi-lightbox:not(.closing)')) return;
  palette.open();
}

export {
  installLinkGuards,
  installCardMenu,
  palette,
  installPalette,
  togglePalette,
};
