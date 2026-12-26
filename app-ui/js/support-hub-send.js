// 응원 센터(support-hub.js) 보내기 — 무장 글자, 치즈·영상·미션 후원 보내기와 결과(보냄·못 보냄·모름·금칙어) 처리.
// 2026-12-08 support-hub.js 모듈 분할로 옮겼다.
import { api } from './api.js';
import { toast } from './dom.js';
import { CODE_PROHIBITED_WORD, won } from './support.js';
import { closeSupportHub } from './support-hub.js';
import { H, entry, setReason, setSend, setBusy } from './support-hub-state.js';
import { showProhibited } from './support-hub-parts.js';
import { update } from './support-hub-render.js';
import { videoState } from './support-hub-video.js';
import { missionMinutes } from './support-hub-mission.js';

// MARK: - 보내기

function armedLabel(kind) {
  const name = H.target.channelName || '스트리머';
  const v = entry('video')?.value;
  if (kind === 'cheese') return `한 번 더 누르면 ${name}에게 ${won(H.forms.cheese.amount)}치즈를 보냅니다`;
  if (kind === 'video') return `한 번 더 누르면 ${name}에게 영상 후원 ${won(v ? videoState(v).cost : 0)}치즈를 보냅니다`;
  if (kind === 'mission-new') return `한 번 더 누르면 ${name}에게 ${won(H.forms.mission.prize)}치즈로 미션을 제안합니다`;
  return `한 번 더 누르면 미션에 ${won(H.forms.mission.join)}치즈를 더합니다`;
}

async function send(kind, replace = false) {
  if (H.sending) return;
  const channelId = H.target.channelId;
  const name = H.target.channelName || '스트리머';
  const seq = H.seq;
  let request;
  let done;
  let spend;
  if (kind === 'cheese') {
    const f = H.forms.cheese;
    spend = f.amount;
    request = () => api.donateCheese(channelId, f.amount, f.text, f.anon, replace);
    done = `${name}에게 ${won(f.amount)}치즈를 후원했습니다`;
  } else if (kind === 'video') {
    const f = H.forms.video;
    const { cost } = videoState(entry('video').value);
    spend = cost;
    request = () => api.donateVideo({ channelId, url: f.url.trim(), startSecond: f.start, endSecond: f.start + f.sec, description: f.text, anonymous: f.anon, expectedAmount: cost, replaceProhibitedWord: replace });
    done = `${name}에게 영상 후원 ${won(cost)}치즈를 보냈습니다`;
  } else if (kind === 'mission-new') {
    const f = H.forms.mission;
    spend = f.prize;
    request = () => api.donateMission({ channelId, amount: f.prize, text: f.text, durationSeconds: missionMinutes() * 60, anonymous: f.anon, replaceProhibitedWord: replace });
    done = `미션을 제안했습니다 — 스트리머가 수락하면 시작돼요`;
  } else {
    const f = H.forms.mission;
    spend = f.join;
    request = () => api.joinMission({ channelId, missionId: f.pick, amount: f.join, anonymous: f.anon });
    done = `미션에 ${won(f.join)}치즈를 더했습니다`;
  }
  const before = H.balance;
  H.sending = true;
  // 보내는 동안 입력·받는 사람·탭을 잠근다 — 결과가 오기 전에 다른 내용·다른 사람으로 또 보내지 않게(바닥 단추·닫기는 남긴다).
  setBusy(true);
  setSend('', true);
  setReason('');
  let r;
  try {
    r = await request();
  } catch (e) {
    // 오류가 응답 전 끊김이면 치즈가 이미 나갔을 수 있다 — 보유 치즈를 다시 읽어 보낸 것/안 보낸 것/모름을 가린다.
    // 예전엔 모두 '보내지 못했습니다'로 보이고 보내기를 다시 켜, 한 번 더 누르면 두 번 후원될 수 있었다.
    const message = e?.message || '보내지 못했습니다';
    let after = null;
    try { after = await api.cheeseBalance(); } catch { /* 모름 */ }
    const spent = before != null && after != null && spend > 0 && after <= before - spend;
    const kept = before != null && after != null && after === before;
    if (seq !== H.seq || !H.sheet) {
      // 시트를 닫았거나 받는 사람이 바뀐 뒤 — 결과를 조용히 버리지 않는다.
      toast(spent ? done : kept ? `${name}에게 보내지 못했습니다 — ${message}` : `${name}에게 보낸 결과를 확인하지 못했습니다 — 치지직 후원 내역을 확인해 주세요`, 4000);
      return;
    }
    H.sending = false;
    setBusy(false);
    if (after != null) H.balance = after;
    if (spent) {
      toast(`${done} (보유 치즈로 확인)`, 2800);
      closeSupportHub();
      return;
    }
    if (!kept) H.uncertain = true;
    update();
    if (kept) setReason(message, 'error');
    toast(kept ? message : '보낸 결과를 확인하지 못했습니다 — 다시 보내기 전에 치지직 후원 내역을 확인해 주세요', 4000);
    return;
  }
  if (seq !== H.seq || !H.sheet) {
    toast(r?.sent ? done : `${name}에게 보내지 못했습니다${r?.message ? ` — ${r.message}` : ''}`, 2400);
    return;
  }
  H.sending = false;
  setBusy(false);
  if (r.sent) {
    if (typeof r.balance === 'number') H.balance = r.balance;
    toast(done, 2400);
    closeSupportHub();
    return;
  }
  if (r.code === CODE_PROHIBITED_WORD && !replace && kind !== 'mission-join') {
    H.prohibited = kind;
    showProhibited(true);
    update();
    setReason('치지직이 메시지를 거절했습니다 — 치즈는 빠지지 않았습니다', 'error');
    const masked = H.sheet.querySelector('[data-act="send-masked"]');
    if (masked) masked.textContent = `금칙어 가리고 보내기`;
    masked?.focus({ preventScroll: true });
    return;
  }
  update();
  setReason(r.message || '보내지 못했습니다', 'error');
  toast(r.message || '보내지 못했습니다');
}

export { armedLabel, send };
