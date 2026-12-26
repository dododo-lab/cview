// 채팅 패널 — 머리줄 부속: 공지 펼치기, 도구 서랍, 멘션 개수·모음(CHT-08)과 그 줄로 가기, 고정 풀기.
// 예전엔 ChatPanel(chat.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 ChatPanel 이다 — chat.js 가 `mixMethods(ChatPanel, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { esc, toast, renderContent, hideWithExit } from './dom.js';
import { motionReduced } from './motion.js';
import { chatPrefs, getMyNickname } from './chat-prefs.js';
import { timeText } from './chat-line-html.js';
import { setHidden } from './chat-shared.js';

export const trayMethods = {
  /** 공지 펼침·접힘 — 같은 공지는 펼친 상태를 기억한다(다시 받아도 그대로). */
  setNoticeOpen(open) {
    this.notice.classList.toggle('collapsed', !open);
    this.noticeOpenKey = open ? this.noticeKey : null;
    const more = this.notice.querySelector('.notice-more');
    if (more) {
      const label = open ? '공지 접기' : '공지 펼치기';
      more.setAttribute('aria-expanded', String(open));
      more.title = label;
      more.setAttribute('aria-label', label);
    }
  },

  /** 펼침 단추는 공지가 한 줄을 넘을 때만 — 새 공지가 그려진 다음 프레임에 한 번 잰다(공지는 드물게 온다). */
  syncNoticeToggle() {
    cancelAnimationFrame(this.noticeRaf || 0);
    this.noticeRaf = requestAnimationFrame(() => {
      const body = this.notice.querySelector('.notice-body');
      const more = this.notice.querySelector('.notice-more');
      if (!body || !more || this.notice.hidden) return;
      const wasOpen = !this.notice.classList.contains('collapsed');
      if (wasOpen) this.notice.classList.add('collapsed');
      const long = body.scrollWidth > body.clientWidth + 1;
      if (wasOpen) this.notice.classList.remove('collapsed');
      more.hidden = !long;
      this.notice.classList.toggle('expandable', long);
    });
  },

  // ── 멘션 트레이 (CHT-08) ───────────────────

  renderMentionCount() {
    const n = this.mentions.length;
    // 바뀔 때만 쓴다(33차) — 줄을 붙일 때마다 부르는데, 같은 값이라도 hidden 을 다시 쓰면 속성 변경으로 스타일 무효화가,
    // textContent 를 다시 쓰면 글 노드가 바뀌어 다음 바닥 맞추기(snap)에 스타일 다시 계산이 한 번 더 끼었다.
    setHidden(this.mentionCount, n === 0);
    const text = n > 99 ? '99+' : String(n);
    if (this.mentionCount.textContent !== text) this.mentionCount.textContent = text;
    // [69차] 개수를 낭독 이름에도 — 단추 이름이 '멘션'으로 고정이라 숫자가 읽히지 않았다
    const b = this.mentionCount.closest('button');
    const label = n ? `멘션 ${text}개` : '멘션';
    if (b && b.getAttribute('aria-label') !== label) b.setAttribute('aria-label', label);
    // 도구를 접어 두었을 때도 새 멘션은 '⋯' 위 점으로 알린다.
    setHidden(this.toolsDot, n === 0 || this.tools.classList.contains('open'));
  },

  /** 머리줄 도구 서랍 — 펼치면 아이콘이 '⋯' 왼쪽으로 미끄러져 나오고, 접으면 다시 숨는다. */
  setToolsOpen(open, { instant = false } = {}) {
    // [56차 1418-CSS05] 키보드로 열면 폭·도구를 전환 없이 바로 펼친다 — 예전엔 inert 를 바로 풀어 Tab 이 아직 투명(20~120ms)하거나
    //   펼치는 중(280ms) 서랍에 잘린 도구에 먼저 닿았다. 포인터로 열 때는 예전처럼 미끄러져 나온다. 닫을 때는 전환을 되살린다.
    this.tools.classList.toggle('instant', Boolean(open && instant));
    this.tools.classList.toggle('open', open);
    this.header.classList.toggle('tools-open', open);
    clearTimeout(this.toolsSettle);
    if (!open) this.tools.classList.remove('settled');
    // 모션 줄이기 등으로 transitionend 가 오지 않아도 펼친 뒤에는 넘침을 푼다.
    // 모션 줄이기면 전환이 없으니 바로 푼다(40차, 예전엔 360ms 동안 넘침이 잘려 있었다).
    else if (instant || motionReduced()) this.tools.classList.add('settled');
    else this.toolsSettle = setTimeout(() => { if (this.tools.classList.contains('open')) this.tools.classList.add('settled'); }, 360);
    // 접힌 동안에는 탭 이동·스크린리더에서 빠진다.
    this.tools.inert = !open;
    // 펼친 동안 연결 상태는 폭 0·투명으로 비켜 있다 — 알림 자리(role=status)로는 남기되 Tab 은 멈추지 않게(40차). 예전엔
    // 보이지 않는 상태 글자에 초점이 갔다.
    this.state.tabIndex = open ? -1 : 0;
    this.toolsToggle.setAttribute('aria-expanded', String(open));
    this.toolsToggle.setAttribute('aria-label', open ? '채팅 도구 접기' : '채팅 도구 펼치기');
    this.renderMentionCount();
  },

  /** 모음 칸(.chat-tray)이 지금 멘션 모음을 보이는가 — 같은 칸에 채팅 통계(/stats)도 그린다. */
  mentionTrayShown() {
    return !this.tray.hidden && Boolean(this.tray.querySelector(':scope > [data-tray-kind="mentions"]'));
  },

  /** 모음 칸 닫기 — 다른 떠 있는 패널처럼 잠깐 사라지는 움직임으로(모션 줄이기면 바로). */
  closeTray() {
    hideWithExit(this.tray);
  },

  toggleMentionTray() {
    // 멘션 모음이 열려 있으면 닫고, 통계가 열려 있으면 멘션 모음으로 바꾼다(예전엔 @ 를 눌러도 통계가 닫히기만 했다).
    if (this.mentionTrayShown()) {
      const inside = this.tray.contains(document.activeElement);
      this.closeTray();
      if (inside) this.trayButton()?.focus({ preventScroll: true });
      return;
    }
    this.trayOpener = this.trayButton();
    this.renderMentionTray();
    this.tray.hidden = false;
    // 머리 바로 아래에 연다 — 좁은 패널에서 도구가 둘째 줄로 내려가면 고정 자리(52px)의 모음이 그 줄(이 @ 단추까지)을 덮었다.
    // 후원 목록(donation-list.js position)과 같은 규칙. 열 때 한 번만 잰다.
    const top = Math.round(this.header.getBoundingClientRect().bottom - this.root.getBoundingClientRect().top) + 6;
    this.tray.style.top = `${top}px`;
    this.tray.style.maxHeight = `${Math.max(120, Math.min(360, this.root.clientHeight - top - 8))}px`;
  },

  renderMentionTray() {
    const items = this.mentions.slice(-50).reverse();
    this.trayCount = this.mentions.length;
    this.trayLast = this.mentions[this.mentions.length - 1];
    // 항목을 누르면(Enter) 채팅의 그 줄로 가 잠깐 비춘다(25차) — 목록에서 이미 지나간 줄이면 알린다.
    const back = this.tray.contains(document.activeElement) ? document.activeElement.dataset?.mid : null;
    const backClear = this.tray.contains(document.activeElement) && document.activeElement.matches('[data-tray-clear]'); // [55차 B]
    const emo = chatPrefs().emoticonEnabled !== false; // [55차 B] 이모티콘을 끄면 모음도 :이름: 으로(설정 안내와 같게)
    this.tray.innerHTML = `
      <div class="tray-head" data-tray-kind="mentions"><strong>${(chatPrefs().highlightWords || []).length ? '나를 부른 메시지 · 키워드' : '나를 부른 메시지'}</strong><div class="grow"></div>${items.length ? '<button class="link-btn" data-tray-clear>모두 지우기</button>' : ''}</div>
      ${items.length ? items.map((m) => `<div class="tray-item" role="button" tabindex="0" data-mid="${esc(m.id || '')}" title="채팅에서 이 메시지로 이동"><time>${esc(timeText(m.timestamp))}</time><b>${esc(m.nickname)}</b> ${renderContent(m.content, m.emojis, emo)}</div>`).join('') : `<div class="tray-empty">${getMyNickname() ? `@${esc(getMyNickname())} 로 부른 메시지가 없습니다` : '로그인하면 나를 부른 메시지를 모아 줍니다'}</div>`}`;
    if (back) [...this.tray.querySelectorAll('.tray-item[data-mid]')].find((el) => el.dataset.mid === back)?.focus({ preventScroll: true });
    // [55차 B] '모두 지우기'에 있던 초점도 돌려준다 — 새 멘션이 오면 머리째 다시 그려 초점이 사라졌다
    else if (backClear) this.tray.querySelector('[data-tray-clear]')?.focus({ preventScroll: true });
  },

  trayButton() {
    return this.header.querySelector('.mention-btn');
  },

  /** 멘션 모음 항목 → 채팅의 그 줄. 목록 가운데로 옮기고 잠깐 비춘다. 따라가기는 끈다('새 메시지' 단추로 돌아온다). */
  jumpToMention(id, { keyboard = false, back = null } = {}) {
    if (!id) return;
    const find = () => [...this.list.querySelectorAll(`.chat-line[data-id="${CSS.escape(id)}"]`)].pop() || null;
    let line = find();
    // 검색·이 사람만 보기로 숨은 줄이면 거르기를 푼다(후원 목록의 이동과 같은 규칙).
    if (line && line.offsetParent === null) {
      // [56차 1811-C03] 거르기를 푸는 동안은 따라가기를 잠깐 꺼 둔다 — 두 해제가 저마다 바닥으로 맞춘 뒤 대상 줄로 옮겨 scrollTop 을 세 번 썼다
      const was = this.follower.stuck;
      this.follower.stuck = false;
      if (this.searchQuery) this.closeSearch?.();
      if (this.soloUid) this.setSolo(null);
      line = find();
      if (!line || line.offsetParent === null) { this.follower.stuck = was; if (was && this.follower.enabled()) this.follower.snap(); }
    }
    if (!line || line.offsetParent === null) { toast('채팅 목록에서 이미 지나간 메시지입니다', 1800); return; }
    // 빠른 채팅 마우스 멈춤 중이면 올려 읽기로 넘긴다(27차) — 멈춤이 남아 있으면 2.5초 뒤 바닥으로 되돌아가 옮겨 간 줄을 놓쳤다.
    // [55차 B] 옮길 줄이 있을 때만 — 지나간 멘션을 골라 옮기지 못해도 멈춤의 자동 재개가 꺼졌다
    this.endHoverPause(false);
    this.closeTray();
    this.follower.stuck = false;
    this.follower.touchedAt = performance.now();
    const lr = this.list.getBoundingClientRect();
    const r = line.getBoundingClientRect();
    this.list.scrollTop += (r.top - lr.top) - Math.max(0, (this.list.clientHeight - r.height) / 2);
    this.follower.hold(); // [54차 B] 옮긴 자리의 스크롤 이벤트가 바닥 근처라며 따라가기를 다시 켜지 않게
    // [55차 B] 후원 목록의 강조가 남아 있으면 걷는다 — 두 강조가 겹치면 뒤에 고른 효과가 앞 효과가 끝난 뒤에야 보였다
    if (line.classList.contains('dp-flash')) { clearTimeout(line.dpFlashTimer); line.classList.remove('dp-flash'); }
    if (line.classList.contains('tray-flash')) { line.classList.remove('tray-flash'); void line.offsetWidth; }
    line.classList.add('tray-flash');
    clearTimeout(line.trayFlashTimer);
    line.trayFlashTimer = setTimeout(() => line.classList.remove('tray-flash'), 2200);
    // 키보드로 골랐으면 그 줄에서 이어 간다(chat-actions 줄 고르기). 아니면 @ 단추로 초점을 돌린다(숨은 모음에 초점이 남지 않게).
    if (keyboard && this.list.tabIndex >= 0 && line.dataset.uid && this.selectLine) { this.list.focus({ preventScroll: true }); this.selectLine(line); }
    else (back && back.isConnected ? back : this.trayButton())?.focus({ preventScroll: true });
  },

  /** 고정 풀기 — 다시 고정하기 전까지 가리키던 메시지를 잊는다(관리자 가리기·이동이 숨은 고정 줄을 찾지 않게). */
  unpin() {
    if (!this.pinBar) return;
    this.pinBar.hidden = true;
    this.pinBar.replaceChildren();
    delete this.pinBar.dataset.messageId;
    delete this.pinBar.dataset.uid;
  },
};
