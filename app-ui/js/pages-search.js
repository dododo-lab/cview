// 통합 검색 화면(SearchPage) — 검색 실행·먼저 온 쪽 먼저 그리기·한쪽 다시 시도·더 보기 받기·최근 검색어·처음 화면(인기 카테고리·채널).
//   2026-12-09 pages.js 에서 옮겼다(내용 그대로). 결과 그리기 메서드는 pages-search-render.js(mixMethods). 공개 이름은 pages.js 가 다시 내보낸다.
import { api } from './api.js';
import { esc, safeUrl, toast } from './dom.js';
import { motionReduced } from './motion.js';
import { fallbackAvatar, emptyState, loadingState, viewerCountLabel, errorState } from './cards.js';
import { clipCard } from './channel.js';
import { verifiedBadge } from './verified-badge.js';
import { armConfirm } from './confirm.js';
import { refreshVeiled } from './refresh-veil.js';
import { bindTabKeys, afterLayout } from './a11y.js';
import { SearchSuggest } from './search-suggest.js';
import { categoryGroups, avatarImg } from './pages-common.js';
import { mixMethods } from './mixin.js';
import { SEARCH_LIVE_SORTS, searchRenderMethods } from './pages-search-render.js';

/** [73차] '팔로우 제외'에 쓰는 팔로우 목록을 다시 받는 간격. */
const FOLLOWED_TTL_MS = 60_000;

// 통합 검색 — 원본 SearchViews: 라이브·채널·다시보기·클립, 탭, 최근 검색어 (NAV-06).
// 라이브 탭은 방송 중인 검색 채널이 먼저(Rust `merge_search_lives`), 클립은 검색한 채널의 것이다.
const RECENT_SEARCH_KEY = 'cview.recentSearches';
function recentSearches() {
  try { return JSON.parse(localStorage.getItem(RECENT_SEARCH_KEY) || '[]').slice(0, 12); } catch { return []; }
}
function writeRecentSearches(list) {
  try { localStorage.setItem(RECENT_SEARCH_KEY, JSON.stringify(list)); } catch { /* 무시 */ }
}
function saveRecentSearch(q) {
  writeRecentSearches([q, ...recentSearches().filter((x) => x !== q)].slice(0, 12));
}

const VOD_PAGE = 24;

export class SearchPage {
  constructor(root, { isLoggedIn = () => false } = {}) {
    this.root = root;
    this.isLoggedIn = isLoggedIn;
    this.body = root.querySelector('.page-body');
    this.input = root.querySelector('input[type=search]');
    this.input.placeholder = '채널, 라이브, 다시보기, 클립 검색…';
    this.input.setAttribute('aria-label', '채널, 라이브, 다시보기, 클립 검색'); // 안내 문구만 바꾸면 낭독 이름은 옛 범위(채널·라이브)였다
    this.acceptsParams = true;
    this.seq = 0;
    this.tab = 'all';
    this.query = '';
    this.lastQuery = ''; // 마지막으로 제출한 검색어 — 오류 화면의 "다시 시도"가 이것으로 다시 찾는다
    this.result = null; // { lives, channels, clips, errors } — 채널·라이브 검색이 둘 다 실패했으면 null
    this.clips = null; // { items, hasMore, loading, error } — 더 보기로 늘어난다
    this.mainError = null;
    this.videos = null; // { items, hasMore, loading, error } — 다시보기 검색이 실패했으면 null
    this.videosError = null;
    // 라이브 탭 정렬·거르기(이번 실행만) — '팔로우 제외'의 팔로우 채널은 켤 때 한 번 받는다(실패하면 다시 켤 때까지 묻지 않는다)
    this.liveSort = 'relevance';
    this.liveFilters = { adult: false, followed: false };
    this.followedIds = null;
    this.followedLoading = null;
    this.vodProgress = new Map(); // 다시보기 카드 본 위치(videoNo 문자열 → { position, duration } | null) — 검색마다 새로
    root.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.run(this.input.value);
    });
    // 입력란이 비면(X 단추·전체 지우기) 이전 결과를 남기지 않고 처음 화면으로 — 늦게 온 응답도 무시된다
    this.input.addEventListener('input', () => {
      if (!this.input.value.trim() && !this.idle) this.run('');
    });
    // 추천어 — 최근 검색어·내 채널에서 고른다. 채널을 고르면 채널 화면, 검색어를 고르면 그 말로 검색.
    this.suggest = new SearchSuggest(this.input, {
      recent: recentSearches,
      isLoggedIn,
      onQuery: (q) => this.run(q),
      onChannel: (id) => window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: id } })),
    });
    this.body.addEventListener('error', fallbackAvatar, true);
    // 선반이 넘칠 때만 화살표·끝 흐림 — 본문 폭이 바뀌거나(창·사이드바·인사이트 패널, 숨김 뒤 재표시) 옆으로 넘기면 다시 잰다
    // 옆으로 넘긴 선반만 다시 잰다 — 예전엔 한 선반을 넘길 때마다 네 선반을 모두 쟀다(39차 R06). 첫 배치·폭 변경은 모두.
    this.body.addEventListener('scroll', (e) => { if (e.target.classList && e.target.classList.contains('search-preview')) this.fitShelves(e.target); }, true);
    new ResizeObserver(() => this.fitShelves()).observe(this.body);
    bindTabKeys(this.body);
    this.body.addEventListener('click', (e) => {
      const sh = e.target.closest('[data-shelf]');
      if (sh) {
        e.stopPropagation();
        if (sh.getAttribute('aria-disabled') === 'true') return;
        const shelf = sh.closest('.search-section').querySelector('.search-preview');
        shelf.scrollBy({ left: Number(sh.dataset.shelf) * shelf.clientWidth * 0.9, behavior: motionReduced() ? 'auto' : 'smooth' });
        return;
      }
      // [73차] 인기 채널은 방송 중인 채널이다 — 누르면 그 라이브를 연다. 예전엔 이름으로 글 검색을 하고 최근 검색어에까지 남겼다.
      const lv = e.target.closest('[data-discover-live]');
      if (lv) { window.dispatchEvent(new CustomEvent('cview:play', { detail: { channelId: lv.dataset.discoverLive } })); return; }
      const r = e.target.closest('[data-recent]');
      if (r) { this.input.value = r.dataset.recent; this.run(r.dataset.recent); return; }
      const x = e.target.closest('[data-recent-remove]');
      if (x) {
        const had = x === document.activeElement;
        const prev = recentSearches();
        const idx = prev.indexOf(x.dataset.recentRemove);
        const list = prev.filter((q) => q !== x.dataset.recentRemove);
        writeRecentSearches(list);
        this.renderIdle();
        if (had) {
          const btns = [...this.body.querySelectorAll('[data-recent-remove]')];
          (btns[Math.min(idx, btns.length - 1)] || this.input)?.focus({ preventScroll: true });
        }
        return;
      }
      const dc = e.target.closest('[data-discover-cat]');
      if (dc) { window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'categories', params: { category: dc.dataset.discoverCat } } })); return; }
      const rc = e.target.closest('[data-recent-clear]');
      if (rc) {
        const had = rc === document.activeElement;
        // 최근 검색어 전체 — 되돌릴 수 없지만 가볍고 다시 쌓이는 목록이라 두 번 누르기(confirm.js 규칙 3). 한 개 ✕ 는 바로 지운다.
        if (!armConfirm(rc, { armedLabel: '한 번 더 누르면 모두 지웁니다', what: '최근 검색어' })) return;
        try { localStorage.removeItem(RECENT_SEARCH_KEY); } catch { /* 무시 */ }
        this.renderIdle();
        if (had) this.input?.focus({ preventScroll: true });
        return;
      }
      const rs = e.target.closest('[data-search-retry]');
      if (rs) { e.stopPropagation(); this.retrySource(rs.dataset.searchRetry); return; }
      if (e.target.closest('[data-vod-more]')) { e.stopPropagation(); this.loadMoreVideos(); return; }
      if (e.target.closest('[data-clip-more]')) { e.stopPropagation(); this.loadMoreClips(); return; }
      const clip = e.target.closest('[data-clip-uid]');
      if (clip) { e.stopPropagation(); window.dispatchEvent(new CustomEvent('cview:open-clip', { detail: { clipUid: clip.dataset.clipUid } })); return; }
      const ls = e.target.closest('[data-slive-sort]');
      if (ls) {
        e.stopPropagation();
        if (ls.dataset.sliveSort !== this.liveSort && SEARCH_LIVE_SORTS.some(([id]) => id === ls.dataset.sliveSort)) {
          this.liveSort = ls.dataset.sliveSort;
          this.renderResults();
          this.body.querySelector(`[data-slive-sort="${this.liveSort}"]`)?.focus({ preventScroll: true });
        }
        return;
      }
      const lf = e.target.closest('[data-slive-filter]');
      if (lf) { e.stopPropagation(); this.toggleLiveFilter(lf.dataset.sliveFilter); return; }
      const t = e.target.closest('[data-stab]');
      // 탭(‘전체 보기’ 포함)을 바꾸면 맨 위에서 — 예전엔 아래로 내린 자리 그대로라 탭 막대와 첫 줄이 화면 밖이었다.
      if (t) {
        const changed = this.tab !== t.dataset.stab;
        const had = t === document.activeElement;
        this.tab = t.dataset.stab;
        this.renderResults({ enter: changed });
        // 맨 위로는 레이아웃 뒤·그리기 전에 — 막 다시 그린 결과로 바로 쓰면 그 자리에서 레이아웃을 당겼다(35차 R02).
        if (changed) { const tab = this.tab; afterLayout(this.root, () => { if (this.tab === tab) this.root.scrollTop = 0; }); }
        // 키보드로 탭('전체 보기' 포함)을 바꾸면 다시 그린 뒤 고른 탭 단추에 초점을 둔다 — 예전엔 누른 단추가 지워져 초점이
        // 문서 처음으로 떨어졌다.
        if (had && !t.isConnected) this.body.querySelector(`.search-tabs [data-stab="${CSS.escape(this.tab)}"]`)?.focus({ preventScroll: true });
        return;
      }
      const vod = e.target.closest('[data-vod-no]');
      if (vod) window.dispatchEvent(new CustomEvent('cview:open-vod', { detail: { videoNo: Number(vod.dataset.vodNo) } }));
      const ch = e.target.closest('.channel-row[data-channel-id]');
      if (ch && ch.dataset.openLive !== '1') { e.stopPropagation(); window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: ch.dataset.channelId } })); }
    }, true);
    this.renderIdle();
  }

  show(params = {}) {
    this.suggest.reset();
    this.input.focus();
    // 숨은 채로 그리려던 첫 화면(인기 카테고리·채널) — 처음 보일 때 채운다.
    if (this.discoveryPending) { this.discoveryPending = false; this.renderDiscovery(); }
    // 뒤로 가기로 같은 검색 결과에 돌아오면 그대로 둔다 — 예전엔 다시 찾아 로딩이 깜빡이고, '더 보기'로 넓힌 다시보기·
    // 클립과 스크롤이 처음으로 돌아갔다. ⌘R(refresh)은 다시 찾는다.
    // 같은 검색어의 결과가 이미 보이면 그대로 — 다른 검색을 받는 중이면(lastQuery ≠ query) 그대로 두지 않는다. 예전엔 B 를 받는
    // 동안 A 를 다시 고르면 무시되고 B 가 그려졌다. 입력창도 그 검색어로 맞춘다.
    if (params && params.query && !params.refresh && !this.idle && String(params.query).trim() === this.query && this.lastQuery === this.query && (this.result || this.videos)) {
      this.input.value = params.query;
      return undefined;
    }
    if (params && params.query) { this.input.value = params.query; return this.run(params.query); }
    // ⌘R — 경로에 검색어가 없어도 마지막 검색을 다시 한다.
    if (params && params.refresh && this.lastQuery) return this.retry();
    return undefined;
  }

  /** 지금 검색어 — 검색창에서 새로 낸 검색도 ⌘R·뒤로 가기가 따르게(app.js liveParams). */
  routeParams() {
    // [65차] 비웠으면 빈 검색어로 덮는다 — {} 를 돌려주면 liveParams({...currentParams, ...}) 에 경로로 들어온 검색어(홈 검색창·
    //   팔레트·추천어)가 남아, 검색창을 비운 뒤에도 ⌘R·네트워크 복구·뒤로 가기가 지운 검색어로 다시 찾고 치던 글을 덮었다.
    return { query: this.lastQuery || '' };
  }

  /** 오류 화면의 "다시 시도"(app.js) — 경로 매개변수가 없어도 마지막으로 제출한 검색어로 다시 찾는다. */
  retry() {
    const q = this.lastQuery;
    if (!q) { this.show(); return undefined; }
    this.input.value = q;
    return this.run(q);
  }

  async loadDiscovery() {
    // 2분 동안만 기억하고, 실패는 기억하지 않는다 — 예전엔 처음 연 값(실패면 빈 값)을 앱을 끝낼 때까지 써, 오프라인으로 한 번
    // 열면 다시 연결돼도 두 칸이 비었고 시청자 수·인기 채널도 몇 시간 전 값이었다.
    if (this.discovery && Date.now() - this.discoveryAt < 120_000) return this.discovery;
    try {
      const lives = await api.popularLives(50, false);
      this.discovery = { cats: categoryGroups(lives).slice(0, 14), top: lives.slice(0, 8) };
      this.discoveryAt = Date.now();
      return this.discovery;
    } catch { return this.discovery || { cats: [], top: [] }; }
  }

  async renderDiscovery() {
    const box = this.body.querySelector('.discovery');
    if (!box) return;
    // 숨은 검색 화면(부팅 때 만들어 둔다)은 인기 라이브를 받지 않는다 — 홈과 크기가 달라 부팅마다 따로 한 번 더 불렀고
    // 아무도 보지 않는 썸네일까지 그렸다. 처음 보일 때(show) 그린다.
    if (this.root.hidden) { this.discoveryPending = true; return; }
    const d = await this.loadDiscovery();
    if (!this.body.contains(box)) return;
    box.innerHTML = `
      ${d.cats.length ? `<div class="section-head"><h2 class="section-title">지금 많이 보는 카테고리</h2></div>
        <div class="chips">${d.cats.map((c) => `<button class="chip" data-discover-cat="${esc(c.name)}">${esc(c.name)} <span class="chip-count">${viewerCountLabel(c.viewers)}명</span></button>`).join('')}</div>` : ''}
      ${d.top.length ? `<div class="section-head"><h2 class="section-title">인기 채널</h2></div>
        <div class="discover-rail">${d.top.map((l) => { return `<button class="discover-item" data-discover-live="${esc(l.channelId)}" title="${esc(`라이브 보기 — ${l.liveTitle || l.channelName || ''}`)}">${avatarImg(safeUrl(l.channelImageUrl))}<span class="ellipsis">${esc(l.channelName)}${verifiedBadge(l, 'sm')}</span><small>${esc(l.viewerCountText)}</small></button>`; }).join('')}</div>` : ''}`;
  }

  renderIdle() {
    this.idle = true;
    const recent = recentSearches();
    setTimeout(() => this.renderDiscovery(), 0);
    this.body.innerHTML = '<div class="discovery-top"></div><div class="discovery"></div>';
    this.body.querySelector('.discovery-top').innerHTML = recent.length
      ? `<div class="section-head"><h2 class="section-title">최근 검색어</h2><div class="grow"></div><button class="link-btn" data-recent-clear>모두 지우기</button></div>
         <div class="chips">${recent.map((q) => `<span class="chip recent-chip"><button class="link-btn" data-recent="${esc(q)}">${esc(q)}</button><button class="chip-x" data-recent-remove="${esc(q)}" title="지우기" aria-label="${esc(`최근 검색어 ${q} 지우기`)}">✕</button></span>`).join('')}</div>`
      : emptyState('검색어를 입력하세요', '채널 이름, 방송 제목, 다시보기로 찾을 수 있습니다');
  }

  async run(keyword) {
    const q = keyword.trim();
    const seq = ++this.seq; // 비운 검색도 순번을 올린다 — 늦게 온 이전 결과가 최근 검색 화면을 덮지 않게
    // 앞 검색의 "다시 시도"가 끝나기 전에 새로 찾으면 그 재시도는 결과를 버리고 빠진다 — 표시를 여기서 거둔다
    // (예전엔 새 검색도 실패하면 단추 없는 "다시 찾는 중…"에 멈췄다).
    this.mainRetrying = false;
    this.videosRetrying = false;
    if (!q) {
      this.query = '';
      // 마지막 검색어도 잊는다 — 예전엔 비운 뒤에도 ⌘R·재연결·'다시 시도'·뒤로 가기가 지운 검색어로 다시 찾았다.
      this.lastQuery = '';
      this.result = null;
      this.clips = null;
      this.videos = null;
      this.renderIdle();
      return;
    }
    // 같은 검색어를 받는 중이면 그 결과를 기다린다 — 예전엔 Enter 를 두 번(또는 같은 추천어를 두 번) 누르면, Rust 가 진행 중인
    // 같은 검색을 다시 시작하지 않고 막 비운 목록을 돌려줘 빈 결과 화면이 떴다(첫 결과는 순번이 지나 버려졌다).
    if (this.pendingQuery === q) {
      // 받는 사이 입력란을 비웠다가(최근 검색 화면) 같은 말로 다시 찾으면 검색어·로딩 표시도 되살린다 — 예전엔 순번만 되돌려
      // 결과가 올 때까지 최근 검색 화면이 남고, 그 뒤에도 lastQuery·idle 이 빈 채라 ⌘R·뒤로 가기·비우기가 이 검색을 몰랐다.
      this.seq = this.pendingSeq;
      this.lastQuery = q;
      // 먼저 온 쪽을 이미 그렸으면(39차 R02) 그 결과를 다시 보인다 — 나머지 쪽은 '찾는 중'
      // 그사이 비우기(run(''))가 검색어·결과를 지웠으므로 검색어와 먼저 온 쪽을 다시 넣고 그린다(39차 검토).
      if (this.idle) {
        this.idle = false;
        if (this.pendingEarly) { this.query = q; this.applyEarly(this.pendingEarly); this.renderResults(); }
        else if (!refreshVeiled(this.root)) this.body.innerHTML = loadingState();
      }
      return;
    }
    this.lastQuery = q;
    this.idle = false;
    // [73차] '팔로우 제외'가 켜져 있으면 1분 넘은 팔로우 목록은 새로 받는다(결과와 함께 기다림) — 예전엔 처음 켤 때 한 번만 받아,
    //   그 뒤 방송을 켠 팔로우 채널이나 새로 팔로우한 채널이 계속 '제외'를 빠져나왔다.
    //   [74차] 받으면 결과를 다시 거른다 — 기다린다던 주석과 달리 받기만 하고 다시 그리지 않아, 결과가 먼저 오면 옛 목록으로 남았다.
    if (this.liveFilters.followed && this.followedIds && Date.now() - (this.followedAt || 0) > FOLLOWED_TTL_MS) {
      this.loadFollowedIds().then(() => { if (seq === this.seq && !this.idle && this.query === q) this.renderResults(); }).catch(() => {});
    }
    this.vodProgress = new Map(); // 새 검색·⌘R 이면 본 위치도 새로 묻는다(그새 본 다시보기)
    saveRecentSearch(q);
    if (!refreshVeiled(this.root)) this.body.innerHTML = loadingState();
    this.pendingQuery = q;
    this.pendingSeq = seq;
    this.mainPending = false;
    this.videosPending = false;
    this.pendingEarly = null;
    // 먼저 온 쪽(통합 검색 · 다시보기)을 바로 그린다 — 예전엔 둘 다 끝날 때까지(allSettled) 로딩 화면이 남아, 다시보기 검색이
    // 느리면 이미 받은 라이브·채널·클립도 열 수 없었다(39차 R02). 늦은 쪽 칸에는 '찾는 중'을 보인다. 먼저 온 쪽이 실패면 기다린다.
    let early = null;
    const settle = (kind, p) => p.then((value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason })).then((res) => {
      if (early || seq !== this.seq || res.status !== 'fulfilled') return res;
      early = kind;
      this.query = q;
      if (this.pendingSeq === seq) this.pendingEarly = { kind, res };
      this.applyEarly({ kind, res });
      this.renderResults();
      return res;
    });
    let settled;
    try {
      settled = await Promise.all([settle('main', api.search(q)), settle('videos', api.searchVideos(q, 0, VOD_PAGE))]);
    } finally {
      if (this.pendingSeq === seq) { this.pendingQuery = null; this.pendingSeq = 0; this.pendingEarly = null; }
    }
    const [main, vods] = settled;
    if (seq !== this.seq) return;
    this.mainPending = false;
    this.videosPending = false;
    if (main.status === 'rejected' && vods.status === 'rejected') {
      this.query = '';
      this.result = null;
      this.clips = null;
      this.videos = null;
      this.body.innerHTML = errorState('검색하지 못했습니다', main.reason);
      return;
    }
    this.query = q;
    // 먼저 그린 쪽은 그대로 둔다 — 그사이 누른 클립 '더 보기'가 첫 쪽으로 되돌아가지 않게.
    // 먼저 그린 쪽이라도 그사이 비우기로 지워졌으면 다시 넣는다
    if (early !== 'main' || !this.result) this.setMain(main);
    if (early !== 'videos' || !this.videos) this.setVideos(vods);
    this.renderResults();
  }

  /** 먼저 온 한쪽 결과를 넣고 다른 쪽은 '찾는 중'으로 둔다. */
  applyEarly({ kind, res }) {
    if (kind === 'main') {
      this.setMain(res);
      this.videos = null; this.videosError = null; this.videosPending = true; this.mainPending = false;
    } else {
      this.setVideos(res);
      this.result = null; this.clips = null; this.mainError = null; this.mainPending = true; this.videosPending = false;
    }
  }

  /** 라이브 탭 '19 제외'·'팔로우 제외' 켜고 끄기. 팔로우 목록은 처음 켤 때 받는다. */
  async toggleLiveFilter(key) {
    if (key !== 'adult' && key !== 'followed') return;
    const seq = this.seq;
    const hadFocus = document.activeElement?.matches?.(`[data-slive-filter="${key}"]`);
    this.liveFilters = { ...this.liveFilters, [key]: !this.liveFilters[key] };
    if (key === 'followed' && this.liveFilters.followed && !this.followedIds) await this.loadFollowedIds(true);
    // [69차] 팔로우 목록을 못 받았으면 칩을 끈다 — 예전엔 '거르지 않고 보여 줍니다'라 알리고도 칩은 켜진 채였다
    if (key === 'followed' && this.liveFilters.followed && !this.followedIds) this.liveFilters = { ...this.liveFilters, followed: false };
    if (seq !== this.seq || this.idle) return;
    this.renderResults();
    if (hadFocus || !document.activeElement || document.activeElement === document.body) {
      this.body.querySelector(`[data-slive-filter="${key}"]`)?.focus({ preventScroll: true });
    }
  }

  /** 팔로우 중인 라이브 채널 — 받는 중이면 같은 요청을 기다린다. 실패하면 있던 목록은 두고(없으면 거르지 않는다) 다시 묻지 않는다. */
  loadFollowedIds(notify = false) {
    if (this.followedLoading) return this.followedLoading;
    this.followedLoading = api.followingLives()
      .then((list) => { this.followedIds = new Set((list || []).map((l) => l.channelId)); this.followedAt = Date.now(); })
      .catch(() => { if (notify) toast('팔로우 목록을 불러오지 못했습니다 — 거르지 않고 보여 줍니다', 2600); })
      .finally(() => { this.followedLoading = null; });
    return this.followedLoading;
  }

  setMain(res) {
    this.result = res.status === 'fulfilled' ? res.value : null;
    this.mainError = res.status === 'rejected' ? res.reason : null;
    const r = this.result;
    this.clips = r ? { items: r.clips || [], hasMore: Boolean(r.hasMoreClips), loading: false, error: null } : null;
  }

  /** 클립 더 보기 — 처음엔 비슷한 채널까지 넓히고, 그다음 각 채널의 다음 쪽. 실패하면 받은 목록은 둔다. */
  async loadMoreClips() {
    const c = this.clips;
    if (!c || c.loading || !c.hasMore) return;
    const q = this.query;
    const seq = this.seq;
    c.loading = true;
    c.error = null;
    // 시작은 아래 단추만(39차 R03). 받은 목록은 앞 항목까지 새로 오므로(비슷한 채널로 넓히면 순서도 바뀐다) 도착하면 다시 그린다.
    if (!this.patchMoreBox('data-clip-more', c, '클립', 'clips')) this.renderResults();
    let grew = false;
    let added = null;
    try {
      const res = await api.searchMoreClips(q);
      if (seq !== this.seq || q !== this.query || c !== this.clips) return;
      if (res.clips && res.clips.length >= c.items.length) {
        // 그려질 카드로 비교한다 — IPC 로 받은 항목은 늘 새 객체라 참조로 보면 같은 목록에 오류만 와도 '바뀜'이 되어 카드 전체(그림 페이드 포함)를
        // 다시 그렸다(깜빡임, 42차 N-05). 앞부분이 그대로고 끝에만 붙었으면 새 카드만 붙인다(다시보기 appendVideos 와 같다).
        const same = c.items.every((x, i) => clipCard(x) === clipCard(res.clips[i]));
        if (!same) grew = true;
        else if (res.clips.length > c.items.length) added = res.clips.slice(c.items.length);
        c.items = res.clips;
      }
      c.hasMore = Boolean(res.hasMore);
      if (res.error) c.error = new Error(res.error);
    } catch (e) {
      if (seq !== this.seq || q !== this.query || c !== this.clips) return;
      c.error = e;
    }
    c.loading = false;
    if (!grew && added && this.appendClips(added)) return;
    // 목록이 그대로면(실패·빈 쪽) 아래 칸만 바꾼다
    if (grew || added || !this.patchMoreBox('data-clip-more', c, '클립', 'clips')) this.renderResults();
  }

  setVideos(res) {
    this.videos = res.status === 'fulfilled' ? { items: res.value.items || [], next: (res.value.items || []).length, hasMore: Boolean(res.value.hasMore), loading: false, error: null } : null;
    this.videosError = res.status === 'rejected' ? res.reason : null;
  }

  /** 한쪽 검색만 실패했을 때 그쪽만 다시 받는다 — 받은 다른 쪽 결과는 그대로 둔다. */
  async retrySource(kind) {
    const q = this.query;
    const seq = this.seq;
    if (!q) return;
    if (kind === 'main') { this.mainError = null; this.mainRetrying = true; } else { this.videosError = null; this.videosRetrying = true; }
    this.renderResults();
    const [res] = await Promise.allSettled([kind === 'main' ? api.search(q) : api.searchVideos(q, 0, VOD_PAGE)]);
    if (seq !== this.seq || q !== this.query) return; // 그사이 다른 검색으로 바뀌었다
    if (kind === 'main') {
      this.mainRetrying = false;
      const prev = this.result;
      const prevClips = this.clips;
      if (res.status === 'rejected' && prev) {
        // 한 구역만 실패해 다시 시도했는데 또 실패 — 받아 둔 다른 구역(채널·클립)은 지우지 않고 실패했던 구역에만 새 오류를 단다.
        const errors = Object.fromEntries(Object.keys(prev.errors || {}).map((k) => [k, res.reason]));
        this.result = { ...prev, errors };
      } else {
        this.setMain(res);
        // 더 보기로 늘려 둔 클립이 새 첫 쪽보다 길면 그대로 둔다(다시 시도는 실패한 구역을 위한 것).
        if (prevClips && this.clips && prevClips.items.length > this.clips.items.length) this.clips = prevClips;
      }
    } else { this.videosRetrying = false; this.setVideos(res); }
    this.renderResults();
  }

  /** 다시보기 다음 구간 — 받은 개수를 시작 위치로. 실패하면 받은 목록은 두고 "다시 시도"를 보인다. */
  async loadMoreVideos() {
    const v = this.videos;
    if (!v || v.loading || !v.hasMore) return;
    const q = this.query;
    const seq = this.seq;
    v.loading = true;
    v.error = null;
    // 시작은 아래 단추만 '불러오는 중'으로 — 예전엔 결과 전체(240장이면 240장)를 다시 만들었다(39차 R03).
    if (!this.patchMoreBox('data-vod-more', v, '다시보기')) this.renderResults();
    let fresh = null;
    try {
      // 다음 시작 위치는 받은 개수로 센다 — 보인 카드 수(겹쳐 거른 뒤)로 세면 겹친 만큼 같은 구간을 다시 받아 또 걸렀다(40차 T-N12)
      const from = v.next ?? v.items.length;
      const page = await api.searchVideos(q, from, VOD_PAGE);
      if (seq !== this.seq || q !== this.query || v !== this.videos) return;
      v.next = from + (page.items || []).length;
      const seen = new Set(v.items.map((x) => x.videoNo));
      fresh = (page.items || []).filter((x) => !seen.has(x.videoNo));
      v.items.push(...fresh);
      v.hasMore = Boolean(page.hasMore) && fresh.length > 0;
    } catch (e) {
      if (seq !== this.seq || q !== this.query || v !== this.videos) return;
      v.error = e;
    }
    v.loading = false;
    // 받은 카드만 격자 끝에 붙인다(있던 카드·그림은 그대로). 다시보기 탭 격자가 그대로 있을 때만 — 아니면 예전처럼 다시 그린다.
    if (!(fresh ? this.appendVideos(fresh) : this.patchMoreBox('data-vod-more', v, '다시보기'))) this.renderResults();
  }
}

mixMethods(SearchPage, searchRenderMethods);
