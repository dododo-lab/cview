// 설정 — 누르기(onClick)·폼 제출(금지어·강조 낱말·가져오기)·단축키 받기·내보내기·전체 초기화 알림(SettingsPage 메서드 묶음).
//   2026-12-08 settings.js 에서 옮겼다(내용 그대로). mixMethods(SettingsPage, actionMethods) 로 클래스에 붙는다.
import { api } from './api.js';
import { bindingLabel, bindingFromEvent, saveBinding, conflictOf, defaultBinding } from './shortcuts.js';
import { toast } from './dom.js';
import { armConfirm, confirmDialog } from './confirm.js';
import { setTheme, syncTheme } from './theme.js';
import { setStreamAlertsEnabled, ALERT_HOME } from './donations.js';
import { chatPrefs, updateChatPrefs, loadChatPrefs } from './chat-prefs.js';
import { REVEAL_LABEL, saveDirPath } from './platform.js';
import { setThumbPreviewEnabled } from './hover-preview.js';
import { onAboutClick } from './settings-about.js';
import { clearUsage, exportUsage } from './usage-monitor.js';
import { withLocalSettings, applyLocalSettings } from './settings-schema.js';
import { friendlyError } from './cards.js';

export const actionMethods = {
  /** 설정을 JSON 파일로 ~/Downloads/CView 에 저장하고 경로를 돌려준다. quiet 가 아니면 알림도 띄운다. */
  async exportSettings({ quiet = false } = {}) {
    const json = withLocalSettings(await api.settingsExport());
    const d = new Date();
    const path = await api.saveFile('settings', `CView-설정-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`, null, json);
    if (!quiet) toast(`내보냈습니다 — ${path}`, 4000, { label: REVEAL_LABEL, run: () => api.revealPath(path) });
    return path;
  },

  /**
   * 가져오기·전체 초기화 뒤 — 테마와 다른 화면(단축키·채팅·미리보기·플레이어)이 새 설정을 바로 따르게 알린다.
   * 예전엔 이 화면만 다시 그려 테마·채팅 설정이 앱을 다시 켤 때까지 옛 값으로 남았다.
   */
  broadcastAll() {
    const s = this.settings || {};
    syncTheme(s.appearance && s.appearance.theme);
    window.dispatchEvent(new CustomEvent('cview:settings-changed', { detail: { domain: 'all', settings: s } }));
    loadChatPrefs().catch(() => {});
  },

  async onSubmit(e) {
    const form = e.target;
    if (form.matches('[data-word-form]')) {
      e.preventDefault();
      const word = form.querySelector('input').value.trim();
      if (!word) return;
      const lower = word.toLowerCase();
      const prev = chatPrefs().blockedWords || [];
      const dup = prev.some((w) => String(w).toLowerCase() === lower);
      const next = dup ? prev : [...prev, word];
      // 낱말을 넣으면 필터도 켠다('/filter' 와 같다) — 예전엔 필터가 꺼진 기본 상태에서 넣은 낱말이 아무것도 막지 않았다.
      const wasOff = !chatPrefs().chatFilterEnabled;
      // [76차] 이미 있는 낱말이면 알리고 입력은 남긴다 — 전에는 목록은 그대로인데 입력란만 비워져 추가된 것처럼 보였다.
      if (dup && !wasOff) { toast(`'${word}'는 이미 금지어에 있습니다`, 2000); form.querySelector('input').select(); return; }
      await updateChatPrefs({ blockedWords: next, chatFilterEnabled: true });
      if (wasOff) toast('금지어 필터를 켰습니다', 1800);
      this.renderKeepingForm(form, '[data-word-form]');
    } else if (form.matches('[data-kw-form]')) {
      e.preventDefault();
      const word = form.querySelector('input').value.trim();
      if (!word) return;
      const lower = word.toLowerCase();
      const prev = chatPrefs().highlightWords || [];
      // [76차] 중복은 알리고 입력을 남긴다. 50개를 넘으면 가장 오래된 낱말이 빠진다는 것도 알린다(전에는 말없이 지웠다).
      if (prev.some((w) => String(w).toLowerCase() === lower)) { toast(`'${word}'는 이미 강조 낱말에 있습니다`, 2000); form.querySelector('input').select(); return; }
      const next = [...prev, word].slice(-50);
      await updateChatPrefs({ highlightWords: next });
      if (prev.length >= 50) toast(`강조 낱말은 50개까지 — 가장 오래된 '${prev[0]}'을 뺐습니다`, 2600);
      this.renderKeepingForm(form, '[data-kw-form]');
    } else if (form.matches('[data-import]')) {
      e.preventDefault();
      const text = form.querySelector('textarea, input').value;
      // 붙여 넣은 파일의 영역을 모두 덮어써 앱 안에서 되돌릴 수 없다 — '모든 설정 초기화'처럼 무엇이 바뀌는지 보이고, 가져오기 전
      // 지금 설정을 내보내는 것을 기본으로 켠다(confirm.js 규칙 4). 예전엔 옛 백업을 붙여 넣으면 금지어·차단 목록·단축키가 말없이 바뀌었다.
      let areas = [];
      let folder = '';
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') areas = Object.keys(parsed);
        // 저장 폴더는 눈에 안 띄게 바뀌면 안 된다 — 남이 준 파일이 스크린샷을 다른 곳에 쌓게 할 수 있다(새 네트워크 위치는 Rust 가 거른다)
        const to = parsed?.player?.screenshotPath;
        if (typeof to === 'string' && to && to !== this.settings?.player?.screenshotPath) folder = to;
      } catch { /* 형식 오류는 가져오기가 알린다 */ }
      if (areas.length) {
        const submit = form.querySelector('button[type="submit"], button:not([type])');
        const ok = await confirmDialog({
          title: '붙여 넣은 설정으로 바꿀까요?',
          confirmLabel: '가져오기',
          facts: [
            ['바뀌는 것', `파일에 든 영역(${areas.length}개)의 설정을 모두 파일 값으로 바꿉니다 — 금지어·차단 목록·단축키 포함.`],
            ...(folder ? [['저장 폴더', `스크린샷을 저장하는 폴더가 ${folder} 로 바뀝니다.`]] : []),
            ['그대로', '로그인, 시청 기록·통계, 즐겨찾기·북마크는 그대로 둡니다.'],
            ['복구', '가져온 뒤에는 앱 안에서 되돌릴 수 없습니다. 지금 설정을 먼저 내보내 두면 다시 가져올 수 있습니다.'],
          ],
          check: { label: '가져오기 전에 지금 설정을 내보내기', hint: `${saveDirPath('download')} 에 JSON 파일로 저장합니다 · 내보내기에 실패하면 가져오지 않습니다` },
        });
        if (!ok) { if (submit?.isConnected) submit.focus(); return; }
        if (ok.checked) {
          try { await this.exportSettings({ quiet: true }); } catch (er) { toast(`내보내지 못해 가져오지 않았습니다 — ${friendlyError(er)}`, 5000); return; }
        }
      }
      try {
        const skipped = await api.settingsImport(text);
        // 선명도 이전 전 백업(선명도 키 없음) — 가져온 예전 값(업스케일)으로 선명도를 다시 정하게 비운다.
        try {
          const imported = JSON.parse(text);
          if (imported && imported.player && typeof imported.player === 'object' && !('sharpnessLevel' in imported.player)) {
            await api.settingsUpdate('player', { sharpnessLevel: null });
          }
        } catch { /* 형식 오류는 위 가져오기가 이미 알린다 */ }
        applyLocalSettings(text);
        this.settings = await api.settingsGet();
        toast(skipped.length ? `가져왔습니다 (건너뜀: ${skipped.join(', ')})` : '설정을 가져왔습니다', 2500);
        // [58차] 알린 뒤에 그린다 — 단축키 목록은 shortcuts.js 의 바인딩(설정 변경 알림으로 고친다)을 읽어, 먼저 그리면 가져오기 전 키가 남았다
        this.broadcastAll();
        this.render();
      } catch (er) { toast(friendlyError(er)); }
    }
  },

  /** 다음 키 조합을 받아 바인딩으로 저장한다. Esc 취소. */
  captureBinding(btn) {
    // 받는 중에 다시 누르면 취소 — 한 번에 하나만 받는다.
    if (this.cancelCapture) {
      const same = this.capturingBtn === btn;
      this.cancelCapture();
      if (same) return;
    }
    const action = btn.dataset.bind;
    const prevLabel = btn.textContent;
    this.capturingBtn = btn;
    const restoreBtn = () => {
      if (!btn.isConnected) return;
      btn.textContent = prevLabel;
      btn.classList.remove('primary');
    };
    // [64차] 키를 받은 뒤(저장·겹침) 다시 그려도 키보드로 누른 '바꾸기' 단추에 초점을 둔다 — 예전엔 문서 처음으로 떨어졌다.
    const rerender = () => this.renderKeepingFocus(btn, 'data-bind');
    btn.textContent = '키를 누르세요…';
    btn.classList.add('primary');
    const onKey = async (e) => {
      // 화면을 떠났으면 그만 받는다 — 다음 키(검색란 입력 등)를 삼켜 바인딩으로 저장하던 문제.
      if (this.root.hidden || !btn.isConnected) { done(); return; }
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { done(); restoreBtn(); btn.focus({ preventScroll: true }); return; }
      const b = bindingFromEvent(e);
      if (!b) return;
      done();
      const clash = conflictOf(action, b);
      // 예약 키(고정 키·메뉴·시스템)는 저장하지 않는다 — 그 키의 원래 동작이 말없이 죽는다(M-8).
      if (clash && clash.kind === 'reserved') {
        toast(`${bindingLabel(b)} 은(는) "${clash.label}"에 쓰는 고정 키라 쓸 수 없습니다 — 다른 키를 고르세요`, 4000);
        restoreBtn();
        btn.focus({ preventScroll: true });
        return;
      }
      // 다른 동작과 겹치면 저장하지 않는다 — 시청 화면은 같은 키의 동작 하나만 실행해, 예전엔 "그 동작도 실행됩니다"라고
      // 안내하고 저장했지만 방금 고른 동작은 끝내 실행되지 않았다.
      if (clash) {
        toast(`${bindingLabel(b)} 은(는) 이미 "${clash.label}"에 쓰는 키입니다 — 그 동작의 키를 먼저 바꾸거나 다른 키를 고르세요`, 4500);
        restoreBtn();
        btn.focus({ preventScroll: true });
        return;
      }
      try { await saveBinding(action, b); } catch (er) { toast(friendlyError(er)); }
      rerender();
    };
    // 다른 곳을 누르면 그 단추만 원래 모습으로 되돌린다 — 예전엔 전체 render() 를 불러 누르려던 다른 단추의 click 이 씹히고 입력란이 날아갔다.
    const onDown = (e) => { if (!btn.contains(e.target)) { done(); restoreBtn(); } };
    // 키는 window 캡처로 받는다 — 문서 캡처에 먼저 걸린 ⌘K(명령 팔레트) 처리기보다 앞서야 한다. 예전엔 ⌘K 를 누르면
    // 예약 키 안내 대신 팔레트가 열리고, 팔레트에 친 첫 글자가 이 단축키로 저장됐다.
    const done = () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
      this.cancelCapture = null;
      this.capturingBtn = null;
    };
    this.cancelCapture = () => { done(); restoreBtn(); };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
  },

  async onClick(e) {
    if (onAboutClick(e)) return;
    const cnReset = e.target.closest('[data-cn-reset]');
    if (cnReset) { this.resetChannelNotify(cnReset); return; }
    const bind = e.target.closest('[data-bind]');
    if (bind) { this.captureBinding(bind); return; }
    const bindReset = e.target.closest('[data-bind-reset]');
    if (bindReset) {
      // 기본 키가 지금 다른 동작에 쓰이면 되돌리지 않는다(위 바꾸기와 같은 규칙).
      const act = bindReset.dataset.bindReset;
      const def = defaultBinding(act);
      const clash = def && conflictOf(act, def);
      if (clash) { toast(`기본 키 ${bindingLabel(def)} 은(는) 지금 "${clash.label}"에 쓰고 있습니다 — 그 동작의 키를 먼저 바꾸세요`, 4500); return; }
      try { await saveBinding(act, null); this.renderKeepingFocus(bindReset, 'data-bind-reset'); } catch (er) { toast(friendlyError(er)); } // [64차] 키보드로 누른 '기본값' 초점 지키기
      return;
    }
    const oa = e.target.closest('[data-oauth]');
    if (oa) {
      e.preventDefault();
      // 키체인의 자격 증명 지우기 — 다시 입력하면 되지만 Secret 은 개발자 센터에서 다시 받아야 해 두 번 누르기로 묻는다
      if (oa.dataset.oauth === 'clear' && !armConfirm(oa, { what: 'OAuth 자격 증명' })) return;
      this.onOAuth(oa);
      return;
    }
    const sys = e.target.closest('[data-sys]');
    if (sys) { this.onSystem(sys); return; }
    const g = e.target.closest('[data-group]');
    if (g) {
      const keepFocus = g === document.activeElement; // ←/→ 로 고르면 다시 그린 뒤에도 탭에 초점을 둔다
      this.group = g.dataset.group; this.query = ''; this.render();
      if (keepFocus) this.body.querySelector('.settings-tabs [aria-selected="true"]')?.focus();
      return;
    }
    if (e.target.closest('[data-settings-clear], .settings-reset')) {
      this.clearSearch();
      return;
    }
    const adv = e.target.closest('[data-adv]');
    if (adv) { e.preventDefault(); this.showAdvanced = !this.showAdvanced; this.renderKeepingFocus(adv, 'data-adv'); return; }
    const action = e.target.closest('[data-action]');
    if (action) {
      if (action.dataset.action === 'login') this.onLogin();
      if (action.dataset.action === 'logout') this.onLogout();
      return;
    }
    const choice = e.target.closest('[data-theme-choice]');
    if (choice) { await setTheme(choice.dataset.themeChoice); this.renderKeepingFocus(choice, 'data-theme-choice'); return; }
    const w = e.target.closest('[data-remove-word]');
    if (w) { await updateChatPrefs({ blockedWords: (chatPrefs().blockedWords || []).filter((x) => x !== w.dataset.removeWord) }); this.renderKeepingFocus(w, 'data-remove-word'); return; }
    const kw = e.target.closest('[data-remove-kw]');
    if (kw) { await updateChatPrefs({ highlightWords: (chatPrefs().highlightWords || []).filter((x) => x !== kw.dataset.removeKw) }); this.renderKeepingFocus(kw, 'data-remove-kw'); return; }
    const hl = e.target.closest('[data-unhighlight]');
    if (hl) {
      // 이름 표도 함께 지운다(채팅의 toggleHighlight 와 같다) — 예전엔 ID 만 빼 이름이 설정에 계속 쌓였다.
      const names = { ...(chatPrefs().highlightedUserNames || {}) };
      delete names[hl.dataset.unhighlight];
      await updateChatPrefs({ highlightedUsers: (chatPrefs().highlightedUsers || []).filter((x) => x !== hl.dataset.unhighlight), highlightedUserNames: names });
      this.renderKeepingFocus(hl, 'data-unhighlight');
      return;
    }
    const ttsTest = e.target.closest('[data-tts-test]');
    if (ttsTest) { this.testTts(ttsTest); return; }
    const u = e.target.closest('[data-unblock]');
    if (u) {
      const p = chatPrefs();
      const names = { ...(p.blockedUserNames || {}) };
      delete names[u.dataset.unblock];
      await updateChatPrefs({ blockedUsers: (p.blockedUsers || []).filter((x) => x !== u.dataset.unblock), blockedUserNames: names });
      this.renderKeepingFocus(u, 'data-unblock');
      return;
    }
    const preset = e.target.closest('[data-net-preset]');
    if (preset) {
      try { this.settings = await api.networkPreset(preset.dataset.netPreset); toast(`네트워크 프리셋을 바꿨습니다 — ${preset.textContent}`, 1500); this.renderKeepingFocus(preset, 'data-net-preset'); } catch (er) { toast(friendlyError(er)); }
      return;
    }
    const settingAction = e.target.closest('[data-setting-action]');
    if (settingAction && settingAction.dataset.settingAction === 'clear-image-cache') {
      if (settingAction.getAttribute('aria-disabled') === 'true') return;
      settingAction.setAttribute('aria-disabled', 'true');
      api.imageCacheClear().then((st) => { this.showImageCache(st); toast('썸네일 캐시를 비웠습니다'); }).catch((er) => toast(friendlyError(er)))
        .finally(() => settingAction.removeAttribute('aria-disabled'));
      return;
    }
    if (settingAction && settingAction.dataset.settingAction === 'reset-alert-pos') {
      try {
        this.settings = await api.settingsUpdate('player', { streamAlertAnchorX: ALERT_HOME.x, streamAlertAnchorY: ALERT_HOME.y });
        window.dispatchEvent(new CustomEvent('cview:settings-changed', { detail: { domain: 'player', settings: this.settings } }));
        toast('알림을 기본 위치로 되돌렸습니다', 1500);
        this.renderKeepingFocus(settingAction, 'data-setting-action'); // [64차] 누른 '기본 위치로' 초점이 문서 처음으로 떨어지지 않게
      } catch (er) { toast(friendlyError(er)); }
      return;
    }
    if (settingAction && settingAction.dataset.settingAction === 'open-logs') {
      api.perfLogStatus().then((s) => api.revealPath(s.file && s.enabled ? s.file : s.dir)).catch((er) => toast(`로그 폴더를 열 수 없습니다 — 디버그 로그를 한 번 켜 주세요 (${friendlyError(er)})`));
      return;
    }
    if (settingAction && /^usage-export-(csv|json)$/.test(settingAction.dataset.settingAction)) {
      const format = settingAction.dataset.settingAction.slice('usage-export-'.length);
      if (settingAction.getAttribute('aria-disabled') === 'true') return;
      settingAction.setAttribute('aria-disabled', 'true');
      try {
        const path = await exportUsage(format);
        toast(`내보냈습니다 — ${path}`, 4000, { label: REVEAL_LABEL, run: () => api.revealPath(path) });
      } catch (er) { toast(friendlyError(er)); } finally { settingAction.removeAttribute('aria-disabled'); }
      return;
    }
    if (settingAction && settingAction.dataset.settingAction === 'usage-clear') {
      if (!armConfirm(settingAction, { armedLabel: '한 번 더 누르면 지웁니다', what: '사용률 기록' })) return;
      try { await clearUsage(); toast('사용률 기록을 지웠습니다', 1500); } catch (er) { toast(friendlyError(er)); }
      return;
    }
    if (e.target.closest('[data-open-shortcuts]')) { window.dispatchEvent(new CustomEvent('cview:menu', { detail: 'shortcuts' })); return; }
    if (e.target.closest('[data-export]')) {
      // [69차] 두 번 눌러 파일을 두 번 쓰고 알림이 두 번 뜨지 않게 — 사용률 내보내기와 같은 잠금
      const ex = e.target.closest('[data-export]');
      if (ex.getAttribute('aria-disabled') === 'true') return;
      ex.setAttribute('aria-disabled', 'true');
      try { await this.exportSettings(); } catch (er) { toast(friendlyError(er)); } finally { ex.removeAttribute('aria-disabled'); }
      return;
    }
    if (e.target.closest('[data-reset-all]')) {
      // 모든 설정 영역을 기본값으로 — 범위가 넓고 앱 안에서 되돌릴 수 없어 확인 모달로 묻는다(confirm.js 규칙 4).
      // 복구 길(내보낸 파일 → 설정 가져오기)을 같이 보이고, 초기화 전에 내보내기를 기본으로 켠다.
      const btn = e.target.closest('[data-reset-all]');
      const ok = await confirmDialog({
        title: '모든 설정을 초기화할까요?',
        className: 'reset-confirm',
        confirmLabel: '초기화',
        facts: [
          ['바뀌는 것', '재생·화면·일반·채팅(금지어·차단 목록 포함)·키보드 단축키·네트워크·멀티라이브·멀티채팅·채널 알림·동기화 설정이 모두 기본값으로 돌아갑니다.'],
          ['그대로', '로그인, 시청 기록·통계, 즐겨찾기·북마크, 다운로드한 파일은 그대로 둡니다.'],
          ['복구', '초기화한 뒤에는 앱 안에서 되돌릴 수 없습니다. 내보내 둔 설정 파일이 있으면 \'설정 가져오기\'로 되돌릴 수 있습니다.'],
        ],
        check: { label: '초기화 전에 지금 설정을 내보내기', hint: `${saveDirPath('download')} 에 JSON 파일로 저장합니다 · 내보내기에 실패하면 초기화하지 않습니다` },
      });
      if (!ok) { if (btn.isConnected) btn.focus(); return; }
      let saved = null;
      if (ok.checked) {
        try { saved = await this.exportSettings({ quiet: true }); } catch (er) { toast(`내보내지 못해 초기화하지 않았습니다 — ${friendlyError(er)}`, 5000); return; }
      }
      try {
        this.settings = await api.settingsReset('all');
        // 이 기기에만 두는 항목(후원·구독 알림, 썸네일 미리보기)도 기본(켬)으로 — 예전엔 '모든 설정 초기화' 뒤에도 꺼진 채였다.
        setStreamAlertsEnabled(true);
        setThumbPreviewEnabled(true);
        if (saved) toast(`내보낸 뒤 설정을 초기화했습니다 — ${saved}`, 5000, { label: REVEAL_LABEL, run: () => api.revealPath(saved) });
        else toast('설정을 초기화했습니다', 1800);
        // [58차] 알린 뒤에 그린다 — 먼저 그리면 단축키 목록이 초기화 전 사용자 키를 보였다(바인딩은 알림이 고친다)
        this.broadcastAll();
        this.render();
      } catch (er) { toast(friendlyError(er)); }
    }
  },
};
