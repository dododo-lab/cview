// 통합 채팅 목록의 줄 동작 — 멀티채팅 통합(multichat.js)과 멀티라이브 멀티채팅(ml-multichat.js)이 함께 쓴다.
// - 닉네임·아바타를 누르면 닉네임 말풍선(chat-user-pop.js — 팔로우·채널 보기·이 사람만 보기·멘션·하이라이트·차단)
// - 우클릭이면 줄 메뉴(복사·멘션·프로필·하이라이트·차단), 줄을 두 번 누르면 그 사람의 최근 메시지
// 단일 채팅(ChatPanel)과 같은 구현을 쓴다 — 프로필·하이라이트·차단·줄 메뉴는 ChatPanel 의 메서드를 이 목록에 건다.
// 줄마다 출처(data-src)가 달라서 말풍선이 볼 채널(팔로우·채널 정보)과 멘션을 보낼 채널은 줄의 출처로 정한다.
// 예전 통합 줄은 태그·닉네임·글뿐이라 이것들이 하나도 되지 않았다.
import { ChatPanel, soloBarHtml, renderSoloCount, installTimeTips } from './chat.js';
import { openUserPop, closeUserPop } from './chat-user-pop.js';
import { chatFollower } from './chat-follow.js';
import { motionReduced } from './motion.js';

const P = ChatPanel.prototype;
const NO_INPUT = { disabled: true };
const DOWN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
/** 출처별 패널 모양을 들고 있을 최대 수 — 멀티채팅 8채널·멀티라이브 패인보다 넉넉히. */
const VIEWS_MAX = 24;
let keyHosts = 0; // [63차] 키보드로 고른 줄의 id 를 목록마다 다르게
const atBottom = (l) => l.scrollHeight - l.scrollTop - l.clientHeight < 40;

export class MergedLineHost {
  /**
   * @param {HTMLElement} list 통합 목록(.chat-list)
   * @param {{ resolve: (src: string) => ({ channelId?: string, chatChannelId?: string }|null),
   *           input: () => (HTMLInputElement|null), mention: (nick: string, src: string) => void, isLoggedIn: () => boolean }} opts
   *   resolve — 출처 키 → 그 채널, input — 멘션이 들어갈 입력창(보낼 수 있는지 말풍선이 본다), mention — 그 채널로 멘션 넣기,
   *   isLoggedIn — 말풍선의 팔로우 단추, autoScroll — 바닥 따라가기 켬 여부(목록 주인이 chatFollower 에 주는 것과 같은 함수), jump — 위로 올려 읽는 동안 '새 메시지 N개' 단추를 띄운다(스크롤되는 한 목록일 때만)
   */
  constructor(list, { resolve, input, mention, isLoggedIn, jump = false, autoScroll = undefined }) {
    this.isLoggedIn = isLoggedIn;
    this.list = list;
    this.resolve = resolve;
    this.getInput = input;
    this.mentionTo = mention;
    this.views = new Map();
    this.soloUid = null;
    // 이 사람 채팅만 보기(CHT-25) — 단일 채팅과 같은 띠(.chat-solo)를 목록 위에 둔다.
    this.soloBar = document.createElement('div');
    this.soloBar.className = 'chat-solo';
    this.soloBar.hidden = true;
    list.before(this.soloBar);
    this.soloBar.addEventListener('click', (e) => {
      if (!e.target.closest('[data-solo-off]')) return;
      const had = this.soloBar.contains(document.activeElement);
      this.setSolo(null);
      if (had && this.list.tabIndex >= 0) this.list.focus({ preventScroll: true });
    });

    list.addEventListener('click', (e) => {
      const anchor = e.target.closest('.nick, .chat-avatar');
      const line = anchor && anchor.closest('.chat-line[data-uid]');
      if (!line || !line.dataset.uid || !list.contains(line)) return;
      // [63차] 두 번 누르기의 둘째 클릭은 넘긴다 — 줄 더블클릭(프로필)처럼 닉네임을 더블클릭하면 첫 클릭이 연 말풍선을 둘째 클릭이
      //   토글로 곧바로 닫아 깜박이고 사라졌다(닉네임 더블클릭은 dblclick 이 일부러 넘긴다).
      if (e.detail > 1) return;
      openUserPop(this.view(line.dataset.src || ''), anchor, line);
    });
    list.addEventListener('contextmenu', (e) => {
      const line = e.target.closest('.chat-line[data-uid]');
      if (!line || !line.dataset.uid) return;
      e.preventDefault();
      this.view(line.dataset.src || '').openLineMenu(line, e.clientX, e.clientY);
    });
    list.addEventListener('dblclick', (e) => {
      if (e.target.closest('.nick, .chat-avatar')) return; // 닉네임은 말풍선이 맡는다
      const line = e.target.closest('.chat-line[data-uid]');
      if (line && line.dataset.uid) this.view(line.dataset.src || '').showProfile(line.dataset.uid, line.dataset.nick);
    });
    // [63차] 키보드 — 통합 목록(칸 묶음이 아닌 한 목록)만. 단일 채팅(chat-actions.js)과 같다.
    if (list.classList.contains('chat-list')) this.installKeys();
    // 시각에 올리면 날짜·'N분 전'(26차, 단일 채팅과 같은 풍선 도움말)
    installTimeTips(list);
    // 따라가기 상태는 목록마다 하나(처음 부른 쪽의 설정을 쓴다) — 주인과 같은 기준으로 먼저 만들어 둔다.
    this.follower = jump ? chatFollower(list, autoScroll) : null;
    if (jump) this.installJump();
  }

  /**
   * [63차] 통합 목록 키보드 — 예전엔 목록이 초점을 받지 않아 키보드로는 지난 줄로 올라갈 수도, 닉네임 말풍선·줄 메뉴(복사·멘션·
   * 차단)를 열 수도 없었다(마우스 클릭·우클릭만). 단일 채팅처럼 목록에 초점을 두고 ↑/↓·Home/End 로 줄을 고르고, Enter 면 그 사람
   * 말풍선, Shift+F10·메뉴 키면 줄 메뉴, Esc 면 고르기를 푼다. 자동 낭독은 끄고 고른 줄만 읽힌다.
   * [64차] list·label — 칸 묶음(.ml-mc-grid)에 건 호스트는 칸마다 목록(.ml-mc-cell .chat-list)에 같은 동작을 건다(ml-multichat.js).
   *   예전엔 칸 목록이 초점을 받지 않아 칸 보기에서는 키보드로 줄을 고를 수 없었다. 말풍선·줄 메뉴는 이 호스트의 view() 를 그대로 쓴다.
   */
  installKeys(list = this.list, label = '통합 채팅 메시지') {
    const curId = `merged-cur-${++keyHosts}`;
    list.tabIndex = 0;
    list.setAttribute('role', 'log');
    list.setAttribute('aria-live', 'off');
    list.setAttribute('aria-label', `${label} — 화살표로 메시지를 고를 수 있습니다`);
    let cur = null;
    const select = (line) => {
      if (cur && cur !== line) { cur.classList.remove('kb-cur'); if (cur.id === curId) cur.removeAttribute('id'); }
      cur = line && line.isConnected ? line : null;
      if (!cur) { list.removeAttribute('aria-activedescendant'); return; }
      cur.classList.add('kb-cur');
      cur.id = curId;
      list.setAttribute('aria-activedescendant', curId);
      cur.scrollIntoView({ block: 'nearest' });
    };
    list.addEventListener('keydown', (e) => {
      if (e.target !== list) return;
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Home' || e.key === 'End') {
        const lines = [...list.querySelectorAll('.chat-line[data-uid]:not([data-uid=""])')].filter((l) => l.offsetParent !== null);
        if (!lines.length) return;
        e.preventDefault();
        if (cur && !cur.isConnected) select(null); // 줄 상한에 잘려 나간 줄 — 없는 id 를 가리키지 않게(81차)
        let i = cur ? lines.indexOf(cur) : -1;
        if (e.key === 'Home') i = 0;
        else if (e.key === 'End' || i < 0) i = lines.length - 1; // 처음엔 가장 최근 줄부터
        else i = Math.max(0, Math.min(lines.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
        // [81차] 지난 줄을 고르면 바닥 따라가기를 멈추고 그 자리에 머문다(단일 채팅 79차와 같게) — 예전엔 고른 줄이 화면 안이면
        //   스크롤이 없어 따라가기가 켜진 채라, 붐비는 채팅에서 고른 줄이 위로 밀려 나가 줄 상한에 잘렸다. 맨 끝 줄이면 다시 따라간다.
        const f = chatFollower(list);
        if (i < lines.length - 1) {
          f.stuck = false;
          f.touchedAt = performance.now();
          select(lines[i]);
          f.hold();
        } else {
          select(lines[i]);
          if (!f.stuck && list === this.list) this.scrollToBottom?.();
          else if (!f.stuck) f.snap();
        }
        return;
      }
      if (!cur || !cur.isConnected) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        cur.querySelector('.nick, .chat-avatar')?.click();
      } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault();
        const r = cur.getBoundingClientRect();
        this.view(cur.dataset.src || '').openLineMenu(cur, r.left + 24, r.top + Math.min(r.height, 28));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        select(null);
      }
    });
    list.addEventListener('blur', (e) => { if (!list.contains(e.relatedTarget) && !e.relatedTarget?.closest?.('.ctx-menu, .user-pop')) select(null); });
  }

  /**
   * '새 메시지' 단추(25차) — 통합 목록(멀티채팅 통합·멀티라이브 통합)에는 단일 채팅의 단추가 없어, 위로 올려 읽는 동안 새 줄이
   * 얼마나 왔는지 모르고 바닥으로 돌아갈 길도 손 스크롤뿐이었다. 단일 채팅과 같은 알약(.chat-jump)을 목록 바로 위에 띄운다.
   */
  installJump() {
    this.unread = 0;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chat-jump merged-jump';
    b.hidden = true;
    b.innerHTML = `${DOWN}<span>새 메시지</span>`;
    this.list.after(b);
    this.jump = b;
    b.addEventListener('click', () => this.scrollToBottom({ glide: true }));
    this.list.addEventListener('scroll', () => { if (this.unread && atBottom(this.list)) { this.unread = 0; this.renderJump(); } }, { passive: true });
    // 목록 아래 입력부·안내 높이는 화면마다 다르다 — 목록 바닥에서 12px 위에 둔다. 목록 크기가 바뀔 때만 잰다(메시지 경로에서 읽지 않는다).
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        const parent = this.list.offsetParent;
        if (!parent) return;
        const gap = parent.clientHeight - (this.list.offsetTop + this.list.offsetHeight);
        b.style.bottom = `${Math.max(8, Math.round(gap) + 12)}px`;
      });
      ro.observe(this.list);
    }
  }

  renderJump() {
    if (!this.jump) return;
    // 바뀔 때만 쓴다(36차) — 멀티라이브 상태마다 통합 채팅을 맞추며(reset) 같은 값의 hidden·글·aria-label 을 다시 써
    // 속성 변경(스타일 무효화)이 났다(상태 30번에 32번).
    const hide = !this.unread;
    if (this.jump.hidden !== hide) this.jump.hidden = hide;
    const text = this.unread ? `새 메시지 ${this.unread > 99 ? '99+' : this.unread}개` : '새 메시지';
    const span = this.jump.querySelector('span');
    if (span.textContent !== text) span.textContent = text;
    // 화면 읽기에 무엇을 하는 단추인지까지(단일 채팅의 '새 메시지' 단추와 같은 말)
    const label = this.unread ? `${text} — 맨 아래로` : null;
    if (this.jump.getAttribute('aria-label') !== label) {
      if (label) this.jump.setAttribute('aria-label', label); else this.jump.removeAttribute('aria-label');
    }
  }

  scrollToBottom({ glide = false } = {}) {
    this.follower.stuck = true;
    // [채팅 고도화] 단일 채팅과 같게 가까우면 미끄러져 내려간다(chat-follow.js glide)
    if (!glide || motionReduced() || !this.follower.glide()) this.list.scrollTop = this.list.scrollHeight;
    this.unread = 0;
    this.searchUnseen = null; // [82차] 바닥으로 — 검색에 가려졌던 줄도 지나간 것으로(multichat-merged searchClosedMerged)
    const jumpFocused = this.jump && this.jump.contains(document.activeElement);
    this.renderJump();
    if (jumpFocused && this.jump.hidden && this.list.tabIndex >= 0) this.list.focus({ preventScroll: true });
  }

  /**
   * 출처별 '패널 모양' — 말풍선·줄 메뉴가 ChatPanel 에서 쓰는 이름(list·input·channelId·mention·block…)을 준다.
   * 같은 출처는 같은 객체라 같은 닉네임을 다시 누르면 말풍선이 닫힌다(chat-user-pop 의 토글).
   */
  view(src) {
    let v = this.views.get(src);
    // 최근에 쓴 출처를 맨 뒤로 — 넘치면 가장 오래 안 쓴 출처부터 버린다(아래)
    if (v) { this.views.delete(src); this.views.set(src, v); }
    if (!v) {
      const host = this;
      v = {
        get list() { return host.list; },
        get input() { return host.getInput() || NO_INPUT; },
        get soloUid() { return host.soloUid; },
        // [74차] 줄 메뉴 '이 사람 채팅만 보기'가 솔로 막대 유무로 갈린다 — 통합 목록에도 막대가 있는데 이 객체에 없어 늘 빠졌다
        get soloBar() { return host.soloBar; },
        get follower() { return host.follower; },
        isLoggedIn: () => Boolean(host.isLoggedIn && host.isLoggedIn()),
        channelId: null,
        chatChannelId: null,
        setSolo: (uid, nick) => host.setSolo(uid, nick),
        mention: (nick) => host.mentionTo(nick, src),
        showProfile: P.showProfile,
        toggleHighlight: P.toggleHighlight,
        block: P.block,
        copyLine: P.copyLine,
        openLineMenu: P.openLineMenu,
      };
      this.views.set(src, v);
      // 출처(패인·채널 세션)마다 하나씩 쌓였다(39차) — 패인을 닫고 같은 방송을 다시 넣으면 새 세션 키라 앱을 켜 둔 내내 늘었다.
      // 줄은 언제든 이 함수로 다시 만들 수 있으니, 열린 말풍선이 있으면 닫고 버린다.
      while (this.views.size > VIEWS_MAX) {
        const [oldSrc, old] = this.views.entries().next().value;
        closeUserPop(old);
        this.views.delete(oldSrc);
      }
    }
    const r = this.resolve(src) || {};
    v.channelId = r.channelId || null;
    v.chatChannelId = r.chatChannelId || null;
    return v;
  }

  /** 이 사람 채팅만 보기 — 다른 사람 줄은 CSS(.chat-list.solo)로 감춘다. uid 가 null 이면 모두 보기. */
  setSolo(uid, nick = '') {
    if ((this.soloUid || null) === (uid || null)) return;
    this.soloUid = uid || null;
    // 칸 묶음(.ml-mc-grid)에 걸었으면 묶음에 — 칸 목록들은 CSS 가 함께 거른다
    this.list.classList.toggle('solo', Boolean(this.soloUid));
    for (const el of this.list.querySelectorAll('.solo-match')) el.classList.remove('solo-match');
    if (this.soloUid) {
      this.soloBar.innerHTML = soloBarHtml(nick);
      this.markSolo();
      this.refreshSoloCount(); // 맞는 줄이 없어도 '0개'로
    }
    this.soloBar.hidden = !this.soloUid;
    // 걸러 보이는 줄 수가 확 바뀐다 — 바닥을 따라가던 중이면 다시 붙인다(단일 채팅과 같게). 예전엔 '모두 보기'로 줄이 늘면
    // 스크롤 위치가 그대로라 다음 메시지가 올 때까지 목록 중간이 보였다.
    // [54차 B] 자동 스크롤을 껐으면 두지 않는다(바닥에 닿아 stuck 이어도 — '모두 보기'에서 바닥으로 옮겨졌다)
    if (this.follower?.stuck && this.follower.enabled()) this.follower.snap();
  }

  /**
   * 이 사람 줄에 표시를 단다. 새로 단 줄 가운데 검색에도 보이는 수를 돌려준다('새 메시지 N개').
   * [56차 1029-C03] roots — 새 줄이 붙은 목록들(그리드면 칸 목록, 없으면 이 목록 전체). 수는 새로 단 줄이 있을 때만 다시 센다 —
   *   예전엔 다른 사람 줄만 붙어도 배치마다 그리드 전체를 두 번(찾기·세기) 훑었다. 줄을 지운 쪽(앞줄 정리·비우기)은 refreshSoloCount 를 부른다.
   */
  markSolo(roots = null) {
    let added = 0;
    let marked = 0;
    const sel = `.chat-line[data-uid="${CSS.escape(this.soloUid)}"]:not(.solo-match)`;
    for (const root of roots || [this.list]) {
      for (const el of root.querySelectorAll(sel)) {
        el.classList.add('solo-match');
        marked += 1;
        if (!el.classList.contains('search-hidden')) added += 1;
      }
    }
    if (marked) renderSoloCount(this.soloBar, this.list);
    return added;
  }

  /** [55차 B] 앞줄을 잘라 낸 뒤 — 이 사람만 보는 중이면 남은 줄로 수를 다시 쓴다. */
  refreshSoloCount() {
    if (this.soloUid) renderSoloCount(this.soloBar, this.list);
  }

  /**
   * 새 줄을 붙인 뒤 — 이 사람만 보는 중이면 새 줄에도 표시한다.
   * @param {number} [added] 새로 붙인 메시지 줄 수, @param {boolean} [followed] 붙일 때 바닥을 따라가던 중이었나 — 아니면 '새 메시지'에 센다.
   */
  afterAppend(added = 0, followed = true, roots = null) {
    // 이 사람만 보는 중이면 가려진 다른 사람 줄은 세지 않는다 — 예전엔 붙인 줄을 다 세어 '새 메시지 N개'만큼 내려가도 보이는 줄이 없었다.
    // [56차 1029-C03] roots — 새 줄이 붙은 목록만 찾는다(그리드는 붙인 칸)
    if (this.soloUid) { const mine = this.markSolo(roots); if (!followed) added = Math.min(added, mine); }
    if (!this.jump) return;
    if (followed) { if (this.unread) { this.unread = 0; this.renderJump(); } return; }
    if (added > 0) { this.unread += added; this.renderJump(); }
  }

  /** 목록을 비울 때(보기 바꾸기 등) — 열린 말풍선을 닫고 이 사람만 보기를 푼다. 비운 목록은 다시 바닥을 따라간다. */
  reset() {
    for (const v of this.views.values()) {
      v.lineMenu?.close?.();
      closeUserPop(v);
    }
    // 출처 객체도 놓는다 — 필요하면 view() 가 다시 만든다(같은 출처끼리 말풍선 토글은 닫힌 뒤라 상관없다)
    this.views.clear();
    this.setSolo(null);
    this.searchUnseen = null;
    if (this.jump) {
      this.follower.stuck = true;
      this.unread = 0;
      this.renderJump();
    }
  }
}
