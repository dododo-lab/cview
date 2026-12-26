// 채널 상세 — 원본 ChannelInfoView / ChannelInfoHeaderView / ChannelVODClipTab / ChannelMemoSheet.
// NAV-01 헤더·방송 중 배지·정보/다시보기/클립 탭, VOD-05 채널 VOD·클립 탭, DAT-01 메모, DAT-02 즐겨찾기.
import { channelSocialChanged, CHANNEL_SOCIAL_EVENT, setFollow, confirmUnfollow } from './channel-actions.js';
import { api } from './api.js';
import { esc, safeUrl, toast, channelTone, imageSrc, dismiss, icons, calendarDaysBetween } from './dom.js';
import { emptyState, loadingState, skeletonGrid, compactCount, errorState, focusSelector, friendlyError } from './cards.js';
import { previewAttr } from './hover-preview.js';
import { verifiedBadge } from './verified-badge.js';
import { refreshVeiled } from './refresh-veil.js';
import { syncTabs, bindTabKeys, trapFocus, afterLayout, keepScrollOnReturn, setBusy } from './a11y.js';
import { bindLiveMotion, countUpIn, tabSwap, watchPulse, unwatchPulse, rollTo } from './live-motion.js';
import { infoTabHtml, fillOverview, donorsCardHtml, dateText } from './channel-info.js';
import { motionReduced } from './motion.js';
import { autoRefreshOn } from './prefs-effects.js';
import { imeComposing } from './search-suggest.js';
import { visibleInterval } from './visible-interval.js';
import { openPopover } from './popover.js';
import { kbd } from './platform.js';

const ICON_STAR = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3Z"/></svg>';
const ICON_STAR_LINE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3Z"/></svg>';
const ICON_NOTE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M5 4h10l4 4v12H5z"/><path d="M8 12h8M8 16h5"/></svg>';
const ICON_EXT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/></svg>';
const ICON_LIKE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 11v9H4v-9h3Zm0 0 4-7a2 2 0 0 1 3 2l-1 4h6a2 2 0 0 1 2 2.3l-1.2 6A2 2 0 0 1 17.8 20H7"/></svg>';
const ICON_COMMENT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>';
// [64차] 알림 단추 — 이모지 🔔 는 옆 SVG 아이콘들과 달리 글자색(currentColor)·테마·크기를 따르지 않았다
const ICON_BELL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15L6 16Z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>';
const ICON_BACK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>';

/** 초 → `1:02:03` / `12:34`. */
export function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** ISO 날짜 → `3일 전` 같은 상대 시간. */
const CHANNEL_TABS = [['info', '정보'], ['vod', '다시보기'], ['clip', '클립'], ['community', '커뮤니티']];
const CLIP_SORT_KEY = 'cview.channel.clipSort';
function readClipSort() {
  try { return localStorage.getItem(CLIP_SORT_KEY) === 'popular' ? 'popular' : 'latest'; } catch { return 'latest'; }
}
function clipSortBar(sort) {
  const seg = (id, label) => `<button class="seg${sort === id ? ' active' : ''}" data-ch="clip-sort" data-sort="${id}" aria-pressed="${sort === id}">${label}</button>`;
  return `<div class="channel-tab-tools"><div class="segmented clip-sort" role="group" aria-label="클립 정렬">${seg('latest', '최신순')}${seg('popular', '인기순')}</div></div>`;
}
const POST_URL_RE = /\bhttps?:\/\/[^\s<>"'()]+[^\s<>"'().,!?;:]/gi;
function linkifyText(text) {
  const s = String(text || '');
  let out = '';
  let at = 0;
  for (const m of s.matchAll(POST_URL_RE)) {
    out += esc(s.slice(at, m.index));
    const url = safeUrl(m[0]);
    out += url ? `<a class="ci-link" href="${esc(url)}" data-ext title="브라우저에서 열기">${esc(m[0])}</a>` : esc(m[0]);
    at = m.index + m[0].length;
  }
  return out + esc(s.slice(at));
}
/** 커뮤니티 글 한 장 — 멀티라이브 정보 칸(ml-watch-info)과 같은 모양(.mwi-post). 사진은 4장까지, 누르면 치지직 글로. */
function postHtml(p) {
  const avatar = safeUrl(p.authorImageUrl);
  const images = (p.images || []).map(safeUrl).filter(Boolean);
  const shown = images.slice(0, 4);
  const abs = dateText(p.createdAt);
  return `
    <article class="mwi-post" data-post-id="${esc(p.postId)}">
      <header class="mwi-post-head">
        ${avatar ? `<img class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<span class="avatar"></span>'}
        <div class="mwi-post-who">
          <div class="mwi-post-name"><strong class="ellipsis">${esc(p.authorName || '알 수 없음')}</strong>${verifiedBadge(p.authorBadge || (p.authorVerified ? 'partner' : null), 'sm')}${p.authorTitle ? `<span class="mwi-post-title">${esc(p.authorTitle)}</span>` : ''}</div>
          <time datetime="${esc(p.createdAt || '')}"${abs ? ` title="${esc(abs)}"` : ''}>${esc(relativeDate(p.createdAt))}</time>
        </div>
        <button class="icon-btn" data-ch="post" title="치지직에서 글 보기" aria-label="치지직에서 글 보기">${ICON_EXT}</button>
      </header>
      ${p.content ? `<p class="mwi-post-text clamped">${linkifyText(p.content)}</p><button class="mwi-more-text" data-ch="post-expand" hidden>더 보기</button>` : ''}
      ${shown.length ? `<div class="mwi-post-images n${shown.length}">${shown.map((u, i) => `<button class="mwi-post-img" data-ch="post" aria-label="사진 ${i + 1} — 치지직에서 글 보기"><img src="${esc(imageSrc(u, 'static'))}" alt="" loading="lazy" referrerpolicy="no-referrer">${i === 3 && images.length > 4 ? `<b>+${images.length - 4}</b>` : ''}</button>`).join('')}</div>` : ''}
      <footer class="mwi-post-foot">
        <span class="mwi-react" title="추천 ${esc(p.likeCount ?? 0)}">${ICON_LIKE}${esc(compactCount(p.likeCount || 0))}</span>
        <span class="mwi-react" title="댓글 ${esc(p.commentCount ?? 0)}">${ICON_COMMENT}${esc(compactCount(p.commentCount || 0))}</span>
      </footer>
    </article>`;
}
/**
 * 다섯 줄을 넘는 글만 '더 보기'를 보인다. 레이아웃 뒤(afterLayout — 화면이 보일 때)에 부르고, 모두 잰 뒤에 쓴다.
 * 예전엔 rAF 에서 재어 그 자리에서 레이아웃을 당기고, 긴 글마다 '더 보기'를 보인 뒤 다음 글을 재며 한 번씩 더 당겼다.
 * 숨은 화면(글을 받는 동안 다른 메뉴로 감)에서 재면 높이 0 이라 '더 보기' 없이 재었다고 표시해 뒤로 돌아와도 펼 수 없었다(36차 R02).
 */
function markLongPosts(box) {
  applyLongPosts(measureLongPosts(box, false));
}
/** 접힌 글이 다섯 줄을 넘는지 잰다(all 이면 이미 잰 글도 — 폭이 바뀌었을 때). 높이 0(숨음)은 재지 않고 다음 기회에. */
function measureLongPosts(box, all) {
  const fits = [];
  for (const t of box.querySelectorAll(all ? '.mwi-post-text.clamped' : '.mwi-post-text.clamped:not([data-measured])')) {
    const h = t.clientHeight;
    if (h) fits.push([t, t.scrollHeight > h + 2]);
  }
  return fits;
}
/** 잰 결과대로 '더 보기'를 보이거나 숨긴다 — 바뀔 때만 쓴다. 그사이 펼친 글은 그대로(단추가 이미 빠졌다). */
function applyLongPosts(fits) {
  for (const [t, long] of fits) {
    t.dataset.measured = '1';
    const more = t.nextElementSibling;
    if (more && more.matches('.mwi-more-text') && t.classList.contains('clamped') && more.hidden === long) {
      more.hidden = !long;
      // 잘린 글의 링크는 보이지 않는 줄에 있을 수 있다 — 펼치기 전에는 Tab 순서에서 뺀다('더 보기'로 펼치면 되돌린다, 40차 T-D14).
      for (const a of t.querySelectorAll('a[data-ext]')) { if (long) a.tabIndex = -1; else a.removeAttribute('tabindex'); }
    }
  }
}

export function relativeDate(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  // channel-info agoText 와 같은 규칙 — 같은 영상이 정보 탭은 '2일 전'·다시보기 탭은 '1일 전'으로 달랐다(24시간 단위 vs 달력 날짜)
  const min = Math.max(0, Math.floor((now - t) / 60000));
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}시간 전`;
  const d = Math.max(1, calendarDaysBetween(t, now));
  if (d === 1) return '어제';
  if (d < 30) return `${d}일 전`;
  // 해는 365일로 — 30일 달 12개(360일)로 나누면 360~364일 전이 '1년 전'이었다.
  return d < 365 ? `${Math.min(11, Math.floor(d / 30))}개월 전` : `${Math.floor(d / 365)}년 전`;
}

/** 본 만큼 비율(0~1)과 '다 봄' — 끝 30초 안(앞 10초는 빼고) 또는 95% 이상이면 다 본 것. 길이를 모르면 null. 순수 함수. */
export function vodWatchState(p, fallbackDuration = 0) {
  if (!p || typeof p !== 'object') return null;
  const pos = Number(p.position);
  const dur = Number(p.duration) > 0 ? Number(p.duration) : Number(fallbackDuration);
  if (!Number.isFinite(pos) || pos <= 0 || !Number.isFinite(dur) || dur <= 0) return null;
  const ratio = Math.min(1, pos / dur);
  const done = ratio >= 0.95 || (pos >= 10 && pos > dur - 30);
  return { ratio: done ? 1 : ratio, done };
}

/** 카드 썸네일 위 '본 만큼' 막대(이어 보기 카드와 같은 .progress-bar)와 '다 봄' 표시. 본 기록이 없으면 ''. */
export function vodProgressHtml(p, fallbackDuration = 0) {
  const st = vodWatchState(p, fallbackDuration);
  if (!st) return '';
  const pct = Math.max(1, Math.round(st.ratio * 100));
  return `${st.done ? '<span class="badge-watched">다 봄</span>' : ''}<span class="progress-bar vod-progress" role="img" aria-label="${st.done ? '다 봄' : `${pct}% 봄`}"><i style="width:${pct}%"></i></span>`;
}

/** 이미 그린 카드에 막대만 바꿔 단다. */
function paintVodProgress(card, p) {
  const thumb = card.querySelector('.thumb');
  if (!thumb) return;
  thumb.querySelectorAll(':scope > .progress-bar, :scope > .badge-watched').forEach((x) => x.remove());
  thumb.insertAdjacentHTML('beforeend', vodProgressHtml(p, Number(card.dataset.duration)));
}

const PROGRESS_ASK_MAX = 100;
/**
 * 그린 다시보기 카드(`.media-card[data-vod-no]`)의 본 위치를 한 번에 물어 막대만 채운다 — 실패하면 조용히 둔다.
 * `cache`(Map, videoNo 문자열 → 위치 또는 null)에 있는 번호는 다시 묻지 않는다(다시 그릴 때는 vodCard(v, cache.get(no)) 로 바로 그린다).
 * 답이 오기 전에 다시 그렸어도 그때 화면에 있는 같은 번호 카드에 단다.
 */
// 그릇마다 지금 쓰는 본 위치 기억(cache) — 그릇을 처음부터 다시 그리며(채널 다시보기 탭을 다시 엶) 새 기억을 쓰기 시작하면, 앞 기억으로
// 보낸 늦은 응답은 새 카드에 칠하지 않는다. 예전엔 앞 요청의 옛 값(80%)이 새로 받은 값(20%)을 덮었다(39차 R05).
const progressOwner = new WeakMap();
export async function fillVodProgress(root, cache) {
  if (!root || !cache) return;
  progressOwner.set(root, cache);
  const nos = new Map(); // 번호 → 그 번호의 카드들(묻는 번호만 — 이미 아는 번호는 건너뛴다)
  for (const el of root.querySelectorAll('.media-card[data-vod-no]')) {
    const no = el.dataset.vodNo;
    if (!no || cache.has(no) || !Number.isFinite(Number(no))) continue;
    const els = nos.get(no);
    if (els) els.push(el); else nos.set(no, [el]);
  }
  const ask = [...nos.keys()].slice(0, PROGRESS_ASK_MAX);
  if (!ask.length) return;
  for (const n of ask) cache.set(n, null); // 묻는 중 — 그사이 다시 그려도 두 번 묻지 않게
  let map;
  // 실패하면 '묻는 중' 표시를 걷는다 — 예전엔 null 이 남아 같은 목록을 다시 그려도 다시 묻지 않았다(40차 T-X16).
  try { map = await api.vodProgressMap(ask.map(Number)); } catch { for (const n of ask) if (cache.get(n) === null) cache.delete(n); return; }
  if (progressOwner.get(root) !== cache) return; // 그사이 그릇을 새 기억으로 다시 그렸다
  if (map && typeof map === 'object') {
    for (const n of ask) {
      const p = map[n];
      if (!p) continue;
      cache.set(n, p);
      // 잰 카드가 아직 붙어 있으면 그것에, 그사이 다시 그려 떨어졌으면 지금 화면의 같은 번호 카드에
      const els = nos.get(n).filter((el) => el.isConnected);
      for (const el of els.length ? els : root.querySelectorAll(`.media-card[data-vod-no="${CSS.escape(n)}"]`)) paintVodProgress(el, p);
    }
  }
  if (nos.size > ask.length) fillVodProgress(root, cache);
}

/** 다시보기 카드. `progress`({ position, duration }) 를 주면 '본 만큼' 막대도 — map 의 두 번째 인자(번호)는 무시한다. */
export function vodCard(v, progress) {
  const thumb = safeUrl(v.thumbnailImageUrl || v.videoImageUrl);
  const bar = progress && typeof progress === 'object' ? vodProgressHtml(progress, v.duration) : '';
  const title = v.videoTitle || '제목 없음';
  return `
    <article class="card media-card" tabindex="0" data-vod-no="${esc(v.videoNo)}" data-duration="${esc(Number(v.duration) || 0)}" title="${esc(v.videoTitle)}">
      <div class="thumb"${v.adult ? '' : previewAttr('vod', v.videoNo)}>
        ${thumb ? `<img src="${esc(imageSrc(thumb, 'vod'))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
        <span class="badge-duration">${esc(formatDuration(v.duration))}</span>${bar}${v.adult ? '<span class="badge-adult" title="19세 이상 다시보기">19</span>' : ''}
      </div>
      <div class="card-body"><div class="card-text">
        <div class="card-title">${esc(title)}</div>
        <div class="card-meta ellipsis">${v.channel ? `${esc(v.channel.channelName)} · ` : ''}조회 ${esc(compactCount(v.readCount || 0))} · ${esc(relativeDate(v.publishDate))}</div>
      </div></div>
    </article>`;
}

/**
 * 클립 카드(세로 썸네일). [69차] 만든 날(createdDate)을 보이고, 길이를 모르면(0) '0:00' 칩을 그리지 않는다.
 * 조회·날짜는 data-* 로도 남긴다 — 클립 화면 상세 API 는 조회수를 주지 않아 누른 카드의 값을 쓴다(media.js noteClipSource).
 * @param {object} c ClipInfo
 * @param {{ noChannel?: boolean }} [opts] 한 채널의 목록(클립 화면 옆 목록)이면 줄마다 같은 채널 이름을 빼고 날짜를 앞에
 */
export function clipCard(c, opts = {}) {
  const thumb = safeUrl(c.thumbnailImageUrl);
  const title = c.clipTitle || '제목 없음';
  const uid = c.clipUID || c.clipUid;
  const noChannel = opts && opts.noChannel === true;
  const when = c.createdDate ? relativeDate(c.createdDate) : '';
  const meta = [!noChannel && c.channel ? esc(c.channel.channelName) : '', `조회 ${esc(compactCount(c.readCount || 0))}`, when ? esc(when) : ''].filter(Boolean).join(' · ');
  return `
    <article class="card media-card clip" tabindex="0" data-clip-uid="${esc(uid)}"${c.adult ? ' data-adult="1"' : ''} data-read-count="${esc(Number(c.readCount) || 0)}"${c.createdDate ? ` data-created="${esc(c.createdDate)}"` : ''} title="${esc(c.clipTitle)}">
      <div class="thumb"${c.adult ? '' : previewAttr('clip', uid)}>
        ${thumb ? `<img src="${esc(imageSrc(thumb, 'clip'))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
        ${c.adult ? '<span class="badge-adult" title="19세 이상 클립">19</span>' : ''}
        ${Number(c.duration) > 0 ? `<span class="badge-duration">${esc(formatDuration(c.duration))}</span>` : ''}
      </div>
      <div class="card-body"><div class="card-text">
        <div class="card-title">${esc(title)}</div>
        <div class="card-meta ellipsis">${meta}</div>
      </div></div>
    </article>`;
}

export class ChannelPage {
  constructor(content, { onBack, onPlay, onAddMulti }) {
    this.onBack = onBack;
    this.onPlay = onPlay;
    this.onAddMulti = onAddMulti;
    this.root = document.createElement('section');
    this.acceptsParams = true;
    this.root.className = 'page page-channel';
    this.root.dataset.page = 'channel';
    this.root.hidden = true;
    this.root.innerHTML = '<div class="page-body"></div>';
    content.append(this.root);
    this.body = this.root.querySelector('.page-body');
    this.channelId = null;
    this.tab = 'info';
    this.detail = null;
    this.overview = undefined; // 정보 탭 묶음(channel_overview) — undefined 받는 중, null 실패
    this.overviewSeq = 0;
    this.seq = 0;
    this.pages = { vod: 0, clip: 0, community: 0 };
    // 클립 탭 정렬 — 'latest'(최신순, 서버 기본) · 'popular'(인기순). 채널을 옮겨도 고른 정렬을 이어 쓴다.
    this.clipSort = readClipSort();
    this.clipCursor = null; // 클립 다음 쪽 커서(앞 응답의 nextCursor)
    this.clipSeen = new Set(); // 받은 clipUID — 쪽이 겹쳐도 같은 카드를 두 번 붙이지 않게
    this.vodProgress = new Map(); // 다시보기 탭 카드의 본 위치(videoNo 문자열 → { position, duration } | null)
    this.donors = null; // 이번 주 후원 순위 { id, list, at } — 정보 탭을 다시 그려도 다시 묻지 않게
    this.donorsPending = null;
    this.body.addEventListener('click', (e) => this.onClick(e));
    // 열어 둔 동안 방송이 켜지거나 꺼지면 다시 그린다(1분마다, 보이고 앱이 앞에 있을 때만) — 예전엔 열 때 한 번만 봐서, 꺼진
    // 채널 화면에 LIVE·'라이브 보기'가 끝내 나오지 않고 끝난 방송의 '라이브 보기'가 남아 누르면 꺼진 화면이 열렸다.
    // 주기는 채널 화면이 보이고 창이 보일 때만 돈다 — 예전엔 채널 화면을 한 번도 열지 않아도 앱이 켜진 내내 1분마다 깨어나
    // 숨은 화면·가려진 창에서 헛돌았다(32차 R05). 창이 다시 보일 때 주기를 넘겼으면 바로 한 번 본다.
    this.liveTimer = visibleInterval(() => this.checkLive(), 60 * 1000, {
      when: () => !this.root.hidden, catchUp: 'overdue', start: false, owner: import.meta.url,
    });
    // 카드 기울기·빛 번짐, 배너 마우스 패럴랙스(live-motion.js) — 위임이라 다시 그려도 그대로
    bindLiveMotion(this.body, { hero: '.channel-hero' });
    // 다른 곳(사이드바·카드 우클릭·시청 상단 바)에서 이 채널 즐겨찾기를 바꾸면 별을 맞춘다 — 예전엔 옛 상태로 남아,
    // 별을 누르면 이미 바뀐 쪽으로 한 번 더 요청해 아무것도 바뀌지 않았다.
    window.addEventListener(CHANNEL_SOCIAL_EVENT, (e) => {
      const d = e.detail || {};
      if (!this.detail || d.channelId !== this.channelId) return;
      // 팔로우도 — 정보 탭 '내 팔로우'가 다른 곳(플레이어 창·말풍선)에서 바꾼 뒤에도 옛 상태로 남았다.
      if ('following' in d && this.overview && this.overview.follow && this.overview.follow.following !== d.following) {
        this.overview.follow.following = d.following;
        this.paintFollow();
        const box = this.body.querySelector('.channel-tab-body');
        if (this.tab === 'info' && box) fillOverview(box, this.detail, this.overview);
      }
      if (!('favorite' in d) || this.detail.isFavorite === d.favorite) return;
      this.detail.isFavorite = d.favorite;
      this.paintStar(false);
    });
    // 화면을 떠나면(뒤로·단축키·사이드바) 이 화면의 🔔 알림 말풍선을 닫는다 — body 에 붙어 있어 예전엔 다음 화면 위에 떠 남았다.
    // 보이던 화면이 숨을 때만 — 화면을 옮길 때마다 숨은 화면에도 hidden 을 다시 쓰므로(같은 값도 기록이 온다) 바뀜만 본다.
    let shown = !this.root.hidden;
    new MutationObserver(() => {
      if (shown && this.root.hidden) this.closeNotify();
      // 화면에 들어올 때는 show() 가 방금 받는다 — 밀린 확인은 하지 않는다
      if (shown !== !this.root.hidden) this.syncLiveTimer(false);
      shown = !this.root.hidden;
    }).observe(this.root, { attributes: true, attributeFilter: ['hidden'] });
    // 다시보기·클립을 보고 뒤로 오면 보던 자리로(5분이 지나 다시 받아도), 같은 채널이라도 새로 열면 맨 위에서
    this.opened = 0;
    this.place = keepScrollOnReturn(this.root, () => `${this.channelId}/${this.tab}/${this.opened}`);
    this.enterNext = false; // 다음 render 에 등장 모션을 걸까 — 화면에 들어올 때만(즐겨찾기로 다시 그릴 때는 X)
    this.favPop = false;
    // 창이 보이지만 초점이 없어 건너뛴 방송 확인은 초점이 돌아오면 한 번 한다(40차 T-X17 — 예전엔 다음 1분까지 밀렸다)
    window.addEventListener('focus', () => { if (this.liveAway) { this.liveAway = false; this.checkLive(); } });
  }

  /** 뒤로 가기 기록에 고른 탭도 남긴다 — 예전엔 채널 id 만 남아, 다른 채널을 거쳐 돌아오면 '정보' 탭으로 열렸다. */
  routeParams() {
    return this.channelId ? { channelId: this.channelId, tab: this.tab } : {};
  }

  /** 실패 화면의 '다시 시도' — 같은 채널·탭이라도 다시 받는다(아래 '뒤로 가기 그대로 두기'에 걸려 5분 동안 듣지 않았다). */
  retry() {
    // [69차] 약속을 돌려준다 — app.js 가 기다렸다 초점을 옮긴다(예전엔 바로 풀려 초점이 body 에 남았다)
    return this.channelId ? this.show({ channelId: this.channelId, tab: this.tab, refresh: true }) : undefined;
  }

  /** 1분 방송 상태 확인 주기를 화면·창이 보일 때만 켠다. catchUp — 다시 켤 때 주기를 넘겼으면 바로 한 번(창 보임은 스스로 맞춘다). */
  syncLiveTimer(catchUp = true) {
    this.liveTimer.sync({ catchUp: catchUp ? 'overdue' : 'none' });
  }

  async checkLive() {
    const id = this.channelId;
    const seq = this.seq;
    // 받아 둔 상세가 지금 채널 것일 때만 — 다른 채널로 옮겨 그 상세를 기다리는 동안(show 는 채널 ID 를 먼저 바꾼다) 옛 채널 상세에
    // 새 채널의 방송 상태를 합쳐 그리지 않게(PR #217 리뷰). 응답 뒤에도 그사이 새로 연 화면(seq)이 없을 때만.
    if (!id || !this.detail || this.detail.channel?.channelId !== id || this.root.hidden || document.hidden) return;
    if (!document.hasFocus()) { this.liveAway = true; return; }
    this.liveAway = false;
    let info;
    try { info = await api.liveDetail(id, true); } catch { return; }
    if (seq !== this.seq || id !== this.channelId || !this.detail || this.detail.channel?.channelId !== id || this.root.hidden) return;
    // [56차 D] 기다리는 사이 창이 숨었거나 초점을 잃었으면 반영하지 않는다 — 비활성 창에서 시청자 수가 굴러 들어오고, 숨은 창에서
    //   방송 시작·종료로 채널 화면 전체를 다시 그렸다. 초점이 돌아오면(위 focus 처리기) 새로 받아 정지 상태로 반영한다.
    if (document.hidden || !document.hasFocus()) { this.liveAway = true; return; }
    const wasLive = Boolean(this.detail.live);
    if (Boolean(info && info.isLive) === wasLive) {
      // 계속 방송 중이면 바뀐 제목·카테고리·시청자 수만 머리에 고친다(다시 그리지 않는다) — 예전엔 받은 값을 버려 화면에 들어온
      // 때 값에 머물렀다(40차 T-N50).
      // [54차 D] '목록 자동 새로고침'을 끄면 제목·카테고리·시청자 수는 고정한다(WCAG 2.2.2) — 방송 시작·종료(재생 버튼)는 아래에서 그대로
      //   반영하고, 수동 새로고침(⌘R)은 show(refresh)로 다시 받는다.
      if (wasLive && info && autoRefreshOn()) {
        this.detail = { ...this.detail, live: { ...this.detail.live, ...info } };
        const hero = this.body.querySelector('.channel-hero');
        const line = hero && hero.querySelector('.channel-live-line .ellipsis');
        const text = `${info.liveTitle || ''}${info.categoryName ? ` · ${info.categoryName}` : ''}`;
        if (line && line.textContent !== text) line.innerHTML = `${esc(info.liveTitle || '')}${info.categoryName ? ` · <span>${esc(info.categoryName)}</span>` : ''}`;
        const v = hero && hero.querySelector('.channel-id b .mo-num');
        if (v && info.viewerCountText) rollTo(v, info.viewerCountText);
        // 정보 탭의 '지금 방송' 카드도 같은 값으로 — 머리만 고쳐 아래 카드는 들어온 때 제목·시청자 수에 머물렀다(바뀐 카드만 바꾼다)
        const box = this.body.querySelector('.channel-tab-body');
        if (this.tab === 'info' && box) fillOverview(box, this.detail, this.overview);
      }
      return;
    }
    // 방금 받은 방송 상세(채널 상세의 live 와 같은 DTO)로 바로 다시 그린다 — 예전엔 show(refresh)로 채널 상세를 다시 받아
    // Rust 가 같은 방송 상세를 새로(캐시 건너뛰고) 한 번 더 물었다(39차 N09). 정보 탭 묶음(지난 방송 등)은 새로 받는다.
    this.detail = { ...this.detail, live: info && info.isLive ? info : null };
    this.loadedAt = Date.now();
    this.overview = undefined;
    this.overviewPending = null;
    this.render({ keepTab: true });
  }

  async show(params = {}, { back = false } = {}) {
    if (!params.channelId) return;
    const changed = params.channelId !== this.channelId;
    // 뒤로 가기로 같은 채널에 돌아오면(5분 안) 그대로 둔다 — 예전엔 다시 받아 로딩이 깜빡이고, '더 보기'로 넓힌 다시보기·
    // 클립과 스크롤이 처음으로 돌아갔다. ⌘R(refresh)·다른 탭을 지정한 이동은 다시 그린다. 뒤로 가기가 아닌 이동(카드·
    // 말풍선·딥 링크로 다시 연 것)은 방송 상태(LIVE·라이브 보기)가 바뀌었을 수 있어 다시 받는다.
    if (back && !changed && !params.refresh && this.detail && this.body.querySelector('.channel-tabs')
      && (!params.tab || params.tab === this.tab) && Date.now() - (this.loadedAt || 0) < 5 * 60 * 1000) return;
    if (!back && !params.refresh) this.opened += 1;
    this.channelId = params.channelId;
    if (changed || params.tab) this.tab = params.tab || 'info';
    const seq = ++this.seq;
    this.enterNext = !params.refresh;
    this.watchPostWidth(null); // 화면을 갈아 끼우기 전에 옛 글 목록 감시를 푼다(위 renderTab 과 같은 까닭)
    if (!(params.refresh && !changed && refreshVeiled(this.root))) this.body.innerHTML = loadingState();
    try {
      const detail = await api.channelDetail(this.channelId, Boolean(params.refresh));
      if (seq !== this.seq) return;
      this.detail = detail;
      this.loadedAt = Date.now();
      this.overview = undefined; // 채널이 바뀌거나 새로 고치면 정보 탭 묶음도 다시 받는다
      this.overviewPending = null;
      if (params.refresh) this.donors = null; // ⌘R — 후원 순위도 새로
      this.render()?.then(() => { if (seq === this.seq && !this.overviewPending) this.place.again(); }); // 정보 탭은 묶음까지 받은 뒤에(loadOverview)
    } catch (e) {
      if (seq !== this.seq) return;
      // 뒤로 단추는 정상 화면(render)에만 있어 실패하면 막다른 화면이 됐다(감사 UX-M04) — onClick 의 'back' 이 받는다.
      this.body.innerHTML = errorState('채널 정보를 불러오지 못했습니다', e, '<button class="btn" data-ch="back">뒤로</button>');
    }
  }

  render({ keepTab = false } = {}) {
    const d = this.detail;
    const c = d.channel;
    const avatar = safeUrl(c.channelImageUrl);
    const live = d.live;
    const enter = this.enterNext;
    this.enterNext = false;
    const pop = this.favPop;
    this.favPop = false;
    // 지난번에 지켜본 머리를 놓는다 — 로딩 화면을 거치면 querySelector 로는 찾지 못해 떨어진 머리를 관찰자가 쥐고 있었다(40차 T-R33)
    unwatchPulse(this.pulseHero);
    unwatchPulse(this.body.querySelector('.channel-hero'));
    // 다시 그리면(⌘R·방송 상태 바뀜·다른 채널) 옛 🔔 단추에 붙은 말풍선을 닫는다 — 예전엔 사라진 단추 자리에 떠 남았다.
    this.closeNotify();
    const html = `
      <button class="back-btn" data-ch="back">${ICON_BACK}<span>뒤로</span></button>
      <header class="channel-hero${enter ? ' mo-enter' : ''}" style="--tone: ${channelTone(this.channelId)}">
        <div class="channel-hero-bg">${avatar ? `<img decoding="async" src="${esc(imageSrc(avatar, 'avatar-lg'))}" alt="" referrerpolicy="no-referrer">` : ''}</div>
        <div class="channel-hero-main">
          <div class="channel-avatar${live ? ' live' : ''}">
            ${avatar ? `<img class="avatar" decoding="async" src="${esc(imageSrc(avatar, 'avatar-lg'))}" alt="" referrerpolicy="no-referrer">` : '<span class="avatar"></span>'}
            ${live ? '<span class="strip-live">LIVE</span>' : ''}
          </div>
          <div class="channel-id">
            <h1>${esc(c.channelName)}${verifiedBadge(c, 'lg')}</h1>
            <p>팔로워 <span class="mo-num" data-mo-count>${esc(compactCount(c.followerCount || 0))}</span>명${live ? ` · <b><span class="mo-num" data-mo-count>${esc(live.viewerCountText)}</span>명 시청 중</b>` : ''}</p>
          </div>
          <div class="grow"></div>
          <div class="channel-actions">
            ${live ? `<button class="btn primary lg" data-ch="play">${icons.play}<span>라이브 보기</span></button>${this.onAddMulti ? '<button class="btn" data-ch="multi">멀티라이브에 추가</button>' : ''}` : ''}
            <button class="btn follow-btn" data-ch="follow" hidden></button>
            <button class="icon-btn round fav${d.isFavorite ? ' on' : ''}${pop ? ' mo-pop' : ''}" data-ch="favorite" title="${d.isFavorite ? '즐겨찾기 해제' : '즐겨찾기'}">${d.isFavorite ? ICON_STAR : ICON_STAR_LINE}</button>
            <button class="icon-btn round" data-ch="memo" title="메모">${ICON_NOTE}</button>
            <button class="icon-btn round" data-ch="notify" aria-haspopup="dialog" aria-expanded="false" title="이 채널 알림 설정">${ICON_BELL}</button>
            <button class="icon-btn round" data-ch="external" title="치지직에서 열기">${ICON_EXT}</button>
          </div>
        </div>
        ${live ? `<div class="channel-live-line"><span class="badge-live">LIVE</span><span class="ellipsis">${esc(live.liveTitle || '')}${live.categoryName ? ` · <span>${esc(live.categoryName)}</span>` : ''}</span></div>` : ''}
      </header>
      <div class="segmented page-tabs channel-tabs" role="tablist" aria-label="채널">
        ${CHANNEL_TABS.map(([id, label]) => `<button class="seg" data-tab="${id}" role="tab">${label}</button>`).join('')}
      </div>
      <div class="channel-tab-body${enter ? ' mo-enter' : ''}"></div>`;
    // [65차] 방송이 켜지거나 꺼져(1분 확인) 다시 그릴 때 다시보기·클립·커뮤니티 탭은 머리만 바꾼다 — 예전엔 화면 전체를 다시 그려
    //   '더 보기'로 넓힌 목록이 첫 쪽으로 돌아가고 키보드 초점이 body 로 떨어졌다. 정보 탭('지금 방송' 카드)은 예전처럼 다시 그린다.
    const oldHero = this.body.querySelector('.channel-hero');
    if (keepTab && this.tab !== 'info' && oldHero && this.body.querySelector('.channel-tab-body')) {
      const tmp = document.createElement('div');
      tmp.innerHTML = html;
      const fresh = tmp.querySelector('.channel-hero');
      const focusAct = oldHero.contains(document.activeElement) ? document.activeElement.dataset.ch : null;
      oldHero.replaceWith(fresh);
      watchPulse(fresh);
      this.pulseHero = fresh;
      this.paintFollow();
      if (focusAct) (fresh.querySelector(`[data-ch="${CSS.escape(focusAct)}"]`) || fresh.querySelector('[data-ch="favorite"]'))?.focus({ preventScroll: true });
      return;
    }
    // [68차] 정보 탭은 통째로 다시 그리되 키보드 초점은 같은 단추(별·알림·'모두 보기' 등)로 되돌린다 — 예전엔 1분 방송 확인이
    //   켜짐·꺼짐을 보고 다시 그리면 초점이 문서 처음(body)으로 떨어졌다.
    const active = document.activeElement;
    const keepSel = keepTab && active && this.body.contains(active) ? focusSelector(active, this.body) : null;
    this.body.innerHTML = html;
    this.paintFollow();
    const hero = this.body.querySelector('.channel-hero');
    watchPulse(hero); // LIVE 맥동 — 스크롤로 화면 밖이면 멈춘다
    this.pulseHero = hero;
    if (enter) countUpIn(hero);
    const tabs = this.body.querySelector('.channel-tabs');
    syncTabs(tabs, this.tab, this.body.querySelector('.channel-tab-body'), 'channel');
    bindTabKeys(tabs);
    const painted = this.renderTab();
    if (keepSel) this.refocus(keepSel, painted);
    return painted;
  }

  /** 다시 그린 뒤 같은 선택자의 새 요소로 초점을 되돌린다(사용자가 그사이 다른 곳을 눌렀으면 두지 않는다). */
  refocus(sel, painted) {
    const body = this.body;
    Promise.resolve(painted).then(() => {
      const a = document.activeElement;
      if (a && a !== document.body && a.isConnected) return;
      const next = body.querySelector(sel);
      if (next && !next.disabled) next.focus({ preventScroll: true });
    }).catch(() => {});
  }

  async renderTab(append = false) {
    const box = this.body.querySelector('.channel-tab-body');
    // 탭 내용을 갈아 끼우면 글 목록 폭 감시를 바로 푼다 — 숨은(크기 0) 목록은 빠질 때 알림이 다시 오지 않아 다음 커뮤니티 방문까지
    // 옛 글·이미지 하위 트리를 쥐었다(37차 리뷰). 커뮤니티 탭은 아래에서 새 목록으로 다시 건다(이어 붙이기는 같은 목록이라 그대로).
    if (!append) this.watchPostWidth(null);
    if (!box) return;
    const d = this.detail;
    if (this.tab === 'info') {
      box.innerHTML = infoTabHtml(d, this.overview);
      // 받는 중이면 다시 시작하지 않는다 — 응답 전에 정보 탭으로 돌아오면 같은 묶음을 두 번 받았다(40차 T-N45)
      if (this.overview === undefined && this.overviewPending !== this.channelId) this.loadOverview();
      this.loadDonors();
      return;
    }
    const kind = this.tab;
    if (kind === 'community') { await this.renderPosts(append); return; }
    // 같은 탭을 다시 그리면(탭을 다시 누름·오가기) 그 전에 보낸 '더 보기' 응답은 버린다 — 예전엔 탭 이름만 봐서,
    // 늦게 온 다음 쪽이 새로 그린 첫 쪽 앞뒤로 붙어 다시보기가 겹치고, 클립은 본 것으로 걸러져 영영 빠졌다.
    if (!append) this.tabRender = (this.tabRender || 0) + 1;
    const tabRender = this.tabRender;
    if (!append) {
      this.pages[kind] = 0;
      if (kind === 'clip') { this.clipCursor = null; this.clipSeen.clear(); }
      if (kind === 'vod') { this.vodSeen = new Set(); this.vodProgress = new Map(); }
      const skCard = '<div class="sk-card clip"><div class="sk thumb-sk"></div><div class="sk line"></div><div class="sk line short"></div></div>';
      box.innerHTML = kind === 'clip'
        ? `${clipSortBar(this.clipSort)}<div class="grid clip-grid" role="status" aria-busy="true" aria-label="불러오는 중">${skCard.repeat(8)}</div>`
        : skeletonGrid(8);
    }
    const seq = this.seq;
    try {
      const page = kind === 'vod'
        ? await api.channelVods(this.channelId, this.pages[kind], 24)
        : await api.channelClips(this.channelId, append ? this.clipCursor : null, 24, this.clipSort === 'popular');
      if (seq !== this.seq || this.tab !== kind || tabRender !== this.tabRender) return;
      if (kind === 'clip') {
        this.clipCursor = page.nextCursor;
        const got = page.items.length;
        page.items = page.items.filter((c) => !this.clipSeen.has(c.clipUID) && this.clipSeen.add(c.clipUID));
        // 받은 쪽이 모두 본 클립이면(인기순 커서가 같은 쪽을 돌려줄 때) 더 받지 않는다 — '더 보기'가 빈 쪽만 되풀이하지 않게.
        if (append && got && !page.items.length) page.hasMore = false;
      } else {
        // 다시보기는 쪽 번호라 사이에 새 다시보기가 올라오면(방송 종료 직후) 앞 쪽 끝 카드가 다음 쪽에 또 온다 — 거른다.
        const seen = this.vodSeen || (this.vodSeen = new Set());
        page.items = page.items.filter((v) => v.videoNo == null || (!seen.has(v.videoNo) && seen.add(v.videoNo)));
      }
      const cards = page.items.map((x) => (kind === 'vod' ? vodCard(x, this.vodProgress.get(String(x.videoNo))) : clipCard(x, { noChannel: true }))).join(''); // [69차] 채널 화면 — 줄마다 같은 채널 이름 대신 날짜
      const head = kind === 'clip' ? clipSortBar(this.clipSort) : '';
      const gridCls = `grid${kind === 'clip' ? ' clip-grid' : ''}`;
      if (!append) {
        box.innerHTML = head + (page.items.length || page.hasMore
          ? `<div class="${gridCls}">${cards}</div>`
          : emptyState(kind === 'vod' ? '다시보기가 없습니다' : '클립이 없습니다'));
      } else {
        let grid = box.querySelector('.grid');
        if (!grid) { box.insertAdjacentHTML('beforeend', `<div class="${gridCls}"></div>`); grid = box.querySelector('.grid'); }
        grid.insertAdjacentHTML('beforeend', cards);
      }
      if (!page.hasMore && !box.querySelector('.grid > *')) {
        box.innerHTML = head + emptyState(kind === 'vod' ? '다시보기가 없습니다' : '클립이 없습니다');
      }
      box.querySelector('.load-more')?.remove();
      if (page.hasMore) box.insertAdjacentHTML('beforeend', '<button class="btn load-more" data-ch="more">더 보기</button>');
      // [73차] 클립을 열면 옆 목록이 이 탭의 다음 쪽(같은 정렬)을 이어 받게 커서·정렬·제목을 격자에 남긴다(media.js noteClipSource).
      //   예전엔 탭에 '더 보기'가 있어도 받은 카드 끝에서 다음·자동 넘김이 멈췄고, 옆 목록 제목은 '이어 볼 클립'이었다.
      const clipGrid = kind === 'clip' ? box.querySelector('.grid') : null;
      if (clipGrid) {
        const name = this.detail?.channelName || this.detail?.channel?.channelName || '';
        clipGrid.dataset.clipLabel = name ? `${name}의 ${this.clipSort === 'popular' ? '인기' : '최신'} 클립` : '';
        if (page.hasMore && this.clipCursor) clipGrid.dataset.clipMore = JSON.stringify({ channelId: this.channelId, cursor: this.clipCursor, popular: this.clipSort === 'popular' });
        else delete clipGrid.dataset.clipMore;
      }
      if (kind === 'vod') fillVodProgress(box, this.vodProgress); // 본 만큼 막대 — 그린 뒤 한 번 묻는다(실패하면 막대 없이)
    } catch (e) {
      if (seq !== this.seq || this.tab !== kind || tabRender !== this.tabRender) return; // 그사이 다른 탭 — 그 탭을 오류로 덮지 않는다
      if (!append) box.innerHTML = errorState(kind === 'vod' ? '다시보기를 불러오지 못했습니다' : '클립을 불러오지 못했습니다', e);
      else { this.pages[kind] -= 1; toast(`더 불러오지 못했습니다 — ${friendlyError(e)}`, 3000); } // 다음 "더 보기"가 같은 쪽을 다시 받게
    }
  }

  /** 정보 탭 묶음 — 마지막 방송·최근 다시보기·인기 클립·내 시청 기록·팔로우. 오면 카드 속만 채운다. */
  async loadOverview() {
    const seq = ++this.overviewSeq;
    const id = this.channelId;
    this.overviewPending = id;
    let ov;
    try { ov = await api.channelOverview(id); } catch { ov = null; }
    if (seq === this.overviewSeq) this.overviewPending = null;
    if (seq !== this.overviewSeq || id !== this.channelId) return;
    this.overview = ov;
    this.paintFollow();
    const box = this.body.querySelector('.channel-tab-body');
    if (this.tab === 'info' && box && this.detail) { fillOverview(box, this.detail, ov); this.place.again(); }
  }

  /** 이번 주 후원 순위 카드 — 따로 받아 정보 탭 격자 끝에 붙인다. 실패·빈 순위면 붙이지 않는다. */
  async loadDonors() {
    const id = this.channelId;
    if (!id) return;
    if (this.donors && this.donors.id === id && Date.now() - this.donors.at < 5 * 60 * 1000) { this.paintDonors(); return; }
    if (this.donorsPending === id) return; // 받는 중 — 오면 그때 칠한다
    this.donorsPending = id;
    let list = null;
    let failed = false;
    try { list = await api.donationRanking(id, 10); } catch { list = null; failed = true; }
    if (this.donorsPending === id) this.donorsPending = null;
    if (id !== this.channelId) return;
    // 실패도 잠깐 기억한다 — 정보 탭을 오갈 때마다 다시 묻지 않게(⌘R 은 다시 묻는다). 실패는 30초만 — 예전엔 성공과 같은 5분 동안
    // 빈 순위로 남았다(40차 T-N44).
    this.donors = { id, list: Array.isArray(list) ? list : [], at: failed ? Date.now() - (5 * 60 - 30) * 1000 : Date.now() };
    this.paintDonors();
  }

  paintDonors() {
    const grid = this.body.querySelector('.channel-tab-body > .ci-grid');
    if (!grid || this.tab !== 'info') return;
    const d = this.donors;
    const list = d && d.id === this.channelId ? d.list.filter((r) => r && r.nickname != null).slice(0, 10) : [];
    const old = grid.querySelector(':scope > [data-ci="donors"]');
    if (!list.length) { old?.remove(); return; }
    const html = donorsCardHtml(list);
    if (old) old.outerHTML = html; else grid.insertAdjacentHTML('beforeend', html);
  }

  async onClick(e) {
    const ext = e.target.closest('a[data-ext]');
    if (ext) {
      e.preventDefault();
      api.openExternal(ext.href).catch((er) => toast(friendlyError(er)));
      return;
    }
    const goto = e.target.closest('[data-ch-goto]');
    if (goto) {
      // 키보드로 누른 '모두 보기'는 정보 탭과 함께 지워진다 — 초점을 고른 탭으로(예전엔 문서 처음으로 떨어졌다).
      const kb = goto === document.activeElement;
      const t = this.body.querySelector(`.channel-tabs [data-tab="${CSS.escape(goto.dataset.chGoto)}"]`);
      t?.click();
      if (kb) t?.focus({ preventScroll: true });
      return;
    }
    const tab = e.target.closest('[data-tab]');
    if (tab) {
      // 이미 고른 탭을 다시 누르면 그대로 둔다 — 예전엔 '더 보기'로 쌓은 목록을 첫 쪽으로 되돌리고 다시 받았다(40차 T-R01).
      if (tab.dataset.tab === this.tab) return;
      const order = CHANNEL_TABS.map(([id]) => id);
      const dir = Math.sign(order.indexOf(tab.dataset.tab) - order.indexOf(this.tab));
      this.tab = tab.dataset.tab;
      const box = this.body.querySelector('.channel-tab-body');
      syncTabs(tab.closest('[role="tablist"]'), this.tab, box, 'channel');
      box.classList.add('mo-enter'); // 새 탭의 카드·묶음은 차례로 떠오른다
      this.body.querySelector('.channel-hero')?.classList.remove('mo-enter'); // 머리 등장은 끝났다 — 내용 지연을 걷는다
      this.renderTab();
      tabSwap(box, dir);
      return;
    }
    const vod = e.target.closest('[data-vod-no]');
    if (vod) {
      window.dispatchEvent(new CustomEvent('cview:open-vod', { detail: { videoNo: Number(vod.dataset.vodNo) } }));
      return;
    }
    const clip = e.target.closest('[data-clip-uid]');
    if (clip) {
      window.dispatchEvent(new CustomEvent('cview:open-clip', { detail: { clipUid: clip.dataset.clipUid } }));
      return;
    }
    const action = e.target.closest('[data-ch]');
    if (!action) return;
    const c = this.detail && this.detail.channel;
    switch (action.dataset.ch) {
      case 'back': this.onBack(); break;
      case 'play': this.onPlay(this.channelId); break;
      case 'multi': this.onAddMulti?.(this.channelId); break;
      case 'external': api.openExternal(`https://chzzk.naver.com/${encodeURIComponent(this.channelId)}`).catch((er) => toast(friendlyError(er))); break;
      case 'follow': {
        const f = this.overview && this.overview.follow;
        if (!f || this.followBusy || !this.detail) break;
        const name = this.detail.channelName || this.detail.channel?.channelName || '';
        const next = !f.following;
        if (!next && !(await confirmUnfollow(name))) break;
        this.followBusy = true;
        action.setAttribute('aria-busy', 'true');
        try {
          const id = this.channelId;
          const res = await setFollow(id, name, next); // 성공하면 CHANNEL_SOCIAL_EVENT 로 단추·정보 탭을 맞춘다
          if (res !== null && id === this.channelId && this.overview?.follow) {
            // 팔로우 시작일은 오늘(다시 팔로우하면 새로 매겨진다), 끊으면 지운다 — 정보 탭 '내 팔로우'가 옛 날짜를 보이지 않게
            Object.assign(this.overview.follow, { following: res, followDate: res ? new Date().toISOString() : null });
            this.paintFollow();
            const box = this.body.querySelector('.channel-tab-body');
            if (this.tab === 'info' && box && this.detail) fillOverview(box, this.detail, this.overview);
          }
        } finally {
          this.followBusy = false;
          action.removeAttribute('aria-busy');
        }
        break;
      }
      case 'favorite': {
        // 저장하는 동안 다시 누른 것은 버린다 — 예전엔 빠르게 두 번 누르면 둘 다 같은 값(추가)을 보내 토스트가 두 번 뜨고
        // 원래대로 돌아가지 않았다.
        if (this.favoriteBusy) break;
        this.favoriteBusy = true;
        const next = !this.detail.isFavorite;
        // 누른 채널을 붙잡아 둔다 — 저장 중 ⌘[·카드로 다른 채널로 옮기면 예전엔 응답 뒤 그 채널의 별을 바꾸고 그 채널 id 로
        // 즐겨찾기 바뀜을 알려 사이드바·상단 바가 엉뚱한 채널을 즐겨찾기로 보였다(57차).
        const favId = this.channelId;
        const favDetail = this.detail;
        try {
          await api.favoriteSet(favId, next, c.channelName, c.channelImageUrl || null);
          favDetail.isFavorite = next;
          channelSocialChanged(favId, { favorite: next }); // 상단 바 별·사이드바도 따라간다
          toast(next ? '즐겨찾기에 추가했습니다' : '즐겨찾기에서 뺐습니다', 1500);
          if (this.detail !== favDetail) break; // 그사이 다른 채널(또는 새로 받은 상세) — 이벤트 처리기가 맞춘다
          // 별만 바꾼다 — 예전엔 화면 전체를 다시 그려 다시보기·클립 탭이 첫 쪽부터 다시 받혔다('더 보기'로 넓힌 목록을 잃음).
          this.paintStar(next);
        } catch (er) { toast(friendlyError(er)); } finally { this.favoriteBusy = false; }
        break;
      }
      case 'memo': this.editMemo(); break;
      case 'overview-retry': {
        this.overview = undefined;
        const box = this.body.querySelector('.channel-tab-body');
        if (this.tab === 'info' && box) fillOverview(box, this.detail, undefined);
        this.loadOverview();
        break;
      }
      case 'notify': this.editNotify(action); break;
      case 'clip-sort': {
        const sort = action.dataset.sort === 'popular' ? 'popular' : 'latest';
        if (sort === this.clipSort) break;
        this.clipSort = sort;
        try { localStorage.setItem(CLIP_SORT_KEY, sort); } catch { /* 이번 실행만 */ }
        // 탭 속이 로딩으로 바뀌어 누른 정렬 단추가 지워진다 — 키보드로 눌렀으면 다 그린 뒤 고른 정렬 단추로 초점을 돌려준다.
        const kb = action === document.activeElement;
        await this.renderTab();
        if (kb && !action.isConnected && !this.body.contains(document.activeElement)) this.body.querySelector(`[data-ch="clip-sort"][data-sort="${sort}"]`)?.focus({ preventScroll: true });
        break;
      }
      case 'post': {
        const id = action.closest('[data-post-id]')?.dataset.postId;
        if (id) api.openExternal(`https://chzzk.naver.com/${encodeURIComponent(this.channelId)}/community/detail/${encodeURIComponent(id)}`).catch((er) => toast(friendlyError(er)));
        break;
      }
      case 'post-expand': {
        const t = action.previousElementSibling;
        const kb = action === document.activeElement;
        if (t) {
          t.classList.remove('clamped');
          for (const a of t.querySelectorAll('a[tabindex="-1"]')) a.removeAttribute('tabindex');
        }
        action.remove();
        // 누른 단추가 빠진다 — 키보드로 눌렀으면 펼친 글로 초점을 옮긴다(예전엔 문서 처음으로 떨어졌다, 40차 T-D14).
        if (kb && t) { t.tabIndex = -1; t.focus({ preventScroll: true }); }
        break;
      }
      case 'more':
        // 받는 동안 두 번 눌러 쪽이 건너뛰거나 순서가 섞이지 않게
        if (action.disabled) break;
        {
          // 키보드로 눌렀으면 붙은 첫 항목으로 초점을 옮긴다 — 누른 단추는 새 단추로 바뀌어 초점이 사라졌다(40차 T-D16).
          // 잠그기 전에 본다 — Chromium 은 초점 든 단추를 disabled 로 바꾸는 즉시 초점을 뺀다.
          const kb = action === document.activeElement;
          action.disabled = true;
          action.textContent = '불러오는 중…'; // [69차] 검색 '더 보기'처럼 받는 중임을 글로도
          this.pages[this.tab] += 1;
          const list = this.body.querySelector('.channel-tab-body .grid, .channel-tab-body .channel-posts');
          const had = list ? list.children.length : 0;
          await this.renderTab(true);
          if (action.isConnected) { action.disabled = false; action.textContent = '더 보기'; } else if (kb && list && list.isConnected && !this.body.contains(document.activeElement)) {
            const first = list.children[had];
            const target = first && (first.matches('[tabindex], button, a[href]') ? first : first.querySelector('button, a[href], [tabindex="0"]'));
            (target || this.body.querySelector('.channel-tab-body .load-more'))?.focus({ preventScroll: false });
          }
        }
        break;
      default: break;
    }
  }

  /** 커뮤니티 탭 — 방송 일정·휴방 공지 같은 채널 글(한 쪽 10개). 예전엔 멀티라이브 정보 칸에서만 볼 수 있었다. */
  async renderPosts(append = false) {
    const box = this.body.querySelector('.channel-tab-body');
    if (!box) return;
    if (!append) {
      this.tabRender = (this.tabRender || 0) + 1;
      this.pages.community = 0;
      this.postSeen = new Set();
      box.innerHTML = loadingState();
    }
    const tabRender = this.tabRender;
    const seq = this.seq;
    try {
      const page = await api.channelPosts(this.channelId, this.pages.community);
      if (seq !== this.seq || this.tab !== 'community' || tabRender !== this.tabRender) return;
      // 쪽 번호 방식 — 넘기는 사이 새 글이 올라오면 앞 쪽 끝 글이 또 온다(다시보기·클립과 같은 거르기)
      const items = page.items.filter((p) => p.postId == null || (!this.postSeen.has(p.postId) && this.postSeen.add(p.postId)));
      const html = items.map(postHtml).join('');
      // 첫 쪽이 비었어도 다음 쪽이 있으면(hasMore) 글 목록 틀과 '더 보기'를 둔다 — 예전엔 '글이 없습니다'를 그리고 더 보기를 붙여,
      // 눌러 받은 글을 붙일 목록이 없어 사라졌다(39차 N07).
      if (!append) {
        box.innerHTML = page.items.length || page.hasMore ? `<div class="mwi-posts channel-posts">${html}</div>` : emptyState('커뮤니티 글이 없습니다');
      } else {
        let list = box.querySelector('.channel-posts');
        if (!list) { box.insertAdjacentHTML('afterbegin', '<div class="mwi-posts channel-posts"></div>'); list = box.querySelector('.channel-posts'); }
        list.insertAdjacentHTML('beforeend', html);
      }
      // 끝까지 받았는데 글이 하나도 없으면 빈 안내로
      if (!page.hasMore && !box.querySelector('.channel-posts > *')) box.innerHTML = emptyState('커뮤니티 글이 없습니다');
      box.querySelector('.load-more')?.remove();
      if (page.hasMore) box.insertAdjacentHTML('beforeend', '<button class="btn load-more" data-ch="more">더 보기</button>');
      this.watchPostWidth(box.querySelector('.channel-posts'));
      afterLayout(box, () => markLongPosts(box));
    } catch (e) {
      if (seq !== this.seq || this.tab !== 'community' || tabRender !== this.tabRender) return;
      if (!append) box.innerHTML = errorState('커뮤니티 글을 불러오지 못했습니다', e);
      else { this.pages.community -= 1; toast(`더 불러오지 못했습니다 — ${friendlyError(e)}`, 3000); }
    }
  }

  /**
   * 글 목록 폭이 바뀌면(창·사이드바·인사이트 패널) 접힌 글을 다시 잰다 — 줄 수는 폭에 따라 바뀌는데 예전엔 처음 한 번만 재어,
   * 넓을 때 다섯 줄 안이던 글이 창을 좁히면 다섯 줄에서 잘린 채 '더 보기'가 없어 끝까지 읽을 수 없었다(37차 R01).
   * 재기는 크기 감시 알림(레이아웃 뒤)에서만 — 높이만 바뀐 알림(펼치기·사진 도착·더 보기)은 건너뛴다. 숨으면(폭 0) 보이게 될 때 잰다.
   * 목록을 새로 그리면 앞 목록 감시를 놓는다(떨어진 옛 목록을 붙잡지 않게).
   */
  watchPostWidth(list) {
    if (list === this.postList) return;
    if (this.postList) this.postRO?.unobserve(this.postList); // ResizeObserver 가 없으면 감시자도 없다
    this.postList = list || null;
    this.postWidth = 0;
    if (!list || typeof ResizeObserver !== 'function') return;
    this.postRO ||= new ResizeObserver((entries) => {
      for (const e of entries) {
        const w = e.contentRect.width; // 반올림하지 않는다 — 그리드 열이 바뀌는 소수 폭 차이(771.75→772.25)도 다시 잰다
        if (e.target !== this.postList) continue;
        if (!e.target.isConnected) { this.watchPostWidth(null); continue; } // 탭을 바꿔 목록이 빠졌다(크기 0 알림이 온다)
        if (!w) continue;
        // 재기는 지금(레이아웃 뒤라 공짜), 쓰기는 다음 프레임 그리기 전에 — 이 알림 안에서 '더 보기'를 바꾸면 목록 높이가 같은 깊이에서
        // 바뀌어 WebKit 이 "ResizeObserver loop completed with undelivered notifications" 오류를 냈다.
        if (this.postWidth && w !== this.postWidth) { const fits = measureLongPosts(e.target, true); requestAnimationFrame(() => applyLongPosts(fits)); }
        this.postWidth = w;
      }
    });
    this.postRO.observe(list);
  }

  /** 채널별 알림 (SET-13) — 방송 시작·카테고리·제목 변경. 전역 스위치는 설정 › 일반. */
  /** 🔔 말풍선 닫기 — 바깥 누르기·스크롤 감시·초점 가두기도 함께 거둔다. */
  closeNotify({ cancel = true } = {}) {
    // 바깥 누르기·스크롤·크기 리스너와 초점 가두기 풀기·aria-expanded 는 popover.js 의 close 한 번으로(열 때 맡겼다).
    this.notifyHandle?.close();
    this.notifyHandle = null;
    if (cancel) this.notifySeq = (this.notifySeq || 0) + 1; // 설정을 읽는 중이던 말풍선은 열지 않는다(화면을 떠남·다시 그림)
    this.notifyAnchor = null;
    this.notifyPop?.remove();
    this.notifyPop = null;
  }

  async editNotify(anchor) {
    if (this.notifyPop?.isConnected && this.notifyAnchor === anchor) {
      this.closeNotify();
      return;
    }
    this.closeNotify({ cancel: false }); // 순번은 아래에서 한 번만 올린다 — 마지막 누름이 연다
    // 설정을 읽는 동안 다시 누르면 두 번째 호출만 팝업을 띄운다 — 예전엔 둘 다 붙어 팝업이 겹쳐 열렸다.
    const seq = (this.notifySeq = (this.notifySeq || 0) + 1);
    let all = {};
    try { all = (await api.settingsGet()).channelNotifications?.settings || {}; } catch { /* 기본값 */ }
    if (seq !== this.notifySeq || !anchor.isConnected) return;
    document.querySelector('.notify-pop')?.remove();
    const id = this.channelId;
    const name = this.detail?.channelName || this.detail?.channel?.channelName || id;
    const cur = all[id] || { channelId: id, channelName: name, notifyOnLive: true, notifyOnCategoryChange: true, notifyOnTitleChange: true };
    const pop = document.createElement('div');
    pop.className = 'notify-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', `${name} 알림`);
    const row = (k, l) => `<label class="setting"><span class="setting-label">${l}</span><span class="toggle"><input type="checkbox" data-nk="${k}" ${cur[k] ? 'checked' : ''}><span></span></span></label>`;
    pop.innerHTML = `<strong>${esc(name)} 알림</strong>${row('notifyOnLive', '방송 시작')}${row('notifyOnCategoryChange', '카테고리 변경')}${row('notifyOnTitleChange', '제목 변경')}<small class="muted">팔로우한 채널만 · 전체 켜기/끄기는 설정 › 일반</small>`;
    document.body.append(pop);
    this.notifyPop = pop;
    this.notifyAnchor = anchor;
    // 바깥 누르기(거품 단계, 같은 틱에 닫혔으면 달지 않는다)는 말풍선을 닫는다. 지우기는 closeNotify 가 한다.
    const handle = openPopover(pop, { anchor, outsideCapture: false, onDismiss: () => this.closeNotify(), onClose: () => {} });
    this.notifyHandle = handle;
    const place = () => {
      if (!anchor.isConnected || !pop.isConnected) { this.closeNotify(); return; }
      const r = anchor.getBoundingClientRect();
      // 아래 자리가 모자라면(짧은 창) 창 안으로 끌어올린다 — 예전엔 아래가 잘렸다.
      pop.style.top = `${Math.max(12, Math.min(r.bottom + 8, window.innerHeight - pop.offsetHeight - 12))}px`;
      pop.style.left = `${Math.max(12, Math.min(window.innerWidth - 292, r.right - 280))}px`;
    };
    place();
    handle.listen(this.root, 'scroll', place, { capture: true, passive: true });
    handle.listen(window, 'resize', place);
    handle.onCleanup(trapFocus(pop, { restore: false }));
    // 키보드 — 열면 첫 칸으로, Esc 로 닫고 연 단추로 돌아간다(감사 UX-H10).
    pop.querySelector('input')?.focus({ preventScroll: true });
    pop.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      this.closeNotify();
      anchor.focus({ preventScroll: true });
    });
    pop.addEventListener('change', async (e) => {
      const box = e.target;
      const k = box.dataset.nk;
      if (!k) return;
      const on = box.checked;
      cur[k] = on;
      cur.channelName = name;
      try {
        const fresh = (await api.settingsGet()).channelNotifications?.settings || {};
        await api.settingsUpdate('channelNotifications', { settings: { ...fresh, [id]: cur } });
      } catch (er) {
        // 저장하지 못했으면 체크와 기억한 값을 되돌린다 — 예전엔 켜진 것처럼 보였지만 저장되지 않았다.
        cur[k] = !on;
        if (box.checked === on) box.checked = !on;
        toast(friendlyError(er));
      }
    });
  }

  /** 즐겨찾기 별만 다시 그린다. pop — 켜면 톡 튄다. */
  /**
   * [73차] 머리의 팔로우 단추 — 로그인해 팔로우 상태를 알 때만(정보 탭 묶음의 follow) 보인다. 예전엔 채널 화면에서 팔로우할 길이
   *   없어 라이브를 열어 시청 상단 바에서 눌러야 했다.
   */
  paintFollow() {
    const btn = this.body.querySelector('[data-ch="follow"]');
    if (!btn) return;
    const f = this.overview && this.overview.follow;
    btn.hidden = !f;
    if (!f) return;
    const on = Boolean(f.following);
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.textContent = on ? '팔로잉' : '팔로우';
    btn.title = on ? '팔로우 끊기' : '이 채널 팔로우';
  }

  paintStar(pop) {
    const star = this.body.querySelector('[data-ch="favorite"]');
    if (!star || !this.detail) return;
    const on = Boolean(this.detail.isFavorite);
    star.classList.toggle('on', on);
    star.title = on ? '즐겨찾기 해제' : '즐겨찾기';
    // 낭독 이름도 — a11y.js 는 붙을 때 한 번만 title 을 옮겨, 별만 다시 그리면 이름이 반대 상태로 남았다.
    if (star.hasAttribute('aria-label')) star.setAttribute('aria-label', star.title);
    star.innerHTML = on ? ICON_STAR : ICON_STAR_LINE;
    star.classList.remove('mo-pop');
    // 줄이기면 애니메이션이 꺼져 있다 — 재시작용 offsetWidth(강제 레이아웃)를 읽지 않는다(41차 M-08).
    if (pop && !motionReduced()) { void star.offsetWidth; star.classList.add('mo-pop'); }
  }

  editMemo() {
    if (this.memoSheet?.isConnected) {
      this.memoSheet.querySelector('textarea')?.focus();
      return;
    }
    // 연 채널을 붙잡아 둔다 — 시트는 body 에 붙어 ⌘[·마우스 뒤로 가기로 다른 채널 화면이 되어도 남는데, 예전엔 저장할 때의
    // this.channelId 로 써서 앞 채널의 메모가 지금 채널에 저장됐다.
    const channelId = this.channelId;
    const detail = this.detail;
    const ch = detail.channel || {};
    const dialog = document.createElement('div');
    dialog.className = 'sheet-scrim';
    dialog.innerHTML = `
      <form class="sheet" role="dialog" aria-modal="true" aria-label="채널 메모">
        <h2>${esc(this.detail.channel.channelName)} 메모</h2>
        <textarea maxlength="500" placeholder="이 채널에 대해 기억할 것을 적어 두세요" aria-describedby="memo-hint">${esc(this.detail.memo || '')}</textarea>
        <div class="sheet-actions memo-actions"><span class="memo-hint" id="memo-hint"><span data-memo-count></span> · ${kbd('⌘Enter')} 저장</span><button type="button" class="btn" data-sheet="cancel">취소</button><button type="submit" class="btn primary">저장</button></div>
      </form>`;
    document.body.append(dialog);
    this.memoSheet = dialog;
    const area = dialog.querySelector('textarea');
    const saveBtn = dialog.querySelector('button[type="submit"]');
    const release = trapFocus(dialog.querySelector('form')); // 초점을 가두고 닫으면 메모 단추로 돌려준다
    area.focus();
    const count = dialog.querySelector('[data-memo-count]');
    const paintCount = () => { count.textContent = `${area.value.length}/${area.maxLength}`; };
    paintCount();
    area.addEventListener('input', paintCount);
    // 여러 줄 칸이라 Enter 는 줄바꿈 — 저장은 ⌘Enter(Windows 는 Ctrl+Enter)
    area.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !imeComposing(e)) { e.preventDefault(); dialog.querySelector('form').requestSubmit(); } });
    let saving = false;
    const close = () => { if (this.memoSheet === dialog) this.memoSheet = null; release(); dismiss(dialog); };
    dialog.addEventListener('click', (e) => { if (e.target === dialog || e.target.closest('[data-sheet="cancel"]')) close(); });
    // 한글 조합 중 Esc 는 조합을 끝내는 키 — 예전엔 쓰던 메모가 저장 없이 시트와 함께 닫혔다(57차, 팔레트·검색 추천과 같은 판정)
    dialog.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !imeComposing(e)) close(); });
    dialog.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (saving) return;
      saving = true;
      setBusy(saveBtn, true);
      try {
        await api.memoSet(channelId, area.value, ch.channelName || '', ch.channelImageUrl || null);
        detail.memo = area.value.trim();
        // 시트를 연 사이 화면을 다시 불러왔으면(⌘R·온라인 복구) 새 상세에도 — 예전엔 '내 메모'와 다시 연 시트가 옛 글이었다.
        if (this.channelId === channelId && this.detail && this.detail !== detail) this.detail.memo = detail.memo;
        toast('메모를 저장했습니다', 1400);
        close();
        // 다시 그리면 trapFocus 가 돌려준 '쓰기/고치기' 단추가 떨어져 초점이 body 로 — 새 단추로 되돌린다
        if (this.channelId === channelId && this.tab === 'info') this.refocus('[data-ci="memo"] [data-ch="memo"]', this.renderTab());
      } catch (er) {
        saving = false;
        setBusy(saveBtn, false);
        toast(friendlyError(er));
      }
    });
  }
}
