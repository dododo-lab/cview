// 카테고리 화면의 정렬 목록·묶음 정렬·찾기 — 순수 함수(DOM 없음)라 단위 테스트(tools/js-unit)가 바로 가져온다.
//   [1.0] categories.js 에서 옮겼다(내용 그대로). categories.js 가 다시 내보낸다.

/** 목록 정렬 [id, 이름] — 시청자 많은 순·방송 많은 순·이름순. 고정한 카테고리는 어느 정렬이든 맨 앞. */
export const CATEGORY_SORTS = [['viewers', '시청자순'], ['count', '방송 수순'], ['name', '이름순']];
/** 한 카테고리 안의 라이브 정렬 — arrangeLives 의 sort 값. */
export const CATEGORY_LIVE_SORTS = [['viewers', '시청자순'], ['recent', '최근 시작']];
export const CATEGORY_SORT_IDS = new Set(CATEGORY_SORTS.map(([id]) => id));

/**
 * 카테고리 묶음 정렬·찾기 — 고정(pins)한 것이 먼저, 그다음 고른 정렬. 찾기는 이름에 낱말이 든 것만(대소문자 무시). 순수 함수.
 * 같은 값이면 시청자 많은 순, 그것도 같으면 이름순으로 — 새로고침마다 순서가 흔들리지 않게.
 */
export function arrangeCategories(groups, { sort = 'viewers', pins = new Set(), query = '' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const list = q ? groups.filter((g) => String(g.name || '').toLowerCase().includes(q)) : [...groups];
  const byName = (a, b) => String(a.name).localeCompare(String(b.name), 'ko');
  const cmp = {
    viewers: (a, b) => (b.viewers - a.viewers) || byName(a, b),
    count: (a, b) => (b.count - a.count) || (b.viewers - a.viewers) || byName(a, b),
    name: byName,
  }[CATEGORY_SORT_IDS.has(sort) ? sort : 'viewers'];
  return list.sort((a, b) => (pins.has(b.name) - pins.has(a.name)) || cmp(a, b));
}
