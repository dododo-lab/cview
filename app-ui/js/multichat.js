// 멀티채팅 — 원본 MultiChatView / MergedChatView / MultiChatSearchView / MultiChatOverviewView.
// MUL-01 여러 채널 채팅(탭·그리드, 추가·닫기, 세션 기억), MUL-02 통합(머지) 채팅(한 타임라인, 보낼 채널 선택),
// MUL-03 메시지 검색(⌥⌘F)·다음/이전 채널(⌃⇥), MUL-04 개요 칩(상태·분당 메시지).
// 채널마다 Rust 추가 채팅 세션(`mc:<channelId>`)을 연다.
// 역할별 파일로 나눴다(모듈 분할) — 여기엔 생성자·복원/저장·채널 추가/닫기·그리기·통합 입력 상태·누르기만 남기고 mixMethods 로 붙인다:
//   multichat-lines(통합 줄 도우미), -overview(개요 칩·순서 바꾸기), -backlog(통합 받기·대기열·붙이기), -merged(통합 그리기·보내기),
//   -search(메시지 검색), -presets(채널 조합 저장·열기). 개요 5초 타이머는 이 파일 생성자에 그대로 둔다(놀고 있는 창 검사가 파일 이름으로 센다).
import { isCommandText } from './chat-send.js';
import { api } from './api.js';
import { listenSessionFeed } from './chat-delivery.js';
import { esc, toast } from './dom.js';
import { ChatPanel } from './chat.js';
import { ChatComposer } from './chat-composer.js';
import { MergedLineHost } from './merged-lines.js';
import { applyChatSkin } from './chat-extras.js';
import { onChatPrefs } from './chat-prefs.js';
import { kbd } from './platform.js';
import { chatFollower } from './chat-follow.js';
import { MultiLiveAddDrawer } from './ml-add-drawer.js';
import { armConfirm } from './confirm.js';
import { verifiedBadge } from './verified-badge.js';
import { keepReadingPlace } from './splitter.js';
import { mixMethods } from './mixin.js';
import { mergedAutoScroll, mergedChatStyle, applyMergedStyle, setMergedChatStyle, mergedItemsHtml, BLIND_TEXT } from './multichat-lines.js';
import { overviewMethods, ICON_CLOSE } from './multichat-overview.js';
import { backlogMethods, MERGED_BACKLOG } from './multichat-backlog.js';
import { mergedMethods } from './multichat-merged.js';
import { searchMethods } from './multichat-search.js';
import { presetMethods, ICON_PRESET } from './multichat-presets.js';
import { friendlyError } from './cards.js';
import { watchEdges } from './a11y.js';
import { visibleInterval } from './visible-interval.js';
import { FeverSlot } from './chat-fever.js';
import { stopHighDonation } from './chat-high-fx.js';

// 나눈 파일(모듈 분할) — 바깥에서 쓰던 이름은 여기서 그대로 내보낸다.
export {
  lineMatches, lineSearchText, mergedChatStyle, applyMergedStyle, setMergedChatStyle, mergedItemsHtml, mergedLinesHtml, blindMergedLines,
} from './multichat-lines.js';

// 창마다 세션을 따로 — 메인 창 멀티채팅 화면과 멀티채팅 창이 같은 'mc:<채널>' 을 쓰면, 세션 주인이 마지막에 연결한 창으로
// 바뀌어 그 창을 닫을 때 다른 쪽 채팅까지 끊겼고(windows.rs drop_chat_sessions_of_window), 한쪽에서 채널을 닫아도 같이 끊겼다.
const AUX_WINDOW = new URLSearchParams(location.search).get('w');
/** 멀티채팅 채널의 채팅 세션 키 — 보조 창이면 창 이름을 붙인다. 순수 함수. */
export function multichatSession(channelId, auxWindow = AUX_WINDOW) {
  return auxWindow ? `mc-${auxWindow}:${channelId}` : `mc:${channelId}`;
}

export const multiChatIcon = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8l-4 3V5Z"/><path d="M18 8h1a1 1 0 0 1 2 2v10l-3.5-2.6H11a2 2 0 0 1-2-2V15h5a4 4 0 0 0 4-4V8Z" opacity=".6"/></svg>';
const ICON_PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
const COLORS = ['#00c77f', '#5ba3ff', '#ff8a3d', '#c77dff', '#ff5d8f', '#2ec4b6', '#f4c430', '#8d99ae'];
const MAX_CHANNELS = 8;
/** [80차] 화면에 떠 있는 시트·대화상자가 있는가 — 문서에 늘 있는 숨은 대화상자(그려지지 않음)는 빼고 본다. */
const modalOpen = () => [...document.querySelectorAll('.sheet-scrim:not(.leaving), [aria-modal="true"]')].some((el) => el.getClientRects().length > 0);
const MERGED_WAIT = '<div class="empty">새 메시지를 기다리는 중…</div>';

const chatMarkup = `
  <section class="chat mc-chat" aria-label="채팅">
    <header class="chat-header"><strong class="mc-name">채팅</strong><span class="chat-state">연결 끊김</span></header>
    <div class="chat-notice" hidden></div>
    <div class="chat-list"></div>
    <form class="chat-input"><input type="text" maxlength="100" placeholder="채팅을 입력하세요…" autocomplete="off"><button class="btn primary" type="submit">채팅</button></form>
  </section>`;

export class MultiChatPage {
  /** @param {{ isLoggedIn: () => boolean, onPlay?: (channelId: string) => void }} opts onPlay — 채널 추가 줄을 누르면 라이브로 */
  constructor(content, { isLoggedIn, onPlay = null, onChannelsChanged = null }) {
    this.isLoggedIn = isLoggedIn;
    // 연 채널이 바뀌면(복원·추가·닫기) 알린다 — 메인 창 사이드바 '채팅 추가' 목록이 이미 연 채널을 빼고 다시 그린다.
    this.onChannelsChanged = onChannelsChanged;
    this.root = document.createElement('section');
    this.root.className = 'page page-multichat';
    this.root.dataset.page = 'multichat';
    this.root.hidden = true;
    this.root.innerHTML = `
      <header class="page-header mc-header" data-tauri-drag-region>
        <h1 class="page-title">멀티채팅</h1>
        <span class="page-subtitle mc-count"></span><span class="sr-only mc-live" role="status"></span>
        <div class="grow" data-tauri-drag-region></div>
        <input type="search" class="mc-search" aria-label="메시지 검색" placeholder="${kbd('메시지 검색 (⌥⌘F)')}">
        <div class="segmented" role="group" aria-label="보기 방식"><button class="seg" data-mc-layout="tabs" aria-pressed="false">탭</button><button class="seg" data-mc-layout="grid" aria-pressed="false">그리드</button><button class="seg" data-mc-layout="merged" aria-pressed="false">통합</button></div>
        <div class="segmented mc-style" role="group" aria-label="통합 목록 줄 모양" hidden><button class="seg" data-mc-style="compact" aria-pressed="false" title="한 줄에 채널·닉네임·글 — 한 화면에 많이">촘촘</button><button class="seg" data-mc-style="bubble" aria-pressed="false" title="단일 채팅처럼 프로필 사진과 말풍선">말풍선</button></div>
        <button class="btn mc-presets" data-mc="presets" title="프리셋 저장·불러오기" aria-label="프리셋 저장·불러오기" aria-haspopup="dialog">${ICON_PRESET}<span>프리셋</span></button>
        <button class="btn primary ch-add" data-mc="add" title="채널 추가" aria-label="채널 추가">${ICON_PLUS}<span>채널 추가</span></button>
        <button class="btn ghost" data-mc="close-all">모두 닫기</button>
      </header>
      <div class="mc-overview"></div>
      <div class="mc-search-note" role="status" hidden></div>
      <div class="mc-body">
        <div class="empty lg boxed mc-empty"><span class="empty-icon" aria-hidden="true">${multiChatIcon}</span><strong>여러 채널의 채팅을 한 화면에서</strong><span>최대 ${MAX_CHANNELS}개 채널을 추가해 탭·그리드로 보거나 하나의 타임라인으로 합쳐 볼 수 있습니다.</span><button class="btn primary lg ch-add" data-mc="add">${ICON_PLUS}<span>채널 추가</span></button><div class="mc-quick" role="group" aria-label="저장한 프리셋" hidden></div></div>
        <div class="empty lg mc-opening" role="status" hidden></div>
        <div class="mc-panes"></div>
        <div class="mc-merged" hidden>
          <div class="chat-list mc-merged-list"></div>
          <div class="chat-input-banner mc-merged-banner" hidden></div>
          <form class="chat-input mc-merged-input"><select class="select mc-target" aria-label="보낼 채널" title="보낼 채널"></select><input type="text" maxlength="100" placeholder="선택한 채널로 보내기" autocomplete="off"><button class="btn primary">보내기</button></form>
        </div>
      </div>`;
    content.append(this.root);
    // 창 크기를 바꿔도 칸에서 올려 읽던 줄을 제자리에(27차, splitter.js)
    keepReadingPlace(this.root);
    this.panesBox = this.root.querySelector('.mc-panes');
    this.quick = this.root.querySelector('.mc-quick');
    this.opening = this.root.querySelector('.mc-opening');
    this.maxChannels = MAX_CHANNELS;
    this.overview = this.root.querySelector('.mc-overview');
    // [80차] 좁은 창에서 칩이 넘치면 — 가장자리를 흐려 넘친 줄을 알리고(watchEdges), 세로 휠도 가로로 넘긴다.
    //   예전엔 스크롤바·표시가 없고 끌면 순서가 바뀌어, 트랙패드가 없으면 끝쪽 칩에 닿을 길이 없었다.
    const edges = watchEdges(this.overview);
    this.syncOverviewEdges = edges;
    this.overview.addEventListener('wheel', (e) => {
      const ov = this.overview;
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY) || ov.scrollWidth <= ov.clientWidth + 1) return;
      e.preventDefault();
      ov.scrollLeft += e.deltaY;
    }, { passive: false });
    this.merged = this.root.querySelector('.mc-merged');
    this.mergedList = this.root.querySelector('.mc-merged-list');
    this.styleSeg = this.root.querySelector('.mc-style');
    // 통합 보기에서는 칸(과 그 안의 피버타임 카드)이 숨는다 — 목록 위에 채널 이름과 함께 모아 보인다
    this.fever = new FeverSlot({ card: (el) => this.mergedList.before(el), detail: (el) => this.mergedBanner.before(el), focus: () => this.mergedList }, { merged: true });
    // 통합 목록도 채팅 디자인 스타일을 따른다. 줄 모양(촘촘·말풍선)은 설정 chat.mergedChatStyle.
    const skin = () => {
      applyChatSkin(this.merged);
      applyMergedStyle(this.merged);
      const style = mergedChatStyle();
      // [64차] 고른 칸을 낭독기에도(aria-pressed) — 다른 화면의 분할 단추와 같게. 예전엔 색으로만 보여 어느 것이 켜졌는지 읽히지 않았다.
      for (const b of this.styleSeg.querySelectorAll('[data-mc-style]')) { const on = b.dataset.mcStyle === style; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); }
    };
    onChatPrefs(skin);
    skin();
    this.target = this.root.querySelector('.mc-target');
    this.search = this.root.querySelector('.mc-search');
    this.searchNote = this.root.querySelector('.mc-search-note');
    this.mergedForm = this.root.querySelector('.mc-merged-input');
    this.mergedBanner = this.root.querySelector('.mc-merged-banner');
    this.mergedInput = this.mergedForm.querySelector('input');
    // 통합 입력 — 단일 채팅과 같은 입력부(이모티콘 선택기·:/@ 자동완성·글자 수·입력 기록). 이모티콘·닉네임은 '보낼 채널' 패널의 것.
    this.composer = new ChatComposer(this.mergedForm, { source: () => this.targetEntry()?.panel || null, host: this.merged });
    // 통합 줄 동작 — 닉네임 말풍선·줄 메뉴·최근 메시지. 멘션은 그 줄의 채널을 보낼 채널로 고르고 넣는다.
    this.lines = new MergedLineHost(this.mergedList, {
      resolve: (src) => this.channels.find((c) => c.channelId === src) || null,
      input: () => this.mergedInput,
      isLoggedIn,
      jump: true,
      autoScroll: mergedAutoScroll,
      mention: (nick, src) => {
        const c = this.channels.find((x) => x.channelId === src);
        if (c && this.target.value !== c.session) { this.target.value = c.session; this.onTargetChange(); }
        this.composer.mention(nick);
      },
    });
    this.channels = []; // { channelId, name, image, color, chatChannelId, panel, el, rate: [] }
    this.active = null;
    this.layout = 'tabs';
    this.loaded = false;
    this.addBar = new MultiLiveAddDrawer(this.root.querySelector('.mc-body'), {
      isLoggedIn,
      getState: () => {
        const n = this.channels.length + (this.pendingAdds?.size || 0);
        return { sessions: this.channels, maxSessions: MAX_CHANNELS, canAdd: n < MAX_CHANNELS };
      },
      onAdd: (channelId) => this.add(channelId),
      onRemove: (channelId) => this.remove(channelId, { undo: true }),
      onOpen: onPlay,
      addLabel: '채팅 추가',
      toggleSelector: '[data-mc="add"]',
      unit: '채널',
    });

    this.root.addEventListener('click', (e) => this.onClick(e));
    this.search.addEventListener('input', () => this.applySearch());
    // 차단 되돌리기로 되살린 통합 목록 줄 — 차단 전 검색 판정(숨김·일치)을 들고 있어 지금 검색어로 다시 거른다.
    // [80차] 칸·탭 목록에 되살린 줄도(차단 되돌리기가 모든 목록에서 되살린다) — 이벤트는 위로 올라온다
    this.root.addEventListener('cview:lines-restored', (e) => this.refilterLines(e.detail || []));
    this.search.addEventListener('keydown', (e) => {
      // [74차] 한글 조합 중 Esc 는 조합만 끝낸다 — 예전엔 검색어를 통째로 지우고 모든 칸을 다시 걸렀다(앱 Esc 로도 넘기지 않는다)
      if (e.isComposing || e.keyCode === 229) { if (e.key === 'Escape') e.stopPropagation(); return; }
      if (e.key === 'Escape' && this.search.value) {
        e.preventDefault();
        e.stopPropagation();
        this.search.value = '';
        this.applySearch();
      }
    });
    this.mergedHistory = [];
    this.mergedForm.addEventListener('submit', (e) => { e.preventDefault(); if (this.composer.acceptSubmit(e)) this.sendMerged(); });
    this.target.addEventListener('change', () => this.onTargetChange());
    this.mergedBanner.addEventListener('click', (e) => {
      if (e.target.closest('[data-login]')) window.dispatchEvent(new Event('cview:login'));
      // 통합 보기에선 패널(다시 연결 단추)이 숨어 있다 — 안내 줄에서 보낼 채널을 바로 다시 잇는다.
      if (e.target.closest('[data-reconnect]')) this.targetEntry()?.panel.reconnect();
    });
    listenSessionFeed((p) => this.onSessionEvent(p));
    document.addEventListener('keydown', (e) => {
      if (this.root.hidden) return;
      // ⌥F 는 macOS 에서 글자가 ƒ 로 바뀐다 — 자리(e.code)로 본다.
      if (e.metaKey && e.altKey && (e.code === 'KeyF' || e.key.toLowerCase() === 'f')) { e.preventDefault(); this.search.focus(); }
      // [80차] 시트·대화상자(프로필·채널 추가)가 떠 있으면 아래 채널을 바꾸지 않는다. 다른 수식키(⌥·⌘)와 함께면 앱·시스템 몫.
      if (e.ctrlKey && e.key === 'Tab' && this.channels.length && !e.defaultPrevented && !e.altKey && !e.metaKey
        && !modalOpen()) {
        e.preventDefault();
        const i = this.channels.findIndex((c) => c.channelId === this.active);
        const next = this.channels[(i + (e.shiftKey ? -1 : 1) + this.channels.length) % this.channels.length];
        // 탭 보기에서 고른 채널의 입력창에 있던 초점 — 그 패인이 숨으며 문서 처음으로 떨어졌다(27차). 새 채널의 같은 자리로 옮긴다.
        const a = document.activeElement;
        const from = this.channels.find((c) => c.el.contains(a));
        this.focus(next.channelId);
        // 그리드에서는 칩 강조만 바뀌어 아무 일도 없는 것처럼 보였다 — 초점이 칸 안에 있었으면 다음 칸의 같은 자리로 옮긴다.
        if (from && from !== next && (from.el.hidden || this.layout === 'grid')) {
          const input = next.el.querySelector('.chat-input input');
          (input && !input.disabled ? input : next.panel.list)?.focus({ preventScroll: true });
        }
        // 무엇으로 바뀌었는지 읽어 준다(화면 읽기 — 예전엔 조용했다)
        const live = this.root.querySelector('.mc-live');
        if (live) live.textContent = `${next.name} 채널 (${this.channels.indexOf(next) + 1}/${this.channels.length})`;
      }
    });
    this.bindChipReorder();
    // 개요 칩은 화면이 보일 때만 갱신한다 — 타이머도 그때만 둔다(32차). 예전엔 이 페이지를 한 번도 열지 않아도 앱을
    // 켜 둔 내내 5초마다 깨어났다(시간당 720번, 트레이에 숨겨 둔 동안에도).
    // 이름이 queueOverview 의 1초 예약(overviewTimer)과 겹치면 안 된다 — 1.0 에서 겹쳐 안 읽은 수가 5초마다만 바뀌었다.
    this.overviewTick = visibleInterval(() => this.renderOverview(), 5000, {
      hiddenOf: this.root,
      // 숨은 동안 쌓인 새 메시지 수를 바로 보인다(queueOverview 는 숨은 동안 예약하지 않는다)
      catchUp: () => this.loaded,
      onSync: (want) => {
        // [56차 1304-C03] 숨는 순간 아직 붙이지 않은 묶음은 등장 모션 없이 — 보일 때 받아 다음 프레임을 기다리던 후원 카드가 복귀 때 튀었다
        if (!want && this.backlog) for (const e of this.backlog) e[4] = true;
        // 창이 숨은 동안 모아 둔 통합 메시지 — 다시 보이면 바로 붙인다(화면을 떠났다 돌아올 때는 show() 가 붙인다)
        if (want && this.backlog?.length && this.layout === 'merged') this.flushBacklog();
      },
      start: false,
      owner: import.meta.url,
    });
  }

  async show() {
    this.quickFresh = false; // 다른 창에서 저장한 프리셋도 보이게 화면을 열 때마다 다시 받는다
    if (!this.loaded) {
      this.loaded = true;
      try {
        const s = await api.settingsGet();
        const mc = s.multiChat || {};
        // 설정에는 그리드 여부만 있어 '통합' 배치는 이 기기에 따로 기억한다.
        let saved = null;
        try { saved = localStorage.getItem('cview.mc.layout'); } catch { /* 저장 불가 */ }
        this.layout = ['grid', 'tabs', 'merged'].includes(saved) ? saved : (mc.isGridLayout ? 'grid' : 'tabs');
        // '통합'으로 기억된 채 다시 열면 통합 목록이 아무 안내 없이 비어 있었다(배치 단추로 고를 때만 안내를 넣었다, 27차)
        if (this.layout === 'merged' && !this.mergedList.childElementCount) this.mergedList.innerHTML = MERGED_WAIT;
        const savedList = (mc.savedSessions || []).slice(0, MAX_CHANNELS);
        // [81차] 여는 도중 '모두 닫기'를 누르면 남은 채널을 더 열지 않는다 — 예전엔 진행 중이던 하나만 버리고 반복은 계속 돌아
        //   나머지가 다시 열렸고, 끝에서 저장 목록 기준으로 '열지 못한 채널'을 다시 셈해 닫은 채널이 다음 실행에 되살아났다.
        const gen = this.addGen || 0;
        this.restoring = savedList;
        try {
          for (const saved of savedList) {
            if (gen !== (this.addGen || 0)) break;
            await this.add(saved.channelId, false);
          }
        } finally { this.restoring = null; }
        if (gen === (this.addGen || 0)) {
          // 잠깐의 네트워크 오류로 열지 못한 채널 — 저장 목록에서 지우지 않고 다음 실행에 다시 연다(persist 가 남긴다).
          // '모두 닫기'만 이것까지 지운다.
          this.unrestored = savedList.filter((x) => x && x.channelId && !this.channels.some((c) => c.channelId === x.channelId));
          if (mc.selectedChannelId) this.focus(mc.selectedChannelId);
        }
        this.onChannelsChanged?.();
      } catch { /* 처음 */ }
    }
    this.render();
    this.flushBacklog();
  }

  /**
   * 저장 목록에 이 화면의 채널을 합쳐 쓴다 — 메인 창 멀티채팅 화면과 멀티채팅 창(⇧⌘M)이 같은 목록을 쓰므로, 저장된 목록에서
   * 이 화면이 닫은 채널만 빼고 나머지(다른 쪽이 연 채널·이번에 열지 못한 채널)는 남긴다. 예전엔 둘 다 자기 목록을 통째로 써서
   * 창에서 더한 채널이 메인 화면 탭 하나만 눌러도 사라졌고, 열지 못했던 채널은 손으로 열었다 닫아도 다음 실행에 다시 열렸다.
   */
  persist() {
    try { localStorage.setItem('cview.mc.layout', this.layout); } catch { /* 저장 불가 */ }
    const write = async () => {
      let saved = [];
      try { saved = ((await api.settingsGet()).multiChat || {}).savedSessions || []; } catch { /* 처음 */ }
      const open = new Set(this.channels.map((c) => c.channelId));
      // 닫은 채널 → 닫은 차례(removeMark). 이번 쓰기가 저장소에 반영한 닫기만 뒤에서 지운다(39차) — 예전엔 닫은 표시를 계속
      // 들고 있어, 다른 창(⇧⌘M)이 그 채널을 다시 저장해도 이 화면의 배치만 바꾸면 저장 목록에서 다시 뺐다.
      const removed = new Map(this.removedIds || []);
      const seen = new Set(open);
      const rest = [...saved, ...(this.unrestored || [])].filter((x) => {
        if (!x || !x.channelId || seen.has(x.channelId) || removed.has(x.channelId)) return false;
        seen.add(x.channelId);
        return true;
      });
      await api.settingsUpdate('multiChat', {
        savedSessions: [...this.channels.map((c) => ({ channelId: c.channelId, channelName: c.name })), ...rest].slice(0, MAX_CHANNELS),
        selectedChannelId: this.active,
        isGridLayout: this.layout === 'grid',
      });
      for (const [id, mark] of removed) if (this.removedIds?.get(id) === mark) this.removedIds.delete(id);
      // 반영한 닫기는 복원하지 못한 채널 목록(unrestored)에서도 뺀다(PR #217 리뷰) — 안 그러면 표시만 지운 뒤 다음 저장(배치·초점)이
      // unrestored 에서 그 채널을 다시 합쳐, 직접 열었다 닫은 채널이 다음 실행에 다시 열렸다.
      if (removed.size && this.unrestored?.length) this.unrestored = this.unrestored.filter((x) => !x || !removed.has(x.channelId));
    };
    // 차례대로 — 빠르게 연달아 닫으면 앞선 쓰기가 읽은 옛 목록으로 뒤 쓰기를 덮지 않게.
    this.persistChain = (this.persistChain || Promise.resolve()).then(write).catch(() => {});
    return this.persistChain;
  }

  /** 이 화면이 닫은 채널 — 다음 저장이 공유 목록에서 뺀다. 다시 닫으면 새 차례를 매겨 앞선 저장이 지우지 않게. */
  markRemoved(channelId) {
    this.removeMark = (this.removeMark || 0) + 1;
    (this.removedIds ??= new Map()).set(channelId, this.removeMark);
  }

  /** @param {{ color?: string, quiet?: boolean }} [opts] color — 되돌리기로 다시 열 때 닫기 전 색(남은 채널이 쓰지 않으면). quiet — 실패를 부른 쪽이 모아 알린다 */
  async add(channelId, save = true, { color: prefer = '', quiet = false } = {}) {
    if (!channelId || this.channels.some((c) => c.channelId === channelId)) { this.focus(channelId); return; }
    // 추가 중인 채널 — 더블클릭·복원과 사용자 추가가 겹쳐 같은 채널이 두 번(같은 세션 키로) 붙지 않게.
    this.pendingAdds ??= new Set();
    if (this.pendingAdds.has(channelId)) return;
    if (this.channels.length + this.pendingAdds.size >= MAX_CHANNELS) { toast(`최대 ${MAX_CHANNELS}개까지 볼 수 있습니다`); return; }
    this.pendingAdds.add(channelId);
    // '모두 닫기' 세대 — 정보를 기다리는 동안 모두 닫았으면 이 추가는 버린다(40차, 예전엔 닫은 뒤에 패인·연결이 살아났다).
    const gen = this.addGen || 0;
    let live;
    try { live = await api.liveDetail(channelId, false); } catch (e) { this.pendingAdds.delete(channelId); if (gen === (this.addGen || 0) && !quiet) toast(friendlyError(e)); return; }
    this.pendingAdds.delete(channelId);
    if (gen !== (this.addGen || 0)) return;
    if (this.channels.some((c) => c.channelId === channelId)) { this.focus(channelId); return; }
    // 남은 채널이 쓰지 않는 색 — 개수로 고르면 채널을 닫은 뒤 더한 채널이 남은 채널과 같은 색이 되어 통합 목록에서 구분되지 않았다.
    const used = new Set(this.channels.map((c) => c.color));
    // 되돌리기는 닫기 전 색으로 — 다른 채널을 그사이 닫았으면 첫 빈 색이 달라 통합 목록의 지난 줄과 새 줄 색이 갈렸다(27차)
    const color = (prefer && !used.has(prefer) ? prefer : '') || COLORS.find((x) => !used.has(x)) || COLORS[this.channels.length % COLORS.length];
    const el = document.createElement('div');
    el.className = 'mc-pane';
    el.dataset.channelId = channelId;
    el.style.setProperty('--mc-color', color);
    el.innerHTML = chatMarkup;
    this.panesBox.append(el);
    el.querySelector('.mc-name').textContent = live.channelName || channelId;
    el.querySelector('.mc-name').insertAdjacentHTML('afterend', verifiedBadge(live, 'sm'));
    const session = multichatSession(channelId);
    // [79차] 관리자 삭제는 보기와 상관없이 통합 기록(mergedHistory)에도 — 예전엔 패널만 가려 탭·그리드에서 지워진 줄이
    // '통합'으로 바꾸면(기록으로 다시 그린다) 원문으로 되살아났다. 패널의 blind()는 새 객체를 만들어 기록 속 원래 객체는 그대로였다.
    const onBlind = (id, text) => {
      for (const h of this.mergedHistory || []) {
        if (h.src === channelId && h.m && h.m.id === id) h.m = { ...h.m, isBlinded: true, content: text || BLIND_TEXT, emojis: {} };
      }
    };
    const panel = new ChatPanel(el.querySelector('.chat'), { isLoggedIn: this.isLoggedIn, session, onBlind });
    // 패널 머리 버튼들이 생긴 뒤 맨 끝에 닫기를 둔다.
    // 도구 아이콘은 ChatPanel 이 '⋯' 서랍에 접어 두므로, 닫기만 그 뒤에 둔다.
    // [63차] 낭독 이름에 채널 — 패널마다 '이 채널 닫기'만 읽혀 격자를 Tab 으로 지날 때 어느 채널을 닫는지 몰랐다.
    el.querySelector('.chat-header').insertAdjacentHTML('beforeend', `<button class="icon-btn chat-hbtn" data-mc="remove" title="이 채널 닫기" aria-label="${esc(`${live.channelName || channelId} 채팅 닫기`)}">${ICON_CLOSE}</button>`);
    el.querySelector('.mc-name').title = live.channelName || channelId;
    const entry = { channelId, name: live.channelName || channelId, image: live.channelImageUrl, color, chatChannelId: live.chatChannelId, panel, el, session, rate: [], isLive: live.isLive };
    // phase — 'data' 는 숨은 패널에 모아 둔 줄(아직 그리지 않음), 'dom' 은 모아 둔 줄을 이제 그린 것(chat.js park). 없으면 둘 다.
    panel.appendHooks.push((msgs, fresh = msgs, phase) => {
      if (phase !== 'data' && this.search.value.trim()) this.filterTail(panel.list, msgs.length);
      else if (phase === 'data' && this.search.value.trim() && this.layout !== 'merged') this.queueSearchNote(); // 숨은 탭의 일치 수(79차)
      if (phase === 'dom') return;
      // 통합 보기 중에 온 줄도 남긴다 — 떠났다 돌아오면 이 기록으로 다시 그리므로 빠지면 그 사이가 사라진다
      if (msgs && msgs.length) {
        const style = `--mc-color:${color}`;
        for (const m of msgs) {
          if (m && m.kind !== 'system') this.mergedHistory.push({ m, name: entry.name, style, src: channelId, hide: panel.localHidden, quiet: true });
        }
        if (this.mergedHistory.length > MERGED_BACKLOG) this.mergedHistory.splice(0, this.mergedHistory.length - MERGED_BACKLOG);
      }
      const now = Date.now();
      // 분당 속도는 지금 온 줄만(입장 때 받은 지난 기록 제외)
      for (let i = 0; i < fresh.length; i++) entry.rate.push(now);
      // 개요 칩(보일 때만 5초마다)이 1분 넘은 것을 걸렀다 — 다른 화면·숨은 창에서는 끝없이 쌓였다. 여기서도 5초마다 거른다.
      if (now - (entry.ratePrunedAt || 0) > 5000) {
        entry.ratePrunedAt = now;
        const cut = entry.rate.findIndex((t) => now - t < 60000);
        if (cut !== 0) entry.rate.splice(0, cut < 0 ? entry.rate.length : cut);
      }
      // 탭 보기에서 가려진 채널의 새 메시지 수 — 개요 칩에 뜬다(26차). 그 채널을 고르면 지운다(render).
      if (this.layout === 'tabs' && this.active !== channelId && fresh.length) {
        entry.unread = (entry.unread || 0) + fresh.length;
        this.queueOverview();
      }
    });
    panel.inputHooks.push(() => {
      this.updateMergedInput();
      // 연결 상태가 바뀌면 칩의 점도 곧 — 예전엔 다음 5초 갱신까지 이어진 채널이 '연결 중'(노란 고리)으로 남았다
      if (entry.chipState !== panel.stateName) { entry.chipState = panel.stateName; this.queueOverview(); }
    });
    // 통합 보기에서는 패널이 숨어 있다 — 패널 안내(/help·연결 오류·퇴장)는 통합 목록에, /mute 는 통합 목록의 지난 줄에도.
    panel.onSystem = (text) => { if (this.layout === 'merged' && this.channels.includes(entry)) this.appendMergedSystem(entry, text); };
    panel.onMute = (nick) => {
      for (const el of this.mergedList.querySelectorAll(`.merged-line[data-src="${CSS.escape(channelId)}"][data-nick="${CSS.escape(nick)}"]`)) el.remove();
    };
    this.channels.push(entry);
    this.removedIds?.delete(channelId);
    panel.connect(live.chatChannelId, channelId, live.channelName);
    if (!this.active) this.active = channelId;
    // focus 가 그리고 저장한다 — 예전엔 여기서 한 번 더 저장·그리기를 했다(40차)
    if (save) this.focus(channelId); else this.render();
    if (save) this.onChannelsChanged?.();
  }

  /** @param {{ undo?: boolean }} [opts] undo — 하나만 닫을 때 '되돌리기' 알림을 띄운다(모두 닫기는 띄우지 않는다). */
  async remove(channelId, { undo = false } = {}) {
    const i = this.channels.findIndex((c) => c.channelId === channelId);
    if (i < 0) return;
    // 닫은 단추(칩 ✕·패널 ✕)는 사라진다 — 키보드 초점이 문서 처음으로 떨어지지 않게 이웃 칩(없으면 '+ 채널')으로 옮긴다(26차)
    const a = document.activeElement;
    const hadFocus = Boolean(a) && (this.channels[i].el.contains(a) || (this.overview.contains(a) && (a.dataset.mcRemove === channelId || a.dataset.mcFocus === channelId)));
    const [c] = this.channels.splice(i, 1);
    this.markRemoved(channelId);
    if (this.mergedHistory?.length) this.mergedHistory = this.mergedHistory.filter((it) => it.src !== channelId);
    await c.panel.destroy();
    c.el.remove();
    if (this.active === channelId) this.active = this.channels[Math.min(i, this.channels.length - 1)]?.channelId || null;
    this.persist();
    this.render();
    this.onChannelsChanged?.();
    if (hadFocus) {
      const next = this.channels[Math.min(i, this.channels.length - 1)];
      const to = next ? [...this.overview.querySelectorAll('[data-mc-focus]')].find((b) => b.dataset.mcFocus === next.channelId) : null;
      (to || this.root.querySelector('.mc-header [data-mc="add"]'))?.focus({ preventScroll: true });
    }
    // 실수로 닫았을 때 — 같은 자리에 다시 연다(새 세션으로 다시 연결)
    if (undo) {
      toast(`${c.name} 채팅을 닫았습니다`, 5000, {
        label: '되돌리기',
        run: async () => {
          if (this.channels.some((x) => x.channelId === channelId)) return;
          await this.add(channelId, true, { color: c.color });
          const j = this.channels.findIndex((x) => x.channelId === channelId);
          if (j < 0) return;
          const [e] = this.channels.splice(j, 1);
          const at = Math.min(i, this.channels.length);
          this.channels.splice(at, 0, e);
          const after = this.channels[at + 1];
          if (after) this.panesBox.insertBefore(e.el, after.el);
          this.overviewSig = null; // 순서가 바뀌었다 — 칩을 새로 그린다
          this.focus(channelId);
          this.onChannelsChanged?.();
        },
      });
    }
  }

  focus(channelId) {
    if (!this.channels.some((c) => c.channelId === channelId)) return;
    const prev = this.active;
    this.active = channelId;
    this.render();
    this.persist();
    // [80차] 보낼 채널이 바뀌었으면 입력부도 고른 채널로 — 예전엔 ⌃Tab·칩으로 바꾸면 render 가 <option> 만 다시 골라, 열린 자동 완성·
    //   이모티콘 선택기가 앞 채널 것으로 남았다(onTargetChange 와 같은 뒷정리).
    if (prev !== channelId && prev != null) {
      this.pendingSend = null;
      this.composer.setAutocompleteOpen(false);
      if (!this.composer.picker.hidden) this.composer.renderPicker();
      this.updateMergedInput();
    }
  }

  render() {
    this.addBar.sync();
    const n = this.channels.length;
    // 보이는 채널의 안 읽은 수는 지운다 — 탭이면 고른 채널, 그리드·통합이면 모두
    for (const c of this.channels) if (this.layout !== 'tabs' || c.channelId === this.active) c.unread = 0;
    const countEl = this.root.querySelector('.mc-count');
    countEl.textContent = `${n} / ${MAX_CHANNELS}`;
    countEl.classList.toggle('full', n >= MAX_CHANNELS);
    // 프리셋을 여는 동안 잠깐 비는 순간에는 '채널을 추가하세요' 대신 여는 중임을 보인다
    this.root.querySelector('.mc-empty').hidden = n > 0 || Boolean(this.presetBusy);
    this.opening.hidden = n > 0 || !this.presetBusy;
    if (n) this.quickFresh = false; else if (!this.quickFresh && !this.presetBusy) this.refreshQuickPresets();
    // [69차] 채널이 없으면 메시지 검색은 찾을 줄이 없다 — 예전엔 빈 화면에서도 입력을 받았다. ('모두 닫기'는 추가 대기도 취소해 그대로 둔다)
    this.search.disabled = n === 0;
    for (const b of this.root.querySelectorAll('[data-mc-layout]')) { const on = b.dataset.mcLayout === this.layout; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); }
    this.panesBox.className = `mc-panes layout-${this.layout}`;
    this.panesBox.hidden = this.layout === 'merged' || n === 0;
    this.merged.hidden = this.layout !== 'merged' || n === 0;
    this.styleSeg.hidden = this.layout !== 'merged';
    this.fever.watch(this.layout === 'merged' ? this.channels.map((c) => ({ channelId: c.channelId, name: c.name })) : []);
    for (const c of this.channels) c.el.hidden = this.layout === 'tabs' && c.channelId !== this.active;
    this.target.innerHTML = this.channels.map((c) => `<option value="${esc(c.session)}" ${c.channelId === this.active ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
    this.renderOverview();
    // [42차 N-07] 검색어·배치·채널 묶음이 그대로면(탭만 고름) 다시 훑지 않는다 — 검색 중 탭을 고를 때마다 숨은 탭까지 모든 줄
    // (8채널×300줄)을 읽고 두 번씩 토글해 탭 전환 프레임에 스타일 무효화가 몰렸다. 새 줄은 filterTail·appendMerged 가 이미 거른다.
    // 일치 수만 다음 프레임에 다시 센다(선택자 하나).
    if (this.searchSig() === this.searchAppliedSig) { if (this.search.value.trim()) this.queueSearchNote(); } else this.applySearch();
    this.updateMergedInput();
  }

  /**
   * 통합 입력 — 고른 채널 패널의 로그인·연결·보내기 권한을 그대로 따른다(탭·그리드와 같게).
   * 예전엔 비로그인이어도 입력·보내기가 켜져 있었다(서버는 막지만 보낼 수 있는 것처럼 보였다).
   */
  /** 통합 입력의 보낼 채널. */
  targetEntry() {
    return this.channels.find((x) => x.session === this.target.value) || null;
  }

  /** 보낼 채널을 바꾸면 — 이모티콘·닉네임 후보가 그 채널 것으로 바뀐다. */
  onTargetChange() {
    // 고른 채널을 선택 채널로 — 예전엔 다시 그릴 때(다른 채널 닫기·추가) 보낼 채널이 선택 채널로 조용히 되돌아가
    // 고르지 않은 채널로 보냈다(render 가 active 로 option 을 다시 고른다).
    const c = this.targetEntry();
    if (c && c.channelId !== this.active) { this.active = c.channelId; this.renderOverview(); this.persist(); }
    this.pendingSend = null;
    this.composer.setAutocompleteOpen(false);
    if (!this.composer.picker.hidden) this.composer.renderPicker();
    this.updateMergedInput();
  }

  updateMergedInput() {
    const c = this.targetEntry();
    const loggedIn = this.isLoggedIn();
    const p = c && c.panel;
    if (this.pendingSend && (this.pendingSend.entry !== c || this.pendingSend.seq !== p?.connSeq)) this.pendingSend = null;
    // [79차] 보내는 동안에도 입력창은 켜 둔다(단추만 막는다) — 단일 채팅 updateInput 과 같다.
    const enabled = Boolean(loggedIn && p?.canSendMessage);
    // [82차] 보낼 채널이 이어져 있지만 보낼 수 없으면 앱 명령만 받는다(ChatPanel.commandOnly — 단일 채팅과 같다)
    const commandOnly = !enabled && Boolean(p?.commandOnly);
    const sendable = enabled && !p.pendingSend && !this.pendingSend;
    const input = this.mergedInput;
    // [81차] 치던 중 보낼 채널이 재연결로 꺼지면 초점이 문서로 빠진다 — 다시 켜지면 돌려준다(단일 채팅 updateInput 의 refocusInput).
    //   예전엔 다시 이어진 뒤 이어 친 글자가 아무 데도 들어가지 않았다. 그사이 다른 곳을 눌렀으면 두고, 쓴 글은 남는다.
    const typing = enabled || commandOnly;
    if (!typing && !input.disabled && document.activeElement === input) this.mergedRefocus = true;
    const refocus = typing && this.mergedRefocus && input.disabled;
    if (typing) this.mergedRefocus = false;
    input.disabled = !typing;
    if (commandOnly) input.dataset.commandOnly = '1'; else delete input.dataset.commandOnly;
    if (commandOnly && !this.mergedCommandKeys) {
      this.mergedCommandKeys = true;
      input.addEventListener('input', () => { if (input.dataset.commandOnly) this.mergedForm.querySelector('button[type="submit"], button:not([type])').disabled = !isCommandText(input.value); });
      // 꺼진 보내기 단추는 Enter 제출을 막는다 — 일반 글 Enter 에도 까닭을 알리게 직접 보낸다(단일 채팅 updateInput 과 같다)
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.shiftKey) return;
        if (!input.dataset.commandOnly || this.composer.choosing) return;
        if (!this.mergedForm.querySelector('button[type="submit"], button:not([type])').disabled) return;
        e.preventDefault();
        this.sendMerged();
      });
    }
    if (refocus) {
      const a = document.activeElement;
      if ((!a || a === document.body) && input.offsetParent !== null) input.focus({ preventScroll: true });
    }
    this.mergedForm.querySelector('button[type="submit"], button:not([type])').disabled = commandOnly ? !isCommandText(input.value) : !sendable;
    this.composer.setEnabled(enabled);
    this.target.disabled = !loggedIn || !this.channels.length;
    const linking = p && (p.stateName === 'connecting' || p.stateName === 'reconnecting');
    // 입력창 자리 글도 안내 줄과 같은 까닭을 말한다 — 예전엔 꺼진 입력창에 '선택한 채널로 보내기'가 남아 보낼 수 있는 것처럼 읽혔다.
    let hint = '선택한 채널로 보내기';
    if (!loggedIn) hint = '로그인 후 채팅 참여 가능';
    else if (p && !p.connected) hint = linking ? '채팅에 연결하는 중…' : '채팅 연결이 끊겼습니다';
    else if (!enabled && p) hint = (p.input.disabled || commandOnly) && !/입력하세요/.test(p.input.placeholder) ? p.input.placeholder : '지금은 보낼 수 없습니다'; // 패널이 고른 까닭(80차, 82차 명령 전용 포함)
    if (input.placeholder !== hint) input.placeholder = hint;
    // 모든 채널이 끊겼으면 빈 통합 목록도 '기다리는 중'이 아니라 끊김을 말한다(받을 메시지가 오지 않는다).
    const wait = this.mergedList?.querySelector(':scope > .empty');
    if (wait) {
      const allDown = this.channels.length > 0 && this.channels.every((x) => x.panel.stateName === 'failed' || x.panel.stateName === 'disconnected');
      const text = allDown ? '모든 채널의 채팅 연결이 끊겼습니다 — 위 칩에서 상태를 확인하세요' : '새 메시지를 기다리는 중…';
      if (wait.textContent !== text) wait.textContent = text;
    }
    let html = '';
    if (!loggedIn) html = '로그인하면 채팅에 참여할 수 있습니다 <button class="link-btn" data-login>로그인</button>';
    else if (p && !p.connected) html = linking ? `${esc(c.name)} 채팅에 연결하는 중…` : `${esc(c.name)} 채팅에 연결되어 있지 않습니다 <button class="link-btn" data-reconnect>다시 연결</button>`;
    else if (p && !p.canSend) html = `${esc(c.name)} 채팅방에서는 지금 채팅을 보낼 수 없습니다 (팔로워·구독자 전용이거나 제한 중)`;
    else if (p?.restrictedUntil > Date.now()) html = `${esc(c.name)}: ${esc(p.restrictText)}`;
    else if (p?.kicked) html = `${esc(c.name)} 채팅방에서 퇴장되어 메시지를 보낼 수 없습니다`;
    // 같은 안내면 다시 쓰지 않는다(40차) — 모든 패널의 입력 상태 후크가 여기로 와, 비선택·숨은 패널이 바뀔 때마다 같은 HTML 을 대입했다
    if (this.mergedBannerHtml === html) return;
    this.mergedBannerHtml = html;
    this.mergedBanner.innerHTML = html;
    this.mergedBanner.hidden = !html;
  }

  /** 보기 방식을 바꾼다(그리기·저장은 부른 쪽). '통합' 그대로면 기록으로 목록만 다시 그린다. */
  setLayout(next) {
    const prev = this.layout;
    this.layout = next;
    // 보이던 목록(통합·채널 칸)의 고액 후원 이펙트를 새 보기로 끌고 가지 않는다
    stopHighDonation(this.mergedList);
    for (const c of this.channels) stopHighDonation(c.panel.list);
    // 통합을 떠나면 숨은 통합 목록(최대 600줄)을 비운다 — 돌아오면 어차피 새로 시작한다(아래). 열린 통계 칸도 닫는다.
    if (prev === 'merged') {
      this.lines.reset();
      this.mergedList.textContent = '';
      this.backlog = [];
      this.backlogCount = 0;
      this.backlogCut = false;
      this.backlogUnread = 0;
      if (this.mergedTray) this.mergedTray.hidden = true;
    }
    if (next === 'merged') {
      this.lines.reset();
      const histHtml = this.mergedHistory?.length ? mergedItemsHtml(this.mergedHistory, null) : '';
      this.mergedList.innerHTML = histHtml || MERGED_WAIT;
      chatFollower(this.mergedList, mergedAutoScroll).stuck = true;
      if (histHtml) chatFollower(this.mergedList, mergedAutoScroll).snap();
    }
  }

  async onClick(e) {
    const rm = e.target.closest('[data-mc-remove]');
    if (rm) { e.stopPropagation(); this.remove(rm.dataset.mcRemove, { undo: true }); return; }
    const f = e.target.closest('[data-mc-focus]');
    if (f) { this.focus(f.dataset.mcFocus); return; }
    const l = e.target.closest('[data-mc-layout]');
    if (l) {
      // 지금 배치를 다시 누르면 그대로 — 예전엔 '통합'을 한 번 더 누르면 통합 타임라인이 통째로 지워졌다(26차)
      if (l.dataset.mcLayout === this.layout) return;
      this.setLayout(l.dataset.mcLayout);
      this.render();
      this.persist();
      return;
    }
    const st = e.target.closest('[data-mc-style]');
    if (st) { setMergedChatStyle(st.dataset.mcStyle); return; }
    const quick = e.target.closest('[data-mc-preset]');
    if (quick) { const p = (this.quickPresets || []).find((x) => x.id === quick.dataset.mcPreset); if (p) this.loadPreset(p); return; }
    const a = e.target.closest('[data-mc]');
    if (!a) return;
    if (a.dataset.mc === 'presets') { this.showPresets(); return; }
    if (a.dataset.mc === 'add') this.addBar.toggle();
    if (a.dataset.mc === 'clear-search') { this.search.value = ''; this.applySearch(); this.search.focus(); }
    if (a.dataset.mc === 'remove') this.remove(a.closest('.mc-pane').dataset.channelId, { undo: true });
    // 모두 닫기는 되돌릴 수 없는 일괄 동작 — 두 번 눌러 확인(docs/UI_CONFIRM_RULES.md, 감사 UX-M11)
    if (a.dataset.mc === 'close-all') {
      if (!armConfirm(a, { armedLabel: '한 번 더 누르면 모두 닫습니다', what: '멀티채팅 채널' })) return;
      for (const x of [...(this.unrestored || []), ...(this.restoring || [])]) if (x?.channelId) this.markRemoved(x.channelId); // 아직 열지 않은 저장 채널도(81차)
      this.unrestored = [];
      this.addGen = (this.addGen || 0) + 1;
      this.pendingAdds?.clear();
      for (const c of [...this.channels]) await this.remove(c.channelId);
      if (!this.channels.length) this.persist(); // 연 채널이 없었어도 열지 못한 채널은 지운다
    }
  }
}

mixMethods(MultiChatPage, overviewMethods);
mixMethods(MultiChatPage, backlogMethods);
mixMethods(MultiChatPage, mergedMethods);
mixMethods(MultiChatPage, searchMethods);
mixMethods(MultiChatPage, presetMethods);
