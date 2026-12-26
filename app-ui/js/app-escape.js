// CView 메인 — Esc·팝업·떠 있는 메뉴 닫기, 화면 폭 단계(app.js 에서 나눔, 2026-12-08).
import { closeUserPop } from './chat-user-pop.js';
import { pages } from './app-state.js';
import { sidebar } from './app-sidebar.js';

// Esc 는 맨 위의 것 하나만 닫는다 — 메뉴·시트·입력란이 먼저 받고, 아무것도 없을 때만 시청 화면을 닫는다.
const ESC_POPUPS = ':is(.quality-menu, .vt-menu, .player-panel, .emoji-picker, .chat-tray, .dp-panel, .chat-autocomplete, .ml-pane-menu, .ml-more-menu, .ml-watch-overflow, .chat-picker:not(.chat-picker-required)):not([hidden], .exit-ghost)';
// [65차] 채팅 창 '채널 바꾸기' 목록 — 마우스로 열면(WebKit 은 단추 클릭에 초점을 주지 않음) 초점이 body 라 목록 쪽 Esc 처리기가
//   듣지 못해 닫히지 않았다. 채널 없이 연 창의 필수 목록(.chat-picker-required)은 닫지 않는다.
const ESC_LAYERS = '.sheet-scrim:not(.leaving), .palette-scrim:not([hidden], .exit-ghost)';
/** 시트(.sheet-scrim)가 열리면 떠 있던 팝오버·메뉴를 닫는다 — 팝오버 층(z 120)이 시트(z 80)보다 높아 확인 창 위에 남았다(감사 UX-H06).
 *  층 순서를 바꾸면 시트 안에서 여는 메뉴가 시트 밑에 깔리므로, 순서는 두고 여는 순간 닫는다. */
/**
 * 화면(.page) 폭 단계 클래스 — w-lt670·w-lt770·w-lt870(사이드바 232px 를 뺀 예전 화면 폭 900·1000·1100 기준), w-lt740 은 Windows 홈 머리줄.
 * 인사이트 패널이 열려 본문만 좁아질 때도 좁은 배치가 걸리게(app.css). 숨은 화면은 폭이 0 이라 건드리지 않는다.
 */
function watchPageWidths(root) {
  const STEPS = [670, 740, 770, 870];
  // 잰 폭은 모아 두었다가 다음 프레임에 클래스로 — 크기 감시 콜백 안에서 바로 바꾸면 뒤이은 다른 감시(채팅 분할기 등)의
  // 크기 읽기가 강제 레이아웃이 됐다(perf P01). 같은 단계면 건드리지 않는다.
  const pending = new Map();
  let raf = 0;
  const flush = () => {
    raf = 0;
    for (const [el, w] of pending) {
      for (const s of STEPS) { const on = w < s; if (el.classList.contains(`w-lt${s}`) !== on) el.classList.toggle(`w-lt${s}`, on); }
    }
    pending.clear();
  };
  const ro = new ResizeObserver((entries) => {
    for (const { target, borderBoxSize, contentRect } of entries) {
      if (!contentRect.width) continue;
      const box = borderBoxSize && borderBoxSize[0];
      pending.set(target, box ? box.inlineSize : contentRect.width);
    }
    if (pending.size && !raf) raf = requestAnimationFrame(flush);
  });
  for (const p of root.querySelectorAll(':scope > .page')) ro.observe(p);
}

function closeFloatingOnSheet() {
  const close = () => {
    closeUserPop();
    sidebar?.closeAccountMenu?.();
    for (const m of document.querySelectorAll(':is(.ctx-menu, .design-menu)')) m.remove();
  };
  new MutationObserver((records) => {
    if (records.some((r) => [...r.addedNodes].some((n) => n.nodeType === 1 && n.classList.contains('sheet-scrim')))) close();
  }).observe(document.body, { childList: true });
  window.addEventListener('cview:dialog-open', close); // 전체 화면 안에 뜬 시트는 body 에 붙지 않는다(dom.js mountDialog)
}

/** 시청 화면 밖의 Esc — 떠 있는 패널·메뉴만 닫는다(입력란 초점·화면 이동은 그대로). 예전엔 시청 화면에서만 닫혔다(감사 UX-H24). */
function closePopupsOnEscape(e) {
  if (e.defaultPrevented) return;
  const popups = document.querySelectorAll(ESC_POPUPS);
  // 안에 초점이 있던 팝업(멀티채팅·채팅 창의 멘션 모음·후원 목록 등)을 닫으면 연 자리로 돌려준다 — 예전엔 숨기기만 해
  // 초점이 body 로 떨어졌고 다음 Tab 은 사이드바 맨 위부터였다(시청 화면 쪽 escapeTaken 은 이미 돌려준다).
  const inside = [...popups].some((p) => p.contains(document.activeElement));
  for (const p of popups) p.hidden = true;
  if (inside) restoreFocusBeforePopup();
  const layers = document.querySelectorAll(':is(.ctx-menu, .design-menu)');
  for (const m of layers) m.remove();
  if (popups.length || layers.length || pages.multilive?.studio?.closePopup()) e.preventDefault();
}

// 팝업 바깥에서 마지막으로 초점을 받은 요소 — 제 Esc 처리가 없는 팝업(플레이어 설정·멘션 모음 등)을 여기서 닫을 때
// 초점을 돌려줄 곳. 예전엔 숨기기만 해 초점이 body 로 떨어졌고, 다음 Tab 은 문서 처음부터, 한 번 더 Esc 는 시청 화면을 닫았다.
let focusBeforePopup = null;
document.addEventListener('focusin', (e) => {
  const t = e.target;
  if (t instanceof Element && !t.closest(ESC_POPUPS)) focusBeforePopup = t;
});
/** 팝업을 닫은 뒤 초점을 팝업 바깥의 마지막 자리로 — 그 자리가 아직 보일 때만. */
function restoreFocusBeforePopup() {
  const back = focusBeforePopup;
  if (back && back.isConnected && back.getClientRects().length && !back.closest('[inert], [hidden]')) back.focus({ preventScroll: true });
}
function escapeTaken(e) {
  if (e.defaultPrevented) return true;
  const popups = document.querySelectorAll(ESC_POPUPS);
  if (popups.length) {
    const active = document.activeElement;
    const inside = [...popups].some((p) => p.contains(active));
    for (const p of popups) p.hidden = true;
    if (inside) restoreFocusBeforePopup();
    return true;
  }
  // 채널 추가 사이드바 — 안에 초점이 없을 때의 Esc 는 찾는 글을 지우거나 사이드바만 닫는다(라이브 단독 보기를 닫지 않게).
  const drawer = !pages.multilive.root.hidden && pages.multilive.addBar.isOpen;
  if (drawer) { e.preventDefault(); pages.multilive.addBar.escape(); return true; }
  const layer = document.querySelector('.ctx-menu, .design-menu');
  if (layer) { layer.remove(); return true; } // 초점을 받지 않는 메뉴 — 제 Esc 처리가 불리지 않는다
  if (document.querySelector(ESC_LAYERS)) return true;
  if (pages.multilive.studio.closePopup()) return true; // 좁은 창의 '제어' 팝업
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) { t.blur(); return true; }
  return false;
}

export {
  ESC_LAYERS,
  watchPageWidths,
  closeFloatingOnSheet,
  closePopupsOnEscape,
  escapeTaken,
};
