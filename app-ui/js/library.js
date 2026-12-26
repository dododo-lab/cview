// 보관함 — 원본 LibraryHubView / VODBrowseView / RecentFavoritesView / 북마크 목록.
// VOD-01 팔로우 채널 다시보기·이어 보기·나중에 보기, NAV-08 허브,
// NAV-09 즐겨찾기·최근 시청(DB, 지우기), PLY-17 북마크 목록·삭제. 첫 탭 "개요"는 나머지 탭 전부를 카드로 요약한다.
// 인기 클립(VOD-04)은 사이드바 '방송&클립' › 클립 탭으로 옮겼다(pages.js). 옛 경로 library?tab=clips 는 app.js navigate 가 그리로 보낸다.
import { api, listen, Events } from './api.js';
import { esc, safeUrl, toast, imageSrc } from './dom.js';
import { swapContent } from './motion.js';
import { emptyState, loadingState, errorState, forgetRecentChannels, keepListFocus, friendlyError } from './cards.js';
import { vodCard, fillVodProgress, relativeDate, formatDuration } from './channel.js';
import { continueCard } from './media.js';
import { mountDownloads } from './downloads.js';
import { syncTabs, bindTabKeys, keepScrollOnReturn } from './a11y.js';
import { refreshVeiled } from './refresh-veil.js';
import { summarizeSection, overviewCard, overviewLayout, RECENT_LIMIT } from './library-overview.js';
import { confirmCleanup } from './stats.js';
import { deferDelete } from './confirm.js';
import { CHANNEL_SOCIAL_EVENT } from './channel-actions.js';
import { imeComposing } from './search-suggest.js';

export const libraryIcon = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 4h4v16H4zM10 4h4v16h-4zM16.2 4.4l3.8-1 4 15.5-3.8 1z" transform="scale(.92) translate(1 1)"/></svg>';

const TABS = [
  ['overview', '개요'],
  ['vods', '팔로우 다시보기'],
  ['continue', '이어 보기'],
  ['later', '나중에 보기'],
  ['favorites', '즐겨찾기'],
  ['recent', '최근 시청'],
  ['bookmarks', '북마크'],
  ['downloads', '다운로드'],
];
const TAB_IDS = new Set(TABS.map(([id]) => id));
/** 개요 카드 순서 — 탭 순서 그대로(개요 자신은 빼고). */
const SECTIONS = TABS.filter(([id]) => id !== 'overview');
const SECTION_LABELS = new Map(SECTIONS);
/** 네트워크로 받는 탭은 잠깐 기억해 개요 → 탭(또는 그 반대)으로 옮겨 갈 때 다시 받지 않는다. */
const NET_CACHE_MS = 60_000;

function channelRowSaved(c) {
  const avatar = safeUrl(c.channelImageUrl);
  return `
    <button class="recent-item" data-open-channel-id="${esc(c.channelId)}" data-channel-name="${esc(c.channelName || '')}" data-channel-image="${esc(avatar)}">
      ${avatar ? `<img loading="lazy" decoding="async" class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="avatar"></span>'}
      <span class="recent-text"><span class="recent-name">${c.isFavorite ? '<span class="fav-mark" aria-hidden="true">★</span><span class="sr-only">즐겨찾기 </span>' : ''}<span class="ellipsis" title="${esc(c.channelName || c.channelId)}">${esc(c.channelName || c.channelId)}</span></span>
      <span class="recent-meta ellipsis">${c.lastWatched ? `${esc(relativeDate(new Date(c.lastWatched).toISOString()))} 시청` : '즐겨찾기'}</span></span>
    </button>`;
}

// 지우는 중(되돌리기 시간)인 북마크 — 그사이 탭을 오가 목록을 다시 그려도 다시 나타나지 않게 뺀다.
const deletingBookmarks = new Set();
// 되돌리기 시간 동안 숨겨 둔 이어 보기·나중에 보기 항목(`continue:<videoNo>` · `later:<videoNo>`) — 그새 탭을 다시 그려도 숨긴다.
const deletingShelf = new Set();
// 지우기를 마친 항목(`bookmarks:<id>` · `continue:<videoNo>` · `later:<videoNo>`) → 마친 순번. 지우기 전에 보낸 목록 조회가 늦게
// 와도 그 항목을 다시 넣지 않게 조회를 시작한 순번과 비교한다(39차 R01). 오래된 기록은 지울 때마다 몇 개만 남긴다.
const deletedAt = new Map();
let deleteSeq = 0;
function noteDeleted(key) {
  deletedAt.set(key, ++deleteSeq);
  if (deletedAt.size > 200) deletedAt.delete(deletedAt.keys().next().value);
}
/** 조회를 시작한 뒤(startSeq 다음) 지우기를 마친 항목인가. */
function deletedSince(key, startSeq) {
  const at = deletedAt.get(key);
  return at != null && at > startSeq;
}
/** 목록 항목의 지우기 키 — 북마크는 id, 이어 보기·나중에 보기는 영상 번호. */
const entryKey = (tab, x) => (tab === 'bookmarks' ? `bookmarks:${x.id}` : `${tab}:${x.videoNo}`);

const ICON_EDIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

function bookmarkRow(b) {
  const thumb = safeUrl(b.thumbnailUrl);
  // [64차] ✕ 이름은 '지우기' — 알림('북마크를 지웠습니다')·다른 목록(다운로드·금지어 ✕)과 같은 낱말. 예전엔 '삭제'.
  // [63차] ✎·✕ 의 낭독 이름에 제목 — 예전엔 줄마다 '메모 남기기'·'삭제'만 읽혀 Tab 으로 지날 때 어느 북마크인지 몰랐다
  return `
    <div class="bookmark-row" data-bookmark-id="${esc(b.id)}">
      <span class="bookmark-thumb">${thumb ? `<img loading="lazy" decoding="async" src="${esc(imageSrc(thumb, 'thumb'))}" alt="" referrerpolicy="no-referrer">` : ''}</span>
      <span class="bookmark-text">
        <strong class="ellipsis" title="${esc(b.liveTitle || '')}">${esc(b.liveTitle || '제목 없음')}</strong>
        <span class="ellipsis">${esc(b.channelName)}${b.categoryName ? ` · ${esc(b.categoryName)}` : ''} · 방송 ${esc(formatDuration(b.liveUptime))} 지점 · ${esc(relativeDate(new Date(b.capturedAt).toISOString()))}</span>
        ${b.note ? `<span class="bookmark-note ellipsis" title="${esc(b.note)}">✎ ${esc(b.note)}</span>` : ''}
      </span>
      <button class="icon-btn" data-lib="bookmark-note" title="${b.note ? '메모 고치기' : '메모 남기기'}" aria-label="${esc(`${b.liveTitle || '제목 없음'} ${b.note ? '메모 고치기' : '메모 남기기'}`)}">${ICON_EDIT}</button>
      <button class="btn ghost" data-lib="bookmark-channel" data-channel-id="${esc(b.channelId)}" aria-label="${esc(`${b.channelName || ''} 채널 보기`)}">채널 보기</button>
      <button class="icon-btn" data-lib="bookmark-delete" title="지우기" aria-label="${esc(`${b.liveTitle || '제목 없음'} 북마크 지우기`)}">${ICON_CLOSE}</button>
    </div>`;
}

/** 보관함 탭 도구 줄 끝의 결과 수 — 방송&클립·카테고리(2차 listMeta)와 같은 꼴. 찾는 중이면 '3/12개'. 순수 함수. */
export function libCountText(tab, total, shown, filtering = false) {
  if (!total) return '';
  const noun = tab === 'favorites' || tab === 'recent' ? '채널' : tab === 'bookmarks' ? '북마크' : '영상';
  const n = (v) => v.toLocaleString('ko-KR');
  return filtering && shown !== total ? `${noun} ${n(shown)}/${n(total)}개` : `${noun} ${n(total)}개`;
}

// 탭마다 찾기·정렬 — 받은 목록을 다시 받지 않고 화면에서만 거르고 늘어놓는다. 고른 정렬은 탭마다 기억한다.
const SORTS = {
  vods: [['', '최신 순'], ['channel', '채널 이름'], ['title', '제목']],
  continue: [['', '최근에 본 순'], ['left', '남은 시간 짧은 순'], ['channel', '채널 이름'], ['title', '제목']],
  later: [['', '담은 순'], ['short', '짧은 영상 순'], ['long', '긴 영상 순'], ['channel', '채널 이름'], ['title', '제목']],
  // 즐겨찾기는 저장소가 이미 이름순으로 준다(즐겨찾은 시각은 없다) — 예전 '저장 순'·'이름'은 같은 순서였다
  favorites: [['', '이름'], ['watched', '최근 시청 순']],
  recent: [['', '최근 순'], ['name', '이름']],
  bookmarks: [['', '최근 순'], ['old', '오래된 순'], ['channel', '채널 이름']],
};
const SORT_KEY = 'cview.library.sort';
function readSorts() {
  try { return JSON.parse(localStorage.getItem(SORT_KEY) || '{}') || {}; } catch { return {}; }
}
const collator = new Intl.Collator('ko');
/** 찾기·정렬 — 순수 함수(검사 가능). q 는 제목·채널·카테고리·메모에서 찾는다(대소문자 무시). */
export function sortFilter(list, { q = '', sort = '' } = {}) {
  const needle = q.trim().toLowerCase();
  let out = needle
    ? list.filter((x) => [x.title, x.videoTitle, x.liveTitle, x.channelName, x.channel?.channelName, x.channelId, x.channel?.channelId, x.categoryName, x.note].some((v) => v && String(v).toLowerCase().includes(needle)))
    : list.slice();
  const by = (f) => (a, b) => collator.compare(String(f(a) || ''), String(f(b) || ''));
  const left = (x) => Math.max(0, (x.duration || 0) - (x.position || 0));
  switch (sort) {
    case 'channel': out.sort(by((x) => x.channelName || x.channel?.channelName || x.channelId || x.channel?.channelId)); break;
    case 'name': out.sort(by((x) => x.channelName || x.channel?.channelName || x.channelId || x.channel?.channelId)); break;
    case 'title': out.sort(by((x) => x.title || x.videoTitle || x.liveTitle)); break;
    case 'watched': out.sort((a, b) => (b.lastWatched || 0) - (a.lastWatched || 0)); break;
    case 'left': out.sort((a, b) => left(a) - left(b)); break;
    case 'short': out.sort((a, b) => (a.duration || 0) - (b.duration || 0)); break;
    case 'long': out.sort((a, b) => (b.duration || 0) - (a.duration || 0)); break;
    case 'old': out = out.reverse(); break;
    default: break;
  }
  return out;
}

export class LibraryPage {
  constructor(content, { isLoggedIn, onOpenChannel }) {
    this.isLoggedIn = isLoggedIn;
    this.onOpenChannel = onOpenChannel;
    this.acceptsParams = true;
    this.tab = 'overview';
    this.root = document.createElement('section');
    this.root.className = 'page';
    this.root.dataset.page = 'library';
    this.root.hidden = true;
    this.root.innerHTML = `
      <header class="page-header" data-tauri-drag-region>
        <h1 class="page-title">보관함</h1>
        <span class="page-subtitle">다시보기 · 즐겨찾기 · 북마크 · 다운로드</span>
      </header>
      <div class="segmented page-tabs lib-tabs" role="tablist" aria-label="보관함">${TABS.map(([id, label]) => `<button class="seg" data-tab="${id}" role="tab">${label}</button>`).join('')}</div>
      <div class="lib-filters"></div>
      <div class="page-body"></div>`;
    content.append(this.root);
    this.body = this.root.querySelector('.page-body');
    this.filters = this.root.querySelector('.lib-filters');
    this.tabs = this.root.querySelector('.lib-tabs');
    this.seq = 0;
    this.cache = new Map();
    this.vodProgress = new Map();
    this.sorts = readSorts();
    this.query = '';
    this.lastList = null; // { tab, list } — 찾기·정렬을 바꿀 때 다시 받지 않고 그린다
    this.filters.addEventListener('input', (e) => {
      if (!e.target.matches('[data-lib-find]')) return;
      this.query = e.target.value;
      this.redrawList();
    });
    this.filters.addEventListener('change', (e) => {
      if (!e.target.matches('[data-lib-sort]')) return;
      this.sorts[this.tab] = e.target.value;
      try { localStorage.setItem(SORT_KEY, JSON.stringify(this.sorts)); } catch { /* 이번 실행만 */ }
      this.redrawList();
    });
    // 계정이 바뀌면(로그아웃·다른 계정 로그인) 기억해 둔 '팔로우 다시보기'를 버린다 — 예전엔 1분 안에 돌아오면 앞 계정의
    // 팔로우 채널 다시보기가 그대로 보였다.
    listen(Events.authChanged, () => { this.cache.clear(); this.vodProgress.clear(); }).catch(() => {});
    listen(Events.downloadUpdate, (d) => {
      if (this.root.hidden || this.tab !== 'overview') return;
      clearTimeout(this.dlOvTimer);
      this.dlOvTimer = setTimeout(() => {
        if (this.root.hidden || this.tab !== 'overview') return;
        const card = this.body.querySelector('.lib-ov-card[data-ov-section="downloads"]');
        if (card && !card.contains(document.activeElement)) {
          this.swapCard(card, overviewCard('downloads', SECTION_LABELS.get('downloads') || '다운로드', { status: 'ok', summary: summarizeSection('downloads', d) }));
        }
      }, 450);
    }).catch(() => {});
    bindTabKeys(this.tabs);
    this.picked = 0; // 탭을 누른 횟수 — 받는 중에 다른 탭을 눌렀다가 되돌아오면 앞의 자리를 잊는다
    this.place = keepScrollOnReturn(this.root, () => `${this.tab}/${this.picked}`);
    this.root.addEventListener('click', (e) => this.onClick(e));
    // 다른 곳(사이드바 메뉴·플레이어 창 별·채널 화면)에서 즐겨찾기가 바뀌면 보이는 즐겨찾기·최근 시청·개요를 다시 읽는다 —
    // 예전엔 탭을 다시 눌러야 맞춰졌다.
    window.addEventListener(CHANNEL_SOCIAL_EVENT, (e) => {
      if (this.root.hidden || !('favorite' in (e.detail || {}))) return;
      if (['favorites', 'recent', 'overview'].includes(this.tab)) this.load({ keep: true });
    });
  }

  /** [69차] ⌘R·뒤로 가기가 지금 탭을 지킨다 — 예전엔 처음 연 탭으로 돌아가며 찾기 낱말도 지웠다. */
  routeParams() { return { tab: this.tab }; }

  show(params = {}) {
    if (params.tab) {
      const tab = TAB_IDS.has(params.tab) ? params.tab : 'overview';
      // 다른 화면(홈 '전체 보기'·인사이트·팔레트)에서 다른 탭으로 들어오면 찾기 낱말도 새로 — 탭 단추로 바꿀 때와 같은 규칙.
      // 예전엔 앞 탭의 낱말이 남아, 새 탭이 '찾는 항목이 없습니다'로 열렸다.
      if (tab !== this.tab) this.query = '';
      this.tab = tab;
    }
    syncTabs(this.tabs, this.tab, this.body, 'lib');
    this.root.dataset.libTab = this.tab; // data-tab 이면 onClick 의 closest('[data-tab]') 가 루트까지 잡는다
    // 오른쪽 인사이트 패널은 개요와 다른 탭에서 보여 주는 내용이 다르다(개요에서는 요약을 겹치지 않고 정리할 것만).
    window.dispatchEvent(new CustomEvent('cview:insights-context', { detail: { route: 'library', tab: this.tab } }));
    // 직접 새로고침(덮개 아래)이면 보던 내용을 흐리게 둔 채 바꾼다. 이때는 기억해 둔 목록도 버린다.
    const keep = refreshVeiled(this.root);
    if (keep) this.cache.clear();
    // [66차] 본 만큼(이어 보기 위치)은 화면에 올 때마다 새로 — 예전엔 ⌘R·계정 변경 때만 비워, 다시보기를 보고 돌아와도 막대가
    //   없거나(처음 본 영상) 앞 % 그대로였다. 목록은 캐시를 쓰고 진행 막대만 다시 채운다(channel.js 와 같게).
    this.vodProgress.clear();
    const loading = this.load({ keep });
    const seq = this.seq;
    return loading.then(() => { if (seq === this.seq) this.place.again(); }); // 그사이 또 다녀왔으면 나중 것이 맞춘다
  }

  /** 누른 탭을 연다. */
  openTab(tab) {
    this.picked += 1;
    this.tab = tab;
    this.show();
  }

  /** 오류 화면의 "다시 시도" — 경로 매개변수가 아니라 지금 보는 탭을 다시 불러온다. */
  retry() {
    this.cache.clear();
    this.vodProgress.clear();
    return this.load();
  }

  /** 탭 하나의 데이터. 팔로우 다시보기는 잠깐 기억해 둔다. */
  fetchTab(tab) {
    const net = {
      vods: ['vods', () => api.followingVods(24, 3)],
    }[tab];
    if (net) {
      const [key, run] = net;
      const hit = this.cache.get(key);
      if (hit && Date.now() - hit.at < NET_CACHE_MS) return hit.promise;
      const promise = run();
      this.cache.set(key, { at: Date.now(), promise });
      promise.catch(() => { if (this.cache.get(key)?.promise === promise) this.cache.delete(key); });
      return promise;
    }
    switch (tab) {
      case 'continue': return api.vodContinueList(40);
      case 'later': return api.vodWatchLaterList();
      case 'favorites': return api.favoritesList();
      case 'recent': return api.recentChannels(RECENT_LIMIT);
      case 'bookmarks': return api.bookmarksList();
      case 'downloads': return api.downloadList();
      default: return Promise.resolve([]);
    }
  }

  /** 개요 카드 하나를 갈아 끼운다 — WebKit 은 @container 안의 새 카드를 뺀 채로 한 번 배치해, 내려 본 화면을 위로 당긴다(a11y.js keepScrollTop). */
  swapCard(card, html) {
    this.place.keep(this.body.querySelectorAll('.lib-ov > *'), () => { card.outerHTML = html; }, '.lib-ov-card');
  }

  /** 개요 — 카드 틀을 먼저 그리고, 탭마다 받는 대로 제 카드만 채운다(느린 탭이 다른 카드를 붙잡지 않게). */
  renderOverview(seq, { keep = false, only = null } = {}) {
    const sections = only ? SECTIONS.filter(([id]) => id === only) : SECTIONS;
    if (!only && !(keep && this.body.querySelector('.lib-ov'))) this.body.innerHTML = overviewLayout(SECTION_LABELS);
    const put = (id, label, state) => {
      if (seq !== this.seq) return;
      const card = this.body.querySelector(`.lib-ov-card[data-ov-section="${id}"]`);
      if (!card) return;
      // 카드 안 단추(다시 시도·제목)에 초점이 있었으면 새 카드로 옮긴다 — 예전엔 '다시 시도'를 누르면 초점이 문서 처음으로 떨어졌다.
      const had = card.contains(document.activeElement);
      this.swapCard(card, overviewCard(id, label, state));
      if (had) {
        const fresh = this.body.querySelector(`.lib-ov-card[data-ov-section="${id}"]`);
        (fresh?.querySelector('[data-ov-retry]') || fresh?.querySelector('.lib-ov-title'))?.focus({ preventScroll: true });
      }
    };
    return Promise.all(sections.map(async ([id, label]) => {
      if (only) put(id, label, { status: 'loading' });
      if (id === 'vods' && !this.isLoggedIn()) { put(id, label, { status: 'login' }); return; }
      try {
        let data = await this.fetchTab(id);
        // 지우는 중(되돌리기 대기)인 북마크는 개요에서도 뺀다 — 예전엔 개요 카드가 지운 북마크를 개수·최근 줄에 셌다.
        if (id === 'bookmarks' && Array.isArray(data)) data = data.filter((b) => !deletingBookmarks.has(b.id));
        // 이어 보기·나중에 보기에서 빼는 중(되돌리기 대기)인 영상도 — 예전엔 ✕ 를 누르고 개요로 오면 그 영상이 개수·최근 줄에 남았다.
        if ((id === 'continue' || id === 'later') && Array.isArray(data)) data = data.filter((v) => !deletingShelf.has(`${id}:${v.videoNo}`));
        put(id, label, { status: 'ok', summary: summarizeSection(id, data) });
      } catch (error) {
        put(id, label, { status: 'error', error });
      }
    }));
  }

  renderFilters() {
    if (this.tab === 'vods' && !this.isLoggedIn()) {
      this.filters.innerHTML = '';
      return;
    }
    const sorts = SORTS[this.tab];
    const tools = sorts ? `
      <input type="search" class="follow-find lib-find" data-lib-find placeholder="${this.tab === 'favorites' || this.tab === 'recent' ? '채널 찾기' : '제목·채널 찾기'}" aria-label="이 목록에서 찾기" value="${esc(this.query)}">
      <select class="select lib-sort" data-lib-sort aria-label="정렬">${sorts.map(([v, l]) => `<option value="${v}" ${(this.sorts[this.tab] || '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <span class="lib-count muted" aria-live="polite"></span>` : '';
    this.filters.innerHTML = tools + (this.tab === 'recent'
      ? '<button class="btn ghost" data-lib="recent-clear" aria-haspopup="dialog">최근 시청 기록 지우기…</button>' : '');
  }

  syncRecentClear(hasItems) {
    const btn = this.filters.querySelector('[data-lib="recent-clear"]');
    if (btn) btn.disabled = !hasItems;
  }

  updateCount(list, shown) {
    const count = this.filters.querySelector('.lib-count');
    if (!count) return;
    const text = libCountText(this.tab, list.length, shown.length, Boolean(this.query.trim()));
    if (count.textContent !== text) count.textContent = text;
  }

  /** 받은 목록 → 화면(찾기·정렬 적용). 개수 칸도 맞춘다. */
  listHtml(tab, list, shown = sortFilter(list, { q: this.query, sort: this.sorts[tab] || '' })) {
    this.updateCount(list, shown);
    if (tab === 'recent') this.syncRecentClear(list.length > 0);
    // [69차] 빈 목록 위의 찾기·정렬은 할 일이 없다 — 숨긴다(찾던 글이 있거나 초점이 있으면 둔다)
    for (const el of this.filters.querySelectorAll('[data-lib-find], [data-lib-sort]')) {
      const hide = !list.length && !this.query.trim() && el !== document.activeElement;
      if (el.hidden !== hide) el.hidden = hide;
    }
    this.shownCache = { tab, shown };
    if (list.length && !shown.length) return emptyState('찾는 항목이 없습니다', `'${this.query.trim()}'이(가) 들어간 항목이 없습니다`, '<button class="btn" data-lib="find-clear">검색 지우기</button>');
    switch (tab) {
      case 'vods': return list.length ? `<div class="grid">${shown.map((v) => vodCard(v, this.vodProgress.get(String(v.videoNo)))).join('')}</div>` : emptyState('최근 다시보기가 없습니다');
      case 'continue': return list.length ? `<div class="grid">${shown.map((v) => continueCard(v, { remove: 'continue' })).join('')}</div>` : emptyState('이어 볼 다시보기가 없습니다', '다시보기를 보다 멈추면 여기에 남습니다');
      case 'later': return list.length ? `<div class="grid">${shown.map((v) => continueCard(v, { remove: 'later' })).join('')}</div>` : emptyState('나중에 볼 다시보기가 없습니다', '다시보기 화면의 "나중에 보기"로 담을 수 있습니다');
      case 'favorites': return list.length ? `<div class="recent-row">${shown.map(channelRowSaved).join('')}</div>` : emptyState('즐겨찾기한 채널이 없습니다', '채널 화면의 ☆ 버튼으로 추가할 수 있습니다');
      case 'recent': return list.length ? `<div class="recent-row">${shown.map(channelRowSaved).join('')}</div>` : emptyState('최근 시청 기록이 없습니다');
      case 'bookmarks': return list.length ? `<div class="bookmark-list">${shown.map(bookmarkRow).join('')}</div>` : emptyState('북마크가 없습니다', '시청 중 북마크 버튼(또는 B 키)으로 지금 장면을 남길 수 있습니다');
      default: return '';
    }
  }

  redrawList() {
    const last = this.lastList;
    if (!last || last.tab !== this.tab) return;
    const list = last.list.filter((x) => !(last.tab === 'bookmarks' ? deletingBookmarks.has(x.id) : deletingShelf.has(`${last.tab}:${x.videoNo}`)));
    // 거른·늘어놓은 결과가 지난번 그린 것과 같으면(같은 항목·같은 순서) 목록을 다시 쓰지 않는다 — 예전엔 낱말을 한 글자 칠
    // 때마다 일치 항목이 그대로여도 전체 목록(나중에 보기·북마크 최대 1만 개)의 카드를 새로 만들어 갈아 끼웠다(39차 R04).
    const shown = sortFilter(list, { q: this.query, sort: this.sorts[last.tab] || '' });
    const drawn = this.drawn;
    if (drawn && drawn.tab === last.tab && drawn.box === this.body.firstElementChild && drawn.box && drawn.items.length === shown.length
      && drawn.items.every((x, i) => x === shown[i])) {
      this.updateCount(list, shown);
      return;
    }
    this.body.innerHTML = this.listHtml(last.tab, list, shown);
    this.noteDrawn(last.tab, shown);
    if (last.tab === 'vods') fillVodProgress(this.body, this.vodProgress);
  }

  /** 지금 그린 목록(항목 참조·그릇) — 같은 결과면 redrawList 가 다시 쓰지 않는다. 빈 결과(안내)는 적지 않는다. */
  noteDrawn(tab, shown) {
    this.drawn = shown.length ? { tab, items: shown, box: this.body.firstElementChild } : null;
  }

  /** 전체 목록의 지우기를 마친 항목을 기억한 목록에서도 뺀다 — 예전엔 화면의 줄만 지워, 되돌리기 시간이 지난 뒤 찾기·정렬을
   *  바꾸면 지운 항목이 다시 나타났다(39차 R01). */
  forgetEntry(tab, key) {
    noteDeleted(key);
    const last = this.lastList;
    if (last && last.tab === tab) last.list = last.list.filter((x) => entryKey(tab, x) !== key);
    if (this.drawn && this.drawn.tab === tab) this.drawn = null;
  }

  async load({ keep = false } = {}) {
    const seq = ++this.seq;
    // 앞 탭의 그린 목록(그릇 DOM)을 놓는다 — 개요·다운로드 탭은 아래에서 목록을 적지 않고 돌아가, 북마크(최대 1만 줄)를 본 뒤 개요로
    // 가도 떨어진 목록·그림 트리를 붙잡았다(PR #217 리뷰).
    this.drawn = null;
    if (this.unmountDownloads) { this.unmountDownloads(); this.unmountDownloads = null; }
    // [68차] 같은 탭을 다시 불러올 때(기록 지우기 확인·다른 창의 즐겨찾기 변경) 찾기 칸·'지우기' 단추에 있던 초점과 글자 자리를 지킨다 —
    //   예전엔 도구 줄을 새로 만들어 초점이 body 로 떨어지고, 찾기 칸에 쓰던 중이면 커서가 사라졌다.
    keepListFocus(this.filters, () => this.renderFilters());
    if (this.tab === 'overview') { await this.renderOverview(seq, { keep }); return; }
    // 로딩 화면으로 바꿨으면 기억한 목록도 놓는다 — 예전엔 받는 동안 찾기·정렬을 바꾸면 redrawList 가 옛 목록을 로딩 화면 위에 그려
    // 로딩→옛 목록→새 목록(실패면 오류→옛 목록)으로 깜빡였고, 북마크 1만 개면 낱말마다 1만 줄을 다시 만들었다(42차 N-08).
    // 바꾼 찾기·정렬은 this.query·this.sorts 에 남아 응답을 그릴 때 적용된다.
    if (!keep) { this.body.innerHTML = loadingState(); this.lastList = null; this.shownCache = null; }
    const needsLogin = this.tab === 'vods';
    if (needsLogin && !this.isLoggedIn()) {
      this.lastList = null;
      this.body.innerHTML = emptyState('로그인이 필요합니다', '팔로우한 채널의 다시보기를 모아 보여 드립니다', '<button class="btn primary" data-action="login">로그인</button>');
      return;
    }
    let html = '';
    let drawnTab = null;
    const startDeletes = deleteSeq;
    try {
      switch (this.tab) {
        case 'vods': case 'continue': case 'later': case 'favorites': case 'recent': {
          const tab = this.tab;
          let list = await this.fetchTab(tab);
          if (seq !== this.seq) return;
          // 조회를 보낸 뒤 지우기를 마친 항목은 늦게 온 응답에 있어도 뺀다
          if (deleteSeq !== startDeletes) list = list.filter((v) => !deletedSince(`${tab}:${v.videoNo}`, startDeletes));
          this.lastList = { tab, list };
          html = this.listHtml(tab, list.filter((v) => !deletingShelf.has(`${tab}:${v.videoNo}`)));
          drawnTab = tab;
          break;
        }
        case 'downloads': {
          const box = document.createElement('div');
          box.className = 'dl-box';
          // 다운로드 목록을 받는 동안(저장소가 느리면 수백 ms) 빈 화면이 아니라 불러오는 중을 보인다 — mountDownloads 가 채운다
          box.innerHTML = loadingState();
          this.body.innerHTML = '';
          this.body.append(box);
          const unmount = await mountDownloads(box);
          if (seq !== this.seq) { unmount(); return; } // 붙이는 사이 다른 탭으로 — 남은 구독을 바로 푼다
          this.unmountDownloads = unmount;
          return;
        }
        case 'bookmarks': {
          let all = await this.fetchTab('bookmarks');
          if (seq !== this.seq) return;
          if (deleteSeq !== startDeletes) all = all.filter((b) => !deletedSince(`bookmarks:${b.id}`, startDeletes));
          this.lastList = { tab: 'bookmarks', list: all };
          html = this.listHtml('bookmarks', all.filter((b) => !deletingBookmarks.has(b.id)));
          drawnTab = 'bookmarks';
          break;
        }
        default: break;
      }
    } catch (e) {
      html = errorState('보관함을 불러오지 못했습니다', e);
      if (seq === this.seq) { this.lastList = null; this.shownCache = null; } // 오류 화면 위에 옛 목록을 다시 그리지 않게
    }
    // 보던 목록을 새로 받은 것으로 바꿀 때(⌘R·즐겨찾기 변경)는 격자·카드 등장을 다시 돌리지 않는다(swapContent).
    if (seq !== this.seq) return;
    keepListFocus(this.body, () => swapContent(this.body, html)); // [69차] ⌘R·다른 창의 즐겨찾기 변경에도 보던 줄의 초점을 지킨다
    // 새로 받은 목록은 새 항목 참조라 다음 찾기에서 한 번은 다시 그린다 — 그린 목록을 적어 둔다.
    const last = this.lastList;
    this.drawn = null;
    if (drawnTab && last && last.tab === drawnTab && this.shownCache?.tab === drawnTab) this.noteDrawn(drawnTab, this.shownCache.shown);
    if (drawnTab === 'vods') fillVodProgress(this.body, this.vodProgress);
  }

  async onClick(e) {
    // 개요 '영상' 묶음 머리의 '인기 클립' — 방송&클립 › 클립 탭으로
    const out = e.target.closest('[data-goto-popular]');
    if (out) { window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'popular', params: { tab: out.dataset.gotoPopular } } })); return; }
    const again = e.target.closest('[data-ov-retry]');
    if (again) { this.renderOverview(this.seq, { only: again.dataset.ovRetry }); return; }
    // 개요 카드 — 안의 다른 단추(로그인 등)가 아니면 카드 어디를 눌러도 그 탭으로
    const go = e.target.closest('[data-ov-go]');
    if (go && !e.target.closest('button:not([data-ov-go]), a')) {
      // [76차] 키보드로 눌렀으면 초점을 새 탭 단추로 — 카드가 로딩 화면으로 바뀌며 초점이 문서 처음으로 떨어졌다
      const hadFocus = go.contains(document.activeElement);
      this.openTab(go.dataset.ovGo);
      const tabBtn = this.tabs.querySelector(`[data-tab="${this.tab}"]`);
      tabBtn?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      if (hadFocus) tabBtn?.focus({ preventScroll: true });
      return;
    }
    const tab = e.target.closest('.lib-tabs [data-tab]');
    if (tab) {
      if (tab.dataset.tab !== this.tab) this.query = ''; // 찾기 낱말은 탭마다 새로
      this.openTab(tab.dataset.tab);
      return;
    }
    // 카드 안 ✕(이어 보기·나중에 보기에서 빼기) — 카드 열기보다 먼저 본다.
    const shelfRemove = e.target.closest('[data-lib="shelf-remove"]');
    if (shelfRemove) { this.removeFromShelf(shelfRemove); return; }
    const vod = e.target.closest('[data-vod-no]');
    if (vod) { window.dispatchEvent(new CustomEvent('cview:open-vod', { detail: { videoNo: Number(vod.dataset.vodNo) } })); return; }
    const clip = e.target.closest('[data-clip-uid]');
    if (clip) { window.dispatchEvent(new CustomEvent('cview:open-clip', { detail: { clipUid: clip.dataset.clipUid } })); return; }
    const ch = e.target.closest('[data-open-channel-id]');
    if (ch) { this.onOpenChannel(ch.dataset.openChannelId); return; }
    const a = e.target.closest('[data-lib]');
    if (!a) return;
    if (a.dataset.lib === 'find-clear') {
      // [69차] 찾기 결과가 비면 바로 지우는 단추(설정 '검색 지우기'와 같게)
      this.query = '';
      const f = this.filters?.querySelector('[data-lib-find]');
      if (f) f.value = '';
      this.redrawList();
      f?.focus({ preventScroll: true });
      return;
    }
    if (a.dataset.lib === 'recent-clear') {
      // 최근 시청 목록은 시청 기록 저장소(DB)에 있고 앱 안에서 되돌릴 수 없다 — 통계 › 데이터 관리의
      // '최근 시청 목록 비우기'와 같은 데이터라 같은 확인 모달(대상·영향·복구 + 지우기 전 백업)로 묻는다.
      const ok = await confirmCleanup('recent');
      if (!ok) { if (a.isConnected) a.focus(); return; }
      if (a.getAttribute('aria-disabled') === 'true') return;
      a.setAttribute('aria-disabled', 'true'); // [69차] disabled 는 초점을 문서 처음으로 떨어뜨렸다 — 받는 동안만 막는다
      try {
        if (ok.backup) {
          try { await api.dataBackupNow(); } catch (er) { toast(`백업하지 못해 지우지 않았습니다 — ${friendlyError(er)}`, 5000); return; }
        }
        await api.recentChannelsClear();
        forgetRecentChannels();
        toast(ok.backup ? '백업한 뒤 최근 시청 기록을 지웠습니다' : '최근 시청 기록을 지웠습니다', 1800);
        this.load();
        this.filters?.querySelector('[data-lib-find]')?.focus({ preventScroll: true });
      } catch (er) { toast(friendlyError(er)); } finally { a.removeAttribute('aria-disabled'); }
    } else if (a.dataset.lib === 'bookmark-delete') {
      // 한 항목 — 바로 숨기고 되돌리기 시간이 지나면 지운다(confirm.js 규칙 2).
      const row = a.closest('[data-bookmark-id]');
      const id = row.dataset.bookmarkId;
      deferDelete({
        message: '북마크를 지웠습니다',
        hide: () => {
          const had = row.contains(document.activeElement);
          row.hidden = true;
          deletingBookmarks.add(id);
          if (this.lastList?.tab === 'bookmarks') {
            const visible = this.lastList.list.filter((b) => !deletingBookmarks.has(b.id));
            this.updateCount(visible, sortFilter(visible, { q: this.query, sort: this.sorts.bookmarks || '' }));
          }
          // 키보드로 지웠으면 초점을 다음(없으면 앞) 북마크의 ✕ 로 — 숨긴 줄과 함께 문서 맨 앞으로 빠지지 않게
          if (had) {
            const rest = [...this.body.querySelectorAll('.bookmark-row:not([hidden]) [data-lib="bookmark-delete"]')];
            (rest.find((x) => row.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING) || rest.pop() || this.activeTab())?.focus();
          }
          this.showEmptyIfAllHidden('.bookmark-row');
        },
        // 되돌리면 지금 화면의 줄을 다시 보인다 — 그사이 목록을 다시 그렸으면 그 줄은 새 목록에 없으니 다시 불러온다.
        restore: () => {
          deletingBookmarks.delete(id);
          if (row.isConnected) {
            row.hidden = false;
            if (this.lastList?.tab === 'bookmarks') {
              const visible = this.lastList.list.filter((b) => !deletingBookmarks.has(b.id));
              this.updateCount(visible, sortFilter(visible, { q: this.query, sort: this.sorts.bookmarks || '' }));
            }
          } else if (this.tab === 'bookmarks') this.load();
          else if (this.tab === 'overview') this.renderOverview(this.seq, { only: 'bookmarks' });
        },
        commit: async () => { await api.bookmarkDelete(id); this.forgetEntry('bookmarks', `bookmarks:${id}`); deletingBookmarks.delete(id); row.remove(); },
      });
    } else if (a.dataset.lib === 'bookmark-note') {
      this.editBookmarkNote(a.closest('[data-bookmark-id]'));
    } else if (a.dataset.lib === 'bookmark-channel') {
      this.onOpenChannel(a.dataset.channelId);
    }
  }

  /** 마지막 줄까지 지웠을 때 초점이 갈 곳 — 고른 탭(빈 안내로 바뀌면 줄도 찾기 칸도 없다). */
  activeTab() { return this.root.querySelector('[role="tab"][aria-selected="true"]'); }

  /**
   * [64차] 마지막 보이는 항목을 지웠으면(되돌리기 대기) 빈 안내로 바꾼다 — 예전엔 숨긴 줄만 남아 목록 자리가 텅 빈 채였다
   * ('북마크가 없습니다'·'이어 볼 다시보기가 없습니다'가 다시 들어와야 보였다). 지우는 중인 항목은 redrawList 가 뺀다.
   * 되돌리면 숨긴 줄이 문서에 없으니 restore 가 목록을 다시 불러온다.
   */
  showEmptyIfAllHidden(rowSel) {
    if (this.lastList?.tab !== this.tab || this.body.querySelector(`${rowSel}:not([hidden])`)) return;
    this.drawn = null;
    this.redrawList();
  }

  /** 북마크 메모 — 줄 안에서 바로 고친다(Enter 저장 · Esc 취소, 비우면 지움). 예전엔 메모를 남길 곳이 없어 북마크가 늘면 구별이 안 됐다. */
  editBookmarkNote(row) {
    if (!row || row.querySelector('.bookmark-note-form')) return;
    const id = row.dataset.bookmarkId;
    const item = this.lastList?.tab === 'bookmarks' ? this.lastList.list.find((b) => b.id === id) : null;
    const text = row.querySelector('.bookmark-text');
    const form = document.createElement('form');
    form.className = 'bookmark-note-form';
    form.innerHTML = '<input type="text" maxlength="200" placeholder="이 장면 메모 (비우면 지움)" aria-label="북마크 메모">';
    const input = form.querySelector('input');
    input.value = item?.note || '';
    const old = text.querySelector('.bookmark-note');
    if (old) old.style.display = 'none'; // 고치는 동안은 입력칸이 그 자리를 쓴다
    text.append(form);
    input.focus();
    let done = false;
    const before = input.value;
    // 다른 단추를 누르느라 입력칸을 떠났으면 손을 뗀 뒤에 줄을 고친다 — 누름과 뗌 사이에 줄 높이가 바뀌면 아래 줄의 단추가 밀려
    // 첫 클릭이 빗나갔다.
    let released = Promise.resolve();
    const onDown = () => {
      if (!form.isConnected) { document.removeEventListener('pointerdown', onDown, true); return; } // 고치는 사이 목록이 새로 그려졌다
      released = new Promise((ok) => {
        const up = () => { for (const t of ['pointerup', 'pointercancel']) window.removeEventListener(t, up, true); setTimeout(ok, 0); };
        for (const t of ['pointerup', 'pointercancel']) window.addEventListener(t, up, true);
      });
    };
    document.addEventListener('pointerdown', onDown, true);
    const finish = async (save) => {
      if (done) return;
      done = true;
      document.removeEventListener('pointerdown', onDown, true);
      if (save && input.value.trim() !== before.trim() && !deletingBookmarks.has(id)) {
        try {
          const saved = await api.bookmarkSetNote(id, input.value);
          if (item) item.note = saved.note || null;
        } catch (er) { toast(friendlyError(er)); }
      }
      await released;
      // 이 줄의 글자 칸만 고친다 — 예전엔 목록 전체를 다시 써서, 메모를 고치다 다른 줄의 단추를 누르면 손을 떼기 전에 그 단추가
      // 새 요소로 바뀌어 첫 클릭이 먹지 않았다. 메모로 찾거나 늘어놓은 자리는 다음에 목록을 그릴 때 맞춘다.
      if (item && row.isConnected) {
        const t = document.createElement('template');
        t.innerHTML = bookmarkRow(item).trim();
        const fresh = t.content.firstElementChild;
        text.replaceWith(fresh.querySelector('.bookmark-text'));
        const [edit, next] = [row, fresh].map((r) => r.querySelector('[data-lib="bookmark-note"]'));
        for (const name of ['title', 'aria-label']) edit.setAttribute(name, next.getAttribute(name));
      } else { form.remove(); if (old) old.style.display = ''; }
      // [59차] 초점이 갈 곳을 잃었을 때만(Enter·Esc 로 끝내 입력란이 지워짐) ✎ 로 — 예전엔 찾기 칸 등을 눌러 끝낸(blur) 뒤에도
      //   저장 응답이 오면 초점을 ✎ 로 빼앗아, 막 누른 찾기 칸에 친 글자가 들어가지 않았다.
      const a = document.activeElement;
      if (a && a !== document.body && a.isConnected) return;
      this.body.querySelector(`[data-bookmark-id="${CSS.escape(id)}"] [data-lib="bookmark-note"]`)?.focus();
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); finish(true); });
    // 한글 조합 중 Esc 는 조합을 끝내는 키 — 예전엔 쓰던 메모를 버리고 닫았다(57차)
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation(); // 조합 중이어도 앱 전체 Esc(팝업 닫기)까지 가지 않게
      if (imeComposing(e)) return;
      e.preventDefault();
      finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  /**
   * 이어 보기·나중에 보기에서 한 항목 빼기 — 북마크처럼 바로 숨기고 되돌리기 시간이 지나면 지운다. 예전엔 빼는 방법이
   * 없어 보다 그만둔 영상이 새 항목 100개에 밀려날 때까지 이어 보기와 홈 레일에 남았고, 나중에 보기는 영상을 열어
   * 단추를 다시 눌러야 뺄 수 있었다.
   */
  removeFromShelf(btn) {
    const card = btn.closest('[data-vod-no]');
    if (!card) return;
    const videoNo = Number(card.dataset.vodNo);
    const shelf = btn.dataset.shelf === 'later' ? 'later' : 'continue';
    const key = `${shelf}:${videoNo}`;
    deferDelete({
      message: shelf === 'later' ? '나중에 보기에서 뺐습니다' : '이어 보기에서 뺐습니다',
      hide: () => {
        const had = card.contains(document.activeElement);
        card.hidden = true;
        deletingShelf.add(key);
        if (this.lastList?.tab === shelf) {
          const visible = this.lastList.list.filter((v) => !deletingShelf.has(`${shelf}:${v.videoNo}`));
          this.updateCount(visible, sortFilter(visible, { q: this.query, sort: this.sorts[shelf] || '' }));
        }
        if (had) {
          const rest = [...this.body.querySelectorAll('.media-card:not([hidden]) [data-lib="shelf-remove"]')];
          (rest.find((x) => card.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING) || rest.pop() || this.activeTab())?.focus();
        }
        this.showEmptyIfAllHidden('.media-card');
      },
      restore: () => {
        deletingShelf.delete(key);
        if (card.isConnected) {
          card.hidden = false;
          if (this.lastList?.tab === shelf) {
            const visible = this.lastList.list.filter((v) => !deletingShelf.has(`${shelf}:${v.videoNo}`));
            this.updateCount(visible, sortFilter(visible, { q: this.query, sort: this.sorts[shelf] || '' }));
          }
        } else if (this.tab === shelf) this.load();
        else if (this.tab === 'overview') this.renderOverview(this.seq, { only: shelf });
      },
      commit: async () => {
        if (shelf === 'later') await api.vodWatchLaterSet(videoNo, false);
        else await api.vodProgressRemove(videoNo);
        this.forgetEntry(shelf, key);
        deletingShelf.delete(key);
        card.remove();
      },
    });
  }
}
