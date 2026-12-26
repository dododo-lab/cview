// 통합 검색 화면 그리기 — 결과 탭·구역(선반/격자)·실패/대기 칸·더 보기 칸 바꾸기·카드 붙이기·선반 재기(SearchPage 메서드 묶음).
//   2026-12-09 pages.js 에서 옮겼다(내용 그대로). `this` 는 SearchPage 다 — pages-search.js 가 mixMethods(SearchPage, searchRenderMethods) 로 붙인다.
import { esc, icons } from './dom.js';
import { swapContent } from './motion.js';
import { liveGrid, liveCard, channelRow, emptyState, friendlyError, keepListFocus } from './cards.js';
import { vodCard, clipCard, fillVodProgress } from './channel.js';
import { afterLayout } from './a11y.js';
import { arrangeLives } from './pages-common.js';

/** 검색 › 라이브 탭 정렬 [id, 이름] — 관련순은 서버가 준 순서 그대로. */
export const SEARCH_LIVE_SORTS = [['relevance', '관련순'], ['viewers', '시청자순'], ['recent', '최근 시작']];

/** 검색 › 라이브 탭 정렬·거르기 — 관련순이면 서버 순서를 지킨 채 거르기만. 순수 함수. */
export function arrangeSearchLives(lives, { sort = 'relevance', hideAdult = false, excludeIds = null } = {}) {
  const opts = { hideAdult, excludeIds };
  if (sort !== 'viewers' && sort !== 'recent') {
    // 거르기만 — 쓰지 않을 시청자순 정렬을 돌리고 다시 원 순서로 거르지 않는다(arrangeLives 와 같은 조건, 40차 T-R17)
    return lives.filter((l) => !(excludeIds && excludeIds.size && excludeIds.has(l.channelId)) && !(hideAdult && l.adult));
  }
  return arrangeLives(lives, { ...opts, sort });
}

// 전체 탭 미리보기 — 구역마다 한 줄 가로 선반에 이만큼까지. 넘치면 '전체 보기'로 그 탭을 연다.
const PREVIEW = { lives: 8, channels: 8, videos: 12, clips: 16 };
// 구역 이름을 단추 이름에 넣는다 — 네 선반 모두 '이전/다음'이라 낭독기로는 어느 선반인지 몰랐다.
const shelfNav = (title) => `<div class="shelf-nav" hidden><button class="icon-btn round" data-shelf="-1" title="이전" aria-label="${title} 이전">${icons.chevronLeft}</button><button class="icon-btn round" data-shelf="1" title="다음" aria-label="${title} 다음">${icons.chevronRight}</button></div>`;

export const searchRenderMethods = {
  /** 다시보기·클립 탭 아래 칸(더 보기·불러오는 중·다시 시도)만 바꾼다. 그 칸이 없으면 false(다시 그리기). */
  patchMoreBox(attr, state, label, tab = 'videos') {
    if (this.tab !== tab || !(tab === 'videos' ? this.videos : this.clips)) return false;
    const old = this.body.querySelector(':scope > .search-results > :last-child');
    if (!old || !old.matches(`.load-more, .search-source-error:has([${attr}])`)) return false;
    const html = this.moreBoxHtml(state, label, attr);
    const had = old.contains(document.activeElement);
    if (!html) { old.remove(); this.moreFocus = false; return true; }
    old.insertAdjacentHTML('afterend', html);
    const next = old.nextElementSibling;
    old.remove();
    if (had || this.moreFocus) {
      const btn = next.matches('button:not([disabled])') ? next : next.querySelector('button');
      if (btn) { btn.focus({ preventScroll: true }); this.moreFocus = false; } else this.moreFocus = true;
    }
    return true;
  },

  /** 다시보기 다음 쪽 — 격자에 새 카드만 붙이고 개수·아래 칸을 맞춘다. 다시보기 탭이 아니면 false. */
  appendVideos(fresh) {
    const ok = this.appendCards('videos', fresh.map((x) => vodCard(x, this.vodProgress.get(String(x.videoNo)))).join(''), this.videos, '다시보기', 'data-vod-more');
    if (ok) fillVodProgress(this.body, this.vodProgress);
    return ok;
  },

  /** 클립 다음 쪽 — 앞 목록이 그대로일 때 새 카드만 붙인다. 클립 탭 격자가 없으면 false(다시 그리기). */
  appendClips(fresh) {
    return this.appendCards('clips', fresh.map(clipCard).join(''), this.clips, '클립', 'data-clip-more');
  },

  /** 자기 탭 격자 끝에 카드 HTML 을 붙이고 탭·제목 개수와 아래 칸을 맞춘다. 그 탭 격자가 없으면 false. */
  appendCards(tab, html, state, label, attr) {
    const sec = this.tab === tab && this.body.querySelector(`.search-section[data-section="${tab}"]`);
    const grid = sec && sec.querySelector(':scope > .grid');
    if (!grid) return false;
    if (html) grid.insertAdjacentHTML('beforeend', html);
    const count = `${state.items.length}${state.hasMore ? '+' : ''}`;
    const tabCount = this.body.querySelector(`.search-tabs [data-stab="${tab}"] .seg-count`);
    if (tabCount && tabCount.textContent !== count) tabCount.textContent = count;
    const head = sec.querySelector('.section-title .count');
    if (head && head.textContent !== count) head.textContent = count;
    if (!this.patchMoreBox(attr, state, label, tab)) {
      // 아래 칸이 없었다(더 보기가 없던 상태) — 새로 생겨야 하면 붙인다
      const more = this.moreBoxHtml(state, label, attr);
      if (more) this.body.querySelector('.search-results')?.insertAdjacentHTML('beforeend', more);
    }
    return true;
  },

  /** 아래 칸 HTML — 불러오는 중(비활성 단추) · 실패(다시 시도) · 더 보기 · 없음. */
  moreBoxHtml(state, label, attr) {
    if (state.loading) return '<button class="btn load-more" disabled>불러오는 중…</button>';
    if (state.error) return `<div class="search-source-error" role="alert"><span><strong>${label}${label === '클립' ? '을' : '를'} 더 불러오지 못했습니다</strong><small>${esc(friendlyError(state.error))}</small></span><button class="btn" ${attr}>다시 시도</button></div>`;
    if (state.hasMore) return `<button class="btn load-more" ${attr}>더 보기</button>`;
    return '';
  },

  renderResults({ enter = false } = {}) {
    if (!this.query) return;
    const mainFailed = !this.result && !this.mainPending;
    const vodFailed = !this.videos && !this.videosPending;
    const { lives, channels } = this.result || { lives: [], channels: [] };
    const errs = (this.result && this.result.errors) || {};
    const v = this.videos || { items: [], hasMore: false };
    const c = this.clips || { items: [], hasMore: false };
    const videos = v.items;
    const clips = c.items;
    // 라이브 탭에서만 정렬·거르기 — 전체 탭 미리보기는 서버 순서 그대로
    const liveTab = this.tab === 'lives' && lives.length > 0;
    const shownLives = liveTab ? arrangeSearchLives(lives, {
      sort: this.liveSort,
      hideAdult: this.liveFilters.adult,
      excludeIds: this.liveFilters.followed ? this.followedIds : null,
    }) : lives;
    const liveTools = liveTab ? `<div class="list-toolbar search-live-tools">
        <div class="segmented" role="group" aria-label="라이브 정렬">${SEARCH_LIVE_SORTS.map(([id, l]) => `<button class="seg${this.liveSort === id ? ' active' : ''}" data-slive-sort="${id}" aria-pressed="${this.liveSort === id}">${l}</button>`).join('')}</div>
        ${this.isLoggedIn() /* [69차] 로그아웃이면 방송&클립처럼 끈 칩 — 눌러도 거를 목록이 없었다 */
    ? `<button class="chip${this.liveFilters.followed ? ' active' : ''}" data-slive-filter="followed" aria-pressed="${this.liveFilters.followed}" title="팔로우한 채널은 팔로잉에서 따로 볼 수 있습니다">팔로우 제외</button>`
    : '<button class="chip" data-slive-filter="followed" aria-pressed="false" disabled title="로그인하면 팔로우한 채널을 뺄 수 있습니다">팔로우 제외</button>'}
        <button class="chip${this.liveFilters.adult ? ' active' : ''}" data-slive-filter="adult" aria-pressed="${this.liveFilters.adult}">19 제외</button>
      </div>${shownLives.length ? '' : emptyState('거르기에 맞는 라이브가 없습니다', '거르기를 풀면 더 볼 수 있습니다')}` : '';
    const n = (failed, count, more = false, pending = false) => (pending ? '…' : failed ? '실패' : `${count}${more ? '+' : ''}`);
    const mp = Boolean(this.mainPending || this.mainRetrying); // 다시 찾는 중엔 탭도 '실패'가 아니라 '…'
    const tabs = [
      ['all', '전체', ''],
      ['lives', '라이브', n(mainFailed || (errs.live && !lives.length), lives.length, false, mp)],
      ['channels', '채널', n(mainFailed || (errs.channel && !channels.length), channels.length, false, mp)],
      ['videos', '다시보기', n(vodFailed, videos.length, v.hasMore, Boolean(this.videosPending || this.videosRetrying))],
      ['clips', '클립', n(mainFailed || (errs.clip && !clips.length), clips.length, c.hasMore, mp)],
    ];
    const tabBar = `<div class="segmented search-tabs" role="tablist" aria-label="검색 결과 종류">${tabs.map(([id, l, cnt]) => `<button class="seg${this.tab === id ? ' active' : ''}${cnt === '실패' ? ' failed' : ''}" role="tab" aria-selected="${this.tab === id}" tabindex="${this.tab === id ? 0 : -1}" data-stab="${id}">${l}${cnt ? ` <span class="seg-count">${cnt}</span>` : ''}</button>`).join('')}</div>`;
    // 구역 — 전체 탭은 한 줄 선반(preview), 자기 탭은 줄바꿈 격자(full). 제목 옆 개수는 탭과 같은 값.
    // count — 거르기로 일부만 보일 때 '보이는 수/전체'(탭의 전체 개수와 같은 값을 함께 보인다).
    const sec = (id, title, items, preview, full, more = false, count = null) => {
      if (!items.length) return '';
      const own = this.tab === id;
      if (this.tab !== 'all' && !own) return '';
      const limit = PREVIEW[id];
      const seeAll = !own && (items.length > limit || more) ? `<button class="link-btn see-all" data-stab="${id}">전체 보기${icons.chevronRight}</button>` : '';
      return `<section class="search-section" data-section="${id}"><div class="section-head"><h2 class="section-title">${title} <span class="count">${count ?? `${items.length}${more ? '+' : ''}`}</span></h2><div class="grow"></div>${own ? '' : shelfNav(title)}${seeAll}</div>${own ? full(items) : preview(items.slice(0, limit))}</section>`;
    };
    // 실패한 쪽 — "결과 없음"과 구분해 알리고 그쪽만 다시 받는다
    const failBox = (kind, label, err, retrying) => (retrying
      ? `<div class="search-source-error" role="status">${esc(label)} 다시 찾는 중…</div>`
      : `<div class="search-source-error" role="alert"><span><strong>${esc(label)} 검색에 실패했습니다</strong><small>${esc(friendlyError(err))}</small></span><button class="btn" data-search-retry="${kind}">다시 시도</button></div>`);
    const on = (...ids) => this.tab === 'all' || ids.includes(this.tab);
    // 아직 받는 중인 쪽(먼저 온 쪽만 그린 동안) — 실패와 구분해 '찾는 중'
    const waitBox = (label) => `<div class="search-source-error search-source-pending" role="status">${esc(label)} 찾는 중…</div>`;
    // 여러 구역에 걸친 상태(받는 중·전체 실패)는 탭 아래 한 번, 한 구역만 실패·대기면 그 구역 자리에 붙인다(다른 구역은 그대로).
    const top = [
      on('lives', 'channels', 'clips') && this.mainPending ? waitBox('라이브·채널·클립') : '',
      on('lives', 'channels', 'clips') && mainFailed ? failBox('main', '라이브·채널', this.mainError, this.mainRetrying) : '',
    ].join('');
    const at = {
      lives: !mainFailed && errs.live && on('lives') ? failBox('main', '라이브', errs.live, this.mainRetrying) : '',
      channels: !mainFailed && errs.channel && on('channels') ? failBox('main', '채널', errs.channel, this.mainRetrying) : '',
      videos: on('videos') && this.videosPending ? waitBox('다시보기') : on('videos') && vodFailed ? failBox('videos', '다시보기', this.videosError, this.videosRetrying) : '',
      clips: !mainFailed && errs.clip && !clips.length && on('clips') ? failBox('main', '클립', errs.clip, this.mainRetrying) : '',
    };
    const errors = top + Object.values(at).join('');
    const moreBox = (state, label, attr) => this.moreBoxHtml(state, label, attr);
    const vodWithProgress = (x) => vodCard(x, this.vodProgress.get(String(x.videoNo)));
    let more = '';
    if (this.tab === 'videos' && this.videos) more = moreBox(v, '다시보기', 'data-vod-more');
    if (this.tab === 'clips' && this.clips) more = moreBox(c, '클립', 'data-clip-more');
    const html = [
      liveTools,
      at.lives,
      sec('lives', '라이브', shownLives, (x) => `<div class="shelf search-preview">${x.map(liveCard).join('')}</div>`, liveGrid, false,
        shownLives.length !== lives.length ? `${shownLives.length}/${lives.length}` : null),
      at.channels,
      sec('channels', '채널', channels, (x) => `<div class="shelf search-preview channel-shelf">${x.map(channelRow).join('')}</div>`, (x) => `<div class="channel-list">${x.map(channelRow).join('')}</div>`),
      at.videos,
      sec('videos', '다시보기', videos, (x) => `<div class="shelf search-preview">${x.map(vodWithProgress).join('')}</div>`, (x) => `<div class="grid">${x.map(vodWithProgress).join('')}</div>`, v.hasMore),
      at.clips,
      sec('clips', '클립', clips, (x) => `<div class="shelf search-preview clip-preview">${x.map(clipCard).join('')}</div>`, (x) => `<div class="grid clip-grid">${x.map(clipCard).join('')}</div>`, c.hasMore),
    ].join('');
    // 빈 상태 — 탭마다 무엇이 없는지 말한다. 클립은 더 보기로 비슷한 채널까지 넓힐 수 있다.
    const emptyText = {
      all: '검색 결과가 없습니다',
      lives: '지금 방송 중인 채널이 없습니다',
      channels: '채널을 찾지 못했습니다',
      videos: '다시보기가 없습니다',
      clips: c.hasMore ? '검색한 채널에 맞는 클립이 아직 없습니다' : '클립이 없습니다',
    };
    const empty = !html && !errors ? emptyState(emptyText[this.tab] || emptyText.all, `'${this.query}'과(와) 일치하는 항목이 없습니다. 철자를 확인하거나 더 짧은 낱말로 찾아 보세요`) : '';
    // 보던 결과를 다시 그릴 때(더 보기·다시 시도·응답 도착)는 카드 등장을 다시 돌리지 않는다 — 예전엔 더 보기 한 번에
    // 보이던 카드가 두 번(불러오는 중·도착) 투명해졌다가 다시 떠올랐다. 첫 결과와 탭 바꾸기는 떠오른다(swapContent).
    const act = document.activeElement;
    if (act && this.body.contains(act) && act.matches('.load-more, [data-search-retry], [data-vod-more], [data-clip-more]')) this.moreFocus = true;
    // [69차] 늦게 온 쪽(다시보기·본 결과)으로 다시 그려도 보던 탭·카드·정렬 단추의 초점을 지킨다 — 예전엔 문서 처음으로 떨어졌다
    keepListFocus(this.body, () => swapContent(this.body, `<div class="search-results">${tabBar}${top}${html}${empty}${more}</div>`, enter));
    // 누른 '더 보기'·'다시 시도'가 지워졌다 다시 생겨 초점이 문서 처음으로 떨어졌다 — 새 단추로 옮긴다(불러오는 중엔 비활성이라 도착 뒤에).
    if (this.moreFocus && !this.body.contains(document.activeElement)) {
      const next = this.body.querySelector('.load-more:not([disabled]), [data-search-retry], [data-vod-more], [data-clip-more]');
      if (next) { next.focus({ preventScroll: true }); this.moreFocus = false; }
      else if (!this.body.querySelector('.load-more[disabled]')) this.moreFocus = false;
    }
    // 선반 재기는 레이아웃 뒤·그리기 전에 — 막 갈아 끼운 결과를 바로 재면 그 자리에서 문서 레이아웃을 당겼다(35차 R02).
    afterLayout(this.body, () => this.fitShelves());
    fillVodProgress(this.body, this.vodProgress); // 다시보기 카드 본 만큼 막대 — 처음 보는 번호만 묻는다
  },

  /** 넘치는 선반에만 화살표를 보이고, 오른쪽에 더 있으면 끝을 흐린다. */
  fitShelves(only = null) {
    // 모두 잰 뒤에 쓴다 — 선반마다 재고 쓰기를 번갈아 하면 둘째 선반부터 재기마다 레이아웃을 다시 당겼다(선반 4개에 3회, 35차 R02).
    const shelves = only ? [only] : [...this.body.querySelectorAll('.search-preview')];
    const fits = shelves.map((shelf) => {
      const max = shelf.scrollWidth - shelf.clientWidth;
      return { shelf, over: max > 1, more: max > 1 && shelf.scrollLeft < max - 1, start: max > 1 && shelf.scrollLeft > 1 };
    });
    // 바뀐 것만 쓴다 — 스크롤 중 같은 값을 다시 쓰지 않게
    for (const { shelf, over, more, start } of fits) {
      if (shelf.classList.contains('has-more') !== more) shelf.classList.toggle('has-more', more);
      const nav = shelf.closest('.search-section')?.querySelector('.shelf-nav');
      if (nav && nav.hidden !== !over) nav.hidden = !over;
      // [69차] 끝에 닿은 쪽 단추는 눌러도 움직이지 않는다 — 흐리게(초점은 남게 aria-disabled)
      const [prev, next] = nav ? nav.querySelectorAll('[data-shelf]') : [];
      if (prev && prev.getAttribute('aria-disabled') !== String(!start)) prev.setAttribute('aria-disabled', String(!start));
      if (next && next.getAttribute('aria-disabled') !== String(!more)) next.setAttribute('aria-disabled', String(!more));
    }
  },
};
