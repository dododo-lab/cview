// 멀티라이브 — 여러 파일(multilive.js·ml-layout.js·ml-pane-runtime.js·ml-sessions.js)이 함께 쓰는 작은 도우미·순수 함수.
//   [8.3] multilive.js 에서 옮겼다(동작 그대로). 같은 값 쓰기 기억(styleWritten)은 요소마다 하나여야 해서 여기 한 곳에 둔다.

// [36차] 1초 상태(render)가 같은 값을 다시 쓰지 않게 — 같은 값을 대입·setAttribute 해도 속성 변경(MutationObserver 기록·
//   [hidden]·[aria-*] 선택자 스타일 무효화)이 난다(Chromium·WebKit). 바뀐 것만 쓴다.
export const setHidden = (el, v) => { if (el.hidden !== v) el.hidden = v; };
export const setProp = (el, k, v) => { if (el[k] !== v) el[k] = v; };
export const setAttr = (el, n, v) => { if (el.getAttribute(n) !== v) el.setAttribute(n, v); };
// 스타일은 브라우저가 정규화해 돌려준다(0.500fr → 0.5fr, calc(50.00% - 4px) → calc(50% - 4px)) — 쓴 원문과 그때 읽힌 값을 기억해,
// 같은 원문이고 그 뒤 아무도 바꾸지 않았으면(읽힌 값 그대로) 쓰지 않는다. 다른 코드(끌기)가 바꿨으면 다시 쓴다.
const styleWritten = new WeakMap();
function writeStyle(el, key, v, read, write) {
  let memo = styleWritten.get(el);
  const cur = read();
  if (cur === v) return;
  const last = memo && memo[key];
  if (last && last[0] === v && last[1] === cur) return;
  write();
  if (!memo) styleWritten.set(el, (memo = {}));
  memo[key] = [v, read()];
}
export const setStyle = (el, k, v) => writeStyle(el, k, v, () => el.style[k], () => { el.style[k] = v; });
export const setStyleVar = (el, n, v) => writeStyle(el, n, v, () => el.style.getPropertyValue(n), () => el.style.setProperty(n, v));

/** 사용자 배치(경계 끌기)를 쓸 수 있는 패인 수 상한 — 그보다 많으면 균등 그리드. */
export const CUSTOM_MAX_PANES = 4;

/** 늘 보이는 패인 아래 조작 막대의 높이 — 영상은 그만큼 낮다. live-studio.css 의 `--ml-bar-h` 와 같은 값이어야 한다. */
export const PANE_BAR_H = 42;

// 보조 창(?w=player|chat|…) — 멀티라이브는 메인 창에서만 보여 준다(app.js openChannel).
export const AUX_WINDOW = new URLSearchParams(location.search).has('w');

/** 오류 카드에 멈춘(엔진이 붙은) 패인 id — 네트워크 복귀 때 다시 연결할 대상. 순수 함수. */
export function errorPaneIds(state) {
  return ((state && state.sessions) || []).filter((x) => x.slot != null && x.state && x.state.kind === 'error').map((x) => x.id);
}

/** 패인 배치 순서 — 포커스 레이아웃이면 메인 패인(매니저의 focusMain)을 맨 앞에 둔다. */
export function paneOrder(sessions, mainId, layout) {
  const ids = sessions.map((s) => s.id);
  if (layout !== 'focus' || !mainId || !ids.includes(mainId)) return ids;
  return [mainId, ...ids.filter((id) => id !== mainId)];
}

/**
 * 2분할을 위아래로 쌓을지 — 16:9 영상이 칸 안에 더 크게 들어가는 쪽. 순수 함수(무대 폭·높이, gap 포함).
 * 좌우: 칸 (w-gap)/2 × h, 위아래: 칸 w × (h-gap)/2. 영상 폭 = min(칸 폭, (칸 높이 - bar)×16/9) — bar 는 칸마다 붙는 아래 막대 높이.
 */
export function stackTwoPanes(width, height, gap = 6, bar = 0) {
  if (!(width > 0 && height > 0)) return false;
  const fit = (w, h) => Math.min(w, (h - bar) * 16 / 9);
  return fit(width, (height - gap) / 2) > fit((width - gap) / 2, height) + 1;
}


/**
 * 패인이 재생 중이거나 재생하려는가 — 디코드 예산으로 잠시 멈춘 패인(suspendLoading)은 영상이 멈춰 있어도
 * 재생 의도가 남아 있다(player.html watchIntendsPlay). 페이지 함수가 없으면 영상 상태로.
 */
export function paneIntendsPlay(pane, video) {
  try {
    const fn = pane.bridge.iframe.contentWindow?.watchIntendsPlay;
    if (typeof fn === 'function') return Boolean(fn());
  } catch { /* 준비 전 */ }
  return !video.paused;
}

/**
 * 분할선 키보드 — role=separator·초점·화살표(±2%, ⇧ ±10%)·Home/End(최소·최대)·Enter(가운데). 끌기만 되던 분할선(감사 UX-H19).
 * get/set 은 0~1 비율. sign() 이 -1 이면(메인이 오른쪽·아래) 화살표 방향을 뒤집는다.
 */
export function bindSeparatorKeys(el, { label, get, set, min = 0.2, max = 0.85, sign = () => 1, reset = 0.5 }) {
  el.tabIndex = 0;
  el.setAttribute('role', 'separator');
  el.setAttribute('aria-label', `${label} — 화살표로 조절`);
  el.setAttribute('aria-valuemin', String(Math.round(min * 100)));
  el.setAttribute('aria-valuemax', String(Math.round(max * 100)));
  const sync = () => {
    const pct = Math.round((get() || 0.5) * 100);
    setAttr(el, 'aria-orientation', el.classList.contains('horizontal') ? 'horizontal' : 'vertical');
    setAttr(el, 'aria-valuenow', String(pct));
    setAttr(el, 'aria-valuetext', `${pct}%`);
  };
  el._syncAria = sync;
  el.addEventListener('focus', sync);
  el.addEventListener('keydown', (e) => {
    const horiz = el.classList.contains('horizontal');
    const step = (e.shiftKey ? 0.1 : 0.02) * sign();
    let next = null;
    const cur = get() || 0.5;
    if ((!horiz && e.key === 'ArrowLeft') || (horiz && e.key === 'ArrowUp')) next = cur - step;
    else if ((!horiz && e.key === 'ArrowRight') || (horiz && e.key === 'ArrowDown')) next = cur + step;
    else if (e.key === 'Home') next = min;
    else if (e.key === 'End') next = max;
    else if (e.key === 'Enter') next = typeof reset === 'function' ? reset() : reset; // 더블클릭과 같은 기본값(포커스 70%, 시네마는 영상에 맞는 높이)
    if (next == null) return;
    e.preventDefault();
    e.stopPropagation();
    set(Math.min(max, Math.max(min, next)));
    sync();
  });
}

/** 재생 중이라는데 영상 데이터가 아직 없는가 — 처음 열 때와, 복구가 영상을 처음부터 다시 싣는 동안. */
export function awaitsFrame(pane, s) {
  const v = pane.controls?.video;
  return s.state?.kind === 'playing' && !s.decodeSuspended && !s.isAudioOnly && !pane.controls?.userPaused && Boolean(v) && v.readyState === 0;
}
