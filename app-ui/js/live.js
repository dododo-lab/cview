// 라이브(단독 시청) 메뉴 — 재생 중이면 시청 화면을, 아니면 볼 방송을 고르는 목록을 보여 준다.
// 시청 화면 자체는 viewer.js 가 그리고, 이 페이지는 "재생 중인 방송이 없을 때" 화면이다.
//   최근 시청 · 방송 중인 팔로잉 · 인기 라이브 세 구역을 한 도구 줄(찾기·정렬·카테고리)로 함께 거른다.
//   도구 줄과 구역은 한 번만 만들고 내용만 고친다 — 자동 새로고침이 치던 글(한글 조합)·초점·호버 미리보기를 끊지 않게.
import { api } from './api.js';
import { esc, safeUrl, imageSrc, icons, toast } from './dom.js';
import { emptyState, errorState, sectionEmpty, sectionNotice, friendlyError, freshnessText, recentChannels, liveFirst, liveLabel, recentState, keepListFocus, lacksThumbs, THUMB_FILL_DELAY_MS, THUMB_FILL_TRIES, RECENT_CLEARED_EVENT } from './cards.js';
import { liveIcon, liveModeSwitch } from './live-mode.js';
import { refreshIcon } from './page-header.js';
import { swapContent } from './motion.js';
import { withRefreshVeil } from './refresh-veil.js';
import { verifiedBadge } from './verified-badge.js';
import { arrangeLives, categoryChipGroups, categoryChipsHtml, sortSegment, withoutFollowed } from './pages-common.js';
import { popularCountText } from './pages-popular.js';
import { newAwareCard } from './pages-following.js';
import { patchLiveGrid } from './live-grid.js';
import { announcePolite, afterLayout, watchEdges, keepScrollTop } from './a11y.js';
import { LeadImage } from './lead-image.js';

export { liveIcon };

/** 50 — 사이드바·홈·추가 서랍과 같은 크기라야 api.js 가 같은 요청으로 합친다(예전 24 는 따로 갔다). */
const POPULAR_SIZE = 50;
/** 구역마다 처음 보이는 카드 수 — 나머지는 '더 보기'. */
const FOLD = 12;
const RECENT_SIZE = 6;
const CHIP_LIMIT = 8;
/** 이만큼 기다려도 다 오지 않으면 온 구역부터 그린다 — 예전엔 가장 느린 요청 하나가 화면 전체를 스켈레톤에 묶었다.
 *  그 전에는 한 번에 그린다(중복 빼기·최근 시청의 방송 상태가 나중에 바뀌며 카드가 움직이지 않게). */
const PARTIAL_AFTER_MS = 1200;
/** 이 폭부터 스포트라이트의 첫 카드가 대표 방송으로 커진다(live-studio.css 의 catalog 540px 와 같다). */
const FEATURE_MIN_WIDTH = 540;
const SORT_KEY = 'cview.live.sort';

const readSort = () => { try { return localStorage.getItem(SORT_KEY) === 'recent' ? 'recent' : 'viewers'; } catch { return 'viewers'; } };
const SKELETON_CARD = '<div class="sk-card"><div class="sk thumb-sk"></div><div class="sk line"></div><div class="sk line short"></div></div>';
const skeletonCards = (n) => `<div class="grid live-sk-grid" aria-hidden="true">${SKELETON_CARD.repeat(n)}</div>`;
const FOLLOW_ALL = `<button class="link-btn see-all" data-live-goto="following">팔로잉 화면 ${icons.chevronRight}</button>`;
const POPULAR_ALL = `<button class="link-btn see-all" data-live-goto="popular">전체 방송 ${icons.chevronRight}</button>`;

// 인기 목록에서 팔로잉 빼기(withoutFollowed)는 pages-common.js(순수 함수) — 예전 가져오기 경로를 위해 다시 내보낸다.
export { withoutFollowed };

/** 최근 시청 한 칸 — 방송 중으로 확인된 채널만 라이브를 연다. 오프라인일 수 있음·확인 중·확인 실패는 채널 화면으로(cards.js
 *  bindCardOpen 의 data-open-channel) — 예전엔 꺼진 방송을 열려다 실패했다. 채널 화면은 방송 상태를 새로 받아 '라이브 보기'를 보인다. */
function recentItem(r, live, state) {
  const act = live ? '라이브 보기' : '채널 보기';
  const avatar = safeUrl(r.channelImageUrl);
  const meta = live ? `<b>LIVE</b> ${esc(live.viewerCountText)}명${live.categoryName ? `<span class="recent-cat"> · ${esc(live.categoryName)}</span>` : ''}` : state;
  return `<button class="recent-item${live ? ' is-live' : ''}" data-channel-id="${esc(r.channelId)}" data-channel-name="${esc(r.channelName)}" data-channel-image="${esc(avatar)}"${live ? '' : ' data-open-channel'} title="${act}">
    ${avatar ? `<img loading="lazy" decoding="async" class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="avatar"></span>'}
    <span class="recent-text"><span class="recent-name ellipsis"><strong>${esc(r.channelName || r.channelId)}</strong>${verifiedBadge(live)}</span>
    <span class="recent-meta ellipsis">${meta}</span><span class="sr-only">, ${act}</span></span>
    <span class="recent-play" aria-hidden="true">${live ? icons.play : icons.chevronRight}</span>
  </button>`;
}

export class LivePage {
  /** `modeSwitch` — 보조 창(?w=player)에는 전환 버튼을 두지 않는다(이벤트를 메인 창에서만 건다). */
  constructor(content, { isLoggedIn, getAuth = () => null, modeSwitch = true }) {
    this.isLoggedIn = isLoggedIn;
    this.getAuth = getAuth;
    this.links = modeSwitch; // 보조 창에는 사이드바가 없다 — 다른 메뉴로 가면 돌아올 길이 없어 '전체 보기'도 두지 않는다
    this.root = document.createElement('section');
    this.root.className = 'page';
    this.root.dataset.page = 'live';
    this.root.hidden = true;
    const section = (id, title) => `<section class="live-sec" data-live-sec="${id}" aria-labelledby="live-sec-${id}">
        <div class="section-head"><h2 class="section-title" id="live-sec-${id}">${title}<span class="count" hidden></span></h2><div class="grow"></div><div class="live-sec-act"></div></div>
        <div class="studio-columns" aria-hidden="true"><span>채널</span><span>방송 제목</span><span>경과</span><span>시청자</span></div>
        <div class="live-list"></div><div class="live-foot"></div>
      </section>`;
    this.sort = readSort();
    this.root.innerHTML = `
      <header class="page-header" data-tauri-drag-region>
        <h1 class="page-title">라이브</h1>
        ${modeSwitch ? liveModeSwitch('live') : ''}
        <div class="grow" data-tauri-drag-region></div>
        <button class="icon-btn round" data-action="refresh" title="새로고침" aria-label="새로고침">${refreshIcon}</button>
      </header>
      <div class="live-scroll">
        <div class="list-toolbar live-tools">
          <div class="segmented" role="group" aria-label="방송 범위">
            <button class="seg" data-scope="all">전체</button><button class="seg" data-scope="follow">팔로잉</button><button class="seg" data-scope="popular">인기</button>
          </div>
          <input type="search" class="follow-find" data-live-query placeholder="이 목록에서 제목·채널·카테고리 찾기" aria-label="볼 방송 찾기 — 제목·채널·카테고리" autocomplete="off" spellcheck="false">
          ${sortSegment(this.sort)}
          <div class="segmented" role="group" aria-label="방송 배치">
            <button class="seg" data-catalog="cards">카드</button><button class="seg" data-catalog="rows">목록</button><button class="seg" data-catalog="spot">스포트라이트</button>
          </div>
          <span class="list-meta"><span class="list-count" aria-live="polite"></span><span class="freshness"></span></span>
          <div class="chips" role="group" aria-label="카테고리 필터"></div>
        </div>
        <div class="page-body">
          ${section('recent', '최근 시청')}${section('follow', '방송 중인 팔로잉')}${section('popular', '인기 라이브')}
          <div class="live-none" hidden></div>
        </div>
      </div>`;
    content.append(this.root);
    this.body = this.root.querySelector('.page-body');
    this.tools = this.root.querySelector('.live-tools');
    this.input = this.tools.querySelector('[data-live-query]');
    this.chips = this.tools.querySelector('.chips');
    this.listCount = this.tools.querySelector('.list-count');
    this.freshEl = this.tools.querySelector('.freshness');
    this.none = this.root.querySelector('.live-none');
    this.secs = Object.fromEntries(['recent', 'follow', 'popular'].map((id) => {
      const el = this.root.querySelector(`[data-live-sec="${id}"]`);
      return [id, { el, count: el.querySelector('.count'), act: el.querySelector('.live-sec-act'), list: el.querySelector('.live-list'), foot: el.querySelector('.live-foot'), actHtml: null, grid: null }];
    }));
    this.seq = 0;
    this.recentSeq = 0;
    this.resetAccount();
    this.data = { recent: null, follow: null, popular: null };
    this.lead = new LeadImage(() => { if (!this.root.hidden) this.paint(); });
    let saved;
    try { saved = localStorage.getItem('cview.live.catalog'); } catch { /* 저장소 사용 불가 */ }
    this.layout(['rows', 'spot'].includes(saved) ? saved : 'cards');
    this.bind();
    this.chipsEdge = watchEdges(this.chips); // 넘친 쪽 끝 흐림(data-edge)
  }

  /** 앞 계정의 팔로잉과 그 목록에서 고른 거르기를 버린다. */
  resetAccount() {
    if (this.data) this.data.follow = null;
    this.lastTop = 0;
    this.scope = 'all';
    this.feature = null;
    this.error = { follow: null, popular: null };
    this.category = '';
    this.query = '';
    if (this.input) this.input.value = '';
    this.open = { follow: false, popular: false };
  }

  layout(value) {
    this.root.dataset.catalog = value;
    this.mark('catalog', value);
  }

  /** 도구 줄에서 고른 칸 — 판은 .active 를 따라 미끄러지고 낭독기는 aria-pressed 를 읽는다. */
  mark(key, value) {
    for (const b of this.tools.querySelectorAll(`[data-${key}]`)) {
      const on = b.dataset[key] === value;
      if (b.classList.contains('active') !== on) b.classList.toggle('active', on);
      if (b.getAttribute('aria-pressed') !== String(on)) b.setAttribute('aria-pressed', String(on));
    }
  }

  bind() {
    this.scroll = this.root.querySelector('.live-scroll');
    this.scroll.addEventListener('scroll', () => {
      if (!this.root.hidden) this.lastTop = this.scroll.scrollTop;
    }, { passive: true });
    this.root.querySelector('[data-action="refresh"]').addEventListener('click', () => withRefreshVeil(this.root, () => this.show(true)));
    this.input.addEventListener('input', () => { this.query = this.input.value; this.paint(); });
    this.input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey) return; // 한글 조합 중 Enter·Esc 는 글자 확정·취소
      if (e.key === 'Enter' && this.query.trim()) {
        // 찾은 첫 방송을 연다 — 빈 칸이면 아무것도 열지 않는다(카테고리 찾기와 같은 규칙)
        e.preventDefault();
        //   맞는 방송이 없고 최근 시청에만 있으면 그 첫 채널(누른 것과 같게 — 방송 중이 아니면 채널 화면)
        (this.body.querySelector('.live-sec:not([hidden]) .card[data-channel-id]') || this.body.querySelector('.live-sec:not([hidden]) .recent-item'))?.click();
      } else if (e.key === 'Escape' && this.input.value) {
        e.preventDefault(); // 첫 Esc 는 찾기만 지운다(초점은 그대로)
        this.clearFilters({ category: false });
      }
    });
    this.root.addEventListener('click', (e) => {
      const layout = e.target.closest('[data-catalog]');
      if (layout && this.tools.contains(layout)) {
        this.layout(layout.dataset.catalog);
        try { localStorage.setItem('cview.live.catalog', layout.dataset.catalog); } catch { /* 이번 창만 */ }
        this.paint();
        return;
      }
      const scope = e.target.closest('[data-scope]');
      if (scope) { this.scope = scope.dataset.scope; this.feature = null; this.paint(); return; }
      const step = e.target.closest('[data-feature-step]');
      if (step && this.featureIds?.length) {
        const ids = this.featureIds;
        const at = (ids.indexOf(this.feature) + Number(step.dataset.featureStep) + ids.length) % ids.length;
        this.feature = ids[at];
        this.paint();
        const find = (l) => l.channelId === this.feature;
        const live = this.data.follow?.find(find) || this.data.popular?.find(find);
        if (live) announcePolite(`대표 방송 ${at + 1}/${ids.length}: ${liveLabel(live)}`); // 초점은 단추에 남아 바뀐 방송을 알 수 없다
        return;
      }
      const sort = e.target.closest('[data-sort]');
      if (sort) { this.setSort(sort.dataset.sort); return; }
      const cat = e.target.closest('[data-cat]');
      if (cat) { this.category = cat.dataset.cat; this.paint(); return; }
      const goto = e.target.closest('[data-live-goto]');
      if (goto) {
        const route = goto.dataset.liveGoto;
        const params = route === 'search' ? { query: this.query.trim() } : route === 'popular' ? { tab: 'live' } : {};
        window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route, params } }));
        return;
      }
      if (e.target.closest('[data-live-clear]')) { this.clearFilters(); this.input.focus({ preventScroll: true }); return; }
      const more = e.target.closest('[data-live-more]');
      if (more) this.toggleMore(more.dataset.liveMore, e.detail === 0);
    });
    // 시청 기록을 지우면 '최근 시청'도 바로 비운다 — 예전엔 다음 새로고침까지 지운 채널이 남았다(홈·사이드바는 비웠다).
    window.addEventListener(RECENT_CLEARED_EVENT, () => {
      this.recentSeq += 1; // 진행 중인 조회의 늦은 응답이 지운 기록을 되살리지 않게
      if (!this.data.recent) return;
      this.data.recent = [];
      this.paint();
    });
  }

  setSort(sort) {
    if (sort === this.sort) return;
    this.sort = sort;
    this.feature = null; // 새 순서의 첫 방송이 대표다
    try { localStorage.setItem(SORT_KEY, sort); } catch { /* 이번 실행만 */ }
    this.mark('sort', sort);
    this.paint();
  }

  clearFilters({ category = true } = {}) {
    this.query = '';
    this.input.value = '';
    if (category) { this.category = ''; this.scope = 'all'; }
    this.paint();
  }

  /** 구역 펼치기·접기 — 키보드로 펼치면 처음 드러난 카드로 초점을 옮긴다. */
  toggleMore(id, keyboard) {
    this.open[id] = !this.open[id];
    this.paint();
    const sec = this.secs[id];
    if (this.open[id]) { if (keyboard) sec.list.querySelectorAll('.card-open')[FOLD]?.focus(); return; }
    // 접으면 단추가 위로 사라진다 — 구역 머리가 보이게
    if (sec.el.getBoundingClientRect().top < this.root.querySelector('.live-scroll').getBoundingClientRect().top) sec.el.scrollIntoView({ block: 'start' });
  }

  async show(refresh = false) {
    const seq = ++this.seq;
    const loggedIn = this.isLoggedIn();
    // 계정이 바뀌면 앞 계정의 팔로잉을 버린다. 시작 때는 닉네임이 늦게 오므로 빈 닉네임 → 닉네임은 같은 계정으로 본다.
    const owner = loggedIn ? (this.getAuth() || {}).nickname || '' : null;
    if (this.owner !== undefined && this.owner !== owner && !(this.owner === '' && owner)) this.resetAccount();
    this.owner = owner;
    if (!loggedIn) { this.data.follow = []; this.error.follow = null; }
    clearTimeout(this.fillTimer);
    clearTimeout(this.partialTimer);
    this.settled = false;
    this.partial = false;
    // 지난 오류 화면이면 스켈레톤부터 — 목록이 있으면 그대로 두고 온 것만 고친다(스크롤·초점 유지)
    for (const id of ['follow', 'popular']) if (!this.data[id]) this.error[id] = null;
    this.paint();
    // WebKit은 컨테이너가 숨었다 다시 나타날 때 내부 스크롤 위치를 잃기도 한다.
    if (!refresh && this.lastTop && !this.root.hidden && !this.scroll.scrollTop) this.scroll.scrollTop = this.lastTop;
    this.partialTimer = setTimeout(() => { if (seq === this.seq) { this.partial = true; this.paint(); } }, PARTIAL_AFTER_MS);
    const stale = [];
    const take = async (id, job) => {
      try {
        const got = await job;
        if (seq !== this.seq) return; // 늦게 온 앞 요청이 새 목록을 덮지 않게
        this.data[id] = [...new Map((got || []).map((l) => [l.channelId, l])).values()]; // 같은 채널이 두 번 와도 카드는 하나
        this.error[id] = null;
      } catch (e) {
        if (seq !== this.seq) return;
        // 보던 목록이 있으면 지키고 알리기만 한다(팔로잉·방송&클립과 같은 규칙) — 예전엔 자동 새로고침이 한 번 실패해도 목록이 오류로 바뀌었다
        if (this.data[id]) stale.push(e);
        else this.error[id] = e;
      }
      if (this.partial) this.paint();
    };
    await Promise.all([
      loggedIn ? take('follow', api.followingLives(refresh)) : null,
      take('popular', api.popularLives(POPULAR_SIZE, refresh)),
      this.loadRecent(seq),
    ]);
    if (seq !== this.seq) return;
    clearTimeout(this.partialTimer);
    this.settled = true;
    if (!stale.length) { this.loadedAt = Date.now(); this.staleTold = false; }
    this.paint();
    if (stale.length && !this.staleTold) {
      this.staleTold = true; // 자동 새로고침마다 같은 알림을 띄우지 않는다
      toast(`방송 목록을 새로 불러오지 못해 지난 목록을 보입니다 — ${friendlyError(stale[0])}`, 3200);
    }
    this.fillThumbsLater(refresh);
  }

  /** '다시 시도' — 스켈레톤부터 다시. */
  retry() { return this.show(true); }

  async loadRecent(seq) {
    const mine = ++this.recentSeq;
    // 시청 기록(DB)을 먼저 — 이 브라우저 기록은 카드 클릭으로 연 채널만 적혀, 팔레트·채널 화면·알림·작업 공간 복원으로
    // 본 채널은 홈 '최근 본 채널'에는 있는데 여기엔 없었다(홈과 같은 순서).
    let list = null;
    try { list = await api.recentChannels(RECENT_SIZE); } catch { /* 아래 로컬 기록 */ }
    if (seq !== this.seq || mine !== this.recentSeq) return;
    this.data.recent = (Array.isArray(list) && list.length ? list : recentChannels()).slice(0, RECENT_SIZE);
    if (this.partial) this.paint();
  }

  /** 썸네일이 빈 팔로잉 카드가 남았으면 조금 뒤 다시 불러 채운다(횟수 제한, 팔로잉 화면과 같은 규칙). */
  fillThumbsLater(refresh) {
    const lacking = lacksThumbs(this.data.follow);
    if (refresh || !lacking) this.fillTries = 0;
    if (!lacking || (this.fillTries || 0) >= THUMB_FILL_TRIES) return;
    this.fillTries = (this.fillTries || 0) + 1;
    this.fillTimer = setTimeout(() => { if (!this.root.hidden) this.show(false); }, THUMB_FILL_DELAY_MS);
  }

  // ── 그리기 ─────────────────────────────────────

  /** 내려 본 목록은 보던 구역을 제자리에 두고 고친다. 맨 위에 있으면 재지 않는다(자동 갱신마다 배치를 당기지 않게). */
  paint() {
    if (this.lastTop > 0 && !this.root.hidden) keepScrollTop(this.scroll, this.body.querySelectorAll('.live-sec, .live-sec > *'), () => this.draw());
    else this.draw();
  }

  draw() {
    const { follow, popular, recent } = this.data;
    const ready = this.settled || this.partial;
    const loggedIn = this.owner !== null;
    const failed = ready && !popular && this.error.popular && (!loggedIn || (!follow && this.error.follow));
    this.body.setAttribute('aria-busy', String(!this.settled));
    if (failed) {
      this.tools.hidden = true;
      for (const s of Object.values(this.secs)) s.el.hidden = true;
      this.paintNone(errorState('방송 목록을 불러오지 못했습니다', this.error.popular));
      this.dropHiddenSkeletons();
      return;
    }
    // 이미 받은 목록은 다시 받는 동안에도 그대로, 처음 받는 구역만 때가 될 때까지 스켈레톤
    const shown = (id) => (this.data[id] && (ready || this.seen?.[id]) ? this.data[id] : null);
    this.seen = { follow: Boolean(shown('follow')), popular: Boolean(shown('popular')), recent: Boolean(shown('recent')) };
    // 범위 — 팔로잉이 보이지 않는 '인기'에서는 팔로우한 방송도 뺄 이유가 없다(겹쳐 보일 카드가 없다)
    const inScope = { follow: this.scope !== 'popular', popular: this.scope !== 'follow' };
    const lives = { follow: shown('follow'), popular: shown('popular') && (inScope.follow ? withoutFollowed(popular, follow) : popular) };
    const all = [...(lives.follow || []), ...(lives.popular || [])];
    const filter = { sort: this.sort, category: this.category, query: this.query };
    const filtering = Boolean(this.category || this.query.trim());
    const list = { follow: lives.follow && arrangeLives(lives.follow, filter), popular: lives.popular && arrangeLives(lives.popular, filter) };
    this.mark('scope', this.scope);
    for (const id of ['follow', 'popular']) if (!inScope[id]) list[id] = [];
    const scoped = ['follow', 'popular'].flatMap((id) => (inScope[id] && lives[id]) || []);
    const known = ['follow', 'popular'].some((id) => inScope[id] && this.seen[id]);
    const waiting = !known && ['follow', 'popular'].some((id) => inScope[id] && !(ready && this.error[id])); // 실패로 끝난 구역은 기다리지 않는다
    const hits = (list.follow?.length || 0) + (list.popular?.length || 0);

    this.tools.hidden = this.settled && !all.length && !filtering; // 거를 방송이 하나도 없으면 도구 줄도 뜻이 없다
    this.paintTools(scoped, hits, known, waiting);
    this.paintRecent(shown('recent') && recent, all.concat(popular || []), filtering);
    // 거르는 중에 맞는 방송이 없는 구역은 접는다 — 빈 상자 둘이 결과를 밀어내지 않게
    if (this.scope !== 'all') this.secs.recent.el.hidden = true;
    //   한 구역만 고른 범위에서는 아직 안 왔거나 실패한 구역을 그대로 보인다(안내까지 숨기면 '방송이 없다'로 읽힌다)
    for (const id of ['follow', 'popular']) {
      this.secs[id].el.hidden = !inScope[id] || (filtering && (this.scope === 'all' || Boolean(list[id])) && !list[id]?.length);
    }
    // 첫 구역의 카드를 재사용한다. 시청·채널 정보·멀티 추가와 미리보기 위임은 그대로 유지한다.
    const first = list.follow?.length ? 'follow' : 'popular';
    const featured = this.root.dataset.catalog === 'spot' && !filtering ? list[first] : null;
    this.featureIds = featured?.map(x => x.channelId) || [];
    if (featured?.length) {
      const index = Math.max(0, this.featureIds.indexOf(this.feature));
      this.feature = this.featureIds[index];
      // 고른 방송만 앞으로 — 목록을 통째로 돌리면 순위가 바뀔 때마다 맨 위 방송이 '더 보기' 뒤로 숨었다
      list[first] = [featured[index], ...featured.slice(0, index), ...featured.slice(index + 1)];
    }
    this.heroId = featured?.length && this.scroll.clientWidth >= FEATURE_MIN_WIDTH ? this.feature : null;
    if (this.heroId) this.lead.grow(list[first][0], this.secs[first].list);
    for (const id of ['follow', 'popular']) this.secs[id].el.classList.toggle('featured', id === first && !!featured?.length);
    const steps = this.featureIds.length > 1
      ? `<button class="icon-btn round" data-feature-step="-1" title="이전 대표 방송" aria-label="이전 대표 방송">${icons.chevronLeft}</button><span class="studio-feature-count" aria-hidden="true">${this.featureIds.indexOf(this.feature) + 1} / ${this.featureIds.length}</span><button class="icon-btn round" data-feature-step="1" title="다음 대표 방송" aria-label="다음 대표 방송">${icons.chevronRight}</button>`
      : '';
    this.paintLives('follow', list.follow, filtering, {
      action: (first === 'follow' ? steps : '') + (loggedIn && this.links ? FOLLOW_ALL : ''),
      empty: loggedIn
        ? sectionEmpty(icons.following, '지금 방송 중인 팔로잉 채널이 없습니다', '팔로우한 채널이 방송을 시작하면 여기에 나타납니다')
        : sectionEmpty(icons.following, '로그인이 필요해요', '로그인하면 팔로우한 채널의 방송이 여기에 모여요', '<button class="btn primary" data-action="login">로그인</button>'),
      fail: '팔로잉 라이브를 불러오지 못했습니다',
    });
    this.paintLives('popular', list.popular, filtering, {
      action: (first === 'popular' ? steps : '') + (this.links ? POPULAR_ALL : ''),
      empty: popular?.length
        ? sectionEmpty(icons.popular, '인기 방송이 모두 위 팔로잉에 있습니다', '전체 방송에서 다른 방송을 찾아보세요')
        : sectionEmpty(icons.popular, '지금 볼 수 있는 인기 라이브가 없습니다', '잠시 뒤 다시 확인해 주세요', '<button class="btn" data-retry>다시 확인</button>'),
      fail: '인기 라이브를 불러오지 못했습니다',
    });
    this.dropHiddenSkeletons();
    const q = this.query.trim();
    this.paintNone(filtering && !hits && known
      ? emptyState('조건에 맞는 방송이 없습니다', q ? `지금 보이는 방송 중 '${q}'이(가) 들어간 방송이 없습니다` : `지금 '${this.category}' 방송이 없습니다`,
        `<div class="error-actions"><button class="btn" data-live-clear>찾기·필터 지우기</button>${q && this.links ? '<button class="btn primary" data-live-goto="search">검색에서 찾기</button>' : ''}</div>`)
      : '');
    // 처음 받은 내용까지만 떠오르고, 그 뒤 고치기·화면에 돌아오기에는 등장 모션을 끈다(motion.css .no-enter)
    if (this.settled) { if (this.drawn) this.body.classList.add('no-enter'); this.drawn = true; }
  }

  /** 접힌 구역에 남은 스켈레톤을 치운다 — 보이지 않아도 남아 '불러오는 중'으로 읽히고 노드만 차지한다(기록이 없는 최근 시청). */
  dropHiddenSkeletons() {
    for (const { el, list } of Object.values(this.secs)) if (el.hidden && list.querySelector('.sk')) list.replaceChildren();
  }

  paintNone(html) {
    this.none.hidden = !html;
    if (html) keepListFocus(this.none, () => swapContent(this.none, html)); else this.none.replaceChildren();
  }

  /** 개수·칩은 고른 범위의 방송(all)만 센다 — 누른 결과와 같게. */
  paintTools(all, hits, known, waiting) {
    const text = known ? popularCountText(hits, all.length) : '';
    if (this.listCount.textContent !== text) this.listCount.textContent = text;
    const at = freshnessText(this.loadedAt);
    if (this.freshEl.textContent !== at) this.freshEl.textContent = at;
    const chips = !waiting // 받지 못했으면 개수 없이 '전체'와 고른 카테고리만 — 걸어 둔 카테고리를 풀 수 있게
      ? `<button class="chip${this.category === '' ? ' active' : ''}" data-cat="" aria-pressed="${this.category === ''}">전체${known ? ` <span class="chip-count">${all.length}</span>` : ''}</button>${categoryChipsHtml(categoryChipGroups(all, this.category, CHIP_LIMIT), this.category)}`
      : '<span class="sk sk-chip" aria-hidden="true"></span>'.repeat(6);
    if (this.chipsHtml !== chips) {
      this.chipsHtml = chips;
      keepListFocus(this.chips, () => swapContent(this.chips, chips));
      if (this.chipsEdge) afterLayout(this.chips, this.chipsEdge); // 상자 크기는 그대로라 크기 관찰이 오지 않는다
    }
  }

  paintRecent(recent, lives, filtering) {
    const { el, list } = this.secs.recent;
    const byId = new Map(lives.map((l) => [l.channelId, l]));
    // 카테고리를 고르면 방송 목록에 집중한다. 찾기는 채널 이름으로 최근 시청에도 건다.
    const q = this.query.trim().toLowerCase();
    const items = recent && (q ? recent.filter((r) => String(r.channelName || '').toLowerCase().includes(q)) : recent);
    el.hidden = Boolean(this.category) || (items ? !items.length : filtering);
    if (el.hidden) return;
    const state = recentState(this.error.follow || this.error.popular, this.seen.follow && this.seen.popular);
    const html = items
      ? `<div class="recent-row">${liveFirst(items, byId).map((r) => recentItem(r, byId.get(r.channelId), state)).join('')}</div>`
      : `<div class="recent-row" aria-hidden="true">${'<div class="sk live-recent-sk"></div>'.repeat(RECENT_SIZE)}</div>`;
    if (this.recentHtml === html) return;
    this.recentHtml = html;
    const held = document.activeElement?.closest?.('.recent-item');
    const id = held && list.contains(held) ? held.dataset.channelId : null;
    keepListFocus(list, () => swapContent(list, html));
    watchEdges(list.querySelector('.recent-row'));
    // 방송 상태가 바뀌면 data-open-channel 이 붙거나 빠져 위 선택자로는 같은 칸을 못 찾는다 — 채널로 찾는다
    if (id && !held.isConnected && !list.contains(document.activeElement)) list.querySelector(`.recent-item[data-channel-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }

  paintLives(id, lives, filtering, { action, empty, fail }) {
    const sec = this.secs[id];
    if (sec.el.hidden) return;
    sec.count.hidden = !lives?.length;
    if (lives?.length) {
      const n = lives.length.toLocaleString('ko-KR');
      if (sec.count.textContent !== n) sec.count.textContent = n;
    }
    if (sec.actHtml !== action) {
      sec.actHtml = action;
      keepListFocus(sec.act, () => swapContent(sec.act, action)); // '다음 대표 방송'을 키보드로 연달아 누를 수 있게
    }
    const error = !this.data[id] && this.error[id];
    let foot = '';
    if (lives?.length) {
      let grid = sec.grid?.isConnected && sec.grid.parentElement === sec.list ? sec.grid : sec.list.querySelector(':scope > .grid[data-live-grid]');
      if (!grid) {
        sec.list.innerHTML = '<div class="grid" data-live-grid></div>';
        grid = sec.list.firstElementChild;
      }
      sec.grid = grid;
      // 거르는 중이면 맞는 방송을 모두 보인다(접힌 곳에 숨기지 않게)
      const folds = !filtering && lives.length > FOLD;
      patchLiveGrid(grid, folds && !this.open[id] ? lives.slice(0, FOLD) : lives,
        (l) => newAwareCard(l, { image: this.lead.has(l, this.heroId) ? 'hero' : 'live' }));
      if (folds) foot = `<button class="btn more-btn" data-live-more="${id}" aria-expanded="${this.open[id]}">${this.open[id] ? '접기' : `${(lives.length - FOLD).toLocaleString('ko-KR')}개 더 보기`}</button>`;
    } else {
      sec.grid = null;
      const html = lives ? empty : error && (this.settled || this.partial) ? sectionNotice(fail, error) : skeletonCards(id === 'follow' ? 4 : 8);
      keepListFocus(sec.list, () => swapContent(sec.list, html));
    }
    if (sec.footHtml !== foot) {
      sec.footHtml = foot;
      keepListFocus(sec.foot, () => swapContent(sec.foot, foot));
    }
  }
}
