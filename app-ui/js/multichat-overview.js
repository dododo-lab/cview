// 멀티채팅 — 개요 칩(MUL-04, 채널·연결 상태·분당 메시지·안 읽은 수)과 채널 순서 바꾸기(끌기·⌥←/→·가운데 클릭 닫기).
// 예전엔 MultiChatPage(multichat.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 MultiChatPage 다 — multichat.js 가 `mixMethods(MultiChatPage, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
//   5초 개요 갱신 타이머(setInterval)는 multichat.js 생성자(syncTick)가 건다 — 놀고 있는 창 검사(precision-pass-32-idle)가 그 파일 이름으로 센다.
import { esc, safeUrl, imageSrc } from './dom.js';
import { kbd } from './platform.js';

const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
const DOT_LABEL = { ok: '연결됨', warn: '연결 중', bad: '연결 끊김' };
// 칩 낭독·툴팁은 패널의 실제 상태로 — 점 모양은 셋(ok·warn·bad)이지만 재연결 중·연결 실패는 회복 판단이 달라 글로는 나눈다.
const STATE_TEXT = { disconnected: '연결 끊김', connecting: '연결 중', connected: '연결됨', reconnecting: '재연결 중', failed: '연결 실패' };
const chipStateLabel = (c, state) => STATE_TEXT[c.panel.stateName] || DOT_LABEL[state] || '연결 중';

export const overviewMethods = {
  /** 안 읽은 수가 바뀌면 개요 칩을 1초에 한 번만 다시 그린다(붐비는 채팅에서 메시지마다 그리지 않게). */
  queueOverview() {
    // 숨은 창·다른 화면이면 예약하지 않는다(39차) — 수는 entry.unread 에 쌓이고, 다시 보이면 syncTick 이 한 번 그린다.
    // 예전엔 깨어나서야 표시 여부를 봐, 트레이에 숨긴 동안에도 탭 보기의 가려진 채널 메시지마다 1초 타이머가 걸렸다.
    if (this.overviewTimer || this.root.hidden || document.hidden) return;
    this.overviewTimer = setTimeout(() => {
      this.overviewTimer = 0;
      if (!this.root.hidden && !document.hidden) this.renderOverview();
    }, 1000);
  },

  /** 개요 칩 — 채널·연결 상태·분당 메시지 (MUL-04). 탭 모드에서는 탭 역할도 한다. */
  renderOverview() {
    const now = Date.now();
    const live = this.channels.map((c) => {
      c.rate = c.rate.filter((t) => now - t < 60000);
      const state = c.panel.state.className.includes('ok') ? 'ok' : (c.panel.state.className.includes('bad') ? 'bad' : 'warn');
      return { c, state, unread: c.unread ? (c.unread > 99 ? '99+' : String(c.unread)) : '' };
    });
    // 칩 짜임(채널·순서·고른 채널·이름·사진·색)이 그대로면 바뀐 상태·분당 수·안 읽은 수만 제자리에서 고친다(27차) — 예전엔 5초마다
    // 칩 줄을 통째로 다시 써서, 그 순간 누르고 있던 칩의 클릭이 사라지고(누른 칩과 뗀 칩이 다른 요소) 누름 모션이 끊겼다.
    const sig = this.channels.map((c) => `${c.channelId}\u0001${c.name}\u0001${c.image || ''}\u0001${c.color}\u0001${c.channelId === this.active ? 1 : 0}`).join('\u0002');
    const reorderKeys = kbd('⌥←/→'); // 칩마다 다시 만들지 않는다(5초마다 채널 수만큼 돌았다)
    if (sig === this.overviewSig && this.overview.childElementCount === this.channels.length) {
      live.forEach(({ c, state, unread }, i) => {
        const chip = this.overview.children[i]?.querySelector('.mc-chip');
        if (!chip) return;
        const dot = chip.querySelector('.mc-dot');
        if (dot && !dot.classList.contains(state)) dot.className = `mc-dot ${state}`;
        const stateLabel = chipStateLabel(c, state);
        const stSr = chip.querySelector('.mc-dot-sr');
        if (stSr && stSr.textContent !== ` · ${stateLabel} · `) stSr.textContent = ` · ${stateLabel} · `;
        const tip = `${c.name} (${stateLabel}) — 끌거나 ${reorderKeys} 로 순서 바꾸기 · 가운데 클릭으로 닫기`;
        if (chip.title !== tip) chip.title = tip;
        const rate = chip.querySelector('.mc-rate');
        const r = `${c.rate.length}/분`;
        if (rate && rate.textContent !== r) rate.textContent = r;
        let b = chip.querySelector('.mc-unread');
        if (!unread) { b?.remove(); return; }
        if (!b) { b = document.createElement('b'); b.className = 'mc-unread'; dot?.before(b); }
        if (b.firstChild?.nodeValue !== unread) b.innerHTML = `${unread}<span class="sr-only">개 안 읽음</span>`;
      });
      this.renderChipHits();
      this.revealActiveChip?.();
      return;
    }
    // 칩을 끄는 중에는 다시 그리지 않는다 — 끌던 칩이 사라진다. 놓으면 다시 그린다.
    if (this.chipDrag) return;
    this.overviewSig = sig;
    // 열린 채널 묶음이 바뀌었으면 인사이트(열린 채널 수·함께 볼 팔로잉)를 다시 받게 알린다 — 순서·고른 채널만 바뀐 건 빼고
    const set = this.channels.map((c) => c.channelId).sort().join(',');
    if (set !== this.insightSet) { this.insightSet = set; window.dispatchEvent(new CustomEvent('cview:insights-refresh', { detail: { route: 'multichat' } })); }
    const html = live.map(({ c, state, unread }) => {
      const avatar = safeUrl(c.image);
      const stateLabel = chipStateLabel(c, state);
      // [63차] 아바타 그림은 끌 수 없게(draggable=false) — 칩을 아바타에서 잡아 끌면 순서 바꾸기(6px) 전에 그림의 기본 끌기가 먼저
      //   시작돼(pointercancel) 칩이 움직이지 않고 그림 유령만 따라다녔다.
      // 닫기는 칩 단추와 형제인 따로 된 단추 — 칩 안 span 이라 키보드로 누를 수 없었다(감사 UX-H22)
      const badge = unread ? `<b class="mc-unread">${unread}<span class="sr-only">개 안 읽음</span></b>` : '';
      const cur = c.channelId === this.active;
      return `<span class="mc-chip-group" style="--mc-color:${c.color}"><button class="mc-chip${cur ? ' active' : ''}" data-mc-focus="${esc(c.channelId)}"${cur ? ' aria-current="true"' : ''} title="${esc(`${c.name} (${stateLabel})`)} — 끌거나 ${esc(reorderKeys)} 로 순서 바꾸기 · 가운데 클릭으로 닫기">
        ${avatar ? `<img loading="lazy" decoding="async" class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer" draggable="false">` : '<span class="avatar"></span>'}
        <span class="mc-chip-name">${esc(c.name)}</span>${badge}<i class="mc-dot ${state}" aria-hidden="true"></i><span class="sr-only mc-dot-sr"> · ${esc(stateLabel)} · </span><span class="mc-rate">${c.rate.length}/분</span></button><button class="mc-chip-x" data-mc-remove="${esc(c.channelId)}" title="닫기" aria-label="${esc(c.name)} 채팅 닫기">${ICON_CLOSE}</button></span>`;
    }).join('');
    // 바꿀 때는 키보드 초점을 같은 칩·닫기 단추로 되돌린다(예전엔 칩에 Tab 으로 둔 초점이 5초 안에 문서 처음으로 떨어졌다).
    const a = document.activeElement;
    const keep = a && this.overview.contains(a)
      ? (a.dataset.mcFocus ? ['data-mc-focus', a.dataset.mcFocus] : (a.dataset.mcRemove ? ['data-mc-remove', a.dataset.mcRemove] : null))
      : null;
    this.overview.innerHTML = html;
    this.syncOverviewEdges?.(); // 칩이 늘거나 줄면 넘침 가장자리도 다시(80차) — 상자 크기는 그대로라 관찰이 오지 않는다
    this.renderChipHits();
    if (keep) {
      const back = [...this.overview.querySelectorAll(`[${keep[0]}]`)].find((el) => el.getAttribute(keep[0]) === keep[1]);
      back?.focus({ preventScroll: true });
    }
    this.revealActiveChip?.();
  },

  /**
   * [79차] 탭·그리드 검색 중 칩마다 그 채널의 일치 수 — 예전엔 '일치 5개'가 숨은 탭까지 합친 수인데 칩에는 채널별 수가 없어,
   * 지금 탭이 비어 있으면 어느 탭을 열어야 하는지 알 수 없었다. 통합 보기는 한 목록이라 달지 않는다. 수는 queueSearchNote 가 센다.
   */
  renderChipHits() {
    const searching = Boolean(this.search?.value.trim()) && this.layout !== 'merged';
    for (const c of this.channels) {
      const chip = this.overview.querySelector(`.mc-chip[data-mc-focus="${CSS.escape(c.channelId)}"]`);
      if (!chip) continue;
      let b = chip.querySelector('.mc-hits');
      const n = searching ? (c.searchHits || 0) : -1;
      if (n < 0) { b?.remove(); continue; }
      if (!b) { b = document.createElement('b'); b.className = 'mc-hits'; chip.querySelector('.mc-chip-name')?.after(b); }
      const t = n > 99 ? '99+' : String(n);
      if (b.dataset.n !== t) { b.dataset.n = t; b.innerHTML = `${t}<span class="sr-only">개 일치</span>`; }
      b.classList.toggle('zero', n === 0);
    }
  },

  /**
   * 채널 순서 바꾸기(27차) — 개요 칩을 옆으로 끌거나, 칩에서 ⌥←/→. 탭·그리드 칸과 통합의 보낼 채널 목록이 같은 순서를 따르고,
   * 저장 목록(다음 실행·멀티채팅 창)에도 남는다. 칩 가운데 클릭은 닫기(되돌리기 알림과 함께).
   */
  move(channelId, to) {
    const i = this.channels.findIndex((c) => c.channelId === channelId);
    if (i < 0) return false;
    to = Math.max(0, Math.min(this.channels.length - 1, to));
    if (to === i) return false;
    const [c] = this.channels.splice(i, 1);
    this.channels.splice(to, 0, c);
    // 칸도 같은 순서로 — 문서에서 옮기면 그 안 목록의 스크롤 자리가 지워지므로 되돌린다(Tab 순서도 보이는 순서와 같게)
    const lists = [...c.el.querySelectorAll('.chat-list')].map((l) => [l, l.scrollTop]);
    const after = this.channels[to + 1];
    if (after) this.panesBox.insertBefore(c.el, after.el); else this.panesBox.append(c.el);
    for (const [l, top] of lists) l.scrollTop = top;
    this.overviewSig = null;
    this.render();
    this.persist();
    this.onChannelsChanged?.();
    const live = this.root.querySelector('.mc-live');
    if (live) live.textContent = `${c.name} — ${to + 1}번째로 옮겼습니다 (${this.channels.length}개 중)`;
    return true;
  },

  bindChipReorder() {
    const ov = this.overview;
    ov.addEventListener('keydown', (e) => {
      const chip = e.target.closest?.('[data-mc-focus]');
      if (!chip || !e.altKey || e.metaKey || e.ctrlKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      e.preventDefault();
      const id = chip.dataset.mcFocus;
      const i = this.channels.findIndex((c) => c.channelId === id);
      if (!this.move(id, i + (e.key === 'ArrowLeft' ? -1 : 1))) return;
      // 다시 그린 칩 줄에서 같은 칩으로(renderOverview 가 초점을 되돌린다) — 옮긴 칩이 줄 밖이면 보이게
      this.revealedChip = null;
      this.revealActiveChip();
    });
    // 가운데 클릭 — 칩 닫기. 누를 때 막아야 자동 스크롤(가운데 단추 끌기)이 시작되지 않는다.
    ov.addEventListener('mousedown', (e) => { if (e.button === 1 && e.target.closest('.mc-chip-group')) e.preventDefault(); });
    ov.addEventListener('auxclick', (e) => {
      const g = e.button === 1 && e.target.closest('.mc-chip-group');
      const id = g && g.querySelector('[data-mc-focus]')?.dataset.mcFocus;
      if (!id) return;
      e.preventDefault();
      this.remove(id, { undo: true });
    });
    ov.addEventListener('pointerdown', (e) => {
      const chip = e.button === 0 && !e.ctrlKey && e.target.closest('[data-mc-focus]');
      if (!chip || this.channels.length < 2) return;
      const group = chip.parentElement;
      const id = chip.dataset.mcFocus;
      const x0 = e.clientX;
      let drag = null;
      const groups = () => [...ov.querySelectorAll('.mc-chip-group')];
      const clear = () => { for (const g of groups()) g.classList.remove('mc-drop-before', 'mc-drop-after'); };
      const move = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        // 개요 밖에서 놓았으면 pointerup 이 오지 않는다 — 단추를 뗀 채 움직이면 여기서 끝낸다(40차, 예전엔 리스너가 남아 단추 없이도 끌기가 시작됐다)
        if (!(ev.buttons & 1)) { up(); return; }
        const dx = ev.clientX - x0;
        if (!drag) {
          if (Math.abs(dx) < 6) return;
          // 끌기 시작 — 다른 칩의 가운데를 한 번 재 둔다(끄는 동안 칩 줄을 다시 그리지 않는다)
          const others = groups().filter((g) => g !== group).map((g) => { const r = g.getBoundingClientRect(); return { g, mid: r.left + r.width / 2 }; });
          drag = this.chipDrag = { others, to: -1 };
          chip.setPointerCapture?.(ev.pointerId);
          group.classList.add('mc-dragging');
          ov.classList.add('mc-reordering');
        }
        group.style.translate = `${dx}px 0`;
        const to = drag.others.filter((o) => o.mid < ev.clientX).length;
        if (to === drag.to) return;
        drag.to = to;
        clear();
        const from = this.channels.findIndex((c) => c.channelId === id);
        if (to === from) return;
        if (to < drag.others.length) drag.others[to].g.classList.add('mc-drop-before');
        else drag.others[drag.others.length - 1]?.g.classList.add('mc-drop-after');
      };
      const up = () => {
        ov.removeEventListener('pointermove', move);
        ov.removeEventListener('pointerup', up);
        ov.removeEventListener('pointercancel', up);
        if (!drag) return;
        clear();
        group.classList.remove('mc-dragging');
        group.style.translate = '';
        ov.classList.remove('mc-reordering');
        this.chipDrag = null;
        // 끌고 놓은 뒤 따라오는 클릭은 칩 고르기로 치지 않는다
        this.suppressChipClick = performance.now() + 400;
        if (drag.to >= 0 && this.move(id, drag.to)) return;
        this.renderOverview();
      };
      ov.addEventListener('pointermove', move);
      ov.addEventListener('pointerup', up);
      ov.addEventListener('pointercancel', up);
    });
    ov.addEventListener('click', (e) => {
      if (performance.now() < (this.suppressChipClick || 0) && e.target.closest('[data-mc-focus]')) { e.stopPropagation(); e.preventDefault(); }
    }, true);
  },

  /**
   * 고른 채널 칩을 개요 줄 안에 보이게 — 줄은 가로로 넘치면 스크롤(막대 숨김)이라 ⌃⇥ 로 끝 채널을 고르면 고른 칩이 줄 밖에
   * 남아 어느 채널인지 보이지 않았다(26차). 고른 채널이 바뀔 때만 한 번(사용자가 줄을 옆으로 밀어 둔 것을 매번 되돌리지 않게).
   */
  revealActiveChip() {
    if (this.root.hidden || this.revealedChip === this.active) return;
    const chip = [...this.overview.querySelectorAll('[data-mc-focus]')].find((b) => b.dataset.mcFocus === this.active);
    if (!chip) return;
    this.revealedChip = this.active;
    const box = this.overview;
    const g = chip.parentElement || chip;
    const left = g.offsetLeft - box.offsetLeft;
    if (left < box.scrollLeft) box.scrollLeft = left - 8;
    else if (left + g.offsetWidth > box.scrollLeft + box.clientWidth) box.scrollLeft = left + g.offsetWidth - box.clientWidth + 8;
  },
};

export { ICON_CLOSE };
