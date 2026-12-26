// CView 메인 공유 상태 — 화면 목록·보조 창 종류·화면 객체·시청 화면. app.js 와 나눈 app-*.js 가 함께 읽는다(2026-12-08 모듈 분할).
//   다른 app-*.js 를 가져오지 않는다(맨 먼저 평가돼 순환 가져오기의 TDZ 가 없다). 다시 넣는 값은 아래 set… 함수로.
import { icons } from './dom.js';
import { multiLiveIcon } from './multilive.js';
import { liveIcon } from './live.js';
import { libraryIcon } from './library.js';
import { statsIcon } from './stats.js';
import { categoryIcon } from './categories.js';
import { multiChatIcon } from './multichat.js';

// 사이드바 — Swift `AppRouter.SidebarItem` 라벨. `sidebar: false` 는 사이드바에 없고 다른 메뉴 속에서 여는 화면
// (멀티라이브는 라이브 메뉴의 한 보기 — 머리줄 전환 버튼으로 오간다). ⌘K 팔레트에는 그대로 나온다.
const ROUTES = [
  { id: 'home', title: '홈', icon: icons.home },
  { id: 'following', title: '팔로잉', icon: icons.following },
  { id: 'popular', title: '방송&클립', icon: icons.popular },
  { id: 'categories', title: '카테고리', icon: categoryIcon },
  { id: 'live', title: '라이브', icon: liveIcon },
  { id: 'multilive', title: '멀티라이브', icon: multiLiveIcon, sidebar: false },
  { id: 'multichat', title: '멀티채팅', icon: multiChatIcon },
  { id: 'library', title: '보관함', icon: libraryIcon },
  { id: 'stats', title: '시청 리포트', icon: statsIcon, sidebar: false },
  { id: 'search', title: '검색', icon: icons.search, section: '탐색' },
  { id: 'settings', title: '설정', icon: icons.settings, section: '앱' },
];

/** 화면별 메뉴 단축키(menu.rs GO 와 같게) — 팔레트 힌트. */
const ROUTE_KEYS = { home: '⌘1', following: '⌘2', popular: '⌘3', categories: '⌘4', live: '⌘5', multichat: '⌘6', library: '⌘7', multilive: '⌘8', search: '⌘F', settings: '⌘,' };

/** 보조 창 종류 — player · chat · multichat · stats (없으면 메인 창). */
const AUX = new URLSearchParams(location.search).get('w');

/** 화면 id → 화면 객체(main 이 채운다). */
const pages = {};
/** 예전 시청 화면(viewer.js)·인사이트 패널 — main 이 setViewer·setInsights 로 넣는다. */
let viewer = null;
let insights = null;

/** main() 이 만든 시청 화면·인사이트 패널을 넣는다(가져온 쪽은 다시 넣을 수 없다). */
function setViewer(v) { viewer = v; }
function setInsights(v) { insights = v; }

export {
  ROUTES,
  ROUTE_KEYS,
  AUX,
  pages,
  viewer,
  insights,
  setViewer,
  setInsights,
};
