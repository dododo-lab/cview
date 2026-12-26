// 업데이트 확인 — 앱 메뉴 "업데이트 확인…" 시트와 설정 › 정보 › 업데이트 줄이 같이 쓴다.
// 피드는 내부 업데이트 서버(Tailscale 내부망)의 latest.json 하나 — 배포 빌드에 넣은 주소, CVIEW_UPDATE_URL 로 바꿀 수 있음.
// 주소가 없는 개발 빌드는 백엔드 `update_check` 가 확인하지 않는다는 오류를 돌려준다(공개 GitHub·cv.dododo.app 예비 피드 없음).
// 설치는 백엔드 `update_install` — 받기·SHA-256·서명 확인·교체·재실행까지 하고 앱이 끝난다. macOS 는 Homebrew, Windows 는 winget 으로
// 하고, 도구가 없거나 준비되지 않았으면 앱이 직접 한다(updateManager 가 어느 쪽인지 알려 준다).
import { api, listen } from './api.js';
import { esc } from './dom.js';
import { noteSaveDirs } from './platform.js';
import { setCommerceEnabled } from './support.js';
import { confirmDialog } from './confirm.js';

let last = null; // 마지막 확인 결과 — 설정 화면을 다시 그려도 남긴다
let appInfo = null;

/** "0.1.1 (빌드 3)" — 빌드 번호가 없거나 0 이면 버전만. */
export function versionText(info) {
  return info.build && info.build !== '0' ? `${info.version} (빌드 ${info.build})` : info.version;
}

/** 앱 정보({ version, build, os, arch, dataDir }) — 한 번 받아 둔다. 앱 밖이면 null. */
export async function currentAppInfo() {
  if (!appInfo) {
    try {
      appInfo = await api.appInfo();
      noteSaveDirs(appInfo);
      if (appInfo && appInfo.publicEdition) setCommerceEnabled(false);
    } catch { return null; }
  }
  return appInfo;
}

/** 지금 앱 버전("0.1.20 (빌드 20)"). 앱 밖이면 null. */
export async function currentVersionText() {
  const info = await currentAppInfo();
  return info ? versionText(info) : null;
}

export function lastUpdateResult() { return last; }

/** 피드를 확인한다. 실패하면 던진다. */
/** @param {{ quiet?: boolean }} [opts] quiet — 자동(조용한) 확인. 그사이 자동 확인을 끄면 사이드바 줄을 다시 띄우지 않는다. */
export async function checkForUpdate({ quiet = false } = {}) {
  last = await api.updateCheck();
  // 사이드바 "새 버전" 줄(update-notify.js)이 수동 확인 결과도 따라가게 알린다.
  window.dispatchEvent(new CustomEvent('cview:update-result', { detail: { quiet } }));
  return last;
}

/** 결과 한 줄 — 설정 줄의 작은 글씨·시트 제목 아래에 쓴다. */
export function updateSummary(u) {
  if (!u.latest) return `현재 ${u.current} · 공개된 릴리스가 없습니다`;
  if (u.newer) return `새 버전 ${u.latest} 이 있습니다 (현재 ${u.current})`;
  return `최신 버전입니다 (${u.current})`;
}

/** 다운로드 단추를 열 주소 — 이 플랫폼 설치 파일, 없으면 릴리스 페이지. */
export function downloadTarget(u) {
  return u.downloadUrl || u.url || null;
}

export function openDownload(u) {
  const target = downloadTarget(u);
  return target ? api.openExternal(target) : Promise.resolve();
}

function sizeText(bytes) {
  if (!(bytes > 0)) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)}MB` : `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

export function dateText(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' }) : '';
}

/** 시트 본문 — 버전 표와 릴리스 설명. */
export function updateDetailHtml(u, currentText = null) {
  const rows = [['현재 버전', currentText || u.current]];
  if (u.latest) rows.push(['최신 버전', u.latest]);
  const date = dateText(u.publishedAt);
  if (date) rows.push(['게시일', date]);
  if (u.newer && u.downloadName) rows.push(['설치 파일', `${u.downloadName}${u.downloadSize ? ` · ${sizeText(u.downloadSize)}` : ''}`]);
  const notes = u.newer && u.notes && u.notes.trim() ? `<pre class="update-notes">${esc(u.notes.trim())}</pre>` : '';
  // 서명을 확인하지 못한 피드 — 업데이트 서버가 바뀌었을 수 있어 직접 받기 전에 알린다(자동 설치는 이미 막혀 있다).
  const unsigned = u.newer && u.signed === false
    ? '<p class="update-unsigned muted small">이 릴리스의 서명을 확인하지 못했습니다. 받은 파일이 CView 공식 릴리스인지 확인한 뒤 설치해 주세요.</p>'
    : '';
  return `<p class="update-summary${u.newer ? ' is-new' : ''}">${esc(updateSummary(u))}</p>${unsigned}
    <dl class="update-facts">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>${notes}`;
}

/** 앱 안에서 받아 설치할 수 있는 결과인가(새 버전 · 지원 OS · 피드에 SHA-256). */
export function canInstall(u) {
  return Boolean(u && u.newer && u.autoInstall);
}

/** winget 으로 설치할 때 사용자가 할 일. */
const SMARTSCREEN = '업데이트할 때 \'Windows의 PC 보호\' 창이 뜨면 \'추가 정보\', \'실행\'을 차례로 눌러 주세요';
/** 설치 도구 이름과 조사. */
const MANAGERS = { homebrew: ['Homebrew', '로'], winget: ['winget', '으로'] };
let manager = null; // 한 번 알아 둔 설치 도구(약속) — 도구를 실행해 보는 일이라 화면마다 다시 묻지 않는다

/** 이 기기의 설치 도구. 알 수 없으면(앱 밖·예전 셸) 직접 설치로 본다. */
export function updateManager() {
  manager ||= api.updateManager().catch(() => { manager = null; return null; }).then((m) => m || { manager: null, ready: false });
  return manager;
}

/**
 * 설치 방법 바꾸기 — 도구(on) 또는 앱이 직접. winget 은 처음 한 번 관리자 승인을 받는다. 저장된 설정을 돌려주고, 실패하면 던진다.
 */
export async function chooseUpdateManager(on) {
  if (on) await api.updateManagerSetup();
  const settings = await api.settingsUpdate('general', { updateWithManager: on });
  manager = null;
  return settings;
}

/** 어떻게 설치하는지 — 업데이트 시트와 설정 › 정보. winget 은 미서명 설치 파일이라 업데이트할 때마다 보안 확인 창이 뜬다. */
export function methodText(m) {
  const [name, josa] = MANAGERS[m?.manager] || [];
  if (!name || !m.ready) return 'CView가 직접 받아 설치합니다';
  return `${name}${josa} 설치합니다${m.manager === 'winget' ? `. ${SMARTSCREEN}` : ''}`;
}

/** 다른 방법으로 바꾸는 단추 이름과, winget 으로 바꾸기 전에 알아야 할 것. 도구가 없으면 null. */
export function methodSwitch(m) {
  const [name, josa] = MANAGERS[m?.manager] || [];
  if (!name) return null;
  if (m.ready) return { on: false, label: '직접 설치로 바꾸기', hint: '' };
  return {
    on: true,
    label: `${name}${josa} 바꾸기`,
    hint: m.manager === 'winget' ? `. winget으로 바꾸면 처음 한 번 Windows 관리자 승인이 필요합니다. ${SMARTSCREEN}` : '',
  };
}

let playing = () => false;
/** 지금 재생 중인지 아는 함수(app.js 가 넣는다). */
export function setPlayingProbe(fn) { playing = fn; }
export function isPlayingNow() { return Boolean(playing()); }

/** 설치하면 끊기는 것들의 이름. */
async function interrupted() {
  let busy = null;
  try { busy = await api.updateBusy(); } catch { /* 앱 밖·예전 셸 */ }
  return [busy?.recording && '녹화', busy?.downloads > 0 && `다운로드 ${busy.downloads}개`, isPlayingNow() && '재생 중인 방송'].filter(Boolean);
}

/**
 * 설치하기 전에 — 녹화·다운로드·재생이 끊기면 묻는다. 그만두면 null, 아니면 installUpdate 에 넘길 { confirmed }.
 */
export async function confirmInstall() {
  const cut = await interrupted();
  if (!cut.length) return { confirmed: false };
  const ok = await confirmDialog({
    title: '지금 업데이트할까요?',
    facts: [['끊기는 것', cut.join(' · ')], ['설치 뒤', 'CView를 자동으로 다시 엽니다']],
    confirmLabel: '업데이트',
  });
  return ok ? { confirmed: true } : null;
}

const PHASE_TEXT = {
  adopt: 'Homebrew를 준비하는 중…',
  fetch: 'Homebrew로 새 버전을 받는 중…',
  homebrew: 'Homebrew로 설치하는 중…',
  winget: 'winget으로 설치하는 중… \'Windows의 PC 보호\' 창이 뜨면 \'추가 정보\', \'실행\'을 차례로 눌러 주세요',
  download: '설치 파일을 받는 중',
  verify: '서명과 SHA-256 을 확인하는 중…',
  install: '새 버전으로 바꾸는 중…',
  restart: '설치를 마쳤습니다 — CView 를 다시 시작합니다…',
};

/** 진행 이벤트 → 한 줄 문구와 비율(0~1, 모르면 null). */
export function progressState(p) {
  if (p.phase === 'download') {
    const ratio = p.total > 0 ? Math.min(1, p.received / p.total) : null;
    const size = p.total > 0 ? ` ${sizeText(p.received) || '0KB'} / ${sizeText(p.total)}` : '';
    return { text: `${PHASE_TEXT.download}…${size}`, ratio };
  }
  return { text: PHASE_TEXT[p.phase] || '업데이트하는 중…', ratio: p.phase === 'verify' ? 1 : null };
}

let installing = null;
// [54차 D] 진행 표시 구독자와 마지막 진행 — 설치 중 시트를 닫았다 다시 열어 누르면 예전엔 첫 시트(떨어져 나감)에만 진행이 갔고
//   새 시트의 막대는 0 에 머물렀다. 다시 부른 쪽도 구독하고 마지막 값을 바로 받는다.
let progressSubs = new Set();
let lastProgress = null;

/**
 * 업데이트를 받아 설치한다. onProgress({text, ratio}) 로 진행을 알린다.
 * 성공하면 앱이 곧 다시 시작된다. 실패하면 던진다(설치 전 상태 그대로).
 */
export function installUpdate(onProgress, { direct = false, confirmed = false } = {}) {
  progressSubs.add(onProgress);
  if (installing) {
    if (lastProgress) onProgress(lastProgress);
    return installing;
  }
  const emit = (st) => {
    lastProgress = st;
    for (const f of progressSubs) { try { f(st); } catch { /* 한 표시의 오류가 다른 표시를 막지 않게 */ } }
  };
  installing = (async () => {
    const unlisten = await listen('update://progress', (p) => emit(progressState(p)));
    try {
      emit({ text: '업데이트 서버를 확인하는 중…', ratio: null });
      return await api.updateInstall({ direct, confirmed });
    } finally { unlisten(); }
  })().finally(() => { installing = null; progressSubs = new Set(); lastProgress = null; });
  return installing;
}

/** 시트·설정에 넣는 진행 막대. */
export function progressHtml() {
  return '<div class="update-progress"><div class="update-progress-bar" role="progressbar" aria-label="업데이트 진행" aria-valuemin="0" aria-valuemax="100"><i></i></div><p class="update-progress-text muted small"></p></div>';
}

export function renderProgress(root, { text, ratio }) {
  const bar = root.querySelector('.update-progress-bar');
  const label = root.querySelector('.update-progress-text');
  if (bar) {
    const fill = bar.querySelector('i');
    // 불확정(가득 참)에서 첫 확정 값으로 넘어갈 때는 줄어드는 전환 없이 바로 그 값에서 시작한다(감사 0130-css01)
    // [55차 D] 모션 절약이면 CSS 가 전환을 끈다(app.css) — 전환을 껐다 켜려는 너비 읽기(강제 레이아웃)를 하지 않는다
    const reduced = document.documentElement.dataset.motion === 'reduced' || Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    const jump = ratio != null && bar.classList.contains('indeterminate') && !reduced;
    if (jump) fill.style.transition = 'none';
    bar.classList.toggle('indeterminate', ratio == null);
    // [55차 D] 같은 값이면 쓰지 않는다 — 받기 100%·마지막 동기화·검증 시작이 같은 위치를 세 번 썼다
    const tf = `scaleX(${ratio == null ? 1 : ratio})`;
    if (fill.style.transform !== tf) fill.style.transform = tf;
    if (jump) { void fill.offsetWidth; fill.style.transition = ''; }
    // 화면 읽기 프로그램용 진행률 — 모르면(받기 전·설치 중) 값을 빼 '진행 중'으로만 알린다.
    if (ratio == null) bar.removeAttribute('aria-valuenow');
    else { const now = String(Math.round(ratio * 100)); if (bar.getAttribute('aria-valuenow') !== now) bar.setAttribute('aria-valuenow', now); }
  }
  if (label && label.textContent !== text) label.textContent = text;
}
