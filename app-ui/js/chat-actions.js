// 채팅 줄 동작 — 줄 위 빠른 동작 막대(답장·복사·더보기), 키보드로 줄 고르기, 채팅 검색.
// - 동작 막대는 패널마다 하나를 만들어 두고 마우스가 올라간(또는 키보드로 고른) 줄에 옮겨 붙인다. 줄마다
//   버튼을 그리면 붐비는 채팅에서 줄 비용이 늘어(P04) 하나만 돌려쓴다. 막대는 줄의 자식이라 줄이 밀려 올라가도
//   같이 움직이고, 줄이 지워지면 함께 떨어졌다가 다음 호버에 다시 붙는다(목록의 자식 수 — 줄 상한 — 에는 안 든다).
// - 키보드: 목록에 초점을 두고 ↑/↓(Home/End)로 줄을 고르고, Enter 로 그 사람 말풍선, Shift+F10·메뉴 키로 줄 메뉴,
//   Esc 로 고르기를 푼다. 고른 줄은 aria-activedescendant 로 화면 읽기에 알린다.
// - 검색: 머리줄 도구의 돋보기로 연다. 글자·닉네임이 맞는 줄만 남긴다(CSS .chat-list.searching). 새로 붙는 줄도 거른다.
import { matchesQuery, markQueryTerms, unmarkQueryTerms } from './chat-shared.js';

const ICON = {
  reply: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v5"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5.5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="18.5" cy="12" r="1.8"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};

/** 이 줄에 동작 막대를 붙일 수 있나 — 사용자 줄(말풍선·이벤트 카드·공지)만. */
const ACTIONABLE = '.chat-line[data-uid]:not([data-uid=""])';

/** 검색어가 줄에 맞나 — 닉네임·본문(이모티콘 이름 포함)을 소문자로 비교. 순수 함수. */
export function lineMatches(line, q) {
  if (!q) return true;
  const nick = line.dataset.nick || '';
  const text = line.querySelector('.text, .ev-body');
  // 한 낱말은 예전처럼 따로따로(닉네임·본문·이모티콘 이름), 여러 낱말은 모두 합친 글에서 낱말마다(80차, matchesQuery)
  if (!/\s/.test(q)) {
    if (nick.toLowerCase().includes(q)) return true;
    if (!text) return false;
    if (text.textContent.toLowerCase().includes(q)) return true;
    for (const img of text.querySelectorAll('img.emoji')) if ((img.alt || '').toLowerCase().includes(q)) return true;
    return false;
  }
  let hay = `${nick} ${text ? text.textContent : ''}`;
  if (text) for (const img of text.querySelectorAll('img.emoji')) hay += ` ${img.alt || ''}`;
  return matchesQuery(hay, q);
}

let ids = 0;

export function installChatActions(panel) {
  const list = panel.list;
  const uid = `chat${++ids}`;

  // ── 동작 막대 ──
  const bar = document.createElement('div');
  bar.className = 'chat-actions';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '메시지 동작');
  bar.innerHTML = `
    <button type="button" class="ca-btn" data-ca="reply" title="답장 (@멘션)" aria-label="답장">${ICON.reply}</button>
    <button type="button" class="ca-btn" data-ca="copy" title="메시지 복사" aria-label="메시지 복사">${ICON.copy}</button>
    <button type="button" class="ca-btn" data-ca="more" title="더보기" aria-label="더보기">${ICON.more}</button>`;
  const replyBtn = bar.querySelector('[data-ca="reply"]');
  let barLine = null;

  // 답장 단추 — 보낼 수 있는지는 붙일 때만 보면, 같은 줄에 머무는 동안 연결이 끊기거나 다시 이어져도 옛 상태가 남았다
  // (끊겼는데 눌러지고 '보낼 수 없습니다' 토스트, 이어졌는데 꺼진 채). 같은 줄 위 호버에서도 다시 맞춘다.
  const syncReply = (line) => {
    const off = panel.input.disabled || Boolean(panel.input.dataset.commandOnly); // [82차] 명령 전용 입력도 답장은 못 한다
    // [55차 B] 바뀐 값만 쓴다 — 같은 줄 안에서 닉네임·본문을 지날 때마다(mouseover) 두 속성을 다시 썼다
    if (replyBtn.disabled !== off) replyBtn.disabled = off;
    const title = off ? '지금은 채팅을 보낼 수 없습니다' : `@${line.dataset.nick || ''} 에게 답장`;
    if (replyBtn.title !== title) replyBtn.title = title;
  };
  const attach = (line) => {
    if (line === barLine && (!line || bar.parentNode === line)) { if (line) syncReply(line); return; }
    barLine = line;
    if (!line) { bar.remove(); return; }
    const own = line.classList.contains('own');
    replyBtn.hidden = own;
    syncReply(line);
    bar.classList.toggle('on-left', own);
    // [56차 1204-C04] 목록 맨 위에 닿은 줄이면 막대를 줄 안쪽으로(.inside) — 위로 35%(약 10.5px) 올라가 스크롤 경계에 잘렸다.
    //   DOM 첫 줄만 빼던 CSS 는 스크롤로 중간 줄이 맨 위에 오거나 검색으로 앞줄이 숨은 경우를 놓쳤다. 줄을 바꿀 때만 잰다(호버·고르기).
    bar.classList.toggle('inside', line.getBoundingClientRect().top - list.getBoundingClientRect().top < 11);
    line.append(bar);
  };
  panel.detachActions = () => attach(null);
  // 보내기 가능 상태가 바뀌면(연결·로그인·제한) 붙어 있는 막대의 답장 단추도 곧바로
  panel.inputHooks?.push(() => { if (barLine && bar.parentNode === barLine) syncReply(barLine); });

  list.addEventListener('mouseover', (e) => {
    if (e.target === bar || bar.contains(e.target)) return;
    const line = e.target.closest(ACTIONABLE);
    if (line && list.contains(line)) attach(line);
  });
  list.addEventListener('mouseleave', () => { if (!cur) attach(null); else attach(cur); });

  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ca]');
    const line = barLine;
    if (!b || !line) return;
    e.stopPropagation();
    if (b.dataset.ca === 'reply') panel.mention(line.dataset.nick || '');
    else if (b.dataset.ca === 'copy') panel.copyLine(line);
    else if (b.dataset.ca === 'more') {
      const r = b.getBoundingClientRect();
      panel.openLineMenu(line, r.left, r.bottom + 4);
    }
  });
  // 막대 위 더블 클릭이 프로필을 열지 않게
  bar.addEventListener('dblclick', (e) => e.stopPropagation());

  // ── 키보드로 줄 고르기 ──
  list.tabIndex = 0;
  list.setAttribute('role', 'log');
  // 붐비는 채팅을 줄마다 읽어 주면 화면 읽기가 묻힌다 — 자동 낭독은 끄고, 고른 줄만 읽힌다.
  list.setAttribute('aria-live', 'off');
  list.setAttribute('aria-label', '채팅 메시지 — 화살표로 메시지를 고를 수 있습니다');
  let cur = null;
  const select = (line) => {
    if (cur && cur !== line) { cur.classList.remove('kb-cur'); cur.removeAttribute('id'); }
    cur = line && line.isConnected ? line : null;
    if (!cur) { list.removeAttribute('aria-activedescendant'); attach(null); return; }
    cur.classList.add('kb-cur');
    if (!cur.id) cur.id = `${uid}-cur`;
    list.setAttribute('aria-activedescendant', cur.id);
    cur.scrollIntoView({ block: 'nearest' });
    attach(cur);
  };
  panel.clearLineSelection = () => select(null);
  /** 줄 고르기(후원 목록에서 그 줄로 옮길 때 — donation-list.js). */
  panel.selectLine = (line) => select(line && line.matches(ACTIONABLE) ? line : null);
  const visibleLines = () => [...list.querySelectorAll(ACTIONABLE)].filter((l) => l.offsetParent !== null);
  list.addEventListener('keydown', (e) => {
    if (e.target !== list) return; // 막대 버튼 위 키는 버튼 몫
    const keys = ['ArrowUp', 'ArrowDown', 'Home', 'End'];
    if (keys.includes(e.key)) {
      const lines = visibleLines();
      if (!lines.length) return;
      e.preventDefault();
      let i = cur ? lines.indexOf(cur) : -1;
      if (e.key === 'Home') i = 0;
      else if (e.key === 'End') i = lines.length - 1;
      else if (i < 0) i = lines.length - 1; // 처음엔 가장 최근 줄부터
      else i = Math.max(0, Math.min(lines.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
      // [79차] 지난 줄을 고르면 바닥 따라가기를 멈추고 그 자리에 머문다(검색 짚기 step 과 같게) — 예전엔 고른 줄이 화면 안이면
      // 스크롤이 없어 따라가기가 켜진 채라, 붐비는 채팅에서 고른 줄이 위로 밀려 나가 줄 상한에 잘리고 고르기가 풀렸다.
      // 맨 끝 줄(End·마지막 줄로 ↓)을 고르면 다시 따라간다.
      if (i < lines.length - 1) {
        panel.endHoverPause?.(false);
        panel.follower.stuck = false;
        panel.follower.touchedAt = performance.now();
        select(lines[i]);
        panel.follower.hold();
        panel.renderJump?.();
      } else {
        select(lines[i]);
        if (!panel.follower.stuck) panel.scrollToBottom?.();
      }
      return;
    }
    if (!cur || !cur.isConnected) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      const anchor = cur.querySelector('.nick, .chat-avatar');
      if (anchor) anchor.click();
    } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const r = cur.getBoundingClientRect();
      panel.openLineMenu(cur, r.left + 24, r.top + Math.min(r.height, 28));
    } else if (e.key === 'Escape') {
      e.preventDefault();
      select(null);
    }
  });
  list.addEventListener('blur', (e) => { if (!list.contains(e.relatedTarget) && !e.relatedTarget?.closest?.('.ctx-menu, .user-pop')) select(null); });

  // ── 검색 ──
  const searchBtn = document.createElement('button');
  searchBtn.className = 'icon-btn chat-hbtn';
  searchBtn.dataset.chatSearch = '';
  searchBtn.title = '채팅 검색';
  searchBtn.setAttribute('aria-label', '채팅 검색');
  searchBtn.innerHTML = ICON.search;
  panel.header.querySelector('.chat-tools-inner').prepend(searchBtn);

  const box = document.createElement('div');
  box.className = 'chat-search';
  box.hidden = true;
  box.innerHTML = `<span class="cs-icon" aria-hidden="true">${ICON.search}</span>
    <input type="search" class="cs-input" placeholder="닉네임·내용 찾기" aria-label="채팅 검색" title="Enter — 지난 결과로 · ⇧Enter — 다음 결과로" autocomplete="off" spellcheck="false">
    <span class="cs-count" aria-live="polite"></span>
    <button type="button" class="icon-btn cs-close" title="검색 닫기" aria-label="검색 닫기">${ICON.close}</button>`;
  panel.soloBar.after(box);
  const input = box.querySelector('.cs-input');
  const count = box.querySelector('.cs-count');
  // 맞는 줄이 없을 때 목록 위 안내 — 예전엔 빈 목록과 '없음' 세 글자뿐이라 채팅이 끊긴 것처럼 보였다.
  const empty = document.createElement('div');
  empty.className = 'chat-search-empty';
  empty.hidden = true;
  list.before(empty);
  panel.searchQuery = '';

  const mark = (lines) => {
    const q = panel.searchQuery;
    for (const l of lines) {
      if (!l.classList.contains('chat-line') || l.classList.contains('system')) continue;
      const ok = lineMatches(l, q);
      l.classList.toggle('search-match', ok);
      if (ok) markQueryTerms(l, q); else unmarkQueryTerms(l); // [81차] 맞은 글자만 칠한다
    }
  };
  // (감사 0725-C04) 값이 다를 때만 쓴다 — 검색 중 새 줄마다 부르는데, 같은 글을 다시 쓰면 aria-live 가 같은 수를 또 읽고
  //   hidden 을 다시 쓰면 속성 변경으로 스타일 무효화가 났다.
  const setText = (el, t) => { if (el.textContent !== t) el.textContent = t; };
  const setHid = (el, h) => { if (el.hidden !== h) el.hidden = h; };
  // [74차] Enter 로 짚은 줄 — 짚은 동안은 건수 대신 'j / 보이는 수'를 지킨다. 예전엔 새 채팅이 올 때마다(밀리초 안에) 'N개'로
  //   덮였고, 이 사람만 보기로 숨은 줄까지 센 총수와 짚기 차례가 서로 달랐다.
  let stepCur = null;
  const visibleHits = () => [...list.querySelectorAll('.chat-line.search-match')].filter((l) => l.offsetParent !== null);
  // [79차] 건수는 사용자가 검색어를 바꾸거나 짚을 때만 읽어 준다 — 예전엔 검색 중 맞는 새 줄이 올 때마다 '13개'·'14개'가 바뀌어
  //   화면 읽기가 쉼 없이 읽었다. 흐르는 동안의 갱신은 aria-live 를 끈 채 쓴다(화면 숫자는 그대로 바뀐다).
  let speak = false;
  const renderCount = () => {
    const live = speak ? 'polite' : 'off';
    speak = false;
    if (count.getAttribute('aria-live') !== live) count.setAttribute('aria-live', live);
    if (!panel.searchQuery) { setText(count, ''); setHid(empty, true); return; }
    const n = list.querySelectorAll('.chat-line.search-match').length;
    if (stepCur && stepCur === cur && stepCur.isConnected && stepCur.classList.contains('search-match')) {
      const hits = visibleHits();
      const j = hits.indexOf(stepCur);
      if (j >= 0) { setText(count, `${j + 1} / ${hits.length}`); setHid(empty, true); return; }
    }
    stepCur = null;
    setText(count, n ? `${n}개` : '없음');
    setHid(empty, n > 0);
    if (!n) setText(empty, `‘${input.value.trim()}’와 맞는 채팅이 아직 없습니다 — 새로 오는 채팅도 찾아 보여 줍니다`);
  };
  let debounce = 0;
  const run = (pre = null) => {
    const q = input.value.trim().toLowerCase();
    if (q !== panel.searchQuery) stepCur = null;
    const following = panel.follower.stuck && panel.follower.enabled();
    // [80차] 올려 읽는 중에 검색어를 바꾸거나 닫으면 숨었던 줄이 한꺼번에 돌아와(또는 빠져) 보던 줄이 화면 밖으로 튀었다 —
    //   고른 줄(Enter 로 짚은 결과), 없으면 바뀐 뒤에도 보일 첫 줄을 그 자리에 둔다. 바닥을 따라가는 중이면 바닥으로.
    const anchor = following ? null : (pre || searchAnchor(list, cur, q));
    const apply = () => {
      panel.searchQuery = q;
      list.classList.toggle('searching', Boolean(q));
      if (q) mark(list.children);
      else for (const l of list.querySelectorAll('.search-match')) { l.classList.remove('search-match'); unmarkQueryTerms(l); }
    };
    apply();
    // keepViewWhile 은 바닥 근처면 건너뛴다 — 걸러진 짧은 목록은 대개 바닥이라, 따라가지 않을 때는 바닥이어도 맞춘다
    if (anchor && anchor.el.isConnected && anchor.el.offsetParent !== null) {
      const d = anchor.el.getBoundingClientRect().top - anchor.y; // 화면에서의 자리 — 검색칸이 닫혀 목록이 올라가도 그 줄은 그대로
      if (Math.abs(d) > 0.5) { list.scrollTop += d; panel.follower.hold(); }
    }
    speak = true;
    renderCount();
    if (cur && cur.offsetParent === null) select(null);
    // [54차 B] 자동 스크롤을 껐으면 검색을 바꾸거나 닫아도 바닥으로 옮기지 않는다(바닥에 닿아 stuck 이어도)
    if (following) panel.follower.snap();
  };
  input.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(run, 120); });
  // [74차] Enter 로 짚은 줄은 초점이 검색 칸에만 있어, 목록 blur 정리가 오지 않았다 — 검색을 닫거나 입력창으로 옮겨도 줄이 골라진
  //   채 남고 동작 막대가 그 줄에 붙어 다녔다. 목록·검색 칸 밖으로 나가면 짚은 줄을 푼다(Esc·✕ 는 목록으로 가니 그대로 둔다).
  input.addEventListener('blur', (e) => {
    const to = e.relatedTarget;
    if (stepCur && cur === stepCur && !(to && (list.contains(to) || box.contains(to)))) { stepCur = null; select(null); renderCount(); }
  });
  const step = (dir) => {
    const hits = visibleHits();
    if (!hits.length) return;
    const i = hits.indexOf(cur);
    const j = i < 0 ? (dir < 0 ? hits.length - 1 : 0) : (i + dir + hits.length) % hits.length;
    panel.endHoverPause?.(false);
    panel.follower.stuck = false;
    panel.follower.touchedAt = performance.now();
    select(hits[j]);
    stepCur = hits[j];
    if (count.getAttribute('aria-live') !== 'polite') count.setAttribute('aria-live', 'polite'); // 짚기는 사용자가 한 일 — 읽어 준다(79차)
    panel.follower.hold(); // 짚은 자리에 머문다(멘션 모음에서 옮길 때와 같게) — 따라가기가 바닥으로 되돌리지 않게
    panel.renderJump?.();
    setText(count, `${j + 1} / ${hits.length}`);
  };
  const open = () => {
    box.hidden = false;
    searchBtn.setAttribute('aria-pressed', 'true');
    input.focus();
    input.select();
  };
  const close = () => {
    // [80차] 기준 줄은 검색칸을 숨기기 전에 잰다 — 칸이 빠지면 목록이 그 높이만큼 올라가 보던 줄이 같이 밀렸다
    const pre = panel.follower.stuck && panel.follower.enabled() ? null : searchAnchor(list, cur, '');
    stepCur = null;
    clearTimeout(debounce);
    input.value = '';
    box.hidden = true;
    run(pre);
    panel.searchClosed?.(); // [82차] 검색에 가려졌던 새 줄을 '새 메시지'에(chat-flow)
    searchBtn.setAttribute('aria-pressed', 'false');
  };
  panel.openSearch = open;
  panel.closeSearch = close;
  panel.refreshSearch = renderCount;
  // 본문이 바뀐 줄(관리자 삭제)만 다시 맞춘다 — chat.js blind
  panel.remarkSearch = (lines) => { mark(lines); renderCount(); };
  // 예약만 된(아직 적용 전) 검색어를 버린다 — 채널을 바꿀 때(chat.js clear)
  panel.cancelSearchTyping = () => { clearTimeout(debounce); if (!panel.searchQuery) input.value = ''; };
  searchBtn.setAttribute('aria-pressed', 'false');
  searchBtn.addEventListener('click', (e) => { e.stopPropagation(); if (box.hidden) open(); else close(); });
  box.querySelector('.cs-close').addEventListener('click', () => { list.focus(); close(); });
  input.addEventListener('keydown', (e) => {
    // [73차] 한글 조합 중 Esc·Enter 는 조합만 끝낸다(예전엔 검색을 닫고 지웠다). [74차] Esc 는 앱 Esc(입력 칸 초점 빼기)로도
    //   넘기지 않는다 — 조합 중에 칸에서 초점이 빠졌다(입력창은 73차에 같은 식으로 막았다).
    if (e.isComposing || e.keyCode === 229) { if (e.key === 'Escape') e.stopPropagation(); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); list.focus(); close(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(debounce);
      // [73차] 같은 검색어로 다시 누르면 맞는 줄을 하나씩 짚는다 — Enter 는 위(지난 채팅)로, ⇧Enter 는 아래로. 예전엔 거르기만 해
      //   긴 결과에서 원하는 줄을 찾으려면 목록을 직접 굴려야 했다.
      if (panel.searchQuery && panel.searchQuery === input.value.trim().toLowerCase()) step(e.shiftKey ? 1 : -1);
      else run();
    }
  });

  // 새로 붙은 줄도 검색어로 거르고, 고른 줄이 지워졌으면 고르기를 푼다. phase 'data' — 숨은 목록에 모아 둔 줄(그리지 않음, chat.js park).
  panel.appendHooks.push((shown, _fresh, phase) => {
    if (phase === 'data') return;
    // [56차 1512-C01] 건수는 붙이기가 줄 상한 정리까지 마친 뒤 chat.js flushLinesNow 가 한 번 쓴다(refreshSearch)
    if (panel.searchQuery) mark([...list.children].slice(-shown.length - 1));
    if (cur && !cur.isConnected) select(null);
  });
  return { bar, box, searchBtn };
}

/** [80차] 검색어를 바꾸기 전, 바뀐 뒤에도 보일 기준 줄과 화면에서 잰 그 줄의 자리(y = 화면 위에서) — 고른 줄이 보이면 그 줄, 아니면 화면에 걸친
 *  첫 줄 가운데 새 검색어에도 남을 줄(시스템 줄은 검색 중에도 보인다). 따라가는 중이 아닐 때만 부른다. 못 찾으면 null. */
function searchAnchor(list, cur, q) {
  const h = list.clientHeight;
  if (!h) return null;
  const top = list.getBoundingClientRect().top;
  // 검색 중 숨는 것은 시스템 줄이 아닌 채팅 줄과 '여기까지 읽음' 줄뿐이다(app-chat-extras.css .chat-list.searching)
  const stays = (l) => {
    if (!q) return true;
    const line = l.classList.contains('chat-line');
    if (line ? l.classList.contains('system') : !l.classList.contains('read-divider')) return true;
    return line && lineMatches(l, q);
  };
  const at = (el) => { const r = el.getBoundingClientRect(); return r.bottom > top + 1 && r.top < top + h ? { el, y: r.top } : null; };
  if (cur && cur.offsetParent !== null && stays(cur)) { const a = at(cur); if (a) return a; }
  for (let c = list.firstElementChild; c; c = c.nextElementSibling) {
    if (c.offsetParent === null) continue;
    const r = c.getBoundingClientRect();
    if (r.bottom <= top + 1) continue;
    if (r.top >= top + h) break;
    if (stays(c)) return { el: c, y: r.top };
  }
  return null;
}

/** 줄 하나를 복사할 글 — "닉네임: 본문" (이모티콘은 :이름: 으로). */
export function lineCopyText(line) {
  const text = line.querySelector('.text, .ev-body');
  if (!text) return '';
  let out = '';
  for (const n of text.childNodes) {
    if (n.nodeType === 3) out += n.textContent;
    else if (n.tagName === 'IMG') out += `:${n.alt || ''}:`;
    else out += n.textContent;
  }
  return out.trim();
}

