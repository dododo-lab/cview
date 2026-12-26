// 멀티라이브 패인 모션 — 채널 추가·제거, 배치 바꾸기의 움직임과 끌어서 자리·메인 바꾸기.
//
// - 패인은 iframe 이라 DOM 에서 옮기지 않는다(옮기면 다시 로드된다). 그래서 FLIP 으로 움직인다:
//   바뀌기 전 자리를 재 두고, 새 배치를 적용한 뒤, 이전 자리에서 새 자리로 transform 만 애니메이션한다.
//   transform·opacity 만 쓰므로 영상이 여러 개 재생 중이어도 합성기(GPU)에서 돈다.
// - 닫힌 패인은 마지막 자리에 잠깐 떠 있다가 줄어들며 사라진다 — 그 뒤에 재생을 멈춘다.
// - 끌기는 포인터 이벤트로 직접 한다(HTML5 끌어 놓기는 iframe 위에서 자주 끊긴다).
//   메인(포커스) 패인 위에 놓으면 맞바꾸고 메인이 된다 — 규칙은 Rust `drop_tile`.

import { cardVideoRect, isFocusSub } from './ml-cards.js';
import { motionReduced } from './motion.js';

const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
const MOVE_MS = 340;
const ENTER_MS = 300;
const ENTER_HOLD_MS = 90; // 새 패인이 나타나기 전 잠깐 — 추가 직후의 선택(메인으로) 응답을 기다린다
const EXIT_MS = 220;
const DRAG_THRESHOLD = 6;
// [46차] 모양 맞춘 이동 — 상자(바탕·그림자·테두리)는 옛 칸 → 새 칸으로 가로·세로를 따로 늘이고, 안의 영상(iframe)·로더·상태 판은
//   반대 배율을 걸어 늘 제 비율(16:9 맞춤 크기)로 커지고 줄게 한다. 두 애니메이션을 같은 시각표(STEPS 개 키프레임, 이징을 미리
//   풀어 linear)로 돌려 곱이 어긋나지 않게 한다.
const STEPS = 16;
const VIDEO_ASPECT = 16 / 9;
const COUNTER = ':scope > iframe, :scope > .ml-buffer, :scope > .ml-pane-state:not([hidden])';

/** cubic-bezier(x1, y1, x2, y2) 이징 — 진행(0~1) → 값. 이분법(24번)이라 x2 = 0 같은 평평한 끝에서도 안정하다. */
function bezier(x1, y1, x2, y2) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const X = (t) => ((ax * t + bx) * t + cx) * t;
  const Y = (t) => ((ay * t + by) * t + cy) * t;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0, hi = 1, t = x;
    for (let i = 0; i < 24; i++) { t = (lo + hi) / 2; if (X(t) < x) lo = t; else hi = t; }
    return Y(t);
  };
}
const easeMove = bezier(0.32, 0.72, 0, 1); // EASE 와 같은 곡선
// [55차 C] 기본 STEPS 표본의 이징 값은 한 번만 푼다 — 패인마다 같은 곡선을 15번씩 이분법으로 다시 풀었다(감사 1422-JS02).
const EASE_STEPS = Array.from({ length: STEPS + 1 }, (_, i) => easeMove(i / STEPS));

/** 칸 안에 영상(기본 16:9)이 맞춰 들어가는 폭 — 영상 크기 비율(옛 칸 → 새 칸)을 이것으로 잰다(contain 과 같다). */
const videoFit = (r, aspect = VIDEO_ASPECT) => Math.min(r.width, r.height * aspect);

/**
 * 모양 맞춘 이동의 키프레임 — 순수 함수(검사·문서용으로 내보낸다).
 * a: 옛 자리, b: 새 자리(화면 좌표), fade: 이어 받을 투명도(없으면 null). 반환 { outer, inner }.
 * outer 는 패인(기준점 왼쪽 위)에 translate + scale(sx, sy), inner 는 영상 등(기준점 가운데)에 scale(u/sx, u/sy).
 * [55차 C] aspect — 영상의 실제 가로세로 비(찍은 영상, 기본 16:9). withInner 가 false 면 inner 는 빈 배열이다.
 */
export function morphKeyframes(a, b, fade = null, steps = STEPS, aspect = VIDEO_ASPECT, withInner = true) {
  const sx0 = a.width / b.width, sy0 = a.height / b.height;
  const tx0 = a.left - b.left, ty0 = a.top - b.top;
  // [56차 C] 출발 영상 폭(a.vw) — 이동 중에 다시 옮기면 판에 보이던 영상 크기에서 잇는다. 옛 자리에 새로 맞춘 폭으로 시작해 첫 프레임에
  //   영상이 커졌다(감사 1353-JS01).
  const u0 = (a.vw > 0 ? a.vw : videoFit(a, aspect)) / videoFit(b, aspect);
  const at = (offset, e) => {
    const k = 1 - e;
    return { offset, e, k, sx: 1 + (sx0 - 1) * k, sy: 1 + (sy0 - 1) * k, u: 1 + (u0 - 1) * k };
  };
  let frames = [];
  for (let i = 0; i <= steps; i++) frames.push(at(i / steps, steps === STEPS ? EASE_STEPS[i] : easeMove(i / steps)));
  // [56차 C] 키프레임 사이는 바깥·안쪽 배율이 따로 선형 보간돼 곱이 두 축에서 어긋난다(16:9 영상이 첫 구간에서 2% 넓어짐, 감사 1343-CORR04).
  //   구간 가운데의 영상 가로세로 비 오차가 MORPH_TOL 을 넘는 구간만 반으로 나눈다(깊이 3, 전체 MORPH_MAX 개까지).
  if (withInner) {
    const err = (p, q) => {
      const sx = (p.sx + q.sx) / 2, sy = (p.sy + q.sy) / 2;
      const ix = (p.u / p.sx + q.u / q.sx) / 2, iy = (p.u / p.sy + q.u / q.sy) / 2;
      return Math.abs((sx * ix) / (sy * iy) - 1);
    };
    const out = [frames[0]];
    let room = MORPH_MAX - frames.length;
    const refine = (p, q, depth) => {
      if (depth >= 3 || room <= 0 || err(p, q) <= MORPH_TOL) return;
      room--;
      const mo = (p.offset + q.offset) / 2;
      const m = at(mo, easeMove(mo));
      refine(p, m, depth + 1);
      out.push(m);
      refine(m, q, depth + 1);
    };
    for (let i = 1; i < frames.length; i++) { refine(out[out.length - 1], frames[i], 0); out.push(frames[i]); }
    frames = out;
  }
  const f = (n) => Math.round(n * 10000) / 10000;
  const outer = [], inner = [];
  for (const { offset, e, k, sx, sy, u } of frames) {
    const o = { offset, transform: `translate(${f(tx0 * k)}px, ${f(ty0 * k)}px) scale(${f(sx)}, ${f(sy)})` };
    if (fade != null) o.opacity = f(fade + (1 - fade) * e);
    outer.push(o);
    if (withInner) inner.push({ offset, transform: `scale(${f(u / sx)}, ${f(u / sy)})` });
  }
  return { outer, inner };
}
const MORPH_TOL = 0.004; // 영상 가로세로 비 오차 0.4%
const MORPH_MAX = 40;

/** [56차 C] 화면 좌표 사각형 → 무대 안 좌표(상위 배율 k 를 푼다). 앱 등장(.app scale .985)처럼 조상이 배율을 받는 동안 잰 자리를
 *  그대로 left·width 로 쓰면 배율을 한 번 더 받아 판이 어긋났다(감사 2142-CORR02). vw(보이던 영상 폭)도 같이 푼다. */
function toLocal(r, k) {
  if (!k || Math.abs(k - 1) < 1e-4) return r;
  return { left: r.left / k, top: r.top / k, width: r.width / k, height: r.height / k, vw: r.vw > 0 ? r.vw / k : undefined };
}

/** 패인의 이동 애니메이션(바깥·안쪽)과 이동 중 겹침 순서를 걷는다. */
function stopPaneMotion(p, regrab = null) {
  p.anim?.cancel();
  p.anim = null;
  if (p.inner) { for (const a of p.inner) { try { a.cancel(); } catch { /* 이미 끝남 */ } } p.inner = null; }
  dropGhost(p, regrab);
  p.el.style.transformOrigin = '';
  p.el.style.zIndex = p.exiting ? p.el.style.zIndex : '';
}

/**
 * [48차] 스냅숏 이동(고스트). 4K·60Hz 릴리스 실측(v0.3.21 long_at·marks)에서 이동 중·직후 긴 프레임(59~345ms)이 났다.
 * 같은 때 JS 일(패인 명령·메시지·채팅)은 모두 0~12ms 였다. 원인은 렌더링이다. 영상이 든 iframe 패인 자체를 4K 크기로
 * 늘이고 줄이면서, 플레이어 문서 배치·그리기·영상 레이어 크기 조정과 이동 끝의 다시 그리기가 같은 메인 스레드에서 돌았다.
 * 이제 움직이는 것은 그 순간의 영상 한 장을 찍은 가벼운 캔버스 판(.ml-ghost)이다. 실제 패인은 처음부터 새 자리에 투명하게
 * 놓여 크기 조정·다시 그리기를 가려진 채 끝낸다. 판이 도착하면 실제 패인이 그 위로 GHOST_FADE_MS 동안 나타나고 판을 걷는다.
 */
const GHOST_FADE_MS = 90; // [49차] 140 → 90 — 실측에서 애니메이션이 도는 내내 긴 프레임이 이어졌다(합친 시간을 줄인다)
const GHOST_MAX_W = 960; // [50차] 1280 → 960 // 찍는 캔버스 폭 상한(장치 픽셀) — 판은 340ms 만 보이고, 1080p 읽기·늘이기 비용을 줄인다

function dropGhost(p, regrab = null) {
  const g = p.ghost;
  if (!g) return;
  p.ghost = null;
  for (const a of g.anims) { try { a.cancel(); } catch { /* 이미 끝남 */ } }
  g.el.remove();
  const wasHidden = p.el.style.visibility === 'hidden';
  p.el.style.visibility = '';
  p.el.classList.remove('ml-ghosted');
  // 페이드 없이 걷혔다(취소·줄이기·숨은 창) — 판이 가리던 패인이 지금 다시 보인다. 새 이동이 곧바로 다시 판을 걸 수 있으면(regrab)
  //   부르는 쪽이 그 뒤에 판정한다(되돌리기 사이에 '보임'을 잘못 알리지 않게).
  if (wasHidden) { if (regrab) regrab.add(p); else paneRevealed(p); }
}

/**
 * [56차 C] 판이 걷혀 실제 패인이 다시 보이기 시작했다 — 패인 플레이어의 선명화 잠시 멈춤을 풀고(setMotionHold, 감사 2053-P01),
 *   window 에 'cview:pane-revealed'(detail { slot })를 보낸다(감사 1546-CHAT01 — 숨은 동안 붙은 후원 알림의 등장 시간이 먼저 흘렀다).
 */
function paneRevealed(p) {
  motionHold(p, false);
  globalThis.window?.dispatchEvent(new CustomEvent('cview:pane-revealed', { detail: { slot: Number(p.el.dataset.slot) } }));
}

/** [56차 C] 판이 패인을 가리는 동안 플레이어의 선명화(GPU 후처리) 프레임을 멈춘다 — 플레이어가 그 함수를 가졌을 때만(감사 2053-P01). */
function motionHold(p, on) {
  try {
    const f = p.iframe?.isConnected ? p.iframe : (p.iframe = p.el.querySelector('iframe'));
    const w = f?.contentWindow;
    if (w && typeof w.setMotionHold === 'function') w.setMotionHold(on);
  } catch { /* 떨어진 iframe */ }
}

/**
 * [55차 C] 패인의 이동(고스트 판·페이드 포함)을 곧바로 끝낸다 — 보기에서 뺄 때·즉시 닫을 때·오류가 뜰 때·메인 비율을 바꿀 때 판이
 *   옛 자리·옛 프레임으로 남았다(감사 1536-JS03·1629-CORR01·1557-CORR01·1900-CORR03·1607-JS01). 퇴장 중인 패인은 그대로 둔다.
 */
export function stopMotion(p) {
  if (!p || p.exiting || (!p.ghost && !p.inner)) return;
  stopPaneMotion(p);
}

const GHOST_MAX_PX = GHOST_MAX_W * 540; // [55차 C] 픽셀 상한 — 폭 상한만으로는 세로 영상이 1215×2160 까지 커졌다(감사 1645-P02)

/**
 * 패인 영상의 지금 프레임을 box(새 자리) 크기에 맞춰 찍은 캔버스. 영상이 없거나 읽을 수 없으면 null.
 * [55차 C] radius 는 재기 단계에서 미리 읽은 패인 모서리 — 판을 붙이는 사이에 스타일을 읽지 않게(감사 1802-P03). 캔버스에 aspect(영상 비)를 단다.
 */
/** [56차 C] 찍을 캔버스 크기(장치 픽셀) — 영상 크기·꽉 채우기(fill)·새 자리로 정한다. 다시 쓸 수 있는지(reuse) 재는 데도 쓴다. */
function shotSize(vw, vh, fill, box) {
  const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
  const fit = Math.min(box.width / vw, box.height / vh);
  const dw = fill ? box.width : vw * fit, dh = fill ? box.height : vh * fit; // 칸 안에 보이는 영상 크기(CSS px)
  let w = Math.max(1, Math.round(dw * dpr));
  let h = Math.max(1, Math.round(dh * dpr));
  const k = Math.min(1, GHOST_MAX_W / w, Math.sqrt(GHOST_MAX_PX / (w * h)));
  if (k < 1) { w = Math.max(1, Math.floor(w * k)); h = Math.max(1, Math.floor(h * k)); }
  return { w, h, dw, dh };
}

function captureFrame(p, box, radius = 0, prev = null) {
  // [56차 C] 이동 중에 다시 옮기면(포커스 되돌리기) 같은 영상을 찍은 앞 판의 캔버스를 그대로 쓴다 — 해상도가 모자라지 않을 때만.
  //   예전엔 판을 걷고 같은 크기로 다시 찍어 반전마다 drawImage 가 패인당 한 번씩 더 돌았다(감사 1612-P02).
  if (prev && prev.vw) {
    const need = shotSize(prev.vw, prev.vh, prev.fill, box);
    if (prev.width >= need.w - 1 && prev.height >= need.h - 1) {
      if (prev.fill) prev.aspect = box.width / box.height; // 꽉 채우기는 새 칸의 비율로 늘어난다
      return prev;
    }
  }
  let v = null;
  let win = null;
  try {
    const f = p.iframe?.isConnected ? p.iframe : (p.iframe = p.el.querySelector('iframe'));
    win = f?.contentWindow || null;
    v = f?.contentDocument?.getElementById('video') || null;
  } catch { v = null; }
  if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return null;
  // [56차 C] '화면 꽉 채우기'(플레이어가 <video> 인라인 object-fit:fill)면 판도 칸을 가득 채워 찍는다 — 판은 contain 으로 옮겨져
  //   인계 때 양옆 여백에 영상이 뒤늦게 나타났다(감사 1612-P01).
  const fill = v.style.objectFit === 'fill';
  const { w, h, dw, dh } = shotSize(v.videoWidth, v.videoHeight, fill, box);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.aspect = fill ? box.width / box.height : v.videoWidth / v.videoHeight;
  c.vw = v.videoWidth; c.vh = v.videoHeight; c.fill = fill;
  if (fill) c.style.objectFit = 'fill';
  try {
    const ctx = c.getContext('2d');
    // [50차] 모서리는 캔버스에 직접 둥글게 — 판에서 둥근 가림(overflow hidden)을 걷어 영상 네 귀퉁이가 바탕 밖으로 각지게 보였다.
    // [55차 C] 영상이 칸을 가득 채울 때만 — 위아래·옆에 검은 띠가 있으면 패인 모서리는 띠 쪽이라, 영상 귀퉁이를 깎으면 실제 패인과 달랐다(감사 1802-P02).
    const full = Math.abs(dw - box.width) < 1 && Math.abs(dh - box.height) < 1;
    const zoom = w / Math.max(1, dw);
    const r = Array.isArray(radius) ? radius.map((x) => x * zoom) : radius * zoom; // [왼쪽 위, 오른쪽 위, 오른쪽 아래, 왼쪽 아래]
    if (full && (Array.isArray(r) ? r.some((x) => x > 0) : r > 0) && typeof ctx.roundRect === 'function') { ctx.beginPath(); ctx.roundRect(0, 0, w, h, r); ctx.clip(); }
    // [55차 C] 채널 색 보정(플레이어는 <video> 의 CSS filter)을 찍을 때 한 번 입힌다 — 판이 보정 없이 움직였다(감사 1541-P02).
    let filter = '';
    try { filter = typeof win?._composeColorFilter === 'function' ? win._composeColorFilter() : ''; } catch { filter = ''; }
    if (filter && 'filter' in ctx) ctx.filter = filter;
    ctx.drawImage(v, 0, 0, w, h);
  } catch { return null; }
  return c;
}

/**
 * 고스트 이동 — 판을 b(새 자리)에 놓고 a 에서 b 로 모양 맞춰 옮긴 뒤, 실제 패인을 나타나게 하고 판을 걷는다.
 * [55차 C] 찍을 영상 프레임이 없으면(불러오는 중·오류·방송 종료) 판을 만들지 않고 false — 검은 판이 안내·'다시 연결'을 이동 내내
 *   가렸다. 이때는 아래의 실제 패인 이동으로 안내와 조작을 계속 보이게 한다.
 */
function playGhostMove(p, a, b, origin, grow, radius = 0, prev = null) {
  // [56차 C] 무대 안 좌표로 — 조상 배율(origin.k)을 푼다(감사 2142-CORR02).
  const k = origin.k || 1;
  const box = { left: (b.left - origin.x) / k, top: (b.top - origin.y) / k, width: b.width / k, height: b.height / k };
  const la = toLocal(a, k);
  const lb = toLocal(b, k);
  const shot = captureFrame(p, box, radius, prev);
  if (!shot) return false;
  // [50차] 판은 내용 없는 틀(.ml-ghost, transform 만) 안에 바탕(.ml-ghost-bg)과 캔버스를 형제로 둔다. 둥근 모서리 가림·그림자·
  //   paint containment 를 걷었다. 4K 에서 판마다 화면 밖 그리기(offscreen pass)가 매 프레임 생겼다. 사라질 때는 두 잎 레이어의
  //   투명도만 바꿔, 무리 투명도(group opacity)가 생기지 않게 한다. 캔버스의 영상은 늘 상자 안에 맞춰 들어가 가릴 것이 없다.
  const ghost = document.createElement('div');
  ghost.className = 'ml-ghost';
  // [54차 C] 보이는 판이 클릭을 받는다 — 판은 눌러지지 않아 그 아래(숨은 패인 대신 가만히 있는 다른 패인)가 선택됐다. 판을 누르면
  //   판이 나타내는 패인을 고른다(multilive.js onClick).
  ghost.dataset.slot = p.el.dataset.slot;
  ghost.dataset.ml = 'select';
  const st = ghost.style;
  st.left = `${box.left}px`; st.top = `${box.top}px`;
  st.width = `${box.width}px`; st.height = `${box.height}px`;
  st.zIndex = grow ? '3' : '2';
  // [53차] 바탕은 모서리 없는 단색 두 장(가로 띠·세로 띠, 십자) — 둥근 바탕 한 장은 판 레이어에 그려져 전환마다 새 패인 크기의
  //   IOSurface(4K 메인 약 9MB)를 만들고 칠했다(v0.3.27 앱 표본: 전환 중 CAIOSurfaceCreate·CA 커밋 대기). 단색·모서리 없는 잎
  //   레이어는 WebKit 이 칠하지 않고 색만 넘겨, 판은 그릴 내용이 없다. 모서리 네 칸(반지름 크기)은 캔버스의 둥근 모서리가 덮는다.
  const bg = document.createElement('div');
  bg.className = 'ml-ghost-bg';
  const bg2 = document.createElement('div');
  bg2.className = 'ml-ghost-bg ml-ghost-bg-v';
  ghost.append(bg, bg2, shot);
  p.el.parentElement.append(ghost);
  // [51차] 이동하는 동안 실제 패인은 합성에서 아예 뺀다(visibility:hidden). v0.3.25 실측(4K·60Hz)에서 포커스 이동 0~600ms 의
  //   프레임이 하나도 빠짐없이 60~190ms 였고(약 10fps), 같은 때 메인 스레드는 놀았다(busy_at 거의 없음). 예전엔 투명도 0 으로만
  //   숨겨, 재생 중인 영상 레이어·패인 머리줄이 투명한 채 매 프레임 합성에 들어갔다(새 메인 크기, 4K 에서 화면 거의 절반).
  //   숨기면 합성기가 그 무리를 통째로 건너뛴다. 영상 재생·디코딩은 그대로라 도착 때 곧바로 이어 보인다.
  p.el.style.visibility = 'hidden';
  // [55차 C] 막대 단추는 visibility:visible 을 따로 쥐어(multilive.css) 숨긴 패인 안에서도 새 자리에 먼저 보였다(감사 2033-STATES02).
  p.el.classList.add('ml-ghosted');
  motionHold(p, true);
  // [55차 C] 크기가 그대로인 이동이면 안쪽 반대 배율은 늘 1 — 효과를 걸지 않는다(감사 1353-JS03). 영상 비는 찍은 영상 것(1557-CORR02).
  // [56차 C] 출발 영상 폭(vw)이 새 자리 맞춤 폭과 다르면(이동 중 다시 옮김) 크기가 같아도 안쪽 배율을 건다.
  const aspect = shot.aspect || VIDEO_ASPECT;
  const sameSize = Math.abs(la.width - lb.width) < 1 && Math.abs(la.height - lb.height) < 1
    && !(la.vw > 0 && Math.abs(la.vw - videoFit(lb, aspect)) >= 1);
  const { outer, inner } = morphKeyframes(la, lb, null, STEPS, aspect, !sameSize);
  const timing = { duration: MOVE_MS, easing: 'linear' };
  const g = { el: ghost, anims: [], shot, sid: p.sessionId, fading: false };
  p.ghost = g;
  const move = ghost.animate(outer, timing);
  g.anims.push(move);
  if (inner.length) g.anims.push(track(shot.animate(inner, timing)));
  p.anim = move;
  // [55차 C] 이동 끝(페이드 걸기)을 track 의 끝 처리보다 먼저 단다(아래 track(move)) — 끝 처리가 먼저 돌면 페이드를 걸기 전에
  //   도는 모션이 0 이 되어 전환 끝(layoutSettled)이 판이 사라지기 전에 풀렸다(감사 1536-JS02).
  move.finished.then(() => {
    if (p.ghost !== g) return;
    p.anim = null;
    // [55차 C] 숨은 창이면 페이드 없이 걷는다 — 숨긴 창에서 새 페이드를 걸고 판을 남겼다(감사 1552-STATES02).
    if (!motionEnabled() || globalThis.document?.hidden) { dropGhost(p); return; }
    // [50차] 실제 패인은 판 아래에 곧바로 보이게 하고, 판(바탕·캔버스)이 사라진다. 예전엔 영상이 든 패인 전체에 투명도
    //   애니메이션을 걸어(무리 투명도) 4K 패인 하나를 통째로 화면 밖에서 다시 그렸다. 찍은 뒤 흐른 영상만큼의 차이는 엇갈림으로 덮는다.
    p.el.style.visibility = '';
    p.el.classList.remove('ml-ghosted');
    g.fading = true;
    paneRevealed(p);
    const fadeOpts = { duration: GHOST_FADE_MS, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' };
    // [54차 C] 찍은 영상이 있으면 그것만 사라지게 한다 — 검은 바탕과 함께 흐리면 그 아래 실제 영상에 검정이 한 번 더 곱해져
    //   같은 장면도 인계 중에 한 번 어두워졌다(중간 약 25%). 바탕은 실제 패인 바탕(#000)과 같아 바로 걷는다.
    bg.remove(); bg2.remove();
    const fade = track(shot.animate([{ opacity: 1 }, { opacity: 0 }], fadeOpts));
    g.anims.push(fade);
    p.anim = fade;
    const done = () => { if (p.ghost !== g) return; p.anim = null; dropGhost(p); };
    fade.finished.then(done, () => {});
  }, () => {});
  track(move);
  return true;
}

/** 시스템 모션 줄이기·설정 "절약" 둘 다 — Web Animations 는 CSS 의 시간 0 규칙을 받지 않는다. */
export function motionEnabled() {
  return !motionReduced();
}

/**
 * [41차 M-12] 도는 패인 애니메이션(이동·나타나기·사라지기) — 모션 줄이기가 도중에 켜지면 곧바로 끝 상태로 보낸다.
 * 예전엔 시작할 때만 줄이기를 봐서 340ms 이동이 끝까지 움직였다(CSS 전역 0.01ms 규칙은 Element.animate() 에 안 걸린다).
 * finish() 는 끝난 것과 같아 퇴장 패인의 done()(멈춤·숨김)도 그대로 돈다. 알림은 prefs-effects.js 가 보낸다.
 */
const running = new Set();
function track(anim) {
  running.add(anim);
  const drop = () => {
    running.delete(anim);
    if (!running.size) endSettle(); // 마지막 패인 모션이 끝났다(끝남·취소·모션 줄이기의 finish 모두)
  };
  anim.finished.then(drop, drop);
  return anim;
}

/**
 * [42차] 패인 전환이 끝났다는 한 지점 — 단독 보기 채널 전환 직후 1~3초에 긴 프레임 묶음이 몰렸다(릴리스 실측: 묶음의 71%,
 *   watch 0~1초 뒤 88%). 패인 이동·나타나기(최대 기다림 90 + 300ms)와 같은 프레임에 정보 칸 렌더·채팅 기록 그리기·새 플레이어
 *   시작이 겹쳤다. 화면 일(정보 칸·채팅 기록)은 이 신호 뒤로 미뤄 모션 프레임과 나눈다.
 * - `layoutSettled()` — 도는 패인 모션이 없으면 곧바로, 있으면 모두 끝날 때(최대 SETTLE_MAX_MS) 풀리는 Promise.
 * - `window` 의 'cview:layout-settled'(detail { reason }) — 배치가 바뀐 뒤 모션이 끝날 때마다 한 번. 모션 없이 바뀐 배치
 *   (모션 줄이기·숨은 창·첫 그림)도 바로 한 번 보낸다(settleLayoutNow). reason: 'watch'(단독 보기 채널 전환)·'layout'·'exit'.
 * 끝 알림(finished)이 숨은 창에서 늦거나 오지 않아도 영영 기다리지 않게 상한을 둔다.
 */
const SETTLE_MAX_MS = ENTER_HOLD_MS + ENTER_MS + 210; // 600 — 가장 긴 패인 모션(기다림 + 나타나기)보다 조금 길게
let settle = null; // { reason, timer, waiters }
let draining = null; // [55차 C] 전환 끝에 한 프레임씩 푸는 중인 줄(runStaggered) — { list, reason }
function beginSettle(reason) {
  if (!settle) settle = { reason, timer: 0, waiters: [] };
  else if (reason === 'watch') settle.reason = 'watch'; // 겹친 전환 가운데 채널 전환이 있으면 그것으로 알린다
  clearTimeout(settle.timer);
  settle.timer = setTimeout(endSettle, SETTLE_MAX_MS);
}
function endSettle() {
  if (!settle) return;
  const { reason, timer, waiters } = settle;
  settle = null;
  clearTimeout(timer);
  // [56차 C] 전환 끝 정리(멀티라이브 .ml-moving 떼기·화질 명령 풀기)는 한 프레임씩 푸는 줄 밖에서 곧바로 — 겹친 전환마다 걸던
  //   무효 기다림이 줄에서 프레임을 하나씩 차지해, 여섯 번 겹치면 정리가 다섯 프레임 늦었다(감사 1258-P03).
  for (const fn of settleHooks) { try { fn(); } catch (e) { console.error(e); } }
  const trace = motionTrace();
  if (trace && trace.settle_ms == null) trace.settle_ms = performance.now() - trace.start;
  runStaggered(waiters, reason, trace);
}

/** 줄을 다 푼 뒤 'cview:layout-settled' 를 한 번 보낸다. */
function announceSettled(reason) {
  // [54차 C] 미룬 일을 푸는 사이 새 전환이 시작됐으면 앞 전환의 알림은 보내지 않는다 — 새 채널 채팅의 지난 기록 미루기(chat.js
  //   holdRecent)가 앞 전환의 알림으로 새 전환 도중에 풀렸다. 새 전환의 끝이 한 번 보낸다(채널 전환이었으면 그 까닭을 넘긴다).
  if (settle) { if (reason === 'watch') settle.reason = 'watch'; return; }
  globalThis.window?.dispatchEvent(new CustomEvent('cview:layout-settled', { detail: { reason } }));
}

/**
 * [45차] 전환 끝에 미룬 일을 한 프레임에 하나씩 푼다. 릴리스 실측(v0.3.16~0.3.18, 4K·60Hz)에서 포커스 메인 바꾸기 3초 창
 * 22건 모두 0~1초에 50ms 넘는 프레임이 2~5개, 최장 195~678ms 였다. 예전엔 모션이 끝나는 순간 기다리던 일이 같은 작업에서 한꺼번에
 * 돌았다. 정보 칸 렌더(영웅 카드·탭 목록), 패인 머리줄(팔로워·카테고리), 채팅 겹침 재기(레이아웃 읽기), 사이드바 최근 목록,
 * 채팅 지난 기록 붙이기가 그 일이다. 60Hz 한 프레임(16.7ms)에 여럿이 겹쳐 한 번에 수백 ms 가 됐다.
 * 첫 일은 곧바로, 다음 일은 프레임이 한 번 그려진 뒤(rAF → 다음 작업)에 푼다. 'cview:layout-settled' 알림은 마지막에 보낸다.
 * 숨은 창은 rAF 가 서므로 시간 상한(STAGGER_HIDDEN_MS)으로 넘긴다. 기다리던 쪽은 저마다 세대(gen·seq)로 낡은 일을 거른다.
 */
const STAGGER_HIDDEN_MS = 50;
const settleHooks = [];
/** [56차 C] 전환이 끝날 때마다(줄 선 일보다 먼저, 같은 작업에서) 부를 정리 — 한 번 달면 계속 불린다. */
export function onLayoutSettle(fn) { settleHooks.push(fn); }
function runStaggered(list, reason, trace) {
  // [57차] 앞 전환의 줄을 아직 푸는 중에 다음 전환이 끝나면 그 줄 끝에 잇는다 — 예전엔 줄을 하나 더 따로 풀어, 늦게 줄 선 일이
  //   앞 줄의 남은 일을 앞질러 같은 프레임에 돌았다(감사 MOTION-JS01). 알림은 합친 줄을 다 푼 뒤 한 번(채널 전환이 끼면 그 까닭).
  if (draining) {
    draining.list.push(...list);
    if (reason === 'watch') draining.reason = 'watch';
    return;
  }
  let i = 0;
  // [55차 C] 푸는 동안 들어온 layoutSettled() 는 곧바로 풀리지 않고 이 목록 끝에 선다 — 늦게 온 상세 응답이 먼저 줄 선 일을 앞질러
  //   같은 프레임에 그렸다(감사 1254-JS01·1629-CORR03). 그사이 새 전환이 시작되면 그쪽(settle)에 섰다가 그 끝에 이 줄 뒤로 온다.
  const d = draining = { list, reason };
  const step = () => {
    if (i >= list.length) { draining = null; announceSettled(d.reason); return; }
    const t0 = performance.now();
    list[i++]();
    // 풀린 쪽의 이어지는 일(await 뒤)은 이 작업 끝의 마이크로태스크에서 돈다. [57차] 그 바로 뒤에 선 마이크로태스크에서 끝을 잰다 —
    //   예전엔 setTimeout(0) 콜백에서 재 타이머 기다림(다른 작업이 먼저 돈 시간)까지 일의 시간에 들었다(감사 MOTION-JS02).
    //   타이머 기다림은 따로(jobs_wait) 적는다. 푸는 순서·프레임 간격은 그대로다.
    let t1 = 0;
    if (trace) queueMicrotask(() => { t1 = performance.now(); });
    setTimeout(() => {
      if (trace && trace.jobs.length < 8) {
        const end = t1 || performance.now();
        trace.jobs.push(Math.round(end - t0));
        trace.jobs_wait.push(Math.round(performance.now() - end));
      }
      afterPaint(step);
    }, 0);
  };
  step();
}
export function afterPaint(fn) {
  let done = false;
  let raf = 0;
  // [55차 C] 시간 상한이 먼저 넘기면 걸어 둔 rAF 를 걷는다 — 숨은 창에서 이미 끝낸 일의 rAF·타이머가 복귀 첫 프레임에 몰렸다(감사 1240-STATES02).
  const go = () => { if (!done) { done = true; cancelAnimationFrame(raf); fn(); } };
  const guard = setTimeout(go, STAGGER_HIDDEN_MS);
  raf = requestAnimationFrame(() => { clearTimeout(guard); if (!done) setTimeout(go, 0); });
}

/**
 * [45차] 디버그 로그용 전환 기록(globalThis.__cviewPerf.motion) — 수집기(perf-collector.js)가 켜져 있을 때만 쓴다.
 * render_ms 는 모션을 건 render 한 번의 동기 시간, commit_ms 는 그 뒤 첫 프레임까지, settle_ms 는 render 시작부터 전환 끝까지,
 * jobs 는 전환 끝에 미룬 일 하나하나의 시간(ms)이다. [57차] jobs_wait 는 그 일 뒤 다음 단계(setTimeout 0)까지 기다린 시간이다.
 */
function motionTrace() {
  const perf = globalThis.__cviewPerf;
  return perf && perf.motion && !perf.motion.closed ? perf.motion : null;
}
export function noteMotionRender(t0) {
  const perf = globalThis.__cviewPerf;
  if (!perf) return;
  const end = performance.now();
  const m = { start: t0, render_ms: end - t0, commit_ms: null, settle_ms: null, jobs: [], jobs_wait: [] };
  perf.motion = m;
  requestAnimationFrame(() => { m.commit_ms = performance.now() - end; });
}

/** 패인 전환 모션이 끝나면 풀린다(돌고 있는 것이 없으면 곧바로). 새 전환이 겹치면 그것까지 기다린다(상한 SETTLE_MAX_MS). */
export function layoutSettled() {
  const q = settle ? settle.waiters : draining?.list;
  if (!q) return Promise.resolve();
  return new Promise((resolve) => q.push(resolve));
}

/** 모션 없이 배치가 바뀌었을 때(모션 줄이기·숨은 창) — 기다리는 것이 없으면 바로 'cview:layout-settled' 를 보낸다. */
export function settleLayoutNow(reason = 'layout') {
  beginSettle(reason);
  if (!running.size) endSettle();
}
globalThis.window?.addEventListener('cview:motion-changed', (e) => {
  if (!e.detail || !e.detail.reduced) return;
  for (const anim of [...running]) {
    try { anim.finish(); } catch { /* 지연(fill backwards) 중 무한이 아니면 끝낼 수 있다 — 실패하면 걷는다 */ try { anim.cancel(); } catch { /* 이미 끝남 */ } }
  }
});

/**
 * 보이는 패인의 화면 위 자리(애니메이션 중이면 지금 보이는 자리).
 * (감사 0207-P02) 끄는 중인 패인(.ml-lifted)은 뺀다 — 포인터를 따라 옮겨진 자리가 FLIP 출발점이 되면 놓기 전 다른 배치 변경에
 *   그 패인이 끌기 transform 과 겹쳐 움직였다. 방금 놓아 푸는 패인(release)만 그 자리에서 미끄러지게 넣는다.
 */
/** 이 무대가 채널 카드를 쓰는가(한 채널 크게·단독 보기는 아니다), 막대를 영상 위에 띄우는 시네마인가. */
function cardStage(p) {
  const stage = p?.el.parentElement;
  return { cards: Boolean(stage?.classList.contains('ml-cards')), overlay: stage?.closest('.page-multilive')?.dataset.studio === 'cinema', video: Boolean(stage?.classList.contains('ml-video')) };
}

export function snapshotPanes(panes, release = null) {
  const rects = new Map();
  Object.assign(rects, cardStage(panes.values().next().value), { subs: new Set() });
  for (const [slot, p] of panes) {
    if (p.el.hidden || p.exiting) continue;
    if (p !== release && p.el.classList.contains('ml-lifted')) continue;
    // [48차] 고스트로 옮기는 중이면 보이는 것은 판이다 — 판의 지금 자리에서 이어 간다.
    const ghost = p.ghost && p.ghost.el.isConnected ? p.ghost : null;
    let r = (ghost ? ghost.el : p.el).getBoundingClientRect();
    // [56차 C] 판에 보이는 영상 폭도 함께 — 다음 이동·퇴장이 그 크기에서 잇는다(감사 1353-JS01·JS02). 캔버스는 판 안에서 가로·세로
    //   같은 배율로 보이므로 지금 사각형에 영상 비로 맞춘 폭이 곧 보이는 영상 폭이다.
    if (ghost && r.width && r.height) {
      const cr = ghost.shot.getBoundingClientRect();
      const aspect = ghost.shot.aspect || VIDEO_ASPECT;
      r = { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom, vw: videoFit(cr, aspect), aspect };
    }
    if (isFocusSub(p.el)) rects.subs.add(slot); // 메인이 바뀌기 전의 모양으로 출발 자리를 셈한다
    if (r.width && r.height) rects.set(slot, r); // 한 채널 크게에서 가려진 패인(display:none)은 '새로 나타남'으로
  }
  return rects;
}

/**
 * 새 배치가 적용된 뒤 — 이전 자리에서 새 자리로 미끄러지고, 새로 생긴 패인은 커지며 나타난다.
 * - 이동은 균등 scale(가로·세로 같은 배율, 이전 칸 안에 들게) + 가운데 맞춤 — scale(sx, sy) 는 340ms 동안
 *   영상·글자·모서리를 찌그러뜨렸다.
 * - 새 패인은 ENTER_HOLD_MS 동안 보이지 않다가 나타난다. 그 사이 배치가 또 바뀌면(채널 추가 직후 선택 → 메인으로)
 *   옮겨 가지 않고 최종 자리에서 나타난다 — 서브 칸에 나타났다가 메인으로 다시 날아가는 두 번 움직임이 없다.
 */
export function playLayoutMotion(panes, before, reason = 'layout', origin = null) {
  if (!motionEnabled()) { settleLayoutNow(reason); return; }
  beginSettle(reason);
  const now = performance.now();
  // [42차 C-0125-05] 모션 줄이기 알림이 나타나기를 끝냈으면(finish) 기다림 표시도 버린다 — 남아 있으면 기한 안에 '균형'으로 돌아와
  //   배치가 바뀔 때 이미 보이는 패인이 holding 으로 잡혀 투명도 0 부터 다시 나타났다.
  for (const p of panes.values()) {
    if (p.enterHoldUntil && (!p.anim || p.anim.playState === 'finished')) p.enterHoldUntil = 0;
  }
  // 이전 이동이 아직 돌고 있으면 먼저 걷는다 — 걸린 채 새 자리를 재면 옛 변환이 섞여(새 칸에 옛 이동량) 계산이 틀어지고,
  // 새 애니메이션 첫 프레임에 패인이 옛 목적지로 튀었다가 미끄러졌다(배치를 연달아 바꿀 때). 이전 자리(before)는 이미
  // 보이는 그대로 재 두었으므로 그 자리에서 이어 움직인다. 나타나기를 기다리는 패인은 아래에서 다시 건다.
  const fadeFrom = new Map(); // 커지며 나타나던 중에 걷은 패인 → 그때의 투명도(이동에 이어 붙인다)
  // 기다리는 중(아직 안 보임)인 패인은 두고 아래 규칙(최종 자리에서 나타나기)을 따른다.
  const live = [...panes.values()].filter((p) => !(p.el.hidden || p.exiting || (!p.anim && !p.ghost) || (p.enterHoldUntil && now < p.enterHoldUntil)));
  // [42차 C-0110-04] 커지며 나타나는 중이면 지금 투명도를 적어 두고 걷는다 — 예전엔 나타나기(scale)를 남긴 채 새 자리를 재
  //   (줄어든 상자가 목적지가 됐다) 같은 transform 에 이동을 하나 더 걸었다. 걷은 뒤 재고, 이동에 남은 페이드를 잇는다.
  // (감사 0750-P04) 투명도는 진행률이 아니라 지금 보이는 값(getComputedStyle)으로, 걷기 전에 모두 먼저 읽는다 — 페이드를 이어
  //   받던 이동이 다시 걷히거나(나타나기 기한이 지난 뒤) 하면 진행률을 못 읽어 투명도가 1 로 튀었다.
  for (const p of live) {
    if (p.ghost) continue; // 고스트 이동 중인 패인은 투명하게 숨겨 둔 것 — 판을 걷고 새로 찍는다(stopPaneMotion)
    // [55차 C] 이미 끝난 나타나기는 이어 받을 투명도가 없다 — 전환마다 패인마다 계산 스타일을 읽었다(감사 1155-JS02·1944-JS02).
    if (!p.anim || p.anim.playState === 'finished') continue;
    const op = parseFloat(getComputedStyle(p.el).opacity);
    if (op < 0.99) fadeFrom.set(p, Math.max(0, op));
  }
  // [56차 C] 판이 아직 움직이는 중(페이드 전)인 같은 방송이면 그 캔버스를 새 판에 다시 쓴다(captureFrame, 감사 1612-P02).
  const reuse = new Map();
  const regrab = new Set(); // 판을 걷은 패인 — 끝에서 새 판이 없으면 그때 '다시 보임'
  for (const p of live) {
    if (p.ghost && !p.ghost.fading && p.ghost.sid === p.sessionId) reuse.set(p, p.ghost.shot);
    if (p.enterHoldUntil && now < p.enterHoldUntil + ENTER_MS) p.enterHoldUntil = 0;
    stopPaneMotion(p, regrab);
  }
  // [41차] 새 자리를 모두 먼저 잰 뒤 애니메이션을 건다 — 예전엔 패인마다 재기→걸기(기준점 인라인 style·animate)를 번갈아,
  //   두 번째 패인부터 getBoundingClientRect 가 문서 전체(멀티라이브 DOM 7~8천) 스타일 계산을 다시 강제했다(배치 전환 긴 프레임).
  // [43차] 옮겨 갈 패인(앞 자리가 있고 나타나기를 기다리지 않는 패인)만 잰다. 새로 나타나는 패인은 가운데에서 커지기만 해
  //   자리가 필요 없고, 한 채널 크게·단독 보기에서 감춘 패인(display:none)은 잴 것이 없다. 단독 보기 채널 전환(watch)은
  //   옮길 패인이 하나도 없어(앞 무대 패인은 숨고 새 무대 패인은 나타난다) 재기 자체가 사라진다 — 예전엔 패인 표시를 막 바꾼
  //   그 작업 안에서 getBoundingClientRect 가 문서 전체 스타일·배치(새로 보인 플레이어 iframe 포함)를 한 번 더 강제했다
  //   (릴리스 실측: watch 뒤 0~1초 프레임 창 6개 중 5개에 긴 프레임, 최장 216ms).
  const singleStage = (p) => Boolean(p.el.parentElement?.classList.contains('ml-single') && !p.el.classList.contains('ml-single-target'));
  const after = [];
  for (const [slot, p] of panes) {
    // (감사 0207-P02) 끄는 중인 패인은 끌기 transform 이 쥐고 있다 — 놓아 풀 때(releaseDragged) 다음 배치에서 움직인다.
    if (p.el.hidden || p.exiting || singleStage(p) || p.el.classList.contains('ml-lifted')) continue;
    const holding = p.enterHoldUntil && now < p.enterHoldUntil;
    if (!before.get(slot) || holding) { after.push([slot, p, null]); continue; }
    const b = p.el.getBoundingClientRect();
    if (b.width && b.height) after.push([slot, p, b]);
  }
  // [55차 C] 판에 쓸 무대 원점·패인 모서리도 쓰기(나타나기·판 붙이기) 전에 읽는다 — 첫 판을 붙인 뒤 다음 패인의 모서리·무대 원점을
  //   읽어 스타일·배치를 다시 강제했다(감사 1802-P03·1536-JS05). 부르는 쪽이 퇴장에 쓴 원점을 넘기면 그것을 쓴다.
  let ghostOrigin = origin;
  const { cards, overlay, video } = cardStage(panes.values().next().value);
  let radius = 0;
  const mover = after.find(([, , b]) => b)?.[1];
  if (mover && mover.el.parentElement) {
    ghostOrigin ??= stageOrigin(mover.el.parentElement);
    radius = parseFloat(getComputedStyle(mover.el).borderTopLeftRadius) || 0;
  }
  // [56차 C] 이 이동을 잰 무대 크기 — 도중에 무대 크기가 바뀌면 옛 치수의 이동을 끝낸다(motionStageChanged, 감사 1339-STATES02).
  moveStage = ghostOrigin && ghostOrigin.w ? { w: ghostOrigin.w, h: ghostOrigin.h } : null;
  const scale = ghostOrigin?.k || 1;
  // [43차] 단독 보기 채널 전환은 기다리지 않고 바로 나타난다 — 기다림(ENTER_HOLD_MS)은 '추가 직후 선택 응답'을 위한 것인데,
  //   채널 전환에서는 앞 무대 패인이 곧바로 숨어 그동안 무대가 비어(90ms) 보였고 전환 끝(layoutSettled)도 그만큼 늦었다.
  for (const [slot, p, b] of after) {
    const a = before.get(slot);
    const holding = p.enterHoldUntil && now < p.enterHoldUntil;
    if (a && b && !holding && fadeFrom.get(p) == null && ghostOrigin) {
      if (Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1
        && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1) continue;
      // [48차] 보통은 고스트 이동. 나타나던 중에 옮겨지는 패인(투명도를 이어 받아야 한다)만 아래처럼 패인 자체를 옮긴다.
      // 채널 칸이 있는 패인은 영상(위쪽 16:9)만 옮긴다 — 판은 영상 한 장이라 칸까지 늘리면 영상이 가운데로 내려왔다 올라간다.
      const va = before.cards && a.vw == null ? cardVideoRect(a, before.overlay, before.video, before.subs?.has(slot)) : a;
      const vb = cards ? cardVideoRect(b, overlay, video, isFocusSub(p.el)) : b;
      // 아래에 채널 칸이 이어지면 위 두 모서리만 둥글다. 칸 옆에 띠가 남는 영상(slim)은 모서리가 없다.
      const corner = vb === b ? radius : vb.width < b.width - 1 ? 0 : [radius, radius, 0, 0];
      if (playGhostMove(p, va, vb, ghostOrigin, b.width * b.height > a.width * a.height * 1.01, corner, reuse.get(p))) continue;
    }
    if (!a || holding || !b) {
      // 채널 전환은 같은 자리에 다른 영상이 온다. 검은 공백과 전체 영상 확대를 피한다.
      if (reason === 'watch') {
        stopPaneMotion(p);
        p.enterHoldUntil = 0;
        p.anim = track(p.el.animate([{ opacity: .86 }, { opacity: 1 }], {
          duration: 140, easing: 'ease-out',
        }));
        continue;
      }
      if (!holding) p.enterHoldUntil = now + ENTER_HOLD_MS;
      stopPaneMotion(p); // 이동 중이던 패인이면 왼쪽 위 기준점·안쪽 반대 배율이 남아 있다 — 커지는 것은 가운데에서
      p.anim = track(p.el.animate([
        { opacity: 0, transform: 'scale(0.9)' },
        { opacity: 1, transform: 'none' },
      ], { duration: ENTER_MS, delay: Math.max(0, p.enterHoldUntil - now), easing: EASE, fill: 'backwards' }));
      continue;
    }
    const fade = fadeFrom.get(p);
    if (fade == null && Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1
      && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1) continue;
    // [46차] 모양 맞춘 이동. 예전엔 가로·세로 같은 배율(옛 칸 안에 들게) 하나로 패인 전체를 줄였다 늘였다 했다.
    //   메인 칸과 서브 칸은 가로세로 비율이 달라, 첫 프레임 상자가 옛 칸과 맞지 않아 튀었다(넓이가 좁거나 높이가 낮게 시작).
    //   이제 상자는 옛 칸에서 새 칸으로 정확히 늘어나고, 안의 영상은 반대 배율로 제 비율을 지킨 채 커진다.
    //   커지는 패인은 줄어드는 패인 위로 지나간다(z-index) — 맞바꾸기에서 두 패인이 서로 가로지른다.
    // 기준점은 인라인으로 — 키프레임에 transform-origin 이 끼면 합성할 수 없는 속성이라 애니메이션 전체가
    // 메인 스레드로 내려간다(영상 여러 개가 재생 중이면 340ms 동안 끊긴다). 끝나거나 취소되면 되돌린다.
    const grow = b.width * b.height > a.width * a.height * 1.01;
    const { outer, inner } = morphKeyframes(toLocal(a, scale), toLocal(b, scale), fade == null ? null : fade);
    p.el.style.transformOrigin = '0 0';
    if (grow) p.el.style.zIndex = '2';
    const timing = { duration: MOVE_MS, easing: 'linear' };
    const anim = track(p.el.animate(outer, timing));
    p.anim = anim;
    p.inner = [...p.el.querySelectorAll(COUNTER)].map((el) => track(el.animate(inner, timing)));
    const reset = () => { if (p.anim === anim) { p.anim = null; p.inner = null; p.el.style.transformOrigin = ''; p.el.style.zIndex = ''; } };
    anim.finished.then(reset, () => {});
  }
  for (const p of regrab) if (!p.ghost) paneRevealed(p);
  // 움직일 패인이 하나도 없었으면(1px 미만) 곧바로 끝 — 걷은 옛 이동의 취소 알림이 남아 있으면 그쪽(drop)이 끝낸다.
  if (!running.size) endSettle();
}

/**
 * 닫힌 패인 — 마지막 자리(rect, 화면 좌표)에 띄워 둔 채 줄어들며 사라지게 하고, 끝나면 done() 을 부른다.
 * 그 사이 같은 슬롯이 다시 쓰이면 cancelExit() 이 되돌리고 done() 은 부르지 않는다.
 */
/**
 * 무대의 안쪽 원점(화면 좌표) — playExit 의 절대 위치 기준. [42차 C-0110-03] '모두 닫기'처럼 여러 패인이 한 번에 닫히면 부르는 쪽이
 * 첫 퇴장 쓰기 전에 한 번 재 넘긴다 — 예전엔 패인마다 앞 패인의 퇴장 스타일을 쓴 뒤 무대 사각형·테두리를 다시 읽어 레이아웃을 강제했다.
 */
export function stageOrigin(stage) {
  const s = stage.getBoundingClientRect();
  // [56차 C] k — 조상 배율(화면 폭 / 배치 폭). 앱 등장(app-in scale .985) 중에 재면 1 이 아니다(감사 2142-CORR02).
  //   w·h — 배치 크기(이동 중 무대 크기 바뀜 판정, 감사 1339-STATES02). 사각형을 읽은 바로 뒤라 배치를 더 강제하지 않는다.
  const w = stage.offsetWidth, h = stage.offsetHeight;
  const k = w ? s.width / w : 1;
  return { x: s.left + stage.clientLeft * k, y: s.top + stage.clientTop * k, k, w, h };
}

let moveStage = null; // [56차 C] 마지막 이동을 잰 때의 무대 배치 크기
/** [56차 C] 패인이 움직이는 중에 무대 배치 크기가 바뀌었는가 — 그러면 부르는 쪽이 옛 치수의 이동을 끝낸다(stopMotion). */
export function motionStageChanged(w, h) {
  return Boolean(moveStage) && running.size > 0 && (Math.abs(w - moveStage.w) > 1 || Math.abs(h - moveStage.h) > 1);
}

/**
 * 닫히는 패인이 이어 받을 투명도 — 나타나던 중이면 지금 값, 아니면 1.
 * [56차 C] '모두 닫기'처럼 여럿이 닫히면 부르는 쪽이 첫 퇴장 쓰기 전에 모두 읽어 playExit 에 넘긴다 — 패인마다 읽기·쓰기가 번갈아
 *   앞 패인의 퇴장 스타일 뒤에 다음 패인의 계산 스타일을 읽었다(감사 1245-CORR04).
 */
export function exitOpacity(pane) {
  // (감사 0750-P04) 나타나던 중에 닫히면 지금 투명도에서 사라진다 — 걷고 1 부터 시작해 한 프레임 번쩍였다.
  // [48차] 고스트 이동 중(패인은 투명, 판이 보임)에 닫히면 1 에서 사라진다 — 숨겨 둔 투명도 0 을 읽으면 바로 없어졌다.
  if (!pane.anim || pane.ghost || pane.anim.playState === 'finished') return 1;
  const op = parseFloat(getComputedStyle(pane.el).opacity);
  return op < 0.99 ? Math.max(0, op) : 1;
}

export function playExit(pane, stage, rect, done, origin = null, from = null) {
  if (!motionEnabled() || !rect || !rect.width) { done(); return; }
  const o = origin || stageOrigin(stage);
  if (from == null) from = exitOpacity(pane);
  const token = {};
  beginSettle('exit');
  pane.exiting = token;
  stopPaneMotion(pane);
  const st = pane.el.style;
  const k = o.k || 1; // [56차 C] 조상 배율을 푼 무대 안 좌표(감사 2142-CORR02)
  // 포커스·사용자 배치의 격자 칸 지정을 뗀다 — 칸이 지정된 절대 위치 격자 자식은 무대가 아니라 그 칸을 기준으로 놓여
  // (CSS Grid §9.1) left/top 이 두 번 더해져 메인 열 너비만큼 옆에서 사라졌다. 같은 슬롯을 다시 쓰면 applyFocusGrid 가 다시 건다.
  st.gridRow = ''; st.gridColumn = '';
  st.position = 'absolute';
  st.left = `${(rect.left - o.x) / k}px`;
  st.top = `${(rect.top - o.y) / k}px`;
  st.width = `${rect.width / k}px`;
  st.height = `${rect.height / k}px`;
  st.zIndex = '2';
  st.pointerEvents = 'none';
  // 사라지는 동안 키보드로도 닿지 않게(40차 T-D08) — pointer-events 만으로는 Tab·Shift+Tab 이 닫힌 패인의 단추에 들어갔다.
  pane.el.inert = true;
  pane.anim = track(pane.el.animate([
    { opacity: from, transform: 'none' },
    { opacity: 0, transform: 'scale(0.88)' },
  ], { duration: EXIT_MS, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' }));
  // [56차 C] 판으로 옮기던 중에 닫히면 판에 보이던 영상 크기를 지킨다 — 고정한 상자에 영상이 새로 맞춰져 퇴장 첫 프레임에 커졌다
  //   (감사 1353-JS02). 영상·로더·상태 판에 같은 배율을 퇴장 끝까지 건다(clearExit 의 stopPaneMotion 이 걷는다).
  const fitNow = videoFit(rect, rect.aspect || VIDEO_ASPECT);
  const ks = rect.vw > 0 && fitNow > 0 ? rect.vw / fitNow : 1;
  if (Math.abs(ks - 1) > 0.01) {
    const hold = { transform: `scale(${Math.round(ks * 10000) / 10000})` };
    pane.inner = [...pane.el.querySelectorAll(COUNTER)].map((el) => el.animate([hold, hold], { duration: EXIT_MS, fill: 'forwards' }));
  }
  pane.anim.finished.then(() => {
    if (pane.exiting !== token) return;
    clearExit(pane);
    done();
  }, () => {});
}

/** [56차 C] 퇴장을 곧바로 끝낸다(재생 해제 done 도 한 번) — '한 채널 크게'가 퇴장 패인을 가리면 220ms 를 기다릴 까닭이 없다(감사 1933-CORR03). */
export function finishExit(pane) {
  if (!pane.exiting || !pane.anim) return;
  try { pane.anim.finish(); } catch { /* 이미 끝남 */ }
}

export function cancelExit(pane) {
  if (!pane.exiting) return;
  clearExit(pane);
}

function clearExit(pane) {
  pane.exiting = null;
  stopPaneMotion(pane);
  const st = pane.el.style;
  st.position = ''; st.left = ''; st.top = ''; st.width = ''; st.height = ''; st.zIndex = ''; st.pointerEvents = '';
  pane.el.inert = false;
}

/**
 * 패인 끌기 — 패인 어디서든(또는 손잡이) 눌러 끌면 패인이 포인터를 따라오고, 놓은 패인과 자리를 바꾼다.
 * @param {object} page MultiLivePage — panes, stage, state, watchSlot, single 을 읽는다.
 * @param {(draggedId: string, targetId: string, pane: object) => void} onDrop
 */
export function bindPaneDrag(page, onDrop) {
  const { stage } = page;
  let drag = null;

  const paneOf = (el) => {
    const node = el && el.closest('.ml-pane');
    return node ? page.panes.get(Number(node.dataset.slot)) : null;
  };

  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (drag && drag.started)) return;
    drag = null; // 무대 밖에서 놓아 끝나지 않은 '누르기만 한' 끌기는 버린다
    if (!e.target.closest('.ml-pane-hit, .ml-drag, .studio-caption')) return; // 채널 칸은 포커스 보조 칸에서만 마우스를 받는다(live-studio.css)
    const pane = paneOf(e.target);
    const n = (page.state.sessions || []).filter((s) => s.inMultiView !== false).length;
    // [66차] 패인 전체 화면에서도 막는다 — 전체 화면은 패인 자신(pane.el)에 걸려 .ml-pane-hit 가 살아 있어, 영상을 누른 채 조금만
    //   미끄러져도 전체 화면 영상이 줄며 밀리고 가려진 다른 칸에 놓이면 보이지 않는 곳에서 순서가 바뀌었다.
    if (!pane || !pane.sessionId || pane.exiting || n < 2 || page.watchSlot != null || page.single != null || document.fullscreenElement === pane.el) return;
    // sid — 누른 순간의 방송. 패인 객체는 같은 칸의 새 세션에 다시 쓰이므로 놓을 때 이것과 맞는지 본다(42차 C-0125-01).
    drag = { pane, sid: pane.sessionId, id: e.pointerId, x: e.clientX, y: e.clientY, started: false, target: null, handle: e.target };
  });

  // 누른 채 움직이는 동안 브라우저의 글자 선택·기본 끌어 놓기를 막는다 — WebKit 은 앞 끌기에서 생긴 선택 위를 다시 누르면 기본 끌어 놓기를
  //   시작해(dragstart) 포인터 이벤트를 끊었다. 놓기가 오지 않아 패인이 든 채로 멈추고 다음 끌기도 되지 않았다.
  for (const type of ['selectstart', 'dragstart']) stage.addEventListener(type, (e) => { if (drag) e.preventDefault(); });

  const measure = (d) => {
    d.rects = [];
    d.measuredAt = performance.now();
    for (const p of page.panes.values()) {
      if (p === d.pane || !p.sessionId || p.el.hidden || p.exiting) continue;
      // [54차 C] 고스트로 옮기는 중이면 보이는 것은 판이다 — 실제 패인은 목적지에 숨어 있어, 보이는 방송과 놓을 칸이 달랐다.
      const el = p.ghost && p.ghost.el.isConnected ? p.ghost.el : p.el;
      d.rects.push({ p, sid: p.sessionId, r: el.getBoundingClientRect() });
    }
    d.ringFor = null; // 칸이 움직였을 수 있다 — 고리를 다시 맞춘다
  };
  // 놓을 칸 고리를 칸 자리(d.rects)에 맞춘다 — 같은 칸이면 쓰지 않는다.
  const placeRing = (d, r) => {
    if (d.ringFor === r) return;
    d.ringFor = r;
    d.ring.hidden = !r;
    if (!r) return;
    const { x, y, k } = d.origin;
    const st = d.ring.style;
    st.width = `${r.width / k}px`; st.height = `${r.height / k}px`;
    st.transform = `translate(${(r.left - x) / k}px, ${(r.top - y) / k}px)`;
  };
  // [54차 C] 좌표 → 놓을 패인. 다시 잰 뒤·놓을 때도 같은 좌표로 다시 고른다 — 예전엔 다음 pointermove 에서만 골라, 이동이 끝난 뒤
  //   커서를 움직이지 않고 놓으면 옛 자리의 패인에 놓였다.
  const pick = (d, x, y) => {
    const hit = d.rects.find(({ r }) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
    d.targetSid = hit ? hit.sid : null;
    setTarget(hit ? hit.p : null);
    placeRing(d, hit ? hit.r : null);
  };

  const createDragGhost = (pane, rect, origin, radius) => {
    const k = origin.k || 1;
    const box = { left: (rect.left - origin.x) / k, top: (rect.top - origin.y) / k, width: rect.width / k, height: rect.height / k };
    const shot = captureFrame(pane, box, radius);
    if (!shot) return null;
    const ghost = document.createElement('div');
    ghost.className = 'ml-ghost ml-drag-ghost';
    ghost.dataset.slot = pane.el.dataset.slot;
    const st = ghost.style;
    st.left = `${box.left}px`; st.top = `${box.top}px`;
    st.width = `${box.width}px`; st.height = `${box.height}px`;
    // 잡은 곳을 기준으로 줄인다 — 포인터가 늘 판 안에 있어 판이 커서(grabbing)를 맡는다. 왼쪽 위 기준이면 오른쪽·아래 끝을 잡았을 때 벗어났다.
    st.transformOrigin = `${(drag.x - rect.left) / k}px ${(drag.y - rect.top) / k}px`;
    const bg = document.createElement('div');
    bg.className = 'ml-ghost-bg';
    const bg2 = document.createElement('div');
    bg2.className = 'ml-ghost-bg ml-ghost-bg-v';
    const hint = document.createElement('div');
    hint.className = 'ml-drop-hint';
    hint.setAttribute('aria-hidden', 'true');
    ghost.append(bg, bg2, shot, hint);
    stage.append(ghost);
    pane.el.style.visibility = 'hidden';
    pane.el.classList.add('ml-ghosted');
    motionHold(pane, true);
    pane.ghost = { el: ghost, anims: [], shot, sid: pane.sessionId, fading: false, dragging: true };
    return { el: ghost, hint };
  };

  const start = () => {
    const { pane } = drag;
    // 늘 보이는 무대(stage)가 포인터를 붙잡는다 — 패인을 스냅숏 판 뒤에 숨겨도 WebKit 이 lostpointercapture 를 내지 않게.
    drag.captureEl = stage;
    drag.captureEl.setPointerCapture?.(drag.id);
    stopPaneMotion(pane);
    measure(drag);
    // 읽기 단계를 한 번에 — 스냅숏 판을 붙이기 전에 무대 원점·패인 사각형·모서리를 모두 읽는다.
    const canGhost = motionEnabled();
    const o = drag.origin = stageOrigin(stage);
    let rect = canGhost ? pane.el.getBoundingClientRect() : null;
    const { cards, overlay, video } = cardStage(pane);
    if (rect && cards) rect = cardVideoRect({ left: rect.left, top: rect.top, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom }, overlay, video, isFocusSub(pane.el)); // 채널 칸은 제자리에 남고 영상만 든다
    const radius = canGhost ? (parseFloat(getComputedStyle(pane.el).borderTopLeftRadius) || 0) : 0;
    // (감사 0207-P02) 다른 패인이 아직 FLIP 으로 움직이는 중이면 끝난 뒤 한 번 더 잰다 — 움직이는 중 자리로 놓을 칸을 맞춰
    //   옛 자리에 놓이거나 빈 곳이 걸렸다.
    if (running.size) {
      const d = drag;
      layoutSettled().then(() => { if (drag === d && d.started) { measure(d); if (d.lx != null) pick(d, d.lx, d.ly); } });
    }
    const ghostDrag = canGhost && rect && rect.width && rect.height ? createDragGhost(pane, rect, o, radius) : null;
    drag.ghost = ghostDrag ? ghostDrag.el : null;
    drag.el = ghostDrag ? ghostDrag.el : pane.el;
    drag.hint = ghostDrag ? ghostDrag.hint : pane.el.querySelector('.ml-drop-hint');
    drag.scale = canGhost ? ' scale(0.94)' : '';
    drag.raf = 0;
    drag.started = true;
    stage.classList.add('ml-dragging');
    // 판 뒤에 숨은 패인에도 건다 — 숨은 영상을 다른 패인과 섞이지 않는 제 합성 레이어(z-index·will-change)에 둔다.
    pane.el.classList.add('ml-lifted');
    // 놓을 칸 고리 — 패인에 class 를 걸지 않고 무대 위 고리 하나를 옮긴다(multilive.css .ml-drop-ring).
    const ring = document.createElement('div');
    ring.className = 'ml-drop-ring';
    ring.hidden = true;
    for (const t of ['i', 'i', 'i', 'i', 'b', 'b', 'b', 'b']) ring.append(document.createElement(t));
    stage.append(ring);
    drag.ring = ring;
    drag.ringFor = null;
  };

  const setTarget = (target) => {
    if (drag.target === target) return;
    drag.target = target;
    // 무엇이 될지는 든 판(또는 패인) 가운데에 띄운다 — 놓을 패인은 든 판에 가려지므로.
    if (drag.hint) drag.hint.textContent = target ? dropHint(page, drag.pane, target) : '';
    const hasDrop = Boolean(target);
    (drag.ghost || drag.pane.el).classList.toggle('has-drop', hasDrop);
  };

  const flushDrag = () => {
    if (!drag || !drag.started) return;
    const d = drag;
    d.raf = 0;
    if (running.size && performance.now() - d.measuredAt > 16) measure(d); // [54차 C] 판이 움직이는 동안은 프레임에 한 번 다시 잰다(transform 쓰기 전에 읽는다)
    d.el.style.transform = `translate3d(${d.dx}px, ${d.dy}px, 0)${d.scale}`;
    pick(d, d.lx, d.ly);
  };

  stage.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.started) {
      // [54차 C] 무대 밖에서 놓아 pointerup 을 못 받은 누르기 — 단추가 풀린 채 돌아온 이동으로 끌기를 시작하지 않는다. 예전엔
      //   그대로 끌기가 시작돼 다음 클릭의 pointerup 이 패인 옮기기로 처리됐다.
      if (e.pointerType === 'mouse' && !(e.buttons & 1)) { drag = null; return; }
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      start();
    }
    drag.dx = dx; drag.dy = dy;
    drag.lx = e.clientX; drag.ly = e.clientY;
    // 프레임당 한 번만 transform·히트 테스트 — 고폴링 마우스(500~1000Hz)에서 매 이벤트마다 스타일을 다시 쓰지 않는다.
    if (!drag.raf) drag.raf = requestAnimationFrame(flushDrag);
  });

  const end = (e, cancelled) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    if (d.raf) { cancelAnimationFrame(d.raf); d.raf = 0; }
    drag = null;
    if (!d.started) return;
    // [54차 C] 놓은 좌표로 마지막에 한 번 더 고른다. [55차 C] 그 전에 다시 잰다 — 끄는 사이 창 크기·배치가 모션 없이 바뀌면 처음 잰
    //   자리로 골라 다른 패인에 놓였다(감사 1357-P03). 놓을 때 한 번뿐이다.
    if (!cancelled) { drag = d; measure(d); pick(d, e.clientX, e.clientY); drag = null; }
    // 끌기 뒤에 오는 click 은 선택으로 보지 않는다.
    page.suppressClickUntil = performance.now() + 400;
    const target = d.target;
    d.ring.remove();
    stage.classList.remove('ml-dragging');
    // 놓은 자리에서 새 자리(또는 제자리)로 미끄러지게 — 새 순서가 담긴 render 가 지금 위치를 재고 transform 을 푼다
    // (onDrop 이 응답을 기다리는 동안 옛 순서 상태로는 풀지 않는다 — multilive.js dragAwait).
    page.dragRelease = d.pane;
    // [42차 C-0125-01] 끄는 사이 출발·대상 칸에 다른 방송이 들어왔으면(세션 교체·닫힘) 옮기지 않는다 — 예전엔 놓는 순간의 sessionId 를
    //   다시 읽어, A 를 끌던 칸이 C 로 바뀌면 C 를 옮기는 명령을 보냈다. 끌기 모양은 아래 render 가 dragRelease 로 푼다.
    const same = d.pane.sessionId === d.sid && target && target.sessionId === d.targetSid;
    if (!cancelled && same && target.sessionId && d.pane.sessionId && target !== d.pane) onDrop(d.pane.sessionId, target.sessionId, d.pane);
    else page.render(page.state);
  };
  stage.addEventListener('pointerup', (e) => end(e, false));
  stage.addEventListener('pointercancel', (e) => end(e, true));
  stage.addEventListener('lostpointercapture', (e) => { if (drag && drag.started && e.pointerId === drag.id) end(e, true); });
  // [66차] 끄는 중 Esc 는 끌기 취소 — 예전엔 문서 Esc 로 가 아무 일 없이 놓으면 그대로 옮겨졌다. 창 캡처 단계라 먼저 받는다.
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !drag || !drag.started) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const { id, captureEl, handle } = drag;
    end({ pointerId: id }, true);
    try { (captureEl || handle).releasePointerCapture?.(id); } catch { /* 이미 풀림 */ }
  }, true);
  // [55차 C] 창이 숨으면 끌기를 취소한다 — 놓기·취소·캡처 잃음이 오지 않으면 든 모양·iframe 입력 막기가 복귀 뒤까지 남았다(감사 2103-STATES01).
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden || !drag) return;
    if (!drag.started) { drag = null; return; }
    try { (drag.captureEl || drag.handle).releasePointerCapture?.(drag.id); } catch { /* 이미 풀림 */ }
    if (drag) end({ pointerId: drag.id }, true);
  });
  // 끄는 중 모션 줄이기를 켜면 장식 축소를 바로 걷는다.
  window.addEventListener('cview:motion-changed', (e) => {
    if (!drag || !drag.started) return;
    drag.scale = e.detail?.reduced ? '' : ' scale(0.94)';
    if (!drag.raf && drag.dx != null) drag.raf = requestAnimationFrame(flushDrag);
  });
}

/** 놓을 패인 위에 띄울 말 — 포커스 배치에서 메인이 걸리면 "메인으로", 아니면 "여기로 옮기기"(그 자리에 끼워 넣는다 —
 *  Rust tile_drop 은 두 칸을 맞바꾸지 않고 옮긴다. 예전 '자리 바꾸기'는 실제 동작과 달랐다). */
function dropHint(page, dragged, target) {
  const st = page.state || {};
  if (st.layout === 'focus') {
    const main = st.focusMainId || st.selectedId || (st.sessions || [])[0]?.id;
    if (target.sessionId === main) return '메인으로';
    if (dragged.sessionId === main) return '여기와 메인 바꾸기';
  }
  return '여기로 옮기기';
}

/** 끌고 놓은 패인 — 지금 보이는 자리를 잰 뒤 끌기 transform 을 푼다(이후 FLIP 이 새 자리로 데려간다). */
export function releaseDragged(pane, keepGhost = false) {
  if (!pane) return;
  pane.el.classList.remove('ml-lifted', 'has-drop');
  pane.el.style.transform = '';
  if (!keepGhost && pane.ghost?.dragging) dropGhost(pane);
  else if (pane.ghost?.dragging) pane.ghost.el.classList.remove('ml-drag-ghost', 'has-drop');
}
