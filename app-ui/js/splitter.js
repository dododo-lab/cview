// 플레이어 ↔ 채팅 사이 너비 조절 — 원본 MultiChatPanelWidthPolicy / SplitResizeGeometry 근사.
//
// 채팅 너비는 [min, max] 안에서, 그리고 플레이어 쪽이 최소 폭을 지키는 만큼만 넓힌다.
// 드래그로 바꾸고, 두 번 누르면 기본값, 채팅 머리의 버튼으로 접고 편다. 화면별로 기억한다.

const ICON_COLLAPSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 6l6 6-6 6M4 4v16"/></svg>';
const ICON_CHAT = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4V5Z"/></svg>';

import { motionReduced } from './motion.js';

/**
 * [66차] 끄는 동안 Esc 로 끌기를 취소한다 — `cancel` 이 시작값으로 되돌리고 저장 없이 끝낸다. 돌려준 함수로 뗀다.
 * pointerdown 의 preventDefault 로 초점이 손잡이에 가지 않아, 예전엔 Esc 가 문서 Esc(app.js)로 가 시청 화면을 닫았고
 * 끌던 폭·비율은 손을 떼면 그대로 저장됐다. 창 캡처 단계라 문서·요소 처리기보다 먼저 받는다.
 */
export function escToCancelDrag(cancel) {
  const on = (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    cancel();
  };
  window.addEventListener('keydown', on, true);
  return () => window.removeEventListener('keydown', on, true);
}

/**
 * [41차 M-24] 채팅이 살짝 나타나기(.chat-opening) — 모션 줄이기면 class 도, 다시 걸기용 강제 레이아웃(offsetWidth)도 없이.
 * 예전엔 줄이기에서도 offsetWidth 를 읽고 class 를 붙였는데, 애니메이션이 없어 animationend 가 오지 않아 class 가 남았다
 * (나중에 모션을 켜면 다른 변화에 페이드가 다시 돌 수 있었다).
 */
function playChatOpening(chat) {
  // 빠르게 다시 열 때 진행 중인 효과를 처음부터 재생하거나 강제 레이아웃을 하지 않는다.
  if (motionReduced()) {
    chat.classList.remove('chat-opening');
    return;
  }
  chat.classList.add('chat-opening');
}

export const CHAT_WIDTH = Object.freeze({ min: 260, max: 620, default: 340, minStage: 420 });
/** 영상 위 채팅(오버레이) 폭 — 시청 화면(viewer-extras)·멀티라이브(ml-watch)가 chat.overlayWidth 를 이 범위로 쓴다. */
export const OVERLAY_WIDTH = Object.freeze({ min: 240, max: 560, default: 320 });

/** 오버레이 폭 보정 — 순수 함수. */
export function clampOverlayWidth(width) {
  const w = Number(width);
  return Math.round(Math.min(OVERLAY_WIDTH.max, Math.max(OVERLAY_WIDTH.min, Number.isFinite(w) && w > 0 ? w : OVERLAY_WIDTH.default)));
}

/** 채팅 너비 보정 — 순수 함수. 컨테이너가 좁으면 플레이어 최소 폭을 먼저 지킨다. */
export function clampChatWidth(width, containerWidth, limits = CHAT_WIDTH) {
  const w = Number.isFinite(width) ? width : limits.default;
  const roomForChat = Number.isFinite(containerWidth) && containerWidth > 0
    ? containerWidth - limits.minStage : limits.max;
  const upper = Math.max(limits.min, Math.min(limits.max, roomForChat));
  return Math.round(Math.min(upper, Math.max(limits.min, w)));
}

/**
 * 좁은 창 자동 접기 — 순수 함수. 채팅 최소 폭과 플레이어 최소 폭이 함께 들어가지 않으면(예: 640px 창의 멀티라이브)
 * 채팅이 화면 절반을 차지해 영상이 너무 작아진다. 그때는 채팅을 접어 두고 '채팅' 버튼으로 연다(저장하지 않는다).
 */
export function tooNarrowForChat(containerWidth, limits = CHAT_WIDTH) {
  return Number.isFinite(containerWidth) && containerWidth > 0 && containerWidth < limits.min + limits.minStage;
}

/** 너비 안내 — 끝값(최소·최대·기본)이면 그 이름을 붙인다. 화면 읽기(aria-valuetext)와 끄는 동안 뜨는 표에 함께 쓴다. 순수 함수. */
export function chatWidthLabel(width, max, limits = CHAT_WIDTH) {
  const tag = width <= limits.min ? '최소' : (width >= max ? '최대' : (width === limits.default ? '기본' : ''));
  return tag ? `${width}px · ${tag}` : `${width}px`;
}

/**
 * 올려 읽는 중인 채팅 목록의 기준 줄 — 칸 폭이 바뀌면 줄이 다시 감겨 높이가 바뀌는데 scrollTop 은 그대로라, 보던 줄이
 * 위아래로 밀려났다(WebKit 은 스크롤 앵커링이 없다). 바닥을 따라가는 목록은 chat-follow 의 ResizeObserver 가 맡으므로 뺀다.
 * 보이는 첫 줄은 반씩 나눠 찾는다(줄 수백 개를 다 재지 않게). 숨긴 줄(높이 0)은 건너뛴다.
 */
function captureAnchors(chat) {
  const out = [];
  for (const list of chat.querySelectorAll('.chat-list')) {
    if (list.closest('[hidden]')) continue;
    const a = anchorOf(list);
    if (a) out.push([list, a.line, a.off]);
  }
  return out;
}

/**
 * [56차 1059-C01] 거르기(검색·이 사람만 보기)로 숨은 줄인가 — 클래스만 본다(좌표를 읽지 않는다). app.css 의 숨김 규칙과 같은 기준:
 * .searching 은 search-match·system 이 아닌 줄과 구분선, .solo(목록 또는 .ml-mc-grid.solo 칸)는 solo-match·system 이 아닌 줄과 구분선,
 * 멀티채팅의 .search-hidden 은 늘.
 */
function filteredOut(el, searching, solo) {
  const c = el.classList;
  if (c.contains('search-hidden')) return true;
  if (!searching && !solo) return false;
  if (c.contains('read-divider')) return true;
  if (!c.contains('chat-line') || c.contains('system')) return false;
  return (searching && !c.contains('search-match')) || (solo && !c.contains('solo-match'));
}

/** 목록 하나의 기준 줄 — 바닥 근처(따라가는 중)거나 줄이 없으면 null. 보이는 첫 줄은 반씩 나눠 찾는다. */
function anchorOf(list) {
  if (!list.clientHeight || list.scrollHeight - list.scrollTop - list.clientHeight < 40) return null;
  // [56차 1059-C01] 검색·이 사람만 보기 중이면 보이는 줄만 모아 그 안에서 나눠 찾는다 — 예전엔 가운데 줄이 숨어 있으면 높이가 있는
  //   줄이 나올 때까지 숨은 형제마다 getBoundingClientRect 를 불러, 숨은 구간이 길면(375줄 중 20줄 일치) 365번 읽었다.
  const searching = list.classList.contains('searching');
  const solo = list.classList.contains('solo') || Boolean(list.closest('.ml-mc-grid.solo'));
  const kids = searching || solo ? [...list.children].filter((el) => !filteredOut(el, searching, solo)) : list.children;
  if (!kids.length) return null;
  const top = list.getBoundingClientRect().top;
  let lo = 0;
  let hi = kids.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    let j = mid;
    while (j < hi && filteredOut(kids[j], false, false)) j += 1; // 멀티채팅 .search-hidden 은 목록 표시가 없어 여기서 건너뛴다
    let r = kids[j].getBoundingClientRect();
    while (!r.height && j < hi) r = kids[++j].getBoundingClientRect();
    if (r.height && r.bottom <= top + 1) lo = j + 1; else hi = mid;
  }
  let i = lo;
  while (i < kids.length && (filteredOut(kids[i], false, false) || !kids[i].getBoundingClientRect().height)) i += 1;
  const line = kids[i];
  return line ? { line, off: line.getBoundingClientRect().top - top } : null;
}

const keptRoots = new WeakSet();
/**
 * 창 크기를 바꿔도 올려 읽던 줄을 제자리에(27차) — 26차에는 너비 막대·키 조절만 기준 줄을 붙들어, 창을 줄이거나 늘리면(칸 폭이 창을
 * 따르는 채팅 창·멀티채팅 칸·멀티라이브 칸, 사이드 채팅 폭이 창에 맞춰 줄 때) 줄이 다시 감기며 보던 줄이 위아래로 밀렸다(WebKit 은
 * 스크롤 앵커링이 없다). 목록을 스크롤할 때마다 보이는 첫 줄과 그 위치를 적어 두고, 목록 상자 크기가 바뀌면(ResizeObserver —
 * 레이아웃 뒤·페인트 전) 그 줄을 같은 자리로 되돌린다. 바닥을 따라가는 목록은 적지 않는다(chat-follow 가 바닥으로 내린다).
 * 스크롤 이벤트 때는 레이아웃이 끝나 있어 재는 값이 공짜다(따라가기 onScroll 도 같은 때 scrollHeight 를 읽는다).
 */
export function keepReadingPlace(root) {
  if (!root || keptRoots.has(root) || typeof ResizeObserver !== 'function') return;
  keptRoots.add(root);
  const marks = new WeakMap();
  const watched = new WeakSet();
  const ro = new ResizeObserver((entries) => {
    for (const { target: list } of entries) {
      const m = marks.get(list);
      if (!m || !m.line.isConnected || !list.isConnected || !list.clientHeight) continue;
      const r = m.line.getBoundingClientRect();
      if (!r.height) { marks.delete(list); continue; } // 기준 줄이 검색·이 사람만 보기로 숨었다
      const d = r.top - list.getBoundingClientRect().top - m.off;
      if (Math.abs(d) >= 1) list.scrollTop += d;
    }
  });
  root.addEventListener('scroll', (e) => {
    const list = e.target;
    if (!list || !list.classList || !list.classList.contains('chat-list') || document.hidden) return;
    const a = anchorOf(list);
    if (a) marks.set(list, a); else marks.delete(list);
    if (!watched.has(list)) { watched.add(list); ro.observe(list); }
  }, { capture: true, passive: true });
}

function restoreAnchors(anchors) {
  for (const [list, line, off] of anchors) {
    if (!line.isConnected) continue;
    const d = line.getBoundingClientRect().top - list.getBoundingClientRect().top - off;
    if (Math.abs(d) >= 1) list.scrollTop += d;
  }
}

function load(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}

function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 이번 실행만 */ }
}

/**
 * @param {{ container: HTMLElement, chat: HTMLElement, key: string, aside?: HTMLElement | null }} opts
 *   container — 플레이어 영역과 채팅을 가로로 담은 요소, chat — `.chat` 패널
 *   aside — 같은 줄에 놓이는 다른 칸(채널 목록). 보이는 동안 그 폭은 플레이어와 채팅이 나눌 몫에서 뺀다
 *   auto — 본문 폭 → { width, fold, minStage } 또는 null. 저장된 값이 없을 때의 폭·접힘과 도킹할 때 남길 무대 폭(멀티라이브 영상 우선 배치).
 *          temp(쓰던 폭) → 잠시 쓸 폭. 저장된 값보다 앞서지만 저장하지 않고, 직접 조절하면 놓는다(멀티라이브 '영상 중심').
 *          null 이면 아래의 예전 규칙 그대로다. 저절로 접은 것은 저장하지 않는다
 *   onLayout(lost) — 채팅이 접히거나 영상 위로 겹쳐 열린 뒤. lost 면 채팅 안에 있던 초점이 갈 곳을 잃었다(펼치기 단추를 숨긴 화면)
 * @returns {{ refresh: () => void }} refresh — auto 의 답이 바뀌었을 때 다시 맞춘다
 */
export function installChatSplitter({ container, chat, key, aside = null, auto = null, onLayout = null }) {
  const storeKey = `cview.chatPanel.${key}`;
  keepReadingPlace(chat);
  const saved = load(storeKey);
  const state = { width: CHAT_WIDTH.default, collapsed: false, ...(saved || {}) };
  let touched = Boolean(saved); // 저장된 값이 있거나 이번에 직접 바꿨다 — auto 의 처음 폭·접힘보다 앞선다
  let manual = false; // 잠시 쓰는 폭(auto 의 temp) 위에서 직접 조절했다
  const ruleFor = (box) => {
    const rule = auto?.(box) || null;
    const base = rule?.width && !touched ? rule.width : state.width; // 저장할 때는 이 값 — temp 는 저장하지 않는다
    return { rule, limits: rule ? { ...CHAT_WIDTH, minStage: rule.minStage } : CHAT_WIDTH, base, width: rule?.temp && !manual ? rule.temp(base) : base };
  };

  const handle = document.createElement('div');
  handle.className = 'chat-splitter';
  handle.title = '끌어서 채팅 너비 조절 · 두 번 눌러 기본값';
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', '채팅 너비');
  handle.setAttribute('aria-valuemin', String(CHAT_WIDTH.min));
  // 키보드로도 조절 — ←/→ 16px, Home/End 최소·최대, Enter 기본값(L-8).
  handle.tabIndex = 0;
  chat.before(handle);
  // 끄는 동안(과 키로 바꾼 직후) 막대 옆에 지금 너비 — 끝값이면 '최소·최대·기본'까지(26차)
  const tip = document.createElement('span');
  tip.className = 'chat-width-tip';
  tip.setAttribute('aria-hidden', 'true');
  tip.hidden = true;
  handle.append(tip);
  let tipTimer = 0;
  const showTip = (sticky) => {
    clearTimeout(tipTimer);
    tip.textContent = handle.getAttribute('aria-valuetext') || '';
    tip.hidden = false;
    if (!sticky) tipTimer = setTimeout(() => { tip.hidden = true; }, 1200);
  };

  const collapse = document.createElement('button');
  collapse.className = 'icon-btn chat-collapse';
  collapse.title = '채팅 접기';
  collapse.setAttribute('aria-label', '채팅 접기');
  collapse.innerHTML = ICON_COLLAPSE;
  collapse.setAttribute('aria-expanded', 'true');
  chat.querySelector('.chat-header').append(collapse);

  const reopen = document.createElement('button');
  reopen.className = 'chat-reopen';
  reopen.title = '채팅 펼치기';
  reopen.setAttribute('aria-label', reopen.title);
  reopen.innerHTML = `${ICON_CHAT}<span>채팅</span>`;
  reopen.setAttribute('aria-expanded', 'false');
  container.append(reopen);

  // 좁아서 저절로 접힌 동안 사용자가 '채팅'을 눌러 열었는지 — 이번 실행만 기억하고, 다시 넓어지면 잊는다.
  let openWhileNarrow = false;
  /** 플레이어와 채팅이 나눠 쓰는 폭. */
  const room = () => {
    const box = container.getBoundingClientRect().width;
    const taken = aside && box > 0 ? aside.offsetWidth : 0;
    // 옆 칸과의 틈 — 칸 사이 gap 이나 옆 칸 바깥 여백(멀티라이브는 레일 margin-right, live-studio.css) 어느 쪽이든 뺀다.
    const gap = (parseFloat(getComputedStyle(container).columnGap) || 0) + (taken ? parseFloat(getComputedStyle(aside).marginRight) || 0 : 0);
    return taken ? box - taken - gap : box;
  };
  let applied = false; // 첫 배치를 마쳤는가 — 처음 접힘 복원에는 펼침 모션을 쓰지 않는다
  // [55차 C] opening === true — 사용자가 '채팅'을 눌러 펼칠 때만 나타나기 모션. 창 크기로 자동 접힘 경계를 넘나들 때마다 채팅 전체가
  //   투명도 0 부터 다시 나타났다(감사 1622-STATES02). 관찰자는 인자로 알림 목록을 넘기므로 true 와만 비교한다.
  const apply = (opening = false) => {
    const box = room();
    // (감사 CZ) 숨은 화면(폭 0)에서 부르면 '좁은 창'으로 보고 채팅을 접고 너비를 최소로 잘랐다 — 보일 때 ResizeObserver 가 다시 부른다.
    if (!(box > 0)) return;
    // 멀티라이브 '오버레이 채팅'은 이미 영상 위에 떠 있어 좁은 창 접기를 하지 않는다(그 모드에선 '채팅' 버튼도 숨는다)
    const overlay = container.classList.contains('chat-overlay');
    // 시청 화면 오버레이(chat-mode-overlay)도 영상 위에 떠 플레이어 폭을 먹지 않는다 — 예전엔 좁은 창(680px 아래)에서 오버레이로
    // 둔 채팅까지 저절로 접혀 사라졌다. 그 모드는 '채팅' 펼치기 단추가 보이므로 직접 접기는 그대로 따른다.
    const floating = overlay || container.classList.contains('chat-mode-overlay');
    const { rule, limits, width: wanted } = ruleFor(box);
    if (!rule?.temp) manual = false;
    const narrow = tooNarrowForChat(box, limits) && !floating;
    if (!narrow) openWhileNarrow = false;
    // 오버레이 채팅에서는 접지 않는다 — 그 모드는 '채팅' 펼치기 단추를 숨기므로(multilive.css), 사이드에서 접어 둔 채
    // 오버레이로 바꾸면 채팅을 다시 열 길이 없었다(감사 UX-C07). 저장된 접힘은 사이드로 돌아가면 그대로 쓴다.
    const collapsed = !overlay && (state.collapsed || (narrow && !openWhileNarrow) || Boolean(rule && !touched && rule.fold && !floating && !narrow));
    const width = clampChatWidth(wanted, box, limits);
    const was = chat.classList.contains('collapsed');
    const wasOver = chat.classList.contains('narrow-open');
    // 접기·펼치기 단추는 누르면 숨는다 — 키보드 초점이 문서 처음으로 떨어지지 않게 반대쪽 단추로 옮긴다(26차)
    const focusBack = was !== collapsed && (document.activeElement === (collapsed ? collapse : reopen) || (collapsed && chat.contains(document.activeElement)));
    chat.style.width = `${width}px`;
    chat.classList.toggle('collapsed', collapsed);
    // 펼칠 때만 살짝 나타난다(처음 배치·저장값 복원은 빼고). 모션 줄이기면 전역 규칙이 시간을 0 으로 만든다.
    if (was && !collapsed && applied && opening === true) playChatOpening(chat);
    chat.classList.toggle('auto-collapsed', collapsed && !state.collapsed);
    chat.classList.toggle('narrow-open', narrow && !collapsed); // 좁은 창에서 연 채팅은 영상 위에 겹친다(영상을 밀어내지 않게)
    handle.hidden = collapsed || narrow;
    reopen.hidden = !collapsed;
    collapse.setAttribute('aria-expanded', String(!collapsed));
    reopen.setAttribute('aria-expanded', String(!collapsed));
    const max = clampChatWidth(CHAT_WIDTH.max, box, limits);
    handle.setAttribute('aria-valuenow', String(width));
    handle.setAttribute('aria-valuemax', String(max));
    handle.setAttribute('aria-valuetext', chatWidthLabel(width, max));
    let lost = false; // 초점을 옮길 단추가 보이지 않는다 — 부르는 화면이 받는다(onLayout)
    if (focusBack) {
      const to = collapsed ? reopen : collapse;
      if (!to.hidden && to.offsetParent) to.focus({ preventScroll: true });
      else lost = true;
    }
    applied = true;
    if (onLayout && (was !== collapsed || wasOver !== (narrow && !collapsed))) onLayout(lost);
  };
  const endOpening = (e) => {
    if (e.target === chat && e.animationName === 'chat-panel-in') chat.classList.remove('chat-opening');
  };
  chat.addEventListener('animationend', endOpening);
  chat.addEventListener('animationcancel', endOpening);
  const persist = () => save(storeKey, { width: state.width, collapsed: state.collapsed });

  handle.addEventListener('pointerdown', (e) => {
    // 왼쪽 단추만 — 예전엔 오른쪽 클릭(⌃클릭)도 끌기를 시작해 메뉴 대신 너비가 바뀌었다
    if (e.button !== 0 || e.ctrlKey) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    container.classList.add('resizing');
    const right = container.getBoundingClientRect().right;
    const anchors = captureAnchors(chat); // 올려 읽던 자리를 끄는 내내 붙든다
    const startWidth = state.width;
    const startTouched = touched;
    const startManual = manual;
    let cancelled = false;
    showTip(true);
    const move = (ev) => {
      if (ev.buttons === 0) { up(); return; } // [54차] 단추가 이미 풀린 이동 — 너비를 더 바꾸지 않고 끝낸다
      const box = room();
      const next = clampChatWidth(right - ev.clientX, box, ruleFor(box).limits);
      // [55차 C] 최소·최대에 닿아 폭이 그대로면 배치·읽던 줄 복원을 건너뛴다(감사 1122-JS01).
      if (next === state.width && chat.style.width === `${next}px`) return;
      state.width = next;
      touched = manual = true;
      apply();
      restoreAnchors(anchors);
      showTip(true);
    };
    // [54차] 끝내기는 한 번만 — 캡처를 잃기만 하면(lostpointercapture) 예전엔 .resizing(영상 iframe 입력 막기)·팁이 남았다(감사 1755).
    let ended = false;
    const up = () => {
      if (ended) return;
      ended = true;
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      handle.removeEventListener('lostpointercapture', up);
      offEsc();
      container.classList.remove('resizing');
      showTip(false);
      if (!cancelled && touched) persist();
    };
    const offEsc = escToCancelDrag(() => {
      cancelled = true;
      touched = startTouched;
      const moved = state.width !== startWidth || manual !== startManual;
      manual = startManual;
      if (moved) { state.width = startWidth; apply(); restoreAnchors(anchors); }
      up();
      try { handle.releasePointerCapture(e.pointerId); } catch { /* 이미 풀림 */ }
    });
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
    handle.addEventListener('lostpointercapture', up);
  });
  handle.addEventListener('keydown', (e) => {
    const box = room();
    const { limits, width: wanted } = ruleFor(box);
    const now = clampChatWidth(wanted, box, limits);
    let next = null;
    // 채팅이 오른쪽에 있으므로 ← 는 채팅을 넓히고 → 는 좁힌다(막대가 그 방향으로 움직인다).
    if (e.key === 'ArrowLeft') next = now + (e.shiftKey ? 64 : 16);
    else if (e.key === 'ArrowRight') next = now - (e.shiftKey ? 64 : 16);
    else if (e.key === 'Home') next = CHAT_WIDTH.min;
    else if (e.key === 'End') next = CHAT_WIDTH.max;
    else if (e.key === 'Enter') next = CHAT_WIDTH.default;
    if (next == null) return;
    e.preventDefault();
    e.stopPropagation();
    const anchors = captureAnchors(chat);
    state.width = clampChatWidth(next, box, limits);
    touched = manual = true;
    apply();
    restoreAnchors(anchors);
    showTip(false);
    persist();
  });
  handle.addEventListener('dblclick', () => {
    const anchors = captureAnchors(chat);
    state.width = CHAT_WIDTH.default;
    touched = manual = true;
    apply();
    restoreAnchors(anchors);
    showTip(false);
    persist();
  });
  collapse.addEventListener('click', () => {
    if (openWhileNarrow && !state.collapsed) { openWhileNarrow = false; apply(); return; } // 좁은 창에서 잠깐 연 것만 다시 접는다(저장값은 그대로)
    state.width = ruleFor(room()).base;
    state.collapsed = true;
    touched = true;
    apply();
    persist();
  });
  reopen.addEventListener('click', () => {
    const box = room();
    const { limits, base } = ruleFor(box);
    const narrow = tooNarrowForChat(box, limits);
    if (!state.collapsed && narrow) { openWhileNarrow = true; apply(true); return; }
    // 직접 접어 둔 채 좁은 창에서 누르면 저장된 접힘을 풀고 바로 연다 — 예전엔 첫 번은 저장값만 풀고 좁은 창 접힘이
    // 남아 두 번 눌러야 열렸다.
    state.collapsed = false;
    state.width = base;
    touched = true;
    if (narrow) openWhileNarrow = true;
    apply(true);
    persist();
  });
  // 채팅 설정은 늦게 불러온다 — 이 모듈의 순수 함수는 Node 검사(responsive)에서도 import 한다(api.js 는 window 가 있어야 한다)
  import('./chat-prefs.js').then((prefs) => installOverlayEdge({ container, chat }, prefs)).catch(() => {});
  // 첫 배치는 ResizeObserver 의 첫 알림(레이아웃 뒤·페인트 전)이 맡는다 — 설치 중 바로 apply() 하면 숨은 시청 화면까지
  // getBoundingClientRect 로 강제 동기 레이아웃을 일으켰다. 페인트 전에 맞춰지므로 첫 화면은 그대로다.
  const sizes = new ResizeObserver(() => apply());
  sizes.observe(container);
  if (aside) sizes.observe(aside); // 여닫아도 container 크기는 그대로다
  // 오버레이 채팅 전환(class) — 숨은 화면이면 재지 않는다(강제 레이아웃). 다시 보이면 크기가 바뀌어 위 ResizeObserver 가 맞춘다.
  new MutationObserver(() => { if (!container.closest('[hidden]')) apply(); }).observe(container, { attributes: true, attributeFilter: ['class'] });
  return { refresh: () => { if (!container.closest('[hidden]')) apply(); } };
}

/**
 * 영상 위 채팅(시청 화면 오버레이·멀티라이브 오버레이)의 폭 — 왼쪽 가장자리를 끌거나 ←/→(⇧ 크게)·Home/End·Enter(기본) 로.
 * 예전엔 오버레이 폭(chat.overlayWidth)을 바꿀 곳이 없어 늘 320px 이었다(26차). 끄는 동안은 CSS 변수만 바꾸고 놓을 때 채팅 설정에
 * 저장한다 — 시청 화면과 멀티라이브가 같은 값을 쓴다. 사이드 배치에서는 CSS 가 감춘다.
 */
function installOverlayEdge({ container, chat }, { chatPrefs, onChatPrefs, updateChatPrefs }) {
  const edge = document.createElement('div');
  edge.className = 'chat-overlay-edge';
  edge.title = '끌어서 오버레이 채팅 너비 조절 · 두 번 눌러 기본값';
  edge.setAttribute('role', 'separator');
  edge.setAttribute('aria-orientation', 'vertical');
  edge.setAttribute('aria-label', '오버레이 채팅 너비');
  edge.setAttribute('aria-valuemin', String(OVERLAY_WIDTH.min));
  edge.setAttribute('aria-valuemax', String(OVERLAY_WIDTH.max));
  edge.tabIndex = 0;
  const tip = document.createElement('span');
  tip.className = 'chat-width-tip';
  tip.setAttribute('aria-hidden', 'true');
  tip.hidden = true;
  edge.append(tip);
  chat.append(edge);
  const onLeft = installOverlaySide({ container, chat });
  let tipTimer = 0;
  const label = (w) => chatWidthLabel(w, OVERLAY_WIDTH.max, OVERLAY_WIDTH);
  const show = (w, sticky) => {
    edge.setAttribute('aria-valuenow', String(w));
    edge.setAttribute('aria-valuetext', label(w));
    clearTimeout(tipTimer);
    tip.textContent = label(w);
    tip.hidden = false;
    if (!sticky) tipTimer = setTimeout(() => { tip.hidden = true; }, 1200);
  };
  const saved = () => clampOverlayWidth(chatPrefs().overlayWidth);
  const sync = () => { const w = saved(); edge.setAttribute('aria-valuenow', String(w)); edge.setAttribute('aria-valuetext', label(w)); };
  onChatPrefs(sync);
  sync();
  /** 화면에 그 폭을 바로 입힌다 — 멀티라이브 그리드 오버레이는 무대의 40% 를 넘지 않으므로 실제 폭으로 되읽는다. */
  let lastCapped = false;
  const preview = (w) => {
    container.style.setProperty('--overlay-w', `${w}px`);
    const real = Math.round(chat.getBoundingClientRect().width);
    lastCapped = real > 0 && real < w - 1;
    return lastCapped ? Math.max(OVERLAY_WIDTH.min, real) : w;
  };
  // [66차] 상한(멀티라이브 그리드 40%)에 걸려 줄어든 폭은 저장 값을 줄이지 않는다 — 예전엔 그리드 오버레이에서 '넓히기'(End·←)를
  //   눌러도 상한 폭이 저장돼, 함께 쓰는 시청 화면 오버레이가 오히려 좁아졌다.
  const commit = (w) => {
    const capped = lastCapped;
    if (w === saved() || (capped && saved() >= w)) return;
    updateChatPrefs({ overlayWidth: w });
  };

  edge.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.ctrlKey) return;
    e.preventDefault();
    e.stopPropagation();
    edge.setPointerCapture(e.pointerId);
    container.classList.add('resizing');
    // 왼쪽에 둔 오버레이(27차)는 가장자리가 오른쪽 — 왼쪽 끝을 기준으로 잰다
    const rect = chat.getBoundingClientRect();
    const left = onLeft();
    const anchors = captureAnchors(chat);
    let w = saved();
    const startW = w;
    let cancelled = false;
    let asked = null; // [55차 C] 마지막으로 입힌 폭 — 상한·하한에 닿아 같으면 쓰기·되읽기·읽던 줄 복원을 건너뛴다(감사 1122-JS01)
    show(w, true);
    const move = (ev) => {
      if (ev.buttons === 0) { up(); return; } // [54차] 단추가 이미 풀린 이동 — 너비를 더 바꾸지 않고 끝낸다
      const want = clampOverlayWidth(left ? ev.clientX - rect.left : rect.right - ev.clientX);
      if (want === asked) return;
      asked = want;
      w = preview(want);
      restoreAnchors(anchors);
      show(w, true);
    };
    // [54차] 끝내기는 한 번만 — 캡처를 잃기만 하면(lostpointercapture) 예전엔 .resizing(영상 iframe 입력 막기)·팁이 남았다(감사 1755).
    let ended = false;
    const up = () => {
      if (ended) return;
      ended = true;
      edge.removeEventListener('pointermove', move);
      edge.removeEventListener('pointerup', up);
      edge.removeEventListener('pointercancel', up);
      edge.removeEventListener('lostpointercapture', up);
      offEsc();
      container.classList.remove('resizing');
      show(w, false);
      if (!cancelled) commit(w);
    };
    const offEsc = escToCancelDrag(() => {
      cancelled = true;
      w = preview(startW);
      restoreAnchors(anchors);
      up();
      try { edge.releasePointerCapture(e.pointerId); } catch { /* 이미 풀림 */ }
    });
    edge.addEventListener('pointermove', move);
    edge.addEventListener('pointerup', up);
    edge.addEventListener('pointercancel', up);
    edge.addEventListener('lostpointercapture', up);
  });
  edge.addEventListener('keydown', (e) => {
    const now = Math.round(chat.getBoundingClientRect().width) || saved();
    // 가장자리가 움직이는 쪽으로 — 오른쪽에 둔 채팅은 ← 가 넓히고, 왼쪽에 둔 채팅(가장자리가 오른쪽)은 → 가 넓힌다
    const grow = onLeft() ? 'ArrowRight' : 'ArrowLeft';
    const shrink = grow === 'ArrowLeft' ? 'ArrowRight' : 'ArrowLeft';
    let next = null;
    if (e.key === grow) next = now + (e.shiftKey ? 64 : 16);
    else if (e.key === shrink) next = now - (e.shiftKey ? 64 : 16);
    else if (e.key === 'Home') next = OVERLAY_WIDTH.min;
    else if (e.key === 'End') next = OVERLAY_WIDTH.max;
    else if (e.key === 'Enter') next = OVERLAY_WIDTH.default;
    if (next == null) return;
    e.preventDefault();
    e.stopPropagation();
    const anchors = captureAnchors(chat);
    const w = preview(clampOverlayWidth(next));
    restoreAnchors(anchors);
    show(w, false);
    commit(w);
  });
  edge.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    // [55차 C] Enter 와 같이 읽던 줄을 붙든다 — 두 번 눌러 기본 폭으로 돌리면 줄바꿈이 바뀌어 읽던 자리가 밀렸다(감사 2109-CORR04).
    const anchors = captureAnchors(chat);
    const w = preview(OVERLAY_WIDTH.default);
    restoreAnchors(anchors);
    show(w, false);
    commit(w);
  });
}

const SIDE_KEY = 'cview.chat.overlaySide';
const ICON_SIDE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 12h8M8 12l2.5-2.5M8 12l2.5 2.5M16 12l-2.5-2.5M16 12l-2.5 2.5"/></svg>';

/**
 * 시청 화면 오버레이 채팅을 왼쪽·오른쪽으로 옮긴다(27차) — 방송 화면 오른쪽에 캠·점수판이 있으면 채팅이 늘 그 위를 덮었다.
 * 채팅 머리의 단추(오버레이일 때만 보인다)로 바꾸고 이 기기에 기억한다. 멀티라이브는 패인 막대·메뉴가 오른쪽 겹침을 기준으로
 * 비켜 서므로(multilive.js syncChatOverlap) 시청 화면만. 왼쪽에 두었는지를 돌려주는 함수를 돌려준다.
 */
function installOverlaySide({ container, chat }) {
  if (!container.classList.contains('viewer')) return () => false;
  let left = false;
  try { left = localStorage.getItem(SIDE_KEY) === 'left'; } catch { /* 저장 불가 */ }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'icon-btn chat-hbtn chat-overlay-side';
  btn.innerHTML = ICON_SIDE;
  const sync = () => {
    container.classList.toggle('overlay-left', left);
    const t = left ? '채팅을 영상 오른쪽으로 옮기기' : '채팅을 영상 왼쪽으로 옮기기';
    btn.title = t;
    btn.setAttribute('aria-label', t);
  };
  sync();
  btn.addEventListener('click', () => {
    left = !left;
    try { localStorage.setItem(SIDE_KEY, left ? 'left' : 'right'); } catch { /* 이번 실행만 */ }
    sync();
    // 새 자리에서 살짝 나타난다(펼칠 때와 같은 모션 — 모션 줄이기면 없다)
    playChatOpening(chat);
  });
  const head = chat.querySelector('.chat-header');
  const collapse = head && head.querySelector('.chat-collapse');
  if (collapse) collapse.before(btn); else head?.append(btn);
  return () => left;
}
