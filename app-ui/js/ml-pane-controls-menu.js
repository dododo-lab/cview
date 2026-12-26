// 멀티라이브 패인 재생 컨트롤 — 메뉴 키보드(↑↓·Home/End·보이게 굴리기)·패인 아이콘·아래 막대와 메뉴 마크업.
// 예전엔 ml-pane-controls.js 에 있던 것이다(모듈 분할) — ml-pane-controls.js 가 다시 내보낸다(머리줄 ⋯·채팅 보기 메뉴도 거기서 가져다 쓴다).
import { watchBarHtml, watchBarEndHtml, watchMenuHtml, recBadgeHtml } from './ml-watch.js';
import { WATCH_ICON } from './watch-actions.js';
import { SUPPORT_ICON, commerceEnabled } from './support.js';

/** 메뉴 안에서 보이는(누를 수 있는) 항목 — 숨은 좁은 화면 전용 항목은 뺀다. */
function menuItems(menu) {
  return [...menu.querySelectorAll('button:not(:disabled), input, select')].filter((el) => el.getClientRects().length > 0);
}

/** 메뉴의 첫 항목으로 초점을 옮긴다(키보드로 열었을 때). */
export function focusFirstMenuItem(menu) {
  menuItems(menu)[0]?.focus({ preventScroll: true });
}

/**
 * 메뉴 키보드 — ↑↓ 로 항목 사이를 돌고 Home/End 로 처음·끝. 슬라이더(range) 위의 ↑↓ 는 값 조절이라 그대로 둔다.
 * 머리줄 ⋯ 메뉴·채팅 보기 메뉴·패인 ⚙/⋯ 메뉴가 같이 쓴다.
 */
export function bindMenuKeys(menu) {
  menu.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || e.target.matches?.('input[type="range"], select')) return;
    const items = menuItems(menu);
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    let next;
    if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (i < 0) next = e.key === 'ArrowDown' ? 0 : items.length - 1;
    else next = (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next].focus({ preventScroll: true });
    keepMenuItemInView(menu, items[next]);
  });
}

/**
 * 스크롤되는 메뉴에서 초점 항목이 보이게 메뉴만 굴린다(40차 T-D09) — preventScroll 로 옮겨 보이지 않는 항목에 초점이 갔다.
 * scrollIntoView 는 overflow:hidden 인 패인·무대까지 굴려 쓰지 않는다. 읽기만 하고 쓰기는 마지막에 한 번.
 */
export function keepMenuItemInView(menu, item) {
  if (!item || menu.scrollHeight <= menu.clientHeight) return;
  const m = menu.getBoundingClientRect();
  const r = item.getBoundingClientRect();
  const top = m.top + menu.clientTop;
  const bottom = top + menu.clientHeight;
  if (r.top < top) menu.scrollTop -= top - r.top + 4;
  else if (r.bottom > bottom) menu.scrollTop += r.bottom - bottom + 4;
}

export const PANE_ICON = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5-13-7.5Z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>',
  sound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>',
  muted: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/></svg>',
  pip: WATCH_ICON.pip,
  expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>',
  fullscreen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  fullscreenExit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>',
  more: WATCH_ICON.more,
  chat: WATCH_ICON.chat,
  info: WATCH_ICON.info,
  live: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="13" rx="2"/><path d="M8 21h8M10.5 9.5v5l4-2.5z"/></svg>',
  retry: WATCH_ICON.retry,
  toLive: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4 5.5v13l9-6.5zM13 5.5v13l7-5V18.5h2v-13h-2v5z"/></svg>',
};

/** 영상 우선 배치의 더 보기에 더하는 항목 — 좁아서 줄에서 접힌 명령까지 모두 여기서 쓸 수 있게. 닫기는 맨 끝. 배치를 끄면 걷는다. */
export function videoMenuHtml() {
  const I = PANE_ICON;
  return `<div class="ml-video-menu" role="none">
        <div class="ml-menu-sep"></div>
        <button class="ml-menu-item" role="menuitem" data-mp="play">${I.play}<span>재생 · 일시정지</span></button>
        <button class="ml-menu-item" role="menuitem" data-ml="audio">${I.sound}<span>소리 켜기 · 끄기</span></button>
        <label class="ml-video-vol"><span>음량</span><input type="range" min="0" max="100" value="100" aria-label="패인 볼륨" data-keep-open></label>
        <button class="ml-menu-item" role="menuitem" data-mp="live">${I.toLive}<span>실시간으로 이동</span></button>
        <button class="ml-menu-item" role="menuitem" data-mp="menu-gear" data-keep-open>${I.gear}<span>재생 설정</span></button>
        <button class="ml-menu-item" role="menuitem" data-mp="fullscreen">${I.fullscreen}<span>전체 화면</span></button>
        <button class="ml-menu-item" role="menuitem" data-ml="move" data-step="-1"><span>앞으로 옮기기</span></button>
        <button class="ml-menu-item" role="menuitem" data-ml="move" data-step="1"><span>뒤로 옮기기</span></button>
        <div class="ml-menu-sep"></div>
        <button class="ml-menu-item" role="menuitem" data-ml="remove"><span>패인 닫기</span></button>
      </div>`;
}

/** 낮은 칸(ml-cards.js lowPane — 늘, 또는 안내가 떠 있는 동안 막대를 한 줄로 합친다)의 더 보기에 더하는 항목 — 막대에서 접힌 명령. 칸이 높아지면 걷는다. */
export function lowMenuHtml() {
  const I = PANE_ICON;
  return `<div class="ml-low-menu" role="none">
        <button class="ml-menu-item" role="menuitem" data-mp="menu-gear" data-keep-open>${I.gear}<span>재생 설정</span></button>
        <button class="ml-menu-item" role="menuitem" data-mp="fullscreen">${I.fullscreen}<span>전체 화면</span></button>
        <button class="ml-menu-item" role="menuitem" data-ml="move" data-step="-1"><span>앞으로 옮기기</span></button>
        <button class="ml-menu-item" role="menuitem" data-ml="move" data-step="1"><span>뒤로 옮기기</span></button>
        <button class="ml-menu-item" role="menuitem" data-ml="remove"><span>패인 닫기</span></button>
      </div>`;
}

/** 패인 고르기 단추의 낭독 이름 — '2 침착맨, 선택됨, 음소거, 채팅 전송 대상'. 순수 함수. */
export function paneLabel({ n, name, selected = false, main = '', heard = false, chat = false }) {
  return [`${n} ${name}`, selected && '선택됨', main === 'pin' ? '메인 고정' : main && '메인', heard ? '듣는 중' : '음소거', chat && '채팅 전송 대상'].filter(Boolean).join(', ');
}

/**
 * 패인 아래 막대·가운데 재생·메뉴 마크업.
 * 막대 순서 — 재생 · 음량 · 실시간 위치 | 담기(녹화·스크린샷·북마크)·설정 | 보기(PiP·넓게·영상+채팅·전체 화면).
 * 전체 화면은 늘 맨 끝이다 — 좁아서 다른 단추가 접혀도 자리가 그대로다.
 */
export function paneControlsHtml() {
  const I = PANE_ICON;
  return `
      <button class="ml-center-play" data-mp="play" aria-label="재생">${I.play}</button>
      <span class="ml-paused-label" aria-hidden="true">일시정지됨</span>
      <div class="spinner ml-buffer" aria-hidden="true"></div>${recBadgeHtml()}
      <div class="ml-pane-bar">
        <button class="ml-pane-btn" data-mp="play" title="일시정지" aria-label="일시정지">${I.pause}</button>
        <div class="ml-vol">
          <button class="ml-pane-btn" data-ml="audio" title="이 패인 소리 켜기" aria-label="이 패인 소리 켜기">${I.muted}</button>
          <input type="range" class="ml-vol-range" min="0" max="100" value="100" aria-label="패인 볼륨">
        </div>
        <button class="ml-live-pill at-edge no-lat" data-mp="live" title="실시간으로 이동" aria-label="실시간으로 이동">${I.toLive}<span class="ml-live-go">실시간으로</span><span class="ml-live-lat">LIVE</span></button>
        <span class="ml-live-now">LIVE</span>
        <span class="ml-pane-cap"></span>
        <div class="grow"></div>${watchBarHtml()}
        <button class="ml-pane-btn" data-mp="gear" title="재생 설정" aria-label="재생 설정" aria-haspopup="menu" aria-expanded="false">${I.gear}</button>
        <button class="ml-pane-btn ml-sec" data-mp="pip" title="PiP" aria-label="PiP">${I.pip}</button>
        <button class="ml-pane-btn ml-sec" data-ml="single" title="이 채널만 크게 (더블클릭)" aria-label="이 채널만 크게">${I.expand}</button>${watchBarEndHtml()}
        <button class="ml-pane-btn" data-mp="fullscreen" title="이 패인 전체 화면" aria-label="전체 화면">${I.fullscreen}</button>
      </div>
      <div class="ml-pane-menu ml-gear-menu" role="menu" aria-label="재생 설정" hidden></div>
      <div class="ml-pane-menu ml-more-pane" role="menu" aria-label="더 보기" hidden>
        <div class="ml-menu-about" aria-hidden="true"><strong></strong><span></span></div>
        <button class="ml-menu-item ml-watch-btn" role="menuitem" data-ml="watch">${I.live}<span>라이브로 크게 보기</span></button>
        <button class="ml-menu-item ml-grid-only" role="menuitem" data-ml="select">${I.chat}<span>이 패인 채팅 보기</span></button>
        ${commerceEnabled() ? `<button class="ml-menu-item ml-grid-only" role="menuitem" data-ml="support" data-tab="cheese">${SUPPORT_ICON.cheese}<span>후원</span></button>
        <button class="ml-menu-item ml-grid-only" role="menuitem" data-ml="support" data-tab="subscribe">${SUPPORT_ICON.subscribe}<span>구독</span></button>` : ''}${watchMenuHtml({
    info: `<button class="ml-menu-item" role="menuitem" data-ml="info">${I.info}<span>채널 정보</span></button>`,
    // 재생 정보는 '다시 연결' 바로 뒤('방송' 묶음) — 메뉴 끝(End 키의 마지막 항목)은 그대로 둔다.
    retry: `<button class="ml-menu-item" role="menuitem" data-ml="retry">${I.retry}<span>다시 연결</span></button><button class="ml-menu-item" role="menuitem" data-mp="diag">${I.info}<span>재생 정보</span></button>`,
    pip: `<button class="ml-menu-item ml-narrow-only" role="menuitem" data-mp="pip">${I.pip}<span>PiP</span><kbd class="ml-menu-key ml-watch-only" data-key-of="pip"></kbd></button>`,
    view: `<button class="ml-menu-item ml-watch-only" role="menuitemcheckbox" aria-checked="false" data-ml="vf">${I.expand}<span>영상 중심</span></button>`,
  })}
        <button class="ml-menu-item ml-narrow-only" role="menuitem" data-ml="single">${I.expand}<span>이 채널만 크게</span></button>
      </div>`;
}
