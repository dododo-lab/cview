// 멀티라이브 패인 재생 컨트롤 — 채널마다 기억하는 것: 색 보정(밝기·대비·채도, picture.js)과 패인 볼륨 배율(소리 단추·휠·슬라이더).
// 예전엔 PaneControls(ml-pane-controls.js) 안에 있던 메서드 묶음과 채널별 볼륨 저장소다(모듈 분할) — channelGain·rememberGain 은
//   ml-pane-controls.js 가 다시 내보낸다. `this` 는 PaneControls 다 — ml-pane-controls.js 가 `mixMethods(PaneControls, …)` 로 붙인다(mixin.js).
import { wheelVolumeSteps } from './viewer-controls.js';
import { ADJUST_RANGES, applyPicture, pictureFor, setPicture } from './picture.js';

/** 채널별 볼륨 배율 — { channelId: 0~1 }. 100%(기본)는 지우고, 오래된 것부터 300개까지만 둔다. */
const VOLUME_KEY = 'cview.volume.byChannel';
function readVolumes() {
  try {
    const v = JSON.parse(localStorage.getItem(VOLUME_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}
export function channelGain(channelId) {
  const g = readVolumes()[channelId];
  return typeof g === 'number' && g > 0 && g <= 1 ? g : null;
}
export function rememberGain(channelId, gain) {
  const map = readVolumes();
  delete map[channelId]; // 맨 뒤로(가장 최근)
  if (gain > 0 && gain < 0.995) map[channelId] = Math.round(gain * 100) / 100;
  const keys = Object.keys(map);
  for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete map[k];
  try { localStorage.setItem(VOLUME_KEY, JSON.stringify(map)); } catch { /* 이번 실행만 */ }
}

/** 소리 단추로 끈 패인을 끄기 전 크기(없으면 100%)로 되돌린다 — 소리 단추·다시 고르기(unmuteIfTemp)가 같이 쓴다. */
function restoreGain(pc) {
  const g = pc.lastGain > 0 ? pc.lastGain : 1;
  pc.tempMuted = false;
  pc.range.value = String(Math.round(g * 100));
  pc.setGain(g);
}

export const adjustMethods = {
  // ── 색 보정(밝기·대비·채도) — 채널마다 기억(picture.js) ──

  pictureMenuHtml() {
    if (!this.channelId) return '';
    const p = pictureFor(this.channelId);
    const sliders = ADJUST_RANGES.map(([key, label, min, max, step]) => `
      <label class="ml-adjust-row" data-keep-open><span>${label}</span>
        <input type="range" data-adj="${key}" min="${min}" max="${max}" step="${step}" value="${p[key]}" aria-label="${label}">
        <output>${Math.round(p[key] * 100)}%</output></label>`).join('');
    return `
      <div class="ml-menu-sep"></div>
      <div class="ml-menu-head">색 보정 <span>이 채널</span></div>
      ${sliders}
      <button class="ml-menu-item" data-mp="adjust-reset" data-keep-open><span>보정 기본값</span></button>`;
  },

  /** 이 패인에 지금 채널을 알린다 — 바뀌면 그 채널의 색 보정을 건다. */
  setChannel(channelId) {
    if (this.channelId === channelId) return;
    this.channelId = channelId || null;
    this.applyPicture();
    // 채널마다 맞춰 둔 볼륨 — 방송마다 소리 크기가 달라 매번 다시 맞췄다. 들리게 만들지는 않는다(선택이 정한다).
    const g = this.channelId ? channelGain(this.channelId) : null;
    if (g != null && g !== this.gain) {
      this.gain = g;
      this.range.value = String(Math.round(g * 100));
      this.syncRangeFill();
      this.patchVolume();
    }
  },

  /** 사용자가 슬라이더·휠로 맞춘 볼륨을 이 채널 몫으로 기억한다(잠깐 멈춘 뒤 한 번). 0(음소거)은 기억하지 않는다. */
  noteUserGain() {
    this.tempMuted = false;
    const id = this.channelId;
    if (!id) return;
    clearTimeout(this.gainSaveTimer);
    // 지금 값으로 — 400ms 안에 슬롯을 다른 채널이 이어받으면 새 채널 배율이 앞 채널 몫으로 저장됐다(40차 T-P25).
    const gain = this.gain;
    this.gainSaveTimer = setTimeout(() => { if (gain > 0) rememberGain(id, gain); }, 400);
  },

  applyPicture() {
    if (this.channelId) applyPicture(this.bridge, pictureFor(this.channelId));
  },

  onAdjustInput(e) {
    if (this.stage && e.target.matches?.('[data-eq-band], [data-eq-preamp]')) { this.onEqInput(e.target); return; }
    const input = e.target.closest('[data-adj]');
    if (!input || !this.channelId) return;
    const value = Number(input.value);
    setPicture(this.channelId, { [input.dataset.adj]: value });
    const out = input.parentElement.querySelector('output');
    if (out) out.textContent = `${Math.round(value * 100)}%`;
    this.applyPicture();
  },

  // ── 패인 볼륨(배율) ───────────────────────

  /** 페이지의 setVolume 을 감싸 Rust 가 정한 0/1 에 패인 배율을 곱한다. */
  patchVolume() {
    let w;
    try { w = this.bridge.iframe.contentWindow; } catch { return; }
    if (!w || typeof w.setVolume !== 'function') return;
    if (!w.__cviewPaneGain) {
      // 치지직처럼 무대는 테마와 상관없이 검정. [55차 C] 새 문서에 한 번만 — 볼륨을 바꿀 때마다 같은 값을 문서 루트에 다시 썼다(감사 1719-P03).
      w.setStageBackgroundColor?.('#000');
      const original = w.setVolume;
      w.__cviewPaneGain = { original, raw: w.video ? w.video.volume : 1 };
      w.setVolume = (v) => {
        w.__cviewPaneGain.raw = v;
        original(v * this.gain);
      };
    }
    w.__cviewPaneGain.original(w.__cviewPaneGain.raw * this.gain);
  },

  /**
   * 소리 버튼 — 소리 나는 패인이면 끄고(배율 0), 볼륨 0 이면 이전 값으로 되돌려 켠다. 처리했으면 true.
   * 예전엔 하나만 듣기 모드에서 이 버튼이 "이 패인 선택"뿐이라, 이미 들리는 패인을 눌러도 아무 일이 없었다.
   */
  toggleMute() {
    if (this.gain === 0) {
      restoreGain(this);
      return true;
    }
    if (!this.audible) return false;
    this.lastGain = this.gain;
    this.tempMuted = true;
    this.range.value = '0';
    this.setGain(0);
    return true;
  },

  /** 잠시 소리 단추로 꺼 둔 패인을 다시 고를 때 원래 크기로 되돌린다(슬라이더로 0 에 둔 경우는 그대로). */
  unmuteIfTemp() {
    if (!this.tempMuted || this.gain !== 0) return;
    restoreGain(this);
  },

  /**
   * 패인(영상 위 포함) 휠 — 이미 소리 나는 패인의 볼륨만 ±5.
   * 들리지 않는 패인 위에서는 아무것도 하지 않는다 — 트랙패드로 스치기만 해도 setGain → makeAudible → 선택으로
   * 소리·채팅·포커스 메인이 한꺼번에 바뀌었다. 선택은 클릭으로만 한다.
   * reveal — 영상 위 조작 막대를 깨운다. 믹서에서 굴린 휠은 영상을 덮지 않게 끈다.
   */
  onWheel(e, reveal = true) {
    if (e.target.closest && e.target.closest('.ml-pane-menu, .sheet-scrim')) return;
    // [63차] ⌃휠·트랙패드 핀치(Chromium·WebView2 는 ⌃휠로 보낸다)는 볼륨이 아니다 — 패인 위에서 핀치하면 볼륨이 바뀌었다.
    //   막기만 한다(앱 화면 크기는 ⌘=/⌘- 가 맡는다).
    if (e.ctrlKey) { e.preventDefault(); return; }
    if (!this.audible) return;
    e.preventDefault();
    // 휠 이벤트마다 ±5 가 아니라 칸·모인 거리만큼(viewer-controls wheelVolumeSteps) — 예전엔 macOS 트랙패드 한 번 쓸기(관성 포함
    // 수십 이벤트)에 볼륨이 0↔100% 로 튀었다. 저장은 noteUserGain 이 잠잠해진 뒤(400ms) 한 번만, IPC 는 없다.
    const steps = wheelVolumeSteps(this.wheelAcc ??= { sum: 0, at: 0 }, e);
    if (!steps) return;
    const next = Math.min(100, Math.max(0, Number(this.range.value) + steps * 5));
    if (String(next) === this.range.value) return;
    this.range.value = String(next);
    this.setGain(next / 100);
    this.noteUserGain();
    if (!reveal) return;
    this.volumeReveal.peek();
    this.wake();
  },

  hookWheel() {
    try {
      const doc = this.bridge.iframe.contentDocument;
      if (!doc || doc.__cviewPaneWheel) return;
      doc.__cviewPaneWheel = true;
      doc.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    } catch { /* 준비 전 */ }
  },

  setGain(gain) {
    this.gain = Math.max(0, Math.min(1, gain));
    this.syncRangeFill();
    if (this.gain > 0 && !this.audible) this.hooks.makeAudible();
    this.patchVolume();
    this.sync(this.audible || this.gain > 0);
    this.hooks.onGainChange?.();
  },

  syncRangeFill() {
    this.range.style.setProperty('--fill', `${this.range.value}%`);
  },
};
