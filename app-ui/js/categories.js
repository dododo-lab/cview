// 카테고리 둘러보기 — 원본 CategoryBrowseView: 지금 방송 중인 라이브를 카테고리로 묶어 카드로 보이고,
// 고르면 그 카테고리 라이브만 본다. 자주 보는 카테고리는 고정한다 (NAV-02).
import { api } from './api.js';
import { esc, safeUrl, imageSrc, toast, icons } from './dom.js';
import { liveCard, emptyState, loadingState, viewerCountLabel, skeletonGrid, toolbarSkeleton, errorState, friendlyError, keepListFocus, listMeta } from './cards.js';
import { categoryGroups, arrangeLives } from './pages.js';
import { refreshIcon } from './page-header.js';
import { previewAttr } from './hover-preview.js';
import { withRefreshVeil, refreshVeiled } from './refresh-veil.js';
import { afterLayout, keepScrollTop } from './a11y.js';
import { CATEGORY_SORTS, CATEGORY_LIVE_SORTS, CATEGORY_SORT_IDS, arrangeCategories } from './categories-model.js';
import { patchParts, settleEnter, gridPart, htmlEl, setPartText } from './live-grid.js';
import { debounceInput } from './input-debounce.js';

export const categoryIcon = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="8" height="8" rx="2.5"/><rect x="13" y="3" width="8" height="8" rx="2.5" opacity=".6"/><rect x="3" y="13" width="8" height="8" rx="2.5" opacity=".6"/><rect x="13" y="13" width="8" height="8" rx="2.5"/></svg>';
const PIN_KEY = 'cview.pinnedCategories';
const SORT_KEY = 'cview.categories.sort';
// 정렬 목록·묶음 정렬(arrangeCategories)은 categories-model.js(순수 함수) — 예전 가져오기 경로를 위해 다시 내보낸다.
export { CATEGORY_SORTS, CATEGORY_LIVE_SORTS, arrangeCategories };
const SORT_IDS = CATEGORY_SORT_IDS;

function pinned() {
  try { return JSON.parse(localStorage.getItem(PIN_KEY) || '[]'); } catch { return []; }
}
function readSort() {
  try { const v = localStorage.getItem(SORT_KEY); return SORT_IDS.has(v) ? v : 'viewers'; } catch { return 'viewers'; }
}

export class CategoriesPage {
  constructor(content) {
    this.acceptsParams = true;
    this.root = document.createElement('section');
    this.root.className = 'page';
    this.root.dataset.page = 'categories';
    this.root.hidden = true;
    this.root.innerHTML = `
      <header class="page-header" data-tauri-drag-region>
        <h1 class="page-title">카테고리</h1>
        <span class="page-subtitle cat-sub">지금 방송 중인 카테고리</span>
        <div class="grow" data-tauri-drag-region></div>
        <button class="icon-btn round" data-action="refresh" title="새로고침" aria-label="새로고침">${refreshIcon}</button>
      </header>
      <div class="page-body"></div>`;
    content.append(this.root);
    this.body = this.root.querySelector('.page-body');
    this.sub = this.root.querySelector('.cat-sub');
    this.lives = [];
    this.category = '';
    this.seq = 0;
    // 목록 정렬(기억)·찾기 낱말(이번 실행만), 한 카테고리 안의 정렬·19 제외·찾기(이번 실행만)
    this.sort = readSort();
    this.query = '';
    this.liveSort = 'viewers';
    this.hideAdult = false;
    this.liveQuery = '';
    // 내려 봤을 수 있나 — 자리는 여기서 읽지 않는다(들어가기·돌아오기의 스크롤 맞춤 바로 뒤라 스타일 계산을 당겼다, 35차 R03). keepPlace 가 본다.
    this.scrolled = false;
    this.root.addEventListener('scroll', () => { this.scrolled = true; }, { passive: true });
    this.root.querySelector('[data-action="refresh"]').addEventListener('click', () => withRefreshVeil(this.root, () => this.show({ refresh: true })));
    this.body.addEventListener('click', (e) => {
      const pin = e.target.closest('[data-pin]');
      if (pin) {
        e.stopPropagation();
        const list = new Set(pinned());
        if (list.has(pin.dataset.pin)) list.delete(pin.dataset.pin); else list.add(pin.dataset.pin);
        try { localStorage.setItem(PIN_KEY, JSON.stringify([...list])); } catch { /* 무시 */ }
        const name = pin.dataset.pin;
        this.render();
        // 다시 그린 뒤에도 같은 별에 초점을 둔다(키보드로 고정·해제를 이어 할 수 있게)
        if (document.activeElement === document.body || !document.activeElement?.isConnected) {
          [...this.body.querySelectorAll('[data-pin]')].find((b) => b.dataset.pin === name)?.focus({ preventScroll: true });
        }
        return;
      }
      const so = e.target.closest('[data-cat-sort]');
      if (so) {
        if (!SORT_IDS.has(so.dataset.catSort) || so.dataset.catSort === this.sort) return;
        this.sort = so.dataset.catSort;
        try { localStorage.setItem(SORT_KEY, this.sort); } catch { /* 이번 실행만 */ }
        this.render();
        return;
      }
      const ls = e.target.closest('[data-cat-live-sort]');
      if (ls) {
        if (ls.dataset.catLiveSort === this.liveSort) return;
        this.liveSort = ls.dataset.catLiveSort === 'recent' ? 'recent' : 'viewers';
        this.render();
        return;
      }
      if (e.target.closest('[data-cat-adult]')) { this.hideAdult = !this.hideAdult; this.render(); return; }
      // 카드 ↔ '‹ 모든 카테고리' — 누른 단추가 지워져 초점이 문서 처음으로 떨어졌다. 키보드로 옮겼으면 들어간 화면은 뒤로 단추에,
      // 돌아온 목록은 방금 본 카테고리 카드에 초점을 둔다.
      // 화면 이동(navigate)으로 들어가고 나온다 — ⌘[·마우스 뒤로 단추가 카테고리 목록 ↔ 한 카테고리를 따라가게. 예전엔 화면 안에서
      // 값만 바꿔 기록이 쌓이지 않아, 카테고리 안에서 뒤로 가기를 누르면 목록이 아니라 그 앞 화면(홈)으로 나갔다.
      const c = e.target.closest('[data-category]');
      if (c) {
        this.pendingFocus = c === document.activeElement ? () => this.body.querySelector('[data-cat-back]') : null;
        this.go(c.dataset.category);
        return;
      }
      const back = e.target.closest('[data-cat-back]');
      if (back) {
        const from = this.category;
        this.pendingFocus = back === document.activeElement
          ? () => [...this.body.querySelectorAll('[data-category]')].find((b) => b.dataset.category === from)
          : null;
        this.go('');
      }
    });
    // [73차] 찾기 칸에서 Enter — 첫 결과를 연다(카테고리 목록이면 그 카테고리, 한 카테고리면 첫 방송). 예전엔 아무 일도 없어
    //   키보드로는 도구 줄을 Tab 으로 지나 첫 카드까지 가야 했다.
    this.body.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey) return;
      // [74차] 빈 칸에서 Enter 는 아무것도 하지 않는다 — Tab 으로 지나가다 누르면 맨 위 카테고리로 들어가거나 첫 방송이 재생됐다
      if (e.target.matches?.('[data-cat-query],[data-cat-live-query]') && !e.target.value.trim()) return;
      if (e.target.matches('[data-cat-query]')) {
        const first = this.body.querySelector('.category-card[data-category]');
        if (!first) return;
        e.preventDefault();
        this.pendingFocus = () => this.body.querySelector('[data-cat-back]');
        this.go(first.dataset.category);
      } else if (e.target.matches('[data-cat-live-query]')) {
        const card = this.body.querySelector('.card[data-channel-id]');
        if (!card) return;
        e.preventDefault();
        (card.querySelector(':scope > .card-open') || card).click(); // 카드 위임(bindCardOpen)이 라이브를 연다
      }
    });
    // 찾기 — 도구 줄(입력 칸 초점)은 두고 결과 칸만 다시 그린다. [1.0] 글자를 멈춘 뒤 한 번 — Enter 는 기다리지 않고 먼저 맞춘다
    //   (위 Enter 가 맞춘 결과의 첫 칸을 연다, input-debounce.js).
    debounceInput(this.body, '[data-cat-query],[data-cat-live-query]', (input) => {
      if (input.matches('[data-cat-query]')) this.query = input.value; else this.liveQuery = input.value;
      this.renderResults();
    });
  }

  /** 카테고리 목록('')·한 카테고리로 옮긴다 — 뒤로 가기 기록에 남게 화면 이동으로. */
  go(category) {
    // 떠나기 전에 목록 스크롤을 적는다 — render 에서 읽으면 화면 이동(navigate)이 문서를 바꾼 뒤라 스타일 계산을 그 자리에서 당겼다
    // (73차부터 받아 둔 방송으로 먼저 그려 같은 작업 안이다, 35차 R03).
    if (this.view === '') this.leftAt = this.root.scrollTop;
    window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'categories', params: { category } } }));
  }

  /** 지금 고른 카테고리('' = 모든 카테고리) — ⌘R·다시 시도·뒤로 가기가 따르게(app.js liveParams). */
  routeParams() {
    return { category: this.category || '' };
  }

  async show(params = {}) {
    if (params.category !== undefined) {
      // [59차] 다른 카테고리로 들어오면(인사이트·검색 칩) 앞 카테고리에서 친 방송 찾기 낱말을 버린다 — 카드를 눌러 들어갈 때와 같은 규칙.
      //   예전엔 남아, 새 카테고리가 '찾는 방송이 없습니다'로 열렸다. 같은 카테고리(⌘R·뒤로 가기)는 그대로 둔다.
      if (params.category !== this.category) this.liveQuery = '';
      this.category = params.category;
    }
    const seq = ++this.seq;
    // [73차] 카테고리만 바뀌었고 받아 둔 방송이 있으면 먼저 그것으로 그리고 뒤에서 새로 받는다 — 예전엔 목록이 55초 넘게 묵었으면
    //   300개를 다시 받는 동안(1초 넘게) 앞 화면이 그대로 남아 눌렀는지 알 수 없었다.
    if (params.category !== undefined && !params.refresh && this.lives.length && (this.view ?? null) !== (this.category || '')) this.render();
    if (!this.lives.length || (params.refresh && !refreshVeiled(this.root))) this.body.innerHTML = (this.category ? `<button class="back-btn" disabled aria-hidden="true">${icons.chevronLeft}<span>모든 카테고리</span></button>${toolbarSkeleton(3)}` : toolbarSkeleton(2)) + skeletonGrid(12); // [69차] 뒤로·도구 줄 자리까지
    try {
      const lives = await api.popularLives(300, Boolean(params.refresh));
      if (seq !== this.seq) return;
      this.lives = lives;
      // [74차] 먼저 그린 같은 화면의 찾기 칸에 입력하는 중이면 결과 칸만 바꾼다 — 통째로 다시 그려 입력 칸이 갈리면 한글 조합이
      //   끊겨 '한'이 'ㅎㅏㄴ'으로 남았다(73차에 먼저 그리기를 넣어 받기 전에 입력할 수 있게 됐다).
      const typing = document.activeElement?.matches?.('[data-cat-query],[data-cat-live-query]') && this.body.contains(document.activeElement);
      if (typing && this.view === (this.category || '')) this.renderResults(); else this.render();
    } catch (e) {
      if (seq !== this.seq) return;
      // 보이던 목록이 있으면 그대로 두고 알리기만 한다 — 예전엔 자동 새로고침·⌘R 한 번의 실패로 카테고리 격자가 오류 칸이 됐다.
      if (this.lives.length) {
        // 도구 줄이 스켈레톤(.sk-toolbar)이면 지난 목록으로 — 예전엔 스켈레톤도 .list-toolbar 라 되돌리지 못했다
        if (!this.body.querySelector(':scope > [data-cat-bar]')) this.render();
        toast(`카테고리를 새로 불러오지 못해 지난 목록을 보입니다 — ${friendlyError(e)}`, 3200);
      } else this.body.innerHTML = errorState(this.category ? '방송 목록을 불러오지 못했습니다' : '카테고리를 불러오지 못했습니다', e);
    }
  }

  /** 한 카테고리 안 라이브 — 정렬·19 제외·찾기. */
  arrangedLives() {
    return arrangeLives(this.lives, { category: this.category, sort: this.liveSort, hideAdult: this.hideAdult, query: this.liveQuery });
  }

  /** 한 카테고리 결과 칸 — 방송이 있으면 격자(채널별로 맞춘다), 없으면 빈 안내 HTML. */
  livesPart(list) {
    if (list.length) return (have) => gridPart(have, list, liveCard);
    const q = this.liveQuery.trim();
    if (q) return emptyState('찾는 방송이 없습니다', `'${q}'이(가) 들어간 방송이 없습니다`);
    if (this.hideAdult && arrangeLives(this.lives, { category: this.category }).length) return emptyState('보일 방송이 없습니다', "'19 제외'를 끄면 더 볼 수 있습니다");
    // [69차] 방송이 끝났거나 카테고리를 바꾼 뒤 — 막다른 안내 대신 돌아갈 단추
    return emptyState('지금 이 카테고리 방송이 없습니다', '방송이 끝났거나 카테고리를 바꿨을 수 있습니다', '<button class="btn" data-cat-back>모든 카테고리 보기</button>');
  }

  arrangedGroups() {
    return arrangeCategories(categoryGroups(this.lives), { sort: this.sort, pins: new Set(pinned()), query: this.query });
  }

  /** 카테고리 목록 결과 칸 — 카드는 이름별로 맞춘다(갱신마다 수·시청자만 바뀌면 제자리에서, 호버 미리보기가 끊기지 않게). */
  groupsPart(groups) {
    if (!groups.length) {
      const q = this.query.trim();
      return q ? emptyState('찾는 카테고리가 없습니다', `'${q}'이(가) 들어간 카테고리가 없습니다`) : emptyState('지금 방송 중인 카테고리가 없습니다', '잠시 뒤 다시 확인해 주세요', '<button class="btn" data-retry>다시 확인</button>');
    }
    const pins = new Set(pinned());
    return (have) => gridPart(have, groups, (g) => categoryItem(g, pins.has(g.name)), 'category-grid', CATEGORY_PATCH);
  }

  /** 상세 머리말 — 지금 결과 수/이 카테고리 전체 수. 전체 수는 세기만 한다(예전엔 같은 목록을 한 번 더 걸러 정렬했다, 40차 T-R10). */
  detailSubtitle(list) {
    const all = this.lives.reduce((n, l) => n + ((l.categoryName || '기타') === this.category ? 1 : 0), 0);
    return `${this.category} · 라이브 ${list.length === all ? all : `${list.length}/${all}`}개`;
  }

  /** [메뉴 2차] 도구 줄 끝 개수 — 찾기로 줄면 '카테고리 2/6개', 고정한 것이 있으면 '· 고정 1'. */
  groupsCountText(groups, total) {
    const pins = new Set(pinned());
    const pinnedShown = groups.reduce((n, g) => n + (pins.has(g.name) ? 1 : 0), 0);
    return `카테고리 ${groups.length === total ? total : `${groups.length}/${total}`}개${pinnedShown ? ` · 고정 ${pinnedShown}` : ''}`;
  }

  /** 찾기 글자마다 결과 칸만 바꿀 때 도구 줄 끝 개수도 맞춘다(입력 칸은 그대로). */
  setCount(text) {
    const el = this.body.querySelector(':scope > .list-toolbar .list-count');
    setPartText(el, text);
  }

  /** 찾기 낱말만 바뀌었을 때 — 도구 줄(입력 칸 초점)은 두고 결과 칸(도구 줄 바로 다음)만 맞춘다. */
  renderResults() {
    if (!this.body.querySelector(':scope > .list-toolbar[data-cat-bar]')) { this.render(); return; }
    this.body.classList.add('no-enter'); // 글자마다 카드 등장 모션이 다시 돌지 않게
    let results;
    if (this.category) {
      const list = this.arrangedLives();
      results = this.livesPart(list);
      // 머리말 방송 수도 찾기 결과를 따른다 — 예전엔 다시 그릴 때(paint)만 고쳐 입력하는 동안 옛 수가 남았다(40차 T-R22)
      const sub = this.detailSubtitle(list);
      if (this.sub.textContent !== sub) this.sub.textContent = sub;
      this.setCount(`라이브 ${list.length}개`);
    } else {
      const groups = this.arrangedGroups();
      results = this.groupsPart(groups);
      const total = new Set(this.lives.map((l) => l.categoryName || '기타')).size;
      this.setCount(this.groupsCountText(groups, total));
      const sub = `지금 방송 중인 카테고리 ${total}개 · 상위 라이브 ${this.lives.length}개 기준`; // 새로 받은 목록이면 머리말도
      if (this.sub.textContent !== sub) this.sub.textContent = sub;
    }
    // 결과 칸만 맞춘다 — 남는 카드는 그대로(같은 결과면 아무것도 쓰지 않는다, 38차 D09). 뒤로 단추·도구 줄은 손대지 않는다.
    const keep = (have) => have;
    this.keepPlace(() => keepListFocus(this.body, () => patchParts(this.body, [['back', keep], ['bar', keep], ['results', results]])));
  }

  /** 내려 본 목록은 보던 자리를 지키며 고친다(a11y.js keepScrollTop) — 움직인 적이 없거나 숨었으면 재지 않는다. 맨 위로 돌아와 있으면 표시를 푼다. */
  keepPlace(paint) {
    if (this.scrolled && !this.root.hidden) this.scrolled = keepScrollTop(this.root, this.body.children, paint, '.card, .category-item'); else paint();
  }

  render() {
    // 목록 ↔ 한 카테고리를 오갈 때만 떠오르고, 같은 화면을 다시 그릴 때(자동 새로고침·고정)는 그대로
    const view = this.category || '';
    const enter = view !== this.view;
    // 목록 ↔ 한 카테고리를 오가면 스크롤도 — 카테고리는 맨 위에서, 목록으로 돌아오면 누른 카드 자리로. 예전엔 앞 화면의
    // 스크롤 그대로라 '‹ 모든 카테고리'와 첫 카드가 화면 밖이었다.
    if (enter && this.view === '') this.listScroll = this.leftAt ?? this.root.scrollTop;
    this.leftAt = null;
    this.view = view;
    // 레이아웃 뒤·그리기 전에 쓴다 — 예전엔 다음 프레임 rAF 에서 써, 막 갈아 끼운 목록의 레이아웃을 그 자리에서 당겼다
    // (들어갈 때 약 14ms·돌아올 때 약 9ms, 35차 R03). 그리기 전이라 보이는 모습은 같다.
    if (enter) afterLayout(this.root, () => { if (this.view === view) this.root.scrollTop = view ? 0 : (this.listScroll || 0); });
    // 찾기 칸에 입력하던 중(자동 새로고침)·정렬·'19 제외'를 키보드로 누른 뒤 다시 그려도 같은 칸·단추로 초점을 되돌린다
    const paint = () => keepListFocus(this.body, () => this.paint(enter));
    if (enter) paint(); else this.keepPlace(paint);
    // 키보드로 들어가고 나왔으면 다 그린 뒤 뒤로 단추·방금 본 카드에 초점을 둔다(화면 이동이 제목으로 옮긴 것을 덮는다)
    if (this.pendingFocus) {
      const target = this.pendingFocus();
      this.pendingFocus = null;
      target?.focus({ preventScroll: true });
    }
  }

  paint(enter) {
    // [1.0] 조각마다 맞춘다(live-grid.js patchParts) — 예전엔 자동 갱신·고정·정렬마다 본문을 통째로 다시 만들어 호버 미리보기가
    //   끊기고 찾기 칸이 갈렸다(한글 조합). 목록 ↔ 한 카테고리를 오갈 때(enter)만 새로 만들어 떠오르게 한다.
    settleEnter(this.body, enter);
    if (enter) this.body.replaceChildren();
    const seg = (list, cur, attr, label) => `<div class="segmented" role="group" aria-label="${label}">${list.map(([id, l]) => `<button class="seg${cur === id ? ' active' : ''}" ${attr}="${id}" aria-pressed="${cur === id}">${l}</button>`).join('')}</div>`;
    /** 도구 줄 — 조각마다 맞추고 찾기 칸은 한 번 만들어 그대로 둔다(값은 입력이 정한다). */
    const bar = (parts) => (have) => {
      const el = have || htmlEl('<div class="list-toolbar cat-toolbar" data-cat-bar></div>');
      patchParts(el, parts);
      return el;
    };
    const find = (attr, placeholder, label, value) => (cur) => cur || htmlEl(`<input type="search" class="follow-find" ${attr} placeholder="${placeholder}" value="${esc(value)}" aria-label="${label}">`);
    if (this.category) {
      const list = this.arrangedLives();
      this.sub.textContent = this.detailSubtitle(list);
      // [64차] 뒤로 단추는 채널·다시보기 화면과 같은 꺾쇠 아이콘 — 예전엔 글자 '‹'라 아이콘 크기·호버 밀림 모션이 달랐다
      patchParts(this.body, [
        ['back', `<button class="back-btn" data-cat-back>${icons.chevronLeft}<span>모든 카테고리</span></button>`],
        ['bar', bar([
          ['sort', seg(CATEGORY_LIVE_SORTS, this.liveSort, 'data-cat-live-sort', '라이브 정렬')],
          ['find', find('data-cat-live-query', '제목·채널 찾기', '이 카테고리 방송 제목·채널 찾기', this.liveQuery)],
          ['adult', `<button class="chip${this.hideAdult ? ' active' : ''}" data-cat-adult aria-pressed="${this.hideAdult}">19 제외</button>`],
          ['meta', listMeta(`라이브 ${list.length}개`, '')],
        ])],
        ['results', this.livesPart(list)],
      ]);
    } else {
      // 카테고리 수만 센다 — 묶고 정렬까지 하는 categoryGroups 를 한 번 더 부르지 않는다(40차 T-R10)
      const total = new Set(this.lives.map((l) => l.categoryName || '기타')).size;
      const groups = this.arrangedGroups();
      this.sub.textContent = `지금 방송 중인 카테고리 ${total}개 · 상위 라이브 ${this.lives.length}개 기준`;
      patchParts(this.body, [
        ['bar', bar([
          ['sort', seg(CATEGORY_SORTS, this.sort, 'data-cat-sort', '카테고리 정렬')],
          ['find', find('data-cat-query', '카테고리 찾기', '카테고리 이름 찾기', this.query)],
          ['meta', listMeta(this.groupsCountText(groups, total), '')],
        ])],
        ['results', this.groupsPart(groups)],
      ]);
    }
  }
}

/** 카테고리 카드를 제자리에서 고칠 부분 — 정보 줄(수·시청자·고정 글)·고정 별·썸네일 주소. 미리보기 채널이 바뀌면 새로 만든다. */
const CATEGORY_PATCH = {
  key: (g) => g.name,
  parts: ['.category-info', '.category-pin', '.category-art > img'],
  shape: (item) => {
    const art = item.querySelector('.category-art');
    return art ? `${art.dataset.preview || ''}|${[...art.children].map((c) => c.tagName).join(',')}` : '';
  },
  focus: '.category-card',
};

/** 카테고리 카드 한 장(카드 단추 + 고정 별). */
function categoryItem(g, on) {
  const thumb = safeUrl(g.thumb);
  // 고정 별은 카드(상세로 이동)와 형제인 독립 단추 — 안에 두면 초점을 받지 못하고 Enter 가 상세로 갔다
  // [메뉴 2차] 고정한 카드는 정보 줄에 '고정'을 글로도 — 별 색만으로는 고정(맨 앞)과 상세 열기 카드가 구별되지 않았다
  return `<div class="category-item${on ? ' pinned' : ''}">
        <button class="category-card" data-category="${esc(g.name)}">
          <span class="category-art"${g.adult ? '' : previewAttr('live', g.channelId)}>${thumb ? `<img src="${esc(imageSrc(thumb, 'live'))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}</span>
          <span class="category-info"><strong class="ellipsis">${esc(g.name)}</strong><span>${on ? '<span class="category-pinned-tag">고정</span> ' : ''}라이브 ${g.count}개 · ${esc(viewerCountLabel(g.viewers))}명</span></span>
        </button>
        <button class="category-pin${on ? ' on' : ''}" data-pin="${esc(g.name)}" aria-pressed="${on}" aria-label="${esc(g.name)} 위에 고정" title="${on ? '고정 해제' : '위에 고정'}"><svg viewBox="0 0 24 24" width="14" height="14" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3Z"/></svg></button>
      </div>`;
}
