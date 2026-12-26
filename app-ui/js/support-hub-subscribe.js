// 응원 센터(support-hub.js) 탭 4: 구독 — 화면·기간 단추·결제 금액 고치기. 2026-12-08 support-hub.js 모듈 분할로 옮겼다.
import { esc, safeUrl } from './dom.js';
import { SUPPORT_ICON as I, won, tierOptions, subscriptionQuote, tierFrom } from './support.js';
import { H, setReason } from './support-hub-state.js';
import { payNote, closeOnly, emptyState, webButton } from './support-hub-parts.js';

// ── 탭 4: 구독 ──
function subscribeView(sp) {
  const st = sp.status || {};
  const name = esc(H.target.channelName || '이 채널');
  if (st.subscriptionDisabled) {
    return { body: emptyState({ icon: I.subscribe, title: '구독을 받지 않는 채널이에요', desc: `${name} 님은 지금 구독을 받지 않습니다.` }), actions: closeOnly };
  }
  if (st.subscribing) {
    const info = st.info || {};
    const badge = safeUrl(info.lastBadgeImageUrl);
    const next = info.nextPublishYmdt ? String(info.nextPublishYmdt).slice(0, 10) : '';
    return {
      body: `
        <div class="subbed-card">
          ${badge ? `<img class="sub-badge-img" src="${esc(badge)}" alt="" width="44" height="44" referrerpolicy="no-referrer">` : `<span class="sub-badge" aria-hidden="true">${I.star}</span>`}
          <div class="subbed-main">
            <div class="subbed-title"><b>${esc(info.tierName || '구독 중')}</b>${info.renewalType === 'AUTO_RENEWAL' ? `<span class="auto-badge">${I.check}자동 갱신</span>` : ''}</div>
            <div class="subbed-streak">${info.totalMonth ? `<b>${won(info.totalMonth)}</b>개월째 구독 중` : '구독 중'}</div>
          </div>
        </div>
        ${next ? `<dl class="subbed-dl"><div><dt>다음 결제일</dt><dd>${esc(next)}</dd></div></dl>` : ''}
        <p class="fine">티어 변경·해지는 치지직 채널 화면의 구독 단추에서 할 수 있습니다. CView 는 결제 정보를 받거나 저장하지 않습니다.</p>`,
      actions: `${closeOnly}<button type="button" class="btn primary" data-act="web" data-autofocus>${I.external}<span>치지직에서 관리</span></button>`,
    };
  }
  const tiers = tierOptions(sp.tiers);
  if (!tiers.length) {
    return { body: emptyState({ icon: I.subscribe, title: '구독 상품 정보를 받지 못했어요', desc: '치지직에서 구독해 주세요.', action: webButton() }), actions: closeOnly };
  }
  const f = H.forms.sub;
  if (!tiers.some((t) => t.tier === f.tier)) f.tier = tiers[0].tier;
  const tier = tiers.find((t) => t.tier === f.tier);
  if (!tier.months.some((m) => m.month === f.month)) f.month = tier.months[0].month;
  return {
    body: `
      ${sp.termsAgreed === false ? '<p class="hub-note" role="note">치지직 유료 이용 약관 동의가 필요할 수 있습니다 — 결제 창에서 안내를 따라 주세요.</p>' : ''}
      <div class="tiers" role="radiogroup" aria-label="구독 티어">
        ${tiers.map((t) => `<div class="tier-card${t.tier === f.tier ? ' on' : ''}" role="radio" aria-checked="${t.tier === f.tier}" tabindex="${t.tier === f.tier ? 0 : -1}" data-tier="${t.tier}">
            <div class="tier-top"><span class="tier-badge t${t.tier}" aria-hidden="true">${I.star}</span><b class="tier-name">${esc(t.name)}</b><span class="tier-check" aria-hidden="true">${I.check}</span></div>
            <div class="tier-price">월 <b>${won(tierFrom(t))}</b>원부터</div>
          </div>`).join('')}
      </div>
      <div class="hub-field">
        <div class="field-head"><span id="sub-months-label">구독 기간</span></div>
        <div class="segmented months-seg" role="radiogroup" aria-labelledby="sub-months-label" data-months-seg>${monthsHtml(tier)}</div>
      </div>
      <div class="quote" data-quote aria-live="polite"></div>
      ${payNote('결제는 치지직(네이버페이) 결제 창에서 진행됩니다. CView 는 결제 정보를 받거나 저장하지 않습니다. 창이 닫히면 구독 상태를 다시 읽어요.')}`,
    actions: `<button type="button" class="btn" data-act="close">취소</button>
      <button type="button" class="btn primary" data-act="pay-sub" aria-describedby="hub-reason">${I.external}<span data-pay-label>네이버페이 결제 창 열기</span></button>`,
  };
}

function monthsHtml(tier) {
  const f = H.forms.sub;
  return tier.months.map((m) => {
    const q = subscriptionQuote(tier, m.month);
    const on = m.month === f.month;
    return `<button type="button" class="seg${on ? ' active' : ''}" role="radio" aria-checked="${on}" data-month="${m.month}"><span>${m.month}개월</span>${q.off ? `<small class="off-tag">-${q.off}%</small>` : ''}</button>`;
  }).join('');
}

function updateSub(sp) {
  setReason('');
  const st = sp.status || {};
  if (st.subscribing || st.subscriptionDisabled) return;
  const tiers = tierOptions(sp.tiers);
  const tier = tiers.find((t) => t.tier === H.forms.sub.tier);
  const box = H.sheet.querySelector('[data-quote]');
  if (!tier || !box) return;
  const q = subscriptionQuote(tier, H.forms.sub.month);
  box.innerHTML = `
    <div class="quote-row"><span class="quote-what">${esc(tier.name)} · ${q.month}개월</span>
      <span class="quote-total">${q.off ? `<s aria-label="정가 ${won(q.full)}원">${won(q.full)}원</s>` : ''}<b>${won(q.total)}원</b></span></div>
    <div class="quote-monthly">월 환산 <b>${won(q.monthly)}원</b>${q.off ? `<span class="off-tag strong">${q.off}% 할인</span>` : ''}</div>`;
  const label = H.sheet.querySelector('[data-pay-label]');
  const text = H.forms.sub.paying ? '결제 창에서 진행 중…' : `${won(q.total)}원 · 네이버페이 결제 창 열기`;
  if (label && label.textContent !== text) label.textContent = text;
  H.sheet.querySelector('[data-act="pay-sub"]')?.setAttribute('aria-disabled', String(H.forms.sub.paying));
}

export { subscribeView, monthsHtml, updateSub };
