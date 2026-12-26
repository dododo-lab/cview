// 응원 센터(support-hub.js) 이벤트 — 누르기·입력·키, 탭 바꾸기, 받는 사람 목록 열기/바꾸기.
// 2026-12-08 support-hub.js 모듈 분할로 옮겼다.
import { api } from './api.js';
import { toast } from './dom.js';
import { armConfirm, isArmed } from './confirm.js';
import { won, parseAmount, mmss, parseMmss, tierOptions } from './support.js';
import { closeSupportHub } from './support-hub.js';
import { blankForms, H, entry, announce, setReason, disarm, pathTab, openWeb } from './support-hub-state.js';
import { showProhibited, syncRadios, checkRadio } from './support-hub-parts.js';
import { ensure, refreshBalance, renderHead, renderBody, update } from './support-hub-render.js';
import { parseVideoInput } from './support-hub-video.js';
import { monthsHtml } from './support-hub-subscribe.js';
import { openCharge, closeCharge } from './support-hub-charge.js';
import { armedLabel, send } from './support-hub-send.js';

// MARK: - 이벤트

function onClick(e) {
  const t = e.target.closest('button, [role="radio"], [role="option"], [data-tab]');
  if (!t || !H.sheet?.contains(t)) return;
  if (t.dataset.act === 'send' && t.getAttribute('aria-disabled') === 'true') {
    announce(H.sheet.querySelector('#hub-reason').textContent);
    return;
  }
  if (t.dataset.tab) { selectTab(t.dataset.tab, false); return; }
  if (t.dataset.goto) { selectTab(t.dataset.goto, true); return; }
  if (t.dataset.target) { switchTarget(t.dataset.target); return; }
  const fc = H.forms.cheese;
  if (t.dataset.step != null) {
    const n = Number(t.dataset.step);
    const max = entry('cheese')?.value?.maxAmount || 3_000_000;
    fc.amount = n ? Math.min(fc.amount + n, max) : 0;
    syncInput('#d-amount', fc.amount);
    disarm();
    update();
    return;
  }
  if (t.dataset.jstep != null) {
    const n = Number(t.dataset.jstep);
    // [79차] 치즈 단계 칩처럼 상한에서 멈춘다 — 예전엔 계속 누르면 상한을 넘어 막힘 문구만 나왔다.
    const jmax = entry('mission')?.value?.maxAmount || 3_000_000;
    H.forms.mission.join = n ? Math.min(H.forms.mission.join + n, jmax) : 0;
    syncInput('#m-join', H.forms.mission.join);
    disarm();
    update();
    return;
  }
  if (t.dataset.prize) {
    H.forms.mission.prize = Number(t.dataset.prize);
    syncInput('#m-prize', H.forms.mission.prize);
    for (const c of H.sheet.querySelectorAll('[data-prize]')) { const on = c === t; c.classList.toggle('active', on); c.setAttribute('aria-pressed', String(on)); }
    disarm();
    update();
    return;
  }
  if (t.dataset.time) {
    const f = H.forms.mission;
    f.custom = t.dataset.time === 'custom';
    if (!f.custom) f.minutes = Number(t.dataset.time);
    checkRadio(t);
    H.sheet.querySelector('[data-custom-time]').hidden = !f.custom;
    if (f.custom) H.sheet.querySelector('#m-custom').focus({ preventScroll: true });
    disarm();
    update();
    return;
  }
  if (t.dataset.mode) {
    H.forms.mission.mode = t.dataset.mode;
    H.prohibited = null;
    renderBody();
    H.sheet.querySelector(`[data-mode="${t.dataset.mode}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (t.dataset.pick && t.getAttribute('aria-disabled') === 'true') { announce('시간이 끝난 미션입니다'); return; }
  if (t.dataset.pick) { H.forms.mission.pick = t.dataset.pick; checkRadio(t); disarm(); update(); return; }
  if (t.dataset.tier) {
    H.forms.sub.tier = Number(t.dataset.tier);
    checkRadio(t);
    const sp = entry('subscribe')?.value;
    const tier = sp && tierOptions(sp.tiers).find((x) => x.tier === H.forms.sub.tier);
    if (tier) {
      if (!tier.months.some((m) => m.month === H.forms.sub.month)) H.forms.sub.month = tier.months[0].month;
      const seg = H.sheet.querySelector('[data-months-seg]');
      seg.innerHTML = monthsHtml(tier);
      syncRadios();
    }
    update();
    return;
  }
  if (t.dataset.month) { H.forms.sub.month = Number(t.dataset.month); checkRadio(t); update(); return; }
  if (t.dataset.qty) { H.charge.pick = Number(t.dataset.qty); checkRadio(t); update(); return; }
  if (t.dataset.secStep) {
    H.forms.video.sec += Number(t.dataset.secStep);
    disarm();
    update();
    if (t.disabled) H.sheet.querySelector('#v-sec').focus({ preventScroll: true });
    return;
  }
  switch (t.dataset.act) {
    case 'close': closeSupportHub(); return;
    case 'login': closeSupportHub({ refocus: false }); window.dispatchEvent(new Event('cview:login')); return;
    case 'retry': ensure(H.tab, { force: true }); return;
    case 'web': openWeb(); return;
    case 'toggle-targets': toggleTargets(!H.listOpen); return;
    case 'reload-balance': refreshBalance().then(() => { if (H.sheet && H.balance == null) toast('보유 치즈를 아직 읽지 못했습니다'); }); return;
    case 'charge': H.chargeFrom = t.classList.contains('sf-btn') ? 'shortfall' : 'head'; openCharge(Number(t.dataset.need) || 0); return;
    case 'charge-back': closeCharge(); return;
    case 'pay-charge': {
      if (t.getAttribute('aria-disabled') === 'true') return;
      t.setAttribute('aria-disabled', 'true');
      const qty = H.charge.pick;
      api.cheeseChargeBegin(qty).then(() => {
        toast('결제 창에서 충전을 마쳐 주세요 — 창이 닫히면 보유 치즈를 다시 읽어요', 3000);
        if (H.sheet && H.view === 'charge') closeCharge();
      }, (er) => {
        toast(er.message || '결제 창을 열지 못했습니다');
        t.setAttribute('aria-disabled', 'false');
      });
      return;
    }
    case 'pay-sub': {
      const f = H.forms.sub;
      if (f.paying || t.getAttribute('aria-disabled') === 'true') return;
      f.paying = true;
      update();
      const channelId = H.target.channelId;
      api.subscriptionBegin(channelId, f.tier, f.month).catch((er) => {
        toast(er.message || '결제 창을 열지 못했습니다');
        f.paying = false;
        if (H.sheet && H.target.channelId === channelId) update();
      });
      return;
    }
    case 'vclear': {
      H.forms.video = { ...blankForms().video, anon: H.forms.video.anon, text: H.forms.video.text };
      clearTimeout(H.lookupTimer);
      H.lookupSeq += 1;
      H.sheet.querySelector('#v-url').value = '';
      update();
      H.sheet.querySelector('#v-url').focus({ preventScroll: true });
      return;
    }
    case 'edit-text': {
      showProhibited(false);
      H.prohibited = null;
      update();
      const el = H.sheet.querySelector('#d-text, #v-text, #m-title');
      el?.focus({ preventScroll: true });
      el?.select?.();
      return;
    }
    case 'send-masked': {
      const kind = H.prohibited;
      if (!kind) return;
      showProhibited(false);
      H.prohibited = null;
      send(kind, true);
      return;
    }
    case 'send': {
      const kind = t.dataset.kind;
      if (!armConfirm(t, { armedLabel: armedLabel(kind), what: pathTab().label })) return;
      send(kind, false);
      return;
    }
    default:
  }
}

function syncInput(sel, n) {
  const el = H.sheet.querySelector(sel);
  if (el) el.value = n ? won(n) : '';
}

function onInput(e) {
  const el = e.target;
  const k = el.dataset?.f;
  if (!k) return;
  const live = e.type === 'input';
  // 결과를 모르던 후원 — 사용자가 내용을 다시 정하면 확인한 것으로 보고 보내기를 다시 연다.
  // [79차] 익명 체크만 껐다 켜는 것은 내용을 바꾼 것이 아니다 — 예전엔 두 번 누르면 같은 후원을 다시 보낼 수 있었다.
  if (H.uncertain && !/-j?anon$/.test(k)) { H.uncertain = false; setReason(''); }
  switch (k) {
    case 'd-amount': case 'm-prize': case 'm-join': {
      const n = parseAmount(el.value);
      if (k === 'd-amount') H.forms.cheese.amount = n;
      if (k === 'm-prize') {
        H.forms.mission.prize = n;
        for (const c of H.sheet.querySelectorAll('[data-prize]')) { const on = Number(c.dataset.prize) === n; c.classList.toggle('active', on); c.setAttribute('aria-pressed', String(on)); }
      }
      if (k === 'm-join') H.forms.mission.join = n;
      // 입력 중 천 단위 쉼표 — 커서를 숫자 기준으로 지킨다.
      if (live) {
        const digitsBefore = el.value.slice(0, el.selectionStart ?? el.value.length).replace(/[^0-9]/g, '').length;
        el.value = n ? won(n) : '';
        let pos = 0;
        let seen = 0;
        while (pos < el.value.length && seen < digitsBefore) { if (/\d/.test(el.value[pos])) seen += 1; pos += 1; }
        try { el.setSelectionRange(pos, pos); } catch { /* 일부 입력 종류는 고를 수 없다 */ }
      }
      if (live) disarm();
      break;
    }
    case 'd-text':
      H.forms.cheese.text = el.value;
      if (live) { showProhibited(false); H.prohibited = null; disarm(); }
      break;
    case 'v-text':
      H.forms.video.text = el.value;
      if (live) { showProhibited(false); H.prohibited = null; disarm(); }
      break;
    case 'm-title':
      H.forms.mission.text = el.value;
      if (live) { showProhibited(false); H.prohibited = null; disarm(); }
      break;
    case 'd-anon': H.forms.cheese.anon = el.checked; break;
    case 'v-anon': H.forms.video.anon = el.checked; break;
    case 'm-anon': case 'm-janon': H.forms.mission.anon = el.checked; break;
    case 'v-url':
      if (!live && H.forms.video.url === el.value) return;
      H.forms.video.url = el.value;
      parseVideoInput();
      disarm();
      break;
    case 'v-start': {
      const f = H.forms.video;
      f.startText = el.value;
      const sec = parseMmss(el.value);
      const dur = f.meta?.duration || 0;
      if (sec == null) f.startError = 'MM:SS 꼴로 적어 주세요 (예: 01:30)';
      else if (dur && sec >= dur) f.startError = `영상 길이(${mmss(dur)}) 안에서 골라 주세요`;
      else { f.startError = ''; f.start = sec; }
      if (!live && !f.startError) { f.startText = mmss(f.start); el.value = f.startText; }
      if (live) disarm();
      break;
    }
    case 'v-sec': H.forms.video.sec = Number(el.value); disarm(); break;
    case 'm-custom': H.forms.mission.customMin = el.value; if (live) disarm(); break;
    default:
  }
  update();
}

function selectTab(tab, focus) {
  if (tab === H.tab && H.view === 'main') return;
  if (H.sending) return;
  disarm();
  // [79차] 결과 모름 잠금은 받는 사람·탭마다 남는다(support-hub-state uncertain) — 여기서 풀지 않는다.
  H.tab = tab;
  H.view = 'main';
  H.prohibited = null;
  for (const b of H.sheet.querySelectorAll('[role="tab"]')) {
    const on = b.dataset.tab === tab;
    b.setAttribute('aria-selected', String(on));
    b.classList.toggle('active', on);
    b.tabIndex = on ? 0 : -1;
  }
  H.sheet.querySelector('#hub-panel').setAttribute('aria-labelledby', `hub-tab-${tab}`);
  renderBody();
  ensure(tab);
  if (focus) H.sheet.querySelector(`#hub-tab-${tab}`)?.focus({ preventScroll: true });
}

function toggleTargets(open) {
  const list = H.sheet.querySelector('#hub-targets');
  const btn = H.sheet.querySelector('.hub-switch');
  if (!list || !btn) return;
  H.listOpen = open;
  list.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
  if (open) {
    const cur = list.querySelector('[aria-selected="true"]') || list.firstElementChild;
    list.setAttribute('aria-activedescendant', cur.id);
    for (const o of list.children) o.classList.toggle('active', o === cur);
    list.focus({ preventScroll: true });
  } else {
    btn.focus({ preventScroll: true });
  }
}

/** 받는 사람을 바꾼다 — 무장을 풀고, 금액은 남기되 새 사람 설정으로 다시 맞추고, 바뀐 걸 알린다. */
function switchTarget(channelId) {
  H.listOpen = false;
  if (channelId === H.target.channelId) { renderHead(); H.sheet.querySelector('.hub-switch')?.focus({ preventScroll: true }); return; }
  const next = H.targets.find((t) => t.channelId === channelId);
  if (!next) return;
  if (H.sending) return;
  disarm();
  H.seq += 1;
  // 떠나는 사람 화면에서 시작한 영상 조회는 버린다 — 늦게 끝나면 새 사람 화면의 시작 시각 칸을 덮어썼다.
  clearTimeout(H.lookupTimer);
  H.lookupSeq += 1;
  // [79차] 결과 모름 잠금은 받는 사람·탭마다 남는다(support-hub-state uncertain) — 여기서 풀지 않는다.
  H.prohibited = null;
  // 떠나는 사람의 초안을 남기고, 전에 쓰던 사람이면 그 초안을 되살린다. 처음 가는 사람은 치즈 금액·미션 방식만 이어 받는다.
  const keep = H.forms;
  H.drafts.set(H.target.channelId, keep);
  H.target = { channelId: next.channelId, channelName: next.channelName || '', imageUrl: next.imageUrl || '', liveTitle: next.liveTitle || '' };
  const saved = H.drafts.get(next.channelId);
  if (saved) {
    H.forms = saved;
  } else {
    H.forms = blankForms();
    H.forms.cheese = { ...keep.cheese };
    H.forms.mission.mode = keep.mission.mode;
  }
  // 영상 조회·구독 결제 중 표시는 그 사람 화면의 일이라 되살리지 않는다.
  H.forms.video.looking = false;
  H.forms.sub.paying = false;
  // 되살린 영상 주소의 정보가 없으면(조회 도중 떠났음) 이 사람 기준으로 다시 확인한다.
  if (saved && H.forms.video.url.trim() && !H.forms.video.meta) parseVideoInput();
  H.view = 'main';
  renderHead();
  renderBody();
  ensure(H.tab);
  const name = H.target.channelName || '채널';
  announce(`받는 사람이 ${name}(으)로 바뀌었습니다`);
  toast(`받는 사람: ${name}`, 1600);
  const ctx = H.sheet.querySelector('.hub-ctx');
  ctx?.classList.add('flash');
  setTimeout(() => H.sheet?.querySelector('.hub-ctx')?.classList.remove('flash'), 900);
  H.sheet.querySelector('.hub-switch')?.focus({ preventScroll: true });
}

function noteArmed(e) {
  H.wasArmed = e.key === 'Escape' && isArmed(H.sheet?.querySelector('[data-act="send"]'));
}

function onKey(e) {
  if (!H.sheet) return;
  // 시트 안 키는 시청 단축키(Space·M·←/→·↑/↓)로 새지 않는다.
  e.stopPropagation();
  const list = e.target.closest?.('#hub-targets');
  if (list) {
    const opts = [...list.querySelectorAll('[role="option"]')];
    let i = opts.findIndex((o) => o.id === list.getAttribute('aria-activedescendant'));
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      i = e.key === 'Home' ? 0 : e.key === 'End' ? opts.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
      list.setAttribute('aria-activedescendant', opts[i].id);
      for (const o of opts) o.classList.toggle('active', o === opts[i]);
      opts[i].scrollIntoView({ block: 'nearest' });
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (opts[i]) switchTarget(opts[i].dataset.target); return; }
    if (e.key === 'Escape') { e.preventDefault(); toggleTargets(false); return; }
    if (e.key === 'Tab') toggleTargets(false);
  }
  if (e.key === 'Escape') {
    // 무장은 armConfirm 이 먼저(잡는 단계) 푼다 — 단추에 초점이 있으면 여기까지 오지 않는다.
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (H.listOpen) { toggleTargets(false); return; }
    if (disarm() || H.wasArmed) { H.wasArmed = false; update(); setReason('보내기를 취소했습니다', 'info'); return; }
    if (H.view === 'charge') { closeCharge(); return; }
    closeSupportHub();
    return;
  }
  if (e.target.getAttribute?.('role') === 'tab') {
    const tabs = [...H.sheet.querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(e.target);
    let j = null;
    if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
    if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
    if (e.key === 'Home') j = 0;
    if (e.key === 'End') j = tabs.length - 1;
    if (j != null) { e.preventDefault(); selectTab(tabs[j].dataset.tab, true); }
    return;
  }
  if (e.target.getAttribute?.('role') === 'radio') {
    const g = e.target.closest('[role="radiogroup"]');
    const rs = [...g.querySelectorAll('[role="radio"]')].filter((r) => !r.disabled && r.getAttribute('aria-disabled') !== 'true');
    const i = rs.indexOf(e.target);
    let j = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % rs.length;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + rs.length) % rs.length;
    if (e.key === 'Home') j = 0;
    if (e.key === 'End') j = rs.length - 1;
    if (j != null) {
      e.preventDefault();
      const label = rs[j].dataset.mode || rs[j].dataset.tier || rs[j].dataset.month || rs[j].dataset.qty || rs[j].dataset.time || rs[j].dataset.pick;
      rs[j].click();
      // 다시 그렸으면(미션 방식·티어) 같은 값의 새 단추로.
      const again = rs[j].isConnected ? rs[j] : g.isConnected ? null : H.sheet.querySelector(`[role="radio"][data-mode="${label}"], [role="radio"][data-tier="${label}"]`);
      (again || rs[j]).focus?.({ preventScroll: true });
      return;
    }
    if ((e.key === ' ' || e.key === 'Enter') && e.target.tagName !== 'BUTTON') { e.preventDefault(); e.target.click(); }
  }
}

export { onClick, onInput, noteArmed, onKey };
