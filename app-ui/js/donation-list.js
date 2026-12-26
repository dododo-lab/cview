// 후원 목록 — 채팅 머리의 후원 단추(새 후원 수 배지)와, 누르면 채팅 위에 펼쳐지는 목록 패널.
//
// 예전엔 채팅 머리 바로 아래에 후원·구독 칩 띠(.chat-events)와 주간 랭킹 줄(.donation-rank)이 늘 붙어 채팅 읽는 자리를
// 한두 줄 차지했다. 이제는 머리에 단추 하나만 두고, 새 후원이 오면 배지 수가 늘고 단추가 잠깐 반짝인다.
// - 패널: 합계(치즈·건수), 종류 거르기(전체·후원·미션·구독), 최신순·금액순 정렬, 주간 랭킹, 목록(시간·후원자·금액·종류·메시지).
//   항목을 누르면 채팅의 그 줄로 옮겨 잠깐 강조한다(줄이 목록에서 밀려났으면 알린다).
// - 키보드: 단추(Enter·Space)로 열면 첫 항목에 초점, ↑/↓·Home/End 로 항목 이동, Tab 은 패널 안에서 돈다(trapFocus),
//   Esc·✕ 로 닫으면 단추로 초점을 돌려준다. 바깥을 누르면 닫힌다.
// - 보관: 채팅에 연결한 뒤 들어온 후원·구독(입장 때 받은 지난 기록 포함) 최근 DONATION_LIST_MAX 건. 연결이 바뀌면 비운다.
//   배지는 지금 막 온 것(지난 기록 제외)만 센다.
// - 표시 규칙은 채팅 카드와 같다(donations.js) — 익명은 '익명', 비공개 금액은 금액 칸 없음, 색 단계 ev-lv-1~6.
// - 설정 chat.donationList: 'button'(기본 — 위쪽 띠 없음) · 'strip'(예전처럼 위쪽 띠·랭킹 줄도 보임).
// - 멀티라이브 멀티채팅 보기(통합·그리드·포커스)에서는 ml-multichat.js 가 모든 패인의 후원을 채널 이름과 함께 넣는다(feed).
import { esc, renderContent, toast, hideWithExit } from './dom.js';
import { api } from './api.js';
import { trapFocus } from './a11y.js';
import { eventMeta, donorName, donationKindLabel, formatCheese, EVENT_ICONS, ICON_CHEESE } from './donations.js';
import { chatPrefs, onChatPrefs } from './chat-prefs.js';
import { chatFollower } from './chat-follow.js';
import { REVEAL_LABEL } from './platform.js';
import { motionReduced } from './motion.js';
import { friendlyError } from './cards.js';

export const DONATION_LIST_MAX = 300;
/** 예전 위쪽 띠에 보이던 칩 수. */
const STRIP_MAX = 12;
export const DONATION_FILTERS = [['all', '전체'], ['cheese', '후원'], ['mission', '미션'], ['sub', '구독']];
export const DONATION_SORTS = [['recent', '최신순'], ['amount', '금액순']];
const FLASH_MS = 2200;
const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

/** 표시 방식 — 'button'(기본, 위쪽 띠 없음) · 'strip'(위쪽 띠도). */
export function donationListMode(p = chatPrefs()) {
  return p && p.donationList === 'strip' ? 'strip' : 'button';
}

/** 거르기 종류 — 'cheese'(채팅·영상·파티 후원) · 'mission' · 'sub'(구독·구독 선물). 후원·구독이 아니면 null. 순수 함수. */
export function donationCategory(m) {
  if (!m) return null;
  if (m.kind === 'subscription') return 'sub';
  if (m.kind !== 'donation') return null;
  return String(m.donationType || '').toLowerCase() === 'mission' ? 'mission' : 'cheese';
}

/** 공개된 치즈 금액(비공개·구독이면 0). 순수 함수. */
export function cheeseOf(m) {
  return m && m.kind === 'donation' && Number.isFinite(m.donationAmount) && m.donationAmount > 0 ? m.donationAmount : 0;
}

/**
 * 보이는 목록 — entries 는 최신이 앞(seq 큰 것). 금액순은 치즈가 많은 순, 같으면(비공개·구독 포함) 최신이 앞. 순수 함수.
 * @param {{m: object, seq: number}[]} entries
 */
export function viewDonations(entries, { filter = 'all', sort = 'recent' } = {}) {
  const list = filter === 'all' ? entries.slice() : entries.filter((e) => donationCategory(e.m) === filter);
  if (sort === 'amount') list.sort((a, b) => cheeseOf(b.m) - cheeseOf(a.m) || b.seq - a.seq);
  return list;
}

/** 합계 — 건수·공개된 치즈 합·종류별 건수. 순수 함수. */
export function donationTotals(entries) {
  const kinds = { cheese: 0, mission: 0, sub: 0 };
  let cheese = 0;
  for (const e of entries) {
    cheese += cheeseOf(e.m);
    const c = donationCategory(e.m);
    if (c) kinds[c] += 1;
  }
  return { count: entries.length, cheese, kinds };
}

/**
 * 이 방송(연결 뒤 모은 목록)의 후원자 순위 — 공개 치즈 합이 많은 순 상위 n 명. 익명·비공개 금액·구독은 뺀다(누군지·얼마인지
 * 모른다). 같은 합이면 최근에 후원한 사람이 앞. 순수 함수.
 * @returns {{ uid: string, name: string, cheese: number, count: number }[]}
 */
export function topDonors(entries, n = 3) {
  const by = new Map();
  for (const { m, seq } of entries) {
    const c = cheeseOf(m);
    if (!c || !m.userId || m.anonymous || donorName(m) === '익명') continue;
    const d = by.get(m.userId) || { uid: m.userId, name: donorName(m), cheese: 0, count: 0, last: 0 };
    d.cheese += c;
    d.count += 1;
    if (seq > d.last) { d.last = seq; d.name = donorName(m); }
    by.set(m.userId, d);
  }
  return [...by.values()].sort((a, b) => b.cheese - a.cheese || b.last - a.last).slice(0, n)
    .map(({ uid, name, cheese, count }) => ({ uid, name, cheese, count }));
}

/** 합계 한 줄 — '12,300치즈 · 5건'(치즈가 없으면 건수만). 순수 함수. */
export function totalsText({ count, cheese }) {
  const won = formatCheese(cheese);
  return `${won ? `${won} · ` : ''}${count}건`;
}

/** CSV 칸 — stats.js csvCell 과 같은 규칙(따옴표·수식 막기). 채팅 경로에 시청 리포트 모듈을 끌어오지 않게 따로 둔다. 순수 함수. */
export function csvField(v) {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let t = String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[",\r\n]|^\s|\s$/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

/**
 * 후원 목록 CSV(27차) — 지금 보이는 목록(거르기·정렬·후원자 고르기 그대로) 한 줄에 하나. 이모티콘은 :이름: 으로, 금액은
 * 숫자 칸(표 계산 앱에서 더할 수 있게 — 비공개·구독은 빈 칸). 맨 앞 BOM 은 엑셀이 한글을 깨뜨리지 않게. 순수 함수.
 * @param {{m: object, src?: {name: string}|null}[]} view
 */
export function donationsCsv(view) {
  const pad = (n) => String(n).padStart(2, '0');
  const when = (ms) => { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const multi = view.some((x) => x.src);
  const head = ['시각', ...(multi ? ['채널'] : []), '후원자', '종류', '치즈', '내용', '메시지'];
  const rows = view.map(({ m, src }) => {
    const e = eventMeta(m) || { title: '', value: '', detail: '', extra: '' };
    const kind = m.kind === 'donation' ? donationKindLabel(m.donationType) : e.title;
    const cheese = cheeseOf(m);
    // 내용 — 구독 개월·선물 인원·미션 글(금액은 치즈 칸에 있으니 후원이면 비운다)
    const info = [m.kind === 'donation' ? '' : e.value, e.detail, e.extra].filter(Boolean).join(' · ');
    const msg = String(m.content || '').replace(/\{:([^{}:]+):\}/g, ':$1:').replace(/\s+/g, ' ').trim();
    return [when(m.timestamp), ...(multi ? [src ? src.name : ''] : []), donorName(m), kind, cheese || null, info, msg];
  });
  return `﻿${[head, ...rows].map((r) => r.map(csvField).join(',')).join('\r\n')}\r\n`;
}

const ICON_SAVE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>';

function timeText(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const entryKey = (e) => `${e.src ? e.src.key : ''}|${e.m.id}`;
let ids = 0;

export class DonationList {
  /** @param {import('./chat.js').ChatPanel} panel */
  constructor(panel) {
    this.panel = panel;
    this.root = panel.root;
    this.header = panel.header;
    this.id = `dpl${++ids}`;
    this.entries = [];
    this.seq = 0;
    this.unseen = 0;
    this.filter = 'all';
    this.sort = 'recent';
    this.isOpen = false;
    /** 다른 곳이 채우는 중이면 그 이름(멀티라이브 'ml') — 이 패널 자신의 줄은 받지 않고, 연결이 바뀌어도 비우지 않는다. */
    this.external = null;
    /** 채팅 줄 찾기 — 기본은 이 패널 목록. 멀티라이브 멀티채팅은 통합 목록·칸에서 찾는다(setExternal). */
    this.findLine = (entry) => this.panel.list.querySelector(`.chat-line[data-id="${CSS.escape(entry.m.id)}"]`);
    this.presentKeys = () => new Set([...this.panel.list.querySelectorAll('.chat-line.ev[data-id]')].map((l) => `|${l.dataset.id}`));

    // ── 머리 단추 ──
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn chat-hbtn dp-btn';
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', `${this.id}-panel`);
    btn.innerHTML = `${ICON_CHEESE.replace('<svg ', '<svg aria-hidden="true" ')}<span class="dp-badge" aria-hidden="true" hidden></span>`;
    this.button = btn;
    this.badge = btn.querySelector('.dp-badge');
    const tools = this.header.querySelector('.chat-tools');
    if (tools) tools.before(btn); else this.header.append(btn);
    btn.addEventListener('click', () => (this.isOpen ? this.close() : this.open()));
    btn.addEventListener('animationend', () => btn.classList.remove('ping'));
    // [55차 B] 가려져(탭 전환 — 조상 display:none) 취소된 흔들기도 끝난 것으로 — 남은 .ping 이 다시 보일 때 처음부터 흔들었다.
    //   보이는 채 다시 거는 중(remove → 다음 프레임 add)의 늦은 취소는 새 흔들기를 지우지 않게 보이지 않을 때만.
    btn.addEventListener('animationcancel', () => { if (btn.checkVisibility?.() === false || !btn.isConnected) btn.classList.remove('ping'); });

    // ── 예전 위쪽 띠(설정 'strip' 일 때만) ──
    this.strip = document.createElement('div');
    this.strip.className = 'chat-events';
    this.strip.hidden = true;
    this.stripHtml = '';

    // ── 패널 ──
    const el = document.createElement('div');
    el.className = 'dp-panel';
    el.id = `${this.id}-panel`;
    el.hidden = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-labelledby', `${this.id}-title`);
    el.innerHTML = `
      <div class="dp-head">
        <strong class="dp-title" id="${this.id}-title">후원 목록</strong>
        <span class="dp-sum"></span>
        <button type="button" class="icon-btn dp-close" title="닫기 (Esc)" aria-label="후원 목록 닫기">${ICON_CLOSE}</button>
      </div>
      <div class="dp-rank-slot"></div>
      <div class="dp-donors" role="group" aria-label="이 방송 후원자 순위 — 누르면 그 사람 후원만" hidden></div>
      <div class="dp-controls">
        <div class="chips dp-filter" role="group" aria-label="종류 거르기">${DONATION_FILTERS.map(([v, l]) => `<button type="button" class="chip" data-dp-filter="${v}" aria-pressed="false"><span>${l}</span><span class="dp-count"></span></button>`).join('')}</div>
        <div class="segmented dp-sort" role="group" aria-label="정렬">${DONATION_SORTS.map(([v, l]) => `<button type="button" class="seg" data-dp-sort="${v}" aria-pressed="false">${l}</button>`).join('')}</div>
        <button type="button" class="icon-btn dp-export" title="지금 보이는 목록을 CSV로 저장" aria-label="후원 목록 CSV로 저장" disabled>${ICON_SAVE}</button>
      </div>
      <ul class="dp-list" aria-labelledby="${this.id}-title"></ul>
      <p class="dp-empty" hidden></p>
      <p class="dp-cap" hidden>최근 ${DONATION_LIST_MAX}건까지 보관합니다</p>`;
    this.el = el;
    this.sumEl = el.querySelector('.dp-sum');
    this.listEl = el.querySelector('.dp-list');
    this.emptyEl = el.querySelector('.dp-empty');
    this.capEl = el.querySelector('.dp-cap');
    this.rankSlot = el.querySelector('.dp-rank-slot');
    this.donorsEl = el.querySelector('.dp-donors');
    this.exportBtn = el.querySelector('.dp-export');
    /** 지금 보이는 목록(renderList 가 채운다) — CSV 내보내기가 같은 것을 쓴다. */
    this.view = [];
    /** 후원자 순위에서 고른 사람(사용자 ID) — 그 사람 후원만 보인다. */
    this.donor = null;
    this.root.append(el);
    el.addEventListener('click', (e) => this.onClick(e));
    el.addEventListener('keydown', (e) => this.onListKey(e));

    this.onOutside = (e) => {
      if (!this.el.contains(e.target) && !this.button.contains(e.target)) this.close({ restore: false });
    };
    this.onKey = (e) => {
      if (e.key !== 'Escape' || !this.isOpen) return;
      // 위에 뜬 시트·메뉴·팔레트가 있으면 그것이 먼저 닫힌다.
      if (document.querySelector('.sheet-scrim:not(.leaving), .ctx-menu, .palette-scrim:not([hidden], .exit-ghost)')) return;
      e.preventDefault();
      e.stopPropagation(); // 시청 화면 닫기(app.js Esc)·줄 고르기 해제까지 가지 않게
      this.close();
    };
    // 밖에서 hidden 으로 닫았을 때(app.js 의 Esc 처리 등) 상태를 맞춘다.
    new MutationObserver(() => { if (this.el.hidden && this.isOpen) this.close({ restore: false }); })
      .observe(el, { attributes: true, attributeFilter: ['hidden'] });
    // [56차 1059-C03] 관찰을 걸면 첫 통지가 크기가 그대로여도 온다 — 열 때 잰 크기(position)와 같으면 다시 재지 않는다
    this.ro = new ResizeObserver((entries) => { if (this.isOpen && !this.sameBoxes(entries)) this.position(); });

    this.mode = null;
    this.applyMode();
    this.renderButton();
    panel.cleanups.push(onChatPrefs(() => {
      this.applyMode();
      this.stripHtml = null; // 차단 목록이 바뀌었을 수 있다 — 띠도 다시
      this.renderStrip();
      if (this.isOpen) this.renderList();
    }));
    // 배지 ping 프레임도 취소한다(40차) — 닫힌 목록이면 close() 가 바로 돌아가 남은 rAF 가 버린 단추를 붙들었다.
    panel.cleanups.push(() => { cancelAnimationFrame(this.pingRaf); this.close({ restore: false }); });
  }

  /** 표시 방식(설정)에 맞춰 위쪽 띠·랭킹 줄을 머리 아래 또는 패널 안에 둔다. */
  applyMode() {
    const mode = donationListMode();
    if (mode === this.mode) return;
    this.mode = mode;
    const rank = this.panel.ranking && this.panel.ranking.el;
    if (mode === 'strip') {
      if (rank) this.header.after(rank);
      (rank || this.header).after(this.strip);
    } else {
      if (rank) this.rankSlot.append(rank);
      this.strip.remove();
    }
    this.root.classList.toggle('dp-strip-mode', mode === 'strip');
    this.renderStrip();
  }

  /**
   * 채팅 줄 묶음에서 후원·구독을 모은다.
   * @param {object[]} messages
   * @param {{ fresh?: Set<object>|null, src?: {key: string, name: string, hue?: number}|null }} [opts]
   *   fresh — 지금 막 온 메시지 집합(없으면 모두 새것). 지난 기록은 목록에는 넣고 배지에는 세지 않는다.
   *   src — 출처 채널(멀티라이브 멀티채팅). 목록 항목에 채널 이름을 붙인다.
   */
  add(messages, { fresh = null, src = null } = {}) {
    let ping = false;
    // 묶음을 모았다가 한 번에 앞에 붙인다(40차) — 예전엔 항목마다 unshift 해 큰 묶음(지난 기록)에서 배열을 거듭 옮겼다.
    const added = [];
    // [57차] 이미 목록에 있는 후원(같은 출처·같은 ID)은 다시 넣지 않는다 — /clear(⇧⌘K) 뒤 '놓친 채팅 다시 받기'는 지운 목록에 지난 기록
    //   (최근 50줄)을 다시 보내, 같은 후원이 목록·합계·순위에 두 번씩 들어갔다. 후원이 있는 묶음에서만 한 번 만든다.
    let have = null;
    for (const m of messages || []) {
      if (!m || (m.kind !== 'donation' && m.kind !== 'subscription') || !eventMeta(m)) continue;
      if (m.id) {
        have ??= new Set(this.entries.map(entryKey));
        const key = `${src ? src.key : ''}|${m.id}`;
        if (have.has(key)) continue;
        have.add(key);
      }
      added.push({ m, seq: ++this.seq, src });
      if ((!fresh || fresh.has(m)) && !this.isOpen) { this.unseen += 1; ping = true; }
    }
    if (!added.length) return;
    this.entries = added.reverse().concat(this.entries);
    if (this.entries.length > DONATION_LIST_MAX) this.entries.length = DONATION_LIST_MAX;
    this.renderButton(ping);
    this.renderStrip();
    if (this.isOpen) this.renderOpenList();
  }

  /**
   * 열린 목록을 다시 그린다 — 창이 숨었으면 다시 보일 때 한 번만(39차). 숨은 채팅도 데이터 후크로 후원을 채우는데, 예전엔 열어 둔
   * 목록을 후원 묶음마다 통째로(최대 300행) 다시 쓰고 읽던 자리를 재느라 레이아웃까지 읽었다(아무도 보지 않는 창에서).
   */
  renderOpenList() {
    // 보이면 이번 작업이 끝난 뒤(마이크로태스크) 한 번 — 채팅 붙이기 후크에서 불리면 줄 상한 정리(trimLines) 전이라 곧 잘릴 줄을
    // '채팅에서 보기'로 그렸고, 한 붙이기에서 두 번(후크·모아 둔 줄) 그렸다(40차).
    if (!document.hidden) {
      if (this.listQueued) return;
      this.listQueued = true;
      queueMicrotask(() => { this.listQueued = false; if (this.isOpen) this.renderList(); });
      return;
    }
    if (this.listStale) return;
    this.listStale = true;
    const cleanups = this.panel && this.panel.cleanups;
    // 다시 보이기 전에 패널을 버리면(멀티채팅 채널 닫기) 패널 정리가 리스너를 뗀다(PR #217 리뷰) — 안 그러면 document 가
    // 버린 목록·패널·채팅 DOM 을 붙들었다. 정상으로 다시 보이면 그 정리 항목도 함께 지운다.
    const off = () => {
      document.removeEventListener('visibilitychange', onVisible);
      this.listStale = false;
      this.clearStale = null;
      const i = cleanups ? cleanups.indexOf(off) : -1;
      if (i >= 0) cleanups.splice(i, 1);
    };
    const onVisible = () => {
      if (document.hidden) return;
      off();
      if (this.isOpen) this.renderList();
    };
    document.addEventListener('visibilitychange', onVisible);
    this.clearStale = off;
    cleanups?.push(off);
  }

  /** 비운다 — 채팅 연결(채널)이 바뀌었을 때. */
  reset() {
    this.entries = [];
    this.donor = null;
    this.unseen = 0;
    this.renderButton();
    this.renderStrip();
    if (this.isOpen) this.renderList();
    else {
      // 닫힌 목록이 앞 방송의 보기(최대 300건)와 행 DOM 을 붙들지 않게 놓는다(40차) — 열면 renderList 가 새로 그린다.
      this.view = [];
      this.listEl.textContent = '';
    }
  }

  /**
   * 다른 곳이 목록을 채우게 한다(멀티라이브 멀티채팅) — name 이 null 이면 다시 이 패널의 줄로. 바뀌면 비운다.
   * @param {string|null} name
   * @param {{ findLine?: (entry) => Element|null, presentKeys?: () => Set<string> }} [hooks]
   */
  setExternal(name, hooks = {}) {
    if ((this.external || null) === (name || null)) return;
    this.external = name || null;
    this.findLine = hooks.findLine || ((entry) => this.panel.list.querySelector(`.chat-line[data-id="${CSS.escape(entry.m.id)}"]`));
    this.presentKeys = hooks.presentKeys || (() => new Set([...this.panel.list.querySelectorAll('.chat-line.ev[data-id]')].map((l) => `|${l.dataset.id}`)));
    this.reset();
  }

  // ── 그리기 ──

  /** 보여 줄 항목 — 차단한 사용자의 후원은 뺀다(채팅 줄은 block() 이 지운다). 예전엔 목록·띠에 닉네임·금액·메시지가 남았다. */
  visibleEntries() {
    const blocked = chatPrefs().blockedUsers || [];
    return blocked.length ? this.entries.filter(({ m }) => !(m.userId && blocked.includes(m.userId))) : this.entries;
  }

  /**
   * 관리자 삭제(블라인드) — 목록에 남은 원문도 가린다. `match`(항목 → bool)를 주면 그 항목만 — 멀티라이브 멀티채팅은 여러 채널을
   * 모으므로 출처(채팅 채널)로 좁혀 다른 채널의 같은 id 후원을 가리지 않는다(PR #210 4차 리뷰).
   */
  blind(messageId, text, match = null) {
    let hit = false;
    this.entries = this.entries.map((x) => {
      if (x.m.id !== messageId || (match && !match(x))) return x;
      hit = true;
      return { ...x, m: { ...x.m, isBlinded: true, content: text, emojis: {} } };
    });
    if (!hit) return;
    this.stripHtml = null;
    this.renderStrip();
    // 숨은 창이면 다시 보일 때 한 번(40차, 예전엔 숨은 동안에도 관리자 삭제마다 바로 다시 그렸다)
    if (this.isOpen) this.renderOpenList();
  }

  renderButton(ping = false) {
    const n = this.unseen;
    // [42차 N-04] 같은 값이면 쓰지 않는다 — 숨은 창에서도 후원 묶음마다 배지·속성을 다시 써 스타일을 무효화했다.
    if (this.badge.hidden !== (n === 0)) this.badge.hidden = n === 0;
    const text = n > 99 ? '99+' : String(n);
    if (this.badge.textContent !== text) this.badge.textContent = text;
    this.button.classList.toggle('has-new', n > 0);
    const label = n ? `후원 목록 — 새 후원 ${n}건` : `후원 목록${this.entries.length ? ` (${this.entries.length}건)` : ''}`;
    if (this.button.title !== label) {
      this.button.title = label;
      this.button.setAttribute('aria-label', label);
    }
    // 같은 프레임에 두 번 와도 한 번만 다시 시작한다. 모션 줄이기면 CSS 가 애니메이션을 끈다. 이미 다음 프레임에 걸어 두었으면
    // 그대로 둔다(42차 N-04) — 숨은 창은 rAF 가 돌지 않아 묶음마다 걷고 다시 걸기만 했다. 다시 보일 때 한 번 돈다(예전과 같다).
    // 줄이기 중엔 붙이지 않는다 — CSS 가 애니메이션을 꺼 끝 이벤트가 안 와 class 가 남고, 균형으로 돌아오면 새 후원 없이 핑이 돌았다(감사 0203-js03)
    if (ping && !this.pingQueued && !motionReduced()) {
      this.button.classList.remove('ping');
      this.pingQueued = true;
      // [55차 B] 그사이 목록을 열었으면(미확인 0) 흔들지 않는다
      this.pingRaf = requestAnimationFrame(() => { this.pingQueued = false; if (!motionReduced() && this.unseen > 0 && !this.isOpen) this.button.classList.add('ping'); });
    }
  }

  renderStrip() {
    // 띠 모드가 아니면 차단 거르기도 돌리지 않는다(40차)
    if (this.mode !== 'strip') { if (!this.strip.hidden) this.strip.hidden = true; return; }
    const shown = this.visibleEntries();
    const on = shown.length > 0;
    this.strip.hidden = !on;
    if (!on) return;
    const html = shown.slice(0, STRIP_MAX).map(({ m }) => {
      const e = eventMeta(m);
      return `<span class="event-chip ev-${e.tone} ev-tier-${e.tier} ev-lv-${e.level}" title="${esc(`${e.title} · ${m.content || ''}`)}"><span class="event-chip-icon">${EVENT_ICONS[e.icon] || ''}</span><b>${esc(donorName(m))}</b>${e.value ? `<span class="event-chip-value">${esc(e.value)}</span>` : ''}</span>`;
    }).join('');
    // 후원이 올 때만 다시 쓴다(채팅 묶음마다 칩을 새로 만들면 버린 SVG 가 쌓였다).
    if (html === this.stripHtml) return;
    this.stripHtml = html;
    this.strip.innerHTML = html;
  }

  itemHtml(entry, present) {
    const { m, src } = entry;
    const e = eventMeta(m);
    const name = donorName(m);
    const kind = m.kind === 'donation' ? donationKindLabel(m.donationType) : e.title;
    const detail = e.detail ? ` · ${e.detail}` : '';
    const body = [
      e.extra ? `<span class="dp-extra">${esc(e.extra)}</span>` : '',
      m.content && String(m.content).trim() ? renderContent(m.content, m.emojis, chatPrefs().emoticonEnabled) : '',
    ].filter(Boolean).join(' ');
    const here = present.has(entryKey(entry));
    const hue = src && Number.isFinite(Number(src.hue)) ? ` style="--lh:${Number(src.hue)}"` : '';
    return `<li class="dp-row"><button type="button" class="dp-item ev-${e.tone} ev-lv-${e.level}${here ? '' : ' gone'}" data-dp="${entry.seq}" tabindex="-1"${here ? '' : ' aria-disabled="true"'} title="${here ? '채팅에서 이 후원 보기' : '채팅 목록에서 이미 지나간 후원입니다'}">
      <span class="dp-icon" aria-hidden="true">${EVENT_ICONS[e.icon] || ''}</span>
      <span class="dp-main">
        <span class="dp-top"><b class="dp-nick${name === '익명' ? ' anon' : ''}" title="${esc(name)}">${esc(name)}</b>${e.value ? `<span class="dp-value">${esc(e.value)}</span>` : ''}</span>
        <span class="dp-meta"><span class="dp-kind">${esc(kind + detail)}</span>${src ? `<span class="dp-src"${hue} title="${esc(src.name)}">${esc(src.name)}</span>` : ''}<time class="dp-time">${esc(timeText(m.timestamp))}</time>${here ? '' : '<span class="dp-gone">지나감</span>'}</span>
        ${body ? `<span class="dp-msg">${body}</span>` : ''}
      </span>
    </button></li>`;
  }

  renderList() {
    // 숨은 동안 미뤄 둔 다시 그리기가 있으면 지금 그리니 함께 거둔다(복귀 때 두 번 그리지 않게, 40차)
    this.clearStale?.();
    const focusedSeq = this.el.contains(document.activeElement) ? document.activeElement.closest('.dp-item')?.dataset.dp : null;
    // (감사 0925-C03) 초점 행의 자리 — 상한(DONATION_LIST_MAX)에서 밀려나 사라지면 같은 자리 근처 행으로 초점을 옮긴다.
    const focusedIdx = focusedSeq ? [...this.listEl.querySelectorAll('.dp-item')].findIndex((b) => b.dataset.dp === focusedSeq) : -1;
    // 초점이 있던 순위 칩(39차) — 칩 줄을 통째로 다시 쓰면 초점이 body 로 떨어져 ←/→ 이동이 끊겼다(새 후원이 올 때마다).
    const focusedDonor = this.donorsEl.contains(document.activeElement) ? document.activeElement.closest('.dp-donor')?.dataset.dpDonor ?? null : null;
    const entries = this.visibleEntries();
    const all = donationTotals(entries);
    // 후원자 순위 — 두 사람 이상일 때만(한 사람이면 목록과 같은 말이다). 고른 사람이 순위에서 빠지면 거르기를 푼다.
    const donors = topDonors(entries, 3);
    if (this.donor && (donors.length < 2 || !donors.some((d) => d.uid === this.donor))) this.donor = null;
    this.donorsEl.hidden = donors.length < 2;
    this.donorsEl.innerHTML = donors.length < 2 ? '' : `<span class="dp-donors-label" aria-hidden="true">후원 순위</span>${donors.map((d, i) => {
      const on = d.uid === this.donor;
      // 순위 칩은 Tab 정지 하나(고른 칩, 없으면 1위) — ←/→ 로 옮긴다(onListKey).
      const stop = this.donor ? on : i === 0;
      return `<button type="button" class="dp-donor${on ? ' active' : ''}" data-dp-donor="${esc(d.uid)}" aria-pressed="${on}" tabindex="${stop ? 0 : -1}" title="${esc(`${d.name} · ${d.count}건 — 누르면 이 사람 후원만`)}"><span class="dp-donor-rank">${i + 1}</span><b>${esc(d.name)}</b><span class="dp-donor-sum">${esc(formatCheese(d.cheese))}</span></button>`;
    }).join('')}`;
    if (focusedDonor !== null) {
      const chips = [...this.donorsEl.querySelectorAll('.dp-donor')];
      const same = chips.find((b) => b.dataset.dpDonor === focusedDonor);
      if (same) {
        // 같은 사람 칩이 남았으면 그 칩이 Tab 정지·초점을 이어받는다
        for (const b of chips) b.setAttribute('tabindex', b === same ? '0' : '-1');
        same.focus({ preventScroll: true });
      } else {
        // 순위에서 빠졌으면 남은 칩의 Tab 정지로, 순위 줄이 사라졌으면 닫기 단추로
        (this.donorsEl.querySelector('.dp-donor[tabindex="0"]') || this.el.querySelector('.dp-close'))?.focus({ preventScroll: true });
      }
    }
    const mine = this.donor ? entries.filter((x) => x.m.userId === this.donor) : entries;
    const view = viewDonations(mine, { filter: this.filter, sort: this.sort });
    this.view = view;
    this.exportBtn.disabled = view.length === 0;
    this.sumEl.textContent = this.entries.length ? `합계 ${totalsText(donationTotals(view))}` : '';
    // 종류 칩의 수는 고른 후원자 안에서 센다 — 예전엔 후원자를 골라도 칩은 모든 사람 수('전체 12')인데 목록은 3건이라 어긋났다.
    const counted = this.donor ? donationTotals(mine) : all;
    for (const b of this.el.querySelectorAll('[data-dp-filter]')) {
      const v = b.dataset.dpFilter;
      const on = v === this.filter;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
      b.querySelector('.dp-count').textContent = String(v === 'all' ? counted.count : counted.kinds[v]);
    }
    for (const b of this.el.querySelectorAll('[data-dp-sort]')) {
      const on = b.dataset.dpSort === this.sort;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
    const present = view.length ? this.presentKeys() : new Set();
    // 읽던 자리 — 내려 읽는 중에 새 후원이 오면(최신순은 맨 위에 붙는다) 보던 항목이 한 칸씩 아래로 밀렸다. 맨 위에 보이던
    // 항목을 기억해 다시 그린 뒤 같은 자리에 둔다(맨 위를 보고 있었으면 그대로 맨 위 — 새 후원이 보인다).
    let anchor = null;
    if (this.listEl.scrollTop > 0) {
      const lt = this.listEl.getBoundingClientRect().top;
      const first = [...this.listEl.querySelectorAll('.dp-item')].find((b) => b.getBoundingClientRect().bottom > lt + 1);
      if (first) anchor = { seq: first.dataset.dp, off: first.getBoundingClientRect().top - lt };
    }
    this.listEl.innerHTML = view.map((x) => this.itemHtml(x, present)).join('');
    if (anchor) {
      const again = this.listEl.querySelector(`.dp-item[data-dp="${anchor.seq}"]`);
      if (again) this.listEl.scrollTop += (again.getBoundingClientRect().top - this.listEl.getBoundingClientRect().top) - anchor.off;
    }
    this.listEl.hidden = view.length === 0;
    this.emptyEl.hidden = view.length > 0;
    this.emptyEl.textContent = this.entries.length
      ? '이 종류의 후원이 아직 없습니다'
      : '아직 후원이 없습니다 — 채팅에 들어온 후원·구독이 여기에 모입니다';
    this.capEl.hidden = this.entries.length < DONATION_LIST_MAX;
    // 항목은 하나만 Tab 으로 닿는다(↑/↓ 로 옮긴다). 다시 그려도 보던 항목에 초점을 남긴다.
    const items = [...this.listEl.querySelectorAll('.dp-item')];
    const keep = focusedSeq && items.find((b) => b.dataset.dp === focusedSeq);
    // (감사 0925-C03) 초점 행이 밀려났으면 가장 가까운 행, 행이 없으면 닫기 단추로 — 예전엔 초점이 body 로 떨어져 키보드 이동이 끊겼다.
    const near = !keep && focusedSeq && items.length ? items[Math.min(Math.max(0, focusedIdx), items.length - 1)] : null;
    (keep || near || items[0])?.setAttribute('tabindex', '0');
    if (keep) keep.focus({ preventScroll: true });
    else if (focusedSeq) (near || this.el.querySelector('.dp-close'))?.focus({ preventScroll: true });
  }

  /**
   * [56차 1850-C02] 채팅 줄 상한 정리로 잘려 나간 후원 줄(ID) — 열린 목록에서 그 행만 '지나감'으로 바꾼다. 예전엔 일반 채팅만 오면
   * 목록을 다시 그리지 않아 '채팅에서 이 후원 보기'가 남고, 누르면 그제야 '이미 지나간 후원' 토스트가 떴다. 행을 다시 그리지 않아
   * 읽던 자리·키보드 초점이 그대로다. 단일 채팅(출처 없는 항목)만 — 멀티라이브는 자기 목록 정리를 따로 한다.
   */
  markGone(ids) {
    if (!this.isOpen || !ids || !ids.length) return;
    const set = new Set(ids.map(String));
    for (const entry of this.entries) {
      if (entry.src || !set.has(String(entry.m.id))) continue;
      const b = this.listEl.querySelector(`.dp-item[data-dp="${entry.seq}"]`);
      if (!b || b.classList.contains('gone')) continue;
      b.classList.add('gone');
      b.setAttribute('aria-disabled', 'true');
      b.title = '채팅 목록에서 이미 지나간 후원입니다';
      b.querySelector('.dp-meta')?.insertAdjacentHTML('beforeend', '<span class="dp-gone">지나감</span>');
    }
  }

  /** 패널 자리 — 채팅 머리 바로 아래(머리가 두 줄로 접혀도)부터 채팅 입력창 위(낮은 채팅이면 아래쪽 8px)까지. */
  position() {
    const rr = this.root.getBoundingClientRect();
    const hr = this.header.getBoundingClientRect();
    const form = this.root.querySelector(':scope > .chat-input:not([hidden])');
    const fh = form ? form.offsetHeight : 0;
    this.boxes = new Map([[this.root, [rr.width, rr.height]], [this.header, [hr.width, hr.height]]]);
    const top = Math.max(0, Math.round(hr.bottom - rr.top) + 6);
    // [56차 1059-C03] 바뀐 값만 쓴다
    if (this.el.style.top !== `${top}px`) this.el.style.top = `${top}px`;
    // [54차 B] 남은 높이를 넘지 않는다 — 입력창이 보이고 자리가 충분하면 입력창 위에서 멈춰 채팅 입력·바깥 클릭을 가리지 않는다.
    //   120px 이 안 되면 머리·거르기·목록을 한 스크롤로 넘긴다(.dp-tight, app.css) — 마지막 행까지 닿게.
    const reserve = fh > 0 && rr.height - top - fh - 6 >= 180 ? fh + 6 : 8;
    const room = Math.max(0, Math.round(rr.height) - top - reserve);
    if (this.el.style.maxHeight !== `${room}px`) this.el.style.maxHeight = `${room}px`;
    this.el.classList.toggle('dp-tight', room < 120);
  }

  /** 관찰 통지의 테두리 상자가 마지막으로 잰 크기와 같은가(반 픽셀 안) — 머리가 두 줄로 접히거나 창 높이가 바뀌면 다르다. */
  sameBoxes(entries) {
    if (!this.boxes) return false;
    for (const e of entries) {
      const was = this.boxes.get(e.target);
      const b = e.borderBoxSize && e.borderBoxSize[0];
      if (!was || !b || Math.abs(b.inlineSize - was[0]) > 0.5 || Math.abs(b.blockSize - was[1]) > 0.5) return false;
    }
    return true;
  }

  // ── 열고 닫기 ──

  open() {
    if (this.isOpen) return;
    this.isOpen = true;
    this.unseen = 0;
    // [55차 B] 다음 프레임에 걸어 둔 배지 흔들기를 거둔다 — 이미 확인한 후원이 열린 목록 단추를 흔들었다
    if (this.pingQueued) { cancelAnimationFrame(this.pingRaf); this.pingQueued = false; }
    // 같은 자리에 뜨는 멘션 모음은 닫는다.
    if (this.panel.tray) this.panel.tray.hidden = true;
    this.el.hidden = false;
    this.button.setAttribute('aria-expanded', 'true');
    this.button.classList.add('open');
    this.renderButton();
    this.renderList();
    this.position();
    this.ro.observe(this.root);
    this.ro.observe(this.header);
    this.releaseTrap = trapFocus(this.el, { restore: false });
    document.addEventListener('pointerdown', this.onOutside, true);
    document.addEventListener('keydown', this.onKey, true);
    const first = this.listEl.querySelector('.dp-item[tabindex="0"]') || this.el.querySelector('.dp-close');
    first.focus({ preventScroll: true });
  }

  /** @param {{ restore?: boolean }} [opts] restore — 단추로 초점을 돌려준다(패널 안에 초점이 있었거나 초점이 갈 곳을 잃었을 때만). */
  close({ restore = true } = {}) {
    if (!this.isOpen) return;
    this.isOpen = false;
    // WebKit(macOS WKWebView)은 마우스로 누른 단추에 초점을 주지 않고, 누르는 순간 패널 항목의 초점을 body 로 떨어뜨린다 —
    // ✕·머리 단추를 마우스로 눌러 닫을 때 초점은 '패널 안'이 아니라 body 다. 그대로 두면 초점이 사라지므로 이때도 돌려준다.
    const at = document.activeElement;
    const had = this.el.contains(at) || !at || at === document.body;
    if (!this.el.hidden) hideWithExit(this.el);
    this.button.setAttribute('aria-expanded', 'false');
    this.button.classList.remove('open');
    this.ro.disconnect();
    this.releaseTrap?.();
    this.releaseTrap = null;
    document.removeEventListener('pointerdown', this.onOutside, true);
    document.removeEventListener('keydown', this.onKey, true);
    this.renderButton();
    if (restore && had && this.button.isConnected) this.button.focus({ preventScroll: true });
  }

  onClick(e) {
    if (e.target.closest('.dp-close')) { this.close(); return; }
    if (e.target.closest('.dp-export')) { this.exportCsv(); return; }
    // 보기를 바꾸면 맨 위부터(읽던 자리 지키기는 같은 보기에 새 후원이 붙을 때만)
    const f = e.target.closest('[data-dp-filter]');
    // [55차 B] 이미 고른 칩을 다시 누르면 그대로 둔다 — 읽던 자리가 맨 위로 가고 300행을 다시 그렸다
    if (f) { if (f.dataset.dpFilter !== this.filter) { this.filter = f.dataset.dpFilter; this.listEl.scrollTop = 0; this.renderList(); } return; }
    const s = e.target.closest('[data-dp-sort]');
    if (s) { if (s.dataset.dpSort !== this.sort) { this.sort = s.dataset.dpSort; this.listEl.scrollTop = 0; this.renderList(); } return; }
    const d = e.target.closest('[data-dp-donor]');
    if (d) {
      this.donor = this.donor === d.dataset.dpDonor ? null : d.dataset.dpDonor;
      this.listEl.scrollTop = 0;
      this.renderList();
      this.donorsEl.querySelector(`[data-dp-donor="${CSS.escape(d.dataset.dpDonor)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const item = e.target.closest('.dp-item');
    if (item) this.jump(Number(item.dataset.dp));
  }

  onListKey(e) {
    const chip = e.target.closest && e.target.closest('.dp-donor');
    if (chip && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const chips = [...this.donorsEl.querySelectorAll('.dp-donor')];
      const next = chips[(chips.indexOf(chip) + (e.key === 'ArrowRight' ? 1 : -1) + chips.length) % chips.length];
      e.preventDefault();
      chip.setAttribute('tabindex', '-1');
      next.setAttribute('tabindex', '0');
      next.focus();
      return;
    }
    // [55차 B] 목록 이동 키만 행 전체를 읽는다 — 예전엔 Tab·Enter 에도 300행을 모아 배열로 만들었다
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    const item = e.target.closest && e.target.closest('.dp-item');
    if (!item || e.metaKey || e.ctrlKey || e.altKey) return;
    const items = [...this.listEl.querySelectorAll('.dp-item')];
    const i = items.indexOf(item);
    const j = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
    e.preventDefault();
    const next = items[Math.max(0, Math.min(items.length - 1, j))];
    if (!next || next === item) return; // 끝에서 같은 행이면 속성·초점을 다시 쓰지 않는다
    item.setAttribute('tabindex', '-1');
    next.setAttribute('tabindex', '0');
    next.focus();
  }

  /**
   * 지금 보이는 목록을 CSV 로 다운로드 › CView 폴더에(27차). 저장하는 동안은 바쁨 표시만(연타로 같은 파일이 여러 개 생기지 않게) —
   * disabled 로 끄면 키보드로 누른 단추의 초점이 body 로 떨어진다.
   */
  async exportCsv() {
    const view = this.view || [];
    if (!view.length || this.exporting) { if (!view.length) toast('저장할 후원이 없습니다', 1400); return; }
    this.exporting = true;
    this.exportBtn.setAttribute('aria-busy', 'true');
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const name = `후원목록_${this.panel.channelId || 'cview'}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.csv`;
    try {
      const path = await api.saveFile('chat', name, null, donationsCsv(view));
      toast(`후원 ${view.length}건을 저장했습니다`, 5000, { label: REVEAL_LABEL, run: () => api.revealPath(path) });
    } catch (e) {
      toast(`후원 목록을 저장하지 못했습니다 — ${friendlyError(e)}`);
    } finally {
      this.exporting = false;
      this.exportBtn.removeAttribute('aria-busy');
    }
  }

  /** 채팅의 그 줄로 — 패널을 닫고 줄을 목록 가운데로 옮겨 잠깐 강조한다. */
  jump(seq) {
    const entry = this.entries.find((x) => x.seq === seq);
    let line = entry && this.findLine(entry);
    if (!line || !line.isConnected) { toast('채팅 목록에서 이미 지나간 후원입니다', 1800); return; }
    // [55차 B] 멀티라이브(거르기를 풀 수 없다)에서 가려진 줄이면 목록을 닫지 않고 알린다 — 예전엔 목록만 닫히고 옮기지 못했다
    if (this.external && line.offsetParent === null) { toast('지금 보기에서는 이 후원 줄이 숨겨져 있습니다', 1800); return; }
    this.close({ restore: false });
    // 검색·이 사람만 보기로 숨은 줄이면 거르기를 푼다(단일 채팅).
    if (!this.external && line.offsetParent === null) {
      // [56차 1811-C03] 거르기를 푸는 동안 따라가기를 잠깐 꺼 둔다 — 두 해제가 저마다 바닥으로 맞춘 뒤 후원 줄로 옮겼다(scrollTop 세 번)
      const f = this.panel.follower;
      const was = f ? f.stuck : false;
      if (f) f.stuck = false;
      if (this.panel.searchQuery) this.panel.closeSearch?.();
      if (this.panel.soloUid) this.panel.setSolo(null);
      line = this.findLine(entry) || line;
      if (f && was && (!line.isConnected || line.offsetParent === null)) { f.stuck = true; if (f.enabled()) f.snap(); }
    }
    const list = line.closest('.chat-list');
    if (line.offsetParent === null || !list) { toast('지금 보기에서는 이 후원 줄이 숨겨져 있습니다', 1800); this.button.focus({ preventScroll: true }); return; }
    // 바닥 따라가기를 끈다 — 사용자 손이 닿지 않은 스크롤은 따라가기(chat-follow.js)가 곧바로 바닥으로 되돌렸다.
    // 단일 채팅은 '새 메시지' 단추로, 멀티라이브 칸은 잠시 뒤(resumeMs) 다시 바닥을 따라간다.
    // [54차 B] 단일 채팅의 마우스 멈춤도 올려 읽기로 넘긴다(멘션 이동과 같다) — 남은 멈춤 타이머가 2.5초 뒤 바닥으로 되돌렸다.
    if (!this.external) this.panel.endHoverPause?.(false);
    const follower = chatFollower(list);
    follower.stuck = false;
    follower.touchedAt = performance.now();
    const lr = list.getBoundingClientRect();
    const r = line.getBoundingClientRect();
    list.scrollTop += (r.top - lr.top) - Math.max(0, (list.clientHeight - r.height) / 2);
    follower.hold(); // [54차 B] 옮긴 자리의 스크롤 이벤트가 바닥 근처라며 따라가기를 다시 켜지 않게
    // (감사 0824-C01) 멀티채팅 그리드는 칸 묶음(.ml-mc-grid)도 스크롤된다 — 화면 밖 칸의 후원이면 바깥도 그 줄로 옮긴다.
    //   scrollIntoView 는 창·다른 조상까지 움직여 쓰지 않는다.
    const grid = list.closest('.ml-mc-grid');
    if (grid && grid.scrollHeight > grid.clientHeight) {
      const gr = grid.getBoundingClientRect();
      const r2 = line.getBoundingClientRect();
      if (r2.top < gr.top || r2.bottom > gr.bottom) grid.scrollTop += (r2.top - gr.top) - Math.max(0, (grid.clientHeight - r2.height) / 2);
    }
    // 이미 비추는 중이면 애니메이션을 처음부터 다시(클래스를 뗐다 붙이기 사이에 스타일을 한 번 계산한다).
    // [55차 B] 멘션 모음의 강조가 남아 있으면 걷는다 — 두 강조가 겹치면 뒤에 고른 효과가 앞 효과가 끝난 뒤에야 보였다
    if (line.classList.contains('tray-flash')) { clearTimeout(line.trayFlashTimer); line.classList.remove('tray-flash'); }
    if (line.classList.contains('dp-flash')) { line.classList.remove('dp-flash'); void line.offsetWidth; }
    line.classList.add('dp-flash');
    clearTimeout(line.dpFlashTimer);
    line.dpFlashTimer = setTimeout(() => line.classList.remove('dp-flash'), FLASH_MS);
    // 키보드 사용자는 채팅 목록에서 이어 간다 — 사용자 ID 가 있는 줄이면 그 줄을 고른다(chat-actions 줄 고르기).
    // 외부 목록(멀티라이브 통합·칸)이거나 초점을 받지 않는 목록이면 단추로 돌려준다(숨은 패널에 초점이 남지 않게).
    if (!this.external && list.tabIndex >= 0) list.focus({ preventScroll: true });
    else this.button.focus({ preventScroll: true });
    if (!this.external && line.dataset.uid) this.panel.selectLine?.(line);
  }
}
