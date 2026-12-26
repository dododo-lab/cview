// 멀티라이브·멀티채팅 채널 추가 — 오른쪽 채팅 위로 미끄러져 나오는 사이드바.
//
// - 화면 가운데를 가리던 모달 대신, 채팅 자리를 잠시 덮는다 — 무대(패인)는 그대로 보인다.
// - 줄 오른쪽 + 를 누르면 바로 추가하고 사이드바는 열어 둔다 — 여러 채널을 이어서 넣을 수 있다.
// - 썸네일·채널 이름(줄의 나머지)을 누르면 onOpen — 그 채널을 라이브 화면에서 단독으로 본다.
// - 정렬(시청자·방송 시간·이름)과 출처(전체·팔로잉·최근·인기)는 기억한다. 새로고침은 캐시를 건너뛴다.
// - [88차] 찾기는 받아 둔 목록을 바로 거르고, 잠깐 멈추면 치지직 전체에서 방송 중인 채널을 더 찾아 아래 구역에 붙인다. 채널 주소
//   (chzzk.naver.com/live/…)나 채널 ID 를 붙여 넣으면 그 채널 하나를 보인다.
// - [88차] 머리의 자리 칸은 지금 보는 채널의 프로필이다 — 누르면 뺀다. 추가한 줄의 ✓ 도 올리면 ✕ 가 되어 뺀다(되돌리기 알림).
import { api, Events, listen } from './api.js';
import { esc, safeUrl, toast, imageSrc } from './dom.js';
import { uptimeText, viewerCountLabel, friendlyError, RECENT_CLEARED_EVENT } from './cards.js';
import { verifiedBadge } from './verified-badge.js';
import { announcePolite, setBusy, isBusy } from './a11y.js';
// 입력기 조합 중 키 판정 — 검색 추천·팔레트와 같은 것(조합을 끝내는 Enter·방향키·Esc 는 앱 동작이 아니다, 38차 D01).
import { imeComposing as composing } from './search-suggest.js';
import { visibleInterval } from './visible-interval.js';
import { slotSummary, rowAction, addedBadge } from './ml-add-state.js';

const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
const ICON_REFRESH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11.5a8 8 0 1 0-2.4 5.9"/><path d="M20 4.5v7h-7"/></svg>';
const ICON_PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 6v12M6 12h12"/></svg>';
const ICON_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const ICON_LOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 10.5h13v10h-13z"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3M12 14.5v2.5"/></svg>';
const ICON_HEART = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.6-7.5 10.2-7.5 10.2Z"/></svg>';
const ICON_SEARCH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg>';

export const ADD_SORTS = Object.freeze([
  { id: 'viewers', label: '시청자 많은순' },
  { id: 'viewers-asc', label: '시청자 적은순' },
  { id: 'recent', label: '최근 시작순' },
  { id: 'uptime', label: '오래 방송한순' },
  { id: 'name', label: '이름순' },
]);

export const ADD_SOURCES = Object.freeze([
  { id: 'all', label: '전체' },
  { id: 'following', label: '팔로잉' },
  { id: 'recent', label: '최근' },
  { id: 'popular', label: '인기' },
]);

const STORE_KEY = 'cview.ml.addDrawer';
const STALE_MS = 60000; // 다시 열 때 이보다 오래된 목록이면 새로 받는다
const FIND_DELAY_MS = 350; // 전체 찾기 — 글자마다 묻지 않고 멈춘 뒤 한 번
const RECENT_LIMIT = 20;
const RECENT_PARALLEL = 4;
const GUARD_MS = 1400; // 방금 추가한 줄의 빼기를 막는 시간 — 체크가 튀고 빛나는 동안

/** 붙여 넣은 채널 주소·채널 ID → 채널 ID, 아니면 ''. 다시보기·클립 주소는 채널이 아니라 받지 않는다. */
export function channelIdFrom(text) {
  const t = String(text || '').trim();
  const m = /^(?:(?:https?:\/\/)?(?:m\.)?chzzk\.naver\.com\/(?:live\/)?)?([0-9a-f]{32})(?:[/?#]\S*)?$/i.exec(t);
  return m ? m[1].toLowerCase() : '';
}

/** live_detail 이 빈 내용을 받았다(ApiError::EmptyContent) — 방송 기록이 없는 채널이다. 조회 실패가 아니라 '방송 중 아님'. */
const noLive = (e) => /표시할 내용이 없습니다/.test(String(e?.message || e || ''));

/** 찾기 비교용 — 대소문자와 띄어쓰기를 무시한다('리그오브레전드' 로 '리그 오브 레전드' 를 찾는다). */
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');

function openTime(l) {
  const t = Date.parse(l.openDate || '');
  return Number.isFinite(t) ? t : null;
}

/** 정렬 — 순수 함수. 시간을 모르는 방송은 시간 정렬에서 맨 뒤, 같으면 시청자 많은순. */
export function sortLives(list, sort) {
  const byViewers = (a, b) => (b.viewerCount || 0) - (a.viewerCount || 0);
  const byTime = (dir) => (a, b) => {
    const ta = openTime(a);
    const tb = openTime(b);
    if (ta == null || tb == null) return (ta == null) - (tb == null) || byViewers(a, b);
    return (ta - tb) * dir || byViewers(a, b);
  };
  const cmp = {
    viewers: byViewers,
    'viewers-asc': (a, b) => (a.viewerCount || 0) - (b.viewerCount || 0),
    recent: byTime(-1),
    uptime: byTime(1),
    name: (a, b) => (a.channelName || '').localeCompare(b.channelName || '', 'ko') || byViewers(a, b),
  }[sort] || byViewers;
  return [...list].sort(cmp);
}

/** 출처·검색어로 거르기 — 순수 함수. */
export function filterLives(list, { source = 'all', query = '' } = {}) {
  const q = norm(query);
  return list.filter((l) => (source === 'all' || l[source])
    && (!q || [l.channelName, l.liveTitle, l.categoryName].some((t) => norm(t).includes(q))));
}

/** 팔로잉·인기 목록 합치기 — 같은 채널은 하나로, 출처 표시는 둘 다 남긴다. */
export function mergeLives(following, popular) {
  const map = new Map();
  for (const [list, key] of [[following, 'following'], [popular, 'popular']]) {
    for (const l of list || []) {
      if (!l.isLive || !l.channelId) continue;
      const prev = map.get(l.channelId);
      map.set(l.channelId, { ...(prev || l), following: Boolean(prev?.following), popular: Boolean(prev?.popular), [key]: true });
    }
  }
  return [...map.values()];
}

/** 불러오는 동안의 자리 — 줄 모양 스켈레톤(motion.css 의 sk 맥박). */
function skeletonRows(n = 7) {
  return `<div class="ml-addrow-sk-list" role="status" aria-label="방송 목록을 불러오는 중">${Array.from({ length: n }, () => '<div class="ml-addrow-sk"><span class="sk"></span><span class="ml-addrow-sk-text"><i class="sk"></i><i class="sk"></i><i class="sk short"></i></span></div>').join('')}</div>`;
}

function relTime(at, now = Date.now()) {
  const sec = Math.round((now - at) / 1000);
  if (sec < 10) return '방금';
  if (sec < 60) return `${sec}초 전`;
  return `${Math.floor(sec / 60)}분 전`;
}

/** [56차 C] 줄 등장 애니메이션이 아직 지연(backwards — 투명) 구간인가. */
function rowStillHidden(row) {
  if (!row || !row.getAnimations) return false;
  return row.getAnimations().some((a) => {
    const delay = Number(a.effect?.getTiming?.().delay) || 0;
    return a.playState === 'running' && delay > 0 && (Number(a.currentTime) || 0) < delay;
  });
}

export class MultiLiveAddDrawer {
  /**
   * @param {HTMLElement} host `.ml-body` — 채팅과 같은 컨테이너
   * @param {{ isLoggedIn: () => boolean, getState: () => any, onAdd: (channelId: string) => Promise<void>, onRemove?: (channelId: string) => void,
   *   onOpen?: (channelId: string) => void, addLabel?: string, toggleSelector?: string, unit?: string,
   *   focusFallback?: () => HTMLElement | null }} opts
   *   onOpen — 줄(썸네일·이름)을 누를 때. 없으면 줄을 눌러도 추가한다.
   *   onRemove — 자리 칸·추가한 줄에서 채널을 뺄 때(되돌리기 알림은 부르는 쪽이 띄운다). 없으면 빼는 단추가 꺼진다.
   *   addLabel — + 버튼 풍선말, toggleSelector — 여는 버튼(바깥 클릭으로 치지 않는다), unit — 꽉 참 안내에 쓰는 이름(패인·채널),
   *   focusFallback — 닫을 때 보이는 여는 버튼이 하나도 없으면 초점을 돌려줄 곳(멀티라이브: 가득 차 "채널 고르기"가 된 머리줄 단추)
   */
  constructor(host, { isLoggedIn, getState, onAdd, onRemove = null, onOpen = null, addLabel = '추가', toggleSelector = '[data-ml="add"]', unit = '패인', focusFallback = null, onToggle = null }) {
    this.host = host;
    this.onToggle = onToggle; // 여닫기 직전·직후(open: boolean)
    this.toggleSelector = toggleSelector;
    this.focusFallback = focusFallback;
    this.unit = unit;
    this.isLoggedIn = isLoggedIn;
    this.getState = getState;
    this.onAdd = onAdd;
    this.onRemove = onRemove;
    this.onOpen = onOpen;
    this.addLabel = addLabel;
    this.items = [];
    this.lists = { following: [], popular: [] }; // 마지막으로 받은 두 목록 — 한쪽이 실패하면 그쪽은 이것을 쓴다
    this.loadedAt = 0;
    this.loading = false;
    // 인증 세대 — 로그인·로그아웃·계정 바꿈마다 오른다(39차 C04). 예전엔 목록 캐시(60초)에 앞 계정의 팔로잉 방송이 남아,
    // 로그아웃한 뒤 다시 열어도 '팔로잉' 줄과 표시가 그대로였고, 진행 중이던 조회가 끝나면 앞 계정 결과를 그대로 합쳤다.
    this.authGen = 0;
    // 같은 계정의 상태를 다시 알리는 것(다른 요청의 401 등)은 건너뛴다 — 로그인 여부·닉네임이 바뀔 때만 세대를 올린다.
    this.authKey = undefined;
    // 이벤트가 알려 준 로그인 여부 — 첫 인증 이벤트 전에는 null(주입받은 isLoggedIn 을 쓴다). 이벤트 뒤에는 이 값을 쓴다(PR #217 리뷰):
    // 이 구독이 app.js 의 인증 상태 갱신보다 먼저 돌면 isLoggedIn() 이 아직 옛 값(로그아웃)이라, 로그인 직후 다시 받기가 팔로잉을
    // 건너뛰고 인기 목록만 60초 캐시했다.
    this.authLoggedIn = null;
    listen(Events.authChanged, (status) => {
      this.authLoggedIn = Boolean(status && status.loggedIn);
      const key = this.authLoggedIn ? `in:${status.nickname || ''}` : 'out';
      if (key === this.authKey) return;
      this.authKey = key;
      this.onAuthChanged();
    }).catch(() => {});
    this.adding = new Set();
    this.noticeSaid = ''; // 마지막으로 낭독한 꽉 참 안내 — 바뀔 때만 한 번 알린다
    this.justAdded = new Map(); // 방금 추가한 채널 → 보호 타이머. 하나만 기억하면 이어서 추가한 채널이 앞 줄의 보호를 일찍 풀었다.
    this.failed = '';
    this.find = { q: '', state: 'idle', items: [], note: '' }; // 전체 찾기 — state: idle | loading | done | error
    this.findSeq = 0;
    this.resetRecent(); // 최근 본 채널 중 방송 중인 것
    // 시청 기록을 지웠으면 '최근'도 비운다 — 늦게 온 앞 조회는 순번으로 버린다.
    window.addEventListener(RECENT_CLEARED_EVENT, () => {
      this.resetRecent();
      if (!this.countEl) return;
      this.syncBusy();
      if (this.isOpen) { this.renderList(); this.ensureRecent(); } else this.renderCounts();
    });
    const saved = (() => { try { return JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch { return {}; } })();
    this.sort = ADD_SORTS.some((s) => s.id === saved.sort) ? saved.sort : 'viewers';
    this.source = ADD_SOURCES.some((s) => s.id === saved.source) ? saved.source : 'all';

    // <aside> 에는 role=dialog 를 붙일 수 없다(axe aria-allowed-role) — 역할이 없는 div 에 단다.
    this.el = document.createElement('div');
    this.el.className = 'ml-addbar';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', '채널 추가');
    this.el.setAttribute('aria-hidden', 'true');
    this.el.inert = true;
    this.el.innerHTML = `
      <header class="ml-addbar-head">
        <div class="ml-addbar-titles"><strong>채널 추가</strong><span class="ml-addbar-count"><b></b><span></span></span></div>
        <div class="grow"></div>
        <button class="ml-tb-icon ml-addbar-refresh" data-add="refresh" title="새로고침" aria-label="새로고침">${ICON_REFRESH}</button>
        <button class="ml-tb-icon" data-add="close" title="닫기 (Esc)" aria-label="닫기">${ICON_CLOSE}</button>
      </header>
      <div class="ml-addbar-slots" role="group" aria-label="추가한 채널"></div>
      <div class="ml-addbar-notice" hidden></div>
      <div class="ml-addbar-tools">
        <label class="ml-addbar-search">${ICON_SEARCH}<input type="search" placeholder="채널명·방송 제목 검색" title="카테고리로 찾거나 채널 주소를 붙여 넣을 수도 있습니다" autocomplete="off" spellcheck="false" aria-label="방송 찾기"><button type="button" class="ml-addbar-clear" data-add="clear" title="지우기 (Esc)" aria-label="찾기 지우기" hidden>${ICON_CLOSE}</button></label>
        <div class="segmented ml-addbar-source" role="group" aria-label="출처">
          ${ADD_SOURCES.map((s) => `<button class="seg" data-source="${s.id}">${s.label}<b class="ml-src-n" data-src-n="${s.id}"></b></button>`).join('')}
        </div>
      </div>
      <div class="ml-addbar-row">
        <span class="ml-addbar-status"></span>
        <select class="select ml-addbar-sort" aria-label="정렬">
          ${ADD_SORTS.map((s) => `<option value="${s.id}">${s.label}</option>`).join('')}
        </select>
      </div>
      <div class="ml-addbar-list" tabindex="-1"></div>
      <footer class="ml-addbar-foot" aria-hidden="true"><span class="ml-addbar-keys"><kbd>↑↓</kbd> 이동 <kbd>→</kbd> 추가·빼기 <kbd>esc</kbd> 닫기</span></footer>`;
    host.append(this.el);

    this.list = this.el.querySelector('.ml-addbar-list');
    this.filter = this.el.querySelector('input[type="search"]');
    this.sortSelect = this.el.querySelector('.ml-addbar-sort');
    this.notice = this.el.querySelector('.ml-addbar-notice');
    this.status = this.el.querySelector('.ml-addbar-status');
    this.countEl = this.el.querySelector('.ml-addbar-count');
    this.slotsEl = this.el.querySelector('.ml-addbar-slots');
    this.clearBtn = this.el.querySelector('.ml-addbar-clear');
    this.refreshBtn = this.el.querySelector('[data-add="refresh"]');
    this.sortSelect.value = this.sort;

    this.el.addEventListener('click', (e) => this.onClick(e));
    // 찾기 칸에 글을 치다 탭·단추를 마우스로 눌러도 초점을 찾기 칸에 둔다 — WebKit 은 누른 단추에 초점을 주지 않고 body 로
    // 떨어뜨려, 이어 친 글자가 시청 화면의 단축키(M 음소거·B 북마크)로 새고 Esc 가 글을 남긴 채 사이드바를 닫았다.
    // '되돌리기' 알림은 서랍 밖에 있지만 누르는 동안 서랍이 열려 있으므로 같이 지킨다.
    document.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || !this.isOpen || document.activeElement !== this.filter) return;
      if (this.el.contains(e.target) ? e.target.closest('button') : e.target.closest?.('.toast')) e.preventDefault();
    });
    // 빈 곳을 누르거나 줄에 초점이 있을 때 탭을 눌러도 초점이 body 가 아니라 서랍에 남는다(서랍 안의 글자는 단축키로 보지 않는다).
    this.el.tabIndex = -1;
    this.filter.addEventListener('input', () => {
      this.scheduleFind();
      this.renderList();
      this.announceSoon();
    });
    this.filter.addEventListener('keydown', (e) => {
      // [38차 D01] 조합 중이면 입력기에 맡긴다 — 예전엔 조합을 확정하는 Enter 가 맨 위 방송을 추가했다.
      if (composing(e)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.repeat) return; // 자리 칸에서 누르고 있던 Enter 가 초점과 함께 넘어와 고르지 않은 방송을 추가했다
        // 찾기 칸의 Enter 는 예전처럼 맨 위 방송을 추가한다(+).
        // [58차] 맨 위 줄의 + 만 — 예전엔 맨 위가 이미 추가됐거나 추가 중이면(+ 꺼짐) 그 아래 다른 채널을 말없이 추가했다.
        // [88차] 추가한 줄의 단추는 이제 '빼기'다 — Enter 가 그것을 누르지 않게 추가 단추만.
        const top = this.list.querySelector('.ml-addrow');
        if (top) top.querySelector('.ml-addrow-act[data-add="pick"]:not(:disabled)')?.click();
        // 주소를 붙여 넣고 바로 Enter — 그 채널을 다 받으면 추가한다(무엇을 넣을지 분명하다).
        else if (this.find.state === 'loading' && channelIdFrom(this.find.q)) this.pickWhenFound = true;
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.list.querySelector('.ml-addrow-open:not(:disabled)')?.focus();
      }
    });
    // 위·아래는 줄 사이, 오른쪽·왼쪽은 같은 줄의 열기 ↔ + 사이.
    this.list.addEventListener('keydown', (e) => {
      const row = document.activeElement?.closest?.('.ml-addrow');
      if (!row || !this.list.contains(row)) return;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const to = row.querySelector(e.key === 'ArrowRight' ? '.ml-addrow-act:not(:disabled)' : '.ml-addrow-open:not(:disabled)');
        if (to && to !== document.activeElement) { e.preventDefault(); to.focus(); }
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const rows = [...this.list.querySelectorAll('.ml-addrow')];
      const i = rows.indexOf(row);
      e.preventDefault();
      if (e.key === 'ArrowUp' && i === 0) { this.filter.focus(); return; }
      const next = rows[Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))];
      next?.querySelector('.ml-addrow-open:not(:disabled)')?.focus();
    });
    this.sortSelect.addEventListener('change', () => { this.sort = this.sortSelect.value; this.persist(); this.renderList(); });
    // [56차 C] 키보드로 아직 떠오르지 않은(등장 지연 중·투명) 줄에 오면 그 줄을 곧바로 드러낸다(감사 2118-CSS01).
    this.list.addEventListener('focusin', (e) => {
      const row = this.el.classList.contains('entering') ? e.target.closest?.('.ml-addrow') : null;
      if (row) for (const a of row.getAnimations()) { try { a.finish(); } catch { /* 끝남 */ } }
    });
    this.el.addEventListener('keydown', (e) => {
      // 누르고 있는 Enter·Space 의 반복은 버린다 — 빼면 초점이 옆 칸으로 가 채널을 줄줄이 뺐다.
      if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest?.('[data-add]')) { e.preventDefault(); return; }
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (composing(e)) return; // 조합 중 Esc 는 조합 취소 — 앱의 Esc 로도 넘기지 않는다(단독 보기에서 찾는 글이 통째로 지워졌다)
      // 찾는 글이 있으면 먼저 그것만 지운다 — 한 번 더 누르면 닫힌다.
      e.preventDefault();
      this.escape();
    });
    // 초점이 서랍 밖(무대·머리줄)에 있어도 Esc 로 닫는다 — 위에 시트·팔레트·메뉴가 떠 있으면 그쪽이 먼저다.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || composing(e) || !this.isOpen || e.defaultPrevented || this.el.contains(e.target)) return;
      if (document.querySelector('.sheet-scrim, .palette-scrim:not([hidden]):not(.exit-ghost), .ctx-menu:not(.leaving):not(.exit-ghost), :is(.ml-pane-menu, .ml-more-menu, .quality-menu, .emoji-picker):not([hidden])')) return;
      if (this.el.closest('[hidden]')) return;
      e.preventDefault();
      this.escape();
    });
    // 바깥(무대·머리줄)을 누르면 닫는다 — 여는 버튼은 onClick 의 토글이 처리한다.
    document.addEventListener('pointerdown', (e) => {
      if (this.isOpen && !this.el.contains(e.target) && !e.target.closest(this.toggleSelector) && !e.target.closest('.toast, .sheet-scrim')) this.close();
    });
    // '3분 전' 같은 갱신 시각은 열려 있고 보일 때만 다시 쓴다 — 타이머도 그때만 건다(32차: 예전엔 서랍 둘(멀티라이브·멀티채팅)이
    // 앱이 켜진 내내 15초마다 깨어 닫힌 것을 보고 돌아갔다, 시간당 480번). 창이 다시 보이면 바로 한 번 맞춘다.
    this.statusTimer = visibleInterval(() => { if (!this.el.closest('[hidden]')) this.renderStatus(); }, 15000, {
      when: () => this.isOpen, listen: false, start: false, owner: import.meta.url,
    });
    document.addEventListener('visibilitychange', () => {
      this.syncStatusTimer();
      // [55차 C] 서랍이 든 화면이 숨어 있으면(다른 메뉴) 창이 돌아와도 바로 쓰지 않는다 — 주기 콜백과 같은 조건(감사 1138-STATES04).
      if (this.statusTimer.running && !this.el.closest('[hidden]')) this.renderStatus();
    });
    this.renderSource();
  }

  get isOpen() { return this.el.classList.contains('open'); }

  /** 갱신 시각 타이머 — 서랍이 열려 있고 창이 보일 때만. */
  syncStatusTimer() {
    this.statusTimer.sync();
  }

  persist() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ sort: this.sort, source: this.source })); } catch { /* 이번 실행만 */ }
  }

  /** 지금 목록의 수를 화면 읽기에 알린다 — 치는 동안 매번 읽지 않게 멈춘 뒤 한 번(전체 찾기가 끝나도 한 번). */
  announceSoon() {
    clearTimeout(this.announceTimer);
    this.announceTimer = setTimeout(() => {
      if (!this.isOpen || this.find.state === 'loading' || this.list.querySelector('.ml-addrow-sk-list')) return; // 다 받으면 그때 알린다
      const n = this.list.querySelectorAll('.ml-addrow').length;
      announcePolite(this.filter.value.trim() ? (n ? `찾은 방송 ${n}개${this.find.state === 'error' ? ' — 전체 검색은 하지 못했습니다' : ''}` : this.find.note || '찾는 방송이 없습니다') : `방송 ${n}개`);
    }, 700);
  }

  /** Esc — 초점이 어디에 있든 찾는 글이 있으면 그것만 지우고, 한 번 더 누르면 닫는다. */
  escape() {
    if (this.filter.value) this.clearFilter();
    else this.close();
  }

  clearFilter() {
    this.filter.value = '';
    this.scheduleFind();
    this.renderList();
    this.announceSoon();
    this.filter.focus({ preventScroll: true });
  }

  /**
   * 치지직 전체에서 찾기를 예약한다. 받아 둔 목록(팔로잉 + 인기 50)은 renderList 가 바로 거르고, 이쪽은 멈춘 뒤 한 번 묻는다.
   * 자모만 친 동안(ㄹ)은 묻지 않는다. 늦게 온 앞 검색어의 답은 순번으로 버린다.
   */
  scheduleFind(now = false, refresh = false) {
    const q = this.filter.value.trim();
    this.clearBtn.hidden = !this.filter.value;
    if (!now && q === this.find.q && this.find.state !== 'idle') return;
    clearTimeout(this.findTimer);
    this.findSeq += 1;
    this.pickWhenFound = false;
    if (!q || /^[ㄱ-ㅎㅏ-ㅣ\s]+$/.test(q)) { this.find = { q, state: 'idle', items: [], note: '' }; return; }
    this.find = { q, state: 'loading', items: [], note: '' };
    const seq = this.findSeq;
    this.findTimer = setTimeout(() => this.runFind(q, seq, refresh), now || channelIdFrom(q) ? 0 : FIND_DELAY_MS);
  }

  async runFind(q, seq, refresh = false) {
    const id = channelIdFrom(q);
    let next;
    try {
      if (id) {
        const live = await api.liveDetail(id, refresh);
        next = live.isLive
          ? { items: [{ ...live, channelId: live.channelId || id }], note: '' }
          : { items: [], note: live.channelName ? `${live.channelName} 채널은 지금 방송 중이 아닙니다` : '지금 방송 중이 아닌 채널입니다' };
      } else next = { items: (await api.searchLiveChannels(q)).filter((l) => l.isLive && l.channelId), note: '' };
      next.state = 'done';
    } catch (e) {
      next = id && noLive(e) ? { items: [], note: '지금 방송 중이 아닌 채널입니다', state: 'done' } : { items: [], note: friendlyError(e), state: 'error' };
    }
    if (seq !== this.findSeq) return;
    this.find = { q, ...next };
    if (!this.isOpen) return;
    // 새로 찾은 줄만 떠오른다
    this.el.classList.add('found-in');
    clearTimeout(this.foundTimer);
    this.foundTimer = setTimeout(() => this.el.classList.remove('found-in'), 600);
    this.renderList();
    this.announceSoon();
    if (this.pickWhenFound) {
      this.pickWhenFound = false;
      this.list.querySelector('.ml-addrow-act[data-add="pick"]:not(:disabled)')?.click();
    }
  }

  /**
   * 최근 본 채널 중 지금 방송 중인 것 — 받아 둔 목록에 있으면 그것을 쓰고, 없는 채널만 몇 개씩 방송 여부를 묻는다.
   * '최근'을 골랐을 때만 부른다(열 때마다 묻지 않는다).
   */
  async loadRecent(refresh = false) {
    if (this.recent.state === 'loading') return;
    const mine = this.recent; // 기록을 지우면 resetRecent 가 새것으로 바꾼다 — 그 뒤 온 답은 버린다
    mine.state = 'loading';
    this.syncBusy();
    this.renderList();
    let next;
    try {
      // 받는 중인 목록에 있는 채널은 따로 묻지 않는다. 낡은 목록은 끝난 방송을 '방송 중'으로 알려 주므로 먼저 새로 받는다.
      if (!this.loading && Date.now() - this.loadedAt > STALE_MS) this.load(false);
      await this.loadDone;
      const fresh = !this.failed && Date.now() - this.loadedAt <= STALE_MS;
      const list = (await api.recentChannels(RECENT_LIMIT)) || [];
      const known = new Map((fresh ? this.items : []).map((l) => [l.channelId, l]));
      const unknown = list.filter((c) => !known.has(c.channelId));
      // 받아 둔 목록에 없는 채널은 모두 묻는다(최대 RECENT_LIMIT) — 12개까지만 물어 실패가 없어도 '확인 못함'이 떴다.
      const ask = [...unknown];
      let failures = 0;
      const worker = async () => {
        for (let c = ask.shift(); c; c = ask.shift()) {
          try {
            const live = await api.liveDetail(c.channelId, refresh);
            if (live.isLive) known.set(c.channelId, { ...live, channelId: c.channelId, channelName: live.channelName || c.channelName, channelImageUrl: live.channelImageUrl || c.channelImageUrl });
          } catch (e) { if (!noLive(e)) failures += 1; }
        }
      };
      await Promise.all(Array.from({ length: RECENT_PARALLEL }, worker));
      // 팔로잉 하트는 담지 않는다 — 그릴 때 지금 목록으로 정한다(계정을 바꾼 뒤에도 앞 계정의 하트가 남았다).
      const items = list.map((c) => known.get(c.channelId)).filter(Boolean).map((l) => ({ ...l, following: false, recent: true }));
      next = { state: !items.length && failures ? 'error' : 'done', ready: true, items, total: list.length, unchecked: failures, at: failures ? 0 : Date.now() };
    } catch {
      next = { ...mine, state: 'error', at: 0 };
    }
    if (this.recent !== mine) return;
    this.recent = next;
    this.syncBusy();
    if (this.isOpen) { this.renderList(); this.announceSoon(); }
  }

  resetRecent() { this.recent = { state: 'idle', ready: false, items: [], total: 0, unchecked: 0, at: 0 }; }

  /** 고른 출처가 최근이고 낡았으면 새로 받는다. */
  ensureRecent() {
    if (this.source === 'recent' && Date.now() - this.recent.at > STALE_MS) this.loadRecent();
  }

  /** 새로고침 단추 — 어느 쪽이든 받는 동안 돈다. */
  syncBusy() {
    const busy = this.loading || this.recent.state === 'loading';
    this.refreshBtn.classList.toggle('spinning', busy);
    setBusy(this.refreshBtn, busy);
  }

  /** 받아 둔 것 중 이 출처·검색어에 맞는 방송. 주소를 붙여 넣었으면 그 채널만. */
  localItems(source, query) {
    const list = source === 'recent' ? this.recent.items : this.items;
    const id = channelIdFrom(query);
    return id ? filterLives(list, { source }).filter((l) => l.channelId === id) : filterLives(list, { source, query });
  }

  toggle() { if (this.isOpen) this.close(); else this.open(); }

  open() {
    this.onToggle?.(true); // 여는 화면이 채팅 폭을 먼저 맞춘다(멀티라이브 '영상 중심')
    // 채팅이 펼쳐져 있으면 그 너비를 그대로 덮는다 — 접혀 있거나 오버레이거나 채팅 칸이 없으면(멀티채팅) 기본 너비.
    const chat = this.host.querySelector(':scope > .ml-chat');
    const docked = chat && !chat.classList.contains('collapsed') && !this.host.classList.contains('chat-overlay');
    const w = docked ? chat.getBoundingClientRect().width : 0;
    this.el.style.setProperty('--ml-addbar-w', `${Math.max(320, Math.round(w)) || 360}px`);
    this.el.classList.add('open', 'entering');
    this.syncStatusTimer();
    clearTimeout(this.enterTimer);
    this.enterTimer = setTimeout(() => this.el.classList.remove('entering'), 700); // 열 때만 줄이 차례로 떠오른다
    this.el.setAttribute('aria-hidden', 'false');
    this.markToggles(true);
    // 닫을 때 초점을 돌려줄 곳 — 키보드로 연 여는 버튼. 마우스로 누르면 WebKit 은 버튼에 초점을 주지 않아
    // activeElement 가 엉뚱한 곳(패인·body)이므로 그때는 close() 가 보이는 여는 버튼을 고른다.
    const prev = document.activeElement;
    this.returnFocus = prev?.closest?.(this.toggleSelector) || null;
    this.el.inert = false;
    this.filter.value = '';
    this.scheduleFind();
    this.sync();
    if (!this.items.length || this.partial || Date.now() - this.loadedAt > STALE_MS) this.load(false);
    else this.renderList();
    this.ensureRecent();
    // [55차 C] 그 프레임 전에 서랍을 닫았거나 초점이 다른 곳(명령 팔레트 등)으로 갔으면 찾기 칸으로 끌어오지 않는다(감사 1439-STATES03).
    requestAnimationFrame(() => {
      const at = document.activeElement;
      if (!this.isOpen || (at && at !== document.body && at !== prev && !this.el.contains(at))) return;
      this.filter.focus({ preventScroll: true });
    });
  }

  close() {
    if (!this.isOpen) return;
    // 초점이 갈 곳을 잃은 것(body)도 안에 있던 것으로 본다 — WebKit(macOS WKWebView)은 마우스로 누른 단추에 초점을 주지 않고,
    // 누르는 순간 찾기 칸의 초점을 body 로 떨어뜨린다. ✕·여는 버튼을 마우스로 눌러 닫으면 예전엔 초점이 body 에 남았다.
    const at = document.activeElement;
    const hadFocus = this.el.contains(at) || !at || at === document.body;
    // [55차 C] 줄 등장(.entering)도 함께 끝낸다 — 닫은 뒤 늦게 온 목록의 줄에 등장 모션이 걸렸다(감사 1254-JS03).
    clearTimeout(this.enterTimer);
    clearTimeout(this.findTimer);
    this.findSeq += 1; // 닫은 뒤 늦게 온 찾기 답은 버린다
    this.find = { q: '', state: 'idle', items: [], note: '' };
    this.el.classList.remove('open', 'entering', 'found-in');
    this.noticeSaid = ''; // 다시 열었을 때 꽉 찼으면 한 번 더 알린다
    this.el.setAttribute('aria-hidden', 'true');
    this.syncStatusTimer();
    this.el.inert = true;
    this.markToggles(false);
    this.onToggle?.(false);
    // 안에 초점이 있었으면(inert 가 body 로 떨어뜨린다) 연 버튼으로 돌려준다. 가득 차도 여는 버튼은 aria-disabled 라
    // (disabled 가 아니라) 초점을 받을 수 있다 — 예전엔 열린 채 가득 차면 돌려줄 곳이 없어 초점이 사라졌다.
    if (hadFocus) {
      const shown = (b) => b?.isConnected && b.offsetParent && !b.disabled;
      // 연 버튼이 사라졌고(포커스 배치 끝 칸이 가득 차 숨음) 다른 여는 버튼도 없으면(머리줄이 "채널 고르기"로 바뀜) 대신 갈 곳으로.
      const fallback = this.focusFallback?.();
      const back = shown(this.returnFocus) ? this.returnFocus
        : [...document.querySelectorAll(this.toggleSelector)].find(shown) || (shown(fallback) ? fallback : null);
      back?.focus({ preventScroll: true });
    }
    this.returnFocus = null;
  }

  /** 여는 버튼에 열림 상태를 단다 — 머리줄 채널 추가가 열린 동안 눌린 모양(×)으로 보인다. */
  markToggles(on) {
    for (const b of document.querySelectorAll(this.toggleSelector)) b.setAttribute('aria-expanded', String(on));
  }

  /** 멀티라이브 상태가 바뀌면 — 추가됨 표시·남은 자리·꽉 참 안내. */
  sync() {
    if (!this.isOpen) return;
    const st = this.getState() || {};
    // [74차] 추가 중인 채널도 센다 — 목록 + 단추(renderList)와 머리줄이 서로 다른 자리를 말했다.
    const sum = slotSummary(st, this.adding, { removable: Boolean(this.onRemove), unit: this.unit });
    // 보이는 것은 '2 / 6' 알약, 뒷말은 낭독기에만(자식의 글만 바꾼다).
    const [num, more] = this.countEl.children;
    if (num.textContent !== sum.count) num.textContent = sum.count;
    if (more.textContent !== sum.more) more.textContent = sum.more;
    this.el.classList.toggle('is-full', sum.full);
    this.paintSlots(st.sessions || [], sum.max);
    this.slotsEl.classList.toggle('full', sum.full);
    // 안내가 뜨고 걷힐 때 목록이 밀려 포인터 아래 줄이 바뀌지 않게 그만큼 굴린다(여는 중에는 맨 위 그대로).
    const shift = this.notice.hidden !== !sum.full && !this.el.classList.contains('entering');
    const top = shift ? this.list.offsetTop : 0;
    const scroll = shift ? this.list.scrollTop : 0;
    this.notice.hidden = !sum.full;
    if (this.notice.textContent !== sum.notice) this.notice.textContent = sum.notice;
    if (this.noticeSaid !== sum.notice) {
      this.noticeSaid = sum.notice;
      if (sum.notice) announcePolite(sum.notice);
    }
    this.renderList();
    if (shift) this.list.scrollTop = scroll + this.list.offsetTop - top;
  }

  /**
   * 자리 칸 — 지금 보는 채널의 프로필(누르면 뺀다), 추가하는 중인 칸, 빈 칸. 바뀐 칸만 새로 만들고, 뺀 칸에 있던 초점은 옆 칸(없으면
   * 찾기 칸)으로 옮긴다.
   */
  paintSlots(sessions, max) {
    this.slotsEl.classList.toggle('many', max > 6);
    const cells = sessions.map((s) => {
      const name = s.channelName || s.name || '채널';
      const avatar = safeUrl(s.profileImageUrl || s.image);
      const face = avatar ? `<img src="${esc(imageSrc(avatar, 'avatar'))}" alt="" decoding="async" referrerpolicy="no-referrer">` : `<b aria-hidden="true">${esc([...name.trim()][0] || '?')}</b>`;
      return { id: s.channelId, html: `<button type="button" class="ml-addslot" data-add="remove" data-channel-id="${esc(s.channelId)}" data-channel-name="${esc(name)}" data-channel-image="${esc(avatar || '')}" title="${esc(name)} — 빼기" aria-label="${esc(name)} 빼기"${this.onRemove ? '' : ' disabled'}>${face}<span class="ml-addslot-x" aria-hidden="true">${ICON_CLOSE}</span></button>` };
    });
    const have = new Set(sessions.map((s) => s.channelId));
    for (const id of this.adding) if (!have.has(id)) cells.push({ id: `+${id}`, html: '<i class="on" aria-hidden="true"><span class="spinner"></span></i>' });
    while (cells.length < max) cells.push({ id: `:${cells.length}`, html: '<i aria-hidden="true"></i>' });
    const sig = cells.map((c) => c.id + c.html).join('');
    if (sig === this.slotsSig) return;
    const first = this.slotsSig == null;
    this.slotsSig = sig;
    const active = document.activeElement;
    const at = [...this.slotsEl.children].indexOf(active);
    const old = new Map([...this.slotsEl.children].map((n) => [n.slotKey, n]));
    const tpl = document.createElement('template');
    this.slotsEl.replaceChildren(...cells.map((c) => {
      const key = c.id + c.html;
      const keep = old.get(key);
      if (keep) { keep.classList.remove('slot-in'); return keep; } // 다시 붙이면 등장 모션이 또 돌았다
      tpl.innerHTML = c.html;
      const node = tpl.content.firstElementChild;
      node.slotKey = key;
      if (!first && node.matches('.ml-addslot')) node.classList.add('slot-in');
      return node;
    }));
    // 자리가 많아 가로로 넘치면 방금 채운 칸이 보이게 민다.
    const now = first ? null : this.slotsEl.querySelector('i.on') || this.slotsEl.querySelector('.slot-in');
    if (now && this.slotsEl.scrollWidth > this.slotsEl.clientWidth) this.slotsEl.scrollLeft = now.offsetLeft - this.slotsEl.clientWidth / 2;
    if (at < 0) return;
    const left = [...this.slotsEl.querySelectorAll('.ml-addslot:not(:disabled)')];
    (active.isConnected ? active : left[Math.min(at, left.length - 1)] || this.filter).focus({ preventScroll: true });
  }

  /** 지금 로그인했는가 — 인증 이벤트를 받았으면 그 값, 아니면 주입받은 판정. */
  loggedIn() {
    return this.authLoggedIn ?? this.isLoggedIn();
  }

  /** 계정이 바뀌었다 — 팔로잉 쪽만 걷어 내고(인기 방송은 계정과 무관하다) 다음에 열 때 새로 받는다. */
  onAuthChanged() {
    this.authGen += 1;
    this.lists.following = []; // 앞 계정의 팔로잉을 다음 계정의 실패 자리에 쓰지 않는다
    this.items = this.items.filter((l) => l.popular).map((l) => (l.following ? { ...l, following: false } : l));
    this.loadedAt = 0;
    if (this.isOpen && !this.loading) this.load(false);
    else if (this.isOpen) this.renderList();
  }

  /** 팔로잉·인기 목록 받기 — 받는 중이면 그 받기를 함께 기다린다. */
  load(refresh) {
    if (!this.loading) this.loadDone = this.fetchLists(refresh);
    return this.loadDone;
  }

  async fetchLists(refresh) {
    this.loading = true;
    const gen = this.authGen;
    this.failed = '';
    this.syncBusy();
    if (!this.items.length) this.renderList();
    this.renderStatus();
    const [following, popular] = await Promise.allSettled([
      this.loggedIn() ? api.followingLives(refresh) : Promise.resolve([]),
      api.popularLives(50, refresh),
    ]);
    this.loading = false;
    this.syncBusy();
    // 받는 사이 계정이 바뀌었으면 앞 계정의 팔로잉 결과는 버리고 다시 받는다(인기 방송만 남긴 목록을 먼저 보여 준다).
    if (gen !== this.authGen) {
      this.renderList();
      return this.load(refresh); // 이 받기를 기다리던 쪽('최근')도 새 받기까지 기다리게
    }
    if (following.status === 'rejected' && popular.status === 'rejected') {
      this.failed = popular.reason ? `방송 목록을 불러오지 못했습니다 — ${friendlyError(popular.reason)}` : '방송 목록을 불러오지 못했습니다';
      if (refresh) toast(this.failed);
    } else {
      // 한쪽만 실패 — 예전엔 아무 말 없이 그쪽 채널이 빠지고(팔로잉 실패면 팔로우 채널이 목록에서 사라짐) '새로 받았습니다'까지
      // 떴다. 그쪽은 지난 목록을 그대로 두고 알리며, 다음에 열 때 다시 받는다.
      const had = { following: this.lists.following.length > 0, popular: this.lists.popular.length > 0 };
      if (following.status === 'fulfilled') this.lists.following = following.value || [];
      if (popular.status === 'fulfilled') this.lists.popular = popular.value || [];
      this.items = mergeLives(this.lists.following, this.lists.popular);
      const partial = following.status === 'rejected' ? '팔로잉 방송' : popular.status === 'rejected' ? '인기 방송' : '';
      this.loadedAt = Date.now();
      this.partial = Boolean(partial);
      // [64차] 어느 쪽이 실패했는지 — 그 출처 탭의 빈 목록을 '방송이 없습니다'가 아니라 '불러오지 못했습니다'로 알린다.
      this.partialSource = following.status === 'rejected' ? 'following' : popular.status === 'rejected' ? 'popular' : '';
      if (partial) toast(`${partial}을 불러오지 못했습니다 — ${had[this.partialSource] ? '지난 목록을 보여 줍니다' : '받은 목록만 보여 줍니다'}`);
      else if (refresh) toast('방송 목록을 새로 받았습니다', 1200);
    }
    this.renderList();
    if (this.isOpen && this.filter.value.trim()) this.announceSoon();
  }

  /**
   * 목록을 바꿔 끼운다 — 멀티라이브 상태가 올 때마다 불리므로 같으면 그대로 두고(썸네일·초점 유지),
   * 바뀌면 키보드 초점을 같은 채널의 같은 자리(열기·+)로 되돌린다. + 가 막 비활성이 됐으면 그 줄의 열기로.
   * 첫 줄부터 다른 채널이면(정렬·출처·새로 받기) 통째로 바꾼다.
   * @param {{ id: string, html: string }[]} rows
   */
  paintList(rows) {
    const html = rows.map((r) => r.html).join('');
    if (html === this.listHtml && this.list.querySelector(':scope > [data-row]')) return;
    const active = document.activeElement;
    const focused = active && this.list.contains(active) ? active.closest('[data-channel-id]') && active : null;
    const id = focused?.dataset.channelId;
    const wasAct = focused?.classList.contains('ml-addrow-act');
    const cur = [...this.list.children];
    const prev = this.rowHtml || [];
    // 앞에서부터 순서가 그대로인 줄은 노드를 남긴다(38차 D08 — 달라진 줄만 바꾼다). 전체 찾기가 끝나 아래 구역만 바뀔 때도 위쪽 줄은
    // 그대로다 — 통째로 바꾸면 그 순간 누르고 있던 + 의 누름이 사라졌다.
    let same = 0;
    if (this.listHtml && cur.length === prev.length) while (same < rows.length && same < cur.length && cur[same].dataset.row === rows[same].id) same += 1;
    const scroll = this.list.scrollTop;
    let refocus = Boolean(active && active !== this.list && this.list.contains(active)); // 줄이 아닌 단추('다시 찾기')의 초점도
    if (same) {
      refocus = false;
      const tpl = document.createElement('template');
      const make = (h) => { tpl.innerHTML = h.trim(); return tpl.content.firstElementChild; };
      for (let i = 0; i < same; i++) {
        if (prev[i] === rows[i].html) continue;
        if (cur[i].contains(active)) refocus = true;
        cur[i].replaceWith(make(rows[i].html));
      }
      for (const old of cur.slice(same)) {
        if (old.contains(active)) refocus = true;
        old.remove();
      }
      this.list.append(...rows.slice(same).map((r) => make(r.html)));
    } else {
      this.list.innerHTML = html;
    }
    // WebKit 은 줄을 여럿 바꿔 끼우면(마지막 자리를 채워 + 가 모두 잠길 때) 목록을 맨 위로 되돌렸다.
    if (this.list.scrollTop !== scroll) this.list.scrollTop = scroll;
    this.listHtml = html;
    this.rowHtml = rows.map((r) => r.html);
    if (!refocus) return;
    const row = [...this.list.querySelectorAll('.ml-addrow')].find((r) => r.dataset.channelId === id);
    const to = row && ((wasAct && row.querySelector('.ml-addrow-act:not(:disabled)')) || row.querySelector('.ml-addrow-open:not(:disabled)'));
    (to || this.filter).focus({ preventScroll: true });
  }

  /** 출처 탭 옆 개수 — 지금 검색어로 거른 수. */
  renderCounts(query = '') {
    for (const b of this.el.querySelectorAll('[data-src-n]')) {
      const src = b.dataset.srcN;
      const ready = src === 'recent' ? this.recent.ready : this.items.length;
      const n = ready ? String(this.localItems(src, query).length) : '';
      if (b.textContent !== n) b.textContent = n;
    }
  }

  renderSource() {
    for (const b of this.el.querySelectorAll('[data-source]')) {
      const on = b.dataset.source === this.source;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  renderStatus() {
    const shown = this.list.querySelectorAll('.ml-addrow').length;
    const q = this.filter.value.trim();
    const setStatus = (text) => { if (this.status.textContent !== text) this.status.textContent = text; };
    if (q && shown) { setStatus(`찾은 방송 ${shown}개`); return; }
    if (this.source === 'recent' && !q) {
      const { state, items, total, unchecked } = this.recent;
      setStatus(state === 'loading' ? '불러오는 중…' : state === 'error' ? '불러오지 못했습니다'
        : state === 'done' ? `최근 본 ${total}개 중 ${items.length}개 방송 중${unchecked ? ` · ${unchecked}개는 확인 못함` : ''}` : '');
      return;
    }
    if (this.loading) { setStatus('불러오는 중…'); return; }
    // 본문 빈 상태가 이미 오류 문구를 크게 보여 준다 — 바닥줄은 짧게(같은 문장 두 번 X).
    if (this.failed && !this.items.length) { setStatus('불러오지 못했습니다'); return; }
    // 목록은 있는데 다시 받기가 실패했으면 — 낡은 목록이라는 것을 알린다(새로 고침 버튼으로 다시).
    if (this.failed) { setStatus(`갱신하지 못했습니다 · ${relTime(this.loadedAt)} 목록`); return; }
    if (q) { setStatus(`찾은 방송 ${shown}개`); return; }
    setStatus(this.loadedAt ? `방송 ${shown}개 · ${relTime(this.loadedAt)} 갱신` : '');
  }

  renderList() {
    const recent = this.source === 'recent';
    const q = this.filter.value.trim();
    const waiting = recent ? this.recent.state === 'loading' && !this.recent.items.length : this.loading && !this.items.length;
    // 목록을 받는 중이어도 전체 찾기가 먼저 찾았으면 그것을 보인다 — 붙여 넣은 주소의 Enter 도 그 줄을 누른다.
    if (waiting && !(q && this.find.items.length)) {
      if (!this.list.querySelector(':scope > .ml-addrow-sk-list')) {
        const had = this.list.contains(document.activeElement);
        this.list.innerHTML = skeletonRows();
        this.listHtml = '';
        this.emptyHtml = '';
        if (had) this.filter.focus({ preventScroll: true }); // '다시 시도'에 있던 초점이 body 로 떨어졌다
      }
      this.renderCounts(q);
      this.renderStatus();
      return;
    }
    const st = this.getState() || {};
    const added = new Map((st.sessions || []).map((s) => [s.channelId, s]));
    // [73차] 추가 중인 채널도 자리를 차지한다 — 예전엔 한 자리 남았을 때 + 를 빠르게 여러 번 누르면 모두 보내져
    //   나머지가 '최대 시청 수에 도달했습니다' 오류로 돌아왔다.
    const pending = [...this.adding].filter((id) => !added.has(id)).length;
    const slotsLeft = (st.maxSessions ?? 4) - added.size - pending;
    const canAdd = st.canAdd !== false && slotsLeft > 0;
    const items = sortLives(this.localItems(this.source, q), this.sort);
    // 전체에서 찾은 것은 검색 서버가 준 관련도 순서 그대로(이름이 맞는 채널이 먼저) — 정렬은 위 목록에만 걸고 머리에 그렇게 적는다.
    // 전체에서 찾은 것 중 위에 이미 있는 채널은 뺀다. 팔로잉 표시는 받아 둔 목록에서 가져온다.
    const shown = new Set(items.map((l) => l.channelId));
    const following = new Set(this.items.filter((l) => l.following).map((l) => l.channelId));
    const found = q ? this.find.items.filter((l) => !shown.has(l.channelId)).map((l) => ({ ...l, found: true })) : [];
    const finding = q && this.find.state === 'loading';
    if (!items.length && !found.length && !finding) {
      const why = this.find.note && q
        ? `<strong>${esc(this.find.state === 'error' ? `"${q}" 방송을 찾지 못했습니다` : this.find.note)}</strong><span>${esc(this.find.state === 'error' ? `전체 검색 실패 — ${this.find.note}` : '방송을 시작하면 추가할 수 있습니다')}</span>${this.find.state === 'error' ? '<button class="btn" data-add="find">다시 찾기</button>' : ''}`
        : recent && !q
        ? (this.recent.state === 'error'
          ? '<strong>최근 본 채널을 불러오지 못했습니다</strong><span>전체에서 골라 추가할 수 있습니다</span><button class="btn" data-add="refresh">다시 시도</button>'
          : this.recent.total
            ? '<strong>최근 본 채널 중 방송 중인 곳이 없습니다</strong><span>전체·인기에서 골라 추가할 수 있습니다</span>'
            : '<strong>최근 본 채널이 없습니다</strong><span>방송을 보면 여기에 모입니다</span>')
        : this.failed && !this.items.length
        ? `<strong>방송 목록을 불러오지 못했습니다</strong><span>${esc(friendlyError(this.failed))}</span><button class="btn" data-add="refresh">다시 시도</button><details class="error-detail"><summary>자세히</summary><code>${esc(this.failed)}</code></details>`
        : this.source === 'following' && !this.loggedIn()
          ? '<strong>로그인하면 팔로잉 방송을 볼 수 있습니다</strong><span>전체·인기에서 골라 추가할 수도 있습니다</span>'
          // [64차] 고른 출처만 받지 못했으면(한쪽 실패) 비어 있는 까닭을 그대로 — 예전엔 '추가할 수 있는 방송이 없습니다'라 방송이 없는 줄 알았다.
          : this.partial && this.source === this.partialSource
            ? `<strong>${this.source === 'following' ? '팔로잉' : '인기'} 방송을 불러오지 못했습니다</strong><span>다시 시도하거나 전체에서 골라 추가할 수 있습니다</span><button class="btn" data-add="refresh">다시 시도</button>`
            : q
              ? `<strong>"${esc(q)}" 방송이 없습니다</strong><span>지금 방송 중인 채널만 나옵니다</span>`
              // [64차] 팔로잉 탭이 비면 홈 '방송 중인 팔로잉'과 같은 말로 — 예전엔 목록을 다시 받으라고만 했다.
              : this.source === 'following'
                ? '<strong>지금 방송 중인 팔로잉 채널이 없습니다</strong><span>전체·인기에서 골라 추가할 수 있습니다</span>'
                : '<strong>추가할 수 있는 방송이 없습니다</strong><span>새로고침으로 목록을 다시 받아 보세요</span>';
      // [74차] 같은 빈 안내면 다시 쓰지 않는다 — 상태 알림(약 1초마다)마다 통째로 다시 써, 펼친 '자세히'가 접히고 초점이
      //   '다시 시도'로 끌려갔으며 화면 낭독기가 단추를 거듭 읽었다.
      const emptyHtml = `<div class="empty"><div class="empty-logo" aria-hidden="true"></div>${why}</div>`;
      if (this.emptyHtml !== emptyHtml || !this.list.querySelector(':scope > .empty')) {
        const focused = document.activeElement;
        const hadFocus = this.list.contains(focused);
        this.list.innerHTML = emptyHtml;
        this.emptyHtml = emptyHtml;
        // [73차] 초점이 있던 줄이 사라지면(로그아웃·빈 새로고침) 다시 시도 단추나 찾기 칸으로 — 예전엔 body 로 떨어졌다.
        if (hadFocus && !focused.isConnected) (this.list.querySelector('[data-add="refresh"], [data-add="find"]') || this.filter)?.focus({ preventScroll: true });
      }
      this.renderCounts(q);
      this.listHtml = '';
      this.renderStatus();
      return;
    }
    this.emptyHtml = '';
    this.renderCounts(q);
    const rowOf = (l, i) => {
      const thumb = safeUrl(l.thumbnailUrl);
      const avatar = safeUrl(l.channelImageUrl);
      const isAdded = added.has(l.channelId);
      const busy = this.adding.has(l.channelId);
      const uptime = uptimeText(l.openDate);
      const tag = l.following || following.has(l.channelId) ? `<span class="ml-addrow-tag" title="팔로잉" aria-label="팔로잉" role="img">${ICON_HEART}</span>` : '';
      // 프로필·썸네일이 없을 때 빈 동그라미 대신 이름 첫 글자.
      const initial = esc([...(l.channelName || '').trim()][0] || '?');
      const id = esc(l.channelId);
      const name = esc(l.channelName || '');
      const guarded = this.justAdded.has(l.channelId);
      const act = rowAction({ added: isAdded, busy, guarded, canAdd, slotsLeft, removable: Boolean(this.onRemove), addLabel: this.addLabel });
      const glyph = act.glyph === 'busy' ? '<span class="spinner"></span>'
        : act.glyph === 'check' ? `<span class="ml-act-check">${ICON_CHECK}</span><span class="ml-act-x">${ICON_CLOSE}</span>`
          : act.glyph === 'lock' ? ICON_LOCK : ICON_PLUS;
      const viewers = esc(l.viewerCountText ?? (l.viewerCount != null ? viewerCountLabel(l.viewerCount) : ''));
      // 추가한 줄은 썸네일에 상태를 적고 시청자 수는 꼬리표 줄 끝으로 — 둘이 겹치지 않는다. 방송 시간은 뺀다(카테고리가 남는 게 낫다).
      const badge = isAdded ? `<span class="ml-addrow-state" aria-hidden="true">${ICON_CHECK}${addedBadge(added.get(l.channelId), st.watchId)}</span>`
        : `<span class="ml-addrow-viewers${viewers.length > 6 ? ' long' : ''}"><i class="dot"></i><span class="ml-addrow-live">LIVE</span>${viewers}</span>`;
      const meta = `${isAdded ? '<span class="ml-addrow-added">추가됨</span>' : ''}${l.categoryName ? `<span class="ml-addrow-cat">${esc(l.categoryName)}</span>` : ''}${
        isAdded ? (viewers ? `<span class="ml-addrow-viewers">${viewers}명</span>` : '') : uptime ? `<span class="ml-addrow-uptime" title="방송 시간">${esc(uptime)}</span>` : ''}`;
      // 열기 영역과 + 를 따로 둔다(버튼 안에 버튼은 못 넣는다). onOpen 이 없으면 열기 영역도 추가한다.
      return { id: l.channelId, html: `
        <div class="ml-addrow${isAdded ? ' added' : ''}${busy ? ' busy' : ''}${!canAdd && !busy ? ' full' : ''}${guarded && isAdded ? ' just-added' : ''}${l.found ? ' found' : ''}" data-row="${id}" data-channel-id="${id}" data-channel-name="${name}" data-channel-image="${esc(avatar || '')}" style="--i:${Math.min(i, 8)}">
          <button class="ml-addrow-open" data-add="${this.onOpen ? 'open' : 'pick'}" data-channel-id="${id}"
            ${!this.onOpen && (isAdded || busy || !canAdd) ? 'disabled' : ''} title="${esc(this.onOpen ? `${l.channelName || ''} — 라이브로 보기` : (l.liveTitle || l.channelName || ''))}">
          <span class="ml-addrow-thumb${thumb ? '' : ' no-thumb'}">${thumb ? `<img src="${esc(imageSrc(thumb, 'live-thumb'))}" alt="" loading="lazy" referrerpolicy="no-referrer">`
            : avatar ? `<img class="ml-addrow-ph-bg" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" loading="lazy" referrerpolicy="no-referrer"><img class="ml-addrow-ph" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" loading="lazy" referrerpolicy="no-referrer">`
              : `<b class="ml-addrow-ph ml-addrow-initial" aria-hidden="true">${initial}</b>`}
            ${badge}
            ${l.adult ? '<span class="ml-addrow-adult">19</span>' : ''}</span>
          <span class="ml-addrow-text">
            <span class="ml-addrow-name">${avatar ? `<img class="ml-addrow-avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="ml-addrow-avatar ml-addrow-initial" aria-hidden="true">${initial}</span>`}<span class="ellipsis">${esc(l.channelName)}</span>${verifiedBadge(l, 'sm')}${tag}</span>
            <span class="ml-addrow-title">${esc(l.liveTitle || '제목 없음')}</span>
            ${meta ? `<span class="ml-addrow-meta">${meta}</span>` : ''}
          </span>
          </button>
          <button class="ml-addrow-act" data-add="${act.action}" data-channel-id="${id}" ${act.disabled ? 'disabled' : ''}
            title="${esc(act.title)}" aria-label="${name} ${esc(act.title)}">${glyph}</button>
        </div>` };
    };
    const rows = items.map(rowOf);
    const head = (html, cls = '') => ({ id: ':found', html: `<div class="ml-addlist-head${cls}" data-row=":found">${html}</div>` });
    if (finding) {
      rows.push(head('<span class="spinner" aria-hidden="true"></span><span>치지직 전체에서 찾는 중…</span>'));
    } else if (found.length) {
      rows.push(head(`<span>${channelIdFrom(q) ? '붙여 넣은 주소의 채널' : items.length ? '치지직 전체에서 더 찾은 방송' : '치지직 전체에서 찾은 방송'}</span><b>${found.length}</b>${found.length > 1 ? '<small>관련도순</small>' : ''}`));
      rows.push(...found.map(rowOf));
    } else if (q && this.find.state === 'error') {
      rows.push(head('<span>전체 검색을 하지 못했습니다</span><button type="button" class="btn" data-add="find">다시 찾기</button>', ' error'));
    }
    this.paintList(rows);
    this.renderStatus();
  }

  async onClick(e) {
    const src = e.target.closest('[data-source]');
    if (src) {
      this.source = src.dataset.source;
      this.persist();
      this.renderSource();
      this.renderList();
      this.list.scrollTop = 0;
      this.ensureRecent();
      return;
    }
    const act = e.target.closest('[data-add]');
    if (!act) return;
    // 바깥(페이지의 카드 열기)으로 올리지 않는다 — 아래에서 목록을 다시 그리면 누른 줄이 떨어져 엉뚱하게 열린다.
    e.stopPropagation();
    // [56차 C] 등장 지연 중(아직 투명)인 줄의 포인터 누름은 버린다 — 보이지 않는 줄에서 방송이 열렸다(감사 2118-CSS01). 키보드
    //   (detail 0)는 초점이 들어올 때 줄을 드러내므로 그대로 받는다.
    if (e.detail > 0 && this.el.classList.contains('entering') && rowStillHidden(act.closest('.ml-addrow'))) return;
    // 두 번 누르기의 둘째 누름도 — 첫 누름에 옆 칸이 당겨 오거나 ✓ 가 + 로 바뀌어, 다른 채널을 빼거나 뺀 채널을 도로 넣었다.
    if (e.detail > 1 && act.matches('.ml-addslot, .ml-addrow-act')) return;
    switch (act.dataset.add) {
      case 'close': this.close(); break;
      case 'refresh':
        if (isBusy(act)) break; // 받는 중
        this.load(true);
        if (this.source === 'recent') this.loadRecent(true);
        if (this.filter.value.trim()) { this.scheduleFind(true, true); this.renderList(); }
        break;
      case 'clear': this.clearFilter(); break;
      case 'find': this.scheduleFind(true, true); this.renderList(); this.filter.focus({ preventScroll: true }); break;
      case 'remove': if (act.dataset.channelId) this.onRemove?.(act.dataset.channelId); break;
      case 'open': {
        const id = act.dataset.channelId;
        if (!id || !this.onOpen) break;
        this.close();
        this.onOpen(id);
        break;
      }
      case 'pick': {
        const id = act.dataset.channelId;
        if (!id || this.adding.has(id)) break;
        this.adding.add(id);
        this.sync(); // [74차] 머리줄 남은 자리도 함께(목록만 다시 그렸다)
        try {
          await this.onAdd(id);
          // 방금 추가한 줄 — 체크가 톡 튀고 줄이 잠깐 빛난다(motion.css). onAdd 는 실패를 toast 로 알리고 삼키므로
          // 실제로 들어갔는지 상태로 확인한다 — 실패했는데 "추가됨" 체크가 나왔다.
          const added = ((this.getState() || {}).sessions || []).some((s) => s.channelId === id);
          if (added) {
            clearTimeout(this.justAdded.get(id));
            this.justAdded.set(id, setTimeout(() => { this.justAdded.delete(id); if (this.isOpen) this.renderList(); }, GUARD_MS));
          }
        } catch (err) {
          toast(err?.message || '추가하지 못했습니다');
        } finally {
          this.adding.delete(id);
          if (this.isOpen) this.sync(); else this.renderList();
        }
        break;
      }
      default: break;
    }
  }
}
