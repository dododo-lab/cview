// 모션 도우미 — 썸네일 페이드인 표시(data-loaded).
//
// CSS(motion.css)는 썸네일을 받기 전까지 투명하게 두고 data-loaded 가 붙으면 0.3초에 걸쳐 보인다.
// class(is-loaded) 대신 속성이다 — 문서 전체의 class 변화를 보는 두 관찰자(세그먼트 판·a11y 눌림 동기화)가 그림이 하나 받아질
// 때마다 깨었다(목록 300장이면 300·300 레코드, 41차 M-16). 같은 값이면 toggleAttribute 는 레코드도 만들지 않는다.
// - 받기가 끝나면(load) — 실패(error)해도 붙인다. 영영 투명하게 남는 그림이 없게.
// - 캐시에 있어 이미 끝난 그림은 MutationObserver(그리기 전 마이크로태스크)에서 바로 붙인다 — 목록을
//   다시 그릴 때 한 프레임 깜박이지 않게.
const FADE_SCOPE = '.thumb, .rank-thumb, .hero-media, .lf-media, .ml-addrow-thumb, .bookmark-thumb, .category-art, .ml-pick-thumb';

// 썸네일 자리 밖의 그림(채팅 이모티콘·배지·아바타)은 건드리지 않는다 — 채팅 줄마다 class 를 바꿔
// 스타일을 다시 계산하고 다른 관찰자(세그먼트 판)까지 깨웠다.
// 채팅 목록(.chat-list — 채팅·멀티채팅·멀티라이브 채팅 칸·통합 목록) 바로 아래에 붙고 지는 줄 — 썸네일도 세그먼트도 없다.
// 붐비는 채팅에서 묶음마다 수십 줄이 붙고 상한을 넘으면 수십 줄이 한꺼번에 지는데, 두 관찰자가 그 줄마다 조상을 훑고
// (closest) 자손을 검색(querySelectorAll)했다. 줄 안에서 바뀌는 그림(아바타 src)은 아래 mark 의 closest 가 걸러 낸다.
const isChatList = (node) => node.nodeType === 1 && node.classList.contains('chat-list');

function mark(img) {
  if (img.complete && img.closest(FADE_SCOPE)) img.toggleAttribute('data-loaded', true);
}

function scan(node) {
  if (node.nodeType !== 1) return;
  if (node.tagName === 'IMG') { mark(node); return; }
  if (!node.firstElementChild || !(node.closest(FADE_SCOPE) || node.querySelector(FADE_SCOPE))) return;
  for (const img of node.getElementsByTagName('img')) mark(img);
}

export function installImageFade(root = document) {
  const done = (e) => {
    const img = e.target;
    if (img instanceof HTMLImageElement && img.closest(FADE_SCOPE)) img.toggleAttribute('data-loaded', true);
  };
  root.addEventListener('load', (e) => {
    done(e);
    if (e.target instanceof HTMLImageElement) e.target.toggleAttribute('data-broken', false); // 같은 img 에 새 주소가 들어와 받아졌으면 다시 보이게
  }, true);
  // 실패한 그림은 data-broken 도 달아 투명하게 둔다 — 깨진 그림 표시 대신 자리(스켈레톤 바탕)만 남게(motion.css).
  root.addEventListener('error', (e) => {
    done(e);
    if (e.target instanceof HTMLImageElement && e.target.closest(FADE_SCOPE)) e.target.toggleAttribute('data-broken', true);
  }, true);
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes') {
        // src 를 바꿔 끼운 그림 — 새 그림을 받는 동안만 다시 숨긴다(캐시에 있으면 그대로).
        const img = r.target;
        if (img.closest(FADE_SCOPE)) img.toggleAttribute('data-loaded', img.complete);
      } else if (!isChatList(r.target)) {
        for (const n of r.addedNodes) scan(n);
      }
    }
  }).observe(root.documentElement || root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  for (const img of document.images) mark(img);
}

/**
 * 목록 내용 갈아 끼우기 — 처음 불러온 내용(스켈레톤·로딩 자리 위)만 떠오르고, 이미 보이던 내용을 다시 그릴 때
 * (자동 새로고침·정렬·필터)는 등장 모션을 끈다(.no-enter, motion.css). 1분마다 목록 전체가 다시 떠오르며 깜박였다.
 * 다른 내용으로 들어가는 것(카테고리 → 그 카테고리 방송)은 enter 로 떠오르게 한다.
 */
export function swapContent(el, html, enter = false) {
  // 지난번과 같은 HTML 이고 그 뒤로 내용이 바뀌지 않았으면 갈아 끼우지 않는다 — 화면에 돌아올 때마다(캐시된 같은 목록)
  // 수백~천여 노드를 새로 만들고 문서 레이아웃·그림 디코드를 다시 했다(방송&클립 54KB·1,100노드, 32차 R03).
  // [55차 D] 이 검사를 no-enter 보다 먼저 — 같은 목록이 첫 등장 도중에 다시 오면 no-enter 가 진행 중인 등장을 끊었다.
  //   받기에 실패한 그림(data-broken)이 있으면 다시 그려 새로고침이 그 그림을 다시 받게 한다.
  if (!enter && unchangedSince(el, html) && !el.querySelector('img[data-broken]')) return;
  const settled = !enter && el.childElementCount > 0 && !el.querySelector('.sk, .ip-skeleton, .empty.loading');
  el.classList.toggle('no-enter', settled);
  el.innerHTML = html;
  notePainted(el, html);
}

// ── 같은 HTML 다시 그리기 건너뛰기 ──
// el → { html, touched, mo }. 그린 뒤 생긴 변화 중 같은 HTML 을 다시 그려도 똑같이 생길 것(그림 페이드·이미지 놓기/되돌리기·
// 세그먼트 판·a11y 가 붙이는 aria-label/aria-pressed)은 무시하고, 나머지(글자·노드·다른 속성)는 '바뀜'으로 본다 — 바뀌었으면
// 예전처럼 새로 그린다.
const painted = new WeakMap();
function benignMutation(r, root) {
  const t = r.target;
  if (r.type === 'attributes') {
    // 그릇 자신의 class(no-enter 등 등장 모션 표시)·inert(느린 새로고침 덮개가 거는 잠금, refresh-veil.js) — 내용은 그대로다.
    // 예전엔 inert 를 '바뀜'으로 보아 덮개가 뜬 새로고침마다 같은 격자를 통째로 다시 만들었다(40차 T-R02).
    if (t === root && (r.attributeName === 'class' || r.attributeName === 'inert' || r.attributeName === 'aria-busy')) return true;
    if (t.tagName === 'IMG' || t.classList.contains('seg-glider')) return true;
    if (r.attributeName === 'aria-label' || r.attributeName === 'aria-pressed') return true;
    return t.classList.contains('segmented') && (r.attributeName === 'class' || r.attributeName === 'data-glider-wait');
  }
  if (r.type === 'childList') {
    const only = (list) => [...list].every((n) => n.nodeType === 1 && n.classList.contains('seg-glider'));
    return only(r.addedNodes) && only(r.removedNodes);
  }
  return false;
}
function touch(rec, records) {
  if (rec.touched || !records.some((r) => !benignMutation(r, rec.el))) return;
  rec.touched = true;
  rec.mo.disconnect(); // 다음에 새로 그릴 때까지 더 볼 것이 없다
}
function notePainted(el, html) {
  let rec = painted.get(el);
  if (!rec) {
    rec = { el, html, touched: false, mo: null };
    rec.mo = new MutationObserver((records) => touch(rec, records));
    painted.set(el, rec);
  } else rec.mo.disconnect();
  rec.html = html;
  rec.touched = false;
  rec.mo.observe(el, { childList: true, subtree: true, attributes: true, characterData: true });
}
function unchangedSince(el, html) {
  const rec = painted.get(el);
  if (!rec || rec.html !== html) return false;
  touch(rec, rec.mo.takeRecords()); // 아직 전달되지 않은 변화(같은 작업 안에서 방금 바꾼 것)도 본다
  return !rec.touched;
}

const reducedMQ = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null;

/** 모션을 줄였는가 — 설정 "절약" 또는 시스템 설정. MediaQueryList 를 한 번만 만들어 반복 파싱을 피한다. */
export function motionReduced() {
  return document.documentElement.dataset.motion === 'reduced' || Boolean(reducedMQ?.matches);
}

/**
 * 세그먼트(.segmented) — 고른 칸 아래 판(.seg-glider)이 미끄러져 따라간다. 모든 세그먼트에 자동으로 붙는다.
 * - 판은 transform(translate)·크기만 바꾼다. 처음 놓을 때·모션 줄이기면 애니메이션 없이 바로.
 * - 고른 칸이 바뀌면(class) 다시 놓고, 세그먼트 크기가 바뀌면(사이드바 접기·창 크기) ResizeObserver 로 맞춘다.
 * - 세그먼트를 통째로 다시 그리면(innerHTML) 새 세그먼트를 찾아 붙인다.
 * - 숨은 페이지에서 고른 칸이 바뀌면(크기 0) 놓지 못한 채로 기억해 두고, 다시 보이면(IntersectionObserver) 놓는다.
 *   ResizeObserver 만으로는 다시 보일 때 크기가 같다고 보고 부르지 않는 경로가 있어 판이 옛 칸에 남았다.
 */
let replaceDirtyGliders = () => {};
/** 화면을 바꾼 뒤(app.js navigate) 숨어 있다 보이게 된 세그먼트의 판을 다시 놓는다 — 관찰자 콜백보다 먼저 맞춘다. */
export function refreshSegmentGliders() { replaceDirtyGliders(); }

/** 세그먼트 안 칸의 글자만 바뀌어 상자 크기는 그대로일 때(배지 숫자 등) 판을 다시 잰다 — 크기·class 관찰로는 알림이 오지 않는다
 * (감사 0551-js01: 좁은 창 단독 보기 탭 줄에서 숫자가 채워지면 판이 옛 폭에 남아 숫자가 판 밖으로 나왔다). */
let remeasureHook = null;
export function remeasureSegment(box) { if (box) remeasureHook?.(box); }

export function installSegmentGlider() {
  const tracked = new WeakSet();
  const dirty = new Set();
  const seen = new WeakSet();
  const ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      if (!e.target.isConnected) { ro.unobserve(e.target); dirty.delete(e.target); continue; }
      // 관찰을 시작하면 크기가 그대로여도 한 번 불린다 — 그 첫 알림이 첫 배치다(track 참고).
      // 넘겨받아 track() 이 이미 놓은 판은 건너뛴다(미끄러지는 중에 instant 로 끝 자리에 뚝 놓지 않게).
      if (!seen.has(e.target)) {
        seen.add(e.target);
        if (adopted.delete(e.target)) adoptLater(e.target);
        else if (!e.target.querySelector(':scope > .seg-glider')) placeLater(e.target);
        continue;
      }
      placeLater(e.target, slide.delete(e.target));
    }
  });
  // 미끄러져 갈 세그먼트(고른 칸 class 가 바뀐 것) — 재기를 레이아웃 뒤로 미뤄도 판은 옛 자리에서 새 자리로 미끄러진다.
  const slide = new WeakSet();
  // 다음 레이아웃 뒤에 다시 잰다 — 관찰을 다시 걸면 크기가 그대로여도 첫 알림이 온다(위 ResizeObserver → placeLater).
  // 화면 전환·목록 다시 그리기·탭 class 바꾸기 중에 바로 offsetWidth 를 읽으면 그 자리에서 문서 전체 레이아웃을 당기고,
  // 이어서 화면이 내용을 갈아 끼우면 같은 레이아웃을 한 번 더 했다(전환마다 1~2회, 판 수만큼 — 32차 R01).
  // slideTo — 옛 자리에서 미끄러진다. 아니면 판을 잠시 감추고 고른 칸이 제 면을 그린다([data-glider-wait], motion.css) —
  // 다음 프레임에 판이 같은 자리에 놓이므로 보이는 모습은 같다.
  remeasureHook = (box) => { if (seen.has(box) && !box.closest('[hidden]')) remeasure(box); };
  // [56차 D] 세그먼트별 재기 세대 — 다시 재기를 부르면 앞서 잰 값의 다음 프레임 쓰기를 버린다. 예전엔 관찰 콜백과 rAF 사이에
  //   같은 칸의 배지가 커져 다시 재도, 앞 값(옛 폭)을 쓰고 대기 표시까지 걷어 새로 잴 때까지 옛 폭의 판이 보였다.
  const gen = new WeakMap();
  function remeasure(box, slideTo = false) {
    gen.set(box, (gen.get(box) || 0) + 1);
    const g = box.querySelector(':scope > .seg-glider');
    if (slideTo && g && g.style.opacity === '1') slide.add(box);
    else if (g) {
      slide.delete(box);
      g.classList.add('instant');
      g.style.opacity = '0';
      box.setAttribute('data-glider-wait', '');
    }
    ro.unobserve(box);
    ro.observe(box);
  }
  // 관찰자 알림 안에서는 재기만 하고(레이아웃 직후라 공짜) 쓰기는 다음 프레임으로 — 여기서 판 스타일을 쓰면 뒤이은 다른
  // ResizeObserver(탭 끝 흐림·멀티라이브 머리줄·채팅 분할기 등)의 읽기가 강제 동기 레이아웃이 됐다(perf P01).
  // 그 사이 고른 칸이 바뀌었으면(class → 바로 place) 옛 잰 값은 버린다.
  function placeLater(box, animate = false) {
    const m = measure(box);
    if (!m) { place(box, false); return; }
    const g0 = gen.get(box);
    requestAnimationFrame(() => {
      if (!box.isConnected || gen.get(box) !== g0) return;
      // [55차 D] 그사이 화면을 옮겨 숨었으면 잰 값을 버리고 다시 보일 때(dirty·교차 관찰) 놓는다 — 숨은 판에 옛 좌표를 썼다
      if (box.closest('[hidden]')) { place(box, false); return; }
      if (box.querySelector(':scope > .seg.active') === m.active) place(box, animate, m);
    });
  }
  // 옛 판 자리를 넘겨받은 새 세그먼트(track 의 adopt) — 첫 알림(레이아웃 뒤, 재기 공짜)에서 재고 다음 프레임에 새 칸으로 미끄러뜨린다.
  // 판은 이미 옛 자리에 그려져 있으므로 그 자리에서 전환이 걸린다. 그사이 고른 칸이 바뀌었으면 새 칸에 바로 놓는다.
  const adopted = new WeakSet();
  function adoptLater(box) {
    const m = measure(box);
    const g0 = gen.get(box);
    requestAnimationFrame(() => {
      const g = box.querySelector(':scope > .seg-glider');
      if (!box.isConnected || !g || gen.get(box) !== g0) return;
      if (!m || box.closest('[hidden]') /* [55차 D] */ || box.querySelector(':scope > .seg.active') !== m.active) { place(box, false); return; }
      g.classList.remove('instant');
      place(box, true, m);
    });
  }
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.target.isConnected) { io.unobserve(e.target); dirty.delete(e.target); continue; }
      if (e.isIntersecting && dirty.has(e.target)) place(e.target, false);
    }
  });
  replaceDirtyGliders = () => {
    for (const box of [...dirty]) {
      if (!box.isConnected) { io.unobserve(box); dirty.delete(box); continue; }
      // 아직 숨은 화면이면 그대로(다시 보일 때 관찰자가 놓는다). 보이게 된 것은 레이아웃 뒤에 잰다 — 바로 재면 화면이
      // 내용을 그리기 전에 문서 전체 레이아웃을 한 번 더 당겼다(전환마다 70~300ms, 32차 R01).
      if (!box.closest('[hidden]')) remeasure(box);
    }
  };
  // 목록을 통째로 다시 그리면(innerHTML — 인기·팔로잉의 정렬 바꾸기) 세그먼트도 새 요소라 판이 새 칸에 뚝 놓였다.
  // 사라진 세그먼트의 판 자리를 (화면·칸 이름으로) 기억해 두고, 같은 MutationObserver 묶음에서 새로 생긴 세그먼트는 거기서 미끄러진다.
  const handoff = new Map();
  const sigOf = (box, page) => `${page}#${[...box.querySelectorAll(':scope > .seg')].map((b) => b.textContent.trim()).join('|')}`;
  // 이번 묶음에서 빠진 세그먼트 — 묶음 끝에도 문서 밖이면 관찰을 푼다(아래 MutationObserver).
  const removedBoxes = [];
  function remember(node, page) {
    if (node.nodeType !== 1) return;
    // querySelectorAll — getElementsByClassName 은 살아 있는 목록을 노드마다 캐시해, 문서의 모든 추가·삭제 노드(채팅 줄·칩)에
    // ClassCollection 이 붙어 지운 노드가 GC 될 때까지 남았다. 고정 목록이면 그런 캐시가 없다.
    const boxes = node.classList.contains('segmented') ? [node] : node.querySelectorAll('.segmented');
    for (const box of boxes) {
      removedBoxes.push(box);
      const g = box.querySelector(':scope > .seg-glider');
      if (g && g.style.opacity === '1') handoff.set(sigOf(box, page), { translate: g.style.translate, width: g.style.width, height: g.style.height });
    }
  }
  // 고른 칸의 자리·크기. 숨은 화면([hidden] 조상)이면 재지 않는다 — 어차피 크기 0 인데 offsetWidth 를 읽으면 강제 동기
  // 레이아웃(전체 문서)이 일어났다(시작할 때 숨은 멀티라이브·멀티채팅 세그먼트마다). closest 는 레이아웃 없이 답한다.
  // .segmented 는 늘 position:relative(motion.css)라 offset 은 판이 붙기 전에도 이 상자 기준이다.
  function measure(box) {
    const active = box.querySelector(':scope > .seg.active');
    if (!active || box.closest('[hidden]') || !active.offsetWidth) return null;
    return { active, rect: { width: `${active.offsetWidth}px`, height: `${active.offsetHeight}px`, translate: `${active.offsetLeft}px ${active.offsetTop}px` } };
  }
  function place(box, animate = true, measured = null) {
    const active = box.querySelector(':scope > .seg.active');
    let g = box.querySelector(':scope > .seg-glider');
    // 재기 먼저, 쓰기는 뒤에 — 판을 넣거나 class 를 바꾼 뒤에 읽으면 그 자리에서 문서 전체 레이아웃을 당긴다(perf P01).
    const m = measured || measure(box);
    if (!m) {
      if (g) g.style.opacity = '0';
      // 숨어 있어 못 놓음 — 다시 보이면 놓는다(고른 칸이 없는 세그먼트는 기다리지 않는다).
      if (active && !dirty.has(box)) { dirty.add(box); io.observe(box); }
      return;
    }
    if (dirty.delete(box)) io.unobserve(box);
    box.removeAttribute('data-glider-wait');
    const { rect } = m;
    box.classList.add('has-glider');
    if (!g) {
      g = document.createElement('span');
      g.className = 'seg-glider';
      g.setAttribute('aria-hidden', 'true');
      box.prepend(g);
      animate = false;
      const from = handoff.size ? handoff.get(sigOf(box, box.closest('[data-page]')?.dataset.page || '')) : null;
      if (from && !motionReduced()) {
        g.classList.add('instant');
        Object.assign(g.style, from, { opacity: '1' });
        void g.offsetWidth; // 옛 자리를 먼저 그려 두어야 아래 새 자리로 전환이 걸린다
        g.classList.remove('instant');
        animate = true;
      }
    }
    const instant = !animate || g.style.opacity === '0' || motionReduced();
    if (instant) g.classList.add('instant');
    Object.assign(g.style, rect, { opacity: '1' });
    if (instant) requestAnimationFrame(() => requestAnimationFrame(() => g.classList.remove('instant')));
  }
  // 새로 붙은 세그먼트의 첫 배치는 ResizeObserver 의 첫 알림(레이아웃이 끝난 뒤·페인트 전)에서 — 그때 offset 을 읽으면 공짜다.
  // 예전엔 MutationObserver 안에서 바로 offsetWidth 를 읽어 시작 중 강제 동기 레이아웃(전체 문서)을 일으켰다.
  // 다시 그린 목록이 옛 판 자리를 넘겨받아 미끄러지는 경우(handoff)만 지금 놓는다 — 그 전환은 같은 묶음 안에서 걸어야 한다.
  function track(box) {
    // 판을 쓰지 않는 세그먼트 — 시작 화면에 늘 보이는 것(홈 "방송 중인 팔로잉" 정렬)은 첫 배치가 시작 프레임의
    // ResizeObserver 에서 판 스타일을 써, 뒤이은 관찰자(멀티라이브 머리줄)가 크기를 읽다 강제 레이아웃을 일으켰다(perf P01).
    // 고른 칸은 판 없이도 같은 면·그림자로 보인다(app.css .segmented .seg.active).
    if (box.hasAttribute('data-no-glider')) return;
    // 다시 붙은 세그먼트(목록을 다시 그리며 옮겨 붙임) — 숨었으면 바로(재지 않는다), 보이면 레이아웃 뒤에 다시 놓는다.
    if (tracked.has(box)) { if (box.closest('[hidden]')) place(box, false); else remeasure(box); return; }
    tracked.add(box);
    const from = handoff.size ? handoff.get(sigOf(box, box.closest('[data-page]')?.dataset.page || '')) : null;
    // 모션 줄이기면 넘겨받지 않는다 — 첫 관찰 알림에서 새 칸에 바로 놓인다(그 전엔 고른 칸이 제 면을 그린다).
    if (from && !motionReduced()) adopt(box, from);
    ro.observe(box);
  }
  // 다시 그린 목록의 새 세그먼트에 옛 판을 옛 자리 그대로 붙인다 — 재지 않는다. 예전엔 여기서(MutationObserver, 막 갈아 끼운
  // 목록) 고른 칸의 offset 을 읽어 그 자리에서 문서 전체 레이아웃을 당겼다(방송&클립 카테고리 칩 약 58ms·팔로잉 칩 약 12ms,
  // 35차 R05). 새 자리는 첫 관찰 알림(adoptLater)에서 잰다. 숨은 화면이면 예전처럼 place(재지 않고 기다린다).
  function adopt(box, from) {
    if (box.closest('[hidden]')) { place(box, false); return; }
    box.removeAttribute('data-glider-wait');
    box.classList.add('has-glider');
    let g = box.querySelector(':scope > .seg-glider');
    if (!g) {
      g = document.createElement('span');
      g.className = 'seg-glider';
      g.setAttribute('aria-hidden', 'true');
      box.prepend(g);
    }
    g.classList.add('instant');
    Object.assign(g.style, from, { opacity: '1' });
    adopted.add(box);
  }
  function scan(node) {
    if (node.nodeType !== 1) return;
    if (node.classList.contains('segmented')) track(node);
    for (const b of node.querySelectorAll('.segmented')) track(b);
  }
  new MutationObserver((records) => {
    handoff.clear();
    for (const r of records) {
      if (r.type === 'childList' && r.removedNodes.length && !isChatList(r.target)) {
        const page = r.target.closest?.('[data-page]')?.dataset.page || '';
        for (const n of r.removedNodes) remember(n, page);
      }
    }
    for (const r of records) {
      if (r.type === 'attributes') {
        const box = r.target.parentElement;
        if (box && box.classList.contains('segmented') && r.target.classList.contains('seg')) {
          // 아직 ResizeObserver 의 첫 알림(첫 배치)을 받지 않았으면 그때 놓는다 — 지금 offset 을 읽으면 강제 동기 레이아웃이다
          // (시작할 때 홈 보기 탭의 syncTabs 가 고른 칸 class 를 바꿔 perf P01 에 걸렸다).
          // 이미 놓인 판은 레이아웃 뒤에 재고 미끄러뜨린다 — 화면이 탭 class 를 바꾸는 중(보관함 탭 등) 바로 재면 강제 레이아웃이었다.
          if (!tracked.has(box)) track(box); else if (seen.has(box)) { if (box.closest('[hidden]')) place(box); else remeasure(box, true); }
        }
      } else if (!isChatList(r.target)) {
        const box = r.target.classList?.contains('segmented') ? r.target : null;
        // 판을 넣은 것(place 의 prepend)은 건너뛴다 — 다시 놓으면 instant 로 넘겨받은 미끄러짐이 끊긴다
        if (box && [...r.addedNodes, ...r.removedNodes].some((n) => !n.classList?.contains('seg-glider'))) track(box);
        for (const n of r.addedNodes) scan(n);
      }
    }
    handoff.clear();
    // 숨은 채 빠진 세그먼트는 크기·교차 알림이 더 오지 않을 수 있다 — 같은 묶음에서 다시 붙지 않았으면 여기서 관찰을 푼다.
    // 예전엔 숨은 화면의 도구 줄을 갈아 끼우면 옛 세그먼트가 두 관찰자와 dirty 에 다음 화면 전환까지 남았다(39차 R07).
    for (const box of removedBoxes) {
      if (box.isConnected) continue;
      ro.unobserve(box);
      // 다시 붙으면(숨은 채여도) 새 세그먼트처럼 track 이 관찰을 다시 건다 — 남겨 두면 다시 붙은 뒤 폭 변화에 판이 따라가지 않았다(39차 검토)
      tracked.delete(box);
      seen.delete(box);
      if (dirty.delete(box)) io.unobserve(box);
    }
    removedBoxes.length = 0;
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  scan(document.body);
}

/**
 * 작은 손맛 — 새로고침 버튼은 누르면 아이콘이 한 바퀴 돈다(모든 [data-action="refresh"]).
 * 애니메이션이 끝나면 클래스를 떼어 다음에 다시 돈다.
 */
export function installMicroMotion() {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-action="refresh"]');
    const svg = btn && btn.querySelector('svg');
    if (!svg || motionReduced()) return;
    // 도는 중에 다시 누르면 그 애니메이션을 처음으로 되감는다 — 예전엔 누를 때마다(첫 클릭도) class 를 뗐다 붙이려고 사각형을 읽어
    // 강제 레이아웃을 했고, 끝나기 전 연타마다 끝 리스너가 하나씩 늘었다(39차 R08). 끝 리스너는 class 를 붙일 때 한 번만.
    if (svg.classList.contains('spin-once')) {
      const runs = typeof svg.getAnimations === 'function' ? svg.getAnimations() : [];
      if (runs.length) { for (const a of runs) a.currentTime = 0; return; }
      svg.classList.remove('spin-once'); // 이미 끝났는데 class 만 남았다(끝 이벤트를 놓침) — 새로 붙인다
      void svg.getBoundingClientRect();
    }
    svg.classList.add('spin-once');
    // 도는 중에 화면을 떠나(display:none) 취소돼도 뗀다 — 예전엔 끝 이벤트만 기다려 class 가 남아, 돌아오면 누르지 않았는데 돌았다(감사 0134-js04)
    const done = (e) => {
      if (e.target !== svg) return;
      svg.classList.remove('spin-once');
      svg.removeEventListener('animationend', done);
      svg.removeEventListener('animationcancel', done);
    };
    svg.addEventListener('animationend', done);
    svg.addEventListener('animationcancel', done);
  }, true);
  installIconHover();
  installAwayState();
}

/**
 * 창이 포커스를 잃으면(다른 앱을 쓰는 중) 루트에 app-away 를 붙인다 — motion.css 가 무한 반복 표시(로고 로더·스켈레톤·
 * 녹화 점·불확정 진행 막대·홈 넘김 막대)를 뺀다. 화면에 도는 애니메이션이 하나라도 있으면 창 서버가 매 프레임 창을 다시
 * 합성한다 — 크기와 상관없이 4×4px 점 하나의 깜박임도 WindowServer 코어 약 16%(VM 4K 실측, 0.1% → 16.6%).
 * 멈춤(paused)으로는 합성 애니메이션이 남아 비용이 그대로라 뺀다(animation: none). 돌아오면 처음부터 다시 돈다.
 * 포커스가 같은 출처 iframe(멀티라이브 패인 플레이어)으로 옮길 때도 부모 창에 blur 가 오므로 이벤트가 아니라
 * document.hasFocus()(자식 문서 포함)로 판단하고, blur 직후에는 포커스 이동이 끝난 다음 태스크에서 잰다.
 * 그 뒤 다른 앱으로 갔다 돌아오면 blur·focus 는 iframe 창에만 온다(실제 WebKit 확인) — 초점을 쥔 iframe 창에도 듣는다.
 */
function installAwayState() {
  const root = document.documentElement;
  const sync = () => root.classList.toggle('app-away', !document.hasFocus());
  const heard = new WeakSet();
  const onBlur = () => setTimeout(() => {
    sync();
    const win = document.hasFocus() && document.activeElement?.contentWindow;
    if (!win || heard.has(win)) return;
    try {
      win.addEventListener('blur', onBlur);
      win.addEventListener('focus', sync);
      heard.add(win);
    } catch { /* 다른 출처 — 받을 수 없다 */ }
  }, 0);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', sync);
  sync();
}

/**
 * 아이콘 호버 모션(사이드바·계정 메뉴·닫기 등 단추) — 마우스를 올리면 아이콘마다 제 모양에 맞는 짧은 동작을 한 번 한다(motion.css "아이콘 호버").
 * - :hover 로 걸면 마우스가 금방 빠질 때 동작이 중간에 뚝 끊겨 제자리로 튄다. 그래서 들어올 때 .hm 을 달고,
 *   그 안의 hm-* 애니메이션이 모두 끝나면 뗀다 — 짧게 스쳐도 끝까지 부드럽게 돈다.
 * - 도는 중에 다시 들어와도 새로 시작하지 않는다(떨림 방지). 모션 줄이기면 아예 달지 않는다.
 */
const HOVER_SCOPE = '.sidebar :is(.nav-item, .quick-search, .sidebar-toggle, .brand, .account-trigger, .account-login, .side-live), .account-pop .ap-item'
  // 앱 곳곳의 단추 — 닫기(X 가 돈다)·바깥 열기(화살표가 나간다)·채널 홈·사진 넘기기(motion.css "버튼 모션")
  // .mwi-btn 은 hm-* 규칙이 있는 채널 홈·바깥 열기만 — 글·사진·펼치기·더보기는 규칙이 없는데 .hm 을 달고 getAnimations(동기 스타일 계산)를
  // 불렀다(41차 M-17).
  + ', .ml-pane-close, .mwi-lb-btn, #viewer-close, [data-add="close"], [data-mc="remove"], .studio-close, .mwi-btn:is([data-mwi="channel"], [data-mwi="external"])';

function installIconHover() {
  document.addEventListener('pointerover', (e) => {
    const host = e.target.closest?.(HOVER_SCOPE);
    if (!host || host.contains(e.relatedTarget) || host.classList.contains('hm') || motionReduced()) return;
    host.classList.add('hm');
    const runs = host.getAnimations({ subtree: true }).filter((a) => String(a.animationName || '').startsWith('hm-'));
    if (!runs.length) { host.classList.remove('hm'); return; }
    Promise.allSettled(runs.map((a) => a.finished)).then(() => host.classList.remove('hm'));
  });
}
