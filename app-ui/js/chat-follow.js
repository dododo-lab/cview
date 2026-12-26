// 채팅 바닥 따라가기 — "바닥을 따라갈지"를 매번 스크롤 위치로 다시 재지 않고, 사용자가 직접 올렸을 때만 끈다.
// 스크롤 이벤트는 위치를 바꾼 뒤 한 박자 늦게 오므로, 그사이 새 줄이 붙거나 이모티콘·배지 이미지가 늦게 로드돼
// 높이가 늘면 우리가 바닥으로 내린 스크롤조차 "바닥이 아님"으로 읽힌다. 붐비는 라이브 채팅에서는 이게 수시로 일어나
// 따라가기가 꺼지고 멈춰 있었다(앱이 가려졌다 돌아올 때 WebKit 이 예전 위치를 되돌리는 것도 같은 꼴).
// 그래서 휠·터치·키·포인터처럼 사용자 손이 닿은 스크롤만 따라가기를 끄고, 나머지는 바닥으로 되돌린다.
const BOTTOM_SLACK = 40;
const USER_GRACE_MS = 800;
/** [채팅 고도화] '새 메시지'로 내려갈 때 미끄러지는 시간과, 그대로 미끄러질 최대 거리(목록 높이의 배수). */
export const GLIDE_MS = 280;
const GLIDE_MAX_SCREENS = 2;

const followers = new Set(); // WeakRef<Follower>
const byList = new WeakMap();
let pressed = null; // 스크롤바를 끌거나 글을 고르는 중인 목록

// 줄 등장(이벤트 카드·멘션·안내)과 6단계 후원 무지개 흐름은 한 번만 — CSS 애니메이션은 목록이 display:none 에서 다시
// 그려질 때(시청 화면을 떠났다 돌아옴·채팅 숨김·이 사람만 보기 해제·검색) 처음부터 다시 돈다. 300줄 목록의 카드가 한꺼번에
// 다시 튀어나오고 6단계 카드는 매 프레임 다시 칠하는 흐름을 10초 가까이 또 돌았다. 끝난 줄에 표시를 달아 다시 돌지 않게 한다(motion.css·app.css).
const LINE_DONE = { 'mo-pop-up': 'mo-in-done', 'mo-fade': 'mo-in-done', 'ch-rise': 'mo-in-done', 'ch-rise-own': 'mo-in-done', 'don-holo': 'mo-holo-done' };
export function markLineAnimationDone(e) {
  const cls = LINE_DONE[e.animationName];
  if (!cls || !e.target || !e.target.closest) return;
  // [55차 B] 무지개의 줄 단위 끝은 테두리(::after)로 본다 — 밝은 테마로 바꾸면 금액(.ev-value) 효과만 취소되는데 그 취소가
  //   줄 전체를 끝난 것으로 표시해 테두리까지 멈췄다. 가려지면 테두리도 함께 취소되니 그때는 그대로 표시된다.
  //   (pseudoElement 를 모르는 엔진은 undefined — 예전처럼 둔다)
  if (e.type === 'animationcancel' && cls === 'mo-holo-done' && e.pseudoElement === '') return;
  const line = e.target.closest('.chat-line');
  if (line) line.classList.add(cls);
}

const atBottom = (list) => list.scrollHeight - list.scrollTop - list.clientHeight < BOTTOM_SLACK;
/** [55차 B] 숨은 목록 — [hidden] 조상과 단독 보기의 채팅 숨김(.chat-hidden, display:none). 숨은 동안 바닥 맞추기·예약을 하지 않는다. */
const hiddenList = (list) => Boolean(list.closest('[hidden], .chat-hidden'));

class Follower {
  constructor(list, enabled) {
    this.list = list;
    this.enabled = enabled || (() => true);
    this.stuck = true;
    this.userUntil = 0;
    this.resyncRaf = 0;
    this.loadRaf = 0;
    this.touchedAt = 0; // 사용자 손이 마지막으로 닿은 때(followAppend 의 resumeMs)
    this.heldTop = null; // [54차 B] 프로그램으로 옮긴 자리(hold) — 손이 닿거나 다른 자리로 스크롤되면 잊는다
    this.glideRaf = 0; // [채팅 고도화] 바닥으로 미끄러져 내려가는 중(glide) — 그동안 바닥 맞추기(snap)가 한 번에 내려 끊지 않는다
    const touch = () => { this.touchedAt = performance.now(); this.userUntil = this.touchedAt + USER_GRACE_MS; this.heldTop = null; this.stopGlide(); };
    list.addEventListener('wheel', touch, { passive: true });
    list.addEventListener('touchstart', touch, { passive: true });
    list.addEventListener('keydown', touch);
    list.addEventListener('pointerdown', () => { pressed = this; touch(); });
    list.addEventListener('scroll', () => this.onScroll(), { passive: true });
    list.addEventListener('animationend', markLineAnimationDone);
    // 등장 중에 가려지면(display:none) 취소만 온다 — 그때도 끝난 것으로 표시해 다시 보일 때 또 돌지 않게(감사 0248-C05)
    list.addEventListener('animationcancel', markLineAnimationDone);
    // 칸 크기가 바뀌거나(분할·보기 전환) 숨었다 다시 보이면 바닥에 있던 목록은 계속 바닥을 보이게 한다.
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => { if (this.stuck && this.enabled()) this.snap(); }).observe(list);
    // [80차] 처음 보는 이모티콘 그림이 늦게 뜨면 폭이 늘어 말풍선이 한 줄 더 접힌다 — 목록 상자 크기는 그대로라 위 관찰이 오지 않아,
    //   조용한 채팅에서는 다음 줄이 올 때까지 마지막 줄 아래가 가려졌다. 그림 load(캡처)를 프레임에 한 번으로 모아 바닥에 다시 붙인다.
    list.addEventListener('load', () => {
      if (this.loadRaf || !this.stuck) return;
      this.loadRaf = requestAnimationFrame(() => { this.loadRaf = 0; if (this.stuck && this.enabled()) this.snap(); });
    }, true);
  }

  get userActive() {
    return pressed === this || performance.now() < this.userUntil;
  }

  onScroll() {
    // [채팅 고도화] 미끄러져 내려가는 중에 오는 스크롤은 우리가 낸 것이다 — 바닥에 닿기 전이라고 한 번에 내리지 않는다(glide 가 끝을 맞춘다).
    if (this.glideRaf) return;
    // [54차 B] 멘션·후원 줄로 옮긴 그 자리의 스크롤 이벤트는 바닥 근처(40px)여도 따라가기를 다시 켜지 않는다 — 예전엔 옮긴 직후
    //   따라가기가 켜져 다음 줄에 바닥으로 튀었다.
    if (this.heldTop != null) {
      if (Math.abs(this.list.scrollTop - this.heldTop) <= 1) return;
      this.heldTop = null;
    }
    if (atBottom(this.list)) { this.stuck = true; return; }
    if (this.userActive && !document.hidden) { this.stuck = false; return; }
    // 사용자가 건드리지 않은 스크롤(늦게 늘어난 높이, 가려졌다 돌아올 때의 위치 복원) — 따라가던 중이면 바닥으로 되돌린다.
    if (this.stuck && this.enabled()) this.snap();
  }

  /** [54차 B] 프로그램 이동(멘션·후원 줄로) 뒤 — 따라가기를 끄고 옮긴 자리를 적어 둔다(onScroll). scrollTop 을 쓴 뒤에 부른다. */
  hold() {
    this.stopGlide();
    this.stuck = false;
    this.touchedAt = performance.now();
    this.heldTop = this.list.scrollTop;
  }

  snap() {
    // 창이 숨어 있으면 내리지 않는다 — 아무도 보지 않는데 scrollHeight 를 읽으면 줄을 붙일 때마다 목록 전체
    // 레이아웃을 강제한다(가린 채 멀티라이브를 켜 두면 패인 채팅마다 계속). 다시 보이면 resyncAll 이 바닥으로 내린다.
    // 숨은 화면(채팅·시청·멀티라이브 페이지가 [hidden])의 목록도 같다 — 시작할 때 세 목록의 ResizeObserver·focus 가
    // 레이아웃을 강제했다. 화면이 다시 보이면 크기가 바뀌어 위 ResizeObserver 가 바닥으로 내린다.
    const want = this.snapTarget();
    if (want != null) this.list.scrollTop = want;
  }

  /** 바닥으로 내릴 scrollTop(내릴 필요가 없거나 숨었으면 null) — 읽기만 한다(snapAll 이 읽기·쓰기를 나눈다). */
  snapTarget() {
    if (document.hidden || this.glideRaf) return null; // 미끄러지는 중이면 glide 가 프레임마다 바닥을 다시 재어 따라간다
    const l = this.list;
    if (hiddenList(l)) return null;
    const h = l.scrollHeight;
    return h - l.clientHeight - l.scrollTop > 1 ? h : null;
  }

  /**
   * [채팅 고도화] 바닥까지 미끄러져 내려간다 — '새 메시지' 단추·멈춤 풀기가 쓴다. 예전엔 scrollTop 을 한 번에 바꿔 읽던 자리가 순간 사라져
   * 어디로 갔는지 알기 어려웠다. 가까울 때(목록 높이 GLIDE_MAX_SCREENS 배 이하)만 GLIDE_MS 동안 감속 곡선으로 내리고, 멀면 한 화면 위까지
   * 바로 옮긴 뒤 남은 한 화면만 미끄러진다(수천 px 를 같은 시간에 훑으면 글이 번져 보였다). 목표는 프레임마다 다시 재어, 그사이 붙은 줄까지 따라간다.
   * 모션 줄이기·숨은 목록·문서 숨김이면 바로 바닥으로. 손이 닿으면(휠·터치·키·포인터) 그 자리에서 멈춘다(touch → stopGlide).
   * 줄여 쓸 수 있는 모션인지는 부르는 쪽이 본다(reduced 면 부르지 않는다). 미끄러졌으면 참.
   */
  glide() {
    const l = this.list;
    this.stopGlide();
    const h = l.clientHeight;
    const far = l.scrollHeight - h - l.scrollTop;
    if (!h || far <= 1 || document.hidden || hiddenList(l) || typeof requestAnimationFrame !== 'function') {
      if (far > 1) l.scrollTop = l.scrollHeight;
      return false;
    }
    if (far > h * GLIDE_MAX_SCREENS) l.scrollTop = l.scrollHeight - h - h; // 남은 한 화면만 미끄러진다
    const from = l.scrollTop;
    const t0 = performance.now();
    const step = (now) => {
      this.glideRaf = 0;
      if (!l.isConnected || hiddenList(l)) return;
      const t = Math.min(1, (now - t0) / GLIDE_MS);
      const e = 1 - (1 - t) ** 3; // 감속(ease-out cubic) — 처음에 빨리, 바닥에서 부드럽게 선다
      const end = l.scrollHeight - l.clientHeight;
      l.scrollTop = t >= 1 ? l.scrollHeight : from + (end - from) * e;
      if (t < 1) this.glideRaf = requestAnimationFrame(step);
    };
    this.glideRaf = requestAnimationFrame(step);
    return true;
  }

  /** 미끄러지기를 그 자리에서 멈춘다(손이 닿았거나 다른 이동이 시작됨). */
  stopGlide() {
    if (!this.glideRaf) return;
    cancelAnimationFrame(this.glideRaf);
    this.glideRaf = 0;
  }

  /** 다시 보일 때 — 지금 한 번, 그리기가 다시 시작된 다음 프레임에 한 번 더. */
  // 숨은 화면·탭의 목록은 건너뛴다(보이게 되면 ResizeObserver 가 내린다) — 창 복귀는 visibilitychange·focus 가 같은
  // 작업에 둘 다 와서, 예전에는 8채널 탭의 숨은 목록까지 목록마다 rAF 를 두 개씩 걸었다. 목록당 대기 rAF 는 하나만.
  resync() {
    if (!this.stuck || !this.enabled() || !this.list.isConnected || hiddenList(this.list)) return;
    this.snap();
    if (this.resyncRaf) return;
    // [42차 C-0115-07] 다음 프레임에는 그때의 설정·연결을 다시 본다 — 예약 뒤 자동 스크롤을 끄거나 목록이 떨어졌는데도 한 번 더 내렸다.
    this.resyncRaf = requestAnimationFrame(() => {
      this.resyncRaf = 0;
      if (this.stuck && this.enabled() && this.list.isConnected) this.snap();
    });
  }
}

/** 목록의 따라가기 상태 — 처음 부를 때 만든다. enabled 가 거짓이면(자동 스크롤 끔) 스스로 바닥으로 내리지 않는다. */
export function chatFollower(list, enabled) {
  let f = byList.get(list);
  if (!f) {
    f = new Follower(list, enabled);
    byList.set(list, f);
    followers.add(new WeakRef(f));
  }
  return f;
}

/**
 * 목록 끝에 붙이고 넘치면 앞에서 지운 뒤, 따라가던 중이면 바닥으로 내린다.
 * resumeMs — 따라가기가 꺼져 있어도 사용자가 그만큼 손대지 않았으면 다시 바닥을 따라간다. '새 메시지' 버튼이 없는
 * 작은 칸(멀티라이브 그리드·포커스)은 살짝 올린 뒤 그대로 두면 멈춘 칸처럼 보였다.
 */
export function followAppend(list, insert, { resumeMs = 0, snaps = null } = {}) {
  const f = chatFollower(list);
  // 자동 스크롤을 끈 목록은 바닥을 따라가지도, 잠시 뒤 다시 붙지도 않는다(감사 0440-MS01 — 멀티라이브 칸은 8초 뒤 다시 붙었다)
  if (!f.stuck && resumeMs > 0 && f.enabled() && pressed !== f && performance.now() - f.touchedAt > resumeMs) f.stuck = true;
  const follow = f.stuck && f.enabled();
  insert(follow);
  // snaps — 여러 목록에 차례로 붙일 때(멀티라이브 채팅 그리드) 바닥 맞추기를 모았다가 붙이기가 다 끝난 뒤 한 번에
  // 한다(snapAll). 목록마다 붙이고(쓰기) 곧바로 scrollHeight 를 읽으면 칸 수만큼 강제 레이아웃이 일어났다.
  if (follow) { if (snaps) snaps.push(f); else f.snap(); }
  return follow;
}

/** followAppend(…, { snaps }) 로 모아 둔 목록을 바닥으로 — 읽기·쓰기가 섞이지 않게 붙이기를 모두 끝낸 뒤에 부른다. */
export function snapAll(snaps) {
  // [55차 B] 목록마다 한 번(같은 목록이 구간마다 다시 들어온다 — 안내 20개면 41번), 모두 읽은 뒤 쓴다 — 예전엔 칸마다
  //   앞 칸의 scrollTop 을 쓰고 다음 칸의 높이를 읽어 칸 수만큼 레이아웃을 다시 했다.
  const want = [];
  for (const f of new Set(snaps)) { const t = f.snapTarget(); if (t != null) want.push([f.list, t]); }
  for (const [l, t] of want) l.scrollTop = t;
  snaps.length = 0;
}

/**
 * 줄 상한 — 넘친 줄을 앞에서 지운다. 붙일 때마다 몇 줄씩 지우면 남은 줄이 모두 위로 밀려 목록 전체를 다시
 * 배치한다(붐비는 채팅에서 붙일 때마다 수백 줄 레이아웃 — 4배 감속 초당 200개에서 프레임 25%가 20ms 를 넘었다).
 * 그래서 상한의 1/4(최소 20줄)을 더 넘칠 때까지 두었다가 상한까지 한 번에 지운다. 지웠으면 참.
 */
/**
 * [79차] 목록 가운데 줄을 지우거나 되살리는 동안(차단·금지어·차단 되돌리기) 보던 줄을 제자리에 둔다 — WebKit(macOS)은 스크롤 앵커링이
 * 없어 올려 읽던 자리 위쪽 줄이 빠지거나 들어오면 그 높이만큼 화면이 튀었다(trimFront 의 keepView 와 같은 까닭).
 * 바닥에 붙어 있거나 숨은 목록이면 그냥 한다(따라가기가 맞춘다). 보이는 첫 줄의 화면 위치를 재고, 바꾼 뒤 그만큼 되돌린다.
 * 차단처럼 드문 일에만 쓴다(줄을 훑으며 레이아웃을 읽는다 — 붙이기 핫패스에서 부르지 않는다).
 */
export function keepViewWhile(list, change, skip = null, saved = null) {
  const h = list && list.clientHeight;
  if (!h || list.scrollHeight - list.scrollTop - h < 4) return change();
  // saved(viewAnchor 로 미리 적어 둔 줄)가 아직 붙어 있으면 그 줄을 그때 자리로 — 차단 되돌리기가 차단 전 화면 그대로 돌아오게.
  // 그냥 맨 위 줄을 잡으면 그 아래에 되살린 줄만큼 보던 줄이 밀렸다.
  const mark = saved && saved.el && saved.el.isConnected ? saved : viewAnchor(list, skip);
  const out = change();
  if (mark && mark.el.isConnected && mark.el.offsetParent !== null) { // 숨은 줄(검색·이 사람만 보기)의 자리는 0 — 맞추지 않는다
    const d = mark.el.getBoundingClientRect().top - list.getBoundingClientRect().top - mark.y;
    if (Math.abs(d) > 0.5) list.scrollTop += d;
  }
  return out;
}

/** [79차] 줄들을 목록별로 지우되 올려 읽던 자리는 그대로(keepViewWhile) — 예전엔 el.remove() 만 해 WebKit 에서 보던 자리가 튀었다.
 *  차단·금지어(chat.js)와 /mute(chat-extras.js, 80차)가 쓴다. */
export function removeLinesKeepingView(els) {
  const byList = new Map();
  for (const el of els) {
    const list = el.parentElement;
    if (!list) continue;
    if (!byList.has(list)) byList.set(list, []);
    byList.get(list).push(el);
  }
  for (const [list, lines] of byList) keepViewWhile(list, () => { for (const el of lines) el.remove(); }, new Set(lines));
}

/** [79차] 보이는 첫 줄(skip 제외)과 목록 위에서 잰 그 줄의 자리 — keepViewWhile 의 기준. 바닥에 붙어 있으면 null. */
export function viewAnchor(list, skip = null) {
  const h = list && list.clientHeight;
  if (!h || list.scrollHeight - list.scrollTop - h < 4) return null;
  const top = list.getBoundingClientRect().top;
  for (let c = list.firstElementChild; c; c = c.nextElementSibling) {
    if (c.offsetParent === null || (skip && skip.has(c))) continue; // 지울 줄은 기준으로 삼지 않는다
    const r = c.getBoundingClientRect();
    if (r.bottom > top + 1) return { el: c, y: r.top - top };
  }
  return null;
}

export function trimFront(list, max, { keepView = false, gone = null } = {}) {
  const children = list.children;
  if (children.length <= max + Math.max(20, max >> 2)) return false;
  const range = document.createRange();
  range.setStartBefore(children[0]);
  const cut = children.length - max;
  range.setEndAfter(children[cut - 1]);
  // 위로 올려 읽는 중이면 지운 높이만큼 스크롤을 당겨 보던 줄을 제자리에 둔다 — WebKit(macOS)은 스크롤 앵커링이 없어
  // 앞줄 수십 줄이 한꺼번에 빠지면 보던 자리가 수천 px 튀거나 바닥에 닿아 따라가기가 다시 켜지고 '새 메시지' 수가 0 이
  // 됐다. 지우기는 상한의 1/4 마다 한 번이라 이 측정(레이아웃 한 번)은 드물다. Chromium 이 이미 앵커링했으면 두 번 당기지 않는다.
  // 지운 높이는 목록 높이 차로 잰다 — offsetTop 은 숨긴 줄(검색·이 사람만 보기의 display:none)에서 0 이라 첫 줄이나 자를 줄이
  // 숨어 있으면 너무 많이(목록 자체 위치만큼) 당기거나 아예 당기지 않았다.
  const before = keepView ? list.scrollTop : 0;
  const h0 = keepView ? list.scrollHeight : 0;
  // 지울 줄의 아바타 사진은 떼어 낸 뒤 src 를 비워 디코드한 그림 메모리를 바로 놓아 준다(chat-avatar.js).
  const photos = [];
  // [55차 B] 사진은 아바타(줄의 첫 자식) 안에만 있다 — 줄마다 선택자 조회를 하지 않는다(사진 없는 통합 목록에서 150번)
  for (let i = 0; i < cut; i++) {
    // [56차 1850-C02] gone — 지울 이벤트 줄(후원·구독) ID 를 모은다(열린 후원 목록이 그 행만 '지나감'으로 바꾼다)
    if (gone && children[i].classList.contains('ev') && children[i].dataset.id) gone.push(children[i].dataset.id);
    const av = children[i].firstElementChild;
    if (!av || !av.classList.contains('chat-avatar')) continue;
    for (let img = av.firstElementChild; img; img = img.nextElementSibling) if (img.classList.contains('av-photo')) photos.push(img);
  }
  range.deleteContents();
  for (const img of photos) img.removeAttribute('src');
  // [42차 C-0115-06] 묶음 중간에서 잘렸으면 남은 맨 위 줄을 묶음의 첫 줄로(이름·아바타를 다시 보인다) — 단일 채팅(chat.js trimLines)만
  //   하던 것을 통합·멀티라이브 칸도 같게. 높이를 재기 전에 바꿔 보던 자리 보정(keepView)에 늘어난 머리 높이가 들어간다.
  list.firstElementChild?.classList.remove('cont');
  const removed = keepView ? h0 - list.scrollHeight : 0;
  if (keepView && removed > 0) {
    const want = Math.max(0, before - removed);
    if (list.scrollTop > want + 1) list.scrollTop = want;
  }
  return true;
}

/**
 * 붙이기 간격 — 채팅 목록은 줄을 붙일 때마다 바닥 맞추기(snap)가 레이아웃을 한 번 돌린다. 그 비용은 붙인 줄 수보다
 * 붙인 횟수에 더 든다(WebKit, 300줄 목록: 1줄 3ms·10줄 6ms·40줄 14ms). 메시지가 웹소켓 프레임마다 따로 오면
 * 프레임마다 붙여 초당 수십 번 레이아웃을 돌렸다. 그래서 바로 앞 붙이기에서 FLUSH_GAP_MS 가 지나지 않았으면
 * 그때까지 모았다가 한 번에 붙인다 — 한산한 채팅은 예전처럼 다음 프레임에 바로 붙는다.
 */
export const FLUSH_GAP_MS = 100;

/**
 * 한 번에 붙일 줄 — 간격을 기다리는 동안 이만큼 모이면 더 기다리지 않고 다음 프레임에 붙인다. 붐빌 때 100ms 를
 * 다 채우면 20줄 넘게 한꺼번에 붙어 그 프레임이 길어졌다(4배 감속 초당 200개에서 20ms 넘은 프레임 4% → 12%).
 */
export const FLUSH_BATCH_LINES = 8;

/**
 * 묶어 붙이기 예약 — owner 의 flushScheduled·flushRaf·flushTimer·flushGap·lastFlushAt 을 쓴다.
 * 보이면 (간격을 지킨 뒤) 다음 프레임, 창이 숨어 rAF 가 멈춰도 타이머로 결국 붙인다(숨은 창은 hiddenMs 마다).
 */
export function scheduleChatFlush(owner, run, { hiddenMs = 1000, pending = 0 } = {}) {
  const now = performance.now();
  const rest = Math.max(0, (owner.flushRestUntil || 0) - now);
  // 무한정 묶음이 커지지 않게 64줄이면 다음 프레임에 바로 붙인다.
  const full = pending >= FLUSH_BATCH_LINES && (!rest || pending >= 64);
  const frame = () => { owner.flushGap = 0; owner.flushRaf = requestAnimationFrame(run); };
  if (owner.flushScheduled) {
    // 간격을 기다리는 중에 한 번 붙일 만큼 모였으면 바로 다음 프레임으로 당긴다.
    if (full && owner.flushGap) { clearTimeout(owner.flushGap); frame(); }
    return;
  }
  owner.flushScheduled = true;
  const hidden = document.hidden;
  const wait = hidden || full ? 0 : Math.max(rest, (owner.lastFlushAt || 0) + FLUSH_GAP_MS - now);
  if (wait > 0) owner.flushGap = setTimeout(frame, wait);
  else frame();
  owner.flushTimer = setTimeout(run, (hidden ? hiddenMs : 250) + wait);
}

/** 붙이기를 시작할 때(또는 버릴 때) — 남은 예약을 지우고 간격을 잰다. */
export function flushStarted(owner, { ran = true } = {}) {
  cancelAnimationFrame(owner.flushRaf);
  clearTimeout(owner.flushTimer);
  clearTimeout(owner.flushGap);
  owner.flushGap = 0;
  owner.flushScheduled = false;
  owner.flushRestUntil = 0;
  if (ran) owner.lastFlushAt = performance.now();
  else owner.lastSlowFlush = 0;
}

function resyncAll() {
  for (const ref of followers) {
    const f = ref.deref();
    if (f) f.resync(); else followers.delete(ref);
  }
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) resyncAll(); });
window.addEventListener('focus', resyncAll);
const release = () => {
  if (pressed) { pressed.touchedAt = performance.now(); pressed.userUntil = pressed.touchedAt + USER_GRACE_MS; pressed = null; }
};
window.addEventListener('pointerup', release, true);
window.addEventListener('pointercancel', release, true);
// 플레이어(iframe) 위에서 손을 떼면 pointerup 이 여기 오지 않는다 — 버튼이 떨어진 채 움직이면 놓은 것으로 본다.
window.addEventListener('pointermove', (e) => { if (pressed && e.buttons === 0) release(); }, true);
window.addEventListener('blur', release);
window.addEventListener('pageshow', resyncAll);
