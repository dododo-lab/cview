// 채팅 패널 — `chat://event` (Rust ChatEventDto) 를 그린다. 원본 ChatPanelView 와 부속:
// CHT-01 이모티콘 선택기, CHT-02 자동완성(:이모티콘·@멘션), CHT-03 컨텍스트 메뉴, CHT-04 프로필 시트,
// CHT-05 차단, CHT-06 금지어 필터, CHT-08 멘션 강조·트레이, CHT-09 하이라이트, CHT-10 메시지 고정·공지 숨기기,
// CHT-11 자동 스크롤·"새 메시지" 버튼·읽음 구분선(⌘J), CHT-12 지우기(⇧⌘K)·재연결, CHT-14 표시 옵션,
// CHT-16 후원 필터, CHT-20 입력 상태 배너, CHT-25 닉네임 말풍선(chat-user-pop.js)·이 사람 채팅만 보기,
// 줄 동작 막대·키보드 줄 고르기·채팅 검색(chat-actions.js), 입력 기록(↑/↓)·남은 글자 수.
// 분할(모듈 분할) — 클래스에는 만들기·버리기·설정·게터·입력부 넘기기·이모티콘만 두고, 나머지 메서드 묶음은 chat-*.js 에서
// mixMethods 로 붙인다: chat-chrome(머리·입력 부속 만들기), chat-connection(연결·상태·이벤트), chat-send(입력 상태·보내기),
// chat-flow(메시지 받기·붙이기·상한·지우기), chat-scroll(스크롤·읽기), chat-tray(공지·도구 서랍·멘션 모음),
// chat-menu(줄 메뉴·고정·차단·프로필·showMenu). 줄 HTML 은 chat-line-html, 함께 쓰는 것은 chat-shared. 지난 채팅 읽기는
// 상태를 따로 갖는 객체(chat-readback.js ChatReadback, this.readback — 1.0 화면 구조 개편)다.
import { listenSession } from './chat-delivery.js';
import { api, listen, Events } from './api.js';
import { renderContent } from './dom.js';

export { renderContent };
import { DonationRanking } from './donations.js';
import { installChatExtras } from './chat-extras.js';
// 아래 모듈은 이제 나눈 파일이 쓰지만, 모듈 평가 순서(최상위 듣기를 거는 순서)를 예전과 같게 여기서 먼저 불러 둔다.
import './nick-color.js';
import './chat-avatar.js';
import './platform.js';
import { removeLinesKeepingView } from './chat-follow.js';
import { dropHighDonation } from './chat-high-fx.js';
import './chat-user-pop.js';
import './chat-actions.js';
import './a11y.js';
import './motion.js';
import './chat-composer.js';
import { chatPrefs, onChatPrefs, passesFilters } from './chat-prefs.js';
import { mixMethods } from './mixin.js';
import { PANELS } from './chat-shared.js';
import { chromeMethods } from './chat-chrome.js';
import { connectionMethods } from './chat-connection.js';
import { sendMethods } from './chat-send.js';
import { flowMethods } from './chat-flow.js';
import { scrollMethods } from './chat-scroll.js';
import { trayMethods } from './chat-tray.js';
import { menuMethods } from './chat-menu.js';

export {
  isMentionLine, fullTimeText, installTimeTips, isEmoteOnly, groupKey, messageSearchParts, lineHtml,
} from './chat-line-html.js';
export { soloBarHtml, renderSoloCount } from './chat-shared.js';
export { connectionInfoText, penaltyText } from './chat-connection.js';
export { takeLines, putLinesBack, showMenu } from './chat-menu.js';

/**
 * 이모티콘 팩 캐시(채널별) — 채널 id → { packs, at }. 쓸 수 있는 팩은 로그인·구독에 따라 달라진다(Rust 는 잠긴 구독 팩을 거른다).
 * 예전엔 앱을 끝낼 때까지 그대로 써서, 로그인하거나 그 채널을 구독해도 새 이모티콘이 선택기·자동완성에 나오지 않았고,
 * 계정을 바꾸면 앞 계정의 구독 이모티콘이 남아 보내기에 실패했다. 로그인이 바뀌면 비우고, 10분이 지나면 다시 받는다.
 */
const emoticonCache = new Map();
const EMOTICON_TTL_MS = 10 * 60 * 1000;
const EMOTICON_CACHE_MAX = 24;
/** 캐시 값이 아직 쓸 만한가. 순수 함수. */
export function emoticonCacheFresh(entry, now = Date.now(), ttl = EMOTICON_TTL_MS) {
  return Boolean(entry && Array.isArray(entry.packs) && now - entry.at < ttl);
}
// 세대 — 받는 중에 로그인이 바뀌면 늦게 온 옛 계정 팩을 캐시에 다시 넣지 않는다.
let emoticonGen = 0;
listen(Events.authChanged, () => { emoticonGen += 1; emoticonCache.clear(); });

// 차단은 설정 하나(blockedUsers)라 어느 목록·창에서 막았든 이 창의 모든 채팅 목록(다른 패널·멀티채팅 통합 목록·멀티라이브 칸)에서
// 그 사람 지난 줄을 걷는다 — 예전엔 차단을 누른 목록에서만 지워, 그리드의 다른 패널·통합 목록에 그대로 남았다.
let blockedSeen = new Set();
let highlightSeen = new Set(); // 지난번에 본 강조 사용자 — 바뀐 사람만 지난 줄을 고친다
let wordsSeen = new Set(); // 이미 걸러 온 금지어(소문자) — 처음 설정을 읽을 때는 화면에 줄이 없다
onChatPrefs((p) => {
  const now = new Set((p && p.blockedUsers) || []);
  const added = [...now].filter((uid) => !blockedSeen.has(uid));
  if (added.length) removeLinesKeepingView(added.flatMap((uid) => [...document.querySelectorAll(`.chat-line[data-uid="${CSS.escape(uid)}"]`)]));
  blockedSeen = now;
  // 강조도 설정 하나(highlightedUsers)다 — 바뀐 사람의 지난 줄을 이 창의 모든 목록(다른 패널·멀티채팅 그리드·통합 목록)에서 맞춘다.
  // 예전엔 누른 목록만 바꿔, 같은 사람이 다른 패널에 쓴 줄은 새 줄부터 강조되고 통합 보기의 숨은 패널은 옛 상태로 남았다.
  const lit = new Set((p && p.highlightedUsers) || []);
  for (const uid of new Set([...lit, ...highlightSeen])) {
    if (lit.has(uid) === highlightSeen.has(uid)) continue;
    for (const el of document.querySelectorAll(`.chat-line[data-uid="${CSS.escape(uid)}"]`)) el.classList.toggle('highlighted', lit.has(uid));
  }
  highlightSeen = lit;
  // 멘션 모음·@ 개수에서도 뺀다 — 예전엔 줄만 지워, 멘션을 도배한 사람을 막아도 @ 배지와 모음에 그 말이 그대로 남았다.
  if (added.length) {
    const gone = new Set(added);
    for (const panel of PANELS) {
      // 고정한 줄도 걷는다(27차) — 고정 복제본은 data-uid 를 지워 두어 위 줄 지우기에 걸리지 않아, 막은 사람의 말이 맨 위에 계속 남았다.
      if (!panel.pinBar.hidden && gone.has(panel.pinBar.dataset.uid)) panel.unpin();
      const before = panel.mentions.length;
      panel.mentions = panel.mentions.filter((m) => !gone.has(m.userId));
      if (panel.mentions.length === before) continue;
      panel.renderMentionCount();
      if (panel.mentionTrayShown?.()) panel.renderMentionTray(); // 같은 칸의 채팅 통계(/stats)는 건드리지 않는다
    }
  }
  // 금지어도 같다 — 새로 넣은 낱말(또는 필터를 켬)이면 이미 보이는 줄 가운데 걸리는 줄을 걷는다. 예전엔 '/filter 광고'로 넣어도
  // 화면의 광고 20줄이 그대로 남고 새 줄만 막혔다.
  const words = p && p.chatFilterEnabled ? ((p.blockedWords || []).map((w) => String(w || '').toLowerCase()).filter(Boolean)) : [];
  const fresh = words.filter((w) => !wordsSeen.has(w));
  wordsSeen = new Set(words);
  if (fresh.length) {
    // 멘션 모음·@ 개수와 고정한 줄에서도 뺀다(27차) — 예전엔 목록 줄만 걷어, '/filter 광고' 뒤에도 광고로 나를 부른 말이
    // 모음·@ 표에 남았고, 고정해 둔 광고 줄은 아래 줄 지우기에 복제본만 뽑혀 빈 고정 띠(핀·✕)가 맨 위에 남았다(차단과 같은 규칙).
    const hit = (s) => { const t = String(s || '').toLowerCase(); return Boolean(t) && fresh.some((w) => t.includes(w)); };
    for (const panel of PANELS) if (!panel.pinBar.hidden && hit(panel.pinBar.querySelector('.text, .ev-body')?.textContent)) panel.unpin();
    const drop = [];
    for (const el of document.querySelectorAll('.chat-line:not(.system)')) {
      if (el.closest('.chat-pin')) continue; // 고정 띠는 위에서 띠째 푼다
      const body = el.querySelector('.text, .ev-body');
      // [80차] 이모티콘 이름도 본다 — 새 줄은 원문({:d_10:})으로 거르는데 지난 줄은 글자만 봐, '/filter d_10' 이 지난 줄에 걸리지 않았다
      let text = (body ? body.textContent : '').toLowerCase();
      if (body) for (const img of body.querySelectorAll('img.emoji')) text += ` ${(img.alt || '').toLowerCase()}`;
      if (text && fresh.some((w) => text.includes(w))) drop.push(el);
    }
    removeLinesKeepingView(drop);
    for (const panel of PANELS) {
      const before = panel.mentions.length;
      panel.mentions = panel.mentions.filter((m) => !hit(m.content));
      if (panel.mentions.length === before) continue;
      panel.renderMentionCount();
      if (panel.mentionTrayShown?.()) panel.renderMentionTray();
    }
  }
  // [54차 B] 받아 두고 아직 붙이지 않은 줄(pendingLines)도 지금 거르기로 — 예전엔 숨은 동안 모은 줄(parkedLines)만 다시 걸러,
  //   막은 사람·금지어 줄이 다음 붙이기에 다시 나타났다.
  if (added.length || fresh.length) {
    for (const panel of PANELS) {
      if (panel.pendingLines && panel.pendingLines.length) panel.pendingLines = panel.pendingLines.filter((m) => passesFilters(m, p));
      panel.afterLinesRemoved();
    }
  }
});

/**
 * 로그인 상태가 바뀌면(로그인·만료·로그아웃) 열린 채팅을 새 신원으로 다시 연결한다 — 비로그인으로 붙은 채팅은
 * 로그인한 뒤에도 익명 연결이라 보내기가 되지 않았다(닫았다 열어야 했다). 입력창 상태도 함께 고친다.
 */
export function refreshChatAuth() {
  for (const p of PANELS) {
    p.updateInput();
    const live = p.chatChannelId && p.active;
    if (live && p.authAtConnect !== p.isLoggedIn()) p.connect(p.chatChannelId, p.channelId);
  }
}

/**
 * 네트워크가 돌아오면 연결에 실패한 채 멈춘 채팅을 다시 연결한다 — 끊긴 동안 연결 요청이 실패하면 패널이
 * '연결 실패'로 남고 아무도 다시 시도하지 않아, 방송은 돌아와도 채팅은 "다시 연결"을 눌러야 했다.
 * 엔진이 스스로 재시도 중인 패널(재연결 중)과 사용자가 끊은 패널(연결 끊김)은 건드리지 않는다.
 */
/** 이 상자(.chat)를 그리는 채팅 패널 — 멀티라이브 통합 목록이 선택 패인 채팅의 입력부·로그인 상태를 빌린다. */
export function panelOf(root) {
  for (const p of PANELS) if (p.root === root) return p;
  return null;
}

/** 잠자기에서 깬 뒤 — 연결돼 보이는 채팅도 다시 붙는다. 오래 잔 소켓은 대개 말없이 죽어 있는데, 핑 확인 시계는 잠자는 동안 흐르지
 *  않아 깬 뒤에도 남은 시간(최대 수십 초~2분)을 다 기다렸다. */
/** 이보다 최근에 연결을 시작한 패널은 잠자기 복귀 재연결에서 건너뛴다 — 네트워크 복구(online)가 방금 다시 붙였다. */
const RECENT_CONNECT_MS = 20 * 1000;
/** 복구 때 패널마다 흩는 지연 상한 — 여러 채팅이 같은 순간 토큰·접속을 몰아 묻지 않게. */
const RECONNECT_SPREAD_MS = 1500;
const pendingReconnects = new Map(); // 타이머 → 잠자기 복귀 때문인가
let wakeMissed = false;

/** 다시 끊겼다 — 흩어 둔 재연결을 거둔다. 잠자기 복귀 몫이 있었으면 다음 복구 때 이어서 한다(소켓이 죽었어도 '연결됨'으로 남아 있을 수 있다). */
export function cancelPendingChatRecovery() {
  for (const [timer, wake] of pendingReconnects) {
    clearTimeout(timer);
    if (wake) wakeMissed = true;
  }
  pendingReconnects.clear();
}

/** 깼는데 아직 오프라인이다 — 다음 복구가 잠자기 복귀 몫까지 한다. */
export function deferWakeChatRecovery() { wakeMissed = true; }

/** 조건에 맞는 패널을 0~RECONNECT_SPREAD_MS 흩어 다시 연결한다. 기다리는 사이 채널이 바뀌었거나 닫혔으면 건너뛴다. */
function reconnectSpread(pick, wake = false) {
  for (const p of PANELS) {
    if (!pick(p)) continue;
    const chat = p.chatChannelId;
    const ch = p.channelId;
    const name = p.channelName;
    const seq = p.connSeq;
    const timer = setTimeout(() => {
      pendingReconnects.delete(timer);
      if (navigator.onLine === false) { if (wake) wakeMissed = true; return; }
      if (p.destroyed || !p.active || p.connSeq !== seq || p.chatChannelId !== chat || !pick(p)) return;
      p.connect(chat, ch, name);
    }, Math.random() * RECONNECT_SPREAD_MS);
    pendingReconnects.set(timer, wake);
  }
}

export function reconnectChatsAfterWake() {
  wakeMissed = false;
  // 방금(20초 안) 연결을 시작한 패널은 두 번 붙이지 않는다 — 잠자기 복귀와 online 복구가 겹치면 채팅 목록을 두 번 비웠다.
  // 시계를 되돌렸으면(나이가 음수) 최근으로 보지 않는다(40차) — 예전엔 음수 나이를 '방금 연결'로 보고 건너뛰었다.
  reconnectSpread((p) => {
    const age = p.connectAt ? Date.now() - p.connectAt : -1;
    return p.active && p.chatChannelId && !(age >= 0 && age < RECENT_CONNECT_MS);
  }, true);
}

export function reconnectFailedChats() {
  if (wakeMissed) reconnectChatsAfterWake();
  // 재연결 대기 중인 채팅도 바로 — 예전엔 실패한 채팅만 다시 붙여, 백오프(최대 30여 초)를 자던 채팅은 네트워크가 돌아온 뒤에도
  // 남은 대기를 다 채웠다. 같은 채널 재연결이라 토큰을 받지 못해도 지금 연결(과 그 재시도)은 그대로 남는다.
  reconnectSpread((p) => p.active && p.chatChannelId && (p.stateName === 'failed' || p.stateName === 'reconnecting'));
}

export class ChatPanel {
  /**
   * @param {HTMLElement} root `.chat` 패널
   * @param {{ isLoggedIn: () => boolean, onHighlight?: (message) => void, onLogin?: () => void, mentionNotify?: boolean }} options
   *   onHighlight — 실시간(최근 기록 제외)으로 들어온 후원·구독 메시지(스트림 알림용)
   *   mentionNotify — 멘션 시스템 알림을 이 패널에서 띄우는가(기본: 기본 세션 패널만)
   */
  constructor(root, { isLoggedIn, onHighlight = null, onBlind = null, onLogin = null, session = null, mentionNotify = !session }) {
    this.root = root;
    // 세션 키 — null 이면 기본 세션(chat://event), 있으면 추가 세션(chat://session-event, 멀티채팅·멀티라이브).
    this.session = session;
    this.mentionNotify = mentionNotify;
    this.onHighlight = onHighlight;
    // 관리자 삭제를 영상 위 후원 알림(표시 중·대기 중)에도 알린다(감사 0725-C01)
    this.onBlind = onBlind;
    this.onLogin = onLogin;
    this.ranking = new DonationRanking(root);
    this.list = root.querySelector('.chat-list');
    this.state = root.querySelector('.chat-state');
    this.notice = root.querySelector('.chat-notice');
    this.input = root.querySelector('.chat-input input');
    this.sendButton = root.querySelector('.chat-input button');
    this.isLoggedIn = isLoggedIn;
    this.connected = false;
    this.canSend = false;
    this.active = false;
    this.chatChannelId = null;
    this.channelId = null;
    this.unread = 0;
    this.mentions = [];
    this.recentNicks = new Map(); // nick → 마지막 시각(자동완성)
    this.emoticons = [];
    this.seenEmoji = new Map(); // 채팅에서 본 이모티콘 id → url (이모티콘 API 가 막힌 채널의 대체 팩)

    this.appendHooks = [];
    this.inputHooks = []; // 보내기 가능 상태가 바뀔 때(로그인·연결·보내기 권한) — 통합 채팅 입력이 따라 한다
    this.sendHooks = [];
    PANELS.add(this);
    // 정리할 것들 — 멀티채팅에서 패널을 닫으면 destroy() 가 푼다.
    this.cleanups = [];
    this.buildChrome();
    root.querySelector('.chat-input').addEventListener('submit', (e) => {
      e.preventDefault();
      if (this.composer.acceptSubmit(e)) this.send();
    });
    const unlisten = session
      ? listenSession(session, (ev) => this.onEvent(ev))
      : listen(Events.chat, (ev) => this.onEvent(ev));
    this.cleanups.push(() => Promise.resolve(unlisten).then((un) => typeof un === 'function' && un()).catch(() => {}));
    this.cleanups.push(onChatPrefs(() => this.applyPrefs()));
    this.applyPrefs();
    this.updateInput();
    installChatExtras(this);
  }

  /** 패널을 버린다(멀티채팅에서 채널 닫기) — 이벤트 구독·문서 리스너·설정 구독·패널 목록에서 뺀다. */
  async destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    const disconnected = this.disconnect();
    clearTimeout(this.restrictTimer);
    clearTimeout(this.identityTimer);
    clearTimeout(this.bannerTimer);
    clearTimeout(this.dividerTimer);
    this.readback?.clear();
    clearTimeout(this.toolsSettle);
    this.cancelNotify();
    this.endHoverPause(false);
    dropHighDonation(this.list);
    PANELS.delete(this);
    for (const fn of this.cleanups.splice(0)) { try { await fn(); } catch { /* 무시 */ } }
    await disconnected;
  }

  // 글자 크기·줄 간격·시간·배지 표시는 applyChatSkin(chat-extras)이 디자인과 함께 입힌다(멀티채팅 통합 목록과 공유).
  applyPrefs() {
    const p = chatPrefs();
    this.maxLines = Math.min(2000, Math.max(50, Number(p.maxVisibleMessages) || 300));
  }

  /** CHT-20 입력 상태 배너 — 왜 보낼 수 없는지 알려 준다. */
  get canSendMessage() {
    return !this.destroyed && this.active && this.isLoggedIn() && this.connected && this.canSend
      && !this.kicked && !(this.restrictedUntil > Date.now());
  }

  /**
   * [82차] 명령 전용 입력 — 채팅방에 이어져 있지만 보낼 수 없을 때(퇴장·이용 제한·팔로워 전용 등·신원 확인 중). 입력창은 켜 두고
   * '/'로 시작하는 앱 명령(/mute·/filter·/clear…)만 실행한다. 예전엔 입력창이 꺼져 로컬 명령도 쓸 수 없었다.
   * 연결 중·끊김·로그인 전은 그대로 끈다(앱 명령보다 연결 상태 안내가 먼저다).
   */
  get commandOnly() {
    return !this.destroyed && this.active && this.isLoggedIn() && this.connected && !this.canSendMessage;
  }

  /** [82차] 보낼 수 없는 까닭 — 명령 전용 입력에서 일반 글을 보내려 할 때 알린다. */
  get sendBlockedWhy() {
    if (this.kicked) return '채팅방에서 퇴장되어';
    if (this.restrictedUntil > Date.now()) return '채팅 이용이 제한되어';
    if (!this.canSend && this.identityUnavailable) return '로그인 정보를 확인하는 중이라';
    return '이 방에서는 지금 보낼 수 없어';
  }

  // ── 메시지 ─────────────────────────────────

  get atBottom() {
    return this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 40;
  }

  // ── 입력부(ChatComposer)에 넘긴다 — 줄 메뉴·말풍선·확장(chat-extras)·검사가 패널에서 부르던 이름 그대로 ──
  get emojiButton() { return this.composer.emojiButton; }
  get picker() { return this.composer.picker; }
  get autocomplete() { return this.composer.autocomplete; }
  get counter() { return this.composer.counter; }
  get history() { return this.composer.history; }
  remember(text) { this.composer.remember(text); }
  recall(dir) { return this.composer.recall(dir); }
  renderCount() { this.composer.renderCount(); }
  fitsInput(value) { return this.composer.fitsInput(value); }
  mention(nick) { this.composer.mention(nick); }
  insertAtCaret(text) { this.composer.insertAtCaret(text); }
  closePicker() { this.composer.closePicker(); }
  togglePicker() { this.composer.togglePicker(); }
  renderPicker() { this.composer.renderPicker(); }

  // ── 이모티콘 (CHT-01) · 자동완성 (CHT-02) ───

  async loadEmoticons(channelId) {
    if (!channelId) return;
    this.emoticonError = false;
    const hit = emoticonCache.get(channelId);
    if (emoticonCacheFresh(hit)) { this.emoticons = hit.packs; return; }
    // 앞 채널의 팩이 남아 다른 채널 이모티콘을 고르지 않게 — 이 채널의 만료된 팩은 새로 받는 동안 그대로 쓴다.
    this.emoticons = hit ? hit.packs : [];
    // 이 패널의 요청 순번 — 같은 채널을 다시 받는 동안 앞 요청의 실패가 뒤 요청이 받은 팩을 비우지 않게(40차)
    const req = this.emoticonReq = (this.emoticonReq || 0) + 1;
    const gen = emoticonGen;
    try {
      const packs = await api.chatEmoticons(channelId);
      if (gen !== emoticonGen) return; // 그사이 로그인이 바뀌었다 — 새 로그인으로 다시 연결할 때 다시 받는다
      // 빈 목록은 캐시하지 않는다 — 한 번 실패한 채널이 앱을 다시 켤 때까지 빈 선택기로 남았다.
      if (packs.length) {
        // 오래 켜 두고 채널을 수십 개 돌면 채널마다 팩 목록(수백 개 항목)이 앱을 끌 때까지 쌓였다 — 최근 채널만 남긴다.
        emoticonCache.delete(channelId);
        emoticonCache.set(channelId, { packs, at: Date.now() });
        while (emoticonCache.size > EMOTICON_CACHE_MAX) emoticonCache.delete(emoticonCache.keys().next().value);
      }
      if (this.channelId !== channelId) return;
      this.emoticons = packs;
      // 목록이 오기 전에 선택기를 열었으면 바로 다시 그린다(닫았다 열어야 보였다).
      if (!this.picker.hidden) this.renderPicker();
    } catch {
      if (this.channelId !== channelId || req !== this.emoticonReq || gen !== emoticonGen) return;
      this.emoticons = [];
      this.emoticonError = true;
      if (!this.picker.hidden) this.renderPicker();
    }
  }

  /** 이모티콘 팩 + 채팅에서 본 이모티콘 팩. */
  packs() {
    const seen = [...this.seenEmoji.entries()].slice(-200).reverse()
      .map(([id, url]) => ({ emoticonId: id, emoticonName: id, imageUrl: url }));
    return seen.length
      ? [...this.emoticons, { emoticonPackId: 'seen', emoticonPackName: '채팅에서 본 이모티콘', emoticons: seen }]
      : this.emoticons;
  }

  allEmoticons() {
    const out = [];
    for (const p of this.packs()) {
      for (const e of p.emoticons || []) out.push({ id: e.emoticonId, name: e.emoticonName || e.emoticonId, url: e.imageUrl, pack: p.emoticonPackName });
    }
    return out;
  }
}

mixMethods(ChatPanel, chromeMethods);
mixMethods(ChatPanel, connectionMethods);
mixMethods(ChatPanel, sendMethods);
mixMethods(ChatPanel, flowMethods);
mixMethods(ChatPanel, scrollMethods);
mixMethods(ChatPanel, trayMethods);
mixMethods(ChatPanel, menuMethods);
