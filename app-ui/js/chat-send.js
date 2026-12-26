// 채팅 패널 — 입력 줄 상태(보낼 수 있는지·자리 글·입력창 위 안내)와 보내기.
// 예전엔 ChatPanel(chat.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 ChatPanel 이다 — chat.js 가 `mixMethods(ChatPanel, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { api } from './api.js';
import { esc, toast } from './dom.js';
import { clearSentText } from './chat-shared.js';

/** [82차] 앱 명령처럼 보이는 글인가 — '/' 로 시작(명령 전용 입력의 보내기 단추). 순수 함수. */
export function isCommandText(text) {
  return /^\/\S/.test(String(text || '').trim());
}

/** [82차] 명령 전용 입력에서 일반 글을 보내려 할 때의 안내. */
export function commandOnlyText(why) {
  return `${why} 보내지 않았습니다 — '/'로 시작하는 앱 명령(/mute·/filter·/clear 등)만 쓸 수 있어요`;
}

/**
 * 보낼 글에 쓴 이모티콘의 { id: 그림 주소 } — 없으면 null. 이 표를 함께 보내야 보는 사람 화면에 그림으로 나온다(Rust 가 네이버 주소만 남긴다).
 * @param {string} text @param {{ allEmoticons: () => Array<{ id: string, url: string }> }} panel 그 채널의 팩을 가진 채팅 패널
 */
export function outgoingEmojis(text, panel) {
  const ids = new Set([...String(text).matchAll(/\{:([^{}:]+):\}/g)].map((m) => m[1]));
  if (!ids.size) return null;
  const used = {};
  for (const e of panel.allEmoticons()) if (ids.has(e.id) && e.url && !used[e.id]) used[e.id] = e.url;
  return Object.keys(used).length ? used : null;
}

export const sendMethods = {
  updateInput(reason = null) {
    const loggedIn = this.isLoggedIn();
    // [79차] 보내는 동안에도 입력창은 켜 둔다(보내기 단추·Enter 만 막는다) — 예전엔 왕복 동안 꺼져 이어 친 글자·한글 조합이 버려졌다.
    const enabled = this.canSendMessage;
    // [82차] 보낼 수 없는 방에서도 입력창은 켜 두고 앱 명령만 받는다(commandOnly) — 이모티콘·멘션 넣기는 그대로 막는다
    const commandOnly = !enabled && this.commandOnly;
    const typing = enabled || commandOnly;
    const sendable = enabled && !this.pendingSend;
    // 치던 중에 연결이 끊겨(재연결 중) 입력창이 꺼지면 초점이 문서로 빠진다 — 다시 이어지면 돌려준다(27차). 예전엔 재연결 뒤에도
    // 그대로 이어 치면 글자가 아무 데도 들어가지 않아 입력창을 다시 눌러야 했다. 그사이 다른 곳을 눌렀으면 두고, 쓴 글은 남는다.
    if (!typing && !this.input.disabled && document.activeElement === this.input) this.refocusInput = true;
    const refocus = typing && this.refocusInput && this.input.disabled;
    if (typing) this.refocusInput = false;
    this.input.disabled = !typing;
    if (commandOnly) this.input.dataset.commandOnly = '1'; else delete this.input.dataset.commandOnly;
    if (commandOnly && !this.commandKeys) {
      // 보내기 단추는 '/' 로 시작할 때만 켠다(앱 명령) — 글자가 바뀔 때마다 맞춘다
      this.commandKeys = true;
      this.input.addEventListener('input', () => { if (this.input.dataset.commandOnly) this.sendButton.disabled = !isCommandText(this.input.value); });
      // 보내기 단추가 꺼져 있으면 브라우저가 Enter 제출을 막는다 — 일반 글 Enter 에도 까닭을 알리게 직접 보낸다(후보 고르기·조합 중 제외)
      this.input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.shiftKey) return;
        if (!this.input.dataset.commandOnly || !this.sendButton.disabled || this.composer.choosing) return;
        e.preventDefault();
        this.send();
      });
    }
    this.sendButton.disabled = commandOnly ? !isCommandText(this.input.value) : !sendable;
    this.composer.setEnabled(enabled);
    if (refocus && !this.pendingSend) {
      const a = document.activeElement;
      if ((!a || a === document.body || a === this.input) && this.root.offsetParent !== null) this.input.focus({ preventScroll: true });
    }
    // 입력창 자리 글 — 연결 중·끊김이면 그 까닭을(도구 서랍을 펴면 머리줄의 연결 상태 글자가 숨어, 꺼진 입력창만 보였다).
    const linking = this.stateName === 'connecting' || this.stateName === 'reconnecting';
    const down = this.stateName === 'failed' || this.stateName === 'disconnected';
    let hint = this.inputTarget ? `${this.inputTarget}에게 채팅 입력` : '채팅을 입력하세요…'; // 라이브·멀티라이브는 보낼 채널 이름까지(multilive.showChatTarget)
    if (!loggedIn) hint = '로그인 후 채팅 참여 가능';
    else if (this.active && this.chatChannelId && !this.connected && (linking || down)) hint = linking ? '채팅에 연결하는 중…' : '채팅 연결이 끊겼습니다';
    // [80차] 이어져 있어도 보낼 수 없는 까닭(퇴장·제한·팔로워 전용·신원 확인 실패)을 자리 글로도 — 예전엔 꺼진 입력창에
    //   '채팅을 입력하세요…'가 남아 칠 수 있는 것처럼 보였고, 답장·멘션을 누르면 까닭 없이 '보낼 수 없습니다'만 떴다(mentionInto).
    else if (this.kicked) hint = '채팅방에서 퇴장되었습니다';
    else if (this.restrictedUntil > Date.now()) hint = '채팅 이용이 제한되었습니다';
    else if (this.connected && !this.canSend) hint = this.identityUnavailable ? '로그인 정보를 확인하는 중…' : '이 방에서는 지금 보낼 수 없습니다';
    if (commandOnly) hint = `${hint.replace(/…$/, '')} · /명령은 쓸 수 있어요`;
    if (this.input.placeholder !== hint) this.input.placeholder = hint;
    // 보내는 동안(왕복 수십 ms) 입력창이 꺼지며 흐려졌다 돌아오는 깜박임 — 보내는 중에는 흐리게 하지 않는다(CSS .sending).
    const form = this.input.form;
    if (form) {
      form.classList.toggle('sending', Boolean(this.pendingSend));
      if (this.pendingSend) form.setAttribute('aria-busy', 'true'); else form.removeAttribute('aria-busy');
    }
    let html = '';
    // [80차] 잠깐 알림(전송 실패·서버 거절·기간 없는 제한)은 정한 시각까지 남긴다 — 예전엔 인자로만 넘겨, 그사이 상태 갱신
    //   (연결 상태 이벤트·보내기 끝·시청 화면 갱신)이 한 번만 와도 곧바로 지워져 무엇이 잘못됐는지 읽을 틈이 없었다.
    if (reason) this.flashText = '';
    if (!reason && this.flashText && this.flashUntil > Date.now()) reason = this.flashText;
    if (!reason && this.restrictedUntil > Date.now()) reason = this.restrictText;
    if (!reason && this.kicked) reason = '채팅방에서 퇴장되어 메시지를 보낼 수 없습니다';
    if (reason) html = esc(reason);
    else if (!loggedIn) html = '<span class="cta-text">로그인하면 채팅에 참여할 수 있어요</span><button type="button" class="cta-login" data-login>로그인</button>';
    else if (this.connected && !this.canSend && this.identityUnavailable) html = '로그인 정보를 확인하지 못해 지금은 채팅을 보낼 수 없습니다 — 잠시 뒤 다시 연결합니다';
    else if (this.connected && !this.canSend) html = '이 채팅방에서는 지금 채팅을 보낼 수 없습니다 (팔로워·구독자 전용이거나 제한 중)';
    // 안내가 그대로면 다시 그리지 않는다 — updateInput 은 상태가 바뀔 때마다(연결·보내기 시작·끝·후크) 불리는데, 알림 영역
    // (role=status·alert)을 매번 다시 쓰면 화면 읽기가 같은 '로그인하면…'·제한 안내를 보낼 때마다 거듭 읽었다.
    const role = reason ? 'alert' : 'status';
    if (this.bannerHtml !== html || this.banner.getAttribute('role') !== role) {
      this.bannerHtml = html;
      this.banner.innerHTML = html;
      this.banner.hidden = !html;
      this.banner.classList.toggle('warn', Boolean(reason));
      this.banner.setAttribute('role', role);
    }
    // [라이브 채팅 디자인] 로그인 전에는 꺼진 입력 줄('로그인 후 채팅 참여 가…' 로 잘린 자리 글)과 위 안내가 같은 말을 두 번 했다 —
    //   입력 줄을 감추고 안내 한 줄(로그인 단추)만 둔다. 제한·퇴장 같은 다른 안내는 그대로 입력 줄 위에.
    const cta = !loggedIn && !reason;
    this.banner.classList.toggle('login-cta', cta);
    if (form) form.classList.toggle('need-login', cta);
    for (const fn of this.inputHooks) {
      try { fn(); } catch (e) { console.error(e); }
    }
  },

  async send() {
    if (this.input.disabled || this.pendingSend) return;
    if (!this.canSendMessage && !this.commandOnly) return;
    const submitted = this.input.value;
    const text = submitted.trim();
    if (!text) return;
    // 슬래시 명령 등 — 훅이 처리하면 서버로 보내지 않는다(CHT-07).
    for (const fn of this.sendHooks) {
      // 명령도 ↑ 입력 기록에 남긴다 — 예전엔 /mute 닉네임 같은 명령을 다시 쓰려면 처음부터 쳐야 했다(같은 줄 연속은 하나로, composer.remember).
      if (fn(text)) { this.remember(text); this.input.value = ''; this.renderCount(); if (this.input.dataset.commandOnly) this.sendButton.disabled = true; return; }
    }
    // [82차] 명령 전용 입력 — 일반 글은 보내지 않고 까닭을 알린다(쓴 글은 남긴다)
    if (!this.canSendMessage) { this.flashInput(commandOnlyText(this.sendBlockedWhy)); return; }
    const request = { seq: this.connSeq, chatChannelId: this.chatChannelId };
    const current = () => this.pendingSend === request && this.connSeq === request.seq
      && this.chatChannelId === request.chatChannelId && this.active && !this.destroyed;
    // 보내는 동안 입력창을 끄면(disabled) 초점이 문서로 빠진다 — 끄기 전에 기억해 두었다가 되돌린다.
    // 예전엔 끈 뒤에 확인해 언제나 거짓이라, 보낼 때마다 입력창을 다시 눌러야 이어 칠 수 있었다.
    const hadFocus = this.root.contains(document.activeElement);
    const sentChannel = this.channelId;
    this.pendingSend = request;
    this.flashText = ''; // 다시 보내면 앞 실패 안내는 걷는다
    this.updateInput();
    let failed = '';
    try {
      await api.chatSend(text, this.session, request.chatChannelId, outgoingEmojis(text, this));
      // 새 채널에 잇기 직전(multilive.syncChat) — 연결은 아직 앞 방이지만 입력창은 이미 새 채널 몫이다. 거기서 지우면 새 채널 글이 잘리고
      // 앞 채널에는 보낸 글이 남는다.
      if (this.composer?.draftChannel && this.composer.draftChannel !== sentChannel) { this.composer.forgetSentDraft(sentChannel, submitted); return; }
      if (!current()) {
        // 같은 채널에 다시 붙은 사이에 끝났으면 입력창에서, 채널이 바뀌었으면 그 채널 몫 쓰던 글에서 보낸 글을 뺀다(79차)
        if (this.channelId === sentChannel) clearSentText(this.input, submitted);
        else this.composer?.forgetSentDraft?.(sentChannel, submitted);
        return;
      }
      clearSentText(this.input, submitted);
      this.remember(text);
    } catch (e) {
      if (!current()) return;
      failed = (e && e.message) || '메시지를 보내지 못했습니다';
    } finally {
      if (current()) {
        this.pendingSend = null;
        this.updateInput();
        this.renderCount();
        if (hadFocus && !this.input.disabled) this.input.focus();
      }
    }
    // 실패는 이 패널 입력창 위에 — 멀티채팅처럼 패널이 여럿이면 토스트만으로는 어느 채팅인지 몰랐다. 쓴 글은 남긴다.
    if (failed) this.flashInput(failed);
  },

  /** 입력창 위 배너에 잠깐(ms, 기본 8초) 알린다 — 전송 실패·서버 거절·기간 없는 제한. 토스트도 함께 띄운다.
   *  그사이 다른 상태 갱신이 와도 남고(flashText), 다시 보내거나 채널을 바꾸면 걷힌다. */
  flashInput(text, ms = 8000) {
    // [80차] 패널이 보이면 입력창 위 안내(role=alert)만 — 토스트(role=status)까지 띄우면 화면 읽기가 같은 말을 두 번 읽었다.
    //   패널이 가려져 있으면(멀티채팅 숨은 탭 등) 안내가 보이지 않으니 토스트로.
    if (this.root.offsetParent === null) toast(text);
    this.flashUntil = Date.now() + ms;
    this.updateInput(text);
    this.flashText = text; // updateInput(reason) 이 지운 뒤에 둔다
    clearTimeout(this.bannerTimer);
    this.bannerTimer = setTimeout(() => { this.flashText = ''; this.updateInput(); }, ms);
  },
};
