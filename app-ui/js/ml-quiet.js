// 멀티라이브·단독 보기 '영상 중심' 프리셋 — 루트의 data-vf="quiet"(기본 없음, 저장하지 않는다). 모양은 live-studio.css 끝의 [data-vf] 묶음.
//   켜면 영상 우선 배치(data-ml-design="video") 위에 메인 비율·채팅 폭·접힘·믹서를 잠시 덮어쓴다. 저장된 값은 고치지 않고 그 위에 얹기만
//   하므로, 끄면 얹은 것만 걷히고 그사이 사용자가 직접 바꾼 값은 남는다.
//   좌우 포커스 2개는 보조 영상 아래 빈 자리에 도킹 채팅을 둔다(focus-layout.js sharedDock). 채팅 노드는 옮기지 않고 자리만 바꾼다.
import { isCinema, cinemaFit, sharedDock, sharedDockParts } from './focus-layout.js';
import { DOCK_GAP, VIDEO_BAR_H, videoTotal, quietFocusRatio, quietDockWidth } from './ml-cards.js';
import { setAttr, setHidden, setStyle, setStyleVar } from './ml-shared.js';
import { visibleSessions } from './ml-view-picker.js';

const px = (v) => `${Number(v.toFixed(3))}px`;

export const quietMethods = {
  /** 프리셋을 켜고 끈다 — iframe 은 그대로 두고 자리와 모양만. */
  setQuiet(on) {
    if (on === Boolean(this.quiet)) return;
    const was = this.quiet;
    if (on) {
      // video — 켜기 전에 이미 영상 우선 배치였는가. ratio·share — 프리셋이 덮어쓰는 중인가(직접 바꾸면 놓는다). mixer — 저절로 열린 믹서를 닫아 두었는가.
      this.quiet = { video: this.videoDesign(), ratio: true, share: true, mixer: this.studio.mixerOpen && this.studio.mixerAuto };
      if (this.quiet.mixer) this.studio.mixerOpen = this.studio.mixerAuto = false;
      this.root.dataset.vf = 'quiet';
    } else {
      this.quiet = null;
      delete this.root.dataset.vf;
      if (was.mixer && !this.studio.mixerOpen && this.root.dataset.studio === 'focus') this.studio.mixerOpen = this.studio.mixerAuto = true;
      for (const m of this.metaRows || []) m.el.remove();
      this.metaRows = null;
    }
    const video = on || was.video;
    if (video !== this.videoDesign()) this.setVideoDesign(video);
    else if (this.state) this.render(this.state);
    this.reportStageSize();
  },

  /** 좌우 포커스 2개의 채팅 자리 — 보조 영상 아래 ↔ 일반 도킹(폭을 따로 조절할 수 있다). */
  toggleShare() {
    if (!this.quiet) return;
    this.quiet.share = !this.quiet.share;
    this.render(this.state);
    this.reportStageSize();
  },

  /** 메뉴 항목 — 채널이 있을 때만, 채팅 자리는 듣는 배치에서만. */
  syncQuietMenu(total) {
    const st = this.state;
    const on = Boolean(this.quiet);
    for (const b of this.root.querySelectorAll('[data-ml="vf"]')) {
      setAttr(b, 'aria-checked', String(on));
      if (b.classList.contains('active') !== on) b.classList.toggle('active', on);
    }
    const [item, share] = this.quietItems ||= ['vf', 'vf-share'].map((k) => this.root.querySelector(`.ml-more-menu [data-ml="${k}"]`));
    setHidden(item, !total);
    setHidden(share, !(on && this.quietSide(st) && visibleSessions(st).length === 2));
    const shared = Boolean(this.quiet?.share);
    setAttr(share, 'aria-checked', String(shared));
    if (share.classList.contains('active') !== shared) share.classList.toggle('active', shared);
  },

  /** 본문 크기 — 크기 관찰자가 적어 둔 값. 채팅 폭과 무관해 도크 판정이 흔들리지 않는다. */
  bodySize() {
    const body = this.bodyEl;
    return this.bodyBox || { w: body.clientWidth, h: body.clientHeight };
  },

  /** 프리셋이 듣는 좌우 포커스인가(보이는 2~4개). */
  quietSide(st) {
    return Boolean(this.quiet) && st?.layout === 'focus' && !isCinema(st.focusDirection) && this.videoApplies(st, this.watchSlot ?? this.single);
  },

  /** 채팅이 영상 옆에 열려 있는가. */
  chatDocked() {
    const c = this.chatEl.classList, b = this.bodyEl.classList;
    return !c.contains('collapsed') && !c.contains('narrow-open') && !b.contains('chat-overlay') && !b.contains('chat-hidden');
  },

  /** 잠시 덮어쓴 메인 비율(없으면 null) — 직접 바꾼 뒤에는 저장된 값을 쓴다. */
  quietRatio() {
    const st = this.state;
    if (!this.quiet?.ratio || !this.quietSide(st)) return null;
    const { w, h } = this.bodySize();
    return quietFocusRatio(visibleSessions(st).length, w, h, st.focusRatio ?? 0.7, { share: this.quiet.share, open: this.chatDocked() });
  },

  /** 이 배치와 창 크기가 채팅을 보조 열에 담을 수 있는가 — 채팅이 접혔는지, 믹서·서랍이 열렸는지는 보지 않는다. */
  canShare() {
    if (!this.quiet?.share || !this.quietSide(this.state) || visibleSessions(this.state).length !== 2) return false;
    const { w, h } = this.bodySize();
    return Boolean(sharedDock(w, h, this.mainRatio()));
  },

  /** 지금 쓸 공유 도크 치수 또는 null. 메인 크기를 바꾸는 중에는 쓰던 쪽을 지키고 놓은 뒤에 다시 고른다. */
  sharedNow() {
    if (!this.quiet?.share || !this.quietSide(this.state) || visibleSessions(this.state).length !== 2 || !this.chatDocked()
      || !this.studio.mixer.hidden || !this.studio.rail.hidden || this.drawerOpen || document.fullscreenElement) return null;
    const { w, h } = this.bodySize();
    if (this.localRatio != null) return this.sharing ? sharedDockParts(w, h, this.localRatio) : null;
    return sharedDock(w, h, this.mainRatio());
  },

  /** 공유 도크를 켜고 끈다 — 본문의 속성·변수만. 바뀐 때만 무대 크기를 한 번 다시 읽는다. */
  syncShare(focus) {
    const dock = focus ? this.sharedNow() : null;
    const on = Boolean(dock);
    const body = this.bodyEl;
    if (on) {
      setStyleVar(body, '--vf-side', px(dock.side));
      setStyleVar(body, '--vf-rest', px(dock.rest));
      setAttr(body, 'data-vf-dock', 'side');
      setAttr(body, 'data-vf-at', this.state.focusDirection === 'right' ? 'left' : 'right');
    }
    if (on === Boolean(this.sharing)) return dock;
    this.sharing = on;
    if (on) {
      if (document.activeElement?.classList.contains('chat-splitter')) this.divider.focus({ preventScroll: true }); // 너비 막대가 숨는다 — 열 폭은 분할선이 맡는다
    } else {
      for (const k of ['data-vf-dock', 'data-vf-at']) body.removeAttribute(k);
      for (const k of ['--vf-side', '--vf-rest']) setStyleVar(body, k, '');
    }
    this.stageBox = { w: this.stage.clientWidth, h: this.stage.clientHeight };
    return dock;
  },

  /** 채팅 도킹 규칙(splitter.js auto)에 프리셋의 폭과 접힘을 얹는다. rule 은 영상 우선 배치의 규칙(단독 보기는 null). */
  quietChatRule(rule) {
    if (!rule) return { minStage: 420, temp: (base) => this.quietChatWidth(base) };
    // 보조 열에 담을 수 있으면 영상을 줄이지 않으므로 좁은 본문에서도 저절로 접지 않는다
    return { ...rule, fold: rule.fold && !this.canShare(), temp: (base) => this.quietChatWidth(base) };
  },

  quietChatWidth(base) {
    const st = this.state;
    const { w, h } = this.bodySize();
    const n = visibleSessions(st).length;
    const fit = isCinema(st.focusDirection) && this.studio.ratios.fit;
    const ratio = this.mainRatio();
    const width = quietDockWidth(base, (dock) => {
      const stage = w - dock - DOCK_GAP;
      if (this.watchSlot != null) return Math.min(stage, ((h - 68 - 44) * 16) / 9); // 단독 보기 — 채널 머리 68, 조작 줄 44(live-studio.css)
      if (this.single != null || n === 1) return videoTotal(1, stage, h - VIDEO_BAR_H);
      return videoTotal(n, stage, h, { layout: st.layout, direction: st.focusDirection, ratio: fit ? cinemaFit(stage, h) ?? ratio : ratio, hr: st.horizontalRatio, vr: st.verticalRatio });
    });
    return this.drawerOpen ? Math.max(width, Math.min(base, 320)) : width; // 채널 추가 서랍(최소 320)이 영상을 덮지 않게
  },

  /** 배치·비율이 바뀌면 분할기가 채팅 폭과 접힘을 다시 고르게 한다 — 무대를 재기 전에, 답이 바뀔 수 있을 때만. */
  syncQuietDock() {
    if (this.localRatio != null) return;
    const st = this.state;
    const key = this.quiet ? [visibleSessions(st).length, st.layout, st.focusDirection, this.mainRatio().toFixed(3), st.horizontalRatio, st.verticalRatio, this.single, this.watchSlot, this.quiet.share].join('|') : '';
    if ((this.quietKey || '') === key) return;
    this.quietKey = key;
    this.chatDock.refresh();
  },

  /** 채널 추가 서랍이 여닫힌다 — 열린 동안은 일반 도킹. */
  onDrawer(open) {
    this.drawerOpen = open;
    if (!this.quiet || !this.state) return;
    this.chatDock.refresh();
    if (this.stage.classList.contains('ml-focus')) this.resizeFocus();
  },

  /**
   * 균등 4개의 제목 줄 — 패인의 형제로 두어 패인 크기(영상 자리)는 그대로다. 패인은 줄의 위에, 제목은 아래에 붙는다.
   * meta 가 없으면 숨기고 패인 자리를 되돌린다. 바뀐 것만 쓴다.
   */
  syncGridMeta(meta) {
    if (!meta && !this.metaOn) return;
    this.metaOn = Boolean(meta);
    if (meta) {
      setAttr(this.stage, 'data-vf-meta', '');
      setStyleVar(this.stage, '--vf-need', `${meta.need}px`);
      this.metaRows ||= Array.from({ length: 4 }, () => {
        const el = document.createElement('div');
        el.className = 'ml-vf-meta';
        const [title, viewers] = ['ellipsis', ''].map((c) => { const s = document.createElement('span'); s.className = c; s.append(''); el.append(s); return s.firstChild; });
        this.stage.append(el);
        return { el, title, viewers };
      });
    } else {
      this.stage.removeAttribute('data-vf-meta');
      setStyleVar(this.stage, '--vf-need', '');
    }
    const view = visibleSessions(this.state);
    const at = new Map(view.map((s, i) => [s.id, i]));
    for (const p of this.panes.values()) {
      const i = meta ? at.get(p.sessionId) : null;
      setStyle(p.el, 'gridRow', i == null ? '' : String((i >> 1) + 1));
      setStyle(p.el, 'gridColumn', i == null ? '' : String((i % 2) + 1));
    }
    (this.metaRows || []).forEach(({ el, title, viewers }, i) => {
      const s = meta ? view[i] : null;
      setHidden(el, !s);
      if (!s) return;
      setStyle(el, 'gridRow', String((i >> 1) + 1));
      setStyle(el, 'gridColumn', String((i % 2) + 1));
      for (const [node, text] of [[title, s.liveTitle || ''], [viewers, s.state?.kind === 'playing' && s.viewerCountText ? `${s.viewerCountText}명` : '']]) if (node.data !== text) node.data = text;
    });
  },
};
