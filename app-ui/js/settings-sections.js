// 설정 — 묶음별 HTML 만들기: 검색·탭에 맞는 묶음(groupHtml), 개요(계정·OAuth·테마·앱), 채팅, 채널별 알림, 단축키, 백업(SettingsPage 메서드 묶음).
//   2026-12-08 settings.js 에서 옮겼다(내용 그대로). mixMethods(SettingsPage, sectionMethods) 로 클래스에 붙는다.
import { ACTIONS, FIXED, currentBindings, bindingLabel } from './shortcuts.js';
import { esc, rangeFillStyle } from './dom.js';
import { THEMES, THEME_LABELS, currentTheme } from './theme.js';
import { chatPrefs, blockedLabel } from './chat-prefs.js';
import { BACKGROUNDS, READING_WIDTHS } from './chat-extras.js';
import { kbd, IS_WINDOWS, saveDirPath, SECRET_STORE_LABEL } from './platform.js';
import { lastUpdateResult, updateSummary } from './update-check.js';
import { aboutHtml } from './settings-about.js';
import { usagePanelHtml } from './settings-usage.js';
import {
  SCHEMA, CHANNEL_NOTIFY_KEYS, customChannelNotifications, radioTabIndex, AUTO_CHECK, AUTO_INSTALL, NETWORK_PRESETS, netPresetHelp,
  CHAT_TOGGLES, CHAT_AVATAR_MODES, MERGED_CHAT_STYLES, DONATION_LIST_MODES, itemHtml,
} from './settings-schema.js';

export const sectionMethods = {
  /** 검색 중이면 모든 그룹, 아니면 선택 그룹. */
  groupHtml() {
    const sections = [];
    const want = (g) => this.query || g === this.group;
    if (want('overview')) sections.push(this.overviewHtml());
    for (const [g, title, items] of SCHEMA) {
      if (!want(g)) continue;
      // 성능 탭 맨 위 — 실시간 그래프 패널(검색 중엔 설정 줄만).
      if (g === 'usage' && !this.query) sections.push(usagePanelHtml());
      const adv = !this.query && items.some((i) => i.adv);
      sections.push(`<section class="settings-group" data-g="${g}"><h2>${esc(title)}${adv ? `<button class="link-btn adv-toggle" data-adv>${this.showAdvanced ? '고급 숨기기' : '고급 보기'}</button>` : ''}</h2>
        ${items.map((i) => itemHtml(i, this.settings)).join('')}</section>`);
      if (g === 'general' && title === '알림') sections.push(this.channelNotifyHtml());
      if (g === 'advanced' && title === '네트워크') {
        sections.push(`<section class="settings-group" data-g="advanced"><h2>네트워크 프리셋</h2><div class="setting" data-search="네트워크 프리셋 자동 밸런스 안정 저지연 고성능"><span class="setting-label">한 번에 맞추기<small>${esc(netPresetHelp(this.settings))}</small></span>
          <div class="segmented" role="radiogroup" aria-label="네트워크 프리셋">${NETWORK_PRESETS.map(([v, l], i) => { const on = v === this.settings.networkPreset; return `<button class="seg ${on ? 'active' : ''}" data-net-preset="${v}" role="radio" aria-checked="${on}" tabindex="${radioTabIndex(on, i, NETWORK_PRESETS.some(([x]) => x === this.settings.networkPreset))}">${l}</button>`; }).join('')}</div></div></section>`);
      }
    }
    if (want('chat')) sections.push(this.chatHtml());
    if (want('general')) sections.push(this.shortcutsHtml());
    if (want('advanced')) sections.push(this.backupHtml());
    if (want('about')) {
      const u = lastUpdateResult();
      sections.push(aboutHtml({ autoCheckHtml: itemHtml(AUTO_CHECK, this.settings) + itemHtml(AUTO_INSTALL, this.settings), updateText: u ? updateSummary(u) : '', searching: Boolean(this.query) }));
    }
    return sections.join('');
  },

  /** 개요 › 계정 줄. */
  accountHtml() {
    const auth = this.getAuth();
    return auth && auth.loggedIn
      ? `<div class="setting" data-account-row data-search="계정 로그아웃"><span class="setting-label">${esc(auth.nickname || '로그인됨')}<small>네이버 계정${auth.method === 'oauth' ? ' · 공식 로그인' : ''}</small></span><button class="btn" data-action="logout">로그아웃</button></div>`
      : '<div class="setting" data-account-row data-search="계정 로그인"><span class="setting-label">로그인되지 않음<small>팔로잉 목록과 채팅 참여에 네이버 로그인이 필요합니다</small></span><button class="btn primary" data-action="login">로그인</button></div>';
  },

  /**
   * 계정 상태가 바뀌었다(auth://changed) — 계정 줄과 OAuth 상태 글만 고친다. 예전엔 화면을 통째로 다시 그려, 다른 요청의 401 로
   * 다시 보낸 같은 상태에도 붙여 넣던 설정 JSON·OAuth Client ID·검색란 초점·펼친 고급 칸의 스크롤이 사라졌다.
   */
  refreshAccount() {
    const row = this.body.querySelector('[data-account-row]');
    if (!row) return;
    const t = document.createElement('template');
    t.innerHTML = this.accountHtml();
    const fresh = t.content.firstElementChild;
    if (row.innerHTML !== fresh.innerHTML || row.dataset.search !== fresh.dataset.search) {
      const had = row.contains(document.activeElement);
      row.replaceWith(fresh);
      this.applySearch();
      if (had) fresh.querySelector('button')?.focus({ preventScroll: true });
    }
    this.refreshOAuth();
  },

  overviewHtml() {
    const account = this.accountHtml();
    return `
      <section class="settings-group" data-g="overview"><h2>계정</h2>${account}</section>
      <section class="settings-group oauth-group" data-g="overview"><h2>치지직 OAuth 연동 <small class="muted">선택</small></h2>
        <div class="setting" data-search="oauth 치지직 연동 client id secret 개발자"><span class="setting-label">애플리케이션 자격 증명<small class="oauth-status">치지직 개발자 센터에 등록한 앱의 Client ID·Secret — ${SECRET_STORE_LABEL}에 저장합니다</small></span></div>
        <div class="oauth-form">
          <input type="text" name="clientId" placeholder="Client ID" autocomplete="off" spellcheck="false">
          <input type="password" name="clientSecret" placeholder="Client Secret" autocomplete="off">
          <button type="button" class="btn" data-oauth="save">저장</button>
          <button type="button" class="btn primary" data-oauth="connect">연결</button>
          <button type="button" class="link-btn" data-oauth="clear">지우기</button>
        </div>
      </section>
      <section class="settings-group" data-g="overview"><h2>화면</h2>
        <div class="setting" data-search="테마 다크 라이트 시스템">
          <span class="setting-label">테마<small>시스템은 ${IS_WINDOWS ? 'Windows' : 'macOS'} 화면 모드를 따릅니다</small></span>
          <div class="segmented" role="radiogroup" aria-label="테마">
            ${THEMES.map((t, i) => `<button class="seg ${t === currentTheme() ? 'active' : ''}" data-theme-choice="${t}" role="radio" aria-checked="${t === currentTheme()}" tabindex="${radioTabIndex(t === currentTheme(), i, true)}">${THEME_LABELS[t]}</button>`).join('')}
          </div>
        </div>
      </section>
      <section class="settings-group" data-g="overview"><h2>앱</h2>
        <div class="setting" data-search="알림 권한 시스템 알림"><span class="setting-label">시스템 알림 권한<small class="notify-status">방송 시작·멘션 알림에 필요합니다</small></span><span class="shortcut-edit"><button class="btn" data-sys="notify">권한 확인</button><button class="link-btn" data-sys="notify-settings">${IS_WINDOWS ? '알림 설정 열기' : '시스템 설정 열기'}</button></span></div>
        <div class="setting" data-search="딥 링크 cview url"><span class="setting-label">링크로 열기<small>cview://live?channelId=… · cview://search?q=… · cview://multilive</small></span></div>
      </section>`;
  },

  chatHtml() {
    const p = chatPrefs();
    // [76차] '후원·구독 표시'를 끄면 '후원만 보기'는 아무 일도 하지 않는다(chat-prefs.js) — 켜진 채 눌리는 대신 막아 둔다
    const chatToggleOff = (key, v) => key === 'showDonationsOnly' && v.showDonation === false;
    const toggle = ([key, label, help]) => `
      <label class="setting" data-search="${esc(`${label} ${help}`.toLowerCase())}"><span class="setting-label"><span id="chat-${key}-l">${esc(label)}</span><small id="chat-${key}-h">${esc(help)}</small></span>
        <span class="toggle"><input type="checkbox" data-chat="${key}" aria-labelledby="chat-${key}-l" aria-describedby="chat-${key}-h" ${p[key] ? 'checked' : ''}${chatToggleOff(key, p) ? ' disabled' : ''}><span></span></span></label>`;
    // pct — 0~1 값은 '80%'로 보이고 읽힌다(예전엔 음량·배경 강도가 0.8·0.55 처럼 날값으로 보였다). help — 단위·기준 설명.
    const pctText = (v) => `${Math.round(Number(v) * 100)}%`;
    const rangeInput = (attr, value, min, max, step, pct) => `<span class="range-field"><input type="range" class="air-range" ${rangeFillStyle(value, min, max)} min="${min}" max="${max}" step="${step}" value="${esc(value)}" ${attr}${pct ? ` data-pct="1" aria-valuetext="${esc(pctText(value))}"` : ''}><output aria-hidden="true">${esc(pct ? pctText(value) : value)}</output></span>`;
    const range = (key, label, min, max, step, { pct = false, help = '' } = {}) => `
      <label class="setting" data-search="${esc(`${label} ${help}`.toLowerCase())}"><span class="setting-label"><span id="chat-${key}-l">${esc(label)}</span>${help ? `<small id="chat-${key}-h">${esc(help)}</small>` : ''}</span>
        ${rangeInput(`data-chat="${key}" aria-labelledby="chat-${key}-l"${help ? ` aria-describedby="chat-${key}-h"` : ''}`, p[key], min, max, step, pct)}</label>`;
    const words = (p.blockedWords || []).map((w) => `<span class="word-chip">${esc(w)}<button data-remove-word="${esc(w)}" title="지우기" aria-label="${esc(`금지어 ${w} 지우기`)}">✕</button></span>`).join('');
    const kws = (p.highlightWords || []).map((w) => `<span class="word-chip">${esc(w)}<button data-remove-kw="${esc(w)}" title="지우기" aria-label="${esc(`강조 낱말 ${w} 지우기`)}">✕</button></span>`).join('');
    const marked = (p.highlightedUsers || []).map((u) => `<span class="word-chip">${esc((p.highlightedUserNames || {})[u] || u)}<button data-unhighlight="${esc(u)}" title="강조 해제" aria-label="${esc(`${(p.highlightedUserNames || {})[u] || u} 강조 해제`)}">해제</button></span>`).join('');
    const users = (p.blockedUsers || []).map((u) => `<span class="word-chip">${esc(blockedLabel(u))}<button data-unblock="${esc(u)}" title="차단 해제" aria-label="${esc(`${blockedLabel(u)} 차단 해제`)}">해제</button></span>`).join('');
    return `
      <section class="settings-group" data-g="chat"><h2>채팅 표시</h2>
        ${range('fontSize', '글자 크기', 11, 20, 1)}
        ${range('lineSpacing', '줄 간격', 0, 8, 1)}
        ${CHAT_TOGGLES.map(toggle).join('')}
        <label class="setting" data-search="채팅 아바타 프로필 사진 아이콘"><span class="setting-label">아바타<small>프로필 사진이 없는 시청자는 사람마다 다른 동물·캐릭터 아이콘으로 보여 줍니다</small></span>
          <select class="select" data-chat-str="chatAvatars">${CHAT_AVATAR_MODES.map(([v, l]) => `<option value="${v}" ${(p.chatAvatars || 'photo') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="setting" data-search="멀티채팅 통합 목록 줄 모양 촘촘 말풍선 아바타"><span class="setting-label">통합 목록 줄 모양<small>멀티채팅·멀티라이브에서 여러 채널이 섞이는 통합 목록 — 말풍선은 한 화면에 보이는 메시지가 절반 이하로 줄어듭니다</small></span>
          <select class="select" data-chat-str="mergedChatStyle">${MERGED_CHAT_STYLES.map(([v, l]) => `<option value="${v}" ${(p.mergedChatStyle === 'bubble' ? 'bubble' : 'compact') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="setting" data-search="후원 목록 표시 띠 칩 랭킹 단추"><span class="setting-label">후원 목록 표시<small>채팅 머리의 후원 단추를 누르면 후원·구독 목록이 열립니다 — 예전처럼 채팅 위쪽에 후원 칩 띠를 늘 둘 수도 있습니다</small></span>
          <select class="select" data-chat-str="donationList">${DONATION_LIST_MODES.map(([v, l]) => `<option value="${v}" ${(p.donationList === 'strip' ? 'strip' : 'button') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="setting" data-search="최대 표시 줄 수"><span class="setting-label">최대 표시 줄 수<small>오래된 메시지부터 지웁니다</small></span>
          <select class="select" data-chat="maxVisibleMessages">${[150, 300, 500, 1000].map((n) => `<option value="${n}" ${Number(p.maxVisibleMessages) === n ? 'selected' : ''}>${n}줄</option>`).join('')}</select></label>
      </section>
      <section class="settings-group" data-g="chat"><h2>읽기 폭 · 배경</h2>
        <label class="setting" data-search="읽기 폭 채팅 너비"><span class="setting-label">읽기 폭<small>넓은 채팅 창에서 메시지 줄 길이를 제한합니다</small></span>
          <select class="select" data-chat-str="readingWidth">${READING_WIDTHS.map(([v, l]) => `<option value="${v}" ${(p.readingWidth || 'full') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="setting" data-search="채팅 배경"><span class="setting-label">배경</span>
          <select class="select" data-chat-bg="mode">${BACKGROUNDS.map(([v, l]) => `<option value="${v}" ${(p.background || {}).mode === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="setting" data-search="배경 강도"><span class="setting-label">배경 강도</span>
          ${rangeInput('data-chat-bg="strength"', (p.background || {}).strength ?? 0.5, 0, 1, 0.05, true)}</label>
      </section>
      <section class="settings-group" data-g="chat"><h2>후원 읽어 주기(TTS)</h2>
        ${toggle(['ttsEnabled', '후원·구독 읽어 주기', '새 후원과 구독을 소리 내어 읽습니다 (/tts 로도 켜고 끔)'])}
        ${range('ttsVolume', '음량', 0, 1, 0.05, { pct: true })}
        ${range('ttsRate', '속도', 100, 400, 10, { help: '200 이 보통 빠르기입니다' })}
        <label class="setting" data-search="tts 음성 목소리"><span class="setting-label">목소리</span>
          <select class="select" data-chat-str="ttsVoiceIdentifier"><option value="">기본</option>${(window.speechSynthesis ? speechSynthesis.getVoices() : []).filter((v) => v.lang.startsWith('ko')).map((v) => `<option value="${esc(v.voiceURI)}" ${p.ttsVoiceIdentifier === v.voiceURI ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select></label>
        <div class="setting" data-search="tts 들어 보기 미리 듣기 견본 음량 속도 목소리"><span class="setting-label">들어 보기<small>지금 음량·속도·목소리로 견본 후원 문장을 읽습니다 — 읽어 주기를 켜기 전에 맞춰 볼 수 있어요</small></span>
          <button class="btn" type="button" data-tts-test>들어 보기</button></div>
      </section>
      <section class="settings-group" data-g="chat"><h2>필터 · 사용자 관리</h2>
        ${toggle(['chatFilterEnabled', '금지어 필터', '아래 단어가 들어간 메시지를 숨깁니다'])}
        <div class="setting column" data-search="금지어 필터 숨길 단어 추가"><div class="word-list">${words || '<span class="muted">금지어가 없습니다</span>'}</div>
          <form class="word-form" data-word-form><input type="text" maxlength="40" placeholder="숨길 단어 추가"><button class="btn">추가</button></form></div>
        <div class="setting column" data-search="강조 키워드 하이라이트 낱말 알림"><span class="setting-label">강조할 낱말<small>들어간 메시지를 멘션처럼 칠하고 '나를 부른 메시지'에 모읍니다 — 앱이 뒤에 있으면 멘션 알림처럼 알립니다</small></span>
          <div class="word-list">${kws || '<span class="muted">강조할 낱말이 없습니다</span>'}</div>
          <form class="word-form" data-kw-form><input type="text" maxlength="40" placeholder="강조할 낱말 추가"><button class="btn">추가</button></form></div>
        <div class="setting column" data-search="강조 사용자 하이라이트"><span class="setting-label">강조한 사용자<small>채팅의 닉네임을 눌러 강조할 수 있습니다</small></span>
          <div class="word-list">${marked || '<span class="muted">강조한 사용자가 없습니다</span>'}</div></div>
        <div class="setting column" data-search="차단 사용자"><span class="setting-label">차단한 사용자<small>채팅의 닉네임을 오른쪽 클릭해 차단할 수 있습니다</small></span>
          <div class="word-list">${users || '<span class="muted">차단한 사용자가 없습니다</span>'}</div></div>
      </section>`;
  },

  /** 설정 › 일반 › 채널별 알림 — 채널 화면의 🔔 로 바꾼 채널만. 토글 셋과 '기본으로'(저장한 줄 지우기). */
  channelNotifyHtml() {
    const rows = customChannelNotifications(this.settings.channelNotifications?.settings);
    const off = this.settings.general?.notificationsEnabled === false;
    const help = `채널 화면의 🔔 단추로 채널마다 끈 알림입니다${off ? ' · 지금은 위의 \'알림 사용\'이 꺼져 있어 모든 알림이 쉽니다' : ''}`;
    const row = ([id, v]) => {
      const name = v.channelName || id;
      const toggles = CHANNEL_NOTIFY_KEYS.map(([k, l]) => `<label class="cn-toggle"><span>${esc(l)}</span><span class="toggle"><input type="checkbox" data-cn-key="${k}" aria-label="${esc(`${name} ${l} 알림`)}" ${v[k] !== false ? 'checked' : ''}><span></span></span></label>`).join('');
      // [63차] '기본으로' 낭독 이름에 채널 — 줄마다 같은 이름이라 Tab 으로 지날 때 어느 채널인지 몰랐다
      return `<div class="setting cn-row" data-cn-id="${esc(id)}" data-cn-name="${esc(name)}" data-search="${esc(`채널별 알림 채널 알림 ${name}`.toLowerCase())}">
        <span class="setting-label ellipsis" title="${esc(name)}">${esc(name)}</span>
        <span class="cn-toggles">${toggles}<button class="link-btn" data-cn-reset aria-label="${esc(`${name} 알림 기본으로`)}">기본으로</button></span></div>`;
    };
    return `<section class="settings-group" data-g="general" data-channel-notify><h2>채널별 알림</h2>
      <div class="setting" data-search="채널별 알림 채널 알림 방송 시작 카테고리 제목"><span class="setting-label">채널마다 다르게<small>${esc(help)}</small></span></div>
      ${rows.length ? rows.map(row).join('') : '<div class="setting" data-search="채널별 알림 채널 알림"><span class="muted">채널마다 다르게 정한 알림이 없습니다 — 모든 팔로우 채널이 위의 설정을 따릅니다</span></div>'}</section>`;
  },

  shortcutsHtml() {
    const b = currentBindings();
    const rows = ACTIONS.map(([id, label, fixed]) => `
      <div class="setting" data-search="${esc(`단축키 키보드 ${label}`)}"><span class="setting-label">${esc(label)}${FIXED.has(id) ? '<small>메뉴가 정한 고정 키</small>' : ''}</span>
        ${FIXED.has(id) ? `<kbd class="kbd">${esc(fixed)}</kbd>` : `<span class="shortcut-edit"><kbd class="kbd">${esc(bindingLabel(b[id]))}</kbd><button class="btn" data-bind="${id}" aria-label="${esc(`${label} 단축키 바꾸기`)}">바꾸기</button><button class="link-btn" data-bind-reset="${id}" aria-label="${esc(`${label} 단축키 기본값으로`)}">기본값</button></span>`}
      </div>`).join('');
    return `<section class="settings-group" data-g="general"><h2>키보드 단축키</h2>${rows}
      <div class="setting" data-search="단축키 키보드 목록"><span class="setting-label">전체 단축키 목록<small>${IS_WINDOWS ? kbd('창 오른쪽 위 메뉴 단추와 ⌘/ 로 볼 수 있습니다 · ⌘(Ctrl)가 들어간 단축키는 메뉴에도 반영됩니다') : kbd('메뉴 막대와 ⌘/ 로 볼 수 있습니다 · ⌘ 가 들어간 단축키는 메뉴 막대에도 반영됩니다')}</small></span><button class="btn" data-open-shortcuts>보기</button></div></section>`;
  },

  backupHtml() {
    return `<section class="settings-group" data-g="advanced"><h2>백업 · 초기화</h2>
      <div class="setting" data-search="설정 내보내기 백업"><span class="setting-label">설정 내보내기<small>모든 설정을 JSON 파일로 ${esc(saveDirPath('download'))} 에 저장합니다</small></span><button class="btn" data-export>내보내기</button></div>
      <div class="setting column" data-search="설정 가져오기 복원"><span class="setting-label">설정 가져오기<small>내보낸 JSON 내용을 붙여 넣으세요</small></span>
        <form class="word-form import-form" data-import><textarea rows="4" spellcheck="false" autocomplete="off" aria-label="가져올 설정 JSON" placeholder='{"player": …}'></textarea><button class="btn">가져오기</button></form></div>
      <div class="setting" data-search="초기화 기본값"><span class="setting-label">모든 설정 초기화<small>로그인·시청 기록은 그대로 둡니다</small></span><button class="btn danger" data-reset-all aria-haspopup="dialog">초기화…</button></div>
    </section>`;
  },
};
