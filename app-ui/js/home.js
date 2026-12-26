// 홈 — 라이브 탐색과 시청 리포트를 한 화면에 모은다.
// 첫 화면은 내 것이 먼저다: 방송 중인 팔로잉(맨 앞 채널이 가장 큰 모자이크) → 최근 시청·나의 시청 → 지금 뜨는 방송 → 발견 → 클립.
// 로그인하지 않았으면 지금 뜨는 방송이 맨 앞이다. 같은 방송은 한 번만 나온다(팔로잉·뜨는 방송·발견 격자가 서로 겹치지 않는다).
// 그리기 조각은 home-parts.js, 뒤에 번지는 빛은 home-ambient.js, 팔로잉 모자이크는 live-following.js 가 맡는다.
import { api } from './api.js';
import { icons, toast } from './dom.js';
import { lacksThumbs, THUMB_FILL_DELAY_MS, THUMB_FILL_TRIES, errorState, sectionEmpty, sectionNotice, freshnessText, friendlyError, recentChannels, recentState, keepListFocus, liveFirst } from './cards.js';
import { clipCard } from './channel.js';
import { continueCard } from './media.js';
import { motionReduced } from './motion.js';
import { withRefreshVeil, refreshVeiled } from './refresh-veil.js';
import { LiveFollowingStrip, liveFollowingSkeleton } from './live-following.js';
import { isNewLive } from './following-seen.js';
import { syncTabs, bindTabKeys, afterLayout, watchEdges, keepScrollLeft, keepScrollTop } from './a11y.js';
import { patchLiveGrid } from './live-grid.js';
import { newAwareCard } from './pages-following.js';
import { paintAmbient } from './home-ambient.js';
import {
  greeting, dateLabel, seeAll, sectionHead, rowHead, shelfNav, loginBanner, heroCard, rankItem, HERO_PATCH, RANK_PATCH,
  recentShelf, recentItem, RECENT_PATCH, recapHtml, recapSkeleton, categoryChips, categoryChip, CHIP_PATCH, heroSkeleton, discoverSkeleton, homeSkeleton,
} from './home-parts.js';

export { homeSkeleton } from './home-parts.js';

/** 지금 뜨는 방송 — 큰 카드 하나와 순위 목록 다섯 줄. */
const HERO_SIZE = 6;
// 50 — 사이드바·추가 서랍·검색 첫 화면과 같은 크기라야 api.js 가 같은 요청으로 합친다(48 이면 따로 갔다).
const POPULAR_SIZE = 50;
const POPULAR_GRID = 36;
const GRID_STEP = 12; // 발견 격자는 12개씩 펼친다 — 첫 화면이 끝없이 길어지지 않게
/** 처음 열 때 이만큼 기다려도 다 오지 않으면 온 구역부터 그린다(라이브 메뉴와 같은 값) — 예전엔 가장 느린 요청 하나가 홈 전체를 스켈레톤에 묶었다. */
const PARTIAL_AFTER_MS = 1200;
const PENDING = { status: 'pending' };
const fulfilled = (value) => ({ status: 'fulfilled', value });
const ALL = '';

const byViewers = (a, b) => (b.viewerCount || 0) - (a.viewerCount || 0);
const uniqueLives = (lives) => [...new Map(lives.map((live) => [live.channelId, live])).values()];

/**
 * 시작 로딩 화면(#splash)이 아직 홈을 덮고 있나 — 그 뒤에서 그린 첫 홈은 등장 모션을 걸지 않는다(no-enter). 가려진 채 카드마다
 * 합성 층을 만들었다 지우고, 로딩 화면이 걷히는 프레임(앱 전체가 떠오르는 app-in)과 겹쳐 시작 직후 긴 프레임(41차 실측 최대 201ms)에 더해졌다.
 */
function behindSplash() {
  const splash = document.getElementById('splash');
  return Boolean(splash && !splash.classList.contains('leaving'));
}

// [55차 D] 따로 받는 나의 시청의 자리(.recap-sk)는 '첫 그리기'로 치지 않는다 — 리포트가 늦으면 이미 보던 카드가 다시 떠올랐다
const HOME_LOADING_SEL = '.sk:not(.recap-sk), .ip-skeleton, .empty.loading';

/** 방송&클립 '19 제외'를 켰는가(pages-popular.js POP_FILTER_KEY 와 같은 키). */
function adultHidden() {
  try { return Boolean((JSON.parse(localStorage.getItem('cview.popular.filters') || '{}') || {}).adult); } catch { return false; }
}

// ── 화면 ──────────────────────────────────────────────

export class HomePage {
  constructor(root, { isLoggedIn, getAuth = () => null }) {
    this.root = root;
    this.body = root.querySelector('.page-body');
    this.greet = root.querySelector('.home-greeting');
    this.date = root.querySelector('.home-date');
    this.now = root.querySelector('.home-now');
    this.ambient = root.querySelector('.home-ambient');
    this.fresh = root.querySelector('.home-fresh');
    this.isLoggedIn = isLoggedIn;
    this.getAuth = getAuth;
    this.acceptsParams = true;
    this.view = 'live';
    this.viewScroll = { live: 0, report: 0 };
    // 그릇(레일·칩·최근 본 채널·리포트 카드) → 그린 HTML — 같은 내용이면 다시 그리지 않는다. 그릇을 키로 약하게 쥐어, 떨어진
    // 옛 트리를 붙잡지 않는다(PR #217 리뷰).
    this.railHtml = new WeakMap();
    this.shelfLeft = new WeakMap(); // 선반별 마지막 가로 넘김 위치(fitHomeShelf)
    this.shelfPending = new WeakSet(); // 넘김 뒤 재기를 기다리는 선반
    // 지금 스크롤 — 스크롤할 때 적어 둔다. 보기를 바꿀 때 scrollTop 을 읽으면 막 보인 홈 전체(곧 숨길 보기까지)의 레이아웃을
    // 한 번 더 당겼다(다른 메뉴 → 시청 리포트 약 39ms, 33차 R01). 숨겼다 보이면 WebKit 은 자리를 잃어 떠날 때 값(leftTop)으로 되돌린다.
    // (scroll 이벤트는 다음 프레임에 온다 — 스크롤을 바꾼 같은 작업 안에서 보기를 바꾸면 바꾸기 전 자리를 기억한다. 사람의 입력으로는 생기지 않는다.)
    this.scrollY = 0;
    this.leftTop = 0;
    root.addEventListener('scroll', () => { this.scrollY = root.scrollTop; }, { passive: true });
    this.panels = root.querySelector('.home-panels');
    this.liveView = root.querySelector('.home-live-view');
    this.viewTabs = root.querySelector('.home-tabs');
    bindTabKeys(this.viewTabs);
    this.viewTabs.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-tab]');
      if (tab) goHome({ view: tab.dataset.tab });
    });
    this.seq = 0;
    this.category = ALL;
    this.gridLimit = GRID_STEP;
    this.popular = [];
    this.hero = [];
    this.favorites = [];
    // 맨 위 "방송 중인 팔로잉" — 홈을 다시 그려도 이 요소는 옮겨 붙인다(정렬·펼침·초점 유지, 같은 칸은 다시 그리지 않음).
    this.liveStrip = new LiveFollowingStrip();
    this.liveStrip.onFront = () => this.paintGlow();
    this.liveStrip.keep = (paint) => this.keepPlace(paint);
    // 홈을 떠나면(단축키·메뉴로 다른 화면 — 포인터는 그대로) 보던 자리를 적고 미리보기 카드를 닫는다. 남으면 숨은 홈의 카드가 다음 화면의 첫 Esc 를 삼켰다.
    new MutationObserver(() => { if (root.hidden) { this.leftTop = this.scrollY; this.liveStrip.onHidden(); this.reportPage?.hideTip(); } })
      .observe(root, { attributes: true, attributeFilter: ['hidden'] });
    // 첫 내용이 그려지면 풀린다 — 시작 로딩 화면이 이걸 기다렸다가 걷힌다(app.js).
    this.firstRender = new Promise((resolve) => { this.resolveFirstRender = resolve; });

    root.querySelector('[data-action="refresh"]').addEventListener('click', () => withRefreshVeil(root, () => this.show(true)));
    root.querySelector('.home-search').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = e.currentTarget.querySelector('input');
      const q = input.value.trim();
      if (!q) return;
      input.value = '';
      goSearch(q);
    });
    this.body.addEventListener('click', (e) => this.onClick(e));
    // [55차 D] 투명도 줄이기를 풀면(앱 설정·OS) 맨 앞 방송의 빛을 다시 칠한다 — 예전엔 다음 방송으로 바뀌어야 채워졌다
    const repaintAmbient = () => { if (!this.root.hidden) this.paintGlow(); };
    window.addEventListener('cview:transparency-changed', repaintAmbient);
    window.matchMedia?.('(prefers-reduced-transparency: reduce)').addEventListener?.('change', repaintAmbient);
    // 오늘의 인기 클립 선반 — 옆으로 넘기면 그 선반의 오른쪽 끝 흐림만 다시 맞춘다(fitHomeShelf).
    for (const t of ['pointerdown', 'wheel', 'keydown', 'touchstart']) this.body.addEventListener(t, () => { this.shelfInput = true; }, { capture: true, passive: true, once: true });
    this.body.addEventListener('scroll', (e) => {
      if (!e.target.classList) return;
      // [69차] 스크롤 알림은 레이아웃 앞이라 여기서 재면 레이아웃을 당긴다(perf P01) — 그린 뒤(다음 프레임 다음 작업)로 미루고 선반마다 한 번만.
      // 시작할 때 스크롤 맞춤(scroll-snap)이 보내는 스크롤 알림은 넘긴 것이 아니다 — 사용자가 입력한 뒤의 스크롤만 잰다.
      if (e.target.classList.contains('shelf') && this.shelfInput) {
        const shelf = e.target;
        if (this.shelfPending.has(shelf)) return;
        this.shelfPending.add(shelf);
        requestAnimationFrame(() => setTimeout(() => { this.shelfPending.delete(shelf); this.fitHomeShelf(shelf); }, 0));
      }
    }, { capture: true, passive: true });
  }

  attachReport(reportPage) {
    this.reportPage = reportPage;
    this.setView(this.view);
  }

  retry() {
    return this.show({ view: this.view, refresh: true });
  }

  setView(view) {
    const next = view === 'report' && this.reportPage ? 'report' : 'live';
    const changed = this.view !== next;
    if (changed) this.viewScroll[this.view] = this.scrollY;
    this.view = next;
    this.root.dataset.homeView = this.view;
    this.liveView.hidden = this.view !== 'live';
    if (this.reportPage) {
      this.reportPage.root.hidden = this.view !== 'report';
      this.reportPage.hideTip();
    }
    if (this.view !== 'live') this.liveStrip.onHidden();
    syncTabs(this.viewTabs, this.view, this.panels, 'home');
    this.renderGreeting();
    // 되돌릴 스크롤은 레이아웃 뒤·그리기 전에 — 바로 쓰면 새 보기를 그리기 전에 레이아웃을 한 번 더 당겼다. 같은 프레임이라 보이는 모습은 같다.
    // 다른 메뉴에서 같은 보기로 돌아올 때도 — WebKit 은 숨었던 홈을 다시 보일 때 구역(@container)이 빈 채로 한 번 배치해 맨 위로 보냈다.
    const top = changed ? this.viewScroll[this.view] : this.leftTop;
    this.leftTop = 0;
    if (changed || top > 0) {
      const view = this.view;
      this.scrollY = top;
      afterLayout(this.root, () => { if (this.view === view) this.root.scrollTop = top; });
    }
  }

  async show(params = false) {
    const refresh = params === true || Boolean(params && params.refresh);
    this.setView(params && typeof params === 'object' && params.view ? params.view : this.view);
    const seq = ++this.seq;
    if (refresh) this.reportPage?.reportCache.clear();
    if (this.view === 'report') {
      try { await this.reportPage.show(typeof params === 'object' ? params : {}); }
      finally { this.resolveFirstRender(); }
      return;
    }
    const loggedIn = this.isLoggedIn();
    // 로그인했으면 같은 계정일 때만 — 숨은 홈이 55초 안에 로그아웃→다른 계정 로그인을 겪으면 앞 계정 팔로잉을 다시 썼다(40차 T-X08).
    // 둘 다 알 때만 비교한다 — 시작 때는 닉네임 없이 먼저 그려(빈 주인) 서버 확인 뒤 홈을 한 번 더 받아 그렸다(perf P01 강제 레이아웃).
    const nowOwner = (this.getAuth() || {}).nickname || '';
    const sameOwner = !loggedIn || !this.followingOwner || !nowOwner || this.followingOwner === nowOwner;
    if (!refresh && sameOwner && this.loadedLoggedIn === loggedIn && this.loadedAt && Date.now() - this.loadedAt < 55000 && this.renderedHideAdult === adultHidden()) {
      // [54차 D] 바로 앞의 목록 조회(⌘R 등)가 아직 진행 중이면 그 조회를 무효로 만들지 않는다 — 예전엔 자동 갱신·온라인 복구가
      //   순번만 올려, 수동 새로고침 응답(성공·실패 알림 모두)을 버리고 덮개만 걷었다. 보조 영역은 그 조회가 끝나며 채운다.
      if (this.listPending && this.listPending === seq - 1) { this.seq = seq - 1; return; }
      this.loadRails(seq);
      this.loadRecap(seq);
      this.refreshRecent(seq);
      return;
    }
    const owner = nowOwner;
    // 닉네임은 서버 확인 뒤에 온다 — 한쪽을 모르면 같은 계정으로 본다(위 sameOwner 와 같게). 예전엔 첫 갱신이 실패하면 방금 받은
    // 목록도 남의 것으로 보고 버렸다.
    const rawFollow = loggedIn && this.loadedLoggedIn === true && sameOwner ? this.followingRaw : null;
    const drawn = () => Boolean(this.body.querySelector('.home:not([data-skeleton])'));
    // 보던 홈은 비우지 않는다 — 직접 새로고침은 덮개 아래에서, '다시 시도'는 못 받은 구역만 자리(스켈레톤)로 바꾸고 나머지는 둔다.
    //   예전엔 한 구역의 '다시 시도'가 멀쩡한 구역까지 홈 전체를 스켈레톤으로 비웠다.
    if (drawn() && refresh && !refreshVeiled(this.root) && (rawFollow || this.popularRaw)) {
      this.render(loggedIn, !loggedIn ? fulfilled([]) : rawFollow ? fulfilled(rawFollow) : PENDING, this.popularRaw ? fulfilled(this.popularRaw) : PENDING);
    } else if (!drawn() || (refresh && !refreshVeiled(this.root))) {
      // 초점 자리를 기억하고(붙어 있을 때만 — 아니면 앞서 기억한 것을 덮는다) 옛 홈에서 떼어 낸다(옛 트리를 붙잡지 않게).
      if (this.liveStrip.el.isConnected) this.liveStrip.beforeSwap();
      this.liveStrip.detach();
      this.body.innerHTML = homeSkeleton(loggedIn, Boolean(this.reportPage));
      this.liveStrip.watch(this.body.querySelector('.lf-skeleton .lf-grid'));
    }
    // 시작 로딩 화면(app.js)이 단계마다 진행을 보여 줄 수 있게 요청 하나가 끝날 때마다 알린다.
    // [56차 D] 이 조회가 아직 현재일 때만 알린다 — 시작 중 다시 조회하면(로그인 만료) 버려진 앞 조회가 진행률을 올렸다
    const step = (name) => (v) => { if (this.onLoadStep && seq === this.seq) this.onLoadStep(name); return v; };
    const tracked = (name, p) => p.then(step(name), (e) => { step(name)(); throw e; });
    this.listPending = seq;
    if (refresh) this.body.querySelector('[data-home-recap]')?.setAttribute('aria-busy', 'true'); // 곧 새로 받는다(loadRecap)
    // 온 구역부터 — 처음 여는 동안(스켈레톤)만. 보던 홈이 있으면 다 온 뒤 한 번에 고친다(중복 빼기가 두 번 움직이지 않게).
    const got = {};
    let late = false;
    const partial = () => {
      if (!late || seq !== this.seq || this.view !== 'live' || !(got.popular || got.following) || (got.popular && got.following)) return;
      if (!this.body.querySelector('.home[data-skeleton]')) return;
      if (Array.isArray(got.recent?.value)) this.dbRecent = got.recent.value;
      this.render(loggedIn, loggedIn ? got.following || PENDING : fulfilled([]), got.popular || PENDING);
      this.loadRails(seq, refresh);
      this.loadRecap(seq);
    };
    const watch = (name, p) => { p.then((value) => { got[name] = fulfilled(value); }, (reason) => { got[name] = { status: 'rejected', reason }; }).then(partial); return p; };
    clearTimeout(this.partialTimer);
    this.partialTimer = setTimeout(() => { late = true; partial(); }, PARTIAL_AFTER_MS);
    this.onLoadStart?.(loggedIn ? ['following', 'popular', 'recent'] : ['popular', 'recent']);
    let [following, popular, recent, favorites] = await Promise.allSettled([
      loggedIn ? watch('following', tracked('following', api.followingLives(refresh))) : Promise.resolve([]),
      watch('popular', tracked('popular', api.popularLives(POPULAR_SIZE, refresh))),
      watch('recent', tracked('recent', api.recentChannels(8))),
      // 즐겨찾기(로컬 DB) — 맨 위 구역의 추천 순서. 못 받으면 즐겨찾기 없이 그린다.
      loggedIn ? api.favoritesList() : Promise.resolve([]),
    ]);
    if (this.listPending === seq) this.listPending = 0;
    if (seq !== this.seq) return;
    clearTimeout(this.partialTimer);
    // 보이던 홈을 다시 받다 실패하면(자동 갱신·⌘R·60초 뒤 재방문) 지난 목록으로 그린다 — 예전엔 인기 라이브 한 번의 실패로
    // 히어로·발견 격자가 오류 칸으로, 팔로잉 실패로 맨 위 구역이 실패 안내로 바뀌었다. 처음 그릴 때(지난 목록 없음)는 그대로 알린다.
    const stale = [];
    if (popular.status === 'rejected' && this.popularRaw && this.popularRaw.length) {
      stale.push(friendlyError(popular.reason));
      popular = { status: 'fulfilled', value: this.popularRaw };
    }
    if (loggedIn && following.status === 'rejected' && this.followingRaw && this.loadedLoggedIn === true && sameOwner) {
      stale.push(friendlyError(following.reason));
      following = { status: 'fulfilled', value: this.followingRaw };
    }
    if (popular.status === 'fulfilled') this.popularRaw = popular.value || [];
    if (following.status === 'fulfilled' && loggedIn) { this.followingRaw = following.value || []; this.followingOwner = owner; }
    if (!loggedIn) this.followingRaw = null; // 로그아웃 — 앞 계정의 팔로잉을 다음 로그인에 쓰지 않는다
    // 자동 갱신이 이어서 실패하면 처음 한 번만 알린다(라이브 메뉴와 같게) — 직접 새로고침한 것은 늘 알린다
    if (stale.length && (refresh || !this.staleTold)) toast(`홈을 새로 불러오지 못해 지난 목록을 보입니다 — ${stale[0]}`, 3200);
    this.staleTold = stale.length > 0;
    // 최근 시청은 DB(재생할 때 기록)가 원본 — 비어 있으면 예전 localStorage 기록을 쓴다.
    this.dbRecent = recent.status === 'fulfilled' ? recent.value : [];
    if (favorites.status === 'fulfilled' && Array.isArray(favorites.value)) this.favorites = favorites.value;
    if (!stale.length && (popular.status === 'fulfilled' || (loggedIn && following.status === 'fulfilled'))) this.freshAt = Date.now();
    this.render(loggedIn, following, popular);
    this.loadedLoggedIn = loggedIn;
    // 하나라도 실패했으면(지난 목록으로 그렸거나 오류 칸) 재사용 창을 열지 않는다 — 다음 방문·네트워크 복구(refresh 없이 다시
    // 부름, app.js)가 55초를 기다리지 않고 다시 받게.
    const failed = stale.length > 0 || popular.status === 'rejected' || (loggedIn && following.status === 'rejected');
    this.loadedAt = failed ? 0 : Date.now();
    this.resolveFirstRender();
    this.loadRails(seq, refresh);
    this.loadRecap(seq);
    this.fillThumbsLater(refresh, following.status === 'fulfilled' ? following.value : []);
  }

  /**
   * [73차] 받아 둔 홈(55초 안)으로 돌아올 때 '최근 본 채널'만 새로 — 로컬 DB 라 가볍다. 예전엔 라이브를 보고 바로 돌아오면
   *   방금 본 채널이 빠져 있었고 팔로잉 띠의 추천 순서도 옛 목록을 썼다. 바뀌었을 때만 그 칸을 바꾼다.
   */
  async refreshRecent(seq) {
    let list;
    try { list = await api.recentChannels(8); } catch { return; }
    if (seq !== this.seq || !Array.isArray(list)) return;
    const ids = (l) => (l || []).map((r) => r.channelId).join(',');
    if (ids(list) === ids(this.dbRecent)) return;
    this.dbRecent = list;
    // [74차] 팔로잉 띠의 추천 순서도 — 주석은 그렇다고 했지만 띠에 새 목록을 넘기지 않아 옛 순서로 남았다
    if (this.liveStrip?.el?.isConnected) {
      this.liveStrip.update(this.liveStrip.lives, { recent: this.recentList() });
      this.paintGlow(); // 추천 순서가 바뀌어 맨 앞 방송이 달라질 수 있다
    }
    const section = this.body.querySelector('.home-history');
    if (!section) return;
    this.keepPlace(() => this.paintRecent(section));
  }

  /**
   * '최근 시청' 구역의 '최근 본 채널' — 묶음은 그대로 두고 칸만 채널별로 맞춘다(live-grid.js). 시청자 수는 1분마다 바뀌는데, 예전엔 그때마다
   * 줄을 통째로 새로 만들어 옆으로 넘겨 둔 자리가 처음으로 돌아갔다. 이어 보기 선반(loadRails)은 그대로 둔다.
   */
  paintRecent(section) {
    const recent = this.recentList();
    let box = section.querySelector('.home-recent-channels');
    if (!recent.length) box?.remove();
    else {
      if (!box) {
        section.insertAdjacentHTML('beforeend', recentShelf());
        box = section.querySelector('.home-recent-channels');
        watchEdges(box.querySelector('.recent-row')); // 한 줄로 넘치면 넘친 쪽 끝을 흐린다(data-edge)
      }
      const live = this.liveById || new Map();
      const favIds = new Set(this.favorites.map((f) => (f && typeof f === 'object' ? f.channelId : f)));
      const state = this.recentState || recentState(false, true);
      const row = box.querySelector('.recent-row');
      const at = [...row.children].indexOf(document.activeElement);
      keepScrollLeft(row, () => patchLiveGrid(row, liveFirst(recent, live), (r) => recentItem(r, live.get(r.channelId), favIds.has(r.channelId), state), RECENT_PATCH));
      // 초점 든 칸의 채널이 목록에서 빠졌으면 그 자리의 칸으로
      if (at >= 0 && !row.contains(document.activeElement)) row.children[Math.min(at, row.children.length - 1)]?.focus({ preventScroll: true });
    }
    section.hidden = !recent.length && ![...section.querySelectorAll('[data-rail]')].some((r) => !r.hidden);
  }

  /** 최근 시청(DB가 원본, 비면 예전 localStorage) — 홈 '최근 본 채널'과 맨 위 구역 추천 순서가 같은 목록을 쓴다. */
  recentList() {
    return (this.dbRecent && this.dbRecent.length ? this.dbRecent : recentChannels()).slice(0, 8);
  }

  /** 팔로잉 카드에 썸네일이 빈 칸이 남았으면 조금 뒤 다시 불러 채운다(횟수 제한) — FollowingPage 와 같은 규칙. */
  fillThumbsLater(refresh, following) {
    clearTimeout(this.fillTimer);
    if (refresh || !lacksThumbs(following)) this.fillTries = 0;
    if (!lacksThumbs(following) || (this.fillTries || 0) >= THUMB_FILL_TRIES) return;
    this.fillTries = (this.fillTries || 0) + 1;
    // [69차] 홈에서 팔로잉 썸네일을 쓰는 곳은 맨 위 구역(미리 보기 카드)뿐이다 — 그 구역만 고친다. 예전엔 홈 전체를 최대 4번
    //   다시 그려 초점·선반 스크롤·리포트 카드가 1.5초마다 처음으로 돌아갔다.
    this.fillTimer = setTimeout(async () => {
      if (this.root.hidden || this.view !== 'live' || !this.isLoggedIn()) return;
      const lives = await api.followingLives(false).catch(() => null);
      if (!Array.isArray(lives) || this.root.hidden || !this.liveStrip.el.isConnected) return;
      this.followingRaw = lives;
      this.liveStrip.update(uniqueLives(lives).sort(byViewers), { favorites: this.favorites, recent: this.recentList() }); // 그린 때와 같은 추천 순서(최근 본 채널 포함)
      this.paintGlow(); // 비어 있던 맨 앞 썸네일이 왔을 수 있다
      this.fillThumbsLater(false, lives);
    }, THUMB_FILL_DELAY_MS);
  }

  /** 첫 화면에 바로 보이는 그림(히어로·팔로잉 줄·첫 줄 카드)들 — 시작 로딩 화면이 이것들이 그려질 때까지 기다린다. */
  aboveFoldImages() {
    const view = (this.root.closest('.content') || document.documentElement).getBoundingClientRect();
    const limit = view.bottom || window.innerHeight;
    const right = view.right || window.innerWidth;
    // 가로 선반(이어 보기·클립·최근 시청) 안의 그림은 선반의 보이는 폭과도 겹쳐야 한다 — 예전엔 세로만 보아, 선반 오른쪽에 가려진
    // 그림까지 기다려 시작 화면이 그림 상한(1.5초)을 채웠다(39차 R06). 선반 사각형은 선반마다 한 번만 잰다(모두 읽기만, 쓰기 없음).
    const shelves = new Map();
    const clipOf = (img) => {
      const shelf = img.closest('.shelf, .recent-row');
      if (!shelf) return null;
      if (!shelves.has(shelf)) shelves.set(shelf, shelf.getBoundingClientRect());
      return shelves.get(shelf);
    };
    return [...this.body.querySelectorAll('img')].filter((img) => {
      if (!img.getAttribute('src')) return false;
      const r = img.getBoundingClientRect();
      if (!(r.width > 0 && r.top < limit && r.right > view.left && r.left < right)) return false;
      const c = clipOf(img);
      return !c || (r.right > c.left && r.left < c.right);
    });
  }

  /**
   * 첫 화면에 보이는 그림 — IntersectionObserver 첫 알림(레이아웃 뒤)으로 고른다. 사각형을 직접 읽지 않아 강제 레이아웃이 없고,
   * 스크롤 칸·가로 선반의 잘림도 관찰자가 계산한다. 예전(aboveFoldImages)엔 시작 중 프레임 콜백에서 읽어, 같은 프레임의 다른
   * 쓰기 뒤면 그 자리에서 레이아웃을 당겼다(perf P01, 40차).
   */
  aboveFoldImagesAsync(maxMs = 300) {
    const imgs = [...this.body.querySelectorAll('img')].filter((img) => img.getAttribute('src'));
    if (!imgs.length) return Promise.resolve([]);
    if (typeof IntersectionObserver !== 'function') return Promise.resolve(this.aboveFoldImages());
    return new Promise((resolve) => {
      const seen = new Map();
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        io.disconnect();
        resolve(result);
      };
      const io = new IntersectionObserver((entries) => {
        for (const e of entries) seen.set(e.target, e.isIntersecting && e.intersectionRect.width > 0);
        if (seen.size < imgs.length) return;
        done(imgs.filter((img) => seen.get(img)));
      });
      // 가려진 창에서는 교차 알림이 오지 않을 수 있다 — 만료되면 관찰을 풀어 떨어진 img 노드를 붙잡지 않게 한다.
      const timer = setTimeout(() => done(this.aboveFoldImages()), maxMs);
      for (const img of imgs) io.observe(img);
    });
  }

  /** 오늘의 인기 클립 선반 — 오른쪽에 더 볼 카드가 있을 때만 끝을 흐린다(has-more). 재기만 하고 바뀐 때만 쓴다. */
  fitHomeShelf(shelf, measureOnly = false) {
    if (!shelf || !shelf.isConnected) return null;
    const max = shelf.scrollWidth - shelf.clientWidth;
    // 크기 알림에서는 scrollLeft 를 읽지 않는다(Chromium 이 여기서 레이아웃을 당겼다, perf P01) — 넘길 때 적어 둔 값(처음엔 0)을 쓴다.
    if (!measureOnly) this.shelfLeft.set(shelf, shelf.scrollLeft);
    const left = this.shelfLeft.get(shelf) || 0;
    const more = max > 1 && left < max - 1;
    const write = () => {
      if (shelf.classList.contains('has-more') !== more) shelf.classList.toggle('has-more', more);
      const nav = shelf.closest('[data-rail]')?.querySelector('.shelf-nav');
      if (nav && nav.hidden !== !(max > 1)) nav.hidden = !(max > 1);
      // [73차] 끝에 닿은 쪽 단추는 흐리게(검색 선반과 같게, 초점은 남게 aria-disabled) — 예전엔 눌러도 움직이지 않는데 살아 보였다.
      const [prev, next] = nav ? nav.querySelectorAll('[data-shelf]') : [];
      const start = left > 1;
      if (prev && prev.getAttribute('aria-disabled') !== String(!start)) prev.setAttribute('aria-disabled', String(!start));
      if (next && next.getAttribute('aria-disabled') !== String(!more)) next.setAttribute('aria-disabled', String(!more));
    };
    // [69차] 크기 알림에서는 재기만 하고 쓰기는 모든 선반을 잰 뒤에 — 두 선반(이어 보기·인기 클립)이 따로 재고 쓰면
    //   앞 선반의 쓰기 뒤 뒤 선반 재기가 레이아웃을 당겼다(perf P01).
    if (measureOnly) return write;
    write();
    return null;
  }

  /**
   * 홈 가로 줄(이어 보기·인기 클립) 크기 감시 — 관찰자 하나로 모아 한 번의 알림에서 모두 잰 다음 모두 쓴다(precision-pass-33 R01).
   */
  railObserver() {
    return (this.railRO ||= new ResizeObserver((entries) => {
      const writes = entries.map(({ target }) => this.fitHomeShelf(target, true));
      for (const write of writes) write?.();
    }));
  }

  observeShelf(key, shelf) {
    if (!shelf || this[key] === shelf) return;
    this.shelfLeft.delete(shelf);
    const ro = this.railObserver();
    if (this[key]) ro.unobserve(this[key]);
    this[key] = shelf;
    ro.observe(shelf);
  }

  /** 계정 상태가 바뀔 때마다(app-auth.js) — 인사말의 닉네임만 다시 쓰고(요약 줄은 그대로), 받아 둔 팔로잉이 누구 것인지 맞춘다. */
  refreshGreetingName() {
    const auth = this.getAuth();
    const signedIn = Boolean(auth && auth.loggedIn);
    this.greet.textContent = `${signedIn && auth.nickname ? `${auth.nickname}님, ` : ''}${greeting()}`;
    if (!this.followingRaw) return;
    if (signedIn) {
      if (auth.nickname && !this.followingOwner) this.followingOwner = auth.nickname; // 시작 때는 닉네임보다 목록이 먼저 온다
      return;
    }
    // 로그아웃 — 홈을 떠나 있는 동안 다른 계정으로 들어오면, 닉네임을 알기 전까지 앞 계정의 팔로잉이 그대로 보였다
    this.followingRaw = null;
    this.followingOwner = '';
    this.loadedAt = 0;
    if (this.root.hidden) this.body.replaceChildren();
  }

  /** 인사말 아래 한 줄 — 날짜와 지금 방송 중인 팔로잉 요약. 받은 목록이 있을 때만 요약을 붙인다. */
  renderStatus() {
    if (this.date) this.date.textContent = dateLabel();
    if (!this.now) return;
    const lives = this.isLoggedIn() && Array.isArray(this.followingRaw) ? this.followingRaw : null;
    const fresh = lives ? lives.filter((l) => isNewLive(l)).length : 0; // 함수째 넘기면 filter 의 순번이 기준 시각으로 들어가 모두 새 방송이 된다
    const text = !lives ? '' : lives.length ? `팔로잉 ${lives.length}명 방송 중${fresh ? ` · 새로 시작 ${fresh}명` : ''}` : '방송 중인 팔로잉이 없어요';
    if (this.now.textContent !== text) this.now.textContent = text;
  }

  /** 화면 위쪽에 번지는 빛 — 맨 앞 방송(팔로잉 모자이크의 큰 칸, 없으면 지금 뜨는 방송의 큰 카드)의 색. */
  paintGlow() {
    const strip = this.liveStrip;
    const first = this.isLoggedIn() && strip.el.isConnected && strip.order.length ? strip.byId.get(strip.order[0]) : null;
    paintAmbient(this.ambient, first || this.hero[0] || null);
  }

  renderGreeting() {
    this.refreshGreetingName();
    this.renderStatus();
    const at = this.view === 'live' ? freshnessText(this.freshAt) : '';
    if (this.fresh && this.fresh.textContent !== at) this.fresh.textContent = at;
  }

  /**
   * 사이드바 주기 갱신(app.js, 2분마다)이 받은 팔로잉 라이브로 맨 위 구역만 고친다 — 홈 전체를 다시 그리지 않아
   * 깜박이지 않고, 새로 시작한 방송은 나타나고 끝난 방송은 빠진다. 홈을 아직 그리지 않았거나 로그아웃이면 아무것도 않는다.
   * @param {Array} lives @param {Set<string>|Array} [favorites]
   */
  updateLiveFollowing(lives, favorites) {
    // 인사·날짜도 맞춘다(2분마다 오는 갱신) — 예전엔 화면을 옮겨야만 다시 그려, 저녁에 둔 홈이 자정이 지나도 '좋은 저녁이에요'와
    // 어제 날짜를 보였다.
    if (this.greet && this.greet.isConnected) this.renderGreeting();
    if (!this.isLoggedIn() || !Array.isArray(lives) || !this.liveStrip.el.isConnected) return;
    if (favorites) this.favorites = [...favorites];
    this.followingRaw = lives;
    this.liveStrip.update(lives, { favorites: this.favorites });
    this.renderStatus();
    this.paintGlow();
    const followIds = new Set(lives.map((live) => live.channelId));
    if ([...this.hero, ...(this.discover || [])].some((live) => followIds.has(live.channelId))) {
      // 새로 팔로우한 채널이 추천에도 남아 있으면 다음 홈 갱신에서 중복을 걷는다.
      this.loadedAt = 0;
      if (!this.root.hidden && this.view === 'live') this.show(false);
    }
  }

  /**
   * 내려 본 홈은 보던 구역을 제자리에 두고 고친다. 모자이크(2분 갱신)·선반·나의 시청은 저마다 늦게 그려져 그때마다 감싼다 — 안에서 또
   * 부르면(render 안의 모자이크) 바깥 것이 맡는다. 맨 위에 있으면 재지 않는다(자동 갱신마다 배치를 당기지 않게).
   */
  keepPlace(paint) {
    if (this.keeping || !(this.scrollY > 0) || this.root.hidden || this.view !== 'live') { paint(); return; }
    this.keeping = true;
    try { keepScrollTop(this.root, this.body.querySelectorAll('.home > *, .home > * > :not(.lf-peek)'), paint); } finally { this.keeping = false; }
  }

  render(loggedIn, followingRes, popularRes) {
    this.renderGreeting();
    this.keepPlace(() => this.draw(loggedIn, followingRes, popularRes));
    this.paintGlow();
  }

  draw(loggedIn, followingRes, popularRes) {
    const following = followingRes.status === 'fulfilled' ? uniqueLives(followingRes.value || []).sort(byViewers) : [];
    const popular = popularRes.status === 'fulfilled' ? uniqueLives(popularRes.value || []).sort(byViewers) : [];
    this.popular = popular;

    const followIds = new Set(following.map((l) => l.channelId));
    // 팔로잉은 맨 위 모자이크에 한 번만. 지금 뜨는 방송과 발견 격자는 팔로우 밖의 인기 방송으로 채운다.
    // [68차] 방송&클립의 '19 제외'(기억)를 홈 추천·발견에도 — 예전엔 그 설정을 켜도 홈 첫 화면 추천에 19 방송이 떴다
    const hideAdult = adultHidden();
    this.renderedHideAdult = hideAdult; // [69차] 다른 화면에서 '19 제외'를 바꾸고 55초 안에 돌아와도 다시 그린다
    const recommendable = popular.filter((live) => !followIds.has(live.channelId) && !(hideAdult && live.adult));
    this.hero = recommendable.slice(0, HERO_SIZE);
    this.heroSub = loggedIn ? '팔로우하지 않은 채널 중 시청자가 많은 순' : '시청자가 많은 순';

    const liveById = new Map([...popular, ...following].map((l) => [l.channelId, l]));
    this.liveById = liveById; // [73차] 받아 둔 목록으로 다시 볼 때 '최근 본 채널'만 고쳐 그리는 데 쓴다(refreshRecent)
    const lists = loggedIn ? [followingRes, popularRes] : [popularRes];
    this.recentState = recentState(lists.some((r) => r.status === 'rejected'), lists.every((r) => r.status === 'fulfilled'));
    const recent = this.recentList();

    let html = '<div class="home">';
    const noFollow = loggedIn && followingRes.status === 'rejected';
    // 방송 목록이 하나도 없으면 실패 안내도 하나만 — 예전엔 같은 일을 하는 '다시 시도'가 둘 나왔다
    const nothing = popularRes.status === 'rejected' && (!loggedIn || noFollow);
    if (!loggedIn) html += loginBanner();
    else if (followingRes.status === 'pending') html += liveFollowingSkeleton();
    else if (noFollow) {
      // 구역 제목은 남기고 그 자리에 안내 + 다시 시도(app.js 가 홈을 다시 불러온다) — 라이브 메뉴의 구역 실패와 같은 모양
      if (!nothing) html += `<section class="home-section" data-home-sec="follow">${sectionHead('방송 중인 팔로잉')}${sectionNotice('팔로잉 라이브를 불러오지 못했습니다', followingRes.reason)}</section>`;
    } else {
      // 맨 위 "방송 중인 팔로잉"(live-following.js) — 아무도 방송하지 않아도 한 줄 안내로 자리를 지킨다. 아래에서 옮겨 붙인다.
      html += '<div data-lf-slot></div>';
      this.liveStrip.update(following, { favorites: this.favorites, recent });
    }

    // 보던 영상·채널과 나의 시청은 나란히 둔다(둘 다 내 시청 기록). 기록이 없으면 구역 자체를 숨겨 빈 간격도 남기지 않는다.
    const mine = `<section class="home-section home-history" data-home-sec="history" aria-label="최근 시청" hidden>
      <div class="home-continue" data-rail="continue" hidden></div>
    </section>${this.reportPage ? recapSkeleton() : ''}`;
    let hot = '';
    if (this.hero.length) {
      // 카드와 목록은 자리만 — paintHero 가 채널별로 맞춰 채운다(같은 방송이면 요소가 그대로 남는다)
      hot = `
        <section class="home-section home-spotlight" data-home-sec="hero">
        ${sectionHead('지금 뜨는 방송', this.heroSub, seeAll('전체 방송', '전체 방송 보기', 'data-goto="popular" data-goto-tab="live"'))}
        <div class="hero"><div class="hero-slot"></div><ol class="rank-list" start="2"></ol></div></section>`;
    } else if (popularRes.status === 'pending') hot = heroSkeleton();
    else if (nothing) hot = `<section data-home-sec="hero" data-fail>${errorState('방송 목록을 불러오지 못했습니다', popularRes.reason)}</section>`;
    // 로그인하지 않았으면 볼 방송이 먼저. 목록을 하나도 못 받았으면 그 안내도 맨 앞에 — 내 기록 아래 묻히지 않게
    html += loggedIn && !nothing ? mine + hot : hot + mine;

    // 위 추천과 팔로잉에 나온 채널은 빼서 같은 카드가 두 번 보이지 않게 한다.
    const heroIds = new Set(this.hero.map((l) => l.channelId));
    this.discover = recommendable.filter((l) => !heroIds.has(l.channelId));
    // [69차] 고른 분류가 새 목록에서 사라졌으면 '전체'로 — 예전엔 0개 칩이 남고 격자는 '라이브가 없습니다'에 머물렀다
    if (popularRes.status === 'fulfilled' && this.category && !this.discover.some((l) => l.categoryName === this.category)) { this.category = ALL; this.gridLimit = GRID_STEP; }
    if (popularRes.status === 'pending') html += discoverSkeleton();
    else if (popularRes.status === 'rejected') html += nothing ? '' : `<section class="home-section" data-home-sec="discover" data-fail>${sectionHead('더 많은 라이브 발견')}${sectionNotice('인기 라이브를 불러오지 못했습니다', popularRes.reason)}</section>`;
    else {
      html += `
        <section class="home-section" data-home-sec="discover">
          ${sectionHead('더 많은 라이브 발견')}
          <div class="chips home-chips" role="group" aria-label="카테고리"></div>
          <div class="popular-grid"></div>
        </section>`;
    }
    html += '<section class="home-section" data-rail="clips" data-home-sec="clips" hidden></section>';
    html += '</div>';
    keepListFocus(this.body, () => this.swapSections(html)); // [69차] 자동 갱신이 초점을 문서 처음으로 떨어뜨리지 않게(다른 목록 화면과 같게)
  }

  /** '지금 뜨는 방송' — 큰 카드와 순위 목록. 같은 방송이면 제자리에서 고쳐, 재생 중이던 호버 미리보기와 초점이 남는다(live-grid.js). */
  paintHero(section = this.body.querySelector('[data-home-sec="hero"]')) {
    const slot = section?.querySelector('.hero-slot');
    if (!slot) return;
    const sub = section.querySelector('.section-sub');
    if (sub && sub.textContent !== this.heroSub) sub.textContent = this.heroSub; // 로그인·로그아웃 — 구역은 그대로 두고 글만
    patchLiveGrid(slot, this.hero.slice(0, 1), heroCard, HERO_PATCH);
    const list = section.querySelector('.rank-list');
    patchLiveGrid(list, this.hero.slice(1), rankItem, RANK_PATCH);
    list.hidden = this.hero.length < 2;
  }

  /** '더 많은 라이브 발견' — 칩과 격자. 같은 채널의 카드는 그대로 두고 바뀐 것만 고친다(live-grid.js, 라이브 메뉴와 같게). */
  paintDiscover(section = this.body.querySelector('[data-home-sec="discover"]')) {
    const box = section?.querySelector('.popular-grid');
    if (!box) return;
    const chips = section.querySelector('.home-chips');
    const items = this.discover.length ? categoryChips(this.discover, this.category, POPULAR_GRID) : [];
    keepScrollLeft(chips, () => keepListFocus(chips, () => patchLiveGrid(chips, items, categoryChip, CHIP_PATCH))); // 카테고리마다 같은 칩
    chips.hidden = !items.length;
    const all = (this.category ? this.discover.filter((l) => l.categoryName === this.category) : this.discover).slice(0, POPULAR_GRID);
    if (!all.length) {
      const empty = this.popular.length
        ? sectionEmpty(icons.popular, '인기 방송이 모두 위에 나와 있습니다', '전체 방송에서 다른 방송을 찾아보세요')
        : sectionEmpty(icons.popular, '지금 볼 수 있는 인기 라이브가 없습니다', '잠시 뒤 다시 확인해 주세요', '<button class="btn" data-retry>다시 확인</button>');
      if (this.railHtml.get(box) !== empty) { box.innerHTML = empty; this.railHtml.set(box, empty); }
      return;
    }
    this.railHtml.delete(box);
    let grid = box.querySelector(':scope > .grid');
    if (!grid) {
      box.innerHTML = '<div class="grid" data-live-grid></div><div class="grid-more"></div>';
      grid = box.firstElementChild;
    }
    patchLiveGrid(grid, all.slice(0, this.gridLimit), newAwareCard);
    const more = box.lastElementChild;
    const rest = all.length - this.gridLimit;
    if (rest <= 0) more.replaceChildren();
    else if (more.firstElementChild) more.querySelector('span').textContent = rest;
    else more.innerHTML = `<button class="btn more-btn" data-grid-more>더 보기 <span>${rest}</span></button>`;
    more.hidden = rest <= 0;
  }

  /**
   * 홈 본문을 새 HTML 로 — 이미 그린 홈이면 구역(data-home-sec)마다 견줘 그대로 둘 것은 두고 바뀐 구역만 갈아 끼운다. 예전엔 맨 위
   * 팔로잉 말고는 1분마다 모두 새로 만들어, 재생 중이던 호버 미리보기가 끊기고 칩의 가로 자리와 눌림 상태가 사라졌다.
   * 맨 위 구역(liveStrip)은 늘 같은 요소다 — 떼었다 붙이면 초점·호버가 풀리고, 세그먼트 판(motion.js)이 다시 재며 강제 레이아웃을 일으켰다.
   * 문서에 넣기 전에 템플릿 안에서 자리를 채워 한 번에 붙인다(빈 자리를 먼저 넣으면 같은 판이 두 번 쟀다 — perf.mjs P01).
   */
  swapSections(html) {
    const strip = this.liveStrip.el;
    const home = this.body.querySelector(':scope > .home:not([data-skeleton])');
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const fresh = tpl.content.querySelector('.home');
    const slot = fresh.querySelector(':scope > [data-lf-slot]');
    const stay = Boolean(home && slot && strip.parentElement === home);
    if (!stay) {
      // 초점 자리는 구역이 붙어 있을 때만 기억한다 — 스켈레톤을 거쳐 왔으면 그때 기억한 것을 덮지 않게(예전엔 늘 덮어 복원이 실패했다).
      if (strip.isConnected) this.liveStrip.beforeSwap();
      else this.liveStrip.hidePeek();
      if (slot) this.liveStrip.mount(slot);
      else this.liveStrip.detach({ forget: !fresh.querySelector('.lf-skeleton') }); // 자리가 없다(로그아웃·팔로잉 실패) — 옛 홈 트리를 붙잡지 않게 뗀다
    }
    // swapContent 와 같은 규칙(보이던 내용을 갈아 끼우면 떠오르지 않는다). 시작 로딩 화면 뒤에서 처음 그릴 때도 — 카드 떠오르기
    // (합성 층 수십 개)가 가려진 채 돌고 대개 걷히기 전에 끝났다(41차 홈 긴 프레임).
    this.body.classList.toggle('no-enter', Boolean(home) || behindSplash() || (this.body.childElementCount > 0 && !this.body.querySelector(HOME_LOADING_SEL)));
    const want = [...fresh.children].map((n) => {
      if (n === slot) return strip; // stay — 위에서 붙이지 않았으면 이미 제자리
      const old = home?.querySelector(`:scope > [data-home-sec="${n.dataset.homeSec}"]`);
      return old && this.keepSection(old, n) ? old : n;
    });
    for (const n of want) {
      if (n.dataset.homeSec === 'history') this.paintRecent(n);
      else if (n.dataset.homeSec === 'discover') this.paintDiscover(n);
      else if (n.dataset.homeSec === 'hero') this.paintHero(n);
    }
    if (!home) this.body.replaceChildren(tpl.content);
    else {
      const set = new Set(want);
      for (const n of [...home.childNodes]) if (!set.has(n)) n.remove();
      let at = home.firstChild;
      for (const n of want) { if (n === at) at = at.nextSibling; else home.insertBefore(n, at); }
    }
    const chips = this.body.querySelector('.home-chips');
    if (chips && this.chipsEl !== chips) { this.chipsEl = chips; watchEdges(chips); } // 넘친 쪽 끝 흐림(data-edge)
    if (slot && !stay) this.liveStrip.restoreFocus();
    this.liveStrip.watch(this.body.querySelector('.lf-skeleton .lf-grid'));
  }

  /** 보던 구역을 그대로 둘 수 있나 — 안쪽은 구역마다 제 길로 고친다(paintRecent·paintHero·paintDiscover·loadRails·loadRecap). */
  keepSection(old, next) {
    const sk = (el) => el.hasAttribute('data-sk');
    if (sk(old) || sk(next)) return sk(old) && sk(next);
    switch (next.dataset.homeSec) {
      case 'history': case 'recap': case 'clips': return true;
      case 'hero': case 'discover': return !old.hasAttribute('data-fail') && !next.hasAttribute('data-fail');
      default: return old.innerHTML === next.innerHTML; // 로그인 안내·실패 안내
    }
  }

  /** 문서에서 떨어진 클립 선반의 크기 감시를 푼다 — 관찰자·this.clipShelf 가 옛 레일 트리를 붙잡지 않게. */
  releaseClipShelf() {
    for (const key of ['contShelf', 'clipShelf']) {
      if (this[key] && !this[key].isConnected) { this.railRO?.unobserve(this[key]); this[key] = null; }
    }
  }

  /** 이어 보기·인기 클립 레일 — 첫 화면을 막지 않게 나중에 채운다 (NAV-14). */
  async loadRails(seq, refresh = false) {
    // 직접 새로고침(⌘R)이면 인기 클립도 응답 캐시(최대 60초)를 건너뛴다 — 라이브 줄과 같은 규칙.
    this.releaseClipShelf();
    const [cont, clips] = await Promise.allSettled([api.vodContinueList(12), api.popularClips('WITHIN_1_DAY', 'POPULAR', refresh)]);
    if (seq !== this.seq) return;
    const fill = (name, title, sub, html, more) => {
      const box = this.body.querySelector(`[data-rail="${name}"]`);
      if (!box || !html) return;
      const full = name === 'continue'
        ? `${rowHead(title, `${shelfNav(title)}${more}`)}${html}`
        : `${sectionHead(title, sub, `${shelfNav(title)}${more}`)}${html}`;
      // 같은 내용이면 선반을 그대로 둔다 — 55초 안에 홈에 돌아올 때마다 같은 응답으로 레일을 새로 만들어 넘겨 둔 가로 스크롤·
      // 카드 그림을 잃었다(39차 R07). 같은 그릇에 같은 HTML 을 그렸고 그 뒤 비우지(clear) 않았을 때만 건너뛴다.
      if (!(this.railHtml.get(box) === full && !box.hidden && box.childElementCount)) {
        box.innerHTML = full;
        this.railHtml.set(box, full);
      }
      if (name === 'continue') {
        // [69차] 이어 보기 선반도 넘칠 때만 넘김 단추 — 한두 개면 눌러도 움직이지 않는 단추가 보였다
        const shelf = box.querySelector('.continue-shelf');
        this.observeShelf('contShelf', shelf);
      }
      if (name === 'clips') {
        // 오른쪽 끝 흐림 — 선반의 첫 크기 알림(레이아웃 뒤)과 폭이 바뀔 때 잰다
        const shelf = box.querySelector('.clip-shelf');
        this.observeShelf('clipShelf', shelf);
      }
      box.hidden = false;
      const history = box.closest('.home-history');
      if (history) history.hidden = false;
    };
    // 받았는데 비었으면 레일을 내린다 — 60초 안에 돌아오면 본문을 다시 그리지 않아(show), 보관함에서 지운 이어 보기·끝난
    // 클립 레일이 그대로 남고 누르면 지운 다시보기가 다시 열렸다.
    const clear = (name) => {
      const box = this.body.querySelector(`[data-rail="${name}"]`);
      if (!box || box.hidden) return;
      box.hidden = true;
      box.innerHTML = '';
      const history = box.closest('.home-history');
      if (history && !history.querySelector('.recent-item') && ![...history.querySelectorAll('[data-rail]')].some((r) => !r.hidden)) history.hidden = true;
    };
    this.keepPlace(() => {
      if (cont.status === 'fulfilled' && !cont.value.length) clear('continue');
      if (clips.status === 'fulfilled' && !clips.value.length) clear('clips');
      if (cont.status === 'fulfilled' && cont.value.length) fill('continue', '이어 보기', '보던 다시보기를 멈춘 곳부터', `<div class="shelf continue-shelf">${cont.value.map(continueCard).join('')}</div>`, seeAll('전체 보기', '이어 보기 전체 보기', 'data-goto-lib="continue"'));
      if (clips.status === 'fulfilled' && clips.value.length) fill('clips', '오늘의 인기 클립', '하루 동안 가장 많이 본 순간', `<div class="shelf clip-shelf">${clips.value.slice(0, 16).map(clipCard).join('')}</div>`, seeAll('전체 보기', '오늘의 인기 클립 전체 보기', 'data-goto="popular" data-goto-tab="clips" data-goto-period="WITHIN_1_DAY"'));
    });
    this.releaseClipShelf(); // 비우기(clear)로 떨어진 선반
  }

  /** 나의 시청 — 기기 기록 요약(오늘·연속·7일)과 최근 30일 리포트를 함께 받는다. 한쪽만 실패하면 받은 쪽만 보인다. */
  async loadRecap(seq) {
    const box = this.body.querySelector('[data-home-recap]');
    if (!box || !this.reportPage) return;
    box.setAttribute('aria-busy', 'true');
    const retryBtn = box.querySelector('[data-recap-retry]');
    const retried = Boolean(retryBtn) && (document.activeElement === retryBtn || document.activeElement === document.body);
    if (retryBtn) retryBtn.disabled = true;
    const [overview, report] = await Promise.allSettled([api.insightsOverview(), this.reportPage.fetchReport('30d')]);
    if (seq !== this.seq || !box.isConnected) return;
    box.setAttribute('aria-busy', 'false');
    // 하나라도 못 받았는데 보던 숫자가 있으면 지킨다 — 다음 갱신에서 다시 받는다
    if ((overview.status === 'rejected' || report.status === 'rejected') && box.querySelector('.home-recap-metric, .recap-today')) return;
    const html = recapHtml({ overview: overview.value || null, report: report.value || null });
    if (this.railHtml.get(box) === html) { // 같은 기록 — 자동 갱신마다 다시 그리지 않는다
      // 또 실패해 같은 안내가 남는다 — 눌렀던 단추를 다시 살린다(꺼진 채 남아 두 번째부터 눌리지 않았다)
      if (retryBtn) { retryBtn.disabled = false; if (retried && document.activeElement === document.body) retryBtn.focus({ preventScroll: true }); }
      return;
    }
    // 스켈레톤의 '리포트 보기'·'다시 시도'에 초점이 있었으면 새 단추로 옮긴다 — 통째로 바꿔 초점이 사라졌다(40차 T-D38)
    const kept = box.contains(document.activeElement) || Boolean(retryBtn && document.activeElement === document.body);
    this.keepPlace(() => { box.innerHTML = html; });
    this.railHtml.set(box, html);
    if (kept) box.querySelector('[data-recap-retry], [data-home-report]')?.focus({ preventScroll: true });
  }

  onClick(e) {
    const report = e.target.closest('[data-home-report]');
    if (report) { goHome({ view: 'report', tab: report.dataset.homeReport, period: '30d' }); return; }
    if (e.target.closest('[data-recap-retry]')) { this.loadRecap(this.seq); return; }
    const chip = e.target.closest('[data-category]');
    if (chip) {
      if (chip.dataset.category === this.category) return; // 같은 분류를 다시 누르면 펼친 격자를 접지 않는다(감사 0845-js02)
      this.category = chip.dataset.category;
      this.gridLimit = GRID_STEP;
      this.body.querySelector('.popular-grid').classList.remove('no-enter'); // 다른 분류는 새 목록 — 떠오른다
      this.keepPlace(() => this.paintDiscover());
      return;
    }
    if (e.target.closest('[data-grid-more]')) {
      this.gridLimit += GRID_STEP;
      const box = this.body.querySelector('.popular-grid');
      const had = box.querySelectorAll('.grid > *').length;
      // 이미 보이던 카드는 다시 떠오르지 않게(no-enter) — 예전엔 더 보기마다 위 카드 8장(풍부면 전부)이 투명해졌다 다시 떴다.
      box.classList.add('no-enter');
      this.paintDiscover();
      // 더 보기가 남았으면 초점은 그 단추에, 다 펼쳐 사라졌으면 새로 붙은 첫 카드로.
      const card = box.querySelectorAll('.grid > *')[had];
      const next = box.querySelector('[data-grid-more]') || (card?.matches('a, button, [tabindex]') ? card : card?.querySelector('a, button, [tabindex]'));
      next?.focus({ preventScroll: true });
      return;
    }
    const shelfBtn = e.target.closest('[data-shelf]');
    if (shelfBtn) {
      if (shelfBtn.getAttribute('aria-disabled') === 'true') return;
      const shelf = shelfBtn.closest('[data-rail]').querySelector('.shelf');
      shelf.scrollBy({ left: Number(shelfBtn.dataset.shelf) * shelf.clientWidth * 0.9, behavior: motionReduced() ? 'auto' : 'smooth' });
      return;
    }
    const vod = e.target.closest('[data-vod-no]');
    if (vod) { window.dispatchEvent(new CustomEvent('cview:open-vod', { detail: { videoNo: Number(vod.dataset.vodNo) } })); return; }
    const clip = e.target.closest('[data-clip-uid]');
    if (clip) { window.dispatchEvent(new CustomEvent('cview:open-clip', { detail: { clipUid: clip.dataset.clipUid } })); return; }
    const lib = e.target.closest('[data-goto-lib]');
    if (lib) { window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'library', params: { tab: lib.dataset.gotoLib } } })); return; }
    const goto = e.target.closest('[data-goto]');
    if (goto) window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: goto.dataset.goto, params: { ...(goto.dataset.gotoTab ? { tab: goto.dataset.gotoTab } : {}), ...(goto.dataset.gotoPeriod ? { period: goto.dataset.gotoPeriod } : {}) } } }));
  }
}

function goHome(params) {
  window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'home', params } }));
}

/** 홈 검색창 → 검색 화면으로 넘겨 바로 검색한다. */
function goSearch(q) {
  window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'search', params: { query: q } } }));
}
