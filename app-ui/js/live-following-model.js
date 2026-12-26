// 홈 "방송 중인 팔로잉" — 정렬·칸 수·접힌 줄 수·타일 이름 같은 순수 함수와 정렬 기억(localStorage).
//   2026-12-09 live-following.js 에서 옮겼다(내용 그대로). 공개 이름은 live-following.js 가 다시 내보낸다.
import { uptimeText, viewerCountLabel } from './list-format.js';
import { badgeKind, VERIFIED_MARKS } from './verified-badge.js';
import { isNewLive } from './following-seen.js';

export const LF_SORTS = Object.freeze([
  { id: 'mine', label: '추천', tip: '즐겨찾기·최근 본 채널 먼저, 나머지는 시청자 많은 순' },
  { id: 'viewers', label: '시청자', tip: '시청자 많은 순' },
  { id: 'fresh', label: '방금 시작', tip: '방송을 막 시작한 순' },
]);
const SORT_KEY = 'cview.home.liveSort';
const SORT_IDS = new Set(LF_SORTS.map((s) => s.id));
/** 정렬 단추를 보이는 최소 개수 — 셋 이하를 줄 세울 일은 없다. */
export const LF_SORT_MIN = 4;
/** 칸 최소 폭·칸 사이 — 스켈레톤(CSS @container home, app-home.css .lf-skeleton)의 폭 경계와 같아야 한다. */
const TILE_MIN = 224;
export const TILE_GAP = 12;
/** 설정 "촘촘하게"의 칸 사이. */
export const TILE_GAP_COMPACT = 8;

/** 격자 폭 → 놓을 수 있는 칸 수. 순수 함수. */
export function gridColumns(width, gap = TILE_GAP, min = TILE_MIN) {
  return Math.max(1, Math.floor((width + gap) / (min + gap)));
}

/**
 * 크기가 곧 차례 — 앞의 몇 채널은 썸네일 칸(무대), 나머지는 작은 칸. 순수 함수.
 * - 셋 이상: 첫 채널이 두 칸×두 줄(두 칸짜리 좁은 창은 한 줄을 다 쓴다), 그 옆을 썸네일 칸이 두 줄로 채운다.
 *   방송이 적으면 칸을 넓혀(칸 수를 줄여) 무대에 빈자리가 남지 않게 한다.
 * - 둘: 반반. 하나: 한 줄을 다 쓰는 큰 칸.
 * @returns {{ cols: number, stage: number, shape: 'none'|'solo'|'pair'|'single'|'stack'|'mosaic' }}
 */
export function stageLayout(total, cols) {
  const max = Math.max(1, Math.floor(cols) || 1);
  if (total <= 0) return { cols: max, stage: 0, shape: 'none' };
  if (total === 1) return { cols: 1, stage: 1, shape: max > 1 ? 'solo' : 'single' };
  if (max === 1) return { cols: 1, stage: 1, shape: 'single' };
  if (total === 2) return { cols: 2, stage: 2, shape: 'pair' };
  if (max === 2) return { cols: 2, stage: 3, shape: 'stack' };
  const c = Math.min(max, Math.floor((total - 1) / 2) + 2);
  return { cols: c, stage: 1 + 2 * (c - 2), shape: 'mosaic' };
}

/** 보이는 칸들의 자리(줄·칸·폭·높이) — 화살표로 위아래를 오갈 때 쓴다. CSS 격자가 놓는 자리와 같다. 순수 함수. */
export function tileCells(count, { cols, stage, shape }) {
  const cells = [];
  let row = 0;
  const shown = Math.min(stage, count);
  if (shape === 'mosaic' || shape === 'stack') {
    const side = shape === 'mosaic' ? cols - 2 : cols; // 첫 칸 옆(모자이크)·아래(좁은 창)의 칸 수
    const top = shape === 'mosaic' ? 0 : 1;
    if (shown) cells.push({ row: 0, col: 0, w: 2, h: shape === 'mosaic' ? 2 : 1 });
    for (let k = 0; k < shown - 1; k += 1) {
      cells.push({ row: top + Math.floor(k / side), col: (shape === 'mosaic' ? 2 : 0) + (k % side), w: 1, h: 1 });
    }
    row = 2;
  } else {
    for (let k = 0; k < shown; k += 1) cells.push({ row: Math.floor(k / cols), col: k % cols, w: 1, h: 1 });
    row = Math.ceil(shown / cols);
  }
  for (let k = 0; k < count - shown; k += 1) cells.push({ row: row + Math.floor(k / cols), col: k % cols, w: 1, h: 1 });
  return cells;
}

/** 위(-1)·아래(+1) 줄의 같은 자리 칸 — 그 줄이 짧으면 끝 칸, 줄이 없으면 -1. 순수 함수. */
export function verticalMove(cells, i, dir) {
  const at = cells[i];
  if (!at) return -1;
  const row = dir > 0 ? at.row + at.h : at.row - 1;
  let last = -1;
  for (let j = 0; j < cells.length; j += 1) {
    const c = cells[j];
    if (row < c.row || row >= c.row + c.h) continue;
    if (at.col >= c.col && at.col < c.col + c.w) return j;
    last = j;
  }
  return last;
}

/** 기억한 정렬 — 없거나 모르는 값이면 추천. */
export function loadLiveSort() {
  try {
    const v = localStorage.getItem(SORT_KEY);
    return SORT_IDS.has(v) ? v : 'mine';
  } catch { return 'mine'; }
}
export function saveLiveSort(v) {
  try { localStorage.setItem(SORT_KEY, v); } catch { /* 이번 실행만 */ }
}

const opened = (l) => {
  const t = Date.parse(l.openDate || '');
  return Number.isFinite(t) ? t : -Infinity;
};
// 시청자 수가 같으면 채널 아이디로 — 갱신마다 같은 수의 두 채널이 자리를 바꾸지 않게.
const byViewers = (a, b) => ((b.viewerCount || 0) - (a.viewerCount || 0)) || String(a.channelId).localeCompare(String(b.channelId));
export const toSet = (v) => (v instanceof Set ? v : new Set(Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? x.channelId : x)) : []));

/**
 * 정렬 — 순수 함수. 같은 채널이 두 번 오면 앞의 것만 쓴다.
 * - mine(추천): 즐겨찾기(시청자순) → 최근 본 채널(최근에 본 순) → 나머지(시청자순)
 * - viewers: 시청자 많은 순 · fresh: 방송 시작이 늦은(막 시작한) 순, 같으면 시청자순
 * @param {Array} lives LiveCardDto 목록
 * @param {{ sort?: string, favorites?: Set<string>|string[], recent?: Array<{channelId:string}> }} [opts]
 */
export function arrangeLiveFollowing(lives, { sort = 'mine', favorites = new Set(), recent = [] } = {}) {
  const seen = new Set();
  const list = (lives || []).filter((l) => l && l.channelId && !seen.has(l.channelId) && seen.add(l.channelId));
  if (sort === 'viewers') return list.sort(byViewers);
  if (sort === 'fresh') return list.sort((a, b) => (opened(b) - opened(a)) || byViewers(a, b));
  const fav = toSet(favorites);
  const recentAt = new Map();
  (recent || []).forEach((r, i) => { if (r && r.channelId && !recentAt.has(r.channelId)) recentAt.set(r.channelId, i); });
  const tier = (l) => (fav.has(l.channelId) ? 0 : recentAt.has(l.channelId) ? 1 : 2);
  return list.sort((a, b) => (tier(a) - tier(b))
    || (tier(a) === 1 ? recentAt.get(a.channelId) - recentAt.get(b.channelId) : 0)
    || byViewers(a, b));
}

/** 접힌 상태에서 무대 아래에 두는 작은 칸의 줄 수 — 한 칸짜리 좁은 창은 줄을 늘려 너무 적게 보이지 않게. */
export function collapsedRows(cols) {
  return cols <= 1 ? 3 : 2;
}

/**
 * 접힌 상태에서 보일 칸 수(무대 + 작은 칸) — 순수 함수. 넘치면 마지막 칸을 "+N 더 보기"에 내준다.
 * @returns {{ shown: number, hidden: number, slots: number }}
 */
export function collapseLimit(total, cols) {
  const lay = stageLayout(total, cols);
  const slots = lay.stage + lay.cols * collapsedRows(lay.cols);
  if (total <= slots) return { shown: total, hidden: 0, slots };
  return { shown: slots - 1, hidden: total - (slots - 1), slots };
}

/** 타일 주 동작의 이름 — 화면에 보이는 글(이름)로 시작해 음성 제어로도 부를 수 있게. 순수 함수. */
export function liveFollowLabel(l, { favorite = false } = {}) {
  const parts = [l.channelName || '채널'];
  const kind = badgeKind(l);
  if (kind) parts.push(VERIFIED_MARKS[kind].label);
  if (favorite) parts.push('즐겨찾기');
  if (isNewLive(l)) parts.push('새로 시작'); // [65차] 보이는 NEW 표시를 이름에도
  parts.push(l.liveTitle || '제목 없음');
  parts.push(`시청자 ${l.viewerCountText || viewerCountLabel(l.viewerCount || 0)}명`);
  if (l.categoryName) parts.push(l.categoryName);
  const up = uptimeText(l.openDate);
  if (up) parts.push(up === '방금 시작' ? up : `${up}째 방송`);
  if (l.adult) parts.push('19세 이상');
  return parts.join(', ');
}

/** 큰 칸에 다는 까닭 — 왜 이 채널이 맨 앞인지. 정렬을 따른다. 순수 함수. */
export function featureReason(l, { sort = 'mine', favorite = false, recent = false } = {}) {
  if (sort === 'viewers') return '시청자가 가장 많은 방송';
  if (sort === 'fresh') return '가장 최근에 시작한 방송';
  if (favorite) return '즐겨찾기';
  if (recent) return '최근에 본 채널';
  return '지금 가장 많이 보는 팔로잉';
}
