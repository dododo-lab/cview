// 피버타임 카드와 상세 창(보기 전용) — 상태는 chat-fever.js 가 들고, 여기는 처음 보일 때 불러와 그리기만 한다.
//   카드: 채팅 머리 아래. 레벨·남은 시간·진행률·레벨 업까지 남은 양. 누르면 채팅 아래쪽에 상세 창이 열린다(다시 누르면 닫힘).
//   상세: 단계 탐색(이전·다음)·진행·혜택, 안내 화면, '치지직에서 참여하기'(누를 때만 공식 방송을 기본 브라우저로 연다).
//   앱은 후원·구독을 대신 하지 않는다. 값이 없으면 그 부분만 숨기고, 보상·지급은 예측하지 않는다. 치지직 그림은 쓰지 않는다.
import { esc } from './dom.js';
import { focusBack } from './popover.js';
import { visibleInterval } from './visible-interval.js';
import { openOnChzzk } from './channel-actions.js';

const svg = (d, w = 2.2) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const FLAME = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12.5 2.5c.6 3.4 5 5.6 5 10.6a5.5 5.5 0 0 1-11 0c0-2.4 1.1-4 2.4-5.2.3 1.7 1.1 2.8 2.2 3.4-.1-3.4-.2-6.2 1.4-8.8Z"/></svg>';
const NEXT = svg('<path d="m9 6 6 6-6 6"/>');
const PREV = svg('<path d="m15 6-6 6 6 6"/>');
const CLOSE = svg('<path d="M6 6l12 12M18 6 6 18"/>');
/** 시작·레벨 업 글자를 보이는 시간. */
const EVENT_MS = 4000;
/** 이보다 적게 남으면 색과 '임박' 글자로 알린다. */
const URGENT_MS = 60000;
/** 상세 창이 이보다 낮으면 아래 단추를 붙여 두지 않는다. */
const SHORT_PX = 200;
/** 채팅 칸이 이보다 낮으면(그리드의 작은 칸) 카드를 한 줄로 줄이고, 상세를 여는 동안에는 카드·공지를 접는다 — 그대로 두면 입력창이 칸 밖으로 밀렸다. */
const TIGHT_PX = 420;

/** 안내 — 2026-12-23 치지직 인앱 안내를 줄여 적은 것(docs/research/fever-time.md 2절). */
const GUIDE = [
  ['시작', ['첫 참여부터 5분 안에 스트리머가 정한 인원이 모이면 시작합니다', '모이지 않으면 모집을 처음부터 다시 합니다']],
  ['진행', ['단계마다 5분이 주어지고, 높은 단계일수록 목표가 커집니다', '시간 안에 채우지 못하면 마지막으로 완료한 단계로 끝납니다']],
  ['반영되는 참여', ['일반 치즈 후원, 신규 구독, 구독 선물', '영상·미션·파티 후원과 구독 갱신·티어 업그레이드는 빠집니다']],
  ['보상', ['LV.1 이상 완료하면 직접 참여한 사람에게 이모티콘을 줍니다', '치즈 후원 1위와 구독 1위에게 배지를 줍니다', '선물을 받기만 한 사람은 대상이 아닙니다']],
];

/** 남은 시간 '04:03'(한 시간 이상은 '1:00:00') — 모르면 빈 글자. 남은 밀리초를 올림하고 0 아래로 내려가지 않는다. 순수 함수. */
export function feverTime(endsAt, now) {
  if (endsAt === null) return '';
  const s = Math.max(0, Math.ceil((endsAt - now) / 1000));
  const two = (n) => String(n).padStart(2, '0');
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${two(m % 60)}:${two(s % 60)}` : `${two(m)}:${two(s % 60)}`;
}

/** 남은 치즈 — 1만 이상은 '6.08만'(모자라게 보이지 않게 올림), 아래는 '6,720'. 순수 함수. */
export function feverCheese(n) {
  return n >= 10000 ? `${(Math.ceil(n / 100) / 100).toLocaleString('ko-KR', { maximumFractionDigits: 2 })}만` : n.toLocaleString('ko-KR');
}

/** '6.08만 치즈 또는 구독 13개' — 아는 것만. 모르거나 0 이면 뺀다. 순수 함수. @param {import('./chat-fever.js').Fever} f */
export function feverNeed(f) {
  if (f.phase !== 'active') return '';
  return [f.remainingCheese && `${feverCheese(f.remainingCheese)} 치즈`, f.remainingSubs && `구독 ${f.remainingSubs.toLocaleString('ko-KR')}개`].filter(Boolean).join(' 또는 ');
}

/** 결과 레벨 글 — 정산 값이 왔을 때만. 0 이면 LV.1 미완료. 순수 함수. */
export function feverResult(finalLevel) {
  if (finalLevel === null) return '';
  return finalLevel > 0 ? `최종 LV.${finalLevel}` : 'LV.1 미완료';
}

/** 고른 단계 둘레의 레벨 줄(앞·고른 단계·뒤). 끝났으면 완료한 단계만. 순수 함수. @param {import('./chat-fever.js').Fever} f */
export function feverSteps(f, selected) {
  if (f.phase === 'recruiting' || selected === null) return [];
  const top = feverTopLevel(f);
  const out = [];
  for (let n = Math.max(1, selected - 1); n <= Math.min(top, selected + 1); n++) out.push({ level: n, state: feverStepState(f, n) });
  return out;
}

/** 볼 수 있는 가장 높은 단계 — 진행 중이면 다음 단계까지, 끝났으면 최종 단계. 모르면 0. 순수 함수. @param {import('./chat-fever.js').Fever} f */
export function feverTopLevel(f) {
  if (f.phase === 'ended') return f.finalLevel || 0;
  return f.targetLevel === null ? 0 : f.targetLevel + 1;
}

/** 단계의 상태 — 완료·진행·미도달. 순수 함수. @param {import('./chat-fever.js').Fever} f @returns {'done'|'now'|'next'} */
export function feverStepState(f, level) {
  if (f.phase === 'ended') return 'done';
  return level < f.targetLevel ? 'done' : level === f.targetLevel ? 'now' : 'next';
}

/** 낭독기에 알릴 말. 순수 함수. @param {import('./chat-fever.js').FeverEvent} event @param {import('./chat-fever.js').Fever} f */
export function feverSays(event, f, name = '') {
  const who = name ? `${name} ` : '';
  if (event === 'recruit') return `${who}피버타임 참여 인원을 모으고 있습니다`;
  if (event === 'start') return `${who}피버타임이 시작됐습니다`;
  if (event === 'level') return `${who}피버타임 레벨 ${f.targetLevel} 도전`;
  const r = feverResult(f.finalLevel);
  return `${who}피버타임이 끝났습니다${r ? `. ${r}` : ''}`;
}

const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const setAttr = (el, name, value) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value); };
const show = (el, text) => { setText(el, text); if (el.hidden !== !text) el.hidden = !text; };
const find = (/** @type {Element} */ root, /** @type {string} */ s) => /** @type {HTMLElement} */ (root.querySelector(s));

/** 게이지 — 모르면 숨긴다. 너비 대신 transform 으로 채운다. */
function paintGauge(gauge, pct) {
  if (gauge.hidden !== (pct === null)) gauge.hidden = pct === null;
  if (pct === null) return;
  const v = String(pct / 100);
  if (gauge.style.getPropertyValue('--fever-fill') !== v) gauge.style.setProperty('--fever-fill', v);
}

/** @type {Set<FeverView>} */
const views = new Set();
// 남은 시간은 카드가 있는 동안, 창과 그 화면이 보일 때만 1초마다. 숨었다 보이면 바로 맞춘다.
const tick = visibleInterval(() => { for (const v of [...views]) if (!v.el.closest('[hidden]')) v.paint(); }, 1000, { when: () => views.size > 0, catchUp: 'always', start: false, owner: import.meta.url });
let serial = 0;

/** 채팅 자리(slot)의 카드를 지금 상태로 그린다. chat-fever.js 가 부른다. @param {import('./chat-fever.js').FeverSlot} slot */
export function paintFever(slot, change = null) {
  slot.view ??= new FeverView(slot);
  slot.view.paint(change);
}

export class FeverView {
  /** @param {import('./chat-fever.js').FeverSlot} slot */
  constructor(slot) {
    this.slot = slot;
    this.id = `fever-detail-${++serial}`;
    /** @type {Map<string, HTMLButtonElement>} */
    this.rows = new Map();
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this.flashes = new Map();
    /** 열린 상세 — level: 고른 단계(null 이면 지금 단계를 따른다). @type {{ channelId: string, level: number|null, guide: boolean, el: HTMLElement, release?: () => void }|null} */
    this.open = null;
    this.el = document.createElement('div');
    this.el.className = `chat-fever${slot.merged ? ' merged' : ''}`;
    this.el.hidden = true;
    this.el.innerHTML = '<div class="fever-rows"></div><span class="sr-only" role="status"></span>';
    this.box = /** @type {HTMLElement} */ (this.el.firstElementChild);
    this.says = /** @type {HTMLElement} */ (this.el.lastElementChild);
    this.box.addEventListener('click', (e) => {
      const row = /** @type {HTMLElement} */ (e.target).closest('.fever-row');
      if (!(row instanceof HTMLButtonElement)) return;
      if (this.open?.channelId === row.dataset.channelId) this.close(true); else this.openDetail(row.dataset.channelId);
    });
    slot.place.card(this.el);
    // 채팅 칸 높이 — 카드가 보이는 동안만 본다(paint 가 켜고 끈다)
    this.lowWatch = new ResizeObserver(() => { const host = this.el.parentElement; host?.classList.toggle('fever-low', host.clientHeight > 0 && host.clientHeight < TIGHT_PX); });
  }

  /** 카드가 보이면 칸 높이를 보고, 걷히면 표시와 함께 놓는다. */
  watchLow(on) {
    if (on === Boolean(this.lowHost)) return;
    if (on) this.lowWatch.observe(this.lowHost = this.el.parentElement);
    else { this.lowWatch.disconnect(); this.lowHost.classList.remove('fever-low'); this.lowHost = null; }
  }

  /** @param {{ channelId: string, event: import('./chat-fever.js').FeverEvent }|null} [change] 방금 일어난 일 */
  paint(change = null) {
    const now = Date.now();
    const items = this.slot.items(now);
    const keep = new Set(items.map((c) => c.channelId));
    for (const id of [...this.rows.keys()]) if (!keep.has(id)) this.dropRow(id);
    items.forEach((c, i) => {
      let row = this.rows.get(c.channelId);
      if (!row) { row = this.makeRow(c.channelId); this.rows.set(c.channelId, row); }
      if (this.box.children[i] !== row) this.box.insertBefore(row, this.box.children[i] || null);
      if (change?.channelId === c.channelId) this.flash(c, change.event);
      this.paintRow(row, c, now);
      if (this.open?.channelId === c.channelId) this.paintDetail(c, now);
    });
    if (this.el.hidden !== !items.length) this.el.hidden = !items.length;
    this.watchLow(items.length > 0);
    if (items.length) views.add(this); else views.delete(this);
    tick.sync({ catchUp: 'none' });
  }

  makeRow(channelId) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'fever-row';
    row.dataset.channelId = channelId;
    row.setAttribute('aria-expanded', 'false');
    row.innerHTML = `<span class="fever-line"><span class="fever-icon">${FLAME}</span><b class="fever-title"></b><span class="fever-level"></span><span class="fever-time"></span><span class="fever-more">${NEXT}</span></span>
      <span class="fever-bar"><span class="fever-gauge"><i></i></span><span class="fever-pct"></span></span>
      <span class="fever-need"></span>`;
    return row;
  }

  dropRow(id) {
    const row = this.rows.get(id);
    clearTimeout(this.flashes.get(id));
    this.flashes.delete(id);
    const mine = this.open?.channelId === id;
    const had = row.contains(document.activeElement) || Boolean(mine && this.open.el.contains(document.activeElement));
    if (mine) this.close(false);
    row.remove();
    this.rows.delete(id);
    // 초점이 있던 카드·상세 창이 사라지면 채팅 목록으로 — 문서 처음으로 떨어지지 않게
    if (had) focusBack(this.slot.place.focus?.());
  }

  /** 모집·시작·레벨 업·종료 — 카드에 잠깐 표시하고 한 번 읽어 준다. */
  flash(c, event) {
    const row = this.rows.get(c.channelId);
    clearTimeout(this.flashes.get(c.channelId));
    this.flashes.delete(c.channelId);
    delete row.dataset.event;
    if (event === 'start' || event === 'level') {
      row.dataset.event = event;
      this.flashes.set(c.channelId, setTimeout(() => { this.flashes.delete(c.channelId); delete row.dataset.event; this.paint(); }, EVENT_MS));
    }
    const text = feverSays(event, c.fever, this.slot.merged ? c.name : '');
    // 알림 칸이 문서에 붙은 다음에 글자를 넣어야 읽는다. 같은 말이 이어져도 다시 읽게 비웠다 넣는다.
    this.says.textContent = '';
    setTimeout(() => { this.says.textContent = text; }, 50);
  }

  paintRow(row, c, now) {
    const f = c.fever;
    const active = f.phase === 'active' && !c.checking;
    const phase = c.checking ? 'checking' : f.phase;
    if (row.dataset.phase !== phase) row.dataset.phase = phase;
    const event = row.dataset.event;
    const word = f.phase === 'ended' ? '피버타임 종료' : f.phase === 'recruiting' ? '피버타임 모집' : event === 'start' ? '피버타임 시작' : event === 'level' ? '레벨 업' : '피버타임';
    const name = this.slot.merged && c.name ? c.name : '';
    setText(find(row, '.fever-title'), !name ? word : word === '피버타임' ? name : `${name} · ${word}`);
    const level = f.phase === 'ended' ? feverResult(f.finalLevel) : f.phase === 'active' && f.targetLevel !== null ? `LV.${f.targetLevel}` : '';
    show(find(row, '.fever-level'), level);
    const urgent = !c.checking && f.phase === 'active' && f.endsAt !== null && f.endsAt - now < URGENT_MS;
    if (row.classList.contains('urgent') !== urgent) row.classList.toggle('urgent', urgent);
    const time = c.checking ? '확인 중' : f.phase === 'ended' ? '' : feverTime(f.endsAt, now);
    show(find(row, '.fever-time'), urgent ? `임박 ${time}` : time);
    const pct = active ? f.progressPct : null;
    paintGauge(find(row, '.fever-gauge'), pct);
    show(find(row, '.fever-pct'), pct === null ? '' : `${Math.floor(pct)}%`);
    const bar = find(row, '.fever-bar');
    if (bar.hidden !== (pct === null)) bar.hidden = pct === null;
    const crowd = f.phase === 'recruiting' && !c.checking && f.participants !== null ? `${f.participants}${f.required === null ? '' : `/${f.required}`}명 참여` : '';
    const need = active ? feverNeed(f) : crowd;
    show(find(row, '.fever-need'), need);
    // 이름표에 초는 넣지 않는다 — 초점을 둔 채로 초마다 다시 읽지 않게
    setAttr(row, 'aria-label', [name, word, level.replace('LV.', '레벨 '), c.checking ? '상태 확인 중' : '', pct === null ? '' : `${Math.floor(pct)}% 달성`,
      need && active ? `레벨 업까지 ${need}` : need, urgent ? '마감 임박' : ''].filter(Boolean).join(', '));
  }

  // ── 상세 창 ─────────────────────────────────

  openDetail(channelId) {
    this.close(false);
    const c = this.slot.items().find((x) => x.channelId === channelId);
    const row = this.rows.get(channelId);
    if (!c || !row) return;
    const el = document.createElement('section');
    el.className = 'fever-detail';
    el.id = this.id;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', this.slot.merged && c.name ? `${c.name} 피버타임` : '피버타임');
    el.tabIndex = -1;
    el.innerHTML = `<header class="fever-head"><button type="button" class="icon-btn" data-fever="back" title="상세로 돌아가기" aria-label="상세로 돌아가기" hidden>${PREV}</button><strong>피버타임</strong><span class="fever-who">${this.slot.merged ? esc(c.name || '') : ''}</span><button type="button" class="icon-btn" data-fever="close" title="닫기" aria-label="피버타임 상세 닫기">${CLOSE}</button></header>
      <div class="fever-main">
        <div class="fever-nav" role="group" aria-label="단계 고르기"><button type="button" class="icon-btn" data-fever="prev" title="이전 단계" aria-label="이전 단계">${PREV}</button><div class="fever-steps"></div><button type="button" class="icon-btn" data-fever="next" title="다음 단계" aria-label="다음 단계">${NEXT}</button></div>
        <p class="fever-now"></p>
        <div class="fever-gauge" role="progressbar" aria-label="이번 단계 진행률" aria-valuemin="0" aria-valuemax="100"><i></i></div>
        <p class="fever-more-need"></p>
        <button type="button" class="link-btn" data-fever="current" hidden></button>
        <ul class="fever-facts"><li>LV.1 이상 완료하면 끝난 뒤 직접 참여한 사람에게 이모티콘을 줍니다</li><li>치즈 후원 1위와 구독 1위에게 배지를 줍니다</li></ul>
      </div>
      <div class="fever-guide" hidden>${GUIDE.map(([h, items]) => `<h3>${h}</h3><ul>${items.map((x) => `<li>${x}</li>`).join('')}</ul>`).join('')}<p class="fever-source">2026년 12월 23일 치지직 안내를 줄여 적었습니다. 정확한 규칙은 치지직 안내를 확인해 주세요.</p></div>
      <footer class="fever-foot"><button type="button" class="link-btn" data-fever="guide" aria-label="피버타임 안내 보기">안내 보기</button><button type="button" class="btn primary" data-fever="join" title="기본 브라우저에서 이 방송을 엽니다">치지직에서 참여하기</button></footer>`;
    this.open = { channelId, level: null, guide: false, el };
    el.addEventListener('click', (e) => {
      const b = /** @type {HTMLElement} */ (e.target).closest('[data-fever], [data-fever-level]');
      if (b instanceof HTMLElement && this.open?.el === el) this.onDetail(b);
    });
    // Esc 는 안내 → 상세 → 카드 순서로 한 단계씩
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (this.open?.guide) this.setGuide(false); else this.close(true);
    });
    this.slot.place.detail(el);
    // '새 메시지' 단추는 입력창 위에 떠 있다 — 상세 창 높이만큼 올려 창을 덮지 않게 한다
    const host = el.parentElement;
    const ro = new ResizeObserver(() => { const h = el.offsetHeight; host.style.setProperty('--chat-fever-h', `${h}px`); el.classList.toggle('short', h < SHORT_PX); });
    ro.observe(el);
    host.classList.add('fever-open');
    this.open.release = () => { ro.disconnect(); host.classList.remove('fever-open'); host.style.removeProperty('--chat-fever-h'); };
    row.setAttribute('aria-expanded', 'true');
    row.setAttribute('aria-controls', this.id);
    this.paintDetail(c, Date.now());
    el.focus({ preventScroll: true });
  }

  close(restore) {
    if (!this.open) return;
    const { el, channelId, release } = this.open;
    this.open = null;
    release?.();
    el.remove();
    const row = this.rows.get(channelId);
    row?.setAttribute('aria-expanded', 'false');
    row?.removeAttribute('aria-controls');
    if (restore) focusBack(row);
  }

  setGuide(on) {
    const { el } = this.open;
    this.open.guide = on;
    find(el, '.fever-guide').hidden = !on;
    find(el, '.fever-main').hidden = on;
    find(el, '[data-fever="back"]').hidden = !on;
    find(el, '[data-fever="guide"]').hidden = on;
    setText(find(el, '.fever-head strong'), on ? '피버타임 안내' : '피버타임');
    el.scrollTop = 0;
    find(el, on ? '[data-fever="back"]' : '[data-fever="guide"]').focus({ preventScroll: true });
  }

  onDetail(b) {
    const c = this.slot.items().find((x) => x.channelId === this.open.channelId);
    if (!c) return;
    const act = b.dataset.fever;
    if (act === 'close') { this.close(true); return; }
    if (act === 'guide' || act === 'back') { this.setGuide(act === 'guide'); return; }
    if (act === 'join') { openOnChzzk(c.channelId); return; }
    if (b.getAttribute('aria-disabled') === 'true') return;
    const at = this.selected(c.fever);
    const want = b.dataset.feverLevel ? Number(b.dataset.feverLevel) : act === 'prev' ? at - 1 : act === 'next' ? at + 1 : null;
    // 지금 단계를 고르면 다시 따라간다
    this.open.level = want === c.fever.targetLevel ? null : want;
    const chip = Boolean(b.dataset.feverLevel);
    this.paintDetail(c, Date.now());
    // 누른 칩은 다시 그려진다 — 같은 단계의 칩으로, '지금 단계 보기'는 사라지니 지금 단계 칩으로 초점을 옮긴다
    if (chip || act === 'current') find(this.open.el, '.fever-steps [aria-current="true"]')?.focus({ preventScroll: true });
  }

  /** 상세에서 보고 있는 단계 — 고르지 않았으면 도전 중인(끝났으면 최종) 단계. 모르면 null. */
  selected(f) {
    const top = feverTopLevel(f);
    if (!top) return null;
    const now = f.phase === 'ended' ? f.finalLevel : f.targetLevel;
    return this.open.level === null ? now : Math.min(top, Math.max(1, this.open.level));
  }

  paintDetail(c, now) {
    const f = c.fever;
    const { el } = this.open;
    const at = this.selected(f);
    const steps = feverSteps(f, at);
    const word = { done: '완료', now: '진행 중', next: '미도달' };
    const html = steps.map((s) => `<button type="button" class="fever-step ${s.state}" data-fever-level="${s.level}"${s.level === at ? ' aria-current="true"' : ''}>${s.state === 'done' ? '<span aria-hidden="true">✓</span>' : ''}LV.${s.level}<span class="${s.level === at ? 'fever-word' : 'sr-only'}"> ${word[s.state]}</span></button>`).join('');
    const box = find(el, '.fever-steps');
    if (box.dataset.sig !== html) {
      const had = box.contains(document.activeElement);
      box.dataset.sig = html;
      box.innerHTML = html;
      if (had) find(box, '[aria-current="true"]')?.focus({ preventScroll: true });
    }
    find(el, '.fever-nav').hidden = !steps.length;
    setAttr(find(el, '[data-fever="prev"]'), 'aria-disabled', String(at === null || at <= 1));
    setAttr(find(el, '[data-fever="next"]'), 'aria-disabled', String(at === null || at >= feverTopLevel(f)));

    const state = at === null ? null : feverStepState(f, at);
    const live = f.phase === 'active' && !c.checking && (state === null || state === 'now');
    const pct = live ? f.progressPct : null;
    const time = feverTime(f.endsAt, now);
    let line;
    if (c.checking) line = '최신 상태를 확인하고 있습니다';
    else if (f.phase === 'ended') line = ['피버타임이 끝났습니다', feverResult(f.finalLevel)].filter(Boolean).join(' · ');
    else if (f.phase === 'recruiting') line = [f.participants === null ? '참여 인원을 모으고 있습니다' : `${f.participants}${f.required === null ? '' : `/${f.required}`}명 참여`, time && `${time} 남음`].filter(Boolean).join(' · ');
    else if (state === 'done') line = `LV.${at} 완료`;
    else if (state === 'next') line = `LV.${at} · 아직 도전 전입니다`;
    else line = [pct === null ? '' : `${Math.floor(pct)}% 달성`, time && `${time} 남음`].filter(Boolean).join(' · ');
    show(find(el, '.fever-now'), line);
    const gauge = find(el, '.fever-gauge');
    paintGauge(gauge, pct);
    if (pct !== null) setAttr(gauge, 'aria-valuenow', String(Math.floor(pct)));
    const need = live ? feverNeed(f) : '';
    const again = f.phase === 'ended' && f.nextEligibleAt !== null && f.nextEligibleAt > now
      ? `${new Date(f.nextEligibleAt).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' })} 이후 다시 시작할 수 있습니다` : '';
    show(find(el, '.fever-more-need'), need ? `${need} 더 채우면 레벨 업` : again);
    const back = f.phase === 'active' && state !== null && state !== 'now';
    show(find(el, '[data-fever="current"]'), back ? `지금 단계(LV.${f.targetLevel}) 보기` : '');
    // 끝난 뒤에는 지급을 예측하지 않는다
    find(el, '.fever-facts').hidden = f.phase === 'ended';
  }

  destroy() {
    this.close(false);
    for (const id of [...this.rows.keys()]) this.dropRow(id);
    this.watchLow(false);
    views.delete(this);
    tick.sync({ catchUp: 'none' });
    this.el.remove();
  }
}
