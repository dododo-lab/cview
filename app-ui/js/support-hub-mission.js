// 응원 센터(support-hub.js) 탭 3: 미션 후원 — 화면·미션 카드·남은 시간 초읽기·고치기. 2026-12-08 support-hub.js 모듈 분할로 옮겼다.
import { esc } from './dom.js';
import { SUPPORT_ICON as I, DONATION_STEPS, MISSION_PRESETS, MISSION_MINUTES, won, mmss, missionBlocker, textOverLimit } from './support.js';
import { H, entry, setReason, setSend } from './support-hub-state.js';
import {
  amountBox, stepChips, anonRow, shortfallBox, prohibitedBox, termsNote, sendActions, closeOnly, emptyState, syncShortfall,
} from './support-hub-parts.js';
import { update } from './support-hub-render.js';

// ── 탭 3: 미션 후원 ──
function missionView(mp) {
  const name = esc(H.target.channelName || '이 채널');
  if (!mp.active) {
    return {
      body: emptyState({ icon: I.mission, title: '미션 후원이 꺼져 있어요', desc: `${name} 님이 지금 미션 후원을 받지 않습니다.`,
        action: '<button type="button" class="btn" data-goto="cheese">치즈 후원으로</button>' }),
      actions: closeOnly,
    };
  }
  const f = H.forms.mission;
  const joinable = mp.missions.filter((m) => m.joinable);
  const pending = mp.missions.length - joinable.length;
  const mode = `<div class="segmented mode-seg" role="radiogroup" aria-label="미션 방식">
      <button type="button" class="seg${f.mode === 'new' ? ' active' : ''}" role="radio" aria-checked="${f.mode === 'new'}" data-mode="new">${I.plus}<span>새 미션 제안</span></button>
      <button type="button" class="seg${f.mode === 'join' ? ' active' : ''}" role="radio" aria-checked="${f.mode === 'join'}" data-mode="join">${I.users}<span>진행 중 미션 참여</span><span class="count-badge">${joinable.length}<span class="sr-only">건</span></span></button>
    </div>`;
  const maxMinutes = Math.floor(mp.maxSeconds / 60);
  if (f.mode === 'new') {
    return {
      body: `${termsNote(mp)}${mode}
        <div class="hub-field">
          <div class="field-head"><label for="m-title">미션 내용</label><span class="field-count" data-mcount></span></div>
          <input id="m-title" data-f="m-title" type="text" maxlength="${mp.maxText}" autocomplete="off" placeholder="예) 다음 판 1등 하기" value="${esc(f.text)}" data-autofocus aria-describedby="hub-reason">
          ${prohibitedBox()}
        </div>
        <div class="hub-field">
          <div class="field-head"><label for="m-prize">상금 치즈</label><span class="field-hint" id="m-prize-hint">${won(mp.minAmount)} ~ ${won(mp.maxAmount)}치즈</span></div>
          ${amountBox({ id: 'm-prize', value: f.prize, placeholder: `${won(mp.minAmount)}치즈부터`, describedby: 'm-prize-hint hub-reason' })}
          <div class="hub-chips" role="group" aria-label="상금 고르기">
            ${MISSION_PRESETS.map((n) => `<button type="button" class="chip${f.prize === n ? ' active' : ''}" data-prize="${n}" aria-pressed="${f.prize === n}">${won(n)}</button>`).join('')}
          </div>
        </div>
        <div class="hub-field">
          <div class="field-head"><span id="m-time-label">제한 시간</span></div>
          <div class="hub-chips" role="radiogroup" aria-labelledby="m-time-label">
            ${MISSION_MINUTES.map((n) => `<button type="button" class="chip${!f.custom && f.minutes === n ? ' active' : ''}" role="radio" aria-checked="${!f.custom && f.minutes === n}" data-time="${n}">${n}분</button>`).join('')}
            <button type="button" class="chip${f.custom ? ' active' : ''}" role="radio" aria-checked="${f.custom}" data-time="custom">직접 설정</button>
          </div>
          <div class="custom-time" data-custom-time ${f.custom ? '' : 'hidden'}>
            <label for="m-custom">분</label>
            <input id="m-custom" data-f="m-custom" type="number" min="1" max="${maxMinutes}" step="1" value="${esc(String(f.customMin))}" class="mono-input">
            <span class="field-hint">1~${won(maxMinutes)}분</span>
          </div>
        </div>
        <ol class="settle" aria-label="정산 안내">
          <li><span class="settle-no">1</span><div><b>제안</b><small>스트리머가 수락하면 제한 시간이 시작돼요. 수락 전까지 치즈는 보류돼요.</small></div></li>
          <li class="ok"><span class="settle-no">2</span><div><b>성공</b><small>스트리머가 성공으로 판정하면 상금이 전달돼요.</small></div></li>
          <li class="back"><span class="settle-no">3</span><div><b>실패 · 거절 · 시간 초과</b><small>${mp.failCheeringRate > 0 ? `상금의 ${mp.failCheeringRate}%는 응원으로 전달되고 나머지는 돌아와요.` : '보류한 치즈가 돌아와요.'}</small></div></li>
        </ol>
        ${shortfallBox()}
        ${anonRow('m-anon', f.anon, '익명으로 제안')}`,
      actions: sendActions('mission-new'),
    };
  }
  if (!joinable.length) {
    return {
      body: `${mode}${emptyState({ icon: I.mission, title: '진행 중인 미션이 없어요', desc: `${pending ? `수락을 기다리는 미션 ${pending}건은 수락된 뒤 참여할 수 있어요. ` : ''}새 미션을 제안해 첫 미션을 열어 보세요.`,
        action: '<button type="button" class="btn" data-mode="new">새 미션 제안하기</button>' })}`,
      actions: closeOnly,
    };
  }
  if (!joinable.some((m) => m.id === f.pick)) f.pick = joinable[0].id;
  return {
    body: `${termsNote(mp)}${mode}
      <div class="mission-list" role="radiogroup" aria-label="참여할 미션">
        ${joinable.map((m) => missionCard(m, m.id === f.pick)).join('')}
      </div>
      ${pending ? `<p class="fine">수락을 기다리는 미션 ${pending}건은 수락된 뒤 참여할 수 있어요.</p>` : ''}
      <div class="hub-field">
        <div class="field-head"><label for="m-join">더할 치즈</label><span class="field-hint" id="m-join-hint">${won(mp.minAmount)}치즈부터</span></div>
        ${amountBox({ id: 'm-join', value: f.join, placeholder: `${won(mp.minAmount)}치즈부터`, describedby: 'm-join-hint hub-reason', autofocus: true })}
        ${stepChips(DONATION_STEPS, 'jstep')}
      </div>
      ${shortfallBox()}
      ${anonRow('m-janon', f.anon, '익명으로 참여')}`,
    actions: sendActions('mission-join'),
  };
}

/** 미션 남은 초(끝 시각을 모르면 null). */
function missionLeft(m) {
  const end = Date.parse(m.endTime || '');
  return Number.isFinite(end) ? Math.max(0, Math.round((end - Date.now()) / 1000)) : null;
}

function missionCard(m, on) {
  const left = missionLeft(m);
  const pct = left != null && m.durationSeconds > 0 ? Math.min(100, Math.round((left / m.durationSeconds) * 100)) : 100;
  const id = esc(m.id);
  return `<div class="mcard" role="radio" aria-checked="${on}" tabindex="${on ? 0 : -1}" data-pick="${id}" aria-describedby="mc-${id}-meta">
    <div class="mcard-top"><span class="mcard-radio" aria-hidden="true"></span><b class="mcard-title">${esc(m.text || '미션')}</b></div>
    <div class="mcard-bar" role="progressbar" aria-label="남은 시간" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-valuetext="${left != null ? `${mmss(left)} 남음` : '남은 시간 모름'}"><span style="width:${pct}%"></span></div>
    <div class="mcard-meta" id="mc-${id}-meta">
      <span class="mm-left">${I.clock}<span data-left="${id}">${left != null ? mmss(left) : '–'}</span> 남음</span>
      <span class="mm-prize">${I.cheese}누적 <b>${won(m.totalAmount)}</b>치즈</span>
      <span class="mm-joined">${I.users}${won(m.participationCount)}명 · 제안 ${esc(m.by)}</span>
    </div>
  </div>`;
}

function tickMissions() {
  const e = entry('mission');
  if (!H.sheet || H.tab !== 'mission' || e?.state !== 'ok') return;
  for (const m of e.value.missions) {
    const el = H.sheet.querySelector(`[data-left="${CSS.escape(m.id)}"]`);
    const left = missionLeft(m);
    if (!el || left == null) continue;
    el.textContent = mmss(left);
    // 시간이 끝난 미션은 더 고를 수 없다 — 고른 채였으면 보내기도 막는다(보내면 치지직이 거절한다).
    const card = el.closest('.mcard');
    if (left === 0 && m.joinable) {
      m.joinable = false;
      card.setAttribute('aria-disabled', 'true');
      card.classList.add('is-ended');
      if (H.forms.mission.pick === m.id) update();
    }
    const bar = card.querySelector('.mcard-bar');
    const pct = m.durationSeconds > 0 ? Math.min(100, Math.round((left / m.durationSeconds) * 100)) : 100;
    bar.firstElementChild.style.width = `${pct}%`;
    bar.setAttribute('aria-valuenow', String(pct));
    bar.setAttribute('aria-valuetext', `${mmss(left)} 남음`);
  }
}

function missionMinutes() {
  const f = H.forms.mission;
  return f.custom ? Math.floor(Number(f.customMin) || 0) : f.minutes;
}

function updateMission(mp) {
  if (!mp.active) { setReason(''); return; }
  const f = H.forms.mission;
  if (f.mode === 'new') {
    const c = H.sheet.querySelector('[data-mcount]');
    if (c) c.textContent = `${[...f.text].length}/${mp.maxText}`;
    const minutes = missionMinutes();
    const why = (f.text.trim() && textOverLimit(f.text, mp.maxText)) || missionBlocker({ mode: 'new', live: mp.isLive, terms: mp.termsAgreed, text: f.text, amount: f.prize, min: mp.minAmount, max: mp.maxAmount, minutes, maxMinutes: Math.floor(mp.maxSeconds / 60), balance: H.balance });
    syncShortfall(f.prize);
    if (H.prohibited !== 'mission-new') setReason(why);
    setSend(f.prize ? `${minutes}분 미션 제안 · ${won(f.prize)}치즈` : '미션 제안하기', why);
    return;
  }
  const joinable = mp.missions.filter((m) => m.joinable);
  if (!joinable.length && !mp.missions.some((m) => m.id === f.pick)) { setReason(''); return; }
  const why = (!joinable.some((m) => m.id === f.pick) && f.pick ? '고른 미션의 시간이 끝났어요 — 다른 미션을 골라 주세요' : '') || missionBlocker({ mode: 'join', live: mp.isLive, terms: mp.termsAgreed, amount: f.join, min: mp.minAmount, max: mp.maxAmount, picked: joinable.some((m) => m.id === f.pick), balance: H.balance });
  syncShortfall(f.join);
  setReason(why);
  setSend(f.join ? `미션에 ${won(f.join)}치즈 더하기` : '미션에 참여하기', why);
}

export { missionView, tickMissions, missionMinutes, updateMission };
