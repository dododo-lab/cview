// 사이드바 화면들(방송&클립·팔로잉·검색·카테고리)이 함께 쓰는 라이브 목록 정렬·거르기·카테고리 묶음과 정렬 묶음 단추.
//   2026-12-09 pages.js 에서 옮겼다(내용 그대로). arrangeLives·categoryGroups·categoryChipGroups 는 pages.js 가 다시 내보낸다.
import { esc, imageSrc } from './dom.js';

/** 인기 목록에서 바로 위 '방송 중인 팔로잉'에 있는 채널을 뺀다 — 같은 카드가 두 번 나왔다(라이브 메뉴, live.js). 순수 함수. */
export function withoutFollowed(popular, follow) {
  const ids = new Set((follow || []).map((l) => l.channelId));
  return ids.size ? popular.filter((l) => !ids.has(l.channelId)) : popular;
}

/** 정렬·카테고리 필터 — 순수 함수. */
export function arrangeLives(lives, { sort = 'viewers', category = '', excludeIds = null, hideAdult = false, query = '' } = {}) {
  // 묶을 때(categoryGroups)와 같은 키로 — 카테고리 없는 방송은 '기타'로 묶이는데 null 과 비교해, '기타'를 누르면 늘 비었다.
  let list = category ? lives.filter((l) => (l.categoryName || '기타') === category) : [...lives];
  // 거르기 — 팔로우 채널 빼기(이미 따로 보는 방송), 19 빼기, 제목·채널·카테고리 찾기(대소문자 무시)
  if (excludeIds && excludeIds.size) list = list.filter((l) => !excludeIds.has(l.channelId));
  if (hideAdult) list = list.filter((l) => !l.adult);
  const q = String(query || '').trim().toLowerCase();
  if (q) list = list.filter((l) => [l.liveTitle, l.channelName, l.categoryName].some((v) => v && String(v).toLowerCase().includes(q)));
  if (sort === 'recent') list.sort((a, b) => Date.parse(b.openDate || 0) - Date.parse(a.openDate || 0));
  else list.sort((a, b) => (b.viewerCount || 0) - (a.viewerCount || 0));
  return list;
}

/** 카테고리별 묶음 — [{ name, count, viewers, thumb, channelId, adult }] 시청자 많은 순. 썸네일·채널은 첫 라이브(미리보기 대상). */
export function categoryGroups(lives) {
  const map = new Map();
  for (const l of lives) {
    const name = l.categoryName || '기타';
    const g = map.get(name) || { name, count: 0, viewers: 0, thumb: l.thumbnailUrl, channelId: l.channelId, adult: Boolean(l.adult) };
    g.count += 1;
    g.viewers += l.viewerCount || 0;
    map.set(name, g);
  }
  return [...map.values()].sort((a, b) => b.viewers - a.viewers);
}

/** 칩에 보일 카테고리 — 위에서 `limit` 개, 고른 카테고리는 목록에서 빠졌거나 밀려나도 끝에 남긴다(개수 0).
 *  예전엔 고른 분야 방송이 끝나면 필터는 남은 채 칩이 사라져, 어느 칩도 켜지지 않은 채 빈 목록이 보였다. 순수 함수. */
export function categoryChipGroups(lives, selected, limit) {
  const all = categoryGroups(lives);
  const top = all.slice(0, limit);
  if (selected && !top.some((c) => c.name === selected)) {
    top.push(all.find((c) => c.name === selected) || { name: selected, count: 0, viewers: 0 });
  }
  return top;
}

/** 방송&클립·팔로잉 '시청자순 · 최근 시작' 정렬 묶음. */
export function sortSegment(sort) {
  const b = (id, label) => `<button class="seg${sort === id ? ' active' : ''}" data-sort="${id}" aria-pressed="${sort === id}">${label}</button>`;
  return `<div class="segmented" role="group" aria-label="정렬">${b('viewers', '시청자순')}${b('recent', '최근 시작')}</div>`;
}

/** 카테고리 필터 칩(전체 칩 뒤) — 방송&클립·팔로잉이 같은 모양으로 그린다. */
export function categoryChipsHtml(cats, selected) {
  return cats.map((c) => `<button class="chip${selected === c.name ? ' active' : ''}" data-cat="${esc(c.name)}" aria-pressed="${selected === c.name}">${esc(c.name)} <span class="chip-count">${c.count}</span></button>`).join('');
}

/** 채널 아바타 그림(작게, 늦게 받기) — 주소(safeUrl 을 거친 값)가 없으면 빈 동그라미. 팔로잉 줄·검색 처음 화면이 함께 쓴다. */
export function avatarImg(avatar) {
  return avatar ? `<img loading="lazy" decoding="async" class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="avatar"></span>';
}
