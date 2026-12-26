// 커맨드 팔레트(⌘K) — 원본 CommandPaletteView / CViewActionRegistry: 화면 이동·동작·채널을 한 곳에서
// 찾아 실행한다. 일치가 없으면 "검색" 으로 넘긴다 (NAV-12).
import { api, listen, Events } from './api.js';
import { esc, safeUrl, imageSrc, hideWithExit } from './dom.js';
import { trapFocus, afterLayout } from './a11y.js';
import { imeComposing } from './search-suggest.js';

/** 간단한 일치 점수(높을수록 앞) — 앞부분 일치 > 단어 시작 > 포함. 순수 함수. */
export function matchScore(text, query) {
  const t = String(text || '').toLowerCase();
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 1;
  if (t.startsWith(q)) return 3;
  if (t.split(/\s+/).some((w) => w.startsWith(q))) return 2;
  return t.includes(q) ? 1 : 0;
}

export class CommandPalette {
  /**
   * @param {{ actions: () => Array<{id,label,hint?,group,run:Function}>, onOpenChannel: (id)=>void,
   *           onPlay: (id)=>void, onSearch: (q)=>void, isLoggedIn: () => boolean }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.el = document.createElement('div');
    this.el.className = 'palette-scrim';
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="palette" role="dialog" aria-modal="true" aria-label="명령 팔레트">
        <div class="palette-input"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>
          <input type="text" role="combobox" aria-expanded="false" aria-controls="palette-list" aria-autocomplete="list" placeholder="화면, 동작, 채널을 찾거나 검색어를 입력하세요" autocomplete="off" spellcheck="false"><kbd>esc</kbd></div>
        <div class="palette-list" id="palette-list" role="listbox" aria-label="실행 결과"></div>
        <div class="tray-empty palette-empty" role="status" hidden>일치하는 항목이 없습니다</div>
      </div>`;
    document.body.append(this.el);
    this.input = this.el.querySelector('input');
    this.list = this.el.querySelector('.palette-list');
    this.empty = this.el.querySelector('.palette-empty');
    this.items = [];
    this.index = 0;
    this.channels = [];
    // 계정이 바뀌면 지난번에 받아 둔 채널 후보(앞 계정의 방송 중 팔로잉)를 버린다 — 열려 있는 동안 온 늦은 응답도 막는다.
    listen(Events.authChanged, () => {
      this.openSeq = (this.openSeq || 0) + 1;
      this.channels = [];
      if (this.isOpen) this.render(true);
    }).catch(() => {});
    // 입력하면 열기 등장 모션을 끝낸다 — 열고 0.5초 안에 칠 때마다 결과 행이 다시 떠올라 깜빡였다(40차 T-D30)
    this.input.addEventListener('input', () => { this.el.classList.remove('opening'); this.render(); });
    this.input.addEventListener('keydown', (e) => this.onKey(e));
    this.el.addEventListener('mousedown', (e) => {
      if (e.target === this.el) { this.close(); return; }
      if (e.target !== this.input) e.preventDefault(); // 머리글·여백을 눌러도 입력란 초점(화살표·Enter)이 남게
    });
    this.list.addEventListener('click', (e) => {
      const row = e.target.closest('[data-i]');
      if (row) this.exec(Number(row.dataset.i));
    });
    this.list.addEventListener('mousemove', (e) => {
      // [63차] 실제로 움직였을 때만 — ↓/↑ 로 고른 항목이 목록 끝에 닿아 scrollIntoView 로 목록이 밀리면 WebKit 이 가만있는 커서
      //   자리로 가짜 mousemove 를 보내, 고른 항목이 커서 아래 행으로 되돌아가 그 아래 항목으로 내려갈 수 없었다.
      if (e.clientX === this.ptrX && e.clientY === this.ptrY) return;
      this.ptrX = e.clientX; this.ptrY = e.clientY;
      const row = e.target.closest('[data-i]');
      if (row && Number(row.dataset.i) !== this.index) { this.index = Number(row.dataset.i); this.highlight(); }
    });
  }

  get isOpen() {
    return !this.el.hidden;
  }

  async open() {
    const seq = this.openSeq = (this.openSeq || 0) + 1;
    if (this.el.hidden) this.returnFocus = document.activeElement;
    this.el.hidden = false;
    // 열 때만 항목이 차례로 떠오른다(입력할 때마다 다시 그려도 되풀이하지 않게 잠깐만 단다)
    this.el.classList.add('opening');
    clearTimeout(this.openingTimer);
    this.openingTimer = setTimeout(() => this.el.classList.remove('opening'), 500);
    this.input.value = '';
    this.input.focus();
    // Tab 이 뒤 화면으로 빠지지 않게(팔레트 안 초점은 입력란 하나다). 초점 되돌리기는 close 가 따로 한다.
    if (!this.releaseTrap) this.releaseTrap = trapFocus(this.el.querySelector('.palette'), { restore: false });
    this.render();
    // 채널 후보: 방송 중 팔로잉 + 즐겨찾기 + 최근 시청
    const [live, fav, recent] = await Promise.allSettled([
      this.opts.isLoggedIn() ? api.followingLives(false) : Promise.resolve([]),
      api.favoritesList(),
      api.recentChannels(20),
    ]);
    const map = new Map();
    for (const l of live.status === 'fulfilled' ? live.value : []) map.set(l.channelId, { id: l.channelId, name: l.channelName, image: l.channelImageUrl, live: true, sub: l.liveTitle });
    for (const c of [...(fav.status === 'fulfilled' ? fav.value : []), ...(recent.status === 'fulfilled' ? recent.value : [])]) {
      if (!map.has(c.channelId)) map.set(c.channelId, { id: c.channelId, name: c.channelName, image: c.channelImageUrl, live: false, sub: c.isFavorite ? '즐겨찾기' : '최근 시청' });
    }
    if (seq !== this.openSeq) return; // 그사이 닫고 다시 열었다 — 새 열기가 받은 것을 쓴다
    this.channels = [...map.values()];
    // 채널이 늦게 오면 — 화살표로 고르던 항목을 그대로 둔다(맨 위로 돌아가 Enter 가 엉뚱한 것을 실행했다)
    if (this.isOpen) this.render(true);
  }

  /** instant — 시트가 팔레트를 밀어낼 때(퇴장 복제본 없이 바로 숨긴다, 두 배경막 흐림이 겹치지 않게). */
  close({ instant = false } = {}) {
    if (this.el.hidden) return;
    this.releaseTrap?.();
    this.releaseTrap = null;
    if (instant) this.el.hidden = true;
    else hideWithExit(this.el);
    this.input.setAttribute('aria-expanded', 'false');
    // 연 곳으로 초점을 돌려준다(숨으며 body 로 떨어진다). 실행한 동작이 화면을 바꿨으면 그쪽이 초점을 정한다.
    const back = this.returnFocus;
    this.returnFocus = null;
    if (back?.isConnected && back !== document.body && [this.input, document.body].includes(document.activeElement)) back.focus({ preventScroll: true });
  }

  render(keepSelection = false) {
    // 고른 항목은 채널이면 채널 ID 로 되살린다 — 이름으로만 찾아 같은 이름의 다른 채널(생방송이 앞)이 골라졌다(40차 T-D29)
    const cur = keepSelection ? this.items?.[this.index] : null;
    const prev = cur ? (cur.key || cur.label) : null;
    const q = this.input.value.trim();
    const actions = this.opts.actions()
      .map((a) => ({ ...a, score: Math.max(matchScore(a.label, q), matchScore(a.hint, q) - 1) }))
      .filter((a) => a.score > 0);
    const channels = this.channels
      .map((c) => ({ c, score: Math.max(matchScore(c.name, q), c.live ? matchScore(c.sub, q) - 1 : 0) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => (b.score - a.score) || (b.c.live - a.c.live))
      .slice(0, 8)
      .map(({ c }) => ({
        group: '채널', key: `ch:${c.id}`, label: c.name, hint: c.sub || '', image: c.image, live: c.live,
        run: () => (c.live ? this.opts.onPlay(c.id) : this.opts.onOpenChannel(c.id)),
      }));
    // 빈 검색에선 동작을 모두 보인다 — 14개로 자르면 데이터 관리·테마·뒤로·사이드바·새로고침·로그인 등 9개가 아예 안 보였다(감사 UX-H09).
    const items = [...actions.sort((a, b) => b.score - a.score).slice(0, q ? 8 : actions.length), ...channels];
    if (q) items.push({ group: '검색', label: `"${q}" 검색`, hint: '라이브·채널·다시보기', run: () => this.opts.onSearch(q) });
    this.items = items;
    this.index = Math.max(0, prev == null ? 0 : items.findIndex((it) => (it.key || it.label) === prev));
    // 묶음(화면·동작·채널·검색)마다 role=group 으로 감싸 이름을 단다 — 예전엔 머리글이 목록(listbox) 안의 맨 div 라 화면 읽기가
    // 어느 묶음의 항목인지 알리지 못했다. 빈 결과 안내도 목록 밖 상태 줄로(listbox 안에 옵션이 아닌 글이 있었다).
    const option = (it, i) => {
      const img = safeUrl(it.image);
      return `<div class="palette-item${i === this.index ? ' active' : ''}" role="option" id="palette-opt-${i}" aria-selected="${i === this.index}" data-i="${i}" style="--i:${Math.min(i, 10)}">
        ${it.group === '채널' ? (img ? `<img class="avatar" loading="lazy" decoding="async" src="${esc(imageSrc(img, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="avatar"></span>') : ''}
        <span class="palette-label">${esc(it.label)}${it.live ? ' <b class="live-dot">LIVE</b>' : ''}</span>
        <span class="palette-hint ellipsis">${esc(it.hint || '')}</span></div>`;
    };
    const groups = [];
    items.forEach((it, i) => {
      const last = groups[groups.length - 1];
      if (last && last.name === it.group) last.rows.push(option(it, i));
      else groups.push({ name: it.group, rows: [option(it, i)] });
    });
    this.list.innerHTML = groups.map((g, n) => `<div class="palette-section" role="group" aria-labelledby="palette-grp-${n}">`
      + `<div class="palette-group" id="palette-grp-${n}" role="presentation">${esc(g.name)}</div>${g.rows.join('')}</div>`).join('');
    this.empty.hidden = items.length > 0;
    this.list.hidden = !items.length;
    this.highlight();
  }

  highlight() {
    for (const el of this.list.querySelectorAll('.palette-item')) {
      const on = Number(el.dataset.i) === this.index;
      el.classList.toggle('active', on);
      el.setAttribute('aria-selected', String(on));
    }
    // 초점은 입력란에 둔 채 화면 읽기 프로그램에 고른 항목을 알린다
    if (this.items.length) this.input.setAttribute('aria-activedescendant', `palette-opt-${this.index}`);
    else this.input.removeAttribute('aria-activedescendant');
    this.input.setAttribute('aria-expanded', String(this.isOpen && this.items.length > 0));
    // 고른 항목이 보이게 — 레이아웃 뒤·그리기 전에(같은 프레임). 목록을 갈아 끼운 직후 바로 부르면 그 자리에서 레이아웃을
    // 당겼다(열 때·글자마다 한 번씩, 35차 R04). 그사이 고른 항목이 바뀌면 그때 고른 것으로.
    afterLayout(this.list, () => this.list.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' }));
  }

  onKey(e) {
    // 한글 조합 중 Enter·방향키·Esc 는 조합을 끝내는 키 — 예전엔 조합 확정 Enter 가 고른 동작(로그아웃 포함)을 바로 실행했다(38차 D01).
    if (imeComposing(e)) return;
    if (e.key === 'Escape') { e.preventDefault(); this.close(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!this.items.length) return;
      this.index = (this.index + (e.key === 'ArrowDown' ? 1 : -1) + this.items.length) % this.items.length;
      this.highlight();
    } else if ((e.key === 'PageDown' || e.key === 'PageUp') && this.items.length) {
      // 다음·앞 묶음의 첫 항목으로 — 동작이 많아(빈 검색에선 전부) 채널·검색 묶음까지 ↓ 를 수십 번 눌러야 했다
      e.preventDefault();
      const down = e.key === 'PageDown';
      const cur = this.items[this.index]?.group;
      let i = this.index;
      if (down) { while (i < this.items.length && this.items[i].group === cur) i += 1; if (i >= this.items.length) i = this.items.length - 1; }
      else {
        // 지금 묶음의 첫 항목이 아니면 거기로, 이미 첫 항목이면 앞 묶음의 첫 항목으로
        while (i > 0 && this.items[i - 1].group === cur) i -= 1;
        if (i === this.index && i > 0) { const prevGroup = this.items[i - 1].group; i -= 1; while (i > 0 && this.items[i - 1].group === prevGroup) i -= 1; }
      }
      this.index = i;
      this.highlight();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      this.exec(this.index);
    }
  }

  exec(i) {
    const it = this.items[i];
    if (!it) return;
    this.close();
    it.run();
  }
}
