// 응원 센터(support-hub.js) 공용 조각 — 금액 상자·금액 칩·익명 줄·빈 화면·불러오는 중/오류/로그인 화면·부족/금칙어 상자·라디오 묶음.
// 2026-12-08 support-hub.js 모듈 분할로 옮겼다.
import { esc } from './dom.js';
import { SUPPORT_ICON as I, won, chargeFor } from './support.js';
import { H, pathTab } from './support-hub-state.js';

// ── 공용 조각 ──
const amountBox = ({ id, value, placeholder, describedby, autofocus = false }) => `
  <div class="amount-box">
    <span class="amount-ico">${I.cheese}</span>
    <input id="${id}" data-f="${id}" type="text" inputmode="numeric" autocomplete="off" spellcheck="false"
      value="${value ? won(value) : ''}" placeholder="${esc(placeholder)}" aria-describedby="${describedby}"${autofocus ? ' data-autofocus' : ''}>
    <span class="amount-unit" aria-hidden="true">치즈</span>
  </div>`;
const stepChips = (steps, attr = 'step', label = '금액 더하기') => `
  <div class="hub-chips" role="group" aria-label="${label}">
    ${steps.map((n) => `<button type="button" class="chip" data-${attr}="${n}" aria-label="${won(n)}치즈 더하기">+${won(n)}</button>`).join('')}
    <button type="button" class="chip chip-reset" data-${attr}="0">초기화</button>
  </div>`;
const anonRow = (id, checked, label = '익명으로 후원') => `
  <label class="row-toggle" for="${id}">
    <span class="row-toggle-text"><span>${label}</span><small>닉네임 대신 '익명'으로 보입니다</small></span>
    <span class="toggle"><input type="checkbox" role="switch" id="${id}" data-f="${id}"${checked ? ' checked' : ''}><span></span></span>
  </label>`;
const shortfallBox = () => `<div class="hub-shortfall" data-shortfall hidden>
    <span class="sf-ico">${I.alert}</span>
    <div class="sf-text"><b data-sf-need></b><small data-sf-detail></small></div>
    <button type="button" class="btn sf-btn" data-act="charge"></button>
  </div>`;
const prohibitedBox = () => `<div class="hub-prohibited" data-prohibited hidden role="alert">
    <span class="sf-ico">${I.alert}</span>
    <div class="sf-text"><b>메시지에 금칙어가 있어요 (9012)</b><small>치지직이 거절해 치즈는 빠지지 않았습니다. 고치거나 금칙어를 가려 보낼 수 있어요.</small></div>
    <div class="prohibited-acts">
      <button type="button" class="btn" data-act="edit-text">메시지 고치기</button>
      <button type="button" class="btn donate-solid" data-act="send-masked">금칙어 가리고 보내기</button>
    </div>
  </div>`;
const termsNote = (v) => (v.termsAgreed === false ? `<p class="hub-note" role="note">${I.info}<span>치지직 유료 이용 약관에 아직 동의하지 않았습니다. 치지직 웹에서 한 번 후원·충전을 시작해 약관에 동의한 뒤 다시 열어 주세요.
  <button type="button" class="link-btn" data-act="web">치지직에서 열기</button></span></p>` : '');
const payNote = (text) => `<p class="pay-note">${I.shield}<span>${text}</span></p>`;
const sendActions = (kind) => `<button type="button" class="btn" data-act="close">취소</button>
  <button type="button" class="btn hub-send" data-act="send" data-kind="${kind}" aria-describedby="hub-reason"></button>`;
const closeOnly = '<button type="button" class="btn" data-act="close">닫기</button>';
const emptyState = ({ icon, title, desc, action = '' }) => `<div class="hub-empty">
    <span class="empty-ico">${icon}</span><strong>${title}</strong><p>${desc}</p>${action}</div>`;
const webButton = (label = '치지직에서 열기') => `<button type="button" class="btn" data-act="web">${I.external}<span>${label}</span></button>`;

function loadingView() {
  return { body: `<div class="hub-empty is-loading" role="status"><span class="spinner" aria-hidden="true"></span><p>${esc(pathTab().label)} 정보를 불러오는 중…</p></div>`, actions: closeOnly };
}

function errorView(message) {
  return {
    body: emptyState({
      icon: I.alert, title: '불러오지 못했습니다', desc: esc(message || '잠시 뒤 다시 해 주세요.'),
      action: `<div class="hub-empty-acts"><button type="button" class="btn primary" data-act="retry" data-autofocus>다시 시도</button>${webButton()}</div>`,
    }),
    actions: closeOnly,
  };
}

function loginView() {
  return {
    body: emptyState({
      icon: I.lock, title: '네이버 로그인이 필요합니다',
      desc: '후원·구독은 치지직 계정의 치즈와 결제 수단을 씁니다. CView 는 결제 정보를 받거나 저장하지 않습니다.',
      action: '<button type="button" class="btn primary" data-act="login" data-autofocus>로그인</button>',
    }),
    actions: closeOnly,
  };
}

/** 잔액 부족 안내를 맞춘다. */
function syncShortfall(cost) {
  const box = H.sheet.querySelector('[data-shortfall]');
  if (!box) return;
  const bal = H.balance;
  const need = bal == null ? 0 : Math.max(0, cost - bal);
  // 보유 치즈를 못 읽었으면(계산 불가) 부족 여부를 모른다고 알린다 — 보내기는 막지 않는다(치지직이 보낼 때 다시 확인).
  const unknown = bal == null && cost > 0;
  box.hidden = !need && !unknown;
  box.classList.toggle('is-unknown', unknown);
  if (box.hidden) return;
  const b = box.querySelector('.sf-btn');
  if (unknown) {
    box.querySelector('[data-sf-need]').textContent = '보유 치즈를 확인하지 못했어요';
    box.querySelector('[data-sf-detail]').textContent = `필요 ${won(cost)}치즈 · 부족하면 치지직이 보낼 때 거절합니다`;
    b.textContent = '다시 확인';
    b.dataset.act = 'reload-balance';
    delete b.dataset.need;
    return;
  }
  box.querySelector('[data-sf-need]').textContent = `${won(need)}치즈가 부족해요`;
  box.querySelector('[data-sf-detail]').textContent = `보유 ${won(bal)} · 필요 ${won(cost)}치즈`;
  b.textContent = `${won(chargeFor(need))}치즈 충전`;
  b.dataset.act = 'charge';
  b.dataset.need = String(need);
}

function showProhibited(on) {
  const box = H.sheet?.querySelector('[data-prohibited]');
  if (box) box.hidden = !on;
}

// ── 라디오 묶음(화살표·Home·End, 고른 것만 Tab 정지) ──
function syncRadios() {
  for (const g of H.sheet.querySelectorAll('[role="radiogroup"]')) {
    const radios = [...g.querySelectorAll('[role="radio"]')];
    const on = radios.find((r) => r.getAttribute('aria-checked') === 'true') || radios[0];
    for (const r of radios) r.tabIndex = r === on ? 0 : -1;
  }
}

function checkRadio(r) {
  const g = r.closest('[role="radiogroup"]');
  for (const x of g.querySelectorAll('[role="radio"]')) {
    const on = x === r;
    x.setAttribute('aria-checked', String(on));
    if (x.classList.contains('chip') || x.classList.contains('seg')) x.classList.toggle('active', on);
    if (x.classList.contains('charge-tile') || x.classList.contains('tier-card')) x.classList.toggle('on', on);
    x.tabIndex = on ? 0 : -1;
  }
}

export {
  amountBox, stepChips, anonRow, shortfallBox, prohibitedBox, termsNote, payNote, sendActions, closeOnly, emptyState, webButton, loadingView,
  errorView, loginView, syncShortfall, showProhibited, syncRadios, checkRadio,
};
