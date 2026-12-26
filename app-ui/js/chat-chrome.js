// 채팅 패널 — 머리·입력 부속 만들기(buildChrome): 도구 서랍·연결 상태·다시 연결·고정 띠·이 사람만 보기 띠·공지·멘션 모음 칸·
// '새 메시지' 단추·입력창 위 안내·입력부(ChatComposer)와 목록·문서 듣기.
// 예전엔 ChatPanel(chat.js) 안에 있던 메서드다(모듈 분할).
//   `this` 는 ChatPanel 이다 — chat.js 가 `mixMethods(ChatPanel, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { toast } from './dom.js';
import { kbd } from './platform.js';
import { chatFollower } from './chat-follow.js';
import { openUserPop, closeUserPop } from './chat-user-pop.js';
import { installChatActions } from './chat-actions.js';
import { ChatComposer } from './chat-composer.js';
import { chatPrefs, updateChatPrefs } from './chat-prefs.js';
import { installTimeTips } from './chat-line-html.js';
import { ICON, PANELS, resumePanel, lineMenuOpen } from './chat-shared.js';
import { ChatReadback } from './chat-readback.js';
import { FeverSlot } from './chat-fever.js';

export const chromeMethods = {
  // ── 머리·입력 부속 ───────────────────────────

  buildChrome() {
    const header = this.root.querySelector('.chat-header');
    header.insertAdjacentHTML('beforeend', `
      <div class="grow"></div>
      <div class="chat-tools" inert>
        <div class="chat-tools-inner">
          <button class="icon-btn chat-hbtn mention-btn" title="나를 부른 메시지" aria-label="멘션" aria-haspopup="dialog" aria-expanded="false">${ICON.at}<span class="mention-count" hidden></span></button>
          <button class="icon-btn chat-hbtn chat-tool-extra" data-chat="clear" title="${kbd('채팅 지우기 (⇧⌘K)')}" aria-label="채팅 지우기">${ICON.trash}</button>
          <button class="icon-btn chat-hbtn chat-tool-extra" data-chat="reload" title="놓친 채팅 다시 받기" aria-label="놓친 채팅 다시 받기">${ICON.history}</button>
          <button class="icon-btn chat-hbtn" data-chat="reconnect" title="다시 연결" aria-label="다시 연결">${ICON.refresh}</button>
        </div>
      </div>
      <button class="icon-btn chat-hbtn chat-tools-toggle" data-chat="tools" title="채팅 도구" aria-label="채팅 도구 펼치기" aria-expanded="false">${ICON.more}<span class="chat-tools-dot" hidden></span></button>`);
    // 기능 아이콘(멘션·읽기 폭·통계·내보내기·지우기·다시 연결)은 평소 '⋯' 뒤에 접어 두고, 누르면 왼쪽으로 미끄러져 나온다.
    this.tools = header.querySelector('.chat-tools');
    this.toolsToggle = header.querySelector('.chat-tools-toggle');
    this.toolsDot = header.querySelector('.chat-tools-dot');
    // 다 펼쳐진 뒤에만 넘침을 풀어 서랍 안 버튼의 메뉴(멀티채팅 보기 등)가 잘리지 않게 한다.
    this.tools.addEventListener('transitionend', (e) => {
      if (e.target === this.tools && this.tools.classList.contains('open')) this.tools.classList.add('settled');
    });
    header.addEventListener('click', (e) => {
      const b = e.target.closest('[data-chat], .mention-btn');
      if (!b) return;
      // [56차 1418-CSS05] 키보드(Enter·Space — detail 0)로 열면 도구를 바로 보인다
      if (b.dataset.chat === 'tools') { this.setToolsOpen(!this.tools.classList.contains('open'), { instant: e.detail === 0 }); return; }
      if (b.classList.contains('mention-btn')) this.toggleMentionTray();
      else if (b.dataset.chat === 'clear') this.clear(true);
      else if (b.dataset.chat === 'reconnect') this.reconnect();
      else if (b.dataset.chat === 'reload') this.reloadRecent();
    });
    this.mentionCount = header.querySelector('.mention-count');
    // 연결 상태는 바뀔 때 화면 읽기가 알린다. 끊기거나 실패하면 '⋯' 서랍을 열지 않아도 바로 다시 연결할 수 있게
    // 상태 옆에 버튼을 꺼내 둔다(예전엔 '연결 실패' 글자만 보이고 다시 연결은 서랍 안에 숨어 있었다).
    this.state.setAttribute('role', 'status');
    // 연결 상태 위에 올리면 진단(마지막 수신·남은 재연결·대기 메시지)을 풍선 도움말로 — 열 때만 묻는다(25차).
    this.state.addEventListener('pointerenter', () => this.refreshConnectionInfo());
    // 누르거나(키보드 Enter·Space) 초점을 두면 같은 진단을 알림으로도(27차) — 풍선 도움말은 마우스로만 보여 키보드·화면 읽기로는
    // 왜 '재연결 중'인지, 몇 번 남았는지 알 길이 없었다.
    this.state.tabIndex = 0;
    this.state.setAttribute('aria-description', '눌러서 연결 진단 보기');
    this.state.addEventListener('click', () => this.showConnectionInfo());
    this.state.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      this.showConnectionInfo();
    });
    this.retry = document.createElement('button');
    this.retry.type = 'button';
    this.retry.className = 'link-btn chat-retry';
    this.retry.textContent = '다시 연결';
    this.retry.hidden = true;
    this.state.after(this.retry);
    // 누르면 연결 중에는 단추가 숨는다 — 초점을 바로 옆 연결 상태 글자로 옮겨 두고(40차, 예전엔 문서 처음으로 떨어졌다),
    // 다시 실패해 단추가 돌아오면 setState 가 단추로 돌려준다.
    this.retry.addEventListener('click', () => {
      if (document.activeElement === this.retry) { this.retryFocus = true; this.state.focus({ preventScroll: true }); }
      this.reconnect();
    });

    // 피버타임 자리 — 이 방의 상태가 올 때만 카드를 만들어 머리 바로 아래에, 상세 창은 입력창 위에 넣는다(chat-fever.js)
    this.fever = new FeverSlot({ card: (el) => header.after(el), detail: (el) => this.banner.before(el), focus: () => this.list });
    this.cleanups.push(() => this.fever.destroy());

    this.pinBar = document.createElement('div');
    this.pinBar.className = 'chat-pin';
    this.pinBar.hidden = true;
    this.notice.after(this.pinBar);
    // 고정한 줄을 누르면(Enter·Space) 채팅의 그 줄로 간다(27차) — 멘션 모음 항목과 같은 이동·비추기.
    this.pinBar.addEventListener('click', (e) => {
      if (e.target.closest('[data-unpin]')) {
        // [64차] 키보드로 ✕ 를 누르면 지운 단추와 함께 초점이 body 로 떨어졌다 — 채팅 목록으로 돌린다.
        const had = this.pinBar.contains(document.activeElement);
        this.unpin();
        if (had && this.list.tabIndex >= 0) this.list.focus({ preventScroll: true });
        return;
      }
      if (e.target.closest('.pin-body')) this.jumpToMention(this.pinBar.dataset.messageId, { keyboard: e.detail === 0, back: this.pinBar.querySelector('.pin-body') });
    });
    this.pinBar.addEventListener('keydown', (e) => {
      if (!e.target.classList?.contains('pin-body') || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      this.jumpToMention(this.pinBar.dataset.messageId, { keyboard: true, back: e.target });
    });

    // 이 사람 채팅만 보기(CHT-25) — 고정 줄 아래에 무엇을 거르는지와 풀기 버튼.
    this.soloUid = null;
    this.soloBar = document.createElement('div');
    this.soloBar.className = 'chat-solo';
    this.soloBar.hidden = true;
    this.pinBar.after(this.soloBar);
    this.soloBar.addEventListener('click', (e) => {
      if (!e.target.closest('[data-solo-off]')) return;
      const had = this.soloBar.contains(document.activeElement);
      this.setSolo(null);
      if (had && this.list.tabIndex >= 0) this.list.focus({ preventScroll: true });
    });
    this.notice.addEventListener('click', (e) => {
      // 공지 링크(a)는 그대로 연다 — 펼치기는 링크가 아닌 곳을 눌렀을 때만
      if (e.target.closest('[data-notice-toggle]') && !e.target.closest('a') && !e.target.closest('[data-hide-notice]')) {
        const more = this.notice.querySelector('.notice-more');
        if (more && !more.hidden) this.setNoticeOpen(this.notice.classList.contains('collapsed'));
        return;
      }
      if (e.target.closest('[data-hide-notice]')) {
        const had = this.notice.contains(document.activeElement); // [64차] 고정 해제와 같게 초점을 채팅 목록으로
        this.notice.hidden = true;
        this.noticeDismissed = this.noticeKey || true;
        if (had && this.list.tabIndex >= 0) this.list.focus({ preventScroll: true });
      }
    });

    this.tray = document.createElement('div');
    this.tray.className = 'chat-tray';
    this.tray.hidden = true;
    this.root.append(this.tray);
    const mentionBtn = header.querySelector('.mention-btn');
    new MutationObserver(() => mentionBtn?.setAttribute('aria-expanded', String(this.mentionTrayShown())))
      .observe(this.tray, { attributes: true, attributeFilter: ['hidden'], childList: true });
    this.tray.addEventListener('click', (e) => {
      if (e.target.closest('[data-tray-clear]')) { this.mentions = []; this.renderMentionCount(); this.closeTray(); this.trayButton()?.focus({ preventScroll: true }); return; }
      const item = e.target.closest('.tray-item[data-mid]');
      if (item) this.jumpToMention(item.dataset.mid, { keyboard: e.detail === 0 });
    });
    // 키보드 — 모음 항목은 Enter·Space 로 그 줄로 가고, Esc 는 모음만 닫고 연 단추로 초점을 돌린다(25차).
    this.tray.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        const opener = this.trayOpener && this.trayOpener.isConnected ? this.trayOpener : this.trayButton();
        this.closeTray();
        opener?.focus({ preventScroll: true });
        return;
      }
      const item = e.target.closest('.tray-item[data-mid]');
      if (item && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); this.jumpToMention(item.dataset.mid, { keyboard: true }); }
    });

    this.jump = document.createElement('button');
    this.jump.className = 'chat-jump';
    this.jump.hidden = true;
    this.jump.type = 'button';
    this.jump.innerHTML = `${ICON.down}<span>새 메시지</span><b class="chat-jump-at" hidden></b>`;
    this.list.after(this.jump);
    this.jump.addEventListener('click', () => {
      const from = this.hoverPause ? null : this.readback.readingSpot(); // 마우스 멈춤은 읽던 자리가 아니라 잠깐 세운 것
      this.scrollToBottom({ glide: true });
      this.readback.offerReturn(from);
    });
    // 지난 채팅 읽기 — 시각 알약·'읽던 곳으로'(chat-readback.js). 따라가기(follower)는 바로 아래에서 만들어 함수로 넘긴다.
    this.readback = new ChatReadback(this.list, {
      follower: () => this.follower,
      paused: () => Boolean(this.hoverPause),
      destroyed: () => Boolean(this.destroyed),
      listHidden: () => this.listHidden(),
    });
    this.list.addEventListener('scroll', () => this.onScroll(), { passive: true });
    this.follower = chatFollower(this.list, () => chatPrefs().autoScroll);
    // 숨은 목록에 모아 둔 줄(park) — 목록이 다시 보이면(크기가 0 에서 바뀜) 채팅이 조용해도 바로 그린다. 관찰 콜백은 그리기 전에
    // 돌므로 여기서 붙이면 옛 줄만 보이는 프레임 없이 새 줄이 바로 보인다.
    if (typeof ResizeObserver === 'function') {
      // [56차 2132-C01] 여러 목록이 함께 보이게 되면(멀티채팅 통합→그리드) 프레임마다 한 패널씩(resumePanel)
      const shownRo = new ResizeObserver(() => resumePanel(this));
      shownRo.observe(this.list);
      this.cleanups.push(() => shownRo.disconnect());
    }
    installTimeTips(this.list);
    // 빠른 채팅 마우스 멈춤(26차) — 목록 위 마우스 움직임만 본다(터치·펜은 손으로 스크롤해 따라가기를 끈다).
    this.list.addEventListener('pointermove', (e) => {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      this.pointerIn = true;
      this.pointerAt = performance.now();
    }, { passive: true });
    // 목록 밖으로 나가면 이어 간다 — 목록 위에 뜬 '멈춤' 알약으로 옮겨 간 것은 아직 목록 위다(알약이 뜨자마자 풀렸다 다시 멈추며 깜박였다).
    const leave = (e) => {
      const to = e.relatedTarget;
      if (to && (this.list.contains(to) || this.jump.contains(to))) return;
      this.pointerIn = false;
      if (this.hoverPause && !lineMenuOpen()) this.endHoverPause(true);
    };
    this.list.addEventListener('pointerleave', leave);
    this.jump.addEventListener('pointerleave', leave);
    // 멈춘 동안 손으로 스크롤하면 올려 읽기다 — 바닥으로 되돌리지 않고 '새 메시지' 단추로 넘긴다
    const manual = (e) => {
      if (!this.hoverPause) return;
      if (e.type === 'keydown' && !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) return;
      this.endHoverPause(false);
    };
    for (const t of ['wheel', 'touchstart', 'keydown']) this.list.addEventListener(t, manual, { passive: true });
    const onBlur = () => { this.pointerIn = false; if (this.hoverPause) this.endHoverPause(true); };
    window.addEventListener('blur', onBlur);
    this.cleanups.push(() => window.removeEventListener('blur', onBlur));

    this.banner = document.createElement('div');
    this.banner.className = 'chat-input-banner';
    this.banner.hidden = true;
    const form = this.root.querySelector('.chat-input');
    form.before(this.banner);
    this.banner.addEventListener('click', (e) => {
      if (!e.target.closest('[data-login]')) return;
      if (this.onLogin) this.onLogin();
      else window.dispatchEvent(new Event('cview:login'));
    });
    // '새 메시지' 단추는 입력창 위에 떠 있다 — 입력창 위 안내(로그인·제한·전송 실패)가 보이면 그 높이만큼 올린다.
    // 예전엔 단추가 안내 글과 '로그인' 링크를 덮었다. 크기는 ResizeObserver 가 알려 준다(메시지 경로에서 레이아웃을 읽지 않는다).
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver((entries) => {
        const h = Math.round(entries[entries.length - 1].borderBoxSize?.[0]?.blockSize ?? this.banner.offsetHeight);
        if (h) this.root.style.setProperty('--chat-banner-h', `${h}px`);
        else this.root.style.removeProperty('--chat-banner-h');
      });
      ro.observe(this.banner);
      this.cleanups.push(() => ro.disconnect());
    }

    // 입력부(이모티콘 선택기·자동완성·글자 수·입력 기록)는 ChatComposer 가 맡는다 — 멀티채팅 통합 입력도 같은 것을 쓴다.
    // 이모티콘·닉네임 목록은 이 패널의 것을 읽는다.
    this.composer = new ChatComposer(form, { source: () => this, host: this.root });
    this.cleanups.push(() => this.composer.destroy());
    const onDocDown = (e) => {
      if (this.tray.hidden) return;
      // 이 패널 머리의 단추만 빼다 — 멀티채팅 격자에서 다른 패널의 @·통계 단추를 누르면 이 패널 칸은 닫혀야 한다
      const own = e.target.closest?.('.mention-btn, .chat-hbtn[title="채팅 통계"]');
      if (!this.tray.contains(e.target) && !(own && this.header?.contains(own))) this.closeTray();
    };
    document.addEventListener('pointerdown', onDocDown);
    this.cleanups.push(() => document.removeEventListener('pointerdown', onDocDown));

    this.list.addEventListener('contextmenu', (e) => this.onContextMenu(e));
    this.header = header;
    this.list.addEventListener('dblclick', (e) => {
      if (e.target.closest('.nick, .chat-avatar')) return; // 닉네임은 말풍선이 맡는다
      const line = e.target.closest('.chat-line[data-uid]');
      if (line && line.dataset.uid) this.showProfile(line.dataset.uid, line.dataset.nick);
    });
    // 닉네임·아바타를 누르면 그 사람 말풍선(CHT-25). 고정 줄 복제본은 data-uid 를 지워 두어 걸리지 않는다.
    this.list.addEventListener('click', (e) => {
      const anchor = e.target.closest('.nick, .chat-avatar');
      const line = anchor && anchor.closest('.chat-line[data-uid]');
      if (!line || !line.dataset.uid || !this.list.contains(line)) return;
      // [63차] 두 번 누르기의 둘째 클릭은 넘긴다 — 줄 더블클릭(프로필)처럼 닉네임을 더블클릭하면 첫 클릭이 연 말풍선을 둘째 클릭이
      //   토글로 곧바로 닫아 깜박이고 사라졌다(닉네임 더블클릭은 dblclick 이 일부러 넘긴다).
      if (e.detail > 1) return;
      openUserPop(this, anchor, line);
    });
    this.cleanups.push(() => closeUserPop(this));
    const onDocKey = (e) => {
      // ⌘ 조합만 본다 — 아래 offsetParent 는 레이아웃을 강제해, 앱 어디서든 글자를 칠 때마다 패널 수만큼 레이아웃을 당겼다.
      if (!e.metaKey) return;
      if (!this.active || !this.root.offsetParent) return;
      // 보이는 패널이 여럿이면(멀티채팅 격자) 한 패널만 받는다 — 초점이 든 패널, 없으면 첫 패널.
      // 패널마다 받으면 ⌘J 가 공유 설정을 N 번 뒤집어(짝수면 그대로) 알림만 N 개 떴다.
      const shown = [...PANELS].filter((p) => p.active && p.root.offsetParent);
      if ((shown.find((p) => p.root.contains(document.activeElement)) || shown[0]) !== this) return;
      if (e.metaKey && e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); this.clear(true); }
      if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        const on = !chatPrefs().autoScroll;
        updateChatPrefs({ autoScroll: on });
        toast(on ? '자동 스크롤을 켰습니다' : '자동 스크롤을 껐습니다', 1200);
      }
    };
    document.addEventListener('keydown', onDocKey);
    this.cleanups.push(() => document.removeEventListener('keydown', onDocKey));
    installChatActions(this);
  },
};
