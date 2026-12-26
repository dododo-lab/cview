// 채팅 패널 — 스크롤·읽기: 빠른 채팅 마우스 멈춤, '새 메시지' 단추, 바닥으로 가기, '여기까지 읽음' 구분선 걷기.
// 예전엔 ChatPanel(chat.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 ChatPanel 이다 — chat.js 가 `mixMethods(ChatPanel, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { chatPrefs } from './chat-prefs.js';
import { motionReduced } from './motion.js';
import { ICON, HOVER_PAUSE_IDLE_MS, setHidden, lineMenuOpen } from './chat-shared.js';

/** [채팅 고도화] '새 메시지' 수가 늘 때 글자 튀기 사이 최소 간격. */
const BUMP_GAP_MS = 600;

export const scrollMethods = {
  // ── 빠른 채팅 마우스 멈춤(26차) ────────────────

  /** 최근 1초 동안 붙인 줄 수를 잰다(붙이기 묶음은 많아야 초당 10번이라 배열이 작다). */
  noteFlow(now, n) {
    const flow = this.flow || (this.flow = []);
    if (n) flow.push([now, n]);
    while (flow.length && now - flow[0][0] > 1000) flow.shift();
  },

  flowRate(now = performance.now()) {
    let n = 0;
    for (const [t, c] of this.flow || []) if (now - t <= 1000) n += c;
    return n;
  },

  /** 멈춤 — 따라가기를 끄고(새 줄은 아래에 쌓여 '새 메시지 N개'로 센다), 마우스가 가만히 있으면 이어 간다. */
  startHoverPause() {
    this.hoverPause = true;
    this.follower.stuck = false;
    this.armHoverIdle();
    this.renderJump();
  },

  armHoverIdle() {
    clearTimeout(this.hoverTimer);
    const idle = performance.now() - (this.pointerAt || 0);
    this.hoverTimer = setTimeout(() => {
      if (!this.hoverPause || this.destroyed) return;
      // 줄 메뉴·닉네임 말풍선을 연 채면 기다린다 — 고르는 중에 목록이 내려가면 메뉴가 가리키던 줄이 사라졌다
      if (lineMenuOpen() || performance.now() - (this.pointerAt || 0) < HOVER_PAUSE_IDLE_MS) { this.armHoverIdle(); return; }
      this.endHoverPause(true);
    // 줄 메뉴를 연 채면 다음 확인을 멈춤 시간만큼 뒤로(40차) — 예전엔 메뉴가 열린 동안 50ms마다 다시 걸었다.
    }, lineMenuOpen() ? HOVER_PAUSE_IDLE_MS : Math.max(50, HOVER_PAUSE_IDLE_MS - idle));
  },

  /** 멈춤 풀기 — resume 이면 바닥으로 돌아가 다시 따라간다, 아니면(손으로 스크롤) 올려 읽기로 넘긴다. */
  endHoverPause(resume = true) {
    clearTimeout(this.hoverTimer);
    this.hoverTimer = 0;
    if (!this.hoverPause) return;
    this.hoverPause = false;
    if (this.destroyed) return;
    if (resume && chatPrefs().autoScroll) this.scrollToBottom({ glide: true });
    else this.renderJump();
  },

  onScroll() {
    // 버린 패널 — 목록을 떼어 낼 때 오는 마지막 scroll 이 '여기까지 읽음' 타이머(3초)를 다시 걸어 패널을 붙들었다.
    if (this.destroyed) return;
    this.readback?.note();
    if (this.atBottom) {
      this.unread = 0;
      this.unreadMentions = 0;
      this.renderJump();
      // 구분선이 없으면 타이머를 다시 걸지 않는다(40차) — 바닥을 따라가는 동안 스크롤 이벤트마다 3초 타이머를 지우고 걸었다.
      if (!this.list.querySelector(':scope > .read-divider')) return;
      clearTimeout(this.dividerTimer);
      this.dividerTimer = setTimeout(() => {
        if (this.atBottom) this.list.querySelector('.read-divider')?.remove();
      }, 3000);
    }
  },

  renderJump() {
    // 마우스 멈춤 중이면 새 줄이 아직 없어도 알약을 띄워 왜 멈췄는지 알린다(누르면 바로 이어 간다).
    const paused = Boolean(this.hoverPause);
    // 바닥을 따라가는 동안 스크롤 이벤트마다 부른다 — 같은 값이면 쓰지 않는다(renderMentionCount 와 같은 까닭)
    if (this.unread === 0 && !paused) {
      // [87차] 사라지는 동안(app-live-chat.css) 글이 '새 메시지'로 줄어들지 않게 — 감출 때는 낭독 이름만 걷고 모습은 그대로 둔다.
      if (this.jump.hidden) return;
      this.jump.hidden = true;
      this.jump.removeAttribute('aria-label');
      this.jump.title = '';
      this.jumpShownUnread = 0;
      return;
    }
    setHidden(this.jump, false);
    this.jump.classList.toggle('paused', paused);
    // 아이콘은 멈춤 상태가 바뀔 때만 바꾼다(줄이 붙을 때마다 다시 그리지 않게)
    if (this.jumpIconPaused !== paused) {
      this.jumpIconPaused = paused;
      this.jump.querySelector('svg')?.replaceWith(document.createRange().createContextualFragment(paused ? ICON.pause : ICON.down));
    }
    const count = this.unread > 0 ? `새 메시지 ${this.unread > 99 ? '99+' : this.unread}개` : '새 메시지';
    const label = paused ? (this.unread > 0 ? `멈춤 · ${count}` : '채팅 멈춤') : count;
    const span = this.jump.querySelector('span');
    if (span.textContent !== label) span.textContent = label;
    // [채팅 고도화] 올려 읽는 동안 수가 늘면 글자가 살짝 튄다 — 새 줄이 왔음을 눈으로도. 단추를 다시 띄울 때(등장 모션)·멈춤·모션 줄이기는 빼고,
    //   붐빌 때 계속 튀지 않게 BUMP_GAP_MS 에 한 번. WAAPI 라 class 를 다시 걸며 레이아웃을 강제하지 않는다.
    const was = this.jumpShownUnread || 0;
    this.jumpShownUnread = this.jump.hidden ? 0 : this.unread;
    if (!paused && was > 0 && this.unread > was && typeof span.animate === 'function') {
      const now = performance.now();
      if (now - (this.jumpBumpAt || 0) >= BUMP_GAP_MS && !motionReduced()) {
        this.jumpBumpAt = now;
        span.animate([{ scale: 1 }, { scale: 1.14 }, { scale: 1 }], { duration: 260, easing: 'cubic-bezier(.34, 1.4, .64, 1)' });
      }
    }
    const tip = paused ? '마우스를 움직이는 동안 채팅을 멈췄습니다 — 치우거나 누르면 이어 갑니다' : '';
    if (this.jump.title !== tip) this.jump.title = tip;
    const at = this.jump.querySelector('.chat-jump-at');
    const n = this.unread > 0 ? (this.unreadMentions || 0) : 0;
    setHidden(at, n === 0);
    const atText = n ? `@${n > 9 ? '9+' : n}` : '';
    if (at.textContent !== atText) at.textContent = atText;
    // 화면 읽기에는 숫자만으로 뜻이 없으니 단추 이름에 풀어 쓴다
    if (n) this.jump.setAttribute('aria-label', `${label}, 나를 부른 메시지 ${n}개 — 맨 아래로`);
    else if (paused) this.jump.setAttribute('aria-label', `${label} — 눌러서 이어 보기`);
    else this.jump.removeAttribute('aria-label');
  },

  /** 바닥으로 가서 다시 따라간다. glide — 사용자가 한 일('새 메시지' 단추·멈춤 풀기)이면 가까울 때 미끄러져 내려간다(chat-follow.js glide). */
  scrollToBottom({ glide = false } = {}) {
    // 멈춤 알약을 눌렀거나 멈춤이 풀렸다 — 다시 따라간다
    this.hoverPause = false;
    clearTimeout(this.hoverTimer);
    // [79차] 마지막 마우스 움직임을 잊는다 — 알약은 목록 밖 형제라 그 위의 움직임이 pointerAt 을 새로 쓰지 않는다. 예전엔 멈춤 알약을
    // 눌러도 다음 붙이기(100ms 안)에서 '2.5초 안에 움직였다'가 참으로 남아 곧바로 다시 멈췄다. 목록 위에서 다시 움직여야 멈춘다.
    this.pointerAt = -Infinity; // 0 이면 막 연 창(performance.now() < 2.5초)에서 '방금 움직임'으로 읽힌다
    this.follower.stuck = true;
    // [채팅 고도화] 가까우면 미끄러져 내려간다(chat-follow.js glide) — 모션 줄이기면 예전처럼 바로.
    if (!glide || motionReduced() || !this.follower.glide()) this.list.scrollTop = this.list.scrollHeight;
    this.unread = 0;
    this.unreadMentions = 0;
    this.searchUnseen = null; // [82차] 바닥으로 내려갔다 — 검색에 가려졌던 줄도 지나간 것으로
    // '새 메시지' 단추는 눌리면 숨는다 — 그 단추에 초점이 있었으면 목록으로 옮긴다(40차, 예전엔 문서 처음으로 떨어졌다)
    const jumpFocused = this.jump && this.jump.contains(document.activeElement);
    this.renderJump();
    if (jumpFocused && this.jump.hidden) this.list.focus({ preventScroll: true });
  },
};
