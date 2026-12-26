// 방송&클립 화면(PopularPage) — 방송 탭(정렬·카테고리·거르기·더 보기)과 클립 탭(기간·정렬), 탭 전환 모션·탭별 스크롤 기억.
//   2026-12-09 pages.js 에서 옮겼다(내용 그대로). 공개 이름은 pages.js 가 다시 내보낸다.
import { api } from './api.js';
import { esc, toast } from './dom.js';
import { motionReduced, swapContent } from './motion.js';
import { liveCard, emptyState, skeletonGrid, toolbarSkeleton, freshnessText, errorState, friendlyError, keepListFocus, listMeta } from './cards.js';
import { clipCard } from './channel.js';
import { withRefreshVeil, refreshVeiled } from './refresh-veil.js';
import { bindTabKeys, afterLayout, keepScrollTop } from './a11y.js';
import { arrangeLives, categoryChipGroups, categoryChipsHtml, sortSegment } from './pages-common.js';
import { patchParts, settleEnter, gridPart, htmlEl, setPartText } from './live-grid.js';
import { debounceInput } from './input-debounce.js';

// 방송&클립 — 사이드바 한 메뉴에 두 탭. 경로 id 는 예전 그대로 'popular'(작업 공간·딥링크·단축키가 쓰는 영속 키).
// - 방송: 원본 AllBroadcastsView — 30개씩 더 보기, 정렬(시청자·최근 시작), 카테고리 필터 (NAV-03).
// - 클립: 원본 PopularClipsView — 기간(오늘·7일)·정렬(인기순·추천순) (VOD-04). 예전엔 보관함의 '인기 클립' 탭이었다.
// 탭마다 패널을 따로 두어 오가도 목록·필터가 그대로 남고, 스크롤 위치는 탭마다 기억해 되돌린다. 고른 탭은 기억한다(POPULAR_TAB_KEY).
const POPULAR_PAGE = 30;
const POPULAR_MAX = 300;
/** 탭 [id, 이름]. 순서가 곧 화살표 키 순서. */
export const POPULAR_TABS = [['live', '방송'], ['clips', '클립']];
export const POPULAR_TAB_KEY = 'cview.popular.tab';
export const CLIP_FILTERS = [['WITHIN_1_DAY', '오늘'], ['WITHIN_7_DAYS', '7일']];
export const CLIP_ORDERS = [['POPULAR', '인기순'], ['RECOMMEND', '추천순']];
/** 같은 기간·정렬의 인기 클립은 잠깐 기억해 탭을 오갈 때 다시 받지 않는다. */
const CLIP_CACHE_MS = 60_000;
const POPULAR_TAB_IDS = new Set(POPULAR_TABS.map(([id]) => id));
const TAB_ICONS = {
  live: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="3"/><path d="m8 2.5 4 3.5 4-3.5"/><circle cx="12" cy="12.5" r="1.6" fill="currentColor" stroke="none"/></svg>',
  clips: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="3" width="12" height="18" rx="3"/><path d="m10.5 9.5 4 2.5-4 2.5z"/></svg>',
};

/**
 * 열 탭 고르기 — 경로 매개변수(딥링크·다른 화면의 진입점)가 먼저, 없으면 마지막으로 고른 탭, 그것도 없으면 방송. 순수 함수.
 * 예전 이름도 받는다(보관함의 'clips' 경로가 그대로 넘어오므로).
 */
export function popularTabFor(param, saved) {
  const norm = (v) => ({ broadcast: 'live', lives: 'live', clip: 'clips' }[v] || v);
  if (POPULAR_TAB_IDS.has(norm(param))) return norm(param);
  if (POPULAR_TAB_IDS.has(norm(saved))) return norm(saved);
  return 'live';
}

/** 방송&클립 › 클립 탭 머리 설명. 순수 함수. */
export function clipsSubtitle(filter, order) {
  const f = filter === 'WITHIN_1_DAY' ? '오늘' : '최근 7일';
  const o = (CLIP_ORDERS.find(([v]) => v === order) || CLIP_ORDERS[0])[1];
  return `${f} · ${o}`;
}

const readTab = () => { try { return localStorage.getItem(POPULAR_TAB_KEY); } catch { return null; } };
const writeTab = (tab) => { try { localStorage.setItem(POPULAR_TAB_KEY, tab); } catch { /* 무시 */ } };

/** 클립 격자 자리 스켈레톤 — 세로(9:16) 썸네일 꼴로. */
function clipSkeleton(n = 10) {
  return `<div class="loading-row" role="status"><div class="spinner" aria-hidden="true"></div><span>불러오는 중…</span></div><div class="grid clip-grid" aria-hidden="true">${Array.from({ length: n }, () => '<div class="sk-card clip"><div class="sk thumb-sk"></div><div class="sk line"></div><div class="sk line short"></div></div>').join('')}</div>`;
}

/** 방송&클립 › 방송 탭 머리 설명 — 정렬과 카테고리 필터. 순수 함수. */
export function popularSubtitle(sort, category = '') {
  const order = sort === 'recent' ? '최근 시작한 순' : '시청자 많은 순';
  return category ? `${category} · ${order}` : order;
}

const POP_FILTER_KEY = 'cview.popular.filters';
function readPopFilters() {
  try {
    const v = JSON.parse(localStorage.getItem(POP_FILTER_KEY) || '{}') || {};
    return { followed: Boolean(v.followed), adult: Boolean(v.adult) };
  } catch { return { followed: false, adult: false }; }
}

/** 방송 탭 결과 수 — 거르기·찾기로 줄었으면 '방송 12/48개'. */
export function popularCountText(shown, total) {
  const n = (v) => Number(v || 0).toLocaleString('ko-KR');
  return shown === total ? `방송 ${n(shown)}개` : `방송 ${n(shown)}/${n(total)}개`;
}

const CLIP_PREF_KEY = 'cview.popular.clips';
/** [69차] 인기 클립 기간·정렬 기억 — 알 수 없는 값이면 기본(7일·인기순). */
function readClipPrefs() {
  let v = null;
  try { v = JSON.parse(localStorage.getItem(CLIP_PREF_KEY) || 'null'); } catch { /* 무시 */ }
  const filter = v && ['WITHIN_1_DAY', 'WITHIN_7_DAYS'].includes(v.filter) ? v.filter : 'WITHIN_7_DAYS';
  const order = v && ['POPULAR', 'RECOMMEND'].includes(v.order) ? v.order : 'POPULAR';
  return { filter, order };
}
function saveClipPrefs(p) {
  try { localStorage.setItem(CLIP_PREF_KEY, JSON.stringify({ filter: p.clipFilter, order: p.clipOrder })); } catch { /* 무시 */ }
}

export class PopularPage {
  constructor(root, { isLoggedIn = () => true } = {}) {
    this.isLoggedIn = isLoggedIn;
    this.root = root;
    this.acceptsParams = true;
    this.limit = POPULAR_PAGE;
    this.sort = 'viewers';
    this.category = '';
    this.lives = [];
    // 방송 탭 거르기 — 찾기 낱말(이번 실행만)과 '팔로우 제외'·'19 제외'(기억)
    this.pquery = '';
    this.pfilters = readPopFilters();
    this.followedIds = null;
    this.clips = null;
    // [69차] 기간·정렬을 기억한다(채널 클립 정렬·방송 탭 거르기처럼) — 예전엔 실행마다 7일·인기순으로 돌아갔다.
    //   홈 '전체 보기'가 넘긴 기간은 그 방문에만 쓴다(아래 show — 저장은 단추로 바꿀 때만).
    const savedClip = readClipPrefs();
    this.clipFilter = savedClip.filter;
    this.clipOrder = savedClip.order;
    this.clipCache = new Map();
    this.seq = { live: 0, clips: 0 };
    this.scrolls = {};
    // 지금 스크롤 — 스크롤 이벤트(레이아웃 뒤라 읽기가 공짜)에서 기록해, 탭을 바꿀 때 scrollTop 을 읽어 레이아웃을 당기지 않는다(35차 R01).
    this.scrollY = 0;
    // 되돌릴 자리를 쓰는 중(restoreScroll)이면 그 값을 적는다 — 나가는 패널이 칸 높이에서 빠지면(39차 D04) 짧은 탭에 맞춰 스크롤이
    // 잘리며(WebKit 은 그 자리에서) 스크롤 이벤트가 와, 되돌리기 전의 잘린 값을 이 탭 자리로 적었다(36차 R01).
    this.scrollEvents = 0;
    root.addEventListener('scroll', () => { this.scrollEvents += 1; this.scrollY = this.pendingTop ?? root.scrollTop; }, { passive: true });
    this.tab = popularTabFor(null, readTab());
    root.querySelector(':scope > .page-header').insertAdjacentHTML('afterend', `
      <div class="segmented page-tabs pop-tabs" role="tablist" aria-label="방송&amp;클립">${POPULAR_TABS.map(([id, label]) => `<button class="seg" type="button" role="tab" data-tab="${id}"><span class="pop-tab-icon">${TAB_ICONS[id]}</span><span>${label}</span></button>`).join('')}</div>`);
    this.tabs = root.querySelector('.pop-tabs');
    const outer = root.querySelector('.page-body');
    outer.classList.add('pop-panels');
    outer.innerHTML = POPULAR_TABS.map(([id]) => `<div class="pop-panel" data-panel="${id}" id="pop-panel-${id}" role="tabpanel" aria-labelledby="pop-tab-${id}" tabindex="-1" hidden></div>`).join('');
    this.panels = Object.fromEntries(POPULAR_TABS.map(([id]) => [id, outer.querySelector(`[data-panel="${id}"]`)]));
    this.body = this.panels.live; // 방송 탭 — 예전 화면 코드·검사가 쓰는 이름
    this.syncTabs(false);
    bindTabKeys(this.tabs);
    window.addEventListener('cview:motion-changed', (e) => { if (e.detail?.reduced) this.settleTabs(); });
    this.tabs.addEventListener('click', (e) => {
      const t = e.target.closest('[role="tab"]');
      if (t) this.select(t.dataset.tab);
    });
    root.querySelector('[data-action="refresh"]')?.addEventListener('click', () => withRefreshVeil(root, () => this.show({ refresh: true })));
    this.panels.live.addEventListener('click', (e) => {
      const s = e.target.closest('[data-sort]');
      if (s) { this.sort = s.dataset.sort; this.render(); return; }
      const c = e.target.closest('[data-cat]');
      if (c) { this.category = c.dataset.cat; this.render(); return; }
      const pf = e.target.closest('[data-pfilter]');
      if (pf) { this.togglePopFilter(pf.dataset.pfilter); return; }
      const more = e.target.closest('[data-more]');
      if (more) {
        // 받는 중엔 다시 누른 것을 받지 않는다 — 예전엔 응답 전 연타마다 한도가 30씩 올라 요청이 쌓였다(9번이면 300개 요청 9건, 39차 R01).
        if (this.moreFrom != null) return;
        this.moreFocusKb = more === document.activeElement;
        more.setAttribute('aria-busy', 'true');
        more.textContent = '불러오는 중…'; // [69차] 받는 중임이 보이게(검색 '더 보기'와 같게) — 예전엔 aria-busy 만 바뀌었다
        this.moreFrom = this.lives.length;
        this.limit = Math.min(POPULAR_MAX, this.limit + POPULAR_PAGE);
        this.loadLive();
      }
    });
    // [1.0] 찾기는 글자를 멈춘 뒤 한 번 — 예전엔 한글 조합 낱자마다 결과 칸을 통째로 다시 만들었다(input-debounce.js)
    debounceInput(this.panels.live, '[data-pquery]', (input) => {
      this.pquery = input.value;
      this.renderResults();
    });
    this.panels.clips.addEventListener('click', (e) => {
      const f = e.target.closest('[data-clip-filter]');
      if (f) { if (f.dataset.clipFilter !== this.clipFilter) { this.clipFilter = f.dataset.clipFilter; saveClipPrefs(this); this.loadClips(); } return; }
      const o = e.target.closest('[data-clip-order]');
      if (o) { if (o.dataset.clipOrder !== this.clipOrder) { this.clipOrder = o.dataset.clipOrder; saveClipPrefs(this); this.loadClips(); } return; }
      const clip = e.target.closest('[data-clip-uid]');
      if (clip) window.dispatchEvent(new CustomEvent('cview:open-clip', { detail: { clipUid: clip.dataset.clipUid } }));
    });
  }

  /**
   * 화면 열기·새로고침. params: { tab?, period?, refresh? } — 자동 새로고침(prefs-effects)은 false·true 를 넘긴다.
   * tab 을 주면 그 탭으로 열고 기억한다. 안 주면 마지막 탭.
   */
  show(params = {}) {
    const p = params && typeof params === 'object' ? params : { refresh: params === true };
    // 새로고침은 지금 탭·기간 그대로(연 때의 매개변수로 되돌리지 않는다)
    const tab = p.refresh ? this.tab : popularTabFor(p.tab, this.tab);
    if (tab !== this.tab) { this.tab = tab; writeTab(tab); }
    // 기간을 정해 들어오면(홈 '오늘의 인기 클립' 전체 보기) 그 기간으로
    if (!p.refresh && CLIP_FILTERS.some(([v]) => v === p.period)) this.clipFilter = p.period;
    // [55차 D] 같은 탭의 자동 갱신이 교차 전환 도중에 오면 탭은 그대로 두고 받기만 — 예전엔 진행 중인 두 패널 모션을 끊었다
    if (!(tab === this.tab && this.leaveSettle && this.panels[tab]?.classList.contains('entering'))) this.syncTabs(false);
    return this.load(p.refresh === true);
  }

  /** 오류 화면의 "다시 시도" — 지금 탭만 다시 받는다. */
  retry() {
    if (this.tab === 'clips') this.clipCache.clear();
    return this.load(true);
  }

  load(refresh = false) {
    return this.tab === 'clips' ? this.loadClips(refresh) : this.loadLive(refresh);
  }

  /** 탭 바꾸기(누르기·←/→·Home/End) — 고른 칸 판이 미끄러지고 패널이 그 방향으로 교차해 바뀐다. */
  select(tab) {
    if (!POPULAR_TAB_IDS.has(tab) || tab === this.tab) return;
    this.tab = tab;
    writeTab(tab);
    this.syncTabs(true);
    this.load(false);
  }

  /** 탭 상태(aria-selected·tabindex·active)와 패널 보이기를 맞춘다. animate 면 바뀌는 두 패널이 교차한다. */
  syncTabs(animate) {
    const order = POPULAR_TABS.map(([id]) => id);
    const next = this.panels[this.tab];
    // 나가는 중(leaving, 340ms)인 패널은 지금 탭이 아니다 — 교차 중에 다시 맞추면 예전엔 그 패널을 prev 로 잡아 지금 탭의 스크롤을
    // 나가는 탭 자리에 적고 지금 탭을 옛 값으로 되돌렸다(41차 M-01). 남은 leaving 패널은 아래 정리에서 바로 숨긴다.
    const prev = Object.values(this.panels).find((x) => x !== next && !x.hidden && !x.classList.contains('leaving'));
    // 지금 스크롤은 스크롤 이벤트가 기록한 값 — 여기서 scrollTop 을 읽으면 앞선 변경(누른 탭의 초점 등)으로 더러워진 스타일·레이아웃을
    // 그 자리에서 당겼다(35차 R01, 시작 때는 perf P01).
    // 경로로 바꿀 때(show — 팔레트·딥링크·홈 '전체 보기', 바로 바꾸는 길)는 실제 값을 읽는다 — 스크롤을 바꾼 바로 뒤(스크롤 이벤트 전)에
    // 옮겨 오면 기록값이 낡아 그 탭 자리를 잃었다(popular-clips P11). 나가는 패널이 있을 때만(시작 때는 없다) 읽고, 드문 이동이다.
    const top = prev && !animate && !this.root.hidden ? this.root.scrollTop : this.scrollY;
    for (const b of this.tabs.querySelectorAll('[role="tab"]')) {
      const on = b.dataset.tab === this.tab;
      b.id = `pop-tab-${b.dataset.tab}`;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
      b.setAttribute('aria-controls', `pop-panel-${b.dataset.tab}`);
      b.tabIndex = on ? 0 : -1;
    }
    this.root.dataset.popTab = this.tab;
    const sub = this.root.querySelector('.page-subtitle');
    if (sub) sub.textContent = this.tab === 'clips' ? clipsSubtitle(this.clipFilter, this.clipOrder) : popularSubtitle(this.sort, this.category);
    clearTimeout(this.leaveTimer);
    this.leaveSettle = null; // 남은 패널은 아래에서 바로 정리한다 — 앞 전환의 정리가 나중에 지금 패널을 숨기지 않게
    // 스크롤은 화면(.page)이 하므로 탭마다 따로 기억해 되돌린다. 나가는 패널 안에 초점이 있으면 고른 탭으로 옮긴다(inert·숨김에 body 로 떨어지지 않게).
    if (prev) {
      this.scrolls[prev.dataset.panel] = top;
      if (prev.contains(document.activeElement)) this.tabs.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true });
    }
    for (const x of Object.values(this.panels)) {
      if (x !== next && x !== prev) { x.hidden = true; x.classList.remove('entering', 'leaving'); x.inert = false; }
    }
    // 나가던 패널로 곧바로 되돌아오면(200~340ms 안 왕복) 애니메이션이 처음부터 다시 돌아 깜빡였다 — 이때는 바로 바꾼다(감사 0230-js01)
    if (!prev || !animate || motionReduced() || this.root.hidden || next.classList.contains('leaving')) {
      if (prev) { prev.hidden = true; prev.classList.remove('entering', 'leaving'); prev.inert = false; }
      next.classList.remove('entering', 'leaving');
      next.inert = false;
      next.hidden = false;
      if (prev) {
        this.root.scrollTop = this.scrolls[this.tab] || 0;
        // 스크롤 이벤트는 다음 프레임에 온다 — 그 전에 다시 탭을 바꿔도 이 탭의 자리를 적게 지금 값으로(36차 R01)
        if (!this.root.hidden) this.scrollY = this.scrolls[this.tab] || 0;
      }
      return;
    }
    // 오른쪽 탭으로 가면 새 패널이 오른쪽에서, 왼쪽이면 왼쪽에서. 나가는 패널은 반대로 비켜나며 흐려진다.
    const dir = order.indexOf(this.tab) > order.indexOf(prev.dataset.panel) ? 1 : -1;
    this.root.style.setProperty('--pop-dir', String(dir));
    prev.inert = true;
    prev.classList.remove('entering');
    prev.classList.add('leaving');
    next.inert = false;
    // 들어오는 모션을 처음부터 — 숨었던 패널은 보이는 순간 새로 돌고, 나가던 패널(leaving)은 애니메이션 이름이 바뀌어 새로 돈다.
    // 이미 들어오는 중인 패널일 때만 class 를 뗐다 다는 사이에 레이아웃을 당긴다. 예전엔 늘 offsetWidth 를 읽어, 막 보인 패널
    // (방송 탭 카드 60장)의 레이아웃·스타일을 그 자리에서 한 번 더 했다(35차 R01, 서버 Chromium 탭 전환마다 50~400ms).
    const restart = !next.hidden && next.classList.contains('entering');
    // [55차 D] no-enter(목록 등장 생략)는 목록을 실제로 갈아 끼우는 쪽(loadClips·swapContent)이 정한다 — 여기서 떼면 보존한
    //   격자·카드가 패널 진입과 함께 다시 떠올랐다
    next.classList.remove('leaving');
    next.hidden = false;
    if (restart) { next.classList.remove('entering'); void next.offsetWidth; }
    next.classList.add('entering');
    this.restoreScroll(this.scrolls[this.tab] || 0);
    const settle = () => {
      if (this.leaveSettle === settle) this.leaveSettle = null;
      prev.hidden = true;
      prev.inert = false;
      prev.classList.remove('leaving');
      next.classList.remove('entering');
    };
    this.leaveSettle = settle;
    this.leaveTimer = setTimeout(settle, 340);
  }

  /** 교차 중인 탭 전환을 바로 끝낸다 — 모션을 줄이면 CSS 가 퇴장 효과를 떼어(animation: none) 투명해졌던 앞 패널이 340ms 타이머까지
   *  새 패널과 같은 자리에 다시 겹쳐 보였다(42차 C-0105-02). */
  settleTabs() {
    const settle = this.leaveSettle;
    if (!settle) return;
    clearTimeout(this.leaveTimer);
    settle();
  }

  /**
   * 탭을 눌러 바꿀 때 기억한 스크롤로 — 레이아웃 뒤·그리기 전에 쓴다(같은 프레임이라 보이는 모습은 같다). 바로 쓰면 막 보인 패널을
   * 그 자리에서 레이아웃했다. 숨은 화면이면 예전처럼 바로 쓴다(레이아웃이 없어 당길 것도 없다).
   */
  restoreScroll(top) {
    if (this.root.hidden) { this.root.scrollTop = top; return; }
    // 되돌릴 자리를 지금 스크롤로 적어 둔다 — 스크롤 이벤트는 쓴 다음 프레임에야 와서, 그 전에(무거운 프레임 사이의 클릭) 다시
    // 탭을 바꾸면 이 탭에 앞 탭의 스크롤을 적었다(36차 R01). 예전 코드는 바로 써서 그때 읽으면 이 값이었다(홈 setView 와 같다).
    this.scrollY = top;
    this.pendingTop = top;
    const tab = this.tab;
    afterLayout(this.root, () => {
      // [56차 D] 쓴 뒤로는 실제 자리를 적는다 — 목록이 짧아져 브라우저가 위치를 줄이면(1200 → 150) 그 뒤 스크롤 이벤트까지
      //   요청값으로 적혀, 손대지 않고 떠나면 가 보지 못한 자리를 이 탭에 저장했다. 쓰기 전 이벤트만 요청값으로 거른다.
      if (this.pendingTop === top) this.pendingTop = null;
      if (this.tab !== tab) return;
      this.root.scrollTop = top;
      if (!top) return;
      // 위치가 그대로라 스크롤 이벤트가 오지 않으면 다음 프레임에 한 번 읽는다(0 이 아닌 자리를 되돌릴 때만)
      const seen = this.scrollEvents;
      requestAnimationFrame(() => { if (this.tab === tab && this.scrollEvents === seen && this.pendingTop == null) this.scrollY = this.root.scrollTop; });
    });
  }

  async loadLive(refresh = false) {
    const seq = ++this.seq.live;
    const panel = this.panels.live;
    if (!this.lives.length || (refresh && !refreshVeiled(this.root))) panel.innerHTML = toolbarSkeleton(4, true) + skeletonGrid(12); // [69차] 도구 줄 자리까지
    try {
      const lives = await api.popularLives(this.limit, refresh);
      if (seq !== this.seq.live) return;
      // '더 보기'가 한 줄도 더 받지 못했으면(다음 쪽 요청이 잠깐 실패 — Rust 는 오류 없이 있던 만큼만 준다) 한도를 되돌려
      // 단추를 남긴다. 예전엔 한도만 올라가 '더 보기'가 사라졌고 ⌘R 전에는 다시 나오지 않았다.
      // [54차 D] 다음 쪽 여부를 기다린 뒤에 비운다 — 그사이 탭 왕복으로 새 조회가 시작되면 새 조회가 복구 기준(from)을 이어받는다.
      //   예전엔 먼저 비워, 새 조회는 기준이 없고 이 조회는 순번에서 탈락해 한도만 올라간 채 '더 보기'가 사라졌다.
      const from = this.moreFrom;
      if (from != null && lives.length <= from && lives.length < this.limit) {
        const more = await api.popularHasMore().catch(() => false);
        if (seq !== this.seq.live) return;
        if (more) {
          this.limit = Math.max(POPULAR_PAGE, this.limit - POPULAR_PAGE);
          toast('더 불러오지 못했습니다 — 다시 눌러 주세요', 3000); // [69차] 채널 화면과 같은 문구·시간
        }
      }
      this.moreFrom = null;
      const moveMoreFocus = this.moreFocusKb && from != null && lives.length > from;
      this.moreFocusKb = false;
      this.lives = lives;
      this.loadedAt = Date.now();
      // '팔로우 제외'면 팔로우 목록도 새로 — 그새 팔로우한 채널도 빠지게(앱이 받아 둔 목록을 함께 쓴다).
      if (this.pfilters.followed) { await this.loadFollowedIds(); if (seq !== this.seq.live) return; }
      this.render();
      if (moveMoreFocus && (!document.activeElement || document.activeElement === document.body || document.activeElement.hasAttribute('data-more'))) {
        const cards = this.panels.live.querySelectorAll('.grid > .card .card-open');
        (cards[from] || this.panels.live.querySelector('[data-more]') || cards[cards.length - 1])?.focus({ preventScroll: true });
      }
    } catch (e) {
      if (seq !== this.seq.live) return;
      // '더 보기'가 실패했으면 한도도 되돌려 단추를 남긴다(다시 누르면 같은 쪽을 받는다)
      if (this.moreFrom != null) this.limit = Math.max(POPULAR_PAGE, this.limit - POPULAR_PAGE);
      this.moreFrom = null;
      this.moreFocusKb = false;
      // [76차] 글자도 되돌린다 — 실패하면 단추가 '불러오는 중…'인 채 멈춰 있었다
      const moreBtn = panel.querySelector('[data-more][aria-busy]');
      if (moreBtn) { moreBtn.removeAttribute('aria-busy'); moreBtn.textContent = '더 보기'; }
      // 보이던 목록이 있으면 그대로 두고 알리기만 한다(팔로잉 화면과 같은 규칙) — 예전엔 자동 새로고침·⌘R·'더 보기' 한 번이
      // 잠깐 실패해도 격자 전체가 '불러오지 못했습니다'로 바뀌었다. 덮개 아래 스켈레톤을 그렸으면 지난 목록으로 되돌린다.
      if (this.lives.length) {
        // 도구 줄이 스켈레톤(.sk-toolbar)이면 지난 목록으로 — 예전엔 스켈레톤도 .list-toolbar 라 되돌리지 못했다
        if (!panel.querySelector(':scope > [data-pop-bar]')) this.render();
        toast(`방송 목록을 새로 불러오지 못해 지난 목록을 보입니다 — ${friendlyError(e)}`, 3200);
      } else panel.innerHTML = errorState('방송 목록을 불러오지 못했습니다', e);
    }
  }

  /** '팔로우 제외'·'19 제외' 켜고 끄기 — 팔로우 목록은 처음 켤 때 받는다(앱이 이미 받아 둔 목록을 함께 쓴다). */
  async togglePopFilter(key) {
    if (key !== 'followed' && key !== 'adult') return;
    this.pfilters = { ...this.pfilters, [key]: !this.pfilters[key] };
    try { localStorage.setItem(POP_FILTER_KEY, JSON.stringify(this.pfilters)); } catch { /* 이번 실행만 */ }
    if (key === 'followed' && this.pfilters.followed) await this.loadFollowedIds();
    this.render();
  }

  async loadFollowedIds() {
    // [68차] 로그아웃이면 받지 않는다 — following_lives 는 로그인이 없으면 늘 실패해, 칩은 켜진 모양인데 아무것도 거르지 않고
    //   정렬·카테고리를 누를 때마다(render 마다) 실패할 요청을 다시 보냈다. 실패도 1분은 다시 묻지 않는다.
    if (!this.isLoggedIn()) { this.followedIds = null; return; }
    if (this.followedFailedAt && Date.now() - this.followedFailedAt < 60_000) return;
    try {
      const list = await api.followingLives();
      this.followedIds = new Set((list || []).map((l) => l.channelId));
      this.followedAt = Date.now();
      this.followedFailedAt = 0;
    // [74차] 다시 받기에 실패하면 지난 목록을 그대로 쓴다 — 예전엔 버려서, 칩은 켜진 채 팔로우 채널이 다시 섞여 나왔다
    } catch { if (!this.followedAt) this.followedIds = null; this.followedFailedAt = Date.now(); }
  }

  arranged() {
    return arrangeLives(this.lives, {
      sort: this.sort,
      category: this.category,
      excludeIds: this.pfilters.followed ? this.followedIds : null,
      hideAdult: this.pfilters.adult,
      query: this.pquery,
    });
  }

  /** 결과 칸 — 방송이 있으면 격자(채널별로 맞춘다, live-grid.js), 없으면 빈 안내 HTML. */
  resultsPart(list) {
    if (list.length) return (have) => gridPart(have, list, liveCard);
    // [64차] '팔로우 제외'·'19 제외'가 다 가렸으면 카테고리를 골랐어도 거르기를 알린다(카테고리 화면과 같은 규칙) — 예전엔
    //   카테고리 칩이 먼저라 방송이 있는데도 "지금 'X' 방송이 없습니다"로 보였다
    const hidden = (this.pfilters.followed || this.pfilters.adult) && arrangeLives(this.lives, { category: this.category }).length > 0;
    // [69차] 카테고리만 골라 비었으면 푸는 단추(팔로잉 화면과 같게) — 예전엔 안내만 있고 나갈 길이 없었다
    const act = this.category && !this.pquery.trim() && !hidden ? '<button class="btn" data-cat="">카테고리 필터 풀기</button>' : '';
    // 거른 것도 찾은 것도 없는데 비었으면 — 홈·라이브 화면의 빈 구역과 같은 안내와 단추
    if (!this.pquery.trim() && !hidden && !this.category) return emptyState('지금 볼 수 있는 방송이 없습니다', '잠시 뒤 다시 확인해 주세요', '<button class="btn" data-retry>다시 확인</button>');
    return emptyState('조건에 맞는 방송이 없습니다', this.pquery.trim() ? `'${this.pquery.trim()}'이(가) 들어간 방송이 없습니다` : hidden ? '거르기를 풀면 더 볼 수 있습니다' : `지금 '${this.category}' 방송이 없습니다`, act);
  }

  /** 찾기 낱말만 바뀌었을 때 — 도구 줄(입력 칸 초점)은 두고 결과 칸·개수만 맞춘다. */
  renderResults() {
    const panel = this.panels.live;
    if (!panel.querySelector(':scope > .list-toolbar[data-pop-bar]')) { this.render(); return; }
    const list = this.arranged();
    // [메뉴 2차] 도구 줄 끝의 결과 수도 찾기 낱말을 따른다(입력 칸은 그대로 두고 글자만)
    const count = panel.querySelector(':scope > .list-toolbar .list-count');
    const countText = popularCountText(list.length, this.lives.length);
    setPartText(count, countText);
    panel.classList.add('no-enter'); // 글자마다 카드 등장 모션이 다시 돌지 않게
    // 결과 칸만 — 같은 채널의 카드는 그대로 두고(호버 미리보기·초점) 빠진 것·새 것만 고친다. 결과가 같으면 아무것도 쓰지 않는다.
    this.patchPanel(list, false);
  }

  /** 방송 탭 패널을 조각마다 맞춘다. 내려 본 목록은 보던 자리를 지키고(a11y.js keepScrollTop), 맨 위거나 보이지 않으면 재지 않는다. */
  patchPanel(list, bar = true) {
    const panel = this.panels.live;
    const paint = () => keepListFocus(panel, () => patchParts(panel, this.panelParts(list, bar)));
    if (this.scrollY > 0 && this.tab === 'live' && !this.root.hidden) keepScrollTop(this.root, panel.children, paint); else paint();
  }

  /**
   * 방송 탭 패널의 조각 — 도구 줄·결과 칸·더 보기. bar 가 거짓이면 도구 줄은 그대로 둔다(찾기 글자).
   * 도구 줄도 조각마다 맞춰, 찾기 칸은 갈지 않는다(입력 중 한글 조합·글자 자리가 그대로).
   */
  panelParts(list, bar = true) {
    const cats = bar ? categoryChipGroups(this.lives, this.category, 14) : null;
    const keep = (have) => have; // 도구 줄 — 찾기 글자만 바뀌었을 때는 손대지 않는다
    const toolbar = bar ? (have) => {
      const el = have || htmlEl('<div class="list-toolbar" data-pop-bar></div>');
      patchParts(el, [
        ['sort', sortSegment(this.sort)],
        // 찾기 칸은 한 번 만들고 그대로 둔다 — 값은 입력이 정한다(this.pquery 는 입력에서 온다)
        ['find', (cur) => cur || htmlEl(`<input type="search" class="follow-find" data-pquery placeholder="제목·채널 찾기" value="${esc(this.pquery)}" aria-label="방송 제목·채널 찾기">`)],
        ['followed', this.isLoggedIn()
          ? `<button class="chip${this.pfilters.followed ? ' active' : ''}" data-pfilter="followed" aria-pressed="${Boolean(this.pfilters.followed)}" title="팔로우한 채널은 팔로잉에서 따로 볼 수 있습니다">팔로우 제외</button>`
          : '<button class="chip" data-pfilter="followed" aria-pressed="false" disabled title="로그인하면 팔로우한 채널을 뺄 수 있습니다">팔로우 제외</button>'],
        ['adult', `<button class="chip${this.pfilters.adult ? ' active' : ''}" data-pfilter="adult" aria-pressed="${Boolean(this.pfilters.adult)}">19 제외</button>`],
        ['meta', listMeta(popularCountText(list.length, this.lives.length), freshnessText(this.loadedAt))],
        ['chips', `<div class="chips" role="group" aria-label="카테고리 필터">
          <button class="chip${this.category === '' ? ' active' : ''}" data-cat="">전체 <span class="chip-count">${this.lives.length}</span></button>
          ${categoryChipsHtml(cats, this.category)}
        </div>`],
      ]);
      return el;
    } : keep;
    return [
      ['toolbar', toolbar],
      ['results', this.resultsPart(list)],
      ['more', this.lives.length >= this.limit && this.limit < POPULAR_MAX ? '<button class="btn load-more" data-more>더 보기</button>' : ''],
    ];
  }

  render() {
    // '팔로우 제외'를 켠 채 시작했으면 팔로우 목록을 한 번 받아 다시 그린다(받지 못하면 거르지 않고 그대로).
    // [73차] 1분 넘은 목록도 새로 받는다 — 예전엔 처음 받은 목록을 로그아웃 전까지 썼다(그사이 방송을 켠 팔로우 채널이 빠지지 않았다).
    if (this.pfilters.followed && (!this.followedIds || Date.now() - (this.followedAt || 0) > 60_000) && !this.followedLoading && this.isLoggedIn()
      && !(this.followedFailedAt && Date.now() - this.followedFailedAt < 60_000)) {
      this.followedLoading = true;
      this.loadFollowedIds().then(() => { if (this.followedIds) this.render(); }).finally(() => { this.followedLoading = false; });
    }
    const list = this.arranged();
    // 머리 설명도 지금 정렬·필터를 따른다(예전엔 '최근 시작'을 골라도 '시청자 많은 순'으로 남았다)
    const sub = this.root.querySelector('.page-subtitle');
    if (sub && this.tab === 'live') sub.textContent = popularSubtitle(this.sort, this.category);
    const panel = this.panels.live;
    // [1.0] 조각마다 맞춘다 — 예전엔 1분 자동 갱신·정렬·칩마다 패널을 통째로(카드 60~300장) 다시 만들어 호버 미리보기가 끊기고
    //   찾기 칸이 갈렸다. 같은 채널 카드·같은 도구 단추는 그대로 두고 바뀐 칸만 고친다.
    // '더 보기'를 받는 중이던 단추(불러오는 중…)는 글자를 되돌린다 — 같은 단추를 그대로 두므로(초점도 그대로) 손으로 바꾼 것을 푼다.
    const busy = panel.querySelector(':scope > [data-more][aria-busy]');
    if (busy) { busy.removeAttribute('aria-busy'); busy.textContent = '더 보기'; }
    settleEnter(panel);
    this.patchPanel(list);
  }

  /** 인기 클립 — 같은 기간·정렬은 잠깐 기억한다(탭을 오가거나 보관함·홈에서 들어와도 다시 받지 않게). */
  fetchClips(refresh) {
    const key = `${this.clipFilter}:${this.clipOrder}`;
    const hit = this.clipCache.get(key);
    if (!refresh && hit && Date.now() - hit.at < CLIP_CACHE_MS) return hit.promise;
    const promise = api.popularClips(this.clipFilter, this.clipOrder, Boolean(refresh));
    this.clipCache.set(key, { at: Date.now(), promise });
    promise.catch(() => { if (this.clipCache.get(key)?.promise === promise) this.clipCache.delete(key); });
    return promise;
  }

  async loadClips(refresh = false) {
    const seq = ++this.seq.clips;
    const panel = this.panels.clips;
    const sub = this.root.querySelector('.page-subtitle');
    if (sub && this.tab === 'clips') sub.textContent = clipsSubtitle(this.clipFilter, this.clipOrder);
    const key = `${this.clipFilter}:${this.clipOrder}`;
    const veiled = refresh && refreshVeiled(this.root);
    // 처음·기간/정렬을 바꿀 때는 도구 줄은 두고 격자 자리에 스켈레톤. 같은 목록 새로고침(덮개)이면 보던 목록을 그대로 둔다.
    // [55차 D] 같은 기간·정렬을 다시 받을 때(연결 복구 등 덮개 없는 새로고침 포함)는 격자를 둔다 — 스켈레톤으로 바꿨다가 실패하면
    //   지난 목록을 새로 만들며 카드가 다시 떠올랐다
    if (!veiled && (this.clipsKey !== key || !this.clips)) {
      panel.classList.remove('no-enter');
      // 기간·정렬 단추를 키보드로 눌렀으면 다시 그린 도구 줄의 같은 단추로 초점을 옮긴다(아래 두 번도 같다)
      keepListFocus(panel, () => { panel.innerHTML = `${this.clipToolbar()}<div class="pop-clip-body">${clipSkeleton()}</div>`; });
    }
    try {
      const list = await this.fetchClips(refresh);
      if (seq !== this.seq.clips) return;
      this.clips = list;
      this.clipsKey = key;
      this.clipsAt = Date.now();
      keepListFocus(panel, () => swapContent(panel, this.clipsHtml(list)));
    } catch (e) {
      if (seq !== this.seq.clips) return;
      // 같은 기간·정렬의 목록을 보이던 중이면 그대로 두고 알리기만 한다(방송 탭·팔로잉과 같은 규칙) — 예전엔 ⌘R 한 번이 잠깐
      // 실패해도 격자 전체가 오류 화면으로 바뀌었다(40차 T-R04). 스켈레톤을 그렸으면 지난 목록으로 되돌린다.
      if (this.clips && this.clipsKey === key) {
        keepListFocus(panel, () => swapContent(panel, this.clipsHtml(this.clips)));
        toast(`클립을 새로 불러오지 못해 지난 목록을 보입니다 — ${friendlyError(e)}`, 3200);
      } else if (this.tab === 'clips') keepListFocus(panel, () => { panel.innerHTML = `${this.clipToolbar()}<div class="pop-clip-body">${errorState('클립을 불러오지 못했습니다', e)}</div>`; });
      // [55차 D] 다른 탭으로 떠난(퇴장 중) 패널에는 오류 화면을 끼우지 않는다 — 돌아오면 목록이 없어 다시 받는다
    }
  }

  clipsHtml(list) {
    return `${this.clipToolbar(list.length)}<div class="pop-clip-body">${list.length
      ? `<div class="grid clip-grid pop-clip-grid">${list.map(clipCard).join('')}</div>`
      : emptyState('클립이 없습니다', this.clipFilter === 'WITHIN_1_DAY' ? '기간을 7일로 넓히면 더 많은 클립을 볼 수 있습니다' : '잠시 뒤 다시 확인해 주세요')}</div>`;
  }

  clipToolbar(count = null) {
    const seg = (list, cur, attr, label) => `<div class="segmented" role="group" aria-label="${label}">${list.map(([v, l]) => `<button class="seg${v === cur ? ' active' : ''}" ${attr}="${v}" aria-pressed="${v === cur}">${l}</button>`).join('')}</div>`;
    // [메뉴 2차] 받은 목록이 지금 기간·정렬의 것이면 개수를 함께(받는 중·오류면 갱신 시각만)
    const key = `${this.clipFilter}:${this.clipOrder}`;
    const n = count ?? (this.clips && this.clipsKey === key ? this.clips.length : null);
    return `<div class="list-toolbar pop-clip-toolbar">${seg(CLIP_FILTERS, this.clipFilter, 'data-clip-filter', '기간')}${seg(CLIP_ORDERS, this.clipOrder, 'data-clip-order', '정렬')}${listMeta(n == null ? '' : `클립 ${n.toLocaleString('ko-KR')}개`, freshnessText(this.clipsAt))}</div>`;
  }
}
