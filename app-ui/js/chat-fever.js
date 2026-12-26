// 피버타임 상태 — 채널마다 하나씩 들고, 그 채널을 보는 채팅 자리(FeverSlot)에 알린다. 화면은 chat-fever-view.js 가 그린다.
//   신호 연결부는 아직 없다: 치지직이 상태를 어떤 API·채팅 이벤트로 보내는지 확인하지 못했다(docs/research/fever-time.md).
//   그래서 기능 플래그가 꺼져 있다(setFeverEnabled) — 꺼진 동안에는 상태를 받지 않고, 그리기 모듈·타이머도 없다.
//   아래 필드 이름은 이 앱이 정한 것이다(치지직 응답의 이름이 아니다). 연결부가 확인한 신호를 이 모양으로 바꿔 넘긴다.
//   모르는 값은 넣지 않는다 — null 은 화면에서 그 부분만 숨고, 0 은 '0'이라는 뜻이다.

/**
 * @typedef {object} Fever 보일 상태(다듬은 뒤)
 * @property {'recruiting'|'active'|'ended'} phase 모집·진행·종료(정산 결과)
 * @property {string|null} roundId   회차 — 다른 회차의 늦은 값을 가린다
 * @property {number|null} revision  같은 회차 안의 순서
 * @property {number|null} targetLevel    지금 도전하는 레벨
 * @property {number|null} completedLevel 마지막으로 완료한 레벨(0 은 아직 없음)
 * @property {number|null} finalLevel     정산에서 확정된 레벨(0 은 LV.1 미완료)
 * @property {number|null} participants   모집된 인원
 * @property {number|null} required       모집할 인원
 * @property {number|null} progressPct    이번 레벨 진행률 0~100
 * @property {number|null} remainingCheese 레벨 업까지 남은 치즈
 * @property {number|null} remainingSubs   레벨 업까지 남은 구독 수
 * @property {number|null} endsAt         마감(이 기기 시계의 ms)
 * @property {number|null} nextEligibleAt 다시 시작할 수 있는 시각(이 기기 시계의 ms)
 */
/** @typedef {'recruit'|'start'|'level'|'end'} FeverEvent */
/** @typedef {{ channelId: string, name?: string }} FeverChannel */

/** 끝난 뒤 결과를 보이는 시간. */
export const END_SHOW_MS = 20000;
/** 마감이 지났는데 새 상태가 없을 때 '확인 중'으로 기다리는 시간 — 넘으면 카드를 치운다. */
export const OVERDUE_MS = 60000;

const PHASES = ['recruiting', 'active', 'ended'];
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const whole = (v, min = 0) => { const n = finite(v); return n !== null && n >= min ? Math.floor(n) : null; };
const text = (v) => (typeof v === 'string' && v ? v : null);

/**
 * 받은 값을 화면이 쓸 모양으로 다듬는다. 모르는 단계거나 객체가 아니면 null(표시 안 함), 이상한 값은 그 값만 null. 순수 함수.
 * serverNow 를 주면 마감을 이 기기 시계로 옮긴다(두 시계의 차이를 받은 순간에 잰다).
 * 단조 시계(performance.now)는 쓰지 않는다 — macOS 에서 잠자는 동안 멈춰 깨어난 뒤 남은 시간이 길게 보인다.
 * @returns {Fever|null}
 */
export function normalizeFever(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || !PHASES.includes(raw.phase)) return null;
  const targetLevel = whole(raw.targetLevel, 1);
  const pct = finite(raw.progressPct);
  const serverNow = whole(raw.serverNow, 1);
  const local = (v) => { const t = whole(v, 1); return t === null ? null : t + (serverNow === null ? 0 : now - serverNow); };
  return {
    phase: raw.phase,
    roundId: text(raw.roundId),
    revision: whole(raw.revision),
    targetLevel,
    // 완료한 단계는 도전 중인 단계보다 낮아야 한다
    completedLevel: ((n) => (n !== null && (targetLevel === null || n < targetLevel) ? n : null))(whole(raw.completedLevel)),
    finalLevel: raw.phase === 'ended' ? whole(raw.finalLevel) : null,
    participants: whole(raw.participants),
    required: whole(raw.required, 1),
    progressPct: pct === null ? null : Math.min(100, Math.max(0, pct)),
    remainingCheese: whole(raw.remainingCheese),
    remainingSubs: whole(raw.remainingSubs),
    endsAt: local(raw.endsAt),
    nextEligibleAt: local(raw.nextEligibleAt),
  };
}

/** 늦게 온 옛 상태인가 — 같은 회차의 낮은 순서, 순서를 모르면 낮은 도전 레벨이나 진행 중에 온 모집. 순수 함수. @param {Fever|null} prev @param {Fever} next */
export function feverIsStale(prev, next) {
  if (!prev) return false;
  if (prev.roundId && next.roundId && prev.roundId !== next.roundId) return false; // 새 회차
  if (prev.revision !== null && next.revision !== null) return next.revision < prev.revision;
  if (prev.phase === 'ended') return next.phase !== 'ended' && Boolean(prev.roundId && next.roundId);
  if (prev.phase === 'active' && next.phase === 'recruiting') return true;
  return next.phase === 'active' && prev.targetLevel !== null && next.targetLevel !== null && next.targetLevel < prev.targetLevel;
}

/** 앞 상태에서 무엇이 일어났나 — 모집·시작·레벨 업·종료, 아니면 null. 순수 함수. @param {Fever|null} prev @param {Fever|null} next @returns {FeverEvent|null} */
export function feverEvent(prev, next) {
  if (!next) return null;
  const from = prev && prev.phase !== 'ended' ? prev.phase : null;
  if (next.phase === 'ended') return prev?.phase === 'ended' ? null : 'end';
  if (next.phase === 'recruiting') return from ? null : 'recruit';
  if (from !== 'active') return 'start';
  return next.targetLevel !== null && prev.targetLevel !== null && next.targetLevel > prev.targetLevel ? 'level' : null;
}

/** 더 보이지 않을 상태인가. 순수 함수. @param {Fever} fever @param {number} at 받은 시각 @param {number} now */
export function feverExpired(fever, at, now) {
  if (fever.phase === 'ended') return now - at >= END_SHOW_MS;
  return fever.endsAt !== null && now - fever.endsAt >= OVERDUE_MS;
}

/** 채널 id → { fever, at, lost } — 이 창에서 보고 있는 채널만. lost: 연결이 끊긴 때(다시 상태를 받을 때까지 '확인 중'). */
const states = new Map();
/** @type {Set<FeverSlot>} */
const slots = new Set();
/** @type {Promise<typeof import('./chat-fever-view.js')>|null} */
let ui = null;
let enabled = false;
/** 연결부가 다는 '지금 상태를 다시 확인해 달라' 함수. @type {((channelId: string) => void)|null} */
let recheck = null;

const watching = (/** @type {string} */ id) => [...slots].some((s) => s.channels.some((c) => c.channelId === id));
const notify = (/** @type {string} */ id, change = null) => { for (const s of slots) if (s.channels.some((c) => c.channelId === id)) s.refresh(change); };

/** 아무도 보지 않는 채널의 상태는 버린다 — 나중에 다시 열었을 때 옛 상태가 보이지 않게. */
function dropUnwatched() {
  for (const id of states.keys()) if (!watching(id)) states.delete(id);
}

/** 기능 플래그. 끄면 상태·카드·타이머를 모두 걷는다. onRecheck — 연결부가 다는 다시 확인 함수. */
export function setFeverEnabled(on, onRecheck = null) {
  enabled = Boolean(on);
  recheck = enabled ? onRecheck : null;
  if (enabled) return;
  states.clear();
  for (const s of slots) s.clear();
}

/**
 * 채널의 지금 상태. checking — 마감이 지났거나 연결이 끊겨 숫자를 믿을 수 없다(확인 요청은 한 번만 보낸다). 지난 것은 지우고 null.
 * @returns {{ fever: Fever, checking: boolean }|null}
 */
export function feverOf(channelId, now = Date.now()) {
  const s = states.get(channelId);
  if (!s) return null;
  if (feverExpired(s.fever, s.at, now) || (s.lost && now - s.lost >= OVERDUE_MS)) { states.delete(channelId); return null; }
  const checking = s.fever.phase !== 'ended' && (Boolean(s.lost) || (s.fever.endsAt !== null && s.fever.endsAt <= now));
  if (checking && !s.asked) { s.asked = true; recheck?.(channelId); }
  return { fever: s.fever, checking };
}

/**
 * 채널의 피버타임 상태를 바꾼다 — 신호 연결부가 부른다. 플래그가 꺼졌거나 이 창에서 보고 있지 않은 채널이면 버린다.
 * 상태는 늘 완전한 것으로 넘긴다(부분 변경은 연결부가 합친다) — 레벨·남은 양·마감이 한 번에 바뀐다.
 * @param {string} channelId
 * @param {object|null} raw Fever 모양의 값(serverNow 를 함께 줄 수 있다), 진행 중이 아니면 null
 * @param {{ snapshot?: boolean, now?: number }} [opts] snapshot — 채널에 들어가거나 다시 연결했을 때 조회한 현재 상태. '시작'·'레벨 업'으로
 *   알리지 않고, 이미 끝난 상태면 보이지 않는다.
 */
export function setFever(channelId, raw, { snapshot = false, now = Date.now() } = {}) {
  if (!enabled || !channelId || !watching(channelId)) return;
  const had = states.has(channelId);
  const prev = feverOf(channelId, now)?.fever || null;
  let next = normalizeFever(raw, now);
  if (next && feverIsStale(prev, next)) return;
  if (next && snapshot && next.phase === 'ended') next = null;
  if (next && feverExpired(next, now, now)) next = null;
  if (!next && !had) return;
  const event = snapshot ? null : feverEvent(prev, next);
  if (next) {
    // 종료를 거듭 받아도 결과를 보이는 시간은 처음 받은 때부터 센다
    const at = next.phase === 'ended' && prev?.phase === 'ended' ? states.get(channelId).at : now;
    states.set(channelId, { fever: next, at, lost: 0, asked: false });
  } else states.delete(channelId);
  notify(channelId, event ? { channelId, event } : null);
}

/** 채팅 연결 상태 — 끊기면 새 상태를 받을 때까지 '확인 중'이다(다시 붙은 것만으로 옛 숫자를 되살리지 않는다). */
export function feverLink(channelId, state) {
  const s = states.get(channelId);
  if (!s || s.lost || !['reconnecting', 'failed', 'disconnected'].includes(state)) return;
  s.lost = Date.now();
  s.asked = false;
  notify(channelId);
}

/** 같은 채널이 새 방송(다른 채팅방)으로 바뀌었다 — 앞 방송의 상태를 버린다. */
export function dropFever(channelId) {
  if (states.delete(channelId)) notify(channelId);
}

/** 카드가 들어갈 자리 — 채팅 패널(채널 하나)이나 통합 목록(채널 여럿)이 만든다. */
export class FeverSlot {
  /**
   * @param {{ card: (el: HTMLElement) => void, detail: (el: HTMLElement) => void, focus?: () => HTMLElement|null }} place
   *   카드·상세 창을 문서에 넣는다(처음 보일 때 한 번). focus — 초점이 있던 카드가 사라질 때 옮길 곳
   * @param {{ merged?: boolean }} [opts] merged — 채널 이름을 함께 보인다
   */
  constructor(place, { merged = false } = {}) {
    this.place = place;
    this.merged = merged;
    /** @type {FeverChannel[]} */
    this.channels = [];
    /** @type {import('./chat-fever-view.js').FeverView|null} */
    this.view = null;
    this.gone = false;
    slots.add(this);
  }

  /** 볼 채널을 바꾼다. 같은 채널로 다시 연결하는 동안에는 상태가 남는다. @param {FeverChannel[]} channels */
  watch(channels) {
    const next = this.gone ? [] : channels.filter((c) => c && c.channelId);
    const same = next.length === this.channels.length && next.every((c, i) => c.channelId === this.channels[i].channelId && c.name === this.channels[i].name);
    if (same) return;
    this.channels = next;
    dropUnwatched();
    this.refresh();
  }

  /** 보일 채널과 상태. */
  items(now = Date.now()) {
    return this.channels.map((c) => ({ ...c, ...(feverOf(c.channelId, now) || { fever: null, checking: false }) })).filter((c) => c.fever);
  }

  /** 다시 그린다 — 보일 것이 없고 그린 적도 없으면 그리기 모듈을 불러오지 않는다. @param {{ channelId: string, event: FeverEvent }|null} [change] */
  refresh(change = null) {
    if (this.gone || (!this.view && !this.items().length)) return;
    ui ??= import('./chat-fever-view.js').catch((err) => { ui = null; throw err; });
    ui.then((m) => { if (!this.gone && (this.view || this.items().length)) m.paintFever(this, change); }, (err) => console.error('피버타임 화면을 불러오지 못했습니다', err));
  }

  clear() {
    this.view?.destroy();
    this.view = null;
  }

  destroy() {
    this.gone = true;
    this.channels = [];
    slots.delete(this);
    dropUnwatched();
    this.clear();
  }
}
