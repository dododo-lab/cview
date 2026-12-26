// 멀티라이브 패인 재생 컨트롤 — ⚙ 메뉴 그리기: 화질 머리·항목(자동·지금 N p), 지연 프리셋, 다시 그린 뒤 초점 되돌리기, 화질 고르기.
// 예전엔 PaneControls(ml-pane-controls.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 PaneControls 다 — ml-pane-controls.js 가 `mixMethods(PaneControls, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { esc, toast } from './dom.js';
import { codecTagHtml, USER_AUTO_LEVEL_CMD, manualLevelCmd } from './viewer-controls.js';
import { EQ_SUPPORTED } from './player-tools.js';
import { keepMenuItemInView } from './ml-pane-controls-menu.js';

/** 지연 프리셋 — settings.js 의 플레이어 '지연 프리셋'과 같은 값·이름. */
const LATENCY_PRESETS = [['matchWeb', '웹과 같게'], ['webSync', '웹 동기'], ['default', '표준'], ['ultraLow', '초저지연'], ['custom', '직접 조정']];

// 다시 그린 메뉴에서 같은 항목으로 초점을 되돌릴 때 보는 속성
const FOCUS_KEYS = ['data-mp', 'data-level', 'data-rate', 'data-preset', 'data-sharpness', 'data-key', 'data-adj', 'data-eq-band', 'data-eq-preamp', 'data-eq-preset'];

export const gearMethods = {
  renderGear() {
    const focusSel = this.focusedItemSelector();
    const lat = Number.isFinite(this.latency) && this.latency > 0 ? `${this.latency.toFixed(1)}초` : '—';
    this.gearMenu.innerHTML = `
      ${this.gearLevelsHtml()}
      <div class="ml-menu-sep"></div>
      <div class="ml-menu-head">지연 <span>${lat}</span></div>
      <button class="ml-menu-item" role="menuitem" data-mp="live"><span>라이브로 이동 (따라잡기)</span></button>
      ${this.stage ? this.latencyMenuHtml() : ''}
      ${this.stage ? this.playMenuHtml() : ''}
      ${this.sharpnessMenuHtml()}
      ${this.pictureMenuHtml()}
      ${this.stage ? this.stageToolsHtml() : ''}
      ${this.stage && EQ_SUPPORTED ? this.eqMenuHtml() : ''}`;
    this.gearMenu.classList.toggle('ml-stage-tools', this.stage);
    // 열린 채 다시 그리면(화질 목록·설정이 늦게 옴) 키보드 초점이 body 로 떨어졌다 — 같은 항목으로 되돌린다.
    const back = focusSel && this.gearMenu.querySelector(focusSel);
    if (back) { back.focus({ preventScroll: true }); keepMenuItemInView(this.gearMenu, back); }
  },

  /** [54차 C] 열린 ⚙ 의 화질 머리·항목만 새로 쓴다 — 지연·색 보정·이퀄라이저 노드는 그대로 둔다. */
  syncGearLevels() {
    const shown = this.gearLevelsShown;
    const html = this.gearLevelsHtml();
    if (html === shown) return;
    const head = this.gearMenu.firstElementChild;
    const old = [...this.gearMenu.querySelectorAll(':scope > .ml-level')];
    if (!head || !head.classList.contains('ml-menu-head') || !old.length) { this.renderGear(); return; }
    const focusSel = this.focusedItemSelector();
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    head.before(tpl.content);
    head.remove();
    for (const n of old) n.remove();
    this.fitMenu(); // 화질이 늘어 칸 안에서 잘리면 띄운다
    if (focusSel && !this.gearMenu.contains(document.activeElement)) {
      const back = this.gearMenu.querySelector(focusSel) || this.gearMenu.querySelector('.ml-level'); // 고르던 화질이 사라졌으면 '자동'으로
      back?.focus({ preventScroll: true });
      keepMenuItemInView(this.gearMenu, back);
    }
  },

  /** ⚙ 의 화질 머리와 항목(자동·레벨들). */
  gearLevelsHtml() {
    const items = [{ index: -1, label: '자동' }, ...this.levels];
    const v = this.video;
    // 직접 고른 화질은 고른 높이로(바꾼 직후 영상은 아직 앞 화질이다)
    const chosen = this.manualIndex >= 0 ? this.levels.find((l) => l.index === this.manualIndex) : null;
    const height = (chosen && chosen.height) || (v && v.videoHeight);
    // 머리에 지금 코덱까지(1080p · HEVC / 1080p · H.264) — 같은 1080p 라도 무엇으로 받는지 보인다.
    const codec = this.currentCodec(chosen);
    // 자동이면 지금 받는 화질을 '자동' 옆에(29차, 시청 화면 화질 메뉴와 같게).
    const autoNow = this.manualIndex < 0 && this.levels.length ? ((v && v.videoHeight) || 0) : 0;
    this.gearAutoNow = autoNow;
    const html = `<div class="ml-menu-head">화질${height ? ` <span>${height}p${codec ? ` · ${esc(codec)}` : ''}</span>` : ''}</div>
      ${items.map((o) => `<button class="ml-menu-item ml-level${o.index === this.manualIndex ? ' active' : ''}" role="menuitemradio" aria-checked="${o.index === this.manualIndex}" data-mp="level" data-level="${o.index}"${o.index < 0 && autoNow ? ` aria-label="자동, 지금 ${autoNow}p"` : ''}><span>${esc(o.label)}${o.index < 0 && autoNow ? `<span class="ml-level-now" aria-hidden="true">지금 ${autoNow}p</span>` : ''}</span>${codecTagHtml(o.codec)}</button>`).join('')}`;
    this.gearLevelsShown = html;
    return html;
  },

  /** 지연 프리셋 — 보면서 바로(설정 › 플레이어 와 같은 값). 직접 조정은 지금 그 값일 때만 보인다. */
  latencyMenuHtml() {
    const cur = (this.playerSettings && this.playerSettings.latencyPreset) || 'matchWeb';
    const list = LATENCY_PRESETS.filter(([v]) => v !== 'custom' || cur === 'custom');
    return list.map(([v, label]) => `<button class="ml-menu-item${v === cur ? ' active' : ''}" role="menuitemradio" aria-checked="${v === cur}" data-mp="latency" data-preset="${v}" data-keep-open><span>${label}</span></button>`).join('');
  },

  chooseLatency(preset) {
    if (!LATENCY_PRESETS.some(([v]) => v === preset)) return;
    const prev = (this.playerSettings && this.playerSettings.latencyPreset) || 'matchWeb';
    if (prev === preset) return;
    this.savePatch({ latencyPreset: preset });
    const label = LATENCY_PRESETS.find(([v]) => v === preset)[1];
    this.hooks.flash?.(`지연: ${label}`);
    // '웹과 같게'는 재생 문서 설정이 달라 다음 재생부터 온전히 적용된다(그 밖의 프리셋은 바로).
    if (prev === 'matchWeb' || preset === 'matchWeb') toast(`지연을 '${label}'(으)로 — 채널을 다시 열면 온전히 적용됩니다`, 3200);
  },

  /** 열린 ⚙ 의 '자동' 항목 옆 '지금 N p' 만 고친다. */
  syncAutoNow(h) {
    const item = this.gearMenu.querySelector('.ml-level[data-level="-1"]');
    if (!item) return;
    this.gearAutoNow = h;
    let span = item.querySelector('.ml-level-now');
    if (!span) {
      span = document.createElement('span');
      span.className = 'ml-level-now';
      span.setAttribute('aria-hidden', 'true');
      item.firstElementChild.append(span);
    }
    span.textContent = `지금 ${h}p`;
    item.setAttribute('aria-label', `자동, 지금 ${h}p`);
  },

  focusedItemSelector() {
    const a = document.activeElement;
    if (!a || !this.gearMenu.contains(a)) return null;
    const parts = FOCUS_KEYS.filter((k) => a.hasAttribute(k)).map((k) => `[${k}="${CSS.escape(a.getAttribute(k))}"]`);
    return parts.length ? parts.join('') : null;
  },

  chooseLevel(index) {
    this.closeMenus();
    if (this.stage) {
      this.bridge.call('pickSingleLiveLevel', index);
    } else if (index < 0) {
      // 자동 — 매니저가 건 패인 화질 상한(applyAdaptiveLevelCap)은 그대로 둔다.
      this.bridge.run(USER_AUTO_LEVEL_CMD);
    } else {
      this.bridge.run(manualLevelCmd(index));
    }
    this.manualIndex = index;
    setTimeout(() => this.bridge.call('getLevels'), 600);
  },
};
