// macOS 메뉴 막대 드롭다운 팝오버 UI(`menubar.html`) — 지금 시청 중 미니 컨트롤러, 빠른 동작·토글 타일,
// 즐겨찾기·팔로잉 / 인기 라이브 탐색·검색·멀티라이브 추가·독립 채팅 창 열기.
import { api, listen, listenHere, Events } from './api.js';
import { esc, safeUrl, imageSrc, icons, keepFocus, syncRangeFill } from './dom.js';
import { viewerCountLabel } from './cards.js';
import { setTheme, syncTheme, resolvedTheme, currentTheme, onThemeChange } from './theme.js';
import { installUiHealth } from './ui-health.js';
import { imeComposing } from './search-suggest.js';

/** 모션 등급 — 메인 창(prefs-effects.js)처럼 :root[data-motion] 에 건다. 예전엔 팝오버만 '절약'을 몰라 돌기 아이콘이 계속 돌았다. */
function applyMotion(a) {
  if (a && typeof a.motionQuality === 'string') document.documentElement.dataset.motion = a.motionQuality || 'balanced';
}

const ICON = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15l13-7.5-13-7.5Z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>',
  windowShow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.4"/><path d="M3 9h18"/></svg>',
  windowHide: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-6.5 0-10-8-10-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="m2 2 20 20"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-8 8H7l-4 3v-5.5A8 8 0 1 1 21 12Z"/></svg>',
};

const REFRESH_TTL_MS = 30000;

const state = {
  open: true,
  loggedIn: false,
  windowHidden: false,
  arrowX: 192,
  front: { nowPlaying: null, muted: null, paused: null, volume: null, pip: null },
  general: { notificationsEnabled: true },
  tab: 'following',
  query: '',
  following: [],
  popular: [],
  popularFailed: false, // 인기 목록을 받지 못했다 — 정상으로 받은 빈 목록과 나눠 말한다(38차 D11)
  favorites: new Set(),
  multiIds: new Set(),
  loading: false,
  lastLoadedAt: 0,
  draggingVolume: false,
  volumeSettleUntil: 0,
};

const $ = (id) => document.getElementById(id);

// 아이콘 SVG 는 바뀔 때만 다시 넣는다(34차) — 상태를 받을 때마다 같은 SVG 를 다시 파싱해 노드를 갈아 끼웠다.
// 견줌은 넣은 원본 글로 한다(브라우저가 직렬화한 innerHTML 은 원본과 글자가 달라 늘 다르게 보인다).
const ICON_SRC = new WeakMap();
function setIcon(el, svg) {
  if (!el || ICON_SRC.get(el) === svg) return;
  el.innerHTML = svg;
  ICON_SRC.set(el, svg);
}

/** 검색어 필터 + 즐겨찾기 우선 정렬(팔로잉 탭). 순수 함수에 가깝다. */
export function filterLives(items, { query = '', favorites = new Set(), prioritizeFavorites = false } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const matched = (items || []).filter((it) => {
    if (!it) return false;
    if (!q) return true;
    const hay = `${it.channelName || ''} ${it.liveTitle || ''} ${it.categoryName || ''}`.toLowerCase();
    return hay.includes(q);
  });
  if (!prioritizeFavorites || !favorites.size) return matched;
  const fav = [];
  const rest = [];
  for (const it of matched) {
    if (favorites.has(it.channelId)) fav.push(it);
    else rest.push(it);
  }
  return [...fav, ...rest];
}

function renderArrow() {
  const stage = $('mb-stage');
  if (stage && Number.isFinite(state.arrowX)) {
    stage.style.setProperty('--arrow-x', `${state.arrowX}px`);
  }
}

function renderHeader() {
  const pill = $('mb-live-pill');
  const countEl = $('mb-live-count');
  const n = state.following.length;
  if (state.loggedIn && n > 0) {
    pill.hidden = false;
    countEl.textContent = `팔로잉 방송 중 ${n}`;
  } else {
    pill.hidden = true;
  }
  const tabCount = $('mb-tab-following-count');
  if (state.loggedIn && n > 0) {
    tabCount.hidden = false;
    tabCount.textContent = String(n);
  } else {
    tabCount.hidden = true;
  }
}

function renderNowPlaying() {
  const box = $('mb-now');
  const now = state.front && state.front.nowPlaying;
  if (!now) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const isVod = now.kind === 'vod';
  const kindEl = $('mb-now-kind');
  kindEl.textContent = isVod ? '다시보기' : 'LIVE';
  kindEl.classList.toggle('is-vod', isVod);

  $('mb-now-channel').textContent = now.channelName || 'CView';
  $('mb-now-title').textContent = now.title || now.category || (isVod ? '다시보기 재생 중' : '라이브 시청 중');

  const thumbBox = $('mb-now-thumb');
  const rawThumb = safeUrl(now.thumbnailUrl) || safeUrl(now.imageUrl);
  const wantSrc = rawThumb ? imageSrc(rawThumb, safeUrl(now.thumbnailUrl) ? 'live' : 'avatar') : '';
  if (thumbBox.dataset.src !== wantSrc) {
    thumbBox.dataset.src = wantSrc;
    if (wantSrc) {
      thumbBox.innerHTML = `<img src="${esc(wantSrc)}" alt="" referrerpolicy="no-referrer">`;
    } else {
      const ch = (Array.from(String(now.channelName || '').trim())[0] || 'C').toUpperCase();
      thumbBox.innerHTML = `<span class="mb-now-fallback" aria-hidden="true">${esc(ch)}</span>`;
    }
  }

  const paused = Boolean(state.front.paused);
  const playBtn = $('mb-play');
  setIcon(playBtn, paused ? ICON.play : ICON.pause);
  playBtn.title = paused ? '재생' : '일시정지';
  playBtn.setAttribute('aria-label', paused ? '재생' : '일시정지');

  const muted = Boolean(state.front.muted);
  const muteBtn = $('mb-mute');
  setIcon(muteBtn, muted ? icons.muted : icons.volume);
  muteBtn.title = muted ? '음소거 해제' : '음소거';
  muteBtn.setAttribute('aria-label', muted ? '음소거 해제' : '음소거');
  muteBtn.disabled = state.front.muted == null;

  const vol = typeof state.front.volume === 'number' ? state.front.volume : (muted ? 0 : 100);
  const range = $('mb-volume');
  range.disabled = state.front.volume == null && state.front.muted == null;
  const busyVol = state.draggingVolume || performance.now() < state.volumeSettleUntil;
  if (!busyVol) range.value = String(vol);
  syncRangeFill(range);
  $('mb-vol-val').textContent = `${busyVol ? range.value : vol}%`;

  const pipBtn = $('mb-pip');
  const pipOn = Boolean(state.front.pip);
  pipBtn.hidden = state.front.pip == null;
  pipBtn.setAttribute('aria-pressed', pipOn ? 'true' : 'false');
  pipBtn.title = pipOn ? '화면 속 화면 끄기' : '화면 속 화면 (PiP)';
}

function renderTiles() {
  const winTile = $('mb-tile-window');
  const hidden = Boolean(state.windowHidden);
  winTile.classList.toggle('is-on', !hidden);
  setIcon($('mb-tile-window-icon'), hidden ? ICON.windowShow : ICON.windowHide);
  $('mb-tile-window-label').textContent = hidden ? 'CView 열기' : '창 숨기기';
  $('mb-tile-window-sub').textContent = hidden ? '메뉴 막대에 숨김' : '창 표시 중';

  const pool = state.loggedIn && state.following.length ? state.following : state.popular;
  const topCount = Math.min(4, pool.length);
  $('mb-tile-queue').disabled = topCount === 0;
  $('mb-tile-queue-sub').textContent = topCount > 0 ? `${state.loggedIn && state.following.length ? '팔로잉' : '인기'} ${topCount}채널` : '방송 없음';

  const notifyOn = state.general.notificationsEnabled !== false;
  const notifyTile = $('mb-tile-notify');
  notifyTile.setAttribute('aria-pressed', notifyOn ? 'true' : 'false');
  $('mb-tile-notify-sub').textContent = notifyOn ? '켜짐' : '꺼짐';

  const dark = resolvedTheme() === 'dark';
  const themeTile = $('mb-tile-theme');
  // [65차] 타일은 '다크 모드' 켬/끔이다(방송 알림 타일과 같은 켜짐·꺼짐) — 예전엔 이름이 '화면 테마'인데 다크일 때만 켜짐 색이라
  //   무엇이 켜진 것인지 알 수 없었고, 아이콘도 해·달로 바뀌어 켜짐 표시와 겹쳤다. 아이콘은 달 하나로 둔다.
  themeTile.setAttribute('aria-pressed', dark ? 'true' : 'false');
  setIcon($('mb-tile-theme-icon'), ICON.moon);
  // [64차] '시스템'을 따르는 중이면 그것도 — 누르면 시스템 따르기가 풀린다(설정 › 개요의 테마 선택은 시스템·다크·라이트 셋).
  const followsSystem = currentTheme() === 'system';
  $('mb-tile-theme-sub').textContent = `${dark ? '켜짐' : '꺼짐'}${followsSystem ? ' · 시스템' : ''}`;
  themeTile.title = followsSystem ? '시스템 설정을 따르는 중 — 누르면 다크 모드를 직접 켜고 끕니다' : '';

  const mlCount = state.multiIds.size;
  $('mb-tile-ml-sub').textContent = mlCount > 0 ? `${mlCount}패인 실행 중` : '무대 열기';
}

function renderTabs() {
  const isFol = state.tab === 'following';
  const tFol = $('mb-tab-following');
  const tPop = $('mb-tab-popular');
  tFol.classList.toggle('is-active', isFol);
  tFol.setAttribute('aria-selected', isFol ? 'true' : 'false');
  tFol.tabIndex = isFol ? 0 : -1;
  tPop.classList.toggle('is-active', !isFol);
  tPop.setAttribute('aria-selected', !isFol ? 'true' : 'false');
  tPop.tabIndex = isFol ? -1 : 0;
  $('mb-list').setAttribute('aria-labelledby', isFol ? 'mb-tab-following' : 'mb-tab-popular');
}

function itemHtml(item, { favorite = false, watching = false, inMulti = false } = {}) {
  const id = item.channelId || '';
  const name = item.channelName || '채널';
  const avatarUrl = safeUrl(item.channelImageUrl);
  const avatar = avatarUrl
    ? `<img class="mb-avatar" src="${esc(imageSrc(avatarUrl, 'avatar'))}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span class="mb-avatar-initial" aria-hidden="true">${esc(Array.from(name.trim())[0] || 'C')}</span>`;
  const viewers = item.viewerCountText || viewerCountLabel(item.viewerCount || 0);
  const cat = (item.categoryName || '').trim();
  const title = (item.liveTitle || '').trim() || '라이브 방송 중';
  // [63차] ★ 은 role=img 로 — 역할 없는 span 의 aria-label 은 무시돼 낭독기가 '검은 별'로 읽었다
  return `
    <div class="mb-item${watching ? ' is-watching' : ''}" data-channel-id="${esc(id)}">
      <button type="button" class="mb-item-main" data-item-act="watch" data-channel-id="${esc(id)}" title="${esc(`${name} — ${title}`)}"${watching ? ' aria-current="true"' : ''}>
        <span class="mb-avatar-wrap">${avatar}</span>
        <span class="mb-item-body">
          <span class="mb-item-row1">
            ${favorite ? '<span class="mb-fav" role="img" title="즐겨찾기" aria-label="즐겨찾기">★</span>' : ''}
            <span class="mb-item-name">${esc(name)}</span>${watching ? '<span class="sr-only">, 지금 시청 중</span>' : ''}
            <span class="mb-item-viewers">${esc(viewers)}</span>
          </span>
          <span class="mb-item-row2">
            ${cat ? `<span class="mb-item-cat">${esc(cat)}</span>` : ''}
            <span class="mb-item-title">${esc(title)}</span>
          </span>
        </span>
      </button>
      <div class="mb-item-actions">
        <button type="button" class="mb-act-btn${inMulti ? ' is-in-multi' : ''}" data-item-act="multi" data-channel-id="${esc(id)}" title="${inMulti ? '멀티라이브에서 보기' : '멀티라이브에 추가'}" aria-label="${esc(`${name} ${inMulti ? '멀티라이브에서 보기' : '멀티라이브에 추가'}`)}">
          ${inMulti ? ICON.check : ICON.plus}
        </button>
        <button type="button" class="mb-act-btn" data-item-act="chat" data-channel-id="${esc(id)}" title="독립 채팅 창 열기" aria-label="${esc(`${name} 채팅 창 열기`)}">
          ${ICON.chat}
        </button>
      </div>
    </div>`;
}

/** 목록 HTML — 지금 상태(탭·로그인·받는 중·검색어·즐겨찾기·시청 중·멀티라이브)로만 정해진다. */
function listHtml() {
  if (state.tab === 'following' && !state.loggedIn) {
    return `
      <div class="mb-empty">
        <strong>로그인이 필요합니다</strong>
        <span>네이버 계정으로 로그인하면 방송 중인 팔로잉과 즐겨찾기 채널을 바로 볼 수 있어요.</span>
        <div class="mb-empty-actions">
          <button type="button" class="mb-cta-btn primary" data-act="login">네이버 로그인</button>
          <button type="button" class="mb-cta-btn" data-act="switch-popular">인기 라이브 보기</button>
        </div>
      </div>`;
  }

  const source = state.tab === 'following' ? state.following : state.popular;
  if (state.loading && !source.length) {
    return '<div class="mb-empty"><span>방송 목록을 불러오는 중…</span></div>';
  }

  const items = filterLives(source, {
    query: state.query,
    favorites: state.favorites,
    prioritizeFavorites: state.tab === 'following',
  });

  if (!items.length) {
    if (state.query.trim()) {
      return '<div class="mb-empty"><strong>일치하는 방송이 없습니다</strong><span>다른 검색어로 찾아보세요.</span></div>';
    } else if (state.tab === 'following' && state.followingFailed) {
      // 받기 실패를 "방송 중인 팔로잉 채널이 없습니다"로 말하지 않는다(메인 창 팔로잉 화면과 같게).
      return '<div class="mb-empty"><strong>팔로잉 방송을 불러오지 못했습니다</strong><span>새로고침으로 다시 시도해 주세요.</span></div>';
    } else if (state.tab === 'following') {
      return `
        <div class="mb-empty">
          <strong>방송 중인 팔로잉 채널이 없습니다</strong>
          <span>인기 라이브 탭에서 지금 진행 중인 방송을 둘러보세요.</span>
          <div class="mb-empty-actions">
            <button type="button" class="mb-cta-btn" data-act="switch-popular">인기 라이브 보기</button>
          </div>
        </div>`;
    } else if (state.popularFailed) {
      return '<div class="mb-empty"><strong>방송 목록을 불러오지 못했습니다</strong><span>새로고침으로 다시 시도해 주세요.</span></div>';
    } else {
      return '<div class="mb-empty"><strong>지금 방송 중인 인기 라이브가 없습니다</strong><span>잠시 뒤 새로고침해 보세요.</span></div>';
    }
  }

  const watchingId = state.front?.nowPlaying?.channelId || '';
  if (state.tab === 'following' && !state.query.trim()) {
    const favs = items.filter((i) => state.favorites.has(i.channelId));
    const others = items.filter((i) => !state.favorites.has(i.channelId));
    const chunks = [];
    if (favs.length) {
      chunks.push(`<div class="mb-group-label">즐겨찾기 · ${favs.length}</div>`);
      for (const it of favs) {
        chunks.push(itemHtml(it, { favorite: true, watching: it.channelId === watchingId, inMulti: state.multiIds.has(it.channelId) }));
      }
    }
    if (others.length) {
      if (favs.length) chunks.push(`<div class="mb-group-label">팔로잉 · ${others.length}</div>`);
      for (const it of others) {
        chunks.push(itemHtml(it, { favorite: false, watching: it.channelId === watchingId, inMulti: state.multiIds.has(it.channelId) }));
      }
    }
    return chunks.join('');
  }

  return items
    .map((it) => itemHtml(it, {
      favorite: state.favorites.has(it.channelId),
      watching: it.channelId === watchingId,
      inMulti: state.multiIds.has(it.channelId),
    }))
    .join('');
}

// 마지막으로 쓴 목록 HTML — 같으면 다시 쓰지 않는다(34차). 팝오버는 트레이 상태(tray://state — 지금 재생 중·음소거·볼륨·창 숨김)와
// 멀티라이브 상태(multilive://state — 패인 시청자 수·상태가 바뀔 때마다, 재생 중이면 많게는 1초마다)를 받을 때마다 목록을 통째로
// 다시 썼다. 숨긴 팝오버도 같았다 — 채널 30개면 노드 수백 개와 아바타 그림을 새로 만들고, 깨진 아바타는 그때마다 다시 받았다.
let lastListHtml = null;

function renderList() {
  const listEl = $('mb-list');
  const html = listHtml();
  if (html === lastListHtml && listEl.childElementCount) return;
  keepFocus(listEl, () => {
    listEl.innerHTML = html;
    lastListHtml = html;
  });
}

function renderAll() {
  renderArrow();
  renderHeader();
  renderNowPlaying();
  renderTiles();
  renderTabs();
  renderList();
}

let refreshSeq = 0;
let inFlightRefresh = null;

async function refreshData({ force = false, spin = force } = {}) {
  if (!force && inFlightRefresh) {
    return inFlightRefresh;
  }
  if (!force && state.lastLoadedAt && Date.now() - state.lastLoadedAt < REFRESH_TTL_MS) {
    renderAll();
    if (state.loggedIn && state.open) {
      api.favoritesList().then((favs) => {
        if (!Array.isArray(favs)) return;
        state.favorites = new Set(favs.map((f) => f.channelId));
        if (state.open) renderList();
      }).catch(() => {});
    }
    return;
  }
  const seq = ++refreshSeq;
  state.loading = true;
  const refreshBtn = $('mb-refresh');
  // [55차 D] 회전은 사용자가 누른 새로고침만 — 인증 갱신은 캐시만 건너뛰고 돌지 않는다(spin:false)
  if (spin) {
    refreshBtn.classList.add('is-spinning');
    // (감사 CC) 도는 아이콘은 낭독기·모션 절약에 보이지 않는다 — 받는 중임을 aria-busy 로도 알린다(최신 요청이 끝나면 걷는다).
    refreshBtn.setAttribute('aria-busy', 'true');
  }
  renderList();
  // 기다리는 동안 네이티브 상태 이벤트(열림·닫힘)가 오면 이 조회 스냅샷은 그보다 옛것이다 — 적용하지 않는다(39차). 예전엔 닫힌 뒤
  // 늦게 도착한 조회가 open 을 다시 true 로 써, 닫힌 팝오버가 멀티라이브 상태마다 목록·타일을 다시 그렸다.
  const traySeq = trayEventSeq;
  const mlSeq = mlEventSeq;
  const lookSeq = appearanceSeq;
  const genSeq = generalSeq;
  const run = (async () => {
    try {
      // [42차 C-0120-02] 외관(테마·모션)은 설정 응답이 오는 대로 — 인기 방송 같은 목록 응답을 기다리지 않는다.
      const settingsP = api.settingsGet();
      settingsP.then((s) => {
        if (!s || lookSeq !== appearanceSeq) return; // 그사이 받은 외관 이벤트가 더 새 값이다(41차 M-02)
        if (s.appearance && s.appearance.theme) syncTheme(s.appearance.theme);
        applyMotion(s.appearance);
      }, () => {});
      const [authRes, snapRes, settingsRes, mlRes, popRes] = await Promise.allSettled([
        api.authStatus(true),
        api.trayGetState(),
        settingsP,
        api.multiLiveState(),
        api.popularLives(30, force),
      ]);
      if (seq !== refreshSeq) return;
      let followingOk = true;
      if (snapRes.status === 'fulfilled' && snapRes.value && traySeq === trayEventSeq) {
        applySnapshot(snapRes.value, { render: false, trustAuth: authRes.status !== 'fulfilled' });
      }
      if (authRes.status === 'fulfilled' && authRes.value && typeof authRes.value.loggedIn === 'boolean') {
        state.loggedIn = authRes.value.loggedIn;
      }
      if (settingsRes.status === 'fulfilled' && settingsRes.value) {
        const s = settingsRes.value;
        if (s.general && genSeq === generalSeq) state.general = s.general;
        // 외관은 위 settingsP.then 이 응답 즉시 맞췄다(늦은 응답이 새 외관 이벤트를 덮지 않게 순번도 거기서 본다).
      }
      if (mlRes.status === 'fulfilled' && mlRes.value && mlSeq === mlEventSeq) {
        state.multiIds = new Set((mlRes.value.sessions || []).map((x) => x.channelId).filter(Boolean));
      }
      if (popRes.status === 'fulfilled' && Array.isArray(popRes.value)) {
        state.popular = popRes.value;
      }
      state.popularFailed = !(popRes.status === 'fulfilled' && Array.isArray(popRes.value));
      if (state.loggedIn && !state.open) {
        // 그사이 닫혔으면 둘째 묶음(팔로잉·즐겨찾기)은 받지 않는다(40차) — 다시 열 때 받는다('방금 받음'으로 치지 않는다).
        followingOk = false;
      } else if (state.loggedIn) {
        const [folRes, favRes] = await Promise.allSettled([
          api.followingLives(force),
          api.favoritesList(),
        ]);
        if (seq !== refreshSeq) return;
        followingOk = folRes.status === 'fulfilled' && Array.isArray(folRes.value);
        if (followingOk) state.following = folRes.value;
        state.followingFailed = !followingOk;
        if (favRes.status === 'fulfilled' && Array.isArray(favRes.value)) {
          state.favorites = new Set(favRes.value.map((f) => f.channelId));
        }
      } else {
        state.following = [];
        state.favorites = new Set();
        state.followingFailed = false;
      }
      // 받지 못한 목록이 있으면 '방금 받음'으로 치지 않는다 — 30초 안에 다시 열어도 다시 받는다.
      const popularOk = popRes.status === 'fulfilled' && Array.isArray(popRes.value);
      state.lastLoadedAt = followingOk && popularOk ? Date.now() : 0;
    } finally {
      if (seq === refreshSeq) {
        state.loading = false;
        refreshBtn.classList.remove('is-spinning');
        refreshBtn.removeAttribute('aria-busy'); // (감사 CC)
        inFlightRefresh = null;
        renderAll();
      }
    }
  })();
  inFlightRefresh = run;
  return run;
}

/** 인증 이벤트 직후 새로고침 — 트레이 스냅샷이 아직 직전 주기 값이어도 방금 받은 로그인 상태를 지킨다. */
async function refreshDataForAuth(expectedLoggedIn) {
  // 인증 이벤트 세대 — 기다리는 동안 로그아웃·로그인이 또 오면 이 결과(옛 로그인 상태·팔로잉)는 버린다(40차). 예전엔 늦게 끝난
  // 로그인 갱신이 로그아웃 뒤에 로그인 표시를 되살리고 팔로잉을 다시 받았다.
  const gen = authEventSeq;
  await refreshData({ force: true, spin: false });
  if (gen !== authEventSeq) return;
  if (state.loggedIn !== expectedLoggedIn) {
    state.loggedIn = expectedLoggedIn;
    if (expectedLoggedIn) {
      const [folRes, favRes] = await Promise.allSettled([
        api.followingLives(true),
        api.favoritesList(),
      ]);
      if (gen !== authEventSeq) return;
      if (folRes.status === 'fulfilled' && Array.isArray(folRes.value)) state.following = folRes.value;
      if (favRes.status === 'fulfilled' && Array.isArray(favRes.value)) {
        state.favorites = new Set(favRes.value.map((f) => f.channelId));
      }
    } else {
      state.following = [];
      state.favorites = new Set();
    }
    renderAll();
  }
}

let trayEventSeq = 0;
let authEventSeq = 0;
let mlEventSeq = 0;
let appearanceSeq = 0; // 외관(테마·모션) 이벤트 순번 — refreshData 의 늦은 설정 응답이 덮어쓰지 않게
let generalSeq = 0; // 일반 설정(방송 알림) 순번 — 토글 직후 늦은 설정 응답이 옛 값으로 덮어쓰지 않게
/** 멀티라이브 상태 구독 해제 약속 — 열려 있는 동안만 듣는다. */
let mlUnlisten = null;

function onMultiLiveState(st) {
  if (!st || !Array.isArray(st.sessions)) return;
  mlEventSeq += 1;
  state.multiIds = new Set(st.sessions.map((x) => x.channelId).filter(Boolean));
  if (state.open) {
    renderTiles();
    renderList();
  }
}

/**
 * 멀티라이브 상태('추가됨' 표시)는 팝오버가 열려 있는 동안만 듣는다(39차) — 닫힌 팝오버는 웹뷰를 숨길 뿐이라, 예전엔 멀티라이브를
 * 보는 내내 상태 이벤트(초마다 오기도 한다)를 받아 그때마다 숨은 웹뷰가 깨어나 전체 상태를 풀고 집합을 새로 만들었다.
 * 다시 열면 지금 상태를 한 번 받아 맞춘다(닫힌 동안 더하고 뺀 패인).
 */
function syncMultiLiveListen({ fetch = true } = {}) {
  if (state.open && !mlUnlisten) {
    mlUnlisten = listen(Events.multiLiveState, onMultiLiveState);
    if (!fetch) return;
    const seq = mlEventSeq;
    api.multiLiveState().then((st) => { if (seq === mlEventSeq) onMultiLiveState(st); }).catch(() => {});
  } else if (!state.open && mlUnlisten) {
    const off = mlUnlisten;
    mlUnlisten = null;
    off.then((fn) => fn && fn()).catch(() => {});
  }
}

function applySnapshot(snap, { render = true, trustAuth = true } = {}) {
  if (!snap) return;
  const wasLoggedIn = state.loggedIn;
  const becameOpen = !state.open && Boolean(snap.open);
  state.open = Boolean(snap.open);
  // [55차 D] 닫힌 팝오버에서는 새로고침 회전을 멈춘다(menubar.css) — 요청·aria-busy 는 그대로라 다시 열면 이어 돈다
  document.documentElement.toggleAttribute('data-mb-closed', !state.open);
  syncMultiLiveListen();
  if (trustAuth) state.loggedIn = Boolean(snap.loggedIn);
  state.windowHidden = Boolean(snap.windowHidden);
  if (typeof snap.arrowX === 'number') state.arrowX = snap.arrowX;
  if (snap.front) state.front = snap.front;
  // 닫힌 팝오버는 상태 이벤트(재생·볼륨·창 숨김)마다 목록 HTML 을 다시 만들지 않는다(40차) — 다시 열면(becameOpen) 아래
  // refreshData 가 그린다(받은 지 얼마 안 됐으면 바로 renderAll).
  if (render && state.open) renderAll();
  if (becameOpen || (trustAuth && wasLoggedIn !== state.loggedIn)) {
    refreshData({ force: false });
  }
}

/**
 * [68차] 낙관적으로 바꾼 단추를 잠시 뒤 실제 상태로 맞춘다 — tray_control 은 요청을 메인 창에 넘기기만 해서, 바꿀 플레이어가 없거나
 * 멀티라이브가 꽉 차 아무것도 바뀌지 않으면 상태 이벤트도 오지 않아, 누른 모양(일시정지·음소거·PiP·'✓')이 팝오버를 다시 열 때까지 남았다.
 */
let reconcileTimer = 0;
function reconcileSoon() {
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(async () => {
    if (!state.open) return;
    const traySeq = trayEventSeq;
    const mlSeq = mlEventSeq;
    const [snapRes, mlRes] = await Promise.allSettled([api.trayGetState(), api.multiLiveState()]);
    if (!state.open) return;
    if (mlRes.status === 'fulfilled' && mlRes.value && mlSeq === mlEventSeq) {
      state.multiIds = new Set((mlRes.value.sessions || []).map((x) => x.channelId).filter(Boolean));
    }
    if (snapRes.status === 'fulfilled' && snapRes.value && traySeq === trayEventSeq) applySnapshot(snapRes.value);
    else renderAll();
  }, 1200);
}

async function runAction(act) {
  switch (act) {
    case 'open-home':
      await api.trayControl({ kind: 'open-route', route: 'home', params: {} });
      break;
    case 'refresh':
      await refreshData({ force: true });
      break;
    case 'settings':
      await api.trayControl({ kind: 'open-route', route: 'settings', params: {} });
      break;
    case 'show-main':
      await api.trayControl({ kind: 'show-main' });
      break;
    case 'toggle-window':
      await api.trayControl({ kind: 'toggle-window' });
      break;
    case 'play-pause':
      state.front = { ...state.front, paused: !state.front.paused };
      renderNowPlaying();
      await api.trayControl({ kind: 'play-pause' }).finally(reconcileSoon);
      break;
    case 'mute':
      state.front = { ...state.front, muted: !state.front.muted };
      renderNowPlaying();
      await api.trayControl({ kind: 'mute' }).finally(reconcileSoon);
      break;
    case 'pip':
      state.front = { ...state.front, pip: !state.front.pip };
      renderNowPlaying();
      await api.trayControl({ kind: 'pip' }).finally(reconcileSoon);
      break;
    case 'queue-top4': {
      const pool = state.loggedIn && state.following.length ? state.following : state.popular;
      const ids = [...pool]
        .sort((a, b) => (b.viewerCount || 0) - (a.viewerCount || 0))
        .slice(0, 4)
        .map((l) => l.channelId)
        .filter(Boolean);
      if (ids.length) await api.trayControl({ kind: 'queue-multi', channelIds: ids });
      break;
    }
    case 'random-live': {
      const poolNow = () => (state.loggedIn && state.following.length ? state.following : state.popular);
      let pool = poolNow();
      if (!pool.length) {
        // [65차] 목록이 비었으면 받은 뒤 바로 고른다 — 예전엔 새로고침만 하고 끝나 '바로 재생' 타일을 한 번 더 눌러야 했다
        await refreshData({ force: true });
        pool = poolNow();
        if (!pool.length) return;
      }
      const pick = pool[Math.floor(Math.random() * pool.length)];
      if (pick?.channelId) await api.trayControl({ kind: 'open-live', channelId: pick.channelId });
      break;
    }
    case 'toggle-notify': {
      generalSeq += 1;
      const mySeq = generalSeq;
      const before = state.general;
      const next = before.notificationsEnabled === false;
      state.general = { ...before, notificationsEnabled: next };
      renderTiles();
      try {
        const updated = await api.settingsUpdate('general', { notificationsEnabled: next });
        if (updated?.general && mySeq === generalSeq) state.general = updated.general;
      } catch {
        // 저장하지 못했으면 타일을 되돌린다 — 예전엔 실패를 삼켜 타일은 '켜짐/꺼짐'이 바뀐 채 설정은 그대로였다.
        // (그사이 다른 곳에서 바뀐 값이 들어왔으면 그것을 둔다.)
        if (mySeq === generalSeq && state.general.notificationsEnabled === next) state.general = { ...state.general, notificationsEnabled: before.notificationsEnabled };
      }
      renderTiles();
      break;
    }
    case 'toggle-theme': {
      const next = resolvedTheme() === 'dark' ? 'light' : 'dark';
      await setTheme(next);
      renderTiles();
      break;
    }
    case 'open-multilive':
      await api.trayControl({ kind: 'open-multilive' });
      break;
    case 'open-multichat':
      await api.trayControl({ kind: 'open-route', route: 'multichat', params: {} });
      break;
    case 'open-library':
      await api.trayControl({ kind: 'open-route', route: 'library', params: {} });
      break;
    case 'open-stats':
      await api.trayControl({ kind: 'open-route', route: 'home', params: { view: 'report' } });
      break;
    case 'check-update':
      await api.trayControl({ kind: 'check-update' });
      break;
    case 'login':
      await api.trayControl({ kind: 'login' });
      break;
    case 'switch-popular':
      switchTab('popular');
      // 누른 단추는 목록과 함께 사라진다 — 초점을 새 탭에 둔다(40차, 예전엔 문서 처음으로 떨어졌다).
      if (!document.activeElement || document.activeElement === document.body) $('mb-tab-popular')?.focus();
      break;
    case 'quit':
      await api.trayControl({ kind: 'quit' });
      break;
    default:
      break;
  }
}

function switchTab(tab) {
  if (tab !== 'following' && tab !== 'popular') return;
  const changed = state.tab !== tab;
  state.tab = tab;
  renderTabs();
  renderList();
  if (changed) $('mb-list').scrollTop = 0;
}

function bindEvents() {
  document.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      switchTab(tabBtn.dataset.tab);
      return;
    }
    const itemBtn = e.target.closest('[data-item-act]');
    if (itemBtn) {
      const channelId = itemBtn.dataset.channelId;
      if (!channelId) return;
      const act = itemBtn.dataset.itemAct;
      if (act === 'watch') {
        api.trayControl({ kind: 'open-live', channelId }).catch(() => {});
      } else if (act === 'multi') {
        if (state.multiIds.has(channelId)) {
          api.trayControl({ kind: 'open-multilive' }).catch(() => {});
        } else {
          state.multiIds.add(channelId);
          renderTiles();
          renderList();
          api.trayControl({ kind: 'add-multilive', channelId }).catch(() => {}).finally(reconcileSoon);
        }
      } else if (act === 'chat') {
        api.trayControl({ kind: 'open-chat-window', channelId }).catch(() => {});
      }
      return;
    }
    const actBtn = e.target.closest('[data-act]');
    if (actBtn && !actBtn.disabled) {
      runAction(actBtn.dataset.act).catch(() => {});
    }
  });

  // 아바타·미니 썸네일 이미지 실패 시 이니셜 폴백
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    if (img.classList.contains('mb-avatar')) {
      const row = img.closest('.mb-item');
      const name = row?.querySelector('.mb-item-name')?.textContent || 'C';
      const span = document.createElement('span');
      span.className = 'mb-avatar-initial';
      span.setAttribute('aria-hidden', 'true');
      span.textContent = Array.from(name.trim())[0] || 'C';
      img.replaceWith(span);
    } else if (img.closest('#mb-now-thumb')) {
      const name = $('mb-now-channel')?.textContent || 'C';
      const span = document.createElement('span');
      span.className = 'mb-now-fallback';
      span.setAttribute('aria-hidden', 'true');
      span.textContent = (Array.from(name.trim())[0] || 'C').toUpperCase();
      img.replaceWith(span);
    }
  }, true);

  // 볼륨 슬라이더 실시간 반영(스와이프·키보드 화살표 중 재렌더 덮어쓰기 방지)
  const vol = $('mb-volume');
  let volTimer = 0;
  const sendVol = (value) => {
    clearTimeout(volTimer);
    volTimer = setTimeout(() => {
      api.trayControl({ kind: 'volume', value }).catch(() => {});
    }, 35);
  };
  vol.addEventListener('pointerdown', () => { state.draggingVolume = true; });
  window.addEventListener('pointerup', () => { state.draggingVolume = false; });
  window.addEventListener('pointercancel', () => { state.draggingVolume = false; });
  vol.addEventListener('input', () => {
    state.volumeSettleUntil = performance.now() + 450;
    const v = Number(vol.value) || 0;
    $('mb-vol-val').textContent = `${v}%`;
    sendVol(v);
  });

  // 검색 필터
  const search = $('mb-search');
  const clearBtn = $('mb-search-clear');
  const syncSearch = () => {
    state.query = search.value;
    clearBtn.hidden = !state.query;
    renderList();
  };
  search.addEventListener('input', syncSearch);
  clearBtn.addEventListener('click', () => {
    search.value = '';
    syncSearch();
    search.focus();
  });

  // 키보드 내비게이션: Esc(검색 지우기 → 팝오버 닫기), / 또는 ⌘F(검색 초점), ⌘R(새로고침), ⌘,(설정), ↑/↓(채널 이동)
  document.addEventListener('keydown', (e) => {
    const inInput = e.target === search;
    // 검색란에서 한글을 조합하는 동안의 키(Esc·↑/↓·Enter)는 입력기 몫이다(39차) — 예전엔 조합 중 ↓ 가 첫 채널로 초점을 옮기고
    // Esc 가 검색어를 지우거나 팝오버를 닫았다. 막지 않고(preventDefault 없이) 입력기에 넘긴다.
    if (inInput && imeComposing(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (search.value) {
        search.value = '';
        syncSearch();
        return;
      }
      api.trayPopoverClose().catch(() => {});
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      refreshData({ force: true });
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === ',') {
      e.preventDefault();
      runAction('settings');
      return;
    }
    if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') || (!inInput && e.key === '/')) {
      e.preventDefault();
      search.focus();
      search.select();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const mains = [...document.querySelectorAll('.mb-list .mb-item-main')];
      if (!mains.length) return;
      // 줄 끝 단추(멀티라이브·채팅 창)에 있어도 그 줄에서 위아래로 — 예전엔 보기 단추에서만 움직여 '+' 를 누른 뒤 ↑/↓ 가 듣지 않았다.
      const row = document.activeElement?.closest?.('.mb-list .mb-item');
      const idx = mains.indexOf(row ? row.querySelector('.mb-item-main') : document.activeElement);
      if (inInput && e.key === 'ArrowDown') {
        e.preventDefault();
        mains[0].focus();
      } else if (idx >= 0) {
        e.preventDefault();
        const next = e.key === 'ArrowDown' ? Math.min(mains.length - 1, idx + 1) : idx - 1;
        if (next < 0) search.focus();
        else mains[next].focus();
      }
    }
  });

  // 탭 좌우·처음·끝 화살표 전환(WAI-ARIA Tabs 패턴)
  document.querySelector('.mb-tabs').addEventListener('keydown', (e) => {
    let next = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      next = state.tab === 'following' ? 'popular' : 'following';
    } else if (e.key === 'Home') {
      next = 'following';
    } else if (e.key === 'End') {
      next = 'popular';
    }
    if (!next) return;
    e.preventDefault();
    switchTab(next);
    $(`mb-tab-${next}`)?.focus();
  });

  onThemeChange(() => renderTiles());
}

async function init() {
  installUiHealth();
  bindEvents();
  listenHere(Events.trayState, (snap) => { trayEventSeq += 1; applySnapshot(snap); });
  listen(Events.authChanged, (auth) => {
    const loggedIn = Boolean(auth && auth.loggedIn);
    authEventSeq += 1;
    if (loggedIn !== state.loggedIn) {
      state.loggedIn = loggedIn;
      state.lastLoadedAt = 0;
      // [65차] 앞 계정의 팔로잉·즐겨찾기는 열림 여부와 관계없이 버린다 — 닫힌 동안 계정이 바뀌면 다시 연 첫 화면이 새 응답이 올
      //   때까지 앞 계정 목록·★·'팔로잉 방송 중 N'을 보였고, 그 사이 'TOP 4 멀티'·'무작위 방송'이 앞 계정 목록으로 돌았다.
      state.following = [];
      state.favorites = new Set();
      state.followingFailed = false;
      if (state.open) refreshDataForAuth(loggedIn);
    }
  });
  listen(Events.appearanceChanged, (a) => {
    appearanceSeq += 1;
    if (a && a.theme) syncTheme(a.theme);
    applyMotion(a);
    renderTiles();
  });
  listen(Events.generalChanged, (g) => {
    if (g) {
      generalSeq += 1;
      state.general = g;
      renderTiles();
    }
  });
  syncMultiLiveListen({ fetch: false }); // 첫 상태는 아래 refreshData 가 받는다
  await refreshData({ force: false });
}

init().catch((e) => console.error('메뉴 막대 팝오버 초기화 실패', e));
