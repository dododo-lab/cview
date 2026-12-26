// 다운로드 — 원본 VideoDownloadButton / VideoDownloadViews / DownloadsLibraryView.
// VOD-06 다시보기·클립 받기(진행률·취소·다시 시도), VOD-07 보관함 "다운로드" 탭(진행 중/완료, 끝난 항목 지우기, 폴더 열기).
import { api, listen, Events } from './api.js';
import { esc, toast, keepFocus } from './dom.js';
import { emptyState, friendlyError } from './cards.js';
import { relativeDate } from './channel.js';
import { bytesText } from './stats.js';
import { armConfirm, isArmed } from './confirm.js';
import { REVEAL_LABEL } from './platform.js';

const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

const STATE_LABEL = {
  queued: '대기 중', preparing: '주소 확인 중', downloading: '받는 중', assembling: '합치는 중',
  completed: '완료', failed: '실패', cancelled: '취소함',
};

// ── 받기 속도·남은 시간 ──
/** 속도 지수이동평균 비율 — 새 표본의 몫. 클수록 빨리 따라가고 덜 매끄럽다. */
export const RATE_ALPHA = 0.3;
/** 이보다 짧은 간격의 표본은 버린다(같은 틱에 몰려 온 갱신이 속도를 튀게 한다). */
const RATE_MIN_GAP_MS = 250;

/**
 * 받기 속도 한 걸음 — prev(없으면 처음) 와 이번 { bytes, progress } 로 { at, bytes, progress, bps, pps } 를 돌려준다.
 * bps — 초당 바이트, pps — 초당 진행률(0~1). 둘 다 지수이동평균이고 첫 표본에는 null. 받은 양이 줄면(다시 받기) 새로 센다.
 * 순수 함수.
 */
export function rateStep(prev, { bytes = 0, progress = 0 } = {}, now = Date.now(), alpha = RATE_ALPHA) {
  const b = Math.max(0, Number(bytes) || 0);
  const p = Math.min(1, Math.max(0, Number(progress) || 0));
  if (!prev || b < prev.bytes || p < prev.progress - 1e-9) return { at: now, bytes: b, progress: p, bps: null, pps: null };
  const dt = (now - prev.at) / 1000;
  // 벽시계가 뒤로 갔으면(시계 맞춤) 이 표본을 새 기준으로 삼고 속도는 그대로 — 예전엔 음수 간격을 '250ms 미만'으로 보고
  // 옛 기준을 계속 돌려줘, 시계가 그 시각을 다시 지날 때까지 속도·남은 시간이 멈췄다(40차 T-X29).
  if (dt < 0) return { at: now, bytes: b, progress: p, bps: prev.bps, pps: prev.pps };
  if (!(dt * 1000 >= RATE_MIN_GAP_MS)) return prev;
  const ema = (old, inst) => (old == null ? inst : old + alpha * (inst - old));
  return { at: now, bytes: b, progress: p, bps: ema(prev.bps, (b - prev.bytes) / dt), pps: ema(prev.pps, (p - prev.progress) / dt) };
}

/** 초당 바이트 → "3.2MB/s" · "850KB/s". 순수 함수. */
export function speedText(bps) {
  const v = Number(bps) || 0;
  if (v < 1024) return `${Math.round(v)}B/s`;
  if (v < 1048576) return `${Math.round(v / 1024)}KB/s`;
  const mb = v / 1048576;
  return mb < 1024 ? `${mb < 10 ? mb.toFixed(1) : Math.round(mb)}MB/s` : `${(mb / 1024).toFixed(1)}GB/s`;
}

/** 남은 초 → "약 4분 남음" · "약 1시간 5분 남음" · "곧 끝남". 모르면 ''. 순수 함수. */
export function remainText(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  if (sec < 45) return '곧 끝남';
  const m = Math.ceil(sec / 60);
  if (m < 60) return `약 ${m}분 남음`;
  const h = Math.floor(m / 60);
  return h >= 48 ? '' : `약 ${h}시간${m % 60 ? ` ${m % 60}분` : ''} 남음`;
}

/** 속도·남은 시간 글 — "3.2MB/s · 약 4분 남음". 남은 시간은 진행률 변화율로(전체 크기를 모르는 받기도 된다). 순수 함수. */
export function rateText(rate) {
  if (!rate || rate.bps == null) return '';
  const speed = rate.bps > 0 ? speedText(rate.bps) : '';
  const remain = rate.pps > 0 ? remainText((1 - rate.progress) / rate.pps) : '';
  return [speed, remain].filter(Boolean).join(' · ');
}

/** 작업 ID → rateStep 상태(받는 중인 작업만). */
const rates = new Map();
function trackRates(jobs, now = Date.now()) {
  const alive = new Set();
  for (const j of jobs) {
    if (j.state !== 'downloading') continue;
    alive.add(j.id);
    rates.set(j.id, rateStep(rates.get(j.id), j, now));
  }
  for (const id of rates.keys()) if (!alive.has(id)) rates.delete(id);
}

// 완료·실패 시스템 알림은 메인 창에서만 — 보조 창(?w=…)도 app.js → media.js 로 이 모듈을 불러 같은 이벤트를 받는다.
const MAIN_WINDOW = !new URLSearchParams(location.search).get('w');
/** 창이 가려졌거나 앞에 없으면 시스템 알림도 — 토스트만으로는 다른 앱을 쓰는 동안 놓쳤다. */
function notifyIfAway(title, body) {
  if (!MAIN_WINDOW) return;
  if (document.visibilityState !== 'hidden' && document.hasFocus()) return;
  api.notifySend(title, body).catch(() => {});
}

let latest = null;
/** 목록 갱신 순번 — 이벤트·시작 응답마다 올린다. 보관함 탭이 첫 목록을 받는 사이에 온 갱신을 알아본다(40차 T-X02). */
let updateSeq = 0;
const subscribers = new Set();
listen(Events.downloadUpdate, (d) => {
  const before = new Map((latest?.jobs || []).map((j) => [j.id, j.state]));
  latest = d;
  updateSeq += 1;
  trackRates(d.jobs);
  // [66차] 완료·실패 토스트는 메인 창과 앞에 있는 보조 창에서만 — 예전엔 이 모듈을 부르는 모든 창(플레이어·채팅·통계)에 같은
  //   토스트가 떴고, 두 창에서 '다시 시도'를 누르면 받기가 두 번 나가 하나는 '이미 받는 중' 오류였다.
  const shout = MAIN_WINDOW || document.hasFocus();
  for (const j of d.jobs) {
    const prev = before.get(j.id);
    if (prev && prev !== j.state && j.state === 'completed') {
      if (shout) toast(`받기 완료 — ${j.title}`, 6000, { label: REVEAL_LABEL, run: () => api.revealPath(j.filePath).catch(() => {}) });
      notifyIfAway('받기 완료', j.title);
    } else if (prev && prev !== j.state && j.state === 'failed') {
      // 실패 알림에서 바로 다시 받는다(예전엔 보관함 › 다운로드까지 가야 했다).
      if (shout) toast(`받기 실패 — ${j.title}${j.error ? `: ${j.error}` : ''}`, 8000, { label: '다시 받기', run: () => startDownload(j.kind, j.target, j.title, j.channelName) });
      notifyIfAway('받기 실패', `${j.title}${j.error ? ` — ${j.error}` : ''}`);
    }
  }
  for (const fn of subscribers) fn(d);
}).catch(() => {});

/** 다운로드 시작(버튼에서). */
// [65차] 같은 영상의 받기 요청이 가는 동안 다시 누른 것은 버린다 — 다시보기·클립 '받기'·다운로드 '다시 시도'를 연타하면
//   두 번째가 Rust 의 '이미 받는 중입니다' 오류를 받아 '받기를 시작했습니다' 알림이 바로 오류로 바뀌었다.
const startingDownloads = new Set();

export async function startDownload(kind, target, title, channelName, opts = {}) {
  const key = `${kind}:${target}`;
  if (startingDownloads.has(key)) return false;
  startingDownloads.add(key);
  try { return await startDownloadOnce(kind, target, title, channelName, opts); } finally { startingDownloads.delete(key); }
}

/** 보관함 › 다운로드로 — 메인 창이면 바로, 보조 창이면 메인 창을 열어. */
function openDownloadsTab() {
  if (MAIN_WINDOW) window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'library', params: { tab: 'downloads' } } }));
  else api.trayControl({ kind: 'open-route', route: 'library', params: { tab: 'downloads' } }).catch(() => {});
}

async function startDownloadOnce(kind, target, title, channelName, { quiet = false, again = false } = {}) {
  // [66차] 이미 받는 중인 같은 영상 — 예전엔 시작 알림이 걷힌 뒤 다시 누르면 Rust 오류 '이미 받는 중입니다'가 오류 토스트로 떴다.
  //   어디서 볼 수 있는지 안내로 바꾼다.
  const running = (latest?.jobs || []).find((j) => j.kind === kind && String(j.target) === String(target) && ACTIVE_STATES.includes(j.state));
  if (running) {
    if (!quiet) toast('이미 받는 중입니다 — 보관함 › 다운로드에서 볼 수 있습니다', 3500, { label: '열기', run: openDownloadsTab });
    return false;
  }
  // 이미 받아 둔 같은 영상 — 예전엔 받는 중인 것만 막아, 다 받은 영상을 다시 누르면 확인 없이 한 번 더 받았다(같은 파일이 둘).
  //   알리고, 정말 다시 받을 때만 '그래도 다시 받기'로 받는다. 목록을 아직 받지 않은 창이면 한 번 묻는다.
  if (!again && !quiet) {
    let jobs = latest?.jobs;
    if (!jobs) { try { jobs = (await api.downloadList())?.jobs; } catch { jobs = null; } }
    const done = (jobs || []).find((j) => j.kind === kind && String(j.target) === String(target) && j.state === 'completed' && j.filePath);
    if (done) {
      toast('이미 받은 영상입니다 — 보관함 › 다운로드에 있습니다', 4500, { label: '그래도 다시 받기', run: () => startDownload(kind, target, title, channelName, { again: true }) });
      return false;
    }
  }
  try {
    const seq0 = updateSeq;
    const res = await api.downloadStart(kind, String(target), title || null, channelName || null);
    if (updateSeq === seq0) {
      latest = res;
      updateSeq += 1;
      trackRates(res.jobs || []);
      for (const fn of subscribers) fn(latest);
    }
    if (quiet) return true;
    toast('받기를 시작했습니다 — 보관함 › 다운로드에서 볼 수 있습니다', 3500, { label: '열기', run: openDownloadsTab });
    return true;
  } catch (e) {
    toast(friendlyError(e));
    return false;
  }
}

/** 작업 줄의 상태 글 — 받는 중은 %·용량·속도·남은 시간, 합치는 중은 받은 용량(예전엔 합치는 동안 용량이 사라졌다). */
/** 길이를 모르는 받기(Content-Length 없는 MP4) — 진행률 없이 바이트만 온다(39차 B-PLAY06). %·남은 시간 대신 받은 양만 보인다. */
// [55차 D] 첫 바이트 전(0 B)도 모르는 것으로 — 예전엔 '준비 중'의 움직이는 막대가 '받는 중' 첫 이벤트에서 빈 0% 막대로 바뀌었다가 되돌아왔다
function lengthUnknown(j) {
  return j.state === 'downloading' && !((j.progress || 0) > 0);
}

function jobStatusText(j) {
  const pct = Math.round((j.progress || 0) * 100);
  const unknown = lengthUnknown(j);
  const rate = j.state === 'downloading' ? rateText(rates.get(j.id)) : '';
  const detail = j.state === 'downloading' ? `${unknown ? '' : ` · ${pct}%`} · ${bytesText(j.bytes)}${rate ? ` · ${rate}` : ''}` : (j.state === 'assembling' && j.bytes ? ` · ${bytesText(j.bytes)}` : '');
  return `${j.channelName ? `${j.channelName} · ` : ''}${STATE_LABEL[j.state] || j.state}${detail}${j.error ? ` · ${j.error}` : ''}`;
}

function jobRow(j) {
  const pct = Math.round((j.progress || 0) * 100);
  const active = ACTIVE_STATES.includes(j.state);
  // 합치는 중은 끝을 알 수 없어 움직이는 막대로(받기 진행률 100% 에 멈춰 보였다)
  // 대기 행은 받는 중이 아니라 움직이지 않는 빈 막대로 둔다 — 대기 수만큼 무한 반복 애니메이션이 돌았다(감사 0420-css02)
  const indeterminate = j.state === 'preparing' || j.state === 'assembling' || (j.state !== 'queued' && lengthUnknown(j));
  return `<div class="dl-row" data-dl-id="${esc(j.id)}">
    <span class="dl-kind">${j.kind === 'clip' ? '클립' : 'VOD'}</span>
    <span class="dl-text"><strong class="ellipsis" title="${esc(j.title)}">${esc(j.title)}</strong>
      <span class="ellipsis dl-status">${esc(jobStatusText(j))}</span>
      ${active ? `<span class="dl-track"><span class="dl-fill${indeterminate ? ' indeterminate' : ''}" style="--p:${pct / 100}"></span></span>` : ''}</span>
    ${active ? `<button class="btn ghost" data-dl="cancel" aria-label="${esc(`${j.title || '제목 없음'} — 받기 취소`)}">취소</button>` : ''}
    ${j.state === 'failed' || j.state === 'cancelled' ? `<button class="btn" data-dl="retry" data-kind="${esc(j.kind)}" data-target="${esc(j.target)}" data-title="${esc(j.title)}" data-channel="${esc(j.channelName || '')}" aria-label="${esc(`${j.title || '제목 없음'} — 다시 받기`)}">다시 받기</button>` : ''}
    ${j.state === 'cancelled' ? `<button class="icon-btn" data-dl="remove" title="목록에서 지우기" aria-label="${esc(`${j.title || '제목 없음'} — 목록에서 지우기`)}">${ICON_CLOSE}</button>` : ''}
    ${j.state === 'completed' && j.filePath ? `<button class="btn" data-dl="reveal" data-path="${esc(j.filePath)}" aria-label="${esc(`${j.title || '제목 없음'} — ${REVEAL_LABEL}`)}">${REVEAL_LABEL}</button>` : ''}
  </div>`;
}

/** 진행 중으로 보는 작업 상태. */
const ACTIVE_STATES = ['queued', 'preparing', 'downloading', 'assembling'];

/**
 * 받은 파일 한 줄. busy — 같은 영상을 지금 다시 받는 중이면 '다시 받기'를 감추고 '다시 받는 중'으로 적는다.
 * 예전엔 실패 기록에서 '다시 받기'를 누른 뒤에도 그 줄의 단추가 남아, 또 누르거나 '실패 모두 다시 받기'를 하면
 * '이미 받는 중입니다' 알림이 줄마다 떴다(모두 다시 받기 개수에도 들어갔다).
 */
function historyRow(h, busy = false) {
  const missing = h.fileStatus === 'missing';
  const [kind, ...rest] = h.id.split('-');
  // [63차] ✕ 의 낭독 이름에 제목 — 예전엔 줄마다 '목록에서 지우기'만 읽혀 Tab 으로 지날 때 어느 파일인지 몰랐다
  return `<div class="dl-row${missing ? ' missing' : ''}" data-dl-id="${esc(h.id)}" data-find="${esc(`${h.title || ''} ${h.channelName || ''}`.toLowerCase())}">
    <span class="dl-kind">${kind === 'clip' ? '클립' : 'VOD'}</span>
    <span class="dl-text"><strong class="ellipsis" title="${esc(h.title)}">${esc(h.title)}</strong>
      <span class="ellipsis">${h.channelName ? `${esc(h.channelName)} · ` : ''}${esc(relativeDate(h.finishedAt))}${h.completed ? (h.fileSize ? ` · ${esc(bytesText(h.fileSize))}` : '') : ` · 실패${h.failureReason ? `: ${esc(h.failureReason)}` : ''}`}${missing ? ' · 파일이 없습니다' : ''}${busy ? ' · 다시 받는 중' : ''}</span></span>
    ${h.completed && !missing && h.filePath ? `<button class="btn" data-dl="reveal" data-path="${esc(h.filePath)}" aria-label="${esc(`${h.title || '제목 없음'} — ${REVEAL_LABEL}`)}">${REVEAL_LABEL}</button><button class="btn ghost" data-dl="open" data-path="${esc(h.filePath)}" aria-label="${esc(`${h.title || '제목 없음'} — 열기`)}">열기</button>` : ''}
    ${(!h.completed || missing) && !busy ? `<button class="btn" data-dl="retry" data-kind="${esc(kind)}" data-target="${esc(rest.join('-'))}" data-title="${esc(h.title)}" data-channel="${esc(h.channelName || '')}" aria-label="${esc(`${h.title || '제목 없음'} — 다시 받기`)}">다시 받기</button>` : ''}
    <button class="icon-btn" data-dl="remove" title="목록에서 지우기(파일은 남김)" aria-label="${esc(`${h.title || '제목 없음'} — 목록에서 지우기(파일은 남김)`)}">${ICON_CLOSE}</button>
  </div>`;
}

/** 보관함 "다운로드" 탭 — 컨테이너를 채우고 갱신을 구독한다. 구독 해제 함수를 돌려준다. */
export async function mountDownloads(container) {
  let shape = '';
  let query = '';
  let pendingFocus = null; // 취소 뒤 단추가 빠질 때 옮길 초점(refocus)
  // 받은 파일 찾기 — 다시 그리지 않고 줄만 숨긴다(입력 칸 초점·커서를 지킨다).
  const applyFind = () => {
    const q = query.trim().toLowerCase();
    let shown = 0;
    const rows = container.querySelectorAll('.dl-history .dl-row');
    for (const row of rows) {
      const hit = !q || (row.dataset.find || '').includes(q);
      row.hidden = !hit;
      if (hit) shown += 1;
    }
    const none = container.querySelector('.dl-find-empty');
    if (none) none.hidden = !(q && rows.length && !shown);
  };
  const render = (d) => {
    // 완료·실패는 기록에도 남으므로 작업 목록에서는 진행 중·취소만 보인다.
    const active = d.jobs.filter((j) => j.state !== 'completed' && j.state !== 'failed');
    const histShown = d.history;
    // 진행만 바뀌었으면(같은 작업·같은 상태·같은 기록) 글과 막대만 고친다 — 예전엔 0.4초마다 목록 전체를 다시 써
    // 진행 막대 전환(transition)이 끊기고 단추가 깜빡였다.
    const next = `${d.folder}|${active.map((j) => `${j.id}:${j.state}`).join(',')}|${histShown.map((h) => `${h.id}:${h.fileStatus}:${h.completed}:${h.fileSize || 0}:${h.finishedAt || ''}:${h.filePath || ''}:${h.failureReason || ''}`).join('\n')}`;
    if (next === shape && container.querySelector('.dl-head')) {
      for (const j of active) {
        const row = container.querySelector(`.dl-row[data-dl-id="${CSS.escape(j.id)}"]`);
        if (!row) continue;
        const status = row.querySelector('.dl-status');
        const text = jobStatusText(j);
        if (status && status.textContent !== text) status.textContent = text;
        // 같은 값이면 쓰지 않는다 — 진행률은 1% 단위라 0.4초 이벤트 대부분이 같은 값이었다(쓰면 style 변경·스타일 무효화).
        const fill = row.querySelector('.dl-fill');
        const p = String(Math.round((j.progress || 0) * 100) / 100);
        if (fill && fill.style.getPropertyValue('--p') !== p) fill.style.setProperty('--p', p);
        // 받는 중에 길이를 모르는 것으로 드러나면(첫 바이트) 움직이는 막대로 — 상태가 같아 목록을 다시 그리지 않는다.
        const unknown = lengthUnknown(j);
        if (fill && j.state === 'downloading' && fill.classList.contains('indeterminate') !== unknown) fill.classList.toggle('indeterminate', unknown);
      }
      return;
    }
    // [69차] 두 번 누르기를 기다리던 '모두 취소'·'끝난 항목 지우기'를 다시 그려도 이어 간다 — 예전엔 상태가 바뀔 때마다
    //   무장이 풀린 새 단추로 바뀌어 두 번째 누름이 다시 무장만 했다
    const armedDl = [...container.querySelectorAll('[data-dl="clear"], [data-dl="cancel-all"]')].find(isArmed)?.dataset.dl;
    shape = next;
    const cancellable = active.filter((j) => ACTIVE_STATES.includes(j.state));
    const busy = new Set(cancellable.map((j) => j.id));
    const redo = histShown.filter((h) => (!h.completed || h.fileStatus === 'missing') && !busy.has(h.id));
    const total = histShown.reduce((n, h) => n + (h.completed && h.fileStatus !== 'missing' ? (h.fileSize || 0) : 0), 0);
    // 진행 이벤트마다 다시 그린다 — 취소·Finder에서 보기에 둔 키보드 초점을 지킨다
    // [메뉴 2차] 받던 내용을 잃는 '모두 취소'는 위험 색으로 구별한다. 자리는 오른쪽 정렬 줄의 맨 앞 그대로 — 끝으로 옮기면 무장된
    //   긴 글자('한 번 더 누르면…')가 바깥 누름에 풀려 줄어들 때 왼쪽 단추들이 누르는 사이 밀려 클릭이 빗나갔다(precision-pass-23 D01).
    //   구역 제목에는 줄 수를 붙인다(검색 구역 제목과 같은 배지).
    keepFocus(container, () => { container.innerHTML = `
      <div class="dl-head"><span class="muted">저장 폴더 · ${esc(d.folder)}${total ? ` · 받은 파일 ${esc(bytesText(total))}` : ''}</span><div class="grow"></div>
        ${cancellable.length >= 2 ? `<button class="btn ghost danger" data-dl="cancel-all">모두 취소 (${cancellable.length})</button>` : ''}
        ${redo.length >= 2 ? `<button class="btn ghost" data-dl="retry-all">실패 모두 다시 받기 (${redo.length})</button>` : ''}
        <button class="btn ghost" data-dl="folder" data-path="${esc(d.folder)}">폴더 열기</button>
        ${histShown.length || active.some((j) => j.state === 'cancelled') ? '<button class="btn ghost" data-dl="clear">끝난 항목 지우기</button>' : ''}</div>
      ${active.length ? `<h3 class="section-title">${cancellable.length ? '진행 중' : '취소된 작업'}<span class="count">${cancellable.length || active.length}</span>${cancellable.length && active.length > cancellable.length ? `<span class="muted small"> · 취소 ${active.length - cancellable.length}</span>` : ''}</h3><div class="dl-list">${active.map(jobRow).join('')}</div>` : ''}
      <h3 class="section-title">받은 파일${histShown.length ? `<span class="count">${histShown.length}</span>` : ''}</h3>
      ${histShown.length >= 6 ? `<input type="search" class="follow-find dl-find" data-dl-find placeholder="제목·채널 찾기" aria-label="받은 파일 찾기" value="${esc(query)}">` : ''}
      ${histShown.length ? `<div class="dl-list dl-history">${histShown.map((h) => historyRow(h, busy.has(h.id))).join('')}</div><p class="muted dl-find-empty" hidden>찾는 파일이 없습니다</p>` : emptyState('받은 파일이 없습니다', '다시보기·클립 화면의 "받기" 버튼으로 저장할 수 있습니다')}`; });
    // 찾기 칸이 사라졌으면(기록이 6개 아래로 줄어듦) 찾던 글도 버린다 — 예전엔 칸 없이 거르기만 남아 줄이 모두 숨고
    // '찾는 파일이 없습니다'만 보였는데 지울 칸이 없었다.
    if (!container.querySelector('[data-dl-find]')) query = '';
    applyFind();
    const rearm = armedDl && container.querySelector(`[data-dl="${armedDl}"]`);
    if (rearm) armConfirm(rearm, armedDl === 'clear' ? { armedLabel: '한 번 더 누르면 모두 지웁니다', what: '끝난 다운로드 기록' } : { armedLabel: '한 번 더 누르면 모두 취소합니다', what: '진행 중인 다운로드' });
    if (pendingFocus) {
      const p = pendingFocus;
      if (performance.now() > p.until || (document.activeElement !== p.b && p.b.isConnected)) pendingFocus = null;
      else if (!p.b.isConnected) { pendingFocus = null; refocus(true, p.b, p.targets); }
    }
  };
  const onInput = (e) => {
    if (!e.target.matches('[data-dl-find]')) return;
    query = e.target.value;
    applyFind();
  };
  // [63차] 누른 단추가 다시 그리기로 사라졌으면(줄 ✕ 로 지움·취소하면 '취소' 단추가 빠짐) 초점이 body 로 떨어져 키보드 사용자가
  //   목록 맨 앞부터 다시 Tab 해야 했다 — 단추가 아직 초점을 쥐고 있었을 때만 고른 자리(앞에서부터 있는 것)로 옮긴다.
  // 취소는 깃발만 세우고 곧바로 옛 상태를 돌려준다 — 단추는 다음 갱신(download://update)에서야 빠진다. 그때까지 기다렸다 옮긴다.
  const refocus = (had, b, targets) => {
    if (had && b.isConnected) { pendingFocus = { b, targets, until: performance.now() + 5000 }; return; }
    if (!had || b.isConnected || (document.activeElement && document.activeElement !== document.body)) return;
    for (const s of targets) {
      const el = s && container.querySelector(s);
      if (el) { el.focus({ preventScroll: true }); return; }
    }
  };
  const onClick = async (e) => {
    const b = e.target.closest('[data-dl]');
    if (!b) return;
    const id = b.closest('[data-dl-id]')?.dataset.dlId;
    const had = document.activeElement === b;
    try {
      switch (b.dataset.dl) {
        case 'cancel': render(await api.downloadCancel(id)); refocus(had, b, [`.dl-row[data-dl-id="${CSS.escape(id || '')}"] [data-dl="retry"]`, '[data-dl="folder"]']); break;
        // 채널 이름도 — 예전엔 빠져서 클립을 다시 받으면 파일 이름·기록에서 채널이 사라졌다.
        // [64차] 기록 줄의 '다시 받기'는 누르면 줄에서 빠진다('다시 받는 중') — 초점을 그 줄의 ✕ 로(없으면 진행 중 줄의 '취소').
        case 'retry':
          await startDownload(b.dataset.kind, b.dataset.target, b.dataset.title, b.dataset.channel || undefined);
          refocus(had, b, [`.dl-history .dl-row[data-dl-id="${CSS.escape(id || '')}"] [data-dl="remove"]`, `.dl-row[data-dl-id="${CSS.escape(id || '')}"] [data-dl="cancel"]`, '[data-dl="folder"]']);
          break;
        case 'reveal': await api.revealPath(b.dataset.path); break;
        case 'open': await api.openPath(b.dataset.path); break;
        case 'folder': await api.revealPath(b.dataset.path); break;
        case 'remove': {
          // 다음(없으면 앞) 보이는 줄 — 지운 줄과 함께 초점이 문서 맨 앞으로 빠지지 않게 그 줄의 ✕ 로 옮긴다
          const row = b.closest('.dl-row');
          const near = (step) => { for (let n = row?.[step]; n; n = n[step]) if (!n.hidden && n.dataset.dlId) return n.dataset.dlId; return null; };
          const to = near('nextElementSibling') || near('previousElementSibling');
          render(await api.downloadClear([id]));
          refocus(had, b, [to && `.dl-row[data-dl-id="${CSS.escape(to)}"] [data-dl="remove"]`, '[data-dl-find]', '[data-dl="folder"]']);
          break;
        }
        // 진행 중 모두 — 받던 내용을 잃으니 두 번 누르기(confirm.js 규칙 3)
        case 'cancel-all': {
          if (!armConfirm(b, { armedLabel: '한 번 더 누르면 모두 취소합니다', what: '진행 중인 다운로드' })) break;
          const ids = [...container.querySelectorAll('.dl-row [data-dl="cancel"]')].map((x) => x.closest('[data-dl-id]')?.dataset.dlId).filter(Boolean);
          let last = null;
          for (const jid of ids) last = await api.downloadCancel(jid);
          if (last) render(last);
          refocus(had, b, ['[data-dl="folder"]']);
          break;
        }
        // 실패·없어진 파일 모두 — 차례로 다시 받는다(받기 대기열이 차례를 정한다)
        case 'retry-all': {
          // [76차] disabled 대신 aria-disabled — 잠그면 키보드 초점이 body 로 빠지고, 모두 실패하면(목록이 그대로) 돌아오지 않았다
          if (b.getAttribute('aria-disabled') === 'true') break;
          b.setAttribute('aria-disabled', 'true');
          const rows = [...container.querySelectorAll('.dl-history [data-dl="retry"]')];
          let ok = 0;
          try {
            for (const r of rows) if (await startDownload(r.dataset.kind, r.dataset.target, r.dataset.title, r.dataset.channel || undefined, { quiet: true })) ok += 1;
          } finally {
            // 모두 실패하면(오프라인 등) 목록이 다시 그려지지 않아 단추가 잠긴 채 남았다 — 남아 있으면 풀어 다시 누를 수 있게(57차)
            if (b.isConnected) b.removeAttribute('aria-disabled');
          }
          if (ok) toast(`${ok}개를 다시 받습니다`, 2400);
          refocus(had, b, ['[data-dl="cancel-all"]', '[data-dl="folder"]']);
          break;
        }
        // 끝난 항목 전체 — 파일은 남지만 기록은 되돌릴 수 없어 두 번 누르기(confirm.js 규칙 3). 한 줄 ✕ 는 바로 지운다.
        // [64차] 지우면 이 단추도 빠진다 — 초점을 '폴더 열기'로(문서 처음으로 떨어지지 않게).
        case 'clear': if (armConfirm(b, { armedLabel: '한 번 더 누르면 모두 지웁니다', what: '끝난 다운로드 기록' })) { render(await api.downloadClear(null)); refocus(had, b, ['[data-dl="folder"]']); } break;
        default: break;
      }
    } catch (er) { toast(friendlyError(er)); }
  };
  // 목록을 받은 뒤에 구독한다 — 받기가 실패하면 구독만 남아 해제 함수 없이 새던 문제
  // [37차] 보이지 않는 동안(보관함을 다운로드 탭에 둔 채 다른 메뉴로 갔거나 창이 숨음 — 받기를 걸어 두고 방송을 보는 흔한 경우)은
  //   0.4초 진행 이벤트마다 줄 글자·막대를 고치지 않고 마지막 목록만 쥐었다가, 다시 보이면 한 번 그린다. 예전엔 숨은 목록에
  //   받는 작업마다 0.4초마다 글자·style 을 썼다. 크기 0(숨음)은 ResizeObserver 로 안다(쓰기 뒤에 레이아웃을 읽지 않게).
  let shown = true;
  let stale = null;
  const catchUp = () => {
    if (!stale || !shown || document.hidden) return;
    const d = stale;
    stale = null;
    // [55차 D] 숨은 동안 밀린 값은 막대도 바로 그 자리로 — 숫자는 최신인데 막대만 숨기기 전 위치부터 300ms 따라갔다
    container.classList.add('dl-instant');
    render(d);
    requestAnimationFrame(() => requestAnimationFrame(() => container.classList.remove('dl-instant')));
  };
  const onUpdate = (d) => {
    if (!shown || document.hidden) { stale = d; return; }
    stale = null;
    render(d);
  };
  // 다시 그리기는 다음 rAF 로 — 크기 알림 안에서 관찰 중인 목록을 다시 만들면 높이가 바뀌어 'ResizeObserver loop' 오류가 날 수 있다.
  let catchUpFrame = 0;
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
    const e = entries[entries.length - 1];
    shown = Boolean(e && (e.contentRect.width || e.contentRect.height));
    if (shown && stale && !catchUpFrame) catchUpFrame = requestAnimationFrame(() => { catchUpFrame = 0; catchUp(); });
  }) : null;
  // [40차 T-X02] 첫 목록을 기다리는 사이에 온 갱신(완료 이벤트 등)이 더 새것이면 그것을 그린다 — 예전엔 늦게 온 목록 응답이
  //   무조건 덮어, 완료 뒤엔 이벤트가 더 오지 않아 '받는 중'에 멈춰 있었다.
  const seq0 = updateSeq;
  const listed = await api.downloadList();
  if (updateSeq === seq0) latest = listed;
  render(updateSeq === seq0 ? listed : latest);
  container.addEventListener('click', onClick);
  container.addEventListener('input', onInput);
  document.addEventListener('visibilitychange', catchUp);
  if (ro) ro.observe(container);
  subscribers.add(onUpdate);
  return () => {
    subscribers.delete(onUpdate);
    ro?.disconnect();
    if (catchUpFrame) cancelAnimationFrame(catchUpFrame);
    document.removeEventListener('visibilitychange', catchUp);
    container.removeEventListener('click', onClick);
    container.removeEventListener('input', onInput);
  };
}
