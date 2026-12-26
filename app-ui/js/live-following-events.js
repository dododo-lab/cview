// 홈 "방송 중인 팔로잉" — 누르기·키(정렬·더 보기·칸 옮기기·키보드 우클릭)·초점·포인터(합성 경계 이벤트 거르기) 처리(LiveFollowingStrip 메서드 묶음).
//   2026-12-09 live-following.js 에서 옮겼다(내용 그대로). `this` 는 LiveFollowingStrip — live-following.js 가 mixMethods 로 붙인다.
import { saveLiveSort } from './live-following-model.js';
import { NAV_KEYS } from './live-following-parts.js';

/** 미리보기 카드가 뜨기까지 — 마우스(목록을 훑고 지나갈 땐 뜨지 않게) · 키보드 초점. */
const PEEK_HOVER_MS = 420;
const PEEK_FOCUS_MS = 260;
/** 카드가 열린 채 옆 타일로 옮길 때 — 카드로 비스듬히 내려가는 길에 다른 타일을 스쳐도 바로 바뀌지 않게. */
const PEEK_SWITCH_MS = 90;
const PEEK_HIDE_MS = 180;

export const eventMethods = {
  // ── 이벤트 ─────────────────────────────────────

  onClick(e) {
    const sortBtn = e.target.closest('[data-lf-sort]');
    if (sortBtn) {
      const v = sortBtn.dataset.lfSort;
      if (v === this.sort) return;
      this.sort = v;
      this.el.dataset.sort = v;
      saveLiveSort(v);
      for (const b of this.sortBox.querySelectorAll('.seg')) b.classList.toggle('active', b === sortBtn);
      this.hidePeek();
      this.render({ force: true });
      return;
    }
    if (e.target.closest('.lf-more')) {
      // 키보드(Enter·Space)로 펼치면 처음 드러난 칸으로 초점을 옮긴다 — 마우스는 그 자리에 둔다.
      this.setExpanded(!this.expanded, { focusFirst: e.detail === 0 });
      return;
    }
    // 타일·카드 열기·+ 는 홈 본문 위임이 맡는다 — 여기서는 미리보기만 닫는다. 위임(본문 click)이 누른 요소를 찾을 수 있게
    // 이 클릭이 다 퍼진 뒤에 비운다(바로 비우면 카드 안 단추가 문서에서 떨어져 위임이 무시했다).
    if (e.target.closest('.lf-item, .lf-peek')) setTimeout(() => this.hidePeek(), 0);
  },

  onKey(e) {
    // Esc 는 카드가 열린 동안 문서에서 먼저 받는다(onEscDoc) — 여기서는 다루지 않는다.
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (NAV_KEYS.has(e.key)) this.setInput('keyboard');
    const li = e.target.closest && e.target.closest('.lf-item');
    if (li && li !== this.moreItem && (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) {
      // 키보드 우클릭 — 카드 메뉴(app.js)를 칸 왼쪽 아래에 연다(엔진마다 좌표가 0,0 이거나 없다).
      e.preventDefault();
      const r = li.getBoundingClientRect();
      li.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.left + 16), clientY: Math.round(r.bottom - 6) }));
      return;
    }
    const nav = e.target.closest && e.target.closest('.lf-open, .lf-more');
    if (!nav || !this.grid.contains(nav)) return;
    const navs = this.navs();
    const i = navs.indexOf(nav);
    if (i < 0) return;
    let j;
    switch (e.key) {
      case 'ArrowRight': j = i + 1; break;
      case 'ArrowLeft': j = i - 1; break;
      // 큰 칸이 두 줄·두 칸을 차지해 칸 수만큼 건너뛰는 셈으로는 엉뚱한 칸에 간다 — 놓인 자리로 찾는다. 짧은 줄이면 그 줄 끝으로
      case 'ArrowDown': j = this.vertical(navs.length, i, 1); break;
      case 'ArrowUp': j = this.vertical(navs.length, i, -1); break;
      case 'Home': j = 0; break;
      case 'End': j = navs.length - 1; break;
      default: return;
    }
    e.preventDefault();
    if (j < 0 || j >= navs.length || j === i) return;
    this.focusNav(navs[j]);
  },

  onFocusIn(e) {
    const t = e.target;
    // 카드 단추를 마우스로 누르면 그 단추가 초점을 받는다 — 여기서 카드를 닫으면 단추가 문서에서 빠져 click 이 사라졌다.
    if (this.peek.contains(t)) return;
    const li = t.closest('.lf-item');
    if (li && this.grid.contains(li)) {
      const nav = li.firstElementChild;
      if (this.activeKey !== this.keyOf(nav)) { this.activeKey = this.keyOf(nav); this.syncRoving(); }
    }
    // 키보드로 들어온 초점 — 밖에서 Tab 으로 들어오면 그 keydown 은 구역 밖이라 onKey 가 못 본다. 탐색 키 바로 다음이고 :focus-visible 이면
    // 키보드다. 이 구역이 스크립트로 옮긴 초점(focusQuiet), 다른 곳이 Esc 로 닫히며 돌려준 초점(navKey 아님)은 입력 방식을 바꾸지 않는다.
    let kbd = this.input === 'keyboard';
    if (!kbd && !this.selfFocus && this.navKey) {
      try { kbd = t.matches(':focus-visible'); } catch { kbd = true; } // :focus-visible 이 없는 엔진은 예전처럼
      if (kbd) this.setInput('keyboard');
    }
    if (!t.matches('.lf-open')) {
      if (t.matches('.lf-more') || !li) this.hidePeek();
      return;
    }
    if (!kbd) return; // 마우스로 누른 초점은 호버가 맡는다
    this.schedulePeek(li.dataset.key, PEEK_FOCUS_MS, 'focus');
  },

  onFocusOut(e) {
    const to = e.relatedTarget;
    if (to && this.el.contains(to)) return;
    if (!this.el.matches(':hover')) this.hidePeek();
    else {
      // 마우스가 구역 위라도 그 칸·카드 위가 아니면(머리줄·정렬·빈틈·다른 칸) 떠난 초점이 연 카드는 함께 닫는다 — 남기면 포인터를
      // 치워도 닫히지 않았다. 포인터 아래 칸의 마우스 예약은 남긴다.
      if (this.peekKey && this.peekKey !== this.hoverKey && !this.peek.matches(':hover')) this.hidePeek({ keepPending: this.pendingFrom === 'hover' });
      // 떠난 초점의 열기 예약도 끝낸다 — 남으면 초점도 포인터도 없는 칸의 카드가 떴다.
      if (this.pendingFrom === 'focus') { clearTimeout(this.timers.show); this.pendingFrom = null; }
    }
    // 키보드가 목록을 떠났다 — 미뤄 둔 자리 바꿈(마우스가 없다면)
    queueMicrotask(() => this.settle());
  },

  /**
   * 손이 움직이지 않았는데 온 경계 이벤트 — 스크롤(화살표 초점 이동의 scrollIntoView·휠)로 포인터 아래 칸이 바뀌면 엔진이 같은 자리에서
   * pointerover/out 을 보낸다(Chromium 은 바로, WebKit 은 약 100ms 뒤). 그대로 받으면 키보드 초점 칸의 열기 예약을 지워, 포인터
   * 아래 칸의 카드가 뜨거나 아무것도 뜨지 않았다. 실제 움직임은 경계 이벤트가 pointermove 보다 먼저 오므로 자리가 다르다.
   */
  isSynthetic(e) {
    // 아직 pointermove 를 하나도 못 봤으면 합성이다 — 앱이 뜨기 전부터 커서가 창 위에 있으면 Chromium 은 pointermove 없이 경계 이벤트만
    // 보낸다. 처음 실제로 움직이면 그 pointermove 가 칸에 들어온 것으로 처리한다(onPointerMove).
    if (Number.isNaN(this.ptrX)) return true;
    return e.clientX === this.ptrX && e.clientY === this.ptrY;
  },

  /** 포인터가 이 구역의 타일(더 보기 칸 빼고)이나 카드 위인가. */
  isStripTarget(t) {
    if (!(t instanceof Element)) return false;
    if (this.peek.contains(t)) return true;
    const li = t.closest('.lf-item');
    return Boolean(li && li !== this.moreItem && this.grid.contains(li));
  },

  onPointerOver(e) {
    if (e.pointerType === 'touch' || this.isSynthetic(e)) return;
    if (this.peek.contains(e.target)) { clearTimeout(this.timers.hide); clearTimeout(this.timers.show); return; }
    const li = e.target.closest('.lf-item');
    if (!li || li === this.moreItem || !this.grid.contains(li)) return;
    this.hoverTile(li);
  },

  /** 합성 이벤트를 걸렀으니, 스크롤로 아래에 온 칸에서 실제로 움직이기 시작하면 그 칸에 들어온 것으로 본다. */
  onPointerMove(e) {
    if (e.pointerType === 'touch' || !this.ptrMoved) return;
    const li = e.target.closest && e.target.closest('.lf-item');
    const key = li && li !== this.moreItem && this.grid.contains(li) ? li.dataset.key : null;
    if (key && key !== this.hoverKey) this.hoverTile(li); // 칸·카드 밖으로의 실제 움직임은 문서 pointermove(leaveTile)가 맡는다
  },

  hoverTile(li) {
    clearTimeout(this.timers.hide);
    const key = li.dataset.key;
    this.hoverKey = key;
    if (key === this.peekKey) { clearTimeout(this.timers.show); return; }
    this.schedulePeek(key, this.peekKey ? PEEK_SWITCH_MS : PEEK_HOVER_MS, 'hover');
  },

  onPointerOut(e) {
    if (e.pointerType === 'touch') return;
    const to = e.relatedTarget;
    // relatedTarget 이 없으면 포인터가 문서를 떠났다(펜을 들었다·가만있는 커서 위로 다른 창이 왔다) — 같은 자리라도 진짜 떠남이다
    // (leaveTile 이 머묾 예약을 지우고 카드를 닫는다). 스크롤·배치가 만든 합성 이벤트는 늘 문서 안의 relatedTarget 이 있다.
    // 마지막 자리는 그대로 둔다 — 지우면 커서가 움직이지 않고 돌아올 때의 같은 자리 pointermove 가 실제 움직임으로 보여 키보드 카드를 빼앗았다.
    if (to !== null && this.isSynthetic(e)) return;
    const from = e.target.closest('.lf-item, .lf-peek');
    if (!from || (to instanceof Node && from.contains(to))) return;
    if (to instanceof Node && this.peek.contains(to)) return;
    const toLi = to instanceof Element ? to.closest('.lf-item') : null;
    if (toLi && toLi !== this.moreItem && this.grid.contains(toLi)) return; // 옆 칸으로 — pointerover 가 맡는다
    this.leaveTile();
  },

  /** 마우스가 칸·카드를 떠났다 — 마우스 열기 예약을 지우고 잠시 뒤 카드를 닫는다. 키보드 초점의 카드·예약은 남긴다. */
  leaveTile() {
    this.hoverKey = null;
    if (this.pendingFrom !== 'focus') clearTimeout(this.timers.show);
    const focusKey = document.activeElement && document.activeElement.closest && document.activeElement.closest('.lf-item')?.dataset.key;
    if (this.peekKey && focusKey === this.peekKey) return;
    clearTimeout(this.timers.hide);
    // 닫을 때도 그 사이 잡힌 키보드 초점의 열기 예약은 남긴다(포인터가 격자를 떠나는 길에 화살표를 누른 경우)
    this.timers.hide = setTimeout(() => this.hidePeek({ keepPending: this.pendingFrom === 'focus' }), PEEK_HIDE_MS);
  },
};
