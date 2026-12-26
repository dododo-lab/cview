// 채팅 패널 — 메시지 흐름: 받기(append)·거르기·멘션 알림·지난 기록 미루기·숨은 목록에 모아 두기(park)·
// 프레임마다 붙이기(flushLines)·줄 상한·지우기·관리자 삭제·앱 안내 줄.
// 예전엔 ChatPanel(chat.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 ChatPanel 이다 — chat.js 가 `mixMethods(ChatPanel, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { api } from './api.js';
import { motionReduced } from './motion.js';
import { emojiUrl } from './dom.js';
import { trimFront, scheduleChatFlush, flushStarted, FLUSH_BATCH_LINES } from './chat-follow.js';
import { chatPrefs, passesFilters, mentionsMe, matchesKeyword } from './chat-prefs.js';
import { isMentionLine, groupKey, messageSearchParts, lineHtml } from './chat-line-html.js';
import { isHighDonation, highDonationLines, playHighDonations, stopHighDonation } from './chat-high-fx.js';
import { MENTION_LIMIT, HOVER_PAUSE_IDLE_MS, regroupLines, renderSoloCount, perfMark, matchesQuery } from './chat-shared.js';

// WebView2에서는 대기보다 짧은 묶음이 빠르다. WebKit에서도 연속 지연이 확인될 때만 쉰다.
const browser = globalThis.navigator?.userAgent || '';
const webkitChat = /AppleWebKit\//.test(browser) && !/(Chrome|Chromium|Edg)\//.test(browser);

// [라이브 채팅 디자인] 첫 메시지를 기다리는 빈 칸 — 회색 글 한 줄 대신 말풍선 그림·제목·설명(움직임 없음)
const WAIT_HTML = '<div class="empty chat-wait"><span class="wait-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4A1.5 1.5 0 0 1 4 14.5z"/><path d="M8.5 9.5h.01M12 9.5h.01M15.5 9.5h.01" stroke-width="2.6"/></svg></span><b>메시지 대기 중…</b><small>새 채팅이 오면 여기에 바로 보여요</small></div>';

// 창이 숨은 동안 채팅 줄을 모아 붙이는 간격(보일 때는 다음 프레임, 늦어도 250ms).
const HIDDEN_FLUSH_MS = 1000;
// 표시 목록과 별개인 보조 기록도 상한을 둔다. 트레이는 최근 50개, 이모티콘 선택기는 최근 200개만 쓴다.
const SEEN_EMOJI_LIMIT = 200;
// 멘션·키워드 시스템 알림 간격 — 누가 나를 도배하면(초당 수십 번 @닉네임) 알림이 그만큼 떠 알림 센터가 묻혔다.
// 이 간격 안에 온 것은 모았다가 간격이 끝날 때 'N개 더'로 한 번에 알린다.
const NOTIFY_GAP_MS = 5000;
// 빠른 채팅에서 마우스를 올리면 잠깐 멈춤(26차) — 초당 이만큼 넘게 오면, 목록 위에서 마우스를 움직이는 동안 바닥 따라가기를
// 멈춘다(누르려던 닉네임·답장 단추가 손 밑에서 밀려 올라갔다). 마우스를 치우거나 이만큼 가만히 두면 이어 간다.
const FLOOD_LINES_PER_SEC = 8;
// [42차] 숨은 창·숨은 목록에서 돌아올 때 바닥을 따라가는 중이면 모아 둔 줄은 끝의 이만큼만 그린다. 릴리스 앱 실측에서 밀린 301줄을
// 한 번에 그린 프레임이 453ms, media→멀티라이브 복귀 때 숨은 목록 200줄이 135ms 프레임 8개였다. 앞쪽 줄은 그렸다면 상한에 잘려
// 나갔을 줄과 같게 장부(parkedCut)로 넘긴다 — 따라가는 중이라 어차피 화면 밖이다. 위로 올려 읽는 중이면 지금처럼 maxLines 까지 그린다.
const PARKED_DRAW_MAX = 60;
/** [채팅 고도화] 새 줄 등장 모션을 쓰는 '한산한' 채팅 — 한 번에 붙는 줄 수와 최근 1초 줄 수의 상한(균형·풍부). */
const CALM_BATCH = 3;
const CALM_RATE = 4;
const CALM_BATCH_RICH = 5;
const CALM_RATE_RICH = 8;
// [42차] 지난 기록(recent)은 채널 전환 모션(패인 이동·등장)이 끝난 뒤에 그린다 — 늦어도 이만큼 뒤에는 그린다.
const RECENT_HOLD_MAX_MS = 600; // [55차] 고스트 이동 340 + 사라지기 90ms 보다 길게 — ml-motion SETTLE_MAX_MS 와 같은 값(감사 1541 P01)
let systemSeq = 0;
/** 입장 때 받은 지난 기록(ev.recent) 메시지 — append 가 표시하고 flushLines 가 읽는다. */
const RECENT = new WeakSet();
const BLIND_TEXT = '관리자에 의해 삭제된 메시지입니다.';

export const flowMethods = {
  clear(byUser = false, { keepSearch = byUser } = {}) {
    this.clearLineSelection?.();
    this.detachActions?.();
    // [58차] 이 목록 줄에 연 줄 메뉴(우클릭·더보기)를 닫는다 — 열린 채 방이 바뀌면(방송 다시 시작·패인 전환·⇧⌘K) 메뉴가 지워진
    //   앞 방 줄을 가리켜 '메시지 고정'이 새 방 고정 띠에 앞 방 메시지를, '멘션'이 새 방 입력에 앞 방 닉네임을 넣었다.
    if (this.lineMenu) {
      // [79차] 가리키던 줄이 이미 줄 상한에 잘려 목록에 없어도 닫는다 — 예전엔 그때 닫지 않아 앞 방 줄 메뉴가 남았다.
      //   메뉴의 close 는 그 사이 다른 메뉴가 열렸으면 아무것도 하지 않는다(chat-menu showMenu).
      this.lineMenu.close?.();
      this.lineMenu = null;
    }
    this.cancelPendingLines();
    this.readback?.clear();
    clearTimeout(this.dividerTimer);
    this.lastGroup = null;
    this.list.innerHTML = byUser ? '<div class="empty">채팅을 지웠습니다</div>' : WAIT_HTML;
    // 비우기 전 멘션은 목록에 없어도 지운 것이 아니다(afterLinesRemoved). 다시 붙기(지난 기록)는 같은 줄이 다시 오니 처음부터 본다.
    this.listSince = byUser ? Date.now() : 0;
    if (byUser) this.keptLines = null; // [54차 B] 사용자가 지웠으면 다시 붙기 실패에도 옛 줄을 되살리지 않는다
    if (!byUser) this.notice.hidden = true;
    // [57차] 열어 둔 후원 목록의 '채팅에서 보기'·'지나감'을 비운 목록에 맞춘다 — ⇧⌘K 로 지워도 행이 그대로 '보기'로 남아, 누르면 그제야
    //   '이미 지나간 후원' 알림이 떴다. (채널을 바꾸는 비우기는 연결 래퍼가 목록을 비우며 다시 그린다.)
    if (byUser && this.donations?.isOpen) this.donations.renderOpenList();
    this.unread = 0;
    this.unreadMentions = 0;
    this.searchUnseen = null;
    this.endHoverPause(false);
    // 비운 목록은 다시 바닥을 따라간다 — 앞 채널에서 위로 올려 둔 채(따라가기 꺼짐) 채널을 바꾸면, 목록을 비울 때 스크롤 이벤트가
    // 오지 않는 엔진(WebKit)·숨은 화면에서 새 채널 첫 줄부터 따라가지 않고 '새 메시지 N개'가 쌓였다.
    if (this.follower) this.follower.stuck = true;
    this.renderJump();
    // 검색 — 채널이 바뀌면 닫고, 지우기(/clear·⇧⌘K)면 줄 수만 다시 센다(예전엔 지운 줄의 'N개'가 남았다).
    if (this.searchQuery) { if (keepSearch) this.refreshSearch?.(); else this.closeSearch?.(); }
    // 아직 적용 전(120ms 예약)인 검색어도 새 채널로 넘기지 않는다(40차)
    else if (!keepSearch) this.cancelSearchTyping?.();
    // '이 사람만 보기' 띠의 수도 다시 센다(27차) — /clear 뒤에도 '12개'가 빈 목록 위에 남았다.
    if (this.soloUid) renderSoloCount(this.soloBar, this.list);
  },

  /** 닫거나 채널을 바꿀 때 이전 메시지 묶음과 후크가 뒤늦게 실행되지 않게 한다. */
  cancelPendingLines() {
    flushStarted(this, { ran: false });
    stopHighDonation(this.list); // 앞 채널·지운 줄의 고액 후원 이펙트도
    this.endRecentHold();
    this.pendingLines = [];
    this.parkedLines = null;
    this.parkedUnread = 0;
    this.parkedMentions = 0;
    this.parkedCut = false;
  },

  /**
   * 메시지 추가 — 거르기·멘션 알림 같은 장부 일은 바로, DOM 넣기는 프레임마다 한 번으로 묶는다.
   * 붐비는 채널은 초당 수십 번 이벤트가 오는데, 매번 넣고 스크롤 위치를 읽고 쓰면 그때마다 레이아웃을 다시 계산한다.
   */
  /**
   * @param {object[]} messages
   * @param {{ recent?: boolean }} [opts] recent — 입장 때 받은 지난 기록. 그리기만 하고 '여기까지 읽음'·새 메시지 수·
   *   멘션 알림·TTS·채팅 통계에는 넣지 않는다(지금 막 온 글이 아니다).
   */
  append(messages, { recent = false } = {}) {
    if (this.destroyed || !messages || !messages.length) return;
    const prefs = chatPrefs();
    // localHidden — /mute 로 잠시 숨긴 닉네임(chat-extras.js). 붙인 뒤 지우면 한 프레임 보였다가 사라졌다.
    const hidden = this.localHidden;
    let shown = messages.filter((m) => passesFilters(m, prefs) && !(hidden && hidden(m)));
    // [56차 1726-C02] 거르기를 지난 실시간 묶음 — 영상 위 알림(onEvent)이 같은 판정을 다시 하지 않고 이것을 쓴다
    this.passedLive = recent ? null : shown;
    // 지난 기록(입장·재연결·'놓친 채팅 다시 받기')에는 이미 목록에 있는 줄이 섞여 온다 — 다시 붙이면 같은 말이 두 번 보였다.
    if (recent && shown.length) shown = this.withoutPresent(shown);
    if (recent && this.reloadWaiter) { const done = this.reloadWaiter; this.reloadWaiter = null; done(shown.length); }
    if (!shown.length) return;
    // [55차 B] 지난 기록의 모음 중복 검사는 집합으로 한 번 — 예전엔 줄마다 멘션 이력(최대 200)을 훑었다
    const inTray = recent ? new Set(this.mentions.map((x) => x.id).filter(Boolean)) : null;
    for (const m of shown) {
      if (recent) RECENT.add(m);
      if (m.nickname && m.kind !== 'system') this.recentNicks.set(m.nickname, Date.now());
      for (const [id, url] of Object.entries(m.emojis || {})) {
        if (emojiUrl(url) && !this.seenEmoji.has(id)) this.seenEmoji.set(id, url);
      }
      // 지난 기록이 다시 보낸 줄(재연결·다시 받기 — /clear 로 목록에서 지운 줄은 거르지 못한다)이 이미 모음에 있으면 다시 넣지 않는다(27차).
      // 예전엔 '/clear' 뒤 '놓친 채팅 다시 받기'를 누르면 같은 멘션이 모음·@ 개수에 두 번씩 들어갔다.
      const again = Boolean(inTray && m.id && inTray.has(m.id));
      const me = prefs.highlightMentions && mentionsMe(m); // [55차 B] 두 분기가 함께 쓴다(예전엔 두 번 셌다)
      const keyword = !again && !me && matchesKeyword(m, prefs.highlightWords);
      if (inTray && m.id && (keyword || (!again && me))) inTray.add(m.id); // 같은 묶음에 되풀이된 ID 도 한 번만(예전 some 과 같다)
      if (keyword) {
        // 강조 낱말 — 멘션 모음에 같이 넣고, 알림은 멘션과 같은 조건(앱이 뒤에 있을 때)으로.
        this.mentions.push(m);
        if (!recent && prefs.mentionNotify !== false && !document.hasFocus() && this.active && this.mentionNotify) {
          this.notifyMention(`키워드 '${keyword}' — ${m.nickname || '익명'}`, m);
        }
      }
      if (!again && me) {
        this.mentions.push(m);
        // 멘션 알림 (SYS-05) — 앱이 뒤에 있을 때만, 라이브·멀티라이브 채팅에서만(멀티채팅 패널 여럿은 빼고).
        if (!recent && prefs.mentionNotify !== false && !document.hasFocus() && this.active && this.mentionNotify) {
          this.notifyMention(`@${m.nickname} 님이 불렀어요`, m);
        }
      }
    }
    if (this.recentNicks.size > 400) {
      // 같은 시각(같은 밀리초에 몰린 줄)이면 나중에 넣은 사람이 앞에 오게 뒤집어 정렬한다(40차, 예전엔 먼저 넣은 사람이 남았다)
      const keep = [...this.recentNicks.entries()].reverse().sort((a, b) => b[1] - a[1]).slice(0, 300);
      this.recentNicks = new Map(keep);
    }
    if (this.mentions.length > MENTION_LIMIT) this.mentions.splice(0, this.mentions.length - MENTION_LIMIT);
    while (this.seenEmoji.size > SEEN_EMOJI_LIMIT) this.seenEmoji.delete(this.seenEmoji.keys().next().value);
    this.pendingLines = (this.pendingLines || []).concat(shown);
    // 붙이기 전에 화면에 남을 만큼(maxLines)을 넘으면 앞쪽은 모아 두기(park)로 넘긴다 — 장부 후크(후원 목록·통계·TTS)가 받고, 그려지지
    // 못하고 버려질 때 '새 메시지' 수에도 센다(35차, PR #209 리뷰). 예전엔 그냥 잘라 내, 숨은 창(1초마다 붙임)에 초당 300개 넘게 오면
    // 그 사이 후원·구독이 후원 목록·통계에서 빠졌다.
    if (this.pendingLines.length > this.maxLines) this.park(this.pendingLines.splice(0, this.pendingLines.length - this.maxLines), prefs);
    // 숨은 창·숨은 목록이면 예약 없이 바로 모아 둔다(36차) — 붙이기 예약(rAF + 타이머)은 결국 flushLines 가 모아 두기만 하고 끝나,
    // 숨은 창에서는 패널마다 묶음마다 1초 타이머가 한 번 더 깨어났고(멀티채팅 8채널이면 초당 8번), 통합 보기의 숨은 패널은 묶음마다
    // rAF·250ms 타이머를 걸고 지웠다. 모아 두는 순서·버림·'새 메시지' 수는 같다(park 가 앞에서부터 상한을 넘는 줄을 버린다).
    // 다시 보이면 visibilitychange·ResizeObserver 가 그린다(예전과 같다).
    if (document.hidden || this.listHidden()) {
      const lines = this.pendingLines;
      this.pendingLines = [];
      this.park(lines, prefs);
      return;
    }
    // [42차] 지난 기록은 전환 모션이 끝난 뒤에 그린다(holdRecent) — 그동안 온 실시간 줄도 함께 기다린다(기록보다 먼저 붙으면 순서가 뒤집힌다).
    if (recent) this.holdRecent();
    if (this.recentHold) return;
    // 보이면 다음 프레임(바로 앞 붙이기에서 FLUSH_GAP_MS 안이면 그때까지 모아서), 창이 숨어 rAF 가 멈춰도 타이머로
    // 결국 그린다. 숨은 동안은 덜 자주(1초) 모아 붙인다 — 보는 사람이 없어 늦어도 그만이고, 다시 보이면 rAF 가 바로 그린다.
    scheduleChatFlush(this, () => this.flushLines(), { hiddenMs: HIDDEN_FLUSH_MS, pending: this.pendingLines.length });
  },

  /**
   * 멘션·키워드 시스템 알림 — NOTIFY_GAP_MS 에 한 번. 그 안에 더 온 것은 세어 두었다가 간격이 끝날 때 한 번에 알린다.
   * 채널을 바꾸거나 끊으면(cancelNotify) 모아 둔 것은 버린다.
   */
  notifyMention(title, m) {
    const now = Date.now();
    // [64차] 어느 채널 채팅인지 — 창 두 개(시청·채팅 창 등)가 다른 채널이면 알림만으로 구분되지 않았다
    const where = this.channelName ? `${this.channelName} 채팅 · ` : '';
    // 요약 타이머가 아직 살아 있으면(늦게 돌아 간격이 이미 지났어도) 요약에 합친다 — OS 알림 두 개가 연달아 떴다(감사 0406-C03)
    if (!this.notifyTimer && now - (this.notifyAt || 0) >= NOTIFY_GAP_MS) {
      this.notifyAt = now;
      // [63차] 이모티콘 코드({:d_10:})는 OS 알림에 그대로 찍혔다 — 원본 plain_text_preview 처럼 [이모티콘]으로, 비면 대신 문구.
      const text = String(m.content || '').replace(/\{:[^{}:\s]+:\}/g, '[이모티콘]').trim() || '새 메시지가 도착했습니다.';
      api.notifySend(where + title, Array.from(text).slice(0, 140).join('')).catch(() => {});
      return;
    }
    this.notifyHeld = (this.notifyHeld || 0) + 1;
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = 0;
      const n = this.notifyHeld || 0;
      this.notifyHeld = 0;
      // 그사이 앱으로 돌아왔으면(멘션 모음·@ 표로 보인다) 알리지 않는다
      if (!n || this.destroyed || !this.active || document.hasFocus()) return;
      this.notifyAt = Date.now();
      api.notifySend(`${where}나를 부른 메시지 ${n}개가 더 왔어요`, '채팅의 @ 단추에서 모아 볼 수 있습니다').catch(() => {});
    }, Math.max(0, (this.notifyAt || 0) + NOTIFY_GAP_MS - now));
  },

  cancelNotify() {
    clearTimeout(this.notifyTimer);
    this.notifyTimer = 0;
    this.notifyHeld = 0;
  },

  /**
   * [42차] 지난 기록(recent) 그리기를 채널 전환 모션 뒤로 미룬다. 릴리스 앱 실측에서 단독 보기 채널 전환(watch) 뒤 1초 안에
   * 88% 가 긴 프레임이었다 — 기록 50~66줄이 IPC 로 도착한 다음 프레임이 패인 이동(340ms)·등장(300ms)·새 플레이어 시작과 겹쳤다.
   * 풀리는 때: ml-motion.js 의 layoutSettled()(play 갈래, 도는 패인 애니메이션이 없으면 바로 풀린다)·'cview:layout-settled'
   * 이벤트·RECENT_HOLD_MAX_MS 가운데 먼저 오는 것. layoutSettled 가 없는 빌드여도 늦어야 400ms 다. 이미 잡힌 붙이기 예약도 미룬다.
   */
  holdRecent() {
    this.endRecentHold();
    flushStarted(this, { ran: false });
    const seq = this.recentHoldSeq;
    this.recentHold = true;
    const release = () => {
      if (this.recentHoldSeq !== seq) return;
      this.endRecentHold();
      if (this.destroyed || !this.pendingLines || !this.pendingLines.length) return;
      scheduleChatFlush(this, () => this.flushLines(), { hiddenMs: HIDDEN_FLUSH_MS, pending: this.pendingLines.length });
    };
    this.recentHoldRelease = release;
    window.addEventListener('cview:layout-settled', release);
    this.recentHoldTimer = setTimeout(release, RECENT_HOLD_MAX_MS);
    // 느슨한 연결 — 함수가 없는 빌드면 이벤트·시간 상한이 푼다(이미 읽힌 모듈이라 다시 받지 않는다).
    import('./ml-motion.js')
      .then((m) => (typeof m.layoutSettled === 'function' ? Promise.resolve(m.layoutSettled()).then(release) : null))
      .catch(() => {});
  },

  /** 기록 미루기를 걷는다(풀림·채널 바꿈·닫기) — 늦게 온 풀림 콜백은 seq 로 무시한다. */
  endRecentHold() {
    this.recentHoldSeq = (this.recentHoldSeq || 0) + 1;
    if (!this.recentHold && !this.recentHoldRelease) return;
    this.recentHold = false;
    clearTimeout(this.recentHoldTimer);
    if (this.recentHoldRelease) window.removeEventListener('cview:layout-settled', this.recentHoldRelease);
    this.recentHoldRelease = null;
  },

  /** 목록·붙이기 대기에 이미 있는 메시지(id)는 뺀다 — 지난 기록 묶음에만 쓴다(줄마다 찾기라 실시간 줄에는 쓰지 않는다). */
  withoutPresent(messages) {
    const pending = new Set([...(this.pendingLines || []), ...(this.parkedLines || [])].map((m) => m.id));
    return messages.filter((m) => !m.id || !(pending.has(m.id) || this.list.querySelector(`.chat-line[data-id="${CSS.escape(String(m.id))}"]`)));
  },

  /**
   * 목록이 숨은 화면 안인가([hidden] 조상 — 멀티채팅의 다른 화면·통합 보기의 패널 묶음·탭 보기의 가려진 채널, 멀티라이브 함께 보는
   * 채팅의 패널 목록). 스타일·레이아웃을 읽지 않는 DOM 검사라 붙일 때마다 불러도 싸다(chat-follow.js snap 과 같은 기준).
   */
  listHidden() {
    // 단독 보기에서 채팅을 숨긴 .chat-hidden(display:none)도 — 숨긴 동안 내내 줄을 만들고 붙였다(감사 0556-P01). 다시 보이면 크기
    // 관찰(ResizeObserver)이 모아 둔 줄을 그린다.
    return Boolean(this.list.closest('[hidden], .chat-hidden'));
  },

  /**
   * 숨은 목록에 붙일 줄은 DOM 을 만들지 않고 모아 둔다(33차) — 장부 후크(통계·후원 목록·분당 속도·탭 새 메시지 수)는 지금 돌리고,
   * 줄은 목록이 다시 보일 때(ResizeObserver) 한 번에 그린다. 예전엔 아무도 보지 않는 목록에도 메시지마다 줄을 만들고 지웠다 —
   * 멀티채팅 통합 보기는 같은 메시지를 숨은 패널과 통합 목록에 두 번 그렸고, 다른 화면에 가 있어도 채널마다 계속 그렸다.
   * 모아 두는 줄은 화면에 남을 만큼(maxLines)만 — 넘쳐 버린 줄의 '새 메시지' 수는 따로 세어 둔다(그렸다 잘린 것과 같게).
   */
  park(lines, prefs) {
    // [57차] 앱이 낸 안내(system)도 지금 온 글에서 뺀다 — 그려 붙일 때(flushLinesNow live)와 같은 기준. 예전엔 숨은 탭(멀티채팅)의
    //   연결 오류·/help 안내가 탭 '새 메시지' 수·분당 메시지에, 넘쳐 버린 안내가 '새 메시지 N개'에 세어졌다.
    const live = (m) => !RECENT.has(m) && m.kind !== 'system';
    const fresh = lines.every(live) ? lines : lines.filter(live);
    for (const fn of this.appendHooks) {
      try { fn(lines, fresh, 'data'); } catch (e) { console.error(e); }
    }
    let all = (this.parkedLines || []).concat(lines);
    const cut = all.length - this.maxLines;
    if (cut > 0) {
      const dropped = all.slice(0, cut);
      const freshDropped = this.seenLines(dropped.filter(live), prefs);
      this.parkedUnread = (this.parkedUnread || 0) + freshDropped.length;
      this.parkedMentions = (this.parkedMentions || 0) + freshDropped.filter((m) => isMentionLine(m, prefs)).length;
      this.parkedCut = true;
      all = all.slice(cut);
      // 버린 줄은 위에서 잘려 나간 줄과 같다 — 그 멘션은 모음에 남긴다(afterLinesRemoved 의 listSince)
      const top = Number(all[0].timestamp) || 0;
      if (top > (this.listSince || 0)) this.listSince = top;
    }
    this.parkedLines = all;
    this.renderMentionCount();
  },

  /**
   * 그리지 못하고 버린 줄 가운데 지금 거르기(이 사람 글만·검색)에 보였을 줄 — '새 메시지' 수는 그렸다 잘렸을 때(visibleFresh)와 같은
   * 기준으로 센다. 예전엔 버린 줄을 모두 세어, 이 사람 글만 보며 올려 읽던 중 숨은 동안 넘치면 다른 사람 말까지 셌다(PR #209 2차 리뷰).
   */
  seenLines(msgs, prefs) {
    const q = this.list.classList.contains('searching') ? this.searchQuery : '';
    if ((!this.soloUid && !q) || !msgs.length) return msgs;
    // [56차 2058-C05] 버릴 줄의 HTML 을 만들어 템플릿에 넣지 않고 메시지에서 바로 맞춘다(searchQuery 는 소문자)
    const hit = (m) => {
      const p = messageSearchParts(m, prefs);
      if (/\s/.test(q)) return matchesQuery(`${p.nick} ${p.body} ${p.alts.join(' ')}`, q); // 여러 낱말(80차, chat-actions lineMatches 와 같게)
      return p.nick.toLowerCase().includes(q) || p.body.toLowerCase().includes(q) || p.alts.some((a) => a.toLowerCase().includes(q));
    };
    return msgs.filter((m) => (!this.soloUid || m.userId === this.soloUid) && (!q || (m.kind !== 'system' && hit(m))));
  },

  flushLines() {
    const marks = globalThis.__cviewPerf?.marks;
    // 추가 세션은 통합 목록과 같은 주기로 전달해야 하므로 기존의 짧은 묶음 정책을 유지한다.
    // 기본 채팅에서 바닥을 따라가지 않을 때도 사용자의 조작을 우선한다.
    const burst = webkitChat && !this.session && !document.hidden && this.follower.stuck && !this.hoverPause
      && this.pendingLines?.length >= FLUSH_BATCH_LINES;
    if (!burst && this.lastSlowFlush) this.lastSlowFlush = 0;
    if (!marks && !burst) { this.flushLinesNow(); return; }
    const t0 = performance.now();
    // [55차 B] 실제로 그린 줄 수로 적는다 — 예전엔 대기 줄 수라 모아 둔 줄(parkedLines)을 그려도 0 으로 남았다
    this.flushedN = 0;
    try { this.flushLinesNow(); } finally {
      const end = performance.now();
      const cost = end - t0;
      // 한 차례의 앞줄 정리나 GC로 묶음이 계속 커지지 않도록 연속 지연만 감지한다.
      const slow = burst && this.flushedN >= FLUSH_BATCH_LINES && cost >= 16;
      if (slow && this.lastSlowFlush && t0 - this.lastSlowFlush < 300) this.flushRestUntil = end + 140;
      this.lastSlowFlush = slow ? end : 0;
      if (marks) perfMark(`chat-flush:${this.flushedN}`, cost);
    }
  },

  flushLinesNow() {
    flushStarted(this);
    const incoming = this.pendingLines || [];
    this.pendingLines = [];
    const parked = this.parkedLines;
    if (!incoming.length && !parked) return;
    const prefs = chatPrefs();
    // 창 자체가 숨었을 때(트레이·최소화·가려짐 — document.hidden)도 모아 둔다(35차). 예전엔 숨은 창에서도 1초마다 줄을 만들고
    // 상한을 넘은 앞줄을 지웠다(초당 20개 채팅을 1분 숨기면 줄 1,200개 생성). 다시 보이면 visibilitychange 가 한 번에 그린다.
    if (document.hidden || this.listHidden()) {
      if (incoming.length) this.park(incoming, prefs);
      return;
    }
    let shown = incoming;
    let dropOld = false;
    if (parked) {
      // 모아 둔 줄을 그린다 — 숨은 동안 막은 사람·금지어·/mute 는 지금 거른다(보이는 목록에서 걷은 것과 같게).
      this.parkedLines = null;
      const hidden = this.localHidden;
      shown = parked.filter((m) => passesFilters(m, prefs) && !(hidden && hidden(m))).concat(incoming);
      // [42차] 바닥을 따라가는 중이면 끝의 PARKED_DRAW_MAX 줄만 그린다(위 상수 설명). 넘친 줄은 상한에 잘린 줄과 같은 장부를 탄다 —
      // 따라가는 중이라 '새 메시지' 수에는 더해지지 않고(아래 follow 분기), 숨기기 전 줄은 빈틈이 생기지 않게 걷는다(dropOld).
      // [54차 B] 검색·이 사람만 보기 중이면 자르지 않는다 — 끝 60줄에 일치 줄이 없으면 유일한 결과까지 버렸다(멀티채팅 통합과 같은 규칙).
      // [80차] 멀티채팅 탭·그리드 검색(패널 밖 .mc-searching)도 거르는 중이다 — 예전엔 칩이 'N개 일치'라 해 놓고 그 탭을 열면
      //   끝 60줄만 그려 앞의 일치 줄을 버렸다(칩 수도 그만큼 줄었다).
      const filtering = Boolean(this.soloUid) || this.list.classList.contains('searching') || Boolean(this.root.closest('.mc-searching'));
      const cap = prefs.autoScroll && this.follower.stuck && !filtering ? Math.min(this.maxLines, PARKED_DRAW_MAX) : this.maxLines;
      if (shown.length > cap) {
        const over = this.seenLines(shown.slice(0, shown.length - cap).filter((m) => !RECENT.has(m) && m.kind !== 'system'), prefs); // [57차] 안내 제외(park 와 같다)
        this.parkedUnread = (this.parkedUnread || 0) + over.length;
        this.parkedMentions = (this.parkedMentions || 0) + over.filter((m) => isMentionLine(m, prefs)).length;
        shown = shown.slice(-cap);
        this.parkedCut = true;
      }
      // 버린 줄이 있으면 화면에 남을 줄(maxLines)은 모두 새 줄이다 — 숨기기 전 줄은 그렸다면 상한에 잘려 나갔다. 남겨 두면
      // 숨기기 전 줄과 새 줄 사이에 버린 줄만큼 빈틈이 생겼다(35차). 첫 줄은 앞 줄과 이어지지 않는다.
      if (this.parkedCut) { this.parkedCut = false; this.lastGroup = null; dropOld = true; }
      if (!shown.length) {
        // 모아 둔 줄이 모두 걸러져도 넘쳐 버린 줄의 정리는 한다(40차) — 예전엔 여기서 끝나 숨기기 전 줄이 빈틈 너머에 남고,
        // 버린 줄의 '새 메시지'·멘션 수가 다음 묶음까지 남아 한꺼번에 더해졌다.
        if (dropOld) { this.dropAllLines(); this.list.innerHTML = WAIT_HTML; }
        if (this.parkedUnread && !(prefs.autoScroll && this.follower.stuck)) {
          this.unread += this.parkedUnread;
          this.unreadMentions = (this.unreadMentions || 0) + (this.parkedMentions || 0);
          this.renderJump();
        }
        this.parkedUnread = 0;
        this.parkedMentions = 0;
        return;
      }
    }
    if (dropOld) {
      this.dropAllLines();
      const top = Number(shown[0].timestamp) || 0;
      if (top > (this.listSince || 0)) this.listSince = top;
    }
    // 안내(.empty)는 줄이 없을 때의 첫 자식뿐이다 — 붙일 때마다 300줄 목록 전체 자손을 훑지 않는다(41차)
    const placeholder = this.list.firstElementChild;
    if (placeholder && placeholder.classList.contains('empty')) placeholder.remove();
    // 지난 기록(입장 직후 recent)은 읽을 글이 아니다 — 구분선·새 메시지 수·후크(TTS·통계)는 지금 온 줄만 센다.
    // [55차 B] 앱이 낸 안내(/help 등 system)도 읽을 글이 아니다 — 구분선·'새 메시지'·채팅 속도에 세었다
    const live = (m) => !RECENT.has(m) && m.kind !== 'system';
    const fresh = shown.every(live) ? shown : shown.filter(live);
    const freshIn = parked ? (incoming.every(live) ? incoming : incoming.filter(live)) : fresh;
    // 빠른 채팅에서 목록 위로 마우스를 움직이는 중이면 바닥 따라가기를 잠깐 멈춘다(26차). 모아 둔 줄은 흐름에 세지 않는다.
    const now = performance.now();
    this.noteFlow(now, freshIn.length);
    if (!this.hoverPause && this.pointerIn && prefs.autoScroll && this.follower.stuck && !document.hidden
      && now - (this.pointerAt || 0) < HOVER_PAUSE_IDLE_MS && this.flowRate(now) >= FLOOD_LINES_PER_SEC) this.startHoverPause();
    // [54차 B] 멈춤 중에는 따라가지 않는다 — 스크롤바로 바닥에 닿으면 stuck 만 켜져 '멈춤' 표시와 달리 목록이 따라갔다.
    const follow = prefs.autoScroll && this.follower.stuck && !this.hoverPause;
    // 읽지 않은 줄이 이미 있으면(unread) 구분선이 앞줄 지우기로 잘려 나간 것이다 — 새로 붙이면 실제로 읽은 곳이 아닌
    // 목록 끝에 '여기까지 읽음'이 떴다.
    // 다 읽은 뒤(unread 0) 다시 올려 읽는 중이면 앞서 남은 구분선(바닥에 닿고 3초 안에 다시 올린 경우)을 지금 끝으로 옮긴다 —
    // 예전엔 이미 읽고 지나간 옛 자리에 '여기까지 읽음'이 남았다. 마우스 멈춤은 읽던 자리가 아니라 잠깐 세운 것이라 긋지 않는다.
    // [82차] 검색에 가려진 새 줄이 쌓여 있으면(searchUnseen) 구분선을 옮기지 않는다 — 예전엔 가려진 줄만 오는 동안 unread 가 0 이라
    //   묶음마다 구분선을 끝으로 옮겨, 검색을 닫으면 '여기까지 읽음'이 읽지 않은 줄들 아래에 있었다.
    const divide = !follow && !this.hoverPause && fresh.length && !this.unread && !this.searchUnseen?.size;
    if (divide) this.list.querySelector('.read-divider')?.remove();
    if (divide && this.list.children.length) {
      this.list.insertAdjacentHTML('beforeend', '<div class="read-divider"><span>여기까지 읽음</span></div>');
      this.lastGroup = null; // 구분선 너머로는 묶지 않는다
    }
    // 말풍선 묶음 — 앞 묶음이 이번에 이어지면 그 마지막 줄의 시간을 감춘다(has-next).
    const keys = shown.map(groupKey);
    const cont = keys.map((k, i) => Boolean(k) && k === (i ? keys[i - 1] : this.lastGroup));
    if (cont[0]) this.list.lastElementChild?.classList.add('has-next');
    this.lastGroup = keys[keys.length - 1];
    // 창이 숨은 동안 붙이는 줄은 등장 모션 없이(다시 보일 때 쌓인 카드가 한꺼번에 튀어나오지 않게) — 숨은 목록에 모아 둔 줄도 같다.
    const quiet = document.hidden;
    const quietUpTo = parked ? Math.max(0, shown.length - incoming.length) : 0;
    const enter = this.enterMotion(follow, Boolean(parked), shown.length, now);
    // 고액 후원 이펙트를 낼 줄 — 지금 온 줄만(지난 기록·모아 둔 줄 제외), 바닥을 따라가는 중에만. 재생은 줄 상한·바닥 맞추기 뒤에(아래).
    const high = [];
    this.list.insertAdjacentHTML('beforeend', shown.map((m, i) => {
      const still = quiet || i < quietUpTo || RECENT.has(m);
      if (follow && !still && isHighDonation(m)) high.push({ m, back: shown.length - i });
      return lineHtml(m, prefs, { cont: cont[i], next: cont[i + 1], quiet: still, enter: !still && enter === 'all', enterOwn: !still && enter !== '' });
    }).join(''));
    const highLines = high.length ? highDonationLines(this.list, high) : high;
    if (this.soloUid) this.markSolo();
    if (globalThis.__cviewPerf) globalThis.__cviewPerf.chatLines += shown.length;
    this.flushedN = shown.length;
    this.renderMentionCount();
    // 모음을 열어 둔 채 새 멘션이 오면 바로 보탠다 — 예전엔 닫았다 열어야 보였다.
    // 같은 칸에 채팅 통계(/stats, chat-extras.js)가 열려 있으면 덮지 않는다.
    // 상한(200)에 닿으면 길이가 그대로라 마지막 항목으로도 본다(40차, 예전엔 상한에서 새 멘션이 열린 모음에 오지 않았다).
    if (this.mentionTrayShown() && (this.mentions.length !== this.trayCount || this.mentions[this.mentions.length - 1] !== this.trayLast)) this.renderMentionTray();
    // 후크 — 모아 둔 줄이 섞였으면 장부(통계·속도)는 이번에 온 줄만(모아 둘 때 이미 셌다), 줄 표시(검색)는 그린 줄 모두.
    const calls = parked ? [[shown, fresh, 'dom'], ...(incoming.length ? [[incoming, freshIn, 'data']] : [])] : [[shown, fresh]];
    for (const fn of this.appendHooks) {
      for (const args of calls) {
        try { fn(...args); } catch (e) { console.error(e); }
      }
    }
    // 열어 둔 후원 목록의 '채팅에서 보기'는 목록에 있는 줄만 가리킨다 — 모아 둔 줄이 생겼으니 다시 그린다.
    if (parked && this.donations?.isOpen) this.donations.renderOpenList(); // 이번 붙이기(줄 상한 정리 포함)가 끝난 뒤 한 번(40차)
    // [56차 1512-C01] 검색 건수는 줄 상한 정리 뒤 한 번 — 예전엔 검색 후크가 곧 지울 줄까지 센 수를 쓰고, 정리가 다시 세어 같은 aria-live 에 두 번 썼다
    if (!this.trimLines(!follow) && this.searchQuery) this.refreshSearch?.();
    if (follow) {
      this.follower.snap();
      if (highLines.length) playHighDonations(this.list, highLines);
    } else if (fresh.length) {
      // 목록이 넘치지 않아 바닥이 보이면 읽은 것이다 — 예전엔 스크롤 이벤트로만 지워, 검색·'이 사람만 보기'로 줄이 줄어 목록이
      // 화면에 다 들어오면 '새 메시지 N개'가 지워지지 않고 계속 늘었다. 그때는 보이는 줄만 센다(가려진 줄은 빼고).
      const searching = this.list.classList.contains('searching');
      // [79차] 멀티채팅 탭·그리드 검색은 패널 밖(멀티채팅 검색칸)에서 줄에 search-hidden 을 단다 — 예전엔 패널이 이를 몰라
      // 검색에 가려진 줄까지 '새 메시지 N개'로 셌고, 눌러 내려가도 새로 보이는 줄이 없었다. 바닥을 따라가지 않을 때만 본다.
      const outer = !searching && Boolean(this.root.closest('.mc-searching'));
      const filtered = Boolean(this.soloUid) || searching || outer;
      const seen = filtered ? this.visibleFresh(fresh, shown.length, searching) : fresh;
      // [82차] 검색에 가려진 새 줄은 따로 적어 둔다 — 검색을 닫으면 '새 메시지'에 더한다(searchClosed). 예전엔 닫아도 맞는 줄 수만
      //   남아, 아래에 가려졌던 줄 수십 개가 '새 메시지 1개'로 보였다. '이 사람만 보기'에 가려진 줄은 닫아도 가려져 있어 넣지 않는다.
      if ((searching || outer) && seen.length < fresh.length) this.noteSearchUnseen(fresh, seen, prefs);
      if (filtered && this.atBottom) { this.unread = 0; this.unreadMentions = 0; } else {
        // 모아 두다 넘쳐 버린 줄(park)도 센다 — 그렸다 잘렸을 때처럼
        this.unread += seen.length + (this.parkedUnread || 0);
        // 안 읽은 줄 가운데 나를 부른(또는 강조 낱말) 줄 — '새 메시지' 단추에 @ 표로 따로 알린다(25차).
        this.unreadMentions = (this.unreadMentions || 0) + seen.filter((m) => isMentionLine(m, prefs)).length + (this.parkedMentions || 0);
      }
      this.renderJump();
    }
    this.parkedUnread = 0;
    this.parkedMentions = 0;
  },

  /**
   * [채팅 고도화] 이번에 붙일 말풍선 줄의 등장 모션 — 'all'(모든 새 줄), 'own'(내가 보낸 줄만), ''(없음).
   * 한산한 채팅에서만 새 줄이 살짝 떠오른다: 붐빌 때 줄마다 움직이면 읽기 어렵고 프레임도 든다(초당 줄 수·한 번에 붙는 줄 수로 본다).
   * 내 말은 붐벼도 떠올라 보낸 글이 올라온 것을 알린다. 바닥을 따라가지 않거나(올려 읽는 중 — 보이지 않는다), 모아 둔 줄을 한꺼번에
   * 그리거나, 창이 숨었거나, 모션 줄이기면 없다. '풍부'는 조금 더 붐벼도 움직인다.
   */
  enterMotion(follow, parked, count, now) {
    if (!follow || parked || document.hidden || motionReduced()) return '';
    const rich = document.documentElement.dataset.motion === 'rich';
    const calm = count <= (rich ? CALM_BATCH_RICH : CALM_BATCH) && this.flowRate(now) <= (rich ? CALM_RATE_RICH : CALM_RATE);
    return calm ? 'all' : 'own';
  },

  /** [82차] 검색에 가려진 채 붙은 새 줄(id → 나를 부른 줄인가)을 적는다 — 따라가지 않을 때만 불린다(flushLinesNow). */
  noteSearchUnseen(fresh, seen, prefs) {
    const shown = new Set(seen);
    const set = this.searchUnseen || (this.searchUnseen = new Map());
    for (const m of fresh) {
      if (shown.has(m) || !m.id || (this.soloUid && m.userId !== this.soloUid)) continue;
      set.set(String(m.id), isMentionLine(m, prefs));
    }
  },

  /**
   * [82차] 검색을 닫은 뒤(단일 채팅 closeSearch·멀티채팅 검색 지우기) — 검색 중 가려진 채 아래에 붙은 줄을 '새 메시지'에 더한다.
   * 설계: 가려진 줄은 읽지 않은 것으로 본다(검색은 거르기일 뿐 읽은 것이 아니다). 바닥을 따라가거나 바닥이면 더하지 않는다.
   * 줄 상한에 잘려 나간 줄은 세지 않는다. 자리 맞추기(searchAnchor)가 끝난 뒤에 부른다.
   */
  searchClosed() {
    const set = this.searchUnseen;
    this.searchUnseen = null;
    if (!set || !set.size || this.destroyed) return;
    // 숨은 탭(멀티채팅)의 목록은 크기가 0 이라 늘 바닥으로 읽힌다 — 보일 때만 바닥을 본다
    if ((this.follower.stuck && this.follower.enabled()) || (!this.listHidden() && this.atBottom)) return;
    let n = 0;
    let at = 0;
    for (const el of this.list.querySelectorAll(':scope > .chat-line[data-id]')) {
      const mention = set.get(el.dataset.id);
      if (mention === undefined) continue;
      n += 1;
      if (mention) at += 1;
    }
    if (!n) return;
    this.unread += n;
    this.unreadMentions = (this.unreadMentions || 0) + at;
    this.renderJump();
  },

  /**
   * 방금 붙인 줄 가운데 거르기(검색·이 사람만 보기)에 보이는 것 — 예전엔 검색 중에도 걸러져 보이지 않는 줄까지 '새 메시지 N개'에
   * 세어, 단추를 눌러 내려가도 그만큼의 줄이 없었다. 줄 표시(search-match·solo-match)는 후크·markSolo 가 이미 달았다.
   */
  visibleFresh(fresh, added, searching) {
    const byId = new Map(fresh.map((m) => [String(m.id), m]));
    const kids = this.list.children;
    const out = [];
    for (let i = Math.max(0, kids.length - added - 1); i < kids.length; i++) {
      const el = kids[i];
      const m = byId.get(el.dataset.id);
      if (!m) continue;
      if (searching && !el.classList.contains('search-match')) continue;
      if (el.classList.contains('search-hidden')) continue; // 멀티채팅 검색에 가려진 줄(79차)
      if (this.soloUid && !el.classList.contains('solo-match')) continue;
      out.push(m);
    }
    return out;
  },

  /**
   * 줄을 걷은 뒤 뒤처리(27차, 공개) — 차단·금지어·/mute 처럼 목록에서 줄을 지운 쪽이 부른다({ nick } 또는 { uid }: 걷은 사람). 묶음 바로잡기, 검색 'N개',
   * 사라진 고른 줄 풀기, '이 사람만 보기' 수, 멘션 모음·@ 개수에서 지워진 줄 빼기.
   * 멘션은 '목록이 덮는 시간(listSince 뒤)인데 목록·붙이기 대기에 없는' 것만 뺀다 — 줄 상한으로 위에서 잘려 나간 옛 멘션과
   * /clear 로 비우기 전 멘션은 모음에 남긴다(모음은 지나간 멘션을 다시 보려고 있다). listSince 는 자를 때·비울 때 옮긴다.
   */
  afterLinesRemoved({ nick = '', uid = '' } = {}) {
    if (this.destroyed) return;
    // [58차] /mute 한 사람의 받아 두고 아직 붙이지 않은 줄도 뺀다 — 거르기는 받을 때(append)만이라, 지난 기록을 미루는 동안(최대 600ms)
    //   이나 다음 프레임을 기다리던 그 사람 줄이 숨긴 직후 목록에 붙고 후원 목록·통계 후크에도 들어갔다(차단·금지어는 onChatPrefs 가 거른다).
    if (nick && this.pendingLines?.length) this.pendingLines = this.pendingLines.filter((m) => m.nickname !== nick);
    regroupLines(this);
    if (!this.mentions.length) return;
    const since = this.listSince || 0;
    const present = new Set([...(this.pendingLines || []), ...(this.parkedLines || [])].map((m) => String(m.id)));
    for (const el of this.list.querySelectorAll(':scope > .chat-line[data-id]')) present.add(el.dataset.id);
    // 걷은 사람(/mute 닉네임·차단 ID)을 알려 주면 그 사람 멘션은 시각과 관계없이 뺀다 — 목록 맨 앞 줄을 지우면 시각만으로는
    // 잘려 나간 옛 멘션과 가릴 수 없다.
    const whose = (m) => (nick && m.nickname === nick) || (uid && m.userId === uid);
    const before = this.mentions.length;
    this.mentions = this.mentions.filter((m) => !whose(m) && (!m.id || present.has(String(m.id)) || !((Number(m.timestamp) || 0) >= since)));
    if (this.mentions.length === before) return;
    this.renderMentionCount();
    if (this.mentionTrayShown()) this.renderMentionTray();
  },

  /** 목록의 줄을 모두 걷는다 — 그렸다면 상한에 잘려 나갔을 줄(flushLines). 아바타 그림 메모리도 놓는다(trimFront 와 같다). */
  dropAllLines() {
    const photos = [...this.list.querySelectorAll('img.av-photo')];
    this.list.textContent = '';
    for (const img of photos) img.removeAttribute('src');
    const cur = this.list.getAttribute('aria-activedescendant');
    if (cur && !document.getElementById(cur)) this.clearLineSelection?.();
  },

  /** 줄 상한(trimFront — 넘친 줄을 모았다가 한 번에 지운다). */
  trimLines(keepView = false) {
    // [56차 1850-C02] 후원 목록이 열려 있으면 잘려 나가는 후원 줄 ID 를 모아 그 행만 '지나감'으로
    const gone = this.donations?.isOpen ? [] : null;
    if (!trimFront(this.list, this.maxLines, { keepView, gone })) return false;
    if (gone && gone.length) this.donations.markGone?.(gone);
    // 남은 맨 위 줄의 시각 — 이보다 이른 멘션은 잘려 나간 것이다(afterLinesRemoved 가 모음에 남긴다)
    const top = Number(this.list.querySelector(':scope > .chat-line .chat-time[data-ts]')?.dataset.ts) || 0;
    if (top > (this.listSince || 0)) this.listSince = top;
    // 맨 위에 남은 줄이 묶음 중간이면 아바타·이름을 다시 보인다
    this.list.firstElementChild?.classList.remove('cont');
    if (this.soloUid) renderSoloCount(this.soloBar, this.list);
    // 검색 중이면 잘려 나간 줄을 빼고 다시 센다(40차) — 검색 후크는 자르기 전에 돌아, 건수·'맞는 채팅 없음' 안내가 옛 값에 머물렀다.
    if (this.searchQuery) this.refreshSearch?.();
    // 키보드로 고른 줄이 잘려 나갔으면 — 예전엔 다음 붙이기까지(채팅이 멈추면 계속) aria-activedescendant 가 사라진 줄을 가리켜
    // 화면 읽기가 고른 줄을 잃고, ↑ 를 누르면 맨 아래(가장 최근) 줄로 튀었다. 올려 읽는 중이면 남은 맨 위 줄로 옮기고,
    // 바닥을 따라가는 중이면(고른 줄이 위로 밀려 나간 것) 고르기를 푼다 — 맨 위 줄을 고르면 그리로 스크롤돼 따라가기가 끊긴다.
    const cur = this.list.getAttribute('aria-activedescendant');
    if (cur && !document.getElementById(cur)) {
      const top = keepView && !this.hoverPause ? [...this.list.querySelectorAll('.chat-line[data-uid]:not([data-uid=""])')].find((l) => l.offsetParent !== null) : null;
      if (top && this.selectLine) this.selectLine(top); else this.clearLineSelection?.();
    }
    return true;
  },

  system(text, { relay = true } = {}) {
    // 번호를 붙인다 — 같은 ms 에 둘이 오면(연결 오류 + 퇴장 안내) data-id 가 겹쳤다.
    this.append([{ id: `sys-${Date.now()}-${++systemSeq}`, kind: 'system', content: text }]);
    // 이 패널 목록이 숨은 보기(멀티채팅 통합·멀티라이브 멀티채팅)는 보이는 목록에도 띄운다(/help·연결 오류·퇴장 안내).
    if (relay && this.onSystem) { try { this.onSystem(text); } catch (e) { console.error(e); } }
  },

  /** 관리자 삭제(블라인드) — 이미 붙은 줄은 글을 바꾸고, 아직 붙기 전(다음 프레임·가려진 창의 1초 묶음)이면
   *  붙일 글을 바꿔 둔다. 예전엔 붙기 전에 온 삭제를 놓쳐 지워진 메시지가 그대로 보였다. */
  blind(messageId, blindText) {
    if (!messageId) return;
    const text = blindText || BLIND_TEXT;
    const blind = (m) => {
      if (m.id !== messageId) return m;
      const updated = { ...m, isBlinded: true, content: text, emojis: {} };
      if (RECENT.has(m)) RECENT.add(updated);
      return updated;
    };
    this.pendingLines = (this.pendingLines || []).map(blind);
    if (this.parkedLines) this.parkedLines = this.parkedLines.map(blind);
    this.mentions = this.mentions.map(blind);
    this.donations?.blind(messageId, text); // 후원 목록에 남은 원문도
    this.onBlind?.(messageId, text); // 영상 위 알림에 남은 원문도(감사 0725-C01)
    // 멘션 모음은 그 메시지가 들어 있을 때만 다시 그린다 — 무관한 삭제에도 50줄을 통째로 바꿔 초점이 끊겼다(감사 0239-C03)
    if (this.mentionTrayShown() && this.mentions.some((x) => x.id === messageId)) this.renderMentionTray();
    const lines = [...this.list.querySelectorAll(`.chat-line[data-id="${CSS.escape(messageId)}"]`)];
    if (this.pinBar.dataset.messageId === messageId) lines.push(...this.pinBar.querySelectorAll('.chat-line'));
    for (const line of lines) {
      line.classList.add('blinded');
      line.classList.remove('emote-only');
      const el = line.querySelector('.text, .ev-body');
      if (el) el.textContent = text;
    }
    // 바뀐 본문으로 검색 표시·건수를 다시 맞춘다(40차, 예전엔 지운 글이 검색에 맞는 줄로 남았다).
    if (this.searchQuery && lines.length) this.remarkSearch?.(lines);
    // [80차] 아직 읽지 않은(화면 아래) 나를 부른 말이 지워졌으면 '새 메시지' 단추의 @ 수에서 뺀다 — 예전엔 지워진 말인데도
    //   '나를 부른 메시지 1개'로 남았다. 줄 수(unread)는 그대로 — 가린 줄도 목록에 남는다.
    const own = lines.find((l) => l.parentNode === this.list);
    if (own && this.unreadMentions > 0 && this.mentions.some((x) => x.id === messageId)) {
      if (own.getBoundingClientRect().top >= this.list.getBoundingClientRect().bottom - 4) {
        this.unreadMentions -= 1;
        this.renderJump?.();
      }
    }
  },
};
