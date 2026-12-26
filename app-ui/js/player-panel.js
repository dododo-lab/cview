// 플레이어 고급 패널(⚙) — 원본 PlayerAdvancedSettingsView / MLEqualizerTab / MLVideoTab.
// PLY-04 재생 속도, PLY-05 고급 패널(재생·화면·이퀄라이저·도구 탭), PLY-06 이퀄라이저(프리셋·프리앰프·10밴드),
// PLY-07 색 보정(밝기·대비·채도·색조·감마)·선명도(예전 선명한 화면 + 업스케일, sharpness.js)·자동 밝기·색 보정, PLY-08 화면 비율 강제,
// PLY-10 녹화 시작·중지(MediaRecorder 조각 → Rust 파일). 값은 플레이어 설정에 저장하고 새 재생마다 다시 건다.
import { api } from './api.js';
import { esc, toast, hideWithExit, keepFocus, rangeFillStyle } from './dom.js';
import { kbd, REVEAL_LABEL, saveDirPath } from './platform.js';
import {
  SHARPNESS_LEVELS, SHARPNESS_HELP, ENLARGED_ONLY_LABEL, ENLARGED_ONLY_HELP,
  sharpnessState, sharpnessReady, sharpnessArgs, setSharpness, sharpnessNote,
} from './sharpness.js';
import { RATES, RATE_NOTE, EQ_SUPPORTED, EQ_FREQS, freqLabel, loadEqPresets, loadPlayerSettings, savePlayerSettings, applyPlayerTools, eqOnPatch } from './player-tools.js';
import { friendlyError } from './cards.js';
import { recGapNote, isRecordShortcut } from './live-record.js';

// 다른 모듈·검사가 예전처럼 여기서 가져갈 수 있게 다시 내보낸다.
export { EQ_SUPPORTED, freqLabel, recGapNote, isRecordShortcut };
// [33차] 시청 화면이 숨은 동안 녹화 상태 확인은 2초 틱 5번에 한 번(10초).
const REC_HIDDEN_EVERY = 5;

const ADJUST = [
  ['videoBrightness', '밝기', 0.5, 1.5, 0.01, 1],
  ['videoContrast', '대비', 0.5, 1.5, 0.01, 1],
  ['videoSaturation', '채도', 0, 2, 0.01, 1],
  ['videoHue', '색조', -180, 180, 1, 0],
  ['videoGamma', '감마', 0.5, 1.5, 0.01, 1],
];

export class PlayerPanel {
  /** @param {import('./viewer.js').Viewer} viewer */
  constructor(viewer) {
    this.viewer = viewer;
    this.player = viewer.player;
    this.tab = 'play';
    this.settings = null;
    this.freqs = EQ_FREQS;
    this.presets = [];
    this.recording = null; // { id, bytes }
    this.rate = 1;

    const reload = viewer.root.querySelector('#reload');
    reload.insertAdjacentHTML('beforebegin', `
      <button class="icon-btn rec-btn" id="ctl-record" title="${kbd('녹화 시작 (⌥⌘R)')}" aria-label="녹화 시작"><span class="rec-dot"></span></button>
      <button class="icon-btn" id="ctl-panel" title="플레이어 설정" aria-label="플레이어 설정" aria-haspopup="dialog" aria-expanded="false" aria-controls="viewer-player-panel"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/></svg></button>`);
    this.recButton = viewer.root.querySelector('#ctl-record');
    this.el = document.createElement('div');
    this.el.className = 'player-panel';
    this.el.id = 'viewer-player-panel';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', '플레이어 설정');
    // [55차 A] 탭 줄 ←/→/Home/End 는 onTabKey 하나가 받는다 — 공용 bindTabKeys 도 같은 키에 .click() 해 본문을 두 번 다시 그렸다.
    this.el.hidden = true;
    viewer.root.querySelector('.player-stage').append(this.el);

    this.panelButton = viewer.root.querySelector('#ctl-panel');
    this.panelButton.addEventListener('click', (e) => { e.stopPropagation(); this.toggle(); });
    // ⚙ 단추의 펼침 상태(30차) — 예전엔 aria-expanded 가 없어 패널이 열렸는지 낭독되지 않았다. 어느 길로 닫혀도(바깥 누르기·Esc·
    // 화질 메뉴·⋯ 메뉴·시청 화면 닫기) 숨김을 보고 맞춘다.
    new MutationObserver(() => this.panelButton.setAttribute('aria-expanded', String(!this.el.hidden)))
      .observe(this.el, { attributes: true, attributeFilter: ['hidden'] });
    this.recButton.addEventListener('click', () => this.toggleRecording());
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('keydown', (e) => this.onTabKey(e));
    this.el.addEventListener('input', (e) => this.onInput(e));
    this.el.addEventListener('change', (e) => this.onChange(e));
    document.addEventListener('pointerdown', (e) => {
      if (this.el.contains(e.target) || e.target.closest?.('#ctl-panel')) return;
      this.cancelPending(); // 응답을 기다리던 열기도 바깥 누르기로 취소(38차 D03)
      if (!this.el.hidden) hideWithExit(this.el);
    });
    document.addEventListener('keydown', (e) => {
      // 숨긴 시청 화면(다른 메뉴로 옮겨 재생만 이어지는 중)에서는 녹화를 켜고 끄지 않는다 — 보이지 않는 곳에서 녹화가 시작됐다.
      if (isRecordShortcut(e) && viewer.isPlaying && !viewer.root.hidden) { e.preventDefault(); this.toggleRecording(); }
    });
    this.player.onMessage((type, data) => this.onPlayerMessage(type, data));
    this.sharpMsg = null;
    // 선명도는 전역 — 다른 화면(멀티라이브 ⚙·설정)에서 바꿔도 이 시청 화면에 바로 다시 건다.
    window.addEventListener('cview:sharpness', () => {
      this.applySharpness();
      this.syncSharpness();
    });
    // macOS 웹뷰는 이퀄라이저를 쓸 수 없다(EQ_SUPPORTED) — 프리셋 목록을 받지 않는다.
    if (EQ_SUPPORTED) loadEqPresets().then(({ freqs, presets }) => { this.freqs = freqs; this.presets = presets; });
  }

  async loadSettings() {
    this.settings = await loadPlayerSettings();
    return this.settings;
  }

  /**
   * 새 재생이 시작되면 저장된 보정·이퀄라이저·비율을 다시 건다.
   * 비율·자동 밝기·색 보정·픽셀 확대·이퀄라이저는 라이브 단독 보기 패인과 같은 함수(player-tools.js)로 건다.
   * 선명도(sharpness.js)는 확대(업스케일)를 허용해 건다 — 시청 화면은 늘 한 화면을 크게 본다.
   */
  async applySaved(cached = null) {
    const p = cached || await this.loadSettings();
    this.player.call('applyVideoAdjust', {
      enabled: Boolean(p.videoAdjustEnabled), brightness: p.videoBrightness, contrast: p.videoContrast,
      saturation: p.videoSaturation, hue: p.videoHue, gamma: p.videoGamma,
    });
    applyPlayerTools(this.player, p);
    await sharpnessReady();
    this.applySharpness();
    if (this.rate !== 1) this.player.call('setRate', this.rate);
  }

  /** 1배속으로 — 새 재생·LIVE(따라잡기). 열린 '재생' 탭의 배속 단추도 맞춘다 — 예전엔 1.5x 에 불이 켜진 채 남아, 다시 누르면 아무 일이 없었다. */
  resetRate() {
    if (this.rate === 1) return;
    this.rate = 1;
    if (!this.el.hidden && this.tab === 'play') this.render();
  }

  /** 배속을 건다 — '재생' 탭 단추와 단축키(<·>, viewer-controls stepRate)가 같이 쓴다. 열린 '재생' 탭의 단추도 맞춘다. */
  setRate(rate) {
    this.rate = rate;
    this.player.call('setRate', rate);
    this.viewer.controls.flash(`${rate}배속`);
    if (!this.el.hidden && this.tab === 'play') this.render();
  }

  /** 이 시청 화면 플레이어에 선명도를 건다(확대 허용). */
  applySharpness() {
    this.player.call('setSharpness', ...sharpnessArgs(true));
  }

  /** 선명도 묶음만 제자리에서 맞춘다 — 통째로 다시 그리면 키보드로 누른 단추의 초점이 사라진다. */
  syncSharpness() {
    if (this.el.hidden || this.tab !== 'video') return;
    const s = sharpnessState();
    for (const b of this.el.querySelectorAll('.pp-sharp [data-sharpness]')) {
      const on = Number(b.dataset.sharpness) === s.level;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
    const chk = this.el.querySelector('[data-pp="sharpnessEnlarged"]');
    if (chk) {
      chk.checked = s.enlargedOnly;
      chk.disabled = !s.level;
      chk.closest('.pp-row')?.classList.toggle('disabled', !s.level);
    }
    const note = this.el.querySelector('.pp-sharpness-note');
    if (note) note.textContent = sharpnessNote(this.sharpMsg);
  }

  /** '화면' 탭의 선명도 묶음 — 멀티라이브 ⚙ 와 같은 이름·같은 값. */
  sharpnessHtml() {
    const s = sharpnessState();
    return `
        <div class="pp-row"><span title="${esc(SHARPNESS_HELP)}">선명도</span><div class="segmented pp-sharp" role="group" aria-label="선명도">${SHARPNESS_LEVELS.map((l) => `<button class="seg${l.value === s.level ? ' active' : ''}" data-sharpness="${l.value}" aria-pressed="${l.value === s.level}" title="${esc(l.help)}">${l.label}</button>`).join('')}</div></div>
        <p class="pp-note pp-sharpness-note">${esc(sharpnessNote(this.sharpMsg))}</p>
        <label class="pp-row${s.level ? '' : ' disabled'}" title="${esc(ENLARGED_ONLY_HELP)}"><span>${ENLARGED_ONLY_LABEL}</span><span class="toggle"><input type="checkbox" data-pp="sharpnessEnlarged" ${s.enlargedOnly ? 'checked' : ''} ${s.level ? '' : 'disabled'}><span></span></span></label>
        <p class="pp-note">선명한 화면과 업스케일을 합쳤습니다 — 모든 라이브 화면에 함께 적용됩니다</p>`;
  }

  async save(patch) {
    try {
      this.settings = await savePlayerSettings(patch);
    } catch (e) { toast(friendlyError(e)); }
  }

  /**
   * 설정 응답을 기다리는 ⚙ 열기를 버린다 — 화질·⋯ 메뉴를 열 때, 시청 화면을 숨기거나 닫을 때 그 자리에서 부른다(38차 D03, PR #215
   * 리뷰: 응답 시점 상태만 보면 그 사이 메뉴를 열었다 닫거나 숨겼다 돌아온 것을 못 잡아 늦은 응답이 패널을 열었다).
   */
  cancelPending() {
    this.pendingOpen = 0;
  }

  toggle() {
    if (!this.el.hidden) {
      const inside = this.el.contains(document.activeElement);
      hideWithExit(this.el);
      if (inside) this.panelButton?.focus({ preventScroll: true });
      return;
    }
    if (EQ_SUPPORTED && !this.presets.length) {
      loadEqPresets().then(({ freqs, presets }) => {
        this.freqs = freqs;
        this.presets = presets;
        if (!this.el.hidden && this.tab === 'eq') this.render();
      }).catch(() => {});
    }
    // [38차 D03] 응답을 기다리는 중에 ⚙ 를 다시 누르면 앞 요청은 버리고 이 누름으로 새로 연다(아래 seq) — 두 응답이 모두 패널을
    // 열지 않고, 다시 누른 것이 취소로만 쓰여 한 번 더 눌러야 하는 일도 없다.
    // 화질 메뉴·⋯ 메뉴와 한 번에 하나만 — 단추들이 stopPropagation 이라 바깥 누르기로는 서로 닫히지 않아 셋이 겹쳐 열렸다.
    this.viewer.controls?.closeQualityMenu();
    this.viewer.topbar?.closeMenu();
    // 키보드로 열면 고른 탭으로 초점을 옮긴다 — 패널은 무대 맨 끝에 붙어 있어 Tab 으로는 아래 막대 단추를 다 지나야 닿았다.
    const keyboard = this.panelButton.matches(':focus-visible');
    const seq = this.openSeq = (this.openSeq || 0) + 1;
    this.pendingOpen = seq;
    const channel = this.viewer.channelId;
    this.loadSettings().then(() => {
      if (this.pendingOpen !== seq) return;
      this.pendingOpen = 0;
      // 기다리는 동안 화질·⋯ 메뉴를 열었거나 시청 화면을 숨기거나 닫았으면 cancelPending 이 이미 버렸다. 아래는 그 길을 거치지 않는
      // 변화(다른 경로로 열린 메뉴·숨김·다른 방송)에 대한 마지막 확인.
      const otherMenu = this.viewer.controls?.qualityMenu && !this.viewer.controls.qualityMenu.hidden;
      if (otherMenu || this.viewer.topbar?.isOpen || this.viewer.root.hidden || this.viewer.channelId !== channel) return;
      this.render();
      this.el.hidden = false;
      if (keyboard) this.el.querySelector('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    });
  }

  /** 다시 그려도 누른 탭·칸에 초점을 남긴다 — 통째로 innerHTML 을 바꿔 초점이 body 로 떨어졌다(감사 UX-H15). */
  render() {
    keepFocus(this.el, () => this.paint());
  }

  paint() {
    const p = this.settings || {};
    const tabs = [['play', '재생'], ['video', '화면'], ['eq', '이퀄라이저'], ['tools', '도구']];
    let body = '';
    if (this.tab === 'play') {
      body = `
        <div class="pp-row"><span title="단축키 &lt; · &gt; 로 한 칸씩">재생 속도</span><div class="segmented" role="group" aria-label="재생 속도">${RATES.map((r) => `<button class="seg${r === this.rate ? ' active' : ''}" data-rate="${r}" aria-pressed="${r === this.rate}">${r}x</button>`).join('')}</div></div>
        <p class="pp-note">${RATE_NOTE}</p>
        <label class="pp-row"><span>화면 꽉 채우기(비율 무시)</span><span class="toggle"><input type="checkbox" data-pp="aspect" ${p.aspectRatio === 'fill' ? 'checked' : ''}><span></span></span></label>`;
    } else if (this.tab === 'video') {
      body = `
        ${this.sharpnessHtml()}
        <label class="pp-row"><span>자동 밝기·색 보정</span><span class="toggle"><input type="checkbox" data-pp="autoPictureEnhancement" ${p.autoPictureEnhancement ? 'checked' : ''}><span></span></span></label>
        <label class="pp-row" title="확대할 때 픽셀을 부드럽게 하지 않습니다 — 선명도가 처리하는 동안에는 보이지 않습니다"><span>픽셀 그대로 확대</span><span class="toggle"><input type="checkbox" data-pp="sharpPixelScaling" ${p.sharpPixelScaling ? 'checked' : ''}><span></span></span></label>
        <label class="pp-row"><span>색 보정</span><span class="toggle"><input type="checkbox" data-pp="videoAdjustEnabled" ${p.videoAdjustEnabled ? 'checked' : ''}><span></span></span></label>
        ${ADJUST.map(([k, label, min, max, step, def]) => `
          <label class="pp-row slider"><span>${label}</span><input type="range" class="air-range" ${rangeFillStyle(p[k] ?? def, min, max)} min="${min}" max="${max}" step="${step}" value="${esc(p[k] ?? def)}" data-adjust="${k}" ${p.videoAdjustEnabled ? '' : 'disabled'}><output>${esc(p[k] ?? def)}</output></label>`).join('')}
        <button class="link-btn" data-pp-reset="video">보정 초기화</button>`;
    } else if (this.tab === 'eq') {
      const bands = p.equalizerBands && p.equalizerBands.length === 10 ? p.equalizerBands : new Array(10).fill(0);
      const on = Boolean(p.equalizerPreset) && EQ_SUPPORTED;
      body = `
        ${EQ_SUPPORTED ? '' : '<p class="pp-note warn">macOS 웹뷰는 라이브 영상의 오디오를 이퀄라이저로 넘기지 않아 지금은 쓸 수 없습니다. 켜면 소리가 끊기기 때문에 막아 두었어요.</p>'}
        <label class="pp-row${EQ_SUPPORTED ? '' : ' disabled'}"><span>이퀄라이저</span><span class="toggle"><input type="checkbox" data-pp="eq" ${on ? 'checked' : ''} ${EQ_SUPPORTED ? '' : 'disabled'}><span></span></span></label>
        <div class="pp-row"><span>프리셋</span><select class="select" data-eq-preset aria-label="이퀄라이저 프리셋" ${on ? '' : 'disabled'}>
          ${this.presets.map((pr) => `<option value="${esc(pr.name)}" ${pr.name === p.equalizerPreset ? 'selected' : ''}>${esc(pr.name)}</option>`).join('')}
          ${p.equalizerPreset && !this.presets.some((pr) => pr.name === p.equalizerPreset) ? `<option selected>${esc(p.equalizerPreset)}</option>` : ''}
        </select></div>
        <label class="pp-row slider"><span>프리앰프</span><input type="range" class="air-range" ${rangeFillStyle(p.equalizerPreAmp || 0, -12, 12)} min="-12" max="12" step="0.5" value="${esc(p.equalizerPreAmp || 0)}" data-eq-preamp ${on ? '' : 'disabled'}><output>${esc(p.equalizerPreAmp || 0)}dB</output></label>
        <div class="eq-bands">${bands.map((g, i) => `
          <label class="eq-band"><output>${g > 0 ? '+' : ''}${g}</output><input type="range" min="-12" max="12" step="0.5" value="${g}" data-eq-band="${i}" ${on ? '' : 'disabled'} orient="vertical"><span>${freqLabel(this.freqs[i])}</span></label>`).join('')}</div>`;
    } else {
      body = `
        <div class="pp-tools">
          <button class="btn${this.recording ? ' active' : ''}" data-tool="record"><span class="rec-dot" aria-hidden="true"></span><span>${this.recording ? '녹화 중지' : '녹화 시작'}</span></button>
          <button class="btn" data-tool="shot">스크린샷</button>
          <button class="btn" data-tool="bookmark">북마크</button>
          <button class="btn" data-tool="alert-pos">후원 알림 위치 조정</button>
        </div>
        <p class="pp-note">녹화는 ${esc(saveDirPath('recording'))}, 스크린샷은 설정한 폴더에 저장됩니다.</p>`;
    }
    this.el.innerHTML = `
      <div class="pp-head"><div class="segmented" role="tablist" aria-label="플레이어 설정">${tabs.map(([id, l]) => `<button class="seg${this.tab === id ? ' active' : ''}" data-pp-tab="${id}" id="pp-tab-${id}" role="tab" aria-controls="pp-panel" aria-selected="${this.tab === id}" tabindex="${this.tab === id ? 0 : -1}">${l}</button>`).join('')}</div></div>
      <div class="pp-body" id="pp-panel" role="tabpanel" aria-labelledby="pp-tab-${this.tab}">${body}</div>`;
  }

  /**
   * 탭을 고른다 — 다시 그리면 탭 단추가 새것으로 바뀌어(keepFocus 는 data-pp-tab 을 모른다) 초점이 body 로 떨어졌다.
   * 탭에 초점이 있었으면 새 탭 단추로 옮긴다(40차 T-D07).
   */
  selectTab(id, focus = false) {
    this.tab = id;
    this.render();
    if (focus) this.el.querySelector(`[data-pp-tab="${id}"]`)?.focus({ preventScroll: true });
  }

  /** ←/→·Home/End 로 탭 사이를 옮기고, Esc 로 패널을 닫는다(전체 화면 중에도). */
  onTabKey(e) {
    if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      hideWithExit(this.el);
      this.panelButton?.focus({ preventScroll: true });
      return;
    }
    const tab = e.target.closest?.('[data-pp-tab]');
    if (!tab || e.metaKey || e.ctrlKey || e.altKey) return;
    const ids = [...this.el.querySelectorAll('[data-pp-tab]')].map((b) => b.dataset.ppTab);
    const i = ids.indexOf(tab.dataset.ppTab);
    const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: ids.length - 1 }[e.key];
    if (j === undefined) return;
    e.preventDefault();
    e.stopPropagation(); // 시청 화면 ←/→(되감기)로 가지 않게
    this.selectTab(ids[(j + ids.length) % ids.length], true);
  }

  onClick(e) {
    const t = e.target.closest('[data-pp-tab]');
    if (t) { this.selectTab(t.dataset.ppTab, document.activeElement === t); return; }
    const sh = e.target.closest('[data-sharpness]');
    if (sh) {
      const level = Number(sh.dataset.sharpness);
      if (level !== sharpnessState().level) setSharpness(level);
      return;
    }
    const r = e.target.closest('[data-rate]');
    if (r) { this.setRate(Number(r.dataset.rate)); return; }
    const reset = e.target.closest('[data-pp-reset]');
    if (reset) {
      const patch = { videoBrightness: 1, videoContrast: 1, videoSaturation: 1, videoHue: 0, videoGamma: 1 };
      this.save(patch).then(() => { this.applySaved(this.settings); this.render(); });
      return;
    }
    const tool = e.target.closest('[data-tool]');
    if (tool) {
      if (tool.dataset.tool === 'record') this.toggleRecording();
      if (tool.dataset.tool === 'shot') this.viewer.controls.screenshot();
      if (tool.dataset.tool === 'bookmark') this.viewer.controls.bookmark();
      if (tool.dataset.tool === 'alert-pos') {
        const inside = this.el.contains(document.activeElement);
        hideWithExit(this.el);
        if (inside) this.panelButton?.focus({ preventScroll: true });
        this.viewer.extras.startAlertPositioning();
      }
    }
  }

  onInput(e) {
    const t = e.target;
    const out = t.parentElement.querySelector('output');
    if (t.dataset.adjust) {
      if (out) out.textContent = t.value;
      const p = { ...this.settings, [t.dataset.adjust]: Number(t.value) };
      this.player.call('applyVideoAdjust', { enabled: true, brightness: p.videoBrightness, contrast: p.videoContrast, saturation: p.videoSaturation, hue: p.videoHue, gamma: p.videoGamma });
    } else if (t.dataset.eqBand !== undefined) {
      const v = Number(t.value);
      if (out) out.textContent = `${v > 0 ? '+' : ''}${v}`;
      this.player.call('setEqualizerBand', Number(t.dataset.eqBand), v);
    } else if (t.dataset.eqPreamp !== undefined) {
      if (out) out.textContent = `${t.value}dB`;
      this.player.call('setEqualizerPreAmp', Number(t.value));
    }
  }

  async onChange(e) {
    const t = e.target;
    if (t.dataset.adjust) { await this.save({ [t.dataset.adjust]: Number(t.value) }); return; }
    if (t.dataset.eqBand !== undefined) {
      const bands = [...this.el.querySelectorAll('[data-eq-band]')].map((x) => Number(x.value));
      await this.save({ equalizerBands: bands, equalizerPreset: '사용자 지정' });
      return;
    }
    if (t.dataset.eqPreamp !== undefined) { await this.save({ equalizerPreAmp: Number(t.value) }); return; }
    if (t.dataset.eqPreset !== undefined) {
      const pr = this.presets.find((x) => x.name === t.value);
      if (!pr) return;
      await this.save({ equalizerPreset: pr.name, equalizerBands: pr.gains, equalizerPreAmp: pr.preAmp });
      if (EQ_SUPPORTED) this.player.call('setEqualizerEnabled', true, pr.gains, pr.preAmp);
      this.render();
      return;
    }
    const key = t.dataset.pp;
    if (!key) return;
    if (key === 'eq') {
      if (t.checked) {
        const patch = eqOnPatch(this.settings, this.presets);
        await this.save(patch);
        this.player.call('setEqualizerEnabled', true, patch.equalizerBands, this.settings.equalizerPreAmp || 0);
      } else {
        await this.save({ equalizerPreset: null });
        this.player.call('setEqualizerEnabled', false);
      }
      this.render();
      return;
    }
    if (key === 'sharpnessEnlarged') {
      const s = sharpnessState();
      if (s.level) setSharpness(s.level, t.checked);
      return;
    }
    if (key === 'aspect') {
      await this.save({ aspectRatio: t.checked ? 'fill' : null });
      this.player.call('setForcedAspectRatio', t.checked);
      return;
    }
    await this.save({ [key]: t.checked });
    await this.applySaved(this.settings);
    if (key === 'videoAdjustEnabled') this.render();
  }

  // ── 녹화 (PLY-10) — 원본 스트림 조각을 Rust 가 받아 쓴다(WKWebView 에는 captureStream 이 없다) ──

  async toggleRecording() {
    if (!this.viewer.isPlaying) return;
    // 시작·정지를 기다리는 동안 다시 누른 것은 버린다 — 예전엔 정지를 두 번 누르면 둘째 호출이 '녹화된 내용이 없습니다'로
    // 저장 위치 알림을 덮었고, 시작을 두 번 누르면 녹화는 시작됐는데 '이미 녹화 중입니다' 오류가 떴다.
    if (this.recBusy) return;
    this.recBusy = true;
    try {
      await this.toggleRecordingNow();
    } finally {
      this.recBusy = false;
    }
  }

  async toggleRecordingNow() {
    try {
      if (this.recording) {
        const st = await api.playerRecordStop();
        this.recording = null;
        this.setRecUi(false);
        clearInterval(this.recTimer);
        if (st.path && st.bytes > 0) {
          const mb = (st.bytes / 1048576).toFixed(1);
          toast(`녹화를 저장했습니다 (${mb}MB${recGapNote(st)}) — ${st.path}`, 6000, { label: REVEAL_LABEL, run: () => api.revealPath(st.path) });
        } else {
          toast('녹화된 내용이 없습니다');
        }
        return;
      }
      const channel = this.viewer.channelId;
      const st = await api.playerRecordStart();
      this.recording = st;
      // [57차] 시작 응답을 기다리는 사이 화면을 닫았거나 다른 방송을 열었으면 — 닫기·열기의 녹화 마무리(resetRecording)는 아직
      //   녹화가 없어 건너뛰었다. 예전엔 늦은 응답이 빨간 점·상태 확인을 띄우고, 저장된 파일은 위치 안내 없이 끝났다. 바로 끝내고 알린다.
      if (!this.viewer.isPlaying || this.viewer.channelId !== channel) { await this.resetRecording(); return; }
      this.setRecUi(true);
      this.viewer.controls.flash('녹화 시작');
      clearInterval(this.recTimer);
      let hiddenTicks = 0;
      this.recTimer = setInterval(async () => {
        // [33차] 시청 화면이 숨었으면(다른 메뉴·창 가림 — 녹화를 걸어 두고 다른 일을 하는 긴 녹화) 단추 글(경과·용량)은 보이지
        //   않는다. 멈춤(디스크 가득 등) 확인만 10초마다 한다 — 예전엔 숨은 내내 2초마다 IPC(시간당 1,800번 → 360번).
        if (this.viewer.root.hidden || document.hidden) { if (++hiddenTicks % REC_HIDDEN_EVERY) return; } else hiddenTicks = 0;
        try {
          const s = await api.playerRecordStatus();
          // [39차 B-PLAY02] 응답을 기다리는 사이 이 녹화가 끝나고 새 녹화가 시작됐으면 늦은 응답이다 — 예전엔 앞 녹화의
          //   'recording:false' 가 새 녹화의 표시와 타이머를 지웠고, error 까지 있으면 새 녹화를 멈췄다.
          if (this.recording !== st) return;
          if (!s.recording) {
            clearInterval(this.recTimer);
            this.recording = null;
            this.setRecUi(false);
            // 쓰기 오류(디스크 가득 등)로 멈췄으면 알리고 거기까지 쓴 파일을 마무리한다 — 예전엔 아무 말 없이 꺼졌다.
            if (s.error) await this.reportRecordingFailure(s.error);
            // 방송이 끝나(ENDLIST) 스스로 마쳤으면 저장 완료로 알린다(39차 B-PLAY05 — 예전엔 '녹화가 중단됐습니다'였다).
            else if (s.ended) await this.reportRecordingEnded();
            return;
          }
          const sec = Math.round((Date.now() - (s.startedAt || Date.now())) / 1000);
          this.recButton.title = `녹화 중 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')} · ${(s.bytes / 1048576).toFixed(1)}MB${recGapNote(s)} — 눌러서 중지`;
        } catch { /* 무시 */ }
      }, 2000);
    } catch (e) {
      toast(friendlyError(e));
    }
  }

  async onPlayerMessage(type, data) {
    if (type === 'playStarted') { this.resetRate(); this.applySaved(); return; }
    if (type === 'sharpness') {
      this.sharpMsg = data;
      const note = this.el.querySelector('.pp-sharpness-note');
      if (note) note.textContent = sharpnessNote(data);
      return;
    }
    if (type === 'equalizer' && data && data.ok === false) toast('이퀄라이저를 켤 수 없습니다 — 이 방송은 오디오 처리를 쓸 수 없습니다');
  }

  /** 시청 화면을 닫을 때 — 녹화 표시·상태 확인 타이머를 바로 거둔다(예전엔 2초 확인을 기다려 빨간 점이 남았다).
   *  녹화 중이었으면 중지 단추처럼 끝내고(확장자 맞추기) 저장 위치를 알린다 — 예전엔 아무 안내 없이 끝났다. */
  async resetRecording() {
    clearInterval(this.recTimer);
    if (!this.recording) return;
    this.recording = null;
    this.setRecUi(false);
    try {
      const st = await api.playerRecordStop();
      if (st.path && st.bytes > 0) {
        const mb = (st.bytes / 1048576).toFixed(1);
        toast(`녹화를 저장했습니다 (${mb}MB${recGapNote(st)}) — ${st.path}`, 6000, { label: REVEAL_LABEL, run: () => api.revealPath(st.path) });
      }
    } catch { /* 재생 정지가 녹화도 끝낸다 */ }
  }

  /** 방송이 끝나 녹화가 스스로 마쳤을 때 — 중지 단추처럼 마무리(확장자 맞추기)하고 저장 위치를 알린다. */
  async reportRecordingEnded() {
    let st = null;
    try { st = await api.playerRecordStop(); } catch { /* 아래 안내만 */ }
    if (st?.path && st.bytes > 0) {
      toast(`방송이 끝나 녹화를 저장했습니다 (${(st.bytes / 1048576).toFixed(1)}MB${recGapNote(st)}) — ${st.path}`, 6000, { label: REVEAL_LABEL, run: () => api.revealPath(st.path) });
    } else {
      toast('방송이 끝났습니다 — 녹화된 내용이 없습니다');
    }
  }

  /** 녹화가 쓰기 오류로 멈췄을 때 — 마무리(확장자 맞추기)하고 이유와 저장된 부분을 알린다. */
  async reportRecordingFailure(reason) {
    let st = null;
    try { st = await api.playerRecordStop(); } catch { /* 이유만 알린다 */ }
    const saved = st?.path && st.bytes > 0 ? ` — 여기까지 저장됨 (${(st.bytes / 1048576).toFixed(1)}MB${recGapNote(st)}): ${st.path}` : '';
    toast(`녹화가 중단됐습니다 · ${reason}${saved}`, 8000, st?.path && st.bytes > 0 ? { label: REVEAL_LABEL, run: () => api.revealPath(st.path) } : undefined);
  }

  setRecUi(on) {
    this.recButton.classList.toggle('recording', on);
    // 아래 막대가 숨어도 녹화 중인 걸 알 수 있게 무대 왼쪽 위에 늘 작은 표시(app.css .player-stage.recording)
    this.recButton.closest('.player-stage')?.classList.toggle('recording', on);
    this.recButton.title = kbd(on ? '녹화 중지 (⌥⌘R)' : '녹화 시작 (⌥⌘R)');
    // 낭독 이름도 — 예전엔 '녹화'로 굳어 녹화 중인지, 누르면 멈추는지 알 수 없었다.
    this.recButton.setAttribute('aria-label', on ? '녹화 중지' : '녹화 시작');
    if (!this.el.hidden && this.tab === 'tools') this.render();
  }
}
