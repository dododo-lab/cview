// 채팅 패널 — 지난 채팅 읽기(87차): 올려 읽는 동안 보고 있는 곳의 시각 알약, '새 메시지'로 내려간 뒤 '읽던 곳으로'.
//   1.0 화면 구조 개편 — 예전엔 ChatPanel 프로토타입에 mixMethods 로 붙인 메서드 묶음(this = ChatPanel)이었다. 알약·단추·타이머·
//   읽던 자리는 이 객체(ChatReadback, panel.readback)가 갖고, 패널에서 읽는 것(목록·따라가기·마우스 멈춤·버림·숨김)은 생성자에
//   넘긴 host 로만 읽는다. 동작은 그대로다.
// 둘 다 목록 위쪽의 같은 자리(.chat-when-slot, 높이 0)에 뜬다 — 목록을 밀지 않고, 줄 DOM 도 건드리지 않는다.
import { toast } from './dom.js';
import { viewAnchor } from './chat-follow.js';
import { timeText } from './chat-line-html.js';
import { setHidden } from './chat-shared.js';

const WHEN_EVERY_MS = 120; // 스크롤하는 동안 시각을 다시 읽는 간격
const WHEN_IDLE_MS = 1400; // 멈추면 이만큼 뒤에 사라진다 — 읽는 글을 가리지 않게
const RETURN_MS = 6000;
const UP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>';

/** 알약 글 — 1분 안이면 빈 글(띄우지 않는다). 오늘이 아니면 날짜도. 순수 함수. */
export function readbackLabel(ts, now = Date.now()) {
  const t = Number(ts);
  const min = Math.floor((now - t) / 60000);
  if (!t || !(min >= 1)) return '';
  const d = new Date(t);
  const day = d.toDateString() === new Date(now).toDateString() ? '' : `${d.getMonth() + 1}월 ${d.getDate()}일 `;
  const ago = min < 60 ? `${min}분 전` : min < 1440 ? `${Math.floor(min / 60)}시간 전` : `${Math.floor(min / 1440)}일 전`;
  return `${day}${timeText(t)} · ${ago}`;
}

/**
 * @typedef {object} ReadbackHost
 * @property {() => any} follower 따라가기(chat-follow.js chatFollower) — 패널이 이 객체보다 늦게 만든다
 * @property {() => boolean} paused 마우스를 올려 흐름을 잠시 세웠는가(hoverPause)
 * @property {() => boolean} destroyed 버린 패널인가
 * @property {() => boolean} listHidden 목록이 숨어 있는가
 */

export class ChatReadback {
  /** @param {HTMLElement} list 채팅 목록 @param {ReadbackHost} host */
  constructor(list, host) {
    this.list = list;
    this.host = host;
    this.whenTimer = 0;
    this.whenAt = 0;
    this.whenIdle = 0;
    this.returnTimer = 0;
    /** @type {any} 읽던 자리(viewAnchor) */
    this.returnSpot = null;

    const slot = document.createElement('div');
    slot.className = 'chat-when-slot';
    // 시각은 줄마다 있어 화면 읽기에는 되풀이다 — 눈으로 보는 표시로만
    slot.innerHTML = `<span class="chat-when" aria-hidden="true" hidden></span><button type="button" class="chat-return" hidden>${UP}<span>읽던 곳으로</span></button>`;
    this.list.before(slot);
    this.whenPill = slot.firstElementChild;
    this.returnButton = slot.lastElementChild;
    this.returnButton.addEventListener('click', () => this.returnToReading());
  }

  /** 스크롤 이벤트마다 — 바닥을 따라가는 중이면 곧바로 끝난다(붐비는 채팅의 스크롤 비용을 늘리지 않는다). */
  note() {
    if (!this.whenPill) return;
    // 이 듣기는 따라가기(Follower)의 듣기보다 먼저 불려, 막 올린 첫 스크롤에서는 stuck 이 아직 참이다 — 손이 닿은 스크롤이면 잠시 뒤 다시 본다
    if ((this.host.follower().stuck && !this.host.follower().userActive) || this.host.paused()) { this.hideWhen(); return; }
    if (this.whenTimer) return;
    const wait = Math.max(0, (this.whenAt || 0) + WHEN_EVERY_MS - performance.now());
    this.whenTimer = setTimeout(() => {
      this.whenTimer = 0;
      this.whenAt = performance.now();
      if (this.host.destroyed() || this.host.follower().stuck || this.host.listHidden()) { this.hideWhen(); return; }
      let line = viewAnchor(this.list)?.el;
      let ts = 0;
      for (let i = 0; line && i < 8 && !ts; i++, line = line.nextElementSibling) ts = Number(line.querySelector('.chat-time[data-ts]')?.dataset.ts) || 0;
      const text = this.returnButton.hidden ? readbackLabel(ts) : '';
      if (!text) { this.hideWhen(); return; }
      if (this.whenPill.textContent !== text) this.whenPill.textContent = text;
      setHidden(this.whenPill, false);
      clearTimeout(this.whenIdle);
      this.whenIdle = setTimeout(() => this.hideWhen(), WHEN_IDLE_MS);
    }, wait);
  }

  hideWhen() {
    if (this.whenTimer) { clearTimeout(this.whenTimer); this.whenTimer = 0; }
    if (this.whenPill && !this.whenPill.hidden) { clearTimeout(this.whenIdle); this.whenPill.hidden = true; }
  }

  /** 지금 읽는 자리 — 한 화면 넘게 올려 읽을 때만(조금 올린 것은 바로 다시 올리면 된다). */
  readingSpot() {
    const l = this.list;
    if (l.scrollHeight - l.scrollTop - l.clientHeight < l.clientHeight) return null;
    return viewAnchor(l);
  }

  offerReturn(spot) {
    clearTimeout(this.returnTimer);
    this.returnSpot = spot;
    setHidden(this.returnButton, !spot);
    if (!spot) return;
    this.hideWhen();
    const expire = () => {
      // 초점이 있거나 마우스를 올려 두면 누르려는 중이다 — 조금 더 둔다
      if (this.returnButton.matches(':hover, :focus-visible')) { this.returnTimer = setTimeout(expire, 1500); return; }
      this.offerReturn(null);
    };
    this.returnTimer = setTimeout(expire, RETURN_MS);
  }

  returnToReading() {
    const spot = this.returnSpot;
    const focused = this.returnButton.contains(document.activeElement);
    this.offerReturn(null);
    if (focused) this.list.focus({ preventScroll: true });
    if (!spot || !spot.el.isConnected || spot.el.offsetParent === null) { toast('읽던 자리는 이미 지나갔습니다', 1800); return; }
    this.host.follower().stopGlide();
    this.host.follower().stuck = false;
    this.list.scrollTop += spot.el.getBoundingClientRect().top - this.list.getBoundingClientRect().top - spot.y;
    this.host.follower().hold();
  }

  /** 목록을 비우거나 패널을 버릴 때 */
  clear() {
    if (!this.whenPill) return;
    this.hideWhen();
    this.offerReturn(null);
  }
}
