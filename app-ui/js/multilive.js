// 멀티라이브 — 여러 방송을 한 화면에서 (원본 `MultiLiveView`·`MultiLiveManager`).
//
// - 세션·선택·오디오·화질 상한은 Rust `MultiLiveManager` 가 정하고 `multilive://state` 로 알려 준다.
// - 패인마다 플레이어 iframe 이 하나다. iframe 은 엔진 슬롯 번호로 묶여 레이아웃이 바뀌어도
//   옮기지 않는다(옮기면 다시 로드된다) — 위치는 CSS grid 의 `order` 로만 바꾼다.
// - 슬롯 명령(`multilive://command`)은 패인 iframe 이 생기기 전에 올 수 있어 슬롯별로 줄 세운다.
// - 패인을 누르면 선택 — 오디오·채팅·고화질이 그 패인을 따라간다.
import { api, listen, listenHere, Events } from './api.js';
import { cancelPreroll } from './ads.js';
import { esc, safeUrl, toast, imageSrc, streamEndedArt, hideWithExit, fitPopover } from './dom.js';
import { PlayerBridge, playerCmd } from './player.js';
import { ChatPanel } from './chat.js';
import { StreamAlerts } from './donations.js';
import { PaneControls, paneControlsHtml, PANE_ICON, bindMenuKeys, focusFirstMenuItem } from './ml-pane-controls.js';
import { installChatSplitter } from './splitter.js';
import { FOCUS_DIRECTIONS, FOCUS_RATIO, isCinema } from './focus-layout.js';
import { announcePolite } from './a11y.js';
import { uptimeText, friendlyError } from './cards.js';
import { MultiLiveAddDrawer } from './ml-add-drawer.js';
import { snapshotPanes, playLayoutMotion, playExit, stageOrigin, bindPaneDrag, releaseDragged, motionEnabled, settleLayoutNow, noteMotionRender, stopMotion, exitOpacity, finishExit, onLayoutSettle, motionStageChanged } from './ml-motion.js';
import { MultiLiveMergedChat } from './ml-multichat.js';
import { openSupportHub, registerSupportTargets } from './support-hub-lazy.js';
import { commerceEnabled } from './support.js';
import { ChipPeek } from './ml-chip-peek.js';
import { WatchTools, watchStatusHtml } from './ml-watch.js';
import { WatchInfoPanel } from './ml-watch-info.js';

import { liveIcon, multiLiveIcon, liveModeSwitch, setLiveModeActive } from './live-mode.js';
import { decoratePageHeader } from './page-header.js';
import { verifiedBadge } from './verified-badge.js';
import { ICON_CLOSE, chipState, watchPickerMethods } from './ml-watch-picker.js';
import { mixMethods } from './mixin.js';
import { visibleSessions, viewLimit, syncHeaderAddButton } from './ml-view-picker.js';
import { liveHandlers, pickNowPlayingSession, multiLiveNowPlayingInfo } from './now-playing.js';

import { setPaneOffscreen, markMultiLivePane } from './background-saver.js';
import { confirmDialog } from './confirm.js';
import { setHidden, setProp, setAttr, setStyle, setStyleVar, CUSTOM_MAX_PANES, AUX_WINDOW, paneOrder, paneIntendsPlay, awaitsFrame, bindSeparatorKeys } from './ml-shared.js';
import { LivePicks, FocusPicks, InfoPicks } from './ml-picks.js';
import { LiveStudio } from './live-studio.js';
import { layoutMethods } from './ml-layout.js';
import { quietMethods } from './ml-quiet.js';
import { MultiLiveZoom } from './ml-zoom.js';
import { paneRuntimeMethods } from './ml-pane-runtime.js';
import { sessionMethods, rememberedChannels } from './ml-sessions.js';
import { visibleInterval } from './visible-interval.js';

export { multiLiveIcon };
// [8.3] 순수 함수는 ml-shared.js·ml-sessions.js 로 옮겼다 — 예전처럼 이 파일에서도 가져갈 수 있게 다시 내보낸다.
import { chatToLine } from './ml-cards.js';
export { paneOrder, stackTwoPanes } from './ml-shared.js';
export { rememberedChannels };

const ICON_SOUND = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9h4l5-4v14l-5-4H4V9Z"/><path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
const ICON_BUBBLE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M4 5h16v11h-9l-4 3.5V16H4z"/></svg>';
const ICON_VOD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10 9.5v5l4.5-2.5z" fill="currentColor"/></svg>';
// 팔로잉 방송 제안 간격(proposeTick).
const PROPOSE_MS = 120000;
// 네트워크가 돌아온 뒤(online) 오류 패인을 다시 연결하기까지 — VPN·Wi-Fi 전환은 online 이 짧게 여러 번 온다.
const NET_SETTLE_MS = 1500;

const ICON_PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
// 머리줄 채널 추가 단추 속 — 가득 차 "채널 고르기"로 바뀌었다가 자리가 나면 이것으로 돌아온다.
const ADD_INNER = `${ICON_PLUS}<span class="ml-add-label"><span class="ml-add-long">채널 </span>추가</span><span class="ml-add-full" aria-hidden="true" hidden></span>`;

const STAT_ICON = {
  viewers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>',
  uptime: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
};

/** 오류·이어 보기 판의 그림 — 불러오는 중(로고)·방송 종료(잠든 화면)처럼 글자보다 먼저 보이게. */
const STATE_MARK = '<svg class="ml-state-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path class="mark-error" d="M12 7.2v5.6M12 16.4v.1"/><path class="mark-resume" d="M10 8.6v6.8l5.4-3.4z"/></svg>';

const DIRECTION_ICONS = {
  left: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="4" width="11" height="16" rx="2"/><rect x="16" y="4" width="5" height="7" rx="1.5" opacity=".55"/><rect x="16" y="13" width="5" height="7" rx="1.5" opacity=".55"/></svg>',
  right: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="10" y="4" width="11" height="16" rx="2"/><rect x="3" y="4" width="5" height="7" rx="1.5" opacity=".55"/><rect x="3" y="13" width="5" height="7" rx="1.5" opacity=".55"/></svg>',
  top: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="18" height="11" rx="2"/><rect x="3" y="16" width="8" height="5" rx="1.5" opacity=".55"/><rect x="13" y="16" width="8" height="5" rx="1.5" opacity=".55"/></svg>',
  bottom: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="10" width="18" height="11" rx="2"/><rect x="3" y="3" width="8" height="5" rx="1.5" opacity=".55"/><rect x="13" y="3" width="8" height="5" rx="1.5" opacity=".55"/></svg>',
};

const STATE_TEXT = {
  idle: '대기 중',
  loading: '불러오는 중…',
  playing: '',
  offline: '방송이 종료되었습니다',
};

/** 채널 칸의 지표 줄 — 재생 중이면 LIVE, 아니면 칩·채널 목록과 같은 말로 지금 상태를. 순수 함수. */
function deckMeta(s, phase, held) {
  const { kind, text } = chipState(s);
  const state = held ? ['idle', text] : phase === 'slow' ? ['loading', '연결 지연'] : phase === 'loading' ? ['loading', '연결 중']
    : kind === 'error' && s.autoRetry ? ['loading', '다시 연결 중'] : [kind, text];
  const badge = state[1] ? `<i class="st-${state[0]}">${state[1]}</i>` : '<b>LIVE</b>';
  if (kind === 'offline') return badge;
  const uptime = uptimeText(s.openDate);
  return [badge, s.viewerCountText ? `<span>${esc(s.viewerCountText)}명</span>` : '', uptime ? `<span>${esc(uptime)}</span>` : ''].join('');
}

const RECONNECT_EXHAUSTED = '재연결 최대 횟수 초과';
const RETRIES_STOPPED = '자동 재연결을 멈췄습니다'; // Rust RETRIES_EXHAUSTED_MESSAGE

/** 오류 문구 — 재연결을 다 쓴 원문은 시청 화면(viewer.js)처럼 무슨 일인지로 바꾼다. */
function errorText(message) {
  return message === RECONNECT_EXHAUSTED ? '연결이 계속 끊겨 재생을 멈췄습니다' : (message || '재생 오류');
}

/** 오류·느린 연결 아래 한 줄 — 기다리면 되는지, 직접 눌러야 하는지. */
function stateNote(s, slow) {
  if (slow || s.autoRetry) {
    if (navigator.onLine === false) return '네트워크가 돌아오면 바로 다시 연결합니다';
    return slow ? '영상을 계속 불러오고 있습니다' : '자동으로 다시 연결합니다';
  }
  return s.state?.message === RETRIES_STOPPED ? '네트워크를 확인한 뒤 다시 연결해 주세요' : '';
}

/** 패인 테두리 색 — 세션마다 무작위 색조, 이미 쓰는 색조와는 되도록 멀리. 순수 함수(rand 주입). */
export function pickTintHue(used, rand = Math.random) {
  let best = Math.floor(rand() * 360);
  let bestGap = -1;
  for (let i = 0; i < 12; i++) {
    const h = Math.floor(rand() * 360);
    const gap = used.length ? Math.min(...used.map((u) => Math.min(Math.abs(h - u), 360 - Math.abs(h - u)))) : 360;
    if (gap > bestGap) { best = h; bestGap = gap; }
  }
  return best;
}

// 패인 지표 칩에 마지막으로 넣은 HTML — 같으면 다시 쓰지 않는다(renderPaneStats).
const paneStatsHtml = new WeakMap();
/** 글자가 같으면 쓰지 않는다 — textContent 대입은 같은 글자여도 글 노드를 갈아 끼워 문서 관찰자를 깨운다(1초 상태마다). */
function setText(el, text) {
  if (!el || el.textContent === text) return;
  const only = el.firstChild;
  // 글 노드 하나뿐이면 그 글만 고친다 — 시청자 수가 바뀔 때마다 노드를 갈아 끼우지 않는다
  if (text && only && only === el.lastChild && only.nodeType === 3) only.data = text;
  else el.textContent = text;
}
/** 두 나무의 모양(태그·속성·자식 수)이 같은가 — 같으면 달라진 글 노드를 out 에 모은다. */
function sameShape(a, b, out) {
  if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) return false;
  if (a.nodeType === 3) { if (a.data !== b.data) out.push([a, b.data]); return true; }
  if (a.childNodes.length !== b.childNodes.length || a.attributes?.length !== b.attributes?.length) return false;
  for (const at of a.attributes || []) if (b.getAttribute(at.name) !== at.value) return false;
  return [...a.childNodes].every((n, i) => sameShape(n, b.childNodes[i], out));
}
/** 지표 줄 쓰기 — 모양이 같으면(시청자 수·경과 시간만 바뀜) 그 글 노드만 고친다. 숫자 하나에 아이콘까지 다시 만들지 않는다. */
function patchHtml(el, html) {
  const next = document.createElement('template');
  next.innerHTML = html;
  const texts = [];
  if (el.childNodes.length && el.childNodes.length === next.content.childNodes.length && [...el.childNodes].every((n, i) => sameShape(n, next.content.childNodes[i], texts))) for (const [n, v] of texts) n.data = v;
  else el.replaceChildren(next.content);
}
/** 휠 한 칸에 모을 delta(px). */
const CHIP_WHEEL_STEP = 40;

/** 세션 → 응원 센터 받는 사람. */
function supportTarget(s) {
  return { channelId: s.channelId, channelName: s.channelName || '', imageUrl: safeUrl(s.profileImageUrl) || '', liveTitle: s.liveTitle || '', pane: (s.slot ?? 0) + 1 };
}

// 칩 폭 규칙은 칩 바 모듈이 가진다 — 예전 이름으로도 가져갈 수 있게 다시 내보낸다.
export { chipWindowFor } from './ml-watch-picker.js';

export class MultiLivePage {
  /**
   * @param {{ isLoggedIn: () => boolean, onAddChannel?: (channelId: string, opts?: { quiet?: boolean }) => Promise<void>,
   *   onOpenChannel?: (channelId: string) => void }} opts
   *   onAddChannel — 채널 추가 사이드바의 + (카드 + 와 같은 길: 선택·포커스 메인·시청 화면 넘겨받기),
   *   onOpenChannel — 사이드바 줄(썸네일·이름)을 누르면 라이브 단독 보기로.
   */
  constructor(content, { isLoggedIn, onAddChannel = null, onOpenChannel = null, onSessionsChanged = null }) {
    this.isLoggedIn = isLoggedIn;
    // 응원 센터 머리의 '받는 사람 바꾸기' — 열린 패인 순서대로(같은 채널은 한 번).
    registerSupportTargets(() => {
      const seen = new Set();
      return [...(this.state?.sessions || [])].sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0))
        .filter((x) => x.channelId && !seen.has(x.channelId) && seen.add(x.channelId)).map(supportTarget);
    });
    // 패인 수가 바뀌면(첫 패인·모두 닫힘) — app.js 가 화면 밖 가림을 다시 맞춘다. 새 상태를 반영한 뒤에 부른다.
    this.onSessionsChanged = onSessionsChanged;
    this.onAddChannel = onAddChannel; // 단독 보기 상단 바 ⋯ '멀티라이브에 추가'(ml-watch.js)도 같은 길
    this.root = document.createElement('section');
    this.root.className = 'page page-multilive';
    this.root.dataset.page = 'multilive';
    this.root.hidden = true;
    this.root.innerHTML = `
      <header class="page-header ml-header" data-tauri-drag-region>
        <h1 class="page-title">라이브</h1>
        ${liveModeSwitch('multilive')}
        <span class="page-subtitle ml-count"></span>
        <div class="ml-watch-picker" role="group" aria-label="라이브로 볼 채널" hidden></div>
        <div class="ml-toolbar">
          <div class="ml-more">
            <button class="ml-tb-icon" data-ml-more title="더 보기" aria-label="더 보기" aria-haspopup="menu" aria-expanded="false"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5.5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="18.5" cy="12" r="1.8"/></svg></button>
            <div class="ml-more-menu" role="menu" hidden>
              <div class="ml-menu-section ml-focus-controls" hidden>
                <div class="ml-menu-label" data-focus-label>포커스 배치</div>
                <div class="segmented ml-tb-seg" role="group" aria-label="메인 위치">
                  ${FOCUS_DIRECTIONS.map((d) => `<button class="seg icon" data-direction="${d.id}" title="메인 위치: ${d.label}" aria-label="메인 위치 ${d.label}">${DIRECTION_ICONS[d.id]}</button>`).join('')}
                </div>
                <label class="ml-ratio" title="메인 패인 크기">
                  <input type="range" min="${FOCUS_RATIO.min * 100}" max="${FOCUS_RATIO.max * 100}" step="1" aria-label="메인 패인 크기">
                  <output></output>
                </label>
                <button class="btn ml-fit" data-ml-fit title="메인 영상에 검은 띠가 남지 않는 높이로 — 창 크기를 바꿔도 따라갑니다 (구분선 더블클릭)" hidden>영상에 맞추기</button>
              </div>
              <div class="ml-menu-sep"></div>
              <button class="ml-menu-item" role="menuitemcheckbox" aria-checked="false" data-ml="vf" title="영상을 가장 크게, 나머지는 조용하게 — 끄면 쓰던 배치로 돌아갑니다" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="2"/><path d="M15.5 4.5v15M15.5 11h6"/></svg>영상 중심</button>
              <button class="ml-menu-item" role="menuitemcheckbox" aria-checked="false" data-ml="vf-share" title="끄면 채팅이 오른쪽에 따로 붙고 폭을 조절할 수 있습니다" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11h-9l-4 3.5V16H4z"/></svg>채팅을 보조 영상 아래에</button>
              <button class="ml-menu-item" role="menuitem" data-ml="presets"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4h12v16l-6-4-6 4z"/></svg>프리셋 저장·불러오기</button>
              <button class="ml-menu-item" role="menuitem" data-ml="retry-all"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11.5a8 8 0 1 0-2.4 5.9"/><path d="M20 4.5v7h-7"/></svg>모두 다시 연결</button>
              <button class="ml-menu-item" role="menuitem" data-ml="live-all" title="재생 중인 모든 패인을 실시간 위치로"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6l7 6-7 6zM13 6l7 6-7 6z"/></svg>모두 LIVE로</button>
              <button class="ml-menu-item" role="menuitem" data-ml="alert-pos"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/></svg>후원 알림 위치 조정</button>
              <div class="ml-menu-sep"></div>
              <button class="ml-menu-item danger" role="menuitem" data-ml="stop-all"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6 6 18"/></svg>모두 닫기</button>
              <button class="ml-menu-item danger" role="menuitem" data-ml="close-ended" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="12" rx="2"/><path d="M9.5 9l5 4M14.5 9l-5 4M9 20.5h6"/></svg>끝난 방송 모두 닫기</button>
            </div>
          </div>
          <button class="btn primary ml-add ch-add" data-ml="add" title="채널 추가" aria-label="채널 추가">${ADD_INNER}</button>
        </div>
      </header>
      <div class="page-body ml-body">
        <div class="studio-rail" role="group" aria-label="열린 채널" hidden></div>
        <div class="ml-main">
        <div class="ml-stage">
          <div class="empty lg boxed ml-empty">
            <span class="empty-icon" aria-hidden="true">${multiLiveIcon}</span>
            <strong>여러 방송을 한 화면에서 보세요</strong>
            <span class="ml-empty-text">채널을 추가하면 최대 4개까지 나란히 재생합니다. 패인을 누르면 소리와 채팅이 그 방송으로 바뀝니다.</span>
            <button class="btn primary lg ch-add" data-ml="add">${ICON_PLUS}<span>채널 추가</span></button>
            <button class="btn lg ml-restore" data-ml="restore" hidden>지난 구성 다시 열기</button>
          </div>
          <section class="ml-picks" aria-label="지금 함께 볼 수 있는 방송" hidden></section>
          <section class="ml-focus-picks" aria-label="채널 추가와 함께 볼 방송" hidden></section>
          <section class="ml-focus-info" aria-label="메인 채널 정보" hidden></section>
        </div>
        <section class="ml-watch-info" aria-label="채널 정보" hidden></section>
        </div>
        <section class="chat ml-chat" aria-label="채팅">
          <header class="chat-header">
            <strong>채팅</strong>
            <span class="ml-chat-target ellipsis" hidden></span>
            <span class="chat-state"></span>
          </header>
          <div class="chat-notice" hidden></div>
          <div class="chat-list"><div class="empty">채널을 추가하면 채팅이 여기에 보입니다</div></div>
          <form class="chat-input">
            <input type="text" maxlength="100" placeholder="채팅을 입력하세요…" autocomplete="off">
            <button class="btn primary" type="submit">채팅</button>
          </form>
        </section>
      </div>`;
    content.append(this.root);
    // 툴바가 빽빽한 화면이라 머리줄은 한 줄(수 알약은 줄 안에). 아이콘은 보기(라이브·멀티라이브)를 따른다.
    // 라이브 목록과 같은 메뉴 제목·아이콘 — 두 보기를 오가도 머리줄은 그대로, 지금 보기는 전환 버튼이 보여 준다.
    decoratePageHeader(this.root.querySelector('.ml-header'), liveIcon, { compact: true });

    this.stage = this.root.querySelector('.ml-stage');
    this.empty = this.root.querySelector('.ml-empty');
    this.picksEl = this.root.querySelector('.ml-picks');
    this.picks = new LivePicks(this.picksEl, {
      isLoggedIn,
      onAdd: (id) => (this.onAddChannel ? this.onAddChannel(id, { quiet: true }) : this.addAndSelect(id)),
      onReady: () => { if (this.state && !this.root.hidden) this.render(this.state); },
      onLeave: () => this.root.querySelector('.ml-header .ml-add')?.focus({ preventScroll: true }),
    });
    // 좌우 포커스 2개의 보조 칸 아래 — 같은 목록에서 몇 줄만(ml-layout.js syncFocusPicks)
    this.focusPicksEl = this.root.querySelector('.ml-focus-picks');
    this.focusPicks = new FocusPicks(this.focusPicksEl, {
      source: this.picks,
      onAdd: (id) => (this.onAddChannel ? this.onAddChannel(id, { quiet: true }) : this.addAndSelect(id)),
      onDone: () => {
        this.focusMainControl(this.state?.selectedId);
        if (document.activeElement === document.body) this.headAdd.focus({ preventScroll: true });
      },
    });
    // 패인 크기가 정하는 채널 칸 모양(ml-cards.js deckMode) — 크기가 바뀔 때만, 그리기 전에 맞춘다.
    this.deckSizes = new WeakMap();
    this.deckWatch = new ResizeObserver((entries) => {
      for (const e of entries) { this.deckSizes.set(e.target, e.contentRect); this.syncDeck(e.target); }
    });
    this.chatEl = this.root.querySelector('.ml-chat');
    this.chatInputEl = this.chatEl.querySelector('.chat-input input');
    // 포커스(메인 왼쪽·오른쪽) 메인 아래 채널 정보 — 라이브 단독 보기와 같은 카드·탭, 이 칸 안에서 스크롤한다.
    this.focusInfoEl = this.root.querySelector('.ml-focus-info');
    this.infoPicks = new InfoPicks({
      source: this.picks,
      onPick: (live, byKey) => this.pickInfo(live, byKey),
      onBrowse: () => this.headAdd.click(),
      onLeave: () => this.headAdd.focus({ preventScroll: true }),
      onDone: () => this.syncInfoPicks(),
      canAsk: () => !this.focusInfoEl.hidden && this.canAskPicks(),
    });
    this.focusInfo = new WatchInfoPanel(this.focusInfoEl, { focusContent: true, recommendations: this.infoPicks });
    this.count = this.root.querySelector('.ml-count');
    // 머리줄 채널 추가 — 멀티라이브가 가득 차면 같은 단추가 "채널 고르기"로 바뀐다(ml-view-picker.js syncHeaderAddButton).
    this.headAdd = this.root.querySelector('.ml-toolbar .ml-add');
    this.watchPicker = this.root.querySelector('.ml-watch-picker');
    // 지금 보는 칩 아래로 미끄러지는 판(전환 스위치의 .seg-glider 와 같은 말) — 칩 줄을 다시 그려도 같은 요소를 다시 붙인다.
    this.chipAnimGen = 0; // 칩 줄 폭 움직임 세대 — 끊긴 움직임의 끝 처리를 건너뛰려고
    this.chipGlider = document.createElement('span');
    this.chipGlider.className = 'ml-chip-glider';
    this.chipGlider.setAttribute('aria-hidden', 'true');
    this.watchPicker.addEventListener('scroll', () => this.syncWatchPickerFade(), { passive: true });
    // 직접 넘겨 보기 시작하면 지금 보는 칩으로 되돌리지 않는다.
    for (const ev of ['wheel', 'pointerdown']) this.watchPicker.addEventListener(ev, () => { this.watchPickerReveal = false; }, { passive: true });
    new ResizeObserver(() => {
      if (this.watchPickerReveal) this.revealActiveWatchChip();
      this.syncWatchPickerFade();
      this.placeChipGlider();
    }).observe(this.watchPicker);
    // 칩에 마우스를 올리면 말풍선으로 그 채널 미리보기(썸네일·제목·시청자 + 소리 없는 영상)
    this.chipPeek = new ChipPeek(this.watchPicker, (id) => (this.state?.sessions || []).find((x) => x.id === id));
    this.header = this.root.querySelector('.ml-header');
    new ResizeObserver(() => { this.syncChipWindowSize(); this.studio?.syncBarOpen(); }).observe(this.header);
    // 칩은 한 번에 this.chipWindow 개까지만(머리줄 폭에 따라 2~8, chipWindowFor) — 나머지는 숨겨 두고 휠(세로·가로 모두)로 한 칸씩 넘겨 본다(사용자 요청 2026-10-31).
    // 트랙패드는 작은 delta 가 잇달아 오니 모아서 CHIP_WHEEL_STEP 마다 한 칸. 창 안 칩이 좁은 머리줄에서 넘치면 예전처럼 가로로 넘긴다.
    this.chipStart = 0;
    this.chipWheel = 0;
    this.watchPicker.addEventListener('wheel', (e) => {
      const p = this.watchPicker;
      const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (this.chipCount() > this.chipWindow) {
        e.preventDefault();
        if (Math.sign(d) !== Math.sign(this.chipWheel)) this.chipWheel = 0;
        this.chipWheel += e.deltaMode === 1 ? d * 40 : d;
        if (Math.abs(this.chipWheel) >= CHIP_WHEEL_STEP) {
          this.shiftChipWindow(Math.sign(this.chipWheel));
          this.chipWheel = 0;
        }
        return;
      }
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || p.scrollWidth <= p.clientWidth) return;
      e.preventDefault();
      p.scrollLeft += e.deltaY;
    }, { passive: false });
    // 양끝 "+N" — 그쪽에 가려진 채널 목록(넘침 메뉴)을 연다. 휠로 한 칸씩 넘기는 것도 그대로.
    this.chipWindow = 4;
    this.chipMenuSeq = 0;
    this.watchPicker.addEventListener('click', (e) => {
      const more = e.target.closest('.ml-watch-more');
      if (more) { e.stopPropagation(); this.toggleChipOverflow(more); }
    });
    // 채널 칩 우클릭 — 해당 채널 동작(전환·채널 정보·채팅만 열기·다시 연결·팔로우·즐겨찾기·링크·닫기) 메뉴.
    this.watchPicker.addEventListener('contextmenu', (e) => {
      const tab = e.target.closest('.ml-watch-tab[data-session-id]');
      if (!tab) return;
      e.preventDefault();
      e.stopPropagation();
      this.openChipMenu(tab.dataset.sessionId, tab, e.clientX, e.clientY);
    });
    // 칩 키보드 — ←/→ 옆 채널, Home/End 처음·끝(가려진 칩이면 창을 옮겨 보이게), Delete/Backspace 그 채널 닫기.
    // 기본 동작을 막아 시청 단축키(←/→ 되감기, ml-watch.js)로 새지 않는다.
    this.watchPicker.addEventListener('keydown', (e) => this.onChipKey(e));
    // 칩 초점이 키보드로 왔는지 — WebView2·Chromium 은 마우스로 누른 칩에도 초점을 준다. 그 초점에서는 칩 키보드(←/→·Delete)가
    // 끼어들면 안 된다(되감기·채널 닫기로 샌다). :focus-visible 은 키를 누르는 순간 참이 되어 keydown 에서 가를 수 없어 직접 잰다.
    // 누르는 동안(pointerdown~pointerup) 들어온 초점이 포인터 초점이다(Chromium 은 pointerdown 에서 초점을 준다).
    this.watchPicker.addEventListener('pointerdown', () => { this.chipPointerDown = true; }, { capture: true, passive: true });
    for (const ev of ['pointerup', 'pointercancel']) window.addEventListener(ev, () => { if (this.chipPointerDown) setTimeout(() => { this.chipPointerDown = false; }); }, { capture: true, passive: true });
    this.watchPicker.addEventListener('focusin', () => { this.chipKeyFocus = !this.chipPointerDown; });
    this.chipOverflow = document.createElement('div');
    this.chipOverflow.className = 'ml-watch-overflow';
    this.chipOverflow.setAttribute('role', 'menu');
    this.chipOverflow.hidden = true;
    // "+N" 자리에 두는 크기 0 기준점 — 메뉴는 그 안(offsetParent)에서 열리고, fitPopover 가 넘치면 기준점 반대쪽으로 맞춘다.
    this.chipOverflowAnchor = document.createElement('div');
    this.chipOverflowAnchor.className = 'ml-wo-anchor';
    this.chipOverflowAnchor.append(this.chipOverflow);
    this.header.append(this.chipOverflowAnchor);
    bindMenuKeys(this.chipOverflow);
    this.chipOverflow.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.closeChipOverflow(true); } else if (e.key === 'Tab') this.closeChipOverflow();
      else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        const item = e.target.closest?.('.ml-wo-item[data-session-id]');
        if (item) { e.preventDefault(); e.stopPropagation(); this.openChipMenu(item.dataset.sessionId, item, 0, 0); }
      }
    });
    this.chipOverflow.addEventListener('click', (e) => { if (e.target.closest('[data-ml="watch"]')) this.closeChipOverflow(); });
    this.chipOverflow.addEventListener('contextmenu', (e) => {
      const item = e.target.closest('.ml-wo-item[data-session-id]');
      if (!item) return;
      e.preventDefault();
      e.stopPropagation();
      this.openChipMenu(item.dataset.sessionId, item, e.clientX, e.clientY);
    });
    document.addEventListener('pointerdown', (e) => {
      if (!this.chipOverflow.hidden && !this.chipOverflow.contains(e.target) && !e.target.closest('.ml-watch-more')) this.closeChipOverflow();
    });
    window.addEventListener('resize', () => { if (!this.chipOverflow.hidden) this.placeChipOverflow(); });
    // 앱 전체 Esc(app.js escapeTaken)처럼 밖에서 hidden 만 걸어 닫아도 "+N" 의 펼침 상태·눌린 모양이 남지 않게.
    new MutationObserver(() => {
      if (!this.chipOverflow.hidden || !this.chipOverflowFrom) return;
      this.chipOverflowFrom.setAttribute('aria-expanded', 'false');
      this.chipOverflowFrom = null;
    }).observe(this.chipOverflow, { attributes: true, attributeFilter: ['hidden'] });
    this.focusControls = this.root.querySelector('.ml-focus-controls');
    this.ratioInput = this.root.querySelector('.ml-ratio input');
    this.ratioOutput = this.root.querySelector('.ml-ratio output');
    this.fitButton = this.root.querySelector('[data-ml-fit]');
    this.divider = document.createElement('div');
    this.divider.className = 'ml-divider';
    this.divider.title = '끌어서 메인 크기 조절';
    this.divider.hidden = true;
    this.stage.append(this.divider);
    // 키보드 — 분할선에 초점을 두고 화살표로 메인 크기를 바꾼다(도구 막대의 비율 슬라이더와 같은 값, 감사 UX-H19)
    bindSeparatorKeys(this.divider, {
      label: '메인 크기',
      reset: () => this.defaultFocusRatio(),
      // 메인 비율의 실제 범위(슬라이더 45~85%) — 기본값(20%)이면 Home 과 aria-valuemin 이 실제 값과 어긋났다.
      min: FOCUS_RATIO.min,
      max: FOCUS_RATIO.max,
      get: () => Number(this.ratioInput.value) / 100,
      set: (r) => {
        this.ratioInput.value = String(Math.round(r * 100));
        this.ratioInput.dispatchEvent(new Event('input'));
        this.ratioInput.dispatchEvent(new Event('change'));
      },
      // 메인이 오른쪽·아래면 화살표 방향이 거꾸로다
      sign: () => (this.state && (this.state.focusDirection === 'right' || this.state.focusDirection === 'bottom') ? -1 : 1),
    });
    this.localRatio = null; // 드래그 중 미리보기 비율
    this.bindFocusControls();
    // 본문 크기 — 분할기의 관찰자보다 먼저 적어 두어, 분할기가 접힘을 고를 때 새 크기를 본다('영상 중심', ml-quiet.js)
    this.bodyEl = this.root.querySelector('.ml-body');
    new ResizeObserver(([e]) => {
      const { width: w, height: h } = e.contentRect;
      if (!w || !h) return;
      this.bodyBox = { w, h };
      if (this.quiet && this.state) this.resizeFocus();
    }).observe(this.bodyEl);
    this.chatDock = installChatSplitter({
      container: this.root.querySelector('.ml-body'), chat: this.root.querySelector('.ml-chat'), key: 'multilive', aside: this.root.querySelector('.studio-rail'),
      auto: (box) => this.videoChatRule(box),
      onLayout: (lost) => { if (this.videoDesign()) { this.syncChatOverlap(); this.studio?.chatMoved(lost); } if (this.quiet && this.state) { this.resizeFocus(); this.reportStageSize(); } },
    });
    this.alerts = new StreamAlerts(this.stage);
    this.single = null; // 한 채널 크게(MUL-11) — 슬롯
    this.watchWide = false; // 라이브 단독 보기 '화면 넓게' — 영상 아래 채널 정보를 숨기고 무대가 칸을 다 쓴다(한 채널 크게처럼 이 화면 동안만 기억)
    this.gridDividers = this.buildGridDividers();
    // 더블클릭이 시작될 때(첫 누름) 메인이 누구였는지 — 첫 클릭이 선택으로 메인을 먼저 바꿔 버린다.
    this.stage.addEventListener('pointerdown', () => {
      const now = performance.now();
      if (now - (this.lastStageDown || 0) > 500) this.mainAtGestureStart = this.state && (this.state.focusMainId || this.state.selectedId);
      this.lastStageDown = now;
    }, true);
    this.stage.addEventListener('dblclick', (e) => {
      const pane = e.target.closest('.ml-pane');
      if (!pane || (!e.target.closest('.studio-caption') && e.target.closest('.ml-pane-bar')) || e.target.closest('.ml-pane-top, .ml-pane-menu, .ml-state-retry, .sheet-scrim')) return;
      // 라이브 단독 보기 — 예전 시청 화면처럼 영상 더블클릭은 전체 화면.
      if (this.watchSlot != null) { this.watch.fullscreen(false); return; }
      const slot = Number(pane.dataset.slot);
      const s = (this.state.sessions || []).find((x) => x.slot === slot);
      // 포커스 배치에서 아래(메인이 아니던) 패인을 더블클릭하면 메인으로 올리기만 한다 — 첫 클릭이 이미 선택했다.
      // "한 채널 크게"까지 켜면 메인이 바뀌면서 아래 패인이 모두 감춰졌다. 메인을 더블클릭하면 예전처럼 크게.
      if (this.state.layout === 'focus' && this.single == null && s && s.id !== this.mainAtGestureStart) return;
      this.toggleSingle(slot);
    });
    document.addEventListener('keydown', (e) => {
      if (this.root.hidden || this.watchSlot != null || !(e.metaKey && e.ctrlKey)) return;
      const map = { '1': 'grid', '2': 'focus', '3': 'custom', '4': 'cinema' };
      // [61차] 물리 키(Digit1~4)로 읽는다 — Windows 의 ⌃⌘ 는 Ctrl+Shift+Alt 라 e.key 가 '!'·'@'·'#' 로 와(재매핑은 shiftKey 만
      //   지운다) 배치 단축키가 듣지 않았다.
      const k = /^Digit[1-4]$/.test(e.code || '') ? e.code.slice(5) : e.key;
      if (map[k]) { e.preventDefault(); this.studio.act(map[k]); } // 도구 막대의 같은 단추와 똑같이
    });
    document.addEventListener('keydown', (e) => this.onGridKey(e));
    // 네트워크 복귀(29차) — 끊긴 동안 오류 카드에 멈춘 패인을 잠잠해진 뒤 한 번 다시 연결한다. 재연결 예산을 다 쓴 패인
    // ('재시도 한도 초과')은 상태 폴링이 끝나 와이파이·VPN 이 돌아와도 영영 오류 카드에 남았다(직접 '다시 연결'을 눌러야 했다).
    if (!AUX_WINDOW) {
      let netTimer = 0;
      const offline = () => {
        clearTimeout(netTimer);
        clearTimeout(this.recoverTimer);
      };
      const online = () => {
        clearTimeout(netTimer);
        netTimer = setTimeout(() => { if (navigator.onLine !== false) this.recoverErrorPanes(); }, NET_SETTLE_MS);
      };
      window.addEventListener('offline', offline);
      window.addEventListener('online', online);
      // WebKit이 online을 다시 보내지 않는 회선 변경도 같은 안정화 시간을 거친다.
      window.addEventListener('cview:path-change', ({ detail }) => {
        if (detail?.online) online(); else offline();
      });
    }
    this.proposed = new Set();
    // 보조 창은 멀티라이브를 그리지 않는다(render) — 패인 주기 작업도 돌리지 않는다.
    // 팔로잉 방송 제안(2분) — 예전엔 앱이 켜진 내내 2분마다 깨어 숨은·빈 멀티라이브에서 곧바로 돌아갔다. 이제 패인 주기 작업과
    // 같이 화면이 보이고 패인이 있을 때만 건다(syncPaneTimers). 박자는 예전처럼 시작 시각에서 2분 간격 — 숨은 동안 지난 차례는
    // 예전처럼 건너뛴다(보이자마자 제안 토스트를 띄우지 않는다).
    this.proposeEpoch = Date.now();
    this.proposeTimer = 0;
    // 패인 재생 상태(일시정지·버퍼링·지연, 700ms)·방송 경과 시간(분 단위라 30초) — 화면이 보이고 재생 중인 패인이 있을 때만
    // 타이머를 건다(syncPaneTimers). 예전엔 앱이 켜져 있는 내내 두 타이머가 돌며 멀티라이브가 숨었거나 비었어도 초당 1.4번
    // 깨어나 곧바로 돌아갔다(32차 — 홈에 10초 두면 깨우기 14번).
    const paneTimersWanted = () => !AUX_WINDOW && !this.root.hidden && Boolean(this.panes) && [...this.panes.values()].some((p) => p.sessionId);
    this.paneTimer = visibleInterval(() => this.tickPanes(), 700, { when: paneTimersWanted, listen: false, start: false, owner: import.meta.url });
    // [37차] 다시 걸 때 경과 시간 칩을 한 번 맞춘다 — 숨은 창(트레이·최소화·가림)이 다시 보이면 render 가 없어 첫 차례(30초)까지
    //   숨기 전 경과 시간이 남았다(한 시간 숨겼으면 한 시간 늦은 값). 같은 칩이면 쓰지 않는다(renderPaneStats).
    this.statsTimer = visibleInterval(() => this.tickPaneStats(), 30000, { when: paneTimersWanted, catchUp: 'always', listen: false, start: false, owner: import.meta.url });
    if (!AUX_WINDOW) {
      new MutationObserver(() => { this.syncPaneTimers(); if (this.root.hidden) this.closeOpenMenus(); }).observe(this.root, { attributes: true, attributeFilter: ['hidden'] });
      document.addEventListener('visibilitychange', () => this.syncPaneTimers());
    }
    // 멀티라이브 채팅은 자기 세션(`ml`)을 쓴다 — 라이브 화면과 기본 세션을 나눠 쓰면 라이브를 열거나 닫을 때
    // (단독 보기로 넘어가며 viewer.close 가 끊기, 다른 채널 시청이 기본 세션을 가져가기) 이 채팅이 끊긴 채 남았다.
    this.chat = new ChatPanel(this.root.querySelector('.ml-chat'), { isLoggedIn, session: 'ml', mentionNotify: true,
      // (감사 0459-P02) 지금 따라가야 할 채팅방(chatTargetRoom, syncChat)의 알림만 — 채널을 바꿔 잇기 전 두 프레임 동안 앞 방에서 온
      //   후원·언급이 새 패인 위 알림 대기열에 들어갔다.
      onHighlight: (m) => { if (this.chat.chatChannelId === this.chatTargetRoom) this.alerts.push(m); },
      onBlind: (id, text) => this.alerts.blind(id, text) });
    // [54차 C] 채팅방을 바꿔 잇기 전(두 프레임, syncChat) 제출은 막는다 — 대상은 이미 새 방인데 입력은 아직 앞 방에 붙어 있어
    //   앞 방으로 보내졌다. 초안은 그대로 남아 잇고 나서 다시 보내면 된다.
    this.root.querySelector('.ml-chat').addEventListener('submit', (e) => {
      if (!this.chatPending) return;
      e.preventDefault();
      e.stopPropagation();
    }, true);
    this.chat.inputHooks.push(() => this.syncChatTo());
    // 멀티채팅 — 모든 패인 채팅을 통합·그리드·포커스로(보내기는 선택 패인으로).
    this.mergedChat = new MultiLiveMergedChat(this.root.querySelector('.ml-chat'), {
      getState: () => this.state,
      getPanes: () => this.panes,
      // [58차] 패인 고르기 한 길(selectPane)로 — 패인을 누른 고르기의 응답 전에 통합 채팅 칸 머리로 원래 패인을 고르면 그려진 선택과
      //   같다며 버려져 앞서 누른 패인이 남았고, 화질 명령 모으기(heldCmds)도 열지 않아 이동과 같은 때 화질 전환이 돌았다.
      onSelect: (id) => { this.selectPane(id); },
    });
    // 채팅 지우기(⋯·⇧⌘K·/clear)는 선택 패인 ChatPanel 이 받는다 — 멀티채팅 보기면 보이는 통합·칸 목록도 지운다.
    // (감사 E) 옵션(keepSearch)도 넘긴다 — 예전 래퍼는 두 번째 인자를 버려 부르는 쪽이 고른 검색 유지가 기본값으로 바뀌었다.
    const clearPanel = this.chat.clear.bind(this.chat);
    this.chat.clear = (byUser = false, opts) => {
      clearPanel(byUser, opts);
      if (byUser) this.mergedChat.clearByUser();
    };

    this.state = { sessions: [], selectedId: null, canAdd: true, maxSessions: 4, layout: 'grid' };
    this.panes = new Map(); // slot → { el, bridge, sessionId }
    this.motionSig = null; // 마지막으로 그린 배치(패인 구성·순서·레이아웃) — 바뀌면 FLIP 으로 움직인다
    this.dragRelease = null; // 방금 끌어 놓은 패인
    this.dragAwait = false; // 놓은 뒤 reorder 응답을 기다리는 중 — 그동안 옛 순서 상태(1초 주기 이벤트)로는 풀지 않는다
    // 키보드로 자리 바꾸기 — 끌기 손잡이(⠿)에서 ←/↑ 앞으로, →/↓ 뒤로. 예전엔 손잡이가 초점을 받는데 아무 키도 듣지 않아,
    // 키보드로는 패인 순서를 바꿀 길이 없었다(끌어 놓기만).
    this.stage.addEventListener('keydown', async (e) => {
      const handle = e.target.closest && e.target.closest('.ml-drag');
      if (!handle || !['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(e.key)) return;
      const paneEl = handle.closest('[data-slot]');
      const pane = paneEl && this.panes.get(Number(paneEl.dataset.slot));
      if (!pane || !pane.sessionId) return;
      // [66차] 마우스 끌기와 같은 조건 — 한 채널 크게·단독 보기·패인 전체 화면에서는 숨은 그리드 순서가 보이지 않게 바뀌었다.
      if (this.single != null || this.watchSlot != null || document.fullscreenElement === pane.el) return;
      e.preventDefault();
      e.stopPropagation();
      const slot = paneEl.dataset.slot;
      if (!await this.movePane(pane, e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1)) return;
      // 그사이 다른 곳(다른 손잡이 등)으로 옮긴 초점은 두고, 잃었을 때만 되돌린다(40차 T-D43).
      const at2 = document.activeElement;
      if (at2 && at2 !== document.body && at2 !== handle && at2.isConnected) return;
      this.stage.querySelector(`[data-slot="${slot}"] .ml-drag`)?.focus({ preventScroll: true });
    });
    // 끌어서 자리 바꾸기·메인 바꾸기(MUL-07) — 포인터로 직접 끈다(ml-motion.js).
    bindPaneDrag(this, async (dragged, target) => {
      this.dragAwait = true;
      try {
        await this.run(api.multiLiveReorder(dragged, target));
      } finally {
        this.dragAwait = false;
        // 응답 순서가 그대로였거나(바뀐 것 없음) 실패했으면 여기서 제자리로 돌려보낸다.
        if (this.dragRelease) this.render(this.state);
      }
    });
    this.pending = new Map(); // slot → [{ fn, args }]
    this.addHolds = new Set(); // 추가하고 선택하는 중인 요청들({ channelId }) — render 보류(add)
    this.chatKey = null;
    this.addBar = new MultiLiveAddDrawer(this.root.querySelector('.ml-body'), {
      isLoggedIn,
      getState: () => this.state,
      // + — 추가하고 그 패인을 선택한다. 포커스 배치면 메인으로 올라가 소리·채팅이 따라간다.
      // 라이브 단독 보기 중이면 보던 채널은 그대로 두고 멀티라이브에만 넣는다(머리줄 채널 고르기에 생긴다).
      onAdd: (channelId) => {
        if (this.watchSlot != null) return this.add(channelId, { quiet: true, live: true });
        return onAddChannel ? onAddChannel(channelId, { quiet: true }) : this.addAndSelect(channelId);
      },
      // 자리 칸·추가한 줄에서 빼기 — 패인의 × 와 같은 길(되돌리기 알림). 단독 보기에서 하나 남은
      // 채널을 빼면 보던 화면으로 돌아가므로 서랍도 닫는다.
      onRemove: (channelId) => {
        const s = (this.state.sessions || []).find((x) => x.channelId === channelId);
        if (!s) return;
        if (this.watchSlot != null && s.id === this.state.watchId && !(this.state.sessions || []).some((x) => x.slot != null && x.id !== s.id)) this.addBar.close();
        this.closeSession(s.id);
      },
      onOpen: onOpenChannel,
      addLabel: '멀티라이브에 추가',
      // 마지막 채널을 넣어 가득 차면 머리줄 단추가 "채널 고르기"(data-ml="pick")가 되어 [data-ml="add"] 가 남지 않는다 — 그때 닫으면 거기로.
      focusFallback: () => this.headAdd,
      onToggle: (open) => this.onDrawer(open),
    });
    this.watch = new WatchTools(this);
    this.studio = new LiveStudio(this);
    // 시스템 '지금 재생 중'(macOS 섬·제어 센터)의 재생·일시정지. WebKit 은 볼륨 0 패인도 후보로 보므로
    // 어느 패인이 시스템에 올라가도 같게 — 일시정지는 재생 중인 패인을 모두 멈추고, 재생은 그렇게 멈춘
    // 패인만 다시 튼다(사용자가 따로 멈춘 패인은 그대로). 그런 패인이 없으면 보이는 패인을 튼다.
    this.systemPaused = new Set();
    // 자동 종료가 멈춰 둔 끝난 방송·오류 세션의 id — 시스템 재생·'모두 재생'이 함께 푼다. 풀지 않으면 그 패인만 저절로 이어 보기가 꺼진 채 남는다.
    this.sleepHeld = new Set();
    // 자동 종료(sleep-timer.js) — 재생 중인 패인을 모두 멈춘다(시스템 일시정지와 같게, 재생 단추로 다시 튼다).
    window.addEventListener('cview:sleep', () => this.nowPlayingHandlers?.pause());
    // 끝난 방송·오류 패인은 재생 중이 아니라 위에서 빠진다 — 멈춤이 전달되지 않아, 자는 동안 방송이 다시 켜지면 저절로 재생(소리 포함)했다.
    //   세션에만 알린다(방송이 켜지면 '이어 보기'로 기다린다). controls.setPaused 로 하면 사용자 멈춤(userPaused)이 남아 '다시 연결' 뒤
    //   첫 프레임 감시가 꺼진다. 보조 창은 메인 창의 상태를 들고만 있으므로 건드리지 않는다.
    window.addEventListener('cview:sleep', () => {
      if (AUX_WINDOW) return;
      for (const s of this.state?.sessions || []) {
        if (s.slot == null || !['offline', 'error'].includes(s.state?.kind)) continue;
        if (!this.panes.get(s.slot)?.controls?.userPaused) this.sleepHeld.add(s.id); // 사용자가 따로 멈춘 것은 '모두 재생'이 풀지 않는다
        api.multiLiveSetPaused(s.id, true).catch(() => {});
      }
    });
    // [42차 C-0105-01] 모션 줄이기가 도중에 켜지면 단독 보기 칩 줄의 움직임(칩 줄 폭·칩 이동·피어남·판)을 끝 상태로 보낸다 —
    //   패인 모션(ml-motion.js)만 끝내고 칩 줄 Element.animate() 는 340~420ms 끝까지 움직였다. 끝낸 뒤 판·스크롤·끝 흐림을 한 번 맞춘다.
    window.addEventListener('cview:motion-changed', (e) => {
      if (!e.detail || !e.detail.reduced) return;
      const picker = this.watchPicker;
      if (!picker || picker.hidden || !picker.getAnimations) return;
      // [56차 C] 도는 효과·폭 움직임이 없으면(멈춘 칩 줄) 판·스크롤·끝 흐림을 다시 재지 않는다(감사 1422-JS04).
      const anims = picker.getAnimations({ subtree: true });
      if (!anims.length && !this.chipWidthAnim && !picker.classList.contains('ml-chips-anim')) return;
      this.chipAnimGen++; // 폭 움직임의 끝 처리(onfinish)는 건너뛰고 아래에서 한 번에 맞춘다
      for (const a of anims) {
        try { a.finish(); } catch { try { a.cancel(); } catch { /* 이미 끝남 */ } }
      }
      this.chipWidthAnim = null;
      picker.classList.remove('ml-chips-anim');
      this.placeChipGlider();
      if (this.watchPickerReveal) this.revealActiveWatchChip();
      this.syncWatchPickerFade();
    });
    this.nowPlayingHandlers = liveHandlers({
      pause: () => {
        for (const [slot, pane] of this.panes) {
          const v = pane.sessionId && !pane.exiting ? pane.controls.video : null;
          if (!v || !paneIntendsPlay(pane, v)) continue;
          pane.controls.setPaused(true);
          this.systemPaused.add(slot);
        }
      },
      play: () => {
        const slots = this.systemPaused.size ? [...this.systemPaused] : [this.nowPlayingSlot];
        this.systemPaused.clear();
        this.releaseSleepHeld([...this.sleepHeld]);
        for (const slot of slots) {
          const pane = slot != null ? this.panes.get(slot) : null;
          if (pane && pane.sessionId && !pane.exiting) pane.controls.setPaused(false);
        }
      },
    });

    listenHere(Events.multiLiveCommand, (p) => p && this.dispatch(p.slot, p.command));
    // [56차 C] 패인 전환 끝 정리 — 렌더마다 layoutSettled() 기다림을 거는 대신 전환 끝 한 지점에서 한 번(감사 1258-P03). 겹친 전환의
    //   무효 기다림이 한 프레임씩 줄을 차지하지 않는다. 화질 명령은 슬롯마다 한 프레임씩 푼다(drainHeld).
    onLayoutSettle(() => {
      if (!this.movingTok) return;
      this.movingTok = null;
      this.stage.classList.remove('ml-moving');
      for (const p of this.panes.values()) p.el.classList.remove('ml-bars-off');
      this.root.querySelector('.ml-chat')?.classList.remove('ml-moving');
      this.refreshFocusPicks();
      this.drainHeld();
    });
    // 보조 창(채팅·플레이어·통계)은 멀티라이브를 그리지 않는다 — 구독하면 재생 중 1초마다 온 상태를 창마다 풀기만 했다
    if (!AUX_WINDOW) listen(Events.multiLiveState, (s) => this.render(s));

    this.root.addEventListener('click', (e) => this.onClick(e));
    // "⋯" 더 보기 메뉴 — 포커스 방향·크기(설정은 메뉴를 연 채로 바꾼다)와 프리셋·모두 다시 연결·모두 닫기
    const moreBtn = this.root.querySelector('[data-ml-more]');
    const moreMenu = this.root.querySelector('.ml-more-menu');
    // 키보드 — 키보드로 열면 첫 항목으로, ↑↓ 로 이동, Esc 로 닫으면 연 버튼으로 초점을 돌려준다(메뉴가 숨으며 body 로 떨어졌다).
    const closeMore = ({ refocus = false } = {}) => {
      const back = refocus || moreMenu.contains(document.activeElement);
      hideWithExit(moreMenu);
      moreBtn.setAttribute('aria-expanded', 'false');
      if (back) moreBtn.focus({ preventScroll: true });
    };
    bindMenuKeys(moreMenu);
    // 메뉴를 연 채 단축키로 다른 화면에 가면 돌아왔을 때도 열려 있었다
    this.closeOpenMenus = () => {
      if (!moreMenu.hidden) { moreMenu.hidden = true; moreBtn.setAttribute('aria-expanded', 'false'); }
      for (const p of this.panes.values()) if (p.controls?.menuOpen) p.controls.closeMenus();
    };
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!moreMenu.hidden) { closeMore(); return; }
      moreMenu.hidden = false;
      moreBtn.setAttribute('aria-expanded', 'true');
      fitPopover(moreMenu); // 좁은 창·큰 화면 크기에서도 창 안에(넘치면 안에서 스크롤)
      if (moreBtn.matches(':focus-visible')) focusFirstMenuItem(moreMenu);
    });
    window.addEventListener('resize', () => { if (!moreMenu.hidden) fitPopover(moreMenu); });
    moreMenu.addEventListener('click', (e) => { if (e.target.closest('.ml-menu-item')) closeMore(); });
    document.addEventListener('pointerdown', (e) => { if (!moreMenu.hidden && !e.target.closest('.ml-more')) closeMore(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !moreMenu.hidden) closeMore(); });
    document.addEventListener('fullscreenchange', () => {
      if (this.stage.classList.contains('ml-focus')) { this.syncFocusInfo(); this.syncFocusPicks(); if (this.quiet) this.resizeFocus(); }
    });
    // 무대 크기 — Rust 에 알리고, 2분할이면 쌓을지 다시 고른다.
    new ResizeObserver(() => {
      // [43차] 무대 크기를 여기서(배치가 끝난 깨끗한 때) 적어 둔다 — render 안의 syncFocusInfo 가 그리드 칸을 막 쓴 뒤 clientWidth 를
      //   읽어 강제 레이아웃을 하나 더 만들지 않게(포커스 메인 바꾸기 프레임). 크기가 바뀌면 이 관찰자가 다시 맞춘다.
      // (감사 0332-P04) 무대 높이도 첫머리(배치가 깨끗한 때)에서 읽는다 — 아래 syncStack·syncFocusInfo 가 스타일을 쓴 뒤
      //   offsetHeight 를 읽어 강제 레이아웃이 하나 더 났다. 값이 바뀔 때만 변수를 쓴다.
      const stageH = this.stage.offsetHeight;
      this.stageBox = { w: this.stage.clientWidth, h: this.stage.clientHeight };
      // [56차 C] 패인이 움직이는 중에 무대 크기가 바뀌면(창 크기 바꾸기) 옛 치수로 잡은 이동을 끝내고 새 배치를 바로 보인다 — 옛 목적지의
      //   배율로 끝까지 움직여 끝 프레임에 튀었다(감사 1339-STATES02). 다음 배치 변경부터 다시 움직인다.
      if (this.stage.classList.contains('ml-moving') && motionStageChanged(this.stage.offsetWidth, stageH)) {
        for (const p of this.panes.values()) stopMotion(p);
      }
      this.reportStageSize();
      this.syncStack();
      this.syncGridFit();
      this.resizeFocus();
      // 단독 보기의 영상 위 채팅이 아래 정보 칸까지 덮지 않게 무대 높이를 넘긴다(multilive.css)
      const body = this.root.querySelector('.ml-body');
      if (body.style.getPropertyValue('--ml-stage-h') !== `${stageH}px`) body.style.setProperty('--ml-stage-h', `${stageH}px`);
    }).observe(this.stage);
  }

  async show() {
    // 상태와 설정을 함께 묻는다(29차) — 예전엔 상태 응답을 기다린 뒤에야 설정을 물어, 들어올 때마다 IPC 왕복 하나만큼
    // 채팅 겹침·무대 크기 보고(패인 화질 계단)가 늦었다.
    const settings = api.settingsGet();
    settings.catch(() => {}); // 상태 쪽이 먼저 실패해도 처리되지 않은 거부로 남지 않게
    try {
      this.render(await api.multiLiveState());
    } catch (e) {
      toast(friendlyError(e));
    }
    try {
      const ml = (await settings).multiLive || {};
      this.watch.gridChatOverlay = Boolean(ml.chatOverlayInGrid);
      this.watch.applyChatMode();
      this.root.style.setProperty('--ml-chat-opacity', String(ml.chatOverlayOpacity ?? 0.5));
      const font = Number(ml.chatOverlayFontSize) || 12;
      this.root.style.setProperty('--ml-chat-font', `${font}px`);
      this.root.style.setProperty('--ml-chat-scale', String(font / 14));
    } catch { /* 앱 밖 */ }
    this.reportStageSize();
  }

  // ── Rust → 패인 ─────────────────────────────

  /** 패인 주기 작업을 걸거나 거둔다 — 화면이 보이고(창·메뉴) 재생 중인 패인이 하나라도 있을 때만 돈다. */
  syncPaneTimers() {
    // 재생 상태(700ms)·경과 시간(30초, 다시 걸 때 바로 한 번)은 visible-interval.js 가 창·화면·패인 조건으로 걸고 거둔다
    const want = this.paneTimer.sync();
    this.statsTimer.sync();
    // 제안(2분)은 시작 시각에 맞춘 박자라 따로 — 패인 타이머와 함께 걸고 거둔다
    if (want && !this.proposeTimer) {
      const wait = PROPOSE_MS - ((Date.now() - this.proposeEpoch) % PROPOSE_MS);
      this.proposeTimer = setTimeout(() => {
        this.proposeTimer = setInterval(() => this.proposeTick(), PROPOSE_MS);
        this.proposeTick();
      }, wait);
    } else if (!want && this.proposeTimer) {
      // 첫 차례 전이면 setTimeout, 뒤면 setInterval 핸들 — 둘 다 지운다.
      clearTimeout(this.proposeTimer);
      clearInterval(this.proposeTimer);
      this.proposeTimer = 0;
    }
  }

  ensurePane(slot) {
    let pane = this.panes.get(slot);
    if (pane) return pane;
    const el = document.createElement('div');
    el.className = 'ml-pane';
    el.dataset.slot = String(slot);
    el.setAttribute('role', 'group');
    el.innerHTML = `
      <iframe src="player/player.html" title="멀티라이브 플레이어 ${slot}" allow="autoplay; fullscreen"></iframe>
      <div class="ml-pane-hit" data-ml="select"></div>
      <div class="ml-pane-state"><div class="spinner"></div>${streamEndedArt}${STATE_MARK}<span class="ml-state-text"></span><span class="ml-state-note" hidden></span><div class="ml-state-actions"><button class="ml-state-retry" data-ml="retry" hidden>${PANE_ICON.retry}다시 연결</button><button class="ml-state-retry ml-state-vod" data-ml="last-vod" title="이 채널의 가장 최근 다시보기 열기" hidden>${ICON_VOD}지난 다시보기</button></div></div>
      <div class="ml-drop-hint" aria-hidden="true"></div>
      <div class="ml-pane-top">
        <button class="ml-pane-btn ml-drag" title="끌어서 옮기기 — 메인 패인에 놓으면 메인이 됩니다 · 방향키로 순서 바꾸기" aria-label="패인 옮기기 — 끌거나 방향키로 순서 바꾸기"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg></button>
        <div class="ml-pane-avatar" aria-hidden="true"></div>
        <div class="ml-pane-text">
          <div class="ml-pane-title ellipsis"></div>
          <div class="ml-pane-line"><span class="ml-pane-name ellipsis"></span><span class="ml-pane-vb"></span></div>
          <div class="ml-pane-statrow"><div class="ml-pane-stats"></div>${watchStatusHtml()}</div>
        </div>
        <div class="grow"></div>
        <button class="ml-pane-btn ml-sec ml-watch-btn" data-ml="watch" title="라이브로 크게 보기 — 다시 연결 없이 라이브 메뉴로" aria-label="라이브로 크게 보기">${PANE_ICON.live}</button>
        <button class="ml-pane-btn ml-sec" data-ml="select" title="이 패인 채팅 보기" aria-label="이 패인 채팅 보기">${PANE_ICON.chat}</button>
        <button class="ml-pane-btn" data-mp="more" title="더 보기" aria-label="더 보기" aria-haspopup="menu" aria-expanded="false">${PANE_ICON.more}</button>
        <button class="ml-pane-close" data-ml="remove" title="패인 닫기" aria-label="패인 닫기">${ICON_CLOSE}</button>
      </div>
      <span class="ml-pane-sound" title="소리 나는 패인">${ICON_SOUND}</span>
      <span class="ml-pane-tag" aria-hidden="true"></span>${paneControlsHtml()}`;
    const caption = document.createElement('div');
    caption.className = 'studio-caption';
    caption.dataset.ml = 'select'; // 포커스 보조 칸에서는 툴팁 때문에 마우스를 받는다 — 눌러도 영상처럼 고른다
    caption.innerHTML = `<b class="studio-number"></b><span class="studio-face" aria-hidden="true"></span><div><span class="studio-name"><strong class="ellipsis"></strong><em class="studio-main" aria-hidden="true">메인</em><em class="studio-here" aria-hidden="true">${ICON_BUBBLE}<span>채팅</span></em><em class="studio-heard" aria-hidden="true">${ICON_SOUND}<span>소리</span></em></span><small></small><span class="studio-meta"></span></div>`;
    el.querySelector('.ml-pane-bar').prepend(caption);
    const audience = document.createElement('span');
    audience.className = 'studio-audience';
    audience.hidden = true;
    el.append(audience);
    this.stage.append(el);
    this.deckWatch.observe(el);
    const iframe = el.querySelector('iframe');
    markMultiLivePane(iframe);
    // 화면 밖 상한을 건 동안 새로 생긴 패인(다른 메뉴에서 '멀티라이브에 추가')도 페이지가 뜨면 상한을 건다.
    iframe.addEventListener('load', () => { if (this.offscreenCapped) setPaneOffscreen(iframe, true); });
    const bridge = new PlayerBridge(iframe, {
      commandEvent: null,
      forward: (message) => api.multiLivePlayerMessage(slot, message),
    });
    // 페이지는 자동재생 정책 때문에 음소거로 시작한다. 들리는지는 Rust 가 볼륨(0/1)으로 정한다.
    bridge.onMessage((type) => {
      if (type !== 'playStarted') return;
      bridge.call('setMuted', false);
      // [54차 C] 첫 프레임 — 기다리며 띄운 '불러오는 중'을 걷는다(renderPaneState).
      const s = pane.awaitFrame && pane.sessionId ? (this.state.sessions || []).find((x) => x.id === pane.sessionId) : null;
      if (s) this.renderPaneState(pane, s);
    });
    pane = { el, bridge, sessionId: null };
    pane.controls = new PaneControls(pane, {
      makeAudible: () => this.makeAudible(pane),
      onGainChange: () => {
        if (!this.state) return;
        this.syncNowPlaying(visibleSessions(this.state), this.state);
        if (this.watchSlot != null) this.syncWatchSound();
      },
      flash: (text) => this.watch.flash(text),
      // 이 패인만 따로 재생·멈춤 — 일괄 정지 기록에서 뺀다. 남기면 나중의 시스템 재생이 사용자가 따로 멈춘 패인까지 켰다.
      //   일괄 정지(시스템 일시정지·모두 일시정지)는 setPaused 다음에 기록을 넣으므로 남는다.
      onTransport: () => { this.systemPaused.delete(slot); this.sleepHeld.delete(this.panes.get(slot)?.sessionId); },
      recover: (mode) => this.retrySession(pane.sessionId, mode),
    });
    this.panes.set(slot, pane);
    const queued = this.pending.get(slot);
    if (queued) {
      this.pending.delete(slot);
      for (const s of queued) bridge.exec(s);
    }
    return pane;
  }

  // ── 상태 렌더링 ─────────────────────────────

  /**
   * 한 채널 크게를 Rust 에 알린다 — 예전엔 화면에서만 다른 패인을 감춰(display: none), 감춘 패인이 그리드 화질로 계속
   * 받아 디코딩했고 키운 패인은 그리드 한 칸 크기의 화질 상한에 묶였다. 상태의 zoomId 와 다를 때만 한 번 보낸다.
   *
   * [56차 R] 요청마다 순번(seq)을 붙이고, Rust 는 이미 적용한 것보다 오래된 순번을 버린다(상태 zoomSeq = 적용 순번).
   * 예전엔 확대 응답을 기다리는 사이 그리드로 돌아오면 원하는 값(null)과 받은 zoomId(null)가 같아 해제를 건너뛰었고,
   * 늦게 닿은 확대가 Rust 에 남아 보조 패인 디코드가 멈춘 채 응답 뒤에야 해제가 나갔다(감사 1645-P01). 이제 보낸 요청이
   * 아직 상태에 안 닿았으면(zoomSeq < 보낸 순번) 같아 보여도 최신 목표를 바로 보낸다.
   *
   * 순번·재시도 상태는 ml-zoom.js 의 MultiLiveZoom 이 갖는다(1.0 화면 구조 개편). 처음 부를 때 만든다 — 검사(precision-pass-39
   * P07)처럼 프로토타입 메서드를 다른 객체에 묶어 불러도 같은 규칙으로 돈다.
   * @param {any} state @param {Array<{ id: string, slot: number|null }>} view
   */
  syncZoom(state, view) {
    if (!this.zoom) {
      this.zoom = new MultiLiveZoom({
        target: (v) => {
          const t = this.watchSlot == null && this.single != null ? v.find((x) => x.slot === this.single) : null;
          return t ? t.id : null;
        },
        render: (s) => this.render(s),
        latest: () => this.state,
      });
    }
    this.zoom.sync(state, view);
  }

  render(state) {
    if (!state) return;
    // 늦게 도착한 낡은 상태는 무시한다 — 그대로 그리면 방금 재사용된 슬롯을 '닫힌 패인'으로 보고 멈춘다.
    if (this.state && typeof state.rev === 'number' && typeof this.state.rev === 'number' && state.rev < this.state.rev) return;
    // [메모리 2026-11-24] 보조 창(?w=chat|player|…)에도 멀티라이브 상태가 모든 창으로 온다(lib.rs MULTILIVE_STATE). 숨은 이 페이지가
    //   그대로 그리면 패인마다 player.html iframe(+hls.js·PlayerBridge·PaneControls)을 만들고 거짓 ready 까지 Rust 로 보냈다 —
    //   메인 창에서 멀티라이브를 보며 채팅 창을 열면 그 창에 패인 수만큼 플레이어가 더 떴다. 보조 창은 상태만 기억한다.
    if (AUX_WINDOW) { this.state = state; return; }
    for (const id of this.sleepHeld) { // 다시 연결했거나 닫은 패인
      const s = (state.sessions || []).find((x) => x.id === id);
      if (!s || s.state?.kind === 'playing') this.sleepHeld.delete(id);
    }
    // 추가하고 선택하는 중(add) — 추가만 된 중간 상태(이벤트)는 그리지 않는다. 선택까지 끝난 응답이 곧 온다.
    // [54차 C] 추가 요청마다 제 보류만 넣고 뺀다 — 공용 값 하나를 덮어쓰고 비워, 먼저 끝난(실패한) 추가가 다른 추가의 보류까지 풀었다.
    if (this.addHolds.size && (state.sessions || []).some((x) => x.id !== state.selectedId && [...this.addHolds].some((h) => h.channelId === x.channelId))) return;
    // 배치가 바뀌면(추가·제거·순서·레이아웃·메인) 바꾸기 전 자리를 재 둔다 — 끝에서 새 자리로 미끄러진다.
    // (감사 0234-P01) 한 채널 크게에서 선택만 옮겨 가면 크게 보는 패인도 바뀐다 — 그 다음 값을 먼저 구해 배치 서명과 아래 그리기가
    //   같은 값을 쓴다. 예전엔 서명이 옛 this.single 로 만들어져 대상이 바뀌어도 FLIP 이 없이 튀었다(다음 상태에서 한 번 더 바뀜).
    const nextSingle = this.followSingle(state);
    const sig = this.motionSignature(state, nextSingle);
    const visible = !this.root.hidden && !document.hidden && motionEnabled();
    // 끌어 놓은 패인은 새 순서가 담긴 상태(reorder 응답 또는 순서가 바뀐 이벤트)에서만 푼다 — 그 전에 오는 1초 주기
    // 상태(옛 순서)가 먼저 풀면 패인이 옛 자리로 미끄러졌다가 응답이 오면 새 자리로 다시 갔다.
    const releasing = this.dragRelease && (!this.dragAwait || (this.motionSig != null && sig !== this.motionSig));
    const motionT0 = performance.now(); // [45차] 디버그 로그의 전환 render 시간(noteMotionRender)
    const before = visible && (releasing || (this.motionSig != null && sig !== this.motionSig)) ? snapshotPanes(this.panes, releasing ? this.dragRelease : null) : null;
    // [42차] 패인 전환이 끝났다는 신호(ml-motion.js layoutSettled·'cview:layout-settled')의 까닭 — 단독 보기 채널 전환이면 'watch'.
    const layoutReason = this.motionSig != null && sig !== this.motionSig
      ? ((this.state.watchId || null) !== (state.watchId || null) ? 'watch' : 'layout') : null;
    // [36차] 배치(추가·제거·순서·레이아웃·메인·단독 보기)가 바뀌면 무대 크기·채팅 겹침을 다시 잰다(아래 sync 뒤 200ms). 예전엔
    //   상태마다 applyChatMode 가 늘 쟀다 — 이제 그쪽은 채팅 배치가 바뀔 때만 잰다(ml-watch.js).
    //   패인 크기는 선택·들리는 패인에도 달려 있다(Rust pane_size_updates — 크게 보기·단독 무대의 들리는 패인 854×480).
    //   사용자 배치 비율(가로·세로·포커스)만 바뀌어도 패인 자리가 바뀐다 — 무대 크기는 그대로라 ResizeObserver 가 울리지 않아, 그리드 위
    //   채팅의 겹침(under-chat·--chat-overlap)이 옛 값으로 남았다(36차 리뷰).
    const sizeSig = `${sig}|${state.selectedId || ''}|${(state.sessions || []).filter((x) => x.isAudible).map((x) => x.id).join(',')}|${state.horizontalRatio}|${state.verticalRatio}|${state.focusRatio}`;
    const relayout = sizeSig !== this.sizeSig;
    this.sizeSig = sizeSig;
    this.motionSig = sig;
    if (releasing) { releaseDragged(this.dragRelease, Boolean(before)); this.dragRelease = null; }
    const hadSessions = (this.state.sessions || []).length;
    this.state = state;
    const sessions = state.sessions || [];
    if (this.onSessionsChanged && hadSessions !== sessions.length) this.onSessionsChanged();
    // 라이브 단독 보기에 멀티라이브 상한보다 많이 담아 온 채 멀티라이브로 오면 고른 채널만 패인으로 보인다(ml-view-picker.js).
    const view = visibleSessions(state);
    const shownIds = new Set(view.map((x) => x.id));
    const n = view.length;
    const total = sessions.length;
    const limit = viewLimit(state);
    const full = !state.canAdd;
    setText(this.count, `${n} / ${state.maxSessions}`);
    // '끝난 방송 모두 닫기'는 끝난 패인이 있을 때만
    const endedItem = this.root.querySelector('.ml-more-menu [data-ml="close-ended"]');
    if (endedItem) setHidden(endedItem, !this.endedSessions(state).length);
    this.count.classList.toggle('full', full && n > 0);
    // 'n개 재생 중'은 모두 일시정지해도 그대로라 틀렸다 — 연 패인 수다.
    const countTip = limit.limited ? `라이브에 담은 ${total}개 중 ${n}개 열림 — 최대 ${state.maxSessions}개` : full ? `가득 찼습니다 — ${n}개 열림, 최대 ${state.maxSessions}개` : `최대 ${state.maxSessions}개 중 ${n}개 열림`;
    setProp(this.count, 'title', countTip);
    syncHeaderAddButton(this.headAdd, state, { addInner: ADD_INNER, drawerOpen: this.addBar.isOpen });
    setText(this.empty.querySelector('.ml-empty-text'), `채널을 추가하면 최대 ${state.maxSessions}개까지 나란히 재생합니다. 패인을 누르면 소리와 채팅이 그 방송으로 바뀝니다.`);
    // 사용자 배치는 패인 4개까지다(ml-custom·applyCustomGrid). 5개부터는 균등 그리드로 보이므로 그리드를 켜 보이고,
    // '사용자'는 aria-disabled — 예전엔 눌러도 단추만 켜지고 배치는 그대로라 아무 일도 없어 보였다.
    this.customBlocked = n > CUSTOM_MAX_PANES;
    // 가득 참 — disabled 면 탭 순서에서 빠지고 안내가 title 뿐이었다. aria-disabled 로 두고 누르면 안내(onClick).
    // (초점이 그대로 남으니 사이드바를 닫을 때도 초점을 돌려줄 곳이 있다.)
    for (const b of this.root.querySelectorAll('[data-ml="add"]')) {
      b.disabled = false;
      if (full) setAttr(b, 'aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
      if (b.classList.contains('ml-add')) {
        setProp(b, 'title', full ? this.fullMessage() : '채널 추가');
        // 화면 읽기 프로그램에도 왜 막혔는지 — 라이브 단독 보기는 개수 칩을 숨겨 이름에 담는다.
        setAttr(b, 'aria-label', full ? `채널 추가 — 가득 참 ${n}/${state.maxSessions}` : '채널 추가');
      }
      // 머리줄 단추 안의 "n/최대" 표시 — 가득 찼을 때만(라이브 단독 보기는 개수 칩이 없어 왜 막혔는지 단추에서 보인다).
      const badge = b.querySelector('.ml-add-full');
      if (badge) { setHidden(badge, !full); setProp(badge, 'textContent', full ? `${n}/${state.maxSessions}` : ''); }
    }
    setHidden(this.root.querySelector('[data-ml="stop-all"]'), total === 0);
    setHidden(this.root.querySelector('[data-ml="retry-all"]'), total === 0);
    setHidden(this.root.querySelector('[data-ml="alert-pos"]'), total === 0);
    setHidden(this.root.querySelector('[data-ml="live-all"]'), total === 0);
    setHidden(this.root.querySelector('[data-ml="stop-all"]').previousElementSibling, total === 0); // 아래에 남는 것이 없는 구분선
    // 지난 구성 기억(MUL-15) — 세션이 있으면 저장, 비면 다시 열기 버튼
    // 1초마다 오는 상태라 같은 구성이면 localStorage 를 다시 쓰지 않고, 다시 열기 단추를 보일 때만 읽는다.
    const restore = this.root.querySelector('[data-ml="restore"]');
    if (total > 0) {
      // 카드로 잠깐 연 방송(app.js 의 '둘러본 채널')은 구성에 넣지 않는다 — 예전엔 단독 보기로 하나만 봐도 지난 구성
      // (예: 4채널)이 그 채널 하나로 덮였다.
      const kept = rememberedChannels(sessions, this.isTransient);
      // 열지 못했던 채널은 한 번 열리면(직접 다시 넣음) 보통 채널로 돌아간다 — 예전엔 앱을 끝낼 때까지 붙어 다녀, 그 채널을
      // 직접 넣었다 닫아도 다음 '지난 구성'에 되살아났다.
      // 카드로 잠깐 연(둘러본) 세션은 '직접 넣음'이 아니다 — 예전엔 열지 못했던 C 를 카드로 잠깐 보기만 해도 여기서 빠져,
      // 닫은 뒤 저장되는 지난 구성에서 C 가 말없이 사라졌다.
      if (this.unopened && this.unopened.length) {
        const open = new Set(kept);
        this.unopened = this.unopened.filter((id) => !open.has(id));
      }
      const keep = [...kept, ...(this.unopened || []).filter((id) => !kept.includes(id))];
      if (kept.length && !this.restoring) this.saveSessionIds(keep);
      setHidden(restore, true);
    } else {
      // 모두 닫았으면 열지 못한 채널 기억도 놓는다 — 다음에 새로 꾸린 구성(D·E)에 옛 실패 채널이 끼지 않게.
      // 지난 구성(저장된 목록)은 그대로라 '지난 구성 다시 열기'로 다시 시도할 수 있다.
      if (!this.restoring) this.unopened = [];
      const savedIds = this.savedSessionIds();
      setHidden(restore, !savedIds.length);
      setText(restore, `지난 구성 다시 열기 (${savedIds.length}개)`);
    }
    // 크게 보는 패인 — 위에서 서명용으로 구한 값(followSingle).
    this.single = nextSingle;
    this.singleSel = state.selectedId || null;
    // 라이브 메뉴 단독 보기(원본 시청 모드) — 같은 세션을 무대에 올려 다시 연결하지 않는다.
    const watched = state.watchId ? sessions.find((x) => x.id === state.watchId) : null;
    const wasWatch = this.watchSlot != null;
    this.watchSlot = watched && watched.slot != null ? watched.slot : null;
    // 단독 보기를 닫아(⌘W·×·Esc) 그리드로 돌아오면 '영상+채팅 전체 화면'(⌃⌘F, .ml-body)도 푼다 — 그리드에는
    // 이 전체 화면이 없어 그대로 두면 그리드가 전체 화면에 갇힌다. 패인 하나만 전체 화면(pane.el)은 그대로 둔다.
    if (wasWatch && this.watchSlot == null && document.fullscreenElement
      && document.fullscreenElement === this.root.querySelector('.ml-body') && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    // 단독 보기를 오가면 무대 크기(16:9 고정 ↔ 남는 칸 전체)가 바뀐다 — 적어 둔 크기는 버리고 새로 잰다(syncFocusInfo).
    if (wasWatch !== (this.watchSlot != null)) this.stageBox = null;
    this.root.classList.toggle('as-watch', this.watchSlot != null);
    this.root.classList.toggle('watch-wide', this.watchSlot != null && this.watchWide);
    this.syncZoom(state, view);
    this.noticeViewLimit(limit);
    // 단독 무대일 땐 라이브, 아니면 멀티라이브 — 전환 버튼이 지금 보기를 따른다(제목·아이콘은 늘 '라이브').
    const mode = this.watchSlot != null ? 'live' : 'multilive';
    setLiveModeActive(this.root.querySelector('.ml-header'), mode);
    this.renderWatchPicker(sessions, watched);
    const single = this.watchSlot ?? this.single;

    // 한 채널만 크게(더블클릭)·라이브 단독 보기에서는 포커스 분할선을 내린다 — 예전엔 분할선이 단독 영상 위 70% 자리에 남아 그
    // 띠를 누를 수 없었고, Tab 이 '메인 크기'에 멈췄으며, 끌면 보이지 않는 비율이 바뀌어 저장됐다(사용자 배치 분할선은 이미 뺐다).
    const focus = state.layout === 'focus' && n > 1 && single == null;
    const stack = this.stackApplies(state, single);
    // 같은 값이면 대입하지 않는다 — 대입만으로도 class 변화로 잡혀 문서 전체 class 관찰자(motion·a11y)가 초마다 깼다.
    const stageClass = `ml-stage ml-n${n <= 4 ? n : (n <= 9 ? 'many' : 'lots')} ${focus ? `ml-focus dir-${state.focusDirection}` : ''} ${state.layout === 'custom' && n > 1 && n <= CUSTOM_MAX_PANES ? 'ml-custom' : ''} ${single != null ? 'ml-single' : 'ml-cards'} ${stack ? 'ml-stack' : ''} ${this.top3Applies(state, single) ? 'ml-top3' : ''}${this.videoApplies(state, single) ? ' ml-video' : ''}`;
    // 끄는 중·정보 패널 같은 잠깐 붙는 class 는 남긴다 — 예전엔 1초마다 오는 상태로 class 를 통째로 바꿔 끄는 도중 커서·선 강조·
    // 글자 선택 막기가 풀렸고(has-info 가 있으면 매번 달라 관찰자도 초마다 깼다).
    const keep = ['resizing', 'row-resizing', 'ml-dragging', 'has-info', 'has-picks', 'ml-moving'].filter((c) => this.stage.classList.contains(c));
    const nextClass = keep.length ? `${stageClass} ${keep.join(' ')}` : stageClass;
    const wasVideo = this.stage.classList.contains('ml-video');
    if (this.stage.className !== nextClass) this.stage.className = nextClass;
    // 영상 우선 배치를 드나들면 패인 크기가 그대로여도(크기 관찰자가 부르지 않는다) 자리를 다시 적는다
    if (wasVideo !== this.stage.classList.contains('ml-video')) for (const p of this.panes.values()) this.syncDeck(p.el);
    // [45차] 패인이 FLIP 으로 움직이는 동안(.ml-moving)은 선택 그림자·테두리 전환을 끈다(multilive.css). 아래 패인 class(selected)를
    //   바꾸기 전에 붙여야 그 전환이 시작되지 않는다. 끝(layoutSettled)에 뗀다 — 겹친 전환이면 마지막 것의 끝에.
    if (before) {
      this.stage.classList.add('ml-moving');
      // 막대가 떠 있던 패인만 막대를 걷는다(multilive.css .ml-bars-off).
      for (const p of this.panes.values()) if (p.el.classList.contains('ctl-visible') || p.el.classList.contains('paused')) p.el.classList.add('ml-bars-off');
      // [55차 C] 옆 채팅 칸도 — 선택 채널 색 그림자(.26s)가 패인 이동과 같은 때 채팅 칸 전체를 매 프레임 다시 그렸다(감사 1249-CSS02).
      this.root.querySelector('.ml-chat')?.classList.add('ml-moving');
      this.heldCmds ??= new Map(); // 화질 명령 모으기(dispatch) — 전환 끝에 drainHeld
      this.movingTok = {}; // [56차 C] 전환 끝 정리(onLayoutSettle)가 뗀다 — 모션을 걸기 전에 둔다(움직일 것이 없으면 그 자리에서 끝난다)
    }
    setHidden(this.empty, total > 0);
    setHidden(this.focusControls, !focus); // 채널이 하나이거나 한 채널만 크게 보는 동안은 메인 위치·크기가 화면에 듣지 않는다
    // 시네마는 위·아래, 포커스는 왼쪽·오른쪽만 — 네 방향을 다 두면 시네마에서 고른 방향이 말없이 포커스로 바꿨다.
    const cinema = isCinema(state.focusDirection);
    setText(this.focusControls.querySelector('[data-focus-label]'), cinema ? '시네마 배치' : '포커스 배치');
    setProp(this.ratioInput.parentElement, 'title', cinema ? '메인 패인 높이' : '메인 패인 너비');
    setHidden(this.fitButton, !cinema);
    for (const b of this.root.querySelectorAll('[data-direction]')) {
      setHidden(b, isCinema(b.dataset.direction) !== cinema);
      b.classList.toggle('active', b.dataset.direction === state.focusDirection);
      setAttr(b, 'aria-pressed', String(b.dataset.direction === state.focusDirection)); // [64차] 위와 같다
    }
    this.showRatio();

    const order = paneOrder(view, state.focusMainId || state.selectedId, state.layout);
    // 포커스 메인은 소리·채팅을 선택한 패인과 다를 수 있다. 한 채널만 남거나 크게 볼 때도 메인 목표를 유지한다.
    const focusMain = state.layout === 'focus' && this.watchSlot == null ? order[0] : null;
    const live = new Set();
    for (const s of sessions) {
      if (s.slot == null) continue;
      live.add(s.slot);
      const pane = this.ensurePane(s.slot);
      this.reviveExiting(pane); // 사라지는 중에 같은 슬롯이 다시 쓰이면 되돌린다
      if (pane.sessionId !== s.id) {
        if (pane.sessionId) cancelPreroll(pane.el); // 앞 채널의 광고
        const used = [...this.panes.values()].filter((p) => p !== pane && p.sessionId && p.hue != null).map((p) => p.hue);
        pane.hue = pickTintHue(used);
        pane.el.style.setProperty('--ml-hue', String(pane.hue));
        // 같은 슬롯을 다른 채널이 다시 쓰면 앞 채널의 볼륨 0·수동 화질이 넘어왔다.
        pane.controls?.reset();
        // 첫 프레임 자동 재연결 횟수도 앞 채널 것 — 남기면 새 채널은 영상이 안 떠도 다시 연결하지 않았다.
        pane.frameRetries = 0;
        pane.zeroSince = null;
        // 시스템 일시정지 기록도 앞 채널 것 — 남기면 다음 시스템 재생이 새 채널의 수동 정지를 푼다.
        this.systemPaused.delete(s.slot);
      }
      pane.sessionId = s.id;
      // 성능 수집기가 player.net(채널 앞 6자)과 맞춘다. data-channel-id 를 쓰면 안 된다 — 카드 열기(bindCardOpen)가
      // 그 속성을 보고 패인 클릭을 "라이브로 열기"로 바꿔 포커스 전환 대신 라이브 단독 보기로 넘어갔다.
      if (pane.el.dataset.perfChannel !== s.channelId) pane.el.dataset.perfChannel = s.channelId;
      pane.controls?.setChannel(s.channelId);
      // 라이브 단독 보기의 무대 패인만 배속·화면 비율·자동 밝기·색 보정·이퀄라이저를 쓰고, 선명도의 확대(업스케일)를 허용한다.
      pane.controls?.setStage(this.watchSlot === s.slot, s.id === focusMain);
      // 고르지 않은 채널 — 닫지 않고(플레이어·채팅은 그대로, Rust 가 재생만 멈춘다) 무대에서만 숨긴다.
      // [55차 C] 이동 판도 함께 걷는다 — 판은 패인의 형제라 패인을 숨겨도 이동 끝까지 무대에 남았다(감사 1536-JS03).
      if (!shownIds.has(s.id)) { stopMotion(pane); setHidden(pane.el, true); pane.el.classList.remove('selected', 'ml-first'); continue; }
      this.renderPane(pane, s, order.indexOf(s.id), s.id === state.selectedId);
    }
    // [42차 C-0110-01] 채팅 배치(영상 위·숨김·옆 — 무대 폭을 바꾼다)를 FLIP 이 새 자리를 재기 전에 맞춘다. 예전엔 아래 watch.sync()
    //   에서야 바꿔, 그리드 옆 채팅 ↔ 단독 보기 영상 위 채팅 전환에서 옛 무대 폭으로 잰 목적지로 미끄러진 뒤 끝 프레임에 튀었다.
    //   (watch.sync() 는 이제 이것을 다시 부르지 않는다.)
    // (감사 0850-P01) 포커스 그리드보다도 먼저 — applyFocusGrid 끝의 syncFocusInfo 가 채팅 배치가 바뀌기 전 body 클래스로 정보 칸을
    //   골랐다. 여기서는 클래스·변수만 쓰고 재기는 200ms 뒤(reportStageSize)라 배치를 더 강제하지 않는다.
    this.watch.applyChatMode();
    this.studio.sync(view, focusMain);
    this.syncQuietMenu(total);
    this.syncQuietDock();
    this.picks.sync(!this.root.hidden && single == null && n < 2, sessions.map((x) => x.channelId));
    this.syncGridFit();
    this.applyFocusGrid(focus, order);
    this.refreshFocusPicks();
    for (const pane of this.panes.values()) this.syncDeck(pane.el);
    this.applyCustomGrid(state.layout === 'custom' && n > 1 && n <= CUSTOM_MAX_PANES && single == null, n);
    for (const [slot, pane] of this.panes) {
      const on = single === slot;
      pane.el.classList.toggle('ml-single-target', on);
      // '이 채널만 크게' 단추도 상태를 따라간다 — 크게 본 뒤에도 같은 이름·눌림 없음으로 남아 누르면 무엇이 되는지 몰랐다.
      //   라이브 단독 보기에서는 같은 단추가 '화면 넓게'(영상 아래 채널 정보 숨기기)다 — 더블클릭은 단독 보기에서 전체 화면이라 T 키.
      const watchPane = this.watchSlot != null && on;
      const pressed = watchPane ? this.watchWide : on;
      const [label, hint] = watchPane
        ? [pressed ? '화면 넓게 끝내기' : '화면 넓게', 'T']
        : [pressed ? '크게 보기 끝내기' : '이 채널만 크게', '더블클릭'];
      if (pane.singleLabel !== label) {
        pane.singleLabel = label;
        for (const b of pane.el.querySelectorAll('[data-ml="single"]')) {
          if (b.classList.contains('ml-menu-item')) { const sp = b.querySelector('span'); if (sp) sp.textContent = label; }
          else { b.title = `${label}${watchPane && !pressed ? ' · 시네마' : ''} (${hint})`; b.setAttribute('aria-label', label); b.setAttribute('aria-pressed', String(pressed)); }
        }
      }
    }
    let exitOrigin = null; // 퇴장 패인이 여럿이어도 무대 원점은 첫 쓰기 전에 한 번만 잰다(42차 C-0110-03)
    // [56차 C] 닫힐 패인들의 지금 투명도도 첫 퇴장 쓰기 전에 모두 읽는다 — 패인마다 읽기·쓰기가 번갈아 스타일 계산을 되풀이했다(감사 1245-CORR04).
    const exitFrom = new Map();
    if (before && motionEnabled()) {
      for (const [slot, pane] of this.panes) {
        if (live.has(slot) || pane.exiting || pane.el.hidden || !before.get(slot)) continue;
        exitOrigin ??= stageOrigin(this.stage);
        exitFrom.set(pane, exitOpacity(pane));
      }
    }
    for (const [slot, pane] of this.panes) {
      if (live.has(slot) || pane.exiting) continue;
      // 닫힌 패인 — 숨기기만 하면 iframe 이 MediaSource 버퍼를 계속 쥔다(모두 닫은 뒤 RSS 3GB대).
      cancelPreroll(pane.el);
      pane.controls?.setStage(false);
      // 패인 전체 화면 중에 닫으면 숨긴 패인이 전체 화면으로 남아 검은 화면에 갇혔다(Esc 로만 풀렸다)
      if (document.fullscreenElement && pane.el.contains(document.fullscreenElement)) document.exitFullscreen?.().catch(() => {});
      const release = () => {
        pane.bridge.run(playerCmd('releaseMedia'));
        pane.el.hidden = true;
        this.scheduleReclaim();
      };
      const rect = before && !pane.el.hidden ? before.get(slot) : null;
      const had = pane.sessionId || !pane.el.hidden;
      pane.sessionId = null;
      // 닫히는 패인에 키보드 초점이 있었으면 남은 패인(없으면 채널 추가)으로 옮긴다 — 사라지는 동안(inert)·숨긴 뒤엔 초점이
      // body 로 떨어졌다(40차 T-D08).
      if (had && pane.el.contains(document.activeElement)) {
        const rest = [...this.panes].find(([s, p]) => p !== pane && live.has(s) && !p.el.hidden)?.[1];
        const to = rest?.el.querySelector('.ml-drag, button') || [...this.root.querySelectorAll('[data-ml="add"]')].find((b) => b.offsetParent !== null);
        to?.focus({ preventScroll: true });
      }
      // [55차 C] 모션 없이 닫으면(숨은 창·줄이기) 이동 판을 같은 작업에서 걷는다 — 판이 앞 이동의 끝까지 남았다(감사 1629-CORR01).
      if (!rect) stopMotion(pane);
      if (!had) { setHidden(pane.el, true); continue; }
      if (rect) {
        // 마지막 자리에서 줄어들며 사라진 뒤 멈춘다 — 그동안 소리는 바로 끈다.
        pane.bridge.run(playerCmd('muteVideo'));
        if (motionEnabled()) exitOrigin ??= stageOrigin(this.stage);
        playExit(pane, this.stage, rect, release, exitOrigin, exitFrom.get(pane));
      } else {
        release();
      }
    }
    // [56차 C] '한 채널 크게'·단독 보기가 가린(display:none) 퇴장 패인은 지금 끝낸다 — 보이지 않는 220ms 퇴장을 기다린 뒤에야 재생을
    //   풀었다(감사 1933-CORR03). 같은 슬롯을 다시 쓰면 퇴장 토큰이 바뀌어 옛 해제는 돌지 않는다.
    if (single != null) for (const [slot, pane] of this.panes) if (pane.exiting && slot !== single) finishExit(pane);
    if (before) {
      playLayoutMotion(this.panes, before, layoutReason || 'layout', exitOrigin); // [55차 C] 퇴장에 잰 무대 원점을 다시 쓴다
      // 끝 정리(.ml-moving·화질 명령)는 전환 끝 한 지점(onLayoutSettle)이 한다.
    }
    else if (layoutReason) settleLayoutNow(layoutReason); // 모션 없이 바뀐 배치(줄이기·숨은 창)도 끝 신호는 한 번
    // 숨긴 채널(여러 소리 모드에서도 멈춘 채)은 '지금 재생 중' 후보에서 뺀다.
    this.syncNowPlaying(view, state);
    this.syncChat(sessions.find((s) => s.id === state.selectedId) || null);
    this.syncChatTo();
    this.studio?.syncPanes();
    // 채팅 도킹 규칙이 바뀌는 때(영상 우선 배치를 켜고 끄기·단독 보기 출입) — 창 크기가 그대로면 분할기가 스스로 다시 맞추지 않는다
    const dockRule = this.videoDesign() && this.watchSlot == null;
    if (Boolean(this.dockRule) !== dockRule) { this.dockRule = dockRule; this.chatDock.refresh(); }
    // 채팅 테두리는 채팅을 보여 주는(선택) 패인의 색을 따른다.
    const shown = [...this.panes.values()].find((p) => p.sessionId && p.sessionId === state.selectedId);
    const chatEl = this.chatEl;
    chatEl.classList.toggle('tinted', Boolean(shown));
    if (shown) setStyleVar(chatEl, '--ml-hue', String(shown.hue));
    // 후원 알림은 그 채팅의 패인(포커스·한 채널 크게면 메인) 위에 — 패인이 없으면 무대 전체.
    this.alerts.attach(shown ? shown.el : this.stage);
    this.addBar.sync();
    this.mergedChat.sync();
    this.watch.sync();
    this.syncPaneTimers();
    if (relayout) this.reportStageSize();
    if (before) noteMotionRender(motionT0);
  }

  /** 시스템 '지금 재생 중' — 소리 나는(없으면 보고 있는) 패인의 방송을 모든 패인 문서에 넣고, 닫힌 패인은 지운다. */
  syncNowPlaying(sessions, state) {
    // 실제로 들리는가 — Rust 의 소리 라우팅(isAudible)에 패인 볼륨(0 이면 무음)을 더한다(PaneControls.sync 와 같은 기준).
    const heard = sessions.map((s) => (s.isAudible && !this.isHeard(s) ? { ...s, isAudible: false } : s));
    this.studio?.refreshSound(sessions);
    for (const s of sessions) this.labelPane(s);
    const target = pickNowPlayingSession(heard, state);
    this.nowPlayingSlot = target ? target.slot : null;
    const info = multiLiveNowPlayingInfo(target);
    // 메인을 바꿀 때 이동 모션과 겹치지 않게 늦추고, 여럿을 볼 때는 그림을 뺀다 — 시스템이 그림을 다시 그리는 동안 화면이 멈췄다.
    //   라이브 단독 보기(watchId)는 그림을 그대로 둔다.
    const options = { defer: true, artwork: Boolean(state.watchId) };
    for (const [slot, pane] of this.panes) {
      const open = Boolean(info && pane.sessionId && !pane.exiting);
      if (!open) this.systemPaused.delete(slot);
      pane.bridge.setNowPlaying(open ? info : null, this.nowPlayingHandlers, options);
    }
  }

  /** 패인의 낭독 이름 — 채널과 메인·채팅·소리 상태를 한 문장으로. 시청자 수·방송 시간은 넣지 않는다(초마다 다시 읽지 않게). */
  labelPane(s) {
    const pane = this.panes.get(s.slot);
    if (!pane || pane.sessionId !== s.id) return;
    const { el } = pane;
    const grid = this.watchSlot == null;
    setAttr(el, 'aria-label', [s.channelName || s.channelId,
      grid && this.stage.classList.contains('ml-focus') && el.classList.contains('ml-first') ? '메인' : '',
      grid && s.id === this.state.selectedId && s.chatChannelId ? '채팅 연결' : '',
      this.isHeard(s) ? '소리 켜짐' : '음소거'].filter(Boolean).join(', '));
  }

  fullMessage() {
    return `가득 찼습니다 — 최대 ${this.state.maxSessions}개까지 볼 수 있습니다. 패인을 닫으면 추가할 수 있습니다`;
  }

  renderPane(pane, s, index, selected) {
    const { el } = pane;
    setHidden(el, false);
    setStyle(el, 'order', String(index));
    el.classList.toggle('ml-first', index === 0);
    el.classList.toggle('selected', selected);
    // 선택(채팅·입력·고화질 대상)은 테두리로만 보였다 — 낭독기에도 알린다. 소리 상태는 소리 단추 이름이 따로 말한다.
    const selBtn = pane.selBtn || (pane.selBtn = el.querySelector('.ml-pane-btn[data-ml="select"]'));
    if (selBtn) setAttr(selBtn, 'aria-pressed', String(Boolean(selected)));
    // 소리 배지(.audible)는 PaneControls.sync 가 '들림 && 볼륨>0' 으로 단다.
    pane.controls.sync(s.isAudible);
    const name = s.channelName || s.channelId;
    const video = this.stage.classList.contains('ml-video');
    pane.controls.setVideo(video);
    // 메인은 포커스·시네마의 첫 패인만 — 균등·사용자 배치의 첫 칸(.ml-first)은 메인이 아니다. 채팅은 고른 패인을 따라간다.
    if (video) pane.controls.syncIdent({ n: index + 1, name, selected, main: index === 0 && this.stage.classList.contains('ml-focus') ? (this.studio?.pinned ? 'pin' : 'main') : '', chat: selected && Boolean(s.chatChannelId) });
    const refs = pane.refs || (pane.refs = {
      name: el.querySelector('.ml-pane-name'),
      caption: el.querySelector('.studio-caption'),
      captionStrong: el.querySelector('.studio-caption strong'),
      captionSmall: el.querySelector('.studio-caption small'),
      here: el.querySelector('.studio-here'),
      audience: el.querySelector('.studio-audience'),
      vb: el.querySelector('.ml-pane-vb'),
      title: el.querySelector('.ml-pane-title'),
      stats: el.querySelector('.ml-pane-stats'),
      avatar: el.querySelector('.ml-pane-avatar'),
      face: el.querySelector('.studio-face'),
      meta: el.querySelector('.studio-meta'),
      tag: el.querySelector('.ml-pane-tag'),
      close: el.querySelector('.ml-pane-close'),
      cap: el.querySelector('.ml-pane-cap'),
      stateOverlay: el.querySelector('.ml-pane-state'),
      stateSpinner: el.querySelector('.ml-pane-state .spinner'),
      stateText: el.querySelector('.ml-pane-state .ml-state-text'),
      stateNote: el.querySelector('.ml-pane-state .ml-state-note'),
      stateRetry: el.querySelector('.ml-pane-state .ml-state-retry'),
      stateVod: el.querySelector('.ml-pane-state .ml-state-vod'),
    });
    pane.caption = refs.caption;
    setText(refs.name, name);
    setText(refs.caption.firstElementChild, String(index + 1));
    setText(refs.captionStrong, name);
    setText(refs.captionSmall, s.liveTitle || '');
    setAttr(refs.caption, 'title', [name, s.liveTitle, s.state?.kind === 'playing' && s.viewerCountText ? `${s.viewerCountText}명 시청` : ''].filter(Boolean).join('\n')); // 한 줄 칸에서 줄인 것
    setHidden(refs.here, !s.chatChannelId); // 아직 채팅방을 모르면 '채팅'이라 하지 않는다
    setHidden(refs.audience, s.state?.kind !== 'playing' || !s.viewerCountText);
    setText(refs.audience, s.viewerCountText ? s.viewerCountText + '명' : '');
    const badgeHtml = verifiedBadge(s.verifiedBadge);
    if (pane.badgeHtml !== badgeHtml) {
      pane.badgeHtml = badgeHtml;
      refs.vb.innerHTML = badgeHtml;
    }
    setText(refs.title, s.liveTitle || '');
    this.renderPaneStats(refs.stats, s);
    const avatar = safeUrl(s.profileImageUrl);
    const avatarHtml = avatar ? `<img loading="lazy" decoding="async" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '';
    // 같은 값이면 다시 쓰지 않는다(상태가 자주 와서 img 를 매번 새로 만들면 깜빡인다).
    if (pane.avatarHtml !== avatarHtml) {
      pane.avatarHtml = avatarHtml;
      refs.avatar.innerHTML = avatarHtml;
      refs.face.innerHTML = avatarHtml;
    }
    // 컨트롤이 숨었을 때 왼쪽 아래 이름표(여러 패인일 때만 CSS 가 보인다)
    // 패인 상태(오디오 전용·화면 밖 절전·화질 상한) — 막대가 숨어 있어도 보이게 이름표 끝에 작은 칩(감사 UX-H17)
    const states = [s.isAudioOnly ? '오디오' : '', s.decodeSuspended ? '절전' : '', s.maxHeightCap > 0 ? `≤${s.maxHeightCap}p` : ''].filter(Boolean);
    const tagHtml = `<b class="studio-number">${index + 1}</b>${avatarHtml || '<i></i>'}<span class="ellipsis">${esc(name)}</span>${states.map((t) => `<b class="ml-tag-state">${esc(t)}</b>`).join('')}`;
    if (pane.tagHtml !== tagHtml) {
      pane.tagHtml = tagHtml;
      refs.tag.innerHTML = tagHtml;
    }
    // 닫기 — 라이브 단독 무대의 X 는 멀티라이브에서도 채널을 뺀다(Esc·⌘W 는 남긴다). 이름에서 그 차이가 보이게.
    const close = refs.close;
    const closeLabel = this.watchSlot != null && s.slot === this.watchSlot ? `${name} — 멀티라이브에서 빼고 닫기` : `${name} 패인 닫기`;
    if (close.getAttribute('aria-label') !== closeLabel) { close.setAttribute('aria-label', closeLabel); close.title = closeLabel; }
    setText(refs.cap, states.join(' · '));
    this.renderPaneState(pane, s);
  }

  /** 패인 상태 판(불러오는 중·오류·종료·이어 보기). */
  renderPaneState(pane, s) {
    const { el } = pane;
    const rawKind = s.state && s.state.kind;
    // [54차 C] Rust 는 스트림을 열기 전에 'playing' 으로 바꾼다 — 첫 프레임 전(영상 데이터 없음)이면 '불러오는 중'을 그대로 둔다.
    //   예전엔 시작 판이 곧바로 걷히고, 재버퍼 로더는 플레이어의 정체 보고 전이라 빈 검은 패인만 보였다. 첫 프레임(playStarted)에 다시 맞춘다.
    pane.awaitFrame = awaitsFrame(pane, s);
    const kind = pane.awaitFrame ? 'loading' : rawKind;
    // 멈춰 둔 채 끝난 방송이 다시 켜졌다(29차) — 저절로 다시 재생하지 않고 '이어 보기'를 기다린다(Rust resume_held).
    const held = kind === 'offline' && Boolean(s.resumeHeld);
    // 기다림이 길어지면(tickPanes 가 pane.slowWait 를 켠다) 로고만 도는 대신 까닭과 '다시 연결'을 보인다.
    const slow = Boolean(pane.slowWait) && (kind === 'loading' || kind === 'playing');
    const text = held ? '방송이 다시 시작됐습니다' : kind === 'error' ? errorText(s.state.message) : slow ? '연결이 느립니다' : (STATE_TEXT[kind] ?? '');
    const overlay = pane.refs?.stateOverlay || el.querySelector('.ml-pane-state');
    // 조작 줄도 같은 판정을 쓴다 — 영상 객체만 보면 끝난 방송에 '일시정지'가 남았다. 자동으로 다시 붙는 오류에서는 재시도를 그만두는 단추다.
    pane.controls.setRecovery(held ? 'resume' : kind === 'error' && s.autoRetry ? 'stop' : kind === 'offline' || kind === 'error' ? 'retry' : '');
    const at = document.activeElement;
    const focused = el.contains(at) && at.matches(':is(.ml-pane-state *, .ml-center-play, .ml-live-pill):focus-visible') ? at : null;
    setHidden(overlay, !text);
    // [55차 C] 판으로 옮기는 중에 오류·종료가 오면 판을 걷고 실제 패인(안내·'다시 연결')을 바로 보인다 — 숨긴 패인 위로 옛 영상
    //   프레임이 이동 끝까지 남았다(감사 1557-CORR01·1900-CORR03).
    if (pane.ghost && (kind === 'error' || kind === 'offline')) stopMotion(pane);
    // (감사 0430-P01) 상태 판(불러오는 중·오류·종료)이 보이면 재버퍼 로더를 가린다 — 두 로더가 겹쳐 보였다(motion.css).
    el.classList.toggle('has-state', Boolean(text));
    el.classList.toggle('state-stopped', kind === 'error' || kind === 'offline');
    el.classList.toggle('state-ended', kind === 'offline' && !held);
    pane.phase = slow ? 'slow' : kind;
    this.renderPaneMeta(pane, s);
    overlay.classList.toggle('error', kind === 'error');
    overlay.classList.toggle('ended', kind === 'offline' && !held);
    overlay.classList.toggle('resume-held', held);
    overlay.classList.toggle('slow', slow);
    setHidden(pane.refs?.stateSpinner || overlay.querySelector('.spinner'), kind !== 'loading' && !slow);
    setText(pane.refs?.stateText || overlay.querySelector('.ml-state-text'), text);
    const noteEl = pane.refs?.stateNote || overlay.querySelector('.ml-state-note');
    const note = kind === 'error' || slow ? stateNote(s, slow) : '';
    setText(noteEl, note);
    setHidden(noteEl, !note);
    // 오류·방송 종료 — 막대를 찾지 않아도 바로 다시 연결(⋯ 의 다시 연결과 같다). 다시 켜진 멈춘 패인은 '이어 보기'.
    const retry = pane.refs?.stateRetry || overlay.querySelector('.ml-state-retry');
    setHidden(retry, kind !== 'error' && kind !== 'offline' && !slow);
    const mode = held ? 'resume' : 'retry';
    if (retry.dataset.mode !== mode) {
      retry.dataset.mode = mode;
      retry.innerHTML = held ? `${PANE_ICON.play}이어 보기` : `${PANE_ICON.retry}다시 연결`;
      if (held) retry.title = '멈춰 둔 채 방송이 다시 시작됐습니다 — 눌러서 이어 보기';
      else retry.removeAttribute('title');
    }
    // 방송 종료 — 방금 끝난 방송의 다시보기로 바로(가장 최근 다시보기).
    setHidden(pane.refs?.stateVod || overlay.querySelector('.ml-state-vod'), kind !== 'offline');
    // 키보드 초점이 있던 단추가 사라졌으면(다시 연결을 눌러 '불러오는 중'이 됐다·가운데 재생이 상태 판에 가렸다) 아래 막대의 재생 단추로 잇는다.
    if (focused && !focused.getClientRects().length) pane.controls.playButton.focus({ preventScroll: true });
    this.announceState(pane, s, kind === 'error' ? (s.autoRetry ? 'error-auto' : 'error') : held ? 'held' : slow ? 'slow' : kind, [text, note]);
  }

  /** 다시 연결·이어 보기 — 상태 판 단추, ⋯ 메뉴, 단독 보기의 재생 단추·Space 가 같이 쓴다. */
  retrySession(sessionId, mode) {
    if (!sessionId) return;
    toast(mode === 'resume' ? '이어서 봅니다' : '다시 연결합니다', 1200);
    this.noteRetry(sessionId);
    this.run(api.multiLiveRetry(sessionId));
  }

  /**
   * 단독 보기 무대의 상태가 바뀌면 화면 낭독기에 한 번 알린다 — 상태 판은 글자만 바뀌는 상자라 읽히지 않았다. 처음 여는 동안과 짧은
   * 재버퍼는 알리지 않는다. 채널을 바꾼 직후의 정상 재생도 알리지 않는다.
   */
  announceState(pane, s, phase, texts) {
    if (this.stage.classList.contains('ml-video')) { this.announcePane(s, phase, texts); return; }
    if (!this.watch?.active || pane.el.dataset.slot !== String(this.watchSlot)) return;
    const was = this.spokenState?.id === s.id ? this.spokenState.phase : '';
    if (was === phase || (was && (phase === 'loading' || phase === 'idle'))) return; // 다시 붙는 동안(loading)은 앞 상태를 기억해 두고 결과만 알린다
    this.spokenState = { id: s.id, phase };
    const name = s.channelName || '';
    if (phase === 'held') announcePolite(`${name} ${texts[0]}. 이어 보기를 누르면 재생합니다`);
    else if (phase === 'offline') announcePolite(`${name} ${texts[0]}`);
    else if (phase === 'slow' || phase.startsWith('error')) announcePolite(texts.filter(Boolean).join('. '));
    else if (phase === 'playing' && was && was !== 'loading' && was !== 'idle') announcePolite('재생을 다시 시작했습니다');
  }

  /**
   * 영상 우선 배치 — 고른 패인의 중요한 상태(느림·오류·종료·다시 시작)만 채널 이름과 함께 세션·단계마다 한 번 알린다. 다른 패인의 상태는
   * 그 패인을 고를 때 알린다. 처음 여는 동안(loading)과 정상 재생은 알리지 않는다.
   */
  announcePane(s, phase, texts) {
    const spoken = this.spokenPanes ||= new Map();
    if (phase === 'loading' || phase === 'idle') return; // 다시 붙는 동안은 앞 상태를 두고 결과만
    for (const id of spoken.keys()) if (!this.state.sessions.some((x) => x.id === id)) spoken.delete(id);
    const was = spoken.get(s.id) || '';
    if (was === phase || (s.id !== this.state.selectedId && phase !== 'playing')) return;
    spoken.set(s.id, phase);
    const name = s.channelName || s.channelId;
    if (phase === 'playing') { if (was && s.id === this.state.selectedId) announcePolite(`${name} 재생을 다시 시작했습니다`); return; }
    announcePolite(phase === 'held' ? `${name} ${texts[0]}. 이어 보기를 누르면 재생합니다` : `${name} ${texts.filter(Boolean).join('. ')}`);
  }

  /** 패인 위 지표 칩 — 라이브 화면 상단과 같은 모양(LIVE·시청자·경과·누적). 좁은 패인은 CSS 가 뒤에서부터 접는다. */
  renderPaneStats(elOrStats, s) {
    const stats = elOrStats.classList?.contains('ml-pane-stats') ? elOrStats : elOrStats.querySelector('.ml-pane-stats');
    const kind = s.state && s.state.kind;
    const off = kind === 'offline' && !s.resumeHeld; // 멈춰 둔 채 다시 켜진 방송(이어 보기)은 끝난 방송이 아니다
    const uptime = off ? '' : uptimeText(s.openDate);
    const html = off ? '<span class="stat off">오프라인</span>' : [
      '<span class="stat live">LIVE</span>',
      s.viewerCountText ? `<span class="stat" title="현재 시청자">${STAT_ICON.viewers}${esc(s.viewerCountText)}명</span>` : '',
      uptime ? `<span class="stat stat-uptime" title="방송 경과 시간">${STAT_ICON.uptime}${esc(uptime)}</span>` : '',
      s.accumulateCount > 0 ? `<span class="stat stat-acc" title="누적 시청자">누적 ${esc(s.accumulateCountText)}명</span>` : '',
    ].filter(Boolean).join('');
    // 1초마다 같은 칩(아이콘 SVG 포함)을 통째로 다시 만들지 않는다 — 시청자 수·경과 시간이 바뀔 때만.
    if (paneStatsHtml.get(stats) === html) return;
    paneStatsHtml.set(stats, html);
    patchHtml(stats, html);
  }

  /** 영상 아래 채널 칸의 지표 — 재생이 멈췄으면 LIVE 대신 그 상태를. 1초마다 오니 바뀔 때만 쓴다. */
  renderPaneMeta(pane, s) {
    const meta = pane.refs?.meta;
    if (!meta) return;
    const html = deckMeta(s, pane.phase, s.state?.kind === 'offline' && Boolean(s.resumeHeld));
    if (pane.metaHtml === html) return;
    pane.metaHtml = html;
    patchHtml(meta, html);
  }

  // ── 멀티라이브에서 볼 채널 고르기 ─────────────────────

  /**
   * 멀티라이브로 돌아올 때 — 채팅이 끊긴 채(실패·끊김)라면 다음 렌더에서 다시 붙인다. 연결돼 있으면 그대로 둔다.
   * (예전엔 돌아올 때마다 무조건 다시 연결해 채팅이 비워지고 잠깐 끊겼다. `ml` 세션은 라이브 화면과 따로라
   * 라이브를 열고 닫아도 끊기지 않는다.)
   */
  reviveChatIfDropped() {
    if (this.chat.stateName === 'disconnected' || this.chat.stateName === 'failed') this.chatKey = null;
  }

  /**
   * [메뉴 2차] 채팅 머리줄에 지금 따라가는 채널 이름 — 패인이 여럿이면 '채팅'만으로는 어느 채널의 글을 받고 어디로 보내는지
   * 테두리 색으로만 알 수 있었다. 입력 칸 낭독 이름에도 넣는다(보내는 곳). 같은 이름이면 쓰지 않는다.
   */
  showChatTarget(name) {
    const el = this.chatTargetEl || (this.chatTargetEl = this.root.querySelector('.ml-chat-target'));
    if (!el) return;
    const text = name ? String(name) : '';
    if (el.textContent !== text) {
      el.textContent = text;
      el.title = text;
    }
    if (el.hidden !== !text) el.hidden = !text;
    // 입력창 안내에도 — 머리줄 도구를 펴면 채널 이름이 가려진다
    if (this.chat.inputTarget !== text) { this.chat.inputTarget = text; this.chat.updateInput(); }
    const input = this.chatInputEl;
    const label = text ? `${text} 채팅 입력` : '채팅 입력';
    if (input && input.getAttribute('aria-label') !== label) input.setAttribute('aria-label', label);
  }

  /**
   * 영상 우선 배치 — 입력칸 바로 위 한 줄에 실제로 보내질 곳을 적는다. 고른 패인의 방에 붙어 보낼 수 있을 때만 '보낼 곳'이고, 그 전에는
   * 기다리는 까닭이다(제출은 아래 submit 가로채기와 ChatPanel 이 이미 막는다). 바뀔 때만 쓴다.
   */
  syncChatTo() {
    let el = this.chatToEl;
    const c = this.chat;
    const input = this.chatInputEl || c.input;
    if (!this.videoDesign() || this.watchSlot != null || !this.state) {
      if (!el || el.hidden) return;
      el.hidden = true;
      // 입력칸 설명도 예전 것(함께 보는 채팅의 '○○에게')으로 — 숨은 줄의 옛 글이 계속 읽혔다
      if (this.root.querySelector('#ml-mc-send-to')) input.setAttribute('aria-describedby', 'ml-mc-send-to'); else input.removeAttribute('aria-describedby');
      return;
    }
    const view = visibleSessions(this.state);
    const s = this.state.sessions.find((x) => x.id === this.state.selectedId);
    const order = paneOrder(view, this.state.focusMainId || this.state.selectedId, this.state.layout);
    const line = chatToLine({
      n: order.indexOf(s?.id) + 1, name: s ? s.channelName || s.channelId : '', room: this.chatTargetRoom, linked: c.chatChannelId,
      pending: Boolean(this.chatPending), state: c.stateName, connected: Boolean(c.connected), canSend: Boolean(c.canSendMessage), loggedIn: c.isLoggedIn(),
    });
    if (!el) {
      el = this.chatToEl = document.createElement('div');
      el.className = 'ml-chat-to';
      el.id = 'ml-chat-to';
      this.root.querySelector('.ml-chat > .chat-input').before(el);
    }
    setText(el, line.text);
    setProp(el, 'title', line.text);
    setAttr(el, 'data-state', line.state);
    setHidden(el, !line.text || !view.length);
    if (input && input.getAttribute('aria-describedby') !== 'ml-chat-to') input.setAttribute('aria-describedby', 'ml-chat-to');
  }

  /** 채팅은 선택 패인의 채널을 따라간다. */
  syncChat(session) {
    // 보조 창에도 이 화면이 만들어지지만 쓰지 않는다 — 거기서 `ml` 세션을 열면 그 창을 닫을 때 메인 창 채팅까지 끊겼다.
    if (AUX_WINDOW) return;
    // (감사 0459-P02) 따라갈 채팅방 — onHighlight 가 이 방의 알림만 받는다(잇기를 두 프레임 미루는 동안 앞 방 알림을 버리게).
    this.chatTargetRoom = session?.chatChannelId || null;
    this.showChatTarget(session && session.chatChannelId ? session.channelName : '');
    const key = session && session.chatChannelId ? `${session.id}:${session.chatChannelId}` : null;
    if (key === this.chatKey) return;
    // 앞 채널의 후원 알림(떠 있는 카드·대기열)은 걷는다 — 채팅을 다른 패인으로 옮기면 앞 채널 후원이 새 패인 위에 떴다(40차 T-X40).
    if (this.chatKey) this.alerts.clear();
    const switching = Boolean(this.chatKey) && Boolean(key);
    this.chatKey = key;
    const token = this.chatSwitchToken = {};
    this.chatPending = null;
    if (!key) { this.chat.composer.syncDraft(null); this.chat.disconnect(); return; }
    // 대상 표시는 이미 새 채널이다 — 잇기 전(두 프레임) 앞 채널에 쓰던 글이 새 채널 이름 옆에 남지 않게 먼저 바꾼다
    this.chat.composer.syncDraft(session.channelId);
    const connect = () => { if (this.chatSwitchToken === token && this.chatKey === key) this.chat.connect(session.chatChannelId, session.channelId, session.channelName); };
    // [43차] 채널을 바꿔 잇는 것(단독 보기 채널 전환·포커스 메인 바꾸기)은 두 프레임 뒤에 — connect 는 앞 채널 목록(최대 300줄)을
    //   비우고 상태 줄·랭킹·이모티콘을 다시 쓴다. 이것이 패인 표시를 바꾸는 같은 작업에 들어 있으면 그 프레임의 스타일·배치에
    //   목록 해체가 더해졌다. 다음 프레임의 rAF 는 이번 프레임 배치보다 먼저 돌므로 한 번 더 넘겨 다음 프레임으로 나눈다(약 33ms,
    //   지난 기록은 어차피 모션 끝 뒤에 그린다). 숨은 화면·처음 잇기는 바로.
    if (switching && !document.hidden && !this.root.hidden) {
      // [54차 C] 그사이 창이 숨어 rAF 가 서면 새 채팅방 잇기도 섰다(같은 방 상태는 위에서 돌아가 다시 걸 길이 없었다) — 시간 상한을 둔다.
      let ran = false;
      this.chatPending = token; // 잇기 전 제출은 막는다(아래 submit 가로채기)
      this.syncChatTo();
      const once = () => { if (ran) return; ran = true; clearTimeout(guard); if (this.chatPending === token) this.chatPending = null; connect(); };
      const guard = setTimeout(once, 200);
      // [55차 C] 첫 콜백에서 이미 다른 채널로 넘어갔으면 다음 프레임을 더 걸지 않는다(감사 1719-P02).
      requestAnimationFrame(() => { if (this.chatSwitchToken === token) requestAnimationFrame(once); else { ran = true; clearTimeout(guard); } });
    } else connect();
  }

  // ── 동작 ───────────────────────────────────

  /**
   * 패인을 한 자리 앞(-1)·뒤(1)로 — 끌기 손잡이의 방향키와 더 보기의 앞·뒤 옮기기가 같이 쓴다.
   * @returns {Promise<boolean>} 요청을 보냈는가(실패해도 true — 부르는 쪽이 초점을 되돌린다)
   */
  async movePane(pane, step) {
    const st = this.state;
    const order = paneOrder(visibleSessions(st), st.focusMainId || st.selectedId, st.layout);
    const at = order.indexOf(pane.sessionId);
    const to = at + step;
    if (at < 0 || to < 0 || to >= order.length) return false;
    // [58차] 앞 옮기기 응답 전의 키는 받지 않는다 — 옛 순서로 셈한 같은 대상이 다시 나가 Rust 가 방금 옮긴(바꾼) 자리를 되돌렸다
    //   (←← 를 빨리 누르면 제자리).
    if (this.keyReorderBusy) return false;
    this.keyReorderBusy = true;
    const moved = st.sessions.find((x) => x.id === pane.sessionId);
    let ok = false;
    try {
      this.render(await api.multiLiveReorder(pane.sessionId, order[to]));
      ok = true;
    } catch (err) {
      toast(friendlyError(err));
    } finally {
      this.keyReorderBusy = false;
    }
    // [66차] 옮긴 결과를 읽어 준다 — 예전엔 화살표를 눌러도 아무 말이 없어 몇 번째가 됐는지 알 수 없었다.
    if (ok) announcePolite(`${(moved && (moved.channelName || moved.channelId)) || '패인'} — ${to + 1}번째로 옮김`);
    return true;
  }

  async onClick(e) {
    const action = e.target.closest('[data-ml]');
    if (!action) return;
    // 패인을 끌어 놓은 직후의 click 은 선택이 아니다.
    if (action.dataset.ml === 'select' && this.suppressClickUntil && performance.now() < this.suppressClickUntil) return;
    // [54차 C] 이동 중인 고스트 판(.ml-ghost, data-slot)을 누르면 그 판의 패인을 고른다(ml-motion.js playGhostMove).
    const pane = action.closest('.ml-pane, .ml-ghost');
    const sessionId = pane && this.panes.get(Number(pane.dataset.slot))?.sessionId;
    switch (action.dataset.ml) {
      case 'add':
        // 가득 참(aria-disabled) — 열지 않고 안내만. 사이드바가 열려 있으면(× 모양) 닫기는 된다.
        if (action.getAttribute('aria-disabled') === 'true' && !this.addBar.isOpen) { toast(this.fullMessage(), 3000); break; }
        this.addBar.toggle();
        break;
      case 'stop-all': {
        // 열린 방송을 한꺼번에 닫는다 — 메뉴에서 잘못 눌러 구성을 잃지 않게 확인을 받는다(멀티채팅 '모두 닫기'와 같은 규칙)
        const n = (this.state?.sessions || []).length;
        if (n > 1) {
          confirmDialog({ title: `열린 채널 ${n}개를 모두 닫을까요?`, confirmLabel: '모두 닫기', facts: [['되돌리기', '닫은 뒤에는 \'지난 구성\'으로 다시 열 수 있습니다.']] })
            .then((ok) => { if (ok) { this.closeGen = (this.closeGen || 0) + 1; this.run(api.multiLiveStopAll()); } });
        } else { this.closeGen = (this.closeGen || 0) + 1; this.run(api.multiLiveStopAll()); }
        break;
      }
      case 'select': if (sessionId) this.selectPane(sessionId); break;
      case 'support': {
        if (!commerceEnabled()) break;
        // 이 패인 스트리머를 받는 사람으로 미리 골라 응원 센터를 연다 — 머리에서 다른 패인으로 바꿀 수 있다.
        const s = sessionId && (this.state.sessions || []).find((x) => x.id === sessionId);
        if (!s?.channelId) break;
        e.stopPropagation();
        const opener = action.closest('[role="menu"]') ? pane.querySelector('[data-mp="more"]') : action;
        openSupportHub({ ...supportTarget(s), tab: action.dataset.tab || 'cheese', opener, multi: true });
        break;
      }
      case 'move':
        // 숨은 그리드 순서를 보이지 않게 바꾸지 않는다(끌기 손잡이의 방향키와 같은 조건)
        if (sessionId && this.single == null && this.watchSlot == null && !document.fullscreenElement) this.movePane(this.panes.get(Number(pane.dataset.slot)), Number(action.dataset.step));
        break;
      case 'remove':
        if (sessionId) this.closeSession(sessionId);
        break;
      case 'watch-close':
        // 라이브 머리줄 채널 칩의 ×(아바타 위) — 칩 단추와 나란한 형제라 칩의 '바꿔 보기'로 번지지 않지만, 혹시 감싼 쪽에서
        // 받는 처리가 생겨도 고르기로 이어지지 않게 막는다. 닫는 길은 패인 닫기와 같다.
        e.preventDefault();
        e.stopPropagation();
        if (!action.dataset.sessionId) break;
        if (e.detail > 0 && action.closest('.studio-rail')) action.blur(); // 아래 'watch' 와 같은 까닭
        // 키보드로 닫았으면 다시 그린 뒤 옆 채널로 초점을 옮긴다 — 뒤 채널, 없으면 앞 채널. 마우스 클릭(detail ≥ 1)은 옮기지 않는다:
        // WebView2·Chromium 은 클릭한 × 에 초점을 주어, 옮기면 그 뒤 ←/→ 가 되감기 대신 칩 이동, Backspace 가 다른 채널 닫기가 됐다.
        if (document.activeElement === action && e.detail === 0 && action.closest('.ml-watch-tab')) {
          const tab = action.closest('.ml-watch-tab');
          const near = tab && (tab.nextElementSibling?.matches('.ml-watch-tab') ? tab.nextElementSibling : tab.previousElementSibling);
          this.chipFocusAfterClose = { closed: action.dataset.sessionId, next: near?.dataset.sessionId, until: performance.now() + 5000 };
        }
        this.closeSession(action.dataset.sessionId);
        break;
      case 'audio':
        if (!sessionId) break;
        if (this.state.multiAudio) {
          const ctrl = this.panes.get(Number(pane.dataset.slot))?.controls;
          const s = (this.state.sessions || []).find((x) => x.id === sessionId);
          // 여러 소리 모드에서는 패인 소리 단추가 Rust is_audible 도 실제로 켜고 끈다 — 배율만 0 으로 두면 창 가림/확대에서도 디코딩이 남았다.
          // 볼륨 0 이면 되돌리기만 — setGain 이 안 들리는 패인이면 makeAudible 로 켠다. 여기서 또 뒤집으면 켜자마자 꺼졌다.
          if (ctrl && ctrl.gain === 0) { ctrl.toggleMute(); break; }
          this.run(api.multiLiveAudio(sessionId, false)); // multiLiveAudio 는 켜고 끄기를 뒤집는다
          break;
        }
        // 소리 나는 패인은 끄기, 볼륨 0 인 패인은 되돌려 켜기(PaneControls). 그 밖엔 이 패인을 듣는다.
        if (this.panes.get(Number(pane.dataset.slot))?.controls?.toggleMute()) break;
        this.selectPane(sessionId, { sound: true });
        break;
      case 'single':
        if (!pane) break;
        if (this.watchSlot != null) this.toggleWatchWide();
        else this.toggleSingle(Number(pane.dataset.slot));
        break;
      case 'watch': {
        // 패인의 '라이브로 크게 보기' 또는 라이브 머리줄의 채널 고르기(data-session-id).
        const id = action.dataset.sessionId || sessionId;
        // 마우스로 누른 칩은 초점을 내려놓는다(WebView2·Chromium 이 준 초점) — 남으면 Space 가 재생 대신 칩을 누른다.
        if (e.detail > 0 && (action.classList.contains('ml-watch-chip') || action.closest('.studio-rail')) && document.activeElement === action) action.blur();
        if (id && !(this.watchSlot != null && id === this.state.watchId)) window.dispatchEvent(new CustomEvent('cview:ml-watch', { detail: { sessionId: id } }));
        break;
      }
      case 'vf': this.setQuiet(!this.quiet); announcePolite(this.quiet ? '영상 중심 켬' : '영상 중심 끔'); break;
      case 'vf-share': this.toggleShare(); break;
      case 'presets': this.showPresets(); break;
      case 'pick': this.showViewPicker(); break;
      case 'restore': this.restoreSessions(this.savedSessionIds()); break;
      case 'retry': this.retrySession(sessionId, action.dataset.mode); break;
      case 'alert-pos': this.alerts.preview(); break;
      case 'retry-all': toast('모든 패인을 다시 연결합니다', 1500); this.noteRetry(null); this.run(api.multiLiveRetry(null)); break;
      case 'live-all': this.goLiveAll(); break;
      case 'close-ended': this.closeEndedSessions(); break;
      case 'last-vod': if (sessionId) this.openLastVod(sessionId, action); break;
      case 'info': {
        const s = (this.state.sessions || []).find((x) => x.id === sessionId);
        if (s) window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: s.channelId } }));
        break;
      }
      default: break;
    }
  }

  /**
   * [54차 C] 패인 고르기(클릭·숫자 키·←/→·크게 보기·소리) 한 길. 성공하면 true.
   * - 응답 전에 또 고르면 그려진 선택이 아니라 막 요청한 대상과 비교한다 — A 메인에서 2→1 을 빨리 누르면 두 번째(A)가 '이미 선택'으로
   *   버려져 B 가 남았다(안내는 A 를 읽었다).
   * - 보내기 전에 화질 명령 모으기(heldCmds)를 연다 — Rust 는 select 안에서 화질 명령을 먼저 보내고 상태는 뒤에 돌려줘, 모션을 거는
   *   render 보다 먼저 온 명령이 이동과 같은 때 돌았다. 모션이 걸리지 않았으면(바뀐 배치 없음·실패) 응답 뒤 바로 푼다.
   * - 포커스에서는 이미 고른 패인이라도 메인이 아니면 보낸다 — 고정을 풀거나 믹서로 소리만 옮긴 뒤엔 고른 패인과 메인이 달라,
   *   그 패인을 눌러도 메인이 되지 않았다. sound — 소리를 켜려고 고르는 것(이미 고른 패인이면 할 일이 없다).
   */
  async selectPane(id, { sound = false } = {}) {
    const cur = this.selectWant !== undefined ? this.selectWant : this.state.selectedId;
    const keepMain = this.keepsMain();
    const promote = !sound && !keepMain && this.selectWant === undefined && this.watchSlot == null && this.state.layout === 'focus'
      && this.state.focusMainId && id !== this.state.focusMainId;
    if (!id || (id === cur && !promote)) return true;
    // 단일 소리 모드에서 잠시 음소거해 둔 패인을 다른 패인에서 다시 직접 고르면 소리를 되살린다.
    if (!this.state.multiAudio) {
      const s = (this.state.sessions || []).find((x) => x.id === id);
      const p = s && s.slot != null ? this.panes.get(s.slot) : null;
      p?.controls?.unmuteIfTemp?.();
    }
    this.selectWant = id;
    const hold = !this.heldCmds && !this.root.hidden && !document.hidden && motionEnabled();
    if (hold) this.heldCmds = new Map();
    const tok = this.movingTok;
    let ok = true;
    try {
      this.render(await api.multiLiveSelect(id, keepMain));
    } catch (e) {
      ok = false;
      toast(friendlyError(e));
    }
    if (this.selectWant === id) this.selectWant = undefined;
    if (hold && this.movingTok === tok && this.heldCmds) { this.releaseHeld(); this.heldCmds = null; }
    return ok;
  }

  /** 다른 패인을 골라도 포커스 메인을 그대로 두는가 — 메인을 고정했거나 믹서로 소리만 만지는 중. */
  keepsMain() {
    return Boolean(this.studio?.pinned || this.studio?.mixing) && this.watchSlot == null && this.state?.layout === 'focus';
  }

  async run(promise) {
    await this.tryRender(promise);
  }

  /** run 과 같되 성공했는지 돌려준다 — 앞 단계가 실패하면 멈춰야 하는 묶음 동작(끝난 방송·다른 채널 모두 닫기)용. */
  async tryRender(promise) {
    try {
      this.render(await promise);
      return true;
    } catch (e) {
      toast(friendlyError(e));
      return false;
    }
  }
}

// 영역별로 나눈 메서드를 클래스에 붙인다 — 머리줄 채널 칩 바(ml-watch-picker.js), 배치·분할선·크게 보기(ml-layout.js),
//   패인 명령·주기 감시·단축키(ml-pane-runtime.js), 지난 구성·프리셋·채널 추가/닫기(ml-sessions.js).
mixMethods(MultiLivePage, watchPickerMethods);
mixMethods(MultiLivePage, layoutMethods);
mixMethods(MultiLivePage, quietMethods);
mixMethods(MultiLivePage, paneRuntimeMethods);
mixMethods(MultiLivePage, sessionMethods);

/**
 * 카드의 "멀티라이브에 추가"(+) 버튼 — 카드 열기보다 먼저(캡처 단계에서) 가로챈다.
 * @param {(channelId: string) => void} onAdd
 */
export function bindMultiLiveAddButtons(onAdd) {
  document.addEventListener('click', (e) => {
    const button = e.target.closest('[data-ml-add]');
    if (!button) return;
    e.preventDefault();
    e.stopPropagation();
    const card = button.closest('[data-channel-id]');
    if (card) onAdd(card.dataset.channelId);
  }, true);
}

