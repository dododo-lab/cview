// 왼쪽 사이드바 — 브랜드/접기, 빠른 검색, 메뉴, 방송 중인 팔로잉, 계정 카드.
// 접힘 상태는 로컬에 기억하고, 좁은 창(<1100px)에서는 사용자가 펼치지 않은 한 아이콘 레일로 접는다.
import { esc, safeUrl, icons, imageSrc, keepFocus } from './dom.js';
import { setTheme, currentTheme, onThemeChange, THEMES, THEME_LABELS } from './theme.js';
import { verifiedBadge } from './verified-badge.js';
import { motionReduced } from './motion.js';
import { openPopover } from './popover.js';

const COLLAPSE_KEY = 'cview.sidebarCollapsed';
const NARROW = window.matchMedia('(max-width: 1100px)');
const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)');
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const ICON_KEYBOARD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="2.5"/><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10"/></svg>';
const ICON_INFO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';

function storedCollapsed() {
  try {
    const v = localStorage.getItem(COLLAPSE_KEY);
    return v === null ? null : v === '1';
  } catch {
    return null;
  }
}

function avatar(url, cls = 'avatar') {
  const src = safeUrl(url);
  return src
    ? `<img class="${cls}" loading="lazy" decoding="async" src="${esc(imageSrc(src, 'avatar'))}" alt="" referrerpolicy="no-referrer">`
    : `<div class="${cls}"></div>`;
}

export class Sidebar {
  /**
   * @param {HTMLElement} root `.sidebar`
   * @param {{ routes: Array<{id,title,icon,section?}>, onNavigate: (id: string) => void }} opts
   */
  constructor(root, { routes, onNavigate }) {
    this.root = root;
    this.routes = routes;
    this.onNavigate = onNavigate;
    this.liveCount = null;
    this.playing = new Set();
    this.nav = root.querySelector('#nav');
    this.liveBox = root.querySelector('#sidebar-live');
    this.account = root.querySelector('#account');

    root.querySelector('.brand-row').insertAdjacentHTML('beforeend',
      `<button class="icon-btn sidebar-toggle" data-tip="사이드바 접기" aria-label="사이드바 접기">${icons.sidebar}</button>`);
    root.querySelector('.sidebar-toggle').addEventListener('click', () => this.toggle());
    root.querySelector('.quick-search').addEventListener('click', () => this.onNavigate('search'));
    // 누르면 검색 화면(⌘F, menu.rs) — ⌘K 는 커맨드 팔레트라 배지와 동작이 어긋났다(감사 UX-H04).
    root.querySelector('.quick-search kbd').textContent = isMac ? '⌘F' : 'Ctrl F';

    this.nav.addEventListener('click', (e) => {
      const item = e.target.closest('[data-route]');
      if (item) this.onNavigate(item.dataset.route);
    });
    // ⌘K 는 app.js 커맨드 팔레트가 캡처 단계에서 먼저 받아 멈춘다(여기서 받던 '검색으로 이동'은 실행된 적이 없다).
    // 보조 창(?w=…, :root[data-window])은 사이드바를 숨긴다 — 예전엔 ⌘\ 가 여기서도 돌아 메인 창과 함께 쓰는 접힘 기억
    // (localStorage)만 뒤집었고, 메인 창의 다음 ⌘\ 는 화면이 그대로인 채 기억만 되돌렸다(한 번 눌러도 안 접힘).
    document.addEventListener('keydown', (e) => {
      if (document.documentElement.dataset.window) return;
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        this.toggle();
      }
    });
    this.tip = document.createElement('div');
    this.tip.className = 'side-tip';
    this.tip.hidden = true;
    document.body.append(this.tip);
    // 같은 단추 안에서 옮겨 다니는 mouseover(아이콘 ↔ 글자)는 이미 띄운 툴팁 그대로 — 예전엔 그때마다 다시 재고 썼다(40차 T-R24)
    root.addEventListener('mouseover', (e) => {
      const el = e.target.closest('[data-tip]');
      if (el && el === this.tipFor && !this.tip.hidden) return;
      this.showTip(el);
    });
    root.addEventListener('mouseleave', () => { this.tip.hidden = true; });
    // 키보드로 접힌 사이드바를 돌 때도 이름을 보이고, 스크롤·초점 이동이면 숨긴다 — 예전엔 스크롤 뒤 옛 자리에 떠 있었다(감사 UX-L01).
    root.addEventListener('focusin', (e) => { if (e.target.matches?.(':focus-visible')) this.showTip(e.target.closest('[data-tip]')); });
    root.addEventListener('focusout', () => { this.tip.hidden = true; });
    root.addEventListener('scroll', () => { this.tip.hidden = true; }, true);
    NARROW.addEventListener('change', () => this.applyCollapsed());
    // 전환(복제본 슬라이드 340ms·정리 520ms) 도중 모션을 줄이면 바로 끝 상태로 — 예전엔 시작 때만 보아 끝까지 갔다(41차 M-21).
    window.addEventListener('cview:motion-changed', (e) => { if (e.detail?.reduced) this.settleNow(); });
    this.applyCollapsed();
    this.renderNav();
  }

  /** 진행 중인 접기·펼치기 전환을 끝 상태로 정리하고, 미뤄 둔 크기 맞춤('cview:sidebar-settled')을 한 번 보낸다. */
  settleNow() {
    clearTimeout(this.animTimer);
    this.animTimer = 0;
    this.finishSlide();
    this.root.classList.remove('sb-anim');
    if (!document.documentElement.classList.contains('sidebar-animating')) return;
    document.documentElement.classList.remove('sidebar-animating');
    window.dispatchEvent(new Event('cview:sidebar-settled'));
  }

  get collapsed() {
    // [55차 D] 저장에 실패한 이번 세션의 선택이 먼저 — 예전엔 저장소·창 폭만 다시 읽어 눌러도 그대로인 채 전환만 돌았다
    const stored = this.memCollapsed ?? storedCollapsed();
    return stored === null ? NARROW.matches : stored;
  }

  applyCollapsed() {
    const c = this.collapsed;
    this.root.classList.toggle('collapsed', c);
    // [55차 D] 펼쳐지면(창 폭 경계 포함) 접힌 레일용 이름 툴팁을 닫는다 — 예전엔 옛 자리에 남았다
    if (!c) this.tip.hidden = true;
    const t = this.root.querySelector('.sidebar-toggle');
    const label = c ? '사이드바 펼치기' : '사이드바 접기';
    t.dataset.tip = label;
    t.setAttribute('aria-label', label);
  }

  /** 접힌 레일에서만 이름 툴팁을 띄운다. */
  showTip(el) {
    if (!el || !this.root.classList.contains('collapsed') || (this.accountMenu && el.matches('.account-trigger'))) {
      this.tip.hidden = true;
      return;
    }
    // 읽기를 모두 먼저 — 글을 바꾼 뒤 사이드바 사각형을 읽으면 그 자리에서 레이아웃을 다시 셌다(40차 T-R24)
    const r = el.getBoundingClientRect();
    const right = this.root.getBoundingClientRect().right;
    this.tipFor = el;
    this.tip.tipFor = el; // [76차] 값이 초마다 바뀌는 칸(사용률)이 떠 있는 툴팁 글자도 고치게 — sidebar-usage.js
    this.tip.textContent = el.dataset.tip;
    this.tip.style.left = `${right + 8}px`;
    this.tip.style.top = `${r.top + r.height / 2}px`;
    this.tip.hidden = false;
  }

  toggle() {
    this.tip.hidden = true;
    this.closeAccountMenu();
    const next = !this.collapsed;
    try {
      localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
      this.memCollapsed = undefined;
    } catch { this.memCollapsed = next; /* 저장 불가 — 이번 세션만([55차 D] 메모리에 둔다) */ }
    // 전환 동안만 .sb-anim — 배치가 바뀌는 칸을 잠깐 숨겼다 페이드인한다(app.css "접힌 사이드바").
    // 전환 동안 본문 너비가 매 프레임 바뀌므로, 무거운 크기 맞춤(시청 화면 채널 레일 등)은 끝난 뒤 한 번만 하도록
    // <html>.sidebar-animating 을 걸고 끝나면 'cview:sidebar-settled' 를 보낸다.
    clearTimeout(this.animTimer);
    this.finishSlide();
    // 모션 절약(앱 설정·시스템 설정) — 전환이 없으니 바로 접고 편다. 예전엔 여기서도 전환을 다시 걸려고 너비를 읽고(강제 레이아웃)
    // 520ms 동안 sidebar-animating 을 걸어 채널 레일 맞춤을 미뤘다(39차 R09). 본문 크기 변화는 각자의 크기 감시가 맞춘다.
    if (REDUCED_MOTION.matches || document.documentElement.dataset.motion === 'reduced') {
      this.root.classList.remove('sb-anim');
      const was = document.documentElement.classList.contains('sidebar-animating');
      document.documentElement.classList.remove('sidebar-animating');
      this.applyCollapsed();
      if (was) window.dispatchEvent(new Event('cview:sidebar-settled')); // 앞 전환 중에 절약으로 바뀌었다 — 미룬 맞춤을 한 번
      return;
    }
    const heavy = this.playingInContent();
    // 앞 전환이 아직 돌 때(연타)만 떼고 레이아웃을 당겨 페이드인을 처음부터 다시 — 첫 접기·전환이 끝난 뒤(520ms 뒤 sb-anim 이 떨어짐)에는
    // 붙이기만 해도 새로 돈다. 예전엔 늘 offsetWidth 를 읽어 바로 앞 DOM 쓰기(팁 숨김·finishSlide)를 그 자리에서 배치했다(42차 N-02).
    const had = this.root.classList.contains('sb-anim');
    this.root.classList.remove('sb-anim');
    if (!heavy) {
      if (had) void this.root.offsetWidth;
      this.root.classList.add('sb-anim');
    }
    document.documentElement.classList.add('sidebar-animating');
    this.animTimer = setTimeout(() => {
      this.root.classList.remove('sb-anim');
      document.documentElement.classList.remove('sidebar-animating');
      window.dispatchEvent(new Event('cview:sidebar-settled'));
    }, 520);
    if (heavy) this.slideOver();
    else this.applyCollapsed();
  }

  /** 본문에 보이는 영상(라이브 플레이어·멀티라이브 패인 iframe, 클립 등)이 있나. */
  playingInContent() {
    if (REDUCED_MOTION.matches || document.documentElement.dataset.motion === 'reduced') return false;
    const content = document.querySelector('.content');
    // [55차 D] 숨은 화면([hidden] 조상)의 플레이어는 기하를 묻기 전에 거른다 — 홈에서도 숨은 플레이어의 offsetParent 를 읽었다
    return Boolean(content) && [...content.querySelectorAll('iframe, video')].some((el) => !el.closest('[hidden]') && el.offsetParent !== null);
  }

  /**
   * 영상 시청 중 접기·펼치기 — 합성(GPU)만 쓰는 전환.
   * 영상(특히 멀티라이브 여러 패인)이 재생 중이면 메인 스레드가 바빠, 너비·패딩처럼 레이아웃을 바꾸는 전환은
   * 프레임마다 밀려 뚝뚝 끊긴다. 그래서 여기서는 실제 사이드바를 곧바로 최종 배치로 바꾸고,
   * 움직임은 transform·opacity 만으로 만든다(WebKit 은 이것을 메인 스레드 없이 돌린다).
   * - 접기: 펼친 모습의 복제본이 왼쪽으로 밀려나며 사라지고, 그 밑에서 아이콘 레일이 나타난다.
   *   본문은 시작에 한 번만 넓어진다(왼쪽은 아직 복제본 밑).
   * - 펼치기: 펼친 사이드바가 본문 위로 왼쪽에서 밀려 들어오고 레일 복제본은 사라진다.
   *   그동안 오른쪽 음수 여백으로 차지하는 폭을 유지했다가, 끝에 한 번만 본문이 좁아진다.
   */
  slideOver() {
    const el = this.root;
    const app = el.parentElement;
    const r0 = el.getBoundingClientRect();
    const ghost = el.cloneNode(true);
    // 복제는 캔버스 그림을 옮기지 않는다 — 사용률 막대그래프(.su-spark)가 미끄러지는 동안 비어 보였다. 같은 크기라 그대로 그린다.
    const srcCanvas = el.querySelectorAll('canvas');
    ghost.querySelectorAll('canvas').forEach((c, i) => {
      try { if (srcCanvas[i] && srcCanvas[i].width && srcCanvas[i].height) c.getContext('2d')?.drawImage(srcCanvas[i], 0, 0); } catch { /* 그리지 못하면 빈 채로 */ }
    });
    ghost.removeAttribute('id');
    for (const n of ghost.querySelectorAll('[id]')) n.removeAttribute('id');
    ghost.classList.remove('sb-anim');
    ghost.classList.add('sb-instant', 'sb-ghost');
    ghost.querySelectorAll('.hm').forEach((n) => n.classList.remove('hm')); // [55차 D] 호버 아이콘 효과를 복제본에서 다시 틀지 않게
    ghost.setAttribute('aria-hidden', 'true');
    ghost.inert = true;
    Object.assign(ghost.style, { left: `${r0.left}px`, top: `${r0.top}px`, width: `${r0.width}px`, height: `${r0.height}px` });
    const scrollTop = el.scrollTop;
    // 안쪽 채널 목록의 스크롤도 옮긴다 — 예전엔 바깥만 옮겨, 목록을 내린 채 접으면 사라지는 복제 속 목록이 맨 위로 튀었다(감사 0814-js01)
    const liveTop = el.querySelector('.sidebar-live')?.scrollTop || 0;

    el.classList.add('sb-instant');
    this.applyCollapsed();
    const w1 = el.getBoundingClientRect().width;
    const collapsing = w1 < r0.width;
    const shift = Math.abs(r0.width - w1);
    app.classList.add('sb-overlay');
    if (!collapsing) el.style.marginRight = `${-shift}px`; // 펼치는 동안 본문 폭 유지
    document.body.append(ghost);
    ghost.scrollTop = scrollTop;
    const ghostLive = ghost.querySelector('.sidebar-live');
    if (ghostLive) ghostLive.scrollTop = liveTop;

    const css = getComputedStyle(el);
    const timing = {
      duration: (parseFloat(css.getPropertyValue('--sb-dur')) || 0.34) * 1000,
      easing: css.getPropertyValue('--sb-ease').trim() || 'ease-out',
    };
    const anims = collapsing
      ? [
        // 두 겹이 겹쳐 보이는 시간을 줄이려고 복제본은 70% 지점까지 사라지고, 레일은 30% 부터 나타난다.
        ghost.animate([{ transform: 'translateX(0)', opacity: 1 }, { opacity: 0, offset: 0.7 }, { transform: `translateX(${-shift}px)`, opacity: 0 }], timing),
        el.animate([{ opacity: 0 }, { opacity: 0, offset: 0.3 }, { opacity: 1 }], { ...timing, easing: 'ease-out' }),
      ]
      : [
        el.animate([{ transform: `translateX(${-shift}px)` }, { transform: 'translateX(0)' }], timing),
        ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: timing.duration * 0.35, easing: 'ease-out', fill: 'forwards' }),
      ];
    this.slide = { ghost, anims };
    // [55차 D] 펼칠 때 복제본은 119ms 에 투명해진다 — 원본 이동(340ms)까지 기다리지 않고 바로 뗀다
    if (!collapsing) anims[1].finished.then(() => { if (this.slide && this.slide.ghost === ghost) ghost.remove(); }, () => {});
    Promise.all(anims.map((a) => a.finished)).then(() => {
      if (this.slide && this.slide.ghost === ghost) this.finishSlide();
    }, () => {});
  }

  /** 진행 중인 영상용 전환을 끝 상태로 정리한다(연타·완료 공용). */
  finishSlide() {
    const slide = this.slide;
    if (!slide) return;
    this.slide = null;
    for (const a of slide.anims) a.cancel();
    slide.ghost.remove();
    this.root.style.marginRight = '';
    this.root.classList.remove('sb-instant');
    this.root.parentElement.classList.remove('sb-overlay');
  }

  renderNav() {
    // 검색은 위쪽 빠른 검색 버튼이 맡는다(같은 메뉴를 두 번 두지 않는다). `sidebar: false` 는 다른 메뉴 속 화면.
    this.nav.innerHTML = this.routes.filter((r) => r.id !== 'search' && r.sidebar !== false).map((r) => {
      const count = r.id === 'following' ? this.liveCount : (this.badges && this.badges.get(r.id));
      const badge = count ? `<span class="nav-badge">${count > 99 ? '99+' : count}</span>` : '';
      const label = this.navLabels && this.navLabels.get(r.id);
      return `
        ${r.section ? `<div class="nav-section">${esc(r.section)}</div>` : ''}
        <button class="nav-item${this.playing.has(r.id) ? ' playing' : ''}" data-route="${r.id}" data-tip="${esc(r.title)}"${label ? ` aria-label="${esc(label)}"` : ''}>
          <span class="nav-icon">${r.icon}</span><span class="nav-label">${esc(r.title)}</span>${badge}
        </button>`;
    }).join('');
  }

  /** 메뉴 옆 숫자(멀티라이브 패인 수 등). 0 이면 지운다. */
  setBadge(route, count) {
    if (!this.badges) this.badges = new Map();
    const before = this.badges.get(route) || 0;
    if (before === (count || 0)) return;
    if (count) this.badges.set(route, count); else this.badges.delete(route);
    const item = this.nav.querySelector(`[data-route="${route}"]`);
    if (!item) return;
    item.querySelector('.nav-badge')?.remove();
    // 늘어나면 톡 튄다(motion.css .nav-badge.bump)
    if (!count) return;
    item.insertAdjacentHTML('beforeend', `<span class="nav-badge">${count > 99 ? '99+' : count}</span>`);
    // 튄 뒤엔 bump 를 뗀다 — 예전엔 남아, 사이드바를 접고 펼 때마다(sb-anim 이 빠지며) 다시 튀었다(감사 0454-js02)
    const badge = item.lastElementChild;
    if (count > before && !motionReduced()) {
      const off = () => badge.classList.remove('bump');
      badge.addEventListener('animationend', off, { once: true });
      badge.addEventListener('animationcancel', off, { once: true });
      badge.classList.add('bump');
    }
  }

  /** 메뉴 옆 "재생 중" 표시(라이브 메뉴). */
  setPlaying(route, on) {
    if (on) this.playing.add(route); else this.playing.delete(route);
    const item = this.nav.querySelector(`[data-route="${route}"]`);
    if (item) item.classList.toggle('playing', on);
  }

  /** 메뉴의 스크린리더 이름 — 점·숫자만으로는 읽히지 않는 상태(재생 중·패인 수)를 말로. 빈 값이면 보이는 글자 그대로. */
  setNavLabel(route, label) {
    if (!this.navLabels) this.navLabels = new Map();
    if (label) this.navLabels.set(route, label); else this.navLabels.delete(route);
    const item = this.nav.querySelector(`[data-route="${route}"]`);
    if (!item) return;
    // 바뀔 때만 쓴다 — 멀티라이브 상태 알림(1초마다)마다 불려, 예전엔 같은 이름을 늘 다시 써 속성 변경(관찰자 알림·접근성 트리 갱신)이
    // 알림마다 하나씩 났다(30번에 30번, 37차 R02). 지우기는 원래 없으면 아무 일도 없다.
    if (!label) item.removeAttribute('aria-label');
    else if (item.getAttribute('aria-label') !== label) item.setAttribute('aria-label', label);
  }

  setActive(route) {
    // 검색 단추도 메뉴 단추처럼 aria-current — 화면 낭독기가 검색 화면을 지금 위치로 읽지 않았다
    const qs = this.root.querySelector('.quick-search');
    qs.classList.toggle('active', route === 'search');
    if (route === 'search') qs.setAttribute('aria-current', 'page');
    else qs.removeAttribute('aria-current');
    for (const el of this.nav.querySelectorAll('.nav-item')) {
      const on = el.dataset.route === route;
      el.classList.toggle('active', on);
      if (on) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    }
  }

  /** 팔로잉 메뉴 옆 방송 중 수. `null` 이면(비로그인·실패) 숨긴다. */
  setLiveCount(count) {
    if (count === this.liveCount) return;
    // 숫자만 고친다 — 예전엔 수 하나 바뀔 때마다 탐색 단추 8개를 통째로 다시 만들었다(40차 T-R16)
    const item = this.nav.querySelector('[data-route="following"]');
    if (item) {
      this.liveCount = count;
      const text = count ? String(count > 99 ? '99+' : count) : '';
      const old = item.querySelector('.nav-badge');
      if (!text) old?.remove();
      else if (old) old.textContent = text;
      else item.insertAdjacentHTML('beforeend', `<span class="nav-badge">${text}</span>`);
      return;
    }
    const active = this.nav.querySelector('.nav-item.active')?.dataset.route;
    keepFocus(this.root, () => {
      this.liveCount = count;
      this.renderNav();
      if (active) this.setActive(active);
    });
  }

  /**
   * 아래 채널 목록 — 메뉴마다 다른 목록(sidebar-lists.js). `null` 이면 숨긴다.
   * 팔로잉 폴링(2분)·메뉴 이동마다 다시 그린다 — Tab 으로 고르던 항목의 초점을 지킨다.
   * @param {{ kind, title, items: Array, empty, more } | null} list
   */
  setList(list) {
    keepFocus(this.root, () => this.paintList(list));
  }

  paintList(list) {
    const box = this.liveBox;
    if (!list) {
      this.listKey = null;
      box.hidden = true;
      box.innerHTML = '';
      delete box.dataset.kind;
      return;
    }
    if (box.hidden) box.hidden = false;
    if (box.dataset.kind !== (list.kind || '')) box.dataset.kind = list.kind || '';
    const head = `<div class="nav-section">${esc(list.title)}</div>`;
    if (!list.items.length) {
      this.setListHtml(`${head}<p class="side-empty">${esc(list.empty || '')}</p>`);
      return;
    }
    const row = (it) => {
      const attrs = it.category
        ? `data-side-category="${esc(it.category)}"`
        : `data-channel-id="${esc(it.channelId)}" data-channel-name="${esc(it.name)}" data-channel-image="${esc(safeUrl(it.image))}"${it.openPage ? ' data-open-channel' : ''}${it.action ? ` data-side-action="${esc(it.action)}"` : ''}`;
      // [63차] ★ 은 role=img 로 — 역할 없는 요소의 aria-label 은 무시돼 낭독기가 채널 이름 뒤에 '검은 별'을 읽었다
      return `
        <button class="side-live${it.live ? '' : ' off'}${it.category ? ' cat' : ''}" ${attrs} data-tip="${esc(it.tip || it.name)}">
          <span class="side-live-avatar">${avatar(it.image)}</span>
          <span class="side-live-text">
            <span class="side-live-name split"><span class="side-live-nm ellipsis">${esc(it.name)}</span>${verifiedBadge(it.badge, 'sm')}${it.favorite ? '<i class="side-fav" role="img" aria-label="즐겨찾기">★</i>' : ''}</span>
            <span class="side-live-cat ellipsis">${esc(it.sub || '')}</span>
          </span>
          <span class="side-live-viewers">${it.live && it.dot !== false ? '<i class="dot"></i>' : ''}${esc(it.meta || '')}</span>
        </button>`;
    };
    const more = list.more;
    const html = `${head}${list.items.map(row).join('')}
      ${more ? `<button class="side-more" data-tip="${esc(more.tip)}" aria-label="${esc(more.tip || `${more.count}명 더 보기`)}">+${more.count}<span class="nav-label">명 더 보기</span></button>` : ''}`;
    if (!this.setListHtml(html, more ? more.route : '')) return;
    if (more) box.querySelector('.side-more').addEventListener('click', () => this.onNavigate(more.route));
  }

  /**
   * 목록 내용이 그대로면 다시 만들지 않는다 — 메뉴를 옮길 때마다(같은 목록 종류: 홈·검색·설정·채널 화면) 그리고 인기·최근 목록을
   * 받은 뒤 한 번 더 그려, 예전엔 같은 줄·아바타 그림을 통째로 새로 만들었다(메뉴 이동 10번에 13번 중 8번이 같은 내용, 37차 R03).
   * 새로 만들면 호버 중인 줄의 모션·말풍선 기준 요소도 바뀐다. '더 보기'가 가는 메뉴는 글에 없어 함께 본다. 새로 만들었으면 true.
   */
  setListHtml(html, route = '') {
    const key = `${route}\n${html}`;
    if (this.listKey === key && this.liveBox.childElementCount) return false;
    this.listKey = key;
    this.liveBox.innerHTML = html;
    return true;
  }

  renderAccount(auth) {
    const el = this.account;
    // 같은 계정 상태 알림(다른 요청의 401·주기 확인)이면 열어 둔 메뉴·버튼·초점을 그대로 둔다 — 예전엔 알림마다 메뉴를 닫고
    // 버튼을 새로 만들어 초점이 문서 처음으로 떨어졌다(40차 T-R03).
    const key = JSON.stringify(auth ? [auth.loggedIn, auth.state, auth.nickname, auth.profileImageUrl, auth.method] : null);
    if (key === this.accountKey && el.childElementCount) { this.auth = auth; return; }
    this.accountKey = key;
    this.closeAccountMenu();
    this.auth = auth;
    if (auth && auth.loggedIn) {
      // 아바타·이름 전체가 계정 메뉴(말풍선) 버튼 — 로그아웃은 말풍선 맨 아래로 옮겼다.
      el.innerHTML = `
        <button class="account-trigger" data-tip="계정 메뉴" aria-label="${esc(`${auth.nickname || '로그인됨'} — 계정 메뉴`)}" aria-haspopup="menu" aria-expanded="false">
          <span class="account-avatar">${avatar(auth.profileImageUrl)}<i class="presence"></i></span>
          <span class="account-name ellipsis">${esc(auth.nickname || '로그인됨')}<small>네이버 계정</small></span>
          <span class="account-chevron" aria-hidden="true">${icons.chevronRight}</span>
        </button>`;
      el.querySelector('.account-trigger').addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.accountMenu) this.closeAccountMenu();
        else this.openAccountMenu(e.detail === 0);
      });
    } else {
      const busy = auth && auth.state === 'loggingIn';
      const expired = auth && auth.state === 'expired';
      el.innerHTML = `
        <div class="account-avatar"><div class="avatar guest">${icons.user}</div></div>
        <div class="account-name">${expired ? '로그인 만료' : '비로그인'}<small>${busy ? '로그인 중…' : expired ? '다시 로그인해 주세요' : '팔로우·채팅 이용'}</small></div>
        <button class="btn primary account-login" data-action="login" data-tip="네이버 로그인" aria-label="네이버 로그인" ${busy ? 'disabled' : ''}>
          <span class="login-icon">${icons.login}</span><span class="nav-label">로그인</span>
        </button>`;
    }
  }

  /**
   * 계정 말풍선 메뉴 — 사이드바가 세로 스크롤 칸이라 잘리지 않게 <body> 에 띄우고 위치를 잡는다.
   * 펼친 사이드바: 계정 카드 위로, 꼬리는 아래(아바타 가운데)를 가리킨다.
   * 접힌 레일: 레일 오른쪽으로, 꼬리는 왼쪽(아바타 가운데)을 가리키고 아래쪽을 아바타에 맞춘다.
   * @param {boolean} viaKeyboard 키보드로 열었으면 첫 항목에 초점
   */
  openAccountMenu(viaKeyboard = false) {
    const auth = this.auth;
    const trigger = this.account.querySelector('.account-trigger');
    if (!auth || !auth.loggedIn || !trigger) return;
    this.tip.hidden = true;
    const icon = (id) => (this.routes.find((r) => r.id === id) || {}).icon || '';
    const item = (key, label, svg, cls = '') =>
      `<button class="ap-item${cls}" role="menuitem" ${key}><span class="ap-icon">${svg}</span><span class="ap-label">${label}</span></button>`;
    const pop = document.createElement('div');
    pop.className = 'account-pop';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '계정 메뉴');
    pop.innerHTML = `
      <div class="ap-head">
        ${avatar(auth.profileImageUrl)}
        <div class="ap-who"><b class="ellipsis">${esc(auth.nickname || '로그인됨')}</b><small>네이버 계정${auth.method === 'oauth' ? ' · 공식 로그인' : ''}</small></div>
      </div>
      <div class="ap-sep"></div>
      ${item('data-ap-route="following"', '팔로잉', icon('following'))}
      ${item('data-ap-route="library"', '보관함', icon('library'))}
      ${item('data-ap-route="stats"', '시청 리포트', icon('stats'))}
      <div class="ap-sep"></div>
      <div class="ap-theme"><span>테마</span>
        <div class="segmented" role="group" aria-label="테마">${THEMES.map((t) => `<button class="seg" role="menuitemradio" data-ap-theme="${t}">${THEME_LABELS[t]}</button>`).join('')}</div>
      </div>
      ${item('data-ap-route="settings"', '설정', icon('settings'))}
      ${item('data-ap-menu="shortcuts"', '키보드 단축키', ICON_KEYBOARD)}
      ${item('data-ap-menu="about"', 'CView 정보', ICON_INFO)}
      <div class="ap-sep"></div>
      ${item('data-action="logout"', '로그아웃', icons.logout, ' danger')}`;
    document.body.append(pop);
    this.accountMenu = pop;
    this.account.classList.add('menu-open');

    const markTheme = () => pop.querySelectorAll('[data-ap-theme]').forEach((b) => {
      const on = b.dataset.apTheme === currentTheme();
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', String(on)); // [76차] 메뉴(role=menu) 안이라 메뉴 항목(라디오)으로 알린다 — 일반 단추는 낭독기가 메뉴에서 건너뛰었다
    });
    markTheme();
    const offTheme = onThemeChange(markTheme);

    this.placeAccountMenu();
    pop.addEventListener('click', (e) => {
      const t = e.target.closest('[data-ap-theme]');
      if (t) { setTheme(t.dataset.apTheme); return; } // 테마는 고른 뒤에도 말풍선을 열어 둔다
      const b = e.target.closest('.ap-item');
      if (!b) return;
      // 키보드로 고른 항목이면 초점을 계정 단추로 먼저 돌린다 — 말풍선을 지우면 초점이 body 로 떨어져, 이어 연 시트
      // (단축키·정보)를 닫은 뒤 돌아갈 곳이 없었고 다음 Tab 은 문서 처음부터였다.
      if (pop.contains(document.activeElement)) trigger.focus({ preventScroll: true });
      this.closeAccountMenu();
      // 로그아웃(data-action)은 app.js 의 문서 클릭 처리가 맡는다.
      if (b.dataset.apRoute) this.onNavigate(b.dataset.apRoute);
      else if (b.dataset.apMenu) window.dispatchEvent(new CustomEvent('cview:menu', { detail: b.dataset.apMenu }));
    });
    pop.addEventListener('keydown', (e) => {
      const items = [...pop.querySelectorAll('.ap-item, .seg')];
      const i = items.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); this.closeAccountMenu(); trigger.focus(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = items.length;
        items[(i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n].focus();
      } else if (e.key === 'Tab') {
        // 메뉴는 body 끝에 떠 있다 — 닫기 전에 초점을 메뉴 버튼으로 돌려, 이 Tab 이 버튼 다음 칸으로 가게 한다(40차 T-D24).
        this.closeAccountMenu();
        trigger.focus({ preventScroll: true });
      }
    });
    // 열린 동안의 리스너는 popover.js 가 맡고 closeAccountMenu 의 한 번 close 로 모두 뗀다(aria-expanded 도).
    //   바깥 누름(mousedown, 같은 틱에 닫히면 달지 않는다)·창 blur 는 메뉴를 닫는다.
    //   마우스로 열면 초점이 메뉴 밖(body·계정 단추)이라 위 keydown 이 불리지 않았다 — Esc 가 메뉴 대신 뒤의 시청 화면을 닫았다.
    //   잡는 단계에서 먼저 받아 메뉴만 닫고 소비한다(escape: 'outside', app.js 의 Esc 처리는 defaultPrevented 를 본다).
    const handle = openPopover(pop, {
      anchor: trigger,
      outside: 'mousedown',
      escape: 'outside',
      blur: true,
      onDismiss: (reason) => {
        this.closeAccountMenu();
        if (reason === 'escape') trigger.focus({ preventScroll: true });
      },
      onClose: () => {},
    });
    const place = () => this.placeAccountMenu();
    handle.listen(window, 'resize', place);
    handle.listen(this.root, 'scroll', place, { passive: true });
    handle.onCleanup(offTheme);
    this.accountMenuCleanup = () => handle.close();
    if (viaKeyboard) pop.querySelector('.ap-item')?.focus();
  }

  placeAccountMenu() {
    const pop = this.accountMenu;
    const av = this.account.querySelector('.account-avatar');
    if (!pop || !av) return;
    const a = av.getBoundingClientRect();
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    const gap = 12;
    const cx = a.left + a.width / 2;
    const cy = a.top + a.height / 2;
    let left;
    let top;
    if (this.root.classList.contains('collapsed')) {
      pop.dataset.side = 'right';
      left = this.root.getBoundingClientRect().right + gap;
      top = Math.max(8, Math.min(a.bottom + 8 - h, window.innerHeight - h - 8));
      pop.style.setProperty('--tail', `${Math.max(16, Math.min(h - 16, cy - top))}px`);
    } else {
      pop.dataset.side = 'top';
      const card = this.account.getBoundingClientRect();
      left = Math.max(8, Math.min(card.left, window.innerWidth - w - 8));
      top = Math.max(8, card.top - gap - h);
      pop.style.setProperty('--tail', `${Math.max(16, Math.min(w - 16, cx - left))}px`);
    }
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
    // [56차 D] 등장 모양은 처음 연 쪽으로 고정한다 — 창 폭이 경계를 넘어 쪽(data-side)이 바뀌면 같은 메뉴가 다시 나타났다
    if (!pop.dataset.enter) pop.dataset.enter = pop.dataset.side;
  }

  closeAccountMenu() {
    if (!this.accountMenu) return;
    this.accountMenuCleanup?.();
    this.accountMenu.remove();
    this.accountMenu = null;
    this.account.classList.remove('menu-open');
    this.account.querySelector('.account-trigger')?.setAttribute('aria-expanded', 'false');
  }
}
