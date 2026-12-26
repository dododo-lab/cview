// 라이브 카드 격자를 채널별로 맞춘다 — 다시 받은 목록에서 바뀐 칸만 고친다(라이브 메뉴·홈·방송&클립·팔로잉·카테고리 목록).
//   격자를 통째로 다시 그리면 1분마다 시청자 수·경과 시간만 바뀌어도 카드가 모두 새로 만들어져, 재생 중이던 호버 미리보기가 끊기고
//   초점·눌림 상태가 사라진다. 같은 채널의 카드는 그대로 두고 글자·배지·그림 주소만 옮긴다.
//   [1.0] 목록 화면의 도구 줄·결과 칸도 조각 단위로 맞춘다(patchParts) — 예전엔 방송&클립·팔로잉·카테고리가 갱신·찾기 글자마다
//   패널을 통째로(swapContent·outerHTML) 다시 써서 같은 일이 났다.

const htmlOf = new WeakMap(); // 카드 → 마지막으로 그린 HTML (떨어진 카드는 함께 사라진다)
const keyOf = new WeakMap(); // 카드 → 목록 항목 열쇠(채널 ID 가 아닌 목록 — 카테고리 이름 등)

// ── 다른 코드가 바꾼 카드 ──
// 기억한 HTML 만 견주면, 그린 뒤 다른 코드가 카드 안(글자·노드·속성)을 바꿔도 같은 목록이 다시 올 때 그대로 남는다. 예전
// swapContent(motion.js)처럼 격자를 지켜보다 바뀐 카드는 다음에 맞출 때 새로 만든다(32차 R03) — 격자 통째가 아니라 그 카드만.
// 같은 HTML 을 다시 그려도 똑같이 생길 변화(그림 페이드·깨짐 표시, 호버 미리보기 영상·표시, a11y 가 붙이는 이름)는 무시한다.
const watchOf = new WeakMap(); // 격자 → MutationObserver
const touched = new WeakSet(); // 다른 코드가 바꾼 카드
function benignCardMutation(r) {
  const t = r.target;
  // 팔로잉 줄의 팔로워·마지막 방송(following-info.js) — 보일 때 채우는 값이라 남의 변화가 아니다
  if ((t.nodeType === 1 ? t : t.parentElement)?.closest('.fx-followers, .fx-last')) return true;
  if (r.type === 'attributes') {
    if (t.tagName === 'IMG' || t.tagName === 'VIDEO') return true;
    if (r.attributeName === 'aria-label' || r.attributeName === 'aria-pressed') return true;
    return r.attributeName === 'class' && t.nodeType === 1 && t.hasAttribute('data-preview'); // 미리보기 그릇의 preview-* 표시
  }
  if (r.type === 'childList') {
    const preview = (list) => [...list].every((n) => n.nodeType === 1 && n.classList.contains('thumb-preview'));
    return preview(r.addedNodes) && preview(r.removedNodes);
  }
  return false;
}
function noteTouched(grid, records) {
  for (const r of records) {
    if (r.target === grid || benignCardMutation(r)) continue; // 격자 자신의 자식 바뀜 — 남의 카드는 기억한 HTML 이 없어 새로 만든다
    let n = r.target.nodeType === 1 ? r.target : r.target.parentElement;
    while (n && n.parentElement !== grid) n = n.parentElement;
    if (n) touched.add(n);
  }
}
function watchGrid(grid) {
  let mo = watchOf.get(grid);
  if (!mo) {
    mo = new MutationObserver((records) => noteTouched(grid, records));
    mo.observe(grid, { childList: true, subtree: true, attributes: true, characterData: true });
    watchOf.set(grid, mo);
  }
  noteTouched(grid, mo.takeRecords()); // 아직 전달되지 않은 변화(같은 작업 안에서 방금 바꾼 것)도
  return mo;
}

function parse(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

/** HTML 한 요소를 만든다(문서에 붙이지 않은 채). */
export const htmlEl = parse;

/** 값이 바뀌면 제자리에서 고치는 부분 — 나머지(배지 유무 등)가 다르면 카드를 새로 만든다. */
const PARTS = ['.card-open', '.badge-viewers', '.badge-uptime', '.card-title', '.card-meta', '.thumb > img', '.card-avatar'];
/** 썸네일 위 조각의 차례(LIVE·NEW·19·+·경과) — 미리보기 영상이 끼어든 화면 쪽이 아니라 그린 HTML 끼리 견준다. */
const cardShape = (card) => {
  const thumb = card.querySelector('.thumb');
  return `${card.className}|${thumb ? thumb.dataset.preview || '' : ''}|${thumb ? [...thumb.children].map((c) => c.className || c.tagName).join(',') : ''}`;
};

function copyAttrs(el, prev, next) {
  for (const { name, value } of next.attributes) if (prev.getAttribute(name) !== value) el.setAttribute(name, value);
  for (const { name } of prev.attributes) if (!next.hasAttribute(name)) el.removeAttribute(name);
}

/** 안쪽 마디의 종류와 차례가 같은가 — 다른 것이 글자와 속성뿐이면 true. */
const sameTree = (a, b) => a.childNodes.length === b.childNodes.length
  && [...a.childNodes].every((n, i) => n.nodeName === b.childNodes[i].nodeName && sameTree(n, b.childNodes[i]));

/** 모양이 같은 안쪽을 제자리에서 — 글자 마디와 바뀐 속성만 옮긴다. */
function patchInner(el, prev, next) {
  next.childNodes.forEach((n, i) => {
    const [live, old] = [el.childNodes[i], prev.childNodes[i]];
    if (n.nodeType === 1) { copyAttrs(live, old, n); patchInner(live, old, n); } else if (old.nodeValue !== n.nodeValue) live.nodeValue = n.nodeValue;
  });
}

/** 카드 한 장을 새 HTML 로 — 제자리에서 고쳤으면 true, 모양이 달라 새로 만들어야 하면 false. */
function patchCard(el, prevHtml, html, parts = PARTS, shape = cardShape) {
  if (!parts) return false; // 제자리 고치기를 하지 않는 목록(간결 보기 줄 등) — 바뀐 줄은 새로 만든다
  const prev = parse(prevHtml);
  const next = parse(html);
  if (shape(prev) !== shape(next)) return false;
  const jobs = [];
  for (const sel of parts) {
    const a = prev.querySelector(sel);
    const b = next.querySelector(sel);
    const live = el.querySelector(sel);
    if (!a && !b) continue;
    if (!a || !b || !live) return false;
    if (!a.isEqualNode(b)) jobs.push([live, a, b]);
  }
  copyAttrs(el, prev, next);
  for (const [live, a, b] of jobs) {
    copyAttrs(live, a, b);
    if (a.innerHTML === b.innerHTML) continue;
    // 시청자 수만 바뀌는 갱신에 안쪽을 통째로 갈지 않는다 — 배지 그림까지 새로 만들고, WebKit 은 간 칸의 폭을 한 번 0 으로 세어 옆으로
    // 넘겨 둔 줄(홈 '최근 본 채널')을 앞으로 당겼다.
    if (sameTree(a, b) && sameTree(live, b)) patchInner(live, a, b);
    else live.innerHTML = b.innerHTML;
  }
  return true;
}

/**
 * `grid` 의 카드를 `lives` 차례로 맞춘다. `render(live)` 는 카드 한 장의 HTML.
 * 초점 든 카드가 목록에서 빠지면 그 자리의 카드로 초점을 옮긴다(body 로 떨어지지 않게).
 * opts — 라이브 카드가 아닌 목록용:
 *   key(item)  항목 열쇠(기본 channelId). 카드 요소의 열쇠는 이 함수가 만들 때 기억한다(없으면 data-channel-id).
 *   parts      제자리에서 고칠 부분 선택자(기본 라이브 카드). null 이면 HTML 이 바뀐 카드는 새로 만든다.
 *   shape(el)  이것이 같아야 제자리에서 고친다(기본 라이브 카드의 썸네일 조각 차례).
 *   focus      빠진 카드 대신 초점을 줄 자리의 선택자(기본 .card-open).
 */
export function patchLiveGrid(grid, lives, render, { key = (live) => live.channelId, parts = PARTS, shape = cardShape, focus = '.card-open' } = {}) {
  const active = document.activeElement;
  const elKey = (el) => (keyOf.has(el) ? keyOf.get(el) : el.dataset.channelId);
  const focused = active && grid.contains(active) ? [...grid.children].find((el) => el.contains(active)) : null;
  const focusAt = focused ? [...grid.children].indexOf(focused) : -1;
  const focusKey = focused ? elKey(focused) : null;
  const have = new Map([...grid.children].map((el) => [elKey(el), el]));
  const mo = watchGrid(grid);
  // 목록에서 빠진 카드를 먼저 지운다 — 남겨 두면 그 뒤의 카드가 모두 앞으로 옮겨진다(떼었다 붙인다). 방송 하나가 끝날 때마다 뒤 카드의
  // 그림이 다시 그려졌고, WebKit 은 옮긴 카드들이 없는 채로 한 번 배치해 보던 스크롤을 위로 당겼다.
  const wanted = new Set(lives.map(key));
  for (const [id, el] of have) if (!wanted.has(id)) el.remove();
  const used = new Set();
  let at = grid.firstElementChild;
  for (const live of lives) {
    const html = render(live);
    const id = key(live);
    let el = have.get(id);
    const old = el && htmlOf.get(el);
    have.delete(id);
    // 받기에 실패한 그림이 있는 카드는 새로 만들어 다시 받게 한다(motion.js swapContent 와 같은 규칙).
    // 이 함수가 그리지 않은 카드(기억한 HTML 이 없다)도 새로 — 무엇이 바뀌었는지 알 수 없다.
    // 그린 뒤 다른 코드가 안을 바꾼 카드도 새로 — 받은 내용대로 되돌린다.
    if (el && (old == null || touched.has(el) || el.querySelector('img[data-broken]') || (old !== html && !patchCard(el, old, html, parts, shape)))) {
      const fresh = parse(html);
      if (el === at) at = fresh;
      el.replaceWith(fresh);
      el = fresh;
    }
    if (!el) el = parse(html);
    if (old !== html || !htmlOf.has(el)) htmlOf.set(el, html);
    if (keyOf.get(el) !== id) keyOf.set(el, id);
    used.add(el);
    if (el === at) at = at.nextElementSibling;
    else grid.insertBefore(el, at);
  }
  // 쓰지 않은 카드를 모두 — 같은 채널이 목록에 두 번 왔던 카드는 열쇠로는 하나만 찾아져, 남은 하나가 지워지지 않았다
  for (const el of [...grid.children]) if (!used.has(el)) el.remove();
  mo.takeRecords(); // 방금 이 함수가 고친 것은 남의 변화가 아니다
  if (focusAt < 0 || document.activeElement === active) return;
  // 옮겨졌거나(떼었다 붙이면 초점이 빠진다) 새로 만든 카드면 같은 채널의 같은 단추로, 빠진 카드면 그 자리의 카드로
  const same = [...grid.children].find((el) => elKey(el) === focusKey);
  const cls = active.classList[0];
  const target = same ? (active.isConnected ? active : (cls && same.querySelector(`.${CSS.escape(cls)}`)) || same.querySelector(focus))
    : grid.children[Math.min(focusAt, grid.children.length - 1)]?.querySelector(focus);
  target?.focus({ preventScroll: true });
}

// ── 조각 단위로 맞추기 ──
const partOf = new WeakMap(); // 요소 → { key, html } (이 함수가 넣은 조각만)

/**
 * `parent` 의 자식을 `parts` 차례로 맞춘다 — 각 조각은 [열쇠, 값]. 값이
 *   - 문자열: 그 HTML 한 요소. 같은 열쇠의 조각이 지난번과 같은 HTML 이면 그대로 두고, 다르면 그 조각만 새로 만든다.
 *   - 함수(have): 직접 맞추는 조각(격자·입력 칸) — 지금 그 열쇠의 요소(없으면 null)를 받아 놓을 요소를 돌려준다.
 *   - 빈 값('', null, false): 그 조각은 없다.
 * 이 함수가 넣지 않은 자식(스켈레톤·오류 칸)과 쓰이지 않은 조각은 지운다. 열쇠로 찾으므로 앞 조각이 생기고 없어져도
 * (인사이트 줄·더 보기) 뒤 조각은 그대로 남는다. 초점은 부르는 쪽이 keepListFocus 로 지킨다.
 */
export function patchParts(parent, parts) {
  const have = new Map();
  for (const el of parent.children) {
    const rec = partOf.get(el);
    if (rec && !have.has(rec.key)) have.set(rec.key, el);
  }
  // 이번에 없는 조각을 먼저 지운다 — 남겨 두면 뒤 조각이 그 앞으로 옮겨지며 떼였다 붙어, 그 안의 초점이 빠졌다
  const wanted = new Set(parts.filter(([, value]) => value).map(([key]) => key));
  for (const el of [...parent.children]) {
    const rec = partOf.get(el);
    if (!rec || !wanted.has(rec.key)) el.remove();
  }
  const used = new Set();
  let at = parent.firstElementChild;
  for (const [key, value] of parts) {
    if (!value) continue;
    const cur = have.get(key) || null;
    let el;
    if (typeof value === 'function') {
      el = value(cur);
      if (!el) continue;
      const rec = partOf.get(el);
      if (!rec || rec.key !== key || rec.html != null) partOf.set(el, { key, html: null });
    } else {
      const html = value.trim();
      if (cur && partOf.get(cur).html === html) el = cur;
      else {
        el = parse(html);
        partOf.set(el, { key, html });
      }
    }
    if (cur && cur !== el && cur.parentNode === parent) {
      if (cur === at) at = el;
      cur.replaceWith(el);
    }
    used.add(el);
    if (el === at) at = at.nextElementSibling;
    else parent.insertBefore(el, at);
  }
  for (const el of [...parent.children]) if (!used.has(el)) el.remove();
}

/**
 * 조각 안의 글자만 바꾼다(찾기 글자마다 도구 줄 개수 등) — 그 조각이 기억한 HTML 도 잊게 해, 다음 patchParts 가 다시 그린다.
 * 예전엔 기억한 HTML 이 남아, 개수가 처음 값으로 돌아오면 같다고 보고 바꿔 둔 글자를 그대로 두었다.
 */
export function setPartText(el, text) {
  if (!el || el.textContent === text) return;
  el.textContent = text;
  for (let n = el; n; n = n.parentElement) {
    const rec = partOf.get(n);
    if (rec) { if (rec.html != null) rec.html = ''; return; }
  }
}

const enteredAt = new WeakMap(); // 그릇 → 떠오르기 시작한 때
const ENTER_MS = 400; // 카드 등장(motion.css, 0.32초 + 차례 지연)이 끝날 때까지

/** 조각이 처음 들어가는 그릇의 등장 모션 표시 — swapContent 와 같은 규칙(보이던 내용 위면 떠오르지 않는다, motion.css .no-enter). */
export function settleEnter(el, enter = false) {
  if (enter) enteredAt.set(el, performance.now());
  // 막 떠오르는 중이면 그대로 둔다 — 캐시 응답이 곧바로 다시 그리면 no-enter 가 진행 중인 등장을 끊었다
  else if (performance.now() - (enteredAt.get(el) ?? -Infinity) < ENTER_MS) return;
  const settled = !enter && el.childElementCount > 0 && !el.querySelector('.sk, .ip-skeleton, .empty.loading');
  el.classList.toggle('no-enter', settled);
}

/** 빈 격자 칸(카드는 patchLiveGrid 로 채운다) — 있던 격자면 그대로 쓴다. */
export function gridPart(have, lives, render, cls = 'grid', opts) {
  const grid = have && have.matches(`div.${cls.split(' ').join('.')}`) ? have : parse(`<div class="${cls}"></div>`);
  patchLiveGrid(grid, lives, render, opts);
  return grid;
}
