// 홈 맨 위 "방송 중인 팔로잉" — 크기가 곧 차례인 모자이크 + 미리보기 카드.
//
// 2026-12-25 홈 개편 전에는 모든 채널이 같은 크기의 글자 타일이라(썸네일 없음), 무엇을 하는지 보려면 하나씩 머물러야 했고 첫 화면의
// 큰 그림은 팔로우하지 않은 추천 방송이 썼다. 이제:
// - 무대 — 차례가 앞선 채널일수록 크다. 첫 채널은 두 칸×두 줄(썸네일·제목·시청하기·멀티라이브, 머물면 그 자리에서 영상), 그 옆은 썸네일 칸.
//   배치는 개수·폭으로 정한다(live-following-model.js stageLayout) — 하나면 한 줄을 다 쓰는 큰 칸, 둘이면 반반. 썸네일은 무대에 오른 칸만 받는다.
// - 작은 칸 — 나머지 채널. 아바타(라이브 고리) + 이름·인증·즐겨찾기 + 방송 제목 + 시청자·카테고리·경과.
// - 접기 — 무대 아래 작은 칸은 두 줄(한 칸짜리 좁은 창은 세 줄)만 보인다. 넘치면 마지막 칸이 "+N 더 보기"가 되어
//   아바타 셋을 겹쳐 보여 준다. 펼치면 모두, 마지막 칸은 "접기". 접힌 줄의 그림은 받지 않는다(display: none 이라 lazy 가 미룬다).
// - 정렬 — 추천(즐겨찾기 → 최근 본 채널 → 시청자 많은 순) · 시청자 · 방금 시작. 고른 값은 이 기기에 기억한다.
//   즐겨찾기도 최근 시청 기록도 없으면 추천 = 예전 순서(시청자 많은 순)라 습관이 깨지지 않는다. 사이드바 홈 목록도 즐겨찾기 먼저다.
// - 미리보기 카드 — 칸(큰 칸 빼고)에 마우스를 잠시 올리거나 키보드로 초점을 옮기면 그 아래 썸네일·전체 제목·시청하기·멀티라이브·채널 정보가 뜬다.
//   썸네일은 이때 한 장만 받는다. 썸네일에 마우스를 두면 기존 호버 미리보기(hover-preview.js)가 영상을 보여 준다(19세 방송 제외).
//   카드 위로 마우스를 옮겨도 닫히지 않고, Esc 로 닫는다(WCAG 1.4.13). 화면 낭독기에는 숨긴다 — 같은 정보가 타일 이름에 있다.
// - 키보드 — 목록 전체가 Tab 한 번(지금 칸) + 그 칸의 + 단추. ←→ 옆 칸, ↑↓ 윗·아랫줄, Home/End 처음·끝, Enter 시청,
//   Shift+F10·메뉴 키는 우클릭 메뉴(재생·멀티라이브·채널 정보·채팅만·즐겨찾기·링크). "+N 더 보기"에서 Enter 면 펼치고 처음 드러난 칸으로.
// - 갱신 — 같은 채널의 타일은 그대로 두고 바뀐 글자만 고친다(그림을 다시 받지 않는다 → 깜박임 없음). 홈을 다시 그려도
//   이 구역 요소는 옮겨 붙인다(초점·펼침·정렬 유지). 마우스가 올라가 있거나 키보드로 다루는 초점이 안에 있으면 자리 바꿈은
//   손을 뗄 때까지 미룬다(마우스로 누른 단추에 남은 초점은 세지 않는다 — 마지막 입력 방식으로 가른다).
// 클릭·Enter 는 홈 본문의 카드 위임(cards.js bindCardOpen)이, + 는 멀티라이브 위임(data-ml-add), 우클릭은 카드 메뉴(app.js)가 받는다.
// 2026-12-09 역할별로 나눴다(내용 그대로): live-following-model.js(정렬·칸 수 순수 함수), live-following-parts.js(공용 조각),
//   live-following-layout.js(접기·로빙 초점·홈 다시 그리기), live-following-events.js(누르기·키·초점·포인터), live-following-peek.js(미리보기 카드).
//   이 파일은 만들기·데이터·그리기와 바깥에서 쓰던 이름을 맡는다.
import { esc, safeUrl, imageSrc, icons } from './dom.js';
import { uptimeText, viewerCountLabel } from './cards.js';
import './hover-preview.js'; // 나눈 파일(미리보기 카드)이 쓴다 — 모듈 평가 순서를 지키려고 예전 자리에서 불러 둔다
import { isNewLive } from './following-seen.js';
import { verifiedBadge, badgeKind } from './verified-badge.js';
import './motion.js'; // 위와 같다(live-following-peek.js)
import { mixMethods } from './mixin.js';
import { LF_SORTS, LF_SORT_MIN, TILE_GAP, TILE_GAP_COMPACT, gridColumns, loadLiveSort, toSet, arrangeLiveFollowing, collapseLimit, liveFollowLabel, featureReason } from './live-following-model.js';
import { NAV_KEYS, escTakenAbove, avatarHtml, itemShell, setText, setAttr } from './live-following-parts.js';
import { layoutMethods } from './live-following-layout.js';
import { eventMethods } from './live-following-events.js';
import { peekMethods } from './live-following-peek.js';

export { LF_SORTS, LF_SORT_MIN, gridColumns, stageLayout, tileCells, verticalMove, loadLiveSort, arrangeLiveFollowing, collapsedRows, collapseLimit, liveFollowLabel } from './live-following-model.js';

export class LiveFollowingStrip {
  constructor() {
    this.lives = [];
    this.order = []; // 지금 화면 순서(채널 아이디)
    this.items = new Map(); // 채널 아이디 → li
    this.byId = new Map();
    this.favorites = new Set();
    this.recent = [];
    this.sort = loadLiveSort();
    this.expanded = false;
    this.cols = 4;
    this.activeKey = null; // 목록에서 Tab 이 들어올 칸(로빙 초점) — 채널 아이디 또는 '__more'
    this.reorderPending = false;
    this.peekKey = null;
    this.peekDismissed = null; // Esc 로 닫은 칸 — 다른 칸으로 옮기기 전엔 다시 띄우지 않는다
    this.timers = { show: 0, hide: 0 };
    this.pendingFrom = null; // 열기 예약이 어디서 왔나 — 'hover' | 'focus'
    // 마지막 입력 방식 — 'keyboard' | 'pointer'. 초점이 구역 안이어도 마우스로 누른 단추에 남은 초점이면 바쁜 게 아니다(busy).
    // :focus-visible 은 마우스로 누른 단추에서도 아무 키(Esc·Shift·PageDown)나 누르면 켜지고, WebKit 은 화살표 뒤 스크립트 초점에선
    // 꺼져 있어 쓸 수 없었다.
    this.input = null;
    this.hoverKey = null; // 실제 포인터가 마지막으로 들어간 칸
    this.ptrX = NaN; // 마지막 pointermove 자리 — 합성 경계 이벤트 가려내기(isSynthetic)
    this.ptrY = NaN;
    this.ptrMoved = false;
    this.selfFocus = false; // 이 구역이 스크립트로 옮기는 초점 — 입력 방식을 바꾸지 않는다
    this.navKey = false; // 마지막 키가 탐색 키였나(문서 전체) — 들어온 초점의 :focus-visible 을 믿을지
    this.keep = (paint) => paint(); // 다시 그리기를 감싼다 — 홈이 보던 자리를 지키게 바꿔 넣는다(HomePage.keepPlace)
    this.stripMenu = null; // 칸에서 연 카드 메뉴(.ctx-menu) — 떠 있는 동안은 바쁘다(watchStripMenu)
    this.menuWait = false;
    this.uid = `lf-${Math.random().toString(36).slice(2, 8)}`;
    this.build();
  }

  build() {
    const el = document.createElement('section');
    el.className = 'home-section lf';
    el.dataset.sort = this.sort; // 좁은 타일의 셋째 줄 — 방금 시작 정렬이면 경과를 남긴다(app.css)
    el.setAttribute('aria-labelledby', `${this.uid}-title`);
    el.innerHTML = `
      <div class="section-head lf-head">
        <div class="section-titles"><h2 class="section-title" id="${this.uid}-title">방송 중인 팔로잉 <span class="count"></span></h2></div>
        <div class="grow"></div>
        <div class="segmented lf-sort" role="group" aria-label="방송 중인 팔로잉 정렬" data-no-glider>${LF_SORTS.map((s) => `<button type="button" class="seg${s.id === this.sort ? ' active' : ''}" data-lf-sort="${s.id}" title="${esc(s.tip)}">${esc(s.label)}</button>`).join('')}</div>
        <button type="button" class="link-btn see-all lf-all" data-goto="following" aria-label="방송 중인 팔로잉 전체 보기">전체 보기${icons.chevronRight}</button>
      </div>
      <div class="lf-ruler" aria-hidden="true"></div>
      <ul class="lf-grid" id="${this.uid}-grid" role="list" aria-labelledby="${this.uid}-title"></ul>
      <div class="lf-empty" hidden><span class="lf-empty-ico" aria-hidden="true">${icons.following}</span><span class="lf-empty-text"><strong>지금 방송 중인 팔로잉 채널이 없습니다</strong><span>방송을 시작하면 여기에 바로 보입니다</span></span></div>
      <div class="lf-peek" aria-hidden="true" hidden></div>`;
    this.el = el;
    this.count = el.querySelector('.count');
    this.sortBox = el.querySelector('.lf-sort');
    this.grid = el.querySelector('.lf-grid');
    this.ruler = el.querySelector('.lf-ruler');
    this.empty = el.querySelector('.lf-empty');
    this.peek = el.querySelector('.lf-peek');
    this.moreItem = document.createElement('li');
    this.moreItem.className = 'lf-item lf-more-item';
    this.moreItem.innerHTML = `<button type="button" class="lf-more" tabindex="-1" aria-controls="${this.uid}-grid" aria-expanded="false"><span class="lf-stack" aria-hidden="true"></span><span class="lf-more-text"><span class="lf-more-count"></span><span class="lf-more-label"></span></span></button>`;
    this.moreBtn = this.moreItem.firstElementChild;
    // 더 보기 칸의 조각 — applyLimit 이 그릴 때마다 찾지 않게 한 번 잡아 둔다(안쪽 HTML 은 바뀌지 않는다, 바뀌는 것은 lf-stack 의 내용뿐)
    this.moreParts = {
      count: this.moreBtn.querySelector('.lf-more-count'),
      label: this.moreBtn.querySelector('.lf-more-label'),
      stack: this.moreBtn.querySelector('.lf-stack'),
    };

    el.addEventListener('click', (e) => this.onClick(e));
    el.addEventListener('keydown', (e) => this.onKey(e));
    el.addEventListener('focusin', (e) => this.onFocusIn(e));
    el.addEventListener('focusout', (e) => this.onFocusOut(e));
    el.addEventListener('pointerover', (e) => this.onPointerOver(e));
    el.addEventListener('pointerout', (e) => this.onPointerOut(e));
    el.addEventListener('pointermove', (e) => this.onPointerMove(e), { passive: true });
    // 누름·실제 움직임·키는 문서 전체에서 본다 — 구역 밖을 누른 것도 마우스로 돌아간 것이고, 포인터가 구역 밖에 있다가 스크롤로
    // 구역이 그 아래로 온 것도 합성 이벤트로 가려야 한다. 리스너들은 값 몇 개만 적는다.
    const onDocPointer = (e) => {
      if (e.type === 'pointerdown') { this.setInput('pointer'); this.navKey = false; return; }
      this.ptrMoved = e.clientX !== this.ptrX || e.clientY !== this.ptrY;
      this.ptrX = e.clientX;
      this.ptrY = e.clientY;
      // 칸이 가만있는 포인터 아래에서 밀려나며(사이드바 펼침·방송 종료) 온 pointerout 은 합성이라 걸렀다 — 그 뒤 실제로 움직인 곳이
      // 칸·카드가 아니면 그때 떠난 것으로 본다(Chromium, 예전엔 카드가 남아 히어로를 가렸다). 구역 밖(사이드바)도 여기서 본다.
      if (this.ptrMoved && this.hoverKey && e.pointerType !== 'touch' && !this.isStripTarget(e.target)) this.leaveTile();
      // 미룬 자리 바꿈 — 칸 메뉴가 닫힌 뒤 WebKit 은 pointerenter 없이 :hover 만 되돌려, 구역의 pointerleave 가 오지 않는다(checkStripMenu).
      // 포인터가 가만있어도 스크롤 뒤 WebKit 이 같은 자리로 보내는 가짜 pointermove 도 센다 — settle 은 busy() 로 다시 확인한다.
      if (this.reorderPending && !this.el.contains(e.target)) this.settle();
    };
    document.addEventListener('pointerdown', onDocPointer, { capture: true, passive: true });
    document.addEventListener('pointermove', onDocPointer, { capture: true, passive: true });
    // 마지막 키 — 다른 곳(카드 메뉴·팔레트·시트)이 Esc 로 닫히며 초점을 돌려줄 때 Chromium 은 그 초점도 :focus-visible 로 친다.
    // 탐색 키 다음에 들어온 초점만 키보드로 센다(밖에서 Tab 으로 들어오는 것은 Tab 이 탐색 키라 그대로 센다).
    document.addEventListener('keydown', (e) => {
      this.navKey = NAV_KEYS.has(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey;
    }, { capture: true, passive: true });
    // 칸·미리보기 카드에서 연 카드 메뉴(우클릭·Shift+F10)가 떠 있는 동안은 바쁘다 — watchStripMenu. app.js installCardMenu 처럼
    // 채널 표지([data-channel-id])가 있는 곳만 — '+N 더 보기'를 우클릭하면 메뉴가 뜨지 않아, 그동안 다른 곳의 메뉴를 제 것으로 알았다.
    el.addEventListener('contextmenu', (e) => {
      if (e.target.closest && e.target.closest('.lf-item[data-channel-id], .lf-peek[data-channel-id]')) this.watchStripMenu();
    });
    // 엔진에 따라 pointerleave 를 보내는 순간 :hover 가 아직 남아 있다 — 한 틱 뒤에 본다.
    el.addEventListener('pointerleave', () => setTimeout(() => this.settle(), 0));
    // 칸 수는 격자 폭으로 정한다 — 창·사이드바 폭이 바뀌면 접힌 줄 수에 맞춰 다시 숨긴다(다시 그리지 않는다).
    // 폭은 ResizeObserver 가 레이아웃 뒤에 넘겨주는 값만 쓴다(직접 재면 강제 동기 레이아웃 — 시작 중 29ms 였다).
    // 높이 0인 자도 격자 높이가 바뀌어 세로 스크롤바가 사라지면 폭이 달라진다. 관찰 중에 칸을
    // 바꾸면 WebKit이 같은 프레임에 홈 폭을 다시 알리지 못한다. 가장 최근 배치만 다음 프레임에 쓴다.
    // 스켈레톤을 재는 동안에는 실제 격자가 문서 밖에 있어 칸 수만 미리 기억해도 된다.
    let layoutFrame = null;
    this.ro = new ResizeObserver((entries) => {
      let w = 0;
      for (const e of entries) {
        if (e.target !== this.ruler && !e.target.isConnected) { this.ro.unobserve(e.target); continue; }
        if (e.contentRect.width) w = e.contentRect.width;
      }
      if (!w) return; // 숨음·떨어짐 — 칸 수는 그대로 둔다
      // 칸 사이 — 계산 스타일을 읽으면 앞 콜백(세그먼트 판)이 쓴 스타일 때문에 레이아웃을 당겼다. CSS 와 같은 값(촘촘하게면 좁게).
      const gap = document.documentElement.classList.contains('compact') ? TILE_GAP_COMPACT : TILE_GAP;
      const cols = gridColumns(w, gap);
      if (layoutFrame !== null) {
        cancelAnimationFrame(layoutFrame);
        layoutFrame = null;
      }
      if (cols === this.cols) return;
      if (!this.ruler.isConnected) { this.cols = cols; return; }
      layoutFrame = requestAnimationFrame(() => {
        layoutFrame = null;
        if (!this.ruler.isConnected) return;
        this.cols = cols;
        this.applyLimit();
      });
    });
    this.ro.observe(this.ruler);
    // 미리보기 카드가 열린 동안만 듣는다 — 스크롤·창 크기·바깥 누름·창 가림이면 닫는다.
    // 스크롤로 닫을 때는 키보드 초점의 열기 예약만 남긴다 — 화살표로 화면 밖 칸에 가면 focusNav 의 scrollIntoView 가 스크롤을 일으켜,
    // 그 칸의 카드 예약(focusin)까지 지웠다. 마우스 예약(옆 칸 90ms)은 지운다 — 남기면 휠로 화면 밖에 밀려난 칸의 카드가 다시 떴다.
    this.onAway = (e) => {
      if (e.type === 'pointerdown' && (this.peek.contains(e.target) || this.grid.contains(e.target))) return;
      // [69차] 구역을 품지 않은 칸의 스크롤(홈 추천 넘김 탭이 고른 탭을 보이려 옆으로 구르는 것 등)은 칸 자리를 옮기지 않는다
      if (e.type === 'scroll' && e.target instanceof Element && !e.target.contains(this.el)) return;
      this.hidePeek({ keepPending: e.type === 'scroll' && this.pendingFrom === 'focus' });
    };
    // Esc — 초점이 어디 있든(마우스로 연 카드는 초점이 body 인 일이 흔하다: WKWebView 는 클릭으로 단추에 초점을 주지 않는다)
    // 카드가 열린 동안 문서에서 먼저 받는다(stats.js 풍선과 같은 방식). 위에 뜬 메뉴·시트·팔레트가 있으면 그것부터 닫히게
    // 이번 Esc 는 넘긴다. 받으면 preventDefault(app.js escapeTaken 이 시청 화면 등을 함께 닫지 않게) + stopPropagation
    // (구역의 키 처리와 두 번 다루지 않게).
    // 홈이 숨었으면(단축키·메뉴로 다른 화면 — onHidden 이 닫지만 혹시 남았으면) 가로채지 않고 정리만 한다.
    this.onEscDoc = (e) => {
      if (e.key !== 'Escape' || !this.peekKey || e.defaultPrevented) return;
      if (this.peek.hidden || !this.peek.getClientRects().length) { this.hidePeek(); return; }
      if (escTakenAbove(e.target, this.el)) return;
      e.preventDefault();
      e.stopPropagation();
      this.peekDismissed = this.peekKey;
      this.hidePeek();
    };
  }

  /** 같은 폭의 다른 격자(홈 스켈레톤의 자리)로 칸 수를 미리 잰다. 붙일 때(mount)·뗄 때(detach) 놓는다. */
  watch(el) {
    this.unwatch();
    if (!el || el === this.ruler) return;
    this.watched = el;
    this.ro.observe(el);
  }

  unwatch() {
    if (this.watched) this.ro.unobserve(this.watched);
    this.watched = null;
  }

  /**
   * 홈에 이 구역 자리가 없어질 때(로그아웃·팔로잉 실패·스켈레톤) — 옛 부모에서 떼어 낸다. 떼지 않으면 문서에서 빠진 옛 홈 트리
   * (히어로·격자·그림)를 이 요소의 부모 사슬로 붙잡아 두었다(HomePage 가 이 객체를 계속 들고 있다). 카드·문서 리스너·예약도 정리한다.
   */
  detach({ forget = false } = {}) {
    this.hidePeek();
    this.unwatch();
    if (forget) this.restore = null; // 자리가 아예 없어졌다 — 한참 뒤 다시 그릴 때 옛 칸으로 초점을 끌어가지 않게
    if (this.el.parentNode) this.el.remove();
  }

  // ── 데이터 ───────────────────────────────────────

  /**
   * 새 목록으로 고친다(같은 채널 칸은 그대로). favorites·recent 를 빼면 앞의 값을 쓴다.
   * @param {Array} lives 방송 중인 팔로잉(LiveCardDto)
   * @param {{ favorites?: Set<string>|Array, recent?: Array }} [extra]
   */
  update(lives, { favorites, recent } = {}) {
    this.lives = Array.isArray(lives) ? lives : [];
    if (favorites !== undefined) this.favorites = toSet(favorites);
    if (recent !== undefined) this.recent = Array.isArray(recent) ? recent : [];
    this.render();
  }

  /**
   * 마우스가 올라가 있거나 키보드로 다루는 초점이 안에 있다 — 이때는 칸 자리를 바꾸지 않는다.
   * 초점은 마지막 입력이 키보드일 때만 센다(this.input) — 정렬·더 보기·접기를 마우스로 누르면 초점이 그 단추에 남아, 마우스가 떠난
   * 뒤에도 늘 바쁜 것으로 보여 2분 갱신의 새 방송·즐겨찾기가 '+N 더 보기' 뒤 끝에 숨었다. 숨은 홈은 바쁘지 않다.
   */
  busy() {
    if (!this.el.isConnected || this.el.closest('[hidden]')) return false;
    if (this.stripMenu && this.stripMenu.isConnected) return true; // 칸에서 연 카드 메뉴 — 닫히면 settle
    if (this.el.matches(':hover') || this.underClosedMenu()) return true;
    const a = document.activeElement;
    return Boolean(a && this.el.contains(a) && this.input === 'keyboard');
  }

  /**
   * 칸 메뉴가 막 닫힌 뒤 포인터가 구역 위인가 — 떼어 낸 메뉴 자리의 `:hover` 는 엔진이 다시 재기 전까지 body 에 남아 있다. 그 사이에 온
   * 갱신(메뉴에서 고른 즐겨찾기의 답)이 바쁘지 않다고 보고 손 아래에서 칸을 옮겼다. 메뉴가 닫힌 직후에만 자리로 다시 본다(평소엔 재지 않는다).
   */
  underClosedMenu() {
    if (!this.menuClosedAt || performance.now() - this.menuClosedAt > 300 || !Number.isFinite(this.ptrX)) return false;
    return this.el.contains(document.elementFromPoint(this.ptrX, this.ptrY));
  }

  /** 홈이 숨었다(app.js navigate — 단축키·메뉴로 다른 화면) — 포인터를 움직이지 않으면 숨은 홈에 카드와 문서 리스너가 남았다. */
  onHidden() {
    this.hidePeek();
    this.hoverKey = null;
  }

  /** 마지막 입력 방식 — 구역에도 적어 둔다(data-input). WebKit 은 마우스로 누른 뒤 화살표로 옮긴 스크립트 초점을 :focus-visible 로 치지 않아
   *  초점 테두리가 없었다 — app.css 가 키보드일 때 :focus 에도 테두리를 그린다. */
  setInput(mode) {
    if (this.input === mode) return;
    this.input = mode;
    this.el.dataset.input = mode;
  }

  /**
   * 칸에서 연 카드 메뉴(app.js installCardMenu → chat.js showMenu, body 에 붙는다)가 떠 있는 동안은 바쁘다. 초점·포인터가 메뉴로 옮겨 가
   * 구역을 떠난 것처럼 보여, 미뤄 둔 자리 바꿈이 열린 메뉴 아래에서 일어났다 — 연 칸이 '+N 더 보기' 뒤로 숨고, Esc 로 닫으면 숨은 칸으로
   * 초점을 돌려주지 못해 body 로 떨어졌다. 메뉴는 즐겨찾기 목록을 받은 뒤 붙으니 잠시 기다리고, 닫히면 미룬 자리 바꿈을 한다.
   */
  watchStripMenu() {
    this.menuWait = true;
    clearTimeout(this.menuWaitTimer);
    this.menuWaitTimer = setTimeout(() => { this.menuWait = false; this.checkStripMenu(); }, 2000); // 끝내 뜨지 않으면
    if (this.menuObs) return;
    this.menuObs = new MutationObserver((recs) => {
      for (const r of recs) {
        for (const n of r.addedNodes) {
          if (this.menuWait && n.nodeType === 1 && n.classList.contains('ctx-menu')) {
            this.stripMenu = n;
            this.menuWait = false;
            clearTimeout(this.menuWaitTimer);
          }
        }
      }
      this.checkStripMenu();
    });
    this.menuObs.observe(document.body, { childList: true });
  }

  checkStripMenu() {
    if (this.stripMenu && !this.stripMenu.isConnected) { this.stripMenu = null; this.menuClosedAt = performance.now(); }
    if (this.stripMenu || this.menuWait || !this.menuObs) return;
    this.menuObs.disconnect();
    this.menuObs = null;
    // 메뉴가 닫혔다 — Esc·Tab 으로 닫았으면 초점은 이미 칸에 돌아왔다(chat.js close(true)). 막 떼어 낸 메뉴 자리의 :hover 는 엔진이
    // 다시 재기 전이라 body 에 남아 있다 — 포인터가 아직 구역 위면 지금 자리를 바꾸지 않고, 실제로 떠날 때(pointerleave·문서 pointermove).
    const at = Number.isFinite(this.ptrX) ? document.elementFromPoint(this.ptrX, this.ptrY) : null;
    if (at && this.el.contains(at)) return;
    this.settle();
  }

  render(opts) {
    this.keep(() => this.draw(opts));
  }

  draw({ force = false } = {}) {
    const list = arrangeLiveFollowing(this.lives, { sort: this.sort, favorites: this.favorites, recent: this.recent });
    const want = list.map((l) => l.channelId);
    this.byId = new Map(list.map((l) => [l.channelId, l]));
    let order = want;
    if (!force && this.order.length && this.busy()) {
      // 손 아래에서 칸이 옮겨 가지 않게 — 있던 칸은 제자리, 새 칸은 끝에. 손을 떼면(settle) 제 순서로.
      const keep = this.order.filter((k) => this.byId.has(k));
      const kept = new Set(keep);
      order = [...keep, ...want.filter((k) => !kept.has(k))];
    }
    this.reorderPending = order.join('\n') !== want.join('\n');

    const focused = this.grid.contains(document.activeElement) ? document.activeElement : null;
    const a0 = document.activeElement;
    const kbdIn = this.input === 'keyboard' && a0 && this.el.contains(a0) && !this.peek.contains(a0);
    const focusedLi = focused && focused.closest('.lf-item');
    const focusedIndex = focusedLi ? [...this.grid.children].indexOf(focusedLi) : -1;

    // 접힌 채 숨을 칸은 글자·그림을 채우지 않는다(빈 뼈대만) — 펼치거나 열 수가 늘어 보이게 될 때 applyLimit 이 채운다.
    // 예전엔 4열에 방송 100개면 7칸만 보이는데 100칸을 모두 채우고(아바타 그림 포함) 93칸을 숨겼고, 2분마다 갱신에서도 그랬다(39차 R03).
    const shownN = this.expanded ? order.length : collapseLimit(order.length, this.cols).shown;
    if (!this.stale) this.stale = new Set();
    order.forEach((k, i) => {
      let li = this.items.get(k);
      if (!li) { li = itemShell(); li.dataset.key = k; this.items.set(k, li); }
      if (i < shownN) { this.patch(li, this.byId.get(k)); this.stale.delete(k); } else this.stale.add(k);
    });
    for (const [k, li] of this.items) {
      if (this.byId.has(k)) continue;
      li.remove();
      this.items.delete(k);
      this.stale.delete(k);
    }
    // 순서 맞추기 — 제자리인 칸은 건드리지 않는다(옮기면 그림이 다시 그려지고 초점이 풀린다).
    let ref = this.grid.firstElementChild;
    for (const k of order) {
      const li = this.items.get(k);
      if (li === ref) ref = ref.nextElementSibling;
      else this.grid.insertBefore(li, ref);
    }
    if (this.grid.lastElementChild !== this.moreItem) this.grid.append(this.moreItem);
    this.order = order;
    if (force) this.onFront?.(); // 정렬을 바꿨거나 미룬 자리 바꿈을 했다 — 맨 앞 방송의 색을 쓰는 홈의 빛(paintGlow)이 따라간다

    const total = order.length;
    this.count.textContent = total ? String(total) : '';
    const fresh = order.filter((k) => isNewLive(this.byId.get(k))).length;
    this.count.title = fresh ? `방송 중 ${total} · 지난번 뒤로 새로 ${fresh}` : '';
    this.count.hidden = !total;
    this.sortBox.hidden = total < LF_SORT_MIN;
    this.grid.hidden = !total;
    this.empty.hidden = Boolean(total);
    this.el.classList.toggle('is-empty', !total);
    this.applyLimit();

    // 초점이 있던 칸이 사라졌으면(방송 종료) 같은 자리의 칸으로 — 문서 처음으로 떨어지지 않게.
    if (focused && !focused.isConnected) {
      const navs = this.navs();
      const next = navs[Math.min(Math.max(focusedIndex, 0), navs.length - 1)];
      if (next) this.focusNav(next, { scroll: false });
    }
    // 키보드 초점이 숨은 정렬 단추(셋 이하)·격자(0개)와 함께 사라졌다 — 첫 칸, 칸이 없으면 '전체 보기'로(body 로 떨어지지 않게).
    // 마우스로 남은 초점은 그대로 둔다 — 다시 잡으면 바쁜 것으로 보여 자리 바꿈을 미뤘다.
    const now = document.activeElement;
    if (kbdIn && (!now || now === document.body || now.closest('[hidden]'))) {
      const first = this.navs()[0];
      if (first) this.focusNav(first, { scroll: false });
      else this.focusQuiet(this.el.querySelector('.lf-all'));
    }
    if (this.peekKey) {
      if (this.byId.has(this.peekKey) && !this.items.get(this.peekKey).hidden) {
        this.fillPeek(this.peekKey, { keepMedia: true });
        // 끝난 방송이 빠지거나 줄 수가 바뀌면 가리키던 칸이 옮겨 가고, 내용이 바뀌면 카드 높이도 달라진다 — 다시 놓는다.
        this.place(this.items.get(this.peekKey));
      }
      else this.hidePeek();
    }
  }

  /** 한 칸을 고친다 — 바뀐 값만 쓴다. */
  patch(li, l) {
    const fav = this.favorites.has(l.channelId);
    setAttr(li, 'data-channel-id', l.channelId);
    setAttr(li, 'data-channel-name', l.channelName || '');
    setAttr(li, 'data-channel-image', safeUrl(l.channelImageUrl));
    li.classList.toggle('is-fav', fav);
    const open = li.firstElementChild;
    setAttr(open, 'aria-label', liveFollowLabel(l, { favorite: fav }));
    const add = open.nextElementSibling;
    setAttr(add, 'aria-label', `${l.channelName || '채널'} 멀티라이브에 추가`);
    const [, , ava] = open.children; // 썸네일·까닭은 무대(applyStage)가 채운다
    const avatar = safeUrl(l.channelImageUrl);
    if (ava.dataset.src !== avatar) { ava.dataset.src = avatar; ava.innerHTML = avatarHtml(avatar); }
    const text = ava.nextElementSibling;
    const [name, title, meta] = text.children;
    setText(name.firstElementChild, l.channelName || '채널');
    // 표시(인증·즐겨찾기 별·19)는 칸마다 하나씩 두고 켜고 끈다 — 별을 붙일 때 인증 마크 그림을 다시 만들지 않게.
    const markBox = name.lastElementChild;
    const [vb, star, adult, fresh] = markBox.children;
    const isNew = isNewLive(l);
    if (fresh && fresh.hidden === isNew) fresh.hidden = !isNew;
    li.classList.toggle('is-new', isNew);
    const kind = badgeKind(l) || '';
    if (vb.dataset.kind !== kind) { vb.dataset.kind = kind; vb.innerHTML = verifiedBadge(l, 'sm'); }
    vb.hidden = !kind;
    if (star.hasAttribute('hidden') === fav) star.toggleAttribute('hidden', !fav); // SVG 요소엔 .hidden 속성이 없다
    adult.hidden = !l.adult;
    // [65차] NEW 도 이 상자 안이다 — 인증·별·19 가 없는 새 방송은 상자째 숨어 NEW 가 끝내 보이지 않았다.
    markBox.hidden = !(kind || fav || l.adult || isNew);
    setText(title, l.liveTitle || '제목 없음');
    const [viewers, cat, up] = meta.children;
    setText(viewers.lastElementChild, l.viewerCountText || viewerCountLabel(l.viewerCount || 0));
    setText(cat, l.categoryName || '');
    cat.hidden = !l.categoryName;
    const upText = uptimeText(l.openDate);
    setText(up, upText);
    up.hidden = !upText;
  }

  /**
   * 무대에 오른 칸의 썸네일과 까닭 — 작은 칸으로 내려가면 썸네일을 놓는다(받지도 들고 있지도 않게). 큰 칸은 머물면 그 자리에서
   * 영상을 보여 준다(hover-preview.js, 19세 방송 제외). 주소만 바뀌면(큰 칸 ↔ 썸네일 칸은 크기가 다르다) 새 그림이 온 뒤에 갈아 끼운다.
   */
  patchMedia(li, l) {
    const [box, why] = li.firstElementChild.children;
    const visual = Boolean(l) && li.classList.contains('is-visual');
    const feature = visual && li.classList.contains('is-feature');
    const thumb = visual ? safeUrl(l.thumbnailUrl) : '';
    const src = thumb ? imageSrc(thumb, feature || this.lay.shape === 'pair' ? 'hero' : 'live') : '';
    const img = box.querySelector(':scope > img');
    if (!src) { img?.remove(); delete box.dataset.next; }
    else if (img && !img.hasAttribute('data-broken')) this.swapMedia(box, img, src);
    else {
      img?.remove(); // 받지 못한 그림은 새 요소로 다시 받는다
      delete box.dataset.next;
      box.insertAdjacentHTML('afterbegin', `<img src="${esc(src)}" alt="" decoding="async"${feature ? ' fetchpriority="high"' : ' loading="lazy"'} referrerpolicy="no-referrer">`);
    }
    const preview = feature && !l.adult ? `live:${l.channelId}` : '';
    if ((box.dataset.preview || '') !== preview) { if (preview) box.dataset.preview = preview; else delete box.dataset.preview; }
    const text = feature ? featureReason(l, { sort: this.sort, favorite: this.favorites.has(l.channelId), recent: this.recent.some((r) => r && r.channelId === l.channelId) }) : '';
    setText(why, text);
    why.hidden = !text;
  }

  /** 새 그림을 다 받은 뒤 갈아 끼운다 — 같은 요소의 주소를 바꾸면 받는 동안 칸이 비었다(motion.js 가 새 그림이 올 때까지 숨긴다). */
  swapMedia(box, img, src) {
    if (img.getAttribute('src') === src) { delete box.dataset.next; return; } // 받는 사이 도로 바뀌었다
    if (box.dataset.next === src) return; // 이미 받는 중
    if (!img.complete || !img.naturalWidth) { delete box.dataset.next; img.src = src; return; } // 아직 보인 그림이 없다(숨은 화면의 lazy 포함)
    box.dataset.next = src;
    const next = document.createElement('img');
    next.alt = '';
    next.decoding = 'async';
    next.referrerPolicy = 'no-referrer';
    next.src = src;
    next.decode().then(() => {
      if (box.dataset.next !== src) return;
      delete box.dataset.next;
      const now = box.querySelector(':scope > img');
      if (now) now.replaceWith(next);
    }, () => { if (box.dataset.next === src) delete box.dataset.next; }); // 못 받으면 앞 그림을 둔다 — 다음 갱신에서 다시
  }
}

mixMethods(LiveFollowingStrip, layoutMethods);
mixMethods(LiveFollowingStrip, eventMethods);
mixMethods(LiveFollowingStrip, peekMethods);

/** 홈 스켈레톤의 이 구역 — 무대와 작은 칸 한 줄의 자리를 미리 잡아 데이터가 와도 아래 구역이 덜 밀린다. 칸 수는 CSS(@container home)가 폭으로 정한다. */
export function liveFollowingSkeleton() {
  const small = '<div class="sk lf-sk-tile"></div>'.repeat(8);
  return `<section class="home-section lf lf-skeleton" data-home-sec="follow" data-sk aria-hidden="true"><div class="sk lf-sk-title"></div><div class="lf-grid"><div class="sk lf-sk-big"></div>${'<div class="sk lf-sk-thumb"></div>'.repeat(12)}${small}</div></section>`;
}
