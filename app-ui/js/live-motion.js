// 라이브 정보란(ml-watch-info.js)·채널 화면(channel.js)의 손맛 모션 — 숫자 카운트업·롤링, 카드 기울기·빛 번짐,
// 배너 마우스 패럴랙스, 탭 내용 방향 전환, LIVE 맥동 멈춤. 모양(키프레임·지연)은 motion.css "라이브 정보·채널 화면".
//
// 성능 규칙(motion.css 머리말과 같다):
// - transform·opacity 만 움직인다. 크기·위치를 읽는 것은 마우스가 카드·배너에 들어올 때 한 번(pointerenter)뿐이고,
//   움직이는 동안에는 이벤트 좌표와 그때 잰 상자로 계산해 CSS 변수만 바꾼다(requestAnimationFrame 으로 한 프레임 한 번).
// - 숫자 카운트업은 0.7초 남짓 rAF 로 글자만 바꾼다. 창이 가려져 있으면(document.hidden) 바로 끝 값.
// - 무한 반복은 LIVE 맥동 하나 — 창이 가려지거나(:root.mo-hidden) 그 카드가 화면 밖이면(.mo-off) 멈춘다.
// - 움직임 줄이기(설정 "절약"·시스템)면 전부 건너뛴다 — CSS 도 같은 조건에서 애니메이션을 none 으로 둔다.
import { motionReduced } from './motion.js';

const EASE_OUT = (t) => 1 - (1 - t) ** 3;
const SPRING = 'cubic-bezier(.34, 1.4, .64, 1)';
const EMPH = 'cubic-bezier(.2, 0, 0, 1)';

// `52.3만`, `12,400`, `1.2천`, `830` — 앞뒤 글(단위)은 그대로 두고 가운데 숫자만 센다.
const NUM = /^(\D*?)(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(\D*)$/;
function parse(text) {
  const m = NUM.exec(String(text || '').trim());
  if (!m) return null;
  const raw = m[2];
  const value = Number(raw.replace(/,/g, ''));
  // 비교·방향은 단위(천·만)를 곱한 값으로 — 예전엔 999 → 1.0천 이 줄어드는 쪽으로 굴렀고 1.0천 → 1.0만 은 굴림이 빠졌다(감사 0916-js01)
  const mul = /만/.test(m[3]) ? 1e4 : /천/.test(m[3]) ? 1e3 : 1;
  return { pre: m[1], post: m[3], value, abs: value * mul, decimals: (raw.split('.')[1] || '').length, comma: raw.includes(',') };
}
function format(p, v) {
  const s = p.comma ? Math.round(v).toLocaleString('en-US') : v.toFixed(p.decimals);
  return `${p.pre}${s}${p.post}`;
}

/** 숫자 글자만 바꾼다 — textContent 는 글자 노드를 새로 끼워(자식 목록 변경) 조상의 :has() 규칙까지 프레임마다 다시 맞춰 봤다. */
function setDigits(el, text) {
  const n = el.firstChild;
  if (!n || n.nodeType !== 3 || n.nextSibling) el.textContent = text;
  else if (n.data !== text) n.data = text;
}

// 세는 중인 숫자 — el → { raf, final }. 몇 개 안 되고 1초 안에 비워진다.
const counting = new Map();
function stopCount(el, finish) {
  const c = counting.get(el);
  if (!c) return;
  cancelAnimationFrame(c.raf);
  counting.delete(el);
  if (finish && el.isConnected) setDigits(el, c.final);
}
// 창이 가려지면 rAF 가 멈춘다 — 다시 보일 때 남은 숫자가 굴러가지 않게 바로 끝 값으로
document.addEventListener('visibilitychange', () => { for (const el of [...counting.keys()]) stopCount(el, true); });

/** el 의 지금 글(최종 값)까지 0 에서 세어 올라간다. 끝나면 원래 글 그대로. */
export function countUp(el, { duration = 720, delay = 0 } = {}) {
  stopCount(el, true);
  const final = el.textContent;
  const p = parse(final);
  if (!p || !(p.value > 0) || motionReduced() || document.hidden) return;
  setDigits(el, format(p, 0));
  const start = performance.now() + delay;
  const step = (now) => {
    const c = counting.get(el);
    if (!c) return;
    if (!el.isConnected) { counting.delete(el); return; } // 다시 그려 지워졌다
    // 세는 중에 모션을 줄였다(시스템 설정·앱 절약) — 끝 값으로 바로(예전엔 시작 때만 보고 끝까지 숫자를 다시 썼다, 39차 D05)
    if (motionReduced()) { stopCount(el, true); return; }
    const t = Math.min(1, Math.max(0, (now - start) / duration));
    setDigits(el, t >= 1 ? final : format(p, p.value * EASE_OUT(t)));
    if (t < 1) c.raf = requestAnimationFrame(step);
    else counting.delete(el);
  };
  counting.set(el, { raf: requestAnimationFrame(step), final });
}

/** root 안의 [data-mo-count] 를 앞에서부터 조금씩 늦춰 센다. */
export function countUpIn(root, { stagger = 70, delay = 120 } = {}) {
  let i = 0;
  for (const el of root.querySelectorAll('[data-mo-count]')) countUp(el, { delay: delay + stagger * i++ });
}

/** 숫자 글을 바꾼다 — 커지면 아래에서, 줄면 위에서 굴러 들어온다(.mo-num 은 inline-block). */
export function rollTo(el, text) {
  if (!el) return;
  // [56차 D] 세는 중에 같은 목표 값이 다시 오면 세기를 그대로 잇는다 — 예전엔 세기를 끊고 숫자를 투명하게 굴려 넣었다.
  //   다른 값이면 방향은 세던 목표(진짜 앞 값)와 비교한다 — 화면의 중간값과 비교해 줄어든 값이 커지는 쪽으로 굴렀다.
  const target = counting.get(el)?.final;
  if (target === text) return;
  // 세는 중이면 지금 보이는 중간값이 새 값과 같아도 세기를 멈춘다 — 예전엔 먼저 돌아가 옛 목표까지 세고 끝났다(40차 T-D23)
  if (el.textContent === text) { stopCount(el, false); return; }
  const before = parse(target ?? el.textContent);
  const after = parse(text);
  stopCount(el, false);
  // 앞 롤링이 아직 돌면 걷고 새로 — 같은 숫자 칸에 굴러 들어오는 효과가 겹쳐 쌓이지 않게
  rolling.get(el)?.cancel();
  el.textContent = text;
  // [55차 D] 초점을 잃은 창(보이기만 하는)에서도 굴리지 않는다 — 늦은 응답이 비활성 창에서 굴러 들어왔다
  if (motionReduced() || document.hidden || !document.hasFocus() || !before || !after || before.abs === after.abs) return;
  const dir = after.abs > before.abs ? 1 : -1;
  const a = el.animate([
    { transform: `translateY(${dir * 0.55}em)`, opacity: 0 },
    { transform: 'none', opacity: 1 },
  ], { duration: 380, easing: SPRING, id: 'mo-roll' });
  rolling.set(el, a);
  const drop = () => { if (rolling.get(el) === a) rolling.delete(el); };
  a.onfinish = drop;
  a.oncancel = drop;
}
// 굴러 들어오는 중인 숫자 — el → Animation. 모션을 줄이면 바로 끝 모습(새 숫자는 이미 써 있다)으로(42차 C-0105-05).
// 예전엔 시작 때만 보아, 굴러가는 도중 절약을 켜도 380ms 이동·페이드가 끝까지 돌았다.
const rolling = new Map();
window.addEventListener('cview:motion-changed', (e) => {
  if (!e.detail?.reduced) return;
  for (const a of [...rolling.values()]) a.finish();
  rolling.clear();
});

/** 탭 내용 바꾸기 — 오른쪽 탭으로 가면 오른쪽에서, 왼쪽이면 왼쪽에서 들어온다. */
export function tabSwap(el, dir) {
  if (!el || !dir || motionReduced()) return;
  // 앞 전환이 아직 돌면 걷고 새로 — 빠르게 탭을 바꾸면 같은 패널에 진입 애니메이션이 겹쳐 쌓였다(40차 T-D22)
  for (const a of el.getAnimations?.() || []) if (a.id === 'mo-tab-swap') a.cancel();
  el.animate([
    { transform: `translateX(${dir * 14}px)`, opacity: 0 },
    { transform: 'none', opacity: 1 },
  ], { duration: 260, easing: EMPH, id: 'mo-tab-swap' });
}

// ── 카드 기울기·빛 번짐 ──────────────────────────────
// 썸네일(.thumb)만 기운다 — 카드는 호버로 이미 2px 떠오르고(.card:hover transform), 누르면 줄어든다.
const TILT = 6; // 최대 기울기(도)
function bindTilt(root, cardSel) {
  let box = null;
  let thumb = null;
  let frame = 0;
  let last = null;
  let pid = null; // [55차 D] 들어온 마우스 포인터 — 같은 화면의 터치 이동이 마우스 효과를 움직이지 않게
  let wrote = ''; // [55차 D] 마지막으로 쓴 변수 네 개 — 같으면 다시 쓰지 않는다(썸네일 아래 제목 칸에서 세로로 움직일 때)
  // 빛 층 떼기 예약 — 썸네일마다 마지막 하나만. 예전엔 나갔다 0.3초 안에 다시 들어왔다 나가면 첫 예약이 두 번째 페이드
  // (--dur-3 260ms) 도중에 빛 층을 떼 뚝 끊겼다(42차 C-0105-07).
  const glareTimers = new WeakMap();
  // [56차 D] 가리킨 채 썸네일 크기가 바뀌면(창 폭·사이드바 접기) 잰 상자를 버린다 — 예전엔 들어올 때 잰 중심·폭을 계속 써 기울기
  //   방향이 뒤집혔다. 다시 재기는 다음 프레임의 쓰기 전에 한 번(apply). 가리키는 동안만 그 썸네일 하나를 본다.
  let sized = false;
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (sized) box = null; sized = true; }) : null;
  const reset = (immediate = false) => {
    cancelAnimationFrame(frame);
    frame = 0;
    ro?.disconnect();
    wrote = '';
    pid = null;
    if (thumb) {
      thumb.classList.remove('mo-tilting');
      for (const k of ['--mo-rx', '--mo-ry', '--mo-gx', '--mo-gy']) thumb.style.removeProperty(k);
      // 빛 층은 흐려진 뒤(--dur-3 260ms) 뗀다 — 예전엔 한 번 가리킨 카드마다 남아 목록 길이만큼 쌓였다(41차 M-20).
      // 그사이 다시 가리키면(mo-tilting) 그대로 쓴다.
      const t = thumb;
      const g = t.querySelector(':scope > .mo-glare');
      clearTimeout(glareTimers.get(t));
      glareTimers.delete(t);
      // [55차 D] 모션을 줄인 경우는 빛 층이 이미 display:none — 페이드를 기다리지 않고 바로 뗀다
      if (g && immediate) g.remove();
      else if (g) glareTimers.set(t, setTimeout(() => { glareTimers.delete(t); if (!t.classList.contains('mo-tilting')) g.remove(); }, 320));
    }
    thumb = null;
    box = null;
  };
  const apply = () => {
    frame = 0;
    // [56차 D] 숨은 창에서 늦게 돈 예약은 쓰지 않는다(숨을 때 reset 도 한다 — 아래 visibilitychange)
    if (!thumb || !last || document.hidden) return;
    // 호버 미리보기가 도는 동안은 CSS 가 기울기·빛 층을 끈다(.preview-on) — 변수 4개를 프레임마다 써 미리보기 영상 위에서
    // 스타일만 무효화했다(42차 N-01). 미리보기가 끝나면 다음 pointermove 에서 다시 쓴다.
    if (thumb.classList.contains('preview-on')) return;
    if (!box) {
      // 기운 채 잰 사각형은 부풀어 있다 — 중심은 그대로이므로 기울지 않은 크기(offset*)로 상자를 되살린다
      const r = thumb.getBoundingClientRect();
      const w = thumb.offsetWidth;
      const h = thumb.offsetHeight;
      box = { left: r.left + r.width / 2 - w / 2, top: r.top + r.height / 2 - h / 2, width: w, height: h };
    }
    if (!box.width || !box.height) return;
    const x = Math.min(1, Math.max(0, (last.clientX - box.left) / box.width));
    const y = Math.min(1, Math.max(0, (last.clientY - box.top) / box.height));
    const vals = [`${((0.5 - y) * TILT).toFixed(2)}deg`, `${((x - 0.5) * TILT).toFixed(2)}deg`, x.toFixed(3), y.toFixed(3)];
    const key = vals.join();
    if (key === wrote) return;
    wrote = key;
    thumb.style.setProperty('--mo-rx', vals[0]);
    thumb.style.setProperty('--mo-ry', vals[1]);
    // 빛 번짐은 배경을 다시 칠하지 않고 미리 그린 층을 옮긴다(translate, motion.css .mo-glare)
    thumb.style.setProperty('--mo-gx', vals[2]);
    thumb.style.setProperty('--mo-gy', vals[3]);
  };
  let resume = false; // 숨었다 돌아온 뒤 첫 마우스 움직임에서 그 자리 카드로 다시 시작
  const enter = (e) => {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    const card = e.target.closest?.(cardSel);
    const t = card?.querySelector(':scope > .thumb');
    if (!t || t === thumb) return;
    reset();
    if (motionReduced()) return;
    clearTimeout(glareTimers.get(t)); // 다시 들어왔다 — 앞 이탈의 떼기 예약은 버린다(빛 층을 그대로 쓴다)
    glareTimers.delete(t);
    thumb = t;
    pid = e.pointerId ?? null;
    box = t.getBoundingClientRect(); // 들어올 때 한 번 — 움직이는 동안에는 재지 않는다(크기가 바뀔 때만 다시)
    sized = false; // 관찰 시작의 첫 알림은 지금 잰 상자 그대로
    ro?.observe(t);
    if (!t.querySelector(':scope > .mo-glare')) t.insertAdjacentHTML('beforeend', '<i class="mo-glare" aria-hidden="true"></i>');
    t.classList.add('mo-tilting');
    last = e;
    apply();
  };
  root.addEventListener('pointerover', (e) => { resume = false; enter(e); });
  root.addEventListener('pointermove', (e) => {
    if (!thumb && resume && !document.hidden) { resume = false; enter(e); return; }
    if (!thumb || (pid != null && e.pointerId !== pid)) return;
    last = e;
    if (!frame) frame = requestAnimationFrame(apply);
  }, { passive: true });
  root.addEventListener('pointerout', (e) => {
    if (!thumb) return;
    const card = thumb.closest(cardSel);
    if (card && !card.contains(e.relatedTarget)) reset();
  });
  // 가리킨 채 모션을 줄이면 기울기·빛 번짐을 바로 걷는다 — 예전엔 pointerover 에서만 보아 프레임마다 변수 4개 쓰기가 계속됐다
  // (41차 M-13). '유효 모션 바뀜' 알림(prefs-effects.js)으로 받아 pointermove 마다 묻지 않는다.
  window.addEventListener('cview:motion-changed', (e) => { if (e.detail?.reduced && thumb) reset(true); });
  // [56차 D] 창이 숨으면(최소화·트레이) 예약 프레임·기울기·빛 층을 걷는다 — 예전엔 돌아온 뒤 새 입력 없이 숨기 전 좌표로 기울었다.
  //   다시 보이면 다음 포인터 입력(pointerover)부터 새로 시작한다.
  document.addEventListener('visibilitychange', () => { if (document.hidden && thumb) { reset(true); resume = true; } });
  // 스크롤하면 잰 상자가 틀어진다 — 스크롤 칸(.page 등)은 root 바깥이라 문서에서 받는다(가만히 있으면 바로 돌아간다)
  // 가리킨 카드를 품은 칸이 스크롤될 때만 — 옆 채팅의 자동 스크롤까지 받아 채팅이 흐르는 동안 기울기가 사실상 꺼졌다(감사 0744-js03)
  document.addEventListener('scroll', (e) => { if (thumb && (e.target === document || e.target.contains?.(thumb))) reset(); }, { capture: true, passive: true });
}

// ── 배너 마우스 패럴랙스 — 흐린 배경이 마우스 반대쪽으로 조금 ──
function bindParallax(root, heroSel) {
  let hero = null;
  let box = null;
  let frame = 0;
  let last = null;
  let pid = null; // [55차 D] 들어온 마우스 포인터만 따른다
  const apply = () => {
    frame = 0;
    // [55차 D] 숨은 창에서 늦게 돈 예약은 숨기 전 좌표를 쓰지 않는다
    if (!hero || !last || document.hidden) return;
    // 창 크기·스크롤이 바뀌어 버린 상자는 다음 프레임 첫머리(쓰기 전)에 한 번만 다시 잰다(42차 C-0120-04)
    if (!box) box = hero.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = (last.clientX - box.left) / box.width - 0.5;
    const y = (last.clientY - box.top) / box.height - 0.5;
    hero.style.setProperty('--mo-px', `${(-x * 18).toFixed(1)}px`);
    hero.style.setProperty('--mo-py', `${(-y * 12).toFixed(1)}px`);
  };
  const clear = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!hero) return;
    hero.style.removeProperty('--mo-px');
    hero.style.removeProperty('--mo-py');
    hero = null;
    box = null;
    pid = null;
  };
  root.addEventListener('pointerover', (e) => {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    const h = e.target.closest?.(heroSel);
    if (!h || h === hero || motionReduced()) return;
    hero = h;
    pid = e.pointerId ?? null;
    box = h.getBoundingClientRect();
  });
  root.addEventListener('pointermove', (e) => {
    if (!hero || (pid != null && e.pointerId !== pid)) return;
    last = e;
    if (!frame) frame = requestAnimationFrame(apply);
  }, { passive: true });
  root.addEventListener('pointerout', (e) => {
    if (!hero || hero.contains(e.relatedTarget)) return;
    clear();
  });
  // 가리킨 채 모션을 줄이거나 창이 숨으면 바로 멈추고 걷는다 — pointermove 마다 matchMedia 를 묻지 않는다(bindTilt 와 같다).
  window.addEventListener('cview:motion-changed', (e) => { if (e.detail?.reduced && hero) clear(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && hero) clear(); });
  // [42차 C-0120-04] 가리킨 채 창 폭·사이드바·스크롤이 바뀌면 들어올 때 잰 상자가 낡아 배경이 포인터와 같은 쪽으로 움직였다 — 버린다.
  //   크기는 가리킨 배너만 ResizeObserver 로 본다(사이드바 접기처럼 창 크기는 그대로인 경우도).
  const stale = () => { if (hero) box = null; };
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(stale) : null;
  let watched = null;
  const watch = (h) => { if (!ro || watched === h) return; if (watched) ro.unobserve(watched); watched = h; if (h) ro.observe(h); };
  root.addEventListener('pointerover', () => watch(hero));
  root.addEventListener('pointerout', () => { if (!hero) watch(null); });
  // [55차 D] 배너를 품은 칸의 스크롤만 — 사이드바 목록 같은 무관한 스크롤까지 상자를 버려 프레임마다 다시 쟀다
  document.addEventListener('scroll', (e) => { if (hero && (e.target === document || e.target.contains?.(hero))) box = null; }, { capture: true, passive: true });
}

/** 화면 루트에 한 번 — 카드 기울기·배너 패럴랙스를 위임으로 건다(다시 그려도 그대로). */
export function bindLiveMotion(root, { cards = '.card.media-card', hero = null } = {}) {
  bindTilt(root, cards);
  if (hero) bindParallax(root, hero);
}

// ── LIVE 맥동 멈춤 — 카드가 화면(스크롤 칸) 밖이면 .mo-off ──
const offscreen = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver((entries) => { for (const e of entries) e.target.classList.toggle('mo-off', !e.isIntersecting); })
  : null;
/** 맥동이 있는 카드(머리)를 지켜본다 — 지워진 요소는 관찰자가 들고 있지 않게 다시 그릴 때 unwatch. */
export function watchPulse(el) { if (el && offscreen) offscreen.observe(el); }
export function unwatchPulse(el) { if (el && offscreen) offscreen.unobserve(el); }

/** 앱 시작 때 한 번 — 창이 가려지면 :root.mo-hidden(무한 반복 맥동을 멈춘다, motion.css). */
export function installLiveMotion() {
  const sync = () => document.documentElement.classList.toggle('mo-hidden', document.hidden);
  document.addEventListener('visibilitychange', sync);
  sync();
}
