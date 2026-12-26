// 홈 "방송 중인 팔로잉" — 접기·펼치기, 로빙 초점, 홈 다시 그리기(초점 기억·붙이기·되돌리기), 미룬 자리 바꿈(LiveFollowingStrip 메서드 묶음).
//   2026-12-09 live-following.js 에서 옮겼다(내용 그대로). `this` 는 LiveFollowingStrip — live-following.js 가 mixMethods 로 붙인다.
import { collapseLimit, stageLayout, tileCells, verticalMove } from './live-following-model.js';
import { chevronUp, avatarHtml, scrollParentOf, setText, setAttr } from './live-following-parts.js';

export const layoutMethods = {
  // ── 접기·펼치기 ─────────────────────────────────

  /** 무대(앞의 썸네일 칸)를 지금 차례·칸 수에 맞춘다 — 칸마다 모양 표시를 바꾸고 썸네일을 받거나 놓는다. */
  applyStage() {
    const lay = stageLayout(this.order.length, this.cols);
    this.lay = lay;
    if (this.grid.dataset.shape !== lay.shape) this.grid.dataset.shape = lay.shape;
    const cols = String(lay.cols);
    if (this.grid.style.getPropertyValue('--lf-cols') !== cols) this.grid.style.setProperty('--lf-cols', cols);
    this.order.forEach((k, i) => {
      const li = this.items.get(k);
      const visual = i < lay.stage;
      const feature = i === 0 && lay.shape !== 'pair';
      if (li.classList.contains('is-visual') !== visual) li.classList.toggle('is-visual', visual);
      if (li.classList.contains('is-feature') !== feature) li.classList.toggle('is-feature', feature);
      if (visual || li.firstElementChild.firstElementChild.firstElementChild) this.patchMedia(li, this.byId.get(k));
    });
  },

  applyLimit() {
    this.applyStage();
    const total = this.order.length;
    const lim = collapseLimit(total, this.cols);
    const shown = this.expanded ? total : lim.shown;
    // 초점 있던 칸이 숨겨지면 초점이 body 로 사라졌다 — 아래에서 옮긴다. 타일은 창·사이드바 폭이 줄거나 접힐 때,
    // '+N 더 보기'·'접기'는 넘침이 없어질 때(창이 넓어짐·방송 종료) 숨는다. 숨기기 전의 화면 순서 자리를 재 둔다.
    const a = document.activeElement;
    const focusLi = a && a !== document.body && this.grid.contains(a) ? a.closest('.lf-item') : null;
    const focusIdx = focusLi ? this.navs().indexOf(focusLi.firstElementChild) : -1;
    this.order.forEach((k, i) => {
      const li = this.items.get(k);
      const hide = i >= shown;
      // 뼈대만 있던 칸이 보이게 됐다 — 보이기 전에 채운다
      if (!hide && this.stale && this.stale.has(k) && this.byId.has(k)) { this.patch(li, this.byId.get(k)); this.stale.delete(k); }
      if (li.hidden !== hide) li.hidden = hide;
    });
    const overflow = total > lim.slots;
    const more = this.moreBtn;
    this.moreItem.hidden = !overflow;
    if (overflow) {
      const { count, label, stack } = this.moreParts;
      if (this.expanded) {
        setText(count, '접기');
        setText(label, `${total}개 모두 보는 중`);
        setAttr(more, 'aria-label', '방송 중인 팔로잉 접기');
        setAttr(more, 'aria-expanded', 'true');
        if (stack.dataset.keys !== 'up') { stack.dataset.keys = 'up'; stack.innerHTML = `<span class="lf-collapse-ico">${chevronUp}</span>`; }
      } else {
        setText(count, `+${lim.hidden}`);
        setText(label, '더 보기');
        setAttr(more, 'aria-label', `방송 중인 팔로잉 ${lim.hidden}개 더 보기`);
        setAttr(more, 'aria-expanded', 'false');
        const next = this.order.slice(lim.shown, lim.shown + 3);
        const keys = next.join('\n');
        if (stack.dataset.keys !== keys) {
          stack.dataset.keys = keys;
          stack.innerHTML = next.map((k) => avatarHtml(this.byId.get(k).channelImageUrl)).join('');
        }
      }
    }
    if (this.peekKey && this.items.get(this.peekKey)?.hidden) this.hidePeek();
    if (focusLi && focusLi.hidden) {
      // 접힌 뒤쪽으로 숨은 타일 → 그 칸들을 대신하는 '+N 더 보기'. 사라진 더 보기·접기(또는 더 보기도 없을 때) → 같은 자리의 칸
      // (더 보기 자리엔 처음 드러난 칸이 온다).
      let target = focusLi !== this.moreItem && !this.moreItem.hidden ? this.moreBtn : null;
      if (!target) {
        const navs = this.navs();
        target = navs[Math.min(Math.max(focusIdx, 0), navs.length - 1)] || null;
      }
      if (target) { this.focusNav(target, { scroll: false }); return; }
    }
    this.syncRoving();
  },

  setExpanded(on, { focusFirst = false } = {}) {
    const before = collapseLimit(this.order.length, this.cols).shown;
    // 접기 — 펼친 목록 끝의 '접기' 단추가 접히며 위로 올라가 화면 밖으로 사라지고 보던 자리도 바뀌었다.
    // 누르기 전 단추의 화면 위치를 재 두었다가, 접은 뒤 스크롤을 그만큼 되돌려 단추를 제자리에 둔다(누른 뒤라 강제 레이아웃은 괜찮다).
    const anchor = !on && !this.moreItem.hidden && this.moreBtn.isConnected ? this.moreBtn.getBoundingClientRect().top : null;
    this.expanded = on;
    this.hidePeek();
    this.applyLimit(); // 숨겨진 칸에 있던 초점은 여기서 '접기'(→ '+N 더 보기')로 옮긴다
    if (on && focusFirst) {
      const li = this.items.get(this.order[before]);
      if (li) this.focusNav(li.firstElementChild);
    }
    if (anchor !== null && !this.moreItem.hidden) {
      const delta = this.moreBtn.getBoundingClientRect().top - anchor;
      const sc = scrollParentOf(this.el);
      if (sc && Math.abs(delta) > 0.5) sc.scrollBy({ top: delta, behavior: 'instant' });
      const r = this.moreBtn.getBoundingClientRect();
      if (r.top < 0 || r.bottom > window.innerHeight) this.moreBtn.scrollIntoView({ block: 'nearest' }); // 위로 더 갈 수 없을 때
    }
  },

  // ── 로빙 초점 ───────────────────────────────────

  /** 화살표로 오가는 칸(보이는 타일의 주 단추 + 더 보기) — 화면 순서. */
  navs() {
    const out = [];
    for (const li of this.grid.children) {
      if (li.hidden) continue;
      out.push(li.firstElementChild);
    }
    return out;
  },

  /** 위(-1)·아래(+1) 줄의 칸 — 큰 칸·썸네일 칸·작은 칸의 자리를 따라 옮긴다. 없으면 -1. */
  vertical(count, i, dir) {
    return verticalMove(tileCells(count, this.lay || stageLayout(count, this.cols)), i, dir);
  },

  keyOf(nav) {
    return nav === this.moreBtn ? '__more' : nav.closest('.lf-item').dataset.key;
  },

  /** Tab 이 들어올 칸을 하나만 남긴다 — 그 칸의 + 도 Tab 으로 닿는다. */
  syncRoving() {
    const navs = this.navs();
    if (!navs.length) return;
    let active = navs.find((n) => this.keyOf(n) === this.activeKey);
    if (!active) { active = navs[0]; this.activeKey = this.keyOf(active); }
    for (const li of this.grid.children) {
      const on = li.firstElementChild === active;
      const t = on ? 0 : -1;
      if (li.firstElementChild.tabIndex !== t) li.firstElementChild.tabIndex = t;
      // 칸은 [열기, +] 두 단추(itemShell), 더 보기 칸은 단추 하나 — 칸마다 찾지 않고 끝 단추를 쓴다
      const add = li === this.moreItem ? null : li.lastElementChild;
      if (add && add.tabIndex !== t) add.tabIndex = t;
    }
  },

  focusNav(nav, { scroll = true } = {}) {
    this.activeKey = this.keyOf(nav);
    this.syncRoving();
    this.focusQuiet(nav);
    if (scroll) nav.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  },

  /** 스크립트로 옮기는 초점 — focusin 이 그 초점의 :focus-visible 로 입력 방식을 바꾸지 않게(입력은 사용자가 정한다). */
  focusQuiet(el) {
    this.selfFocus = true;
    try { el.focus({ preventScroll: true }); } finally { this.selfFocus = false; }
  },

  // ── 홈 다시 그리기 ──────────────────────────────

  /** 홈 본문을 갈아 끼우기 직전 — 초점 자리를 기억하고 미리보기를 닫는다. */
  beforeSwap() {
    this.hidePeek();
    const a = document.activeElement;
    this.restore = null;
    if (!a || !this.el.contains(a)) return;
    const li = a.closest('.lf-item');
    this.restore = {
      key: li ? li.dataset.key || '__more' : null,
      idx: li ? this.navs().indexOf(li.firstElementChild) : -1, // 화면 순서 자리 — 그 칸이 사라졌을 때 같은 자리로
      sel: a.matches('.lf-add') ? '.lf-add' : a.dataset.lfSort ? `[data-lf-sort="${a.dataset.lfSort}"]` : a.matches('.lf-all') ? '.lf-all' : null,
    };
  },

  /** 새 홈 본문의 자리(slot — 아직 문서 밖 템플릿 안)를 이 구역으로 바꾼다. 칸 수는 문서에 붙은 뒤 ResizeObserver 가 고친다(페인트 전). */
  mount(slot) {
    this.unwatch();
    slot.replaceWith(this.el);
  },

  /** 문서에 붙은 뒤 — beforeSwap 이 기억한 초점 자리로 되돌린다. 그 사이 사용자가 다른 곳으로 초점을 옮겼으면 그대로 둔다. */
  restoreFocus() {
    const r = this.restore;
    this.restore = null;
    if (!r) return;
    const a = document.activeElement;
    if (a && a !== document.body && a !== document.documentElement) return;
    let target = null;
    if (r.key) {
      const li = r.key === '__more' ? this.moreItem : this.items.get(r.key);
      if (li && !li.hidden) target = li.querySelector(r.sel || '.lf-open, .lf-more');
      // 다시 받은 목록에서 '+N 더 보기' 뒤로 밀렸다 → 더 보기. 사라졌다(방송 종료·더 보기 없음) → 같은 자리의 칸.
      else if (li && li !== this.moreItem && !this.moreItem.hidden) target = this.moreBtn;
      else {
        const navs = this.navs();
        target = navs[Math.min(Math.max(r.idx, 0), navs.length - 1)] || null;
      }
    } else if (r.sel) {
      target = this.el.querySelector(r.sel);
      if (target && target.closest('[hidden]')) target = this.navs()[0] || null; // 정렬 단추가 숨었다(셋 이하)
    }
    if (target) this.focusQuiet(target);
  },

  /** 손을 뗐다 — 미뤄 둔 자리 바꿈을 한다. */
  settle() {
    if (!this.reorderPending || this.busy()) return;
    this.render({ force: true });
  },
};
