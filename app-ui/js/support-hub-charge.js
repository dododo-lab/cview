// 응원 센터(support-hub.js) 치즈 충전 하위 화면 — 화면·고치기·열기/닫기. 2026-12-08 support-hub.js 모듈 분할로 옮겼다.
import { esc } from './dom.js';
import { SUPPORT_ICON as I, CHARGE_PRESETS, won, chargeFor } from './support.js';
import { H, setReason, disarm, pathTab } from './support-hub-state.js';
import { payNote } from './support-hub-parts.js';
import { renderBody } from './support-hub-render.js';

// ── 충전(시트 안 하위 화면) ──
function chargeView() {
  const c = H.charge;
  const from = pathTab()?.label || '응원';
  const bal = H.balance;
  return {
    body: `
      <div class="charge-head">
        <button type="button" class="btn ghost back-btn" data-act="charge-back">${I.back}<span>${esc(from)}으로 돌아가기</span></button>
        <h3 class="charge-title" id="charge-title">치즈 충전</h3>
      </div>
      <div class="charge-now">보유 <b data-balance></b>치즈${c.need ? ` · <span class="need">${won(c.need)}치즈 부족</span>` : ''}</div>
      <div class="charge-grid" role="radiogroup" aria-labelledby="charge-title">
        ${CHARGE_PRESETS.map((n) => `<div class="charge-tile${n === c.pick ? ' on' : ''}" role="radio" aria-checked="${n === c.pick}" tabindex="${n === c.pick ? 0 : -1}" data-qty="${n}">
            <span class="ct-amount">${I.cheese}<b>${won(n)}</b></span>
            <small class="ct-after" data-after-qty="${n}"${bal == null ? ' hidden' : ''}>${bal == null ? '' : `충전 후 ${won(bal + n)}치즈`}</small>
            ${c.need && n === chargeFor(c.need) ? '<span class="ct-tag">부족분 충족</span>' : ''}
          </div>`).join('')}
      </div>
      <div class="charge-after" data-charge-after aria-live="polite"></div>
      ${payNote('충전은 치지직(네이버페이) 결제 창에서 진행됩니다. CView 는 결제 정보를 받거나 저장하지 않습니다. 창이 닫히면 보유 치즈를 다시 읽어요.')}`,
    actions: `<button type="button" class="btn" data-act="charge-back">돌아가기</button>
      <button type="button" class="btn primary" data-act="pay-charge" data-autofocus>${I.external}<span data-charge-label></span></button>`,
  };
}

function updateCharge() {
  const c = H.charge;
  const after = H.sheet.querySelector('[data-charge-after]');
  if (after) {
    after.innerHTML = H.balance == null ? '' : `충전 후 보유 <b>${won(H.balance + c.pick)}</b>치즈${c.need ? (c.pick >= c.need ? ' · <span class="ok">부족분이 채워져요</span>' : ` · <span class="need">아직 ${won(c.need - c.pick)}치즈 부족</span>`) : ''}`;
  }
  // [76차] 잔액이 늦게 와도 타일의 '충전 후' 를 채운다(전에는 처음 그릴 때만 만들어 끝내 비어 있었다). 단위도 붙인다.
  for (const el of H.sheet.querySelectorAll('.ct-after[data-after-qty]')) {
    el.hidden = H.balance == null;
    el.textContent = H.balance == null ? '' : `충전 후 ${won(H.balance + Number(el.dataset.afterQty))}치즈`;
  }
  const label = H.sheet.querySelector('[data-charge-label]');
  if (label) label.textContent = `네이버페이로 ${won(c.pick)}치즈 충전`;
  setReason('');
}

function openCharge(need = 0) {
  disarm();
  H.charge = { pick: chargeFor(need), need };
  H.view = 'charge';
  renderBody();
  H.sheet.querySelector('.charge-tile[aria-checked="true"]')?.focus({ preventScroll: true });
}

function closeCharge() {
  H.view = 'main';
  renderBody();
  // 연 단추로 돌아간다 — 부족 상자에서 열었으면 그 상자(잔액을 다시 읽어 사라졌으면 머리 충전 단추).
  const back = H.chargeFrom === 'shortfall' ? H.sheet.querySelector('[data-shortfall]:not([hidden]) .sf-btn') : null;
  (back || H.sheet.querySelector('.charge-btn') || H.sheet).focus({ preventScroll: true });
}

export { chargeView, updateCharge, openCharge, closeCharge };
