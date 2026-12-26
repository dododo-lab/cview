// 팔로잉 "전체 채널" 정보 — 팔로우 날짜·라이브 알림·인증(팔로잉 목록 응답 personalData·verifiedMark),
// 팔로워 수(채널 정보)와 마지막 방송(종료된 채널의 live-detail closeDate)을 모아 보여 준다.
// - 순수 함수(날짜 해석·정렬·요약)는 위에, 화면에 보이는 행만 천천히 채우는 FollowExtras 는 아래.
// - 팔로워 수·마지막 방송은 채널마다 요청이 하나씩이라 보이는 행만, 동시에 2개씩, 앱 실행 중 10분 기억한다.
import { api } from './api.js';
import { esc, calendarDaysBetween } from './dom.js';
import { compactCount } from './cards.js';
import { verifiedBadge } from './verified-badge.js';

const DAY = 24 * 60 * 60 * 1000;

/** 팔로우 날짜 원문(`2024-02-19 23:28:11`, KST) → ms. 시간대가 없으면 KST 로 본다. 모르면 NaN. */
export function parseFollowDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  // 날짜만 온 경우에도 KST 자정으로 해석한다. 날짜에 바로 +09:00을 붙이면 유효한 ISO 시각이 아니다.
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00` : s.replace(' ', 'T');
  return Date.parse(/([zZ]|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}+09:00`);
}

/** "오늘" / "3일 전" / "5개월 전" / "2년 전". 한 달 안은 달력 날짜로 센다 — 24시간 단위로 세면 어젯밤 방송이 아침에 '오늘'이었다. */
export function agoText(t, now = Date.now()) {
  if (!Number.isFinite(t)) return '';
  const elapsed = Math.floor((now - t) / DAY);
  const days = elapsed < 31 ? Math.max(0, calendarDaysBetween(t, now)) : elapsed;
  if (days < 1) return '오늘';
  if (days < 31) return `${days}일 전`;
  if (days < 365) return `${Math.floor(days / 30.44)}개월 전`;
  return `${Math.floor(days / 365.25)}년 전`;
}

/** 팔로우 기간 — "팔로우 12일째" / "팔로우 3개월째" / "팔로우 2년째". */
export function followAgeText(t, now = Date.now()) {
  if (!Number.isFinite(t)) return '';
  const days = Math.max(0, Math.floor((now - t) / DAY));
  if (days < 31) return `팔로우 ${days + 1}일째`;
  if (days < 365) return `팔로우 ${Math.floor(days / 30.44)}개월째`;
  return `팔로우 ${Math.floor(days / 365.25)}년째`;
}

export const FOLLOW_SORTS = [
  { id: 'live', label: '방송 중 먼저' },
  { id: 'name', label: '이름순' },
  { id: 'newest', label: '최근 팔로우' },
  { id: 'oldest', label: '오래된 팔로우' },
];

export const FOLLOW_FILTERS = [
  { id: 'all', label: '전체' },
  { id: 'live', label: '방송 중' },
  { id: 'offline', label: '오프라인' },
  { id: 'notify', label: '알림 켬' },
];

/** 필터·검색·정렬 — 순수 함수. 팔로우 날짜를 모르는 채널은 날짜순에서 맨 뒤. */
export function arrangeFollowed(channels, { sort = 'live', filter = 'all', query = '' } = {}) {
  const q = query.trim().toLowerCase();
  const list = channels.filter((c) => {
    if (filter === 'live' && !c.isLive) return false;
    if (filter === 'offline' && c.isLive) return false;
    if (filter === 'notify' && c.notification !== true) return false;
    return !q || String(c.channelName || '').toLowerCase().includes(q);
  });
  const name = (a, b) => String(a.channelName).localeCompare(String(b.channelName), 'ko');
  // 날짜는 채널마다 한 번만 푼다 — 예전엔 비교마다 두 번씩(500채널이면 약 9천 번) 정규화·Date.parse 했다(40차 T-R14)
  const dates = sort === 'newest' || sort === 'oldest' ? new Map(list.map((c) => [c, parseFollowDate(c.followDate)])) : null;
  const date = (c) => dates.get(c);
  list.sort((a, b) => {
    if (sort === 'name') return name(a, b);
    if (sort === 'newest' || sort === 'oldest') {
      const da = date(a), db = date(b);
      if (Number.isFinite(da) !== Number.isFinite(db)) return Number.isFinite(da) ? -1 : 1;
      if (Number.isFinite(da) && da !== db) return sort === 'newest' ? db - da : da - db;
      return name(a, b);
    }
    return (b.isLive - a.isLive) || ((b.viewerCount || 0) - (a.viewerCount || 0)) || name(a, b);
  });
  return list;
}

/** 요약 — 알림·인증 수, 가장 오래된 팔로우, 최근 30일 새 팔로우. 응답에 없는 값은 null. */
export function followedSummary(channels, now = Date.now()) {
  const dated = channels.map((c) => ({ c, t: parseFollowDate(c.followDate) })).filter((x) => Number.isFinite(x.t));
  const oldest = dated.reduce((a, x) => (!a || x.t < a.t ? x : a), null);
  const hasNotify = channels.some((c) => typeof c.notification === 'boolean');
  return {
    notify: hasNotify ? channels.filter((c) => c.notification === true).length : null,
    verified: channels.filter((c) => c.verified).length,
    oldest: oldest ? { name: oldest.c.channelName, t: oldest.t } : null,
    recent30: dated.length ? dated.filter((x) => now - x.t < 30 * DAY).length : null,
  };
}

const ICON_BELL = '<svg class="fx-bell" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-label="라이브 알림 켬"><path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>';

/** 이름 옆 표시 — 인증 마크(파트너·챌린저)·알림 종. */
export function followBadges(c) {
  return `${verifiedBadge(c)}${c.notification === true ? `<span class="fx-notify" title="라이브 알림을 켠 채널">${ICON_BELL}</span>` : ''}`;
}

/** 상세 통계 한 칸 — 이름 위, 값 아래(방송 중·전체 채널이 함께 쓴다). */
export function statItem(label, value, title = '') {
  return `<div class="insight"${title ? ` title="${esc(title)}"` : ''}><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`;
}

/** 전체 채널의 상세 통계 — 응답에 없는 값은 칸을 두지 않는다. 팔로우 수·방송 중 수는 머리줄과 칩에 있다. */
export function followedStats(channels, now = Date.now()) {
  const s = followedSummary(channels, now);
  const cells = [
    s.notify != null ? statItem('알림 켬', `${s.notify}명`) : '',
    s.verified ? statItem('인증 채널', `${s.verified}명`) : '',
    s.recent30 != null ? statItem('최근 30일 새 팔로우', `${s.recent30}명`) : '',
    s.oldest ? statItem('가장 오래된 팔로우', `${s.oldest.name} · ${followAgeText(s.oldest.t, now).replace('팔로우 ', '')}`, new Date(s.oldest.t).toLocaleDateString('ko-KR')) : '',
  ].join('');
  return cells && `<div class="insight-rail follow-details">${cells}</div>`;
}

// ── 보이는 행만 채우는 팔로워 수·마지막 방송 ──────────────
const TTL = 10 * 60 * 1000;
// 조회가 실패한 값은 짧게만 기억한다 — 예전엔 일시적 실패(네트워크 끊김)로 비운 값을 10분 동안 그대로 썼다.
const FAIL_TTL = 30 * 1000;
const fresh = (x) => Boolean(x) && Date.now() - x.at < (x.failed ? FAIL_TTL : TTL);
const CONCURRENCY = 2;
const extras = new Map(); // channelId → { at, followersText, lastClose, lastTitle, lastCategory }
export function clearFollowExtras() { extras.clear(); }

export class FollowExtras {
  constructor() {
    // 물을 채널(넣은 순서 — 최근에 보인 것이 끝). 화면에서 벗어난 행은 빼서, 빨리 훑어 내린 긴 목록이
    // 이미 지나간 행들을 다 물은 뒤에야 지금 보이는 행을 채우던 문제를 막는다.
    this.queue = new Map(); // channelId → { id, live }
    this.running = 0;
    // 묻는 중인 채널 → 그 행의 방송 상태(live). 같은 채널이 방송 중 행 ↔ 종료 행으로 바뀌면 상태가 다른 조회로 본다(39차 C09).
    this.pending = new Map();
    this.visible = new Set(); // 지금 보이는(rootMargin 포함) 행
    this.observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const row = e.target;
        const id = row.dataset.fid;
        if (e.isIntersecting) {
          this.visible.add(row);
          this.want(id, row.dataset.live === '1');
        } else {
          this.visible.delete(row);
          // 같은 채널의 다른 행이 아직 보이면 남긴다. 이미 묻고 있는 것은 그대로 끝낸다(unobserve 는 끝난 뒤).
          if (id && !this.isVisible(id)) this.queue.delete(id);
        }
      }
    }, { rootMargin: '200px 0px' });
  }

  isVisible(id) {
    for (const row of this.visible) if (row.isConnected && row.dataset.fid === id) return true;
    return false;
  }

  /** 새로 그린 목록의 행을 지켜본다 — 이미 아는 값은 바로 채운다. */
  attach(list) {
    this.observer.disconnect();
    this.queue.clear();
    this.visible.clear();
    if (!list) return;
    for (const row of list.querySelectorAll('[data-fid]')) {
      const known = extras.get(row.dataset.fid);
      // 방송 중이던 행이 꺼졌으면(또는 그 반대) 앞서 기억한 값에는 '마지막 방송'이 없다 — 다시 묻는다.
      const sameState = known && known.live === (row.dataset.live === '1');
      // 실패값(30초)은 채우되 관찰도 건다 — 예전엔 실패 30초 안에 다시 그린 행은 관찰에서 빠져 끝내 다시 묻지 않았다(40차 T-R50).
      if (fresh(known) && sameState && !known.failed) fill(row, known);
      else if (known) { fill(row, known); this.observer.observe(row); } // 실패했던 값 — 보이던 것은 두고 다시 묻는다
      else this.observer.observe(row);
    }
  }

  want(id, live) {
    if (!id || this.pending.get(id) === live) return;
    const known = extras.get(id);
    if (fresh(known) && known.live === live) {
      if (!known.failed) this.done(id); // 그새 다른 행이 채웠다
      return; // 방금 실패했으면 짧게(FAIL_TTL) 쉬었다가 다시 보일 때 묻는다
    }
    this.queue.delete(id); // 다시 보이면 맨 뒤(가장 최근)로
    this.queue.set(id, { id, live });
    this.pump();
  }

  /** 다 채운 채널의 행은 더 지켜보지 않는다. 실패한 값이면 지켜보던 대로 두어 다시 보일 때 또 묻는다. */
  /** live 를 주면 그 방송 상태의 행만 — 상태가 다른 행은 아직 자기 값을 기다린다. */
  done(id, live) {
    for (const row of document.querySelectorAll(`[data-fid="${CSS.escape(id)}"]`)) {
      if (live !== undefined && (row.dataset.live === '1') !== live) continue;
      this.observer.unobserve(row);
      this.visible.delete(row);
    }
  }

  pump() {
    while (this.running < CONCURRENCY && this.queue.size) {
      // 가장 최근에 보인 행부터 — 같은 채널을 (다른 상태로) 묻는 중이면 그 조회가 끝난 뒤로 미룬다. 꺼낼 때 아직 보이는지 한 번 더 본다
      const ids = [...this.queue.keys()];
      let id = null;
      for (let i = ids.length - 1; i >= 0; i -= 1) if (!this.pending.has(ids[i])) { id = ids[i]; break; }
      if (id == null) return;
      const job = this.queue.get(id);
      this.queue.delete(id);
      if (!this.isVisible(id)) continue;
      this.pending.set(job.id, job.live);
      this.running += 1;
      load(job).then((x) => {
        extras.set(job.id, x);
        // 지금도 같은 방송 상태인 행에만 넣는다 — 예전엔 방송 중 행의 늦은 응답이 같은 채널의 종료 행에 들어가고 그 행의 관찰까지 풀어,
        // 종료 행의 '마지막 방송'을 끝내 묻지 않았다(39차 C09).
        for (const row of document.querySelectorAll(`[data-fid="${CSS.escape(job.id)}"]`)) if ((row.dataset.live === '1') === job.live) fill(row, x);
        if (!x.failed) this.done(job.id, job.live);
      }).finally(() => {
        this.pending.delete(job.id);
        this.running -= 1;
        // 기다리는 사이 상태가 바뀐 행이 보이면 그 상태로 다시 묻는다
        for (const row of this.visible) {
          if (row.isConnected && row.dataset.fid === job.id && (row.dataset.live === '1') !== job.live) { this.want(job.id, row.dataset.live === '1'); break; }
        }
        this.pump();
      });
    }
  }
}

async function load({ id, live }) {
  const x = { at: Date.now(), live, failed: false, followersText: '', lastClose: '', lastTitle: '', lastCategory: '' };
  const miss = () => { x.failed = true; return null; };
  const info = await api.channelInfo(id).catch(miss);
  if (info && info.followerCount > 0) x.followersText = info.followerCountText || compactCount(info.followerCount);
  if (!live) {
    let d = await api.liveDetail(id, false).catch(miss);
    // 방금 끝난 방송이면 캐시(최대 60초)가 아직 '방송 중'을 돌려줄 수 있다 — 한 번 새로 묻고, 그래도 그러면 짧게만 기억한다.
    if (d && d.isLive) d = await api.liveDetail(id, true).catch(miss);
    if (d && d.isLive) x.failed = true;
    if (d && !d.isLive) {
      x.lastClose = d.closeDate || '';
      x.lastTitle = d.liveTitle || '';
      x.lastCategory = d.categoryName || '';
    }
  }
  return x;
}

function fill(row, x) {
  const f = row.querySelector('.fx-followers');
  if (f) f.textContent = x.followersText ? `팔로워 ${x.followersText}` : '';
  const last = row.querySelector('.fx-last');
  if (!last) return;
  const t = Date.parse(x.lastClose || '');
  const when = Number.isFinite(t) ? `마지막 방송 ${agoText(t)}` : '';
  const parts = [when, x.lastCategory, x.lastTitle].filter(Boolean);
  last.textContent = parts.join(' · ');
  last.title = Number.isFinite(t) ? `마지막 방송 ${new Date(t).toLocaleString('ko-KR')}` : '';
}
