// [76차] 클립 화면 오른쪽 빈 공간의 채널 인사이트 — 지금 재생 중인 클립 채널의 요약.
// 데이터는 채널 정보 탭과 같은 channel_detail·channel_overview 를 그대로 쓰고(새 API 없음), 칸 속은 channel-info.js 의
// 순수 HTML 함수로 그린다. 클립을 넘길 때마다 화면을 다시 그리므로(media.js openClip) 마지막 채널의 결과를 기억해 같은 채널이면
// 다시 받지 않는다. 받는 순번(seq)으로 앞 채널의 늦은 응답이 새 채널을 덮지 않게 한다.
// 옆 목록(최대 760px)을 다 채우고도 남는 폭이 있을 때만 보인다 — 좁은 창·가로 클립·세로 배치에서는 숨기고 받지도 않는다.
import { api } from './api.js';
import { esc, safeUrl, imageSrc } from './dom.js';
import { compactCount, friendlyError } from './cards.js';
import { channelBody, lastLiveBody, watchBody, watchTimeText, agoText, exactCount } from './channel-info.js';

/** 옆 목록(.media-side)의 가장 넓은 폭 — app-viewer.css `.page .media-layout.clip .media-side` 의 max-width 와 같다. */
export const DOCK_MAX = 760;
/** 인사이트 칸의 가장 좁은 폭 — 이보다 남는 폭이 적으면 숨긴다. */
export const INSIGHT_MIN = 260;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/></svg>';

/** 남는 폭으로 보일지 — layout 폭에서 무대 칸·옆 목록 최대 폭·사이 간격 둘을 빼고 INSIGHT_MIN 이상 남아야 한다. */
export function insightFits(layoutWidth, mainWidth, gap) {
  return layoutWidth - mainWidth - DOCK_MAX - 2 * gap >= INSIGHT_MIN;
}

const section = (title, body) => `<section class="ip-section clip-ins-sec"><h3>${esc(title)}</h3>${body}</section>`;
const tiles = (items) => `<div class="ip-tiles">${items.map(([v, l]) => `<div class="ip-tile"><strong>${esc(v)}</strong><span>${esc(l)}</span></div>`).join('')}</div>`;

/** 인기 클립 조회수 막대 — 가장 많이 본 클립을 100% 로. */
function clipBars(clips) {
  if (!clips) return '<p class="ci-note">클립을 불러오지 못했습니다</p>';
  const rows = clips.filter((c) => c && (c.clipTitle || c.readCount)).slice(0, 5);
  if (!rows.length) return '<p class="ci-note">클립이 없습니다</p>';
  const top = Math.max(1, ...rows.map((c) => Number(c.readCount) || 0));
  return `<ol class="ip-bars clip-ins-bars">${rows.map((c) => {
    const n = Number(c.readCount) || 0;
    return `<li><span class="ip-bar-row"><span class="ip-bar-name ellipsis" title="${esc(c.clipTitle || '')}">${esc(c.clipTitle || '제목 없음')}</span><span class="ip-bar-val">${esc(compactCount(n))}</span></span><span class="ip-track"><i class="ip-fill" style="width:${Math.max(4, Math.round((n / top) * 100))}%"></i></span></li>`;
  }).join('')}</ol>`;
}

/** 인사이트 칸 속 — 상태별(받는 중·실패·채널 없음·다 받음). 순수 HTML 이라 검사가 그대로 부른다. */
export function insightHtml(st, now = Date.now()) {
  if (!st || !st.channelId) return `<div class="ip-empty">채널 정보가 없는 클립입니다</div>`;
  if (st.status === 'loading') return `<div class="clip-ins-head"><span class="ip-head-icon">${ICON}</span><div class="ip-head-text"><strong>${esc(st.channelName || '채널')}</strong><small>채널 인사이트</small></div></div><div class="ip-skeleton" role="status" aria-label="불러오는 중"><span></span><span></span><span></span><span></span><i></i><i></i></div>`;
  if (st.status === 'error') return `<div class="ip-empty" role="alert">채널 인사이트를 불러오지 못했습니다<br><small>${esc(st.error || '')}</small><div><button type="button" class="btn sm" data-ins-retry>다시 시도</button></div></div>`;
  const { detail, ov } = st;
  const c = detail.channel || {};
  const live = detail.live || null;
  const img = safeUrl(c.channelImageUrl);
  const watch = ov ? ov.watch : null;
  const last = ov ? ov.lastLive : null;
  const head = `<div class="clip-ins-head">
      ${img ? `<img class="avatar" src="${esc(imageSrc(img, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : `<span class="ip-head-icon">${ICON}</span>`}
      <div class="ip-head-text"><button type="button" class="link-btn clip-ins-name" data-media="channel" data-channel-id="${esc(st.channelId)}" title="채널 정보">${esc(c.channelName || st.channelName || '채널')}</button><small>채널 인사이트${live ? ' · <b class="clip-ins-live">LIVE</b>' : ''}</small></div>
    </div>`;
  const tileItems = [
    [compactCount(c.followerCount || 0), '팔로워'],
    live ? [`${compactCount(live.viewerCount || 0)}명`, '지금 시청자'] : [last && last.closeDate ? agoText(last.closeDate, now) : '기록 없음', '마지막 방송'],
    [watch && watch.sessionCount ? watchTimeText(watch.totalSeconds) : '없음', '내 시청 시간'],
    [ov && Number.isFinite(ov.vodTotal) ? `${exactCount(ov.vodTotal)}개` : '—', '다시보기'],
  ];
  const broadcast = live
    ? section('지금 방송', `<p class="ci-title">${esc(live.liveTitle || '제목 없음')}</p>${live.categoryName ? `<div class="ci-chips"><span class="ci-chip cat">${esc(live.categoryName)}</span></div>` : ''}`)
    : section('마지막 방송', ov ? lastLiveBody(last, now) : '<p class="ci-note">불러오지 못했습니다</p>');
  return `${head}
    ${tiles(tileItems)}
    ${section('채널', channelBody(c, ov ? ov.follow || null : null, now))}
    ${broadcast}
    ${section('내 시청 기록', ov ? watchBody(watch, now) : '<p class="ci-note">불러오지 못했습니다</p>')}
    ${section('인기 클립 조회수', clipBars(ov ? ov.popularClips : null))}`;
}

export class ClipInsight {
  constructor(root) {
    this.root = root; // MediaPage 의 화면(.page-media)
    this.seq = 0;
    this.state = null; // { channelId, channelName, status: 'loading'|'ready'|'error', detail, ov, error }
    this.channelId = '';
    this.channelName = '';
    const fit = () => this.fit();
    if (typeof ResizeObserver === 'function') new ResizeObserver(fit).observe(root);
    window.addEventListener('resize', fit);
    root.addEventListener('click', (e) => {
      if (!e.target.closest('[data-ins-retry]')) return;
      const kb = e.target.closest('[data-ins-retry]') === document.activeElement;
      this.load(this.channelId, this.channelName);
      if (kb) this.aside()?.focus({ preventScroll: true });
    });
  }

  aside() {
    return this.root.querySelector('.media-layout.clip .clip-insight');
  }

  /** 새로 그린 클립 화면에 칸을 붙인 뒤 부른다 — 같은 채널이면 기억한 결과를 바로 보인다. */
  mount(channelId, channelName) {
    this.channelId = channelId || '';
    this.channelName = channelName || '';
    this.fit();
  }

  /** 남는 폭을 재어 보이거나 숨긴다. 보이게 됐는데 이 채널 결과가 없으면 받는다. */
  fit() {
    const aside = this.aside();
    if (!aside) return;
    const layout = aside.parentElement;
    const main = layout.querySelector('.media-main');
    let show = false;
    if (!this.root.hidden && main && !layout.classList.contains('landscape')) {
      const cs = getComputedStyle(layout);
      if (cs.flexDirection === 'row') show = insightFits(layout.clientWidth, main.getBoundingClientRect().width, parseFloat(cs.columnGap) || 0);
    }
    if (layout.classList.contains('has-insight') !== show) layout.classList.toggle('has-insight', show);
    if (aside.hidden === show) aside.hidden = !show;
    if (!show) return;
    const st = this.state;
    const same = st && st.channelId === this.channelId;
    // 실패했던 채널은 새 클립 화면(아직 그리지 않은 칸)에서 한 번 더 받아 본다
    if (this.channelId && (!same || (st.status === 'error' && !aside.dataset.state))) this.load(this.channelId, this.channelName);
    else this.paint();
  }

  async load(channelId, channelName) {
    const seq = ++this.seq;
    this.state = { channelId, channelName, status: 'loading' };
    this.paint();
    let detail;
    let ov;
    try {
      [detail, ov] = await Promise.all([api.channelDetail(channelId), api.channelOverview(channelId).catch(() => null)]);
    } catch (e) {
      if (seq !== this.seq) return;
      this.state = { channelId, channelName, status: 'error', error: friendlyError(e) };
      this.paint();
      return;
    }
    if (seq !== this.seq) return; // 그사이 다른 채널을 받기 시작했다 — 늦은 응답은 버린다
    this.state = { channelId, channelName, status: 'ready', detail: detail || {}, ov };
    this.paint();
  }

  paint() {
    const aside = this.aside();
    if (!aside || aside.hidden) return;
    const st = this.state && this.state.channelId === this.channelId ? this.state : (this.channelId ? { channelId: this.channelId, channelName: this.channelName, status: 'loading' } : null);
    const key = st ? `${st.channelId}|${st.status}` : '';
    if (aside.dataset.state === key) return; // 같은 내용이면 다시 쓰지 않는다(스크롤·초점 유지)
    aside.dataset.state = key;
    aside.dataset.channelId = st ? st.channelId : '';
    aside.setAttribute('aria-busy', String(Boolean(st && st.status === 'loading')));
    aside.innerHTML = insightHtml(st);
  }
}
