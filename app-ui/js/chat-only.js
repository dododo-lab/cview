// 채팅만 보기 — 원본 ChatOnlyView: 영상 없이 한 채널의 채팅만 넓게 (CHT-22).
import { api } from './api.js';
import { esc, safeUrl, toast, imageSrc, icons } from './dom.js';
import { ChatPanel } from './chat.js';
import { kbd } from './platform.js';
import { verifiedBadge } from './verified-badge.js';
import { keepReadingPlace } from './splitter.js';
import { friendlyError, errorState } from './cards.js';
import { visibleInterval } from './visible-interval.js';

/** 머리줄 부제 — 방송 제목이 비어 있으면 ' · 12명 시청 중'처럼 가운뎃점으로 시작하지 않게(27차). 순수 함수. */
export function chatOnlySubtitle(live) {
  if (!live || !live.isLive) return '방송 중이 아닙니다';
  return [String(live.liveTitle || '').trim(), live.viewerCountText ? `${live.viewerCountText}명 시청 중` : ''].filter(Boolean).join(' · ') || '방송 중';
}

/** 채널 고르기에 찾기 칸을 두는 최소 채널 수. */
const PICKER_FIND_MIN = 8;

export class ChatOnlyPage {
  constructor(content, { isLoggedIn, onBack, onPlay, session = null, standalone = false }) {
    this.isLoggedIn = isLoggedIn;
    this.standalone = standalone;
    this.acceptsParams = true;
    this.onBack = onBack;
    this.onPlay = onPlay;
    this.root = document.createElement('section');
    this.root.className = 'page page-chatonly';
    this.root.dataset.page = 'chat';
    this.root.hidden = true;
    this.root.innerHTML = `
      <header class="page-header chatonly-head" data-tauri-drag-region>
        <button class="back-btn" data-co="back">${icons.chevronLeft}<span>뒤로</span></button>
        <span class="chatonly-avatar"></span>
        <div class="chatonly-title" data-tauri-drag-region><h1 class="page-title ellipsis" data-tauri-drag-region>채팅</h1><span class="page-subtitle ellipsis" data-tauri-drag-region></span></div>
        <div class="grow" data-tauri-drag-region></div>
        ${standalone ? '<button class="btn" data-co="pick">채널 바꾸기</button>' : `<button class="btn ghost" data-co="window" title="${kbd('이 채팅을 새 창으로 (⇧⌘C)')}">새 창</button>`}
        <button class="btn primary" data-co="play" title="영상 보기" aria-label="영상 보기">${icons.play}<span>영상 보기</span></button>
      </header>
      <div class="chat-picker" hidden></div>
      <div class="chatonly-fail" hidden></div>
      <aside class="chat chatonly-chat">
        <header class="chat-header"><strong>채팅</strong><span class="chat-state">연결 끊김</span></header>
        <div class="chat-notice" hidden></div>
        <div class="chat-list"></div>
        <form class="chat-input"><input type="text" maxlength="100" placeholder="채팅을 입력하세요…" autocomplete="off"><button class="btn primary" type="submit">채팅</button></form>
      </aside>`;
    content.append(this.root);
    // 채팅 창은 채널 하나의 라이브 채팅이다 — 멘션 알림도 띄운다(창마다 따로 세션을 쓰게 된 뒤 기본값이 꺼져 알림이 오지 않았다).
    this.chat = new ChatPanel(this.root.querySelector('.chatonly-chat'), { isLoggedIn, session, mentionNotify: true });
    // 채팅 창 크기를 바꿔도 올려 읽던 줄을 제자리에(27차) — 창 폭을 따라 줄이 다시 감기며 보던 줄이 밀렸다
    keepReadingPlace(this.root);
    if (standalone) this.root.querySelector('[data-co=back]').remove();
    this.failBox = this.root.querySelector('.chatonly-fail');
    this.root.addEventListener('input', (e) => { if (e.target.matches('[data-co-find]')) this.filterPicker(e.target.value); });
    this.root.addEventListener('keydown', (e) => {
      // 찾기 칸 — ↓ 는 첫 줄로, Enter 는 하나만 남았으면 그 채널을 연다(한글 조합 중 Enter 는 조합을 끝내는 키)
      if (!e.target.matches?.('[data-co-find]') || e.isComposing || e.keyCode === 229) return;
      const rows = [...this.root.querySelectorAll('.picker-row:not([hidden])')];
      if (e.key === 'ArrowDown' && rows[0]) { e.preventDefault(); rows[0].focus(); }
      if (e.key === 'Enter' && rows.length === 1) { e.preventDefault(); rows[0].focus({ preventScroll: true }); rows[0].click(); }
    });
    this.root.addEventListener('click', (e) => {
      if (e.target.closest('.chatonly-fail [data-retry]') && this.channelId) {
        this.show({ channelId: this.channelId }); // 실패 안내를 바로 걷고 채팅 칸을 보인다 — 누른 단추가 사라지니 초점은 채팅 목록으로
        this.chat.list.focus({ preventScroll: true });
        return;
      }
      const a = e.target.closest('[data-co]');
      if (!a) return;
      if (a.dataset.co === 'back') this.onBack();
      if (a.dataset.co === 'pick') this.togglePicker(a);
      if (a.dataset.co === 'picker-retry') { const kb = a === document.activeElement; this.showPicker().then(() => { if (kb) this.root.querySelector('.chat-picker .picker-row, .chat-picker [data-co="picker-retry"]')?.focus({ preventScroll: true }); }); }
      // 창을 만드는 동안 다시 누르면 같은 채널 창이 둘 열렸다(27차) — 만들기가 끝날 때까지 한 번만
      if (a.dataset.co === 'window' && this.channelId && !this.opening) {
        this.opening = true;
        api.windowOpen('chat', { channelId: this.channelId }).catch((er) => toast(friendlyError(er))).finally(() => { this.opening = false; });
      }
      if (a.dataset.co === 'pick-channel') {
        // 고른 줄은 피커와 함께 사라진다 — 초점이 문서 처음으로 떨어지지 않게 채팅 목록(화살표로 줄 고르기)으로 옮긴다.
        const hadFocus = a === document.activeElement;
        this.show({ channelId: a.dataset.channelId });
        if (hadFocus) this.chat.list.focus({ preventScroll: true });
      }
      if (a.dataset.co === 'play' && this.channelId) this.onPlay(this.channelId);
    });
    // 숨으면 진행 중인 열기도 버린다(seq) — 정보 응답 전에 떠나면 숨은 화면에서 채팅이 연결돼 남았다.
    // 열어 둔 동안 방송 상태를 1분마다 다시 본다(보이고 앱이 앞에 있을 때만) — 예전엔 열 때 한 번만 봐서 꺼진 채널을 기다리던 창이
    // 방송이 시작돼도 '방송 중이 아닙니다'에 머물렀고, 채팅 채널이 없거나 바뀌면 ⌘R 전까지 다시 붙지 않았다.
    // 타이머는 이 화면이 보이는 동안만 둔다(32차) — 메인 창은 이 페이지를 늘 만들어 두어, 열지 않아도 1분마다 깨어났다.
    // 주기(visible-interval.js)의 hidden 관찰이 먼저 걸린다 — 숨을 때 타이머를 거둔 뒤 아래에서 열기를 버린다(예전 순서 그대로).
    this.liveTimer = visibleInterval(() => this.checkLive(), 60 * 1000, { hiddenOf: this.root, owner: import.meta.url });
    new MutationObserver(() => {
      if (this.root.hidden) { this.seq = (this.seq || 0) + 1; if (this.chat.active) this.chat.disconnect(); }
    }).observe(this.root, { attributes: true, attributeFilter: ['hidden'] });
    // 문서 Esc(app.js ESC_POPUPS)가 목록을 닫아도 단추의 펼침 상태를 맞춘다
    new MutationObserver(() => this.syncPickExpanded()).observe(this.root.querySelector('.chat-picker'), { attributes: true, attributeFilter: ['hidden'] });
  }

  /** '채널 바꾸기' — 다시 누르거나 Esc 면 닫는다(예전엔 채널을 골라야만 닫혔다, 감사 UX-M09). */
  togglePicker(opener) {
    const box = this.root.querySelector('.chat-picker');
    if (!box.hidden && this.channelId) { box.hidden = true; this.syncPickExpanded(); return; }
    if (!this.pickerKeys) {
      this.pickerKeys = true;
      box.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !this.channelId) return;
        e.preventDefault();
        e.stopPropagation();
        box.hidden = true;
        this.syncPickExpanded();
        opener?.focus({ preventScroll: true });
      });
    }
    this.showPicker();
  }

  /** '채널 바꾸기' 단추의 aria-expanded·'영상 보기' 사용 가능 여부를 지금 상태에 맞춘다(65차). */
  syncPickExpanded() {
    const box = this.root.querySelector('.chat-picker');
    this.root.querySelector('[data-co="pick"]')?.setAttribute('aria-expanded', String(!box.hidden));
    // 채널이 없으면 '영상 보기'는 아무것도 하지 않았다 — 누를 수 없게 둔다.
    const play = this.root.querySelector('[data-co="play"]');
    if (play) play.disabled = !this.channelId;
  }

  /** 채널 피커 (CHT-23) — 방송 중인 팔로잉(없으면 인기)에서 고른다. */
  async showPicker() {
    const box = this.root.querySelector('.chat-picker');
    // 키보드로 '채널 바꾸기'를 눌렀으면 목록이 오면 첫 채널로 초점을 옮긴다(예전엔 버튼에 남아 Tab 으로 목록을 찾아가야 했다).
    const fromKey = Boolean(document.activeElement?.matches?.('[data-co="pick"]:focus-visible'));
    const seq = this.pickerSeq = (this.pickerSeq || 0) + 1;
    box.hidden = false;
    // [66차] 다른 화면의 로딩(cards.js loadingState)과 같은 모양·낭독 — 예전엔 문구 없는 회전만이라 화면 낭독기가 아무것도 읽지 않았다.
    //   (cards.js 를 들이면 채팅 창 시작 모듈이 늘어 같은 마크업을 여기 적는다.)
    box.innerHTML = '<div class="empty loading" role="status"><div class="spinner" aria-hidden="true"></div><span class="loading-caption">불러오는 중…</span></div>';
    let lives = [];
    let failed = false;
    // [65차] 채널 없이 연 창은 고르기 전엔 닫을 수 없다(Esc·다시 누르기는 채널이 있을 때만) — 문서 Esc(ESC_POPUPS)도 이 표시로 거른다.
    box.classList.toggle('chat-picker-required', !this.channelId);
    this.syncPickExpanded();
    let popular = !this.isLoggedIn();
    try {
      lives = popular ? await api.popularLives(30, false) : await api.followingLives(false);
      // [65차] 방송 중인 팔로잉이 없으면 인기 라이브에서 고른다(주석대로) — 예전엔 '방송 중인 채널이 없습니다'만 남아, 채널 없이
      //   연 창은 '채널 바꾸기'도 같은 빈 목록을 다시 받을 뿐이라 창을 닫는 것 말고 할 수 있는 게 없었다.
      if (!popular && !lives.length) { popular = true; lives = await api.popularLives(30, false); }
    } catch { failed = true; } // [69차] 알림 대신 목록 자리에 '다시 시도'
    // 늦게 온 앞 응답이 새 목록을 덮지 않게, 그사이 닫혔으면 다시 열지 않는다.
    if (seq !== this.pickerSeq || box.hidden) return;
    const heading = popular && this.isLoggedIn() ? '채팅을 볼 채널 · 방송 중인 팔로잉이 없어 인기 라이브' : '채팅을 볼 채널';
    // 한눈에 들어오지 않는 목록이면 찾기 칸 — 인기에서 고를 때는 30개가 한 줄씩 늘어선다
    const find = lives.length >= PICKER_FIND_MIN ? '<input type="search" class="follow-find" data-co-find placeholder="채널·카테고리 찾기" aria-label="채널·카테고리 찾기" autocomplete="off" spellcheck="false">' : '';
    box.innerHTML = `<h3 class="section-title">${heading}</h3>${find}<div class="picker-list">${lives.map((l) => {
      const a = safeUrl(l.channelImageUrl);
      return `<button class="picker-row" data-co="pick-channel" data-channel-id="${esc(l.channelId)}">${a ? `<img loading="lazy" decoding="async" class="avatar" src="${esc(imageSrc(a, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="avatar"></span>'}<span class="ellipsis" title="${esc(`${l.channelName}${l.categoryName ? ` · ${l.categoryName}` : ''}`)}"><b>${esc(l.channelName)}</b>${verifiedBadge(l, 'sm')} ${esc(l.categoryName || '')}</span><small>${esc(l.viewerCountText)}명</small></button>`;
    }).join('') || (failed ? '<div class="empty"><strong>채널 목록을 불러오지 못했습니다</strong><button type="button" class="btn" data-co="picker-retry">다시 시도</button></div>' : '<div class="empty"><strong>방송 중인 채널이 없습니다</strong></div>')}</div>`;
    // [64차] 불러오기 실패를 '방송 중인 채널이 없습니다'로 보여 실제로 아무도 방송하지 않는 것처럼 읽혔다 — 실패면 실패라고.
    if (fromKey) box.querySelector('.picker-row')?.focus({ preventScroll: true });
  }

  /** 채널 고르기 목록 거르기 — 이름·카테고리에 글자가 들어간 줄만. */
  filterPicker(text) {
    const q = text.trim().toLowerCase();
    const list = this.root.querySelector('.picker-list');
    let hits = 0;
    for (const row of list.querySelectorAll('.picker-row')) {
      row.hidden = Boolean(q) && !row.querySelector('.ellipsis').textContent.toLowerCase().includes(q);
      if (!row.hidden) hits += 1;
    }
    let none = list.querySelector('.picker-none');
    if (hits) { none?.remove(); return; }
    if (!none) { none = document.createElement('div'); none.className = 'empty picker-none'; none.setAttribute('role', 'status'); list.append(none); }
    none.innerHTML = `<strong>'${esc(text.trim())}'에 맞는 방송이 없습니다</strong>`;
  }

  /** 채널 정보를 받지 못했을 때 — 빈 채팅 칸 대신 이유와 '다시 시도'. null 이면 걷는다. */
  setFail(err) {
    this.failBox.hidden = !err;
    this.failBox.innerHTML = err ? errorState('채팅에 연결하지 못했습니다', err) : '';
  }

  async checkLive() {
    const id = this.channelId;
    // 따로 띄운 채팅 창은 보통 영상·게임 옆에 앞에 두지 않은 채 쓴다 — 앞에 있을 때만 보면 그 창에서는 방송이 시작돼도
    // '방송 중이 아닙니다'에 머물렀다(26차). 보이기만 하면 본다(1분에 한 번). 메인 창 채팅 화면은 예전처럼 앞에 있을 때만.
    if (!id || this.root.hidden || document.hidden || (!this.standalone && !document.hasFocus())) return;
    const seq = this.seq;
    let live;
    try { live = await api.liveDetail(id, true); } catch { return; }
    // 응답을 기다리는 동안 창이 숨었으면(최소화·트레이) 그리지도 다시 붙지도 않는다(40차) — 다시 보이면 다음 확인이 한다.
    if (seq !== this.seq || id !== this.channelId || this.root.hidden || document.hidden) return;
    { const el = this.root.querySelector('.chatonly-title .page-subtitle'); el.textContent = el.title = chatOnlySubtitle(live); }
    const stale = live.chatChannelId && (live.chatChannelId !== this.chat.chatChannelId || !this.chat.active || this.chat.stateName === 'failed');
    if (!this.failBox.hidden) { this.show({ channelId: id }); return; } // 끊겼던 채널 정보가 다시 온다 — 머리줄까지 새로
    if (stale) await this.chat.connect(live.chatChannelId, live.channelId, live.channelName);
  }

  /** ⌘R·다시 불러오기가 지금 채널로 다시 열게 — 예전엔 '채널 바꾸기'로 바꾼 뒤 ⌘R 을 누르면 창을 연 처음 채널로 돌아갔다. */
  routeParams() {
    return this.channelId ? { channelId: this.channelId } : {};
  }

  async show(params = {}) {
    if (!params.channelId) { if (this.standalone && !this.channelId) this.showPicker(); return; }
    this.root.querySelector('.chat-picker').hidden = true;
    // 다른 채널로 바꾸면 정보를 기다리는 동안 앞 채널 채팅을 먼저 끊는다(40차) — 예전엔 liveDetail 응답 전까지 앞 채팅이 연결·전송
    // 가능한 채로 남아, 머리줄은 앞 채널인데 고른 채널을 보려 친 말이 앞 채팅방으로 갔다. 같은 채널 다시 열기(⌘R)는 두다.
    if (params.channelId !== this.channelId && this.chat.active && this.chat.channelId !== params.channelId) this.chat.disconnect();
    this.channelId = params.channelId;
    this.setFail(null);
    this.syncPickExpanded();
    // 빠르게 채널을 바꾸면 늦게 온 정보가 새 채널 머리·채팅을 덮지 않게 순번을 본다.
    const seq = this.seq = (this.seq || 0) + 1;
    try {
      const live = await api.liveDetail(params.channelId, true);
      if (seq !== this.seq) return;
      const avatar = safeUrl(live.channelImageUrl);
      this.root.querySelector('.chatonly-avatar').innerHTML = avatar ? `<img loading="lazy" decoding="async" class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '';
      { const el = this.root.querySelector('.chatonly-title .page-title'); el.textContent = el.title = live.channelName || '채팅'; }
      { const el = this.root.querySelector('.chatonly-title .page-subtitle'); el.textContent = el.title = chatOnlySubtitle(live); }
      await this.chat.connect(live.chatChannelId, live.channelId, live.channelName);
    } catch (e) {
      if (seq !== this.seq) return;
      // 앞 채널의 채팅을 끊고 머리줄도 비운다 — 예전엔 새 채널 정보를 받지 못하면 앞 채널 채팅이 그대로 이어져, 거기 쓴 말은
      // 앞 채널로 가는데 '영상 보기'는 새 채널을 열었다(시청 화면은 이미 이렇게 끊는다).
      if (this.chat.active) this.chat.disconnect();
      this.root.querySelector('.chatonly-avatar').innerHTML = '';
      { const el = this.root.querySelector('.chatonly-title .page-title'); el.textContent = el.title = '채팅'; }
      { const el = this.root.querySelector('.chatonly-title .page-subtitle'); el.textContent = el.title = '채널 정보를 불러오지 못했습니다'; }
      const kb = document.activeElement === this.chat.list;
      this.setFail(e);
      if (kb) this.failBox.querySelector('[data-retry]')?.focus({ preventScroll: true });
    }
  }
}
