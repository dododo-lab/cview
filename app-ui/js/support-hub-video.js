// 응원 센터(support-hub.js) 탭 2: 영상 후원 — 화면·금액 계산·고치기·영상 주소 읽기(조회). 2026-12-08 support-hub.js 모듈 분할로 옮겼다.
import { api } from './api.js';
import { esc, syncRangeFill } from './dom.js';
import { SUPPORT_ICON as I, won, mmss, parseVideoUrl, videoCost, videoSecondsRange, videoBlocker, textOverLimit } from './support.js';
import { LOOKUP_DELAY_MS, H, setReason, setSend } from './support-hub-state.js';
import {
  anonRow, shortfallBox, prohibitedBox, termsNote, sendActions, closeOnly, emptyState, webButton, syncShortfall,
} from './support-hub-parts.js';
import { update } from './support-hub-render.js';

// ── 탭 2: 영상 후원 ──
function videoView(v) {
  const name = esc(H.target.channelName || '이 채널');
  if (!v.active) {
    return {
      body: emptyState({ icon: I.video, title: '영상 후원이 꺼져 있어요', desc: `${name} 님이 지금 영상 후원을 받지 않습니다. 스트리머가 켜면 이 탭에서 바로 보낼 수 있어요.`,
        action: '<button type="button" class="btn" data-goto="cheese">치즈 후원으로</button>' }),
      actions: closeOnly,
    };
  }
  if (!v.pricePerSecond) {
    return {
      body: emptyState({ icon: I.video, title: '앱에서 영상 후원 가격을 확인하지 못했어요', desc: `${name} 님의 초당 가격을 받지 못해 금액을 미리 보일 수 없습니다. 보이지 않는 금액으로 보내지 않도록 치지직 웹에서 보내 주세요.`,
        action: webButton('치지직에서 영상 후원') }),
      actions: closeOnly,
    };
  }
  const f = H.forms.video;
  return {
    body: `
      ${termsNote(v)}
      <div class="policy-strip" role="note">${I.info}<span><b>초당 ${won(v.pricePerSecond)}치즈</b> · ${won(v.minAmount)}치즈부터 · ${v.maxSeconds ? `최대 ${v.maxSeconds}초` : '길이 제한 모름'} · ${name} 님 설정${v.subscriberOnly ? ' · 구독자 전용' : ''}</span></div>
      <div class="hub-field">
        <div class="field-head"><label for="v-url">영상 주소</label><span class="field-hint" id="v-url-hint">YouTube · 치지직 클립</span></div>
        <input id="v-url" data-f="v-url" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://youtu.be/…  또는  chzzk.naver.com/clips/…" value="${esc(f.url)}" aria-describedby="v-url-hint v-url-err" data-autofocus>
        <p class="field-err" id="v-url-err" data-url-err></p>
      </div>
      <div class="vcard-slot" data-vcard aria-live="polite"></div>
      <div class="v-controls" data-vcontrols>
        <div class="hub-field">
          <div class="field-head"><label for="v-start">시작 시각</label><span class="field-hint" id="v-start-hint">MM:SS</span></div>
          <input id="v-start" data-f="v-start" type="text" inputmode="numeric" autocomplete="off" class="mono-input" value="${esc(f.startText)}" aria-describedby="v-start-hint v-start-err">
          <p class="field-err" id="v-start-err" data-start-err></p>
        </div>
        <div class="hub-field">
          <div class="field-head"><span id="v-sec-label">재생 길이</span><span class="field-hint" data-sec-range></span></div>
          <div class="stepper" role="group" aria-labelledby="v-sec-label">
            <button type="button" class="icon-btn step-btn" data-sec-step="-1" aria-label="1초 줄이기">${I.minus}</button>
            <output class="step-out" data-sec-out for="v-sec" aria-live="off"></output>
            <button type="button" class="icon-btn step-btn" data-sec-step="1" aria-label="1초 늘리기">${I.plus}</button>
          </div>
          <input id="v-sec" data-f="v-sec" type="range" class="range air-range" aria-labelledby="v-sec-label">
        </div>
      </div>
      <div class="hub-field">
        <div class="field-head"><label for="v-text">영상 설명 <span class="opt">선택</span></label><span class="field-count" data-vcount aria-live="off"></span></div>
        <input id="v-text" data-f="v-text" type="text" maxlength="${v.maxText}" autocomplete="off" placeholder="채팅에 함께 보일 한마디" value="${esc(f.text)}">
        ${prohibitedBox()}
      </div>
      <div class="cost-box" data-cost aria-live="polite">
        <span class="cost-formula" data-cost-formula></span>
        <b class="cost-total"><span data-cost-total></span>치즈</b>
        <small class="cost-after" data-cost-after></small>
      </div>
      ${shortfallBox()}
      ${anonRow('v-anon', f.anon)}`,
    actions: sendActions('video'),
  };
}

function videoState(v) {
  const f = H.forms.video;
  const meta = f.meta;
  const range = videoSecondsRange(v, meta?.duration || 0, f.start);
  if (!f.sec) f.sec = Math.min(Math.max(range.min, 30), Math.max(range.min, range.max));
  f.sec = Math.max(range.min, Math.min(f.sec, Math.max(range.min, range.max)));
  const cost = meta ? videoCost(v, f.sec) : 0;
  return { meta, range, cost };
}

function updateVideo(v) {
  if (!v.active || !v.pricePerSecond) { setReason(''); return; }
  const f = H.forms.video;
  const { meta, range, cost } = videoState(v);
  H.sheet.querySelector('[data-url-err]').textContent = f.error;
  H.sheet.querySelector('#v-url').setAttribute('aria-invalid', String(Boolean(f.error)));
  const slot = H.sheet.querySelector('[data-vcard]');
  const k = f.looking ? 'loading' : meta ? `${f.url}|${meta.duration}` : 'empty';
  if (slot.dataset.key !== k) {
    slot.dataset.key = k;
    if (f.looking) {
      slot.innerHTML = `<div class="vcard is-empty"><span class="vthumb ghost" aria-hidden="true"><span class="spinner"></span></span><span class="vempty-text">영상 정보를 확인하는 중…</span></div>`;
    } else if (meta) {
      const src = meta.source === 'chzzk' ? '치지직 클립' : (f.parsed?.shorts ? 'Shorts' : 'YouTube');
      slot.innerHTML = `<div class="vcard">
          <div class="vthumb" aria-hidden="true">${meta.thumbnailUrl ? `<img src="${esc(meta.thumbnailUrl)}" alt="" referrerpolicy="no-referrer" decoding="async">` : `<span class="vplay">${I.play}</span>`}<span class="vsrc">${src}</span><span class="vlen">${mmss(meta.duration)}</span></div>
          <div class="vinfo"><b class="vtitle">${esc(meta.title || '제목 없는 영상')}</b>${meta.channelName ? `<span class="vauthor">${esc(meta.channelName)}</span>` : ''}<span class="vlen-text">영상 길이 ${mmss(meta.duration)}</span></div>
          <button type="button" class="icon-btn vclear" data-act="vclear" aria-label="고른 영상 지우기">${I.close}</button>
        </div>`;
    } else {
      slot.innerHTML = `<div class="vcard is-empty"><span class="vthumb ghost" aria-hidden="true">${I.video}</span><span class="vempty-text">주소를 넣으면 썸네일·제목·길이를 먼저 보여 드려요</span></div>`;
    }
  }
  const controls = H.sheet.querySelector('[data-vcontrols]');
  controls.classList.toggle('is-off', !meta);
  for (const el of controls.querySelectorAll('input, button')) el.disabled = !meta;
  H.sheet.querySelector('[data-start-err]').textContent = f.startError;
  H.sheet.querySelector('#v-start').setAttribute('aria-invalid', String(Boolean(f.startError)));
  const r = H.sheet.querySelector('#v-sec');
  const hi = Math.max(range.min, range.max);
  r.min = String(range.min);
  r.max = String(hi);
  if (r.value !== String(f.sec)) r.value = String(f.sec);
  syncRangeFill(r);
  r.setAttribute('aria-valuetext', `${f.sec}초`);
  H.sheet.querySelector('[data-sec-out]').textContent = `${f.sec}초`;
  H.sheet.querySelector('[data-sec-range]').textContent = meta ? `${range.min}~${hi}초` : '';
  H.sheet.querySelector('[data-sec-step="-1"]').disabled = !meta || f.sec <= range.min;
  H.sheet.querySelector('[data-sec-step="1"]').disabled = !meta || f.sec >= range.max;
  H.sheet.querySelector('[data-vcount]').textContent = `${[...f.text].length}/${v.maxText}`;
  H.sheet.querySelector('[data-cost-formula]').textContent = `${won(v.pricePerSecond)}치즈 × ${meta ? f.sec : '–'}초${meta && cost > v.pricePerSecond * f.sec ? ` (최소 ${won(v.minAmount)})` : ''}`;
  H.sheet.querySelector('[data-cost-total]').textContent = meta ? won(cost) : '–';
  H.sheet.querySelector('[data-cost-after]').textContent = meta && H.balance != null ? `보낸 뒤 ${won(Math.max(0, H.balance - cost))}치즈 남아요` : '';
  syncShortfall(cost);
  const why = (meta && textOverLimit(f.text, v.maxText)) || videoBlocker({ live: v.isLive, terms: v.termsAgreed, hasVideo: Boolean(meta), startError: f.startError, sec: f.sec, range, cost, balance: H.balance });
  // 조회가 실패했으면 그 까닭을 바닥에도 — 예전엔 주소를 넣었는데도 '보낼 영상 주소를 넣어 주세요'가 나왔다.
  if (H.prohibited !== 'video') setReason(f.looking ? '영상 정보를 확인하는 중입니다' : (!meta && f.error) || why, f.looking ? 'info' : 'warn');
  setSend(meta ? `영상 ${f.sec}초 후원 · ${won(cost)}치즈` : '영상 후원하기', why || f.looking);
}

function parseVideoInput() {
  const f = H.forms.video;
  const p = parseVideoUrl(f.url);
  f.parsed = p;
  f.meta = null;
  f.error = f.url.trim() && !p ? 'YouTube(watch·youtu.be·shorts) 또는 치지직 클립 주소만 보낼 수 있어요' : '';
  f.start = p?.startSec || 0;
  f.startText = mmss(f.start);
  f.startError = '';
  f.sec = 0;
  const st = H.sheet?.querySelector('#v-start');
  if (st) st.value = f.startText;
  clearTimeout(H.lookupTimer);
  H.lookupSeq += 1;
  f.looking = Boolean(p);
  if (!p) return;
  const seq = H.lookupSeq;
  const channelId = H.target.channelId;
  const url = f.url.trim();
  // 이 조회의 답을 아직 이 화면에 써도 되는가 — 그사이 주소·받는 사람·초안이 바뀌지 않았을 때만.
  const current = () => seq === H.lookupSeq && Boolean(H.sheet) && H.target.channelId === channelId && H.forms.video === f;
  H.lookupTimer = setTimeout(async () => {
    try {
      const meta = await api.videoDonationLookup(channelId, url);
      if (!current()) return;
      f.meta = meta;
      if (meta.duration && f.start >= meta.duration) { f.start = 0; f.startText = mmss(0); const s = H.sheet.querySelector('#v-start'); if (s) s.value = f.startText; }
    } catch (e) {
      if (!current()) return;
      f.error = e.message || '영상 정보를 확인하지 못했습니다';
    }
    f.looking = false;
    update();
  }, LOOKUP_DELAY_MS);
}

export { videoView, videoState, updateVideo, parseVideoInput };
