// 채팅 패널 — 연결(connect·다시 붙기·끊기·놓친 채팅 다시 받기·연결 진단)·상태 표시·엔진 이벤트(onEvent).
// 예전엔 ChatPanel(chat.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 ChatPanel 이다 — chat.js 가 `mixMethods(ChatPanel, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { sessionDeliveryReady } from './chat-delivery.js';
import { countSessionConsumed, api } from './api.js';
import { esc, toast, renderContent } from './dom.js';
import { streamAlertsEnabled } from './donations.js';
import { closeUserPop } from './chat-user-pop.js';
import { chatPrefs } from './chat-prefs.js';
import { ICON, PANELS, perfMark } from './chat-shared.js';
import { dropFever, feverLink } from './chat-fever.js';

const STATE_LABEL = {
  disconnected: ['연결 끊김', 'bad'],
  connecting: ['연결 중', 'warn'],
  connected: ['연결됨', 'ok'],
  reconnecting: ['재연결 중', 'warn'],
  failed: ['연결 실패', 'bad'],
};

/** '놓친 채팅 다시 받기' — 요청 뒤 지난 기록 이벤트를 이만큼 기다린다(받은 줄 수로 알린다). */
const RELOAD_WAIT_MS = 4000;
/** 새로 연 방의 연결 요청(토큰)이 실패했을 때 저절로 다시 붙는 간격 — 이만큼만 하고 멈춘다(그 뒤는 '다시 연결'). */
const CONNECT_RETRY_MS = [15000, 30000, 60000];

export const connectionMethods = {
  // ── 연결 ───────────────────────────────────

  // 연결 순번 — 빠른 채널·패인 전환 때 늦게 끝난 connect/disconnect 가 새 연결 상태를 덮지 않게.
  // [64차] channelName — 멘션 알림 제목에 넣는다(창 두 개가 다른 채널이면 어느 채팅인지 몰랐다). 안 주면 같은 방 다시 붙기는 그대로 둔다.
  /** auto — 저절로 다시 붙는 중(scheduleConnectRetry). 실패 안내를 통합 목록에 되풀이하지 않는다. */
  async connect(chatChannelId, channelId, channelName, { auto = false } = {}) {
    if (this.destroyed) return;
    const seq = this.connSeq = (this.connSeq || 0) + 1;
    this.connectAt = Date.now(); // 잠자기 복귀 재연결이 방금 붙인 패널을 건너뛰게(reconnectChatsAfterWake)
    this.pendingSend = null;
    const prevCanSend = this.canSend;
    this.canSend = false;
    clearTimeout(this.identityTimer);
    if (!this.session) for (const p of PANELS) if (p !== this && !p.session) p.active = false;
    // 같은 채널 다시 붙기(다시 연결·잠자기에서 깸·네트워크 복구·로그인 바뀜)인가 — 그때는 사용자가 모아 둔 것(멘션 모음·고정 줄·
    // 숨긴 공지·열어 둔 검색)을 그대로 둔다(27차). 예전엔 와이파이가 잠깐 끊겨도 나를 부른 메시지 모음이 비고, 고정 줄이 사라지고,
    // 숨긴 공지가 다시 뜨고, 치던 검색창이 닫혔다. 목록 줄은 지난 기록으로 다시 오므로 모음 항목의 이동도 그대로 된다.
    // (끊었다가 — 화면을 떠났다가 — 같은 채널을 다시 여는 것은 새로 보는 것이라 비운다: active 가 거짓이다.)
    const same = this.active && Boolean(this.chatChannelId) && this.channelId === channelId && this.chatChannelId === chatChannelId;
    // 같은 방 다시 붙기에서 토큰 받기만 실패하면 Rust 는 지금 연결(과 그 재연결)을 그대로 둔다(commands/chat.rs) — 그때는 앞 상태·
    // 보내기 권한·목록 줄을 되돌린다(40차). 예전엔 목록을 비우고 '연결 실패'·전송 불가로 남았는데, 상태 이벤트는 다시 오지 않았다.
    // 되돌릴 상태·보내기 권한은 시작 때 찍어 둔 화면 값이 아니라 실패 시점의 엔진 상태(onEvent 가 받은 마지막 상태)·마지막으로 받은
    // 보내기 권한이다 — 기다리는 사이 엔진이 붙거나 끊겼거나, 앞선 같은 방 connect 가 이미 '연결 중'으로 바꿔 둔 것을 덮지 않게.
    // [54차 B] 겹친 같은 방 다시 붙기 — 앞 시도가 비우며 들고 있던 줄(keptLines)을 이어받는다. 예전엔 뒤 시도가 이미 빈 목록을
    //   적어 두어, 뒤 시도가 실패하면 빈 목록만 되돌리고 앞 시도의 응답은 순번에 버려져 기존 줄을 잃었다.
    const before = same ? { lines: (this.keptLines || []).concat([...this.list.children].filter((el) => !el.classList.contains('empty'))) } : null;
    this.keptLines = before ? before.lines : null;
    // [54차 B] 앞 연결의 '놓친 채팅 다시 받기' 대기를 놓는다 — 그 응답이 올 때까지 단추가 잠겨 새 방에서 다시 받을 수 없었다.
    if (this.reloadToken) this.endReload();
    if (!same) { this.engineState = null; this.grantedSend = false; this.identityRetries = 0; this.connectRetries = 0; } else if (prevCanSend) this.grantedSend = true;
    const clearAt = performance.now();
    this.clear(false, { keepSearch: same });
    perfMark(same ? 'chat-reconnect' : 'chat-connect', performance.now() - clearAt);
    this.active = true;
    if (!same) {
      this.seenEmoji.clear();
      this.recentNicks.clear();
      this.flow = []; // [55차 B] 앞 방의 채팅 속도로 새 방의 첫 줄에서 마우스 멈춤이 켜지지 않게
      this.restrictedUntil = 0;
      this.restrictText = '';
      clearTimeout(this.restrictTimer);
      clearTimeout(this.bannerTimer);
      this.flashText = '';
      this.cancelNotify(); // 앞 채널에서 모아 둔 'N개 더' 알림
      this.setSolo(null);
      closeUserPop(this);
      // [57차] 열린 이모티콘 선택기도 닫는다 — 새 채널 팩이 캐시에 있으면 다시 그리지 않아, 앞 채널(구독) 이모티콘을 골라 넣을 수 있었다
      this.composer.closePicker();
      // 앞 채널 후원 읽어 주기(TTS)를 멈춘다 — 대기열이 전역이라 채널을 바꾸면(시청 화면 전환·채팅 창 '채널 바꾸기')
      // 앞 채널 후원 문장(최대 4개)이 새 방송 위로 이어 읽혔다. 다른 채팅이 연결돼 있으면 그쪽 것이라 두는 것은 disconnect 와 같다.
      if (window.speechSynthesis && ![...PANELS].some((p) => p !== this && p.connected)) speechSynthesis.cancel();
    }
    this.kicked = false;
    // 같은 채널이 새 방송(다른 채팅방)이면 앞 방송의 피버타임 상태를 버린다
    if (this.channelId === channelId && this.chatChannelId && this.chatChannelId !== chatChannelId) dropFever(channelId);
    this.chatChannelId = chatChannelId;
    this.channelId = channelId;
    if (channelName !== undefined) this.channelName = channelName || '';
    else if (!same) this.channelName = '';
    this.fever.watch([{ channelId, name: this.channelName }]);
    if (!same) {
      this.mentions = [];
      this.renderMentionCount();
      // 열어 둔 멘션 모음도 닫는다 — 예전엔 채널을 바꿔도(채팅 창 '채널 바꾸기'·시청 화면 전환) 앞 채널 멘션이 열린 모음에 남았다.
      this.tray.hidden = true;
      this.noticeDismissed = false;
      this.unpin();
    }
    this.ranking.load(channelId);
    this.loadEmoticons(channelId);
    this.setState('connecting');
    this.authAtConnect = this.isLoggedIn();
    if (!chatChannelId || !String(chatChannelId).trim()) {
      this.active = false;
      try { await api.chatDisconnect(this.session); } catch { /* 이전 연결 정리 */ }
      if (seq !== this.connSeq || this.destroyed) return;
      this.setState('failed');
      this.system('채팅 채널 정보가 없습니다');
      return;
    }
    try {
      if (this.session) {
        await sessionDeliveryReady();
        if (seq !== this.connSeq || this.destroyed) return;
      }
      const res = await api.chatConnect(chatChannelId, channelId, this.session);
      if (seq !== this.connSeq) return;
      this.keptLines = null;
      this.connectRetries = 0;
      this.canSend = Boolean(res && res.canSend);
      this.grantedSend = this.canSend;
      this.scheduleIdentityRetry(Boolean(res && res.identityUnavailable), seq);
    } catch (e) {
      if (seq !== this.connSeq) return;
      this.keptLines = null;
      const eng = this.engineState;
      if (before && eng && eng.state && eng.state !== 'failed' && eng.state !== 'disconnected') {
        this.restoreAfterKeptConnection(before);
        toast((e && e.message) || '채팅에 다시 연결하지 못했습니다');
      } else {
        this.setState('failed');
        this.system(e.message, { relay: !auto });
        if (!this.engineState) this.scheduleConnectRetry(seq);
      }
    }
    this.updateInput();
  },

  /**
   * 새로 연 방의 연결 요청이 실패하면(토큰 요청 시간 초과·5xx) 잠시 뒤 저절로 다시 붙는다. 토큰이 없으면 Rust 가 채팅 엔진을 만들지
   * 않아 엔진의 재연결도 없다 — 예전엔 API 만 느리던 동안 연 채팅이 '연결 실패'에 남아 다시 연결을 눌러야 했다. 엔진이 있는 방은
   * 엔진이 스스로 다시 붙으므로 부르지 않는다(connect). 타이머 칸은 신원 재시도와 같이 쓴다 — connect·disconnect·destroy 가 지운다.
   */
  scheduleConnectRetry(seq) {
    const n = this.connectRetries || 0;
    if (n >= CONNECT_RETRY_MS.length) return;
    this.connectRetries = n + 1;
    clearTimeout(this.identityTimer);
    this.identityTimer = setTimeout(() => {
      if (this.destroyed || seq !== this.connSeq || !this.active || !this.chatChannelId || this.stateName !== 'failed') return;
      // 연결 중에는 '다시 연결' 단추가 숨는다 — 초점이 거기 있으면 누를 때처럼 상태 글자로 옮겼다가 다시 실패하면 돌려준다(setState)
      if (document.activeElement === this.retry) { this.retryFocus = true; this.state.focus({ preventScroll: true }); }
      this.connect(this.chatChannelId, this.channelId, this.channelName, { auto: true });
    }, CONNECT_RETRY_MS[n]);
  },

  /** 같은 방 다시 붙기가 토큰에서 실패해 Rust 가 연결을 지켰을 때 — 비운 목록 줄(그사이 온 줄 앞에)·상태·보내기 권한을 되돌린다. */
  restoreAfterKeptConnection(before) {
    // [54차 B] 그사이 지난 기록으로 다시 붙은 줄(같은 data-id)은 되돌리지 않는다 — 겹친 다시 붙기에서 같은 말이 두 번 보이지 않게
    const have = new Set([...this.list.querySelectorAll(':scope > .chat-line[data-id]')].map((el) => el.dataset.id));
    const lines = have.size ? before.lines.filter((el) => !el.dataset.id || !have.has(el.dataset.id)) : before.lines;
    if (lines.length) {
      this.list.querySelector(':scope > .empty')?.remove();
      // [55차 B] 되돌린 줄은 지난 줄 — 떼어 둔 동안 장식 끝 이벤트를 놓쳐 6단계 무지개가 다시 돌지 않게
      for (const el of lines) if (el.classList.contains('chat-line')) el.classList.add('mo-in-done', 'mo-holo-done');
      this.list.prepend(...lines);
      this.lastGroup = null;
      this.trimLines(!this.follower || !this.follower.stuck);
      // [55차 B] 검색 중이면 되돌린 줄로 건수·빈 안내를 맞춘다 — 비울 때 '없음'으로 바뀐 채 남았다(trimLines 는 자를 때만 센다)
      if (this.searchQuery) this.remarkSearch?.(lines);
    }
    const eng = this.engineState;
    this.canSend = Boolean(this.grantedSend);
    this.setState(eng.state, eng.detail);
    if (this.follower?.stuck) this.follower.snap?.();
  },

  /**
   * 놓친 채팅 다시 받기(25차) — 엔진이 놓친 줄만(지운 뒤면 최근 50줄) 지난 기록(recent)으로 다시 보낸다. 이미 목록에 있는 줄은
   * append 가 거른다. 연결 전이면 거절된다.
   */
  async reloadRecent() {
    if (!this.active || !this.chatChannelId) return;
    if (!this.connected) { toast('채팅이 연결된 뒤에 다시 받을 수 있습니다', 1600); return; }
    // 받는 동안 단추를 끄고 바쁨을 알린다 — 예전엔 아무 표시가 없어 거듭 눌러 같은 요청이 여러 번 나갔다.
    if (this.reloading) return;
    this.reloading = true;
    const btn = this.header.querySelector('[data-chat="reload"]');
    if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
    const token = this.reloadToken = {}; // [54차 B] 이 요청 — 연결이 바뀌면 connect 가 놓고(endReload), 늦은 finally 는 새 요청을 건드리지 않는다
    const seq = this.connSeq;
    // 명령은 요청을 보내기만 하고 끝난다 — 줄은 지난 기록(recent) 이벤트로 온다. 그 이벤트를 잠깐 기다려 실제로 받은 줄 수로
    // 알린다(40차). 예전엔 보내기만 끝나도 '다시 받았습니다'라고 해, 받은 줄이 없거나 응답이 오지 않아도 같은 말이었다.
    let got = null;
    const arrived = new Promise((resolve) => { this.reloadWaiter = resolve; });
    try {
      await api.chatReloadRecent(this.session);
      got = await Promise.race([arrived, new Promise((r) => setTimeout(() => r(null), RELOAD_WAIT_MS))]);
      if (seq === this.connSeq && !this.destroyed) {
        toast(got ? `놓친 채팅 ${got}개를 다시 받았습니다` : '새로 받은 채팅이 없습니다', 1600);
      }
    } catch (e) {
      if (seq === this.connSeq) toast((e && e.message) || '놓친 채팅을 다시 받지 못했습니다');
    } finally {
      if (this.reloadToken === token) this.endReload();
    }
  },

  /** [54차 B] '놓친 채팅 다시 받기' 대기를 놓고 단추를 푼다 — 기다리던 요청은 받은 줄 없음으로 끝난다(순번이 바뀌었으면 알리지 않는다). */
  endReload() {
    const waiter = this.reloadWaiter;
    this.reloadToken = null;
    this.reloadWaiter = null;
    this.reloading = false;
    const btn = this.header.querySelector('[data-chat="reload"]');
    if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); }
    if (waiter) waiter(null);
  },

  /** 연결 상태 풍선 도움말 — 엔진 진단(chat_connection_info). 늦게 온 응답은 지금 상태가 같을 때만 쓴다. */
  async refreshConnectionInfo() {
    if (!this.active || this.destroyed) { this.state.title = ''; return; }
    const seq = this.connSeq;
    const name = this.stateName;
    let info = null;
    try { info = await api.chatConnectionInfo(this.session); } catch { return; }
    if (seq !== this.connSeq || name !== this.stateName) return;
    this.state.title = connectionInfoText(info, this.stateName, this.stateDetail);
  },

  /** 연결 진단을 알림으로(27차) — 상태 글자를 누르거나 Enter. 알림 영역(role=status)이라 화면 읽기도 읽는다. */
  async showConnectionInfo() {
    if (this.destroyed) return;
    const seq = this.connSeq;
    let info = null;
    if (this.active) { try { info = await api.chatConnectionInfo(this.session); } catch { info = null; } }
    if (seq !== this.connSeq || this.destroyed) return;
    const text = this.active ? connectionInfoText(info, this.stateName, this.stateDetail) : '채팅에 연결돼 있지 않습니다';
    this.state.title = text;
    toast(text.split('\n').join(' · '), 6000);
  },

  /**
   * 로그인했는데 사용자 정보를 받지 못해 보낼 수 없을 때(잠자기 복귀·네트워크 복구 순간의 일시 실패) — 까닭을 바로 알리고
   * 15초 뒤 같은 방에 다시 붙는다(최대 3번). 예전엔 '팔로워·구독자 전용이거나 제한 중'으로 잘못 알리고 다시 연결을 눌러야 풀렸다.
   */
  scheduleIdentityRetry(unavailable, seq) {
    clearTimeout(this.identityTimer);
    this.identityUnavailable = unavailable;
    if (!unavailable) { this.identityRetries = 0; return; }
    if ((this.identityRetries || 0) >= 3) return;
    this.identityRetries = (this.identityRetries || 0) + 1;
    this.identityTimer = setTimeout(() => {
      if (this.destroyed || seq !== this.connSeq || !this.active || this.canSend || !this.chatChannelId) return;
      this.connect(this.chatChannelId, this.channelId, this.channelName);
    }, 15000);
  },

  async reconnect() {
    if (!this.chatChannelId) return;
    this.connectRetries = 0;
    toast('채팅에 다시 연결합니다', 1200);
    await this.connect(this.chatChannelId, this.channelId, this.channelName);
  },

  async disconnect() {
    const seq = this.connSeq = (this.connSeq || 0) + 1;
    this.active = false;
    this.connected = false;
    this.canSend = false;
    this.pendingSend = null;
    clearTimeout(this.identityTimer);
    this.identityUnavailable = false;
    this.identityRetries = 0;
    this.connectRetries = 0;
    this.keptLines = null; // [54차 B] 다시 붙기에서 되돌릴 줄 — 끊으면 버린다
    this.cancelPendingLines();
    this.cancelNotify();
    clearTimeout(this.bannerTimer);
    this.flashText = '';
    this.ranking.clear();
    this.fever.watch([]);
    // 후원 읽어 주기(TTS) 대기열은 전역이다 — 연결된 채팅이 하나도 없으면 남은 것을 멈춘다(화면을 떠나도 계속 읽었다)
    if (window.speechSynthesis && ![...PANELS].some((p) => p.connected)) speechSynthesis.cancel();
    this.updateInput();
    try { await api.chatDisconnect(this.session); } catch { /* 무시 */ }
    if (seq !== this.connSeq) return;
    this.setState('disconnected');
    this.updateInput();
  },

  setState(name, detail) {
    const [label, cls] = STATE_LABEL[name] || [name, ''];
    // 재연결은 몇 번째 시도인지 숫자로 온다(Reconnecting{attempt}) — '재연결 중 (3)' 대신 '재연결 중 · 3번째'.
    // 같은 글이면 쓰지 않는다 — 상태 알림(role=status)은 글을 다시 쓰기만 해도 화면 읽기가 또 읽었다('state'와 'connected'가
    // 잇달아 오면 '연결됨'을 두 번, 재연결 상태 이벤트마다 같은 말을 거듭).
    const text = name === 'reconnecting' && detail ? (/^\d+$/.test(String(detail)) ? `${label} · ${detail}번째` : `${label} (${detail})`) : label;
    if (this.state.textContent !== text) this.state.textContent = text;
    this.stateDetail = detail || '';
    if (this.state.title) this.state.title = '';
    this.state.className = `chat-state ${cls}`;
    this.stateName = name;
    this.connected = name === 'connected';
    if (this.active) feverLink(this.channelId, name);
    this.retry.hidden = !(this.active && this.chatChannelId && (name === 'failed' || name === 'disconnected'));
    if (this.retryFocus && name !== 'connecting' && name !== 'reconnecting') {
      this.retryFocus = false;
      if (!this.retry.hidden && document.activeElement === this.state) this.retry.focus({ preventScroll: true });
    }
    this.updateInput();
  },

  onEvent(ev) {
    if (!ev || !this.active) return;
    // 채널을 바꾼 뒤 늦게 도착한 이전 채널 이벤트(메시지·끊김 상태)는 버린다.
    if (ev.chatChannelId && this.chatChannelId && ev.chatChannelId !== this.chatChannelId) return;
    switch (ev.type) {
      case 'state':
        this.engineState = { state: ev.state, detail: ev.detail };
        this.setState(ev.state, ev.detail);
        break;
      case 'connected':
        this.kicked = false;
        this.engineState = { state: 'connected' };
        this.setState('connected');
        break;
      case 'reconnecting':
        this.engineState = { state: 'reconnecting' };
        this.setState('reconnecting');
        break;
      case 'disconnected':
        this.engineState = { state: 'disconnected' };
        this.setState('disconnected');
        break;
      case 'messages':
        if (this.session) countSessionConsumed(ev.messages);
        this.passedLive = null;
        this.append(ev.messages, { recent: Boolean(ev.recent) });
        // [56차 1726-C02] 영상 위 알림을 껐으면 훑지 않고, 켰으면 append 가 이미 거른 묶음(차단·금지어·후원 표시·/mute)에서 고른다 —
        //   예전엔 알림을 꺼도 후원·구독마다 같은 거르기·/mute 판정을 한 번 더 한 뒤 push 가 돌려보냈다.
        if (!ev.recent && this.onHighlight && this.passedLive && streamAlertsEnabled()) {
          for (const m of this.passedLive) if (m.kind === 'donation' || m.kind === 'subscription') this.onHighlight(m);
        }
        this.passedLive = null;
        break;
      case 'notice': {
        // 숨긴 것은 그 공지만 — 예전엔 한 번 숨기면 새 공지도 모두 버려, 채널을 다시 열 때까지 공지가 보이지 않았다.
        // (같은 공지는 다시 받아도 id 가 같다 — parse_meta.rs. id 가 없으면 내용으로 가린다.)
        const key = ev.message.id || `${ev.message.nickname}\u0000${ev.message.content}`;
        if (this.noticeDismissed && (this.noticeDismissed === true || this.noticeDismissed === key)) break;
        this.noticeDismissed = false;
        this.noticeKey = key;
        // [64차] 아이콘은 고정 띠(.chat-pin)와 같은 핀 그림 — 예전엔 📌 이모지라 바로 아래 고정 띠와 모양·색이 달랐고 '압정'으로 읽혔다.
        //   ✕ 에도 이름(고정 해제 ✕ 처럼) — title 만 있어 '곱하기'로 읽혔다.
        // [57차] 이모티콘 표시를 끄면 공지도 :이름: 으로 — 채팅 줄·멘션 모음과 달리 공지만 그림으로 남았다
        // [라이브 채팅 디자인] 공지는 한 줄로 접어 둔다 — 예전엔 긴 공지가 늘 서너 줄을 차지해 채팅 칸이 그만큼 줄었다.
        //   글이 한 줄을 넘을 때만 펼침 단추를 보이고, 공지 글이나 단추를 누르면 펼친다(같은 공지는 펼친 상태를 기억).
        const open = this.noticeOpenKey === key;
        this.notice.innerHTML = `<span class="notice-icon" aria-hidden="true">${ICON.pin}</span><span class="notice-body" data-notice-toggle><strong>${esc(ev.message.nickname)}</strong> ${renderContent(ev.message.content, ev.message.emojis, chatPrefs().emoticonEnabled !== false)}</span><button class="icon-btn notice-more" data-notice-toggle hidden aria-expanded="${open}" title="${open ? '공지 접기' : '공지 펼치기'}" aria-label="${open ? '공지 접기' : '공지 펼치기'}">${ICON.down}</button><button class="icon-btn notice-x" data-hide-notice title="공지 숨기기" aria-label="공지 숨기기">${ICON.close}</button>`;
        this.notice.classList.toggle('collapsed', !open);
        this.notice.hidden = false;
        this.syncNoticeToggle();
        break;
      }
      case 'noticeCleared':
        this.notice.hidden = true;
        break;
      case 'blinded':
        this.blind(ev.messageId, ev.blindText);
        break;
      case 'kicked':
        this.kicked = true;
        this.system('채팅방에서 퇴장되었습니다');
        this.updateInput();
        break;
      case 'penalized': {
        // 셸은 내 제한만 보낸다(state.rs forward_to_shell). 기간이 있으면 그동안 배너에 남기고, 끝나면 걷는다.
        const sec = Math.max(0, Number(ev.duration) || 0);
        const text = penaltyText(sec);
        this.system(text);
        this.restrictText = text;
        this.restrictedUntil = sec > 0 ? Date.now() + sec * 1000 : 0;
        clearTimeout(this.restrictTimer);
        if (sec > 0) { this.restrictTimer = setTimeout(() => this.updateInput(), sec * 1000 + 50); this.updateInput(text); }
        else this.flashInput(text, 10000); // [80차] 기간 없는 제한은 다음 상태 갱신에 곧바로 지워졌다 — 잠깐 남긴다
        break;
      }
      case 'sendRejected':
        this.flashInput(ev.message || '메시지를 보내지 못했습니다');
        break;
      case 'system':
        this.system(ev.text);
        break;
      case 'cleared':
        this.clear();
        break;
      default:
        break;
    }
  },
};

/**
 * 연결 진단 → 풍선 도움말 글(25차). info 는 chat_connection_info 응답(없으면 null). 순수 함수.
 * @param {{ lastInboundSecs?: number|null, silenceLimitSecs?: number|null, bufferedMessages?: number, backgroundMode?: boolean, reconnectAttemptsRemaining?: number, detail?: string|null }|null} info
 */
export function connectionInfoText(info, stateName = '', detail = '') {
  const [label] = STATE_LABEL[stateName] || [stateName || '알 수 없음'];
  const rows = [`채팅 연결: ${label}`];
  if (!info) return rows.concat('자세한 연결 정보가 없습니다').join('\n');
  const secs = (v) => (v < 10 ? `${Math.round(v * 10) / 10}초` : v < 120 ? `${Math.round(v)}초` : `${Math.round(v / 60)}분`);
  if (typeof info.lastInboundSecs === 'number') rows.push(`마지막으로 받은 때: ${secs(info.lastInboundSecs)} 전`);
  if (typeof info.silenceLimitSecs === 'number') rows.push(`${secs(info.silenceLimitSecs)} 동안 조용하면 다시 연결합니다`);
  if (info.bufferedMessages > 0) rows.push(`그리기를 기다리는 메시지: ${info.bufferedMessages}개`);
  if ((stateName === 'reconnecting' || stateName === 'failed') && typeof info.reconnectAttemptsRemaining === 'number') {
    rows.push(info.reconnectAttemptsRemaining > 0 ? `남은 재연결 시도: ${info.reconnectAttemptsRemaining}번` : '자동 재연결을 모두 시도했습니다 — 다시 연결을 눌러 주세요');
  }
  const why = stateName === 'failed' ? (detail || info.detail) : '';
  if (why) rows.push(`까닭: ${why}`);
  if (info.backgroundMode) rows.push('앱이 뒤에 있어 덜 자주 확인합니다');
  return rows.join('\n');
}

/** 채팅 제한 안내 — 초 단위 기간을 사람 말로. 순수 함수. */
export function penaltyText(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (!s) return '채팅 이용이 잠시 제한되었습니다';
  if (s < 60) return `${s}초 동안 채팅 이용이 제한되었습니다`;
  if (s < 3600) return `${Math.round(s / 60)}분 동안 채팅 이용이 제한되었습니다`;
  return `${Math.round(s / 360) / 10}시간 동안 채팅 이용이 제한되었습니다`;
}
