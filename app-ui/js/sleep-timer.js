// 자동 종료(잠들기 타이머) — 고른 시간이 지나면 재생 중인 방송을 모두 멈춘다. 30초 전에 '15분 더' 를 묻는다.
// 멈추기는 듣는 쪽(멀티라이브·시청 화면)이 `cview:sleep` 이벤트로 한다. 이 창에서만 돈다(앱을 끄면 사라진다).
import { toast, dismiss } from './dom.js';

export const SLEEP_STEPS = [15, 30, 60, 90];
const WARN_MS = 30 * 1000;
// 시각 확인 간격 — 타이머 하나를 끝까지 걸어 두지 않고 이만큼씩 나눠 벽시계(Date.now)로 다시 본다(30차). 맥이 잠자는 동안
// (뚜껑 닫음) setTimeout 은 흐르지 않아, 15분 타이머가 잠든 시간만큼 늦게 울렸다 — 메뉴는 '자동 종료'(0분 남음)로 보이는데
// 깨어난 뒤 한참 있다 재생이 멈췄다. 깨어나 창이 다시 보이면(visibilitychange) 바로 한 번 본다.
const CHECK_MS = 15 * 1000;
let endsAt = 0;
let warned = false;
let tickTimer = null;
const listeners = new Set();
let warnMsg = '';

/** [55차 D] 앞 경고('n초 뒤 … · 15분 더')를 걷는다 — 종료·끄기·다시 고침 뒤에도 연장 단추와 막대가 남았다. */
function dropWarning() {
  if (!warnMsg) return;
  for (const t of document.querySelectorAll('#toast-stack .toast')) if (t.dataset.msg === warnMsg) dismiss(t);
  warnMsg = '';
}

function changed() {
  for (const fn of listeners) { try { fn(endsAt); } catch (e) { console.error(e); } }
}

/** 남은 시간(밀리초) — 꺼져 있으면 0. */
export function sleepRemaining(now = Date.now()) {
  return endsAt ? Math.max(0, endsAt - now) : 0;
}

export function onSleepChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function tick() {
  clearTimeout(tickTimer);
  tickTimer = null;
  if (!endsAt) return;
  const left = endsAt - Date.now();
  if (left <= 0) { fire(); return; }
  if (!warned && left <= WARN_MS) {
    warned = true;
    const at = endsAt;
    // 그 사이 끄거나 다시 고쳤으면(endsAt 이 바뀜) '15분 더'는 아무것도 하지 않는다 — 끈 타이머가 되살아났다.
    // 남은 시간 그대로 알린다 — 잠자기에서 5초 남기고 깨면 '30초 뒤'라 했는데 5초 뒤 멈췄다(40차 T-X39).
    const secs = Math.max(1, Math.ceil(left / 1000));
    warnMsg = `${secs >= 30 ? 30 : secs}초 뒤 재생을 멈춥니다`;
    toast(warnMsg, Math.min(8000, left), { label: '15분 더', run: () => { if (endsAt === at) startSleep(Math.ceil(sleepRemaining() / 60000) + 15); } });
  }
  const until = warned ? left : left - WARN_MS;
  tickTimer = setTimeout(tick, Math.max(50, Math.min(CHECK_MS, until)));
}

if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (!document.hidden && endsAt) tick(); });

export function cancelSleep({ quiet = false } = {}) {
  clearTimeout(tickTimer); tickTimer = null;
  const was = endsAt;
  endsAt = 0;
  dropWarning();
  if (was) { if (!quiet) toast('자동 종료를 껐습니다', 1600); changed(); }
}

export function startSleep(minutes) {
  const ms = Math.max(1, minutes) * 60 * 1000;
  endsAt = Date.now() + ms;
  dropWarning();
  warned = ms <= WARN_MS;
  tick();
  changed();
}

function fire() {
  endsAt = 0;
  dropWarning();
  clearTimeout(tickTimer); tickTimer = null;
  window.dispatchEvent(new CustomEvent('cview:sleep'));
  toast('자동 종료 — 재생을 멈췄습니다', 6000);
  changed();
}

/** 메뉴 단추 한 번 누름 — 꺼짐 → 15 → 30 → 60 → 90분 → 꺼짐. 고른 값(분, 꺼지면 null)을 돌려준다. */
export function cycleSleep() {
  const left = sleepRemaining();
  if (!left) { startSleep(SLEEP_STEPS[0]); return SLEEP_STEPS[0]; }
  const next = SLEEP_STEPS.find((m) => m * 60000 > left + 1000);
  if (next == null) { cancelSleep(); return null; }
  startSleep(next);
  return next;
}

/** 메뉴 글자 — '자동 종료' 또는 '자동 종료 · 23분 남음'. */
export function sleepLabel(now = Date.now()) {
  const left = sleepRemaining(now);
  if (!left) return '자동 종료';
  const min = Math.ceil(left / 60000);
  return `자동 종료 · ${min}분 남음`;
}
