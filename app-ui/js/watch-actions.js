// 단독 시청 두 표면이 함께 쓰는 위 막대·⋯ 메뉴 조각.
//   - 라이브 단독 보기: ml-watch.js(WatchTools) + ml-pane-controls.js(PaneControls) — data-mw·ml-wt-*·ml-menu-*
//   - 예전 시청 화면(보조 플레이어 창·칸이 가득 찼을 때): viewer-topbar.js(ViewerTopBar) — data-vt·vt-*
// 같은 동작을 양쪽에 두 번 고치지 않게 응원·채널 묶음 마크업, ⋯ 메뉴 항목 순서, 팔로우·즐겨찾기 상태와 단추 그리기,
// 응원 센터·링크·치지직 열기, 화질·지연 배지, 단축키 표시를 여기 둔다. 표면마다 다른 것(클래스 접두사·data 속성·대상 채널·
// 멀티라이브 수신자 전환)은 인자·콜백으로 받는다. 클래스·aria 이름·DOM 짜임은 두 표면의 예전 마크업 그대로다(UI 검사 셀렉터).
// 이 모듈은 viewer-controls.js 를 가져오지 않는다 — viewer-controls 가 아이콘을 여기서 가져가므로 순환 가져오기가 생긴다.
import { CHANNEL_ICON, CHANNEL_SOCIAL_EVENT, loadChannelSocial, setFollow, confirmUnfollow, setFavorite, copyLiveLink, openOnChzzk } from './channel-actions.js';
import { SUPPORT_ICON, commerceEnabled, giftEnabled } from './support.js';
import { openSupportHub } from './support-hub-lazy.js';
import { currentBindings, bindingLabel } from './shortcuts.js';
import { kbd } from './platform.js';
import { toast } from './dom.js';

/** 두 표면 공용 아이콘 — 아래 막대(스크린샷·북마크·영상+채팅 전체 화면)와 위 막대·⋯ 메뉴. */
export const WATCH_ICON = {
  camera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>',
  record: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M6 3h12v18l-6-4-6 4z"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>',
  chatFull: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M15 20h5v-5"/><path d="M14 9h4M14 12h4"/></svg>',
  fullscreenExit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>',
  popout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="13" height="13" rx="2"/><path d="M10 4h10v10M20 4l-8 8"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5.5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="18.5" cy="12" r="1.8"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 7.6v.2"/></svg>',
  retry: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11.5a8 8 0 1 0-2.4 5.9"/><path d="M20 4.5v7h-7"/></svg>',
  pip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="11" width="7" height="6" rx="1" fill="currentColor" stroke="none"/></svg>',
  stats: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 20V11M12 20V4M19 20v-6"/></svg>',
  sleep: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
};

/**
 * 위 막대의 응원(후원·구독) | 채널(팔로우·즐겨찾기·링크 복사) 묶음 — 그 뒤 '보기' 묶음·⋯·닫기는 표면마다 다르다.
 * @param {{ attr: string, cls: string, iconBtn: string, only?: string, supportSep?: string, followTitle?: boolean }} o
 *   attr: 'data-vt' | 'data-mw', cls: 클래스 접두사('vt' | 'ml-wt'), iconBtn: 아이콘 단추 클래스('icon-btn' | 'ml-pane-btn'),
 *   only: 묶음·구분선에 덧붙일 클래스(' ml-watch-only'), supportSep: 응원 뒤 구분선에 덧붙일 클래스, followTitle: 팔로우 단추 첫 title
 */
export function supportChannelGroupsHtml({ attr, cls, iconBtn, only = '', supportSep = '', followTitle = false }) {
  const ico = (svg) => `<span class="${cls}-ico">${svg}</span>`;
  const text = (t) => `<span class="${cls}-label">${t}</span>`;
  const supportBlock = commerceEnabled() ? `
      <div class="${cls}-group ${cls}-support${only}" role="group" aria-label="응원">
        <button class="${cls}-support-btn is-donate" ${attr}="donate" title="치즈·영상·미션 후원" aria-label="후원">${ico(SUPPORT_ICON.cheese)}${text('후원')}</button>
        <button class="${cls}-support-btn is-sub" ${attr}="subscribe" title="구독" aria-label="구독">${ico(SUPPORT_ICON.subscribe)}${text('구독')}</button>
      </div>
      <span class="${cls}-sep${supportSep}${only}" aria-hidden="true"></span>` : '';
  return `${supportBlock}
      <div class="${cls}-group${only}" role="group" aria-label="채널">
        <button class="${cls}-follow" ${attr}="follow"${followTitle ? ' title="팔로우"' : ''} hidden>${ico(CHANNEL_ICON.follow)}${text('팔로우')}</button>
        <button class="${iconBtn}" ${attr}="fav" aria-pressed="false" title="즐겨찾기에 추가" aria-label="즐겨찾기">${CHANNEL_ICON.star}</button>
        <button class="${iconBtn}" ${attr}="copy" title="방송 링크 복사" aria-label="방송 링크 복사">${CHANNEL_ICON.link}</button>
      </div>`;
}

/**
 * ⋯ 메뉴 — 채널 / 방송 / 보기 묶음의 항목과 순서(두 표면 같음). 항목·제목·구분선 마크업은 표면이 그린다.
 * narrow 항목은 위 막대 단추와 같은 동작이라 위 막대가 접혔을 때(좁은 무대·패인)만 보인다(CSS).
 * @param {{
 *   item: (id: string, icon: string, label: string, o: { narrow: boolean, key: string, attrs: string }) => string,
 *   label: (text: string) => string, sep: string,
 *   slot?: Record<string, string>, attrs?: Record<string, string>,
 *   multi?: boolean, popout?: boolean, stats?: boolean, record?: boolean, sleepText: string,
 * }} o — slot: 표면이 직접 그리는 항목(라이브 단독 보기의 패인 공용 '채널 정보'·'다시 연결'·'PiP', '보기' 맨 앞에 더할 view), attrs: 항목에 덧붙일 속성
 */
export function watchMenuItemsHtml({ item, label, sep, slot = {}, attrs = {}, multi = true, popout = true, stats = false, record = false, sleepText }) {
  const I = WATCH_ICON;
  const it = (id, icon, text, { narrow = false, key = '', extra = '' } = {}) => slot[id] ?? item(id, icon, text, { narrow, key, attrs: extra + (attrs[id] || '') });
  return [
    label('채널'),
    it('channel', I.info, '채널 정보'),
    it('follow', CHANNEL_ICON.follow, '팔로우', { narrow: true, extra: ' hidden' }),
    it('fav', CHANNEL_ICON.star, '즐겨찾기에 추가', { narrow: true }),
    it('copy', CHANNEL_ICON.link, '방송 링크 복사', { narrow: true }),
    it('external', CHANNEL_ICON.external, '치지직에서 열기'),
    commerceEnabled() ? it('donate', SUPPORT_ICON.cheese, '후원', { narrow: true }) : '',
    commerceEnabled() ? it('subscribe', SUPPORT_ICON.subscribe, '구독', { narrow: true }) : '',
    giftEnabled() ? it('gift', SUPPORT_ICON.gift, '구독 선물', { extra: ' aria-haspopup="dialog"' }) : '',
    multi ? it('multi', CHANNEL_ICON.multi, '멀티라이브에 추가') : '',
    sep,
    label('방송'),
    it('bookmark', I.bookmark, '북마크', { key: 'bookmark' }),
    it('shot', I.camera, '스크린샷', { key: 'screenshot' }),
    record ? it('record', I.record, '녹화 시작', { key: 'record' }) : '',
    it('retry', I.retry, '다시 연결'),
    it('sleep', I.sleep, sleepText),
    sep,
    label('보기'),
    slot.view ?? '',
    it('chatmode', I.chat, '채팅 표시 방식', { narrow: true, key: 'chat' }),
    popout ? it('popout', I.popout, '새 창으로 분리', { narrow: true, key: 'popout' }) : '',
    it('pip', I.pip, 'PiP', { key: 'pip' }),
    it('fullchat', I.chatFull, '영상+채팅 전체 화면', { key: 'fullchat' }),
    stats ? it('stats', I.stats, '재생 정보', { key: 'stats' }) : '',
  ].filter(Boolean).join('\n');
}

/**
 * ⋯ 메뉴 오른쪽 단축키(`[data-key-of]`) — 지금 바인딩(설정 › 단축키에서 바꿀 수 있는 것)과 고정 키. 바뀐 글자만 쓴다.
 * @param {Iterable<HTMLElement>} kbds
 */
export function applyMenuKeyHints(kbds) {
  const b = currentBindings();
  const label = (x) => (x && x.key ? bindingLabel(x) : '');
  const keys = {
    chat: label(b.toggleChat), pip: label(b.togglePiP), screenshot: label(b.screenshot) || kbd('⌘S'),
    bookmark: 'B', stats: 'I', popout: kbd('⌘N'), fullchat: kbd('⌃⌘F'), record: kbd('⌥⌘R'),
  };
  for (const k of kbds) {
    const text = keys[k.dataset.keyOf] || '';
    if (k.textContent !== text) k.textContent = text;
  }
}

/**
 * 지표 줄 끝의 화질·지연 배지 — 값이 바뀔 때만 쓴다(플레이어 지표·700ms 주기마다 불린다). 8초 넘게 늦으면 경고 색.
 * @param {HTMLElement} b 배지(.vt-q-badge | .ml-q-badge)
 * @param {{ height?: number, latency?: number, auto?: boolean, codec?: string }} v
 * @param {{ prefix: string, menu: string, describe: (v: object) => string }} o
 *   prefix: 'vt-q' | 'ml-q', menu: 누르면 열리는 메뉴 이름, describe: viewer-controls qualityBadgeLabel
 */
export function syncQualityBadge(b, { height = 0, latency = 0, auto = true, codec = '' } = {}, { prefix, menu, describe }) {
  const lat = Number.isFinite(latency) && latency > 0 ? Math.round(latency * 10) / 10 : 0;
  const key = `${height}|${lat}|${auto}|${codec}`;
  if (b.dataset.key === key) return;
  b.dataset.key = key;
  b.hidden = !height && !lat;
  b.querySelector(`.${prefix}-res`).textContent = height ? `${height}p` : '';
  b.querySelector(`.${prefix}-lat`).textContent = lat ? `${lat.toFixed(1)}초` : '';
  b.classList.toggle('behind', lat > 8);
  const label = describe({ height, codec, auto, latency: lat });
  b.title = `${label} — 눌러서 ${menu}`;
  b.setAttribute('aria-label', `${label}, ${menu}`);
}

/**
 * 위 막대 채널 동작 — 팔로우·즐겨찾기 상태(다른 화면에서 바꾼 것도 따라간다)와 링크 복사·치지직 열기·응원 센터.
 * 대상 채널은 표면이 콜백으로 알려 준다(라이브 단독 보기는 무대 세션, 예전 시청 화면은 viewer.live).
 */
export class WatchChannelActions {
  /**
   * @param {{
   *   target: () => { channelId: string|null, channelName?: string, imageUrl?: string, liveTitle?: string },
   *   isLoggedIn: () => boolean, onChange: () => void, multi?: boolean,
   * }} o — multi: 응원 센터를 멀티라이브 수신자 전환과 함께 연다(라이브 단독 보기)
   */
  constructor({ target, isLoggedIn, onChange, multi = false }) {
    this.target = target;
    this.isLoggedIn = isLoggedIn;
    this.onChange = onChange;
    this.multi = multi;
    this.social = null; // { following: boolean|null, favorite: boolean } — 모르면 null
    this.followBusy = false;
    this.favBusy = false;
    // 다른 화면(채널 화면·카드 메뉴·채팅 말풍선)에서 바꾼 팔로우·즐겨찾기도 따라간다.
    window.addEventListener(CHANNEL_SOCIAL_EVENT, (e) => {
      const d = e.detail || {};
      if (!this.social || d.channelId !== this.channelId) return;
      if (typeof d.following === 'boolean') this.social.following = d.following;
      if (typeof d.favorite === 'boolean') this.social.favorite = d.favorite;
      this.onChange();
    });
  }

  get channelId() { return this.target().channelId || null; }

  async load(channelId) {
    // 같은 채널을 다시 받는 경우(로그인·로그아웃 직후 refreshAuth)도 마지막 요청만 쓴다 — 예전엔 채널만 비교해, 로그인 상태로
    // 받던 늦은 응답이 로그아웃 뒤 응답을 덮어 로그아웃한 채 '팔로우' 단추가 보였다.
    const seq = this.loadSeq = (this.loadSeq || 0) + 1;
    this.social = null;
    this.onChange();
    if (!channelId) return;
    const social = await loadChannelSocial(channelId, this.isLoggedIn());
    if (seq !== this.loadSeq || channelId !== this.channelId) return;
    this.social = social;
    this.onChange();
  }

  async toggleFollow() {
    const s = this.social;
    const id = this.channelId;
    if (!id || !s || typeof s.following !== 'boolean' || this.followBusy) return;
    this.followBusy = true;
    if (s.following) {
      const ok = await confirmUnfollow(this.target().channelName);
      // 묻는 사이 다른 방송으로 옮겼거나 상태가 바뀌었으면 끊지 않는다
      if (!ok || id !== this.channelId || this.social !== s || !s.following) { this.followBusy = false; this.onChange(); return; }
    }
    this.onChange();
    const next = await setFollow(id, this.target().channelName, !s.following);
    this.followBusy = false;
    if (next !== null && id === this.channelId) s.following = next;
    this.onChange();
  }

  async toggleFavorite() {
    const id = this.channelId;
    if (!id) return;
    const s = this.social || (this.social = { following: null, favorite: false });
    // [65차] 저장하는 동안 다시 누른 것은 버린다 — 두 요청이 같은 !s.favorite(추가)를 보내 토스트가 두 번 뜨고, 바로 빼려던
    //   두 번째 누름도 '추가'가 되어 별이 켜진 채 남았다(채널 화면은 57차에 같은 것을 막았다).
    if (this.favBusy) return;
    this.favBusy = true;
    const t = this.target();
    let next = null;
    try { next = await setFavorite(id, t.channelName, t.imageUrl, !s.favorite); } finally { this.favBusy = false; }
    if (next !== null && id === this.channelId) s.favorite = next;
    this.onChange();
  }

  /**
   * 채널 동작 하나 — follow·fav·copy·external·donate·subscribe 면 처리하고 true. 대상 채널이 없으면 아무것도 하지 않는다.
   * @param {string} act
   * @param {HTMLElement} opener 누른 단추(응원 센터가 닫힐 때 초점을 돌려준다)
   */
  run(act, opener) {
    const t = this.target();
    const id = t.channelId;
    switch (act) {
      case 'follow': this.toggleFollow(); return true;
      case 'fav': this.toggleFavorite(); return true;
      case 'copy': if (id) copyLiveLink(id); return true;
      case 'external': if (id) openOnChzzk(id); return true;
      case 'gift':
        if (id && giftEnabled()) import('./subscription-gift.js').then(({ openGift }) => {
          if (this.channelId === id) openGift({ channelId: id, channelName: t.channelName, opener });
        }).catch(() => toast('구독 선물 창을 열지 못했습니다.'));
        return true;
      case 'donate': case 'subscribe':
        if (id && commerceEnabled()) {
          openSupportHub({ channelId: id, channelName: t.channelName, imageUrl: t.imageUrl, liveTitle: t.liveTitle,
            tab: act === 'donate' ? 'cheese' : 'subscribe', opener, ...(this.multi ? { multi: true } : {}) });
        }
        return true;
      default: return false;
    }
  }

  /**
   * 팔로우(로그인했을 때만)·즐겨찾기 단추와 ⋯ 항목을 지금 상태로. 상태를 모르면 팔로우는 숨긴다.
   * @param {ParentNode} root
   * @param {{ attr: string, menuItem: string, label: string, icon: string, menuAria?: boolean }} o
   *   attr: 'data-vt' | 'data-mw', menuItem: ⋯ 항목 클래스, label·icon: 위 막대 팔로우 단추의 글자·아이콘 셀렉터,
   *   menuAria: ⋯ 팔로우 항목에도 '채널 팔로우' 낭독 이름을 단다(라이브 단독 보기)
   */
  render(root, { attr, menuItem, label, icon, menuAria = false }) {
    const s = this.social;
    const name = this.target().channelName || '채널';
    for (const b of root.querySelectorAll(`[${attr}="follow"]`)) {
      const known = Boolean(s) && typeof s.following === 'boolean';
      b.hidden = !known;
      if (!known) continue;
      const on = s.following;
      b.classList.toggle('on', on);
      b.disabled = this.followBusy;
      const hint = on ? `${name} 팔로잉 중 — 눌러서 팔로우 끊기` : `${name} 팔로우`;
      b.title = hint;
      if (b.classList.contains(menuItem)) {
        b.querySelector('span').textContent = on ? '팔로우 끊기' : '팔로우';
        if (menuAria) b.setAttribute('aria-label', hint);
      } else {
        b.querySelector(label).textContent = on ? '팔로잉' : '팔로우';
        // 보이는 글자(팔로우/팔로잉)를 이름 앞에 — 아이콘만일 때도 같은 이름(WCAG 2.5.3). 상태는 글자 자체가 알린다.
        b.setAttribute('aria-label', on ? `팔로잉 — ${name} 팔로우 끊기` : `팔로우 — ${name}`);
        const ico = b.querySelector(icon);
        if (ico) ico.innerHTML = on ? CHANNEL_ICON.following : CHANNEL_ICON.follow;
      }
    }
    for (const b of root.querySelectorAll(`[${attr}="fav"]`)) {
      const on = Boolean(s && s.favorite);
      b.classList.toggle('on', on);
      b.title = on ? '즐겨찾기에서 빼기' : '즐겨찾기에 추가';
      if (b.classList.contains(menuItem)) {
        b.removeAttribute('aria-pressed');
        b.querySelector('span').textContent = b.title;
      } else {
        b.setAttribute('aria-pressed', String(on));
        b.setAttribute('aria-label', '즐겨찾기');
        if (b.dataset.icon !== String(on)) { b.innerHTML = on ? CHANNEL_ICON.starOn : CHANNEL_ICON.star; b.dataset.icon = String(on); }
      }
    }
  }
}
