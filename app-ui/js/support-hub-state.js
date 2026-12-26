// 응원 센터(support-hub.js) 공용 상태·작은 도움 함수 — 열린 시트 상태 H, 탭 목록, 받는 사람별 자료 열쇠, 알림·막힘 이유·보내기 단추.
// 2026-12-08 support-hub.js 모듈 분할로 옮겼다. H 는 const 객체라 다른 파일이 필드를 바꿔도 된다(다시 대입하는 let 은 두지 않는다).
import { api } from './api.js';
import { toast } from './dom.js';
import { disarm as disarmButton, isArmed } from './confirm.js';
import { SUPPORT_ICON as I, won, chzzkLiveUrl } from './support.js';
import { friendlyError } from './cards.js';

const TABS = [
  { key: 'cheese', label: '치즈 후원', icon: I.cheese },
  { key: 'video', label: '영상 후원', icon: I.video },
  { key: 'mission', label: '미션 후원', icon: I.mission },
  { key: 'subscribe', label: '구독', icon: I.subscribe },
];
const LOOKUP_DELAY_MS = 350;

const blankForms = () => ({
  cheese: { amount: 0, text: '', anon: false },
  video: { url: '', parsed: null, meta: null, looking: false, error: '', start: 0, startText: '00:00', startError: '', sec: 0, text: '', anon: false },
  mission: { mode: 'new', text: '', prize: 0, minutes: 30, custom: false, customMin: 15, pick: null, join: 0, anon: false },
  sub: { tier: 1, month: 1, paying: false },
});

/** 열린 응원 센터 상태(한 번에 하나). */
const H = {
  scrim: null, sheet: null, release: null, opener: null, target: null, targets: [], tab: 'cheese', view: 'main',
  listOpen: false, wasArmed: false, forms: blankForms(), data: new Map(), balance: null, sending: false, seq: 0, lookupTimer: 0, lookupSeq: 0,
  tick: null /* 미션 남은 시간 주기(visible-interval.js 손잡이) */, prohibited: null, charge: { pick: 5000, need: 0 },
  // 보낸 결과를 모름(응답 전에 연결이 끊김 등) — 다시 보내면 두 번 나갈 수 있어, 사용자가 입력을 다시 정할 때까지 보내기를 막는다.
  // [79차] 받는 사람·탭마다 — 예전엔 다른 탭에 갔다 오거나 받는 사람을 바꿨다 되돌리기만 해도(내용은 그대로) 풀려 같은 후원을
  // 다시 보낼 수 있었다. 이제 잠근 받는 사람·탭으로 돌아오면 다시 잠겨 있다. 쓰기는 지금 받는 사람·탭에 건다.
  uncertainKey: '',
  get uncertain() { return Boolean(this.uncertainKey) && this.uncertainKey === `${this.target?.channelId || ''}|${this.tab}`; },
  set uncertain(v) { this.uncertainKey = v ? `${this.target?.channelId || ''}|${this.tab}` : ''; },
  // 받는 사람별 초안(멀티라이브에서 받는 사람을 바꿨다 돌아오면 쓰던 영상·미션·구독 선택을 되살린다).
  drafts: new Map(),
  // 충전 하위 화면을 연 단추(돌아올 때 그 단추로 초점) — 'head'(머리 충전) 또는 'shortfall'(부족 상자).
  chargeFrom: 'head',
};

const UNCERTAIN_REASON = '보낸 결과를 확인하지 못했습니다 — 치지직 후원 내역을 확인한 뒤, 금액이나 메시지를 다시 정하면 보낼 수 있어요';

const key = (tab) => `${H.target.channelId}|${tab}`;
const entry = (tab = H.tab) => H.data.get(key(tab));

// MARK: - 알림·공용

function announce(text) {
  const live = H.sheet?.querySelector('#hub-live');
  if (!live) return;
  live.textContent = '';
  if (text) requestAnimationFrame(() => { if (live.isConnected) live.textContent = text; });
}

function setReason(text, tone = 'warn') {
  const r = H.sheet?.querySelector('#hub-reason');
  if (!r) return;
  // 보내는 중·결과 모름은 입력이 바뀌어 update 가 다시 돌아도 그 상태 문구가 남는다(보내기 단추 글자와 같은 상태를 말하게).
  if (H.view === 'main' && H.sending) { text = '보내는 중입니다 — 결과가 올 때까지 기다려 주세요'; tone = 'info'; }
  else if (H.view === 'main' && H.uncertain) { text = UNCERTAIN_REASON; tone = 'error'; }
  if (r.textContent !== text) r.textContent = text;
  r.dataset.tone = text ? tone : '';
}

/** 보내기 단추 글자·막힘 — 무장 중이 아니면 글자만 바꾼다(바뀔 때만). */
function setSend(label, blocked) {
  const btn = H.sheet?.querySelector('[data-act="send"]');
  if (!btn) return;
  const text = H.sending ? '보내는 중…' : H.uncertain ? '결과 확인 필요' : label;
  if (!isArmed(btn) && btn.textContent !== text) btn.textContent = text;
  const v = String(Boolean(blocked) || H.sending || H.uncertain);
  if (btn.getAttribute('aria-disabled') !== v) btn.setAttribute('aria-disabled', v);
}

/** 무장을 푼다(입력·받는 사람·탭이 바뀔 때). 풀었으면 true. */
function disarm() {
  const btn = H.sheet?.querySelector('[data-act="send"]');
  if (!isArmed(btn)) return false;
  disarmButton(btn);
  return true;
}

/** 보내는 동안 본문·받는 사람·탭을 잠근다(inert) — 바닥(이유·단추)은 남아 상태를 읽을 수 있다. */
function setBusy(on) {
  if (!H.sheet) return;
  for (const el of H.sheet.querySelectorAll('.hub-body, .hub-tabs, .hub-switch, .hub-targets, .hub-wallet')) el.inert = on;
  H.sheet.querySelector('.hub-body')?.setAttribute('aria-busy', String(on));
}

function focusFirst() {
  if (!H.sheet) return;
  const first = H.sheet.querySelector('[data-autofocus]:not([disabled])') || H.sheet.querySelector('[role="tab"][aria-selected="true"]');
  (first || H.sheet).focus({ preventScroll: true });
}

function syncBalance() {
  if (!H.sheet) return;
  const text = H.balance == null ? '–' : won(H.balance);
  for (const b of H.sheet.querySelectorAll('[data-balance]')) if (b.textContent !== text) b.textContent = text;
  H.sheet.querySelector('[data-balance-pill]')?.setAttribute('aria-label', `보유 치즈 ${text}`);
}

const pathTab = () => TABS.find((t) => t.key === H.tab);
const openWeb = () => api.openExternal(chzzkLiveUrl(H.target.channelId)).catch((e) => toast(friendlyError(e)));

export {
  TABS, LOOKUP_DELAY_MS, blankForms, H, key, entry, announce, setReason, setSend, disarm, setBusy, focusFirst, syncBalance, pathTab, openWeb,
};
