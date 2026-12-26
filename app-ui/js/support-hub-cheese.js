// 응원 센터(support-hub.js) 탭 1: 치즈 후원 — 화면·미리 보기·고치기. 2026-12-08 support-hub.js 모듈 분할로 옮겼다.
import { esc } from './dom.js';
import { eventCardHtml, eventClasses, donationLevel } from './donations.js';
import { SUPPORT_ICON as I, DONATION_STEPS, LEVEL_NAME, won, donationBlocker, textOverLimit } from './support.js';
import { H, setReason, setSend } from './support-hub-state.js';
import {
  amountBox, stepChips, anonRow, shortfallBox, prohibitedBox, termsNote, sendActions, closeOnly, emptyState, webButton, syncShortfall,
} from './support-hub-parts.js';

// ── 탭 1: 치즈 후원 ──
function cheeseView(p) {
  const f = H.forms.cheese;
  if (!p.donationActive) {
    return {
      body: emptyState({ icon: I.cheese, title: '채팅 후원이 꺼져 있어요', desc: `${esc(H.target.channelName || '이 채널')} 님이 지금 채팅 후원을 받지 않습니다.`, action: webButton() }),
      actions: closeOnly,
    };
  }
  return {
    body: `
      ${termsNote(p)}
      <section class="hub-sec preview-sec" aria-labelledby="pv-cap">
        <div class="sec-head"><span class="sec-cap" id="pv-cap">채팅에 이렇게 보여요</span><span class="lv-pill" data-lv-pill></span></div>
        <div class="preview-chat chat-skin" data-preview aria-hidden="true"></div>
        <div class="lv-scale" aria-hidden="true">
          ${[1, 2, 3, 4, 5, 6].map((n) => `<span class="lv-seg lv-c${n}" data-seg="${n}"></span>`).join('')}
          <span class="lv-ticks"><i>0</i><i>1천</i><i>5천</i><i>1만</i><i>5만</i><i>10만</i></span>
        </div>
      </section>
      <div class="hub-field">
        <div class="field-head"><label for="d-amount">후원할 치즈</label><span class="field-hint" id="d-amount-hint">${won(p.minAmount)} ~ ${won(p.maxAmount)}치즈</span></div>
        ${amountBox({ id: 'd-amount', value: f.amount, placeholder: `${won(p.minAmount)}치즈부터`, describedby: 'd-amount-hint hub-reason', autofocus: true })}
        ${stepChips(DONATION_STEPS)}
      </div>
      ${shortfallBox()}
      <div class="hub-field">
        <div class="field-head"><label for="d-text">후원 메시지 <span class="opt">선택</span></label><span class="field-count" data-count aria-live="off"></span></div>
        <textarea id="d-text" data-f="d-text" rows="2" maxlength="${p.maxText}" placeholder="스트리머에게 전할 말">${esc(f.text)}</textarea>
        ${prohibitedBox()}
      </div>
      ${anonRow('d-anon', f.anon)}
      <p class="fine">후원한 치즈는 돌려받을 수 없습니다. 보내기 단추를 두 번 눌러야 보냅니다.</p>`,
    actions: sendActions('cheese'),
  };
}

function previewHtml({ amount, kind = 'chat', anon, text }) {
  const m = { kind: 'donation', donationAmount: amount, donationType: kind, anonymous: anon, nickname: '나', missionText: '' };
  const classes = eventClasses(m).join(' ');
  return `<div class="chat-line ${classes}">${eventCardHtml(m, { nick: '<span class="nick">나</span>', content: text ? esc(text) : '<span class="is-placeholder">메시지를 쓰면 여기에 보여요</span>' })}</div>`;
}

function updateCheese(p) {
  if (!p.donationActive) { setReason(''); return; }
  const f = H.forms.cheese;
  const name = H.target.channelName || '스트리머';
  const lv = donationLevel(f.amount);
  const pv = H.sheet.querySelector('[data-preview]');
  if (pv) {
    const k = `${f.amount}|${f.anon}|${f.text}`;
    if (pv.dataset.k !== k) { pv.dataset.k = k; pv.innerHTML = previewHtml({ amount: f.amount, anon: f.anon, text: f.text }); }
  }
  const pill = H.sheet.querySelector('[data-lv-pill]');
  if (pill) { pill.textContent = `${lv}단계 · ${LEVEL_NAME[lv]}`; pill.dataset.lv = String(lv); }
  for (const seg of H.sheet.querySelectorAll('[data-seg]')) seg.classList.toggle('on', Number(seg.dataset.seg) <= lv);
  const count = H.sheet.querySelector('[data-count]');
  if (count) count.textContent = `${[...f.text].length}/${p.maxText}`;
  const why = textOverLimit(f.text, p.maxText) || donationBlocker({ amount: f.amount, balance: H.balance, min: p.minAmount, max: p.maxAmount, live: p.isLive, active: p.donationActive, terms: p.termsAgreed });
  syncShortfall(f.amount);
  if (H.prohibited !== 'cheese') setReason(why);
  setSend(f.amount ? `${name}에게 ${won(f.amount)}치즈 후원` : '치즈 후원하기', why);
}

export { cheeseView, updateCheese };
