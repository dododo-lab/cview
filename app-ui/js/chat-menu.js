// 채팅 패널 — 줄 메뉴(CHT-03)·복사·고정·하이라이트·이 사람 채팅만 보기(CHT-25)·차단(CHT-05, 되돌리기)·프로필(CHT-04),
// 그리고 앱 공용 컨텍스트 메뉴(showMenu). 예전엔 ChatPanel(chat.js) 안·최상위에 있던 것들이다(모듈 분할).
//   `this` 는 ChatPanel 이다 — chat.js 가 `mixMethods(ChatPanel, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { esc, toast, dismiss, overlayHost } from './dom.js';
import { lineCopyText } from './chat-actions.js';
import { trapFocus } from './a11y.js';
import { openPopover, closePopover, placeAtPoint, menuKeyIndex, focusBack } from './popover.js';
import { keepViewWhile, viewAnchor } from './chat-follow.js';
import { chatPrefs, updateChatPrefs } from './chat-prefs.js';
import { ICON, PANELS, MENTION_LIMIT, regroupLines, soloBarHtml, renderSoloCount } from './chat-shared.js';

export const menuMethods = {
  // ── 컨텍스트 메뉴 (CHT-03) · 프로필 (CHT-04) ─

  onContextMenu(e) {
    const line = e.target.closest('.chat-line[data-uid]');
    if (!line || !line.dataset.uid) return;
    e.preventDefault();
    this.openLineMenu(line, e.clientX, e.clientY);
  },

  /** 줄 메뉴 — 우클릭, 동작 막대의 '더보기', 키보드(Shift+F10·메뉴 키)가 함께 쓴다. */
  openLineMenu(line, x, y) {
    const uid = line.dataset.uid;
    const nick = line.dataset.nick;
    const amount = line.querySelector('.ev-value')?.textContent || ''; // 후원 금액(donations.js 의 .ev-value)
    const highlighted = (chatPrefs().highlightedUsers || []).includes(uid);
    const items = [
      ['copy-text', '메시지 복사'],
      ['copy-nick', '닉네임 복사'],
      ...(amount ? [['copy-amount', `금액 복사 (${amount})`]] : []),
      ['copy-id', '사용자 ID 복사'],
      ['-'],
      ['mention', `@${nick} 멘션`],
      ['profile', '프로필 보기'],
      // 통합 목록(merged-lines.js)은 고정 줄이 없다
      ...(this.pinBar ? [['pin', '메시지 고정']] : []),
      ['highlight', highlighted ? '하이라이트 해제' : '이 사용자 하이라이트'],
      // [73차] 닉네임 말풍선에만 있던 '이 사람 채팅만 보기' — 키보드(Shift+F10)로도 바로. 솔로 막대가 없는 목록은 뺀다(통합 목록은 merged-lines.js view 가 막대를 넘긴다).
      ...(this.soloBar ? [['solo', this.soloUid === uid ? '모든 채팅 보기' : '이 사람 채팅만 보기']] : []),
      ['-'],
      // [64차] 닉네임 말풍선과 같은 이름 — 같은 동작(이 앱에서만 그 사람 채팅을 숨김)이 '사용자 차단'으로 달라 치지직 차단처럼 읽혔다.
      ['block', '채팅 숨기기(차단)', 'danger'],
    ];
    // [58차] 닫기를 들고 있다가 목록을 비울 때(clear — 채널·방 바뀜·⇧⌘K) 함께 닫는다
    this.lineMenu = { line, close: showMenu(x, y, items, (action) => {
      switch (action) {
        case 'copy-text': this.copyLine(line); break;
        case 'copy-nick': copy(nick); break;
        case 'copy-amount': copy(amount); break;
        case 'copy-id': copy(uid); break;
        case 'mention': this.mention(nick); break;
        case 'profile': this.showProfile(uid, nick); break;
        case 'pin': this.pin(line); break;
        case 'highlight': this.toggleHighlight(uid, nick); break;
        case 'solo': this.setSolo(this.soloUid === uid ? null : uid, nick); break;
        case 'block': this.block(uid, nick); break;
        default: break;
      }
    }) };
  },

  /** 줄 글 복사 — 이모티콘은 :이름: 으로 넣는다(예전엔 그림이 빠진 채 글만 복사됐다). */
  copyLine(line) {
    // 글 없는 후원·구독 카드(금액만)는 '닉네임 금액 제목'을 — 예전엔 빈 글이라 복사 단추·메뉴를 눌러도 아무 일도 없었다(27차).
    let text = lineCopyText(line);
    if (!text) {
      const card = line.querySelector('.ev-card');
      // 이름은 카드에 보이는 것으로 — 익명 후원은 '익명'(data-nick 에 실려 온 이름을 꺼내지 않는다)
      text = card ? [card.querySelector('.ev-from .nick')?.textContent, card.querySelector('.ev-value')?.textContent, card.querySelector('.ev-title')?.textContent]
        .filter(Boolean).join(' ').trim() : '';
    }
    if (!text) { toast('복사할 글이 없습니다', 1200); return; }
    copy(text);
  },

  pin(line) {
    this.detachActions?.();
    const clone = line.cloneNode(true);
    // cont·has-next(이어진 메시지)·own(내 메시지)은 머리(아바타·닉네임)를 숨긴다 — 고정 줄은 홀로 있으니 늘 보이게(감사 UX-L03).
    // [57차] 이동 강조(dp-flash·tray-flash)·말풍선 표시(up-anchor)도 뗀다 — 강조 중에 고정하면 걷는 타이머는 원본만 풀어, 모션 줄이기에서는
    //   고정 줄에 강조 테두리가, 말풍선을 연 채 고정하면 닉네임 밑줄이 계속 남았다.
    clone.classList.remove('mention', 'highlighted', 'kb-cur', 'search-match', 'solo-match', 'cont', 'has-next', 'own', 'dp-flash', 'tray-flash');
    for (const el of clone.querySelectorAll('.up-anchor')) el.classList.remove('up-anchor');
    clone.removeAttribute('id');
    clone.removeAttribute('data-uid');
    clone.removeAttribute('data-id');
    // 닉네임 표지도 뗀다(27차) — /mute 가 data-nick 으로 줄을 걷어 고정 복제본만 뽑히고 빈 고정 띠(핀·✕)가 남았다.
    clone.removeAttribute('data-nick');
    // 고정 복제본은 등장·무지개를 끝난 것으로 — 끝 표시를 못 받아 9.6초 무지개가 고정할 때마다 처음부터 돌았다(감사 0504-C03)
    clone.classList.add('mo-in-done', 'mo-holo-done');
    this.pinBar.dataset.messageId = line.dataset.id || '';
    this.pinBar.dataset.uid = line.dataset.uid || ''; // 그 사람을 차단하면 고정도 푼다
    this.pinBar.innerHTML = `<span class="pin-icon">${ICON.pin}</span><div class="pin-body" role="button" tabindex="0" title="채팅에서 이 메시지로 이동" aria-description="채팅에서 이 메시지로 이동"></div><button class="icon-btn notice-x" data-unpin title="고정 해제" aria-label="고정 해제">${ICON.close}</button>`;
    this.pinBar.querySelector('.pin-body').append(clone);
    this.pinBar.hidden = false;
  },

  toggleHighlight(uid, nick = '') {
    const list = new Set(chatPrefs().highlightedUsers || []);
    // 이름도 남긴다 — 설정의 '강조한 사용자' 목록이 ID 대신 닉네임을 보이게.
    const names = { ...(chatPrefs().highlightedUserNames || {}) };
    if (list.has(uid)) { list.delete(uid); delete names[uid]; } else { list.add(uid); if (nick) names[uid] = nick; }
    updateChatPrefs({ highlightedUsers: [...list], highlightedUserNames: names }); // 보이는 줄은 아래 onChatPrefs 가 모든 목록에서 맞춘다
  },

  /** 이 사람 채팅만 보기(CHT-25) — 다른 사람 줄은 CSS(.chat-list.solo)로 감춘다. uid 가 null 이면 모두 보기. */
  setSolo(uid, nick = '') {
    if (!this.soloBar || (this.soloUid || null) === (uid || null)) return;
    this.soloUid = uid || null;
    this.list.classList.toggle('solo', Boolean(this.soloUid));
    for (const el of this.list.querySelectorAll('.solo-match')) el.classList.remove('solo-match');
    if (this.soloUid) {
      this.soloBar.innerHTML = soloBarHtml(nick);
      this.markSolo();
    }
    this.soloBar.hidden = !this.soloUid;
    // 걸러 보이는 줄 수가 확 바뀌므로 맨 아래에 붙어 있던 중이면 다시 붙인다 — [54차 B] 자동 스크롤을 껐으면 두지 않는다(바닥에 닿아 stuck 이어도).
    if (this.follower.stuck && this.follower.enabled()) this.follower.snap();
  },

  markSolo() {
    for (const el of this.list.querySelectorAll(`.chat-line[data-uid="${CSS.escape(this.soloUid)}"]:not(.solo-match)`)) el.classList.add('solo-match');
    renderSoloCount(this.soloBar, this.list);
  },

  block(uid, nick) {
    if (!uid) return;
    const p = chatPrefs();
    // 되돌리기로 이 목록의 지운 줄·멘션·고정 줄을 제자리에 되살린다(27차) — 설정을 바꾸면 onChatPrefs 가 곧바로 모든 목록에서 걷으므로
    // 그 전에 적어 둔다. 예전엔 되돌려도 지운 지난 줄은 돌아오지 않아, 잘못 누른 차단 한 번에 그 사람 대화가 화면에서 통째로 사라졌다.
    this.detachActions?.();
    const kept = takeLines(this.list, `.chat-line[data-uid="${CSS.escape(uid)}"]`);
    const keptMentions = Array.isArray(this.mentions) ? this.mentions.filter((m) => m.userId === uid) : [];
    const pinned = this.pinBar && !this.pinBar.hidden && this.pinBar.dataset.uid === uid ? [...this.pinBar.childNodes] : null;
    const pinnedId = pinned ? this.pinBar.dataset.messageId || '' : '';
    // 동작 막대·줄 메뉴로 막았으면 초점이 지워진 줄과 함께 사라진다 — 목록으로 돌린다(키보드로 이어 고를 수 있게).
    const focusIn = this.list.contains(document.activeElement);
    const viewChannel = this.channelId;
    // [79차] 차단 전 보던 줄 — 되돌리면 이 줄을 이 자리로 돌린다(되살린 줄이 그 아래에 들어와도 화면이 그대로).
    const seen = viewAnchor(this.list, new Set(kept.map((k) => k.el)));
    // [80차] 차단은 이 창의 모든 목록(다른 패널·멀티채팅 통합·칸)과 모든 패널의 멘션·고정 줄에서 그 사람을 걷는다(onChatPrefs) —
    //   되돌리기도 그만큼 되살린다. 예전엔 누른 목록 것만 적어 두어, 다른 패널·통합 목록의 줄과 멘션·고정 줄은 영영 사라졌다.
    const elsewhere = keepElsewhere(this, uid);
    const blocked = [...new Set([...(p.blockedUsers || []), uid])];
    updateChatPrefs({ blockedUsers: blocked, blockedUserNames: { ...(p.blockedUserNames || {}), [uid]: nick } });
    // [79차] 남은 줄도 보던 자리를 지키며 지운다(keepViewWhile — onChatPrefs 가 먼저 걷었으면 지울 것이 없다)
    const left = [...this.list.querySelectorAll(`.chat-line[data-uid="${CSS.escape(uid)}"]`)];
    if (left.length) keepViewWhile(this.list, () => { for (const el of left) el.remove(); }, new Set(left));
    if (this.soloUid === uid) this.setSolo(null);
    if (focusIn && !this.list.contains(document.activeElement) && this.list.isConnected) this.list.focus({ preventScroll: true });
    toast(`${nick} 님을 차단했습니다 — 설정 > 채팅에서도 풀 수 있습니다`, 6000, {
      label: '되돌리기',
      run: () => {
        const q = chatPrefs();
        const names = { ...(q.blockedUserNames || {}) };
        delete names[uid];
        updateChatPrefs({ blockedUsers: (q.blockedUsers || []).filter((x) => x !== uid), blockedUserNames: names });
        // 그사이 채널을 바꿨으면 앞 채널의 줄·멘션·고정 줄은 되살리지 않는다(40차) — 차단만 푼다.
        restoreElsewhere(elsewhere);
        if (this.destroyed || this.channelId !== viewChannel) return;
        // [79차] 되살린 줄이 보던 자리 위에 들어와도 화면이 밀리지 않게(keepViewWhile)
        const back = keepViewWhile(this.list, () => putLinesBack(this.list, kept), null, seen);
        if (keptMentions.length && Array.isArray(this.mentions)) {
          const have = new Set(this.mentions);
          this.mentions = this.mentions.concat(keptMentions.filter((m) => !have.has(m)))
            .sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0)).slice(-MENTION_LIMIT);
          this.renderMentionCount();
          if (this.mentionTrayShown?.()) this.renderMentionTray();
        }
        if (pinned && this.pinBar.hidden && !this.pinBar.childNodes.length) {
          this.pinBar.replaceChildren(...pinned);
          this.pinBar.dataset.messageId = pinnedId;
          this.pinBar.dataset.uid = uid;
          this.pinBar.hidden = false;
        }
        if (!back) return;
        if (this.pinBar) regroupLines(this);
        if (this.soloUid) this.markSolo?.();
        // [54차 B] 되살린 줄은 차단 전 검색 판정을 들고 있다 — 지금 검색어로 다시 단다(그사이 검색어를 바꾸면 옛 일치 줄이 남았다).
        const restored = kept.map((k) => k.el).filter((el) => el.parentNode === this.list);
        if (this.searchQuery) this.remarkSearch?.(restored);
        else for (const el of restored) el.classList.remove('search-match');
        // 통합 목록(멀티채팅·멀티라이브)은 검색 판정을 그 페이지가 한다(search-hidden·search-hit) — 되살린 줄을 알려 다시 거르게.
        if (restored.length) this.list.dispatchEvent(new CustomEvent('cview:lines-restored', { detail: restored, bubbles: true }));
        if (this.follower?.stuck) this.follower.snap();
      },
    });
  },

  showProfile(uid, nick) {
    const lines = [...this.list.querySelectorAll(`.chat-line[data-uid="${CSS.escape(uid)}"]`)];
    const first = lines[lines.length - 1];
    const badges = first ? first.querySelectorAll('img.badge') : [];
    const role = first ? first.dataset.role : '';
    const roleLabel = { streamer: '스트리머', manager: '매니저', channelManager: '채널 관리자' }[role] || '시청자';
    // 후원 줄은 본문이 .text 가 아니라 .ev-body — 금액(.ev-value)을 앞에 붙인다(없으면 빈 줄이 나왔다).
    const recent = lines.slice(-10).reverse().map((l) => {
      const value = l.querySelector('.ev-value')?.textContent || '';
      const body = l.querySelector('.text, .ev-body')?.innerHTML || '';
      return `<li><time>${esc(l.querySelector('.chat-time')?.textContent || '')}</time> ${value ? `<b>${esc(value)}</b> ` : ''}${body}</li>`;
    }).join('');
    const scrim = document.createElement('div');
    scrim.className = 'sheet-scrim';
    scrim.innerHTML = `
      <div class="sheet profile-sheet" role="dialog" aria-modal="true" aria-label="${esc(nick)} 프로필" tabindex="-1">
        <div class="profile-head"><h2>${esc(nick)}</h2><span class="role-pill">${roleLabel}</span><div class="grow"></div><span class="profile-badges">${[...badges].map((b) => b.outerHTML).join('')}</span></div>
        <p class="profile-sub">이 화면에서 본 메시지 ${lines.length}개</p>
        <ul class="profile-recent">${recent || '<li class="muted">최근 메시지가 없습니다</li>'}</ul>
        <div class="sheet-actions">
          <button class="btn" data-p="copy">ID 복사</button>
          <button class="btn" data-p="highlight">${(chatPrefs().highlightedUsers || []).includes(uid) ? '하이라이트 해제' : '하이라이트'}</button>
          <button class="btn" data-p="mention">멘션</button>
          <button class="btn danger" data-p="block">차단</button>
          <button class="btn primary" data-p="close">닫기</button>
        </div>
      </div>`;
    overlayHost().append(scrim);
    const release = trapFocus(scrim.querySelector('.sheet')); // 초점을 가두고 닫으면 연 자리로 돌려준다(감사 UX-H24)
    scrim.querySelector('.sheet').focus();
    const onFs = () => close();
    const close = () => { document.removeEventListener('fullscreenchange', onFs); release(); dismiss(scrim); };
    document.addEventListener('fullscreenchange', onFs);
    scrim.addEventListener('click', (e) => {
      if (e.target === scrim) { close(); return; }
      const b = e.target.closest('[data-p]');
      if (!b) return;
      if (b.dataset.p === 'copy') copy(uid);
      if (b.dataset.p === 'highlight') this.toggleHighlight(uid, nick); // [57차] 이름도 — 설정 '강조한 사용자'에 ID 만 남았다
      // 멘션은 닫은 뒤에 — 닫기(release)가 초점을 연 자리(목록)로 돌려 입력창 초점을 빼앗는다
      if (b.dataset.p === 'mention') { close(); this.mention(nick); return; }
      if (b.dataset.p === 'block') this.block(uid, nick);
      close();
    });
    scrim.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
  },
};

/**
 * 지울 줄과 제자리(27차, 차단 되돌리기) — 줄마다 지우지 않고 남을 앞뒤 줄을 적는다. 지우지는 않는다(지우는 것은 부르는 쪽).
 * @returns {{ el: Element, next: Element|null, prev: Element|null }[]}
 */
/**
 * [80차] 차단 전에 다른 목록·패널에서 걷힐 것을 적어 둔다 — 목록마다 줄·보던 줄, 패널마다 멘션·고정 줄(그때의 채널과 함께).
 * @returns {{ lists: Array<{ list: Element, owner: any, channel: any, kept: any[], seen: any }>, panels: Array<{ panel: any, channel: any, mentions: any[], pin: any }> }}
 */
function keepElsewhere(self, uid) {
  const sel = `.chat-line[data-uid="${CSS.escape(uid)}"]`;
  const lists = [];
  for (const list of document.querySelectorAll('.chat-list')) {
    if (list === self.list || !list.querySelector(`:scope > ${sel}`)) continue;
    const kept = takeLines(list, sel);
    const owner = [...PANELS].find((p) => p.list === list) || null;
    lists.push({ list, owner, channel: owner ? owner.channelId : null, kept, seen: viewAnchor(list, new Set(kept.map((k) => k.el))) });
  }
  const panels = [];
  for (const panel of PANELS) {
    if (panel === self) continue;
    const mentions = Array.isArray(panel.mentions) ? panel.mentions.filter((m) => m.userId === uid) : [];
    const pin = panel.pinBar && !panel.pinBar.hidden && panel.pinBar.dataset.uid === uid
      ? { nodes: [...panel.pinBar.childNodes], id: panel.pinBar.dataset.messageId || '' } : null;
    if (mentions.length || pin) panels.push({ panel, channel: panel.channelId, mentions, pin, uid });
  }
  return { lists, panels };
}

/** [80차] keepElsewhere 로 적어 둔 것을 되살린다 — 그사이 채널을 바꾸었거나 닫힌 패널·떨어진 목록은 두고, 보던 자리는 지킨다. */
function restoreElsewhere({ lists, panels }) {
  for (const { list, owner, channel, kept, seen } of lists) {
    if (!list.isConnected || (owner && (owner.destroyed || owner.channelId !== channel))) continue;
    if (!keepViewWhile(list, () => putLinesBack(list, kept), null, seen)) continue;
    regroupLines(owner || { list });
    const restored = kept.map((k) => k.el).filter((el) => el.parentNode === list);
    if (owner) {
      if (owner.soloUid) owner.markSolo?.();
      if (owner.searchQuery) owner.remarkSearch?.(restored);
      else for (const el of restored) el.classList.remove('search-match');
    }
    if (restored.length) list.dispatchEvent(new CustomEvent('cview:lines-restored', { detail: restored, bubbles: true }));
  }
  for (const { panel, channel, mentions, pin, uid } of panels) {
    if (panel.destroyed || panel.channelId !== channel) continue;
    if (mentions.length) {
      const have = new Set(panel.mentions);
      panel.mentions = panel.mentions.concat(mentions.filter((m) => !have.has(m)))
        .sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0)).slice(-MENTION_LIMIT);
      panel.renderMentionCount();
      if (panel.mentionTrayShown?.()) panel.renderMentionTray();
    }
    if (pin && panel.pinBar.hidden && !panel.pinBar.childNodes.length) {
      panel.pinBar.replaceChildren(...pin.nodes);
      panel.pinBar.dataset.messageId = pin.id;
      panel.pinBar.dataset.uid = uid;
      panel.pinBar.hidden = false;
    }
  }
}

export function takeLines(list, selector) {
  if (!list) return [];
  const els = [...list.querySelectorAll(`:scope > ${selector}`)];
  const gone = new Set(els);
  const keep = (el, dir) => { let s = el[dir]; while (s && gone.has(s)) s = s[dir]; return s; };
  return els.map((el) => ({ el, next: keep(el, 'nextElementSibling'), prev: keep(el, 'previousElementSibling') }));
}

/**
 * 적어 둔 줄을 제자리에 — 뒤 줄 앞에, 뒤 줄이 그사이 지워졌으면 앞 줄 뒤에. 둘 다 없으면(상한으로 잘려 나간 자리) 버린다.
 * 차단 중에 같은 줄이 다른 길로 다시 붙었으면(같은 data-id) 넣지 않는다. 되살린 줄 수를 돌려준다.
 */
export function putLinesBack(list, kept) {
  if (!list || !kept || !kept.length) return 0;
  const after = new Map();
  let n = 0;
  for (const { el, next, prev } of kept) {
    if (el.isConnected) continue;
    if (el.dataset.id && list.querySelector(`.chat-line[data-id="${CSS.escape(el.dataset.id)}"]`)) continue;
    // 지난 줄이 다시 보일 때 등장 모션 없이 — [55차 B] 6단계 무지개도(차단을 풀면 처음부터 다시 돌았다)
    el.classList.add('mo-in-done', 'mo-holo-done');
    if (next && next.parentNode === list) list.insertBefore(el, next);
    else if (prev && prev.parentNode === list) { (after.get(prev) || prev).after(el); after.set(prev, el); }
    else continue;
    n += 1;
  }
  const empty = n && list.querySelector(':scope > .empty');
  if (empty) empty.remove();
  return n;
}

function copy(text) {
  if (!text) return;
  navigator.clipboard.writeText(text).then(() => toast('복사했습니다', 1000), () => toast('복사하지 못했습니다'));
}

/** 공용 컨텍스트 메뉴 — [action, label, tone?] 목록, '-' 는 구분선. */
export function showMenu(x, y, items, onPick) {
  // 열린 동안의 리스너(바깥 누름·창 blur·전체 화면 바뀜)와 '하나만 열림'은 popover.js 가 맡는다 — 새 메뉴를 열면 앞 메뉴의
  // close 가 먼저 돌아 리스너와 클로저가 남지 않는다(예전엔 remove() 만 해 우클릭을 거듭할수록 쌓였다).
  closePopover('ctx-menu');
  document.querySelector('.ctx-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = items.map(([a, label, tone]) => (a === '-'
    ? '<div class="ctx-sep"></div>'
    : `<button class="ctx-item${tone ? ` ${tone}` : ''}" role="menuitem" data-ctx="${esc(a)}">${esc(label)}</button>`)).join('');
  overlayHost().append(menu);
  placeAtPoint(menu, x, y);
  // 키보드 — 열면 첫 항목에 초점, ↑/↓·Home/End 로 옮기고 Esc·Tab 으로 닫으면 연 자리로 초점을 돌린다.
  // (예전엔 초점이 메뉴로 가지 않아 Esc 도 먹지 않고, 화살표로 고를 수 없었다.)
  const opener = document.activeElement;
  const buttons = [...menu.querySelectorAll('.ctx-item')];
  buttons.forEach((b) => { b.tabIndex = -1; });
  buttons[0]?.focus({ preventScroll: true });
  // 리스너는 메뉴가 이미 빠졌어도 뗀다(39차) — 시트가 열릴 때·전역 Esc 가 메뉴를 바로 지우면(app.js) 예전엔 여기서 먼저
  // 돌아가 document 리스너와 줄·패널을 붙든 클로저가 영구히 남았다. 바깥 누름은 같은 틱에 닫혔으면 달지 않는다(popover.js).
  const pop = openPopover(menu, {
    slot: 'ctx-menu',
    blur: true,
    fullscreen: true,
    onDismiss: () => pop.close(),
    onClose: (restore) => {
      if (!menu.isConnected) return;
      menu.remove();
      if (restore) focusBack(opener);
    },
  });
  const close = (restore = false) => pop.close(restore);
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-ctx]');
    if (!item) return;
    close(true);
    onPick(item.dataset.ctx);
  });
  menu.addEventListener('keydown', (e) => {
    const move = menuKeyIndex(e.key, buttons.indexOf(document.activeElement), buttons.length);
    if (move !== null) {
      e.preventDefault();
      buttons[move]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      close(true);
    }
  });
  return close; // [58차] 여는 쪽이 들고 있다가 닫는다(ChatPanel.clear)
}
