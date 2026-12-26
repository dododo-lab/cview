// 포커스 정보 칸의 다시보기·클립 쪽 넘기기 상태 — 순수 함수(DOM·IPC 없음). ml-watch-info.js 가 그리고
// tools/js-unit/ml-info-pages.test.mjs 가 본다. 화면은 8개씩, 서버에는 예전처럼 24개 묶음으로 묻는다.

/** 한 쪽에 보이는 영상 수. */
export const PAGE_SIZE = 8;
/** 서버에 한 번에 묻는 수 — 단독 보기 목록과 같다. */
export const BATCH_SIZE = 24;
/** 한 번 누를 때 이어 받는 묶음 수의 상한 — 겹친 묶음만 오는 서버를 끝없이 묻지 않게. */
export const MAX_BATCHES = 2;

/**
 * 한 탭(다시보기 또는 클립)의 상태. 채널이 같은 동안만 쓴다.
 * page 는 지금 보이는 쪽, target 은 받는 중이거나 실패한 쪽, request 는 가장 최근 요청의 표식(늦은 응답을 가른다).
 * stalled 는 겹친 묶음만 와 멈춘 것, follow 는 받는 동안 초점을 쪽 번호로 옮겨 둔 것(ml-watch-info.js).
 */
export function createPageState() {
  return { items: [], seen: new Set(), page: 1, nextVodPage: 0, cursor: null, used: new Set(), more: true, total: null, exact: true, request: null, error: null, target: null, stalled: false, follow: false };
}

/** 겹침을 가르는 키 — 없으면 ''(누를 수도 없는 카드라 뺀다). */
export function itemKey(kind, item) {
  const id = kind === 'vod' ? item?.videoNo : item?.clipUID || item?.clipUid;
  return id == null ? '' : String(id);
}

/**
 * 받은 묶음 하나를 더한다 — 모양을 먼저 확인하고, 카드·다음 위치·끝을 함께 바꾼다(모양이 틀리면 아무것도 바꾸지 않고 던진다).
 * 짧은 묶음이나 전체 수만으로 끝이라 보지 않는다. @returns {number} 새로 들어온 카드 수
 */
export function mergeBatch(st, kind, res) {
  if (!res || !Array.isArray(res.items)) throw new Error('영상 목록 응답이 올바르지 않습니다');
  let added = 0;
  for (const item of res.items) {
    const key = itemKey(kind, item);
    if (!key || st.seen.has(key)) { st.exact = false; continue; } // 서버의 전체 수와 화면의 수가 어긋난다
    st.seen.add(key);
    st.items.push(item);
    added += 1;
  }
  if (kind === 'vod') st.nextVodPage += 1;
  else {
    if (st.cursor != null) st.used.add(st.cursor);
    const next = res.nextCursor;
    if (next == null || next === '' || st.used.has(next)) st.more = false; // 앞 커서로 돌아오면 끝
    else st.cursor = next;
  }
  if (res.hasMore === false) st.more = false;
  const { totalCount } = res;
  if (Number.isSafeInteger(totalCount) && totalCount >= 0) st.total = totalCount;
  return added;
}

/** 믿을 수 있는 전체 수 — 끝까지 받았으면 받은 수, 아니면 어긋난 적 없는 서버 값. 모르면 null. */
export function knownTotal(st) {
  if (!st.more) return st.items.length;
  return st.exact && st.total != null && st.total > st.items.length ? st.total : null;
}

/** 탭 배지에 쓸 수 — null 이면 그대로 둔다. */
export const badgeTotal = (st) => (st.more ? st.total : st.items.length);

/** 받은 것 안에서 마지막 쪽. */
const lastPage = (st) => Math.max(1, Math.ceil(st.items.length / PAGE_SIZE));

/** 그 쪽의 카드와, 더 받지 않고 그릴 수 있는가. */
export function pageWindow(st, page) {
  const start = (page - 1) * PAGE_SIZE;
  return { start, items: st.items.slice(start, start + PAGE_SIZE), ready: st.items.length >= start + PAGE_SIZE || !st.more };
}

/** 지금 갈 수 있는 마지막 쪽 — 받아 둔 온전한 쪽과 그다음 하나(커서는 건너뛸 수 없다). */
export const reachablePage = (st) => (st.more ? Math.floor(st.items.length / PAGE_SIZE) + 1 : lastPage(st));

/** 쪽 번호 줄 — 많으면 양 끝과 지금 쪽 둘레만, 빈 곳은 null(줄임표). slots 는 보일 번호 수. */
export function pageNumbers(page, pages, slots = 5) {
  if (pages <= slots) return Array.from({ length: pages }, (_, i) => i + 1);
  const inner = Math.max(1, slots - 2);
  const from = Math.min(Math.max(2, page - Math.floor(inner / 2)), pages - inner);
  const out = [1];
  if (from > 2) out.push(null);
  for (let p = from; p < from + inner; p += 1) out.push(p);
  if (from + inner < pages) out.push(null);
  out.push(pages);
  return out;
}

/**
 * 쪽 막대에 그릴 것. single 이면 번호 없이 범위만.
 * @returns {{ range: string, count: string, single: boolean, prev: number | null, next: number | null, page: number, pages: number | null,
 *   numbers: ({ page: number, current: boolean, disabled: boolean } | null)[] }}
 */
export function pagerModel(st, slots = 5) {
  const { start, items } = pageWindow(st, st.page);
  const total = knownTotal(st);
  const reach = reachablePage(st);
  const pages = total == null ? null : Math.max(1, Math.ceil(total / PAGE_SIZE));
  const span = items.length ? `${start + 1}–${start + items.length}` : '0';
  return {
    page: st.page,
    pages,
    range: total == null ? `${span}개 · ${st.page}페이지` : `${span} / ${total}개`,
    count: pages == null ? '' : `${st.page} / ${pages} 페이지`,
    single: !st.more && pages === 1,
    prev: st.page > 1 ? st.page - 1 : null,
    next: st.page < reach ? st.page + 1 : null,
    numbers: pageNumbers(st.page, Math.max(pages ?? 0, reach), slots).map((p) => p && { page: p, current: p === st.page, disabled: p > reach }),
  };
}

/**
 * page 를 채울 때까지 받는다(최대 MAX_BATCHES 묶음). 실패하면 던지고, 성공한 묶음까지는 남아 같은 위치에서 다시 이어진다.
 * @param {(at: number | string | null) => Promise<any>} fetchBatch 다시보기는 서버 쪽 번호, 클립은 앞 응답의 커서를 그대로 받는다
 * @param {() => boolean} alive 이 요청이 아직 유효한가 — 아니면 응답을 버린다
 * @returns {Promise<'ready' | 'stalled' | 'stale'>} ready 면 st.page 가 옮겨졌다(없는 쪽이면 마지막 쪽으로)
 */
export async function loadPage(st, kind, page, fetchBatch, alive) {
  for (let n = 0; !pageWindow(st, page).ready; n += 1) {
    if (n === MAX_BATCHES) return 'stalled';
    const res = await fetchBatch(kind === 'vod' ? st.nextVodPage : st.cursor);
    if (!alive()) return 'stale';
    mergeBatch(st, kind, res);
  }
  st.page = st.more ? page : Math.min(page, lastPage(st));
  return 'ready';
}

/** 포커스 정보 칸의 폭 → 추천 열 수(영상 격자는 같은 폭 경계를 CSS 로 — live-studio.css). 순수 함수. */
export const focusColumns = (w) => (w >= 600 ? 4 : w >= 460 ? 3 : w >= 300 ? 2 : 1);

/** 한 줄에 들어가는 태그 수 — 넘치면 '+N' 단추(more) 자리를 남긴다. 적어도 하나. 순수 함수. */
export function fitTags(widths, avail, gap = 6, more = 44) {
  let used = 0;
  let fit = 0;
  for (const [i, w] of widths.entries()) {
    used += w + (i ? gap : 0);
    if (used > avail) return Math.max(1, fit);
    if (used + gap + more <= avail) fit = i + 1;
  }
  return widths.length;
}
