// 멀티라이브 — 배치·포커스 분할·사용자 배치 분할선·한 채널 크게·무대 크기 보고(MultiLivePage 메서드 묶음).
//   [8.3] multilive.js 에서 옮겼다(동작·DOM·시간 그대로). mixMethods(MultiLivePage, layoutMethods) 로 클래스에 붙는다.
import { api } from './api.js';
import { toast, pixelScale } from './dom.js';
import { escToCancelDrag } from './splitter.js';
import { slotSummary, recommendAction } from './ml-add-state.js';
import { focusGrid, focusInfoSplit, focusInfoDensity, ratioFromPointer, clampFocusRatio, dividerOffset, trackFraction, gridRatioFromPointer, isCinema, cinemaFit, cinemaTile } from './focus-layout.js';
import { layoutSettled, stopMotion } from './ml-motion.js';
import { visibleSessions } from './ml-view-picker.js';
import { setHidden, setProp, setAttr, setStyle, setStyleVar, CUSTOM_MAX_PANES, PANE_BAR_H, paneOrder, stackTwoPanes, bindSeparatorKeys } from './ml-shared.js';
import { friendlyError } from './cards.js';
import { GRID_GAP, deckMode, isFocusSub, lowPane, slimVideoWidth, focusCardRows, focusPicksRoom, gridFit, threeOnTop, gridShape, paneGeometry, videoStep, videoGridRows, videoThreeOnTop, videoChatDock, quietGridMeta, VIDEO_BAR_H } from './ml-cards.js';

export const layoutMethods = {
  /** 패인 배치의 지문 — 이게 바뀔 때만 움직임을 준다(시청자 수 같은 잦은 상태 갱신은 그대로). */
  motionSignature(state, bigSlot = this.single) {
    const sessions = visibleSessions(state);
    const order = paneOrder(sessions, state.focusMainId || state.selectedId, state.layout);
    const slotOf = new Map(sessions.map((x) => [x.id, x.slot]));
    const single = state.watchId ? 'w' : bigSlot;
    return [state.layout, state.focusDirection, state.watchId || '', bigSlot ?? '', this.stackApplies(state, single) ? 's' : this.top3Applies(state, single) ? 't' : '', order.map((id) => slotOf.get(id)).join(',')].join('|');
  },

  /**
   * 이 상태에서 크게 볼 패인(한 채널 크게) — 그 패인이 사라졌으면 풀고, 선택이 다른 패인으로 옮겨 갔으면(숫자 키·통합 채팅 줄
   * 누르기·←/→) 따라간다. 예전엔 소리·채팅·고화질만 감춰진 패인으로 넘어가고 화면은 앞 채널에 남았다(Rust 확대도 앞 채널 그대로).
   */
  followSingle(state) {
    let single = this.single;
    if (single == null) return null;
    const view = visibleSessions(state);
    if (!view.some((x) => x.slot === single)) return null;
    const selNow = state.selectedId || null;
    if (!state.watchId && selNow && this.singleSel && selNow !== this.singleSel) {
      const sel = view.find((x) => x.id === selNow);
      if (sel && sel.slot != null) single = sel.slot;
    }
    return single;
  },

  /** 2분할(그리드)을 위아래로 쌓는가 — 무대 비율로 고른 값(syncStack)을 그리드 2개일 때만 쓴다. */
  stackApplies(state, single) {
    return Boolean(this.stackTwo) && state.layout === 'grid' && visibleSessions(state).length === 2 && single == null;
  },

  /** 3분할에서 큰 패인을 위에 두는가(ml-cards.js threeOnTop) — 균등 배치에서만. */
  top3Applies(state, single) {
    return Boolean(this.topThree) && state.layout === 'grid' && visibleSessions(state).length === 3 && single == null;
  },

  /** 영상 우선 배치를 켰는가(루트의 data-ml-design="video", 기본 꺼짐). 계산·모양·이동이 이 속성 하나로 함께 바뀐다. */
  videoDesign() {
    return this.root.dataset.mlDesign === 'video';
  },

  /** 이 상태의 무대가 영상 우선 배치를 쓰는가 — 보이는 2~4개만. 한 채널 크게·단독 보기는 예전 규칙 그대로. */
  videoApplies(state, single) {
    const n = visibleSessions(state).length;
    return this.videoDesign() && single == null && n >= 2 && n <= 4;
  },

  /** 영상 우선 배치를 켜고 끈다 — iframe 은 그대로 두고 자리만 다시 셈한다. 저장하지 않는다. */
  setVideoDesign(on) {
    if (on === this.videoDesign()) return;
    if (on) this.root.dataset.mlDesign = 'video'; else delete this.root.dataset.mlDesign;
    if (!this.state) return;
    const { w, h } = this.stageSize();
    if (w > 0 && h > 0) Object.assign(this, this.gridDirections(w, h));
    this.render(this.state);
    this.reportStageSize(); // 무대 크기는 그대로여도 고른 2·3분할 모양이 달라진다
  },

  /** 채팅 도킹 규칙(splitter.js auto) — 영상 우선 배치의 멀티라이브 보기만. 단독 보기와 꺼진 때는 예전 규칙이다. */
  videoChatRule(box) {
    const rule = this.videoDesign() && this.watchSlot == null ? videoChatDock(box) : null;
    return this.quiet && this.state ? this.quietChatRule(rule) : rule;
  },

  /** 2분할을 쌓을지·3분할의 큰 칸을 위에 둘지. */
  gridDirections(w, h) {
    const video = this.videoDesign();
    return { stackTwo: stackTwoPanes(w, h, 6, video ? 0 : PANE_BAR_H), topThree: video ? videoThreeOnTop(w, h) : threeOnTop(w, h) };
  },

  /** 영상 자리(--mv-*)와 조작 형식·단계를 패인에 적는다. g 가 없으면 걷는다. 조작이 접혀도 영상 자리는 그대로다. */
  writeVideoBox(el, g) {
    // 영상 위 채팅에 가린 폭(syncChatOverlap 이 패인 오른쪽 끝부터 잰 값)에서 영상 옆 여백을 뺀다. 단추 하나(44px) 자리는 남긴다.
    const overlap = g ? this.panes?.get(Number(el.dataset.slot))?.chatOverlap || 0 : 0;
    const cover = g ? Math.max(0, Math.min(overlap - g.x, g.width - 44)) : 0;
    const step = g ? String(videoStep(g, cover)) : '';
    if ((el.dataset.mlU || '') !== step) {
      const least = el.dataset.mlU === '0' || step === '0';
      if (g) el.dataset.mlU = step; else delete el.dataset.mlU;
      if (least) this.studio?.syncPanes(); // 단추 하나만 남은 패인이 생기거나 없어졌다 — 머리줄의 패인별 조작
    }
    if ((el.dataset.mlChrome || '') !== (g ? g.chrome : '')) { if (g) el.dataset.mlChrome = g.chrome; else delete el.dataset.mlChrome; }
    // 엔진의 배치 단위(1/64px)로 맞춘다 — 같은 자리를 다른 글자로 다시 쓰지 않게
    const px = (v) => (g ? `${Math.round(v * 64) / 64}px` : '');
    setStyleVar(el, '--mv-x', px(g?.x));
    setStyleVar(el, '--mv-y', px(g?.y));
    setStyleVar(el, '--mv-w', px(g?.width));
    setStyleVar(el, '--mv-h', px(g?.height));
    setStyleVar(el, '--mv-cover', px(cover));
    // 조작 줄의 위 끝 — 줄을 남겨 둔 칸은 영상 바로 아래, 아니면 영상 맨 위(아래쪽은 자막 자리)
    setStyleVar(el, '--mv-row', px(g && g.y + (g.bar ? g.height : 0)));
    const controls = g && this.panes?.get(Number(el.dataset.slot))?.controls;
    if (controls?.menuOpen) controls.placeMenu(); // 맨 위 층에 띄운 메뉴는 패인을 저절로 따라오지 않는다
  },

  /** 패인 하나의 채널 칸 모양을 크기에 맞춘다 — 바뀔 때만 쓴다. */
  syncDeck(el) {
    const box = this.deckSizes.get(el);
    if (!box || !box.width) return;
    if (this.stage.classList.contains('ml-video')) {
      const g = paneGeometry(box.width, box.height);
      delete el.dataset.low;
      this.panes?.get(Number(el.dataset.slot))?.controls?.setLow(false);
      this.writeVideoBox(el, g);
      // 줄의 이름·단추 모양은 예전 한 줄 막대(slim)를 그대로 쓴다
      const deck = g ? 'slim' : '';
      if ((el.dataset.deck || '') !== deck) { if (deck) el.dataset.deck = deck; else delete el.dataset.deck; }
      setStyleVar(el, '--ml-video-w', deck ? `${Math.round(g.width * 64) / 64}px` : '');
      return;
    }
    if (el.dataset.mlChrome) this.writeVideoBox(el, null);
    const mode = deckMode(box.width, box.height, this.root.dataset.studio === 'cinema', isFocusSub(el));
    if ((el.dataset.deck || '') !== mode) { if (mode) el.dataset.deck = mode; else delete el.dataset.deck; }
    const low = lowPane(mode, box.height);
    if ((el.dataset.low || '') !== low) { if (low) el.dataset.low = low; else delete el.dataset.low; }
    const wide = mode === 'slim' ? slimVideoWidth(box.width, box.height) : 0;
    setStyleVar(el, '--ml-video-w', wide ? `${wide}px` : '');
    const controls = this.panes?.get(Number(el.dataset.slot))?.controls;
    controls?.setLow(Boolean(low));
    if (controls?.menuOpen) controls.fitMenu(); // 띄운 메뉴는 칸을 저절로 따라오지 않는다
  },

  /** 추천은 빈 무대·한 채널에서만. 포커스·사용자 배치로 넘어갈 때도 숨겨 암묵적 행이 생기지 않게 한다. */
  syncGridFit() {
    const st = this.state;
    if (!st) return;
    const n = visibleSessions(st).length;
    const special = this.stage.classList.contains('ml-focus') || this.stage.classList.contains('ml-custom');
    const plain = !special && this.watchSlot == null && this.single == null;
    let rows = '';
    let picks = plain && !n && this.picks.ready;
    let meta = null; // '영상 중심' 균등 4개의 제목 줄
    if (plain && n) {
      const { w, h } = this.stageSize();
      const options = { stack: this.stackApplies(st, null), top3: this.top3Applies(st, null) };
      if (this.videoApplies(st, null)) {
        if (this.quiet && n === 4) meta = quietGridMeta(w, h);
        rows = meta ? meta.rows : videoGridRows(n, w, h, options);
      } else {
        const fit = gridFit(n, w, h, { ...options, canPick: this.picks.ready && st.canAdd });
        rows = fit.rows;
        picks = fit.picks;
      }
    }
    this.stage.classList.toggle('has-picks', picks);
    setHidden(this.picksEl, !picks);
    this.syncGridMeta(meta);
    if (!special) {
      setStyle(this.stage, 'gridTemplateColumns', '');
      setStyle(this.stage, 'gridTemplateRows', rows);
    }
  },

  /** 무대 크기가 바뀌면 2분할 방향을 다시 고른다 — 바뀌었고 지금 2분할이면 다시 그려 FLIP 으로 옮긴다. */
  syncStack() {
    const r = this.stage.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const { stackTwo: next, topThree: top3 } = this.gridDirections(r.width, r.height);
    const n = this.state.layout === 'grid' ? visibleSessions(this.state).length : 0;
    const again = (n === 2 && next !== Boolean(this.stackTwo)) || (n === 3 && top3 !== Boolean(this.topThree));
    this.stackTwo = next;
    this.topThree = top3;
    if (again) this.render(this.state);
  },

  /** 포커스 레이아웃 — 방향·비율에 맞춰 grid 템플릿과 패인 위치, 구분선 위치를 정한다. */
  applyFocusGrid(focus, order) {
    const panes = [...this.panes.values()].filter((p) => p.sessionId);
    const dock = this.syncShare(focus); // 보조 영상 아래의 채팅('영상 중심') — 무대 폭이 달라지므로 먼저
    if (!focus) {
      if (!this.metaOn) for (const p of panes) { setStyle(p.el, 'gridRow', ''); setStyle(p.el, 'gridColumn', ''); }
      setHidden(this.divider, true);
      this.syncFocusInfo();
      this.syncFocusPicks();
      return;
    }
    const st = this.state;
    const ratio = this.mainRatio();
    const cinema = isCinema(st.focusDirection);
    const box = this.stageSize();
    const grid = focusGrid(order.length, st.focusDirection, ratio, false, cinema ? cinemaTile(box.w, box.h, order.length, ratio) : null);
    setStyle(this.stage, 'gridTemplateColumns', grid.columns);
    const r = clampFocusRatio(ratio);
    const rows = cinema || this.stage.classList.contains('ml-video') ? '' : focusCardRows(order.length, box.w, box.h, r);
    setStyle(this.stage, 'gridTemplateRows', dock ? `${dock.first}px minmax(0px, 1fr)` : rows || grid.rows);
    for (const p of panes) {
      const area = grid.areas[order.indexOf(p.sessionId)];
      if (!area) continue;
      setStyle(p.el, 'gridRow', area.row);
      setStyle(p.el, 'gridColumn', area.column);
    }
    const d = this.divider;
    setHidden(d, false);
    setProp(d, 'className', `ml-divider ${cinema ? 'horizontal' : 'vertical'}`);
    const pos = st.focusDirection === 'right' || st.focusDirection === 'bottom' ? 1 - r : r;
    setStyle(d, 'left', cinema ? '' : dividerOffset(pos, GRID_GAP));
    setStyle(d, 'top', cinema ? dividerOffset(pos, GRID_GAP) : '');
    d._syncAria?.();
    this.syncCinemaFit();
    this.syncFocusInfo();
    this.syncFocusPicks();
  },

  /**
   * 좌우 포커스 2개 — 보조 칸 아래 비던 줄(focusCardRows 의 1fr)에 채널 추가와 추천을 둔다. 시네마·영상 우선 배치·사용자 배치·한 채널
   * 크게·단독 보기·전체 화면과 자리가 가득 찬 때는 없다. 창 크기나 분할선을 바꾸는 동안에는 받아 둔 목록에서 줄 수만 맞춘다(새로 묻지 않는다).
   */
  syncFocusPicks() {
    this.placeFocusPicks();
    this.syncInfoPicks(); // 보조 칸이 권하는 방송을 빼려면 그다음이어야 한다
  },

  placeFocusPicks() {
    const st = this.state;
    const el = this.focusPicksEl;
    if (!st || !el) return;
    const on = st.canAdd && this.stage.classList.contains('ml-focus') && !this.stage.classList.contains('ml-video')
      && this.watchSlot == null && this.single == null && !document.fullscreenElement;
    const n = on ? visibleSessions(st).length : 0;
    const box = n === 2 ? this.stageSize() : null;
    const room = box ? focusPicksRoom(n, box.w, box.h, clampFocusRatio(this.mainRatio()), st.focusDirection) : null;
    const lost = !room && !el.hidden && !this.focusPicks.adding && el.contains(document.activeElement);
    setHidden(el, !room);
    if (room) {
      setStyle(el, 'gridColumn', room.column);
      this.focusPicks.sync(room.rows, (st.sessions || []).map((x) => x.channelId));
    }
    if (lost) this.headAdd.focus({ preventScroll: true }); // 칸과 함께 초점이 사라지지 않게
  },

  /** 정보 칸 추천의 상태 — 이미 연(숨은 세션 포함)·추가하는 중인 채널을 빼고, 자리에 따라 추가·교체·잠금을 정한다. */
  syncInfoPicks() {
    const st = this.state;
    if (!st || !this.focusInfo) return;
    const visible = !this.focusInfoEl.hidden && this.stage.classList.contains('has-info');
    const adding = this.addingIds();
    const slots = slotSummary(st, adding);
    this.focusInfo.syncRecommendations({
      visible, compact: this.focusInfoEl.dataset.density === 'compact', slots,
      open: [...(st.sessions || []).map((x) => x.channelId), ...adding], avoid: this.focusPicks?.shown || [],
      action: recommendAction(slots, { pending: adding.length > 0, pinned: this.keepsMain() }),
    });
  },

  /** 어디서든 추가하는 중인 채널(서랍·보조 칸 추천·정보 칸 추천). */
  addingIds() {
    const ids = [...(this.addBar?.adding || []), this.focusPicks?.adding, this.infoPicks?.adding].filter(Boolean);
    const open = new Set((this.state?.sessions || []).map((x) => x.channelId));
    return [...new Set(ids)].filter((id) => !open.has(id));
  },

  /** 추천을 새로 물어도 되는 때 — 화면이 보이고 패인 이동·크기 바꾸기가 끝났다. */
  canAskPicks() { return !this.root.hidden && !document.hidden && !this.stage.classList.contains('ml-moving') && !this.stage.classList.contains('resizing'); },

  /** 추천 목록이 오래됐으면 새로 받는다 — 칸이 보이고 패인 이동·크기 바꾸기가 끝났을 때만. */
  refreshFocusPicks() {
    this.infoPicks?.refresh();
    if (this.root.hidden || this.focusPicksEl.hidden || this.stage.classList.contains('ml-moving') || this.stage.classList.contains('resizing')) return;
    this.picks.refresh();
  },

  /** 무대 크기 — ResizeObserver 가 적어 둔 값. 없을 때(처음·단독 보기에서 막 돌아옴)만 읽는다. */
  stageSize() {
    return this.stageBox || { w: this.stage.clientWidth, h: this.stage.clientHeight };
  },

  /** 무대 크기가 바뀐 뒤 — 시네마의 보조 칸 폭과 좌우 포커스의 행 높이를 다시 잡는다. */
  resizeFocus() {
    const st = this.state;
    if (st && this.stage.classList.contains('ml-focus')) {
      if (isCinema(st.focusDirection) || this.quiet) this.showRatio();
      this.applyFocusGrid(true, paneOrder(visibleSessions(st), st.focusMainId || st.selectedId, st.layout));
    } else { this.syncFocusInfo(); this.syncInfoPicks(); }
    this.saveFittedRatio();
  },

  /** 지금 쓸 메인 크기 — 끄는 중이면 그 값, 시네마 '영상에 맞추기'가 켜져 있으면 무대에 맞춘 높이, 아니면 저장된 값. */
  mainRatio() {
    if (this.localRatio != null) return this.localRatio;
    return isCinema(this.state?.focusDirection) && this.studio?.ratios.fit ? this.defaultFocusRatio() : this.quietRatio() ?? this.state?.focusRatio ?? 0.7;
  },

  /** 더 보기 메뉴의 슬라이더·숫자를 지금 크기로(끄는 중에는 손대지 않는다). */
  showRatio() {
    if (this.localRatio != null) return;
    setProp(this.ratioInput, 'value', String(Math.round(this.mainRatio() * 100)));
    setProp(this.ratioOutput, 'textContent', `${this.ratioInput.value}%`); this.syncRatioFill();
  },

  /** 무대를 따라 맞춘 높이를 크기가 멎은 뒤 한 번 저장한다 — 보조 패인의 화질 계단이 저장된 비율로 정해진다. */
  saveFittedRatio() {
    clearTimeout(this.fitTimer);
    this.fitTimer = setTimeout(() => {
      if (this.root.hidden || this.localRatio != null || !this.stage.classList.contains('ml-focus') || this.quietRatio() != null) return; // 프리셋이 덮어쓴 비율은 저장하지 않는다
      const ratio = this.mainRatio();
      if (Math.abs(ratio - this.state.focusRatio) >= 0.005) api.multiLiveSetFocusLayout(null, ratio).then((s) => this.render(s)).catch(() => {});
    }, 400);
  },

  /** 메인 크기의 기본값 — 시네마는 영상에 꼭 맞는 높이, 포커스는 70%. */
  defaultFocusRatio() {
    if (!isCinema(this.state?.focusDirection)) return 0.7;
    const { w, h } = this.stageSize();
    return cinemaFit(w, h) ?? 0.7;
  },

  resetFocusRatio() {
    this.localRatio = this.defaultFocusRatio();
    this.commitRatio(true);
  },

  /** '영상에 맞추기' 단추 — 켜져 있는 동안 창·채팅·믹서로 무대가 바뀌어도 따라간다. 크기를 직접 바꾸면 풀린다. */
  syncCinemaFit() {
    const on = isCinema(this.state.focusDirection) && Boolean(this.studio?.ratios.fit)
      && (this.localRatio == null || Math.abs(this.localRatio - this.defaultFocusRatio()) < 0.005);
    setAttr(this.fitButton, 'aria-pressed', String(on));
    if (this.fitButton.classList.contains('active') !== on) this.fitButton.classList.toggle('active', on);
  },

  /**
   * 메인 왼쪽·오른쪽 포커스 — 메인 칸은 무대 높이를 다 받아 16:9 영상 위아래가 검은 띠였다. 메인 영상을 폭에 맞는
   * 16:9 높이로 줄이고 아래 남는 칸에 메인 채널 정보를 둔다. 배치·비율·무대 크기가 바뀔 때마다 다시 잰다.
   * 남는 칸이 낮거나(focusInfoSplit) 한 채널 크게·단독 보기·전체 화면이면 예전처럼 메인이 칸을 다 쓴다.
   */
  syncFocusInfo() {
    const st = this.state || {};
    const sessions = visibleSessions(st);
    const side = st.focusDirection === 'left' || st.focusDirection === 'right';
    const on = side && this.stage.classList.contains('ml-focus') && this.watchSlot == null && this.single == null && !document.fullscreenElement;
    const mainId = on ? paneOrder(sessions, st.focusMainId || st.selectedId, st.layout)[0] : null;
    const main = mainId ? sessions.find((x) => x.id === mainId) : null;
    const box = main ? this.stageSize() : null;
    const split = main ? focusInfoSplit(box.w, box.h, this.mainRatio(), 6, this.videoApplies(st, null) ? VIDEO_BAR_H : PANE_BAR_H) : null;
    const lostFocus = !split && !this.focusInfoEl.hidden && this.focusInfoEl.contains(document.activeElement);
    this.stage.classList.toggle('has-info', Boolean(split));
    if (split) {
      setAttr(this.focusInfoEl, 'data-density', focusInfoDensity(split.infoH));
      setAttr(this.focusInfoEl, 'data-short', String(split.infoH < 320)); // 낮은 칸은 다시보기를 작게 네 칸으로(live-studio.css)
      setStyleVar(this.stage, '--ml-focus-video-h', `${split.videoH}px`);
      setStyle(this.focusInfoEl, 'gridColumn', st.focusDirection === 'right' ? '2' : '1');
    }
    // (감사 0139-P01) 높이만 모자라면 같은 채널은 표시만 끈다 — show(null) 은 내용을 비워 다시 넉넉해질 때 상세를 또 불렀다.
    this.focusInfo.show(main ? main.channelId : null, { visible: Boolean(split) });
    // 정보 칸의 단추에 초점을 둔 채 창이 낮아지면 초점이 숨은 칸과 함께 사라졌다 — 메인 패인의 보이는 조작으로 옮긴다.
    if (lostFocus && main) this.focusMainControl(main.id);
    if (split) { this.focusInfo.syncViewers(main.viewerCountText); this.focusInfo.syncDuration(main); this.focusInfo.syncLive(main); }
  },

  /** 메인 패인 막대에서 초점을 받을 수 있는 첫 단추로. */
  focusMainControl(id) {
    const pane = [...this.panes.values()].find((p) => p.sessionId === id);
    for (const b of pane?.el.querySelectorAll('.ml-pane-bar button, .ml-pane-top button') || []) {
      b.focus({ preventScroll: true });
      if (document.activeElement === b) return;
    }
  },

  bindFocusControls() {
    this.root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-direction]');
      if (b) this.run(api.multiLiveSetFocusLayout(b.dataset.direction, null));
      else if (e.target.closest('[data-ml-fit]')) this.resetFocusRatio();
    });
    this.ratioInput.addEventListener('input', () => {
      this.localRatio = Number(this.ratioInput.value) / 100;
      this.ratioOutput.textContent = `${this.ratioInput.value}%`; this.syncRatioFill();
      this.previewFocusRatio();
    });
    this.ratioInput.addEventListener('change', () => this.commitRatio());
    this.divider.addEventListener('pointerdown', (e) => {
      // [57차] 왼쪽 단추만 — 오른쪽 클릭(⌃클릭)도 끌기를 시작해 메뉴 대신 메인 비율이 바뀌어 저장됐다(채팅 너비 막대와 같은 규칙).
      if (e.button !== 0 || e.ctrlKey || this.stage.classList.contains('resizing')) return; // 이미 다른 포인터로 끄는 중
      e.preventDefault();
      this.divider.setPointerCapture(e.pointerId);
      this.stage.classList.add('resizing');
      this.stage.classList.toggle('row-resizing', this.divider.classList.contains('horizontal'));
      const startRatio = this.localRatio;
      let cancelled = false;
      // 끄는 중 미리보기·비율 읽기를 프레임당 한 번으로 묶는다(buildGridDividers 와 같다) — 120Hz 트랙패드에서
      // pointermove 마다 getBoundingClientRect() 로 레이아웃을 강제하지 않게.
      let pending = null;
      let moveRaf = 0;
      const applyMove = () => {
        moveRaf = 0;
        const at = pending;
        pending = null;
        if (!at || cancelled) return;
        const r = this.stage.getBoundingClientRect();
        const fx = trackFraction(at.x - r.left, r.width, GRID_GAP);
        const fy = trackFraction(at.y - r.top, r.height, GRID_GAP);
        if (fx == null || fy == null) return; // 끄는 사이 화면이 숨었다
        const next = ratioFromPointer(this.state.focusDirection, fx, fy);
        // [55차 C] 상한·하한에 닿아 비율이 그대로면 값·글자 쓰기와 미리보기 예약을 건너뛴다(감사 1155-JS01).
        if (next === this.localRatio) return;
        this.localRatio = next;
        this.ratioInput.value = String(Math.round(this.localRatio * 100));
        this.ratioOutput.textContent = `${this.ratioInput.value}%`; this.syncRatioFill();
        this.previewFocusRatio();
      };
      const move = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        pending = { x: ev.clientX, y: ev.clientY };
        if (!moveRaf) moveRaf = requestAnimationFrame(applyMove);
      };
      // 놓기·취소 중 하나만 오므로 둘 다 떼어 낸다({ once } 만이면 남은 쪽이 다음 끌기에 한 번 더 저장한다).
      // (감사 AG) 포인터 붙잡기를 잃어도(lostpointercapture — 창 밖에서 놓기·시스템 제스처) 같은 끝내기로, done 으로 한 번만.
      //   예전엔 up·cancel 이 오지 않으면 resizing 클래스와 move 리스너가 남았다.
      let done = false;
      const up = (ev) => {
        if (done || (ev && ev.pointerId !== e.pointerId)) return;
        // 끄는 사이 배치가 바뀌어 분할선이 사라졌으면(단독 보기·채널 빼기) 저장할 비율이 아니다
        if (!cancelled && this.divider.hidden) { cancel(); return; }
        done = true;
        cancelAnimationFrame(moveRaf);
        if (pending && !cancelled) applyMove();
        moveRaf = 0;
        pending = null;
        this.divider.removeEventListener('pointermove', move);
        this.divider.removeEventListener('pointerup', up);
        this.divider.removeEventListener('pointercancel', cancel);
        this.divider.removeEventListener('lostpointercapture', up);
        offEsc();
        this.stage.classList.remove('resizing', 'row-resizing');
        if (!cancelled) this.commitRatio();
      };
      // [66차] 끄는 중 Esc — 끌기 전 비율로 되돌리고 저장하지 않는다(예전엔 Esc 가 아무 일도 없고 놓으면 그대로 저장됐다).
      //   시스템이 끌기를 거둔 때(pointercancel)도 같다 — 예전엔 놓은 것으로 보고 미리보기 비율을 저장했다.
      const cancel = (ev) => {
        if (done || (ev?.pointerId != null && ev.pointerId !== e.pointerId)) return;
        cancelled = true;
        cancelAnimationFrame(this.ratioRaf);
        this.ratioRaf = 0;
        this.localRatio = startRatio;
        up();
        try { this.divider.releasePointerCapture(e.pointerId); } catch { /* 이미 풀림 */ }
        if (this.state) this.render(this.state);
      };
      const offEsc = escToCancelDrag(cancel);
      this.divider.addEventListener('pointermove', move);
      this.divider.addEventListener('pointerup', up);
      this.divider.addEventListener('pointercancel', cancel);
      this.divider.addEventListener('lostpointercapture', up);
    });
    this.divider.addEventListener('dblclick', () => this.resetFocusRatio());
  },

  /**
   * 끄는 중·슬라이더를 미는 중의 미리보기 — 그리드 칸(applyFocusGrid)만 프레임당 한 번 고친다. 예전엔 pointermove·input 마다
   * render 전체(패인·채팅·현재 재생 정보 동기화)를 돌렸다. 놓으면 commitRatio 가 상태를 받아 한 번 다시 그린다.
   */
  previewFocusRatio() {
    if (this.ratioRaf) return;
    this.ratioRaf = requestAnimationFrame(() => {
      this.ratioRaf = 0;
      const st = this.state;
      if (!st || this.localRatio == null) return;
      if (!this.stage.classList.contains('ml-focus')) { this.render(st); return; }
      // [55차 C] 포커스 이동 중에 비율을 바꾸면 판이 옛 목적지로 가 새 칸과 어긋났다 — 판을 걷고 새 칸을 바로 보인다(감사 1607-JS01).
      for (const p of this.panes.values()) stopMotion(p);
      this.applyFocusGrid(true, paneOrder(visibleSessions(st), st.focusMainId || st.selectedId, st.layout));
    });
  },

  /** fit — '영상에 맞추기'로 정한 크기인가. 직접 바꾼 크기면 맞추기를 푼다(시네마에서만). */
  async commitRatio(fit = false) {
    cancelAnimationFrame(this.ratioRaf);
    this.ratioRaf = 0;
    const ratio = this.localRatio;
    if (ratio == null) return;
    if (isCinema(this.state?.focusDirection)) this.studio.setFit(fit);
    // [55차 C] 저장마다 세대 — 70 → 75 → 70 처럼 같은 값으로 돌아오면 값 비교만으로는 첫 요청도 최신 미리보기의 주인으로 보여,
    //   첫 요청이 실패하면 최신 70% 미리보기를 지웠다(감사 1214-CORR04).
    const gen = this.ratioGen = (this.ratioGen || 0) + 1;
    const mine = () => this.ratioGen === gen && this.localRatio === ratio;
    try {
      const state = await api.multiLiveSetFocusLayout(null, ratio);
      if (this.quiet && !isCinema(this.state?.focusDirection)) this.quiet.ratio = false; // 직접 정한 크기가 프리셋보다 앞선다
      // 그 사이 또 바꿨으면(분할선에서 화살표를 잇달아 누름) 그 값을 지우지 않는다 — 예전엔 앞 응답이 미리보기 값을 지우고
      // 슬라이더를 앞 값으로 되돌려, 다음 키가 거기서 다시 시작해 한 칸씩 덜 움직였다(늦게 온 응답은 rev 로 걸러진다).
      if (mine()) this.localRatio = null;
      this.render(state);
    } catch (e) {
      if (!mine()) { toast(friendlyError(e)); return; } // 뒤 요청이 아직 기다리는 중 — 그 미리보기를 지우지 않는다
      this.localRatio = null;
      toast(friendlyError(e));
      // 실패하면 저장된 비율로 되돌려 그린다 — 예전엔 상태가 바뀌지 않아(다시 그리지 않음) 슬라이더·칸이 저장되지 않은 값에 남았다.
      if (this.state) this.render(this.state);
    }
    this.reportStageSize();
  },

  // ── 사용자 배치 그리드 (MUL-06) ──────────────
  buildGridDividers() {
    const mk = (cls) => { const d = document.createElement('div'); d.className = `ml-divider ${cls} ml-grid-div`; d.hidden = true; this.stage.append(d); return d; };
    const v = mk('vertical');
    const h = mk('horizontal');
    for (const [d, axis] of [[v, 'h'], [h, 'v']]) {
      // 키로 보낸 뒤 응답을 기다리는 값 — 잇달아 누르면 다음 키가 이 값에서 이어 간다. 예전엔 응답 전 상태(앞 값)에서 다시
      // 셈해 빠르게 누른 칸이 사라졌고(→ 세 번에 한 칸), 두 축이 서로 앞 값으로 덮었다.
      const keyBase = () => this.localGrid || this.gridKeyTarget || { h: this.state?.horizontalRatio ?? 0.5, v: this.state?.verticalRatio ?? 0.5 };
      bindSeparatorKeys(d, {
        label: axis === 'h' ? '왼쪽 열 너비' : '위 줄 높이',
        get: () => keyBase()[axis],
        set: (r) => {
          const g = { ...keyBase(), [axis]: r };
          this.gridKeyTarget = g;
          this.localGrid = g;
          this.applyCustomGrid(true, visibleSessions(this.state).length);
          this.localGrid = null;
          this.run(api.multiLiveSetRatios(g.h, g.v)).finally(() => {
            if (this.gridKeyTarget !== g) return;
            this.gridKeyTarget = null;
            this.render(this.state);
          });
        },
        min: 0.2,
        max: 0.8,
      });
      d.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.ctrlKey || this.stage.classList.contains('resizing')) return; // [57차] 왼쪽 단추만(포커스 분할선과 같은 까닭)
        e.preventDefault();
        d.setPointerCapture(e.pointerId);
        this.stage.classList.add('resizing');
        this.stage.classList.toggle('row-resizing', axis === 'v');
        let cancelled = false;
        // [1.0] 끄는 중 미리보기는 프레임당 한 번 — 포커스 분할선(previewFocusRatio)과 같게. 예전엔 pointermove 마다(120Hz 트랙패드면
        //   프레임당 두세 번) 무대 사각형을 읽고 그리드 템플릿을 써서 읽기·쓰기가 번갈아 레이아웃을 당겼다. 마지막 위치만 기억한다.
        let pending = null;
        let raf = 0;
        const apply = () => {
          raf = 0;
          const at = pending;
          pending = null;
          if (!at || cancelled || !this.state) return;
          const ratio = gridRatioFromPointer(axis, this.stage.getBoundingClientRect(), at.x, at.y, GRID_GAP);
          if (ratio == null) return;
          const base = this.localGrid || this.gridKeyTarget || { h: this.state.horizontalRatio, v: this.state.verticalRatio };
          if (base[axis] === ratio && this.localGrid) return; // 범위 끝에 닿아 그대로면 쓰지 않는다
          this.localGrid = { ...base, [axis]: ratio };
          this.applyCustomGrid(true, visibleSessions(this.state).length);
        };
        const move = (ev) => {
          if (ev.pointerId !== e.pointerId) return;
          pending = { x: ev.clientX, y: ev.clientY };
          if (!raf) raf = requestAnimationFrame(apply);
        };
        // 취소(pointercancel, 아래 cancel)도 — 없으면 resizing·끌기 리스너·localGrid 가 남아 실제 비율을 덮었다.
        // (감사 AG) lostpointercapture 도 같은 끝내기로, done 으로 한 번만(놓기 뒤 붙잡기 해제가 또 와도 두 번 저장하지 않게).
        let done = false;
        const up = (ev) => {
          if (done || (ev && ev.pointerId !== e.pointerId)) return;
          if (!cancelled && d.hidden) { cancel(); return; } // 끄는 사이 배치가 바뀌었다(포커스 분할선과 같다)
          done = true;
          // 놓기 직전 위치가 아직 그려지지 않았으면 지금 맞춘다 — 저장할 비율이 마지막 위치이게(취소면 버린다)
          cancelAnimationFrame(raf);
          if (pending && !cancelled) apply();
          raf = 0;
          pending = null;
          d.removeEventListener('pointermove', move);
          d.removeEventListener('pointerup', up);
          d.removeEventListener('pointercancel', cancel);
          d.removeEventListener('lostpointercapture', up);
          offEsc();
          this.stage.classList.remove('resizing', 'row-resizing');
          const g = cancelled ? null : this.localGrid;
          this.localGrid = null;
          // [54차 C] 저장 응답 전까지 놓은 비율을 쥔다(키로 보낸 값과 같은 길) — 예전엔 곧바로 놓아 그 사이 온 상태(시청자 수 등)가
          //   옛 비율로 되돌렸고, 저장이 실패하면 미리보기 비율이 남았다. 끝나면 받은(실패면 저장된) 상태로 다시 그린다.
          if (g) {
            this.gridKeyTarget = g;
            this.run(api.multiLiveSetRatios(g.h, g.v)).finally(() => {
              if (this.gridKeyTarget !== g) return;
              this.gridKeyTarget = null;
              this.render(this.state);
            });
          }
        };
        // [66차] 끄는 중 Esc — 끌기 전 비율로 되돌리고 저장하지 않는다. 시스템이 끌기를 거둔 때(pointercancel)도 같다.
        const cancel = (ev) => {
          if (done || (ev?.pointerId != null && ev.pointerId !== e.pointerId)) return;
          cancelled = true;
          up();
          try { d.releasePointerCapture(e.pointerId); } catch { /* 이미 풀림 */ }
          if (this.state) this.render(this.state);
        };
        const offEsc = escToCancelDrag(cancel);
        d.addEventListener('pointermove', move);
        d.addEventListener('pointerup', up);
        d.addEventListener('pointercancel', cancel);
        d.addEventListener('lostpointercapture', up);
      });
      // 두 번 누른 분할선의 축만 되돌린다 — 예전엔 열 분할선을 두 번 눌러도 줄 비율까지 50/50 으로 돌아갔다.
      d.addEventListener('dblclick', () => this.run(axis === 'h' ? api.multiLiveSetRatios(0.5, null) : api.multiLiveSetRatios(null, 0.5)));
    }
    return { v, h };
  },

  applyCustomGrid(on, n) {
    const { v, h } = this.gridDividers;
    if (!on) {
      setHidden(v, true); setHidden(h, true);
      return;
    }
    const st = this.state;
    const lg = this.localGrid || this.gridKeyTarget; // 끄는 중·키로 보낸 뒤 응답 전 값
    const hr = (lg && lg.h) ?? st.horizontalRatio ?? 0.5;
    const vr = (lg && lg.v) ?? st.verticalRatio ?? 0.5;
    setStyle(this.stage, 'gridTemplateColumns', `${hr.toFixed(3)}fr ${(1 - hr).toFixed(3)}fr`);
    setStyle(this.stage, 'gridTemplateRows', n >= 3 ? `${vr.toFixed(3)}fr ${(1 - vr).toFixed(3)}fr` : '1fr');
    setHidden(v, false);
    setStyle(v, 'left', dividerOffset(hr, GRID_GAP));
    setHidden(h, n < 3);
    setStyle(h, 'top', dividerOffset(vr, GRID_GAP));
    // 3개면 첫 패인이 왼쪽 두 줄을 차지한다 — 가로 분할선은 오른쪽 열에만(첫 패인 영상을 가로지르고 있었다, 감사 UX-H19).
    setStyle(h, 'left', n === 3 ? dividerOffset(hr, GRID_GAP, -8) : ''); // 세로 분할선의 오른쪽 끝
    // [66차] 화면 낭독 값도 — 마우스로 끈 뒤(초점이 분할선에 남은 채) 옛 % 를 읽었다(포커스 분할선은 applyFocusGrid 가 맞춘다).
    v._syncAria?.(); h._syncAria?.();
  },

  /** 메인 크기 슬라이더의 채움 위치(트랙 색)를 값에 맞춘다. */
  syncRatioFill() {
    const i = this.ratioInput;
    const pct = ((Number(i.value) - Number(i.min)) / (Number(i.max) - Number(i.min))) * 100;
    setStyleVar(i, '--fill', `${Math.max(0, Math.min(100, pct))}%`);
  },

  reportStageSize() {
    if (this.root.hidden) return;
    clearTimeout(this.sizeTimer);
    this.sizeTimer = setTimeout(() => {
      // [55차 C] 기다리는 사이 화면을 떠났으면 재지 않는다 — 숨은 채팅(폭 0)을 '겹침 없음'으로 보고 막대의 겹침 보정을 지워, 돌아오면
      //   새로 잴 때까지 ⚙·⋯ 가 채팅에 가렸다(감사 1023-P01). 돌아오면 show() 가 다시 잰다.
      if (this.root.hidden) return;
      const r = this.stage.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        // 화면 크기 확대(WKWebView 는 devicePixelRatio 에 넣지 않는다)까지 — 보조 칸 화질 계단이 실제 픽셀을 따른다.
        const scale = pixelScale();
        // 2·3분할은 지금 그린 모양을 함께 보낸다 — 방향이 둘이라 Rust 가 크기만으로는 알 수 없다.
        const shape = gridShape(r.width, r.height, { stackTwo: this.stackTwo, topThree: this.topThree }, this.videoDesign());
        // 프리셋이 덮어쓴 메인 비율도 — 저장된 비율과 달라 Rust 가 보조 칸을 실제보다 크게 본다
        api.multiLiveStageSize(r.width * scale, r.height * scale, shape, this.quietRatio() ?? undefined).catch(() => {});
      }
      // [42차 C-0110-02] 패인 이동(340ms)이 아직 돌면 끝난 뒤에 잰다 — 200ms 에 재면 이동 중 좌표(최종보다 16px 덜 겹침)가 남아,
      //   무대 크기가 그대로인 순서 바꾸기에서는 다시 잴 일이 없어 막대 단추가 채팅에 걸린 채였다.
      const gen = this.sizeTimer;
      layoutSettled().then(() => { if (gen === this.sizeTimer && !this.root.hidden) this.syncChatOverlap(); });
    }, 200);
  },

  /**
   * 멀티라이브 보기의 영상 위 채팅(그리드·한 채널 크게) 밑에 깔린 패인 — 위·아래 막대의 오른쪽 단추(⚙·⋯·닫기·전체 화면)와
   * 패인 메뉴가 채팅에 가려 눌리지 않았다. 겹친 폭(--chat-overlap)만큼 막대·메뉴를 왼쪽으로 비킨다(multilive.css).
   * 단독 보기는 채팅이 막대 사이(위 74px·아래 60px)에 떠 따로 처리한다. 배치·크기가 바뀐 뒤(reportStageSize)에만 잰다.
   */
  syncChatOverlap() {
    const body = this.bodyEl || (this.bodyEl = this.root.querySelector('.ml-body'));
    const chat = this.chatEl || (body && body.querySelector('.ml-chat'));
    // 좁은 창에서 잠깐 연 채팅(.narrow-open)도 영상 위에 겹친다 — 예전 배치는 그대로 두고 영상 우선 배치에서만 단추를 비킨다
    const on = Boolean(chat) && (body.classList.contains('chat-overlay') || (this.videoDesign() && chat.classList.contains('narrow-open'))) && this.watchSlot == null;
    if (!on && !this.chatOverlapped) return;
    const cr = on ? chat.getBoundingClientRect() : null;
    // [41차 M-28] 모두 잰 뒤에 쓴다 — 예전엔 패인마다 재기→class·변수 쓰기를 번갈아, 두 번째 패인부터 재기가 스타일·레이아웃을
    //   다시 강제했다. 쓰기도 값이 바뀐 패인만(같은 겹침을 다시 받아도 쓰기 0).
    const overlaps = [];
    for (const pane of this.panes.values()) {
      let px = 0;
      if (cr && cr.width && !pane.el.hidden) {
        const r = pane.el.getBoundingClientRect();
        if (r.right > cr.left && r.left < cr.right && r.bottom > cr.top && r.top < cr.bottom) {
          // 패인이 거의 다 덮이면 단추 몇 개는 남도록 120px 은 남긴다. 영상 우선 배치는 실제로 가린 폭으로 단추를 접는다(writeVideoBox).
          px = Math.max(0, Math.min(Math.round(r.right - cr.left), Math.round(r.width - (pane.el.dataset.mlChrome ? 0 : 120))));
        }
      }
      overlaps.push([pane, px]);
    }
    let any = false;
    const moved = [];
    for (const [pane, px] of overlaps) {
      if (pane.chatOverlap !== px) {
        pane.chatOverlap = px;
        pane.el.classList.toggle('under-chat', px > 0);
        if (px > 0) pane.el.style.setProperty('--chat-overlap', `${px}px`);
        else pane.el.style.removeProperty('--chat-overlap');
        if (pane.el.dataset.mlChrome) this.syncDeck(pane.el);
        else if (pane.controls?.menuOpen) moved.push(pane.controls);
      }
      any ||= px > 0;
    }
    this.chatOverlapped = any;
    for (const c of moved) c.fitMenu(); // 모두 쓴 뒤에 잰다 — 열어 둔 메뉴가 새 자리에서 칸 밖으로 잘리면 띄운다
  },

  /** 배치 바꾸기 — 사용자 배치는 패인 4개까지라 그보다 많으면 안내만 한다. */
  setLayout(layout) {
    if (layout === 'custom' && this.customBlocked) {
      toast(`사용자 배치는 패인 ${CUSTOM_MAX_PANES}개까지 쓸 수 있습니다 — 패인을 줄이면 켜집니다`, 2600);
      return;
    }
    this.layoutSeq = (this.layoutSeq || 0) + 1; // 두 번에 나눠 보내는 포커스·시네마(live-studio.js)가 이 뒤의 요청을 그만둔다
    return this.run(api.multiLiveSetLayout(layout));
  },

  // ── 화면 넓게 (라이브 단독 보기) ─────────────────
  /**
   * 라이브 단독 보기에서 영상 아래 채널 정보 칸을 숨기고 무대가 칸 전체를 쓰게 한다 — 멀티라이브 '이 채널만 크게'가 포커스 아래
   * 정보 칸을 걷고 메인을 키우는 것과 같은 단추(data-ml="single")·같은 기억 방식(이 화면 동안만)이다. 단독 보기를 닫았다 다시 열거나
   * 다른 채널로 바꿔도 이 화면에 머무는 동안은 그대로 둔다.
   */
  toggleWatchWide(on = !this.watchWide) {
    if (this.watchSlot == null || on === this.watchWide) return;
    this.watchWide = on;
    if (!on) this.watch.cinemaChat = null;
    // 아래 정보를 내려 읽던 중이면 맨 위로 — 칸이 스크롤을 잃으면 영상 윗부분이 잘린 채 남았다.
    if (on) { const main = this.root.querySelector('.ml-main'); if (main && main.scrollTop) main.scrollTop = 0; }
    // 무대 크기(16:9 고정 ↔ 칸 전체)가 바뀐다 — 적어 둔 크기는 버리고 새로 잰다(단독 보기 출입과 같다).
    this.stageBox = null;
    this.render(this.state);
    this.watch.flash(on ? '화면 넓게' : '화면 넓게 끝');
    this.reportStageSize();
  },

  // ── 한 채널 크게 (MUL-11) ─────────────────────
  toggleSingle(slot) {
    const prev = this.single;
    this.single = prev === slot ? null : slot;
    const s = (this.state.sessions || []).find((x) => x.slot === slot);
    if (this.single != null && s && s.id !== this.state.selectedId) {
      const want = this.single;
      // [54차 C] 고르기가 실패하면 크게 보기도 되돌린다 — 화면은 B 를 크게, 소리·채팅은 A 로 갈라졌다(확대 명령은 B 로 나갔다).
      this.selectPane(s.id).then((ok) => {
        if (ok || this.single !== want) return;
        this.single = prev;
        this.render(this.state);
        this.reportStageSize();
      });
    } else this.render(this.state);
    this.reportStageSize();
  },
};

