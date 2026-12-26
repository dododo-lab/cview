// 멀티라이브 멀티채팅 — 모든 패인의 채팅을 채팅 패널 안에서 함께 본다.
//
// 보기(채팅 머리의 말풍선 버튼 메뉴, 이 기기에 기억):
//   off   — 선택 패인 채팅만(기본 ChatPanel)
//   merged — 통합: 한 타임라인, 줄마다 패인 이름 태그·패인 색
//   grid  — 그리드: 패인마다 칸 하나씩(패널이 넓으면 여러 열, 좁으면 위아래)
//   focus — 포커스: 선택 패인 채팅을 크게, 나머지 패인은 아래 작은 칸으로
// - 켜면 패인마다 추가 채팅 세션(`mlx:<세션 id>`)을 연다. 선택 패인도 따로 연다 — 선택이 바뀌어도
//   목록이 끊기거나 같은 메시지가 두 번 들어오지 않게(선택 패인 채팅 `ml` 은 패널이 계속 쓴다).
// - 통합 목록과 칸 목록에 함께 쌓아 두어 보기를 바꿔도 지난 메시지가 남는다. 보내기는 선택 패인으로 간다.
//   칸 머리를 누르면 그 패인을 선택한다(포커스면 그 칸이 커진다).
// - 켜 둔 동안 채팅 머리의 후원 목록(donation-list.js)은 모든 패인의 후원·구독을 채널 이름과 함께 모은다
//   (선택 패인 채팅만 보던 예전 띠는 통합 목록 위에서 다른 패인 후원을 빠뜨렸다).
import { countSessionConsumed, api } from './api.js';
import { listenSessionFeed, sessionDeliveryReady } from './chat-delivery.js';
import { esc, fitPopover } from './dom.js';
import { mergedItemsHtml, blindMergedLines, applyMergedStyle, mergedChatStyle, setMergedChatStyle } from './multichat.js';
import { MergedLineHost } from './merged-lines.js';
import { mentionInto } from './chat-composer.js';
import { panelOf } from './chat.js';
import { closeUserPop } from './chat-user-pop.js';
import { applyChatSkin } from './chat-extras.js';
import { onChatPrefs, passesFilters, chatPrefs } from './chat-prefs.js';
import { chatFollower, followAppend, snapAll, trimFront, scheduleChatFlush, flushStarted } from './chat-follow.js';
import { bindMenuKeys, focusFirstMenuItem } from './ml-pane-controls.js';
import { verifiedBadge } from './verified-badge.js';
import { FeverSlot, feverLink } from './chat-fever.js';
import { highDonationLines, playHighDonations, stopHighDonation, dropHighDonation } from './chat-high-fx.js';

const STORE_KEY = 'cview.ml.chatView';
const MODES = [
  { id: 'off', label: '선택한 패인 채팅만' },
  { id: 'merged', label: '통합 — 한 목록으로' },
  { id: 'grid', label: '그리드 — 패인별로 나눠 보기' },
  { id: 'focus', label: '포커스 — 선택 패인을 크게' },
];
const TITLES = { off: '채팅', merged: '멀티채팅', grid: '채팅 그리드', focus: '채팅 포커스' };
const MAX_LINES = 350;
const MAX_CELL_LINES = 150;
// [42차 C-0115-01] 가림·숨김에서 돌아와 한 번에 붙일 때 바닥을 따라가는 목록에 그릴 줄 상한 — 예전엔 보관 상한(통합 350·칸 150 × 8칸)
//   만큼을 한 작업에서 만들고 넣었다(8칸이면 1,200줄). 따라가는 중이면 보이는 건 끝 몇 줄뿐이라 끝 구간만 그린다(단일 채팅 chat.js
//   PARKED_DRAW_MAX 와 같은 생각). 넘친 앞줄은 그 목록의 옛 줄과 함께 걷는다(빈틈 없게). 경량 버퍼는 그대로라 보기를 바꾸면 다 보인다.
const BURST_MERGED_MAX = 80;
const BURST_CELL_MAX = 40;
// 창이 숨은 동안 모아 두는 안내(연결 끊김·/help 등) 수 상한.
const MAX_HIDDEN_NOTICES = 20;
// 붙이기 대기의 전체 메시지 수 상한(그려지지 않는 메시지 포함)·기록 대기 후원 묶음 수 상한(후원 목록 상한 300 과 같은 자릿수).
const MAX_PENDING_RAW = 3000;
const MAX_PENDING_DONATIONS = 300;
/** 통합 목록·칸에 그려질 메시지인가 — mergedItemsHtml 이 거르는 기준과 같다(안내 제외·채팅 필터·/mute). */
/** 멀티라이브 통합·칸 목록도 '자동 스크롤' 설정을 따른다(감사 0440-MS01 — 단일 채팅만 따랐다). */
const mlAutoScroll = () => chatPrefs().autoScroll;
const drawable = (m, hide) => m && m.kind !== 'system' && passesFilters(m) && !(hide && hide(m));
// 칸·통합 목록을 올려 둔 채 이만큼 손대지 않으면 다시 바닥을 따라간다(작은 칸에는 '새 메시지' 버튼이 없다).
const RESUME_FOLLOW_MS = 8000;
// 끊김·실패를 알린 칸은 이만큼 기다렸다가(엔진이 스스로 다시 붙으면 취소) 다시 연결한다.
const RECONNECT_MS = 4000;

/**
 * [80차] 칸 머리 점에 연결 상태를 — 고르지 않은 패인은 상태 표시가 없어, 끊기거나 다시 붙는 동안(엔진 대기 최대 약 60초)
 * 칸이 그냥 멈춘 것처럼 보였다. 멀티채팅 칩 점(mc-dot)과 같은 세 단계: 이어짐(표시 없음)·잇는 중·끊김. 바뀔 때만 쓴다.
 */
function markCellState(c, state) {
  const cell = c && c.cell;
  if (!cell) return;
  const v = state === 'connected' ? '' : (state === 'connecting' || state === 'reconnecting') ? 'linking' : 'down';
  if ((cell.dataset.state || '') === v) return;
  if (v) cell.dataset.state = v; else delete cell.dataset.state;
  const dot = cell.querySelector('.ml-mc-cell-head i');
  if (!dot) return;
  const label = v === 'linking' ? '채팅에 다시 연결하는 중' : v === 'down' ? '채팅 연결이 끊김 — 곧 다시 연결합니다' : '';
  if (label) { dot.setAttribute('role', 'img'); dot.setAttribute('aria-label', label); dot.title = label; }
  else { dot.removeAttribute('role'); dot.removeAttribute('aria-label'); dot.removeAttribute('title'); }
}
/** 엔진이 재연결을 다 쓰고 스스로 다시 시도하려 기다리는 실패인가 — Rust `cview-chat` engine 의
 *  `Failed { reason: "재연결 실패 — 잠시 후 자동으로 다시 시도합니다" }`(dto 의 state 이벤트 detail). */
function selfRetrying(ev) {
  return /자동으로 다시 시도/.test(String((ev && (ev.detail || ev.reason)) || ''));
}
// 보조 창(?w=player|chat|…)에도 멀티라이브 화면이 만들어진다 — 거기서 같은 `mlx:` 세션을 열면 그 창을 닫을 때
// 셸이 '그 창이 연 세션'으로 보고 메인 창 칸들의 연결까지 끊었다. 멀티라이브는 메인 창에서만 쓰므로 보조 창은 열지 않는다.
const AUX_WINDOW = new URLSearchParams(location.search).has('w');
const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9l-4 3v-3H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z"/><path d="M19 9h1a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-1v3l-4-3h-4"/></svg>';

const sessionKey = (id) => `mlx:${id}`;
/** 두 칸이 같은 채팅 채널인가 — 숨은 동안 닫았다 다시 넣은 패인은 새 연결 객체(Rust 는 새 세션 id)지만 메시지 id 는 같은 채널 것이다(PR #210 리뷰). */
const sameChat = (a, b) => a === b || Boolean(a && b && a.chatChannelId && a.chatChannelId === b.chatChannelId);
// [36차] 인라인 스타일을 값이 바뀔 때만 쓴다 — 같은 값을 다시 써도 style 속성 변경(MutationObserver·스타일 무효화)이 난다(Chromium).
function setStyleVar(el, name, value) { if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value); }
function setStyle(el, prop, value) { if (el.style[prop] !== value) el.style[prop] = value; }
const BLIND_TEXT = '관리자에 의해 삭제된 메시지입니다.';

/** 입력창이 켜질 때까지(최대 ms) 기다렸다 부른다 — 다른 패인을 고르면 채팅이 다시 연결되는 동안 입력이 꺼진다. */
function whenEnabled(input, fn, ms = 4000) {
  if (!input || !input.disabled) { fn(); return; }
  const done = () => { mo.disconnect(); clearTimeout(timer); };
  const mo = new MutationObserver(() => { if (!input.disabled) { done(); fn(); } });
  const timer = setTimeout(() => { done(); fn(); }, ms);
  mo.observe(input, { attributes: true, attributeFilter: ['disabled'] });
}

function loadMode() {
  try {
    const v = localStorage.getItem(STORE_KEY);
    if (MODES.some((m) => m.id === v)) return v;
    if (localStorage.getItem('cview.ml.mergedChat') === '1') return 'merged'; // 예전 켬/끔 기억
  } catch { /* 저장 불가 */ }
  return 'off';
}

const MERGED_EMPTY = '<div class="empty">모든 패인의 새 메시지를 기다리는 중…</div>';
const CELL_EMPTY = '<div class="empty">새 메시지를 기다리는 중…</div>';

/** 보기가 바뀌어 다시 보이는 목록을 버퍼로 새로 그린다(앞 줄과 잇지 않는다). 버퍼가 비면 안내를 둔다. */
function refill(list, items, max, empty, resumeMs = RESUME_FOLLOW_MS, snaps = null) {
  if (!list) return;
  if (!items.length) { if (list.childElementCount > 1 || !list.querySelector(':scope > .empty')) list.innerHTML = empty; return; }
  list.innerHTML = '';
  // 다시 그린 줄은 새로 온 것이 아니다 — 등장·무지개를 끝난 것으로 두고(8칸이면 한 번에 1,200줄이 다시 튀었다, 감사 0144-C02),
  // 새로 그린 목록은 바닥에서 시작한다(맨 위에 놓였다가 다음 줄에 바닥으로 튀었다, 감사 0532-C02)
  chatFollower(list).stuck = true;
  appendTo(list, mergedItemsHtml(items.slice(-max).map((it) => ({ ...it, quiet: true })), null), max, snaps, resumeMs);
}

/** 목록의 줄을 걷는다(빈 안내 없이 — 바로 뒤에 붙일 줄이 있다). 아바타 그림 메모리도 놓는다(trimFront 와 같다). */
function dropLines(list) {
  if (!list || !list.querySelector(':scope > .chat-line')) return false;
  const photos = [...list.querySelectorAll('img.av-photo')];
  list.textContent = '';
  for (const img of photos) img.removeAttribute('src');
  return true;
}

/**
 * 칸에 붙이고 넘치면 앞에서 지운다 — 바닥에 있었으면 계속 바닥을 따라간다. 붙인 줄 수와 따라가던 중이었는지를 돌려준다.
 * resumeMs — '새 메시지' 단추가 없는 작은 칸만 잠시 뒤 다시 바닥을 따라간다. 통합 목록은 단추가 있어(merged-lines.js) 0 —
 * 예전엔 통합 목록도 8초 손대지 않으면 읽던 자리에서 바닥으로 튀었다.
 */
function appendTo(list, html, max, snaps = null, resumeMs = RESUME_FOLLOW_MS) {
  // 필터에 다 걸려 그릴 줄이 없으면 '새 메시지' 단추를 지우지 않게 지금 따라가기 상태를 그대로 돌려준다(감사 0406-C02)
  if (!html) { const f = chatFollower(list); return { follow: f.stuck && f.enabled(), added: 0, cut: false }; }
  let added = 0;
  let cut = false;
  const follow = followAppend(list, (following) => {
    const empty = list.querySelector(':scope > .empty');
    if (empty) empty.remove();
    const n0 = list.childElementCount;
    list.insertAdjacentHTML('beforeend', html);
    added = list.childElementCount - n0;
    // 올려 읽는 중이면 보던 줄을 제자리에 — WebKit 은 앞줄이 한꺼번에 빠지면 보던 자리가 튀거나 바닥에 닿았다.
    cut = trimFront(list, max, { keepView: !following });
  }, { resumeMs, snaps });
  // cut — [56차 1029-C03] 앞줄을 잘랐다('이 사람 채팅만 보기' 수를 다시 센다)
  return { follow, added, cut };
}

export class MultiLiveMergedChat {
  /**
   * @param {HTMLElement} chatEl 멀티라이브 채팅 패널(.ml-chat)
   * @param {{ getState: () => object, getPanes: () => Map, onSelect: (sessionId: string) => void }} deps
   */
  constructor(chatEl, { getState, getPanes, onSelect }) {
    this.chatEl = chatEl;
    this.getState = getState;
    this.getPanes = getPanes;
    this.onSelect = onSelect;
    this.mode = loadMode();
    this.conns = new Map(); // 세션 id → { key, chatChannelId, channelId, name, hue, cell, list }
    this.panelList = chatEl.querySelector('.chat-list');
    this.list = document.createElement('div');
    this.list.className = 'chat-list ml-merged-list';
    this.list.innerHTML = '<div class="empty">모든 패인의 새 메시지를 기다리는 중…</div>';
    chatFollower(this.list, mlAutoScroll);
    this.grid = document.createElement('div');
    this.grid.className = 'ml-mc-grid';
    this.panelList.after(this.list, this.grid);
    // 함께 보기를 켜면 모든 패인의 피버타임을 목록·칸 위에 모아 보인다(선택 패인 것만 보이는 채팅 패널의 카드는 감춘다)
    this.fever = new FeverSlot({
      card: (el) => chatEl.querySelector('.chat-header').after(el),
      detail: (el) => chatEl.querySelector('.chat-input-banner, .chat-input').before(el),
      focus: () => (this.mode === 'merged' ? this.list : this.lineBox().querySelector('.chat-list')),
    }, { merged: true });
    // 붙이기 대기 — 프레임마다(숨은 창이면 다시 보일 때) 한 번 붙인다. 항목은 메시지 묶음 { c, msgs, recent, merged } 또는
    // 숨은 동안의 안내 { c, sys }(35차). 상한은 두 겹이다: 통합 목록 몫(merged 인 묶음 합 ≤ MAX_LINES 근처)과 패인마다 칸 몫
    // (c.pendingCount ≤ MAX_CELL_LINES 근처)를 따로 센다(trimPending) — 조용한 패인이 바쁜 패인에 밀려 통합 몫에서 빠져도 자기
    // 칸 이력은 잃지 않게(PR #209 리뷰).
    this.pending = [];
    this.pendingCount = 0; // merged 인 묶음의 '그려질' 메시지 수(칸 몫은 c.pendingCount — cell 인 묶음)
    this.pendingRaw = 0; // 대기 묶음의 전체 메시지 수(그려지지 않는 것 포함) — MAX_PENDING_RAW 로 묶는다
    // 받은 순서대로 기록할 후원·구독 — 그리기(상한·걷기)와 따로 둔다(PR #209 2차 리뷰). flush 가 줄을 붙인 뒤 한 번에 넣는다.
    this.pendingDonations = [];
    // 통합 몫에서 빠진 묶음의 '새 메시지' 몫 — 올려 읽는 중이면 flush 가 안 읽은 수에 더한다(이 사람 글만이면 그 사람 것만).
    this.droppedUnread = 0;
    // 넘쳐 버린 메시지가 있었나 — 통합 목록은 mergedCut, 칸은 그 패인만(cutCells). 다음 flush 가 앞 줄을 걷어 빈틈을 없앤다.
    this.mergedCut = false;
    this.cutCells = new Set();
    // 통합 목록의 경량 링버퍼(칸마다는 c.backlog) — 보기와 관계없이 늘 채우고, 보이는 보기가 바뀌면 이것으로 다시 그린다.
    this.mergedBacklog = [];
    this.shownView = undefined; // 지금 DOM 에 그려 둔 보기 묶음: 'merged' | 'cells' | null(끔)
    this.title = chatEl.querySelector('.chat-header strong');

    const header = chatEl.querySelector('.chat-header');
    const wrap = document.createElement('div');
    wrap.className = 'ml-mc-view';
    wrap.innerHTML = `<button type="button" class="icon-btn chat-hbtn ml-merge-btn" aria-haspopup="menu" aria-expanded="false">${ICON}</button>
      <div class="ml-more-menu ml-mc-menu" role="menu" hidden>${MODES.map((m) => `<button type="button" class="ml-menu-item" role="menuitemradio" data-mc-view="${m.id}">${esc(m.label)}</button>`).join('')}
        <div class="ml-menu-sep" role="separator"></div>
        <button type="button" class="ml-menu-item" role="menuitemcheckbox" data-mc-bubble title="통합·칸 목록을 단일 채팅처럼 프로필 사진과 말풍선으로 — 끄면 한 줄에 촘촘하게">프로필·말풍선으로 보기</button></div>`;
    // 채팅 패널의 도구 서랍('⋯') 맨 앞에 둔다 — 다른 머리 아이콘과 함께 접힌다.
    const tools = header.querySelector('.chat-tools-inner');
    if (tools) tools.prepend(wrap); else header.append(wrap);
    this.button = wrap.querySelector('.ml-merge-btn');
    this.menu = wrap.querySelector('.ml-mc-menu');
    this.bubbleItem = this.menu.querySelector('[data-mc-bubble]');
    // 통합 목록도 채팅 디자인을 따른다. 줄 모양(촘촘·말풍선)은 멀티채팅 통합과 같은 설정 chat.mergedChatStyle.
    const skin = () => {
      applyChatSkin(this.list); applyChatSkin(this.grid);
      applyMergedStyle(this.list); applyMergedStyle(this.grid);
      this.bubbleItem.setAttribute('aria-checked', String(mergedChatStyle() === 'bubble'));
      this.bubbleItem.classList.toggle('active', mergedChatStyle() === 'bubble');
    };
    onChatPrefs(skin);
    skin();
    // 키보드 — 키보드로 열면 지금 보기(없으면 첫 항목)로, ↑↓ 이동, 고르거나 Esc 로 닫으면 연 버튼으로 초점을 돌려준다.
    bindMenuKeys(this.menu);
    this.button.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = this.menu.hidden;
      this.openMenu(open);
      if (open && this.button.matches(':focus-visible')) {
        const cur = this.menu.querySelector('[data-mc-view].active');
        if (cur) cur.focus({ preventScroll: true }); else focusFirstMenuItem(this.menu);
      }
    });
    this.menu.addEventListener('click', (e) => {
      // 채팅 상자(.ml-chat)에도 data-mc-view 가 붙어 있다 — 메뉴 항목만 본다
      const b = e.target.closest('button[data-mc-view]');
      if (b) { this.setMode(b.dataset.mcView); this.openMenu(false); return; }
      if (e.target.closest('[data-mc-bubble]')) { setMergedChatStyle(mergedChatStyle() === 'bubble' ? 'compact' : 'bubble'); this.openMenu(false); }
    });
    // 통합 줄·칸 줄 동작 — 닉네임 말풍선·줄 메뉴·최근 메시지(merged-lines.js). 칸 줄은 칸 묶음(.ml-mc-grid)이 한꺼번에 받는다.
    // 멘션은 그 줄의 패인을 골라(입력은 선택 패인으로 간다) 다시 연결되면 넣는다.
    const lineOpts = {
      resolve: (src) => this.conns.get(String(src).slice(4)) || null,
      input: () => chatEl.querySelector('.chat-input input'),
      isLoggedIn: () => Boolean(panelOf(chatEl)?.isLoggedIn()),
      mention: (nick, src) => {
        const id = String(src).slice(4);
        const input = chatEl.querySelector('.chat-input input');
        // [58차] 그려진 선택과 비교하지 않고 onSelect(selectPane)에 맡긴다 — 다른 패인 고르기 응답 전에 원래 패인 줄에서 멘션하면
        //   그려진 선택과 같다며 버려져 입력이 앞서 고른 패인으로 갔다. selectPane 은 막 요청한 대상과 비교한다.
        if (this.conns.has(id)) this.onSelect(id);
        whenEnabled(input, () => { const p = panelOf(chatEl); if (p) p.mention(nick); else mentionInto(input, nick); });
      },
    };
    this.lines = new MergedLineHost(this.list, { ...lineOpts, jump: true });
    this.cellLines = new MergedLineHost(this.grid, lineOpts);
    document.addEventListener('pointerdown', (e) => { if (!this.menu.hidden && !e.target.closest('.ml-mc-view')) this.openMenu(false); });
    // 이 Esc 는 메뉴만 닫는다 — 앱 전체 Esc(app.js escapeTaken)는 메뉴가 이미 숨은 뒤에 보므로, 막지 않으면
    // 단독 보기(또는 채널 추가 서랍)까지 함께 닫혔다(패인 ⚙·⋯ 메뉴와 같은 처리).
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || this.menu.hidden) return;
      e.preventDefault(); // escapeTaken·채널 추가 서랍이 defaultPrevented 를 보고 양보한다
      this.openMenu(false);
    });
    window.addEventListener('resize', () => { if (!this.menu.hidden) fitPopover(this.menu, this.chatEl); });
    this.grid.addEventListener('click', (e) => {
      const head = e.target.closest('.ml-mc-cell-head');
      if (head && head.dataset.session) this.onSelect(head.dataset.session);
    });
    listenSessionFeed((p) => this.onEvent(p));
    // 창이 숨은 동안 모아 둔 메시지 — 다시 보이면 새 메시지를 기다리지 않고 바로 붙인다(35차, onEvent).
    document.addEventListener('visibilitychange', () => {
      // [56차 1304-C03] 숨는 순간 아직 붙이지 않은 묶음은 등장 모션 없이 — 보일 때 받아 다음 프레임을 기다리던 후원 카드가 복귀 때 튀었다
      if (this.hiddenNow()) { this.quietPending(); return; }
      if (this.pending.length) this.flush();
    });
    // [39차 IDLE03] 멀티라이브 화면이 숨은 동안(다른 메뉴 — 조상 [hidden])에 모아 둔 줄 — 화면이 다시 보이면(크기가 0 에서 바뀜)
    //   채팅이 조용해도 바로 붙인다(단일 채팅 chat.js 의 shownRo 와 같다).
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => {
        if (!this.pending.length) return;
        if (this.hiddenNow()) this.quietPending(); else this.flush(); // [56차 1304-C03] 화면이 숨을 때(크기 0)도 같다
      }).observe(this.chatEl);
    }
    // 선택 패인 채팅(패널) 목록은 켜 둔 동안 숨는다 — 패널 안내(/help·퇴장·연결 오류)는 보이는 목록에도 띄운다.
    const panel = panelOf(chatEl);
    if (panel) panel.onSystem = (text) => { if (this.on) this.system(null, text); };
    this.applyChrome();
  }

  get on() { return this.mode !== 'off'; }

  /** [56차 1304-C03] 대기 중인 메시지 묶음을 모두 '숨은 동안 받은 줄'로(등장·무지개 없이 그린다). */
  quietPending() {
    for (const e of this.pending) if (e.msgs) e.quiet = true;
  }

  /** 보는 사람이 없는가 — 창이 숨었거나(document.hidden) 멀티라이브 화면이 숨었다(다른 메뉴, 조상 [hidden]). 39차 IDLE03 —
   *  예전엔 창만 봐서, 창을 띄운 채 홈·설정으로 가면 숨은 통합 목록·칸에 줄을 계속 만들고 지웠다. */
  hiddenNow() {
    // [54차 B] 단독 보기에서 채팅을 숨긴 .chat-hidden(display:none)도 — 숨긴 동안 줄을 계속 만들고 붙였다(단일 채팅 listHidden 과 같다).
    //   다시 보이면 아래 ResizeObserver(.ml-chat 크기가 0 에서 바뀜)가 모아 둔 줄을 붙인다.
    return document.hidden || Boolean(this.chatEl.closest('[hidden], .chat-hidden'));
  }

  openMenu(open) {
    const back = !open && this.menu.contains(document.activeElement); // 숨으며 초점이 body 로 떨어지지 않게
    this.menu.hidden = !open;
    this.button.setAttribute('aria-expanded', String(open));
    // 버튼이 도구 서랍 왼쪽 끝이라 오른쪽 정렬 메뉴가 좁은 패널(.ml-chat 은 넘침을 자른다) 왼쪽 밖으로 잘렸다.
    if (open) fitPopover(this.menu, this.chatEl);
    if (back) this.button.focus({ preventScroll: true });
  }

  setMode(mode) {
    if (!MODES.some((m) => m.id === mode) || mode === this.mode) return;
    this.mode = mode;
    try { localStorage.setItem(STORE_KEY, mode); } catch { /* 저장 불가 */ }
    this.applyChrome();
    this.sync();
    if (!this.on) {
      // [55차 B] 끄면 아직 붙이지 않은 대기와 예약도 걷는다 — 붙이기 전에 다시 켜면 닫은 연결의 대기 줄이 새 목록에 붙었다
      flushStarted(this, { ran: false });
      this.pending = [];
      this.pendingCount = 0;
      this.pendingRaw = 0;
      this.pendingDonations = [];
      this.droppedUnread = 0;
      this.mergedCut = false;
      this.cutCells.clear();
      this.burstNext = false;
    }
  }

  applyChrome() {
    this.button.classList.toggle('active', this.on);
    const label = MODES.find((m) => m.id === this.mode).label;
    this.button.title = `채팅 보기: ${label}`;
    this.button.setAttribute('aria-label', this.button.title);
    for (const b of this.menu.querySelectorAll('[data-mc-view]')) {
      const cur = b.dataset.mcView === this.mode;
      b.classList.toggle('active', cur);
      b.setAttribute('aria-checked', String(cur));
    }
    this.chatEl.dataset.mcView = this.mode;
    // 후원 목록 — 켜 둔 동안은 모든 패인(추가 세션)이 채우고, 항목을 누르면 지금 보기(통합 목록·칸)의 그 줄로 간다.
    // 보조 창은 추가 세션을 열지 않으므로(AUX_WINDOW) 선택 패인 채팅으로 둔다.
    const feed = this.on && !AUX_WINDOW;
    panelOf(this.chatEl)?.donations?.setExternal(feed ? 'ml' : null, feed ? {
      findLine: (entry) => this.lineBox().querySelector(`.chat-line[data-id="${CSS.escape(entry.m.id)}"][data-src="${CSS.escape(entry.src ? entry.src.key : '')}"]`),
      presentKeys: () => new Set([...this.lineBox().querySelectorAll('.chat-line.ev[data-id][data-src]')].map((l) => `${l.dataset.src}|${l.dataset.id}`)),
    } : {});
    const shown = this.mode === 'merged' ? 'merged' : (this.mode === 'grid' || this.mode === 'focus') ? 'cells' : null;
    // 보기를 바꾸면 열린 닉네임 말풍선·이 사람만 보기를 걷는다(감춘 목록의 띠가 남지 않게)
    // [54차 B] 그리드↔포커스는 같은 칸 목록이 그대로 보인다 — 말풍선만 닫고 '이 사람 채팅만 보기'는 둔다(예전엔 풀려 1,200줄이 다시 보였다).
    if (shown !== this.shownView) {
      this.lines?.reset();
      this.cellLines?.reset();
    } else if (this.cellLines) for (const v of this.cellLines.views.values()) closeUserPop(v);
    this.panelList.hidden = this.on;
    this.list.hidden = this.mode !== 'merged';
    this.grid.hidden = this.mode !== 'grid' && this.mode !== 'focus';
    // 보이지 않는 보기의 DOM 은 비워 노드 누적을 막는다. 두 보기의 경량 버퍼(mergedBacklog·c.backlog)는 flush 가
    // 늘 채우므로, 보이는 보기가 바뀔 때만 그 버퍼로 목록을 새로 그린다(지난 메시지가 남는다 — 그리드↔포커스는 그대로).
    if (shown !== this.shownView) {
      this.shownView = shown;
      this.stopHigh();
      if (shown !== 'merged' && this.list.childElementCount > 1) this.list.innerHTML = MERGED_EMPTY;
      for (const c of this.conns.values()) if (shown !== 'cells' && c.list && c.list.childElementCount > 1) c.list.innerHTML = CELL_EMPTY;
      // [56차 1737-R03] 지금 연결의 실패 안내(c.failText — 연결·첫 메시지가 지운다)는 경량 버퍼에 없어, 보기를 오가면 다시 그린 목록에서
      //   사라졌다(재시도는 계속 도는데). 다시 그린 뒤 연결마다 한 줄씩 다시 붙인다.
      if (shown === 'merged') {
        refill(this.list, this.mergedBacklog, MAX_LINES, MERGED_EMPTY, 0);
        for (const c of this.conns.values()) if (c.failText) this.drawSystem(c, c.failText);
        this.lines?.afterAppend();
      } else if (shown === 'cells') {
        // [54차 B] 칸마다 붙이고 곧바로 바닥을 재지 않는다 — 8칸이면 붙이기·scrollHeight 읽기를 8번 번갈아 했다. 다 붙인 뒤 한 번에.
        const snaps = [];
        for (const c of this.conns.values()) {
          refill(c.list, c.backlog || [], MAX_CELL_LINES, CELL_EMPTY, RESUME_FOLLOW_MS, snaps);
          if (c.failText) this.drawSystem(c, c.failText, snaps);
        }
        this.cellLines?.afterAppend();
        snapAll(snaps);
      } else {
        this.mergedBacklog = [];
        for (const c of this.conns.values()) c.backlog = [];
      }
    }
    if (this.title) this.title.textContent = TITLES[this.mode];
  }

  /**
   * 사용자가 채팅을 지웠다(⋯ 지우기·⇧⌘K·/clear) — 통합·칸 보기의 줄과 버퍼도 지운다. 예전엔 숨은 선택 패인 목록만
   * 지워져 보이는 통합 목록·칸은 그대로였다. 끔(off)이면 할 일이 없다.
   */
  clearAllByUser() {
    panelOf(this.chatEl)?.clear(true);
    this.clearByUser();
  }

  reconnectAll() {
    panelOf(this.chatEl)?.reconnect();
    if (!this.on) return;
    for (const [id, c] of this.conns) this.connect(id, c);
  }

  /** 통합 목록·모든 칸의 고액 후원 이펙트를 멈춘다 — 보기 바꾸기·지우기. */
  stopHigh() {
    stopHighDonation(this.list);
    for (const c of this.conns.values()) stopHighDonation(c.list);
  }

  clearByUser() {
    if (!this.on) return;
    this.stopHigh();
    this.pending = [];
    this.pendingCount = 0;
    this.pendingRaw = 0;
    this.pendingDonations = [];
    this.droppedUnread = 0;
    this.mergedCut = false;
    this.cutCells.clear();
    for (const c of this.conns.values()) c.pendingCount = 0;
    this.mergedBacklog = [];
    this.lines?.reset();
    this.cellLines?.reset();
    if (this.mode === 'merged') this.list.innerHTML = '<div class="empty">채팅을 지웠습니다</div>';
    for (const c of this.conns.values()) {
      c.backlog = [];
      if (c.list && (this.mode === 'grid' || this.mode === 'focus')) c.list.innerHTML = '<div class="empty">채팅을 지웠습니다</div>';
    }
  }

  /** 지금 보기에서 줄이 보이는 상자 — 통합이면 통합 목록, 그리드·포커스면 칸 묶음. */
  lineBox() {
    return this.mode === 'merged' ? this.list : this.grid;
  }

  /** 패인 구성에 맞춰 추가 세션을 열고 닫고, 칸을 배치한다(render 마다 불린다 — 바뀐 것만 건드린다). */
  sync() {
    const state = this.getState() || {};
    // 멀티라이브 상한을 넘어 숨긴 채널(ml-view-picker.js)은 함께 보는 채팅에서도 뺀다.
    const all = (state.sessions || []).filter((s) => s.chatChannelId && s.inMultiView !== false);
    const sessions = this.on && !AUX_WINDOW ? all : [];
    const hueOf = new Map();
    for (const p of this.getPanes().values()) if (p.sessionId) hueOf.set(p.sessionId, p.hue);
    const keep = new Set();
    for (const s of sessions) {
      keep.add(s.id);
      const name = s.channelName || s.channelId;
      const hue = hueOf.get(s.id);
      let c = this.conns.get(s.id);
      if (c && c.chatChannelId !== s.chatChannelId) { this.drop(s.id, c); c = null; }
      if (!c) {
        c = { key: sessionKey(s.id), chatChannelId: s.chatChannelId, channelId: s.channelId, name, hue: hue ?? 0 };
        c.cell = document.createElement('section');
        c.cell.className = 'ml-mc-cell';
        c.cell.innerHTML = `<button type="button" class="ml-mc-cell-head" data-session="${esc(s.id)}"><i></i><span class="ellipsis"></span><b class="ml-mc-cell-send" title="채팅 입력이 이 채널로 갑니다">입력 대상</b></button>
          <div class="chat-list"><div class="empty">새 메시지를 기다리는 중…</div></div>`;
        c.list = c.cell.querySelector('.chat-list');
        chatFollower(c.list, mlAutoScroll);
        // [64차] 칸 목록도 키보드로 — 통합 목록과 같은 줄 고르기·말풍선·줄 메뉴(merged-lines.js installKeys, 칸 묶음 호스트의 동작을 쓴다)
        this.cellLines.installKeys(c.list, `${name} 채팅 메시지`);
        this.conns.set(s.id, c);
        this.connect(s.id, c);
      }
      c.name = name;
      if (hue != null) c.hue = hue;
      // [36차] 같은 값이면 쓰지 않는다 — 1초 상태마다 칸마다 style 을 다시 써 속성 변경(스타일 무효화)이 났다.
      setStyleVar(c.cell, '--lh', String(Number(c.hue) || 0));
      const label = c.cell.querySelector('.ml-mc-cell-head span');
      if (label.textContent !== name) {
        label.textContent = name;
        // [64차] 칸 목록의 화면 읽기 이름도 채널 이름을 따른다(처음엔 채널 id 였다가 이름이 올 수 있다)
        c.list.setAttribute('aria-label', `${name} 채팅 메시지 — 화살표로 메시지를 고를 수 있습니다`);
      }
      const badge = s.verifiedBadge || '';
      if (c.badge !== badge) {
        c.badge = badge;
        label.nextElementSibling?.classList.contains('vbadge') && label.nextElementSibling.remove();
        label.insertAdjacentHTML('afterend', verifiedBadge(badge, 'sm'));
      }
    }
    for (const [id, c] of this.conns) if (!keep.has(id)) this.drop(id, c);
    if (!sessions.length) { this.lines.reset(); this.cellLines.reset(); }
    this.fever.watch(sessions.map((s) => ({ channelId: s.channelId, name: s.channelName || s.channelId })));
    this.chatEl.classList.toggle('fever-merged', sessions.length > 0);
    this.layoutCells(sessions, state.selectedId);
  }

  connect(id, c) {
    clearTimeout(c.retry);
    c.retry = null;
    // [36차] 벽시계 — performance.now 는 macOS 잠자기 동안 멈춰, 연결하고 곧 잠들었다 깬 뒤의 진짜 끊김을 '연결 직후'로 보고 무시했다.
    c.connectAt = Date.now();
    sessionDeliveryReady().then(() => {
      if (this.conns.get(id) === c) return api.chatConnect(c.chatChannelId, c.channelId, c.key);
    }).catch((e) => {
      if (this.conns.get(id) !== c) return;
      // [54차 B] 같은 실패가 이어지면 안내는 한 번만, 다시 시도 간격은 늘린다(최대 1분) — 예전엔 4초마다 다시 붙고 안내를 한 줄씩 쌓아,
      //   토큰 오류가 이어지면 패인 4개에 1분 60번 요청하고 가린 창에서 돌아오면 같은 안내 20줄을 한꺼번에 그렸다.
      c.fails = (c.fails || 0) + 1;
      const text = `${c.name} 채팅에 연결하지 못했습니다 — ${e.message}`;
      if (text !== c.failText) { c.failText = text; this.system(c, text); }
      this.scheduleReconnect(id, c, Math.min(60000, RECONNECT_MS * 2 ** Math.min(4, c.fails - 1)));
    });
  }

  /** 끊긴 칸을 잠시 뒤 다시 연결한다 — 그사이 엔진이 다시 붙거나 메시지가 오면 취소된다. */
  scheduleReconnect(id, c, ms = RECONNECT_MS) {
    if (c.retry) return;
    c.retry = setTimeout(() => {
      c.retry = null;
      if (this.conns.get(id) !== c) return;
      // 다시 붙으면 오는 최근 50줄 중 칸에 이미 있는 줄은 onEvent 가 id 로 거른다(놓친 줄만 붙는다).
      this.connect(id, c);
    }, ms);
  }

  drop(id, c) {
    this.conns.delete(id);
    clearTimeout(c.retry);
    dropHighDonation(c.list);
    c.cell.remove();
    api.chatDisconnect(c.key).catch(() => {});
    // [36차] 숨은 창에서 모아 둔 이 패인 메시지 — 칸은 사라지므로 칸 몫만 뺀다. 통합 몫·후원은 남긴다(보이는 창이었다면 이미 통합
    //   목록·후원 목록에 들어가 있었고, 닫은 패인의 지난 줄·후원은 지우지 않는다). 예전엔 flush 가 '그사이 닫힌 패인'으로 보고 둘 다
    //   버려, 숨은 동안 채팅 채널이 바뀐(방송 다시 시작) 패인의 메시지·후원이 사라졌다.
    for (const e of this.pending) if (e.c === c && e.msgs) e.cell = false;
    // [54차 B] 칸에만 붙일 묶음(재연결 기록)은 그릴 곳이 없다 — 바로 걷는다. 남겨 두면 다음 묶음의 대기 상한(MAX_PENDING_RAW)
    //   검사에 들어가 남은 세션의 통합 묶음이 먼저 밀려나고, 돌아올 때 기존 통합 목록까지 지웠다.
    if (this.pending.some((e) => e.msgs && !e.merged && !e.cell)) {
      this.pending = this.pending.filter((e) => {
        if (!e.msgs || e.merged || e.cell) return true;
        this.pendingRaw -= e.msgs.length;
        return false;
      });
    }
    c.pendingCount = 0;
    this.cutCells.delete(c);
  }

  /**
   * 입력 옆 보낼 채널 이름 — 함께 보는 채팅(통합·그리드·포커스)에서 입력은 선택 패인으로 가는데, 통합 목록에는 '입력 대상' 칸 표시가
   * 없어 어디로 보내는지 이름이 어디에도 없었다. 바뀔 때만 쓴다(1초 상태마다 같은 글을 쓰지 않게).
   */
  syncSendTo(name) {
    const form = this.chatEl.querySelector('.chat-input');
    if (!form) return;
    let tag = form.querySelector(':scope > .ml-mc-send-to');
    if (!name) { if (tag && !tag.hidden) tag.hidden = true; return; }
    if (!tag) {
      tag = document.createElement('span');
      tag.className = 'ml-mc-send-to';
      tag.id = 'ml-mc-send-to';
      form.prepend(tag);
      form.querySelector('input')?.setAttribute('aria-describedby', tag.id);
    }
    const text = `${name}에게`;
    if (tag.textContent !== text) { tag.textContent = text; tag.title = `채팅 입력이 ${name} 채널로 갑니다 — 패인을 고르면 바뀝니다`; }
    if (tag.hidden) tag.hidden = false;
  }

  /** 칸 순서·크기 — 그리드는 패인 순서대로 고르게, 포커스는 선택 패인을 맨 위에 크게. */
  layoutCells(sessions, selectedId) {
    const grid = this.grid;
    // 선택 패인에 칸이 없으면(채팅 채널이 없는 오프라인 패인·숨긴 채널) 포커스할 칸이 없다 — 예전엔 그 id 까지 세어 맨 위 큰 줄을
    // 다른 칸이 '메인' 표시 없이 차지하고 맨 아래에 빈 줄이 남았다(26차). 칸이 있는 id 만 두고, 선택 칸이 없으면 고르게 나눈다.
    const ids = sessions.map((s) => s.id).filter((id) => this.conns.has(id));
    const focus = this.mode === 'focus' && ids.includes(selectedId);
    const order = focus ? [selectedId, ...ids.filter((id) => id !== selectedId)] : ids;
    // 문서 순서도 보이는 순서와 같게(27차) — 예전엔 CSS order 로만 올려, 포커스 보기의 맨 위 큰 칸이 Tab·화면 읽기 순서로는
    // 중간이나 끝이었다. 옮기는 칸은 목록 스크롤 자리가 지워지므로 되돌리고(아래 배치가 바뀌면 어차피 바닥으로 맞춘다), 칸 머리에
    // 있던 키보드 초점도 되돌린다.
    const focused = grid.contains(document.activeElement) ? document.activeElement : null;
    order.forEach((id, i) => {
      const c = this.conns.get(id);
      const at = grid.children[i];
      if (at !== c.cell) {
        // [55차 B] 숨은 그리드(통합·끔 보기)는 문서 순서만 맞춘다 — 비운 칸의 스크롤을 읽고 되쓸 까닭이 없다
        if (grid.hidden) grid.insertBefore(c.cell, at || null);
        else {
          const top = c.list.scrollTop;
          grid.insertBefore(c.cell, at || null);
          c.list.scrollTop = top;
        }
      }
      setStyle(c.cell, 'order', String(i));
      c.cell.classList.toggle('main', focus && id === selectedId);
      c.cell.classList.toggle('selected', id === selectedId);
      // 칸 머리는 그 패인을 고르는 단추 — 지금 입력 대상인지 화면 읽기에도(26차)
      const head = c.cell.querySelector('.ml-mc-cell-head');
      if (id !== selectedId) head.removeAttribute('aria-current');
      else if (head.getAttribute('aria-current') !== 'true') head.setAttribute('aria-current', 'true');
    });
    if (focused && focused.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
    this.syncSendTo(this.on && this.mode !== 'off' ? this.conns.get(selectedId)?.name || '' : '');
    const n = order.length;
    grid.classList.toggle('focus', focus);
    setStyleVar(grid, '--mc-n', String(Math.max(1, n)));
    // 포커스 — 메인 칸 160px·나머지 90px 아래로는 줄이지 않고 넘치면 격자가 스크롤한다(ml-mc-grid)
    setStyle(grid, 'gridTemplateRows', focus && n > 1 ? `minmax(160px, 3fr) repeat(${n - 1}, minmax(90px, 1fr))` : '');
    // 칸 크기가 바뀌면(보기·선택·패인 수) 최신 메시지가 잘리지 않게 바닥으로 맞춘다.
    const sig = `${this.mode}|${order.join(',')}`;
    // [41차 M-29] 다음 프레임 하나로 모으고, 그때 배치가 마지막으로 맞춘 것과 같으면(한 작업 안 그리드→포커스→그리드 왕복)
    //   건너뛴다. 바닥을 따라가던 칸만 내린다 — 예전엔 서명이 바뀔 때마다 rAF 를 하나씩 걸고 모든 칸을 따라가기로 돌려,
    //   위로 올려 읽던 칸이 바닥으로 튀었다.
    if (sig !== this.layoutSig) {
      this.layoutSig = sig;
      // 포커스 보기에서 다른 칸을 고르면 그 칸이 맨 위로 간다 — 칸이 많아 격자를 내려 둔 채면 고른(입력) 칸이 화면 밖에 남았다.
      if (focus && this.focusCell !== selectedId) this.gridToTop = true;
      this.focusCell = focus ? selectedId : null;
      // [56차 1726-C03] 숨은 그리드(통합·끔 보기)는 바닥 맞추기를 예약하지 않는다 — 다시 보일 때 칸을 새로 채우며(refill) 바닥에서 시작한다.
      //   예약 뒤 보기가 바뀌었을 수 있어 콜백에서도 본다.
      if (!this.layoutRaf && !grid.hidden) {
        this.layoutRaf = requestAnimationFrame(() => {
          this.layoutRaf = 0;
          if (this.gridToTop && !this.grid.hidden) this.grid.scrollTop = 0; // 칸마다의 목록 스크롤은 그대로 둔다
          this.gridToTop = false;
          if (this.grid.hidden || this.layoutSig === this.snappedSig) return;
          this.snappedSig = this.layoutSig;
          for (const c of this.conns.values()) { const f = chatFollower(c.list); if (f.stuck && f.enabled()) f.snap(); }
        });
      }
    }
  }

  onEvent(p) {
    if (!this.on || !p || !p.event || typeof p.session !== 'string' || !p.session.startsWith('mlx:')) return;
    const c = this.conns.get(p.session.slice(4));
    if (!c || c.key !== p.session) return;
    const ev = p.event;
    if (ev.chatChannelId && ev.chatChannelId !== c.chatChannelId) return; // 바꾸기 전 채널의 늦은 메시지
    // 연결 상태 — 선택 패인이 아닌 칸은 상태 표시가 없어, 끊긴 채 남으면 칸이 조용히 멈춰 보였다.
    const state = ev.type === 'state' ? ev.state : ev.type;
    // 다시 연결하며 떼어 낸 이전 엔진의 '끊김'이 늦게 올 수 있다 — 연결 직후 것은 무시한다(되풀이 재연결 방지).
    const down = state === 'disconnected' || state === 'failed';
    const sinceConnect = Date.now() - (c.connectAt || 0);
    // [81차] 이 연결이 이미 붙은(connected) 뒤 가드 안에 온 끊김은 떼어 낸 이전 엔진의 늦은 소식이다 — 칸을 '끊김'으로 칠하지 않는다
    //   (예전엔 그대로 칠해 멀쩡한 칸이 다음 메시지가 올 때까지 빨간 점이었다).
    const stale = down && sinceConnect >= 0 && sinceConnect <= RECONNECT_MS && (c.upAt || 0) >= (c.connectAt || 0);
    if (!stale && (down || state === 'connected' || state === 'connecting' || state === 'reconnecting')) { markCellState(c, state); feverLink(c.channelId, state); }
    if (state === 'connected') c.upAt = Date.now();
    if (down) {
      // 엔진이 재연결을 다 쓰고 스스로 다시 시도하려 기다리는 중(소진 뒤 약 60초, Rust engine `Failed` 사유 "잠시 후 자동으로
      // 다시 시도합니다")이면 새 엔진을 만들지 않는다 — 예전엔 4초 뒤 새로 붙여 엔진의 대기·백오프를 매번 처음부터 돌렸다.
      if (state === 'failed' && selfRetrying(ev)) { clearTimeout(c.retry); c.retry = null; return; }
      // 경과가 음수(연결 뒤 시계를 뒤로 돌림)면 가드가 끝난 것으로 본다 — 무시하면 진짜 끊김에도 칸이 끊긴 채 남았다(PR #210 3차 리뷰).
      const age = sinceConnect;
      if (age < 0 || age > RECONNECT_MS) this.scheduleReconnect(p.session.slice(4), c);
      else if (!stale) {
        // [81차] 연결 직후(가드 안) 끊김 — 예전엔 그냥 버려, 새 엔진이 붙기도 전에 진짜로 끊긴 칸은 다시 예약되지 않고 '끊김'으로 멈췄다.
        //   가드가 끝날 때 한 번 더 본다 — 그사이 이 연결이 붙었으면(connected) 늦은 소식이었으니 두고, 아니면 다시 붙인다.
        const id = p.session.slice(4);
        const at = c.connectAt;
        if (!c.retry) {
          c.retry = setTimeout(() => {
            c.retry = null;
            if (this.conns.get(id) !== c || c.connectAt !== at || (c.upAt || 0) >= at) return;
            this.connect(id, c);
          }, Math.max(0, RECONNECT_MS - age) + 50);
        }
      }
      return;
    }
    if (state === 'connected' || state === 'connecting' || state === 'reconnecting') {
      clearTimeout(c.retry); c.retry = null;
      if (state === 'connected') { c.fails = 0; c.failText = ''; } // [54차 B] 붙었으면 실패 간격·안내를 처음부터
      return;
    }
    // 관리자 삭제 — 통합 줄과 칸 줄 모두(예전엔 받지 않아 지워진 메시지가 남았다). 아직 붙이지 않은 것도.
    if (ev.type === 'blinded') { this.applyBlind(c, ev.messageId, ev.blindText); return; }
    if (ev.type !== 'messages') return;
    c.upAt = Date.now();
    if (c.cell?.dataset.state) markCellState(c, 'connected'); // 메시지가 오면 이어진 것이다
    clearTimeout(c.retry);
    c.retry = null;
    c.fails = 0;
    c.failText = '';
    if (!ev.messages || !ev.messages.length) return;
    countSessionConsumed(ev.messages);
    // 지난 기록(입장·다시 붙기)에는 칸에 이미 있는 줄이 섞여 온다 — id 로 걸러 놓친 줄만 붙인다(단일 채팅 withoutPresent 와 같다).
    // 예전엔 다시 붙을 때 오는 최근 50줄을 통째로 버려, 끊긴 사이 오간 말이 빠졌다.
    // 칸 몫과 통합 몫을 나눠 거른다(PR #210 리뷰 C) — 칸에는 그 칸에 없는 줄을 모두(새로 생긴 칸은 최근 기록 전부), 통합 목록에는
    //   같은 채팅 채널 줄이 이미 있으면 빼고(닫았다 다시 넣은 패인의 옛 대기·통합 버퍼, 리뷰 B) 한 번만.
    // 지난 기록에 가려진 채 온 메시지 — 이미 그렸거나 대기 중인 원문을 먼저 가린다(아래 거르기가 id 중복으로 버린다).
    if (ev.recent) for (const m of ev.messages) if (m && m.isBlinded && m.id) this.applyBlind(c, m.id, m.content);
    const cellMsgs = ev.recent ? this.withoutPresent(c, ev.messages) : ev.messages.slice();
    if (!cellMsgs.length) return;
    const msgs = ev.recent ? this.withoutMerged(c, cellMsgs) : cellMsgs;
    // 모았다가 프레임마다 한 번 붙인다 — 예전엔 패인마다 이벤트가 올 때마다 두 목록에 붙이고 바닥을 맞췄다(패인 4개면 프레임에 8번).
    // 상한은 '그려질' 줄로 센다 — 필터(후원만 보기·차단·금지어)·/mute 에 걸려 그려지지 않는 메시지는 목록을 넘치게 하지 않는다
    // (예전엔 후원만 보기에서 일반 메시지가 쌓여 보이던 후원 줄까지 걷었다, PR #209 2차 리뷰).
    const hide = panelOf(this.chatEl)?.localHidden || null;
    const count = (list) => list.reduce((k, m) => k + (drawable(m, hide) ? 1 : 0), 0);
    const n = count(msgs);
    // [42차 C-0115-04] 지난 기록·숨은 동안 받은 줄은 등장 모션 없이(quiet → mo-in-done) — 돌아올 때 쌓인 후원 카드·멘션이 한꺼번에 튀었다.
    const quiet = Boolean(ev.recent) || this.hiddenNow();
    if (msgs.length === cellMsgs.length) {
      this.pending.push({ c, msgs, recent: Boolean(ev.recent), merged: true, cell: true, n, quiet });
      c.pendingCount = (c.pendingCount || 0) + n;
      this.pendingRaw += msgs.length;
    } else {
      // 칸에만 붙일 묶음과 통합에만 붙일 묶음 — 같은 자리에 차례로(flush 가 한 구간으로 붙인다)
      const nc = count(cellMsgs);
      this.pending.push({ c, msgs: cellMsgs, recent: Boolean(ev.recent), merged: false, cell: true, n: nc, quiet });
      if (msgs.length) this.pending.push({ c, msgs, recent: Boolean(ev.recent), merged: true, cell: false, n, quiet });
      c.pendingCount = (c.pendingCount || 0) + nc;
      this.pendingRaw += cellMsgs.length + msgs.length;
    }
    this.pendingCount += n;
    const events = msgs.filter((m) => m.kind === 'donation' || m.kind === 'subscription');
    if (events.length) {
      this.pendingDonations.push({ c, msgs: events, recent: Boolean(ev.recent) });
      if (this.pendingDonations.length > MAX_PENDING_DONATIONS) this.pendingDonations.shift();
    }
    this.trimPending(c, hide);
    // [35차] 창이 숨은 동안(트레이·최소화·가려짐)은 모아 두기만 한다 — 예전엔 숨은 창에서도 1초 타이머로 통합 목록·칸에 줄을
    //   만들고 상한 넘은 앞줄을 지웠다. 다시 보이면 visibilitychange 가 한 번에 붙인다(상한 350 안에서).
    // [39차 IDLE03·IDLE05] 줄 붙이기만 미루고 후원 기록(후원 목록)은 숨은 동안에도 도착 즉시 한다 — 줄은 화면에 다시 보일 때
    //   붙이면 되지만, 후원까지 미루면 후원 대기 상한(MAX_PENDING_DONATIONS 묶음)에 바쁜 패인 여럿을 오래 두면 앞선 후원이 밀려
    //   후원 목록에서 빠졌다(차단한 사람의 후원 묶음도 자리를 차지했다). 거르기(차단·/mute)는 보이는 창처럼 기록할 때 한다.
    if (this.hiddenNow()) {
      this.burstNext = true; // [54차 B] 다음 flush 는 가림에서 돌아오는 묶음(burstTail)
      if (this.pendingDonations.length) this.recordDonations(hide);
      return;
    }
    scheduleChatFlush(this, () => this.flush(), { pending: this.pendingCount });
  }

  /**
   * 붙이기 대기의 두 상한(생성자 주석) — '그려질' 줄로 센다. 통합 몫을 넘긴 가장 오래된 묶음은 통합에서 빼고(merged=false), 그 패인의
   * 칸 몫을 넘긴 가장 오래된 묶음은 칸에서 뺀다(cell=false). 남는 줄이 늘 그 목록을 채우므로(≥ 상한) 넘친 목록만 걷어도 비지 않는다.
   * 두 곳 모두에서 빠진 묶음은 버린다. 그려지지 않는 메시지가 끝없이 쌓이지 않게 전체 수도 묶는다(MAX_PENDING_RAW — 오래된 것부터,
   * 통합·칸 몫이 남은 묶음은 그 몫만큼 넘친 것으로 친다).
   */
  trimPending(c, hide) {
    for (const e of this.pending) {
      if (c.pendingCount <= MAX_CELL_LINES) break;
      if (e.c !== c || !e.msgs || !e.cell) continue;
      if (c.pendingCount - e.n < MAX_CELL_LINES) break;
      e.cell = false;
      c.pendingCount -= e.n;
      if (e.n) this.cutCells.add(c);
    }
    for (const e of this.pending) {
      if (this.pendingCount <= MAX_LINES) break;
      if (!e.msgs || !e.merged) continue;
      if (this.pendingCount - e.n < MAX_LINES) break;
      this.dropMerged(e, hide);
    }
    while (this.pendingRaw > MAX_PENDING_RAW) {
      // 그려지지 않는 묶음부터(목록에 빈틈을 만들지 않는다), 없으면 가장 오래된 묶음
      let i = this.pending.findIndex((e) => e.msgs && !e.n);
      if (i < 0) i = this.pending.findIndex((e) => e.msgs);
      if (i < 0) break;
      const [e] = this.pending.splice(i, 1);
      this.pendingRaw -= e.msgs.length;
      if (e.merged) this.dropMerged(e, hide);
      if (e.cell) { e.cell = false; e.c.pendingCount -= e.n; if (e.n) this.cutCells.add(e.c); }
    }
    if (this.pending.some((e) => e.msgs && !e.merged && !e.cell)) {
      this.pending = this.pending.filter((e) => {
        if (!e.msgs || e.merged || e.cell) return true;
        this.pendingRaw -= e.msgs.length;
        return false;
      });
    }
  }

  /** 묶음을 통합 몫에서 뺀다 — 그 묶음의 '새 메시지' 몫은 따로 센다(올려 읽는 중이면 flush 가 안 읽은 수에 더한다). */
  dropMerged(e, hide) {
    e.merged = false;
    this.pendingCount -= e.n;
    if (!e.n) return;
    this.mergedCut = true;
    const solo = this.lines?.soloUid;
    this.droppedUnread += solo ? e.msgs.filter((m) => m.userId === solo && drawable(m, hide)).length : e.n;
  }

  /** 받은 순서대로 모아 둔 후원·구독을 후원 목록에(멀티라이브 통합 채팅이 후원 목록을 채우는 동안만). 채팅 설정(차단·후원 숨김·/mute)을 줄과 같이 따른다. */
  recordDonations(hide = panelOf(this.chatEl)?.localHidden || null) {
    const list = this.pendingDonations;
    this.pendingDonations = [];
    const donations = panelOf(this.chatEl)?.donations;
    if (!donations || donations.external !== 'ml') return;
    // 그사이 닫힌 패인의 후원도 넣는다 — 보이는 창이었다면 이미 들어가 있었다(36차, drop).
    for (const { c, msgs, recent } of list) {
      // /mute 로 숨긴 사람의 후원도 뺀다 — 예전엔 줄은 숨는데 후원 띠·목록에는 계속 떴다(단일 채팅 chat.js 와 같은 기준).
      const shown = msgs.filter((m) => passesFilters(m) && !(hide && hide(m)));
      // cc — 출처 채팅 채널. 나중에 온 가림(applyBlind)을 그 채널 항목에만 넣는다(PR #210 4차 리뷰).
      if (shown.length) donations.add(shown, { fresh: recent ? new Set() : null, src: { key: c.key, name: c.name, hue: c.hue, cc: c.chatChannelId } });
    }
  }

  /**
   * 관리자 삭제(가림)를 같은 채팅 채널의 통합 줄·칸 줄·두 버퍼·메시지 대기·후원 대기에 넣는다. `blinded` 이벤트와, 다시 붙을 때
   * 오는 최근 기록 속 가려진 메시지(isBlinded — 중복으로 걸러지기 전에, PR #210 3차 리뷰)가 쓴다.
   */
  applyBlind(c, messageId, blindText) {
    if (!messageId) return;
    // 같은 채팅 채널의 닫힌 칸이 남긴 통합 줄(다른 세션 키)도 가린다(PR #210 리뷰 A).
    const keys = new Set([c.key]);
    for (const it of this.mergedBacklog) if (it.cc && it.cc === c.chatChannelId) keys.add(it.src);
    // [56차 2004-R02] 채팅방까지 맞춘다 — 같은 패인 키로 방을 바꾸면(세션 키 재사용) 새 방의 가림이 옛 방의 같은 ID 줄·버퍼·후원까지 가렸다.
    //   방을 모르는 옛 항목만 세션 키로 본다. 같은 방을 새 패인으로 다시 연 줄(다른 키·같은 방)은 예전처럼 가린다.
    for (const key of keys) blindMergedLines(key === c.key ? [this.list, c.list] : [this.list], key, messageId, blindText, c.chatChannelId);
    const maskItem = (it) => {
      if ((it.cc ? it.cc === c.chatChannelId : it.src === c.key) && it.m && it.m.id === messageId) {
        it.m = { ...it.m, isBlinded: true, content: blindText || BLIND_TEXT, emojis: {} };
      }
    };
    for (const it of this.mergedBacklog) maskItem(it);
    if (c.backlog) for (const it of c.backlog) maskItem(it);
    // 대기·후원 대기 — 연결 객체가 아니라 채팅 채널로 맞춘다. 숨은 동안 닫았다 다시 넣은 패인은 옛 칸의 대기(통합 몫·후원)가
    //   남는데, 예전엔 새 칸으로 온 가림이 그것을 지나쳐 다시 보일 때 원문이 통합 목록·후원 목록에 떴다(PR #210 리뷰 A).
    for (const e of this.pending) {
      if (!e.msgs || !sameChat(e.c, c)) continue;
      const msgs = e.msgs;
      const i = msgs.findIndex((m) => m.id === messageId);
      if (i >= 0) msgs[i] = { ...msgs[i], isBlinded: true, content: blindText || BLIND_TEXT, emojis: {} };
    }
    for (const d of this.pendingDonations) {
      if (!sameChat(d.c, c)) continue;
      const i = d.msgs.findIndex((m) => m.id === messageId);
      if (i >= 0) d.msgs[i] = { ...d.msgs[i], isBlinded: true, content: blindText || BLIND_TEXT, emojis: {} };
    }
    // 이미 기록된 후원 목록·띠 — 같은 채팅 채널 항목만(PR #210 4차 리뷰). 예전엔 버퍼·대기만 가려 기록된 후원에 원문이 남았다.
    const donations = panelOf(this.chatEl)?.donations;
    if (donations && donations.external === 'ml') {
      donations.blind(messageId, blindText || BLIND_TEXT, (x) => Boolean(x.src && (x.src.cc ? x.src.cc === c.chatChannelId : x.src.key === c.key)));
    }
  }

  /** 칸(버퍼·붙이기 대기)에 이미 있는 메시지(id)는 뺀다 — 지난 기록 묶음에만 쓴다. */
  withoutPresent(c, messages) {
    const have = new Set();
    for (const it of c.backlog || []) if (it.m && it.m.id) have.add(it.m.id);
    for (const e of this.pending) if (e.c === c && e.msgs && e.cell) for (const m of e.msgs) if (m.id) have.add(m.id);
    return have.size ? messages.filter((m) => !m.id || !have.has(m.id)) : messages.slice();
  }

  /**
   * 통합 목록에 이미 있거나 붙일 같은 채팅 채널 메시지(id)는 뺀다 — 지난 기록 묶음에만 쓴다. 숨은 동안 닫았다 다시 넣은 패인은 새 연결
   * 객체·새 세션 키라 옛 칸의 대기 줄(통합 몫으로 남김)과 통합 버퍼를 채팅 채널로 찾는다(PR #210 리뷰 B). 칸 버퍼가 상한에 잘려 칸에는
   * 없지만 통합 목록에는 있는 줄도 다시 붙지 않는다.
   */
  withoutMerged(c, messages) {
    const have = new Set();
    for (const it of this.mergedBacklog) if (it.cc && it.cc === c.chatChannelId && it.m && it.m.id) have.add(it.m.id);
    for (const e of this.pending) if (e.msgs && e.merged && sameChat(e.c, c)) for (const m of e.msgs) if (m.id) have.add(m.id);
    return have.size ? messages.filter((m) => !m.id || !have.has(m.id)) : messages;
  }

  /** 모아 둔 메시지를 통합 목록과 칸에 붙인다 — 단일 채팅과 같은 줄 렌더러(묶음·아바타·이모티콘 단독 확대·줄 메뉴). */
  flush() {
    // 숨은 창이면 붙이지 않는다 — 보일 때 걸어 둔 예약(250ms 대체 타이머)이 숨은 뒤 울려도(rAF 는 멈춘다) 기다린다. 다시 보이면
    // visibilitychange 가 붙인다(PR #209 리뷰).
    if (this.hiddenNow()) { flushStarted(this, { ran: false }); return; }
    flushStarted(this);
    // [54차 B] 끝 구간만 그리기(burstTail)는 가림에서 돌아온 묶음에만 — 보이는 칸에 재연결 기록이 41줄 넘게 오면 기존 줄까지 걷었다.
    const burst = Boolean(this.burstNext);
    this.burstNext = false;
    const batch = this.pending;
    this.pending = [];
    this.pendingCount = 0;
    this.pendingRaw = 0;
    for (const c of this.conns.values()) c.pendingCount = 0;
    const droppedUnread = this.droppedUnread;
    this.droppedUnread = 0;
    let cutNow = null;
    if (this.mergedCut || this.cutCells.size) {
      // 모아 두다 버린 메시지가 있다 — 남은 줄만 그리면 앞 줄(숨기기 전)과 새 줄 사이에 버린 만큼 빈틈이 생긴다. 넘친 목록은 붙일 줄
      // (상한 이상 남겼다)이 목록을 다 채우므로 앞 줄을 걷는다 — 통합은 mergedCut 일 때, 칸은 넘친 패인만. 경량 버퍼도 같이 비운다
      // (보기를 바꿔 다시 그릴 때도 빈틈이 없게). 따라가기·안 읽은 수·이 사람 글만 보기는 그대로 둔다 — 걷은 줄에 붙은 말풍선만 닫는다.
      if (this.mergedCut) {
        this.mergedBacklog = [];
        if (dropLines(this.list) && this.lines) for (const v of this.lines.views.values()) closeUserPop(v);
      }
      for (const c of this.cutCells) {
        c.backlog = [];
        if (c.list && dropLines(c.list) && this.cellLines) for (const v of this.cellLines.views.values()) closeUserPop(v);
      }
      cutNow = { merged: this.mergedCut, cells: [...this.cutCells] };
      this.mergedCut = false;
      this.cutCells.clear();
    }
    // /mute(선택 패인 채팅 패널의 localHidden) — 통합·칸 목록도 같은 기준으로 거른다(버퍼에도 남겨 다시 그릴 때도).
    const hide = panelOf(this.chatEl)?.localHidden || null;
    // 숨은 동안의 안내는 그 자리(앞서 온 메시지 뒤)에 그린다 — 안내 사이 구간마다 붙인다.
    let run = [];
    const drawn = new Set();
    // [42차 C-0115-02·03] 바닥 맞추기(scrollHeight 읽기)는 모든 구간·안내를 붙이고 '이 사람만 보기' 표시까지 단 뒤에 목록마다 한 번 —
    //   예전엔 안내 사이 구간마다 맞췄고(통합: 안내 20개면 41번), 새 줄이 아직 display:none 인 채 바닥을 재 최신 줄이 아래에 가렸다.
    const snaps = [];
    const high = []; // 고액 후원 이펙트를 낼 줄 { list, lines } — 모든 구간을 붙이고 바닥을 맞춘 뒤 재생한다
    // [55차 B] 안내를 그린 뒤의 구간은 끝만 그리기(burstTail — 목록을 비운다)를 하지 않는다 — 방금 붙인 안내까지 지웠다
    let sysDrawn = false;
    for (const e of batch) {
      if (e.sys != null) {
        if (run.length) { this.appendRun(run, hide, drawn, snaps, burst && !sysDrawn, high); run = []; }
        this.drawSystem(e.c, e.sys, snaps, e.at);
        sysDrawn = true;
        continue;
      }
      // 그사이 닫힌 패인 — 칸은 없다(drop 이 칸 몫을 뺐다). 통합 몫은 보기가 켜져 있으면 붙인다(36차, drop).
      if (this.conns.get(e.c.key.slice(4)) !== e.c && (!this.on || !e.merged)) continue;
      run.push(e);
    }
    if (run.length) this.appendRun(run, hide, drawn, snaps, burst && !sysDrawn, high);
    snapAll(snaps);
    for (const { list, lines } of high) playHighDonations(list, lines);
    // 통합 몫에서 빠진 묶음의 '새 메시지' 몫 — 올려 읽는 중이면 그렸다가 잘렸을 때처럼 센다(따라가는 중이면 볼 것이 없다).
    // [54차 B] 따라가기는 stuck 과 자동 스크롤 설정을 함께 본다(남은 줄과 같은 기준) — 바닥에서 자동 스크롤을 끄면 버린 줄이 빠졌다.
    const mf = chatFollower(this.list);
    if (droppedUnread && this.mode === 'merged' && this.lines?.jump && !(mf.stuck && mf.enabled())) {
      this.lines.unread += droppedUnread;
      this.lines.renderJump();
    }
    // 후원 목록 — 줄을 붙인 뒤에 넣어야 목록이 '채팅에 있는 줄'로 그린다. 받은 순서대로, 한 번씩.
    this.recordDonations(hide);
    if (cutNow) {
      // 걷은 목록에 붙일 줄이 없으면(그 패인 메시지를 다 버렸거나 그사이 닫힘) 빈 안내를 둔다.
      if (cutNow.merged && !this.list.firstElementChild) this.list.innerHTML = MERGED_EMPTY;
      for (const c of cutNow.cells) if (c.list && !drawn.has(c) && !c.list.firstElementChild) c.list.innerHTML = CELL_EMPTY;
    }
  }

  /** 대기 묶음 한 구간을 경량 버퍼와 지금 보이는 보기에 붙이고 후원을 기록한다. `drawn` 에 줄을 붙인 칸을, `high` 에 고액 후원 줄을 모은다. */
  appendRun(entries, hide, drawn, snaps, burst = true, high = []) {
    const noteHigh = (list, picks, follow) => { if (follow && picks.length) high.push({ list, lines: highDonationLines(list, picks) }); };
    const items = [];
    const cells = new Map();
    for (const { c, msgs, merged, cell, quiet, recent } of entries) {
      const style = `--lh:${Number(c.hue) || 0}`;
      if (merged) for (const m of msgs) items.push({ m, name: c.name, style, src: c.key, cc: c.chatChannelId, hide, quiet, recent });
      if (!cell) continue;
      if (!cells.has(c)) cells.set(c, []);
      for (const m of msgs) cells.get(c).push({ m, style, src: c.key, cc: c.chatChannelId, hide, quiet }); // cc — [56차 2004-R02]
      drawn.add(c);
    }
    // 두 보기의 경량 버퍼는 늘 채우고(보기를 바꾸면 이것으로 다시 그린다), DOM 에는 지금 보이는 보기만 붙인다
    // (DOM 노드·강제 레이아웃 절반 절감). 예전엔 보이는 보기의 줄을 버퍼에 남기지 않아 통합→그리드→통합이면 지난 줄이 사라졌다.
    if (items.length) {
      this.mergedBacklog.push(...items);
      if (this.mergedBacklog.length > MAX_LINES) this.mergedBacklog.splice(0, this.mergedBacklog.length - MAX_LINES);
    }
    for (const [c, cellItems] of cells) {
      if (!c.backlog) c.backlog = [];
      c.backlog.push(...cellItems);
      if (c.backlog.length > MAX_CELL_LINES) c.backlog.splice(0, c.backlog.length - MAX_CELL_LINES);
    }
    if (this.mode === 'merged') {
      if (items.length) {
        const shown = burst ? this.burstTail(this.list, items, BURST_MERGED_MAX, this.lines) : items;
        const picks = [];
        const r = appendTo(this.list, mergedItemsHtml(shown, this.list.lastElementChild, picks), MAX_LINES, snaps, 0);
        noteHigh(this.list, picks, r.follow);
        // [55차 B] 지난 기록(재연결)은 '새 메시지'로 세지 않는다(단일 채팅·멀티채팅 통합과 같다)
        let old = 0;
        if (!r.follow) for (const it of shown) if (it.recent && drawable(it.m, it.hide)) old += 1;
        this.lines.afterAppend(Math.max(0, r.added - old), r.follow);
        if (r.cut) this.lines.refreshSoloCount(); // [56차 1029-C03]
        if (globalThis.__cviewPerf) globalThis.__cviewPerf.chatLines += r.added; // [55차 B] 전환 표본의 채팅 줄 수에 넣는다
      }
    } else if (this.mode === 'grid' || this.mode === 'focus') {
      // 칸마다 붙이기(쓰기)를 먼저 다 하고 바닥 맞추기(읽기)는 flush 끝에 한 번에(snaps) — 칸 수만큼 강제 레이아웃이 일어나지 않게.
      // [56차 1029-C03] 이 사람만 보기 표시는 붙인 칸에서만 찾고, 수는 새 표시가 있거나 앞줄을 잘랐을 때만 다시 센다
      const touched = [];
      let cut = false;
      for (const [c, cellItems] of cells) {
        const shown = burst ? this.burstTail(c.list, cellItems, BURST_CELL_MAX, this.cellLines) : cellItems;
        const picks = [];
        const r = appendTo(c.list, mergedItemsHtml(shown, c.list.lastElementChild, picks), MAX_CELL_LINES, snaps);
        noteHigh(c.list, picks, r.follow);
        if (r.added) touched.push(c.list);
        if (r.cut) cut = true;
        if (globalThis.__cviewPerf) globalThis.__cviewPerf.chatLines += r.added; // [55차 B]
      }
      this.cellLines.afterAppend(0, true, touched);
      if (cut) this.cellLines.refreshSoloCount();
    }
  }

  /** 바닥을 따라가는 목록에 한 번에 cap 줄 넘게 붙이게 되면 — 옛 줄을 걷고 끝 cap 줄만 그린다(BURST_* 설명). */
  burstTail(list, items, cap, lines) {
    // [54차 B] '이 사람 채팅만 보기' 중이면 자르지 않는다 — 끝 cap 줄에 그 사람 글이 없으면 유일한 일치 줄까지 버렸다(멀티채팅 통합과 같은 규칙)
    if (!list || items.length <= cap || lines?.soloUid) return items;
    // 상한은 실제로 그려질 줄(필터·차단·/mute 를 거친 것)로 잰다 — 예전엔 숨길 메시지까지 세어, '후원만 보기' 중에 옛 줄을 걷고
    // 끝 원본만 남겨 보이던 후원이 사라졌다(감사 0154-C01·0308-C01)
    const vis = items.filter((it) => drawable(it.m, it.hide));
    const f = chatFollower(list);
    if (vis.length <= cap || !f.stuck || !f.enabled()) return items;
    if (dropLines(list) && lines) for (const v of lines.views.values()) closeUserPop(v);
    return vis.slice(-cap);
  }

  /** @param {object|null} c 칸 — 없으면(패널 안내) 선택 패인 칸 */
  system(c, text) {
    // 숨은 창이면 줄을 만들지 않고 대기에 넣는다 — 다시 보이면 앞서 온 메시지 뒤 제자리에 그린다(PR #209 리뷰). 숨은 동안 쌓이는
    // 안내는 드물지만(연결 끊김·/help) 끝없이 쌓이지 않게 최근 것만 둔다.
    if (this.hiddenNow()) {
      this.burstNext = true;
      // [55차 B] 패널 안내(c 없음)는 지금 선택 패인의 칸을 적어 둔다 — 돌아올 때의 선택 패인에 붙어 다른 칸에 오류가 떴다
      const at = c ? null : this.conns.get((this.getState() || {}).selectedId) || null;
      this.pending.push({ c, sys: text, at });
      let n = 0;
      for (let i = this.pending.length - 1; i >= 0; i--) if (this.pending[i].sys != null && ++n > MAX_HIDDEN_NOTICES) this.pending.splice(i, 1);
      return;
    }
    // 앞서 온 메시지 뒤에 — [55차 B] 대기 끝에 넣어 한 번에 붙인다(붙이기·바닥 맞추기·안내·바닥 맞추기로 두 번 쟀다)
    if (this.pending.length) { this.pending.push({ c, sys: text }); this.flush(); return; }
    this.drawSystem(c, text);
  }

  /** 안내 알약 한 줄을 지금 보기에 그린다. */
  drawSystem(c, text, snaps = null, at = undefined) {
    // at — 숨은 동안 적어 둔 칸(위 system). 그 칸이 닫히거나 바뀌었으면 칸에는 붙이지 않는다.
    const cell = c || (at !== undefined ? (at && [...this.conns.values()].includes(at) ? at : null) : this.conns.get((this.getState() || {}).selectedId) || null);
    // 단일 채팅·멀티채팅 통합과 같은 안내 알약(.sys-pill) — 예전엔 맨 글자가 줄 가운데 떠 다른 목록의 안내와 모양이 달랐다.
    // 통합 목록에서는 어느 패인 안내인지 앞에 이름을 붙인다(멀티채팅 통합 appendMergedSystem 과 같다).
    const label = this.mode === 'merged' && c && c.name && !String(text).startsWith(c.name) ? `${c.name} · ${text}` : text;
    const line = `<div class="chat-line system"><span class="sys-pill">${esc(label)}</span></div>`;
    // [56차 1029-C03] 안내가 앞줄을 잘랐으면 '이 사람 채팅만 보기' 수를 다시
    if (this.mode === 'merged') { if (appendTo(this.list, line, MAX_LINES, snaps, 0).cut) this.lines?.refreshSoloCount(); }
    else if ((this.mode === 'grid' || this.mode === 'focus') && cell?.list) { if (appendTo(cell.list, line, MAX_CELL_LINES, snaps).cut) this.cellLines?.refreshSoloCount(); }
  }
}
