// 팝오버·메뉴 공용 틀(1.0 화면 구조 개편) — 열린 동안의 문서 리스너(바깥 누름·Esc·창 blur·전체 화면 바뀜·크기)와
//   '같은 자리에는 하나만 열림'·aria-expanded·초점 되돌리기·뷰포트 안에 놓기를 한곳에서 맡는다.
//   예전엔 메뉴마다 같은 일을 손으로 했고, 닫는 길 하나에서 리스너 떼기를 빠뜨리면 document 리스너와 클로저가 영구히 남았다
//   (39차·40차에 몇 번 고친 종류). 여기서는 붙인 리스너를 handle 이 모두 기억했다가 close() 한 번에 뗀다.
//
//   const pop = openPopover(menu, { slot: 'ctx-menu', anchor: btn, escape: 'outside', blur: true, onClose: (restore) => { … } });
//   pop.listen(window, 'resize', place);  // 닫을 때 함께 뗀다
//   pop.close(true);                      // 여러 번 불러도 한 번만 닫는다
//
//   바깥 누름·Esc·blur·전체 화면이 닫으려 할 때는 onDismiss(reason, event) 를 부른다 — 기본은 close(reason === 'escape').
//   요소를 지우고 초점을 돌리는 일은 onClose(restore) 가 한다(기본: 요소 제거). 위치·항목 키보드는 아래 도우미를 쓴다.

/** @typedef {'outside'|'escape'|'blur'|'fullscreen'} DismissReason */

/**
 * @typedef {object} PopoverHandle
 * @property {(restore?: boolean) => void} close 닫는다(리스너 떼기 → aria-expanded=false → onClose). 두 번째부터는 아무것도 하지 않는다.
 * @property {(target: EventTarget, type: string, fn: EventListenerOrEventListenerObject, opts?: boolean|AddEventListenerOptions) => void} listen
 *   열린 동안만 둘 리스너 — 닫을 때 함께 뗀다.
 * @property {(fn: () => void) => void} onCleanup 닫을 때 함께 부를 정리(관찰자 끊기 등).
 * @property {() => boolean} isOpen
 */

/** 자리(slot)마다 지금 열린 팝오버 — 같은 자리에 새로 열면 앞의 것을 먼저 닫는다. */
const slots = new Map();

/**
 * @param {HTMLElement} el 팝오버 요소(이미 문서에 붙어 있다)
 * @param {{
 *   slot?: string|null,
 *   anchor?: HTMLElement|null,
 *   expanded?: boolean,
 *   outside?: 'pointerdown'|'mousedown'|false,
 *   deferOutside?: boolean,
 *   outsideCapture?: boolean,
 *   isOutside?: (target: EventTarget|null) => boolean,
 *   escape?: false|'outside',
 *   blur?: boolean,
 *   fullscreen?: boolean,
 *   onDismiss?: (reason: DismissReason, event: Event) => void,
 *   onClose?: (restore: boolean) => void,
 * }} [opts]
 * @returns {PopoverHandle}
 */
export function openPopover(el, {
  slot = null,
  anchor = null,
  expanded = Boolean(anchor),
  outside = 'pointerdown',
  deferOutside = true,
  outsideCapture = true,
  isOutside,
  escape = false,
  blur = false,
  fullscreen = false,
  onDismiss,
  onClose = () => el.remove(),
} = {}) {
  if (slot) slots.get(slot)?.close();
  /** @type {Array<() => void>} */
  const cleanups = [];
  let open = true;
  /** @type {PopoverHandle} */
  const handle = {
    close(restore = false) {
      if (!open) return;
      open = false;
      if (slot && slots.get(slot) === handle) slots.delete(slot);
      // 붙인 순서의 반대로 — 리스너는 요소가 이미 빠졌어도(전역 Esc·시트가 먼저 지움) 반드시 뗀다.
      for (const off of cleanups.splice(0).reverse()) off();
      if (expanded && anchor) anchor.setAttribute('aria-expanded', 'false');
      onClose(Boolean(restore));
    },
    listen(target, type, fn, opts) {
      if (!open) return;
      target.addEventListener(type, fn, opts);
      cleanups.push(() => target.removeEventListener(type, fn, opts));
    },
    onCleanup(fn) {
      if (open) cleanups.push(fn); else fn();
    },
    isOpen: () => open,
  };
  if (slot) slots.set(slot, handle);
  if (expanded && anchor) anchor.setAttribute('aria-expanded', 'true');
  const dismiss = onDismiss || ((/** @type {DismissReason} */ reason) => handle.close(reason === 'escape'));
  const outsideOf = isOutside || ((/** @type {any} */ t) => !el.contains(t) && !(anchor && anchor.contains(t)));
  if (outside) {
    const onDown = (/** @type {Event} */ e) => { if (outsideOf(e.target)) dismiss('outside', e); };
    // 여는 누름(같은 pointerdown/mousedown 의 뒤 단계)이 바로 닫지 않게 다음 틱에 단다 — 그 사이 닫혔으면 달지 않는다.
    // 잡는 단계(기본)가 아니면 거품 단계 — 안쪽 처리기가 전파를 멈추면 닫지 않는다(예전 메뉴별 동작 그대로).
    if (deferOutside) setTimeout(() => handle.listen(document, outside, onDown, outsideCapture), 0);
    else handle.listen(document, outside, onDown, outsideCapture);
  }
  if (escape === 'outside') {
    // 마우스로 열면 초점이 팝오버 밖이라 팝오버의 keydown 이 불리지 않는다 — 잡는 단계에서 먼저 받아 이 팝오버만 닫고 소비한다
    // (app-escape.js 의 전역 Esc 는 defaultPrevented 를 본다). 팝오버 안의 Esc 는 팝오버 자신의 keydown 이 맡는다.
    handle.listen(document, 'keydown', (/** @type {Event} */ e) => {
      const k = /** @type {KeyboardEvent} */ (e);
      if (k.key !== 'Escape' || el.contains(/** @type {Node} */ (k.target))) return;
      k.preventDefault();
      k.stopPropagation();
      dismiss('escape', k);
    }, true);
  }
  if (blur) handle.listen(window, 'blur', (/** @type {Event} */ e) => dismiss('blur', e));
  if (fullscreen) handle.listen(document, 'fullscreenchange', (/** @type {Event} */ e) => dismiss('fullscreen', e));
  return handle;
}

/** 그 자리에 열린 팝오버를 닫는다(없으면 아무것도 하지 않는다). @param {string} slot @param {boolean} [restore] */
export function closePopover(slot, restore = false) {
  slots.get(slot)?.close(restore);
}

/**
 * 점(x, y)에 띄우되 창 안에 들어오게 — 크기는 offset 으로 잰다(여는 움직임의 scale 중 사각형은 작게 잡혀 끝에서 조금 나갔다, 73차).
 * @param {HTMLElement} el @param {number} x @param {number} y @param {number} [margin]
 */
export function placeAtPoint(el, x, y, margin = 8) {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  el.style.left = `${Math.max(margin, Math.min(x, window.innerWidth - w - margin))}px`;
  el.style.top = `${Math.max(margin, Math.min(y, window.innerHeight - h - margin))}px`;
}

/**
 * 메뉴 항목 키보드(WAI-ARIA 메뉴) — ↑/↓(가로 메뉴면 ←/→도) 로 옆 항목, Home/End 로 처음·끝. 끝에서 처음으로 돈다.
 *   지금 초점이 항목 밖(-1)이면 ↓ 는 첫 항목, ↑ 는 마지막 항목. 해당 키가 아니면 null.
 * @param {string} key @param {number} index 지금 항목 순번(없으면 -1) @param {number} count
 * @param {{ horizontal?: boolean }} [opts]
 * @returns {number|null}
 */
export function menuKeyIndex(key, index, count, { horizontal = false } = {}) {
  if (!count) return null;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  const next = key === 'ArrowDown' || (horizontal && key === 'ArrowRight');
  const prev = key === 'ArrowUp' || (horizontal && key === 'ArrowLeft');
  if (!next && !prev) return null;
  if (index < 0) return next ? 0 : count - 1;
  return (index + (next ? 1 : -1) + count) % count;
}

/** 초점을 돌려줄 수 있는 요소면 돌려준다(문서에 붙어 있고 body 가 아니며 focus 가 있다). @param {Element|null|undefined} el */
export function focusBack(el) {
  if (el && el !== document.body && el.isConnected && typeof (/** @type {HTMLElement} */ (el)).focus === 'function') {
    /** @type {HTMLElement} */ (el).focus({ preventScroll: true });
    return true;
  }
  return false;
}
