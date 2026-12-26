// 직접 새로고침할 때의 로딩 표시(모든 메뉴 공통) — 시작 로딩 화면의 로고가 가운데 뜨고, 뒤의 화면은
// 흐리고 약간 어둡게 가린다. 사용자가 새로고침 버튼·⌘R·메뉴·팔레트로 고를 때만 쓴다. 첫 진입(스켈레톤)이나
// 자동 갱신(빈 썸네일 다시 채우기·주기 갱신·네트워크 복구)에는 띄우지 않는다.
//
// - 빨리 끝나면(SHOW_DELAY_MS 안) 아예 띄우지 않고, 한번 떴으면 MIN_VISIBLE_MS 는 보인다 — 번쩍이지 않게.
// - 성공·실패·다른 새로고침·다른 화면으로 이동(cancelRefreshVeil) 모두에서 걷힌다. 응답이 끝나지 않아도
//   MAX_MS 뒤에는 걷는다.
// - 흐림은 화면 본문(.page-body)에만 건다 — 머리줄(제목·새로고침 버튼)은 그대로 또렷하고 눌린다.
// - 흐린 본문은 inert — 마우스(pointer-events)만 막으면 초점 둔 카드의 Enter·Space 는 그대로 눌렸다(38차 D04). 본문에 있던
//   초점은 새로고침 단추로 옮겼다가, 걷힐 때 되돌린다. 다시 그리기가 본문을 통째로 바꿨으면 같은 data-* 의 새 요소로
//   (찾기 칸이면 글자 자리까지 — cards.js keepListFocus 와 같은 방식). 덮개 중 이어서 새로고침하면 되돌리지 않고 다음 것에 넘긴다.
import { motionReduced } from './motion.js';
import { focusSelector } from './cards.js';

const SHOW_DELAY_MS = 160;
const MIN_VISIBLE_MS = 480;
const MAX_MS = 15000;
const LEAVE_MS = 220;

const LOGO = `<svg class="rv-logo" viewBox="140 140 744 744" aria-hidden="true">
  <path class="rv-arc" fill="none" stroke="currentColor" stroke-width="108" stroke-linecap="round" d="M718 306 A291.33 291.33 0 1 0 718 718"/>
  <path class="rv-play" fill="var(--brand-play)" stroke="var(--brand-play)" stroke-width="35" stroke-linejoin="round" d="M478 380 L703 512 478 644Z"/>
    </svg>`;

let veil = null;
let active = null; // { root, body, shownAt, showTimer, maxTimer }
let leaveTimer = 0;
let enterTimer = 0;
const ENTER_MS = 360; // 카드 등장(.32s)보다 조금 길게
let pendingDrop = null; // { timer, run } — 최소 표시 시간을 기다리는 걷기(화면을 옮기면 바로 걷는다)

function ensureVeil() {
  if (veil && veil.isConnected) return veil;
  const host = document.querySelector('.content');
  if (!host) return null;
  veil = document.createElement('div');
  veil.className = 'refresh-veil';
  veil.hidden = true;
  veil.setAttribute('role', 'status');
  veil.setAttribute('aria-live', 'polite');
  veil.innerHTML = `<div class="rv-card">${LOGO}<span class="rv-label">새로고침 중…</span></div>`;
  host.append(veil);
  return veil;
}

function reveal(state) {
  if (active !== state) return;
  const el = ensureVeil();
  if (!el) return;
  clearTimeout(leaveTimer);
  state.shownAt = performance.now();
  const lock = state.body && state.body.classList.contains('page-body') ? state.body : null;
  // 초점 옮기기는 쓰기 전에 — 숨김 여부는 레이아웃을 읽지 않고 속성으로 본다
  const focused = document.activeElement;
  if (lock && focused && focused !== lock && lock.contains(focused)) {
    const btn = [...state.root.querySelectorAll('[data-action="refresh"]')].find((b) => !lock.contains(b) && !b.closest('[hidden], [inert]') && !b.disabled);
    state.focusBack = focused;
    state.focusSel = focusSelector(focused, lock);
    state.focusCaret = focused.matches('input') ? { start: focused.selectionStart, end: focused.selectionEnd } : null;
    state.focusMoved = btn || null;
    if (btn) btn.focus({ preventScroll: true });
  }
  el.classList.remove('leaving');
  // [56차 D] 카드 등장(rv-in)은 숨겨 둔 덮개를 새로 띄울 때만 — 기본 카드에 걸어 두면, 모션 줄이기에서 정지해 보이던 카드가
  //   줄이기를 풀 때 같은 자리에서 다시 커지며 나타났다. 등장 시간이 지나면 표시를 걷는다.
  if (el.hidden && !motionReduced()) {
    el.classList.add('rv-enter');
    clearTimeout(enterTimer);
    enterTimer = setTimeout(() => el.classList.remove('rv-enter'), ENTER_MS);
  }
  el.hidden = false;
  if (state.body) state.body.classList.add('is-refreshing');
  if (lock) lock.inert = true;
  state.root.setAttribute('aria-busy', 'true');
}

/** 걷을 때 — 본문 잠금을 풀고, 덮개 때문에 옮긴 초점을 원래 자리로(사용자가 그사이 다른 곳으로 옮겼으면 그대로). */
function unlock(state) {
  if (state.body && state.body.classList.contains('page-body')) state.body.inert = false;
  const back = state.focusBack;
  state.focusBack = null;
  if (!back) return;
  const now = document.activeElement;
  const untouched = !now || now === document.body || now === state.focusMoved;
  if (!untouched) return;
  // 다시 그리기가 원래 요소를 바꿨으면 같은 data-* 의 새 요소로 — 예전엔 떨어진 요소라 되돌리지 못해 초점이 단추에 남았다
  const swapped = !back.isConnected;
  let el = back;
  if (swapped) {
    try { el = state.focusSel ? state.body.querySelector(state.focusSel) : null; } catch { el = null; }
  }
  if (!el || el.disabled || el.closest('[hidden], [inert]')) return;
  el.focus({ preventScroll: true });
  if (swapped && state.focusCaret && el.matches('input')) {
    try { el.setSelectionRange(state.focusCaret.start, state.focusCaret.end); } catch { /* search 칸이 지원하지 않으면 끝에 */ }
  }
}

/** 되돌릴 초점 자리를 다음 새로고침에 넘긴다(이어진 새로고침 — 그사이 옛 자리로 돌아갔다 다시 단추로 오지 않게). */
function handOver(from, to) {
  to.focusBack = from.focusBack;
  to.focusSel = from.focusSel;
  to.focusCaret = from.focusCaret;
  to.focusMoved = from.focusMoved;
  from.focusBack = null;
}

// 흐림이 풀리는 전환(.page-body filter .22s, motion.css) 동안 층을 유지할 시간 — 전환보다 조금 길게
const UNBLUR_MS = 260;
const unblurTimers = new WeakMap();
/** 본문 흐림을 걷는다 — 풀리는 220ms 동안 will-change 를 남겨(rv-unblur) 새 본문 전체를 승격 없이 프레임마다 흐림으로 다시 칠하지 않게(42차 N-11). */
function unblur(body) {
  body.classList.remove('is-refreshing');
  clearTimeout(unblurTimers.get(body));
  if (motionReduced()) { body.classList.remove('rv-unblur'); unblurTimers.delete(body); return; } // 전환이 없다(바로 풀린다)
  body.classList.add('rv-unblur');
  unblurTimers.set(body, setTimeout(() => { unblurTimers.delete(body); body.classList.remove('rv-unblur'); }, UNBLUR_MS));
}

function finish(state, { immediate = false } = {}) {
  if (!state || state.done) return;
  state.done = true;
  clearTimeout(state.showTimer);
  clearTimeout(state.maxTimer);
  if (active === state) active = null;
  const drop = (now = immediate) => {
    // 다음 새로고침이 이미 덮개를 다시 띄웠으면 그쪽이 쓰는 것(같은 화면의 흐림·덮개)은 걷지 않는다.
    // 앞 새로고침의 걷기가 아직 최소 표시 시간을 기다리는 중이어도 그쪽이 덮개를 쓴다(41차 M-14).
    const waiting = pendingDrop && pendingDrop.state !== state ? pendingDrop.state : null;
    const next = active && active.shownAt ? active : waiting;
    if (state.body && !(next && next.body === state.body)) {
      unblur(state.body);
      unlock(state);
    } else if (next && state.focusBack && !next.focusBack) {
      // 같은 본문을 다음 새로고침이 이어 덮는다 — 되돌릴 초점 자리를 넘겨준다
      handOver(state, next);
    }
    if (!(next && next.root === state.root)) state.root.removeAttribute('aria-busy');
    if (next || !veil) return;
    if (now || motionReduced()) { veil.hidden = true; veil.classList.remove('leaving'); return; }
    veil.classList.add('leaving');
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(() => { if (!(active && active.shownAt)) { veil.hidden = true; veil.classList.remove('leaving'); } }, LEAVE_MS);
  };
  // 띄우기 전에 끝났다 — 아무것도 보이지 않았다. 앞 새로고침에서 넘겨받은 초점 자리만 되돌린다.
  // 앞 덮개가 같은 본문에서 아직 걷기를 기다리면(최소 표시 시간) 그 덮개에 자리를 돌려준다 — 여기서 풀면 흐림·덮개는 남은 채
  // 본문 잠금(inert)만 풀리고 초점이 흐린 카드로 돌아가 Enter 로 눌렸다(PR #215 리뷰). 잠금 해제·초점은 그 덮개가 걷힐 때.
  if (!state.shownAt) {
    if (!state.focusBack) return;
    const waiting = pendingDrop && pendingDrop.state;
    if (waiting && waiting.body === state.body && !waiting.focusBack) handOver(state, waiting);
    else unlock(state);
    return;
  }
  const wait = immediate ? 0 : MIN_VISIBLE_MS - (performance.now() - state.shownAt);
  if (wait > 0) {
    // 기다리는 걷기를 기억해 둔다 — 예전엔 버려진 타이머라 그사이 다른 화면으로 옮기면(cancelRefreshVeil) active 가 이미
    // 비어 아무 일도 하지 않았고, '새로고침 중…' 덮개가 새 화면 위에 0.5초 넘게 남았다.
    const p = { state, run: () => drop(true) };
    p.timer = setTimeout(() => { if (pendingDrop === p) pendingDrop = null; drop(); }, wait);
    // 이어진 두 새로고침이 모두 덮개를 띄웠다 — 앞 것의 타이머가 남아 있으면 그 시각에 뒤 것의 흐림·잠금·aria-busy 까지 일찍 걷었다
    // (41차 M-14). 앞 것은 지금 정리하되(다른 본문이면 그 본문만 풀고, 같은 본문이면 초점 자리를 넘긴다) 덮개는 뒤 것에 맡긴다.
    const old = pendingDrop;
    pendingDrop = p;
    if (old) { clearTimeout(old.timer); old.run(); }
  } else drop();
}

/**
 * 사용자가 직접 고른 새로고침을 덮개와 함께 실행한다. `run()` 이 돌려준 약속이 끝나면(성공·실패) 걷힌다.
 * `root` 는 그 화면의 `.page` — 덮는 동안 `refreshVeiled(root)` 가 참이라 화면이 보던 내용을 스켈레톤으로 바꾸지 않는다.
 */
export async function withRefreshVeil(root, run) {
  const body = root && (root.querySelector('.page:not([hidden])')?.querySelector('.page-body') || root.querySelector('.page-body') || root);
  const state = { root, body, shownAt: 0, done: false };
  // 덮개 중 같은 본문을 이어 새로고침(단추 Enter·⌘R 연타) — 옛 것이 걷히며 초점을 옛 카드로 되돌렸다가 새 덮개가 다시 단추로
  // 옮겨 낭독기가 두 번 읽었다. 되돌릴 자리를 새 것에 넘기고, 초점은 단추에 둔다.
  const prev = [active, pendingDrop && pendingDrop.state].find((x) => x && x.focusBack && x.body === body);
  if (prev) handOver(prev, state);
  // [42차 C-0125-02] 같은 본문을 이미 덮고 있는 새로고침(떠 있음)이 있으면 덮개·흐림·잠금(inert·aria-busy)을 그대로 이어받는다 — 예전엔
  //   앞 것을 바로 끝내며 걷고(잠금 해제·덮개 숨김) 새 것이 160ms 뒤 다시 띄워, 그 사이 흐린 본문이 눌리고 덮개가 깜빡였다.
  //   이어받은 것은 앞 것이 뜬 시각을 그대로 써 최소 표시 시간도 이어진다. 새 것을 먼저 active 로 두어 앞 것의 걷기가 이를 본다.
  const old = active;
  const fromActive = Boolean(old && old.shownAt && old.body === body);
  // (감사 BL) 앞 것이 이미 끝나 최소 표시 시간만 기다리는 중(pendingDrop)이어도 같은 본문이면 이어받는다 — 예전엔 그 걷기 타이머가
  //   남아 흐림·잠금을 걷고 덮개를 숨겼다가 새 것이 160ms 뒤 다시 띄워 깜빡였다. 걷기·퇴장 타이머는 취소하고 덮개는 그대로 쓴다.
  const pd = !fromActive && pendingDrop && pendingDrop.state.shownAt && pendingDrop.state.body === body ? pendingDrop : null;
  if (pd) {
    clearTimeout(pd.timer);
    clearTimeout(leaveTimer);
    pendingDrop = null;
    if (veil) veil.classList.remove('leaving');
  }
  const inherit = fromActive || Boolean(pd);
  if (inherit) state.shownAt = fromActive ? old.shownAt : pd.state.shownAt;
  active = state;
  if (old) finish(old, { immediate: true });
  if (!inherit) state.showTimer = setTimeout(() => reveal(state), SHOW_DELAY_MS);
  state.maxTimer = setTimeout(() => finish(state), MAX_MS);
  try {
    return await run();
  } finally {
    finish(state);
  }
}

/** 이 화면이 지금 덮개 아래에서 새로고침 중인가 — 그렇다면 보던 내용을 그대로 두고(흐리게) 새 내용으로 바꾼다. */
export function refreshVeiled(root) {
  return Boolean(active && active.root === root);
}

/** 다른 화면으로 옮기면 바로 걷는다(남은 요청은 그 화면이 알아서 버린다). */
export function cancelRefreshVeil() {
  if (active) finish(active, { immediate: true });
  if (pendingDrop) { clearTimeout(pendingDrop.timer); const p = pendingDrop; pendingDrop = null; p.run(); }
  // 걷히는 중(220ms)이던 덮개 — 퇴장 중엔 active·pendingDrop 이 비어 위에서 아무것도 하지 않아 새 화면 위에 남았다(41차 M-22).
  if (veil && veil.classList.contains('leaving') && !(active && active.shownAt)) {
    clearTimeout(leaveTimer);
    veil.hidden = true;
    veil.classList.remove('leaving');
  }
}
