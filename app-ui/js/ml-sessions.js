// 멀티라이브 — 지난 구성·프리셋·볼 채널 고르기·팔로잉 제안·채널 추가/닫기·패인 프리롤(MultiLivePage 메서드 묶음).
//   [8.3] multilive.js 에서 옮겼다(동작·DOM·시간 그대로). mixMethods(MultiLivePage, sessionMethods) 로 클래스에 붙는다.
import { api } from './api.js';
import { playPreroll } from './ads.js';
import { noteConnectorLimit } from './live-connector.js';
import { toast } from './dom.js';
import { friendlyError } from './cards.js';
import { setBusy, isBusy } from './a11y.js';
import { openPresetSheet } from './preset-sheet.js';
import { headerAddMode, openViewPicker, visibleSessions } from './ml-view-picker.js';
import { paneOrder } from './ml-shared.js';
import { isCinema } from './focus-layout.js';
import { confirmDialog } from './confirm.js';
import { slotSummary, recommendAction, replaceKey } from './ml-add-state.js';

/** 프리셋 줄에 보일 배치 이름. */
const LAYOUT_NAMES = { grid: '그리드', focus: '포커스', cinema: '시네마', custom: '사용자 배치' };

/** 지난 구성으로 기억할 채널 — 둘러본(카드로 잠깐 연) 세션은 뺀다. 순수 함수. */
export function rememberedChannels(sessions, isTransient = null) {
  return (sessions || []).filter((x) => !(isTransient && isTransient(x.id, x.channelId))).map((x) => x.channelId);
}

export const sessionMethods = {
  // ── 지난 구성 (MUL-15) ───────────────────────
  savedSessionIds() {
    try { return JSON.parse(localStorage.getItem('cview.ml.lastSessions') || '[]'); } catch { return []; }
  },

  saveSessionIds(ids) {
    const json = JSON.stringify(ids);
    if (json === this.savedSessionsJson) return;
    try { localStorage.setItem('cview.ml.lastSessions', json); this.savedSessionsJson = json; } catch { /* 무시 */ }
  },

  /**
   * 지난 구성·프리셋 열기. 진행 중이면 다시 하지 않는다(두 번 누르면 '이미 추가하는 중'·순서 뒤섞임·선택 이동).
   * 열지 못한 채널(일시 오류·상한)은 지난 구성에서 빼지 않는다 — 예전엔 응답마다 지금 열린 채널만 저장해, 한 번 실패한
   * 채널이 지난 구성에서 영영 빠졌다(멀티채팅 #168-18 과 같은 처리).
   */
  async restoreSessions(ids) {
    if (this.restoring) return;
    this.closeGen = (this.closeGen || 0) + 1; // [74차] 남은 '닫기 되돌리기'는 이 구성에 섞지 않는다(undoClose)
    this.restoring = true;
    const btn = this.root.querySelector('[data-ml="restore"]');
    // 키보드로 눌렀으면 숨긴 단추 대신 첫 패인(없으면 채널 추가)으로 초점을 옮긴다 — body 로 떨어졌다
    let refocus = btn === document.activeElement;
    btn.hidden = true;
    const failed = [];
    let skipped = 0;
    try {
      for (const [i, id] of ids.entries()) {
        // 가득 찼으면 나머지는 열지 않고 한 번만 알린다 — 예전엔 남은 채널마다 '더 이상 추가할 수 없습니다'가 줄지어 떴고, 그 채널들이
        // '열지 못한 채널'로 지난 구성에 남아 상한보다 많은 구성이 기억됐다(loadPreset 이 막으려던 증상).
        if (this.state && this.state.canAdd === false) { skipped = ids.length - i; break; }
        try { this.render(await api.multiLiveAdd(id)); } catch (e) { failed.push(id); toast(friendlyError(e)); }
        if (refocus && (document.activeElement === document.body || !document.activeElement)) {
          const to = [...this.panes.values()].find((p) => p.sessionId && !p.el.hidden)?.el.querySelector('.ml-drag, button');
          if (to) { to.focus({ preventScroll: true }); refocus = false; }
        }
      }
    } finally {
      this.restoring = false;
    }
    this.unopened = failed;
    if (skipped) toast(`최대 ${this.state?.maxSessions ?? ''}개까지 볼 수 있어 ${skipped}개 채널은 열지 않았습니다`, 4000);
    if (this.state) this.render(this.state);
    if (refocus && (document.activeElement === document.body || !document.activeElement)) {
      [...this.root.querySelectorAll('[data-ml="add"]')].find((b) => b.offsetParent !== null)?.focus({ preventScroll: true });
    }
  },

  /** 프리셋에 적을 배치 이름 — 시네마는 저장값이 포커스와 같아 방향으로 가른다. */
  layoutName() {
    const st = this.state;
    return st?.layout === 'focus' && isCinema(st.focusDirection) ? 'cinema' : st?.layout || null;
  },

  /**
   * 프리셋 불러오기 — 지금 구성을 그 프리셋으로 바꾼다. 프리셋에 없는 채널은 닫고, 없는 채널만 연다. 예전엔 열린 채널 뒤에
   * 더하기만 해서, 두 채널이 열린 채 세 채널 프리셋을 부르면 상한에 걸려 마지막 채널이 '최대 시청 수' 로 빠지고 지난 구성
   * 기억에는 상한보다 많은 채널이 남았다.
   */
  async loadPreset(channels, layout = null) {
    // 닫는 동안(아직 restoring 전)에 다른 프리셋을 또 부르면 두 구성이 섞였다 — 끝날 때까지 다음 불러오기는 받지 않는다(40차 T-P10).
    if (this.restoring || this.presetBusy) return;
    this.presetBusy = true;
    this.closeGen = (this.closeGen || 0) + 1; // [74차] undoClose
    try {
      const want = new Set(channels);
      for (const s of [...(this.state?.sessions || [])]) {
        if (want.has(s.channelId)) continue;
        try { this.render(await api.multiLiveRemove(s.id)); } catch (e) { toast(friendlyError(e)); }
      }
      const open = new Set((this.state?.sessions || []).map((s) => s.channelId));
      await this.restoreSessions(channels.filter((id) => !open.has(id)));
      // 함께 기억한 배치로 — 사용자 배치는 패인 수가 맞지 않으면(setLayout 이 안내) 지금 배치를 그대로 둔다
      if (layout && this.state && this.layoutName() !== layout) {
        if (layout === 'focus' || layout === 'cinema') await this.studio.enterFocus(layout, false);
        else this.setLayout(layout);
      }
    } finally {
      this.presetBusy = false;
    }
  },

  /** 라이브에 멀티라이브 상한보다 많이 담아 온 채 멀티라이브로 오면 한 번 알린다 — 고르기 단추로 바로 간다. */
  noticeViewLimit(limit) {
    // 상한 아래로 내려가야 다음에 다시 알린다 — 단독 보기를 오가며(그동안은 제한이 풀려 보인다) 거듭 뜨지 않게.
    if (limit.total <= limit.max) { this.viewLimitNoticed = false; return; }
    // 실제 멀티라이브 화면에서만 — 라이브 단독 보기 중이거나 그 화면을 나가는 길에는 띄우지 않는다.
    if (!limit.limited || this.viewLimitNoticed || this.root.hidden || !this.onMultiRoute || this.watchSlot != null) return;
    this.viewLimitNoticed = true;
    toast(`라이브에 담은 ${limit.total}개 중 ${limit.shown}개만 함께 재생해요 — 볼 채널을 고를 수 있습니다`, 6000, { label: '고르기', run: () => this.showViewPicker() });
  },

  showViewPicker() {
    if (!headerAddMode(this.state).pick) return;
    // 가득 찬 채널 추가 사이드바는 닫는다 — 시트에서 빼고 추가하면 다시 연다.
    this.addBar.close();
    openViewPicker({
      state: this.state,
      onApply: (ids) => this.run(api.multiLiveSetView(ids)),
      onSwap: (ids) => this.swapOut(ids),
      opener: this.headAdd.offsetParent ? this.headAdd : null,
    });
  },

  /** 가득 찬 멀티라이브에서 고른 채널을 빼고(닫고) 채널 추가 사이드바를 연다 — 고르기 시트의 "빼고 채널 추가". */
  async swapOut(ids) {
    for (const id of ids) {
      try {
        this.render(await api.multiLiveRemove(id));
      } catch (e) {
        toast(friendlyError(e));
        return;
      }
    }
    if (this.state.canAdd && !this.root.hidden) this.addBar.open();
  },

  // ── 채널 프리셋 (MUL-14) ─────────────────────
  /** 저장·불러오기 시트 — 모양과 규칙은 멀티채팅과 함께 쓴다(preset-sheet.js). */
  showPresets() {
    return openPresetSheet({
      kind: 'live',
      title: '멀티라이브 프리셋',
      // 둘러보느라 잠깐 연 채널(카드에서 연 라이브)은 빼고 저장한다 — 지난 구성 기억(rememberedChannels)과 같은 규칙.
      // 예전엔 그 채널까지 담겨, 프리셋을 불러오면 잠깐 본 방송도 함께 열렸다.
      ids: rememberedChannels(this.state.sessions, this.isTransient),
      layout: () => this.layoutName(),
      layoutNames: LAYOUT_NAMES,
      emptyHint: '멀티라이브에 채널을 추가하면 지금 구성을 프리셋으로 저장할 수 있습니다',
      load: (p) => this.loadPreset(p.channels, p.layout),
      opener: () => this.root?.querySelector('[data-ml-more]') || null,
    });
  },

  // ── 제안 토스트 (MUL-13) — 방송 중 팔로잉 중 아직 없는 인기 채널을 하나씩 권한다 ──
  async proposeTick() {
    const sessions = (this.state && this.state.sessions) || [];
    if (this.root.hidden || !sessions.length || !this.state.canAdd) return;
    // 가려진 창·다른 앱 사용 중·오프라인이면 받지 않는다 — 볼 사람 없는 토스트를 띄우려고 2분마다 팔로잉을 받았다.
    if (document.hidden || !document.hasFocus() || navigator.onLine === false) return;
    let lives = [];
    try { lives = await api.followingLives(false); } catch { return; }
    // 응답을 기다리는 사이에 화면을 떠났거나 채널을 더했으면 지금 상태로 다시 본다 — 예전엔 받기 전 목록으로 걸러 이미 더한 채널을
    // 권하거나 떠난 화면에서 토스트를 띄웠다(40차 T-P26).
    if (this.root.hidden || document.hidden || !this.state?.canAdd) return;
    const have = new Set((this.state.sessions || []).map((s) => s.channelId));
    const pick = lives.filter((l) => !have.has(l.channelId) && !this.proposed.has(l.channelId)).sort((a, b) => b.viewerCount - a.viewerCount)[0];
    if (!pick) return;
    this.proposed.add(pick.channelId);
    toast(`${pick.channelName} 님이 방송 중이에요 — 멀티라이브에 추가할까요?`, 8000, { label: '추가', run: () => this.add(pick.channelId) });
  },

  /** 채널(세션) 닫기 — 패인의 ×와 라이브 머리줄 칩의 ×가 같은 길을 쓴다. */
  closeSession(sessionId) {
    // 라이브 단독 보기에서 보는 채널을 닫으면 — 둘러보다 연 방송이면 보던 화면(인기·카테고리 등)으로 돌아간다(app.js).
    if (this.watchSlot != null && sessionId === this.state.watchId) { window.dispatchEvent(new CustomEvent('cview:ml-watch-close', { detail: { remove: true } })); return; }
    // [73차] 닫은 채널은 잠시 되돌릴 수 있다(사용자가 만든 구성 — confirm.js 규칙 2) — 예전엔 × 나 Delete 한 번에 되돌릴 길이 없었다.
    //   광고는 다시 보지 않고(ad: false) 조용히 다시 연다. 빈 자리(대개 닫은 그 자리)에 들어간다.
    // [74차] 닫는 중인 채널을 또 누르면(× 연타) 되돌리기 알림이 둘 생겼다 — 닫기가 끝날 때까지 같은 세션은 받지 않는다.
    this.closingIds ||= new Set();
    if (this.closingIds.has(sessionId)) return;
    const st = this.state || {};
    const s = (st.sessions || []).find((x) => x.id === sessionId);
    // 되돌릴 때 같은 자리·같은 선택으로 — 예전엔 맨 끝(작은 패인)으로 돌아오고 소리·채팅도 따라오지 않았다.
    const order = paneOrder(visibleSessions(st), st.focusMainId || st.selectedId, st.layout);
    const at = order.indexOf(sessionId);
    const wasSelected = st.selectedId === sessionId;
    const live = this.watchSlot != null; // 라이브 단독 보기 칩 — 그 상한으로(멀티뷰 상한으로 넣으면 다른 채널을 내보냈다)
    const gen = this.closeGen || 0;
    const transient = Boolean(s && this.isTransient?.(s.id, s.channelId)); // 둘러본 채널이면 되돌려도 둘러본 채널로
    this.closingIds.add(sessionId);
    this.tryRender(api.multiLiveRemove(sessionId)).then((ok) => {
      if (!ok || !s?.channelId) return;
      toast(`${s.channelName || '채널'}을(를) 닫았습니다`, 5000, { label: '되돌리기', run: () => this.undoClose(s, { at, wasSelected, live, gen, transient }) });
    }).finally(() => this.closingIds.delete(sessionId));
  },

  /**
   * [74차] 닫은 채널 되돌리기. 그사이 '모두 닫기'·프리셋·지난 구성으로 구성을 바꿨으면 하지 않는다(지난 구성 기억을 덮었다).
   * 이미 다시 열려 있으면 그대로 둔다(되돌리기가 그 채널로 선택·소리·채팅을 빼앗았다). 자리가 없으면 다른 채널을 내보내지 않고 알린다.
   */
  async undoClose(s, { at = -1, wasSelected = false, live = false, gen = 0, transient = false } = {}) {
    if ((this.closeGen || 0) !== gen) { toast('구성이 바뀌어 되돌리지 않았습니다', 2000); return; }
    const st = this.state || {};
    if ((st.sessions || []).some((x) => x.channelId === s.channelId)) return;
    if ((live ? (st.canAddLive ?? st.canAdd) : st.canAdd) === false) { toast('자리가 없어 되돌리지 못했습니다', 2500); return; }
    const add = () => this.add(s.channelId, { quiet: true, ad: false, live, select: wasSelected });
    if (!(await (transient && this.readdBrowsed ? this.readdBrowsed(s.channelId, add) : add()))) return;
    if (at < 0) return;
    const now = this.state || {};
    const back = (now.sessions || []).find((x) => x.channelId === s.channelId);
    const order = paneOrder(visibleSessions(now), now.focusMainId || now.selectedId, now.layout);
    const target = order[at];
    if (back && target && target !== back.id && order.indexOf(back.id) !== at) await this.tryRender(api.multiLiveReorder(back.id, target));
  },

  /** 지정한 채널만 남기고 나머지 열린 채널을 닫는다. */
  async closeOtherSessions(keepId) {
    const others = (this.state?.sessions || []).filter((x) => x.slot != null && x.id !== keepId);
    if (!others.length) return;
    // 지금 보는 채널이 닫힐 목록에 있으면, 남길 채널을 먼저 무대에 올린 뒤 나머지를 뺀다(무대가 비는 순간 멀티라이브로 끌려가지 않게).
    if (this.watchSlot != null && this.state.watchId !== keepId) {
      if (!(await this.tryRender(api.multiLiveWatch(keepId)))) return;
    }
    for (const o of others) {
      await this.run(api.multiLiveRemove(o.id));
    }
  },

  /** 방송이 끝난(오프라인) 열린 채널. */
  endedSessions(state = this.state) {
    // 멈춰 둔 채 다시 켜진 방송(resumeHeld)은 끝난 방송이 아니다 — '끝난 방송 모두 닫기'가 닫지 않게.
    return ((state && state.sessions) || []).filter((x) => x.slot != null && x.state && x.state.kind === 'offline' && !x.resumeHeld);
  },

  /** 끝난 방송을 모두 닫는다 — 보는 채널도 끝났으면 살아 있는 채널을 먼저 무대에 올린다(closeOtherSessions 와 같은 까닭). */
  async closeEndedSessions() {
    const ended = this.endedSessions();
    if (!ended.length) { toast('끝난 방송이 없습니다', 1500); return; }
    const watchId = this.watchSlot != null ? this.state.watchId : null;
    const watchedEnded = watchId != null && ended.some((x) => x.id === watchId);
    const alive = (this.state.sessions || []).find((x) => x.slot != null && !(x.state && x.state.kind === 'offline'));
    // 무대 옮기기가 실패하면(그사이 그 채널이 닫힘 등) 멈춘다 — 그대로 닫으면 보던 무대가 비었다.
    if (watchedEnded && alive && !(await this.tryRender(api.multiLiveWatch(alive.id)))) return;
    let closed = 0;
    for (const o of ended) {
      // 모두 끝났으면 보는 채널은 맨 끝에 단독 보기 닫기 길로(보던 화면으로 돌아간다).
      if (watchedEnded && !alive && o.id === watchId) continue;
      if (await this.tryRender(api.multiLiveRemove(o.id))) closed += 1;
    }
    if (watchedEnded && !alive) { this.closeSession(watchId); closed += 1; }
    // 실제로 닫은 수만 알린다 — 예전엔 닫기가 실패해도 끝난 방송 수 그대로 '닫았습니다'라고 했다.
    if (closed) toast(`끝난 방송 ${closed}개를 닫았습니다`, 1500);
  },

  /** 끝난 방송 패인의 '지난 다시보기' — 채널의 가장 최근 다시보기를 연다. */
  async openLastVod(sessionId, button) {
    const s = (this.state.sessions || []).find((x) => x.id === sessionId);
    if (!s || !s.channelId || isBusy(button)) return;
    setBusy(button, true);
    try {
      const res = await api.channelVods(s.channelId, 0, 1);
      const vod = ((res && (res.items || res.data)) || [])[0];
      if (vod && vod.videoNo != null) window.dispatchEvent(new CustomEvent('cview:open-vod', { detail: { videoNo: Number(vod.videoNo) } }));
      else toast('아직 다시보기가 없습니다 — 방송이 끝난 직후엔 조금 걸릴 수 있습니다', 2600);
    } catch (e) {
      toast(e.message || '다시보기를 불러오지 못했습니다');
    } finally {
      setBusy(button, false);
    }
  },

  /**
   * 채널 추가 — 카드·시청 화면의 "멀티라이브에 추가" 도 이걸 부른다. 추가됐으면 true(실패는 toast 로 알리고 false).
   * select — 추가한 패인을 곧바로 선택한다(포커스면 메인). 추가 응답과 선택 응답을 따로 그리면 새 패인이 서브 칸에
   * 나타났다가 메인으로 다시 날아가 두 번 움직였다 — 선택까지 끝난 상태 하나만 그린다(그 사이 상태 이벤트도 건너뛴다).
   * 기본은 선택하지 않는다(라이브 단독 보기·스마트 큐·둘러보기 열기는 보던 채널·선택을 그대로 둔다).
   * live — 라이브 단독 보기에 담는 추가(카드로 열기·머리줄 채널 추가)라 멀티라이브 대신 라이브 상한을 따른다.
   * replace — 자리가 없을 때 새 패인이 들어선 뒤 뺄 세션 id. strict 면 그 세션이 그사이 닫혔을 때 다른 것을 빼지 않고 그만둔다.
   */
  async add(channelId, { quiet = false, select = false, live = false, ad = true, replace = null, strict = false } = {}) {
    if (!channelId) return false;
    // 새 채널은 치트키가 없으면 치지직처럼 프리롤 광고를 그 패인 안에서 본다(이미 연 쪽에서 띄우면 ad: false).
    const present = (this.state?.sessions || []).some((x) => x.channelId === channelId);
    if (ad && !present) noteConnectorLimit();
    if (!quiet) toast('멀티라이브에 추가하는 중…', 1500);
    const hold = select ? { channelId } : null;
    if (hold) this.addHolds.add(hold);
    try {
      let state = await api.multiLiveAdd(channelId, live, replace, strict);
      const s = (state.sessions || []).find((x) => x.channelId === channelId);
      if (select && s && s.id !== state.selectedId) {
        try { state = await api.multiLiveSelect(s.id, this.keepsMain()); } catch (e) { toast(friendlyError(e)); }
      }
      if (hold) this.addHolds.delete(hold);
      this.render(state);
      if (ad && !present && s) this.playPaneAd(channelId);
      return Boolean(s);
    } catch (e) {
      if (hold) this.addHolds.delete(hold);
      toast(friendlyError(e));
      return false;
    }
  },

  /**
   * 새로 넣은 채널의 프리롤 — 그 패인 영상 영역 안에만 띄우고 다른 패인은 그대로 둔다. 광고 동안 이 패인 소리는 막고
   * 끝나면 풀린다. 패인이 닫히거나 다른 채널이 그 자리를 쓰면 그만둔다(기다리지 않는다).
   */
  playPaneAd(channelId) {
    const s = (this.state?.sessions || []).find((x) => x.channelId === channelId);
    const pane = s && [...this.panes.values()].find((p) => p.sessionId === s.id);
    if (!pane) return;
    // 설정을 읽는 동안에도 방송 소리를 막는다(playPreroll 도 곧바로 같은 일을 한다 — 켜기만 하는 값이라 두 번이어도 같다).
    pane.bridge.exec({ fn: 'setAdHold', args: [true] });
    const prep = pane.adPrep = {};
    api.settingsGet().catch(() => null).then((st) => {
      if (!pane.el.isConnected || pane.sessionId !== s.id) {
        // [54차 C] 그사이 이 플레이어를 새 방송이 다시 써 제 광고를 준비했으면 풀지 않는다 — 앞 방송의 늦은 응답이 새 광고의 음소거를 풀었다.
        if (pane.adPrep === prep) pane.bridge.exec({ fn: 'setAdHold', args: [false] });
        return;
      }
      playPreroll('live', channelId, { host: pane.el, player: pane.bridge, target: 'pane', ...this.paneAdSound(pane, st && st.player) }).catch(() => {});
    });
  },

  /**
   * 패인 광고 소리 — 설정 기본 볼륨 × 패인 배율. '음소거로 시작'(app.js applyStartMuted)이 아직 배율을 0 으로 두기 전에도
   * 광고가 소리를 내지 않게 설정을 함께 본다.
   */
  paneAdSound(pane, player = {}) {
    player = player || {};
    const base = Number.isFinite(Number(player.volumeLevel)) ? Math.max(0, Math.min(1, Number(player.volumeLevel))) : 1;
    const gain = pane.controls && Number.isFinite(pane.controls.gain) ? pane.controls.gain : 1;
    return { volume: base * gain, muted: Boolean(player.startMuted) || gain === 0 };
  },

  /**
   * 포커스 정보 칸의 추천을 눌렀다 — 자리가 있으면 메인·채팅·소리를 그대로 두고 추가하고, 가득 찼으면 물어본 뒤 메인과 바꾼다.
   * 누른 순간의 상태로 다시 정한다(그린 뒤 다른 곳에서 추가했거나 메인을 고정했을 수 있다).
   */
  async pickInfo(live, byKey) {
    const id = live.channelId;
    const act = () => {
      const others = this.addingIds().filter((x) => x !== id);
      return recommendAction(slotSummary(this.state, others), { pending: others.length > 0, pinned: this.keepsMain() });
    };
    const add = (o) => (this.onAddChannel ? this.onAddChannel(id, { quiet: true, ...o }) : this.add(id, { quiet: true, select: Boolean(o.replace), replace: o.replace, strict: Boolean(o.replace) }));
    const now = act();
    if (now.kind === 'locked') { toast(now.reason); return; }
    if (now.kind === 'add') { await add({ preserveFocus: true }); return; }
    const mainOf = () => paneOrder(visibleSessions(this.state), this.state.focusMainId || this.state.selectedId, this.state.layout)[0];
    const mainId = mainOf();
    const main = (this.state.sessions || []).find((x) => x.id === mainId);
    if (!main) return;
    const key = replaceKey(this.state, mainId);
    const name = live.channelName || id;
    const ok = await confirmDialog({
      title: '메인 방송을 교체할까요?',
      facts: [['닫을 방송', main.channelName || main.channelId], ['새 메인', name], ['소리·채팅', '새 메인으로 옮겨집니다']],
      confirmLabel: '메인 교체',
    });
    if (!ok) return;
    if (this.root.hidden || act().kind !== 'replace' || replaceKey(this.state, mainOf()) !== key) { toast('그사이 구성이 바뀌어 교체하지 않았습니다'); return; }
    await add({ replace: mainId });
    const fresh = (this.state.sessions || []).find((x) => x.channelId === id);
    if (!fresh || (this.state.sessions || []).some((x) => x.id === mainId) || this.state.focusMainId !== fresh.id) return; // 까닭은 add 가 알렸다
    toast(`메인을 ${name}(으)로 교체했습니다`, 2000);
    const at = document.activeElement;
    if (byKey && (!at || at === document.body || !at.getClientRects().length)) this.focusMainControl(fresh.id);
  },

  /** 추가하고 선택 — 포커스 배치면 메인 패인이 된다(select 가 메인으로 올린다). 메인을 고정했으면 서브 칸에서 소리·채팅만 받는다. */
  async addAndSelect(channelId) {
    return this.add(channelId, { quiet: true, select: true });
  },
};
