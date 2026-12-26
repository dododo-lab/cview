// 팔로잉 화면(FollowingPage) — 방송 중(강조·격자·간결 보기)과 전체 채널(오프라인 포함), 아래에 최신 커뮤니티 글.
//   머리줄에 보기 탭과 요약 한 줄, 본문은 도구 줄 → 카테고리 칩 한 줄 → 목록. 도구가 첫 화면을 차지하지 않게 두 줄로 끝낸다.
//   2026-12-09 pages.js 에서 옮겼다(내용 그대로). 공개 이름은 pages.js 가 다시 내보낸다.
import { FollowingPosts } from './following-posts.js';
import { isNewLive } from './following-seen.js';
import { api } from './api.js';
import { esc, safeUrl, icons, toast } from './dom.js';
import { liveCard, cardOpenButton, liveLabel, lacksThumbs, THUMB_FILL_DELAY_MS, THUMB_FILL_TRIES, emptyState, viewerCountLabel, toolbarSkeleton, skeletonGrid, skeletonRows, errorState, friendlyError, uptimeText, keepListFocus, listMeta } from './cards.js';
import { FOLLOW_SORTS, FOLLOW_FILTERS, arrangeFollowed, followedStats, statItem, followBadges, followAgeText, parseFollowDate, FollowExtras, clearFollowExtras } from './following-info.js';
import { verifiedBadge } from './verified-badge.js';
import { withRefreshVeil, refreshVeiled } from './refresh-veil.js';
import { bindTabKeys, syncTabs, watchEdges, keepScrollLeft, keepScrollOnReturn, afterLayout } from './a11y.js';
import { arrangeLives, categoryGroups, categoryChipGroups, sortSegment, avatarImg } from './pages-common.js';
import { patchParts, settleEnter, gridPart, htmlEl } from './live-grid.js';
import { debounceInput } from './input-debounce.js';
import { LeadImage } from './lead-image.js';

const loginAction = '<button class="btn primary" data-action="login">로그인</button>';

const PREFS_KEY = 'cview.following.prefs';
function loadFollowingPrefs() {
  try { const v = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

const glyph = (path) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const VIEWS = [
  ['stage', '강조 보기', glyph('M4 4h9v16H4zM17 4h3v6h-3zM17 14h3v6h-3z')],
  ['grid', '격자 보기', glyph('M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z')],
  ['list', '간결 보기', glyph('M4 6h.01M9 6h11M4 12h.01M9 12h11M4 18h.01M9 18h11')],
];
const STATS_ICON = glyph('M5 20v-7M12 20V4M19 20v-10');
const MULTI_ICON = glyph('M4 5h16v14H4zM12 5v14M4 12h16');
/** 멀티라이브로 한 번에 여는 방송 수 — 위에서부터. */
const MULTI_MAX = 4;
/** 손을 뗀 것으로 보는 시간 — 포인터를 목록 위에 둔 채 자리를 비워도 자동 갱신이 다시 제 차례로 놓는다. 미리보기를 보는 동안은 지킬 만큼 길게. */
const HANDS_OFF_MS = 2 * 60 * 1000;

function viewPicker(selected) {
  return `<div class="segmented follow-views" role="group" aria-label="방송 배치">${VIEWS.map(([id, label, icon]) =>
    `<button class="seg${selected === id ? ' active' : ''}" data-follow-view="${id}"${id === 'list' ? ' data-dense' : ''} title="${label}" aria-label="${label}" aria-pressed="${selected === id}">${icon}</button>`).join('')}</div>`;
}

/** 찾기 칸 — 한 번 만들고 그대로 둔다(자동 갱신이 입력 중인 칸을 갈아 한글 조합을 끊지 않게). 찾는 동안 결과 수를 칸 안에 보인다. */
function findField(attr, placeholder, label, value, count) {
  return (have) => {
    const field = have || htmlEl('<div class="follow-search"></div>');
    patchParts(field, [
      ['input', (input) => input || htmlEl(`<input type="search" class="follow-find" ${attr} placeholder="${placeholder}" value="${esc(value)}" aria-label="${label}" autocomplete="off" spellcheck="false">`)],
      ['count', count == null ? '' : listMeta(`${count}명`, '')],
    ]);
    return field;
  };
}

/** 한 줄로 넘기는 거르기 칩 — 넘친 쪽 끝을 흐리고(data-edge), 개수만 바뀌는 갱신에 넘겨 둔 자리를 지킨다. chips: [열쇠, 값, 이름, 개수] */
const chipEdges = new WeakMap();
function chipRow(attr, label, chips, selected) {
  return (have) => {
    const box = have || htmlEl(`<div class="chips" role="group" aria-label="${label}"></div>`);
    if (!have) chipEdges.set(box, watchEdges(box));
    keepScrollLeft(box, () => patchParts(box, chips.map(([value, name, count]) => [`c:${value}`,
      `<button class="chip${selected === value ? ' active' : ''}" ${attr}="${esc(value)}" aria-pressed="${selected === value}">${esc(name)} <span class="chip-count">${count}</span></button>`])));
    afterLayout(box, chipEdges.get(box)); // 칩만 바뀌면 상자 크기는 그대로라 크기 관찰이 오지 않는다
    return box;
  };
}

/**
 * 강조 보기의 칸 수 — 방송 수 `n` 과 폭이 허락하는 칸 수 `max`. 큰 칸(두 칸×두 줄) 옆이 늘 차고, 적을 때 마지막 줄에 하나만 남지 않게 한다. 순수 함수.
 */
function stageColumns(n, max) {
  if (n === 4 || n === 6) return 3;
  return Math.max(3, Math.min(n === 8 ? 4 : max, max, Math.floor((n - 1) / 2) + 2));
}
/** 강조 보기의 배치 — 둘이면 반반, 하나·넷이면 한 줄을 다 쓰는 큰 칸(넷은 그 아래 셋), 나머지는 큰 칸 옆을 채우는 모자이크. 순수 함수. */
const stageShape = (n) => ({ 1: 'wide', 2: 'pair', 4: 'wide' }[n] || 'mosaic');

/** 격자에 강조 배치를 건다(n 이 0 이면 푼다). 폭마다의 칸 수를 미리 적어 두고 CSS(@container following)가 고른다 — 폭을 재지 않는다. */
function setStage(grid, n) {
  const shape = n ? stageShape(n) : '';
  grid.classList.toggle('follow-stage', Boolean(n));
  grid.classList.toggle('has-lead', Boolean(n) && shape !== 'pair');
  if (!n) { delete grid.dataset.shape; return; }
  if (grid.dataset.shape !== shape) grid.dataset.shape = shape;
  for (const max of [4, 5, 6]) {
    const cols = String(stageColumns(n, max));
    if (grid.style.getPropertyValue(`--cols-${max}`) !== cols) grid.style.setProperty(`--cols-${max}`, cols);
  }
}

/** 받기 전 자리 — 그려질 도구 줄·배치와 같은 모양으로 잡아 받은 뒤 화면이 튀지 않게. */
function pageSkeleton(tab, view) {
  if (tab === 'all') return `${toolbarSkeleton(2, true)}<div class="follow-all">${skeletonRows(12)}</div>`;
  return toolbarSkeleton(4, true) + (view === 'list' ? skeletonRows(12) : view === 'stage' ? skeletonGrid(9, 'class="grid follow-stage has-lead" data-shape="mosaic"') : skeletonGrid(9));
}

// 팔로잉 허브 — 원본 FollowingView: 방송 중 격자 + 전체 채널(오프라인 포함), 정렬, 카테고리, 간결 보기 (NAV-04).
export class FollowingPage {
  constructor(root, { isLoggedIn, getAuth = () => null }) {
    this.root = root;
    this.body = root.querySelector('.page-body');
    this.tabs = root.querySelector('.follow-tabs');
    this.summary = root.querySelector('.page-subtitle');
    this.summaryIdle = this.summary.textContent; // 받기 전·로그인 전에 보이는 화면 설명
    this.isLoggedIn = isLoggedIn;
    this.getAuth = getAuth;
    // [73차] 탭·정렬·간결 보기·전체 채널 정렬을 기억한다 — 방송&클립·카테고리·보관함처럼. 예전엔 켤 때마다 처음 값이었다.
    const saved = loadFollowingPrefs();
    this.tab = saved.tab === 'all' ? 'all' : 'live';
    this.sort = saved.sort === 'recent' ? 'recent' : 'viewers';
    this.category = '';
    this.liveQuery = '';
    this.statsOpen = false;
    this.view = saved.dense ? 'list' : saved.view === 'grid' ? 'grid' : 'stage';
    this.lives = [];
    this.channels = [];
    this.got = { live: false, all: false }; // 이 계정의 목록을 한 번이라도 받았는가(0개여도)
    this.order = []; // 지금 화면의 차례(채널 ID)
    this.unsettled = false; // 손을 대고 있어 미뤄 둔 자리 바꿈이 있는가
    this.touchedAt = 0; // 마지막으로 손을 댄 때 — 포인터를 움직였거나 휠·키를 눌렀다
    this.tops = { live: 0, all: 0 }; // 탭마다 보던 스크롤 자리
    keepScrollOnReturn(root, () => `${this.owner}/${this.tab}`); // 계정을 바꾸고 오면 맨 위에서
    this.allSort = FOLLOW_SORTS.some((o) => o.id === saved.allSort) ? saved.allSort : 'live';
    this.allFilter = 'all';
    this.allQuery = '';
    this.extras = new FollowExtras();
    this.posts = new FollowingPosts(root);
    this.lead = new LeadImage(() => { if (!this.root.hidden && this.tab === 'live') this.render({ auto: true }); });
    this.seq = 0;
    root.querySelector('[data-action="refresh"]')?.addEventListener('click', () => withRefreshVeil(root, () => this.show(true)));
    bindTabKeys(this.tabs);
    const flushSearch = debounceInput(this.body, '[data-live-query], [data-fquery]', (input) => {
      if (!this.body.contains(input)) return;
      if (input.matches('[data-live-query]')) this.liveQuery = input.value;
      else this.allQuery = input.value;
      this.render();
    });
    const onClick = (e) => {
      if (e.target.closest('[data-stats]')) {
        this.statsOpen = !this.statsOpen;
        this.render();
        return;
      }
      if (e.target.closest('[data-live-clear], [data-fclear]')) { this.clearFind(); return; }
      const t = e.target.closest('[data-ftab]');
      if (t || e.target.closest('[data-queue-multi]')) flushSearch();
      if (t) {
        if (t.dataset.ftab === this.tab) return;
        const kb = t === document.activeElement;
        this.tops[this.tab] = this.root.scrollTop;
        this.tab = t.dataset.ftab;
        this.savePrefs();
        // 받아 둔 목록이 있으면 바로 그린다. 응답을 기다리는 동안에도 머리줄 탭은 그대로라 초점이 남는다(40차 T-R06).
        if (this.got[this.tab]) this.render();
        this.show();
        this.root.scrollTop = this.tops[this.tab]; // 머리줄 탭은 목록을 내려 본 채로도 누른다 — 보기마다 보던 자리로(방송&클립과 같다)
        // 빈 화면의 '전체 채널 보기'는 다시 그리면 사라진다 — 고른 탭으로 옮긴다
        if (kb && !t.isConnected) this.tabs.querySelector('.active')?.focus({ preventScroll: true });
        return;
      }
      const s = e.target.closest('[data-sort]');
      if (s) { this.sort = s.dataset.sort; this.savePrefs(); this.render(); return; }
      const c = e.target.closest('[data-cat]');
      if (c) { this.category = c.dataset.cat; this.render(); return; }
      const view = e.target.closest('[data-follow-view]');
      if (view) { this.view = view.dataset.followView; this.savePrefs(); this.render(); return; }
      const as = e.target.closest('[data-fsort]');
      if (as) { this.allSort = as.dataset.fsort; this.savePrefs(); this.render(); return; }
      const af = e.target.closest('[data-ffilter]');
      if (af) { this.allFilter = af.dataset.ffilter; this.render(); return; }
      if (e.target.closest('[data-queue-multi]')) {
        const ids = this.order.slice(0, MULTI_MAX); // 지금 화면에 보이는 차례 그대로
        if (ids.length > 1) window.dispatchEvent(new CustomEvent('cview:multi-queue', { detail: { channelIds: ids } }));
        return;
      }
      const ch = e.target.closest('[data-open-channel-id]');
      if (ch) window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: ch.dataset.openChannelId } }));
    };
    this.tabs.addEventListener('click', onClick);
    this.body.addEventListener('click', onClick);
    // 미뤄 둔 자리 바꿈 — 목록에서 손을 떼면(포인터가 나가거나 키보드 초점이 옮겨 가면) 제 차례로
    const settle = () => { if (this.unsettled && !this.root.hidden && !this.touching()) this.render(); };
    const touch = () => { this.touchedAt = performance.now(); };
    for (const type of ['wheel', 'keydown']) root.addEventListener(type, touch, { passive: true });
    let at = '';
    this.body.addEventListener('pointerover', (e) => {
      const now = `${e.clientX},${e.clientY}`;
      if (now !== at) { at = now; touch(); } // 아래 카드가 바뀌면 멈춘 포인터에도 온다 — 움직였을 때만 센다
      settle();
    }, { passive: true });
    for (const type of ['pointerleave', 'focusout']) this.body.addEventListener(type, () => { if (this.unsettled) setTimeout(settle, 0); });
  }

  visibleLives() {
    return arrangeLives(this.lives, { sort: this.sort, category: this.category, query: this.liveQuery });
  }

  /** 지금 탭의 찾기·거르기를 지우고 찾기 칸으로 — 빈 결과의 단추가 사라져도 초점이 문서 처음으로 떨어지지 않게. */
  clearFind() {
    if (this.tab === 'live') { this.liveQuery = ''; this.category = ''; }
    else { this.allQuery = ''; this.allFilter = 'all'; }
    this.render();
    const input = this.body.querySelector('.follow-find');
    if (!input) return;
    input.value = '';
    input.focus({ preventScroll: true });
  }

  /** [74차] 계정이 바뀌면 거르기를 처음으로(정렬·보기 방식은 사용자 취향이라 둔다). */
  resetFilters() {
    this.posts.reset();
    this.category = '';
    this.liveQuery = '';
    this.statsOpen = false;
    this.allQuery = '';
    this.allFilter = 'all';
    this.allDrawn = null;
    this.order = [];
    this.unsettled = false;
    this.tops = { live: 0, all: 0 };
  }

  /** 목록에 손을 대고 있는가 — 포인터가 위에 있거나 키보드 초점이 안에 있다. 한참(HANDS_OFF_MS) 그대로면 자리를 비운 것으로 본다. */
  touching() {
    if (performance.now() - this.touchedAt > HANDS_OFF_MS) return false;
    const box = this.body.querySelector(':scope > .grid, :scope > .dense-list, :scope > .follow-all');
    if (!box) return false;
    const a = document.activeElement;
    return box.matches(':hover') || Boolean(a && box.contains(a) && a.matches(':focus-visible'));
  }

  /** 자동 갱신이 누르려던 카드를 옮기지 않게 — 손을 대고 있으면 보던 카드는 제자리에, 새 카드는 끝에 둔다. 손을 떼면(settle) 제 차례로. */
  steady(want, auto) {
    let list = want;
    if (auto && this.order.length && this.touching()) {
      const byId = new Map(want.map((x) => [x.channelId, x]));
      const kept = this.order.filter((id) => byId.has(id));
      const seen = new Set(kept);
      list = [...kept.map((id) => byId.get(id)), ...want.filter((x) => !seen.has(x.channelId))];
    }
    this.unsettled = list !== want && list.some((x, i) => x !== want[i]);
    this.order = list.map((x) => x.channelId);
    return list;
  }

  /** 머리줄 — 고른 탭과 요약 한 줄(홈 인사말 아래 줄과 같은 꼴). */
  paintHead() {
    const loggedIn = this.isLoggedIn();
    this.tabs.hidden = !loggedIn;
    if (loggedIn) syncTabs(this.tabs, this.tab, this.body, 'following');
    else for (const name of ['role', 'aria-labelledby']) this.body.removeAttribute(name);
    let text = '';
    if (loggedIn && this.tab === 'live' && this.lives.length) {
      const viewers = this.lives.reduce((a, l) => a + (l.viewerCount || 0), 0);
      const fresh = this.lives.filter((l) => isNewLive(l)).length;
      text = `${this.lives.length}명 방송 중 · 시청자 ${viewerCountLabel(viewers)}명${fresh ? ` · 새로 시작 ${fresh}명` : ''}`;
    } else if (loggedIn && this.tab === 'all' && this.channels.length) {
      text = `팔로우 ${this.channels.length}명 · ${this.channels.filter((c) => c.isLive).length}명 방송 중`;
    }
    text ||= this.summaryIdle;
    if (this.summary.textContent !== text) this.summary.textContent = text;
  }

  async show(refresh = false) {
    if (!this.isLoggedIn()) {
      // 앞 계정의 목록을 버린다 — 예전엔 남겨 두어, 다시 로그인하거나 다른 계정으로 들어오면 불러오는 동안 로그인 안내나
      // 앞 계정의 격자가 그대로 보였다(있는 목록이 있다고 보고 불러오는 모양을 그리지 않았다).
      this.lives = [];
      this.channels = [];
      this.got = { live: false, all: false };
      this.resetFilters(); // [74차] 앞 계정의 카테고리·찾기·상태 거르기도 — 다음 계정 화면이 그 조건으로 열려 비어 보였다
      // 로그아웃 전에 시작한 조회가 늦게 와도 로그인 안내를 덮지 않게 순번을 올리고(40차 T-X04), 전체 채널 줄·부가 정보 관찰을 놓는다(T-R49).
      this.seq += 1;
      this.allDrawn = null;
      this.extras.attach(null);
      this.paintHead();
      this.body.innerHTML = emptyState('네이버 로그인이 필요합니다', '로그인하면 팔로우한 채널의 라이브를 볼 수 있습니다', loginAction);
      return;
    }
    if (refresh) clearFollowExtras();
    // [68차] 다른 화면에서 계정을 바꾸고 오면 앞 계정의 목록을 버린다 — 예전엔 팔로잉 화면 밖에서 로그아웃·로그인하면 목록이 남아,
    //   불러오는 동안(그리고 실패하면 '지난 목록' 안내와 함께 계속) 앞 계정의 팔로잉이 보였다. 홈의 followingOwner 와 같은 규칙.
    const owner = (this.getAuth() || {}).nickname || '';
    if (this.owner !== undefined && this.owner !== owner) { this.lives = []; this.channels = []; this.got = { live: false, all: false }; this.resetFilters(); }
    this.owner = owner;
    const seq = ++this.seq;
    // 받은 적이 있으면 0개여도 '있는 목록'이다 — 예전엔 방송 중인 팔로잉이 없으면 '아직 안 받음'으로 보고 1분 자동 새로고침마다
    // 본문을 불러오는 모양으로 비웠다(아래에서 읽던 커뮤니티 글·초점·스크롤이 함께 사라졌고, 한 번 실패하면 화면이 통째로 오류가 됐다).
    const hasData = this.got[this.tab];
    if (!hasData || (refresh && !refreshVeiled(this.root))) {
      this.paintHead();
      this.body.innerHTML = pageSkeleton(this.tab, this.view);
      this.order = [];
    }
    try {
      // 받은 값은 순번을 본 뒤에 넣는다 — 예전엔 늦게 끝난 앞 요청(다른 탭·앞 새로고침)이 새 목록을 덮어썼다.
      const live = this.tab === 'live';
      const got = live ? await api.followingLives(refresh) : await api.followingChannelsAll(refresh);
      if (seq === this.seq) {
        if (live) this.lives = got;
        else this.channels = got;
        this.got[live ? 'live' : 'all'] = true;
        this.render({ auto: !refresh });
        this.posts.watch(live ? null : got, refresh);
        this.fillThumbsLater(refresh);
      }
    } catch (e) {
      if (seq !== this.seq) return;
      // 보이던 목록이 있으면 그대로 두고 알리기만 한다 — 예전엔 자동 새로고침·⌘R 한 번이 잠깐 실패해도 격자 전체가
      // '불러오지 못했습니다'로 바뀌었다(인기 화면은 지난 목록을 지킨다).
      if (hasData) {
        this.render({ auto: true });
        toast(`팔로잉을 새로 불러오지 못해 지난 목록을 보입니다 — ${friendlyError(e)}`, 3200);
      } else this.body.innerHTML = errorState(this.tab === 'live' ? '팔로잉 방송을 불러오지 못했습니다' : '팔로잉 채널을 불러오지 못했습니다', e);
    }
  }

  /** 썸네일이 빈 카드가 남았으면 조금 뒤 다시 불러 채운다(횟수 제한). 다 채우거나 새로고침하면 횟수를 되돌린다. */
  fillThumbsLater(refresh) {
    clearTimeout(this.fillTimer);
    const lacking = lacksThumbs(this.lives); // 한 번만 훑는다(예전엔 같은 목록을 두 번)
    if (refresh || !lacking) this.fillTries = 0;
    if (this.tab !== 'live' || !lacking || (this.fillTries || 0) >= THUMB_FILL_TRIES) return;
    this.fillTries = (this.fillTries || 0) + 1;
    this.fillTimer = setTimeout(() => {
      if (!this.root.hidden && this.tab === 'live') this.show(false);
    }, THUMB_FILL_DELAY_MS);
  }

  savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify({ tab: this.tab, sort: this.sort, view: this.view, dense: this.view === 'list', allSort: this.allSort })); } catch { /* 저장 못 해도 화면은 그대로 */ }
  }

  /** auto — 사용자가 시키지 않은 다시 그리기(1분 갱신 등). 손을 대고 있는 카드의 자리를 바꾸지 않는다. */
  render({ auto = false } = {}) {
    // [1.0] 조각마다 맞춘다(live-grid.js patchParts) — 예전엔 1분 자동 갱신마다 인사이트·도구 줄·격자를 통째로 다시 만들어
    //   호버 미리보기가 끊기고 찾기 칸이 갈렸다. 같은 채널의 카드·줄과 같은 단추는 그대로 두고 바뀐 칸만 고친다.
    settleEnter(this.body);
    this.paintHead();
    this.keepPlace(() => { if (this.tab === 'live') this.renderLive(auto); else this.renderAll(auto); });
  }

  /**
   * 다시 그려도 보던 자리 그대로 — 목록을 보던 중이면 스크롤 값을, 아래 커뮤니티 글을 읽던 중이면 글의 위치를 지킨다(위 목록의 줄 수가 달라져도).
   * WebKit 은 @container 안에서 옮기거나 새로 만든 카드들이 없는 채로 한 번 배치해, 짧아진 높이에 맞춰 스크롤을 위로 당긴다(a11y.js
   * keepScrollLeft 와 같은 까닭). 자리를 읽고 쓰면 배치를 부르므로 내려 본 화면에서만.
   */
  keepPlace(paint) {
    const top = this.root.scrollTop;
    if (!top) { paint(); return; }
    const postsY = () => this.posts.el.getBoundingClientRect().top;
    const before = this.posts.el.isConnected ? postsY() : Infinity;
    paint();
    this.root.scrollTop = before < this.root.clientHeight / 2 ? this.root.scrollTop + postsY() - before : top;
  }

  renderLive(auto) {
    // 전체 채널 줄은 이 그리기로 빠진다 — 떨어진 줄 목록과 부가 정보 관찰을 놓는다(40차 T-R49)
    if (this.allDrawn) { this.allDrawn = null; this.extras.attach(null); }
    const query = this.liveQuery.trim();
    const cats = categoryChipGroups(this.lives, this.category, 12);
    const list = this.steady(this.visibleLives(), auto);
    const multi = Math.min(MULTI_MAX, list.length);
    // 강조 보기의 큰 칸(둘이면 반반이라 둘 다)은 큰 그림으로 — 카드 크기 그림을 늘려 쓰면 넓은 창에서 흐렸다
    const leads = this.view === 'stage' ? list.slice(0, list.length === 2 ? 2 : 1) : [];
    for (const l of leads) this.lead.grow(l, this.body.querySelector(':scope > .grid'));
    let results;
    if (!list.length) {
      // 필터 결과 없음과 방송 없음은 다른 상황 — 제목과 다음 행동(필터 풀기 / 전체 채널 보기)을 나눈다.
      results = !this.lives.length
        ? emptyState('방송 중인 팔로잉 채널이 없습니다', '팔로우한 채널이 방송을 시작하면 여기에 보입니다', '<button class="btn" data-ftab="all">전체 채널 보기</button>')
        : query
          ? emptyState('검색 결과가 없습니다', '다른 검색어를 입력하거나 검색 조건을 지워 보세요.', '<button class="btn" data-live-clear>검색·필터 지우기</button>')
          : emptyState(`'${this.category}' 방송이 없습니다`, '팔로우한 채널 중 지금 이 카테고리로 방송하는 채널이 없습니다', '<button class="btn" data-cat="">카테고리 필터 풀기</button>');
    } else if (this.view === 'list') results = (have) => gridPart(have, list, denseRow, 'dense-list', { parts: null }); // 간결 보기 줄은 바뀐 줄만 새로
    else {
      results = (have) => {
        const grid = gridPart(have, list, (l) => newAwareCard(l, { image: this.lead.has(l, leads.includes(l) ? l.channelId : null) ? 'hero' : 'live' }));
        setStage(grid, this.view === 'stage' ? list.length : 0);
        return grid;
      };
    }
    keepListFocus(this.body, () => patchParts(this.body, [
      // 방송이 하나도 없으면 거를 것도 없다 — 안내와 커뮤니티 글만 남긴다
      ['bar-live', this.lives.length ? (have) => {
        const bar = have || htmlEl('<div class="list-toolbar follow-tools"></div>');
        patchParts(bar, [
          ['find', findField('data-live-query', '채널 · 제목 · 카테고리', '방송 중인 채널, 제목, 카테고리 검색', this.liveQuery, query || this.category ? list.length : null)],
          ['sort', sortSegment(this.sort)],
          ['view', viewPicker(this.view)],
          ['stats', statsToggle(this.statsOpen)],
          ['multi', multi > 1 ? `<button class="btn" data-queue-multi title="지금 목록의 위쪽 ${multi}개 방송을 멀티라이브로 함께 엽니다">${MULTI_ICON}멀티라이브 <span class="chip-count">${multi}</span></button>` : ''],
          // 분야가 하나뿐이면 고를 것이 없다(고른 분야가 있으면 풀 수 있게 둔다)
          ['chips', cats.length > 1 || this.category ? chipRow('data-cat', '카테고리 필터', [['', '전체', this.lives.length], ...cats.map((c) => [c.name, c.name, c.count])], this.category) : ''],
        ]);
        return bar;
      } : ''],
      ['stats-live', this.statsOpen && this.lives.length ? liveStats(this.lives) : ''],
      ['results', results],
      ['posts', () => this.posts.el],
    ]));
  }

  renderAll(auto) {
    // 칩 개수는 한 번 훑어 센다 — 예전엔 칩마다 전체 채널을 따로 걸렀다(채널 500개면 칩 4개에 세 번 훑기)
    let liveN = 0;
    let notifyN = 0;
    for (const c of this.channels) { if (c.isLive) liveN += 1; if (c.notification === true) notifyN += 1; }
    const count = { all: this.channels.length, live: liveN, offline: this.channels.length - liveN, notify: notifyN };
    const hasNotify = this.channels.some((c) => typeof c.notification === 'boolean');
    const hasDates = this.channels.some((c) => c.followDate);
    if (!hasNotify && this.allFilter === 'notify') this.allFilter = 'all';
    if (!hasDates && (this.allSort === 'newest' || this.allSort === 'oldest')) this.allSort = 'live';
    const list = this.steady(arrangeFollowed(this.channels, { sort: this.allSort, filter: this.allFilter, query: this.allQuery }), auto);
    const sortSeg = `<div class="segmented follow-sort" role="group" aria-label="채널 정렬">${FOLLOW_SORTS.filter((o) => hasDates || (o.id !== 'newest' && o.id !== 'oldest')).map((o) => `<button class="seg${this.allSort === o.id ? ' active' : ''}" data-fsort="${o.id}" aria-pressed="${this.allSort === o.id}">${o.label}</button>`).join('')}</div>`;
    const stats = followedStats(this.channels);
    keepListFocus(this.body, () => {
      patchParts(this.body, [
        ['bar-all', this.channels.length ? (have) => {
          const bar = have || htmlEl('<div class="list-toolbar follow-tools"></div>');
          patchParts(bar, [
            ['find', findField('data-fquery', '채널 이름 찾기', '팔로우한 채널 이름 찾기', this.allQuery, this.allQuery.trim() || this.allFilter !== 'all' ? list.length : null)],
            ['sort', sortSeg],
            ['stats', stats ? statsToggle(this.statsOpen) : ''],
            ['chips', chipRow('data-ffilter', '채널 상태', FOLLOW_FILTERS.filter((f) => hasNotify || f.id !== 'notify').map((f) => [f.id, f.label, count[f.id]]), this.allFilter)],
          ]);
          return bar;
        } : ''],
        ['stats-all', this.statsOpen ? stats : ''],
        ['all', (have) => have || htmlEl('<div class="follow-all"></div>')],
        ['posts', () => this.posts.el],
      ]);
      this.renderAllList(list);
    });
  }

  renderAllList(list) {
    const box = this.body.querySelector('.follow-all');
    if (!box) return;
    // 같은 목록(같은 받은 데이터·같은 순서의 채널)이면 줄과 부가 정보 관찰을 그대로 둔다 — 예전엔 찾기 낱말을 한 글자 칠 때마다
    // 결과가 그대로여도 줄 전체(500채널이면 500줄)를 새로 만들고 관찰을 다시 걸었다(39차 R04).
    const drawn = this.allDrawn;
    if (drawn && drawn.box === box && drawn.src === this.channels && box.firstElementChild && drawn.list.length === list.length
      && drawn.list.every((c, i) => c === list[i])) return;
    this.allDrawn = { box, src: this.channels, list };
    // [1.0] 같은 채널의 줄은 그대로 둔다 — 채운 팔로워·마지막 방송(FollowExtras)과 초점이 남는다. 바뀐 줄만 새로 만든다.
    keepListFocus(box, () => patchParts(box, [['rows', list.length
      ? (have) => gridPart(have, list, followedRow, 'dense-list', { parts: null })
      : this.channels.length
        ? emptyState('조건에 맞는 채널이 없습니다', this.allQuery.trim() ? `'${this.allQuery.trim()}'과(와) 일치하는 채널이 없습니다` : '고른 상태에 해당하는 채널이 없습니다', '<button class="btn" data-fclear>찾기·필터 지우기</button>')
        : emptyState('팔로우한 채널이 없습니다', '채널 화면에서 팔로우하면 여기에 모입니다')]]));
    this.extras.attach(box);
  }
}

const statsToggle = (open) => `<button class="icon-btn round" data-stats title="상세 통계" aria-label="상세 통계" aria-expanded="${open}">${STATS_ICON}</button>`;

/** 방송 중의 상세 통계(NAV-05) — 많은 카테고리·평균 시청자·막 시작·가장 오래 방송 중. 방송 수·총 시청자는 머리줄에 있다. */
function liveStats(lives, now = Date.now()) {
  const viewers = lives.reduce((a, l) => a + (l.viewerCount || 0), 0);
  const top = categoryGroups(lives)[0];
  const fresh = lives.filter((l) => l.openDate && now - Date.parse(l.openDate) < 30 * 60 * 1000).length;
  // 가장 오래 방송 중인 채널 — 한 번 훑어 찾는다(예전엔 비교마다 Date.parse 하며 전체를 정렬했다, 40차 T-R30)
  let longest = null;
  let longestAt = Infinity;
  for (const l of lives) {
    const t = Date.parse(l.openDate || '');
    if (Number.isFinite(t) && t < longestAt) { longest = l; longestAt = t; }
  }
  return `<div class="insight-rail follow-details">${top ? statItem('시청자가 가장 많은 분야', top.name) : ''}
    ${statItem('평균 시청자', `${viewerCountLabel(Math.round(viewers / lives.length))}명`)}
    ${statItem('30분 안에 시작', `${fresh}명`)}
    ${longest ? statItem('가장 오래 방송 중', `${longest.channelName} · ${uptimeText(longest.openDate, now)}`) : ''}</div>`;
}

/** 라이브 카드 한 장 — 지난번 뒤로 시작한 방송이면 썸네일 LIVE 옆에 NEW. 라이브 메뉴 목록(live.js)도 쓴다. */
export function newAwareCard(l, opts) {
  // 예전엔 만든 HTML 을 `.replace(이름, 새 이름)` 으로 고쳤다 — 방송 제목의 `$&`·`` $` `` 가 치환 기호로 풀려, 제목만으로 카드 단추에
  // 속성(data-action="logout" 등)을 끼워 넣을 수 있었다. 카드가 처음부터 그리게 한다.
  return liveCard(l, { ...opts, fresh: isNewLive(l) });
}

/** 간결 보기 한 줄 — 채널 · 제목 · 분야 · 경과 · 시청자. 숫자 칸은 폭을 정해 줄마다 같은 자리에 선다(app-explore.css .live-dense). */
function denseRow(l) {
  const avatar = safeUrl(l.channelImageUrl);
  const fresh = isNewLive(l); // [76차] 간결 보기에서도 NEW — 보기만 바꿔도 '새로 시작' 정보가 사라졌다
  return `<div class="dense-row live-dense card" data-channel-id="${esc(l.channelId)}" data-channel-name="${esc(l.channelName)}" data-channel-image="${esc(avatar)}">
    ${cardOpenButton(fresh ? `${liveLabel(l)}, 지난번 뒤로 새로 시작` : liveLabel(l))}
    <button type="button" class="card-avatar" data-open-channel title="채널 정보" aria-label="${esc(l.channelName)} 채널 정보">${avatarImg(avatar)}</button>
    <span class="dense-name"><b class="ellipsis">${esc(l.channelName)}</b>${verifiedBadge(l)}${fresh ? '<span class="badge-new" title="지난번 뒤로 새로 시작" aria-hidden="true">NEW</span>' : ''}</span>
    <span class="dense-title ellipsis" title="${esc(l.liveTitle || '')}">${esc(l.liveTitle || '제목 없음')}</span>
    <span class="dense-cat ellipsis">${esc(l.categoryName || '')}</span>
    <span class="dense-uptime" title="방송 경과 시간">${esc(uptimeText(l.openDate))}</span>
    <span class="dense-viewers"><i class="dot"></i>${esc(l.viewerCountText)}</span>
  </div>`;
}

/** 전체 채널 카드 — 이름 / 방송 제목(꺼져 있으면 마지막 방송) / 팔로우 기간·팔로워. 부가 정보(.fx-*)는 보일 때 채운다(FollowExtras). */
export function followedRow(c) {
  const avatar = safeUrl(c.channelImageUrl);
  const followed = parseFollowDate(c.followDate);
  const since = followAgeText(followed);
  const img = avatarImg(avatar);
  // 방송 중이면 줄은 방송을 열고 아바타는 채널 정보 — 꺼져 있으면 줄 전체가 채널 정보다(아바타는 그림일 뿐).
  return `<div class="dense-row follow-row${c.isLive ? ' card' : ''}" data-fid="${esc(c.channelId)}" data-live="${c.isLive ? 1 : 0}" ${c.isLive ? `data-channel-id="${esc(c.channelId)}" data-channel-name="${esc(c.channelName)}" data-channel-image="${esc(avatar)}"` : `data-open-channel-id="${esc(c.channelId)}" data-channel-name="${esc(c.channelName)}" data-channel-image="${esc(avatar)}"`}>
    ${cardOpenButton(c.isLive ? liveLabel(c) : `${c.channelName}, 오프라인, 채널 정보`)}
    ${c.isLive ? `<button type="button" class="card-avatar" data-open-channel title="채널 정보" aria-label="${esc(c.channelName)} 채널 정보">${img}</button>` : `<span class="card-avatar">${img}</span>`}
    <span class="dense-name"><b class="ellipsis">${esc(c.channelName)}</b>${followBadges(c)}${c.isLive ? `<span class="dense-cat ellipsis">${esc(c.categoryName || '방송 중')}</span>` : ''}</span>
    ${c.isLive ? `<span class="dense-viewers"><i class="dot"></i>${esc(viewerCountLabel(c.viewerCount || 0))}</span>` : `<span class="cr-go" aria-hidden="true">${icons.chevronRight}</span>`}
    <span class="dense-title ellipsis${c.isLive ? '' : ' fx-last'}" title="${esc(c.liveTitle || '')}">${esc(c.liveTitle || '')}</span>
    <span class="follow-meta">${since ? `<span class="fx-since" title="팔로우한 날 ${esc(new Date(followed).toLocaleDateString('ko-KR'))}">${esc(since)}</span>` : ''}<span class="fx-followers"></span></span>
  </div>`;
}
