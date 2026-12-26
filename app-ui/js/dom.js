// 작은 DOM 도우미.
import { motionReduced } from './motion.js';

/**
 * 시트·팝업 닫기 — leaving 을 달아 나가는 애니메이션(motion.css)이 끝나면 지운다.
 * 모션을 줄였거나 애니메이션이 없으면 바로 지운다. 두 번 불러도 한 번만 지운다.
 */
export function dismiss(el, ms = 200) {
  if (!el || !el.isConnected || el.classList.contains('leaving')) return;
  if (motionReduced()) { el.remove(); return; }
  // [56차 D] 등장 도중에 닫으면 지금 보이는 투명도·위치·크기에서 나간다 — 나가는 키프레임은 끝(to)만 있어 시작값이 기본 상태라,
  //   반쯤 나타난 시트·토스트가 한 번 진해지고 제자리로 튄 뒤 사라졌다. 등장 중일 때만 읽는다(평소 닫기엔 스타일 읽기 없음).
  freezeEntering([el, ...[...el.children].filter((c) => c.classList.contains('sheet'))]);
  el.classList.add('leaving');
  // 나가는 동안(최대 260ms) Tab 순서·접근성 트리에 aria-modal 대화상자로 남지 않게 — 포커스도 시트 밖으로 풀린다(41차 M-07).
  el.inert = true;
  removeAfterExit(el, ms + 60);
}

/** 아직 도는 유한 등장 애니메이션의 지금 값(opacity·translate·scale)을 읽어 둔다 — 읽기만 모아서 한 번에. */
function readEntering(els) {
  const out = new Map();
  for (const el of els) {
    if (!el || typeof el.getAnimations !== 'function') continue;
    // 전환(transition)은 빼고 유한한 애니메이션만 — 무한 반복(로더)이나 호버 전환을 멈춰 세우지 않는다
    const anims = el.getAnimations().filter((a) => a.playState === 'running' && a.effect && !(typeof CSSTransition === 'function' && a instanceof CSSTransition)
      && a.effect.getComputedTiming().iterations !== Infinity);
    if (!anims.length) continue;
    const cs = getComputedStyle(el);
    out.set(el, [cs.opacity, cs.translate, cs.scale]);
  }
  return out;
}
/** 읽어 둔 값을 인라인으로 둔다 — 나가는 애니메이션(끝 값만)의 시작값이 된다. */
function pinValues(el, [o, t, sc]) {
  el.style.opacity = o;
  el.style.translate = t;
  el.style.scale = sc;
}
function freezeEntering(els) {
  for (const [el, v] of readEntering(els)) pinValues(el, v);
}

/**
 * 나가는 애니메이션이 끝나면 지운다 — 늦어도 limit ms 뒤. 자기 애니메이션의 끝에서만 지우고 대기 타이머도 함께 푼다.
 * 예전엔 `{ once: true }` 리스너가 안쪽 요소(시트 본체)의 animationend 를 먼저 받아 아무것도 안 하고 풀려 늘 보조 타이머까지 남았고,
 * 바깥이 먼저 끝나 지운 뒤에도 타이머가 한 번 더 지웠다(42차 C-0105-06).
 */
function removeAfterExit(node, limit) {
  let timer = 0;
  const onEnd = (e) => { if (e.target === node) done(); };
  const done = () => { clearTimeout(timer); node.removeEventListener('animationend', onEnd); node.remove(); };
  node.addEventListener('animationend', onEnd);
  timer = setTimeout(done, limit);
}

/**
 * 영상 단축키(맨 글자·화살표·Space)를 대상에게 넘길 키인가 — 입력란·선택 상자, 버튼·링크의 Space/Enter,
 * 시청 화면 위에 뜬 시트·패널·메뉴 안. 넘기지 않으면 선택 상자의 화살표가 볼륨을, 버튼의 Space 가 재생을 바꾼다.
 * 채널 추가 서랍(.ml-addbar)·머리줄 ⋯ 메뉴·패인 ⚙/⋯ 메뉴·화질 메뉴·후원 목록도 — 그 안의 ←/→·M·L·B 가 뒤의 플레이어로 갔다.
 */
export function keyBelongsToTarget(e) {
  if (e.defaultPrevented) return true;
  if (typeof document !== 'undefined' && document.querySelector('.sheet-scrim:not(.leaving), .confirm-scrim:not(.leaving), .palette-scrim:not([hidden], .exit-ghost)')) return true;
  const t = e.target;
  if (!t || !t.closest) return false;
  if (t.isContentEditable || t.closest('input, textarea, select')) return true;
  if ((e.key === ' ' || e.key === 'Enter') && t.closest('button, a[href], [role="button"]')) return true;
  // 단독 보기·포커스 아래 채널 정보 칸·탭 묶음 — 화살표는 이동이지 뒤 방송 되감기·볼륨이 아니다(감사 UX-H20).
  if (e.key && e.key.startsWith('Arrow') && t.closest('.ml-watch-info, .ml-focus-info, [role="tablist"], [role="radiogroup"]')) return true;
  // .vt-menu(시청 화면 ⋯)·.ad-overlay(프리롤 광고) 안의 Space·화살표·M 도 뒤의 방송으로 새지 않게.
  // .mwi-lightbox(채널 정보 사진 크게 보기) — 사진 넘기기·닫기는 상자 자신이 맡는다. 한 장일 때의 ←/→ 와 ↑/↓ 가 뒤 방송의 탐색·볼륨으로 갔다(39차 D02).
  return Boolean(t.closest('.sheet-scrim, .confirm-scrim, .palette-scrim, .player-panel, .emoji-picker, .chat-tray, .dp-panel, .ctx-menu, .design-menu, .user-pop, .ml-addbar, .ml-more-menu, .ml-pane-menu, .ml-watch-overflow, .quality-menu, .vt-menu, .ad-overlay, .mwi-lightbox'));
}

/**
 * hidden 으로 여닫는 떠 있는 것(팔레트·메뉴·플레이어 패널)의 나가는 모션.
 * 상태는 바로 숨기고(열림 판단·토글이 hidden 을 그대로 본다), 같은 자리에 겉모습만 복제해 흐려지며 사라지게 한다.
 * 복제는 원본 바로 뒤에 둔다 — 그사이 다시 열면 CSS(`:not([hidden]) + .exit-ghost`)가 복제를 감춘다.
 */
const EXIT_GHOST_MAX_NODES = 400;

export function hideWithExit(el, ms = 160) {
  if (!el || el.hidden) return;
  // 안이 아주 큰 것(이모티콘 수백 칸·긴 검색 결과)은 복제·다시 그리기가 닫는 순간 프레임을 밀어 바로 닫는다.
  const all = el.getElementsByTagName('*');
  const big = all.length > EXIT_GHOST_MAX_NODES;
  const animate = !big && !motionReduced() && el.parentNode && el.getClientRects;
  // [56차 D] 여는 도중이면(팔레트 행이 차례로 떠오르는 중 등) 숨기기 전에 지금 모습을 읽어 복제에 그대로 둔다 — 복제는 안쪽
  //   애니메이션을 끄므로 아직 투명하던 행이 부모가 흐려지는 동안 다 보였다. 아래로 스크롤한 메뉴는 그 자리도 복제에 넘긴다
  //   (예전엔 복제가 맨 위부터 그려 목록 처음이 잠깐 보였다). 스크롤은 높이를 제한한 메뉴(fitPopover)만 읽는다.
  let frozen = null;
  let scrolled = 0;
  if (animate) {
    if (typeof el.getAnimations === 'function') {
      const moving = new Set();
      for (const a of el.getAnimations({ subtree: true })) {
        const t = a.effect && a.effect.target;
        if (t && !a.effect.pseudoElement && a.playState === 'running') moving.add(t);
      }
      if (moving.size) frozen = readEntering([...moving]);
    }
    if (el.style.overflowY === 'auto') scrolled = el.scrollTop;
  }
  el.hidden = true;
  if (!animate) return;
  const next = el.nextElementSibling;
  if (next && next.classList.contains('exit-ghost')) next.remove();
  const ghost = el.cloneNode(true);
  if (frozen && frozen.size) {
    const twins = ghost.getElementsByTagName('*');
    const index = new Map([...all].map((n, i) => [n, i]));
    for (const [n, v] of frozen) pinValues(n === el ? ghost : twins[index.get(n)], v);
  }
  ghost.hidden = false;
  ghost.removeAttribute('id');
  for (const n of ghost.querySelectorAll('[id]')) n.removeAttribute('id');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  ghost.classList.add('exit-ghost');
  el.after(ghost);
  if (scrolled) ghost.scrollTop = scrolled;
  removeAfterExit(ghost, ms + 80);
}

/**
 * 버튼 옆에 absolute 로 뜨는 메뉴를 경계(잘리는 패널 또는 창) 안에 들인다 — 연 직후(보이는 상태에서) 부른다.
 * 1) 메뉴가 경계보다 넓으면 경계 폭으로 줄인다(항목 글자는 줄바꿈된다 — 잘리지 않는다).
 * 2) CSS 정렬(보통 버튼 오른쪽 끝)이 넘치면 반대쪽 정렬(버튼 왼쪽 끝)로 뒤집고, 그래도 넘치면 경계 안으로 민다.
 * 3) 아래가 모자라면 높이를 남은 공간으로 줄여 안에서 스크롤한다. 아래 공간이 너무 좁고 위가 더 넓으면 위로 연다.
 * 위치는 left·right 만 바꾼다 — 여닫는 모션(motion.css mo-pop-down)이 translate·scale 을 쓴다.
 * 매번 인라인 값을 지우고 CSS 자리에서 다시 잰다(패널 폭·화면 크기가 바뀌었을 수 있다). 레이아웃은 메뉴를 열 때만 읽는다.
 * @param {HTMLElement} menu
 * @param {Element|null} [bound] 메뉴를 자르는 상자(넘침을 숨기는 패널). 없으면 창. 창과 겹친 부분만 쓴다.
 * @param {number} [margin] 경계에서 띄울 거리(px)
 */
export function fitPopover(menu, bound = null, margin = 8) {
  if (!menu || menu.hidden) return;
  const s = menu.style;
  s.left = ''; s.right = ''; s.top = ''; s.bottom = ''; s.minWidth = ''; s.maxWidth = ''; s.maxHeight = ''; s.overflowY = ''; s.transformOrigin = '';
  delete menu.dataset.fit;
  const op = menu.offsetParent;
  if (!op) return;
  // 숨김을 풀면 바로 여는 모션(mo-pop-down: translate 0 -4px · scale .97)이 시작된다 — 그 첫 프레임을 재면 폭은 97%,
  // 아래 끝은 (4px + 높이 3%) 위로 재져 높이 상한이 걸리지 않고 다 열린 뒤 메뉴가 경계 밖으로 나갔다.
  // 재는 동안만 모션을 끄고(돌고 있을 때만 — 창 크기 변경으로 다시 잴 때 다 열린 메뉴가 다시 튀지 않게) 되돌린다.
  const playing = typeof menu.getAnimations === 'function' && menu.getAnimations().some((a) => a.playState === 'running');
  const prevAnimation = s.animation;
  if (playing) s.animation = 'none';
  try { measureAndFit(menu, op, bound, margin); } finally { if (playing) s.animation = prevAnimation; }
}

function measureAndFit(menu, op, bound, margin) {
  const s = menu.style;
  const b = bound ? bound.getBoundingClientRect() : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const lo = Math.max(b.left, 0) + margin;
  const hi = Math.min(b.right, window.innerWidth) - margin;
  const top = Math.max(b.top, 0) + margin;
  const bottom = Math.min(b.bottom, window.innerHeight) - margin;
  const avail = Math.max(0, hi - lo);
  let r = menu.getBoundingClientRect();
  if (r.width > avail + 0.5) {
    s.minWidth = '0';
    s.maxWidth = `${avail}px`;
    r = menu.getBoundingClientRect();
  }
  const fits = (x) => x >= lo - 0.5 && x + r.width <= hi + 0.5;
  if (!fits(r.left)) {
    const o = op.getBoundingClientRect();
    // 반대쪽 정렬 — 왼쪽으로 넘치면 버튼 묶음(offsetParent) 왼쪽 끝에서, 오른쪽으로 넘치면 오른쪽 끝에 맞춰 연다
    const flip = r.left < lo ? o.left : o.right - r.width;
    const x = fits(flip) ? flip : Math.min(Math.max(r.left, lo), hi - r.width);
    s.left = `${Math.round(x - o.left - op.clientLeft)}px`;
    s.right = 'auto';
    s.transformOrigin = x + r.width / 2 > (o.left + o.right) / 2 ? 'top right' : 'top left';
    menu.dataset.fit = fits(flip) ? 'flip' : 'shift';
  }
  if (r.bottom > bottom + 0.5) {
    const o = op.getBoundingClientRect();
    const gap = Math.max(0, r.top - o.bottom); // 버튼 묶음과 메뉴 사이(보통 6px)
    const below = Math.floor(bottom - r.top);
    const above = Math.floor(o.top - gap - top);
    // 아래가 너무 좁고(메뉴도 다 못 들이고 120px 도 안 됨) 위가 더 넓으면 위로 연다
    const up = below < Math.min(120, r.height) && above > below;
    if (up) {
      s.top = 'auto';
      s.bottom = `${Math.round(op.clientHeight + gap)}px`;
      s.transformOrigin = `bottom ${s.transformOrigin.split(' ')[1] || 'right'}`;
      menu.dataset.fitV = 'up';
    } else delete menu.dataset.fitV;
    const room = up ? above : below;
    if (r.height > room + 0.5) {
      s.maxHeight = `${Math.max(0, room)}px`;
      s.overflowY = 'auto';
    }
  } else delete menu.dataset.fitV;
}

// data-item-act — 메뉴 막대 팝오버의 한 줄에는 같은 채널 id 를 단 단추가 셋(보기·멀티라이브·채팅 창)이다. 동작 이름 없이 찾으면
// 늘 첫 단추(보기)로 돌아가, '+'(멀티라이브에 추가)를 키보드로 누른 뒤 초점이 보기로 옮겨 가 다음 Enter 가 방송을 열었다.
// data-dl-find — 다운로드 탭 '받은 파일 찾기' 입력란. 작업 상태가 바뀌어 목록을 다시 그리면 타이핑하던 입력란이 새것으로 바뀌어 초점과
// 커서를 잃었다(39차 D03). 입력란이면 커서·선택 자리도 옮긴다(keepFocus).
const FOCUS_KEYS = ['data-route', 'data-channel-id', 'data-dl-id', 'data-dl', 'data-item-act', 'data-dl-find'];

/** 초점 든 요소를 다시 찾을 선택자 — 자신과 조상의 식별 data-* 로(없으면 null). */
function focusPath(el, root) {
  const parts = [];
  for (let n = el; n && n !== root; n = n.parentElement) {
    const k = FOCUS_KEYS.filter((x) => n.hasAttribute(x)).map((x) => `[${x}="${CSS.escape(n.getAttribute(x))}"]`).join('');
    if (k) parts.unshift(k);
  }
  return parts.length ? parts.join(' ') : null;
}

/**
 * 안을 innerHTML 로 다시 그리는 동안 키보드 초점을 지킨다 — 초점 든 버튼이 문서에서 떨어지면
 * 같은 식별(data-route·data-channel-id·data-dl-id·data-dl)의 새 버튼에 다시 준다.
 */
export function keepFocus(root, paint) {
  const a = document.activeElement;
  const sel = a && a !== root && root.contains(a) ? focusPath(a, root) : null;
  // 글 입력란이면 커서·선택 자리 — 새 입력란에 같은 값이면 되돌린다
  let caret = null;
  try { if (sel && typeof a.selectionStart === 'number') caret = [a.selectionStart, a.selectionEnd, a.selectionDirection, a.value]; } catch { /* 커서 없는 입력 */ }
  paint();
  if (!sel || a.isConnected) return;
  const next = root.querySelector(sel);
  if (!next) return;
  next.focus({ preventScroll: true });
  if (caret && next.value === caret[3]) { try { next.setSelectionRange(caret[0], caret[1], caret[2] || 'none'); } catch { /* 커서 없는 입력 */ } }
}

/** HTML 이스케이프. */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Air 슬라이더 채움(--fill) — 페이지 면 위 슬라이더는 기본 모양(엔진마다 다른 회색 홈) 대신 CSS 그라디언트 홈을 그려
 * 채운 몫을 이 변수로 받는다(controls.css '슬라이더'). 템플릿에는 rangeFillStyle 을, 코드로 값을 넣은 뒤에는 syncRangeFill 을 쓴다.
 * 손으로 끌 때는 아래 문서 input 듣기가 맞춘다(설정·플레이어 패널·후원 시트·메뉴 막대 어디서나).
 */
const rangePct = (value, min, max) => {
  const lo = Number(min) || 0, hi = Number.isFinite(Number(max)) ? Number(max) : 100;
  const span = hi - lo;
  // 값이 없거나 숫자가 아니면(저장값 없음 '—') 브라우저가 손잡이를 가운데에 두니 채움도 가운데까지
  const v = value === '' || value == null || !Number.isFinite(Number(value)) ? lo + span / 2 : Number(value);
  return Math.round(Math.max(0, Math.min(1, span > 0 ? (v - lo) / span : 0)) * 1000) / 10;
};
export function rangeFillStyle(value, min, max) { return `style="--fill:${rangePct(value, min, max)}%"`; }
export function syncRangeFill(input) {
  if (input) input.style.setProperty('--fill', `${rangePct(input.value, input.min, input.max || 100)}%`);
}
if (typeof document !== 'undefined') {
  document.addEventListener('input', (e) => { if (e.target?.classList?.contains('air-range')) syncRangeFill(e.target); }, true);
}

/** http(s) URL 만 통과시킨다(이미지 src 등). */
export function safeUrl(value) {
  const s = String(value ?? '');
  return /^https?:\/\//i.test(s) ? s : '';
}

// ── 화면 이미지 ──────────────────────────────
// 썸네일·아바타는 Rust 의 디스크·메모리 캐시(cvimg: 프로토콜)를 거치고, CDN 에는 칸에 맞는 크기만 요청한다.
// - live: 라이브 썸네일 image_720(1280×720, ~150KB) → image_405(720×405, ~60KB). 카드 칸은 약 330×185.
//   고해상도(Retina·화면 크기 확대)에서 칸이 물리 픽셀로 405 보다 크면 480·540·720 으로 올린다(N 은 세로 픽셀).
// - hero: 홈 큰 슬라이드(화면당 한 장) — 720, 칸이 물리 픽셀로 더 크면(Retina·4K) 1080·1280.
// 물리 픽셀 = CSS 픽셀 × 기기 배율 × 화면 크기(setImageZoom). 단계는 thumbnail_tier.rs 화이트리스트 안에서만 고른다.
// - avatar / avatar-lg: 네이버 이미지 원본(최대 1344² PNG) → ?type=f120_120_na(~24KB) / f240_240_na.
// - avatar-sm: 채팅 아바타(34px) → ?type=f60_60_na(~7KB, 2026-11-12 실측 200 — f48·f64·f80 은 404).
// - vod: 다시보기 썸네일(가로) 원본 1280~1920px(~75~120KB) → ?type=w640(640×360, ~50KB). 카드 칸은 약 330×185.
// - clip: 클립 썸네일(세로 칸 약 170×300). nng-phinf 는 늘 1080×1920(250~360KB) → ?type=w640(640×1138, ~100~130KB).
//   video-phinf 클립은 가로·세로가 섞여 있어(가로 원본을 줄이면 세로 칸에서 흐려진다) 그대로 둔다.
//   이미지 서버마다 받는 단계가 다르다(2026-10-31 실측: video-phinf w320·w400·w480·w640·w750, nng-phinf w640·w750).
//   모르는 단계면 404 → Rust 이미지 서비스가 원본으로 한 번 더 받는다.
// - static: 이모티콘·배지·사진 등 — 크기는 그대로, 캐시만.
const IMAGE_HOSTS = /(^|\.)(pstatic\.net|livecloud-thumb\.akamaized\.net|naver\.net|naver\.com)$/i;
const CVIMG_BASE = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent)
  ? 'http://cvimg.localhost/'
  : 'cvimg://localhost/';
const HAS_TAURI = typeof window !== 'undefined' && Boolean(window.__TAURI__);

// 화면 크기(설정 "외관 → 화면 크기") — 웹뷰 확대가 devicePixelRatio 에 들어가는지는 엔진마다 다르다.
// - WebView2(Windows, Chromium): 확대가 devicePixelRatio 에 이미 들어 있다 — 그대로 쓴다(곱하면 두 번).
//   확대는 다시 불러오기 뒤에도 남으므로 "처음 본 배율"을 확대 전 값으로 기억하면 안 된다.
// - WKWebView(macOS): devicePixelRatio 는 화면 배율(1·2) 그대로라 확대 배율을 곱한다. 다만 값이 2 를 넘거나
//   정수가 아니면(맥 화면 배율은 1·2 뿐) 확대가 이미 들어간 것으로 보고 곱하지 않는다.
let uiZoom = 1;
const winDpr = () => (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
const ON_WINDOWS = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
/** devicePixelRatio 가 화면 크기 확대를 이미 품고 있는가. 순수 함수(검사용으로 내보낸다). */
export function dprIncludesZoom(dpr, windows = ON_WINDOWS) {
  if (windows) return true;
  return dpr > 2.01 || Math.abs(dpr - Math.round(dpr)) > 0.01;
}
/** 화면 크기 배율을 알린다(prefs-effects.js). */
export function setImageZoom(zoom) {
  uiZoom = Number(zoom) > 0 ? Number(zoom) : 1;
}
/** CSS 픽셀 → 물리 픽셀 배율. */
export function pixelScale() {
  const d = winDpr();
  return dprIncludesZoom(d) ? d : d * uiZoom;
}

/** 본문 칸 폭(CSS 픽셀) 추정 — 사이드바(약 220)와 넓은 창의 인사이트 칸(약 280)을 뺀다. 그리기 전에 쓰므로 재지 않는다. */
function contentWidth() {
  const w = (typeof window !== 'undefined' && window.innerWidth) || 1280;
  return Math.max(260, w - 220 - (w >= 1241 ? 280 : 0) - 48);
}
/** 카드 격자(minmax(260px, 1fr), 간격 16) 한 칸의 폭. */
export function cardWidth(content = contentWidth()) {
  const cols = Math.max(1, Math.floor((content + 16) / (260 + 16)));
  return (content - 16 * (cols - 1)) / cols;
}
const LIVE_TIERS = [405, 480, 540, 720];
const HERO_TIERS = [720, 1080, 1280]; // 1280 = 2276×1280 — 4K 를 2배율로 쓰면 히어로 칸이 물리 픽셀로 5천 픽셀을 넘는다
/** 세로 물리 픽셀 need 를 덮는 가장 작은 단계(10% 모자란 것까지는 받아 준다). 없으면 가장 큰 단계. */
export function pickTier(need, tiers) {
  return tiers.find((t) => t >= need * 0.9) ?? tiers[tiers.length - 1];
}
function retier(url, tier) {
  return url.replace(/\/image_(\d+)\.jpg(?=$|\?)/, (m, n) => (Number(n) === tier ? m : `/image_${tier}.jpg`));
}

function sizedForBox(url, kind) {
  // 작은 썸네일(통계 최근 시청 64px 등) — 라이브 썸네일 가장 작은 단계. 예전엔 원본('static', 1080p)을 받아 디코드했다.
  // 'live-thumb' 은 같은 작은 단계지만 방송 중 썸네일(같은 주소가 계속 바뀐다)이라 캐시는 'live' 로 둔다 — 히어로 대기열·
  // 멀티뷰 추가 서랍·칩 미리보기처럼 작은 칸의 라이브 썸네일. 'live' 로 받으면 카드 폭 기준(최대 720p)이었다.
  if (kind === 'thumb' || kind === 'live-thumb') return retier(url, LIVE_TIERS[0]);
  // 데이터 절약(data-saver.js) — 카드 썸네일은 가장 작은 단계, 히어로는 작은 쪽 단계. 같은 단계면 캐시 항목도 같이 쓴다.
  const saving = document.documentElement.dataset.dataSaver === 'on';
  if (saving && kind === 'live') return retier(url, LIVE_TIERS[0]);
  if (saving && kind === 'hero') return retier(url, HERO_TIERS[0]);
  if (kind === 'live') {
    return retier(url, pickTier((cardWidth() * 9) / 16 * pixelScale(), LIVE_TIERS));
  }
  if (kind === 'hero') {
    return retier(url, pickTier((contentWidth() * 0.85 * 9) / 16 * pixelScale(), HERO_TIERS));
  }
  if (kind === 'vod' || kind === 'clip') {
    try {
      const u = new URL(url);
      const nng = /^nng-phinf\.pstatic\.net$/i.test(u.host);
      const video = /^video-phinf\.pstatic\.net$/i.test(u.host);
      if ((nng || (video && kind === 'vod')) && !u.search) {
        // 다시보기 칸이 물리 픽셀로 640 을 넘으면(Retina) 두 서버 모두 받는 w750 — 그보다 큰 단계는 서버마다 달라 쓰지 않는다.
        u.searchParams.set('type', kind === 'vod' && !saving && cardWidth() * pixelScale() > 680 ? 'w750' : 'w640');
        return u.toString();
      }
    } catch { /* 그대로 */ }
    return url;
  }
  if (kind === 'avatar' || kind === 'avatar-lg' || kind === 'avatar-sm') {
    try {
      const u = new URL(url);
      if (/phinf\.pstatic\.net$/i.test(u.host) && !u.searchParams.has('type')) {
        // 채팅 아바타(34px)는 2배율 이상이면 68px 이 필요해 f60 이 흐리다 — f120.
        const sm = pixelScale() >= 1.75 ? 'f120_120_na' : 'f60_60_na';
        u.searchParams.set('type', { avatar: 'f120_120_na', 'avatar-sm': sm }[kind] || 'f240_240_na');
        return u.toString();
      }
    } catch { /* 그대로 */ }
  }
  return url;
}

/** `<img src>` 에 넣을 주소 — 칸에 맞는 크기로 바꾸고, 앱 안이면 캐시(cvimg:)를 거친다. */
export function imageSrc(value, kind = 'static') {
  const url = safeUrl(value);
  if (!url) return '';
  const sized = sizedForBox(url, kind);
  if (!HAS_TAURI || !sized.startsWith('https://')) return sized;
  let host = '';
  try { host = new URL(sized).host; } catch { return sized; }
  if (!IMAGE_HOSTS.test(host)) return sized;
  // 'thumb' 은 크기만 고르는 화면 쪽 종류 — 캐시(Rust ImageKind)는 정적 이미지로 둔다. 'live-thumb' 은 라이브로.
  const cacheKind = kind === 'thumb' ? 'static' : kind === 'live-thumb' ? 'live' : kind;
  return `${CVIMG_BASE}${encodeURIComponent(`${cacheKind}/${sized}`)}`;
}

/**
 * 이모티콘 주소 — 네이버 이미지 서버(https)만. 이모티콘 표는 채팅 메시지에 실려 오므로, 다른 호스트를 받으면
 * 보낸 사람이 정한 서버로 시청자 모두의 IP·시청 시각이 새는 추적 픽셀이 된다. 나머지는 ''.
 */
export function emojiUrl(value) {
  const url = safeUrl(value);
  if (!url.startsWith('https://')) return '';
  try { return IMAGE_HOSTS.test(new URL(url).hostname) ? url : ''; } catch { return ''; }
}

/** `{:name:}` 이모티콘 치환 (치지직 채팅 본문 규칙). 나머지는 이스케이프. 채팅·후원 알림이 함께 쓴다. */
export function renderContent(content, emojis, showEmoji = true) {
  const map = emojis || {};
  return String(content ?? '')
    .split(/(\{:[^{}:]+:\})/g)
    .map((part) => {
      const m = /^\{:([^{}:]+):\}$/.exec(part);
      const url = m && Object.hasOwn(map, m[1]) && emojiUrl(map[m[1]]);
      if (!url) return esc(part);
      return showEmoji ? `<img decoding="async" class="emoji" src="${esc(imageSrc(url, 'static'))}" alt="${esc(m[1])}" referrerpolicy="no-referrer">` : `<span class="emoji-text">:${esc(m[1])}:</span>`;
    })
    .join('');
}

export function $(selector, root = document) {
  return root.querySelector(selector);
}

export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

/**
 * 떠 있는 메뉴·말풍선·시트·토스트를 붙일 부모 — 전체 화면 요소가 있으면 그 안(Top Layer)에 붙여야 가려지지 않는다.
 */
export function overlayHost() {
  return (typeof document !== 'undefined' && document.fullscreenElement) || document.body;
}

const dialogs = new Set(); // 떠 있는 대화 상자 덮개 — 전체 화면이 바뀌면 따라 옮긴다
/**
 * 대화 상자 덮개를 화면 맨 위에 붙인다. 전체 화면(시청·멀티라이브) 중이면 그 요소 안에 — 예전엔 늘 body 에 붙여, 전체 화면 뒤에
 * 가려진 확인 창이 초점만 가둬 단추가 먹지 않는 것처럼 보였다.
 */
export function mountDialog(scrim) {
  for (const d of dialogs) if (!d.isConnected) dialogs.delete(d);
  dialogs.add(scrim);
  overlayHost().append(scrim);
  window.dispatchEvent(new Event('cview:dialog-open')); // 떠 있던 말풍선·메뉴를 닫는다(app-escape.js) — 층이 시트보다 높아 위에 남는다
}

if (typeof document !== 'undefined') {
  document.addEventListener('fullscreenchange', () => {
    for (const d of dialogs) {
      if (!d.isConnected || d.parentElement === overlayHost()) continue;
      const a = document.activeElement;
      const inside = d.contains(a) ? a : null;
      overlayHost().append(d); // 전체 화면이 끝나면 무대 안에 남아 잘리지 않게
      inside?.focus({ preventScroll: true });
    }
    const stack = document.getElementById('toast-stack');
    const host = overlayHost();
    if (stack && stack.childElementCount && stack.parentElement !== host) host.append(stack);
  });
}

/**
 * 토스트 센터 — 원본 ToastCenter: 여러 개가 아래에서 쌓이고(최대 4), 동작 버튼을 붙일 수 있다 (SYS-13).
 * @param {string} message
 * @param {number} [ms]
 * @param {{ label: string, run: () => void, expire?: () => void }} [action]  expire — 누르지 않고 시간이 다 됐을 때(되돌리기 → 지우기 확정)
 */
export function toast(message, ms = 2600, action = null) {
  const host = overlayHost();
  let stack = document.getElementById('toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'toast-stack';
    stack.className = 'toast-stack';
    stack.setAttribute('role', 'status');
    stack.setAttribute('aria-live', 'polite');
    host.append(stack);
  } else if (stack.parentElement !== host) {
    host.append(stack);
  }
  // 같은 문구가 이미 떠 있으면 새것으로 바꾼다. 단 '되돌리기' 같은 동작이 달린 알림은 지우지 않는다 — 연달아 두 개를 지우면
  // 첫 알림의 되돌리기가 사라진 채 시간이 지나 그대로 지워졌다(deferDelete, 감사 UX-C10).
  const same = !action && [...stack.children].find((t) => t.dataset.msg === message && !t.querySelector('.toast-action'));
  if (same) { same.remove(); }
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.msg = message;
  const life = action ? Math.max(ms, 5000) : ms;
  // 되돌리기 같은 동작이 있는 알림은 남은 시간을 아래 줄이 줄어드는 것으로 보인다
  el.innerHTML = `<span class="toast-text"></span>${action ? `<button class="toast-action"></button><i class="toast-timer" style="animation-duration:${life}ms"></i>` : ''}`;
  el.querySelector('.toast-text').textContent = message;
  const bar = el.querySelector('.toast-timer');
  let barAnim = null; // 남은 시간을 늘려 다시 센 막대(WAAPI) — 처음엔 CSS 애니메이션
  let barStale = false; // 멈춘 동안 남은 시간을 최소 1초로 늘렸다 — 다시 셀 때 막대를 그 자리부터 다시
  let timer = 0;
  let left = life;
  let started = 0;
  let acted = false;
  const expire = () => { timer = 0; dismiss(el); if (!acted) action?.expire?.(); };
  // 남은 시간은 단조 시계로 잰다 — 시스템 시계를 뒤로 돌리면 벽시계 차이로 남은 시간이 크게 늘어 삭제 확정이 밀렸다(PR #218 리뷰).
  const run = () => { started = performance.now(); timer = setTimeout(expire, left); };
  if (action) {
    const b = el.querySelector('.toast-action');
    b.textContent = action.label;
    b.addEventListener('click', () => { if (acted) return; acted = true; clearTimeout(timer); dismiss(el); action.run(); });
    // 동작 알림 위에 마우스·초점이 있는 동안은 시간을 멈춘다 — 예전엔 '되돌리기'에 초점을 두고 있어도 시간이 다 되면 지우기가
    // 확정됐다(40차 T-D06, WCAG 2.2.1). 벗어나면 남은 시간(최소 1초)부터 다시 센다.
    const hold = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = 0;
      const rem = left - (performance.now() - started);
      left = Math.max(1000, rem);
      if (left > rem + 1) barStale = true;
      barAnim?.pause();
      el.classList.add('held');
    };
    const resume = (force = false) => {
      if (timer || acted || !el.isConnected || el.classList.contains('leaving')) return;
      if (force !== true && (el.matches(':hover') || el.contains(document.activeElement))) return;
      el.classList.remove('held');
      // 늘린 남은 시간에 막대를 맞춘다 — 예전엔 CSS 막대는 원래 남은 시간(예: 200ms)으로 이어 가고 확정은 1초 뒤라, 막대가 빈 뒤에도
      // 0.8초 동안 되돌리기가 됐다(42차 C-0100-01). 막대를 left/life 자리에서 left 동안 0 으로 다시 줄인다(모션 줄이기에선 막대가 숨어 있다).
      if (barStale && bar && !motionReduced()) {
        barStale = false;
        barAnim?.cancel();
        bar.style.animation = 'none';
        barAnim = bar.animate([{ scale: `${Math.min(1, left / life).toFixed(4)} 1` }, { scale: '0 1' }], { duration: left, easing: 'linear', fill: 'both' });
      } else barAnim?.play();
      run();
    };
    // 멈춘 채 다른 앱으로 가면(창 흐림) 다시 센다 — :hover 가 남아 끝없이 미뤄지지 않게. 창을 닫거나 다시 불러오면 남은 확정을
    // 바로 한다 — 예전엔 멈춘 채 끝나면 지운 항목이 다음 실행에 되살아났다(40차 검토).
    const onBlur = () => resume(true);
    const onHide = () => { if (!acted && el.isConnected && !el.classList.contains('leaving')) { clearTimeout(timer); expire(); } };
    window.addEventListener('blur', onBlur);
    window.addEventListener('pagehide', onHide);
    const origExpire = action.expire;
    action.expire = (...args) => { window.removeEventListener('blur', onBlur); window.removeEventListener('pagehide', onHide); return origExpire?.(...args); };
    b.addEventListener('click', () => { window.removeEventListener('blur', onBlur); window.removeEventListener('pagehide', onHide); });
    el.addEventListener('pointerenter', hold);
    el.addEventListener('focusin', hold);
    el.addEventListener('pointerleave', resume);
    el.addEventListener('focusout', (e) => { if (!el.contains(e.relatedTarget)) setTimeout(resume, 0); });
  }
  stack.append(el);
  // 넘치면 오래된 것부터 — 동작 없는 알림만 내보낸다. 동작 알림(되돌리기)을 지우면 그 삭제를 되돌릴 길이 사라졌다(40차 T-D05) —
  // 동작 알림은 저마다 시간이 다 되면 걷히므로 잠깐 넷을 넘겨도 된다.
  while (stack.children.length > 4) {
    const plain = [...stack.children].find((t) => !t.querySelector('.toast-action'));
    if (!plain) break;
    plain.remove();
  }
  run();
}

/**
 * 방송 종료 그림 — 꺼진 화면에 달·Zz. 라이브 시청 화면과 멀티라이브 패인의 상태 오버레이에 넣고,
 * 오버레이에 `ended` 클래스가 있을 때만 보인다. 색은 currentColor — CSS(.stream-ended-art)가 정한다.
 */
export const streamEndedArt = `<div class="stream-ended-art" aria-hidden="true"><svg viewBox="0 0 120 96" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
  <rect x="10" y="10" width="100" height="64" rx="9" fill="currentColor" fill-opacity=".08"/>
  <path d="M46 86h28M60 74v12"/>
  <path d="M66 30a13 13 0 1 0 12 18 10 10 0 0 1-12-18Z" fill="currentColor" fill-opacity=".85" stroke="none"/>
  <path d="M36 32h8l-8 9h8M80 24h5l-5 6h5" stroke-width="2.4" opacity=".7"/>
  <circle cx="99" cy="20" r="3" fill="currentColor" fill-opacity=".35" stroke="none"/>
</svg></div>`;

export const icons = {
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10.5 12 4l8.5 6.5"/><path d="M5.5 9v10a1 1 0 0 0 1 1H10v-5.5h4V20h3.5a1 1 0 0 0 1-1V9"/></svg>',
  following: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20s-7-4.3-7-9.6A4 4 0 0 1 12 8a4 4 0 0 1 7 2.4C19 15.7 12 20 12 20Z"/></svg>',
  popular: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3c.5 3.2 4.5 5.3 4.5 10a4.5 4.5 0 0 1-9 0c0-2.2 1-3.6 2.2-4.8.3 1.6 1 2.6 2 3.1C11.4 9 11.2 5.7 12 3Z"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
  volume: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9h4l5-4v14l-5-4H4V9Zm12.5 3a4.5 4.5 0 0 0-2-3.7v7.4a4.5 4.5 0 0 0 2-3.7Z"/></svg>',
  muted: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9h4l5-4v14l-5-4H4V9Z"/><path d="m16 9 5 6m0-6-5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  fullscreen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  sidebar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M9.5 4.5v15"/></svg>',
  logout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 4.5h3a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5h-3"/><path d="M10 16.5 5.5 12 10 7.5M5.5 12H15"/></svg>',
  login: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4.5H6A1.5 1.5 0 0 0 4.5 6v12A1.5 1.5 0 0 0 6 19.5h3"/><path d="M14 7.5 18.5 12 14 16.5M18.5 12H9"/></svg>',
  user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5a7 7 0 0 1 14 0"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z"/></svg>',
  chevronLeft: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5-7 7 7 7"/></svg>',
  chevronRight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 5 7 7-7 7"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 20.5 21 12 3 3.5V10l12 2-12 2v6.5Z"/></svg>',
  // [65차] 채널 추가 '+' — 멀티라이브(ICON_PLUS)와 같은 모양. 멀티채팅도 글자 '+' 대신 이것을 쓴다.
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
};

/** 채널 프로필 톤 (DSN-04) — 채널 ID 로 정하는 고정 색상(같은 채널은 늘 같은 색). 순수 함수. */
export function channelTone(id) {
  let h = 2166136261;
  for (const ch of String(id || '')) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return `hsl(${h % 360} 78% 58%)`;
}

/** 두 시각의 로컬 달력 날짜 차이(일) — '오늘'·'어제'를 24시간 단위가 아니라 날짜로 가른다(서머타임 날도 반올림으로 맞다). */
export function calendarDaysBetween(t, now) {
  const a = new Date(t);
  const b = new Date(now);
  return Math.round((new Date(b.getFullYear(), b.getMonth(), b.getDate()) - new Date(a.getFullYear(), a.getMonth(), a.getDate())) / 86400000);
}

/** 맨 글자 단축키의 글자(a~z, 소문자) — 자판과 관계없이 물리 키(e.code)로 본다. 한글 입력 상태에서는 e.key 가
 *  'ㅡ'·'ㅣ'·'ㅠ' 로 와서 M·L·B 가 듣지 않았다(사용자 단축키는 이미 e.code 로 본다). 글자 키가 아니면 ''. */
export function plainLetter(e) {
  if (e && typeof e.key === 'string' && /^[a-z]$/i.test(e.key)) return e.key.toLowerCase();
  const m = /^Key([A-Z])$/.exec((e && e.code) || '');
  return m ? m[1].toLowerCase() : '';
}
