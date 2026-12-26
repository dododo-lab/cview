// 채팅 닉네임 말풍선 — 닉네임(또는 아바타)을 누르면 그 사람 옆에 뜬다(CHT-25).
// 치지직이 주는 것: 프로필 카드(칭호·배지·이 채널 팔로우 날짜·구독 개월), 그 사람 채널(팔로워·방송 중·인증 마크),
// 내 팔로우 상태와 팔로우/언팔로우. 앱 쪽 기능: 이 사람 채팅만 보기·멘션·닉네임 복사·하이라이트·차단.
// - 위치는 누른 닉네임 아래(자리가 없으면 위), 꼬리가 닉네임을 가리킨다. 붐비는 채널은 줄이 1~2초 만에 밀려
//   지워지므로 말풍선은 연 자리에 머물고, 닉네임이 그 자리를 떠나면 꼬리만 감춘다(누르려던 버튼이 도망가지 않게).
// - 바깥 누르기·Esc·창 전환으로 닫는다. 열고 닫는 움직임은 motion.css 규칙(모션 줄이기면 바로)을 따른다.
import { channelSocialChanged, CHANNEL_SOCIAL_EVENT } from './channel-actions.js';
import { api, listen, Events } from './api.js';
import { esc, safeUrl, imageSrc, toast, hideWithExit, overlayHost } from './dom.js';
import { verifiedBadge } from './verified-badge.js';
import { compactCount, friendlyError } from './cards.js';
import { chatPrefs } from './chat-prefs.js';
import { armConfirm } from './confirm.js';
import { openPopover, menuKeyIndex } from './popover.js';

const ROLE_LABEL = { streamer: '스트리머', manager: '매니저', channelManager: '채널 관리자' };
// 같은 사람을 다시 누르면 바로 그리도록 잠깐 기억한다(팔로우 상태는 매번 새로 받는다).
const CARD_TTL_MS = 60_000;
const AUX_KIND = new URLSearchParams(location.search).get('w') || '';
const cardCache = new Map(); // `${chatChannelId}|${uid}` → { at, card }
// 카드에는 팔로우·로그인 상태도 들어 있다 — 다른 곳에서 팔로우를 바꾸거나 로그인·로그아웃하면 버린다. 예전엔 60초 동안
// 옛 '팔로우' 단추나 '로그인하면 팔로우'가 남았다.
// 비울 때 세대도 올린다(39차) — 비우기 전에 시작한 조회가 끝나면 옛 계정·옛 팔로우 상태를 방금 비운 캐시에 다시 넣었다.
let cardGen = 0;
function dropCards() { cardGen += 1; cardCache.clear(); }
if (typeof window !== 'undefined') window.addEventListener(CHANNEL_SOCIAL_EVENT, dropCards);
listen(Events.authChanged, dropCards).catch(() => {});

let current = null; // { pop, close }

/** 열린 말풍선을 닫는다 — panel 을 주면 그 패널에서 연 것만(다른 채널로 옮길 때·패널을 닫을 때). */
export function closeUserPop(panel = null) {
  if (current && (!panel || current.panel === panel)) current.close();
}

/** "2024-02-19 23:28:11" → "2024.02.19" */
function shortDate(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(raw || ''));
  return m ? `${m[1]}.${m[2]}.${m[3]}` : '';
}

function copy(text, label) {
  if (!text) return;
  navigator.clipboard.writeText(text).then(() => toast(`${label}을 복사했습니다`, 1000), () => toast('복사하지 못했습니다'));
}

/** 진행 중인 조회 — `${chatChannelId}|${uid}` → { gen, promise }. 응답 전에 같은 사람을 다시 열면 같은 조회를 기다린다(40차). */
const cardLoads = new Map();
let cardSeq = 0;

async function loadCard(uid, chatChannelId, fresh, retries = 2) {
  const key = `${chatChannelId || ''}|${uid}`;
  const hit = cardCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CARD_TTL_MS) return hit.card;
  const going = cardLoads.get(key);
  if (!fresh && going && going.gen === cardGen) return going.promise;
  const gen = cardGen;
  // 시작 순번 — 먼저 시작한 조회가 늦게 끝나도 뒤에 시작한 조회가 넣은 카드를 덮지 않는다(40차)
  const seq = ++cardSeq;
  const promise = (async () => {
    const card = await api.chatUserCard(uid, chatChannelId || null);
    // 기다리는 동안 로그인·팔로우가 바뀌었다 — 이 카드(팔로우·로그인·나 여부)는 옛 상태라 넣지 않고 새로 받는다
    if (gen !== cardGen) {
      if (retries > 0) return loadCard(uid, chatChannelId, true, retries - 1);
      return card;
    }
    const cur = cardCache.get(key);
    if (!cur || !(cur.seq > seq)) {
      cardCache.set(key, { at: Date.now(), card, seq });
      if (cardCache.size > 200) cardCache.delete(cardCache.keys().next().value);
    }
    return card;
  })();
  cardLoads.set(key, { gen, promise });
  try { return await promise; } finally { if (cardLoads.get(key)?.promise === promise) cardLoads.delete(key); }
}

/**
 * @param {import('./chat.js').ChatPanel} panel
 * @param {HTMLElement} anchor 누른 닉네임·아바타
 * @param {HTMLElement} line 그 채팅 줄(.chat-line[data-uid])
 */
export function openUserPop(panel, anchor, line) {
  const uid = line.dataset.uid;
  const nick = line.dataset.nick || '익명';
  const role = line.dataset.role || '';
  if (!uid) return;
  // 같은 사람을 다시 누르면 닫기만 한다(토글).
  if (current && current.uid === uid && current.panel === panel) { current.close(); return; }
  current?.close();
  // [55차 B] 다른 닉네임으로 바꿔 열면 앞 말풍선들의 닫는 복제는 바로 걷는다 — 새 말풍선 뒤에 남은 가장 오래된 복제가
  //   숨김 규칙(바로 뒤 형제)을 피해 퇴장이 겹쳐 보였다
  for (const g of document.querySelectorAll('.user-pop.exit-ghost')) g.remove();
  // 연 자리 — 키보드(목록 Enter)로 열었다가 Esc 로 닫으면 초점을 여기로 돌려준다. 예전엔 지운 말풍선과 함께 초점이
  // body 로 떨어져 목록을 다시 Tab 으로 찾아가야 했다.
  const opener = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;

  const pop = document.createElement('div');
  pop.className = 'user-pop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', `${nick} 정보`);
  pop.tabIndex = -1;
  pop.addEventListener('animationend', () => pop.classList.add('settled'), { once: true });
  overlayHost().append(pop);

  const badgesHtml = [...line.querySelectorAll('.badges img.badge')].map((b) => b.outerHTML).join('');
  const state = { card: null, loading: true, error: '', busy: false, avatarFailed: false };
  // 다시 그릴 때 초점 — innerHTML 을 통째로 바꿔 키보드로 '하이라이트'·'팔로우'를 누르거나 프로필이 늦게 오면 초점이
  // body 로 떨어졌다(감사 UX-H22). 초점이 있던 단추(data-up)를 기억해 다시 그린 뒤 돌려준다 — 팔로우↔언팔로우는 서로,
  // 바쁜 동안(disabled) 말풍선 자체에 둔 초점도 끝나면 그 단추로.
  let focusUp = null;
  const FOCUS_ALIAS = { follow: 'unfollow', unfollow: 'follow' };

  const render = () => {
    const active = document.activeElement;
    if (active && active !== pop && pop.contains(active) && active.dataset.up) focusUp = active.dataset.up;
    else if (active !== pop) focusUp = null;
    const c = state.card || {};
    const prof = c.profile || null;
    const ch = c.channel || null;
    const loggedIn = c.loggedIn ?? panel.isLoggedIn();
    const isSelf = Boolean(c.isSelf);
    const prefs = chatPrefs();
    const highlighted = (prefs.highlightedUsers || []).includes(uid);
    const solo = panel.soloUid === uid;
    const name = (prof && prof.nickname) || nick;
    const img = state.avatarFailed ? '' : safeUrl((prof && prof.profileImageUrl) || (ch && ch.channelImageUrl) || '');
    const initial = esc(Array.from(name)[0] || '•');
    const avatar = img
      ? `<img class="up-avatar" src="${esc(imageSrc(img, 'avatar'))}" alt="" referrerpolicy="no-referrer" decoding="async">`
      : `<span class="up-avatar up-avatar-text" aria-hidden="true">${initial}</span>`;
    const mark = verifiedBadge(prof ? prof.verifiedBadge : ch, 'sm');
    const titleText = (prof && prof.titleName) || ROLE_LABEL[role] || '';
    const titleColor = prof && /^#[0-9a-f]{3,8}$/i.test(prof.titleColor || '') ? ` style="--up-title:${prof.titleColor}"` : '';
    const title = titleText ? `<span class="up-title"${titleColor}>${esc(titleText)}</span>` : '';
    // 배지 — 카드 배지(설명 툴팁)가 오면 그것을, 아니면 채팅 줄의 배지 그림을 그대로.
    const cardBadges = prof && prof.badges && prof.badges.length
      ? prof.badges.slice(0, 10).map((b) => {
        const u = safeUrl(b.imageUrl);
        if (!u) return '';
        const tip = [b.title, b.description].filter(Boolean).join(' — ');
        return `<img class="up-badge${b.active ? ' on' : ''}" src="${esc(imageSrc(u, 'static'))}" alt="${esc(b.title || '')}" title="${esc(tip)}" referrerpolicy="no-referrer" decoding="async">`;
      }).join('')
      : badgesHtml;
    const facts = [];
    if (ch) facts.push(`팔로워 ${esc(compactCount(ch.followerCount || 0))}명`);
    if (ch && ch.openLive) facts.push('<span class="up-live">방송 중</span>');
    const since = prof && shortDate(prof.followDate);
    if (since) facts.push(`${since}부터 팔로우`);
    if (prof && prof.subscriptionMonths) facts.push(`<span class="up-sub">구독 ${esc(String(prof.subscriptionMonths))}개월</span>`);
    let factLine = facts.join('<i aria-hidden="true">·</i>');
    if (!factLine) factLine = state.loading ? '불러오는 중…' : (esc(state.error) || (ch ? '' : '채널을 만들지 않은 사용자'));

    // 팔로우 — 로그인했고, 내가 아니고, 채널이 있을 때만. 상태를 모르면(응답에 없음) 팔로우 버튼으로.
    let followBtn = '';
    if (ch && !isSelf) {
      if (!loggedIn) followBtn = '<button class="up-btn" data-up="login" title="로그인하면 팔로우할 수 있어요">팔로우</button>';
      else if (c.following) followBtn = `<button class="up-btn up-following" data-up="unfollow" title="눌러서 팔로우 끊기"${state.busy ? ' disabled' : ''}><span class="up-on">팔로잉</span><span class="up-off">언팔로우</span></button>`;
      else followBtn = `<button class="up-btn primary" data-up="follow"${state.busy ? ' disabled' : ''}>팔로우</button>`;
    }
    const canChat = !panel.input.disabled;
    // 이 화면(패널 목록)에 남은 이 사람 채팅 수 — '최근 메시지'를 누르기 전에 얼마나 있는지 보인다.
    const said = panel.list.querySelectorAll(`.chat-line[data-uid="${CSS.escape(uid)}"]`).length;
    const isHere = ch && panel.channelId === ch.channelId;
    // [56차 1529-CSS03] 내용은 안쪽 본문(.up-body)에 — 스크롤을 본문이 맡아 꼬리(::after)가 말풍선 경계에 잘리지 않는다
    pop.innerHTML = `<div class="up-body">
      <div class="up-head">
        ${avatar}
        <div class="up-who">
          <div class="up-name"><b>${esc(name)}</b>${mark}</div>
          <div class="up-sub-line">${title}<span class="up-badges">${cardBadges}</span></div>
        </div>
      </div>
      <div class="up-facts${state.loading && !facts.length ? ' loading' : ''}">${factLine}</div>
      <div class="up-main">
        ${ch ? `<button class="up-btn" data-up="channel">채널 보기</button>` : ''}
        ${ch && ch.openLive && !isHere ? '<button class="up-btn" data-up="watch">방송 보기</button>' : ''}
        ${followBtn}
      </div>
      <div class="up-list" role="menu">
        <button class="up-item${solo ? ' on' : ''}" role="menuitemcheckbox" aria-checked="${solo}" data-up="solo">${solo ? '모든 채팅 보기' : '이 사람 채팅만 보기'}</button>
        <button class="up-item" role="menuitem" data-up="mention"${canChat ? '' : ' disabled title="지금은 채팅을 보낼 수 없습니다"'}>@${esc(nick)} 멘션</button>
        <button class="up-item" role="menuitem" data-up="copy">닉네임 복사</button>
        <button class="up-item" role="menuitem" data-up="recent">이 화면의 최근 메시지${said ? `<span class="up-count">${said}개</span>` : ''}</button>
        <button class="up-item" role="menuitemcheckbox" aria-checked="${highlighted}" data-up="highlight">${highlighted ? '하이라이트 해제' : '하이라이트'}</button>
        ${ch ? '<button class="up-item" role="menuitem" data-up="open">치지직에서 열기</button>' : ''}
        ${isSelf ? '' : '<button class="up-item danger" role="menuitem" data-up="block">채팅 숨기기(차단)</button>'}
      </div></div>`;
    if (focusUp) {
      const pick = (v) => (v ? pop.querySelector(`[data-up="${v}"]:not(:disabled)`) : null);
      const target = pick(focusUp) || pick(FOCUS_ALIAS[focusUp]);
      if (target) target.focus({ preventScroll: true });
      else if (pop.contains(document.activeElement) || document.activeElement === document.body) pop.focus({ preventScroll: true });
    }
    place();
  };

  // 연 순간의 닉네임 자리 — 말풍선은 이 자리를 기준으로 놓는다.
  let a = anchor.getBoundingClientRect();
  const place = () => {
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    const gap = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const below = a.bottom + gap + h <= vh - 8 || a.top - gap - h < 8;
    const top = below ? Math.min(a.bottom + gap, vh - h - 8) : a.top - gap - h;
    const left = Math.max(8, Math.min(a.left - 14, vw - w - 8));
    const cx = a.left + Math.min(a.width, 60) / 2;
    pop.dataset.side = below ? 'bottom' : 'top';
    pop.style.setProperty('--tail', `${Math.round(Math.max(16, Math.min(w - 16, cx - left)))}px`);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(Math.max(8, top))}px`;
  };
  // 닉네임이 연 자리를 떠났나(흘러감·지워짐·목록 밖) — 떠나면 꼬리를 감춘다.
  const track = () => {
    // [55차 B] 닉네임 줄이 지워졌으면(줄 상한) 목록을 재지 않는다 — 열린 동안 새 줄·스크롤마다 목록 사각형을 읽었다
    if (!anchor.isConnected) { pop.classList.add('detached'); return; }
    const now = anchor.getBoundingClientRect();
    const box = panel.list.getBoundingClientRect();
    const here = now && now.height > 0 && Math.abs(now.top - a.top) < 2 && Math.abs(now.left - a.left) < 2
      && now.bottom > box.top && now.top < box.bottom;
    pop.classList.toggle('detached', !here);
  };

  // 보이면 다음 프레임, 창이 숨어 rAF 가 멈춰도 타이머로(chat.js flushLines 와 같은 방식).
  let raf = 0;
  let timer = 0;
  const run = () => { cancelAnimationFrame(raf); clearTimeout(timer); raf = 0; timer = 0; track(); };
  const schedule = () => {
    if (raf || timer) return;
    raf = requestAnimationFrame(run);
    timer = setTimeout(run, 150);
  };
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close(true);
  };
  // 메뉴(role=menu) 키보드 — ↑/↓ 로 항목 사이를(끝에서 처음으로 돈다), Home/End 로 처음·끝. 말풍선 자체에 초점이 있으면
  // ↓ 는 첫 항목, ↑ 는 마지막 항목. 예전엔 role=menu 인데 화살표가 먹지 않아 Tab 으로 하나씩 지나야 했다.
  pop.addEventListener('keydown', (e) => {
    // Tab 으로 말풍선 밖으로 나가면 닫고 연 자리로 돌아간다 — 말풍선은 body 끝에 붙어 있어, 예전엔 마지막 항목에서 Tab 을
    // 누르면 초점이 문서 밖(주소창 쪽)으로 빠지고 말풍선은 연 채 남았다. 연 자리(목록)로 초점을 먼저 돌려 기본 Tab 이
    // 그 다음 요소로 가게 한다(읽기 폭 메뉴와 같은 규칙).
    if (e.key === 'Tab' && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const stops = [...pop.querySelectorAll('button:not(:disabled)')];
      const at = document.activeElement;
      const leaving = !stops.length || (e.shiftKey ? at === stops[0] || at === pop : at === stops[stops.length - 1]);
      if (leaving) close(true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || e.altKey || e.metaKey || e.ctrlKey) return;
    const items = [...pop.querySelectorAll('.up-list .up-item:not(:disabled)')];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    if (i < 0 && document.activeElement !== pop) return; // 위쪽 단추(채널 보기·팔로우)에선 화살표를 쓰지 않는다
    e.preventDefault();
    items[/** @type {number} */ (menuKeyIndex(e.key, i, items.length))].focus({ preventScroll: true });
  });
  // 프로필 사진이 깨지면(지운 사진·만료 주소) 첫 글자로 — 예전엔 깨진 그림 표시가 남았다. error 는 버블되지 않아 잡는 단계로.
  pop.addEventListener('error', (e) => {
    if (!(e.target instanceof HTMLImageElement) || !e.target.classList.contains('up-avatar') || state.avatarFailed) return;
    state.avatarFailed = true;
    if (current && current.pop === pop) render();
  }, true);
  // 새 줄이 붙어 목록이 흐르면(scroll·줄 추가) 닉네임이 자리를 지키는지만 본다. 창 크기가 바뀌면 화면 안으로 다시 놓는다.
  // 창 크기가 바뀌면 목록이 다시 배치돼 닉네임 자리도 옮겨 간다 — 닉네임이 아직 목록 안에 보이면 그 새 자리를 기준으로
  // 다시 놓는다. 예전엔 연 순간의 자리에 그대로 놓아, 창을 줄이면 말풍선이 엉뚱한 곳(닉네임과 떨어진 곳)에 남고 꼬리도 사라졌다.
  const onResize = () => {
    const now = anchor.isConnected ? anchor.getBoundingClientRect() : null;
    const box = panel.list.getBoundingClientRect();
    if (now && now.height > 0 && now.bottom > box.top && now.top < box.bottom) a = now;
    place();
    track();
  };
  const mo = new MutationObserver(schedule);
  // 말풍선은 body 에 붙어 화면 이동(navigateTo — 앞 화면에 hidden)을 따라가지 않는다 — 연 패널이 숨은 화면 안으로 들어가면 닫는다(40차).
  // 예전엔 시트를 열 때만 닫아, 다른 화면으로 가도 말풍선이 새 화면 위에 남고 Esc 를 가로챘다. hidden 속성 바뀜만 본다(드물다).
  const away = new MutationObserver(() => { if (!panel.list.isConnected || panel.list.closest('[hidden]')) close(); });
  /** @param {boolean} [restore] 연 자리로 초점을 돌려준다(Esc·말풍선 안에서 고른 동작) — 초점이 말풍선 안이나 body 일 때만. */
  function close(restore = false) {
    if (!current || current.pop !== pop) return;
    current = null;
    const at = document.activeElement;
    const lost = !at || at === document.body || pop.contains(at);
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    handle.close(); // 열린 동안의 리스너·관찰자를 모두 뗀다(popover.js)
    anchor.classList.remove('up-anchor');
    // 닫는 움직임은 hideWithExit 의 복제가 맡는다(모션 줄이기면 바로 사라짐).
    hideWithExit(pop);
    setTimeout(() => pop.remove(), 0);
    if (restore && lost) {
      const back = opener && opener.isConnected && !opener.disabled ? opener : (anchor.isConnected ? panel.list : null);
      back?.focus({ preventScroll: true });
    }
  }
  // 바깥 누름(말풍선·닉네임 밖 — 같은 틱에 닫히면 늦게 붙는 리스너가 남지 않게 열려 있을 때만 단다)·전체 화면 바뀜·창 blur 는
  // 닫는다. 그 밖의 리스너·관찰자도 handle 에 맡겨 close() 한 번에 뗀다(popover.js). aria-expanded 는 쓰지 않는다(닉네임은 단추가 아니다).
  const handle = openPopover(pop, { anchor, expanded: false, fullscreen: true, blur: true, onDismiss: () => close(), onClose: () => {} });
  current = { pop, uid, panel, close };
  anchor.classList.add('up-anchor');
  handle.listen(document, 'keydown', onKey, true);
  handle.listen(window, 'resize', onResize);
  handle.listen(panel.list, 'scroll', schedule, { passive: true });
  mo.observe(panel.list, { childList: true });
  away.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
  handle.onCleanup(() => { mo.disconnect(); away.disconnect(); });

  const act = async (what) => {
    const c = state.card || {};
    const ch = c.channel;
    switch (what) {
      case 'channel':
        close();
        if (AUX_KIND === 'chat' || AUX_KIND === 'multichat') {
          api.trayControl({ kind: 'open-route', route: 'channel', params: { channelId: ch.channelId } }).catch((e) => toast(friendlyError(e)));
        } else {
          window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: ch.channelId } }));
        }
        break;
      case 'watch': close(); window.dispatchEvent(new CustomEvent('cview:play', { detail: { channelId: ch.channelId } })); break;
      case 'open': close(); api.openExternal(`https://chzzk.naver.com/${encodeURIComponent(ch.channelId)}`).catch((e) => toast(friendlyError(e))); break;
      case 'login': close(); if (panel.onLogin) panel.onLogin(); else window.dispatchEvent(new Event('cview:login')); break;
      case 'follow':
      case 'unfollow': {
        const on = what === 'follow';
        state.busy = true;
        render();
        try {
          await api.channelFollow(ch.channelId, on);
          channelSocialChanged(ch.channelId, { following: on }); // 시청 상단 바의 팔로우 단추도 따라간다
          state.card = { ...c, following: on, channel: { ...ch, followerCount: Math.max(0, (ch.followerCount || 0) + (on ? 1 : -1)) } };
          cardCache.delete(`${panel.chatChannelId || ''}|${uid}`);
          toast(on ? `${ch.channelName}을(를) 팔로우했습니다` : `${ch.channelName} 팔로우를 끊었습니다`, 1500); // [69차] 채널 화면과 같은 문구
        } catch (e) {
          toast(`팔로우를 바꾸지 못했습니다 — ${friendlyError(e)}`);
        }
        state.busy = false;
        if (current && current.pop === pop) render();
        break;
      }
      case 'solo': panel.setSolo(panel.soloUid === uid ? null : uid, nick); close(true); break;
      case 'mention': close(); panel.mention(nick); break;
      case 'copy': copy(nick, '닉네임'); close(true); break;
      case 'recent': close(true); panel.showProfile(uid, nick); break;
      case 'highlight': panel.toggleHighlight(uid, nick); render(); break;
      case 'block': close(true); panel.block(uid, nick); break;
      default: break;
    }
  };
  pop.addEventListener('click', (e) => {
    const b = e.target.closest('[data-up]');
    if (!b || b.disabled) return;
    // 팔로우 끊기는 두 번 눌러 확인 — 다시 팔로우하면 치지직 팔로우 시작일이 새로 매겨진다(docs/UI_CONFIRM_RULES.md, 감사 UX-M11)
    if (b.dataset.up === 'unfollow' && !armConfirm(b, { armedLabel: '한 번 더 누르면 끊습니다', what: '팔로우' })) return;
    act(b.dataset.up);
  });

  render();
  pop.focus({ preventScroll: true });
  loadCard(uid, panel.chatChannelId, false)
    .then((card) => { state.card = card; })
    .catch((e) => { state.error = (e && e.message) || '정보를 불러오지 못했습니다'; })
    .finally(() => {
      state.loading = false;
      if (current && current.pop === pop) render();
    });
}
