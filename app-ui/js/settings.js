// 설정 — 원본 SettingsView / SettingsWorkspace: 그룹 탭(개요·시청·채팅·멀티·일반·연동·성능·고급·정보) + 설정 검색 (SET-01).
// 항목은 스키마로 정의하고 Rust 설정 도메인(settings_update)에 바로 저장한다.
// SET-02~06 플레이어·지연·되감기·스크린샷·비디오, SET-07 채팅, SET-08 일반, SET-09 외관,
// SET-10 성능, SET-11 네트워크(프리셋), SET-13 채널 알림, SET-15 동기화, SET-16 도메인, SET-17 백업·복원·초기화,
// MUL-16 멀티라이브 설정.
//   2026-12-08 역할별로 나눴다 — settings-schema.js(스키마·표·항목 HTML), settings-sections.js(묶음 HTML), settings-system.js(업데이트·
//   OAuth·시스템 단추), settings-sync.js(값 바꾸기·맞추기), settings-actions.js(누르기·제출·단축키·백업). 메서드 묶음은 mixMethods 로 붙인다.
import { api, listen, Events } from './api.js';
import { esc, icons } from './dom.js';
import { bindTabKeys } from './a11y.js';
import { emptyState, errorState, loadingState } from './cards.js';
import { onThemeChange } from './theme.js';
import { loadChatPrefs, onChatPrefs } from './chat-prefs.js';
import { fillAbout } from './settings-about.js';
import { mountUsagePanel } from './settings-usage.js';
import { mixMethods } from './mixin.js';
import { GROUPS } from './settings-schema.js';
import { sectionMethods } from './settings-sections.js';
import { systemMethods } from './settings-system.js';
import { syncMethods } from './settings-sync.js';
import { actionMethods } from './settings-actions.js';

export { SCHEMA, withLocalSettings, CHANNEL_NOTIFY_KEYS, customChannelNotifications } from './settings-schema.js';

export class SettingsPage {
  constructor(root, { getAuth, onLogin, onLogout }) {
    this.root = root;
    this.body = root.querySelector('.page-body');
    this.getAuth = getAuth;
    this.onLogin = onLogin;
    this.onLogout = onLogout;
    this.settings = null;
    this.group = 'overview';
    this.query = '';
    this.showAdvanced = false;
    this.body.addEventListener('change', (e) => this.onChange(e.target));
    // 시스템 목소리 목록은 늦게 온다(첫 getVoices 가 빈 배열) — 오면 목소리 칸만 다시 채운다(감사 UX-M10)
    window.speechSynthesis?.addEventListener?.('voiceschanged', () => this.fillVoices());
    window.addEventListener('cview:sharpness', () => this.syncSharpnessControls());
    // 사이드바 사용률 표시를 누르면 — 성능 탭으로 연다(검색은 닫는다).
    window.addEventListener('cview:settings-group', (e) => {
      const g = e.detail && e.detail.group;
      if (!GROUPS.some(([id]) => id === g)) return;
      this.group = g;
      this.query = '';
      if (this.settings && !this.root.hidden) this.render();
    });
    this.body.addEventListener('input', (e) => {
      if (e.target.matches('.settings-search')) this.onSearch(e.target);
      if (e.target.type === 'range') {
        const out = e.target.parentElement.querySelector('output');
        if (out) out.textContent = e.target.dataset.pct ? `${Math.round(Number(e.target.value) * 100)}%` : e.target.value;
        // 비율 슬라이더는 낭독도 '50%'로 — 값(0.5)만 있으면 '0.5'·'0.55'로 읽혔다.
        if (e.target.dataset.pct) e.target.setAttribute('aria-valuetext', `${Math.round(Number(e.target.value) * 100)}%`);
        this.previewChatRange(e.target);
      }
    });
    // 채팅 설정이 다른 곳에서 바뀌면(채팅의 차단·하이라이트·/tts·/filter·읽기 폭 메뉴·다른 창) 이 화면의 칸도 맞춘다 —
    // 예전엔 다시 들어올 때까지 옛 값(꺼진 토글·빠진 차단 목록)이 남았다. 다시 그리지 않아 초점·쓰던 칸은 그대로.
    onChatPrefs(() => this.syncChatControls());
    this.body.addEventListener('submit', (e) => this.onSubmit(e));
    // 테마·네트워크 프리셋 라디오 묶음 — ←/→·↑/↓·Home/End 로 옆 칸을 고른다(WAI-ARIA 라디오). 예전엔 role=radio 인데 화살표가
    // 아무 일도 하지 않고 세 칸·다섯 칸이 모두 Tab 순서에 있었다(성능 탭 그래프 단추·라이브 보기 전환은 이미 이렇게 한다).
    this.body.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229 && e.target.matches('.settings-search') && e.target.value) {
        e.preventDefault();
        e.stopPropagation();
        this.clearSearch();
        return;
      }
      this.onRadioKey(e);
    });
    this.body.addEventListener('click', (e) => this.onClick(e));
    // 외관이 다른 곳에서 바뀌면(⌘= ⌘- ⌘0·다른 창·가져오기·초기화) 저장된 값과 보이는 컨트롤을 맞춘다 —
    // 예전엔 화면 크기 슬라이더가 옛 값에 남아 있다가 → 키 한 번에 옛 값 기준으로 튀었다. 다시 그리지 않아 초점은 그대로.
    listen(Events.appearanceChanged, (appearance) => this.syncAppearance(appearance));
    // [60차] 일반·재생 설정도 — 메뉴 막대 팝오버의 알림 타일·다른 창에서 바꾸면 이 화면의 칸이 옛 값(켜진 '알림 사용'과 풀린 하위
    // 알림 토글)으로 남았다. 저장 메아리는 같은 값이라 그대로 지나간다.
    listen(Events.generalChanged, (v) => this.syncDomain('general', v));
    listen(Events.playerChanged, (v) => this.syncDomain('player', v));
    listen(Events.channelNotificationsChanged, (v) => {
      if (!v || typeof v !== 'object' || !this.settings) return;
      this.settings.channelNotifications = v;
      const sec = this.body.querySelector('[data-channel-notify]');
      if (!sec || sec.contains(document.activeElement)) return;
      sec.outerHTML = this.channelNotifyHtml();
      this.applySearch();
    });
    // 사용자가 조작 중인 외관 컨트롤은 알림으로 덮지 않는다 — 저장 알림은 저장한 창에도 되돌아와서,
    // 슬라이더에서 → 를 빠르게 누르면 앞선 저장의 메아리가 값을 한 단계 되돌렸다. 드래그·저장 중·막 누른 동안은
    // 알림을 버리지 않고 키마다 마지막 것만 덮어 써 두었다가, 조작이 끝나면(놓기·초점 이동·저장 완료·정착 시간)
    // 그 값을 반영한다. Rust 는 알림을 저장 순서대로 보내므로 마지막 알림이 곧 실제(적용된) 값이다 — 값을 비교해
    // 메아리를 거르면 ⌘- 처럼 다른 곳의 변경이 우연히 보낸 값과 같을 때 버려져 화면과 어긋났다.
    this.appearanceBusy = { dragging: null, pending: new Map(), touched: new Map(), deferred: null, timer: 0 };
    this.body.addEventListener('pointerdown', (e) => {
      if (e.target.matches && e.target.matches('[data-domain="appearance"][data-key]')) this.appearanceBusy.dragging = e.target.dataset.key;
    });
    // 놓을 때 바로 반영하면 뒤따르는 change 가 미뤄 둔 값을 드래그 값 대신 저장한다 — change 다음 차례에 본다.
    const release = () => { if (this.appearanceBusy.dragging) { this.appearanceBusy.dragging = null; setTimeout(() => this.flushAppearance(), 0); } };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    this.body.addEventListener('focusout', (e) => {
      if (e.target.matches && e.target.matches('[data-domain="appearance"][data-key]')) setTimeout(() => this.flushAppearance(), 0);
    });
    // 자동 프리셋이 값을 바꾸면 네트워크 값만 다시 읽어 프리셋 줄이 보일 때 다시 그린다.
    listen(Events.networkPresetChanged, async () => {
      if (!this.settings) return;
      try { this.settings = await api.settingsGet(); } catch { return; }
      if (!this.body.querySelector('[data-net-preset]')) return;
      // 쓰는 중이면(입력란에 초점, 가져오기 칸에 붙여 넣은 글) 프리셋 단추만 맞춘다 — 예전엔 화면을 통째로 다시 그려 붙여 넣은
      // 설정 JSON·검색란 초점·쓰던 칸이 사라졌다.
      const a = document.activeElement;
      // 단추(프리셋·고급 보기)에 키보드 초점이 있어도 — 통째로 다시 그리면 그 단추가 빠져 초점이 사라졌다(40차 T-R21)
      const typing = a && a !== this.body && this.body.contains(a) && a.matches('input:not([type=range]):not([type=checkbox]), textarea, select, button');
      const drafted = [...this.body.querySelectorAll('textarea')].some((t) => t.value.trim());
      if (!typing && !drafted && !(this.root.querySelector('input[type=search]')?.value)) { this.render(); return; }
      this.syncNetPreset();
    });
    // 테마를 다른 곳에서 바꾸면(⇧⌘L·메뉴 막대·사이드바·다른 창) 개요의 테마 선택도 맞춘다 — 예전엔 화면 색만 바뀌고
    // 선택 표시는 옛 테마에 남았다(테마 단추는 외관 컨트롤(data-domain)이 아니라 syncAppearance 가 보지 않는다).
    onThemeChange((theme) => {
      for (const b of this.body.querySelectorAll('[data-theme-choice]')) {
        const on = b.dataset.themeChoice === theme;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', String(on));
        b.tabIndex = on ? 0 : -1;
      }
    });
  }

  onRadioKey(e) {
    const r = e.target.closest && e.target.closest('[data-theme-choice], [data-net-preset]');
    if (!r || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (step == null && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const all = [...r.closest('[role="radiogroup"]').querySelectorAll('[role="radio"]')];
    const i = all.indexOf(r);
    const next = e.key === 'Home' ? all[0] : e.key === 'End' ? all[all.length - 1] : all[(i + step + all.length) % all.length];
    if (!next || next === r) return;
    next.focus();
    next.click(); // 고르기 — onClick 이 저장하고 다시 그린 뒤에도 이 칸에 초점을 둔다(renderKeepingFocus)
  }

  async show() {
    if (!this.settings) this.body.innerHTML = loadingState();
    try {
      // 채팅 설정 읽기와 함께 — 같은 settings_get 이라 공용 IPC 가 한 번으로 합친다. 예전엔 차례로 기다려 같은 스냅샷을 두 번 받았다(39차 R04).
      const [, settings] = await Promise.all([loadChatPrefs(), api.settingsGet()]);
      this.settings = settings;
    } catch (e) {
      this.body.innerHTML = errorState('설정을 불러오지 못했습니다', e);
      return;
    }
    this.render();
  }


  /**
   * 다시 그리되 키보드 초점을 지킨다 — body 를 통째로 다시 그려 테마·네트워크 프리셋·고급 펼치기·금지어/차단 풀기를
   * 키보드로 누르면 초점이 문서 처음으로 떨어졌다(감사 UX-M10 남은 부분). 같은 항목이 다시 있으면 그것, 지워졌으면
   * 같은 종류의 남은 첫 항목으로. 마우스로 눌러 초점이 없던 경우는 건드리지 않는다.
   */
  renderKeepingFocus(el, attr) {
    const had = Boolean(el) && (el === document.activeElement || el.contains(document.activeElement));
    const value = el ? el.getAttribute(attr) : null;
    this.render({ keepTop: Boolean(this.query) });
    if (!had) return;
    const same = value != null ? this.body.querySelector(`[${attr}="${CSS.escape(value)}"]`) : null;
    (same || this.body.querySelector(`[${attr}]`))?.focus({ preventScroll: true });
  }
  /**
   * [64차] 금지어·강조 낱말 '추가' 뒤 — 다시 그리면 입력란이 새로 만들어져 Enter 로 낱말을 넣은 키보드 사용자의 초점이 문서 처음으로
   * 떨어졌다(이어서 다음 낱말을 칠 수 없었다). 그 폼 안에 초점이 있었으면 새 폼의 입력란으로 돌려준다.
   */
  renderKeepingForm(form, selector) {
    const had = form.contains(document.activeElement);
    this.render({ keepTop: Boolean(this.query) });
    if (had) this.body.querySelector(`${selector} input`)?.focus({ preventScroll: true });
  }
  /**
   * @param {{ keepTop?: boolean }} [opts] keepTop — 위 탭·검색 입력란은 그대로 두고 묶음만 다시 그린다(검색 시작·끝).
   *   예전엔 첫 글자·마지막 글자를 지울 때 입력란까지 새로 만들어, 한글 조합 중이면 조합이 끊길 수 있었다(39차 R05).
   */
  render({ keepTop = false } = {}) {
    if (!this.settings) return;
    const top = keepTop ? this.body.querySelector(':scope > .settings-top') : null;
    const tabs = `<div class="settings-top">
      <div class="segmented page-tabs settings-tabs${this.query ? ' searching' : ''}" role="tablist" aria-label="설정 분류">${GROUPS.map(([id, l]) => {
        // 검색 중엔 모든 묶음에서 찾으므로 어느 탭도 켜진 것으로 보이지 않는다(누르면 검색을 닫고 그 묶음으로).
        const on = this.group === id; const lit = on && !this.query;
        return `<button class="seg${lit ? ' active' : ''}" data-group="${id}" role="tab" aria-selected="${lit}" tabindex="${on ? 0 : -1}">${l}</button>`;
      }).join('')}</div>
      <div class="settings-find">
        <span aria-hidden="true">${icons.search}</span>
        <input type="search" class="settings-search" placeholder="설정 검색" aria-label="설정 검색" value="${esc(this.query)}">
        <button type="button" class="settings-reset" title="검색 지우기 (Esc)" aria-label="설정 검색 지우기">${icons.close}</button>
      </div>
    </div>`;
    // 정보 탭은 한 단 — 머리말을 가운데 두고 카드를 그 아래로 쌓는다(검색 중엔 다른 탭 결과와 같이 두 단으로 흐른다).
    const about = this.group === 'about' && !this.query;
    // 성능 탭도 한 단 — 넓은 그래프 패널 아래에 측정 설정.
    const usageTab = this.group === 'usage' && !this.query;
    const groups = `<div class="settings-groups${about ? ' about-tab' : ''}${usageTab ? ' usage-tab' : ''}">${this.groupHtml()}</div><div class="empty settings-search-empty" role="status" hidden></div>`;
    if (top) {
      while (top.nextSibling) top.nextSibling.remove();
      top.insertAdjacentHTML('afterend', groups);
      this.syncTopTabs(top);
    } else {
      this.body.innerHTML = `${tabs}${groups}`;
      bindTabKeys(this.body.querySelector('.settings-tabs'));
    }
    this.applySearch();
    if (this.body.querySelector('.update-row')) this.showUpdate();
    if (this.body.querySelector('[data-g="about"]')) fillAbout(this.body);
    const usagePanel = this.body.querySelector('[data-usage-panel]');
    if (usagePanel) mountUsagePanel(usagePanel);
  }

  /**
   * 검색 중 탭마다 일치 수 — 검색은 모든 묶음에서 찾는데 어느 탭에 걸렸는지 보이지 않았다. 일치 없는 탭은 흐리게(누를 수는 있다).
   * 검색을 지우면 표시를 걷는다. 바뀔 때만 쓴다.
   */
  markTabHits(hits) {
    const list = this.body.querySelector('.settings-tabs');
    if (!list) return;
    for (const b of list.querySelectorAll('[data-group]')) {
      const n = hits ? hits.get(b.dataset.group) || 0 : null;
      let badge = b.querySelector(':scope > .seg-count');
      if (n == null) {
        badge?.remove();
        b.classList.remove('no-hit');
        continue;
      }
      if (!badge) { badge = document.createElement('span'); badge.className = 'seg-count'; b.append(badge); }
      // 낭독은 '채팅 3개 일치'처럼(숫자만이면 무엇의 수인지 몰랐다)
      const html = `${n}<span class="sr-only">개 일치</span>`;
      if (badge.innerHTML !== html) badge.innerHTML = html;
      b.classList.toggle('no-hit', !n);
    }
  }

  /** 위 탭의 켜짐 표시만 맞춘다(검색 중엔 어느 탭도 켜지지 않는다) — render 의 탭 HTML 과 같은 규칙. */
  syncTopTabs(top) {
    const list = top.querySelector('.settings-tabs');
    if (!list) return;
    list.classList.toggle('searching', Boolean(this.query));
    for (const b of list.querySelectorAll('[data-group]')) {
      const on = this.group === b.dataset.group;
      const lit = on && !this.query;
      b.classList.toggle('active', lit);
      b.setAttribute('aria-selected', String(lit));
      b.tabIndex = on ? 0 : -1;
    }
  }

  /**
   * 보이는 줄의 값만 채운다(썸네일 캐시 크기·OAuth 상태) — 검색에 걸러져 숨은 줄은 묻지 않는다. 예전엔 검색 중 모든 묶음을 그리며
   * 숨은 줄까지 캐시 색인 전체 집계(COUNT·SUM)와 OAuth 조회를 돌렸다(39차 R08). 검색어가 바뀌어 새로 보이면 그때 묻는다.
   */
  fillShownRows() {
    const shown = (el) => {
      for (let n = el; n && n !== this.body; n = n.parentElement) if (n.hidden) return false;
      return Boolean(el);
    };
    const oauth = this.body.querySelector('.oauth-status');
    if (oauth && !oauth.dataset.asked && shown(oauth)) { oauth.dataset.asked = '1'; this.refreshOAuth(); }
    const cache = this.body.querySelector('[data-setting-action="clear-image-cache"]');
    if (cache && !cache.dataset.asked && shown(cache)) {
      cache.dataset.asked = '1';
      api.imageCacheStatus().then((st) => this.showImageCache(st)).catch(() => {});
    }
  }

  /**
   * 검색어 — 비어 있다가 생기거나 그 반대면 그룹 구성이 바뀐다(검색 중엔 모든 탭의 설정을 그린다).
   * applySearch 만 부르면 지금 탭 안에서만 찾았다. 다시 그린 뒤 입력란 초점·커서를 되돌린다.
   */
  onSearch(input) {
    const was = Boolean(this.query);
    this.query = input.value.trim().toLowerCase();
    if (was === Boolean(this.query)) { this.applySearch(); return; }
    this.render({ keepTop: true });
    // 입력란은 그대로라 값·초점·커서·한글 조합이 이어진다. 위 탭 줄이 없었으면(처음 그리기) 새 입력란에 옮긴다.
    const again = this.body.querySelector('.settings-search');
    if (again && again !== input) {
      const caret = input.selectionStart;
      again.value = input.value;
      again.focus();
      again.setSelectionRange(caret, caret);
    }
  }

  clearSearch() {
    const input = this.body.querySelector('.settings-search');
    if (!input) return;
    input.value = '';
    this.onSearch(input);
    input.focus();
  }

  applySearch() {
    const q = this.query;
    for (const row of this.body.querySelectorAll('.setting')) {
      const adv = row.classList.contains('adv') && !this.showAdvanced && !q;
      const hit = !q || (row.dataset.search || '').includes(q);
      // 바뀔 때만 쓴다 — 결과가 같은 다음 글자에도 모든 행·묶음·빈 안내를 다시 썼다(40차 T-R46)
      if (row.hidden !== (adv || !hit)) row.hidden = adv || !hit;
    }
    let shown = 0;
    const hits = new Map();
    for (const sec of this.body.querySelectorAll('.settings-group')) {
      const rows = q ? sec.querySelectorAll('.setting:not([hidden])').length : 0;
      const hide = Boolean(q) && !rows;
      if (sec.hidden !== hide) sec.hidden = hide;
      if (!hide) shown += 1;
      if (rows && sec.dataset.g) hits.set(sec.dataset.g, (hits.get(sec.dataset.g) || 0) + rows);
    }
    this.markTabHits(q ? hits : null);
    // 0건 — 아래가 빈 채로 남지 않게 무엇을 찾았는지와 검색 지우기를 보인다
    const none = this.body.querySelector('.settings-search-empty');
    if (!none) { this.fillShownRows(); return; }
    if (none.hidden !== (!q || shown > 0)) none.hidden = !q || shown > 0;
    const typed = this.body.querySelector('.settings-search')?.value.trim() || q;
    const html = none.hidden ? '' : `<strong>"${esc(typed)}"와 맞는 설정이 없습니다</strong><span>다른 낱말로 찾거나 위의 묶음에서 골라 보세요</span><button class="btn" data-settings-clear>검색 지우기</button>`;
    if (none.dataset.html !== html) { none.dataset.html = html; none.innerHTML = html; }
    this.fillShownRows();
  }
}

mixMethods(SettingsPage, sectionMethods);
mixMethods(SettingsPage, systemMethods);
mixMethods(SettingsPage, syncMethods);
mixMethods(SettingsPage, actionMethods);
