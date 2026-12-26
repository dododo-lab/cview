// 새 버전 알림 — 실행 직후와 몇 시간마다 업데이트 서버를 조용히 확인하고, 새 버전이 있으면 앱 안에서 알린다.
// · 사이드바 아래(계정 위)에 "새 버전" 줄이 남는다 — 누르면 업데이트 확인 시트(설치 단추).
// · 버전마다 한 번 알림(토스트, 앱이 뒤에 있으면 시스템 알림). 창을 띄우거나 포커스를 가져가지 않는다.
// · 설정 › 정보 › "자동으로 업데이트 확인"(general.autoCheckUpdates)을 끄면 확인도 알림도 하지 않는다.
// · "자동으로 설치"(general.autoInstallUpdates)가 켜져 있으면 새 버전을 미리 받아 두고, 다음에 앱을 열 때 설치한다. 쓰는 도중에 스스로
//   다시 시작하지 않는다 — 앱을 끌 때 하지 않는 것은 로그아웃·재부팅과 겹치면 앱을 바꾸다 끊길 수 있어서다.
// 확인 결과는 update-check.js 와 같이 써서 설정 › 정보 › 업데이트 줄에도 바로 보인다.
import { api, isTauri } from './api.js';
import { toast, esc } from './dom.js';
import { dataSaverActive } from './data-saver.js';
import { canInstall, checkForUpdate, currentAppInfo, isPlayingNow, lastUpdateResult, setPlayingProbe } from './update-check.js';

const FIRST_DELAY_MS = 15_000; // 실행 직후 화면·방송 로딩과 겹치지 않게 조금 늦게
const INTERVAL_MS = 6 * 60 * 60 * 1000; // 6시간마다
const RETRY_MS = 30 * 60 * 1000; // 실패하면 30분 뒤 다시
const TOGGLE_DELAY_MS = 1_500; // 자동 확인을 켠 직후 — 토글을 여러 번 눌러도 한 번만
const NOTIFIED_KEY = 'cview.updateNotified'; // 알림을 띄운 버전 — 같은 버전은 다시 띄우지 않는다
const READY_KEY = 'cview.updateReady'; // 미리 받아 둔 버전 — 다음 실행 때 설치한다
const TRIED_KEY = 'cview.updateTried'; // 실행할 때 자동으로 설치해 본 버전 — 실패해도 켤 때마다 되풀이하지 않는다
const LAUNCH_DELAY_MS = 2_000; // 앱을 연 뒤 딥 링크·이어 보기가 자리 잡을 틈
const HIDDEN_KEY = 'cview.updatePillHidden'; // 사이드바 줄을 닫은 버전

let timer = null;
let lastCheckAt = 0;
let checking = false;
let autoOn = null; // 마지막으로 본 "자동으로 업데이트 확인" 값(모르면 null)
let onOpen = () => {};

function readKey(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeKey(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 저장 못 해도 이번 실행 동안은 동작 */ }
}

async function autoCheckEnabled() {
  try {
    const s = await api.settingsGet();
    return s?.general?.autoCheckUpdates !== false;
  } catch { return true; }
}

function forget(...keys) {
  for (const k of keys) { try { localStorage.removeItem(k); } catch { /* 무시 */ } }
}

/** 자동으로 설치할까 — 자동 확인이 꺼져 있으면 하지 않는다. 설정을 읽지 못하면 하지 않는다. */
async function autoInstallEnabled() {
  try {
    const g = (await api.settingsGet())?.general;
    return g?.autoCheckUpdates !== false && g?.autoInstallUpdates !== false;
  } catch { return false; }
}

/** 새 버전을 조용히 받아 둔다. 실패하면 다음 확인 때 다시 한다. 데이터 절약 중(핫스팟 등)이면 받지 않는다. */
async function prepare(u) {
  if (!canInstall(u) || dataSaverActive() || [readKey(READY_KEY), readKey(TRIED_KEY)].includes(u.latest) || !(await autoInstallEnabled())) return;
  try {
    writeKey(READY_KEY, await api.updatePrepare());
    renderUpdatePill();
  } catch { /* 다음 주기에 */ }
}

/** 앱을 연 직후 — 받아 둔 새 버전을 설치하거나, 지난 설치의 결과를 알린다. */
async function installAtLaunch({ showLaunch, openedByLink }) {
  const ready = readKey(READY_KEY);
  if (!ready) return;
  const info = await currentAppInfo();
  if (!info) return;
  if (info.version === ready) {
    forget(READY_KEY, TRIED_KEY);
    toast(`CView ${ready} 버전으로 업데이트했습니다`, 5000);
    return;
  }
  if (readKey(TRIED_KEY) === ready) {
    forget(READY_KEY);
    toast('지난번 업데이트를 마치지 못했습니다', 10000, { label: '업데이트', run: () => onOpen() });
    return;
  }
  const blocked = () => openedByLink() || isPlayingNow() || document.querySelector('.sheet-scrim');
  if (blocked() || !(await autoInstallEnabled())) return;
  let u;
  try { u = await checkForUpdate({ quiet: true }); } catch { return; } // 내부망 밖 — 다음 실행 때
  if (!u.newer) { forget(READY_KEY); return; }
  if (!canInstall(u) || readKey(TRIED_KEY) === u.latest || blocked()) return;
  showLaunch(u, { onStart: () => { writeKey(READY_KEY, u.latest); writeKey(TRIED_KEY, u.latest); } });
}

async function notificationsEnabled() {
  try {
    const s = await api.settingsGet();
    return s?.general?.notificationsEnabled !== false;
  } catch { return false; }
}

const PILL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>';

/** 사이드바 "새 버전" 줄 — 새 버전이 있고 사용자가 그 버전 줄을 닫지 않았으면 보인다. */
export function renderUpdatePill(u = lastUpdateResult()) {
  const pill = document.getElementById('update-pill');
  if (!pill) return;
  const show = Boolean(u && u.newer && u.latest && readKey(HIDDEN_KEY) !== u.latest);
  pill.hidden = !show;
  if (!show) return;
  // [59차] 같은 버전이면 다시 쓰지 않는다 — 키보드로 줄을 눌러 연 업데이트 시트가 곧바로 확인하면 결과 알림이 줄을 새로 써
  //   시트가 돌려줄 초점(원래 단추)이 떨어져 나갔고, 시트를 닫으면 초점이 body 로 떨어졌다.
  const hint = readKey(READY_KEY) === u.latest ? '받아 둠 · 다시 열면 설치' : '눌러서 업데이트';
  if (pill.dataset.version === u.latest && pill.firstElementChild) {
    const small = pill.querySelector('.update-pill-text small');
    if (small && small.textContent !== hint) small.textContent = hint;
    return;
  }
  pill.dataset.version = u.latest;
  pill.innerHTML = `<button class="update-pill-main" type="button" data-tip="새 버전 ${esc(u.latest)} — 눌러서 업데이트" aria-label="새 버전 ${esc(u.latest)} 업데이트"><span class="update-pill-icon">${PILL_ICON}<i class="update-pill-dot"></i></span>
    <span class="update-pill-text nav-label"><b>새 버전 ${esc(u.latest)}</b><small>${hint}</small></span></button>
    <button class="update-pill-close" type="button" title="이 버전 알림 숨기기" aria-label="이 버전 알림 숨기기">✕</button>`;
}

// [55차 D] 숨은 창에서 알게 된 새 버전 — 토스트는 창이 다시 보일 때 띄운다(예전엔 숨은 동안 10초 수명을 다 써 복귀 뒤엔 없었다)
let pendingToast = null;
function showUpdateToast(version) {
  toast(`새 버전 ${version} 이 나왔습니다`, 10000, { label: '업데이트', run: () => onOpen() });
}

function announce(u) {
  if (!u || !u.newer || !u.latest) return;
  if (readKey(NOTIFIED_KEY) === u.latest) return;
  writeKey(NOTIFIED_KEY, u.latest);
  if (document.hidden) pendingToast = u.latest;
  else showUpdateToast(u.latest);
  // 앱이 뒤에 있으면(다른 앱을 보는 중) 시스템 알림도 — 알림만 뜨고 창은 앞으로 오지 않는다.
  if (document.hidden || !document.hasFocus()) {
    notificationsEnabled().then((on) => {
      if (on) api.notifySend('CView 업데이트', `새 버전 ${u.latest} 을 설치할 수 있습니다 — 설정 › 정보에서 업데이트하세요`).catch(() => {});
    });
  }
}

/** 조용히 한 번 확인한다. 실패해도 알리지 않는다(다음 주기에 다시). */
export async function checkQuietly({ force = false } = {}) {
  if (checking) return;
  if (!force && !(await autoCheckEnabled())) { schedule(INTERVAL_MS); return; }
  checking = true;
  let ok = false;
  try {
    const u = await checkForUpdate({ quiet: !force });
    ok = true;
    lastCheckAt = Date.now();
    // 확인하는 동안 자동 확인을 껐으면 알리지 않는다(결과는 설정 › 정보 줄에만).
    if (!force && autoOn === false) return;
    renderUpdatePill(u);
    announce(u);
    prepare(u);
  } catch { /* 네트워크 없음 등 — 조용히 넘어간다 */ } finally {
    checking = false;
    schedule(ok ? INTERVAL_MS : RETRY_MS);
  }
}

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(() => checkQuietly(), ms);
}

/**
 * 앱 시작 때 한 번 부른다. openUpdate 는 줄·토스트를 누르면 여는 업데이트 확인 시트.
 * showLaunch 는 받아 둔 버전을 설치하는 시트, isPlaying 은 지금 재생 중인지, openedByLink 는 링크로 열렸는지.
 * 보조 창(플레이어·채팅 창)에서는 부르지 않는다 — 알림이 창마다 겹치지 않게.
 */
export function installUpdateNotifier(openUpdate, { showLaunch = null, isPlaying = () => false, openedByLink = () => false } = {}) {
  if (!isTauri) return;
  onOpen = openUpdate;
  setPlayingProbe(isPlaying);
  if (showLaunch) setTimeout(() => installAtLaunch({ showLaunch, openedByLink }), LAUNCH_DELAY_MS);
  const pill = document.getElementById('update-pill');
  if (pill) {
    pill.addEventListener('click', (e) => {
      if (e.target.closest('.update-pill-close')) {
        const u = lastUpdateResult();
        if (u && u.latest) writeKey(HIDDEN_KEY, u.latest);
        // 키보드로 닫으면 초점을 바로 아래 계정 칸으로 — 예전엔 숨은 ✕ 에 남았다가 body 로 떨어져 다음 Tab 이 문서 처음부터였다.
        const had = pill.contains(document.activeElement);
        pill.hidden = true;
        if (had) document.querySelector('#account button')?.focus({ preventScroll: true });
        return;
      }
      if (e.target.closest('.update-pill-main')) onOpen();
    });
  }
  // 수동 확인(메뉴·설정)으로 결과가 바뀌어도 줄을 맞춘다.
  // 자동 확인이 끝나기 전에 자동 확인을 껐으면 그 결과로 줄을 되살리지 않는다(40차) — 끌 때 내린 줄이 다시 떴다.
  window.addEventListener('cview:update-result', (e) => { if (e.detail?.quiet && autoOn === false) return; renderUpdatePill(); });
  // 잠자기에서 깨어나 오래 지났으면(타이머가 밀렸으면) 창이 다시 보일 때 확인한다.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && pendingToast) {
      const v = pendingToast;
      pendingToast = null;
      const cur = lastUpdateResult();
      if (cur && cur.newer && cur.latest === v) showUpdateToast(v);
    }
    if (!document.hidden && lastCheckAt && Date.now() - lastCheckAt > INTERVAL_MS) checkQuietly();
  });
  // 설정 › 정보 › "자동으로 업데이트 확인"을 바꾸면 바로 따른다 — 켜면 곧 확인(꺼진 채 시작했으면
  // 다음 확인이 6시간 뒤로 잡혀 있다), 끄면 예약한 확인을 멈추고 "새 버전" 줄을 내린다.
  window.addEventListener('cview:settings-changed', (e) => {
    const d = e.detail || {};
    if (!(d.domain === 'all' || (d.domain === 'general' && d.key === 'autoCheckUpdates'))) return;
    const on = d.settings?.general?.autoCheckUpdates !== false;
    if (on === autoOn) return;
    autoOn = on;
    if (on) schedule(TOGGLE_DELAY_MS);
    else {
      clearTimeout(timer);
      if (pill) pill.hidden = true;
    }
  });
  autoCheckEnabled().then((on) => { autoOn = on; });
  schedule(FIRST_DELAY_MS);
}
