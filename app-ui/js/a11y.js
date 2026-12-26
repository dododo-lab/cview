// 접근성·키보드 포커스 — 원본 Components/CardAccessibility, CViewCore/Focus (DSN-06).
// - 글자 없는 아이콘 버튼에 title 을 aria-label 로 옮긴다(화면 낭독기가 이름을 읽게).
// - 카드 격자에서 화살표 키로 포커스를 옮기고, Enter·Space 로 연다(카드의 클릭 동작 그대로).
//   라이브 카드는 칸이 아니라 칸 안의 주 동작 단추(.card-open, cards.js `cardOpenButton`)가 초점을 받는다 — 단추라 Enter·Space 는
//   브라우저가 click 으로 바꾸고, 여기서는 화살표만 옮긴다. 다시보기·클립 카드는 아직 칸 자체(.card[tabindex])가 초점을 받는다.

/** 같은 격자 안에서 방향에 맞는 다음 카드를 고른다 — 화면 좌표로 판단. 순수 함수(좌표 배열 입력). */
export function nextIndex(rects, from, dir) {
  const a = rects[from];
  if (!a) return -1;
  const cx = (r) => r.left + r.width / 2;
  const cy = (r) => r.top + r.height / 2;
  let best = -1;
  let bestScore = Infinity;
  rects.forEach((b, i) => {
    if (i === from) return;
    const dx = cx(b) - cx(a);
    const dy = cy(b) - cy(a);
    const ok = (dir === 'right' && dx > 4 && Math.abs(dy) < a.height / 2)
      || (dir === 'left' && dx < -4 && Math.abs(dy) < a.height / 2)
      || (dir === 'down' && dy > 4)
      || (dir === 'up' && dy < -4);
    if (!ok) return;
    const score = dir === 'left' || dir === 'right' ? Math.abs(dx) : Math.abs(dy) * 4 + Math.abs(dx);
    if (score < bestScore) { bestScore = score; best = i; }
  });
  return best;
}

const DIRS = { ArrowRight: 'right', ArrowLeft: 'left', ArrowDown: 'down', ArrowUp: 'up' };

/** 화살표로 오가는 카드 — 주 동작 단추를 품은 칸, 또는 칸 자체가 초점을 받는 예전 방식 카드. */
const CARD = ':is(.card[tabindex], :has(> .card-open))';
/** 카드에서 초점을 받을 요소. */
function cardFocusTarget(card) {
  return card.matches('[tabindex]') ? card : card.querySelector(':scope > .card-open');
}

const ICON_BUTTON = 'button[title]:not([aria-label]), [role=button][title]:not([aria-label])';

function labelOne(b) {
  // 글자가 없거나 기호뿐인 버튼('✕'·'×'·'⋯' 등) — 화면 낭독기가 '곱하기 기호'로 읽었다. 글자·숫자가 있으면 그 글이 이름이다.
  const text = b.textContent.trim();
  if (!text || !/[\p{L}\p{N}]/u.test(text) || b.classList.contains('icon-btn')) b.setAttribute('aria-label', b.title);
}

function labelIconButtons(root) {
  if (root.matches && root.matches(ICON_BUTTON)) labelOne(root);
  for (const b of root.querySelectorAll(ICON_BUTTON)) labelOne(b);
}

// 채팅 목록은 줄이 프레임마다 들어오지만 아이콘 버튼이 없다 — 그 안의 변화는 보지 않는다.
const SKIP = '.chat-list, .mc-merged-list';

// 선택 묶음(필터 칩·정렬/보기 세그먼트)의 고른 상태 — 화면은 .active 로만 그려 화면 낭독기가 무엇이 골라졌는지 몰랐다.
// 탭(role=tablist → aria-selected)·라디오(role=radiogroup → aria-checked)·스스로 역할을 단 버튼은 건드리지 않는다.
// 고른 버튼이 하나도 없는 묶음(예: 카테고리 바로가기 칩)은 누르면 동작하는 버튼이라 토글로 알리지 않는다.
const PRESS_BTN = 'button.chip, button.seg';
const PRESS_GROUP = '.chips, .segmented';
function syncPressedGroup(group) {
  if (group.matches('[role="tablist"], [role="radiogroup"]')) return;
  const buttons = [...group.querySelectorAll(PRESS_BTN)].filter((b) => b.closest(PRESS_GROUP) === group && !b.hasAttribute('role'));
  if (!buttons.some((b) => b.classList.contains('active'))) return;
  for (const b of buttons) {
    const on = String(b.classList.contains('active'));
    if (b.getAttribute('aria-pressed') !== on) b.setAttribute('aria-pressed', on);
  }
}
export function syncPressed(root) {
  if (root.matches && root.matches(PRESS_GROUP)) syncPressedGroup(root);
  else if (root.matches && root.matches(PRESS_BTN)) { const g = root.closest(PRESS_GROUP); if (g) syncPressedGroup(g); }
  for (const g of root.querySelectorAll ? root.querySelectorAll(PRESS_GROUP) : []) syncPressedGroup(g);
}

/** 본문 바로가기 — 지금 보이는 화면(시청 화면이 떠 있으면 그 화면)으로 초점을 옮긴다. */
function bindSkipLink() {
  const link = document.querySelector('.skip-link');
  if (!link) return;
  link.addEventListener('click', (e) => {
    e.preventDefault();
    const main = document.getElementById('main-content');
    const visible = (el) => el && !el.hidden && el.offsetParent !== null;
    const target = [...document.querySelectorAll('.viewer, #main-content > .page')].find(visible) || main;
    if (!target) return;
    target.dataset.skipTarget = '';
    if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  });
}

/**
 * 화면 낭독기에 짧게 알린다(polite) — 늘 문서에 있는 자리 하나에 쓴다. 보였다 숨는 OSD 처럼 display:none 이던 상자가 글과 함께
 * 나타나면 VoiceOver·NVDA 가 바뀜으로 보지 않아 거의 읽지 않았다. 같은 글을 다시 알릴 수 있게 한 번 비운 뒤 쓴다.
 */
export function announcePolite(text) {
  let live = document.getElementById('polite-live');
  if (!live) {
    live = document.createElement('div');
    live.id = 'polite-live';
    live.className = 'sr-only';
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    live.setAttribute('aria-atomic', 'true');
    document.body.append(live);
  }
  if (live.textContent === text) live.textContent = '';
  live.textContent = text;
}

export function installA11y() {
  labelIconButtons(document);
  syncPressed(document);
  bindSkipLink();
  // 새로 붙은 노드만 훑는다(예전엔 변화마다 문서 전체를 다시 검색해 채팅 묶음마다 비용이 들었다).
  const queue = new Set();
  let pending = false;
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.target.closest && r.target.closest(SKIP)) continue;
      for (const n of r.addedNodes) if (n.nodeType === 1) queue.add(n);
    }
    if (pending || !queue.size) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      for (const n of queue) if (n.isConnected) { labelIconButtons(n); syncPressed(n); }
      queue.clear();
    });
  }).observe(document.body, { childList: true, subtree: true });
  // 다시 그리지 않고 .active 만 옮기는 묶음(홈 카테고리 칩 등) — 칩·세그먼트 버튼의 class 변화만 본다
  new MutationObserver((records) => {
    const groups = new Set();
    for (const r of records) {
      if (!r.target.matches || !r.target.matches(PRESS_BTN)) continue;
      const g = r.target.closest(PRESS_GROUP);
      if (g) groups.add(g);
    }
    for (const g of groups) syncPressedGroup(g);
  }).observe(document.body, { attributes: true, attributeFilter: ['class'], subtree: true });

  document.addEventListener('keydown', (e) => {
    const dir = DIRS[e.key];
    const edge = e.key === 'Home' || e.key === 'End';
    if (!dir && !edge && e.key !== 'Enter' && e.key !== ' ') return; // 글자 입력마다 조상을 훑지 않게
    const card = e.target && e.target.closest && e.target.closest(CARD);
    if (!card || e.metaKey || e.ctrlKey || e.altKey) return;
    // [69차] Home/End — 홈 팔로잉 띠처럼 목록 처음·끝 카드로(예전엔 격자에서 아무 일도 없었다)
    if (edge) {
      const cards = [...card.parentElement.querySelectorAll(`:scope > ${CARD}, :scope > * > ${CARD}`)].filter((c) => c.offsetParent);
      const target = e.key === 'Home' ? cards[0] : cards.at(-1);
      if (!target || target === card) return;
      e.preventDefault();
      cardFocusTarget(target).focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return;
    }
    if (!dir) {
      // 예전 방식 카드만 — 칸 자체에 초점이 있을 때. 주 동작 단추·+·아바타는 단추라 브라우저가 click 으로 바꾼다(또 누르면 두 번 열린다).
      if (e.target !== card || !card.hasAttribute('tabindex')) return;
      e.preventDefault();
      card.click();
      return;
    }
    const scope = card.parentElement;
    const all = [...scope.querySelectorAll(`:scope > ${CARD}, :scope > * > ${CARD}`)];
    let target = null;
    // ←/→ 는 대개 바로 옆 카드다 — 옆 카드 하나만 재어 같은 줄이면 그리로(격자 전체의 위치를 읽지 않는다). 아니면(줄 끝·숨은 카드·
    // 선반이 아닌 배치) 예전처럼 모두 재어 고른다. 예전엔 300장 격자에서 키 한 번에 카드 300장의 offsetParent·사각형을 읽었다(39차 R05).
    if (dir === 'left' || dir === 'right') {
      const i0 = all.indexOf(card);
      const n = all[i0 + (dir === 'right' ? 1 : -1)];
      if (n && n.offsetParent) {
        const a = card.getBoundingClientRect();
        const b = n.getBoundingClientRect();
        const dx = (b.left + b.width / 2) - (a.left + a.width / 2);
        if (Math.abs((b.top + b.height / 2) - (a.top + a.height / 2)) < a.height / 2 && (dir === 'right' ? dx > 4 : dx < -4)) target = n;
      }
    }
    if (!target) {
      const cards = all.filter((c) => c.offsetParent);
      const j = nextIndex(cards.map((c) => c.getBoundingClientRect()), cards.indexOf(card), dir);
      if (j >= 0) target = cards[j];
    }
    if (target) {
      e.preventDefault();
      // 초점은 스크롤 없이 옮기고 보이게 하기는 한 번만 — focus() 의 기본 스크롤과 scrollIntoView 가 겹쳤다
      cardFocusTarget(target).focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  });
}

/**
 * 탭 묶음(role=tablist)의 선택 상태를 맞춘다 — 선택 탭만 aria-selected·tabindex 0(나머지 -1, 화살표로 옮긴다),
 * 패널은 role=tabpanel 로 선택 탭과 잇는다. `prefix` 로 탭·패널 id 를 만든다(`<prefix>-tab-<id>`, `<prefix>-panel`).
 * 예전엔 CSS active 만 바뀌어 화면 낭독기가 지금 탭을 알 수 없었다.
 */
export function syncTabs(tablist, activeId, panel, prefix) {
  const panelId = `${prefix}-panel`;
  if (panel) { panel.id = panelId; panel.setAttribute('role', 'tabpanel'); }
  for (const b of tablist.querySelectorAll('[role="tab"]')) {
    const on = b.dataset.tab === activeId;
    b.id = `${prefix}-tab-${b.dataset.tab}`;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
    b.setAttribute('aria-controls', panelId);
    b.tabIndex = on ? 0 : -1;
    if (on && panel) panel.setAttribute('aria-labelledby', b.id);
    // 탭이 넘쳐 가로로 밀리는 묶음(.page-tabs)은 고른 탭이 보이게 묶음 안에서만 민다(페이지는 움직이지 않는다).
    // 넘칠 수 없는 묶음(홈 보기 탭 등)·숨은 묶음은 재지 않는다 — scrollWidth 를 읽으면 시작 중 강제 동기 레이아웃이 일어났다(perf P01).
    // 재기는 레이아웃 뒤·그리기 전(afterLayout)에 — 화면을 열며(보관함 show) 바로 재면 내용을 그리기 전에 문서 전체 레이아웃을
    // 한 번 더 당겼다(32차 R02). 같은 프레임에 밀어 두므로 보이는 모습은 같다.
    if (on && tablist.classList.contains('page-tabs') && !tablist.closest('[hidden]')) afterLayout(tablist, () => keepTabInView(tablist));
  }
}

/** 넘치는 탭 묶음에서 고른 탭이 보이게 묶음 안에서만 민다. */
function keepTabInView(tablist) {
  const b = tablist.querySelector('[role="tab"][aria-selected="true"]');
  if (!b || !tablist.isConnected || tablist.closest('[hidden]') || tablist.scrollWidth <= tablist.clientWidth) return;
  const l = b.offsetLeft - 8; const r = b.offsetLeft + b.offsetWidth + 8 - tablist.clientWidth;
  if (tablist.scrollLeft > l) tablist.scrollLeft = l; else if (tablist.scrollLeft < r) tablist.scrollLeft = r;
}

// 레이아웃이 끝난 뒤(그리기 전) 한 번 부른다 — 관찰을 새로 걸면 크기가 그대로여도 다음 레이아웃 뒤에 첫 알림이 온다.
// 그 자리에서 크기를 읽으면 공짜다(강제 동기 레이아웃 없음). 숨은(크기 0) 요소는 보이게 될 때 불린다 — Chromium(WebView2)은
// 숨은 요소에도 크기 0 으로 첫 알림을 보내, 예전엔 그 자리에서 숨은 채로 불렀다(숨은 채널 화면에서 글을 재어 '더 보기'를 잃음, 36차 R02).
// 크기 0 알림은 건너뛰고 계속 지켜보다가 크기가 생기면(보이게 되면) 부른다. 문서에서 빠지면 버린다.
// 보이지 않은 채 빠지면 알림이 다시 오지 않으므로, 기다리는 요소를 약한 참조로 적어 두고 다음 afterLayout 때 풀어 준다
// (관찰자 구현이 대상을 강하게 쥐는 엔진에서도 빠진 하위 트리·작업이 남지 않게 — 약한 참조라 이 목록이 붙잡지는 않는다).
const layoutJobs = new WeakMap();
const layoutWaiting = new Set();
function sweepLayoutWaiting() {
  for (const ref of layoutWaiting) {
    const el = ref.deref();
    if (el && el.isConnected && layoutJobs.has(el)) continue; // 아직 기다리는 중(작업을 마친 것은 목록에서 뺀다)
    layoutWaiting.delete(ref);
    if (el) { layoutJobs.delete(el); layoutRO.unobserve(el); }
  }
}
const layoutRO = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
  for (const e of entries) {
    if (!e.contentRect.width && !e.contentRect.height && layoutJobs.has(e.target)) {
      if (!e.target.isConnected) { layoutJobs.delete(e.target); layoutRO.unobserve(e.target); }
      else if (typeof WeakRef === 'function') layoutWaiting.add(new WeakRef(e.target));
      continue;
    }
    const job = layoutJobs.get(e.target);
    layoutJobs.delete(e.target);
    layoutRO.unobserve(e.target);
    if (job) job();
  }
}) : null;
export function afterLayout(el, job) {
  if (!layoutRO) { job(); return; }
  if (layoutWaiting.size) sweepLayoutWaiting();
  layoutJobs.set(el, job);
  layoutRO.unobserve(el);
  layoutRO.observe(el);
}

/**
 * 응답을 기다리는 단추를 잠근다·푼다 — `disabled` 로 끄면 그 순간 초점이 문서 처음(body)으로 떨어져, 저장에 실패한 시트에서 Esc 가 듣지
 * 않고 다음 Tab 은 사이드바 맨 위부터였다. aria-disabled 는 초점을 지키고 모양(공용 .btn 규칙)·낭독은 같다. 누르기는 isBusy 로 막는다.
 * @param {Element|null|undefined} button
 * @param {boolean} on
 */
export function setBusy(button, on) {
  if (!button) return;
  if (on) button.setAttribute('aria-disabled', 'true'); else button.removeAttribute('aria-disabled');
}
/** @param {Element|null|undefined} button */
export const isBusy = (button) => button?.getAttribute('aria-disabled') === 'true';

/** 탭 묶음의 키보드 — ←/→ 로 옆 탭, Home/End 로 처음·끝 탭을 고르고 초점을 옮긴다(고르면 click 으로 바뀐다). */
/** 가로로 넘치는 묶음의 넘친 쪽을 data-edge(start·end·both)로 알린다 — CSS 가 그쪽 끝을 흐리게 한다. */
export function watchEdges(box) {
  const update = () => {
    const max = box.scrollWidth - box.clientWidth;
    const start = box.scrollLeft > 2;
    const end = max > 2 && box.scrollLeft < max - 2;
    const edge = start && end ? 'both' : start ? 'start' : end ? 'end' : '';
    // 바뀔 때만 쓴다 — 스크롤마다 같은 값을 다시 기록했다(40차 T-R47)
    if ((box.dataset.edge || '') !== edge) { if (edge) box.dataset.edge = edge; else delete box.dataset.edge; }
  };
  box.addEventListener('scroll', update, { passive: true });
  // 설정처럼 다시 그려 묶음이 통째로 바뀌는 화면이 있어, 떨어져 나가면 관찰을 끊는다
  // 첫 계산은 ResizeObserver 의 첫 알림(레이아웃 뒤)에서 — 만들자마자 scrollWidth 를 읽으면 숨은 화면에서도 강제 레이아웃이 일어났다
  // 숨은 화면(크기 0)에서는 재지 않는다 — 다른 관찰자가 쓴 뒤라 시작 중 강제 레이아웃이 됐다(perf P01). 보이면 크기가 바뀌어 다시 불린다.
  // 크기가 바뀌면(창을 좁힘·배율) 고른 탭이 흐린 가장자리 뒤로 밀리지 않게 다시 민다 — 예전엔 탭을 고를 때만 밀어, 고른 뒤 창을
  // 좁히면 scrollLeft 0 에 남아 끝쪽 탭(보관함 '다운로드' 등)이 가려졌다. 관찰 알림 안(레이아웃 뒤)이라 재기는 공짜다.
  const ro = new ResizeObserver(([e]) => {
    if (!box.isConnected) { ro.disconnect(); return; }
    if (e && !e.contentRect.width) return;
    if (box.classList.contains('page-tabs')) keepTabInView(box);
    update();
  });
  ro.observe(box);
  return update;
}

/**
 * 옆으로 넘기는 줄(watchEdges)을 고쳐도 넘겨 둔 자리를 지킨다. WebKit 은 @container 규칙이 걸린 안에서 칸을 옮기거나 새로 만들면, 새 칸이
 * 아직 없는 채로 한 번 배치해 줄이 짧아졌다고 보고 자리를 앞으로 당긴다(홈의 1분 갱신마다). 자리를 읽고 쓰면 배치를 부르므로 넘겨 둔 줄만.
 */
export function keepScrollLeft(box, paint) {
  const left = /start|both/.test(box.dataset.edge || '') ? box.scrollLeft : 0;
  paint();
  if (left) box.scrollLeft = left;
}

/**
 * 내려 본 화면을 고쳐도 보던 구역을 제자리에 둔다(keepScrollLeft 의 세로판) — 1분 갱신마다 홈·라이브·방송 목록이 많게는 수천 px 튀었다.
 *   - WebKit 은 위와 같은 중간 배치에서 옮긴 카드가 빠져, 짧아진 높이로 스크롤을 당긴다.
 *   - 스크롤 앵커링이 있는 엔진(Chromium, macOS 27 의 WebKit)은 보던 카드가 옮겨 간 곳까지 따라간다.
 * 그래서 화면 맨 위에 걸친 구역의 자리를 앞뒤로 재어 움직인 만큼 되돌린다 — 위 구역의 줄 수가 달라져도 그 구역은 그대로다.
 * 배치를 부르므로 내려 본 때만 부른다.
 * @param {Element} box 스크롤하는 칸
 * @param {Iterable<Element>} parts 고쳐도 같은 요소로 남는 구역들(문서 차례)
 * @param {() => void} paint
 * @param {string} [cards] 구역 안에서 자리를 바꾸는 카드
 * @returns {boolean} 내려 본 때였나(맨 위면 그냥 그린다)
 */
export function keepScrollTop(box, parts, paint, cards = '[data-channel-id]') {
  const top = box.scrollTop;
  if (top < 1) { paint(); return false; }
  const edge = box.getBoundingClientRect().top;
  // 등장 모션(motion.css content-in)이 밀어 둔 만큼을 뺀 제자리. 나타나는 도중에 갱신이 오면 그리며 그 모션이 끊기는데(no-enter), 잰 자리에
  // 섞여 있던 3px 이 구역이 움직인 것으로 보여 스크롤이 그만큼 밀렸다.
  const place = (el) => {
    let y = el.getBoundingClientRect().top;
    for (let e = el; e && e !== box; e = e.parentElement) {
      const t = getComputedStyle(e).transform;
      if (t !== 'none') y -= new DOMMatrixReadOnly(t).m42;
    }
    return y;
  };
  let part = null;
  for (const el of parts) {
    const r = el.getBoundingClientRect();
    if (r.height && r.top <= edge) part = el;
  }
  const partY = part ? place(part) : 0;
  let card = null;
  let cardY = 0;
  for (const el of box.querySelectorAll(cards)) {
    const r = el.getBoundingClientRect();
    if (r.height && r.bottom > edge) { card = el; cardY = r.top; break; }
  }
  paint();
  const off = () => (part?.getBoundingClientRect().height ? place(part) - partY : top - box.scrollTop); // 그 구역이 없어졌으면 스크롤 값만이라도
  const moved = off();
  const cardMoved = card && Math.abs(card.getBoundingClientRect().top - cardY) >= 1;
  if (Math.abs(moved) < 1 && !cardMoved) return true; // 그대로면 두어 스크롤 알림(호버 미리보기를 멈춘다)을 만들지 않는다
  const want = box.scrollTop + moved;
  // macOS 27 의 WebKit 은 처음 보이는 카드를 기억해 두고 다음 배치에서야 따라간다. 스크롤이 움직여야 잊으므로, 구역은 제자리인데 그 카드가
  // 옮겨 갔으면 1px 밀었다 되돌린다(같은 작업 안이라 보이지 않는다).
  if (Math.abs(moved) < 1) box.scrollTop = want - 1;
  box.scrollTop = want;
  if (off() >= 0.5) box.scrollTop = want + 1; // 화면 크기(배율)를 바꾸면 WebKit 이 값을 정수로 잘라 모자란다 — 갱신마다 쌓이지 않게
  return true;
}

/**
 * 다른 메뉴에 다녀와도 보던 자리로 돌아온다. 숨은 화면은 내용이 그대로 남지만, WebKit 은 다시 보일 때 @container 안이 빈 채로 한 번 배치해
 * 맨 위로 보낸다(Chromium 은 그대로 둔다). 떠날 때 자리를 적어 두었다가 배치 뒤·그리기 전에 되돌린다.
 * @param {HTMLElement} root 숨기고 보이는 화면 — 스크롤하는 칸
 * @param {() => string} what 지금 보는 것(탭·채널, 새로 연 횟수) — 떠날 때와 다르면 맨 위에서 시작한다
 * @returns {{ keep: (parts: Iterable<Element>, paint: () => void, cards?: string) => void, again: () => void }} 돌아온 뒤 다시 그리는 화면이 쓴다.
 *   keep — 그리는 동안 보던 구역을 지킨다(keepScrollTop, 맨 위면 재지 않는다). again — 다 그리고 부른다(짧은 '불러오는 중'에 잃은 자리를 한 번 더 맞춘다)
 */
export function keepScrollOnReturn(root, what) {
  let at = 0; // 지금 자리 — 숨긴 뒤에는 읽을 수 없어 스크롤할 때 적어 둔다
  let left = null; // 떠날 때 { top, what } — 되돌릴 때까지만 기억한다. 화면이 짧아 다 못 되돌렸으면 놓인 자리(put)도
  let shown = !root.hidden;
  root.addEventListener('scroll', () => { if (!root.hidden) at = root.scrollTop; }, { passive: true });
  const back = () => {
    if (!left) return;
    if (what() !== left.what) { if (left.put === undefined) { root.scrollTop = 0; at = 0; } left = null; return; }
    const now = root.scrollTop;
    // 엔진이 지켰거나 그사이 사용자가 움직였으면 둔다. 맨 위나 (목록이 비어 짧아진) 화면 끝에 있으면 잃은 것이다.
    if (now > 0 && now !== left.put && now < root.scrollHeight - root.clientHeight - 1) { left = null; return; }
    root.scrollTop = left.top;
    at = root.scrollTop;
    if (at > left.top - 1) left = null; else left.put = at;
  };
  new MutationObserver(() => {
    if (shown === !root.hidden) return; // 화면을 옮길 때마다 같은 값도 다시 쓴다
    shown = !shown;
    if (shown) { if (left) afterLayout(root, back); return; }
    // 목록을 받는 중이라 아직 되돌리지 못한 채 또 떠나면 처음 자리를 그대로 기억한다
    const waiting = left && left.put === at && left.what === what();
    left = waiting ? { top: left.top, what: left.what } : at > 0 ? { top: at, what: what() } : null;
  }).observe(root, { attributes: true, attributeFilter: ['hidden'] });
  return {
    keep(parts, paint, cards) {
      if (!(at > 0) || root.hidden) { paint(); return; }
      const mine = left && root.scrollTop === left.put; // 되돌려 놓은 그대로인가 — 여기서 움직인 것은 사용자가 움직인 것이 아니다
      keepScrollTop(root, parts, paint, cards);
      if (mine) left.put = root.scrollTop;
    },
    again() { if (left) afterLayout(root, () => { back(); left = null; }); },
  };
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * 모달 안에 키보드 초점을 가둔다 — Tab/⇧Tab 이 끝에서 처음으로(거꾸로) 돌고, 바깥에 초점이 있으면 안으로 데려온다.
 * 예전엔 시트·팔레트·환영 안내·정리 확인에서 Tab 을 몇 번 누르면 뒤 화면으로 빠졌다(aria-modal 인데도).
 * 돌려준 함수를 부르면 풀고 연 자리로 초점을 돌려준다(restore). 모달이 문서에서 빠지거나 숨으면 스스로 풀린다.
 * @param {HTMLElement} box
 * @param {{ restore?: boolean }} [opts]
 */
// 지금 걸린 가두기(나중에 건 것이 끝) — 모달 위에 모달이 겹치면(처음 안내 위 팔레트) 맨 위 하나만 Tab 을 맡는다. 예전엔 둘이 같은
// Tab 을 차례로 받아, 아래 안내가 초점을 제 안으로 끌어갔다가 위 팔레트가 다시 가져갔다(초점 이동 두 번, 39차 D01).
const traps = [];
function trapAlive(t) { return t.on && t.box.isConnected && !t.box.closest('[hidden]'); }
/** 맨 위의 살아 있는 가두기 — 빠졌거나 숨은 것은 걷어 낸다(스스로 풀린 것과 같다). */
function topTrap() {
  for (let i = traps.length - 1; i >= 0; i -= 1) {
    const t = traps[i];
    if (trapAlive(t)) return t;
    t.kill();
    traps.splice(i, 1);
  }
  return null;
}

export function trapFocus(box, { restore = true } = {}) {
  const back = document.activeElement;
  const me = { box, on: true, kill: () => { me.on = false; document.removeEventListener('keydown', onKey, true); } };
  traps.push(me);
  const release = () => {
    if (!me.on) return;
    me.kill();
    const i = traps.indexOf(me);
    if (i >= 0) traps.splice(i, 1);
    if (restore && back && back !== document.body && back.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
  };
  const onKey = (e) => {
    if (!trapAlive(me)) { me.kill(); const i = traps.indexOf(me); if (i >= 0) traps.splice(i, 1); return; }
    if (e.key !== 'Tab' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (topTrap() !== me) return; // 위에 다른 모달이 떠 있다 — 그쪽이 맡는다
    // tabindex=-1(화살표로만 옮기는 목록 항목 등)은 Tab 순서에 없다 — 끝으로 치면 마지막 Tab 이 모달 밖으로 빠졌다.
    const items = [...box.querySelectorAll(FOCUSABLE)].filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0 && !el.closest('[hidden], [inert]'));
    const at = document.activeElement;
    if (!items.length) { e.preventDefault(); if (box.tabIndex >= -1) box.focus({ preventScroll: true }); return; }
    const first = items[0];
    const last = items[items.length - 1];
    if (!box.contains(at)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
    if (e.shiftKey && (at === first || at === box)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
  };
  document.addEventListener('keydown', onKey, true);
  return release;
}

export function bindTabKeys(tablist) {
  if (tablist.classList.contains('page-tabs')) watchEdges(tablist);
  tablist.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tab = e.target.closest('[role="tab"]');
    const bar = tab && tab.closest('[role="tablist"]');
    if (!bar || !tablist.contains(bar)) return;
    const tabs = [...bar.querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(tab);
    if (i < 0) return;
    const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (j === undefined) return;
    e.preventDefault();
    const next = tabs[(j + tabs.length) % tabs.length];
    next.focus();
    next.click();
  });
}
