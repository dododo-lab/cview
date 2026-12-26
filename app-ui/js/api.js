// Tauri IPC 래퍼 — Rust `commands` 계층과 1:1.
// `withGlobalTauri` 로 주입된 window.__TAURI__ 를 쓴다(번들러 없음).
// Tauri 밖(일반 브라우저로 열기)에서는 명령이 실패하고 이벤트는 조용히 무시된다.

const tauri = window.__TAURI__;

export const isTauri = Boolean(tauri && tauri.core);

async function call(command, args) {
  try {
    return await tauri.core.invoke(command, args);
  } catch (e) {
    throw new Error(typeof e === 'string' ? e : (e && e.message) || String(e));
  }
}

// 같은 읽기 명령이 같은 인자로 동시에 여러 번 나가면 하나만 보내고 결과를 나눈다. 시작할 때 사이드바·홈·인사이트
// 패널·설정 반영이 저마다 같은 값을 거의 동시에 물어 settings_get 4번·following_lives 3번처럼 겹쳤고, 보관함에 들어갈
// 때도 개요 카드와 인사이트 패널이 같은 목록을 함께 물었다. 끝난 결과는 기억하지 않는다(늦게 물으면 새로 받는다).
// 다른 명령을 보내면 그 뒤 읽기는 진행 중인 요청에 끼지 않는다 — 쓰기 뒤에 바뀌기 전 값을 받지 않게.
// 저장된 데이터를 바꾸지 않는 것이 분명한 조회·신호(READ_ONLY)만 예외다.
const SHARED_READS = new Set([
  'settings_get', 'following_lives', 'popular_lives', 'popular_clips', 'favorites_list', 'recent_channels',
  'vod_continue_list', 'vod_watch_later_list', 'bookmarks_list', 'download_list', 'insights_overview',
]);
const READ_ONLY = new Set([
  'donation_panel', 'subscription_panel', 'gift_panel', 'gift_candidates', 'cheese_balance', 'video_donation_panel', 'video_donation_lookup', 'mission_panel',
  'ui_heartbeat', 'perf_log', 'perf_log_status', 'app_info', 'auth_status', 'oauth_status', 'data_health',
  'equalizer_presets', 'deeplink_take_pending', 'chat_avatars', 'chat_emoticons', 'chat_user_card',
  'chat_donation_ranking', 'live_detail', 'channel_detail', 'channel_overview', 'channel_info', 'channel_vods',
  'channel_clips', 'channel_posts', 'search', 'search_more_clips', 'search_live_channels', 'search_videos', 'following_channels_all',
  'following_vods', 'insights_report', 'multilive_state', 'multilive_stage_size', 'multilive_set_window_occluded',
  'image_cache_status', 'live_connector_status', 'player_record_status', 'live_record_status', 'preset_list', 'release_notes', 'vod_detail',
  'signal_shapes_status', 'signal_shapes_set', 'usage_status', 'usage_history', 'usage_watch', 'tray_get_state', 'vod_progress_map', 'player_rewind_state',
]);
const inflight = new Map();

/** 나눠 받은 결과는 부른 쪽마다 따로 복사한다 — 한쪽이 고친 객체(설정 등)를 다른 쪽이 보지 않게. */
function own(value) {
  if (value === null || typeof value !== 'object') return value;
  try { return structuredClone(value); } catch { return value; }
}

/** Rust 명령 호출. 실패하면 사용자용 문구(문자열)로 reject. */
export async function invoke(command, args = {}) {
  if (!isTauri) {
    throw new Error('CView 앱 안에서 실행해야 합니다');
  }
  if (!SHARED_READS.has(command)) {
    if (!READ_ONLY.has(command)) inflight.clear();
    return call(command, args);
  }
  const key = `${command}\u0000${JSON.stringify(args)}`;
  let entry = inflight.get(key);
  if (entry) entry.shared = true;
  else {
    entry = { promise: call(command, args), shared: false };
    inflight.set(key, entry);
    const done = () => { if (inflight.get(key) === entry) inflight.delete(key); };
    entry.promise.then(done, done);
  }
  const value = await entry.promise;
  return entry.shared ? own(value) : value;
}

// 채팅 연결·해제 요청 순번 — Tauri 비동기 명령은 보낸 순서대로 돈다는 보장이 없어, 패인을 바꾸며 보낸
// 해제→연결이 뒤집혀 돌면 방금 연 채팅이 끊겼다. 요청마다 늘어나는 순번을 붙이면 Rust 가 늦게 온 오래된 요청을 버린다.
// 시각 기반이라 창이 여럿이거나 창을 다시 불러와도 나중 요청이 더 크다.
let chatOp = 0;
function nextChatOp() {
  chatOp = Math.max(chatOp + 1, Date.now() * 1000);
  return chatOp;
}

// 콜백 수와 실제 소비량을 구별한다. 내용·세션 키는 수집하지 않는다.
function receiver(event, handler) {
  return ({ payload }) => {
    const perf = globalThis.__cviewPerf;
    if (perf) {
      perf.ipc += 1;
      if (event === 'chat://session-event' && payload?.event?.type === 'messages') {
        perf.sessionCallbacks = (perf.sessionCallbacks || 0) + 1;
        perf.sessionReceived = (perf.sessionReceived || 0) + (payload.event.messages?.length || 0);
      }
    }
    handler(payload);
  };
}

export function countSessionConsumed(messages) {
  const perf = globalThis.__cviewPerf;
  if (perf) perf.sessionConsumed = (perf.sessionConsumed || 0) + (messages?.length || 0);
}

/** 전역 구독은 다른 창으로 보낸 이벤트도 받는다. */
export async function listen(event, handler) {
  if (!isTauri) return () => {};
  return tauri.event.listen(event, receiver(event, handler));
}

/** 이 창으로 보낸 이벤트만 구독한다. */
export async function listenHere(event, handler) {
  if (!isTauri) return () => {};
  const here = tauri.webviewWindow?.getCurrentWebviewWindow?.();
  return (here?.listen ? here : tauri.event).listen(event, receiver(event, handler));
}

export const Events = Object.freeze({
  authChanged: 'auth://changed',
  loginFailed: 'auth://login-failed',
  chat: 'chat://event',
  playerCommand: 'player://command',
  playerEvent: 'player://event',
  multiLiveCommand: 'multilive://command',
  multiLiveState: 'multilive://state',
  networkPresetChanged: 'settings://network-preset',
  /** 외관 설정이 바뀌었다(화면 크기 단계·저장·가져오기·초기화) — 새 외관 값. 모든 창에 온다. */
  appearanceChanged: 'settings://appearance',
  /** 일반 설정이 바뀌었다(알림 토글·메뉴 막대 표시 등) — 새 일반 설정 값. */
  generalChanged: 'settings://general',
  /** OS 네트워크 경로가 바뀌었다(연결·핫스팟·저데이터 모드·회선) — network_path.rs. */
  networkPath: 'system://network-path',
  /** 단축키 설정이 바뀌었다(저장·가져오기·초기화) — 새 keyboard 값. 모든 창에 온다. */
  keyboardChanged: 'settings://keyboard',
  /** 채팅 설정이 바뀌었다(어느 창에서든·가져오기·초기화) — 새 chat 값. 모든 창에 온다. */
  chatChanged: 'settings://chat',
  /** 재생 설정이 바뀌었다(어느 창에서든·가져오기·초기화) — 새 player 값. 모든 창에 온다. */
  playerChanged: 'settings://player',
  /** 채널별 알림 설정이 바뀌었다(채널 화면 🔔·설정 › 일반·초기화) — 새 channelNotifications 값. */
  channelNotificationsChanged: 'settings://channel-notifications',
  downloadUpdate: 'download://update',
  deepLink: 'deeplink://open',
  /** 앱 사용률 표본(usage-monitor.js) — 화면이 usage_watch(true) 로 보고 있을 때만 메인 창에 온다. */
  usageSample: 'usage://sample',
  /** 메뉴 막대 팝오버 상태 갱신(tray_popover.rs → menubar.html). */
  trayState: 'tray://state',
  /** 메뉴 막대 팝오버·우클릭 메뉴가 메인 창에 보내는 직접 제어 신호. */
  trayControl: 'tray://control',
});

export const api = {
  // quick — 서버 확인 없이 저장된 로그인 상태만(시작 화면용). 닉네임은 일반 호출이 채운다.
  authStatus: (quick = false) => invoke('auth_status', { quick }),
  login: () => invoke('auth_login'),
  logout: () => invoke('auth_logout'),

  followingLives: (refresh = false) => invoke('following_lives', { refresh }),
  popularLives: (size = 50, refresh = false) => invoke('popular_lives', { size, refresh }),
  popularHasMore: () => invoke('popular_has_more'),
  search: (keyword) => invoke('search', { keyword }),
  searchMoreClips: (keyword) => invoke('search_more_clips', { keyword }),
  /** 지금 방송 중인 채널만 찾기(채널 추가 서랍) — 검색 화면의 상태·최근 검색어를 건드리지 않는다. */
  searchLiveChannels: (keyword) => invoke('search_live_channels', { keyword }),
  channelInfo: (channelId) => invoke('channel_info', { channelId }),
  liveDetail: (channelId, refresh = false) => invoke('live_detail', { channelId, refresh }),

  playerStart: (channelId) => invoke('player_start', { channelId }),
  playerStop: () => invoke('player_stop'),
  playerSetVolume: (volume) => invoke('player_set_volume', { volume }),
  playerMessage: (message) => invoke('player_message', { message }),
  // 오프라인 ↔ 온라인 — 재생 코디네이터가 재연결 백오프를 건너뛰거나 소진된 재연결을 다시 시작한다
  playerNetworkPath: (online) => invoke('player_network_path', { online }),
  networkPathState: () => invoke('network_path_state'),
  /** 열린 채팅 세션 전부를 백그라운드로(창이 오래 가려짐)·되돌리기 — 핑을 늦추고 새 채팅을 1초씩 모아 보낸다. */
  chatSetBackgroundAll: (enabled) => invoke('chat_set_background_all', { enabled }),
  playerSetPaused: (paused) => invoke('player_set_paused', { paused }),
  // 재생 진단(지연 제어·프록시 요청/오류·응답 시간·재연결) — channelId 없으면 단독 시청 화면, 있으면 그 채널의 패인. 재생 중이 아니면 null
  playerStreamDiagnostics: (channelId = null) => invoke('player_stream_diagnostics', { channelId }),
  playerSystemWake: () => invoke('player_system_wake'),
  // 라이브 되감기 — 재생 목록보다 더 뒤로(메모리 기록·서버 타임머신). 결과 { windowSeconds, timeShifting, localTimeshift }
  playerSeekRewind: (secondsBehind) => invoke('player_seek_rewind', { secondsBehind }),
  playerRewindState: () => invoke('player_rewind_state'),
  // 메모리 기록을 되감아 보는 중이면 라이브 주소를 다시 싣는다 — 돌아갔으면 true(아니면 페이지에서 라이브 끝으로)
  playerExitRewind: () => invoke('player_exit_rewind'),

  multiLiveState: () => invoke('multilive_state'),
  // live — 라이브 단독 보기에 담는 추가(라이브 단독 보기 상한을 따른다)
  // strict — replace 세션이 그사이 닫혔으면 다른 세션을 대신 닫지 않고 실패한다(포커스 추천의 '메인 교체')
  multiLiveAdd: (channelId, live = false, replace = null, strict = false) => invoke('multilive_add', { channelId, live, replace, ...(strict ? { strict } : {}) }),
  multiLiveRemove: (sessionId) => invoke('multilive_remove', { sessionId }),
  multiLiveSelect: (sessionId, keepMain = false) => invoke('multilive_select', { sessionId, keepMain }),
  multiLiveWatch: (sessionId) => invoke('multilive_watch', { sessionId }),
  // 라이브에 멀티라이브 상한보다 많이 담아 왔을 때 멀티라이브에서 함께 재생할 세션 고르기
  multiLiveSetView: (sessionIds) => invoke('multilive_set_view', { sessionIds }),
  multiLivePark: (parked) => invoke('multilive_park', { parked }),
  multiLiveSetWindowOccluded: (occluded) => invoke('multilive_set_window_occluded', { occluded }),
  multiLiveSetLayout: (layout) => invoke('multilive_set_layout', { layout }),
  multiLiveStageSize: (width, height, shape, focusRatio) => invoke('multilive_stage_size', { width, height, shape, focusRatio }),
  multiLiveStopAll: () => invoke('multilive_stop_all'),
  multiLiveSetFocusLayout: (direction, ratio) => invoke('multilive_set_focus_layout', { direction, ratio }),
  multiLiveSetAudioSuspended: (suspended) => invoke('multilive_set_audio_suspended', { suspended }),
  multiLiveReorder: (draggedId, targetId) => invoke('multilive_reorder', { draggedId, targetId }),
  multiLiveAudio: (sessionId, toggleMode) => invoke('multilive_audio', { sessionId, toggleMode }),
  multiLiveSetRatios: (horizontal, vertical) => invoke('multilive_set_ratios', { horizontal, vertical }),
  multiLiveSetZoom: (sessionId, seq) => invoke('multilive_set_zoom', { sessionId, seq }),
  multiLiveSetPaused: (sessionId, paused) => invoke('multilive_set_paused', { sessionId, paused }),
  insightsOverview: () => invoke('insights_overview'),
  insightsReport: (period) => invoke('insights_report', { period }),
  dataHealth: () => invoke('data_health'),
  dataBackupNow: () => invoke('data_backup_now'),
  dataCleanup: (kind) => invoke('data_cleanup', { kind }),
  presetList: () => invoke('preset_list'),
  /** kind — 'live'(멀티라이브)·'chat'(멀티채팅). 목록은 하나이고 화면이 kind 로 거른다 */
  presetSave: (name, channels, { id = null, layout = null, kind = 'live' } = {}) => invoke('preset_save', { name, channels, id, layout, kind }),
  presetDelete: (id) => invoke('preset_delete', { id }),
  multiLivePlayerMessage: (slot, message) => invoke('multilive_player_message', { slot, message }),

  // refresh — 상세 캐시를 지우고 재생 주소를 새로 받는다(다시 시도·만료 주소 갱신, 40차 T-N54).
  vodPlay: (videoNo, refresh = false) => invoke('vod_play', { videoNo, refresh }),
  vodProgressSave: (videoNo, position, duration, title, channelName, thumbnailUrl) => invoke('vod_progress_save', { videoNo, position, duration, title, channelName, thumbnailUrl }),
  vodProgressRemove: (videoNo) => invoke('vod_progress_remove', { videoNo }),
  vodContinueList: (limit = 20) => invoke('vod_continue_list', { limit }),
  // 다시보기 카드 '본 만큼' 막대 — { [videoNo]: { position, duration } }, 본 기록이 있는 것만(한 번에 100개까지)
  vodProgressMap: (videoNos) => invoke('vod_progress_map', { videoNos }),
  vodWatchLaterSet: (videoNo, on, title, channelName, thumbnailUrl, duration) => invoke('vod_watch_later_set', { videoNo, on, title, channelName, thumbnailUrl, duration }),
  vodWatchLaterList: () => invoke('vod_watch_later_list'),
  followingChannelsAll: (refresh = false) => invoke('following_channels_all', { refresh }),
  followingVods: (channels = 24, perChannel = 3) => invoke('following_vods', { channels, perChannel }),
  channelDetail: (channelId, refresh = false) => invoke('channel_detail', { channelId, refresh }),
  // 정보 탭 묶음 — 마지막 방송·최근 다시보기·인기 클립·이 앱 시청 요약·(로그인 시) 팔로우 시작일
  channelOverview: (channelId) => invoke('channel_overview', { channelId }),
  // 이번 주 후원 순위 — [{ rank, nickname, amount, profileImageUrl, verified, badge }] 순위 순
  donationRanking: (channelId, count = 10) => invoke('chat_donation_ranking', { channelId, count }),
  channelVods: (channelId, page = 0, size = 24) => invoke('channel_vods', { channelId, page, size }),
  // 클립은 쪽 번호 대신 앞 응답의 nextCursor 로 넘긴다(서버가 page 를 무시). null 이면 첫 쪽.
  channelClips: (channelId, cursor = null, size = 24, popular = false) => invoke('channel_clips', { channelId, cursor, size, popular }),
  channelPosts: (channelId, page = 0) => invoke('channel_posts', { channelId, page }),
  popularClips: (filter, order, refresh = false) => invoke('popular_clips', { filter, order, refresh }),
  searchVideos: (keyword, offset = 0, size = 24) => invoke('search_videos', { keyword, offset, size }),
  clipPlay: (clipUid) => invoke('clip_play', { clipUid }),
  vodDetail: (videoNo) => invoke('vod_detail', { videoNo }),
  // 썸네일 호버 미리보기 주소 — { url, format: 'hls'|'mp4', startAt, live } 또는 null(미리보기 없음)
  adPreroll: (kind, id) => invoke('ad_preroll', { kind, id }),
  adFetchVast: (url) => invoke('ad_fetch_vast', { url }),
  adTrack: (urls) => invoke('ad_track', { urls }),
  liveConnectorStatus: () => invoke('live_connector_status'),
  previewSource: (kind, id) => invoke('preview_source', { kind, id: String(id) }),
  channelFollow: (channelId, follow) => invoke('channel_follow', { channelId, follow }),
  // 응원 센터(support-hub.js) — 치즈·영상·미션 후원은 바로 보내고, 구독·충전은 네이버페이 결제 창을 연다.
  donationPanel: (channelId) => invoke('donation_panel', { channelId }),
  donateCheese: (channelId, amount, text, anonymous, replaceProhibitedWord = false) => invoke('donate_cheese', { channelId, amount, text, anonymous, replaceProhibitedWord }),
  videoDonationPanel: (channelId) => invoke('video_donation_panel', { channelId }),
  videoDonationLookup: (channelId, url) => invoke('video_donation_lookup', { channelId, url }),
  donateVideo: ({ channelId, url, startSecond, endSecond, description, anonymous, expectedAmount, replaceProhibitedWord = false }) => invoke('donate_video', { channelId, url, startSecond, endSecond, description, anonymous, expectedAmount, replaceProhibitedWord }),
  missionPanel: (channelId) => invoke('mission_panel', { channelId }),
  donateMission: ({ channelId, amount, text, durationSeconds, anonymous, replaceProhibitedWord = false }) => invoke('donate_mission', { channelId, amount, text, durationSeconds, anonymous, replaceProhibitedWord }),
  joinMission: ({ channelId, missionId, amount, anonymous }) => invoke('join_mission', { channelId, missionId, amount, anonymous }),
  giftPanel: (channelId) => invoke('gift_panel', { channelId }),
  giftCandidates: (channelId, nickname) => invoke('gift_candidates', { channelId, nickname }),
  giftBegin: (order) => invoke('gift_begin', { order }),
  subscriptionPanel: (channelId) => invoke('subscription_panel', { channelId }),
  subscriptionBegin: (channelId, tier, month) => invoke('subscription_begin', { channelId, tier, month }),
  cheeseChargeBegin: (quantity) => invoke('cheese_charge_begin', { quantity }),
  cheeseBalance: () => invoke('cheese_balance'),
  favoriteSet: (channelId, favorite, channelName, channelImageUrl) => invoke('favorite_set', { channelId, favorite, channelName, channelImageUrl }),
  favoritesList: () => invoke('favorites_list'),
  recentChannels: (limit = 20) => invoke('recent_channels', { limit }),
  recentChannelsClear: () => invoke('recent_channels_clear'),
  memoSet: (channelId, memo, channelName = null, channelImageUrl = null) => invoke('memo_set', { channelId, memo, channelName, channelImageUrl }),
  bookmarkAdd: (channelId, note, behindSeconds = null) => invoke('bookmark_add', { channelId, note, behindSeconds }),
  bookmarksList: () => invoke('bookmarks_list'),
  bookmarkDelete: (id) => invoke('bookmark_delete', { id }),
  bookmarkSetNote: (id, note) => invoke('bookmark_set_note', { id, note }),
  saveFile: (kind, fileName, dataBase64, text) => invoke('save_file', { kind, fileName, dataBase64, text }),
  revealPath: (path) => invoke('reveal_path', { path }),
  openPath: (path) => invoke('open_path', { path }),
  openNotificationSettings: () => invoke('open_notification_settings'),
  downloadList: () => invoke('download_list'),
  downloadStart: (kind, target, title, channelName) => invoke('download_start', { kind, target, title, channelName }),
  downloadCancel: (id) => invoke('download_cancel', { id }),
  downloadClear: (ids) => invoke('download_clear', { ids }),
  openExternal: (url) => invoke('open_external', { url }),

  chatEmoticons: (channelId) => invoke('chat_emoticons', { channelId }),
  // 채팅 닉네임 말풍선 — { profile, channel, following, loggedIn, isSelf }
  chatUserCard: (userId, chatChannelId = null) => invoke('chat_user_card', { userId, chatChannelId }),
  /** 시청자 채널 사진 주소(입력 순서대로, 없으면 null) — 채팅 아바타(chat-avatar.js)가 천천히 묻는다. */
  chatAvatars: (userIds) => invoke('chat_avatars', { userIds }),
  chatConnect: (chatChannelId, channelId, session = null) => invoke('chat_connect', { chatChannelId, channelId, session, op: nextChatOp() }),
  chatDisconnect: (session = null) => invoke('chat_disconnect', { session, op: nextChatOp() }),
  // emojis — 글에 쓴 이모티콘의 { id: 그림 주소 }(없으면 보내지 않는다)
  chatSend: (text, session = null, chatChannelId = null, emojis = null) => invoke('chat_send', { text, session, chatChannelId, ...(emojis ? { emojis } : {}) }),
  /** 최근 채팅 다시 받기 — 놓친 줄만(`/clear` 뒤면 최근 50줄) chat://event `messages`(recent: true)로 온다. 연결 전이면 reject. */
  chatReloadRecent: (session = null) => invoke('chat_reload_recent', { session }),
  /**
   * 채팅 연결 진단 — { state, detail, bufferedMessages, lastInboundSecs, silenceLimitSecs, backgroundMode,
   * reconnectAttemptsRemaining, hasSession }. 연결한 적이 없거나 해제됐으면 null.
   */
  chatConnectionInfo: (session = null) => invoke('chat_connection_info', { session }),

  appInfo: () => invoke('app_info'),
  perfLog: (kind, data) => invoke('perf_log', { kind, data }),
  perfLogStatus: () => invoke('perf_log_status'),
  imageCacheStatus: () => invoke('image_cache_status'),
  imageCacheClear: () => invoke('image_cache_clear'),
  updateCheck: () => invoke('update_check'),
  /** 업데이트 설치 — direct: Homebrew·winget 없이 앱이 직접, confirmed: 녹화·다운로드가 끊겨도 된다고 답함. */
  updateInstall: ({ direct = false, confirmed = false } = {}) => invoke('update_install', { direct, confirmed }),
  /** 새 버전을 미리 받아 둔다(자동 설치) — 받아 둔 버전. */
  updatePrepare: () => invoke('update_prepare'),
  /** 이 기기의 설치 도구 — { manager: 'homebrew' | 'winget' | null, ready }. ready 면 그 도구로 설치한다. */
  updateManager: () => invoke('update_manager'),
  /** 설치 도구를 쓸 수 있게 준비 — winget 의 로컬 manifest 가 꺼져 있으면 켠다(관리자 승인 창). */
  updateManagerSetup: () => invoke('update_manager_setup'),
  /** 설치하면 끊기는 일 — { recording, downloads }. */
  updateBusy: () => invoke('update_busy'),
  /** 지금 버전의 릴리스 노트 — { version, notes, publishedAt, pageUrl } (설정 › 정보). */
  releaseNotes: () => invoke('release_notes'),
  /** 이슈에 붙일 진단 보고서 글(개인 정보 없음) — 설정 › 정보 › 보고서 복사. */
  diagnosticReport: () => invoke('diagnostic_report'),
  /** 신호 진단(모르는 채팅 이벤트·방송 상태 응답의 모양만) — { remainingSecs, count, text }. 켜면 앞 기록을 지우고 1시간 뒤 꺼진다. */
  signalShapesStatus: () => invoke('signal_shapes_status'),
  signalShapesSet: (on) => invoke('signal_shapes_set', { on }),
  windowOpen: (kind, params) => invoke('window_open', { kind, params: params || null }),
  windowCloseSelf: () => invoke('window_close_self'),
  windowMenuPopup: (x, y) => invoke('window_menu_popup', { x, y }),
  oauthStatus: () => invoke('oauth_status'),
  oauthSetCredentials: (clientId, clientSecret) => invoke('oauth_set_credentials', { clientId, clientSecret }),
  oauthClearCredentials: () => invoke('oauth_clear_credentials'),
  oauthConnect: () => invoke('oauth_connect'),
  notifySend: (title, body, { force = false } = {}) => invoke('notify_send', { title, body, force }),
  notifyPermission: (request) => invoke('notify_permission', { request }),
  deeplinkTakePending: () => invoke('deeplink_take_pending'),
  trayGetState: () => invoke('tray_get_state'),
  trayPopoverClose: () => invoke('tray_popover_close'),
  trayControl: (action) => invoke('tray_control', { action }),
  multiLiveRetry: (sessionId = null) => invoke('multilive_retry', { sessionId }),
  /** 앱이 스스로 하는 다시 연결(네트워크 복귀) — 멈춰 둔 패인은 Rust 가 그대로 둔다. */
  multiLiveRetryAuto: (sessionId) => invoke('multilive_retry', { sessionId, auto: true }),
  settingsExport: () => invoke('settings_export'),
  // 앱 사용률(설정 › 성능·사이드바 표시) — usage-monitor.js
  usageStatus: () => invoke('usage_status'),
  usageHistory: (since = null) => invoke('usage_history', { since }),
  usageWatch: (on) => invoke('usage_watch', { on }),
  usageClear: () => invoke('usage_clear'),
  usageExport: (format) => invoke('usage_export', { format }),
  settingsImport: (json) => invoke('settings_import', { json }),
  settingsReset: (domain) => invoke('settings_reset', { domain }),
  networkPreset: (preset) => invoke('network_preset', { preset }),
  playerRecordStart: () => invoke('player_record_start'),
  playerRecordStop: () => invoke('player_record_stop'),
  playerRecordStatus: () => invoke('player_record_status'),
  // 라이브 단독 보기(멀티라이브 무대) 녹화 — 시청 화면 녹화와 녹화기가 따로다
  liveRecordStart: (sessionId) => invoke('live_record_start', { sessionId }),
  liveRecordStop: () => invoke('live_record_stop'),
  liveRecordStatus: () => invoke('live_record_status'),
  equalizerPresets: () => invoke('equalizer_presets'),
  settingsGet: () => invoke('settings_get'),
  settingsUpdate: (domain, patch) => invoke('settings_update', { domain, patch }),
  /** 처음 실행 고지 동의 기록(notice.js) — 동의한 문구 버전. 돌려주는 값은 settingsGet 과 같다. */
  noticeAccept: (version) => invoke('notice_accept', { version }),
  /** 앱 종료 — 고지에 동의하지 않았을 때. */
  appQuit: () => invoke('app_quit'),
  /** 이 창에 저장된 화면 크기(웹뷰 확대)를 건다 — 배율을 돌려준다. */
  uiZoomSync: () => invoke('ui_zoom_sync'),
  /** 화면 크기 한 단계 확대(1)·축소(-1)·실제 크기(0) — 모든 창에 걸고 새 설정을 돌려준다. */
  uiZoomStep: (dir) => invoke('ui_zoom_step', { dir }),
};
