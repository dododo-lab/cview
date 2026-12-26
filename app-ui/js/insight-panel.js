// 오른쪽 인사이트 패널 — 원본 DiscoveryInsightRail(인기·카테고리)·FollowingLiveInsightRail(팔로잉)을 옮기고,
// 나머지 메뉴(검색·멀티채팅·보관함·통계·설정)는 앱이 이미 가진 데이터로 화면에 맞는 요약을 보여 준다.
// 홈에는 두지 않는다(2026-12-25 홈 개편) — 오늘·연속·7일 시청은 홈 '나의 시청' 카드(home-parts.js recapHtml)로 옮겼고, 많이 보는
// 팔로잉·뜨는 카테고리는 홈 본문의 모자이크·칩과 같은 내용이 되풀이됐다. 홈은 그만큼 넓은 폭을 쓴다.
// 라이브(시청)·멀티라이브에서는 숨긴다. 접기 상태는 기억하고, 좁은 창에서는 자동으로 숨긴다(CSS).
import { api, listen, Events } from './api.js';
import { CHANNEL_SOCIAL_EVENT } from './channel-actions.js';
import { esc, safeUrl, imageSrc } from './dom.js';
import { viewerCountLabel, keepListFocus, friendlyError } from './cards.js';
import { categoryGroups } from './pages.js';
import { swapContent } from './motion.js';
import { verifiedBadge } from './verified-badge.js';
// [64차] 용량 표기는 통계·다운로드 탭과 같은 함수로 — 예전엔 이 패널만 따로 써서 같은 받은 파일 합계가 다운로드 탭 '512 MB'·
//   패널 '512.0 MB'로, 15GB 는 '15 GB'·'15.0 GB'로 달랐다.
import { bytesText } from './stats.js';
import { visibleInterval } from './visible-interval.js';

const COLLAPSE_KEY = 'cview.insights.collapsed';
const REFRESH_MS = 60000;
// 좁은 창(1240px 이하)에서는 CSS(app.css)가 패널을 숨긴다 — 그때는 불러오지 않고, 넓어지면 그때 채운다.
const WIDE = window.matchMedia('(min-width: 1241px)');
const CACHE_MS = 45000;
export const INSIGHT_ROUTES = new Set(['following', 'popular', 'categories', 'search', 'multichat', 'library', 'stats', 'settings']);

const ICON = {
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/></svg>',
  flame: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12.5 2.5c.6 3.4 5 5.6 5 10.6a5.5 5.5 0 0 1-11 0c0-2.4 1.1-4 2.4-5.2.3 1.7 1.1 2.8 2.2 3.4-.1-3.4-.2-6.2 1.4-8.8Z"/></svg>',
  grid: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="8" height="8" rx="2.5"/><rect x="13" y="3" width="8" height="8" rx="2.5" opacity=".6"/><rect x="3" y="13" width="8" height="8" rx="2.5" opacity=".6"/><rect x="13" y="13" width="8" height="8" rx="2.5"/></svg>',
  people: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm7.5 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM2.5 19c0-3 2.9-5.5 6.5-5.5s6.5 2.5 6.5 5.5v1h-13v-1Zm14.5 1v-1c0-1.7-.6-3.2-1.6-4.4.4-.1.7-.1 1.1-.1 3 0 5.5 2 5.5 4.5v1h-5Z"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.3 4.6 13a4.8 4.8 0 0 1 6.8-6.8l.6.6.6-.6A4.8 4.8 0 0 1 19.4 13L12 20.3Z"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7.5 12 4l8 3.5v9L12 20l-8-3.5z"/><path d="M4 7.5 12 11l8-3.5M12 11v9"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
  insight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
};

// ── 데이터(짧게 캐시) ─────────────────────────────
const cache = new Map();
// 비운 횟수 — 비우기 전에 시작한 조회가 끝나 비운 캐시를 다시 채우지 않게 한다(앞 계정 팔로잉 요약이 45초 남았다, 40차 T-X10).
let cacheGen = 0;
async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const gen = cacheGen;
  const value = await fn();
  if (gen === cacheGen) cache.set(key, { at: Date.now(), value });
  return value;
}
const clearCache = () => { cacheGen += 1; cache.clear(); };
// 팔로우가 바뀌거나 로그인이 바뀌면 비운다 — 예전엔 팔로우 직후 45초 동안 옛 목록이, 계정을 바꾸면 앞 계정의 팔로잉이 보였다.
if (typeof window !== 'undefined') window.addEventListener(CHANNEL_SOCIAL_EVENT, clearCache);
listen(Events.authChanged, clearCache);
if (typeof window !== 'undefined') window.addEventListener('cview:recent-cleared', clearCache);
const safe = async (p, fallback) => { try { return await p; } catch { return fallback; } };
// 받기 실패 표시 — 로그아웃(null)과 구분한다. 로그인한 사용자에게 "로그인하면 …"이라고 말하지 않는다.
const FAILED = Symbol('failed');
/** 주 데이터를 받지 못한 인사이트 — html 은 처음 채울 때 그릴 실패 모양. 이미 보이는 내용이 있으면 InsightPanel.load 가 그대로 둔다. */
class InsightFailed extends Error {
  constructor(html) { super('insight data failed'); this.html = html; }
}

// ── 순수 계산(원본 PopularInsights / FollowingInsights 규칙) ─────
/** 라이브 목록 요약 — 개수·총/평균 시청자·카테고리 수. 순수 함수. */
export function liveSummary(lives) {
  const viewerTotal = lives.reduce((a, l) => a + (l.viewerCount || 0), 0);
  const cats = new Set(lives.map((l) => l.categoryName).filter(Boolean));
  return { liveCount: lives.length, viewerTotal, average: lives.length ? Math.round(viewerTotal / lives.length) : 0, categoryCount: cats.size };
}

// [61차] 시작 시각이 조금 미래인 것(이 PC 시계가 서버보다 늦음 — 몇 분 어긋난 Windows PC)도 담는다. 예전엔 `now >= 시작`으로
//   걸러 가장 막 시작한 방송이 시계 차이만큼 '막 시작한 라이브'에서 빠졌다(글은 agoText 가 '방금 시작'으로 쓴다).
const FRESH_SKEW_MS = 10 * 60 * 1000;
/** 막 시작한 방송(최근 순, 기본 3시간 안). 순수 함수. */
export function freshLives(lives, now = Date.now(), withinMs = 3 * 3600 * 1000, limit = 4) {
  return lives
    .filter((l) => l.openDate && now - Date.parse(l.openDate) < withinMs && Date.parse(l.openDate) - now < FRESH_SKEW_MS)
    .sort((a, b) => Date.parse(b.openDate) - Date.parse(a.openDate))
    .slice(0, limit);
}

/** 시청 규모 구간(1천 미만·1천~1만·1만 이상). 순수 함수. */
export function viewerBuckets(lives) {
  const b = [['1만 이상', 0], ['1천~1만', 0], ['1천 미만', 0]];
  for (const l of lives) {
    const v = l.viewerCount || 0;
    b[v >= 10000 ? 0 : v >= 1000 ? 1 : 2][1] += 1;
  }
  return b;
}

// 0 인 단위는 빼고 1분 안은 초·'방금' — 예전엔 45초 시청이 '0분', 2시간이 '2시간 0분', 막 시작한 방송이 '0분 전 시작'이었다
// (통계 화면 stats.js durationText 와 같은 규칙).
function agoText(iso, now = Date.now()) {
  const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
  if (m < 1) return '방금 시작';
  if (m < 60) return `${m}분 전 시작`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}시간 ${m % 60}분 전 시작` : `${h}시간 전 시작`;
}

function durationText(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return m ? `${h}시간 ${m}분` : `${h}시간`;
  if (m) return `${m}분`;
  return `${s}초`;
}


// ── 그리기 조각 ─────────────────────────────
const header = (title, subtitle) => `<div class="ip-head"><span class="ip-head-icon">${ICON.insight}</span><div class="ip-head-text"><strong>${esc(title)}</strong><small>${esc(subtitle)}</small></div></div>`;
const tiles = (items) => `<div class="ip-tiles">${items.map(([v, l]) => `<div class="ip-tile"><strong>${esc(v)}</strong><span>${esc(l)}</span></div>`).join('')}</div>`;
const section = (icon, title, body) => (body ? `<section class="ip-section"><h2><span class="ip-sec-icon">${ICON[icon] || ''}</span>${esc(title)}</h2>${body}</section>` : '');
function bars(items, fmt = viewerCountLabel) { // [63차] 기본(fmt 없음)은 카테고리 시청자 합 — 정확한 숫자
  if (!items.length) return '';
  const max = Math.max(...items.map((x) => x.value), 1);
  // 눌러서 채널·카테고리로 가는 막대는 단추로 감싼다 — li 만으론 키보드로 닿지 않았다(감사 UX-H10). 클릭은 onClick 이 closest 로 받는다.
  return `<ol class="ip-bars">${items.map((x) => {
    const inner = `<span class="ip-bar-row"><span class="ip-bar-name ellipsis" title="${esc(x.name)}">${esc(x.name)}</span><span class="ip-bar-val">${esc(fmt(x.value))}</span></span><span class="ip-track"><span class="ip-fill" style="width:${((x.value / max) * 100).toFixed(1)}%"></span></span>`;
    const link = x.channelId || x.category;
    // [69차] 이동 표시는 단추에 — li 에 있으면 1분 새로고침의 초점 되돌리기(focusSelector)가 단추를 찾지 못해 초점이 문서 처음으로 떨어졌다
    return `<li>${link ? `<button type="button" class="ip-bar-btn"${x.channelId ? ` data-ip-channel="${esc(x.channelId)}"` : ''}${x.category ? ` data-ip-category="${esc(x.category)}"` : ''}>${inner}</button>` : inner}</li>`;
  }).join('')}</ol>`;
}
// [64차] open — 방송 중이 아닐 수 있는 채널 줄(보관함 '최근 본 채널')은 재생 대신 채널 화면을 연다. 예전엔 모두 data-ip-play 라
//   꺼진 채널을 누르면 재생을 시도해 실패만 알렸다(명령 팔레트·사이드바는 방송 중이 아니면 채널 화면으로 간다).
function liveRows(lives, meta, { open = false } = {}) {
  if (!lives.length) return '';
  return `<div class="ip-lives">${lives.map((l) => {
    const a = safeUrl(l.channelImageUrl);
    return `<button class="ip-live" ${open ? 'data-ip-channel' : 'data-ip-play'}="${esc(l.channelId)}" title="${esc(l.liveTitle || '')}">${a ? `<img loading="lazy" decoding="async" class="avatar" src="${esc(imageSrc(a, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="avatar"></span>'}<span class="ip-live-text"><b class="ellipsis" title="${esc(l.channelName)}">${esc(l.channelName)}${verifiedBadge(l, 'sm')}</b><small class="ellipsis">${esc(meta(l))}</small></span></button>`;
  }).join('')}</div>`;
}
function columns(values, labels) {
  const max = Math.max(...values, 1);
  return `<div class="ip-cols">${values.map((v, i) => `<div class="ip-col${i === values.length - 1 ? ' now' : ''}" title="${esc(labels[i])} · ${esc(durationText(v))}"><span style="height:${Math.max(v > 0 ? 6 : 2, (v / max) * 100).toFixed(1)}%"></span><small>${esc(labels[i])}</small></div>`).join('')}</div>`;
}
const empty = (text) => `<div class="ip-empty">${esc(text)}</div>`;
/** [69차] 불러오기 실패 — 다른 화면의 오류처럼 '다시 시도'(예전엔 '잠시 뒤 다시 열어 주세요'만). */
const failed = (text) => `<div class="ip-empty">${esc(text)}<div><button type="button" class="btn sm" data-ip-retry>다시 시도</button></div></div>`;
const rows = (pairs) => `<dl class="ip-kv">${pairs.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`;

/** 보관함에서 지금 보는 탭(LibraryPage 가 data-lib-tab 에 적어 둔다). */
const libraryTab = () => document.querySelector('[data-page="library"]')?.dataset.libTab || '';
/** 시각 → 밀리초. favorites_list 의 lastWatched 는 Unix 밀리초 숫자, 다른 곳은 ISO 문자열일 수 있다. */
const toMs = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v ? Date.parse(v) : NaN);

/**
 * 보관함 정리 제안 — 개요 탭 옆 패널. 개수·최근 항목은 개요 카드가 이미 보여 주므로 겹치지 않게,
 * 다 본 이어 보기·오래 안 본 즐겨찾기·파일이 사라진(또는 실패한) 다운로드처럼 손볼 것만 모은다. 순수 함수.
 */
export function tidySuggestions({ cont = [], favorites = [], downloads = { history: [] } } = {}, now = Date.now()) {
  const DAY = 86400000;
  const done = cont.filter((x) => x.duration > 0 && (x.position || 0) / x.duration >= 0.9);
  const stale = favorites.filter((c) => { const t = toMs(c.lastWatched); return !Number.isFinite(t) || now - t >= 30 * DAY; });
  const history = Array.isArray(downloads?.history) ? downloads.history : [];
  const missing = history.filter((h) => h.completed && h.fileStatus === 'missing');
  const failed = history.filter((h) => !h.completed);
  return { done, stale, missing, failed, total: done.length + stale.length + missing.length + failed.length };
}

async function libraryTidy() {
  const got = await Promise.all([safe(api.vodContinueList(40), FAILED), safe(api.favoritesList(), FAILED), safe(api.downloadList(), FAILED)]);
  // 못 읽은 것을 '정리할 항목이 없습니다'로 말하지 않는다
  if (got.includes(FAILED)) throw new InsightFailed(header('보관함 정리', '보관함을 다 읽지 못했습니다') + failed('잠시 뒤 다시 시도해 주세요'));
  const [cont, favorites, downloads] = got;
  const t = tidySuggestions({ cont, favorites, downloads });
  const list = (items, name, value) => rows(items.slice(0, 4).map((x) => [name(x), value(x)]))
    + (items.length > 4 ? `<small class="ip-more">외 ${items.length - 4}개</small>` : '');
  const ago = (c) => { const d = toMs(c.lastWatched); return Number.isFinite(d) ? `${Math.floor((Date.now() - d) / 86400000)}일 전` : '안 봄'; };
  return header('보관함 정리', t.total ? `손볼 만한 항목 ${t.total}개` : '정리할 항목이 없습니다')
    + (t.total ? '' : empty('다 본 영상·오래 안 본 채널·사라진 파일이 생기면 여기서 알려 드립니다'))
    + section('clock', '다 본 이어 보기', t.done.length ? list(t.done, (x) => x.title || '제목 없음', (x) => `${Math.round(((x.position || 0) / x.duration) * 100)}%`) : '')
    + section('heart', '30일 넘게 안 본 즐겨찾기', t.stale.length ? list(t.stale, (c) => c.channelName || c.channelId, ago) : '')
    + section('box', '확인이 필요한 다운로드', t.missing.length || t.failed.length ? rows([
      ...(t.missing.length ? [['파일 없음', `${t.missing.length}개`]] : []),
      ...(t.failed.length ? [['실패', `${t.failed.length}개`]] : [])]) : '');
}

// ── 메뉴별 내용 ─────────────────────────────
const popular = () => cached('popular', () => api.popularLives(50, false));
const following = (isLoggedIn) => (isLoggedIn() ? cached('following', () => api.followingLives(false)) : Promise.resolve(null));
const overview = () => cached('overview', () => api.insightsOverview());

function popularRail(lives, title = '실시간 인사이트') {
  const s = liveSummary(lives);
  const cats = categoryGroups(lives).slice(0, 6).map((c) => ({ name: c.name, value: c.viewers, category: c.name }));
  return header(title, s.liveCount ? `불러온 라이브 ${s.liveCount}개 기준` : '지금 방송 중인 인기 라이브가 없습니다')
    + (s.liveCount ? tiles([[String(s.liveCount), '라이브'], [viewerCountLabel(s.viewerTotal), '총 시청자'], [viewerCountLabel(s.average), '평균 시청자'], [String(s.categoryCount), '카테고리']]) : '')
    + section('flame', '지금 가장 많이 보는 라이브', liveRows([...lives].sort((a, b) => b.viewerCount - a.viewerCount).slice(0, 4), (l) => `${l.categoryName || '기타'} · ${l.viewerCountText}명`))
    + section('grid', '인기 카테고리', bars(cats))
    + section('spark', '막 시작한 라이브', liveRows(freshLives(lives), (l) => agoText(l.openDate)));
}

const PROVIDERS = {
  async following({ isLoggedIn }) {
    const lives = await safe(following(isLoggedIn), FAILED);
    if (lives === FAILED) throw new InsightFailed(header('팔로잉 인사이트', '팔로잉 방송을 불러오지 못했습니다') + failed('잠시 뒤 다시 시도해 주세요'));
    if (!lives) return header('팔로잉 인사이트', '로그인하면 팔로잉 인사이트가 보입니다') + empty('네이버 로그인 후 이용할 수 있습니다');
    const allRes = await safe(cached('followAll', () => api.followingChannelsAll(false)), null);
    const all = allRes || [];
    const o = await safe(overview(), null);
    const s = liveSummary(lives);
    const followedIds = new Set(all.map((c) => c.channelId));
    // 팔로우한 채널만 — 시청 순위(overview)는 모든 채널을 담는다. 팔로잉 목록을 못 받았으면 거르지 않는다
    // (받았는데 0명이면 모두 거른다). 상위 10위 밖 팔로잉도 닿게 후보(channelPool)에서 고른다.
    const isFollowed = (c) => !allRes || !c.channelId || followedIds.has(c.channelId);
    const mostWatched = (o ? o.channelPool || o.channels : []).filter((c) => c.seconds >= 60 && isFollowed(c)).slice(0, 5).map((c) => ({ name: c.name, value: c.seconds, channelId: c.channelId }));
    return header('팔로잉 인사이트', `팔로잉 ${allRes ? all.length : '?'}명 중 ${s.liveCount}명 방송 중`)
      + tiles([[String(s.liveCount), '방송 중'], [allRes ? String(all.length) : '—', '전체 팔로잉'], [viewerCountLabel(s.viewerTotal), '팔로잉 시청자'], [String(s.categoryCount), '방송 분야']])
      + section('heart', '많이 보는 팔로잉', bars(mostWatched, durationText))
      + section('grid', '방송 분야', bars([...categoryGroups(lives)].sort((a, b) => b.count - a.count).slice(0, 5).map((c) => ({ name: c.name, value: c.count, category: c.name })), (v) => `${v}명`))
      + section('people', '시청 규모', bars(viewerBuckets(lives).map(([name, value]) => ({ name, value })), (v) => `${v}명`))
      + section('spark', '최근 시작한 팔로잉', liveRows(freshLives(lives), (l) => agoText(l.openDate)));
  },
  async popular() {
    const lives = await safe(popular(), FAILED);
    // 받지 못한 것을 '지금 방송 중인 인기 라이브가 없습니다'(빈 목록)로 보이지 않는다
    if (lives === FAILED) throw new InsightFailed(header('실시간 인사이트', '인기 라이브를 불러오지 못했습니다') + failed('잠시 뒤 다시 시도해 주세요'));
    return popularRail(lives);
  },
  async categories() {
    const got = await safe(popular(), FAILED);
    if (got === FAILED) throw new InsightFailed(header('카테고리 인사이트', '카테고리 정보를 불러오지 못했습니다') + failed('잠시 뒤 다시 시도해 주세요'));
    const lives = got;
    const groups = categoryGroups(lives);
    const o = await safe(overview(), null);
    const live = new Map(groups.map((g) => [g.name, g.count]));
    const mine = (o ? o.categories : []).filter((c) => c.seconds >= 60).slice(0, 4);
    return header('카테고리 인사이트', groups.length ? `카테고리 ${groups.length}개 · 라이브 ${lives.length}개 기준` : '지금 방송 중인 카테고리가 없습니다')
      + (!groups.length && !mine.length ? empty('지금 방송 중인 카테고리가 없습니다') : '')
      + section('flame', '시청자 많은 카테고리', bars(groups.slice(0, 6).map((g) => ({ name: g.name, value: g.viewers, category: g.name }))))
      + section('grid', '라이브가 많은 카테고리', bars([...groups].sort((a, b) => b.count - a.count).slice(0, 5).map((g) => ({ name: g.name, value: g.count, category: g.name })), (v) => `${v}개`))
      + section('heart', '자주 본 카테고리', mine.length ? `<div class="ip-chips">${mine.map((c) => `<button class="ip-chip" data-ip-category="${esc(c.name)}">${esc(c.name)}<small>지금 라이브 ${live.get(c.name) || 0}</small></button>`).join('')}</div>` : '');
  },
  async search() {
    const lives = await safe(popular(), FAILED);
    let recent = [];
    try { recent = JSON.parse(localStorage.getItem('cview.recentSearches') || '[]'); } catch { /* 없음 */ }
    const searched = section('clock', '최근 검색어', recent.length ? `<div class="ip-chips">${recent.slice(0, 8).map((q) => `<button class="ip-chip" data-ip-search="${esc(q)}">${esc(q)}</button>`).join('')}</div>` : '');
    // 인기 목록을 못 받았으면 제목만 남은 빈 칸 대신 다시 시도 — 이 기기의 최근 검색어는 그대로 쓸 수 있다
    if (lives === FAILED) throw new InsightFailed(header('검색 인사이트', '인기 라이브를 불러오지 못했습니다') + failed('잠시 뒤 다시 시도해 주세요') + searched);
    return header('검색 인사이트', '무엇을 찾을지 고민될 때')
      + section('flame', '지금 많이 보는 채널', liveRows(lives.slice(0, 5), (l) => `${l.categoryName || '기타'} · ${l.viewerCountText}명`))
      + section('grid', '많이 보는 카테고리', `<div class="ip-chips">${categoryGroups(lives).slice(0, 8).map((c) => `<button class="ip-chip" data-ip-category="${esc(c.name)}">${esc(c.name)}<small>${viewerCountLabel(c.viewers)}</small></button>`).join('')}</div>`)
      + searched;
  },
  async multichat({ isLoggedIn }) {
    // 칩 묶음(.mc-chip-group) = 칩 단추 + 형제인 닫기 단추. 예전엔 닫기를 칩 단추 '안'에서 찾아 열린 채널을 하나도 못 골라내
    //   이미 연 채널을 '함께 보면 좋은 팔로잉'에 다시 권했다.
    const chips = [...document.querySelectorAll('[data-page=multichat] .mc-chip-group')];
    const rows2 = chips.map((g) => ({ name: (g.querySelector('.mc-chip-name') || g).textContent.trim(), rate: parseInt((g.querySelector('.mc-rate') || {}).textContent || '0', 10) || 0 }));
    const lives = await safe(following(isLoggedIn), null);
    const open = new Set(chips.map((g) => g.querySelector('[data-mc-remove]')?.dataset.mcRemove).filter(Boolean));
    const suggest = (lives || []).filter((l) => !open.has(l.channelId)).sort((a, b) => b.viewerCount - a.viewerCount).slice(0, 4);
    const total = rows2.reduce((a, r) => a + r.rate, 0);
    return header('멀티채팅 인사이트', rows2.length ? `채널 ${rows2.length}개를 함께 보는 중` : '채널을 추가하면 채팅 흐름이 보입니다')
      + tiles([[String(rows2.length), '열린 채널'], [`${total}`, '분당 메시지']])
      + section('chat', '채팅 속도', bars(rows2.filter((r) => r.rate > 0).map((r) => ({ name: r.name, value: r.rate })), (v) => `${v}/분`))
      + section('spark', '함께 보면 좋은 팔로잉', liveRows(suggest, (l) => `${l.categoryName || '기타'} · ${l.viewerCountText}명`));
  },
  async library(ctx) {
    if (libraryTab() === 'overview') return libraryTidy(ctx);
    const got = await Promise.all([
      safe(api.vodContinueList(50), FAILED), safe(api.vodWatchLaterList(), FAILED), safe(api.bookmarksList(), FAILED),
      safe(api.downloadList(), FAILED), safe(api.recentChannels(5), FAILED)]);
    // 모두 못 읽었으면 '0개'가 아니라 실패로, 일부만이면 그 칸만 '—'
    if (got.every((x) => x === FAILED)) throw new InsightFailed(header('보관함 인사이트', '보관함을 불러오지 못했습니다') + failed('잠시 뒤 다시 시도해 주세요'));
    const [cont, later, marks, dl] = got;
    const recent = got[4] === FAILED ? [] : got[4];
    const done = dl === FAILED ? [] : dl.history.filter((h) => h.completed);
    const count = (x) => (x === FAILED ? '—' : String(x.length));
    return header('보관함 인사이트', '저장해 둔 것 한눈에')
      + tiles([[count(cont), '이어 보기'], [count(later), '나중에 보기'], [count(marks), '북마크'], [dl === FAILED ? '—' : String(done.length), '받은 파일']])
      + section('box', '받은 파일 용량', done.length ? rows([['파일', `${done.length}개`], ['합계', bytesText(done.reduce((a, h) => a + (h.fileSize || 0), 0))]]) : '')
      + section('clock', '최근 본 채널', recent.length ? liveRows(recent.map((c) => ({ ...c, viewerCountText: '' })), (c) => (c.lastWatched ? new Date(c.lastWatched).toLocaleDateString('ko-KR') : ''), { open: true }) : '');
  },
  async stats() {
    const o = await safe(overview(), null);
    if (!o) throw new InsightFailed(header('기록 요약', '시청 기록을 불러오지 못했습니다') + failed('잠시 뒤 다시 시도해 주세요'));
    if (!o.sessionCount) return header('기록 요약', '아직 시청 기록이 없습니다') + empty('라이브를 보면 기록이 쌓여요');
    const peak = o.hourly.indexOf(Math.max(...o.hourly));
    return header('기록 요약', `${Number(o.countedSessionCount || 0).toLocaleString('ko-KR')}회 · 채널 ${Number(o.uniqueChannelCount || 0).toLocaleString('ko-KR')}개`)
      + tiles([[durationText(o.last7), '최근 7일'], [`${o.streak}일`, '연속 시청'], [durationText(o.average), '회당 평균'], [o.hourly[peak] > 0 ? `${peak}시` : '—', '주로 보는 시간']])
      + section('clock', '최근 7일', columns(o.daily.slice(-7).map((d) => d.seconds), o.daily.slice(-7).map((d) => ['일', '월', '화', '수', '목', '금', '토'][new Date(d.date).getDay()])))
      + section('heart', '가장 많이 본 채널', bars(o.channels.filter((c) => c.seconds >= 60).slice(0, 4).map((c) => ({ name: c.name, value: c.seconds, channelId: c.channelId })), durationText));
  },
  async settings({ isLoggedIn }) {
    const [info, health, auth] = await Promise.all([safe(api.appInfo(), null), safe(api.dataHealth(), null), safe(api.authStatus(), null)]);
    return header('앱 상태', info ? `CView ${info.version}${info.build && info.build !== '0' ? ` (${info.build})` : ''}` : 'CView')
      + tiles([[info ? info.version : '—', '버전'], [auth && auth.loggedIn ? '로그인' : '로그아웃', '계정'], [health ? bytesText(health.storeBytes) : '—', '저장소'], [health ? `${health.backups.length}개` : '—', '백업']])
      + section('gear', '환경', info ? rows([['운영체제', `${info.os} · ${info.arch}`], ['계정', auth && auth.loggedIn ? (auth.nickname || '로그인됨') : (isLoggedIn() ? '로그인됨' : '로그인 안 됨')], ['남은 디스크', health && health.freeBytes != null ? bytesText(health.freeBytes) : '—']]) : '')
      + section('box', '저장된 항목', health ? bars(health.tables.filter((t) => t.rows > 0).slice(0, 5).map((t) => ({ name: t.label, value: t.rows })), (v) => `${v}`) : '');
  },
};

// ── 패널 ─────────────────────────────
const SKELETON = '<div class="ip-skeleton"><span></span><span></span><span></span><span></span><i></i><i></i><i></i></div>';
export class InsightPanel {
  constructor(content, { isLoggedIn }) {
    this.isLoggedIn = isLoggedIn;
    this.content = content;
    this.route = null;
    this.seq = 0;
    this.el = document.createElement('aside');
    this.el.className = 'insight-panel';
    this.el.setAttribute('aria-label', '인사이트');
    this.el.innerHTML = `<button class="ip-toggle" title="인사이트 접기" aria-label="인사이트 접기">${ICON.chevron}</button><div class="ip-scroll"></div>`;
    this.reopen = document.createElement('button');
    this.reopen.className = 'ip-reopen';
    this.reopen.title = '인사이트 열기';
    this.reopen.setAttribute('aria-label', '인사이트 열기');
    this.reopen.innerHTML = `${ICON.insight}<span>인사이트</span>`;
    content.append(this.el, this.reopen);
    this.body = this.el.querySelector('.ip-scroll');
    this.el.querySelector('.ip-toggle').addEventListener('click', () => this.setCollapsed(true));
    this.reopen.addEventListener('click', () => this.setCollapsed(false));
    this.el.addEventListener('click', (e) => this.onClick(e));
    // 화면이 제 내용이 바뀌었다고 알리면(멀티채팅 채널 열기·닫기) 그 화면을 보고 있을 때만 잠깐 모아 다시 받는다 — 예전엔 1분
    //   주기를 기다려, 저장된 채널을 여는 사이 그린 '열린 채널 0'·'채널을 추가하면…'이 채널 넷을 연 뒤에도 남았다.
    window.addEventListener('cview:insights-refresh', (e) => {
      if (e.detail?.route && e.detail.route !== this.route) return;
      clearTimeout(this.nudgeTimer);
      this.nudgeTimer = setTimeout(() => { if (this.visible && !this.collapsed) this.load(); }, 250);
    });
    // 보관함은 개요와 다른 탭의 내용이 달라, 그 사이를 오갈 때만 다시 그린다(탭마다 깜빡이지 않게).
    window.addEventListener('cview:insights-context', () => {
      const key = this.contextKey();
      if (key === this.key) return;
      this.key = key;
      // 접혀 있어도 앞 내용은 걷는다 — 펼칠 때 실패하면 다른 화면의 인사이트가 남지 않게(load 는 보이던 내용을 지킨다)
      // 순번도 올린다 — 접혀 있으면 새 load 가 없어, 늦게 온 앞 메뉴 결과가 스켈레톤을 덮었다
      this.seq += 1;
      this.body.innerHTML = SKELETON;
      if (this.visible && !this.collapsed) this.load();
    });
    let collapsed = false;
    try { collapsed = localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { /* 기본 펼침 */ }
    this.collapsed = collapsed;
    this.apply();
    // 앱이 뒤에 있으면(다른 앱 사용 중 — 창이 보여도) 1분마다 받지 않고, 돌아오면 한 번 받는다. 예전엔 document.hidden 만 봐
    // 창을 덮은 채 다른 앱을 쓰는 동안에도 1분마다 인기·팔로잉을 받아 패널을 다시 그렸다(#182 가 애니메이션에서 뺀 것과 같은 일).
    // 오프라인도 같다 — 1분마다 실패만 쌓지 않고 표시해 두었다가 다시 연결되면 한 번 받는다.
    const tick = () => {
      if (!this.visible || this.collapsed || document.hidden) return;
      if (!document.hasFocus() || navigator.onLine === false) { this.awayStale = true; return; }
      this.load();
    };
    // 1분 주기는 패널이 보이고(인사이트 메뉴·펼침) 창이 보일 때만 돈다 — 예전엔 앱이 켜진 내내 1분마다 깨어나
    // 숨은 창·인사이트 없는 메뉴·접힌 패널에서도 헛돌았다(32차 R04). 창이 다시 보일 때 주기를 넘겼으면 바로 한 번 받는다.
    // [55차 D] 좁은 창(≤1240px, CSS 가 패널을 숨김)에서도 멈춘다 — 조회 없이 1분마다 깨어나기만 했다
    this.refreshTimer = visibleInterval(tick, REFRESH_MS, {
      when: () => this.visible && !this.collapsed && WIDE.matches, catchUp: 'overdue', start: false, owner: import.meta.url,
    });
    this.syncRefresh = (catchUp = true) => this.refreshTimer.sync({ catchUp: catchUp ? 'overdue' : 'none' });
    this.syncRefresh(false);
    const catchUp = () => {
      if (!this.awayStale || navigator.onLine === false || !document.hasFocus()) return;
      this.awayStale = false;
      if (this.visible && !this.collapsed && !document.hidden) this.load();
    };
    window.addEventListener('focus', catchUp);
    window.addEventListener('online', catchUp);
    WIDE.addEventListener?.('change', () => {
      const loading = WIDE.matches && this.stale && this.visible && !this.collapsed;
      if (loading) this.load();
      this.syncRefresh(!loading);
    });
  }

  get visible() {
    return INSIGHT_ROUTES.has(this.route);
  }

  setCollapsed(on) {
    // 누른 단추가 숨는다 — 초점을 반대 단추(접으면 '인사이트 열기', 펴면 '접기')로 옮긴다. 예전엔 숨은 단추와 함께 초점이
    // 문서 처음으로 떨어져, 키보드로 접은 뒤 다시 펴려면 Tab 을 처음부터 눌러야 했다.
    const from = on ? this.el : this.reopen;
    const had = from.contains(document.activeElement);
    this.collapsed = on;
    try { localStorage.setItem(COLLAPSE_KEY, on ? '1' : '0'); } catch { /* 무시 */ }
    this.apply();
    if (had) (on ? this.reopen : this.el.querySelector('.ip-toggle'))?.focus({ preventScroll: true });
    if (!on) this.load();
    this.syncRefresh(false); // 펼치며 방금 받았다
  }

  apply() {
    const show = this.visible;
    this.content.classList.toggle('with-insights', show && !this.collapsed);
    this.content.classList.toggle('insights-collapsed', show && this.collapsed);
    this.el.hidden = !show || this.collapsed;
    this.reopen.hidden = !show || !this.collapsed;
  }

  /** 같은 메뉴 안에서도 내용이 달라지는 경우(보관함 개요)를 가르는 열쇠. */
  contextKey() {
    return this.route === 'library' ? `library:${libraryTab() === 'overview' ? 'overview' : 'tab'}` : this.route;
  }

  show(route) {
    this.route = route;
    const key = this.contextKey();
    const changed = key !== this.key;
    this.key = key;
    this.apply();
    if (changed) { this.seq += 1; this.body.innerHTML = SKELETON; } // 접혀 있어도 — 위 cview:insights-context 와 같은 까닭
    if (this.visible && !this.collapsed && changed) this.load();
    this.syncRefresh(!changed); // 메뉴가 바뀌었으면 방금 받았다
  }

  async load() {
    const provider = PROVIDERS[this.route];
    if (!provider) return;
    // 숨은 패널 — 부팅 API 세 가지와 60초 새로고침을 쓰지 않는다. 스켈레톤을 두었다가 넓어지면 채운다.
    if (!WIDE.matches) { this.stale = true; return; }
    this.stale = false;
    const seq = ++this.seq;
    try {
      const html = await provider({ isLoggedIn: this.isLoggedIn });
      // 60초마다 다시 불러와도 패널이 다시 떠오르지 않게 — 메뉴를 바꿔 스켈레톤 위에 채울 때만 떠오른다
      // [59차] 키보드로 패널 안 단추(방송 줄·카테고리 칩)에 둔 초점을 1분 새로고침이 지우지 않게 같은 단추로 되돌린다 —
      //   예전엔 시청자 수가 바뀌어 늘 갈아 끼워져 초점이 문서 처음(body)으로 떨어졌다.
      if (seq === this.seq) keepListFocus(this.body, () => swapContent(this.body, html || empty('보여 줄 인사이트가 없습니다')));
    } catch (e) {
      if (seq !== this.seq) return;
      if (e instanceof InsightFailed) {
        // 1분마다 다시 받다 주 데이터가 잠깐 실패했다 — 보이던 인사이트를 그대로 둔다. 예전엔 '인기 라이브가 없습니다'(빈 목록)나
        // '불러오지 못했습니다'로 덮었다가 1분 뒤에야 돌아왔다. 처음 채우는 중(스켈레톤)이면 실패한 모양을 그린다.
        if (!this.body.querySelector('.ip-skeleton') && this.body.childElementCount) return;
        swapContent(this.body, e.html);
        return;
      }
      this.body.innerHTML = failed(`인사이트를 불러오지 못했습니다 — ${friendlyError(e)}`);
    }
  }

  onClick(e) {
    const retry = e.target.closest('[data-ip-retry]');
    if (retry) {
      const kb = retry === document.activeElement;
      this.body.innerHTML = SKELETON;
      this.load().then(() => { if (kb) this.body.querySelector('button, [tabindex="0"]')?.focus({ preventScroll: true }); });
      return;
    }
    const play = e.target.closest('[data-ip-play]');
    if (play) { window.dispatchEvent(new CustomEvent('cview:play', { detail: { channelId: play.dataset.ipPlay } })); return; }
    const ch = e.target.closest('[data-ip-channel]');
    if (ch) { window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: ch.dataset.ipChannel } })); return; }
    const cat = e.target.closest('[data-ip-category]');
    if (cat) { window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'categories', params: { category: cat.dataset.ipCategory } } })); return; }
    const q = e.target.closest('[data-ip-search]');
    if (q) window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'search', params: { query: q.dataset.ipSearch } } }));
  }
}
