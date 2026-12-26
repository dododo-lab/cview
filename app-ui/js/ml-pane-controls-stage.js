// 멀티라이브 패인 재생 컨트롤 — 라이브 단독 보기 무대 패인의 재생 도구(배속·화면 꽉 채우기·자동 보정·픽셀 확대·이퀄라이저)와
// 모든 패인 ⚙ 의 선명도(전역, sharpness.js). 예전엔 PaneControls(ml-pane-controls.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 PaneControls 다 — ml-pane-controls.js 가 `mixMethods(PaneControls, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { esc, toast } from './dom.js';
import { friendlyError } from './cards.js';
import { setLiveRole } from './background-saver.js';
import {
  SHARPNESS_LEVELS, SHARPNESS_HELP, ENLARGED_ONLY_LABEL, ENLARGED_ONLY_HELP,
  sharpnessState, sharpnessArgs, setSharpness, sharpnessNote, sharpnessShort,
} from './sharpness.js';
import {
  RATES, RATE_NOTE, EQ_SUPPORTED, freqLabel, loadEqPresets, loadPlayerSettings, savePlayerSettings,
  applyPlayerTools, clearPlayerTools, eqWanted, eqBands, eqOnPatch,
} from './player-tools.js';

// 단독 보기 ⚙ 의 전역 플레이어 설정 스위치 — [설정 키, 이름, 설명]
const STAGE_TOOLS = [
  ['autoPictureEnhancement', '자동 밝기·색 보정', '어둡거나 뿌연 장면의 밝기·대비·채도를 천천히 맞춥니다'],
  ['sharpPixelScaling', '픽셀 그대로 확대', '확대할 때 픽셀을 부드럽게 하지 않습니다 — 선명도가 처리하는 동안에는 보이지 않습니다'],
];
const GLOBAL_NOTE = '플레이어 설정 — 시청 화면과 단독 보기에 함께 적용';

export const stageMethods = {
  // ── 단독 보기 무대 — 배속·화면 비율·자동 보정/업스케일·이퀄라이저(예전 시청 화면 고급 패널과 같은 설정) ──

  /** multilive.render 가 매번 부른다 — 무대에 오르면 저장된 도구를 걸고, 내려오면 되돌린다. */
  setStage(on, focusMain = false) {
    const stage = Boolean(on);
    setLiveRole(this.bridge.iframe, stage ? 'single' : focusMain ? 'focus' : '');
    if (this.stage === stage) return;
    this.stage = stage;
    // 무대에 오르고 내릴 때 패인 크기·자리가 크게 바뀐다 — 열린 메뉴는 닫는다(항목도 달라진다).
    if (this.menuOpen) this.closeMenus();
    this.syncFullscreenButton();
    if (this.recovery) this.sync(this.audible); // 무대에서만 쓰는 '다시 연결'·'이어 보기' 단추
    this.applySharpness(); // 무대는 확대를 허용하고, 그리드는 윤곽만(선명도 자체는 끄지 않는다)
    if (!stage) {
      if (this.rate !== 1) this.normalRate(); // 지연 따라잡기(1.03)는 그리드에서도 그대로 둔다
      clearPlayerTools(this.bridge, { eq: this.eqApplied });
      this.eqApplied = false;
      return;
    }
    this.applyTools(); // 앞서 읽은 값이 있으면 바로
    this.refreshSettings();
  },

  /** 전역 플레이어 설정을 다시 읽어 건다(무대에 오를 때·⚙ 를 열 때). */
  async refreshSettings() {
    // 새로 읽을 때마다 순번을 올린다 — 무대를 오가며 두 번 읽으면 늦게 온 앞 응답이 새 응답을 덮었다(40차 T-P24).
    const seq = ++this.settingsSeq;
    const [p] = await Promise.all([loadPlayerSettings(), EQ_SUPPORTED ? this.loadEq() : null]);
    // 읽는 사이 무대에서 내려왔거나 메뉴에서 값을 바꿨으면 그 값을 덮지 않는다.
    if (!this.stage || seq !== this.settingsSeq) return;
    const changed = JSON.stringify(p) !== JSON.stringify(this.playerSettings);
    this.playerSettings = p;
    if (!changed) return;
    this.applyTools();
    if (!this.gearMenu.hidden) this.renderGear();
  },

  async loadEq() {
    this.eq = await loadEqPresets();
  },

  /** 저장된 도구를 이 패인 플레이어에 건다(무대일 때만). 플레이어 문서가 아직이면 ready 에서 다시 온다. */
  applyTools() {
    if (!this.stage || !this.playerSettings) return;
    const p = this.playerSettings;
    const eqOn = applyPlayerTools(this.bridge, p);
    if (!eqOn && this.eqApplied) this.bridge.call('setEqualizerEnabled', false);
    this.eqApplied = eqOn && this.bridge.ready;
  },

  /** 메뉴에서 바꾼 값 — 바로 걸고 저장한다(저장 응답을 기다리면 스위치가 늦게 바뀐다). */
  async savePatch(patch) {
    this.settingsSeq += 1;
    this.playerSettings = { ...(this.playerSettings || {}), ...patch };
    this.applyTools();
    if (!this.gearMenu.hidden) this.renderGear();
    const seq = this.settingsSeq;
    try {
      const saved = await savePlayerSettings(patch);
      if (seq === this.settingsSeq && this.stage) this.playerSettings = saved;
    } catch (e) {
      toast(friendlyError(e));
    }
  },

  setRate(rate) {
    if (!RATES.includes(rate)) return;
    this.rate = rate;
    this.bridge.call('setRate', rate);
    this.hooks.flash?.(`${rate}배속`);
  },

  toggleTool(key) {
    const p = this.playerSettings || {};
    if (key === 'aspectRatio') this.savePatch({ aspectRatio: p.aspectRatio === 'fill' ? null : 'fill' });
    else if (STAGE_TOOLS.some(([k]) => k === key)) this.savePatch({ [key]: !p[key] });
  },

  toggleEq() {
    if (!EQ_SUPPORTED) return;
    const p = this.playerSettings || {};
    this.savePatch(eqWanted(p) ? { equalizerPreset: null } : eqOnPatch(p, this.eq.presets));
  },

  playMenuHtml() {
    const p = this.playerSettings || {};
    const fill = p.aspectRatio === 'fill';
    return `
      <div class="ml-menu-sep"></div>
      <div class="ml-menu-head" title="${esc(RATE_NOTE)}">재생 속도 <span>${this.rate}x</span></div>
      <div class="ml-rate-row" role="group" aria-label="재생 속도">${RATES.map((r) => `<button class="ml-menu-item ml-rate${r === this.rate ? ' active' : ''}" role="menuitemradio" aria-checked="${r === this.rate}" data-mp="rate" data-rate="${r}" aria-label="${r}배속">${r}x</button>`).join('')}</div>
      <p class="ml-menu-note">라이브로 이동하면 1배속으로 돌아갑니다</p>
      <button class="ml-menu-item ml-check" role="menuitemcheckbox" aria-checked="${fill}" data-mp="tool" data-key="aspectRatio" data-keep-open title="${esc(GLOBAL_NOTE)}"><span>화면 꽉 채우기(비율 무시)</span><span class="ml-switch${fill ? ' on' : ''}"></span></button>`;
  },

  stageToolsHtml() {
    const p = this.playerSettings || {};
    return `
      <div class="ml-menu-sep"></div>
      <div class="ml-menu-head" title="${esc(GLOBAL_NOTE)}">화면 도구 <span>플레이어 설정</span></div>${STAGE_TOOLS.map(([key, label, help]) => `
      <button class="ml-menu-item ml-check" role="menuitemcheckbox" aria-checked="${Boolean(p[key])}" data-mp="tool" data-key="${key}" data-keep-open title="${esc(`${help} · ${GLOBAL_NOTE}`)}"><span>${label}</span><span class="ml-switch${p[key] ? ' on' : ''}"></span></button>`).join('')}`;
  },

  /** 10밴드 이퀄라이저 — Windows(WebView2)에서만. 꺼져 있으면 스위치만(꺼진 슬라이더는 초점을 받지 못해 화살표 이동이 막힌다). */
  eqMenuHtml() {
    const p = this.playerSettings || {};
    const on = eqWanted(p);
    const head = `
      <div class="ml-menu-sep"></div>
      <div class="ml-menu-head">이퀄라이저</div>
      <button class="ml-menu-item ml-check" role="menuitemcheckbox" aria-checked="${on}" data-mp="eq" data-keep-open title="${esc(GLOBAL_NOTE)}"><span>이퀄라이저</span><span class="ml-switch${on ? ' on' : ''}"></span></button>`;
    if (!on) return head;
    const { freqs, presets } = this.eq;
    const bands = eqBands(p, presets);
    const pre = Number(p.equalizerPreAmp) || 0;
    const known = presets.some((pr) => pr.name === p.equalizerPreset);
    return `${head}
      <label class="ml-adjust-row ml-eq-row" data-keep-open><span>프리셋</span>
        <select data-eq-preset aria-label="이퀄라이저 프리셋">
          ${presets.map((pr) => `<option value="${esc(pr.name)}"${pr.name === p.equalizerPreset ? ' selected' : ''}>${esc(pr.name)}</option>`).join('')}
          ${known ? '' : `<option selected>${esc(p.equalizerPreset)}</option>`}
        </select></label>
      <label class="ml-adjust-row ml-eq-row" data-keep-open><span>프리앰프</span>
        <input type="range" data-eq-preamp min="-12" max="12" step="0.5" value="${pre}" aria-label="프리앰프">
        <output>${pre}dB</output></label>
      <div class="ml-eq-bands" data-keep-open>${bands.map((g, i) => `
        <label class="ml-eq-band"><output>${g > 0 ? '+' : ''}${g}</output><input type="range" min="-12" max="12" step="0.5" value="${g}" data-eq-band="${i}" aria-label="${freqLabel(freqs[i])}Hz"><span>${freqLabel(freqs[i])}</span></label>`).join('')}</div>`;
  },

  /** 이퀄라이저 슬라이더를 끄는 동안 — 바로 듣게 걸기만 하고 저장은 놓을 때(change). */
  onEqInput(t) {
    const out = t.parentElement.querySelector('output');
    const v = Number(t.value);
    if (t.dataset.eqBand !== undefined) {
      if (out) out.textContent = `${v > 0 ? '+' : ''}${v}`;
      this.bridge.call('setEqualizerBand', Number(t.dataset.eqBand), v);
    } else if (t.dataset.eqPreamp !== undefined) {
      if (out) out.textContent = `${v}dB`;
      this.bridge.call('setEqualizerPreAmp', v);
    }
  },

  onMenuChange(e) {
    const t = e.target;
    if (!this.stage || !EQ_SUPPORTED || !t.closest) return;
    if (t.dataset.eqBand !== undefined) {
      const bands = [...this.gearMenu.querySelectorAll('[data-eq-band]')].map((x) => Number(x.value));
      this.savePatch({ equalizerBands: bands, equalizerPreset: '사용자 지정' });
    } else if (t.dataset.eqPreamp !== undefined) {
      this.savePatch({ equalizerPreAmp: Number(t.value) });
    } else if (t.dataset.eqPreset !== undefined) {
      const pr = this.eq.presets.find((x) => x.name === t.value);
      if (pr) this.savePatch({ equalizerPreset: pr.name, equalizerBands: pr.gains, equalizerPreAmp: pr.preAmp });
    }
  },

  // ── 선명도(전역, sharpness.js) — 예전 '선명한 화면'·'업스케일'을 합친 하나 ──

  /** 이 패인 플레이어에 선명도를 건다 — 무대 패인만 확대 허용. 준비된 문서에 같은 값을 이미 보냈으면 건너뛴다. */
  applySharpness(force = false) {
    const args = sharpnessArgs(this.stage);
    const key = JSON.stringify(args);
    if (!force && key === this.sharpSent) return;
    if (!this.bridge.ready) { this.sharpSent = null; return; } // 문서가 준비되면 ready 에서 다시 온다
    this.bridge.call('setSharpness', ...args);
    this.sharpSent = key;
  },

  chooseSharpness(level) {
    if (!Number.isInteger(level) || level < 0 || level > 3) return;
    const s = sharpnessState();
    if (s.level === level) return;
    setSharpness(level, s.enlargedOnly);
    const name = SHARPNESS_LEVELS[level].label;
    toast(`선명도 '${name}' — 모든 라이브 화면에 적용했습니다`, 1500);
  },

  toggleEnlargedOnly() {
    const s = sharpnessState();
    if (!s.level) return; // 끔이면 쓸 일이 없다(aria-disabled)
    setSharpness(s.level, !s.enlargedOnly);
  },

  sharpnessMenuHtml() {
    const s = sharpnessState();
    const off = !s.level;
    return `
      <div class="ml-menu-sep"></div>
      <div class="ml-menu-head" title="${esc(SHARPNESS_HELP)}">선명도 <span>모든 라이브 화면</span></div>
      <div class="ml-rate-row ml-sharp-row" role="group" aria-label="선명도">${SHARPNESS_LEVELS.map((l) => `<button class="ml-menu-item ml-sharp${l.value === s.level ? ' active' : ''}" role="menuitemradio" aria-checked="${l.value === s.level}" data-mp="sharpness" data-sharpness="${l.value}" data-keep-open aria-label="선명도 ${l.label}" title="${esc(l.help)}">${l.label}</button>`).join('')}</div>
      <button class="ml-menu-item ml-check${off ? ' is-disabled' : ''}" role="menuitemcheckbox" aria-checked="${s.enlargedOnly}" aria-disabled="${off}" data-mp="sharpness-enlarged" data-keep-open title="${esc(ENLARGED_ONLY_HELP)}"><span>${ENLARGED_ONLY_LABEL}</span><span class="ml-switch${s.enlargedOnly ? ' on' : ''}"></span></button>
      <p class="ml-menu-note ml-sharpness-note">${esc(sharpnessNote(this.sharpMsg))}</p>`;
  },

  /** 상태 줄만 고친다(메뉴를 다시 그리지 않아 초점이 그대로다). */
  syncSharpnessNote() {
    const note = this.gearMenu.querySelector('.ml-sharpness-note');
    const text = sharpnessNote(this.sharpMsg);
    if (note && note.textContent !== text) note.textContent = text;
    this.syncGearTitle();
  },

  /** ⚙ 단추 title — 열지 않아도 지금 선명도가 무엇을 하는지 보인다. */
  syncGearTitle() {
    const btn = this.el.querySelector('.ml-pane-bar [data-mp="gear"]');
    if (!btn) return;
    const title = `재생 설정 — 화질·지연·선명도 (선명도: ${sharpnessShort(this.sharpMsg)})`;
    if (btn.title !== title) btn.title = title;
  },
};
