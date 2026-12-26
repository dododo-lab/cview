// 멀티라이브 '함께 볼 방송' — 빈 화면과 한 채널 화면의 남는 자리에서 지금 방송 중인 채널을 눌러 바로 넣는다(multilive.js).
//   좌우 포커스 2개의 보조 칸 아래 남는 자리(FocusPicks)도 같은 목록·캐시를 쓴다.
import { api } from './api.js';
import { esc, safeUrl, imageSrc } from './dom.js';
import { setAttr, setHidden, setProp } from './ml-shared.js';

const PICKS_TTL_MS = 60000;
const PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

/** 고를 방송 — 팔로잉 먼저, 모자라면 인기에서. 이미 연 채널·같은 채널·연령 제한은 뺀다. 순수 함수. */
export function pickLives(following, popular, open, limit = 8) {
  const seen = new Set(open);
  const out = [];
  for (const [list, own] of [[following, true], [popular, false]]) {
    for (const l of list || []) {
      if (out.length >= limit) return out;
      if (!l?.channelId || l.isLive === false || l.adult || seen.has(l.channelId)) continue;
      seen.add(l.channelId);
      out.push({ ...l, own });
    }
  }
  return out;
}

/** 빈 화면과 한 채널 화면의 '함께 볼 방송' — 누르면 바로 멀티라이브에 들어간다. */
export class LivePicks {
  /** @param {HTMLElement} el @param {{ isLoggedIn: () => boolean, onAdd: (channelId: string) => Promise<any>, onReady: () => void, onLeave?: () => void }} o — onLeave 는 키보드로 고른 뒤 이어서 고를 카드가 없을 때 */
  constructor(el, { isLoggedIn, onAdd, onReady, onLeave }) {
    Object.assign(this, { el, isLoggedIn, onAdd, onReady, onLeave, lives: null, at: 0, open: [], html: '', failed: false, epoch: 0 });
    el.innerHTML = '<h2>지금 함께 볼 수 있는 방송</h2><div class="ml-picks-row"></div>';
    this.row = el.lastElementChild;
    el.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-ml-pick]');
      if (!b || this.adding) return;
      this.adding = b.dataset.mlPick;
      b.setAttribute('aria-busy', 'true');
      const byKey = b.matches(':focus-visible');
      try { await this.onAdd(this.adding); } catch { /* 까닭은 추가하는 쪽이 알린다 */ } finally {
        this.adding = null;
        b.removeAttribute('aria-busy');
        if (this.paintPending) this.paint();
        // 키보드로 고른 카드가 사라졌으면 다음 카드(없으면 채널 추가 단추)로 — 초점이 body 로 떨어져 처음부터 다시 옮겨 와야 했다.
        const at = document.activeElement;
        if (byKey && !b.getClientRects().length && (!at || at === b || at === document.body)) {
          const next = this.row.querySelector('[data-ml-pick]');
          if (next?.getClientRects().length) next.focus({ preventScroll: true }); else this.onLeave?.();
        }
      }
    });
  }

  get ready() { return pickLives(this.lives?.[0], this.lives?.[1], this.open, 1).length > 0; }

  /** want — 지금 자리가 있는가(보일지는 배치가 정한다). 1분이 지났으면 새로 받는다. */
  sync(want, open) {
    this.open = open;
    if (want) this.refresh();
    if (want) this.paint();
  }

  /** 받아 둔 목록이 1분을 넘겼을 때만 새로 받는다 — 받는 중이면 겹쳐 묻지 않는다. */
  refresh() {
    if (!this.loading && Date.now() - this.at > PICKS_TTL_MS) this.load();
  }

  /** 계정이 바뀌었다 — 앞 계정의 목록과 오는 중인 응답을 버린다. 다음에 필요할 때 새로 받는다. */
  reset() {
    this.epoch += 1;
    Object.assign(this, { lives: null, at: 0, loading: false, failed: false });
  }

  async load() {
    const { epoch } = this;
    this.loading = true;
    let missed = 0;
    const miss = () => { missed += 1; return []; };
    const own = this.isLoggedIn();
    const lives = await Promise.all([
      own ? api.followingLives(false).catch(miss) : [],
      api.popularLives(50, false).catch(miss),
    ]);
    if (epoch !== this.epoch) return; // 그사이 계정이 바뀌었다
    this.loading = false;
    this.failed = missed === (own ? 2 : 1); // 하나라도 받았으면 그것으로 보인다
    if (!this.failed || !this.lives) this.lives = lives; // 모두 실패하면 앞 목록을 둔다
    this.at = Date.now();
    this.paint();
    this.onReady();
  }

  paint() {
    this.paintPending = Boolean(this.adding); // 누른 단추가 바뀌지 않게 — 그사이 온 목록은 추가가 끝나면 그린다
    if (this.paintPending) return;
    const html = pickLives(this.lives?.[0], this.lives?.[1], this.open).map((l) => {
      const thumb = safeUrl(l.thumbnailUrl);
      const face = safeUrl(l.channelImageUrl);
      const name = l.channelName || l.channelId;
      return `<button type="button" class="ml-pick" data-ml-pick="${esc(l.channelId)}" title="${esc(l.liveTitle || '')}" aria-label="${esc(`${name} 추가 — ${l.liveTitle || '제목 없음'}`)}">
        <span class="ml-pick-thumb">${thumb ? `<img src="${esc(imageSrc(thumb, 'live'))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}<i>${esc(l.viewerCountText || '0')}명</i><b>${PLUS}</b></span>
        <span class="ml-pick-face">${face ? `<img src="${esc(imageSrc(face, 'avatar'))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</span>
        <strong class="ellipsis">${esc(name)}</strong><small class="ellipsis">${esc([l.own ? '팔로잉' : '', l.categoryName].filter(Boolean).join(' · ') || l.liveTitle || '')}</small>
      </button>`;
    }).join('');
    if (html === this.html) return;
    this.html = html;
    this.row.innerHTML = html;
  }
}

/**
 * 좌우 포커스 2개 — 보조 칸 아래 남는 자리의 '채널 추가'와 추천 몇 줄. 목록은 LivePicks 가 받아 둔 것(source)을 함께 쓰고 여기서는 묻지 않는다.
 * 보일지·몇 줄인지는 배치(ml-layout.js syncFocusPicks)가 정한다. 추천이 없으면 추가 단추만 남는다.
 */
export class FocusPicks {
  /** @param {HTMLElement} el @param {{ source: LivePicks, onAdd: (channelId: string) => Promise<any>, onDone?: () => void }} o — onDone 은 추가가 끝난 뒤 이 칸이 사라져 초점이 갈 곳을 잃었을 때 */
  constructor(el, { source, onAdd, onDone }) {
    Object.assign(this, { el, source, onAdd, onDone, adding: '', html: '', rows: 0, open: [] });
    el.innerHTML = `<button type="button" class="ml-fp-add" data-ml="add">${PLUS}<span>채널 추가</span></button>
      <div class="ml-fp-card" hidden><div class="ml-fp-head"><h2>함께 볼 방송</h2><span hidden>팔로우 중</span></div><div class="ml-fp-list"></div></div>`;
    this.card = el.querySelector('.ml-fp-card');
    this.own = el.querySelector('.ml-fp-head > span');
    this.list = el.querySelector('.ml-fp-list');
    this.list.addEventListener('click', (e) => this.pick(e.target.closest('[data-fp-pick]'), e.detail === 0));
  }

  /** byKey — 키보드·낭독기로 눌렀는가. 마우스면 초점을 옮기지 않는다(다음 Space 가 재생 대신 그 단추를 누른다). */
  async pick(b, byKey) {
    if (!b || this.adding) return;
    this.adding = b.dataset.fpPick;
    b.setAttribute('aria-busy', 'true');
    try { await this.onAdd(this.adding); } catch { /* 까닭은 추가하는 쪽이 알린다 */ } finally {
      this.adding = '';
      b.removeAttribute('aria-busy');
      this.paint();
      const at = document.activeElement;
      if (byKey && !b.getClientRects().length && (!at || at === b || at === document.body)) this.onDone?.();
    }
  }

  /** rows — 지금 자리에 들어가는 추천 줄 수, open — 이미 연 채널. 같은 값이면 아무것도 쓰지 않는다. */
  sync(rows, open) {
    this.rows = rows;
    this.open = open;
    this.paint();
  }

  /** 지금 보이는 추천의 채널 — 정보 칸 추천(InfoPicks)이 같은 방송을 두 번 권하지 않게. */
  get shown() { return this.el.hidden || !this.rows ? [] : pickLives(this.source.lives?.[0], this.source.lives?.[1], this.open, this.rows).map((l) => l.channelId); }

  paint() {
    if (this.adding) return; // 누른 줄이 바뀌지 않게 — 추가가 끝나면 그린다
    const lives = this.rows > 0 ? pickLives(this.source.lives?.[0], this.source.lives?.[1], this.open, this.rows) : [];
    const html = lives.map((l) => {
      const thumb = safeUrl(l.thumbnailUrl);
      const name = l.channelName || l.channelId;
      return `<button type="button" class="ml-fp-row" data-fp-pick="${esc(l.channelId)}" title="${esc(l.liveTitle || '')}" aria-label="${esc(`${name} 추가 — ${l.liveTitle || '제목 없음'}`)}">
        <span class="ml-fp-thumb">${thumb ? `<img src="${esc(imageSrc(thumb, 'live'))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}<i>${esc(l.viewerCountText || '0')}명</i></span>
        <span class="ml-fp-text"><strong class="ellipsis">${esc(name)}</strong><small class="ellipsis">${esc(l.liveTitle || l.categoryName || '')}</small></span>${PLUS}
      </button>`;
    }).join('');
    if (html === this.html) return;
    this.html = html;
    const at = this.list.contains(document.activeElement) ? document.activeElement.dataset.fpPick : '';
    this.list.innerHTML = html;
    this.card.hidden = !lives.length;
    this.own.hidden = !lives.every((l) => l.own); // 인기 방송이 섞이면 '팔로우 중'이 아니다
    if (at) (this.list.querySelector(`[data-fp-pick="${CSS.escape(at)}"]`) || this.list.querySelector('button') || this.el.querySelector('.ml-fp-add')).focus({ preventScroll: true });
  }
}

const ARROW = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const INFO_PICKS = 8;

/** 돌려 보기 — start 부터 n 개, 끝에서 처음으로 잇는다. 순수 함수. */
export function rotate(list, start, n) {
  const len = list.length;
  return Array.from({ length: Math.min(n, len) }, (_, i) => list[(((start + i) % len) + len) % len]);
}

/**
 * 포커스 메인 아래 '정보' 탭의 '지금 함께 볼 방송' 한 줄. 목록·1분 기억은 LivePicks(source)와 함께 쓴다.
 * 칸(el)은 하나를 만들어 두고 정보 탭을 그릴 때마다 다시 붙인다(ml-watch-info.js). 같은 상태면 아무것도 쓰지 않는다.
 */
export class InfoPicks {
  /**
   * @param {{ source: LivePicks, onPick: (live: any, byKey: boolean) => Promise<any>, onBrowse: () => void, onLeave: () => void, onDone: () => void, canAsk: () => boolean }} o
   *   onPick — 추가·교체(실패는 그쪽이 알린다), onBrowse — 채널 고르기, onLeave — 키보드로 고른 뒤 이어서 고를 카드가 없을 때,
   *   onDone — 추가·교체·취소가 끝나 상태(열린 채널·자리)를 다시 셀 때(sync), canAsk — 지금 새로 받아도 되는가(보임·이동 끝)
   */
  constructor({ source, onPick, onBrowse, onLeave, onDone, canAsk }) {
    Object.assign(this, { source, onPick, onBrowse, onLeave, onDone, canAsk, adding: '', html: '', start: 0, cols: 4 });
    this.state = { open: [], avoid: [], slots: { left: 0, full: true }, action: { kind: 'locked', label: '잠김', reason: '' } };
    this.el = document.createElement('section');
    this.el.className = 'mwi-recommendations';
    this.el.setAttribute('aria-label', '지금 함께 볼 방송');
    this.el.innerHTML = `<div class="mwi-rec-head"><h3>지금 함께 볼 방송</h3><span class="mwi-rec-slots"></span><span class="mwi-rec-kind">추천 채널</span>
      <button type="button" class="mwi-btn icon" data-rec="prev" aria-label="이전 추천" title="이전 추천">${ARROW('M15 5l-7 7 7 7')}</button><button type="button" class="mwi-btn icon" data-rec="next" aria-label="다음 추천" title="다음 추천">${ARROW('M9 5l7 7-7 7')}</button></div><div class="mwi-rec-row"></div>`;
    this.slotsEl = this.el.querySelector('.mwi-rec-slots');
    this.arrows = [...this.el.querySelectorAll('[data-rec]')];
    this.row = this.el.querySelector('.mwi-rec-row');
    this.el.addEventListener('click', (e) => this.onClick(e));
    // 받지 못한 그림은 숨긴다 — 아래 바탕색과 첫 글자가 보인다(error 는 거품이 일지 않는다)
    this.el.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.hidden = true; }, true);
  }

  onClick(e) {
    const act = e.target.closest('[data-rec]');
    const card = e.target.closest('[data-info-pick]');
    if (!act && !card) return;
    e.stopPropagation();
    if (card) { this.pick(card, e.detail === 0); return; }
    switch (act.dataset.rec) {
      case 'prev': this.start -= 1; this.paint(); break;
      case 'next': this.start += 1; this.paint(); break;
      case 'retry': if (!this.source.loading) { this.source.load(); this.paint(); } break;
      case 'browse': this.onBrowse(); break;
      default: break;
    }
  }

  /** byKey — 키보드·낭독기로 눌렀는가. 마우스면 초점을 옮기지 않는다. */
  async pick(card, byKey) {
    if (this.adding) return;
    const id = card.dataset.infoPick;
    const live = this.lives.find((l) => l.channelId === id);
    if (!live) return;
    this.adding = id;
    card.setAttribute('aria-busy', 'true');
    try { await this.onPick(live, byKey); } catch { /* 까닭은 추가하는 쪽이 알린다 */ } finally {
      this.adding = '';
      card.removeAttribute('aria-busy');
      this.onDone(); // 누른 채널을 '추가하는 중'으로 세던 상태를 푼다
      this.paint();
      const at = document.activeElement;
      if (byKey && !card.isConnected && (!at || at === document.body)) {
        const next = this.row.querySelector('[data-info-pick]');
        if (next?.getClientRects().length) next.focus({ preventScroll: true });
        // 이 칸이 통째로 사라졌으면(메인 교체) 초점은 고른 쪽(multilive.js pickInfo)이 정한다
        else if (this.el.isConnected) this.onLeave();
      }
    }
  }

  sync(state) { this.state = state; this.paint(); }

  setCols(cols) { if (cols !== this.cols) { this.cols = cols; if (this.el.isConnected) this.paint(); } }

  /** 목록이 오래됐으면 새로 받는다 — 칸이 붙어 있고 보일 때만. */
  refresh() { if (this.el.isConnected && this.canAsk()) this.source.refresh(); }

  get lives() {
    const [own, popular] = this.source.lives || [];
    const { open, avoid } = this.state;
    return pickLives(own, popular, [...open, ...avoid], INFO_PICKS);
  }

  cardHtml(l) {
    const { action } = this.state;
    const thumb = safeUrl(l.thumbnailUrl);
    const face = safeUrl(l.channelImageUrl);
    const name = l.channelName || l.channelId;
    const viewers = l.viewerCountText || '0';
    const sub = l.categoryName || l.liveTitle || '';
    const does = action.reason || (action.kind === 'replace' ? '메인 방송과 교체' : '멀티라이브에 추가');
    return `<button type="button" class="mwi-rec" data-info-pick="${esc(l.channelId)}" data-kind="${action.kind}"${action.kind === 'locked' ? ' aria-disabled="true"' : ''} title="${esc(action.reason || l.liveTitle || '')}" aria-label="${esc(`${name}, ${l.liveTitle || '제목 없음'}, 시청자 ${viewers}명 — ${does}`)}">
        <span class="mwi-rec-thumb">${thumb ? `<img src="${esc(imageSrc(thumb, 'live'))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}<i><b>LIVE</b>${esc(viewers)}명</i></span>
        <span class="mwi-rec-foot"><span class="mwi-rec-face">${esc(Array.from(name.trim())[0] || '?')}${face ? `<img src="${esc(imageSrc(face, 'avatar'))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</span>
        <span class="mwi-rec-text"><strong class="ellipsis">${esc(name)}</strong><small class="ellipsis">${esc(sub)}</small></span><span class="mwi-rec-do">${action.kind === 'add' ? PLUS : ''}${action.label}</span></span>
      </button>`;
  }

  paint() {
    if (this.adding) return; // 누른 카드가 바뀌지 않게 — 추가가 끝나면 그린다
    const { slots, action } = this.state;
    const lives = this.lives;
    const n = lives.length;
    this.start = n ? ((this.start % n) + n) % n : 0;
    const text = action.reason || (slots.left > 0 ? `${slots.left}자리 남음` : '자리가 가득 찼습니다');
    setProp(this.slotsEl, 'textContent', text);
    setAttr(this.slotsEl, 'data-kind', action.kind);
    for (const b of this.arrows) setHidden(b, n <= this.cols);
    setAttr(this.row, 'data-cols', String(this.cols));
    const note = (msg, act, label) => `<p class="mwi-rec-note"><span>${msg}</span><button type="button" class="mwi-btn" data-rec="${act}">${label}</button></p>`;
    let html;
    if (n) html = rotate(lives, this.start, this.cols).map((l) => this.cardHtml(l)).join('');
    else if (this.source.failed && !this.source.loading) html = note('추천을 불러오지 못했어요', 'retry', '다시 시도');
    else if (!this.source.lives || this.source.failed) html = '<span class="mwi-rec is-skeleton" aria-hidden="true"><span class="mwi-rec-thumb sk"></span><span class="mwi-rec-foot"><span class="sk mwi-sk-line w70"></span></span></span>'.repeat(this.cols);
    else html = note('지금 추천할 방송이 없어요', 'browse', '채널 고르기');
    if (html === this.html) return;
    this.html = html;
    const had = this.row.contains(document.activeElement) ? document.activeElement : null;
    this.row.innerHTML = html;
    if (had) (this.row.querySelector(`[data-info-pick="${CSS.escape(had.dataset.infoPick || '')}"]`) || this.row.querySelector('button'))?.focus({ preventScroll: true });
  }
}
