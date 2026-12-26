// 응원 센터(support-hub.js) 불러오기·그리기 — 탭 자료 불러오기, 머리(받는 사람·보유 치즈·탭)·본문 그리기, 입력이 바뀔 때 고치기, 확인할 내역.
// 2026-12-08 support-hub.js 모듈 분할로 옮겼다.
import { api } from './api.js';
import { esc, safeUrl, toast } from './dom.js';
import { friendlyError } from './cards.js';
import { SUPPORT_ICON as I, SUPPORT_TABS, won, tierOptions, subscriptionQuote } from './support.js';
import { TABS, H, key, entry, setReason, disarm, focusFirst, syncBalance } from './support-hub-state.js';
import { loadingView, errorView, loginView, syncRadios } from './support-hub-parts.js';
import { cheeseView, updateCheese } from './support-hub-cheese.js';
import { videoView, videoState, updateVideo } from './support-hub-video.js';
import { missionView, tickMissions, updateMission } from './support-hub-mission.js';
import { subscribeView, updateSub } from './support-hub-subscribe.js';
import { visibleInterval } from './visible-interval.js';
import { chargeView, updateCharge } from './support-hub-charge.js';

// MARK: - 불러오기

/** 탭 자료를 불러온다(받는 사람마다 한 번). 다 오면 그 탭이 보이고 있을 때만 다시 그린다. */
async function ensure(tab, { force = false } = {}) {
  const k = key(tab);
  const have = H.data.get(k);
  if (have && !force && have.state !== 'error') return;
  // [76차] 결과는 '이 요청이 넣은 loading 항목이 아직 그대로인가'로 판단한다 — 예전엔 순번(H.seq)이 바뀌면(받는 사람 전환) 그냥 버려
  //   그 사람 항목이 'loading' 으로 남았고, 돌아가면 다시 묻지 않아 스피너에서 영원히 멈췄다. 열쇠에 채널 ID 가 있어 값은 그 사람 것이다.
  const data = H.data;
  const mine = { state: 'loading' };
  data.set(k, mine);
  if (tab === H.tab) renderBody();
  const channelId = H.target.channelId;
  const call = {
    cheese: () => api.donationPanel(channelId),
    video: () => api.videoDonationPanel(channelId),
    mission: () => api.missionPanel(channelId),
    subscribe: () => api.subscriptionPanel(channelId),
  }[tab];
  const shown = () => tab === H.tab && k === key(tab) && H.view === 'main';
  let value;
  try {
    value = await call();
  } catch (e) {
    if (!H.sheet || H.data !== data || data.get(k) !== mine) return;
    data.set(k, { state: 'error', error: friendlyError(e) || '불러오지 못했습니다', login: /로그인/.test(e.message || '') }); // [69차] 원문 대신 쉬운 안내
    if (shown()) { renderHead(); renderBody(); }
    return;
  }
  if (!H.sheet || H.data !== data || data.get(k) !== mine) return;
  data.set(k, { state: 'ok', value });
  if (k !== key(tab)) return; // 다른 사람으로 바뀐 사이 왔다 — 값만 두고(돌아가면 바로 보인다) 그리지 않는다
  if (value && typeof value.balance === 'number') H.balance = value.balance;
  if (tab === H.tab && H.view === 'main') {
    renderHead();
    renderBody();
    if (!H.sheet.contains(document.activeElement) || document.activeElement === H.sheet || document.activeElement === H.sheet.querySelector('#hub-panel')) focusFirst();
  } else {
    renderHead();
  }
}

/** 보유 치즈를 다시 읽는다(충전 뒤). */
async function refreshBalance() {
  try {
    H.balance = await api.cheeseBalance();
  } catch { return; }
  if (!H.sheet) return;
  for (const v of H.data.values()) if (v.value && typeof v.value.balance === 'number') v.value.balance = H.balance;
  update();
  syncBalance();
}

function onPaymentFinished(p) {
  if (!H.sheet) return;
  if (p.kind === 'cheese') {
    refreshBalance();
    return;
  }
  if (p.kind === 'subscription' && p.channelId === H.target.channelId) {
    if (p.completed) toast('구독 결제를 마쳤습니다', 2200);
    H.forms.sub.paying = false;
    ensure('subscribe', { force: true });
  }
}

// MARK: - 그리기

function renderAll() {
  renderHead();
  renderBody();
}

function liveOf() {
  for (const tab of SUPPORT_TABS) {
    const v = H.data.get(key(tab))?.value;
    if (v && typeof v.isLive === 'boolean') return v.isLive;
  }
  return null;
}

function offOf(tab) {
  const v = H.data.get(key(tab))?.value;
  if (!v) return false;
  if (tab === 'video' || tab === 'mission') return v.active === false;
  if (tab === 'cheese') return v.donationActive === false;
  if (tab === 'subscribe') return Boolean(v.status?.subscriptionDisabled);
  return false;
}

function avatarHtml(t, cls = '') {
  const name = t.channelName || '채널';
  const initial = esc([...name][0] || '?');
  const image = safeUrl(t.imageUrl);
  return image
    ? `<span class="hub-ava ${cls}" aria-hidden="true"><img src="${esc(image)}" alt="" referrerpolicy="no-referrer" decoding="async"></span>`
    : `<span class="hub-ava is-initial ${cls}" aria-hidden="true">${initial}</span>`;
}

function renderHead() {
  if (!H.sheet) return;
  // 머리를 다시 그리면 그 안의 단추가 바뀐다 — 초점이 머리 안(탭·받는 사람·충전·닫기)에 있었으면 같은 단추로 돌려준다.
  const head = H.sheet.querySelector('.hub-head');
  const was = head.contains(document.activeElement) ? document.activeElement : null;
  const again = was && (was.dataset.tab ? `[data-tab="${was.dataset.tab}"]` : was.dataset.act ? `[data-act="${was.dataset.act}"]` : was.id ? `#${CSS.escape(was.id)}` : null);
  paintHead();
  if (again) (head.querySelector(again) || H.sheet).focus({ preventScroll: true });
}

function paintHead() {
  const t = H.target;
  const name = t.channelName || '채널';
  const multi = H.targets.length > 1;
  const paneNo = multi ? H.targets.findIndex((x) => x.channelId === t.channelId) + 1 : 0;
  const live = liveOf();
  const who = multi
    ? `<h2 class="sr-only" id="hub-title">${esc(name)} 응원 — 응원 센터</h2>
       <button type="button" class="hub-switch" data-act="toggle-targets" aria-haspopup="listbox" aria-expanded="${H.listOpen}" aria-controls="hub-targets"
         aria-label="받는 사람 ${esc(name)}${paneNo ? `, 패인 ${paneNo}` : ''} — 다른 패인 스트리머로 바꾸기">
         <span class="hub-name">${esc(name)}</span>${paneNo ? `<span class="pane-tag">패인 ${paneNo}</span>` : ''}<span class="hub-chev">${I.chevron}</span>
       </button>`
    : `<h2 class="hub-name" id="hub-title"><span class="sr-only">받는 사람 </span>${esc(name)}</h2>`;
  const loggedOut = [...H.data.values()].some((v) => v.login);
  H.sheet.querySelector('.hub-head').innerHTML = `
    <div class="hub-ctx">
      ${avatarHtml(t, live ? 'is-live' : '')}
      <div class="hub-who">
        ${who}
        <div class="hub-meta">${live === true ? '<span class="live-chip">LIVE</span>' : live === false ? '<span class="off-chip">방송 중 아님</span>' : ''}<span class="hub-stream-title">${esc(t.liveTitle || '')}</span></div>
      </div>
      ${loggedOut ? '' : `<div class="hub-wallet">
        <span class="cheese-pill" data-balance-pill role="status" aria-label="보유 치즈 ${H.balance == null ? '–' : won(H.balance)}"><span class="cheese-ico">${I.cheese}</span><b data-balance>${H.balance == null ? '–' : won(H.balance)}</b></span>
        <button type="button" class="btn charge-btn" data-act="charge" aria-label="치즈 충전">${I.plus}<span>충전</span></button>
      </div>`}
      <button type="button" class="icon-btn hub-close" data-act="close" aria-label="응원 센터 닫기" title="닫기 (Esc)">${I.close}</button>
    </div>
    ${multi ? `<div class="hub-targets" id="hub-targets" role="listbox" aria-label="받는 사람 고르기" tabindex="-1" ${H.listOpen ? '' : 'hidden'}>
      ${H.targets.map((x, i) => {
        const on = x.channelId === t.channelId;
        return `<div class="hub-target-opt" role="option" id="hub-opt-${i}" aria-selected="${on}" data-target="${esc(x.channelId)}">
          ${avatarHtml(x, 'sm')}<span class="opt-name">${esc(x.channelName || '채널')}</span><span class="pane-tag">패인 ${x.pane || i + 1}</span>
          <span class="opt-check">${on ? I.check : ''}</span></div>`;
      }).join('')}
    </div>` : ''}
    <div class="hub-tabs segmented" role="tablist" aria-label="응원 종류">
      ${TABS.map((x) => {
        const on = x.key === H.tab;
        return `<button type="button" class="seg hub-tab${on ? ' active' : ''}" role="tab" id="hub-tab-${x.key}" data-tab="${x.key}" aria-selected="${on}" aria-controls="hub-panel" tabindex="${on ? 0 : -1}">
          ${x.icon}<span class="tab-label">${x.label}</span>${offOf(x.key) ? '<span class="tab-off">꺼짐</span>' : ''}</button>`;
      }).join('')}
    </div>`;
  H.sheet.querySelector('#hub-panel').setAttribute('aria-labelledby', `hub-tab-${H.tab}`);
}

function renderBody() {
  if (!H.sheet) return;
  disarm();
  H.tick?.dispose();
  H.tick = null;
  const body = H.sheet.querySelector('.hub-body');
  const actions = H.sheet.querySelector('.hub-actions');
  let out;
  const e = entry();
  if (H.view === 'charge') out = chargeView();
  else if (!e || e.state === 'loading') out = loadingView();
  else if (e.state === 'error') out = e.login ? loginView() : errorView(e.error);
  else out = { cheese: cheeseView, video: videoView, mission: missionView, subscribe: subscribeView }[H.tab](e.value);
  body.innerHTML = out.body;
  actions.innerHTML = out.actions;
  H.sheet.classList.toggle('is-charge', H.view === 'charge');
  body.scrollTop = 0;
  syncRadios();
  syncBalance();
  update();
  // 미션 남은 시간(1초) — [1.0] 창이 숨으면 멈추고, 다시 보이면 바로 한 번 맞춘 뒤 잇는다(visible-interval.js). 남은 시간은
  //   끝 시각에서 그때그때 셈하므로 숨은 동안 건너뛴 차례를 따라잡을 것은 없다. 예전엔 창을 가려 둔 내내 1초마다 깨어났다.
  if (H.tab === 'mission' && H.view === 'main' && entry()?.state === 'ok') H.tick = visibleInterval(tickMissions, 1000, { catchUp: 'always', owner: import.meta.url });
}

/** 금액·문구가 바뀔 때 — 초점을 잃지 않게 바뀐 곳만 고친다. */
function update() {
  if (!H.sheet) return;
  syncBalance();
  if (H.view === 'charge') { setSummary(null); updateCharge(); return; }
  const e = entry();
  if (!e || e.state !== 'ok') { setReason(''); setSummary(null); return; }
  ({ cheese: updateCheese, video: updateVideo, mission: updateMission, subscribe: updateSub })[H.tab](e.value);
  setSummary(summaryFor(e.value));
}

/**
 * 확인할 내역 — 네 탭 모두 바닥의 같은 자리(보내기 단추 바로 위)에 받는 사람·쓸 치즈(구독은 결제 금액)·보낸 뒤 보유를 둔다.
 * 입력(본문)과 확정(바닥)을 나눠, 무엇을 누구에게 얼마나 보내는지 단추를 누르기 전에 한 곳에서 읽게 한다.
 */
function summaryFor(v) {
  if (H.view !== 'main') return null;
  if (H.tab === 'cheese') return v.donationActive ? { amount: H.forms.cheese.amount } : null;
  if (H.tab === 'video') {
    if (!v.active || !v.pricePerSecond) return null;
    const { meta, cost } = videoState(v);
    return { amount: meta ? cost : 0 };
  }
  if (H.tab === 'mission') {
    if (!v.active) return null;
    const f = H.forms.mission;
    if (f.mode === 'new') return { amount: f.prize };
    return v.missions.some((m) => m.joinable) ? { amount: f.join } : null;
  }
  const st = v.status || {};
  if (st.subscribing || st.subscriptionDisabled) return null;
  const tier = tierOptions(v.tiers).find((t) => t.tier === H.forms.sub.tier);
  return tier ? { amount: subscriptionQuote(tier, H.forms.sub.month).total, won: true } : null;
}

function setSummary(sum) {
  const box = H.sheet?.querySelector('[data-sum]');
  if (!box) return;
  if (!sum) { if (!box.hidden) { box.hidden = true; box.textContent = ''; } return; }
  const name = esc(H.target.channelName || '채널');
  const amt = sum.amount > 0 ? `<b>${won(sum.amount)}</b>${sum.won ? '원' : '치즈'}` : '<span class="sum-none">–</span>';
  let after = '';
  if (!sum.won) {
    after = H.balance == null ? '<span class="sum-none">확인 불가</span>'
      : sum.amount > H.balance ? `<span class="sum-short">${won(sum.amount - H.balance)}치즈 부족</span>`
      : `${won(H.balance - sum.amount)}치즈`;
  }
  const html = `<div><dt>받는 사람</dt><dd class="sum-name">${name}</dd></div>
    <div><dt>${sum.won ? '결제 금액' : '사용할 치즈'}</dt><dd class="sum-amount">${amt}</dd></div>
    ${sum.won ? '<div><dt>결제</dt><dd>네이버페이 창에서 확인</dd></div>' : `<div><dt>보낸 뒤 보유</dt><dd>${after}</dd></div>`}`;
  if (box.dataset.k !== html) { box.dataset.k = html; box.innerHTML = html; }
  box.hidden = false;
}

export { ensure, refreshBalance, onPaymentFinished, renderAll, renderHead, renderBody, update };
