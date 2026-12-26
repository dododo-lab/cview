// 홈 "방송 중인 팔로잉" — 공용 조각: 탐색 키·Esc 를 위 팝업에 넘길지 가리기, 아이콘·아바타·칸 뼈대, 스크롤 조상, 바뀐 값만 쓰기.
//   2026-12-09 live-following.js 에서 옮겼다(내용 그대로).
import { esc, safeUrl, imageSrc } from './dom.js';

/** 구역 안에서 누르면 키보드로 다루는 중인 키 — Esc·Shift·PageDown 처럼 칸을 옮기지 않는 키는 세지 않는다. */
export const NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab', 'Enter', ' ', 'ContextMenu', 'F10']);
/**
 * 카드보다 위에 떠서 제 Esc 를 받는 것들 — app.js escapeTaken 의 ESC_POPUPS·ESC_LAYERS 와 계정·사용자 말풍선, 메뉴·대화상자 역할 전반.
 * 숨었거나(자신·조상의 hidden·inert, 숨은 화면 안) 닫히는 중인(.exit-ghost·.leaving 조상) 것은 escTakenAbove 가 거른다.
 */
const ESC_ABOVE = '.ctx-menu, .design-menu, .account-pop, .user-pop, .notify-pop, .sheet-scrim, .palette-scrim, '
  + '.quality-menu, .player-panel, .emoji-picker, .chat-tray, .dp-panel, .chat-autocomplete, .ml-pane-menu, .ml-more-menu, '
  + '[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"], [aria-modal="true"]';

/**
 * 제 안에 초점이 있을 때만 Esc 를 받는 팝업 — 보이기만 해서는 카드의 Esc 를 넘기지 않는다. 마우스로 연 계정 메뉴·알림 설정 말풍선은
 * 닫을 Esc 처리가 없어, 넘기면 카드도 메뉴도 Esc 로 닫히지 않았다.
 */
const ESC_FOCUS_ONLY = '.account-pop, .notify-pop';
/** 숨었거나 닫히는 중인 팝업의 조상 표시 — hideWithExit 의 .exit-ghost 사본·dismiss 의 .leaving 시트는 바깥 상자에만 붙는다. */
const ESC_GONE = '[hidden], [inert], .exit-ghost, .leaving';

/** 이번 Esc 를 카드 대신 위에 뜬 다른 팝업이 받아야 하나 — 초점이 그 안에 있거나, 보이는 것이 하나라도 있다. */
export function escTakenAbove(target, own) {
  // 닫힌 팝업 안에 남은 초점은 세지 않는다 — WebKit 은 숨긴 칸의 초점을 바로 떼지 않아, 닫힌 팔레트의 입력칸이 다음 Esc 를 받은 것으로 보였다.
  if (target instanceof Element && !own.contains(target) && !target.closest(ESC_GONE) && target.closest(ESC_ABOVE)) return true;
  for (const el of document.querySelectorAll(ESC_ABOVE)) {
    if (own.contains(el) || el.matches(ESC_FOCUS_ONLY) || el.closest(ESC_GONE)) continue;
    if (el.getClientRects().length) return true; // 그려져 있다(display: none 인 조상 아래가 아니다)
  }
  return false;
}

export const plusIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M12 6v12M6 12h12"/></svg>';
export const starIcon = '<svg class="lf-fav" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.8l2.83 5.74 6.33.92-4.58 4.47 1.08 6.3L12 17.25l-5.66 2.98 1.08-6.3L2.84 9.46l6.33-.92z"/></svg>';
export const chevronUp = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';

export function avatarHtml(url) {
  const src = safeUrl(url);
  return src
    ? `<img class="avatar" src="${esc(imageSrc(src, 'avatar'))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
    : '<span class="avatar"></span>';
}

const playIcon = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>';

/**
 * 한 칸의 뼈대 — 글자·그림은 patch 가 채운다. 작은 칸·썸네일 칸·큰 칸이 같은 뼈대를 쓰고 모양은 CSS 가 바꾼다(is-visual·is-feature) —
 * 차례가 바뀌어 칸이 커지거나 작아져도 요소·초점이 그대로다. 썸네일(.lf-media)은 무대에 오른 칸만 받는다.
 */
export function itemShell() {
  const li = document.createElement('li');
  li.className = 'lf-item';
  li.innerHTML = `<button type="button" class="lf-open" tabindex="-1"><span class="lf-media" aria-hidden="true"></span><span class="lf-why" hidden></span><span class="lf-ava"></span><span class="lf-text">`
    + `<span class="lf-name"><span class="lf-name-text"></span><span class="lf-marks"><span class="lf-vb"></span>${starIcon.replace('<svg ', '<svg hidden ')}<span class="lf-adult" hidden>19</span><span class="lf-new" hidden title="지난번 뒤로 새로 시작">NEW</span></span></span>`
    + '<span class="lf-title"></span>'
    + '<span class="lf-meta"><span class="lf-viewers"><i class="dot" aria-hidden="true"></i><span class="lf-vn"></span></span><span class="lf-cat"></span><span class="lf-up"></span></span>'
    + `</span><span class="lf-cta" aria-hidden="true">${playIcon}시청하기</span></button><button type="button" class="lf-add" data-ml-add tabindex="-1" title="멀티라이브에 추가">${plusIcon}<span class="lf-add-text">멀티라이브</span></button>`;
  return li;
}

/** 세로로 스크롤되는 가장 가까운 조상(홈은 .page) — 없으면 문서. */
export function scrollParentOf(el) {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return document.scrollingElement;
}

// 값이 바뀐 곳만 쓴다 — 같은 글을 다시 쓰면 글자 노드가 새로 생겨 화면 낭독기가 다시 읽거나 선택이 풀린다.
export function setText(el, v) { if (el.textContent !== v) el.textContent = v; }
export function setAttr(el, name, v) { if (el.getAttribute(name) !== v) el.setAttribute(name, v); }
