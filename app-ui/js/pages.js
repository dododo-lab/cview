// 사이드바 화면들 — 팔로잉 / 방송&클립 / 검색 / 설정. 홈은 home.js.
// 2026-12-09 역할별로 나눴다(내용 그대로) — pages-common.js(목록 정렬·카테고리 묶음), pages-popular.js(방송&클립),
//   pages-following.js(팔로잉), pages-search.js·pages-search-render.js(검색). 이 파일은 바깥에서 쓰던 이름을 그대로 내보낸다.
// 나눈 파일이 쓰는 모듈을 예전 차례대로 먼저 불러 둔다(이름 없는 import) — 모듈 평가·최상위 듣기 순서를 그대로 지킨다.
import './following-seen.js';
import './api.js';
import './dom.js';
import './motion.js';
import './cards.js';
import './following-info.js';
import './channel.js';
import './verified-badge.js';
import './confirm.js';
import './refresh-veil.js';
import './a11y.js';
import './search-suggest.js';
export { arrangeLives, categoryGroups, categoryChipGroups } from './pages-common.js';
export { POPULAR_TABS, POPULAR_TAB_KEY, CLIP_FILTERS, CLIP_ORDERS, popularTabFor, clipsSubtitle, popularSubtitle, popularCountText, PopularPage } from './pages-popular.js';
export { FollowingPage, followedRow } from './pages-following.js';
export { SEARCH_LIVE_SORTS, arrangeSearchLives } from './pages-search-render.js';
export { SearchPage } from './pages-search.js';
