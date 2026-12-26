// 멀티채팅 — 프리셋: 지금 연 채널 조합(순서·보기 방식 포함)을 이름으로 저장하고 한 번에 다시 연다.
//   저장·덮어쓰기·지우기 시트는 멀티라이브와 함께 쓴다(preset-sheet.js). `this` 는 MultiChatPage — multichat.js 가 mixMethods 로 붙인다.
import { esc, toast } from './dom.js';
import { openPresetSheet, listPresets, ICON_PRESET } from './preset-sheet.js';

export { ICON_PRESET };

const LAYOUT_NAMES = { tabs: '탭', grid: '그리드', merged: '통합' };
/** 빈 화면에 바로 보일 프리셋 수 — 넘으면 '모두 보기'로 시트를 연다. */
const QUICK_MAX = 5;

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

export const presetMethods = {
  showPresets() {
    return openPresetSheet({
      kind: 'chat',
      title: '멀티채팅 프리셋',
      ids: this.channels.map((c) => c.channelId),
      layout: () => this.layout,
      layoutNames: LAYOUT_NAMES,
      emptyHint: '멀티채팅에 채널을 추가하면 지금 구성을 프리셋으로 저장할 수 있습니다',
      load: (p) => this.loadPreset(p),
      opener: () => this.root.querySelector('.mc-header [data-mc="presets"]'),
      onChange: () => this.refreshQuickPresets(),
    });
  },

  /**
   * 프리셋 열기 — 지금 구성을 그 프리셋으로 바꾼다. 둘 다에 있는 채널은 연결을 끊지 않고 그대로 두고, 없는 채널만 닫고 연다.
   * 닫은 채널이 있으면 되돌리기를, 열지 못한 채널이 있으면 다시 시도를 준다.
   */
  async loadPreset(p) {
    const before = { ids: this.channels.map((c) => c.channelId), layout: this.layout, active: this.active, colors: new Map(this.channels.map((c) => [c.channelId, c.color])) };
    const res = await this.openSet(p.channels, { layout: p.layout, name: p.name });
    if (!res) return;
    const after = this.channels.map((c) => c.channelId);
    if (before.ids.some((id) => !after.includes(id))) {
      toast(`"${p.name}" 프리셋으로 바꿨습니다`, 5000, {
        label: '되돌리기',
        run: async () => {
          // 그사이 채널을 더하거나 닫았으면 하지 않는다 — 새로 만든 구성을 덮는다(멀티라이브 undoClose 와 같다)
          if (!sameSet(this.channels.map((c) => c.channelId), after)) { toast('구성이 바뀌어 되돌리지 않았습니다', 2000); return; }
          const back = await this.openSet(before.ids, before);
          if (back) this.reportFailed(back.failed, before.ids);
        },
      });
    }
    this.reportFailed(res.failed, p.channels);
  },

  /** 열지 못한 채널을 한 번에 알린다 — 채널마다 오류를 띄우지 않는다. 다시 시도하면 원래 자리에 연다. */
  reportFailed(failed, order) {
    if (!failed.length) return;
    toast(`${failed.length}개 채널을 열지 못했습니다`, 6000, {
      label: '다시 시도',
      run: async () => { for (const id of failed) await this.add(id, false); this.arrange(order); },
    });
  },

  /**
   * 화면의 채널을 ids 로 바꾼다. 진행 중이면 다시 하지 않는다(두 구성이 섞인다). 도중에 '모두 닫기'를 누르면 멈추고 null.
   * @returns {Promise<{ failed: string[] } | null>}
   */
  async openSet(ids, { layout = null, active = null, colors = null, name = '' } = {}) {
    if (this.presetBusy) return null;
    const want = [...new Set((ids || []).filter(Boolean))].slice(0, this.maxChannels);
    if (!want.length) return null;
    this.presetBusy = true;
    // 진행 중인 추가·지난 구성 복원은 버린다 — '모두 닫기'와 같은 세대(addGen)
    const gen = this.addGen = (this.addGen || 0) + 1;
    const stale = () => gen !== this.addGen;
    this.pendingAdds?.clear();
    for (const x of [...(this.unrestored || []), ...(this.restoring || [])]) if (x?.channelId && !want.includes(x.channelId)) this.markRemoved(x.channelId);
    this.unrestored = [];
    const keep = this.active;
    // 빈 화면의 프리셋 단추로 열면 그 단추가 사라진다 — 초점을 연 채널의 칩으로 옮긴다
    const fromQuick = Boolean(document.activeElement?.closest?.('.mc-quick')) && this.root.contains(document.activeElement);
    const failed = [];
    let removed = false;
    this.opening.textContent = name ? `"${name}" 프리셋을 여는 중…` : '채널을 여는 중…';
    try {
      this.render();
      for (const c of [...this.channels]) {
        if (stale()) return null;
        if (want.includes(c.channelId)) continue;
        await this.remove(c.channelId);
        removed = true;
      }
      for (const id of want) {
        if (stale()) return null;
        if (this.channels.some((c) => c.channelId === id)) continue;
        await this.add(id, false, { color: colors?.get(id) || '', quiet: true });
        if (!stale() && !this.channels.some((c) => c.channelId === id)) failed.push(id);
      }
      if (stale()) return null;
      const next = LAYOUT_NAMES[layout] ? layout : this.layout;
      // 통합 목록은 닫은 채널의 줄이 남지 않게 다시 그린다(남은 채널의 줄은 기록에서 되살린다)
      if (next !== this.layout || (removed && next === 'merged')) this.setLayout(next);
      const has = (id) => id && this.channels.some((c) => c.channelId === id);
      this.active = [active, keep].find(has) || this.channels.find((c) => c.channelId === want.find(has))?.channelId || null;
    } finally {
      this.presetBusy = false;
      // 멈췄어도(모두 닫기) 화면은 지금 채널대로
      if (stale()) this.render();
    }
    this.arrange(want);
    // 보낼 채널이 바뀌었으면 통합 입력부도(열린 자동 완성·이모티콘·보내던 글 — focus 와 같은 뒷정리)
    if (this.active !== keep) this.onTargetChange();
    // 숨은 단추에 초점이 잠깐 남아 있기도 하다(다음 프레임에 문서로 떨어진다)
    const now = document.activeElement;
    if (fromQuick && (!now || now === document.body || this.quick.contains(now))) {
      (this.overview.querySelector('.mc-chip.active') || this.root.querySelector('.mc-header [data-mc="presets"]'))?.focus({ preventScroll: true });
    }
    return { failed };
  },

  /** 채널을 ids 순서로 놓고 그리고 저장한다 — 목록에 없는 채널(그사이 더한 것)은 뒤에 둔다. */
  arrange(ids) {
    const at = (c) => { const i = ids.indexOf(c.channelId); return i < 0 ? ids.length : i; };
    const sorted = [...this.channels].sort((a, b) => at(a) - at(b));
    if (sorted.some((c, i) => c !== this.channels[i])) {
      this.channels = sorted;
      // 문서에서 옮기면 그 안 목록의 스크롤 자리가 지워진다(move 와 같다)
      const lists = [...this.panesBox.querySelectorAll('.chat-list')].map((l) => [l, l.scrollTop]);
      this.panesBox.append(...sorted.map((c) => c.el));
      for (const [l, top] of lists) l.scrollTop = top;
      this.overviewSig = null;
    }
    this.render();
    this.persist();
    this.onChannelsChanged?.();
  },

  // ── 빈 화면의 프리셋 단추 — 저장한 구성을 시트 없이 바로 연다 ──
  /** 채널이 없을 때 한 번 받아 보인다(render 가 부른다). 받지 못하면 숨긴 채 둔다 — 시트가 까닭을 알린다. */
  async refreshQuickPresets() {
    if (this.channels.length) { this.quickFresh = false; return; }
    this.quickFresh = true;
    const seq = this.quickSeq = (this.quickSeq || 0) + 1;
    let list = [];
    try { list = await listPresets('chat'); } catch { /* 숨긴다 */ }
    if (seq !== this.quickSeq) return;
    this.quickPresets = list;
    const more = list.length - QUICK_MAX;
    const html = list.length ? `<span class="mc-quick-label">저장한 프리셋</span><div class="mc-quick-list">${list.slice(0, QUICK_MAX).map((p) => `<button type="button" class="btn" data-mc-preset="${esc(p.id)}" title="${esc(p.name)}" aria-label="${esc(`${p.name} 프리셋 열기, 채널 ${p.channels.length}개`)}"><span class="mc-quick-name">${esc(p.name)}</span><span class="mc-quick-n">${p.channels.length}개</span></button>`).join('')}${more > 0 ? `<button type="button" class="btn ghost" data-mc="presets">모두 보기</button>` : ''}</div>` : '';
    if (html === this.quickHtml) return;
    this.quickHtml = html;
    const hadFocus = this.quick.contains(document.activeElement);
    this.quick.hidden = !html;
    this.quick.innerHTML = html;
    if (hadFocus) this.root.querySelector('.mc-header [data-mc="presets"]')?.focus({ preventScroll: true });
  },
};
