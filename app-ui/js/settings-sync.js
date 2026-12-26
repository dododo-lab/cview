// 설정 — 값 바꾸기(onChange)·다른 곳에서 바뀐 값 맞추기(외관·도메인·지연·선명도·채팅·네트워크 프리셋)·채널별 알림 저장·TTS 들어 보기
//   (SettingsPage 메서드 묶음). 2026-12-08 settings.js 에서 옮겼다(내용 그대로). mixMethods(SettingsPage, syncMethods) 로 클래스에 붙는다.
import { api } from './api.js';
import { esc, toast, syncRangeFill } from './dom.js';
import { setStreamAlertsEnabled } from './donations.js';
import { chatPrefs, updateChatPrefs } from './chat-prefs.js';
import { speakText, ttsText } from './chat-extras.js';
import { setThumbPreviewEnabled } from './hover-preview.js';
import { sharpnessState, setSharpness } from './sharpness.js';
import { AUTO_INSTALL, SCHEMA, CHANNEL_NOTIFY_KEYS, radioTabIndex, APPEARANCE_SETTLE_MS, LATENCY_KNOBS, NETWORK_PRESETS, netPresetHelp } from './settings-schema.js';
import { friendlyError } from './cards.js';

export const syncMethods = {
  /**
   * 채팅 글자 크기·줄 간격·배경 강도 슬라이더는 끄는 동안에도 채팅에 바로 입힌다(잠깐 멈출 때마다) — 예전엔 놓아야(change)
   * 바뀌어, 맞는 크기를 찾으려면 여러 번 놓아 봐야 했다. 놓을 때의 change 가 마지막 값을 한 번 더 저장한다.
   */
  previewChatRange(el) {
    const key = el.dataset.chat;
    const bg = el.dataset.chatBg === 'strength';
    if (!bg && key !== 'fontSize' && key !== 'lineSpacing') return;
    clearTimeout(this.chatRangeTimer);
    this.chatRangeTimer = setTimeout(() => {
      if (!el.isConnected) return;
      if (bg) updateChatPrefs({ background: { mode: 'neutral', ...(chatPrefs().background || {}), strength: Number(el.value) } }); // 세기는 늘 이 값(기본값을 두면 tsc 가 겹친 키로 본다)
      else updateChatPrefs({ [key]: Number(el.value) });
    }, 80);
  },

  /** 채팅 설정 칸(토글·선택·슬라이더·낱말/사용자 목록)을 지금 설정에 맞춘다 — 조작 중인 슬라이더와 초점이 든 목록은 그대로. */
  syncChatControls() {
    if (!this.body.querySelector('[data-g="chat"]')) return;
    const t = document.createElement('template');
    t.innerHTML = this.chatHtml();
    const active = document.activeElement;
    for (const fresh of t.content.querySelectorAll('[data-chat], [data-chat-str], [data-chat-bg]')) {
      const attr = ['data-chat', 'data-chat-str', 'data-chat-bg'].find((x) => fresh.hasAttribute(x));
      const live = this.body.querySelector(`[${attr}="${CSS.escape(fresh.getAttribute(attr))}"]`);
      if (!live || (live === active && live.type === 'range')) continue;
      if (live.type === 'checkbox') { live.checked = fresh.hasAttribute('checked'); live.disabled = fresh.hasAttribute('disabled'); continue; }
      if (live.tagName === 'SELECT') {
        const pick = fresh.querySelector('option[selected]') || fresh.querySelector('option');
        if (pick && [...live.options].some((o) => o.value === pick.value)) live.value = pick.value;
        continue;
      }
      const v = fresh.getAttribute('value');
      if (v == null || live.value === v) continue;
      live.value = v;
      const out = live.type === 'range' && live.parentElement.querySelector('output');
      if (out) out.textContent = fresh.parentElement.querySelector('output')?.textContent ?? v;
      if (live.dataset.pct) live.setAttribute('aria-valuetext', fresh.getAttribute('aria-valuetext') || v);
    }
    const freshLists = t.content.querySelectorAll('.word-list');
    const liveLists = this.body.querySelectorAll('[data-g="chat"] .word-list');
    if (freshLists.length !== liveLists.length) return;
    liveLists.forEach((el, i) => {
      if (el.contains(active) || el.innerHTML === freshLists[i].innerHTML) return;
      el.innerHTML = freshLists[i].innerHTML;
    });
  },

  /** 네트워크 프리셋 줄(단추·설명)을 this.settings 에 맞춘다 — 다시 그리지 않아 초점·쓰던 칸은 그대로. */
  syncNetPreset() {
    const known = NETWORK_PRESETS.some(([v]) => v === this.settings.networkPreset);
    this.body.querySelectorAll('[data-net-preset]').forEach((b, i) => {
      const on = b.dataset.netPreset === this.settings.networkPreset;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = radioTabIndex(on, i, known);
    });
    const help = this.body.querySelector('[data-net-preset]')?.closest('.setting')?.querySelector('.setting-label small');
    if (help) help.textContent = netPresetHelp(this.settings);
  },

  /** 채널별 알림 토글 저장 — 저장 직전에 다시 읽어 그 사이 다른 창·채널 화면에서 바꾼 채널을 덮지 않는다. */
  async changeChannelNotify(target) {
    const row = target.closest('[data-cn-id]');
    if (!row) return;
    const id = row.dataset.cnId;
    const k = target.dataset.cnKey;
    const on = target.checked;
    try {
      const fresh = { ...((await api.settingsGet()).channelNotifications?.settings || {}) };
      const base = fresh[id] || this.settings.channelNotifications?.settings?.[id]
        || { channelId: id, channelName: row.dataset.cnName, notifyOnLive: true, notifyOnCategoryChange: true, notifyOnTitleChange: true };
      const nextEntry = { ...base, channelId: id, [k]: on };
      if (CHANNEL_NOTIFY_KEYS.every(([ck]) => nextEntry[ck] !== false)) delete fresh[id];
      else fresh[id] = nextEntry;
      this.settings = await api.settingsUpdate('channelNotifications', { settings: fresh });
      const saved = this.settings.channelNotifications?.settings?.[id]?.[k];
      if (typeof saved === 'boolean' && saved !== on) target.checked = saved;
      toast('설정을 저장했습니다', 1200);
    } catch (er) {
      target.checked = !on;
      toast(friendlyError(er));
    }
  },

  /** '기본으로' — 그 채널 줄을 지운다(셋 다 켠 기본값을 따른다). 저장 직전에 다시 읽는다. */
  async resetChannelNotify(b) {
    const row = b.closest('[data-cn-id]');
    if (!row) return;
    const id = row.dataset.cnId;
    // disabled 대신 aria-disabled — 누른 단추가 초점을 잃지 않아 다시 그린 뒤 다음 줄로 초점을 옮길 수 있다.
    if (b.getAttribute('aria-disabled') === 'true') return;
    b.setAttribute('aria-disabled', 'true');
    try {
      const fresh = { ...((await api.settingsGet()).channelNotifications?.settings || {}) };
      delete fresh[id];
      this.settings = await api.settingsUpdate('channelNotifications', { settings: fresh });
      toast(`${row.dataset.cnName || id} 알림을 기본으로 되돌렸습니다`, 1800);
      const had = b === document.activeElement;
      this.render();
      // 남은 줄의 '기본으로'로, 다 지웠으면 묶음 제목으로 초점을 옮긴다(문서 처음으로 떨어지지 않게).
      if (had) {
        const next = this.body.querySelector('[data-cn-reset]') || this.body.querySelector('[data-channel-notify] h2');
        if (next && !next.matches('button')) next.tabIndex = -1;
        next?.focus({ preventScroll: true });
      }
    } catch (er) {
      b.removeAttribute('aria-disabled');
      toast(friendlyError(er));
    }
  },

  async onChange(target) {
    if (target.matches('.settings-search')) return;
    if (target.dataset.chatStr) { await updateChatPrefs({ [target.dataset.chatStr]: target.value || null }); return; }
    // 슬라이더를 놓은 값(change) — 미뤄 둔 미리보기 저장(previewChatRange)을 걷고, 이미 저장된 값이면 다시 쓰지 않는다.
    // 예전엔 같은 마지막 값을 미리보기와 놓기가 한 번씩, 두 번 저장했다(40차 T-R42).
    if (target.dataset.chatBg) {
      clearTimeout(this.chatRangeTimer);
      const cur = chatPrefs().background;
      const bg = { mode: 'neutral', strength: 0.5, ...(cur || {}) };
      bg[target.dataset.chatBg] = target.dataset.chatBg === 'strength' ? Number(target.value) : target.value;
      if (cur && cur[target.dataset.chatBg] === bg[target.dataset.chatBg]) return;
      await updateChatPrefs({ background: bg });
      return;
    }
    if (target.dataset.chat) {
      clearTimeout(this.chatRangeTimer);
      const value = target.type === 'checkbox' ? target.checked : Number(target.value);
      if (chatPrefs()[target.dataset.chat] === value) return;
      await updateChatPrefs({ [target.dataset.chat]: value });
      return;
    }
    if (target.dataset.cnKey) { await this.changeChannelNotify(target); return; }
    if (target.dataset.local === 'streamAlerts') {
      setStreamAlertsEnabled(target.checked);
      this.syncDependentToggles(); // [69차] 알림을 끄면 위치·크기 조절도 끈다(아무 일도 하지 않는 조절이었다)
    }
    if (target.dataset.local === 'thumbPreview') {
      setThumbPreviewEnabled(target.checked);
      return;
    }
    const { domain, key } = target.dataset;
    if (!domain || !key) return;
    if (domain === 'player' && (key === 'sharpnessLevel' || key === 'sharpnessEnlargedOnly')) { await this.changeSharpness(key, target); return; }
    let value;
    if (target.type === 'checkbox') value = target.checked;
    else if (target.type === 'number') {
      // 비운 칸(고쳐 쓰려고 지움)·숫자 아닌 값은 저장하지 않고 저장된 값으로 되돌린다 — 예전엔 Number('') 가 0 이라
      // PID Kp 를 지우고 초점을 옮기면 0 이 저장돼 지연 조정이 비례 항을 잃었다.
      value = target.value.trim() === '' ? NaN : Number(target.value);
      // 칸의 min 아래(PID 이득 음수)도 되돌린다 — 음수 이득은 지연 조정을 거꾸로 돌렸다(늦으면 더 늦춤)
      const min = target.min === '' ? NaN : Number(target.min);
      const below = Number.isFinite(value) && Number.isFinite(min) && value < min;
      if (!Number.isFinite(value) || below) {
        const saved = (this.settings?.[domain] || {})[key];
        if (saved !== undefined) target.value = String(saved);
        if (below) toast(`${min} 이상만 넣을 수 있습니다`);
        return;
      }
    } else if (target.type === 'range') value = Number(target.value);
    else if (target.tagName === 'SELECT' && /^\d+$/.test(target.value)) value = Number(target.value);
    else value = target.value;
    const busy = domain === 'appearance' && this.appearanceBusy;
    if (busy) {
      busy.pending.set(key, (busy.pending.get(key) || 0) + 1);
      busy.touched.set(key, performance.now()); // 짧은 유예만 잰다 — 단조 시계(벽시계를 되돌리면 유예가 길어졌다, 40차 T-X19)
    }
    // [60차] 지연 칸(목표·배속·PID…)은 '직접 조정'에서만 재생에 쓰인다(latency_pairing.rs) — 다른 프리셋에서 바꾸면 '저장했습니다'만
    // 뜨고 아무 일도 없었다. 칸을 바꾸면 '직접 조정'으로 함께 넘긴다.
    const latencyKnob = domain === 'player' && LATENCY_KNOBS.has(key);
    const patch = latencyKnob && (this.settings?.player || {}).latencyPreset !== 'custom'
      ? { [key]: value, latencyPreset: 'custom' } : { [key]: value };
    try {
      this.settings = await api.settingsUpdate(domain, patch);
      // [60차] 칸을 바꿔 '직접 조정'으로 넘겼으면 프리셋 선택도 저장된 값에 맞춘다.
      if (latencyKnob) this.syncLatencyControls(target);
      // 저장된 값이 고른 값과 다르면(셸이 거절·보정) 화면을 저장된 값에 맞추고 성공이라 하지 않는다 — 예전엔 체크가 켜진 채 '저장했습니다'.
      const saved = (this.settings[domain] || {})[key];
      if (target.type === 'checkbox' && typeof saved === 'boolean' && saved !== value) {
        target.checked = saved;
        toast('이 설정은 지금 바꿀 수 없습니다', 2200);
      } else {
        // 외관은 응답보다 알림이 기준이다 — 미뤄 둔 마지막 알림이 있으면 정착할 때 그 값이 이 응답 값을 이긴다(flushAppearance).
        // 저장된 설정을 읽지 못한 실행은 저장이 막혀 있다(기본값으로 덮지 않게) — 예전엔 그때도 '저장했습니다'라 다시 켜면 말없이 되돌아갔다
        if (this.settings.canPersist === false) toast('이번 실행에만 적용됩니다 — 저장된 설정을 읽지 못해 저장을 막아 두었습니다', 5000);
        else toast('설정을 저장했습니다', 1200);
      }
      this.syncDependentToggles();
      // 네트워크 값을 손으로 바꾸면 Rust 가 '자동' 프리셋을 끄고 프리셋을 다시 고른다 — 예전엔 단추가 '자동'에 남았다.
      if (domain === 'network') this.syncNetPreset();
      window.dispatchEvent(new CustomEvent('cview:settings-changed', { detail: { domain, key, value, settings: this.settings } }));
    } catch (e) {
      toast(friendlyError(e));
      // [76차] 저장이 거절돼 저장된 값으로 다시 그려도 키보드 초점은 그 칸에 — 전에는 문서 처음으로 떨어졌다.
      const had = target === document.activeElement;
      this.render({ keepTop: Boolean(this.query) });
      if (had) this.body.querySelector(`[data-domain="${CSS.escape(domain)}"][data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
    } finally {
      if (busy) {
        const n = (busy.pending.get(key) || 1) - 1;
        if (n > 0) busy.pending.set(key, n); else busy.pending.delete(key);
        this.flushAppearance();
      }
    }
  },

  /**
   * 후원 읽어 주기 '들어 보기'(27차) — 지금 설정(음량·속도·목소리)으로 견본 문장을 읽는다. 읽는 동안 단추는 '멈추기'.
   * 읽던 후원 문장이 있으면 끊고 견본을 먼저 들려준다(사용자가 바로 듣고 싶어 누른 것).
   */
  testTts(btn) {
    if (!window.speechSynthesis) { toast('이 기기에서는 읽어 주기를 쓸 수 없습니다', 2000); return; }
    const reset = () => { if (!btn.isConnected) return; btn.textContent = '들어 보기'; delete btn.dataset.playing; };
    if (this.ttsSample && btn.dataset.playing) { this.ttsSample = null; speechSynthesis.cancel(); reset(); return; }
    speechSynthesis.cancel();
    const text = ttsText({ kind: 'donation', nickname: '시청자', donationAmount: 1000, donationType: 'CHAT', content: '오늘 방송 정말 재밌어요 {:d_1:}' });
    const u = speakText(text, chatPrefs(), { force: true });
    if (!u) { toast('읽어 주기를 시작하지 못했습니다', 1800); return; }
    this.ttsSample = u;
    btn.textContent = '멈추기';
    btn.dataset.playing = '1';
    const end = () => { if (this.ttsSample === u) { this.ttsSample = null; reset(); } };
    u.addEventListener('end', end);
    u.addEventListener('error', end);
  },

  fillVoices() {
    const sel = this.body.querySelector('select[data-chat-str="ttsVoiceIdentifier"]');
    if (!sel || !window.speechSynthesis) return;
    const cur = chatPrefs().ttsVoiceIdentifier || '';
    sel.innerHTML = `<option value="">기본</option>${speechSynthesis.getVoices().filter((v) => v.lang.startsWith('ko')).map((v) => `<option value="${esc(v.voiceURI)}" ${cur === v.voiceURI ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}`;
  },

  /** 상위 스위치를 바꾸면 딸린 항목의 막힘을 저장된 값에 맞춘다(스키마의 disabled). 동기화 동의는 켜짐 값도 맞춘다 — 동의를 끄면 셸이 동기화도 끈다. */
  syncDependentToggles() {
    if (!this.settings) return;
    // AUTO_INSTALL 은 정보 탭이 따로 그리는 항목이라 SCHEMA 에 없다.
    for (const item of [...SCHEMA.flatMap(([, , items]) => items), AUTO_INSTALL]) {
      if (!item.disabled || item.local || item.get) continue;
      const el = this.body.querySelector(`[data-domain="${item.d}"][data-key="${item.k}"]`);
      if (el) el.disabled = Boolean(item.disabled(this.settings));
    }
    const sync = this.settings.sync || {};
    const el = this.body.querySelector('[data-domain="sync"][data-key="watchHistorySyncEnabled"]');
    if (el) el.checked = Boolean(sync.watchHistorySyncEnabled);
    const cnHelp = this.body.querySelector('[data-channel-notify] .setting-label small');
    if (cnHelp) {
      const off = this.settings.general?.notificationsEnabled === false;
      cnHelp.textContent = `채널 화면의 🔔 단추로 채널마다 끈 알림입니다${off ? ' · 지금은 위의 \'알림 사용\'이 꺼져 있어 모든 알림이 쉽니다' : ''}`;
    }
  },

  /** [60차] 다른 곳에서 바뀐 도메인 값 → this.settings 와 그 도메인의 칸(체크·선택·슬라이더). 초점이 든 칸은 그대로. */
  syncDomain(domain, values) {
    if (!values || typeof values !== 'object' || !this.settings) return;
    this.settings[domain] = { ...(this.settings[domain] || {}), ...values };
    for (const el of this.body.querySelectorAll(`[data-domain="${domain}"][data-key]`)) {
      const v = values[el.dataset.key];
      if (v === undefined || el === document.activeElement) continue;
      if (domain === 'player' && (el.dataset.key === 'sharpnessLevel' || el.dataset.key === 'sharpnessEnlargedOnly')) continue; // sharpness.js 가 맞춘다
      if (el.type === 'checkbox') { el.checked = Boolean(v); continue; }
      if (el.value === String(v)) continue;
      el.value = String(v);
      if (el.type === 'range') syncRangeFill(el);
      const out = el.type === 'range' && el.parentElement.querySelector('output');
      if (out) out.textContent = el.dataset.pct ? `${Math.round(Number(v) * 100)}%` : String(v);
      if (el.dataset.pct) el.setAttribute('aria-valuetext', `${Math.round(Number(v) * 100)}%`);
    }
    this.syncDependentToggles();
  },

  /** [60차] 지연 프리셋 선택을 this.settings.player 에 맞춘다 — 방금 바꾼 칸(except)은 그대로. */
  syncLatencyControls(except) {
    const v = ((this.settings && this.settings.player) || {}).latencyPreset;
    const el = this.body.querySelector('[data-domain="player"][data-key="latencyPreset"]');
    if (el && el !== except && v !== undefined && el.value !== String(v)) el.value = String(v);
  },

  /** 이 외관 항목을 사용자가 지금 조작 중인지 — 드래그 중, 이 창의 저장이 진행 중, 또는 초점이 있고 막 바꾼 참. */
  appearanceKeyBusy(key, el) {
    const b = this.appearanceBusy;
    if (!b) return false;
    if (b.dragging === key || b.pending.get(key) > 0) return true;
    return el === document.activeElement && b.touched.has(key) && performance.now() - b.touched.get(key) < APPEARANCE_SETTLE_MS;
  },

  /** 미뤄 둔 마지막 외관 알림을 조작이 끝난 컨트롤에 반영한다. 아직 조작 중이면 잠시 뒤 다시 본다. */
  flushAppearance() {
    const b = this.appearanceBusy;
    if (!b || !b.deferred) return;
    clearTimeout(b.timer);
    const pending = b.deferred;
    b.deferred = null;
    this.syncAppearance(pending);
  },

  /** 선명도 — setSharpness 로 저장한다(모든 라이브 화면에 바로 걸고 구버전 거울도 쓴다). */
  async changeSharpness(key, target) {
    const s = sharpnessState();
    const ok = key === 'sharpnessLevel'
      ? await setSharpness(Number(target.value), s.enlargedOnly)
      : await setSharpness(s.level, target.checked);
    if (ok) toast('설정을 저장했습니다', 1200);
    this.syncSharpnessControls();
  },

  /** 다른 곳(영상 ⚙·시청 화면)에서 바꾼 선명도를 이 화면의 칸에 맞춘다. */
  /** 외관 값(설정 저장 이벤트) → this.settings 와 화면의 외관 컨트롤(체크·선택·슬라이더와 % 표시). */
  syncAppearance(appearance) {
    if (!appearance || typeof appearance !== 'object' || !this.settings) return;
    const b = this.appearanceBusy;
    const apply = { ...appearance };
    let deferred = null;
    for (const el of this.body.querySelectorAll('[data-domain="appearance"][data-key]')) {
      const key = el.dataset.key;
      const v = appearance[key];
      if (v === undefined) continue;
      if (b && this.appearanceKeyBusy(key, el)) {
        // 조작 중 — 컨트롤도 this.settings 도 건드리지 않고 마지막 알림만 덮어 써 둔다(정착할 때 반영).
        delete apply[key];
        (deferred ||= {})[key] = v;
        continue;
      }
      if (b && b.deferred) delete b.deferred[key];
      if (el.type === 'checkbox') el.checked = Boolean(v);
      else el.value = String(v);
      if (el.type === 'range') syncRangeFill(el);
      const out = el.type === 'range' && el.parentElement.querySelector('output');
      if (out) out.textContent = el.dataset.pct ? `${Math.round(Number(v) * 100)}%` : String(v);
      if (el.dataset.pct) el.setAttribute('aria-valuetext', `${Math.round(Number(v) * 100)}%`);
    }
    this.settings.appearance = { ...(this.settings.appearance || {}), ...apply };
    if (!b) return;
    if (deferred) b.deferred = { ...(b.deferred || {}), ...deferred };
    clearTimeout(b.timer);
    if (b.deferred && !Object.keys(b.deferred).length) b.deferred = null;
    if (b.deferred) b.timer = setTimeout(() => this.flushAppearance(), APPEARANCE_SETTLE_MS);
  },

  syncSharpnessControls() {
    const s = sharpnessState();
    const sel = this.body.querySelector('select[data-key="sharpnessLevel"]');
    if (sel && sel.value !== String(s.level)) sel.value = String(s.level);
    const chk = this.body.querySelector('input[data-key="sharpnessEnlargedOnly"]');
    if (chk) { chk.checked = s.enlargedOnly; chk.disabled = !s.level; }
  },
};
