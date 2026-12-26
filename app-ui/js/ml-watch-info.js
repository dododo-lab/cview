// 라이브 메뉴 단독 보기 — 영상 아래 채널 정보 · 다시보기 · 클립 · 커뮤니티.
// 치지직 웹의 방송 화면처럼 영상 바로 밑에 채널 카드가 보이고, 아래로 넘기면 탭이 이어진다.
// 무대 패인(iframe)은 옮기지 않는다 — 이 패널은 무대 옆(.ml-main 안 아래쪽)에 처음부터 있는 칸을 채운다.
//
// - 탭 막대는 무대 칸 위에 붙어 다니고, 채널 카드가 지나가면 작은 아바타·이름을 띄운다.
// - 목록은 끝에 다가가면 다음 쪽을 저절로 받는다(실패하면 "다시 시도" 단추).
// - 커뮤니티 사진은 앱 안 보기(라이트박스)로 크게 본다.
// - 멀티라이브 포커스 메인 아래 칸만(focusContent) 카드를 낮추고 '지금 함께 볼 방송'을 두며, 다시보기·클립을 8개씩 쪽으로 넘긴다
//   (상태 셈은 ml-info-pages.js). 단독 보기와 기본 생성은 예전 그대로다.
import { api } from './api.js';
import { esc, safeUrl, imageSrc, toast, channelTone } from './dom.js';
import { compactCount, viewerCountLabel, friendlyError } from './cards.js';
import { vodCard, clipCard, relativeDate } from './channel.js';
import { verifiedBadge } from './verified-badge.js';
import { trapFocus, afterLayout } from './a11y.js';
import { motionReduced, remeasureSegment } from './motion.js';
import { layoutSettled } from './ml-motion.js';
import { bindLiveMotion, countUpIn, rollTo, tabSwap, watchPulse, unwatchPulse } from './live-motion.js';
import { SUPPORT_ICON, commerceEnabled, giftEnabled } from './support.js';
import { CHANNEL_ICON, openOnChzzk } from './channel-actions.js';
import { setAttr, setHidden, setProp } from './ml-shared.js';
import { PAGE_SIZE, BATCH_SIZE, createPageState, loadPage, pageWindow, pagerModel, badgeTotal, focusColumns, fitTags } from './ml-info-pages.js';

const TABS = [['info', '정보'], ['vod', '다시보기'], ['clip', '클립'], ['community', '커뮤니티']];
const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON = {
  ext: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>'),
  home: svg('<path d="M4 11 12 4l8 7v9h-5v-6H9v6H4z"/>'),
  like: svg('<path d="M7 11v9H4v-9h3Zm0 0 4-7a2 2 0 0 1 3 2l-1 4h6a2 2 0 0 1 2 2.3l-1.2 6A2 2 0 0 1 17.8 20H7"/>'),
  comment: svg('<path d="M4 5h16v11H9l-5 4z"/>'),
  users: svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6"/>'),
  eye: svg('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>'),
  chart: svg('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  film: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5v5l4-2.5z"/>'),
  clip: svg('<path d="M8 3h8l-1 6h4L9 21l2-8H6z"/>'),
  post: svg('<path d="M5 4h14v16H5z"/><path d="M8 9h8M8 13h8M8 17h5"/>'),
  close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  prev: svg('<path d="M15 5l-7 7 7 7"/>'),
  next: svg('<path d="M9 5l7 7-7 7"/>'),
};
const EMPTY = {
  vod: [ICON.film, '아직 다시보기가 없어요', '방송이 끝나면 여기에 다시보기가 올라옵니다'],
  clip: [ICON.clip, '아직 클립이 없어요', '시청자가 만든 클립이 여기에 모입니다'],
  community: [ICON.post, '커뮤니티 글이 없어요', '스트리머가 글을 올리면 여기에 보입니다'],
};

const PAGE_NAMES = { vod: '다시보기', clip: '클립' };
const PLAY_GLYPH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M7 4.5v15l12-7.5z"/></svg>';

/** 접힌 소개 — 줄바꿈을 가운뎃점으로 이어 한 문단으로. */
const flatText = (text) => String(text ?? '').trim().replace(/\s*\n\s*/g, ' · ');

const chzzkUrl = (channelId, rest = '') => `https://chzzk.naver.com/${encodeURIComponent(channelId)}${rest}`;

/** `2026-10-26 07:12:33`(한국 시간) 또는 ISO → 밀리초. 못 읽으면 NaN. */
function parseKst(value) {
  if (!value) return NaN;
  const s = String(value);
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}+09:00`);
}

/** 방송 경과 — `4시간 18분`. 못 읽으면 빈 글. */
export function liveDuration(openDate, now = Date.now()) {
  const t = parseKst(openDate);
  if (!Number.isFinite(t)) return '';
  const min = Math.max(0, Math.floor((now - t) / 60000));
  if (min < 60) return `${Math.max(1, min)}분`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h}시간 ${min % 60}분` : `${Math.floor(h / 24)}일`;
}

/** 채널 정보에 보일 방송 시간 — 끝난 방송이면 끝난 때(endedAt, syncDuration 이 적는다)까지. */
function shownDuration(live) {
  return liveDuration(live.openDate, live.endedAt || Date.now());
}

/** 절대 시각(밀리초) — 상대 시간에 마우스를 올리면 보이는 글. */
function absoluteTime(ms) {
  return Number.isFinite(ms)
    ? new Date(ms).toLocaleString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })
    : '';
}

/** 방송 시간 알약에 마우스를 올리면 보이는 시작 시각. */
function startedText(openDate) {
  return `방송 시작 ${absoluteTime(parseKst(openDate))}`;
}

/**
 * 글 본문 — http(s) 주소만 바깥 브라우저로 여는 링크로. 원문에서 주소를 찾고 조각마다 이스케이프한다 — 예전엔 이스케이프한 글에서
 * 찾아, 따옴표·꺾쇠로 감싼 주소 뒤의 `&quot;`·`&gt;` 까지 주소로 열렸다(channel-info.js linkify 와 같은 방식).
 */
export function linkifyPost(text) {
  const s = String(text ?? '');
  let out = '';
  let at = 0;
  for (const m of s.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    const clean = m[0].replace(/[).,!?]+$/, '');
    out += `${esc(s.slice(at, m.index))}<a class="mwi-link" href="#" data-mwi-url="${esc(clean)}">${esc(clean)}</a>`;
    at = m.index + clean.length;
  }
  return out + esc(s.slice(at));
}

/** 접힌 글을 잰다 — [글, 넘침] 목록. all 이면 이미 잰 글도(폭이 바뀜). 높이 0(숨음)인 글은 건너뛴다. 쓰지 않는다. */
function measureOverflow(box, all) {
  const out = [];
  for (const t of box.querySelectorAll(all ? '.mwi-post-text.clamped' : '.mwi-post-text.clamped:not([data-measured])')) {
    const h = t.clientHeight;
    if (h) out.push([t, t.scrollHeight > h + 2]);
  }
  return out;
}
/** 잰 대로 '더 보기'를 보이거나 숨긴다 — 바뀔 때만 쓰고, 그사이 펼친 글(clamped 빠짐)은 그대로 둔다. */
function applyOverflow(fits) {
  for (const [t, long] of fits) {
    t.dataset.measured = '1';
    const more = t.nextElementSibling;
    if (more?.dataset.mwi === 'expand' && t.classList.contains('clamped') && more.hidden === long) more.hidden = !long;
  }
}

/** (감사 0920-P03) 시청자 수 표기 하나 — 서버 문구(Rust format_viewer_count)를 먼저, 없으면 같은 규칙의 viewerCountLabel([63차] 정확한 숫자). */
function viewersText(live) {
  return live.viewerCountText || viewerCountLabel(live.viewerCount || 0);
}

/** 꺼진 채 연 칸의 상세 다시 받기 — 여전히 꺼짐으로 오거나 실패하면 이 간격을 두고, 켜질 때마다 이 횟수까지. */
const LIVE_RETRY_MS = 60000;
const LIVE_TRIES = 3;

export class WatchInfoPanel {
  /**
   * @param {HTMLElement} el 무대 아래 칸(.ml-watch-info) 또는 포커스 메인 아래 칸(.ml-focus-info, 스스로 스크롤)
   * @param {{ social?: { onHero: () => void } }} [o] social — 라이브 단독 보기: 채널 카드에 구독·팔로우 단추를 둔다. 누름은
   *   data-mw 로 단독 보기(ml-watch.js → WatchChannelActions)가 받고, 팔로우 상태는 카드를 그릴 때마다 onHero 가 다시 칠한다.
   *   focusContent — 멀티라이브 포커스 메인 아래 칸: 낮춘 카드·추천(recommendations)·8개씩 쪽 넘기기. 꺼 두면 예전 그대로다.
   */
  constructor(el, { social = null, focusContent = false, recommendations = null } = {}) {
    this.el = el;
    this.social = social;
    this.focusContent = focusContent;
    this.recs = focusContent ? recommendations : null;
    this.recState = null; // 배치가 마지막으로 알린 추천 상태(syncRecommendations)
    this.paged = {}; // 탭 → 쪽 상태(ml-info-pages.js) — 채널이 같은 동안만
    this.channelId = null;
    this.detail = null;
    this.tab = 'info';
    this.seq = 0;
    this.ended = false; // 세션이 '방송 종료'인가 — syncLive 가 적고, 카드를 다시 그려도 입힌다
    this.relive = { busy: false, n: 0, at: 0 }; // 꺼진 채 연 칸의 상세 다시 받기(syncLive)
    this.pages = { vod: 0, clip: 0, community: 0 };
    this.clipCursor = null; // 클립 다음 쪽 커서(앞 응답의 nextCursor)
    this.clipSeen = new Set(); // 받은 clipUID — 쪽이 겹쳐도 같은 카드를 두 번 붙이지 않게
    this.loading = false;
    this.postImages = new Map();
    this.observers = [];
    el.addEventListener('click', (e) => this.onClick(e));
    el.addEventListener('keydown', (e) => this.onTabKey(e));
    bindLiveMotion(el); // 다시보기·클립 카드 기울기·빛 번짐(live-motion.js)
    if (focusContent) {
      el.dataset.focusContent = 'true';
      this.width = 0;
      this.narrow = false; // 460px 미만 — 쪽 번호를 세 개까지
      // 재기는 이 알림(레이아웃 뒤) 안에서, 쓰기는 다음 프레임에 한 번(watchPostWidth 와 같은 까닭).
      new ResizeObserver(([e]) => {
        if (!e.contentRect.width) return; // 숨음
        this.width = e.contentRect.width;
        if (!this.fitRaf) this.fitRaf = requestAnimationFrame(() => { this.fitRaf = 0; this.fitFocus(); });
      }).observe(el);
    }
    // [43차] 스크롤 칸이 맨 위에서 벗어났는가 — show() 가 채널을 바꿀 때 맨 위로 되돌릴지(재기 없이) 정한다. scroll 이벤트 안의
    //   scrollTop 은 이미 맞춰진 배치를 읽는다.
    this.scrolledAway = false;
    const sc = this.scroller;
    sc?.addEventListener('scroll', () => { this.scrolledAway = sc.scrollTop > 0; }, { passive: true });
    // [56차 C] 영상+채팅 전체 화면(.ml-body:fullscreen)은 이 칸을 숨긴다 — 그동안 온 상세·탭 내용은 적어 두고, 전체 화면을 끝낼 때
    //   최신 것만 한 번 그린다(감사 0949-P02). fsPending: 'render'(머리말부터) · 'tab'(탭 내용만), fsSeq 는 그때의 seq.
    this.fsPending = null;
    this.fsSeq = 0;
    document.addEventListener('fullscreenchange', () => {
      if (!this.fsPending || this.fsHidden()) return;
      const what = this.fsPending;
      this.fsPending = null;
      if (this.fsSeq !== this.seq || !this.detail) return;
      if (what === 'render') this.render(); else this.renderTab();
    });
  }

  /** [56차 C] 영상+채팅 전체 화면이 이 칸(단독 보기 무대 아래)을 숨기고 있는가. */
  fsHidden() {
    const fs = document.fullscreenElement;
    return Boolean(fs && fs.classList.contains('ml-body') && this.el.classList.contains('ml-watch-info') && fs.contains(this.el));
  }

  get scroller() {
    return this.el.classList.contains('ml-focus-info') ? this.el : this.el.closest('.ml-main');
  }

  /** 단독 보기 채널이 바뀔 때(없으면 null) — 같은 채널이면 그대로 둔다. */
  show(channelId, { visible = Boolean(channelId) } = {}) {
    // (감사 0139-P01) 포커스 정보 칸 높이가 잠깐 모자라 숨길 때 같은 채널이면 표시만 끈다 — 예전엔 show(null) 로 내용을
    //   비우고 다시 넉넉해지면 상세를 처음부터 다시 불러 스켈레톤이 깜박였다. 숨긴 채 다른 채널이면 비워 두고 보일 때 부른다.
    if (!visible && channelId && channelId !== this.channelId) channelId = null;
    // [36차] 멀티라이브 상태마다 불린다 — 같은 값이면 쓰지 않는다(숨은 칸에 hidden 을 다시 써 속성 변경이 났다).
    const hide = !visible || !channelId;
    if (this.el.hidden !== hide) this.el.hidden = hide;
    // [54차 D] 칸을 숨기거나 채널을 바꾸면 이 칸에서 연 사진 덮개도 걷는다(덮개는 body 에 떠 있다).
    if ((hide || channelId !== this.channelId) && this.lightbox) { this.lightbox.dismiss(); this.lightbox = null; }
    if (channelId === this.channelId) {
      if (!hide && this.pagedSoon) this.paintPaged(this.pagedSoon); // 숨은 동안 받은 쪽
      return;
    }
    this.channelId = channelId;
    this.paged = {};
    this.pagedSoon = null;
    // [54차 C] 앞 채널 내용은 두 프레임 뒤에 걷는다(load) — 그동안 남은 단추를 누르면 새 채널 ID 로 앞 채널 글이 열렸다. 그 사이 누름은 버린다.
    this.staleDom = this.el.childElementCount > 0;
    this.detail = null;
    this.ended = false;
    this.relive = { busy: false, n: 0, at: 0 };
    this.tab = 'info';
    this.disconnect();
    // 앞 채널의 늦은 응답(상세·탭 목록)은 버린다 — 닫은(채널 없음) 칸을 늦은 응답이 다시 그리고 관찰을 달았다(40차 T-X38).
    this.seq += 1;
    // [43차] 내려 읽은 적이 있을 때만 맨 위로 — scrollTo 는 이미 맨 위여도 문서 배치를 먼저 강제한다. 채널 전환 render 안(패인
    //   표시·포커스 칸을 막 바꾼 뒤)에서 불려 그 프레임에 배치를 한 번 더 만들었다. 스크롤 위치는 scroll 이벤트에서 적어 둔다.
    if (this.scrolledAway) { this.scrolledAway = false; this.scroller?.scrollTo({ top: 0 }); }
    // [55차 C] 비우기(다시보기 카드 여러 쪽 해체)는 패인 전환이 끝난 뒤에 — 포커스 → 단독 보기 render 안에서 FLIP 첫 프레임에 겹쳤다
    //   (감사 1329-P02). 칸은 위에서 이미 숨겼고, 그사이 다른 채널을 열면(seq) 지우지 않는다.
    if (!channelId) {
      const seq = this.seq;
      layoutSettled().then(() => { if (seq === this.seq && !this.channelId) { this.el.innerHTML = ''; this.staleDom = false; this.setReady(false); } });
      return;
    }
    this.load();
  }

  /** 멀티라이브 상태의 시청자 수 — 카드는 처음 불러온 값이라 포커스 정보 칸에서는 상태가 올 때마다 맞춘다. */
  syncViewers(text) {
    if (!this.detail?.live || !text) return;
    // 바뀐 숫자만 굴러 바뀐다(커지면 아래에서, 줄면 위에서) — 같은 값이면 DOM 을 건드리지 않는다
    const num = this.el.querySelector('.mwi-pill-live .mo-num');
    if (num) rollTo(num, String(text));
  }

  /**
   * 방송 시간 — 채널 카드의 시간을 지금 시각으로 맞춘다(패인 윗줄과 같은 30초 박자, 화면에 돌아올 때). 예전엔 처음 그린
   * 값에 멈춰 1시간 52분째 방송이 '31분'으로 남았다. 시작 시각은 세션 것을 따른다(방송을 다시 켜면 바뀐다).
   * 끝난 방송(offline)은 끝난 때의 값에 멈춘다 — 다시 연결하느라 잠깐 거치는 상태(idle·loading·error)에서도, 정보 탭을 다시
   * 그려도 그대로 두고, 다시 재생되거나 새 방송(시작 시각이 바뀜)이면 다시 흐른다.
   */
  syncDuration({ openDate, state }) {
    const live = this.detail?.live;
    if (!live) return;
    const moved = Boolean(openDate) && openDate !== live.openDate && Number.isFinite(parseKst(openDate));
    if (moved) live.openDate = openDate;
    if (state?.kind === 'offline') live.endedAt ||= Date.now();
    else if (moved || state?.kind === 'playing') live.endedAt = 0;
    const text = shownDuration(live);
    if (!text) return;
    for (const n of this.el.querySelectorAll('[data-mwi-uptime]')) if (n.textContent !== text) n.textContent = text;
    if (moved) this.el.querySelector('.mwi-pill-time')?.setAttribute('title', startedText(live.openDate));
  }

  /**
   * 켜짐·꺼짐과 제목 — 카드는 상세를 한 번만 받아 그려, 끝난 방송에 LIVE 가 남고 꺼진 채 연 칸은 방송이 켜져도 '오프라인'이었다.
   * 다시 연결하느라 거치는 상태(idle·loading·error)에서는 바꾸지 않는다(syncDuration 과 같다). 같은 값이면 DOM 을 건드리지 않는다.
   */
  syncLive({ state, liveTitle, resumeHeld }) {
    const kind = state?.kind;
    // held — 다시 켜졌지만 '이어 보기'를 기다린다. 시청자 수는 앞 방송 것이라 계속 감춘다. 이어 보려고 붙는 동안(loading)에도 유지한다.
    if (kind === 'offline') { this.ended = true; this.held = Boolean(resumeHeld); } else if (kind === 'playing') this.ended = this.held = false;
    if (!this.detail) return;
    const live = this.detail.live;
    if (!live) {
      if (kind === 'offline') { this.relive.n = 0; this.relive.at = 0; } // 다음에 켜지면 새로 센다
      else if (kind === 'playing') this.refreshLive();
      return;
    }
    if (liveTitle && liveTitle !== live.liveTitle) {
      live.liveTitle = liveTitle;
      const t = this.el.querySelector('.mwi-title');
      if (t) { t.textContent = liveTitle; t.title = liveTitle; }
    }
    this.paintEnded();
  }

  /** 끝난 방송이면 LIVE 표시·시청자 알약을 감추고 '방송 종료' 알약을 둔다(다시 켜지면 되돌린다). 방송 시간은 끝난 때 값으로 남는다. */
  paintEnded() {
    const tag = this.el.querySelector('.mwi-live-tag');
    const pill = this.el.querySelector('.mwi-pill-live');
    if (!tag || !pill) return;
    const endedText = this.held ? '이어 보기 대기' : '방송 종료';
    if (tag.hidden === this.ended) {
      const el = this.ended && this.el.querySelector('.mwi-pill-ended');
      if (el && el.textContent !== endedText) el.textContent = endedText;
      return;
    }
    tag.hidden = this.ended;
    tag.closest('.mwi-avatar').classList.toggle('live', !this.ended);
    const chip = this.el.querySelector('.mwi-live-chip'); // 포커스 카드의 이름 옆 표시
    if (chip) chip.hidden = this.ended;
    pill.hidden = this.ended; // 지우지 않는다 — 안의 숫자를 syncViewers 가 맞춘다
    // 시청자 알약 앞에 끼운다 — 뒤에 두면 숨은 알약과의 사이 점(CSS 의 앞 알약 규칙)이 앞에 남는다
    if (this.ended) pill.insertAdjacentHTML('beforebegin', `<span class="mwi-pill mwi-pill-ended">${endedText}</span>`);
    else this.el.querySelector('.mwi-pill-ended')?.remove();
  }

  /**
   * 꺼진 채 연 칸(live 없음)인데 세션이 재생 중이다 — 상세를 다시 받는다. 상세는 60초 캐시라 refresh 로 묻고(옛 '꺼짐'이 돌아온다),
   * load() 처럼 스켈레톤을 띄우지 않는다.
   */
  async refreshLive() {
    const r = this.relive;
    if (r.busy || r.n >= LIVE_TRIES || Date.now() < r.at) return;
    const seq = this.seq;
    const id = this.channelId;
    r.busy = true;
    r.n += 1;
    let detail = null;
    try { detail = await api.channelDetail(id, true); } catch { /* 간격을 두고 다시 */ }
    r.busy = false;
    r.at = Date.now() + LIVE_RETRY_MS;
    if (!detail?.live || seq !== this.seq || id !== this.channelId) return;
    await layoutSettled(); // 패인이 움직이는 중이면 끝난 뒤에(load 와 같은 규칙)
    if (seq !== this.seq || id !== this.channelId) return;
    this.detail = detail;
    const hidden = this.fsHidden();
    const hero = this.el.querySelector('.mwi-hero:not(.is-skeleton)');
    const avatar = hero?.querySelector('.mwi-avatar');
    const info = hero?.querySelector('.mwi-id');
    if (this.fsPending === 'render' || !avatar || !info) { // 첫 카드를 그리기 전 — 통째로 그린다
      if (hidden) { this.fsPending = 'render'; this.fsSeq = seq; } else this.render();
      return;
    }
    // 카드의 아바타·이름 칸 내용만 바꾼다 — 단추의 초점, 열어 둔 목록·스크롤과 .mwi-hero 에 걸린 관찰·맥동을 지킨다.
    avatar.classList.add('live');
    avatar.innerHTML = this.avatarHtml();
    info.innerHTML = this.idHtml();
    this.paintEnded();
    if (this.tab !== 'info') return;
    if (hidden) { this.fsPending = 'tab'; this.fsSeq = seq; } else this.renderTab();
  }

  disconnect() {
    for (const o of this.observers) o.disconnect();
    this.observers = [];
    this.watchPostWidth(null); // 채널을 바꾸거나 칸을 비울 때 — 숨은(크기 0) 글 목록은 빠져도 알림이 오지 않아 옛 DOM 을 쥐었다(37차 리뷰)
    unwatchPulse(this.el.querySelector('.mwi-hero'));
  }

  async load() {
    const seq = ++this.seq;
    const id = this.channelId;
    let settled = false; // 이 차례의 내용(정보·실패)이 이미 그려졌다 — 늦게 도는 스켈레톤이 덮지 않게
    const skeleton = () => {
      if (settled || seq !== this.seq) return;
      this.staleDom = false;
      this.setReady(false);
      this.el.innerHTML = `
      <div class="mwi-hero is-skeleton" aria-busy="true">
        <div class="mwi-avatar sk"></div>
        <div class="mwi-id"><span class="sk mwi-sk-line w40"></span><span class="sk mwi-sk-line w70"></span><span class="sk mwi-sk-line w30"></span></div>
      </div>`;
    };
    // [43차] 앞 채널 내용(영웅 카드·탭 목록 — 다시보기·클립 카드 수십 장)을 걷어 내는 스켈레톤 쓰기는 두 프레임 뒤에 — 채널 전환
    //   render 가 패인 표시를 바꾸는 같은 작업에서 큰 목록을 해체해 그 프레임의 스타일·배치에 더했다. 상세 요청은 지금 보낸다.
    //   빈 칸(처음 보임)·숨은 화면이면 바로 쓴다.
    // [55차 C] 첫 콜백에서 이미 다른 채널로 넘어갔으면 다음 프레임을 더 걸지 않는다(감사 1755-JS02).
    if (this.el.childElementCount && !this.el.hidden && !document.hidden) requestAnimationFrame(() => { if (!settled && seq === this.seq) requestAnimationFrame(skeleton); });
    else skeleton();
    try {
      const detail = await api.channelDetail(id);
      if (seq !== this.seq) return;
      // [42차] 채널 전환의 패인 모션(나타나기 최대 390ms)이 끝난 뒤에 그린다 — 응답(100~300ms)이 모션·새 플레이어 시작과 같은
      //   프레임에 영웅 카드·탭 막대·탭 내용을 한 번에 써 단독 보기 전환 긴 프레임 묶음에 더해졌다. 그동안은 스켈레톤이 보인다.
      await layoutSettled();
      if (seq !== this.seq) return;
      settled = true;
      this.detail = detail;
      if (this.fsHidden()) { this.fsPending = 'render'; this.fsSeq = seq; return; }
      this.render();
    } catch (e) {
      if (seq !== this.seq) return;
      // (감사 0332-P02) 실패 화면도 성공 경로처럼 패인 모션이 끝난 뒤에 쓴다 — 빠른 실패가 전환 프레임에 끼었다.
      await layoutSettled();
      if (seq !== this.seq) return;
      settled = true;
      this.staleDom = false;
      this.setReady(false);
      this.el.innerHTML = this.failHtml('채널 정보를 불러오지 못했습니다', e, 'reload');
    }
  }

  /** 채널 아바타 그림 — 없으면 이름 첫 글자. */
  avatarImg(kind) {
    const { channel: c } = this.detail;
    const avatar = safeUrl(c.channelImageUrl);
    return avatar
      ? `<img src="${esc(imageSrc(avatar, kind))}" alt="" referrerpolicy="no-referrer">`
      : `<span>${esc(Array.from(String(c.channelName || '').trim())[0] || '?')}</span>`;
  }

  /** 카드 아바타 칸(.mwi-avatar) 안. */
  avatarHtml() {
    return `${this.avatarImg('avatar-lg')}${this.detail.live ? '<b class="mwi-live-tag">LIVE</b>' : ''}`;
  }

  /** 카드 이름·제목·알약 칸(.mwi-id) 안. */
  idHtml() {
    const { channel: c, live } = this.detail;
    const duration = live ? shownDuration(live) : '';
    const meta = live ? [
      live.categoryName ? `<span class="mwi-pill mwi-pill-cat">${esc(live.categoryName)}</span>` : '',
      `<span class="mwi-pill mwi-pill-live" title="지금 시청자"><i aria-hidden="true"></i><span><span class="mo-num" data-mo-count>${esc(viewersText(live))}</span>명</span></span>`,
      live.accumulateCount > 0 ? `<span class="mwi-pill">누적 ${esc(compactCount(live.accumulateCount))}명</span>` : '',
      duration ? `<span class="mwi-pill mwi-pill-time" title="${esc(startedText(live.openDate))}">${ICON.clock}<span data-mwi-uptime>${esc(duration)}</span></span>` : '',
    ].join('') : '<span class="mwi-pill">오프라인</span>';
    return `
          <div class="mwi-name">
            <h2 class="ellipsis" title="${esc(c.channelName)}">${esc(c.channelName)}</h2>
            ${verifiedBadge(c, 'mwi-vb')}
            ${this.focusContent && live ? '<b class="mwi-live-chip">LIVE</b>' : ''}<span class="mwi-followers">팔로워 <b data-mo-count>${esc(compactCount(c.followerCount || 0))}</b></span>
          </div>
          ${live ? `<p class="mwi-title" title="${esc(live.liveTitle || '')}">${esc(live.liveTitle || '')}</p>` : ''}
          <div class="mwi-meta">${meta}</div>`;
  }

  /** 채널 카드(스켈레톤·실패 화면 아님)가 떠 있는가 — 포커스 메인의 막대가 같은 제목·지표를 감춘다(live-studio.css). */
  setReady(on) { this.el.classList.toggle('hero-ready', on); }

  render() {
    this.staleDom = false;
    this.setReady(true);
    const { channel: c, live } = this.detail;
    this.disconnect();
    this.el.innerHTML = `
      <header class="mwi-hero mo-enter" style="--tone: ${channelTone(this.channelId)}">
        <div class="mwi-avatar${live ? ' live' : ''}">${this.avatarHtml()}</div>
        <div class="mwi-id">${this.idHtml()}
        </div>
        <div class="mwi-actions">
          <button class="mwi-btn" data-mwi="channel" title="CView 채널 화면으로">${ICON.home}<span>채널 홈</span></button>
          ${this.social ? `${commerceEnabled() ? `<button class="mwi-btn mwi-sub" data-mw="subscribe" title="구독" aria-label="구독">${SUPPORT_ICON.subscribe}<span>구독</span></button>` : ''}
          ${giftEnabled() ? `<button class="mwi-btn mwi-gift" data-mw="gift" title="구독 선물" aria-label="구독 선물" aria-haspopup="dialog">${SUPPORT_ICON.gift}<span>구독 선물</span></button>` : ''}
          <button class="mwi-btn mwi-follow" data-mw="follow" hidden><i class="ml-wt-ico" aria-hidden="true">${CHANNEL_ICON.follow}</i><span class="ml-wt-label">팔로우</span></button>` : ''}
          <button class="mwi-btn icon" data-mwi="external" title="치지직에서 열기" aria-label="치지직에서 열기">${ICON.ext}</button>
        </div>
      </header>
      <nav class="mwi-tabbar">
        <div class="mwi-mini" aria-hidden="true">${this.avatarImg('avatar')}<strong class="ellipsis">${esc(c.channelName)}</strong></div>
        <div class="segmented mwi-tabs" role="tablist" aria-label="채널 정보">
          ${TABS.map(([id, label]) => `<button class="seg${this.tab === id ? ' active' : ''}" data-mwi-tab="${id}" role="tab" aria-selected="${this.tab === id}" aria-controls="mwi-panel" tabindex="${this.tab === id ? 0 : -1}">${label}<span class="mwi-count" data-count="${id}"></span></button>`).join('')}
        </div>
      </nav>
      <div class="mwi-body" id="mwi-panel" role="tabpanel"></div>`;
    this.paintEnded(); // 끝난 방송이면 다시 그린 카드에도
    this.social?.onHero(); // 팔로우 단추를 지금 상태로(모르거나 로그아웃이면 숨긴 채)
    this.watchStuck();
    const hero = this.el.querySelector('.mwi-hero');
    watchPulse(hero); // LIVE 점 맥동 — 화면 밖이면 멈춘다
    countUpIn(hero);
    // [42차] 탭 내용(정보 표·목록)은 다음 프레임에 — 영웅 카드·탭 막대와 한 프레임에 몰리지 않게 나눈다. 그 사이 탭을 누르면
    //   selectTab 이 바로 그리므로 이 예약은 버린다(renderTab 이 표식을 지운다). 숨은 창에서는 rAF 가 돌지 않아 바로 그린다.
    const token = this.tabSoon = {};
    const seq = this.seq;
    const run = () => {
      if (this.tabSoon !== token || seq !== this.seq) return;
      if (this.fsHidden()) { this.fsPending = 'tab'; this.fsSeq = seq; return; } // [56차 C] 숨은 동안 들어간 전체 화면
      this.renderTab();
    };
    if (document.hidden) run(); else requestAnimationFrame(run);
  }

  /** 채널 카드가 위로 지나가면 탭 막대에 작은 아바타·이름을 띄운다. */
  watchStuck() {
    const hero = this.el.querySelector('.mwi-hero');
    const bar = this.el.querySelector('.mwi-tabbar');
    if (!hero || !bar || !this.scroller) return;
    const io = new IntersectionObserver(([e]) => {
      bar.classList.toggle('stuck', !e.isIntersecting && e.boundingClientRect.top < (e.rootBounds?.top ?? 0));
    }, { root: this.scroller, threshold: 0 });
    io.observe(hero);
    this.observers.push(io);
  }

  // ── 탭 ────────────────────────────────────

  selectTab(id, focus = false) {
    if (!TABS.some(([t]) => t === id)) return;
    // [55차 C] 이미 고른 탭이면 네 탭의 상태를 다시 쓰지 않는다 — 초점만(Home·End 로 같은 탭)(감사 1845-P03).
    if (id === this.tab) {
      if (focus) this.el.querySelector(`[data-mwi-tab="${id}"]`)?.focus();
      return;
    }
    const changed = id !== this.tab;
    const prev = this.tab;
    this.tab = id;
    for (const b of this.el.querySelectorAll('[data-mwi-tab]')) {
      const on = b.dataset.mwiTab === id;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    }
    if (!changed) return;
    const ids = TABS.map(([t]) => t);
    const dir = Math.sign(ids.indexOf(id) - ids.indexOf(prev));
    this.el.querySelector('.mwi-hero')?.classList.remove('mo-enter'); // 첫 등장은 끝났다 — 탭 내용은 지연 없이 바로 떠오른다
    const scroll = this.holdBodyTop();
    this.renderTab();
    scroll();
    tabSwap(this.el.querySelector('.mwi-body'), dir); // 가는 쪽에서 내용이 들어온다
  }

  /**
   * 이미 탭 막대를 지나왔으면 새 내용이 막대 바로 밑에서 시작되게 올린다. 새 내용을 넣기 전에 부르고, 넣은 뒤 돌려받은 함수를 부른다(올렸으면 true).
   * [40차 T-D15] 붙은(sticky) 막대의 지금 좌표는 늘 스크롤 영역 맨 위라 목적지가 지금 자리와 같았다 — 막대가 흐름에 있을 자리
   *   (바로 앞 채널 카드 아래 + 막대 위 여백)로 잰다. 새 내용(스켈레톤)을 넣은 뒤에 굴려 짧은 새 내용에 잘리지 않게 한다.
   *   새 내용 칸은 막대 아래 한 화면 높이를 지킨다 — 짧은 스켈레톤·빈 상태에서 스크롤이 잘려 막대가 다시 내려왔다.
   */
  holdBodyTop() {
    const bar = this.el.querySelector('.mwi-tabbar');
    const hero = this.el.querySelector('.mwi-hero');
    const sc = this.scroller;
    const body = this.el.querySelector('.mwi-body');
    let top = null;
    let fill = '';
    if (bar && hero && sc && body && bar.classList.contains('stuck')) {
      top = hero.getBoundingClientRect().bottom + (parseFloat(getComputedStyle(bar).marginTop) || 0) - sc.getBoundingClientRect().top + sc.scrollTop;
      fill = `${Math.max(0, sc.clientHeight - bar.offsetHeight)}px`;
    }
    if (body && body.style.minHeight !== fill) body.style.minHeight = fill;
    // JS 부드러운 스크롤은 모션 줄이기를 스스로 따르지 않는다
    return () => {
      if (top == null) return false;
      sc.scrollTo({ top, behavior: motionReduced() ? 'auto' : 'smooth' });
      return true;
    };
  }

  onTabKey(e) {
    // 쪽 단추·추천의 Enter·Space 는 단추의 것이다 — 뒤 방송의 재생·일시정지로 새지 않게(기본 동작은 그대로 둔다)
    if (this.focusContent && (e.key === 'Enter' || e.key === ' ') && e.target.closest?.('.mwi-pager, .mwi-recommendations')) { e.stopPropagation(); return; }
    const tab = e.target.closest?.('[data-mwi-tab]');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation(); // 단독 보기 단축키(←/→ 되감기)로 가지 않게
    const ids = TABS.map(([t]) => t);
    const i = ids.indexOf(tab.dataset.mwiTab);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? ids.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + ids.length) % ids.length;
    this.selectTab(ids[next], true);
  }

  async renderTab(append = false) {
    this.tabSoon = null; // render() 가 다음 프레임으로 미룬 첫 그리기는 이것으로 대신한다
    const box = this.el.querySelector('.mwi-body');
    if (!append) this.watchPostWidth(null); // 탭 내용을 갈아 끼우기 전에 옛 글 목록 감시를 푼다(커뮤니티는 아래에서 다시 건다)
    if (!box || !this.detail) return;
    if (this.tab === 'info') {
      box.innerHTML = this.infoHtml();
      countUpIn(box, { delay: 260 });
      if (this.focusContent) { this.watchAbout(); this.syncRecommendations(); }
      return;
    }
    if (this.focusContent && (this.tab === 'vod' || this.tab === 'clip')) { this.renderPaged(this.tab); return; }
    const kind = this.tab;
    // 같은 탭을 다시 그리면(탭을 다시 누름·오가기) 그 전에 보낸 '더 보기' 응답은 버린다 — 예전엔 탭 이름만 봐서,
    // 늦게 온 다음 쪽이 새로 그린 첫 쪽 앞뒤로 붙어 다시보기가 겹치고, 클립은 본 것으로 걸러져 영영 빠졌다.
    if (!append) this.tabRender = (this.tabRender || 0) + 1;
    const tabRender = this.tabRender;
    if (!append) {
      this.pages[kind] = 0;
      if (kind === 'community') { this.postImages.clear(); this.postSeen = new Set(); }
      if (kind === 'clip') { this.clipCursor = null; this.clipSeen.clear(); this.clipCursorsUsed = new Set(); }
      if (kind === 'vod') this.vodSeen = new Set();
      box.innerHTML = this.skeletonHtml(kind);
    }
    const seq = this.seq;
    const id = this.channelId;
    const page = this.pages[kind];
    this.loading = true;
    try {
      const cursor = kind === 'clip' && append ? this.clipCursor : null;
      const res = kind === 'vod' ? await api.channelVods(id, page, 24)
        : kind === 'clip' ? await api.channelClips(id, cursor, 24)
        : await api.channelPosts(id, page);
      if (seq !== this.seq || this.tab !== kind || tabRender !== this.tabRender) return;
      // [55차 C] 패인이 움직이는 중이면 끝난 뒤에 카드를 넣는다(상세 응답과 같은 규칙) — 메인 채널을 둔 채 방향만 바꾸면 순번이 그대로라
      //   이동 프레임에 카드 수십 장을 그렸다(감사 1507-P02). 움직임이 없으면 곧바로 풀린다.
      await layoutSettled();
      if (seq !== this.seq || this.tab !== kind || tabRender !== this.tabRender) return;
      if (kind === 'clip') {
        // [40차 T-N08] 이미 쓴 커서가 다시 오면(같은 커서·앞 커서로 순환) 받은 카드만 붙이고 자동 조회를 끝낸다 — 예전엔 서버의
        //   hasMore 를 그대로 믿어, 겹친 카드만 와 목록 높이가 그대로면 같은 쪽을 끝없이 다시 물었다.
        const used = this.clipCursorsUsed || (this.clipCursorsUsed = new Set());
        if (cursor != null) used.add(cursor);
        if (res.nextCursor != null && used.has(res.nextCursor)) res.hasMore = false;
        this.clipCursor = res.nextCursor;
        res.items = res.items.filter((c) => !this.clipSeen.has(c.clipUID) && this.clipSeen.add(c.clipUID));
      } else if (kind === 'vod') {
        // 쪽 번호 방식 — 사이에 새 다시보기가 올라오면 앞 쪽 끝 카드가 또 온다(채널 화면과 같은 거르기).
        const seen = this.vodSeen || (this.vodSeen = new Set());
        res.items = res.items.filter((v) => v.videoNo == null || (!seen.has(v.videoNo) && seen.add(v.videoNo)));
      } else {
        const seen = this.postSeen || (this.postSeen = new Set()); // 글도 쪽 번호 방식 — 같은 까닭
        res.items = res.items.filter((p) => p.postId == null || (!seen.has(p.postId) && seen.add(p.postId)));
      }
      const badge = this.el.querySelector(`[data-count="${kind}"]`);
      // [55차 C] 전체 개수가 0 으로 오면 배지를 비운다 — 목록은 빈 화면인데 앞 개수가 남았다(감사 1948-P03).
      if (badge && (res.totalCount > 0 || res.totalCount === 0)) {
        const text = res.totalCount > 0 ? compactCount(res.totalCount) : '';
        if (badge.textContent !== text) { badge.textContent = text; remeasureSegment(badge.closest('.segmented')); }
      }
      const html = kind === 'community' ? res.items.map((p) => this.postHtml(p)).join('')
        : res.items.map(kind === 'vod' ? vodCard : clipCard).join('');
      if (!append) {
        const wrap = kind === 'community' ? 'mwi-posts' : `grid mwi-grid${kind === 'clip' ? ' clip-grid' : ''}`;
        box.innerHTML = res.items.length || res.hasMore ? `<div class="${wrap}">${html}</div>` : this.emptyHtml(kind);
      } else {
        box.querySelector('.mwi-grid, .mwi-posts')?.insertAdjacentHTML('beforeend', html);
      }
      box.querySelector('.mwi-tail')?.remove();
      if (res.hasMore) {
        box.insertAdjacentHTML('beforeend', '<div class="mwi-tail" role="status" aria-label="더 불러오는 중"><span class="mwi-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>');
        this.watchTail(box.querySelector('.mwi-tail'));
      } else if (append) {
        box.insertAdjacentHTML('beforeend', '<div class="mwi-tail end">모두 봤어요</div>');
      }
      // [36차] 레이아웃 뒤(afterLayout — 칸이 보일 때) 잰다. 예전 rAF 는 그 자리에서 레이아웃을 당기고, 글마다 '더 보기'를 쓰고 다음 글을
      //   재며 한 번씩 더 당겼다. 숨은 칸(다른 메뉴·단독 보기 닫힘)에서 재면 높이 0 이라 '더 보기'를 숨긴 채 재었다고 표시해 펼 수 없었다.
      if (kind === 'community') {
        this.watchPostWidth(box.querySelector('.mwi-posts'));
        afterLayout(box, () => this.markOverflow(box));
      }
    } catch (e) {
      if (seq !== this.seq || this.tab !== kind || tabRender !== this.tabRender) return;
      if (!append) box.innerHTML = this.failHtml('불러오지 못했습니다', e, 'retry-tab');
      else {
        this.pages[kind] -= 1;
        // [40차 T-N09] 끝 표시가 없어도(다시 시도를 눌러 걷힌 뒤 또 실패) 다시 시도 단추를 붙인다 — 예전엔 두 번째 실패에서 사라졌다.
        const retry = '<div class="mwi-tail"><button class="mwi-btn" data-mwi="more">다시 시도</button></div>';
        const tail = box.querySelector('.mwi-tail');
        if (tail) tail.outerHTML = retry;
        else box.insertAdjacentHTML('beforeend', retry);
      }
    } finally {
      if (seq === this.seq && tabRender === this.tabRender) this.loading = false;
    }
  }

  /** 목록 끝이 가까워지면(600px 앞) 다음 쪽. */
  watchTail(tail) {
    if (!tail || !this.scroller) return;
    // [42차 C-0125-03] 건 때의 채널·탭·탭 그리기 순번 — 탭을 갈아 끼운 뒤 늦게 온 옛 목록 끝의 교차 알림이 지금 탭의 다음 쪽을 부르지 않게.
    const seq = this.seq, kind = this.tab, tabRender = this.tabRender;
    const io = new IntersectionObserver(([e]) => {
      if (!tail.isConnected || seq !== this.seq || kind !== this.tab || tabRender !== this.tabRender) { io.disconnect(); return; }
      if (!e.isIntersecting || this.loading) return;
      io.disconnect();
      // [41차 M-04] 점 맥박은 실제로 다음 쪽을 부를 때만 — 예전엔 다음 쪽이 있다는 뜻(hasMore)만으로 화면 밖 꼬리의 점 3개가
      //   1초 무한 반복으로 돌아, 정보 칸을 열어 둔 채 시청하는 동안 줄곧 합성했다(multilive.css .mwi-tail.loading).
      tail.classList.add('loading');
      this.pages[this.tab] += 1;
      this.renderTab(true);
    }, { root: this.scroller, rootMargin: '0px 0px 600px 0px' });
    io.observe(tail);
    this.observers.push(io);
  }

  /** 접힌 글 중 실제로 넘치는 것만 "더 보기"를 보인다(글자 수가 아니라 보이는 줄 수로). */
  markOverflow(box) {
    // 모두 잰 뒤에 쓴다(재기·쓰기를 번갈아 하면 글마다 강제 레이아웃). 높이 0(숨음)인 글은 재지 않고 다음 기회에.
    applyOverflow(measureOverflow(box, false));
  }

  /**
   * [37차] 글 목록 폭이 바뀌면(패인 크기·배치 비율·창 크기·채팅 폭) 접힌 글을 다시 잰다 — 줄 수는 폭에 따라 바뀌는데 예전엔 처음 한 번만
   * 재어, 넓을 때 다섯 줄 안이던 글이 칸이 좁아지면 다섯 줄에서 잘린 채 '더 보기'가 없어 끝까지 읽을 수 없었다(channel.js 와 같다).
   * 재기는 크기 감시 알림(레이아웃 뒤) 안에서, 쓰기는 다음 프레임에(알림 안에서 높이를 바꾸면 WebKit 'ResizeObserver loop' 오류).
   * 높이만 바뀐 알림(펼치기·사진 도착·다음 쪽)·폭 0(숨음)은 건너뛴다. 목록을 새로 그리거나 문서에서 빠지면 감시를 놓는다.
   */
  watchPostWidth(list) {
    if (list === this.postList) return;
    if (this.postList) this.postRO?.unobserve(this.postList); // ResizeObserver 가 없으면 감시자도 없다
    this.postList = list || null;
    this.postWidth = 0;
    if (!list || typeof ResizeObserver !== 'function') return;
    this.postRO ||= new ResizeObserver((entries) => {
      for (const e of entries) {
        if (e.target !== this.postList) continue;
        if (!e.target.isConnected) { this.watchPostWidth(null); continue; }
        const w = e.contentRect.width; // 반올림하지 않는다 — 그리드 열이 바뀌는 소수 폭 차이(771.75→772.25)도 다시 잰다
        if (!w) continue;
        if (this.postWidth && w !== this.postWidth) {
          const fits = measureOverflow(e.target, true);
          const list = e.target;
          // [55차 C] 그사이 탭·채널을 바꿔 목록이 바뀌었으면 떨어진 옛 글에 쓰지 않는다(감사 1900-CORR04).
          requestAnimationFrame(() => { if (list === this.postList && list.isConnected) applyOverflow(fits); });
        }
        this.postWidth = w;
      }
    });
    this.postRO.observe(list);
  }

  // ── 조각 ───────────────────────────────────

  infoHtml() {
    const { channel: c, live } = this.detail;
    const tags = live ? (live.tags || []).filter(Boolean).slice(0, 12) : [];
    const desc = c.channelDescription;
    if (this.focusContent) return this.aboutHtml(desc, tags);
    return `
      <section class="mwi-card">
        <h3>채널 소개</h3>
        <p class="mwi-desc${desc ? '' : ' empty'}">${desc ? linkifyPost(desc) : '아직 채널 소개가 없습니다'}</p>
        ${tags.length ? `<div class="mwi-tags">${tags.map((t) => `<span>#${esc(t)}</span>`).join('')}</div>` : ''}
      </section>`;
  }

  // ── 포커스 메인 아래 칸(focusContent) ─────────

  /** 소개 한두 줄과 태그 한 줄 — 넘칠 때만 '더 보기'·'+N'(watchAbout 이 잰 뒤 보인다). */
  aboutHtml(desc, tags) {
    return `
      <section class="mwi-card mwi-about">
        <div class="mwi-about-line"><h3>채널 소개</h3><p class="mwi-desc${desc ? '' : ' empty'}" id="mwi-about-text">${desc ? esc(flatText(desc)) : '아직 채널 소개가 없습니다'}</p>
          <button type="button" class="mwi-more-text" data-mwi="about" aria-expanded="false" aria-controls="mwi-about-text" hidden>더 보기</button></div>
        ${tags.length ? `<div class="mwi-tags">${tags.map((t) => `<span>#${esc(t)}</span>`).join('')}<button type="button" class="mwi-tag-more" data-mwi="tags" aria-expanded="false" hidden></button></div>` : ''}
      </section>`;
  }

  /** 새로 그린 소개·태그를 레이아웃 뒤에 잰다. */
  watchAbout() {
    this.aboutOpen = false;
    this.tagsOpen = false;
    this.tagWidths = null;
    const about = this.el.querySelector('.mwi-about');
    if (about) afterLayout(about, () => { if (about.isConnected) this.fitAbout(about); });
  }

  /** 소개가 넘치는지, 태그가 몇 개 들어가는지 — 모두 잰 뒤에 쓴다. 펼친 것은 그대로 둔다. */
  fitAbout(about = this.el.querySelector('.mwi-about')) {
    if (!about?.clientWidth) return;
    const p = about.querySelector('.mwi-desc');
    const more = about.querySelector('[data-mwi="about"]');
    const box = about.querySelector('.mwi-tags');
    const tags = box ? [...box.querySelectorAll('span')] : [];
    const long = !this.aboutOpen && p.scrollHeight > p.clientHeight + 2;
    if (box && !this.tagWidths) this.tagWidths = tags.map((t) => t.offsetWidth); // 처음 — 아직 아무것도 숨기지 않았다
    const fit = box && !this.tagsOpen ? fitTags(this.tagWidths, box.clientWidth) : tags.length;
    const focus = document.activeElement;
    if (!this.aboutOpen) {
      setHidden(more, !long);
      // 다 보이는 소개의 주소는 바로 누를 수 있게, 잘린 소개에는 보이지 않는 링크가 초점을 받지 않게
      const text = this.detail.channel.channelDescription;
      if (text && /https?:\/\//.test(text) && long === Boolean(p.querySelector('a'))) p.innerHTML = long ? esc(flatText(text)) : linkifyPost(flatText(text));
    }
    if (box && !this.tagsOpen) {
      tags.forEach((t, i) => setHidden(t, i >= fit));
      const btn = box.querySelector('.mwi-tag-more');
      setHidden(btn, fit >= tags.length);
      setProp(btn, 'textContent', `+${tags.length - fit}`);
      setAttr(btn, 'aria-label', `태그 ${tags.length - fit}개 더 보기`);
    }
    if (focus && about.contains(focus) && !focus.getClientRects().length) this.focusTab();
  }

  toggleAbout(btn) {
    this.aboutOpen = !this.aboutOpen;
    const p = this.el.querySelector('.mwi-about .mwi-desc');
    const text = this.detail.channel.channelDescription;
    p.classList.toggle('open', this.aboutOpen);
    p.innerHTML = this.aboutOpen ? linkifyPost(text) : esc(flatText(text));
    btn.setAttribute('aria-expanded', String(this.aboutOpen));
    btn.textContent = this.aboutOpen ? '접기' : '더 보기';
    if (!this.aboutOpen) this.fitAbout(); // 펼친 동안 칸이 넓어져 이제 다 보이면 단추를 걷는다
  }

  toggleTags(btn) {
    this.tagsOpen = !this.tagsOpen;
    const box = btn.parentElement;
    box.classList.toggle('open', this.tagsOpen);
    btn.setAttribute('aria-expanded', String(this.tagsOpen));
    if (!this.tagsOpen) { this.fitAbout(); return; }
    for (const t of box.querySelectorAll('span')) t.hidden = false;
    btn.textContent = '접기';
    btn.setAttribute('aria-label', '태그 접기');
  }

  /** 칸 크기가 바뀐 뒤 — 열 수·소개·쪽 막대를 다시 맞춘다. 바뀐 것만 쓴다. */
  fitFocus() {
    if (!this.detail) return;
    this.recs?.setCols(focusColumns(this.width));
    if (this.tab === 'info') this.fitAbout();
    const narrow = this.width < 460;
    const st = this.paged[this.tab];
    if (narrow !== this.narrow) { this.narrow = narrow; if (st && !st.request) this.paintPager(this.tab); }
    this.fitPaged();
  }

  /** 초점이 있던 것이 사라졌을 때 — 지금 탭으로. */
  focusTab() { this.el.querySelector(`[data-mwi-tab="${this.tab}"]`)?.focus({ preventScroll: true }); }

  /**
   * 추천 상태(ml-layout.js)를 맞춘다. 정보 탭이고 칸이 아주 낮지(compact) 않을 때만 붙이고, 떼면 요청도 하지 않는다.
   * state 를 주지 않으면 마지막으로 받은 상태로(탭 내용을 새로 그렸을 때).
   */
  syncRecommendations(state = this.recState) {
    this.recState = state;
    const recs = this.recs;
    if (!recs || !state) return;
    const box = this.tab === 'info' && !state.compact ? this.el.querySelector('.mwi-about')?.parentElement : null;
    if (!box) {
      if (!recs.el.isConnected) return;
      const had = recs.el.contains(document.activeElement);
      recs.el.remove();
      if (had) this.focusTab();
      return;
    }
    if (!state.visible) return;
    recs.cols = focusColumns(this.width || this.el.clientWidth);
    recs.sync(state);
    if (recs.el.parentElement !== box) { box.append(recs.el); recs.refresh(); }
  }

  // 다시보기·클립 — 8개씩. 끝에 다가가 저절로 받는 목록(renderTab)과 달리 누를 때만 받고, 받은 쪽은 다시 묻지 않는다.

  renderPaged(kind) {
    this.tabRender = (this.tabRender || 0) + 1; // 앞 탭의 늦은 응답을 버린다
    this.pagedSoon = null;
    const st = this.paged[kind] ||= createPageState();
    Object.assign(st, { request: null, target: null, error: null, stalled: false });
    const name = PAGE_NAMES[kind];
    const step = (dir, label, d) => `<button type="button" class="mwi-page-step" data-mwi="page" data-step="${dir}" aria-label="${label} 페이지">${dir === 'prev' ? d : ''}<span>${label}</span>${dir === 'next' ? d : ''}</button>`;
    const steps = [step('prev', '이전', ICON.prev), step('next', '다음', ICON.next)];
    this.el.querySelector('.mwi-body').innerHTML = `<div class="mwi-paged">
        <span class="sr-only" role="status" aria-live="polite"></span>
        <nav class="mwi-pager top" aria-label="${name} 페이지(위)" hidden inert>${steps[0]}<span class="mwi-page-count"></span>${steps[1]}</nav>
        <div class="grid mwi-grid${kind === 'clip' ? ' clip-grid' : ''}"></div>
        <div class="mwi-page-note" hidden></div>
        <nav class="mwi-pager foot" aria-label="${name} 페이지" hidden><span class="mwi-page-range"></span><div class="mwi-page-nums">${steps[0]}<span class="mwi-page-list"></span>${steps[1]}</div><span class="mwi-page-count"></span></nav>
      </div>`;
    if (st.items.length) this.paintPaged(kind); // 보던 쪽을 같은 순서로
    if (!pageWindow(st, st.page).ready) this.goPage(kind, st.page);
  }

  /** 쪽으로 간다 — 받아 둔 쪽이면 바로, 아니면 다음 묶음을 받는 동안 지금 쪽을 둔다. byUser 면 새 쪽의 첫 줄이 보이게 올린다. */
  async goPage(kind, page, byUser = false) {
    const st = this.paged[kind];
    if (!st || (st.request && st.target === page)) return; // 받는 중인 쪽을 또 눌렀다
    const token = st.request = {};
    st.target = page;
    st.error = null;
    const { seq, channelId, tabRender } = this;
    const alive = () => st.request === token && seq === this.seq && channelId === this.channelId && this.tab === kind && tabRender === this.tabRender;
    const wait = !pageWindow(st, page).ready;
    st.follow = false;
    if (wait) this.paintBusy(kind);
    let result;
    try {
      result = await loadPage(st, kind, page, async (at) => {
        const res = kind === 'vod' ? await api.channelVods(channelId, at, BATCH_SIZE) : await api.channelClips(channelId, at, BATCH_SIZE);
        if (alive()) await layoutSettled(); // 패인이 움직이는 프레임에는 그리지 않는다(renderTab 과 같다)
        return res;
      }, alive);
      if (result === 'stale' || !alive()) return;
    } catch (e) {
      if (!alive()) return;
      st.error = e;
    }
    st.request = null;
    st.stalled = result === 'stalled';
    if (result === 'ready') st.target = null;
    // 칸이 숨은 사이 끝났으면 다시 보일 때 그린다(show)
    if (this.el.hidden) { this.pagedSoon = kind; return; }
    if (!byUser || result !== 'ready') { this.paintPaged(kind); return; }
    const scroll = this.holdBodyTop();
    this.paintPaged(kind);
    // '다시 시도'가 사라지며 앞 쪽 번호로 옮겨 둔 초점은 새 쪽을 따라간다
    if (st.follow && this.el.querySelector('.mwi-page-num:not([aria-current])')?.parentElement.contains(document.activeElement)) this.el.querySelector('.mwi-page-num[aria-current]')?.focus({ preventScroll: true });
    if (scroll()) this.handOffPager();
  }

  /** 받는 중 — 처음이면 골격 8칸, 다음부터는 지금 쪽을 흐리지 않고 알림만. */
  paintBusy(kind) {
    const box = this.el.querySelector('.mwi-paged');
    const st = this.paged[kind];
    if (!box) return;
    st.follow = this.keepFocus(box, () => {
      const grid = box.querySelector('.mwi-grid');
      grid.setAttribute('aria-busy', 'true');
      if (!st.items.length) {
        grid.classList.add('mwi-sk-group');
        grid.innerHTML = '<div class="sk-card"><div class="sk thumb-sk"></div><div class="sk line"></div></div>'.repeat(PAGE_SIZE);
        setHidden(box.querySelector('.mwi-page-note'), true);
      } else this.pageNote(box, st.target > st.page ? '다음 페이지 불러오는 중' : '불러오는 중');
      this.saySt(box, `${PAGE_NAMES[kind]} 불러오는 중`);
    });
  }

  saySt(box, text) { setProp(box.querySelector('[role="status"]'), 'textContent', text); }

  /** 격자 아래 한 줄 — 받는 중·실패·이어 받기. action 이 있으면 단추도. */
  pageNote(box, text, action = '') {
    const note = box.querySelector('.mwi-page-note');
    const html = text ? `<span>${esc(text)}</span>${action ? `<button type="button" class="mwi-btn" data-mwi="retry-page">${action}</button>` : ''}` : '';
    if (note.innerHTML !== html) note.innerHTML = html;
    setHidden(note, !text);
  }

  /** 지금 쪽을 그린다 — 카드가 같으면 격자는 두고 막대·알림만 고친다. */
  paintPaged(kind) {
    this.pagedSoon = null;
    const body = this.el.querySelector('.mwi-body');
    const box = body?.querySelector('.mwi-paged');
    const st = this.paged[kind];
    if (!box || !st || this.tab !== kind) return;
    const badge = this.el.querySelector(`[data-count="${kind}"]`);
    const total = badgeTotal(st);
    if (badge && total != null) {
      const text = total > 0 ? compactCount(total) : '';
      if (badge.textContent !== text) { badge.textContent = text; remeasureSegment(badge.closest('.segmented')); }
    }
    this.keepFocus(body, () => {
      if (!st.items.length && (st.error || !st.more)) {
        body.innerHTML = st.error ? this.failHtml('불러오지 못했습니다', st.error, 'retry-page') : this.emptyHtml(kind);
        return;
      }
      const grid = box.querySelector('.mwi-grid');
      grid.removeAttribute('aria-busy');
      grid.classList.remove('mwi-sk-group');
      grid.replaceChildren(this.pageCards(kind, pageWindow(st, st.page).items));
      if (st.error) this.pageNote(box, '이어지는 영상을 불러오지 못했어요', '다시 시도');
      else if (st.stalled) this.pageNote(box, '새 영상을 더 찾지 못했어요', '계속 불러오기');
      else this.pageNote(box, '');
      this.paintPager(kind);
    });
    const now = this.el.querySelector('.mwi-paged');
    if (now) this.saySt(now, st.error ? '이어지는 영상을 불러오지 못했습니다' : `${PAGE_NAMES[kind]} ${pagerModel(st).range}`);
    this.fitPaged();
  }

  /** 카드 — 채널 화면과 같은 카드(누르기·미리보기·성인 표시)에 조회 수를 그림 위로 옮기고, 줄인 정보는 낭독 이름에 남긴다. */
  pageCards(kind, items) {
    const t = document.createElement('template');
    t.innerHTML = items.map(kind === 'vod' ? (v) => vodCard(v) : (c) => clipCard(c, { noChannel: true })).join('');
    [...t.content.querySelectorAll('.media-card')].forEach((card, i) => {
      const views = document.createElement('span');
      views.className = 'mwi-views';
      views.innerHTML = `${PLAY_GLYPH}${esc(compactCount(items[i].readCount || 0))}`;
      card.querySelector('.thumb').append(views);
      const length = card.querySelector('.badge-duration')?.textContent;
      const adult = items[i].adult ? '19세 이상' : '';
      const meta = card.querySelector('.card-meta').textContent.trim();
      card.setAttribute('aria-label', [card.querySelector('.card-title').textContent, adult, length && `길이 ${length}`, meta].filter(Boolean).join(', '));
      card.title = [card.title, meta].filter(Boolean).join('\n');
    });
    return t.content;
  }

  /** 쪽 막대 — 번호 단추는 같은 쪽이면 같은 노드를 다시 쓴다. */
  paintPager(kind) {
    const box = this.el.querySelector('.mwi-paged');
    const st = this.paged[kind];
    if (!box || !st?.items.length) return;
    const m = pagerModel(st, this.narrow ? 3 : 5);
    const foot = box.querySelector('.mwi-pager.foot');
    const list = foot.querySelector('.mwi-page-list');
    this.keepFocus(box, () => {
      setProp(foot.querySelector('.mwi-page-range'), 'textContent', m.range);
      setProp(foot.querySelector('.mwi-page-count'), 'textContent', m.count);
      setProp(box.querySelector('.mwi-pager.top .mwi-page-count'), 'textContent', m.pages ? `${m.page} / ${m.pages}` : `${m.page}페이지`);
      setHidden(foot.querySelector('.mwi-page-nums'), m.single);
      for (const b of box.querySelectorAll('[data-step]')) {
        const to = m[b.dataset.step];
        setProp(b, 'disabled', to == null);
        setAttr(b, 'data-page', String(to ?? ''));
      }
      const old = new Map([...list.querySelectorAll('button')].map((b) => [Number(b.dataset.page), b]));
      const nodes = m.numbers.map((n) => {
        if (!n) { const gap = document.createElement('span'); gap.className = 'mwi-page-gap'; gap.setAttribute('aria-hidden', 'true'); gap.textContent = '…'; return gap; }
        const b = old.get(n.page) || Object.assign(document.createElement('button'), { type: 'button', className: 'mwi-page-num', textContent: String(n.page) });
        setAttr(b, 'data-mwi', 'page');
        setAttr(b, 'data-page', String(n.page));
        setAttr(b, 'aria-label', `${n.page}페이지`);
        setProp(b, 'disabled', n.disabled);
        if (n.current) setAttr(b, 'aria-current', 'page'); else b.removeAttribute('aria-current');
        return b;
      });
      if (nodes.length !== list.childNodes.length || nodes.some((n, i) => n !== list.childNodes[i])) list.replaceChildren(...nodes);
      setHidden(foot, false);
    });
  }

  /** 고치는 동안 안에 있던 초점이 사라지거나 꺼졌으면 지금 쪽 번호로(없으면 탭으로). 밖에 있던 초점은 건드리지 않는다.
   * @returns {boolean} 초점을 옮겼는가 */
  keepFocus(box, write) {
    const at = /** @type {HTMLElement | null} */ (document.activeElement);
    const inside = at && at !== document.body && box.contains(at);
    write();
    if (!inside) return false;
    if (at.isConnected && !(/** @type {HTMLButtonElement} */ (at).disabled) && at.getClientRects().length) {
      if (document.activeElement !== at) at.focus({ preventScroll: true }); // 옮겨 붙인 단추
      return false;
    }
    const nav = at.closest('.mwi-pager.top') && !this.el.querySelector('.mwi-pager.top')?.hidden ? '.mwi-pager.top button:not(:disabled)' : '.mwi-pager.foot [aria-current="page"]';
    const to = /** @type {HTMLElement | null} */ (this.el.querySelector(nav));
    if (to?.getClientRects().length) to.focus({ preventScroll: true }); else this.focusTab();
    return true;
  }

  /** 카드와 쪽 막대가 한 화면에 들지 않는 칸이면 카드 위에도 이전·다음을 둔다. 레이아웃 뒤에 잰다. */
  fitPaged() {
    const box = this.el.querySelector('.mwi-paged');
    if (!box) return;
    afterLayout(box, () => {
      const top = box.querySelector('.mwi-pager.top');
      const foot = box.querySelector('.mwi-pager.foot');
      if (!box.isConnected || !top || !this.el.clientHeight || foot.hidden) return;
      const st = this.paged[this.tab];
      const room = this.el.clientHeight - this.el.querySelector('.mwi-tabbar').offsetHeight;
      const tall = Boolean(st) && !pagerModel(st).single && foot.offsetTop + foot.offsetHeight - box.querySelector('.mwi-grid').offsetTop > room;
      if (top.hidden !== tall) return;
      const had = !tall && top.contains(document.activeElement);
      top.hidden = !tall;
      top.inert = !tall;
      if (had) this.el.querySelector('.mwi-pager.foot [aria-current="page"]')?.focus({ preventScroll: true });
    });
  }

  /** 아래 막대로 넘긴 뒤 첫 줄로 올라가 그 막대가 화면 밖이면 초점을 위 막대로 넘긴다. */
  handOffPager() {
    const top = this.el.querySelector('.mwi-pager.top:not([hidden])');
    const at = document.activeElement;
    if (!top || !at?.closest('.mwi-pager.foot') || !this.el.contains(at)) return;
    const step = /** @type {HTMLElement} */ (at).dataset.step || 'next';
    (top.querySelector(`[data-step="${step}"]:not(:disabled)`) || top.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true });
  }

  skeletonHtml(kind) {
    if (kind === 'community') {
      const one = '<div class="mwi-post is-skeleton"><div class="mwi-post-head"><span class="sk avatar"></span><div class="mwi-post-who"><span class="sk mwi-sk-line w40"></span><span class="sk mwi-sk-line w20"></span></div></div><span class="sk mwi-sk-line w90"></span><span class="sk mwi-sk-line w70"></span><span class="sk mwi-sk-block"></span></div>';
      // [56차 C] 조각마다 맥박(조각 18개가 각자 무한 반복)이 아니라 묶음 하나가 맥박한다 — mwi-sk-group(multilive.css, 감사 1529-CSS02).
      return `<div class="mwi-posts mwi-sk-group" aria-busy="true">${one.repeat(3)}</div>`;
    }
    const card = '<div class="sk-card"><div class="sk thumb-sk"></div><div class="sk line"></div><div class="sk line short"></div></div>';
    return `<div class="grid mwi-grid mwi-sk-group${kind === 'clip' ? ' clip-grid' : ''}" aria-busy="true">${card.repeat(kind === 'clip' ? 6 : 4)}</div>`;
  }

  emptyHtml(kind) {
    const [icon, title, sub] = EMPTY[kind];
    return `<div class="empty boxed mwi-empty"><span class="empty-icon" aria-hidden="true">${icon}</span><strong>${esc(title)}</strong><span>${esc(sub)}</span></div>`;
  }

  failHtml(title, err, action) {
    // [65차] 원문 오류(영문·코드) 대신 다른 화면 실패와 같은 쉬운 안내(cards.js friendlyError)
    return `<div class="empty boxed error mwi-empty" role="alert"><strong>${esc(title)}</strong><span>${esc(friendlyError(err))}</span><button class="mwi-btn" data-mwi="${action}">다시 시도</button></div>`;
  }

  postHtml(p) {
    const avatar = safeUrl(p.authorImageUrl);
    const color = /^#[0-9a-f]{3,8}$/i.test(p.authorTitleColor || '') ? p.authorTitleColor : '';
    const images = p.images.map(safeUrl).filter(Boolean);
    if (images.length) this.postImages.set(String(p.postId), images);
    const shown = images.slice(0, 4);
    return `
      <article class="mwi-post" data-post-id="${esc(p.postId)}">
        <header class="mwi-post-head">
          ${avatar ? `<img class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<span class="avatar"></span>'}
          <div class="mwi-post-who">
            <div class="mwi-post-name">
              <strong class="ellipsis">${esc(p.authorName || '알 수 없음')}</strong>
              ${verifiedBadge(p.authorBadge || (p.authorVerified ? 'partner' : null), 'sm')}
              ${p.authorTitle ? `<span class="mwi-post-title"${color ? ` style="--title-color: ${color}"` : ''}>${esc(p.authorTitle)}</span>` : ''}
            </div>
            <time datetime="${esc(p.createdAt || '')}" title="${esc(absoluteTime(Date.parse(p.createdAt || '')))}">${esc(relativeDate(p.createdAt))}</time>
          </div>
          <button class="mwi-btn icon ghost" data-mwi="post" title="치지직에서 글 보기" aria-label="치지직에서 글 보기">${ICON.ext}</button>
        </header>
        ${p.content ? `<p class="mwi-post-text clamped">${linkifyPost(p.content)}</p><button class="mwi-more-text" data-mwi="expand">더 보기</button>` : ''}
        ${shown.length ? `<div class="mwi-post-images n${shown.length}">${shown.map((u, i) => `<button class="mwi-post-img" data-mwi="image" data-index="${i}" aria-label="사진 ${i + 1} 크게 보기"><img src="${esc(imageSrc(u, 'static'))}" alt="" loading="lazy" referrerpolicy="no-referrer">${i === 3 && images.length > 4 ? `<b>+${images.length - 4}</b>` : ''}</button>`).join('')}</div>` : ''}
        <footer class="mwi-post-foot">
          <span class="mwi-react" title="추천 ${esc(p.likeCount)}">${ICON.like}${esc(compactCount(p.likeCount))}</span>
          <span class="mwi-react" title="댓글 ${esc(p.commentCount)}">${ICON.comment}${esc(compactCount(p.commentCount))}</span>
        </footer>
      </article>`;
  }

  // ── 사진 크게 보기 ─────────────────────────

  openLightbox(images, index) {
    const prev = document.querySelector('.mwi-lightbox');
    if (prev?.dismiss) prev.dismiss(); else prev?.remove(); // [54차 D] 앞 덮개의 키 처리기·초점 가두기도 함께 푼다
    const back = document.activeElement;
    const box = document.createElement('div');
    box.className = 'mwi-lightbox';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', '사진 보기');
    const many = images.length > 1;
    box.innerHTML = `
      <img alt="" referrerpolicy="no-referrer">
      <button class="mwi-lb-btn close" data-lb="close" aria-label="닫기 (Esc)">${ICON.close}</button>
      ${many ? `<button class="mwi-lb-btn prev" data-lb="prev" aria-label="이전 사진">${ICON.prev}</button><button class="mwi-lb-btn next" data-lb="next" aria-label="다음 사진">${ICON.next}</button><span class="mwi-lb-count"></span>` : ''}`;
    const img = box.querySelector('img');
    const count = box.querySelector('.mwi-lb-count');
    let i = index;
    const show = () => {
      img.src = imageSrc(images[i], 'static');
      if (count) count.textContent = `${i + 1} / ${images.length}`;
    };
    const step = (d) => { i = (i + d + images.length) % images.length; show(); };
    // 단독 보기 단축키(Space·←/→·Esc)보다 먼저 받는다 — 캡처 단계
    const onKey = (e) => {
      const handled = e.key === 'Escape' || (many && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'));
      if (!handled) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') close();
      else step(e.key === 'ArrowRight' ? 1 : -1);
    };
    let releaseTrap = null;
    // [54차 D] instant — 화면 이동·채널 교체·칸 숨김으로 걷을 때. 퇴장 효과 없이 바로 떼고, 초점은 도착한 화면에 맡긴다.
    function close(instant = false) {
      if (box.classList.contains('closing')) return;
      releaseTrap?.();
      box.classList.add('closing');
      box.style.pointerEvents = 'none'; // 사라지는 160ms 동안 뒤 화면 누르기를 가리지 않게(40차 T-D31)
      // [41차 M-11] 사라지는 동안 낭독기에도 닫힌 대화 상자로 — 모달 표시가 남아 160ms 동안 뒤 화면이 가려진 것으로 읽혔다.
      box.inert = true;
      box.removeAttribute('aria-modal');
      document.removeEventListener('keydown', onKey, true);
      // 모션 줄이기(시스템·'절약')면 사라지는 페이드가 없으니 기다리지 않고 바로 걷는다.
      if (instant || motionReduced()) box.remove();
      else setTimeout(() => box.remove(), 160);
      if (!instant) back?.focus?.({ preventScroll: true });
    }
    // [54차 D] 홈 이동 등으로 정보 칸이 숨어도 body 에 붙은 덮개·초점 가두기·키 처리기가 남아 새 화면의 Tab·←/→ 를 가로챘다.
    box.dismiss = () => close(true);
    this.lightbox = box;
    box.addEventListener('click', (e) => {
      const b = e.target.closest('[data-lb]');
      if (b) {
        e.stopPropagation();
        if (b.dataset.lb === 'close') close();
        else step(b.dataset.lb === 'next' ? 1 : -1);
        return;
      }
      if (e.target === box) close();
    });
    document.addEventListener('keydown', onKey, true);
    document.body.append(box);
    show();
    releaseTrap = trapFocus(box, { restore: false }); // Tab 이 뒤 화면으로 빠지지 않게(돌려주기는 close 가 한다)
    box.querySelector('[data-lb="close"]').focus();
  }

  // ── 동작 ───────────────────────────────────

  async onClick(e) {
    if (this.staleDom) return; // [54차 C] 앞 채널 내용이 아직 남은 두 프레임 — show() 참고
    const tab = e.target.closest('[data-mwi-tab]');
    if (tab) { this.selectTab(tab.dataset.mwiTab); return; }
    const link = e.target.closest('[data-mwi-url]');
    if (link) {
      e.preventDefault();
      api.openExternal(link.dataset.mwiUrl).catch((er) => toast(friendlyError(er)));
      return;
    }
    const vod = e.target.closest('[data-vod-no]');
    if (vod) {
      window.dispatchEvent(new CustomEvent('cview:open-vod', { detail: { videoNo: Number(vod.dataset.vodNo) } }));
      return;
    }
    const clip = e.target.closest('[data-clip-uid]');
    if (clip) {
      window.dispatchEvent(new CustomEvent('cview:open-clip', { detail: { clipUid: clip.dataset.clipUid } }));
      return;
    }
    const action = e.target.closest('[data-mwi]');
    if (!action || !this.channelId) return;
    e.stopPropagation(); // 앱 전체 "다시 시도"(화면 통째로 다시 불러오기)까지 올라가지 않게
    const postId = action.closest('[data-post-id]')?.dataset.postId;
    switch (action.dataset.mwi) {
      case 'channel':
        window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: this.channelId } }));
        break;
      case 'external':
        if (this.social && this.detail?.live && !this.ended) openOnChzzk(this.channelId);
        else api.openExternal(chzzkUrl(this.channelId)).catch((er) => toast(friendlyError(er)));
        break;
      case 'post':
        if (postId) api.openExternal(chzzkUrl(this.channelId, `/community/detail/${encodeURIComponent(postId)}`)).catch((er) => toast(friendlyError(er)));
        break;
      case 'image': {
        const images = this.postImages.get(postId);
        if (images) this.openLightbox(images, Number(action.dataset.index) || 0);
        break;
      }
      case 'expand': {
        const text = action.previousElementSibling;
        const clamped = text.classList.toggle('clamped');
        action.textContent = clamped ? '더 보기' : '접기';
        // [55차 C] 접으면 그 글 하나만 다시 잰다 — 펼친 동안 칸이 넓어져 다섯 줄 안에 들면 '더 보기'가 할 일 없이 남았다(폭 감시는
        //   접힌 글만 잰다, 감사 1229-P03). 숨기는 단추에 초점이 있으면 글 카드로 넘긴다.
        if (clamped) {
          afterLayout(text, () => {
            if (!text.isConnected || !text.classList.contains('clamped')) return;
            const fits = measureOverflow({ querySelectorAll: () => [text] }, true);
            const hadFocus = document.activeElement === action;
            applyOverflow(fits);
            if (hadFocus && action.hidden) text.closest('[data-post-id]')?.querySelector('button:not([hidden]), a[href]')?.focus({ preventScroll: true });
          });
        }
        break;
      }
      case 'more':
        if (this.loading) break;
        // 받는 동안은 불러오는 중 표시로 — 결과가 오면 끝 표시·다음 감시·다시 시도 중 하나로 바뀐다.
        // 자동 조회와 같은 '받는 중' 꼬리(.loading — 점 맥박은 이때만 돈다, 42차 C-0125-07). 예전엔 .loading 이 없어 받는 동안 점이 멈춰 있었다.
        action.closest('.mwi-tail')?.insertAdjacentHTML('afterend', '<div class="mwi-tail loading" role="status" aria-label="더 불러오는 중"><span class="mwi-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>');
        action.closest('.mwi-tail')?.remove();
        this.pages[this.tab] += 1;
        this.renderTab(true);
        break;
      case 'retry-tab': this.renderTab(); break;
      case 'page': { const p = Number(action.dataset.page); if (p) this.goPage(this.tab, p, true); break; }
      case 'retry-page': {
        const st = this.paged[this.tab];
        if (!st) break;
        if (!this.el.querySelector('.mwi-paged')) { const had = document.activeElement === action; this.renderPaged(this.tab); if (had) this.focusTab(); } else this.goPage(this.tab, st.target ?? st.page, true);
        break;
      }
      case 'about': this.toggleAbout(action); break;
      case 'tags': this.toggleTags(action); break;
      // [55차 C] 누르면 바로 막는다 — 스켈레톤이 뜨기 전(두 프레임·전환 끝)까지 단추가 남아 연타하면 상세 요청이 겹쳤다(감사 1214-CORR05).
      case 'reload': action.disabled = true; this.load(); break;
      default: break;
    }
  }
}
