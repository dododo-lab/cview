// CView 메인 — 계정 상태·로그인·로그아웃(app.js 에서 나눔, 2026-12-08).
import { resetFollowOverrides } from './channel-actions.js';
import { api } from './api.js';
import { toast } from './dom.js';
import { setMyNickname } from './chat-prefs.js';
import { refreshChatAuth } from './chat.js';
import { pages, viewer, AUX } from './app-state.js';
import { sidebar, refreshSidebarFollowing } from './app-sidebar.js';
import { current, liveParams } from './app-nav.js';
import { liveListHidden } from './app-watch.js';
import { friendlyError } from './cards.js';

let auth = { loggedIn: false, state: 'loggedOut' };
const isLoggedIn = () => Boolean(auth && auth.loggedIn);

function renderAccount() {
  sidebar.renderAccount(auth);
}

let authKnown = false; // 이 창이 계정 상태를 한 번이라도 받았나(보조 창 첫 반영의 만료 토스트를 거른다)
function onAuthChanged(status) {
  const wasLoggedIn = isLoggedIn();
  const wasExpired = Boolean(auth && auth.state === 'expired');
  auth = status || { loggedIn: false, state: 'loggedOut' };
  // 서버가 저장된 로그인을 받아 주지 않는다(재부팅 사이 세션 만료 등) — 시작 때든 쓰는 도중이든 한 번 알린다.
  // [66차] 보조 창은 앞에 있을 때만, 그리고 첫 상태 반영(창을 열며 받은 '이미 만료')에서는 띄우지 않는다 — 예전엔 만료된 채 창을 열
  //   때마다, 만료되는 순간엔 열린 창마다 같은 토스트가 떴다.
  if (auth.state === 'expired' && !wasExpired && (!AUX || (authKnown && document.hasFocus()))) toast('로그인이 만료되었습니다. 다시 로그인해 주세요', 6000, { label: '로그인', run: () => login() }); // [69차] 바로 로그인
  authKnown = true;
  setMyNickname(auth.loggedIn ? auth.nickname : '');
  renderAccount();
  // 시작 때는 닉네임 없이 홈을 먼저 그린다 — 서버 확인으로 닉네임이 오면 인사말만 고친다.
  if (pages.home) pages.home.refreshGreetingName();
  if (wasLoggedIn !== isLoggedIn()) refreshSidebarFollowing();
  if (wasLoggedIn !== isLoggedIn()) resetFollowOverrides();
  if (viewer) viewer.refreshAuth(wasLoggedIn !== isLoggedIn());
  // 시청 상단 바의 팔로우 단추는 로그인했을 때만 — 로그인·로그아웃하면 지금 채널 상태를 다시 읽는다(예전엔 그대로 남았다).
  if (wasLoggedIn !== isLoggedIn() && pages.multilive) pages.multilive.watch.refreshAuth();
  if (wasLoggedIn !== isLoggedIn() && pages.multilive) pages.multilive.picks.reset(); // 앞 계정의 팔로잉으로 추천하지 않게
  if (wasLoggedIn !== isLoggedIn()) refreshChatAuth();
  // 검색·방송&클립 화면은 로그인이 바뀌어도 다시 그리지 않거나 캐시를 들고 있다 — 앞 계정의 '팔로우 제외' 목록·추천 후보는 버린다(40차 T-X09·T-N46).
  if (wasLoggedIn !== isLoggedIn() && pages.search) { pages.search.followedIds = null; pages.search.suggest?.reset(); }
  if (wasLoggedIn !== isLoggedIn() && pages.popular) pages.popular.followedIds = null;
  // [66차] 설정 화면은 아래 refreshAccount 로 계정 줄·OAuth 상태만 — show() 는 설정을 다시 받아 화면을 통째로 바꿔, 키보드로 누른
  //   '로그아웃'의 초점이 문서 처음으로 떨어지고 쓰던 OAuth 칸·붙여 넣은 설정이 지워졌다(쓰는 도중 401 만료도).
  if (wasLoggedIn !== isLoggedIn() && current && current !== 'search' && current !== 'settings' && !(viewer && viewer.isOpen) && !liveListHidden()) {
    // 매개변수를 받는 화면(다시보기·채널 등)은 지금 값으로 — 예전엔 빈 값으로 불러, 다시보기 화면이 영상을 멈추고 '불러오는 중'
    // 에서 멈췄다(로그인·로그아웃·세션 만료 때).
    // 다시보기·클립이 이미 재생 중이면 그대로 둔다(로그인 상태가 바뀌어도 보던 영상을 끊지 않는다).
    if (current === 'media' && pages.media.video && pages.media.video.isConnected) { /* 재생 중 */ }
    else if (pages[current].acceptsParams) pages[current].show(liveParams(), { back: true });
    else pages[current].show();
  }
  // 설정 화면은 계정 줄만 고친다 — 다른 요청의 401 로 같은 상태를 다시 알려도 화면 전체를 다시 그려 쓰던 칸(설정 가져오기·
  // OAuth 자격 증명)이 지워졌다. 로그인 상태가 바뀌었으면 위의 show() 가 새로 그린다.
  if (current === 'settings') pages.settings.refreshAccount();
}

async function login() {
  try {
    await api.login();
    toast('네이버 로그인 창에서 로그인해 주세요');
  } catch (e) {
    toast(friendlyError(e));
  }
}

async function logout() {
  try {
    onAuthChanged(await api.logout());
    toast('로그아웃했습니다');
  } catch (e) {
    toast(friendlyError(e));
  }
}

export {
  auth,
  isLoggedIn,
  renderAccount,
  onAuthChanged,
  login,
  logout,
};
