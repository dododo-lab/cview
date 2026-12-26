// 채팅 입력부 — 이모티콘 선택기(CHT-01), 자동완성(:이모티콘·@멘션, CHT-02), 남은 글자 수, 입력 기록(↑/↓).
// 예전엔 ChatPanel 안에 있어 멀티채팅 통합 입력(multichat.js)에는 이것들이 하나도 없었다. 이제 두 곳이 같은 입력부를 쓴다.
// 이모티콘·닉네임 목록은 입력부가 갖지 않고 `source()` 가 돌려준 채팅 패널에서 그때그때 읽는다 — 통합 입력은 '보낼 채널'이
// 바뀌면 그 채널 패널의 이모티콘·최근 닉네임으로 바뀐다.
import { esc, safeUrl, toast, imageSrc, hideWithExit } from './dom.js';
import { CHAT_COMMANDS } from './chat-extras.js';
import { chatPrefs, getMyNickname } from './chat-prefs.js';
import { SUPPORT_ICON, commerceEnabled } from './support.js';
import { toggleSupportQuickMenu, closeSupportQuickMenu, closeStaleSupportQuickMenu } from './support-hub-quick.js';

// 글자 수 표시 — 입력 제한(index.html maxlength, Rust MAX_CHAT_LENGTH 100)에 가까워지면 남은 글자를 보인다.
const COUNT_FROM = 80;
// 입력 기록(↑/↓)으로 되부를 수 있는 보낸 메시지 수
const HISTORY_MAX = 30;
// 최근 쓴 이모티콘(선택기 '최근' 탭) — 모든 채팅 입력이 함께 쓰는 기기별 목록. 이 채널에서 쓸 수 있는 것만 보인다.
const RECENT_KEY = 'cview.chat.recentEmoticons';
const RECENT_MAX = 24;
let SEQ = 0;
// 채널별 쓰던 글(27차) — 채널을 바꾸면(시청 화면 전환·채팅 창 '채널 바꾸기') 쓰던 글을 앞 채널 몫으로 두고, 그 채널로 돌아오면
// 되살린다. 예전엔 쓰던 글이 입력창에 그대로 남아 새 채널에 그대로 보내지거나(앞 채널 사람에게 쓴 @멘션까지), 지우고 나면
// 돌아와도 사라졌다. 이 창에서만(메모리), 최근 DRAFT_MAX 채널·DRAFT_TTL_MS 안의 것만.
const DRAFT_MAX = 20;
const DRAFT_TTL_MS = 30 * 60_000;
const drafts = new Map(); // channelId → { text, at }

/** 검사용 — 채널별 쓰던 글. */
export function __drafts() {
  return new Map([...drafts].map(([k, v]) => [k, v.text]));
}

/** 최근 쓴 이모티콘 ID(최근이 앞). 저장소를 못 쓰면 빈 목록. */
export function recentEmoticonIds() {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(v) ? v.map((e) => (e && typeof e.id === 'string' ? e.id : '')).filter(Boolean).slice(0, RECENT_MAX) : [];
  } catch { return []; }
}

/** 이모티콘을 쓴 것으로 남긴다 — 이미 있으면 맨 앞으로. */
export function rememberEmoticon(id) {
  if (!id) return;
  const next = [id, ...recentEmoticonIds().filter((x) => x !== id)].slice(0, RECENT_MAX);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next.map((x) => ({ id: x })))); } catch { /* 이번 실행만 */ }
}

const CLOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
const SMILE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><circle cx="9" cy="10" r=".6" fill="currentColor"/><circle cx="15" cy="10" r=".6" fill="currentColor"/></svg>';

/**
 * @typedef {object} ComposerSource 이모티콘·닉네임을 읽어 올 채팅 패널(ChatPanel 과 같은 모양)
 * @property {() => object[]} packs 이모티콘 팩(채널 팩 + 채팅에서 본 이모티콘)
 * @property {() => {id: string, name: string, url: string}[]} allEmoticons
 * @property {Map<string, number>} recentNicks 닉네임 → 마지막 시각
 * @property {boolean} [emoticonError] 불러오기 실패
 * @property {string|null} [channelId]
 * @property {(channelId: string) => void} [loadEmoticons]
 */

/** 채팅 입력의 글자 한도(코드포인트, 백엔드 MAX_CHAT_LENGTH 와 같은 셈) — ChatComposer 가 maxlength 를 늘려 두어도 처음 값을 쓴다. */
function maxChars(input) {
  const saved = Number(input.dataset.maxChars);
  if (saved > 0) return saved;
  return input.maxLength > 0 ? input.maxLength : 100;
}

/**
 * 입력창 앞에 `@닉네임 ` 을 넣는다 — 보낼 수 없으면 알리고, 100자를 넘기면 넣지 않는다. input 이벤트를 보내
 * 그 입력창의 ChatComposer 가 글자 수·자동완성을 다시 본다(입력부를 직접 잡지 못하는 멀티라이브 통합 목록이 쓴다).
 * @returns {boolean} 넣었는가
 */
export function mentionInto(input, nick) {
  // [82차] 명령 전용 입력(보낼 수 없는 방)도 멘션은 넣지 않는다 — 넣어도 보낼 수 없다
  if (!input || input.disabled || input.dataset.commandOnly) {
    // 까닭을 함께 — 입력창 자리 글(로그인 전·연결 중·끊김)을 그대로 쓴다. 예전엔 로그인 전에도 '보낼 수 없습니다'뿐이었다.
    const why = input && input.placeholder && !/입력하세요/.test(input.placeholder) ? input.placeholder.replace(/ · \/명령은 쓸 수 있어요$/, '') : '';
    toast(why ? `지금은 채팅을 보낼 수 없습니다 — ${why.replace(/…$/, '')}` : '지금은 채팅을 보낼 수 없습니다');
    return false;
  }
  // 이미 그 사람에게 쓰는 중이면(답장 단추를 두 번 누름·말풍선과 줄 막대에서 한 번씩) 다시 붙이지 않는다 — 예전엔
  // '@사과 @사과 '처럼 겹쳐 붙었다. 초점·커서만 끝으로.
  if (input.value.startsWith(`@${nick} `)) {
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(end, end);
    return true;
  }
  const next = `${`@${nick} ${input.value}`.trimEnd()} `;
  const max = maxChars(input);
  if ([...next].length > max) { toast(`채팅은 ${max}자까지 쓸 수 있습니다`, 1500); return false; }
  input.value = next;
  input.focus();
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

export class ChatComposer {
  /**
   * @param {HTMLFormElement} form 입력 폼(.chat-input) — 안의 첫 text input 을 쓴다
   * @param {{ source: () => ComposerSource|null, host?: HTMLElement }} opts host — 글자 수를 보일 때 has-count 를 붙일 상자
   */
  constructor(form, { source, host = form }) {
    this.form = form;
    this.host = host;
    this.source = source;
    this.input = form.querySelector('input[type="text"], input:not([type])');
    const send = form.querySelector('button[type="submit"]');
    if (send && !send.hasAttribute('aria-label')) send.setAttribute('aria-label', '채팅 보내기');
    this.cleanups = [];
    SEQ += 1;
    this.uid = `cc${SEQ}`;
    // 고른 탭 — 'recent'(최근 쓴 것) 또는 팩 번호 문자열. 처음 열 때 정한다.
    this.pickerTab = null;

    this.emojiButton = document.createElement('button');
    this.emojiButton.type = 'button';
    this.emojiButton.className = 'icon-btn chat-emoji-btn';
    this.emojiButton.title = '이모티콘';
    this.emojiButton.setAttribute('aria-label', '이모티콘');
    this.emojiButton.setAttribute('aria-expanded', 'false');
    this.emojiButton.setAttribute('aria-haspopup', 'dialog'); // [79차] 후원 단추(aria-haspopup=menu)처럼 열리는 것을 알린다
    this.emojiButton.innerHTML = SMILE;
    this.input.before(this.emojiButton);
    // 응원 빠른 단추 — 치즈·영상·미션·구독과 바로 금액(금액만 채워 응원 센터를 연다).
    this.supportButton = document.createElement('button');
    this.supportButton.type = 'button';
    this.supportButton.className = 'icon-btn chat-support-btn';
    this.supportButton.title = '후원·구독';
    this.supportButton.setAttribute('aria-label', '후원·구독');
    this.supportButton.setAttribute('aria-haspopup', 'menu');
    this.supportButton.setAttribute('aria-expanded', 'false');
    this.supportButton.innerHTML = SUPPORT_ICON.cheese;
    if (!commerceEnabled()) this.supportButton.hidden = true;
    this.input.after(this.supportButton);
    this.supportButton.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!commerceEnabled()) return;
      this.closePicker?.();
      const s = this.source();
      const target = s?.channelId ? { channelId: s.channelId, channelName: s.channelName || '', multi: Boolean(form.closest('.page-multilive')) } : null;
      toggleSupportQuickMenu(this.supportButton, target);
    });
    this.cleanups.push(() => closeSupportQuickMenu());
    this.picker = document.createElement('div');
    this.picker.className = 'emoji-picker';
    this.picker.setAttribute('role', 'dialog');
    this.picker.setAttribute('aria-label', '이모티콘 고르기');
    this.picker.hidden = true;
    form.append(this.picker);
    this.emojiButton.addEventListener('click', (e) => { e.stopPropagation(); this.togglePicker(); });
    this.picker.addEventListener('click', (e) => this.onPickerClick(e));
    // [79차] 초점을 받은 이모티콘 칸이 Tab 자리를 이어 받는다(roving tabindex — renderPicker). Tab 으로 선택기 밖(입력창·이모티콘
    //   단추가 아닌 곳)으로 나가면 닫는다 — 예전엔 선택기가 채팅 목록을 덮은 채 남았다.
    this.picker.addEventListener('focusin', (e) => {
      const cell = e.target.closest?.('.emoji-cell');
      if (!cell || cell.tabIndex === 0) return;
      for (const c of this.picker.querySelectorAll('.emoji-cell[tabindex="0"]')) c.tabIndex = -1;
      cell.tabIndex = 0;
    });
    this.picker.addEventListener('focusout', (e) => {
      const to = e.relatedTarget;
      if (!to || this.picker.contains(to) || to === this.emojiButton || to === this.input) return;
      this.closePicker();
    });
    // 검색어가 바뀌면 결과를 맨 위부터 — 예전엔 팩을 내려 보던 스크롤이 남아 결과 첫 줄이 위로 가려졌다.
    this.picker.addEventListener('input', () => {
      this.renderPicker();
      const grid = this.picker.querySelector('.emoji-grid');
      if (grid) grid.scrollTop = 0;
    });
    // Esc 로 닫고 입력창으로 돌아간다(예전엔 검색칸에 초점이 있어도 Esc 가 먹지 않았다).
    this.picker.addEventListener('keydown', (e) => {
      // 검색칸에서 한글을 조합하는 중의 Esc·↓ 는 조합을 끝내거나 취소하는 키다 — 선택기를 닫거나 첫 칸으로 옮기지 않는다(40차).
      // 예전엔 조합 검사가 Enter 에만 있어 '고양'을 치다 Esc 를 누르면 선택기가 닫혔다. 바깥 Esc(시트·화면 닫기)로도 넘기지 않는다.
      if ((e.isComposing || e.keyCode === 229) && e.target.matches('.emoji-search')) {
        if (e.key === 'Enter') e.preventDefault();
        if (e.key === 'Escape') e.stopPropagation();
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.closePicker(); this.input.focus(); return; }
      // 검색칸 Enter — 선택기는 채팅 폼 안이라 예전엔 Enter 가 폼을 제출해 쓰던 채팅이 그대로 보내졌다(이모티콘은 안 들어감).
      // 이제 첫 결과를 넣는다(한글 조합을 끝내는 Enter 는 넣지 않고 제출만 막는다).
      if (e.key === 'Enter' && e.target.matches('.emoji-search')) {
        e.preventDefault();
        if (!e.isComposing && e.keyCode !== 229) this.picker.querySelector('.emoji-cell')?.click();
        return;
      }
      this.onPickerKey(e);
    });
    // 지나온 길(composedPath)로 본다 — 팩 탭을 누르면 탭 줄을 다시 그려 누른 단추가 문서에서 떨어진다. 예전엔
    // contains(e.target) 이 거짓이 되어 탭을 누를 때마다 선택기가 닫혔다(다른 팩을 고를 수 없었다).
    const onDocDown = (e) => {
      if (this.picker.hidden) return;
      const path = e.composedPath ? e.composedPath() : [e.target];
      if (!path.includes(this.picker) && !path.includes(this.emojiButton)) this.closePicker();
    };
    document.addEventListener('pointerdown', onDocDown);
    this.cleanups.push(() => document.removeEventListener('pointerdown', onDocDown));

    this.autocomplete = document.createElement('div');
    this.autocomplete.className = 'chat-autocomplete';
    this.autocomplete.hidden = true;
    // 콤보박스 — 화면 읽기가 후보 목록과 고른 후보를 알 수 있게.
    this.autocomplete.id = `${this.uid}-ac`;
    this.autocomplete.setAttribute('role', 'listbox');
    this.autocomplete.setAttribute('aria-label', '자동 완성');
    this.input.setAttribute('role', 'combobox');
    this.input.setAttribute('aria-autocomplete', 'list');
    this.input.setAttribute('aria-controls', this.autocomplete.id);
    this.input.setAttribute('aria-expanded', 'false');
    if (!this.input.hasAttribute('aria-label')) this.input.setAttribute('aria-label', '채팅 입력');
    // 남은 글자 수 — 제한에 가까울 때만 보인다.
    this.counter = document.createElement('span');
    this.counter.className = 'chat-count';
    this.counter.hidden = true;
    this.counter.setAttribute('aria-live', 'polite');
    this.input.after(this.counter);
    this.history = [];
    this.historyAt = -1;
    form.append(this.autocomplete);
    // maxlength 는 UTF-16 단위로 세서 이모지(2단위)를 쓰면 표시는 '50/100' 인데 더 칠 수 없었다. 한도는 코드포인트로
    // 따로 들고(data-max-chars), maxlength 는 남은 글자만큼 넉넉히 다시 건다. 붙여넣기·엔진 차이로 넘치면 잘라 낸다.
    this.input.dataset.maxChars = String(maxChars(this.input));
    this.input.addEventListener('input', (e) => {
      if (!e.isComposing) this.clampToLimit();
      this.updateAutocomplete(); this.renderCount(); this.historyAt = -1;
    });
    // 한글 조합 중인가 — 조합을 끝내는 Enter 로 온 submit 은 받지 않는다(acceptSubmit).
    this.composing = false;
    this.input.addEventListener('compositionstart', () => { this.composing = true; });
    this.input.addEventListener('compositionend', () => { this.composing = false; this.clampToLimit(); this.renderCount(); });
    // 초점이 떠나면 후보 목록도 닫는다 — 예전엔 다른 곳을 눌러도 목록이 떠 있었고, 돌아와 Enter 를 누르면 보내지 않고
    // 그때의 후보를 넣었다. 후보 누르기는 mousedown 기본 동작을 막아 초점이 떠나지 않는다.
    this.input.addEventListener('blur', () => { this.composing = false; this.setAutocompleteOpen(false); });
    // 커서만 옮겨도(←/→·Home/End·클릭) 후보를 다시 본다 — 예전엔 '@ab' 뒤에서 ← 로 커서를 옮긴 채 고르면 커서 뒤
    // 글자가 남아 '@사과 b'가 됐다(후보를 고를 자리는 옛 커서 기준).
    const recheck = () => { if (!this.autocomplete.hidden) this.updateAutocomplete(); };
    this.input.addEventListener('click', recheck);
    this.input.addEventListener('keyup', (e) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) recheck(); });
    this.input.addEventListener('paste', (e) => this.onPaste(e));
    this.renderCount();
    this.input.addEventListener('keydown', (e) => this.onInputKey(e));
    this.autocomplete.addEventListener('mousedown', (e) => {
      const item = e.target.closest('[data-ac]');
      if (item) { e.preventDefault(); this.applyAutocomplete(item.dataset.ac); }
    });
  }

  destroy() {
    // 패널을 버려도(멀티채팅 채널 닫기·시청 화면 다시 만들기) 쓰던 글은 그 채널 몫으로 남긴다.
    if (this.draftChannel) this.keepDraft(this.draftChannel);
    for (const fn of this.cleanups.splice(0)) fn();
  }

  /** 보낼 수 있는가에 맞춰 이모티콘 단추도 함께 켜고 끈다(입력·보내기 단추는 쓰는 쪽이). */
  setEnabled(on) {
    this.syncDraft();
    // 닫기를 먼저 — 단추를 먼저 끄면 closePicker 의 초점 복귀(emojiButton.focus)가 듣지 않아 초점이 body 로 떨어진다
    if (!on) { this.closePicker(); this.setAutocompleteOpen(false); }
    this.emojiButton.disabled = !on;
    // [82차] 후원 빠른 메뉴가 앞 채널을 가리키면 닫는다(채널이 바뀌었다) — 눌러서 앞 채널 후원 창이 열리지 않게
    closeStaleSupportQuickMenu(this.supportButton, this.source()?.channelId || '');
  }

  /** 쓰던 글을 그 채널 몫으로 둔다(빈 글이면 지운다). */
  keepDraft(channelId) {
    const text = this.input.value;
    drafts.delete(channelId);
    if (!text.trim()) return;
    drafts.set(channelId, { text, at: Date.now() });
    while (drafts.size > DRAFT_MAX) drafts.delete(drafts.keys().next().value);
  }

  /**
   * [79차] 보내기가 끝나기 전에 채널이 바뀌었으면 보낸 글이 앞 채널 몫의 쓰던 글(keepDraft)로 남는다 — 예전엔 돌아오면 이미 보낸
   * 글이 입력창에 다시 들어 있어 한 번 더 보내기 쉬웠다. 보내기에 성공하면 그 채널 몫에서 보낸 글을 뺀다(이어 친 글은 남긴다).
   */
  forgetSentDraft(channelId, submitted) {
    const d = channelId && drafts.get(channelId);
    if (!d || !submitted) return;
    if (d.text === submitted) drafts.delete(channelId);
    else if (d.text.startsWith(submitted)) {
      const rest = d.text.slice(submitted.length).replace(/^\s+/, '');
      if (rest.trim()) d.text = rest; else drafts.delete(channelId);
    }
  }

  /**
   * 채널이 바뀌었으면 쓰던 글을 앞 채널 몫으로 두고 새 채널 몫을 되살린다 — 쓰는 쪽은 연결 상태가 바뀔 때마다 setEnabled 를
   * 부르므로 여기서 본다. 이 입력부를 가진 패널(source().composer)일 때만 — 멀티채팅 통합 입력의 '보낼 채널' 바꾸기는
   * 같은 글을 다른 채널로 보내려는 것이라 그대로 둔다.
   */
  syncDraft(next) {
    const s = this.source();
    if (!s || s.composer !== this) return;
    // next — 곧 이을 채널(multilive.syncChat). 이을 때까지 그 채널 몫으로 둔다 — 그사이 상태 갱신이 와도 앞 채널 글로 되돌아가지 않게.
    if (next !== undefined) this.draftNext = next;
    if (this.draftNext === s.channelId) this.draftNext = null;
    const ch = this.draftNext || s.channelId || null;
    if (ch === (this.draftChannel ?? null)) return;
    const prev = this.draftChannel ?? null;
    if (prev) this.keepDraft(prev);
    this.draftChannel = ch;
    const d = ch ? drafts.get(ch) : null;
    if (ch) drafts.delete(ch);
    const back = d && Date.now() - d.at < DRAFT_TTL_MS ? d.text : '';
    // 처음 연결(앞 채널 없음)이면 이미 쓰고 있던 글은 지우지 않는다.
    if (!prev && !back) return;
    if (!prev && this.input.value) return;
    this.input.value = back;
    this.historyAt = -1;
    this.setAutocompleteOpen(false);
    this.renderCount();
  }

  /** 자동완성이 열려 있으면 Enter 는 후보 고르기 — 쓰는 쪽 submit 이 보내지 않게 묻는다. */
  get choosing() {
    return !this.autocomplete.hidden;
  }

  /**
   * 보내기 submit 을 받아도 되나 — Enter(조합 중 등)로 온 submit 은 후보가 열려 있으면 막고, 보내기 단추를 눌러 온
   * submit(`e.submitter`)은 후보를 닫고 보낸다. 예전엔 후보가 열린 채 단추를 누르면 아무 일도 없었다(닫는 처리도 없음).
   */
  acceptSubmit(e) {
    // 조합 중 Enter — 엔진에 따라 조합을 끝내는 Enter 가 submit 까지 일으켜, 마지막 글자가 빠진 채 보내지거나 보낸 뒤
    // 조합 글자가 입력창에 다시 남았다. 조합이 끝난 다음 Enter 로 보낸다(보내기 단추는 그대로 보낸다).
    if (this.composing && !(e && e.submitter)) return false;
    if (!this.choosing) return true;
    if (!e || !e.submitter) return false;
    this.setAutocompleteOpen(false);
    return true;
  }

  // ── 글자 수·기록 ─────────────────────────

  /** 보낸 메시지를 입력 기록에 — 같은 말을 연달아 보내면 한 번만. */
  remember(text) {
    if (this.history[this.history.length - 1] !== text) this.history.push(text);
    if (this.history.length > HISTORY_MAX) this.history.shift();
    this.historyAt = -1;
  }

  /** ↑/↓ 입력 기록 — 입력창이 비었거나 기록을 넘기는 중일 때만(쓰던 글의 커서 이동은 그대로). */
  recall(dir) {
    if (!this.history.length) return false;
    const browsing = this.historyAt >= 0;
    if (!browsing && (dir > 0 || this.input.value)) return false;
    let at = browsing ? this.historyAt + dir : this.history.length - 1;
    if (at < 0) at = 0;
    if (at >= this.history.length) { this.historyAt = -1; this.input.value = ''; this.renderCount(); return true; }
    this.historyAt = at;
    this.input.value = this.history[at];
    const end = this.input.value.length;
    this.input.setSelectionRange(end, end);
    this.renderCount();
    return true;
  }

  /** 코드포인트 한도를 넘었으면 뒤를 잘라 낸다(조합 중에는 부르지 않는다). */
  clampToLimit() {
    const max = maxChars(this.input);
    const chars = [...this.input.value];
    if (chars.length <= max) return;
    this.input.value = chars.slice(0, max).join('');
    toast(`채팅은 ${max}자까지 쓸 수 있습니다`, 1500);
  }

  /**
   * 붙여넣기 — 한 줄 입력이라 여러 줄 글의 줄바꿈은 엔진이 그냥 지워 'a\nb' 가 'ab' 로 붙었다(낱말이 이어 붙음). 줄바꿈·탭은
   * 띄어쓰기 하나로 바꾸고, 한도를 넘으면 붙여 넣는 글의 뒤를 잘라 커서 뒤에 쓰던 글은 지킨다(예전엔 maxlength 가 UTF-16
   * 단위로 잘라 이모지 반쪽이 남거나, clampToLimit 이 커서 뒤 글을 잘랐다). 그대로 들어가는 짧은 한 줄은 엔진에 맡긴다(되돌리기 유지).
   */
  onPaste(e) {
    const raw = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    if (!raw) return;
    const el = this.input;
    const max = maxChars(el);
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const kept = [...el.value.slice(0, start)].length + [...el.value.slice(end)].length;
    const text = raw.replace(/[\r\n\t\v\f\u2028\u2029]+/g, ' ');
    const chars = [...text];
    const room = Math.max(0, max - kept);
    if (text === raw && chars.length <= room) return;
    e.preventDefault();
    const put = chars.slice(0, room).join('');
    el.setRangeText(put, start, end, 'end');
    if (chars.length > room) toast(`채팅은 ${max}자까지 쓸 수 있습니다 — 붙여 넣은 글 중 ${chars.length - room}자는 넣지 않았습니다`, 2200);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** 남은 글자 수 — 제한에 가까울 때만. maxlength 도 남은 글자에 맞춰 다시 건다. */
  renderCount() {
    const max = maxChars(this.input);
    const n = [...this.input.value].length;
    this.input.maxLength = this.input.value.length + Math.max(0, max - n) * 2; // 남은 글자가 모두 이모지여도 들어가게(넘치면 clampToLimit)
    const show = n >= COUNT_FROM;
    this.counter.hidden = !show;
    this.host.classList.toggle('has-count', show);
    if (!show) return;
    // [79차] (aria-live 는 글을 바꾸기 전에) 남은 글자는 20·10·5·0 에 닿을 때만 읽어 준다 — 예전엔 80자부터 키를 누를 때마다 숫자를 읽어 쓰는 글이 묻혔다.
    const left = Math.max(0, max - n);
    const live = left !== this.spokenLeft && [20, 10, 5, 0].includes(left) ? 'polite' : 'off';
    if (live === 'polite') this.spokenLeft = left;
    if (this.counter.getAttribute('aria-live') !== live) this.counter.setAttribute('aria-live', live);
    this.counter.textContent = `${n}/${max}`;
    this.counter.classList.toggle('full', n >= max);
    this.counter.setAttribute('aria-label', n >= max ? `${max}자까지 쓸 수 있습니다` : `${max - n}자 남음`);
  }

  /** 입력 제한(maxlength 100 = 백엔드 MAX_CHAT_LENGTH) 안인가 — 넘으면 알리고 넣지 않는다. 멘션·이모티콘을 코드로 넣으면
   *  maxlength 가 막지 않아, 100자를 넘긴 글이 보낼 때 뒤가 잘렸다(글자 수 표시도 갱신되지 않았다). */
  fitsInput(value) {
    const max = maxChars(this.input);
    if ([...value].length <= max) return true;
    toast(`채팅은 ${max}자까지 쓸 수 있습니다`, 1500);
    return false;
  }

  /** @닉네임 을 입력 앞에 넣는다(줄 메뉴·닉네임 말풍선의 '멘션'). */
  mention(nick) {
    mentionInto(this.input, nick);
  }

  insertAtCaret(text) {
    const el = this.input;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const next = el.value.slice(0, start) + text + el.value.slice(end);
    if (!this.fitsInput(next)) return false;
    el.value = next;
    const pos = start + text.length;
    el.focus();
    el.setSelectionRange(pos, pos);
    // 입력 기록을 넘기던 중이면 그만 넘긴다 — 예전엔 ↑ 로 부른 글에 이모티콘을 넣은 뒤 ↑ 를 누르면 넣은 글이 다음 기록으로 덮였다.
    this.historyAt = -1;
    this.renderCount();
    return true;
  }

  // ── 이모티콘 선택기 (CHT-01) ─────────────

  packs() {
    const s = this.source();
    return s ? s.packs() : [];
  }

  allEmoticons() {
    const s = this.source();
    return s ? s.allEmoticons() : [];
  }

  closePicker(restore = false) {
    if (this.picker.hidden) return;
    const inside = this.picker.contains(document.activeElement);
    hideWithExit(this.picker);
    this.emojiButton.setAttribute('aria-expanded', 'false');
    if (restore || inside) this.emojiButton.focus({ preventScroll: true });
  }

  togglePicker() {
    if (!this.picker.hidden) { this.closePicker(true); return; }
    // 닫는 움직임(복제)이 남아 있으면 지운다 — 곧바로 다시 열면 사라지는 복제와 새 선택기가 겹쳐 두 개로 보였다.
    const ghost = this.picker.nextElementSibling;
    if (ghost && ghost.classList.contains('exit-ghost')) ghost.remove();
    this.emojiButton.setAttribute('aria-expanded', 'true');
    // 틀은 한 번만 만든다 — 다시 열면 직전 검색어·스크롤이 그대로다(예전엔 열 때마다 innerHTML 을 새로 써 지워졌다).
    if (!this.picker.querySelector('.emoji-search')) {
      this.picker.innerHTML = `
        <input type="search" class="emoji-search" placeholder="이모티콘 검색" autocomplete="off" aria-label="이모티콘 검색">
        <div class="emoji-tabs"></div>
        <div class="emoji-grid" role="group" aria-label="이모티콘"></div>`;
    }
    // 불러오지 못했던 채널이면 다시 묻는다(열 때 한 번).
    const s = this.source();
    if (s && s.emoticonError && s.channelId && !(s.emoticons || []).length && s.loadEmoticons) s.loadEmoticons(s.channelId);
    const grid = this.picker.querySelector('.emoji-grid');
    const scroll = grid.scrollTop;
    this.picker.hidden = false;
    this.fitPicker();
    this.renderPicker();
    grid.scrollTop = scroll;
    this.picker.querySelector('.emoji-search').focus();
  }

  /** [79차] 선택기 높이를 담은 칸 안으로 — CSS 는 창 높이(100vh)만 보아, 멀티채팅 격자의 낮은 칸(overflow: hidden)에서는
   *  검색칸·팩 탭이 칸 위로 넘어가 잘렸다. 열 때 한 번, 입력 줄 위 칸 높이를 재 넘지 않게 한다(넉넉하면 CSS 상한 340px 그대로). */
  fitPicker() {
    const box = this.form.closest('.chat');
    if (!box) return;
    const room = Math.floor(this.form.getBoundingClientRect().top - box.getBoundingClientRect().top - 10);
    this.picker.style.maxHeight = room > 0 && room < 340 ? `${Math.max(150, room)}px` : '';
  }

  /** 선택기 키보드 — 칸 사이를 ←→↑↓ 로(줄 너비는 칸 위치로 잰다), 검색칸에서 ↓ 는 첫 칸, 첫 줄에서 ↑ 는 검색칸. */
  onPickerKey(e) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const search = this.picker.querySelector('.emoji-search');
    const cells = [...this.picker.querySelectorAll('.emoji-cell')];
    if (!cells.length) return;
    if (e.target === search) {
      if (e.key !== 'ArrowDown') return;
      e.preventDefault();
      cells[0].focus();
      return;
    }
    // 팩 탭 줄 — ←/→ 로 탭 사이, ↓ 는 첫 칸(예전엔 탭 위 화살표가 아무것도 하지 않았다)
    const tab = e.target.closest('.emoji-tab');
    if (tab) {
      const tabs = [...this.picker.querySelectorAll('.emoji-tab')];
      e.preventDefault();
      if (e.key === 'ArrowDown') { cells[0].focus(); return; }
      if (e.key === 'ArrowUp') { search.focus(); return; }
      if (e.key === 'Home' || e.key === 'End') { tabs[e.key === 'Home' ? 0 : tabs.length - 1].focus(); return; }
      const t =tabs.indexOf(tab) + (e.key === 'ArrowRight' ? 1 : -1);
      tabs[(t + tabs.length) % tabs.length].focus();
      return;
    }
    const i = cells.indexOf(e.target.closest('.emoji-cell'));
    if (i < 0) return;
    e.preventDefault();
    // Home/End — 첫·마지막 칸(팩이 길면 화살표로 끝까지 가기 힘들었다)
    if (e.key === 'Home' || e.key === 'End') { cells[e.key === 'Home' ? 0 : cells.length - 1].focus(); return; }
    const top = cells[0].offsetTop;
    let cols = cells.findIndex((c) => c.offsetTop !== top);
    if (cols < 0) cols = cells.length;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
    const j = i + step;
    if (j < 0) { if (e.key === 'ArrowUp') search.focus(); return; }
    cells[Math.min(cells.length - 1, j)].focus();
  }

  renderPicker() {
    const tabs = this.picker.querySelector('.emoji-tabs');
    const grid = this.picker.querySelector('.emoji-grid');
    if (!tabs || !grid) return;
    const packs = this.packs();
    if (!packs.length) {
      // 네트워크 실패와 '목록 없음'을 가른다 — 예전엔 실패해도 '이 채널은 주지 않습니다'라고 했다.
      const s = this.source();
      grid.innerHTML = s && s.emoticonError
        ? '<div class="tray-empty">이모티콘 목록을 불러오지 못했습니다 — 닫았다 다시 열면 다시 시도합니다</div>'
        : '<div class="tray-empty">이 채널은 이모티콘 목록을 주지 않습니다 — 채팅에 이모티콘이 보이면 여기에 모입니다</div>';
      tabs.innerHTML = '';
      return;
    }
    const q = (this.picker.querySelector('.emoji-search').value || '').trim().toLowerCase();
    // 최근 쓴 것 — 이 채널에서 쓸 수 있는 것만(다른 채널의 구독 이모티콘은 여기서 보낼 수 없다).
    const all = this.allEmoticons();
    const byId = new Map(all.map((e) => [e.id, e]));
    const recent = recentEmoticonIds().map((id) => byId.get(id)).filter(Boolean);
    const keys = [...(recent.length ? ['recent'] : []), ...packs.map((_, i) => String(i))];
    if (!keys.includes(this.pickerTab)) this.pickerTab = keys.includes('0') ? '0' : keys[0];
    // 탭을 다시 그리기 전 초점 — 키보드로 탭을 고르면 누른 단추가 지워져 초점이 body 로 떨어졌다.
    const focusedTab = tabs.contains(document.activeElement) ? document.activeElement.dataset.pack : null;
    tabs.hidden = Boolean(q);
    const tabHtml = (key, label, inner) => `<button type="button" class="emoji-tab${key === 'recent' ? ' recent' : ''}${key === this.pickerTab ? ' active' : ''}" data-pack="${key}" title="${esc(label)}" aria-label="${esc(label)}" aria-pressed="${key === this.pickerTab}">${inner}</button>`;
    tabs.innerHTML = (recent.length ? tabHtml('recent', '최근 쓴 이모티콘', CLOCK) : '') + packs.map((p, i) => {
      const icon = safeUrl(p.emoticonPackImageUrl);
      const name = String(p.emoticonPackName || '');
      return tabHtml(String(i), name, icon ? `<img src="${esc(imageSrc(icon, 'static'))}" alt="" referrerpolicy="no-referrer">` : esc(Array.from(name).slice(0, 2).join(''))); // [62차] 코드 단위로 자르면 이모지가 반쪽(�)으로 보였다
    }).join('');
    if (focusedTab != null) tabs.querySelector(`[data-pack="${focusedTab}"]`)?.focus({ preventScroll: true });
    const items = q
      ? all.filter((e) => e.id.toLowerCase().includes(q) || String(e.name).toLowerCase().includes(q)).slice(0, 120)
      : this.pickerTab === 'recent'
        ? recent
        : (packs[Number(this.pickerTab)].emoticons || []).map((e) => ({ id: e.emoticonId, name: e.emoticonName || e.emoticonId, url: e.imageUrl }));
    grid.innerHTML = items.length
      // [79차] 칸은 하나만 Tab 순서에(roving tabindex) — 팩 하나에 칸이 수십~수백 개라 Tab 으로 선택기를 빠져나가기가 매우 길었다.
      //   칸 사이는 이미 화살표로 옮긴다(onPickerKey). 초점을 받은 칸이 Tab 자리를 이어 받는다(picker focusin).
      ? items.map((e, i) => `<button type="button" class="emoji-cell" tabindex="${i ? -1 : 0}" data-emoji="${esc(e.id)}" title="${esc(e.name)}"><img src="${esc(imageSrc(e.url, 'static'))}" alt="${esc(e.name)}" loading="lazy" referrerpolicy="no-referrer"></button>`).join('')
      : '<div class="tray-empty">찾는 이모티콘이 없습니다</div>';
  }

  onPickerClick(e) {
    const tab = e.target.closest('[data-pack]');
    if (tab) {
      this.pickerTab = tab.dataset.pack;
      this.renderPicker();
      this.picker.querySelector('.emoji-grid').scrollTop = 0;
      return;
    }
    const cell = e.target.closest('[data-emoji]');
    if (cell && this.insertAtCaret(`{:${cell.dataset.emoji}:}`)) {
      rememberEmoticon(cell.dataset.emoji);
      // [79차] 키보드(Enter·Space — 클릭 detail 0)로 넣었으면 그 칸에 머문다 — 예전엔 초점이 입력창으로 가 선택기는 열린 채
      //   하나 더 고르려면 Shift+Tab 으로 되돌아가야 했다. 마우스로 넣으면 예전처럼 입력창으로(이어 칠 수 있게).
      if (e.detail === 0 && cell.isConnected) cell.focus({ preventScroll: true });
    }
  }

  // ── 자동완성 (CHT-02) ────────────────────

  /** 커서 앞 토큰(`:abc` 또는 `@abc`). */
  currentToken() {
    const el = this.input;
    const upto = el.value.slice(0, el.selectionStart ?? el.value.length);
    // 슬래시 명령 — 맨 앞의 '/' 부터 첫 띄어쓰기 전까지(명령 이름을 쓰는 중일 때만).
    const cmd = /^\/([^\s/]{0,12})$/.exec(upto);
    if (cmd) return { kind: '/', query: cmd[1], start: 0 };
    const m = /(^|\s)([:@])([^\s:@]{1,30})$/.exec(upto);
    // 이모티콘(`:`)은 두 글자부터 — 예전엔 한 글자로도 열려 `ㅋㅋ :D` 에서 Enter 가 보내지 않고 기본 이모티콘 d_1 을
    // 넣었다(`:p` `:b` 도 같음). 닉네임(`@`)은 한 글자부터 그대로.
    if (m && m[2] === ':' && m[3].length < 2) return null;
    return m ? { kind: m[2], query: m[3], start: upto.length - m[3].length - 1 } : null;
  }

  updateAutocomplete() {
    const tok = this.currentToken();
    if (!tok) { this.setAutocompleteOpen(false); return; }
    const q = tok.query.toLowerCase();
    let items = [];
    if (tok.kind === '/') {
      // 명령어 후보 — 인자가 있는 명령은 띄어쓰기까지 넣어 바로 이어 쓰게 한다.
      items = CHAT_COMMANDS.filter(([usage]) => usage.slice(1).toLowerCase().startsWith(q)).map(([usage, desc]) => {
        const [name, ...args] = usage.split(' ');
        return { value: args.length ? `${name} ` : name, html: `<span class="ac-cmd">${esc(name)}${args.length ? ` <i>${esc(args.join(' '))}</i>` : ''}</span><small class="ac-desc">${esc(desc)}</small>` };
      });
    } else if (tok.kind === ':') {
      items = this.allEmoticons().filter((e) => e.id.toLowerCase().startsWith(q) || String(e.name).toLowerCase().includes(q)).slice(0, 8)
        .map((e) => ({ value: `{:${e.id}:}`, html: `<img loading="lazy" decoding="async" src="${esc(imageSrc(e.url, 'static'))}" alt="" referrerpolicy="no-referrer"><span>${esc(e.name)}</span>` }));
    } else {
      const nicks = this.source()?.recentNicks || new Map();
      // [80차] 나 자신과 차단한 사람은 빼 둔다 — 예전엔 '@' 를 치면 내 닉네임과 막은 사람이 맨 위에 올라왔다
      const p = chatPrefs();
      const skip = new Set([getMyNickname(), ...Object.values(p.blockedUserNames || {})].filter(Boolean));
      items = [...nicks.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n)
        .filter((n) => !skip.has(n) && n.toLowerCase().includes(q)).slice(0, 8)
        .map((n) => ({ value: `@${n} `, html: `<span>@${esc(n)}</span>` }));
    }
    this.acItems = items;
    this.acIndex = 0;
    this.acToken = tok;
    this.autocomplete.classList.toggle('ac-commands', tok.kind === '/');
    this.autocomplete.innerHTML = items.map((it, i) => `<div class="ac-item${i === 0 ? ' active' : ''}" id="${this.uid}-ac${i}" role="option" aria-selected="${i === 0}" data-ac="${esc(it.value)}">${it.html}</div>`).join('');
    this.setAutocompleteOpen(items.length > 0);
  }

  setAutocompleteOpen(open) {
    // [79차] 자동 완성과 이모티콘 선택기는 같은 자리(입력 줄 위)에 뜬다 — 선택기를 연 채 '@가'를 치면 둘이 겹쳤다. 후보가 뜨면 선택기는 닫는다.
    if (open && !this.picker.hidden) this.closePicker();
    this.autocomplete.hidden = !open;
    this.input.setAttribute('aria-expanded', String(open));
    if (open) this.input.setAttribute('aria-activedescendant', `${this.uid}-ac${this.acIndex || 0}`);
    else this.input.removeAttribute('aria-activedescendant');
  }

  applyAutocomplete(value) {
    const tok = this.acToken;
    const el = this.input;
    if (!tok) return;
    const caret = el.selectionStart ?? el.value.length;
    // 커서 뒤에 이어진 같은 낱말 조각('@사|과' 의 '과')도 후보로 바꾼다 — 남기면 '@사과나무 과'가 됐다.
    const rest = /^[^\s]*/.exec(el.value.slice(caret))[0];
    const next = el.value.slice(0, tok.start) + value + el.value.slice(caret + rest.length).replace(/^\s+/, value.endsWith(' ') ? '' : '$&');
    if (!this.fitsInput(next)) { this.setAutocompleteOpen(false); return; }
    el.value = next;
    const pos = tok.start + value.length;
    el.setSelectionRange(pos, pos);
    this.setAutocompleteOpen(false);
    el.focus();
    this.historyAt = -1; // insertAtCaret 과 같다 — 고른 뒤 ↑ 가 글을 기록으로 덮지 않게
    this.renderCount();
    const emo = /^\{:([^{}:\s]+):\}$/.exec(value);
    if (emo) rememberEmoticon(emo[1]);
  }

  onInputKey(e) {
    // [73차] 한글 조합 중 Esc 는 조합만 끝낸다 — 예전엔 앱의 Esc 처리로 올라가 입력란에서 초점이 빠졌다.
    if (e.key === 'Escape' && (e.isComposing || e.keyCode === 229)) { e.stopPropagation(); return; }
    if (this.autocomplete.hidden) {
      // [79차] 이모티콘을 넣으면 초점이 입력창으로 오고 선택기는 열린 채다 — 그때의 Esc 를 앱 전체 처리가 받아 선택기를 숨기기만 해
      // 이모티콘 단추가 aria-expanded="true" 로 남았다(다음 closePicker 는 이미 숨은 상태라 고치지 않았다). 여기서 닫는다.
      if (e.key === 'Escape' && !this.picker.hidden) { e.preventDefault(); e.stopPropagation(); this.closePicker(); return; }
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.metaKey && !e.isComposing
        && this.recall(e.key === 'ArrowUp' ? -1 : 1)) e.preventDefault();
      return;
    }
    // 한글 조합 중 Enter·Tab·화살표는 조합을 끝내는 키다 — 예전엔 조합 중인 글자 위에 후보를 넣어 '@도리도리 리'처럼
    // 글자가 겹치거나 조합이 사라졌다. 조합이 끝난 뒤 다시 누르면 고른다(보내기 Enter 와 같은 규칙).
    if (e.isComposing || e.keyCode === 229) return;
    const items = this.autocomplete.querySelectorAll('.ac-item');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      this.acIndex = (this.acIndex + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items.forEach((el, i) => { el.classList.toggle('active', i === this.acIndex); el.setAttribute('aria-selected', String(i === this.acIndex)); });
      this.input.setAttribute('aria-activedescendant', `${this.uid}-ac${this.acIndex}`);
      items[this.acIndex]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Tab' && (e.shiftKey || e.altKey || e.metaKey || e.ctrlKey)) {
      // Shift+Tab 은 뒤로 가는 초점 이동이다 — 후보를 넣지 않고 목록만 닫는다(40차, 예전엔 Tab 처럼 후보를 넣고 초점은 남았다).
      this.setAutocompleteOpen(false);
    } else if (e.key === 'Enter' && this.acToken?.kind === '/' && !this.acToken.query) {
      // [79차] '/' 만 치고 Enter — 예전엔 첫 후보(/clear)가 들어가 한 번 더 Enter 면 채팅이 지워졌다. 명령 이름을 한 글자라도
      // 쳤을 때만 Enter 로 고른다(Tab 은 그대로 첫 후보). 목록만 닫고 아무것도 보내지 않는다.
      e.preventDefault();
      this.setAutocompleteOpen(false);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      const pick = this.acItems[this.acIndex];
      // 명령 이름을 끝까지 쳤으면(/clear) Enter 는 그대로 보낸다 — 후보를 고르느라 Enter 를 두 번 누르지 않게.
      if (e.key === 'Enter' && this.acToken?.kind === '/' && pick && !pick.value.endsWith(' ') && pick.value === this.input.value.trim()) {
        this.setAutocompleteOpen(false);
        return;
      }
      e.preventDefault();
      if (pick) this.applyAutocomplete(pick.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      this.setAutocompleteOpen(false);
    }
  }
}
