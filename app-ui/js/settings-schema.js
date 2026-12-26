// 설정 — 스키마·묶음·프리셋 표와 항목 HTML(itemHtml)·이 기기 설정(withLocalSettings)·채널별 알림 순수 함수.
//   2026-12-08 settings.js 모듈 분할로 옮겼다(내용 그대로). settings.js 가 SCHEMA·withLocalSettings·CHANNEL_NOTIFY_KEYS·
//   customChannelNotifications 를 다시 내보낸다 — 다른 모듈·검사는 예전처럼 settings.js 에서 가져온다.
import { esc, rangeFillStyle } from './dom.js';
import { streamAlertsEnabled, setStreamAlertsEnabled } from './donations.js';
import { kbd, IS_WINDOWS, TRAY_LABEL, TRAY_TO } from './platform.js';
import { dataSaverStatusText } from './data-saver.js';
import { thumbPreviewEnabled, setThumbPreviewEnabled } from './hover-preview.js';
import { SHARPNESS_LEVELS, SHARPNESS_HELP, ENLARGED_ONLY_LABEL, ENLARGED_ONLY_HELP, sharpnessState } from './sharpness.js';

/** 라디오 묶음의 Tab 자리 — 고른 칸만 0. 고른 칸이 없으면(프리셋 '직접 조정') 첫 칸이 받는다(묶음에 Tab 으로 들어올 수 있게). */
const radioTabIndex = (on, i, anyOn) => (on || (!anyOn && i === 0) ? 0 : -1);
const opt = (pairs) => pairs.map(([value, label]) => ({ value, label }));
/** 항목 설명 — 지금 상태를 보여 주는 항목(데이터 절약)은 함수로 둔다. */
const helpOf = (item) => (typeof item.help === 'function' ? item.help() : item.help);
/** 상위 스위치가 꺼져 있으면 이 항목을 막는다 — disabled: offWhen('general', 'notificationsEnabled') (감사 UX-M10) */
const offWhen = (d, k) => (v) => !(v[d] || {})[k];

/** 외관 컨트롤을 마지막으로 바꾼 뒤 이만큼은 '조작 중'으로 본다(키를 연달아 누르는 간격보다 넉넉히). */
const APPEARANCE_SETTLE_MS = 700;

/** 스키마 — [그룹, 섹션 제목, 항목들]. 항목 type: toggle | select | range | number | text. */
export const SCHEMA = [
  ['watch', '재생', [
    { d: 'player', k: 'quality', label: '기본 화질', type: 'select', options: opt([['1080p', '1080p (원본)'], ['720p', '720p'], ['480p', '480p'], ['360p', '360p'], ['auto', '자동']]) },
    // '자동 재생'(autoPlay)·'하드웨어 디코딩'(hardwareDecoding)은 앱 어디서도 읽지 않아 꺼도 바뀌는 것이 없었다 — 화면에서 뺀다(값은 호환을 위해 둔다).
    { d: 'player', k: 'startMuted', label: '음소거로 시작', help: '방송을 열 때 소리를 끈 상태로 시작합니다', type: 'toggle' },
    { d: 'player', k: 'forceHighestQuality', label: '항상 최고 화질', help: '1080p60 을 우선 유지합니다', type: 'toggle' },
    { d: 'player', k: 'hevcEnabled', label: 'HEVC(H.265) 화질', help: '하드웨어로 디코딩할 수 있으면 1080p 를 HEVC 로 받습니다. 끄면 H.264 만 씁니다', keywords: 'h265 h.265 hevc h264 h.264 코덱 화질', type: 'toggle' },
    { d: 'player', k: 'volumeLevel', label: '기본 볼륨', type: 'range', min: 0, max: 1, step: 0.05, pct: true },
    { d: 'player', k: 'continuePlaybackInBackground', label: '백그라운드 재생', help: '끄면 창이 가려지거나 앱이 뒤로 가면 일시정지합니다', type: 'toggle' },
    { d: 'player', k: 'streamProxyMode', label: '스트림 프록시', help: '로컬 프록시는 CDN 응답을 보정하고 암호화 방송 키를 인증합니다', type: 'select', options: opt([['localProxy', '로컬 프록시 (권장)'], ['none', '직접 재생']]) },
  ]],
  ['watch', '지연(저지연)', [
    { d: 'player', k: 'lowLatencyMode', label: '저지연 모드', help: '라이브 엣지에 가깝게 재생합니다', type: 'toggle' },
    { d: 'player', k: 'latencyPreset', label: '지연 프리셋', type: 'select', options: opt([['matchWeb', '웹과 같게'], ['webSync', '웹 동기'], ['default', '표준'], ['ultraLow', '초저지연'], ['custom', '직접 조정']]) },
    { d: 'player', k: 'latencyTarget', label: '목표 지연(초)', type: 'range', min: 1, max: 15, step: 0.5, adv: true },
    { d: 'player', k: 'latencyMin', label: '최소 지연(초)', type: 'range', min: 0.5, max: 10, step: 0.5, adv: true },
    { d: 'player', k: 'latencyMax', label: '최대 지연(초)', type: 'range', min: 2, max: 30, step: 0.5, adv: true },
    { d: 'player', k: 'latencyMaxRate', label: '따라잡기 최대 배속', type: 'range', min: 1, max: 1.2, step: 0.01, adv: true },
    { d: 'player', k: 'latencyMinRate', label: '늦추기 최소 배속', type: 'range', min: 0.8, max: 1, step: 0.01, adv: true },
    // '따라잡기 배속'(catchupRate)은 읽는 곳이 없었다(실제 상한은 위 '따라잡기 최대 배속') — 화면에서 뺀다.
    { d: 'player', k: 'latencyCatchUpThreshold', label: '따라잡기 시작 차이(초)', type: 'range', min: 0.1, max: 3, step: 0.05, adv: true },
    { d: 'player', k: 'latencySlowDownThreshold', label: '늦추기 시작 차이(초)', type: 'range', min: 0.1, max: 3, step: 0.05, adv: true },
    { d: 'player', k: 'latencyPidKp', label: 'PID Kp', type: 'number', min: 0, step: 0.01, adv: true },
    { d: 'player', k: 'latencyPidKi', label: 'PID Ki', type: 'number', min: 0, step: 0.01, adv: true },
    { d: 'player', k: 'latencyPidKd', label: 'PID Kd', type: 'number', min: 0, step: 0.01, adv: true },
    { d: 'player', k: 'bufferDuration', label: '버퍼 길이(초)', type: 'range', min: 1, max: 10, step: 0.5, adv: true },
  ]],
  ['watch', '라이브 되감기', [
    // 단독 시청 화면에서 로컬 프록시가 받은 방송 조각을 메모리 링에 담아 둔다(cview-player proxy/timeshift_ring.rs). ←(⇧←)로
    // 재생 목록 범위보다 더 뒤로 가면 그 기록으로 되감는다. 선택지는 Rust LIVE_REWIND_WINDOW_CHOICES·LIVE_REWIND_DISK_BUDGET_CHOICES 와 같다.
    // 저장 키 liveRewindDiskBudgetMB 는 예전 디스크 기록 때 이름 그대로다(값은 이제 메모리 한도).
    { d: 'player', k: 'liveRewindEnabled', label: '라이브 되감기', help: '단독 시청 중인 방송을 메모리에 잠시 담아 두어 ←(⇧←)로 재생 목록보다 더 뒤로 되감습니다. 로컬 프록시에서만 동작하고, 멀티라이브 패인은 기록하지 않습니다', keywords: '되감기 타임시프트 타임머신 rewind timeshift 뒤로', type: 'toggle', disabled: (v) => (v.player || {}).streamProxyMode === 'none' },
    { d: 'player', k: 'liveRewindWindowMinutes', label: '되감기 범위', help: '되감을 수 있는 최대 길이 — 메모리 한도에 먼저 닿으면 그만큼만 남습니다', type: 'select', options: opt([[5, '5분'], [10, '10분'], [30, '30분']]), disabled: (v) => !(v.player || {}).liveRewindEnabled || (v.player || {}).streamProxyMode === 'none' },
    { d: 'player', k: 'liveRewindDiskBudgetMB', label: '되감기 메모리 한도', help: '기록에 쓸 메모리 — 1080p 기준 256MB 면 약 4분입니다. 재생을 멈추거나 끄면 바로 비웁니다', keywords: '되감기 메모리 용량 한도', type: 'select', options: opt([[128, '128MB'], [256, '256MB'], [512, '512MB']]), disabled: (v) => !(v.player || {}).liveRewindEnabled || (v.player || {}).streamProxyMode === 'none' },
  ]],
  ['watch', '실험', [
    { d: 'player', k: 'experimentalServerTimeMachine', label: '서버 타임머신(실험)', type: 'toggle' },
    { d: 'player', k: 'experimentalMatchWebV2', label: '웹 지연 맞춤 v2(실험)', type: 'toggle' },
  ]],
  ['watch', '화면 · 비디오 · 스크린샷', [
    // 선명도 — 예전 '선명한 화면'(영상 ⚙, 채널별)과 '업스케일'을 합친 전역 값(sharpness.js). 저장은 setSharpness 로(구버전 거울까지).
    { d: 'player', k: 'sharpnessLevel', label: '선명도', help: SHARPNESS_HELP, type: 'select', options: opt(SHARPNESS_LEVELS.map((l) => [l.value, l.option])), get: () => sharpnessState().level },
    { d: 'player', k: 'sharpnessEnlargedOnly', label: ENLARGED_ONLY_LABEL, help: ENLARGED_ONLY_HELP, type: 'toggle', get: () => sharpnessState().enlargedOnly, disabled: () => !sharpnessState().level },
    { d: 'player', k: 'autoPictureEnhancement', label: '자동 밝기·색 보정', help: '어둡거나 뿌연 장면의 밝기·대비·채도를 천천히 맞춥니다(단독 보기·시청 화면)', type: 'toggle' },
    { d: 'player', k: 'sharpPixelScaling', label: '픽셀 그대로 확대', help: '확대할 때 픽셀을 부드럽게 하지 않습니다 — 선명도가 처리하는 동안에는 보이지 않습니다', type: 'toggle' },
    { d: 'player', k: 'videoAdjustEnabled', label: '색 보정 사용(시청 화면)', help: '시청 화면의 ⚙ 패널에서 밝기·대비 등을 조절합니다', type: 'toggle' },
    { d: 'player', k: 'screenshotFormat', label: '스크린샷 형식', type: 'select', options: opt([['png', 'PNG'], ['jpeg', 'JPEG']]) },
    { d: 'player', k: 'screenshotPath', label: '스크린샷 폴더', type: 'text' },
    { local: 'streamAlerts', label: '후원·구독 알림', help: '시청 화면 위에 새 후원과 구독을 잠깐 띄웁니다', type: 'toggle' },
    { d: 'player', k: 'streamAlertAnchorX', disabled: () => !streamAlertsEnabled(), label: '알림 가로 위치', type: 'range', min: 0.1, max: 0.9, step: 0.05, pct: true },
    { d: 'player', k: 'streamAlertAnchorY', disabled: () => !streamAlertsEnabled(), label: '알림 세로 위치', type: 'range', min: 0.02, max: 0.9, step: 0.02, pct: true },
    { d: 'player', k: 'streamAlertScale', disabled: () => !streamAlertsEnabled(), label: '알림 크기', type: 'range', min: 0.7, max: 1.7, step: 0.1 }, // Rust 저장 범위(0.7~1.7)와 같게
    { type: 'action', action: 'reset-alert-pos', label: '알림 위치 초기화', help: '영상 위 알림은 끌어서 옮길 수 있습니다(알림을 더블클릭해도 기본 위치로 돌아갑니다)', button: '기본 위치로' },
  ]],
  ['multi', '멀티라이브', [
    { d: 'multiLive', k: 'maxConcurrentSessions', label: '멀티라이브 최대 동시 세션', help: '멀티라이브에서 함께 재생하는 패인 수, 4~20개 (많을수록 CPU·대역폭을 더 씁니다). 라이브에서 더 많이 담아 왔다면 넘는 패인은 멈춘 채로 보이고 누르면 재생됩니다', type: 'range', min: 4, max: 20, step: 1 },
    { d: 'multiLive', k: 'maxLiveChannels', label: '라이브 단독 보기 최대 채널', help: '라이브 화면 머리줄에 담아 두고 다시 연결 없이 바꿔 볼 수 있는 채널 수, 4~20개 (보는 채널 밖은 로딩을 멈춰 가볍습니다)', type: 'range', min: 4, max: 20, step: 1 },
    { d: 'multiLive', k: 'defaultLayoutMode', label: '기본 레이아웃', type: 'select', options: opt([['preset', '균등 분할'], ['focus', '포커스 모드']]) },
    { d: 'multiLive', k: 'defaultFocusDirection', label: '포커스 메인 위치', type: 'select', options: opt([['left', '왼쪽'], ['right', '오른쪽'], ['top', '위'], ['bottom', '아래']]) },
    { d: 'multiLive', k: 'rememberLastLayout', label: '마지막 레이아웃 기억', type: 'toggle' },
    // '여러 패인 소리' 토글은 뺐다 — 읽는 곳이 없어 켜도 바뀌는 것이 없었고, 꺼 두면(기본) 실제로 쓰이는 보조 패인 볼륨
    // (멀티라이브 화면의 '여러 소리' 모드, audio_grid.rs sync_audio_volumes)을 바꿀 수 없었다.
    { d: 'multiLive', k: 'secondaryVolume', label: '보조 패인 볼륨', help: '멀티라이브 \'여러 소리\'를 켰을 때 선택 패인 밖 패인의 볼륨', type: 'range', min: 0, max: 1, step: 0.05, pct: true },
    { d: 'multiLive', k: 'bandwidthCoordinationEnabled', label: '대역폭 분배', help: '선택 패인에 대역폭을 더 줍니다', type: 'toggle' },
    { d: 'multiLive', k: 'selectedSessionBWWeight', label: '선택 패인 대역폭 가중치', type: 'range', min: 1, max: 3, step: 0.1, disabled: offWhen('multiLive', 'bandwidthCoordinationEnabled') },
    { d: 'multiLive', k: 'levelCappingEnabled', label: '패인 크기 화질 제한', type: 'toggle' },
    { d: 'multiLive', k: 'backgroundQualityReduction', label: '보조 패인 화질 낮추기', type: 'toggle' },
    // '자동 재연결'·'재연결 최대 횟수'(multiLive.autoReconnect*)는 읽는 곳이 없어 꺼도 패인이 그대로 다시 붙었다 — 화면에서 뺀다.
    { d: 'multiLive', k: 'chatOverlayInGrid', label: '그리드 채팅 오버레이', type: 'toggle' },
    { d: 'multiLive', k: 'chatOverlayOpacity', label: '채팅 오버레이 투명도', type: 'range', min: 0.1, max: 1, step: 0.05, pct: true },
    { d: 'multiLive', k: 'chatOverlayFontSize', label: '채팅 오버레이 글자 크기', type: 'range', min: 9, max: 20, step: 1 },
  ]],
  ['general', '일반', [
    { d: 'general', k: 'autoRefreshEnabled', label: '목록 자동 새로고침', type: 'toggle' },
    { d: 'general', k: 'dataSaver', label: '데이터 절약', help: () => `미리보기를 끄고 썸네일을 줄이며 목록을 3분 이상 간격으로 갱신합니다. 기본 상한은 시청 720p, 멀티라이브 480p입니다. 단일 라이브는 직접 고른 화질을 우선합니다. 핫스팟 자동 감지 시 저데이터 모드가 꺼져 있으면 포커스 메인은 1080p를 우선하고 단일 라이브는 ‘항상 최고 화질’ 설정을 따릅니다. ${dataSaverStatusText()}`, keywords: '데이터 절약 핫스팟 테더링 셀룰러 저데이터 트래픽 data saver', type: 'select', options: opt([['auto', '자동 (핫스팟·저데이터 모드)'], ['on', '항상 켜기'], ['off', '끄기']]) },
    { d: 'general', k: 'autoRefreshInterval', label: '새로고침 주기(초)', type: 'range', min: 30, max: 600, step: 30, disabled: offWhen('general', 'autoRefreshEnabled') },
    { d: 'general', k: 'restoreWindowOnLaunch', label: '창 위치·크기 기억', type: 'toggle' },
    { d: 'general', k: 'alwaysOnTop', label: '항상 위에', type: 'toggle' },
    // Windows 는 아직 자동 실행을 걸지 않는다(window_prefs.rs set_launch_at_login 이 macOS 만) — 켜도 아무 일이 없어 숨긴다.
    ...(IS_WINDOWS ? [] : [{ d: 'general', k: 'launchAtLogin', label: '로그인 시 자동 실행', type: 'toggle' }]),
    { d: 'general', k: 'showInMenuBar', label: `${TRAY_LABEL}에 표시`, help: `방송 중인 팔로잉·지금 시청 중인 방송을 아이콘 메뉴에서 봅니다. 창을 ${TRAY_TO} 숨겨 둔 동안에는 꺼 두어도 아이콘이 보입니다`, keywords: '트레이 시스템 트레이 메뉴바 아이콘', type: 'toggle' },
    // 숨기기(tray.rs) — 창만 숨겨 재생·채팅·알림은 계속된다. 끝내려면 아이콘 메뉴의 'CView 종료'.
    { d: 'general', k: 'closeToTray', label: `창을 닫으면 ${TRAY_TO} 숨기기`, help: `앱을 끝내지 않고 ${TRAY_LABEL} 아이콘으로 숨깁니다 — 재생·채팅·알림은 그대로 이어지고, 아이콘을 누르면 다시 열립니다. 끝내려면 아이콘을 오른쪽 클릭해 'CView 종료'`, keywords: '트레이 메뉴바 백그라운드 닫기 종료 숨기기', type: 'toggle' },
    { d: 'general', k: 'minimizeToTray', label: `최소화하면 ${TRAY_TO} 숨기기`, help: IS_WINDOWS ? '작업 표시줄 대신 알림 영역 아이콘으로 숨깁니다' : 'Dock 대신 메뉴 막대 아이콘으로 숨깁니다', keywords: '트레이 메뉴바 백그라운드 최소화 숨기기', type: 'toggle' },
    ...(IS_WINDOWS ? [] : [{ d: 'general', k: 'hideDockInTray', label: '숨겨 있는 동안 Dock 아이콘 숨기기', help: '메뉴 막대로 숨기면 Dock 에서도 빠집니다 — 창을 다시 열면 돌아옵니다', keywords: '독 dock 트레이 메뉴바', type: 'toggle', disabled: (v) => !((v.general || {}).closeToTray || (v.general || {}).minimizeToTray) }]),
  ]],
  ['general', '알림', [
    { d: 'general', k: 'notificationsEnabled', label: '알림 사용', type: 'toggle' },
    { d: 'general', k: 'notifyOnLiveStart', label: '팔로우 채널 방송 시작', type: 'toggle', disabled: offWhen('general', 'notificationsEnabled') },
    { d: 'general', k: 'notifyOnCategoryChange', label: '카테고리 변경', type: 'toggle', disabled: offWhen('general', 'notificationsEnabled') },
    { d: 'general', k: 'notifyOnTitleChange', label: '방송 제목 변경', type: 'toggle', disabled: offWhen('general', 'notificationsEnabled') },
  ]],
  ['general', '외관', [
    { d: 'appearance', k: 'uiScale', label: '화면 크기', help: '앱 전체의 글자·단추·카드 크기를 함께 키우거나 줄입니다(⌘= 확대 · ⌘- 축소 · ⌘0 실제 크기). 4K 모니터를 1배율로 쓸 때 키워 보세요', type: 'range', min: 0.8, max: 2, step: 0.05, pct: true },
    { d: 'appearance', k: 'compactMode', label: '콤팩트 모드', help: '여백과 카드를 촘촘하게 줄입니다', type: 'toggle' },
    { d: 'appearance', k: 'motionQuality', label: '모션', type: 'select', options: opt([['reduced', '절약'], ['balanced', '균형'], ['rich', '풍부']]) },
    { local: 'thumbPreview', label: '썸네일 미리보기', help: '라이브·다시보기·클립 썸네일 위에 마우스를 잠시 올려 두면 소리 없이 미리 봅니다(모션 "절약"에서는 쉽니다)', type: 'toggle' },
    { d: 'appearance', k: 'transparencyMode', label: '투명도', type: 'select', options: opt([['system', '시스템'], ['full', '선명하게'], ['reduced', '불투명']]) },
    // '화면 갱신'(frameRateMode)은 앱 어디서도 읽지 않아 바꿔도 아무 일이 없었다 — 화면에서 뺀다(설정 값은 호환을 위해 둔다).
  ]],
  // '연동 › 시청 기록 동기화'는 뺐다 — 동의·서버를 넣어도 동기화 서비스를 띄우는 곳이 없어(nudge_watch_history_sync 는 빈 함수)
  // 아무것도 보내지 않았는데 켜 둔 사람은 맞춰지는 줄 알았다. 탭('연동')도 이것뿐이라 함께 뺀다(값은 호환을 위해 둔다).
  // 성능 — 앱 사용률 측정·기록(그래프 패널은 settings-usage.js, 값은 외관 도메인 usage*). 사이드바 아래 표시는 sidebar-usage.js.
  ['usage', '측정 · 기록', [
    { d: 'appearance', k: 'usageMonitor', label: '사용률 측정', help: '앱과 웹 화면·GPU·네트워크 도우미 프로세스의 CPU·GPU·메모리·네트워크 수신을 재어 기록합니다. 끄면 측정을 멈춰 CPU를 쓰지 않습니다', keywords: '성능 사용률 모니터 cpu gpu 메모리 램 네트워크 자원', type: 'toggle' },
    { d: 'appearance', k: 'usageInHeader', label: '사이드바에 표시', help: '왼쪽 사이드바 아래에 실시간 CPU·GPU·메모리·네트워크를 보입니다 — 누르면 이 탭으로 옵니다(측정이 켜져 있을 때)', keywords: '사이드바 머리줄 칩 사용률 하단', type: 'toggle' },
    { d: 'appearance', k: 'usageIntervalMs', label: '측정 간격', help: '짧을수록 그래프가 촘촘하고, 길수록 측정 부담이 줄어듭니다', type: 'select', options: opt([[1000, '1초'], [2000, '2초'], [5000, '5초'], [10000, '10초']]) },
    { d: 'appearance', k: 'usageHistoryMinutes', label: '기록 기간', help: '이만큼 지난 기록은 지웁니다. 기록은 메모리에만 있고 앱을 끄면 사라집니다', type: 'select', options: opt([[5, '5분'], [15, '15분'], [30, '30분'], [60, '1시간'], [120, '2시간']]) },
    { type: 'action', action: 'usage-export-csv', label: '기록 내보내기', help: '다운로드 › CView 폴더에 저장합니다 — CSV는 표 계산 앱에서, JSON은 기기 정보·단위와 함께', keywords: '사용률 csv json 저장', button: 'CSV로 내보내기', button2: ['usage-export-json', 'JSON'] },
    { type: 'action', action: 'usage-clear', label: '기록 지우기', help: '지금까지 모은 사용률 기록을 지웁니다(측정은 계속됩니다)', keywords: '사용률 초기화', button: '기록 지우기' },
  ]],
  ['advanced', '네트워크', [
    { d: 'network', k: 'requestRateLimit', label: '초당 요청 한도', type: 'range', min: 1, max: 30, step: 1 },
    { d: 'network', k: 'maxConcurrentAPIRequests', label: '동시 API 요청', type: 'range', min: 1, max: 12, step: 1 },
    // '호스트당 연결'·'연결/스트림 연결 시간 제한'·'자동 재연결'·'최대 재연결'·'재연결 기본 지연'·'캐시 유효 시간'은 앱 어디서도 읽지 않아
    // 바꿔도 아무 일이 없었다(네트워크 클라이언트는 요청 한도·동시 요청·API 시간 제한·시도 횟수만 쓴다) — 화면에서 뺀다(값은 호환을 위해 둔다).
    { d: 'network', k: 'apiResourceTimeout', label: 'API 응답 시간 제한(초)', type: 'range', min: 5, max: 60, step: 1 },
    // 값은 첫 요청을 포함한 시도 횟수다(effective_api_attempts, 1~10) — 예전 이름 '재시도 횟수'·최소 0 은 0 과 1 이 같고 모든 값이 한 번씩 많아 보였다.
    { d: 'network', k: 'retryCount', label: '요청 시도 횟수', help: '실패하면 처음 요청을 포함해 이만큼까지 시도합니다', keywords: '재시도', type: 'range', min: 1, max: 10, step: 1 },
    // '스트림 프록시 강제'(forceStreamProxy)도 읽는 곳이 없었고, 끄면 '자동' 네트워크 프리셋만 꺼졌다 — 화면에서 뺀다.
    // '오프라인이면 새로고침 멈춤'·'백그라운드 활동 줄이기'(pauseRefreshWhenOffline·reduceBackgroundActivity)와 아래
    // '메모리 목표(MB)'(maxMemoryMB)는 앱 어디서도 읽지 않아 바꿔도 아무 일이 없었다 — 화면에서 뺀다(설정 값은 호환을 위해 둔다).
  ]],
  ['advanced', '성능 · 진단', [
    { d: 'appearance', k: 'debugMode', label: '디버그 로그', help: '시작 단계·API 요청·CPU/메모리·프레임·채팅·플레이어 지표를 로그 파일에 남깁니다(쿠키·토큰은 가림). 끄면 기록하지 않습니다', type: 'toggle' },
    { type: 'action', action: 'open-logs', label: '로그 폴더', help: 'debug.jsonl — 10MB 마다 새 파일, 5개까지', button: '로그 폴더 열기' },
    { type: 'action', action: 'clear-image-cache', label: '썸네일 캐시', help: '썸네일·아바타를 디스크에 두어 다시 열 때 바로 보입니다', button: '썸네일 캐시 비우기' },
  ]],
];

/** [60차] '직접 조정' 프리셋에서만 쓰이는 지연 칸(지연 묶음의 latency* 중 프리셋 말고 — 버퍼 길이·저지연 모드는 아니다). */
const LATENCY_KNOBS = new Set(SCHEMA.find(([, title]) => title === '지연(저지연)')[2]
  .map((i) => i.k).filter((k) => k.startsWith('latency') && k !== 'latencyPreset'));

const GROUPS = [
  ['overview', '개요'], ['watch', '시청'], ['chat', '채팅'], ['multi', '멀티라이브'],
  ['general', '일반'], ['usage', '성능'], ['advanced', '고급'], ['about', '정보'],
];
// 정보 › 업데이트 묶음의 토글 — 예전엔 일반 탭에 있었다(update-notify.js 가 읽는 general.autoCheckUpdates 그대로).
// keywords — 예전 이름('업데이트 자동 확인')으로 찾아도 나오게.
const AUTO_CHECK = { d: 'general', k: 'autoCheckUpdates', label: '자동으로 업데이트 확인', help: '실행할 때와 6시간마다 새 버전을 확인해 사이드바와 알림으로 알려 줍니다', keywords: '업데이트 자동 확인 · 자동 업데이트', type: 'toggle' };
const AUTO_INSTALL = { d: 'general', k: 'autoInstallUpdates', label: '자동으로 설치', help: '새 버전을 미리 받아 두고 다음에 CView를 열 때 설치합니다. 재생이나 녹화 중에는 앱을 끄지 않습니다', keywords: '자동 업데이트 자동 설치', type: 'toggle', disabled: (v) => (v.general || {}).autoCheckUpdates === false };
const NETWORK_PRESETS = [['auto', '자동'], ['balanced', '밸런스'], ['stability', '안정 우선'], ['lowLatency', '저지연 우선'], ['performance', '고성능']];

/** 프리셋 줄 설명 — 자동이면 지금 고른 프리셋을 적는다. */
function netPresetHelp(settings) {
  if (settings.networkPreset === 'auto') {
    const now = NETWORK_PRESETS.find(([v]) => v === settings.networkAutoChoice)?.[1];
    return `자동 — 지금 ${now || '밸런스'}. 멀티라이브 2개 이상이면 고성능, 재생 오류가 나면 잠시 안정 우선으로 바꿉니다`;
  }
  if (settings.networkPreset === 'custom') return '직접 조정한 값 — 프리셋을 고르면 요청 한도·시간 제한·재연결 값을 함께 바꿉니다';
  return '요청 한도·시간 제한·재연결 값을 함께 바꿉니다';
}

const CHAT_TOGGLES = [
  ['showTimestamp', '시간 표시', '메시지 옆에 받은 시각을 보여 줍니다'],
  ['showBadge', '배지 표시', '구독·팬 배지를 보여 줍니다'],
  ['emoticonEnabled', '이모티콘 표시', '끄면 이모티콘을 :이름: 글자로 보여 줍니다'],
  ['highlightRoles', '역할 색', '스트리머·매니저 닉네임에 색을 입힙니다'],
  ['nicknameColors', '닉네임 색상', '시청자마다 다른 색으로 닉네임을 칠해 구분하기 쉽게 합니다(같은 이름은 늘 같은 색)'],
  ['highlightMentions', '멘션 강조', '나를 부른 메시지를 강조하고 모아 둡니다'],
  ['mentionNotify', '멘션 알림', '앱이 뒤에 있을 때 나를 부르면 시스템 알림을 띄웁니다'],
  ['autoScroll', '자동 스크롤', kbd('맨 아래를 보고 있을 때 새 메시지를 따라갑니다 (⌘J)')],
  ['showDonation', '후원·구독 표시', '끄면 채팅에서 후원·구독 카드를 숨깁니다'],
  ['showDonationsOnly', '후원만 보기', '후원·구독 메시지만 보여 줍니다'],
];

const CHAT_AVATAR_MODES = [['photo', '프로필 사진 + 아이콘'], ['icon', '아이콘만(사진을 찾지 않음)'], ['off', '숨김']];
// 멀티채팅·멀티라이브 통합 목록의 줄 모양(chat.mergedChatStyle) — 멀티채팅 머리의 '촘촘|말풍선'과 같은 설정
const MERGED_CHAT_STYLES = [['compact', '촘촘 — 한 줄에 채널·닉네임·글'], ['bubble', '말풍선 — 아바타와 말풍선']];
// 후원 목록 표시(chat.donationList) — 기본은 채팅 머리의 후원 단추로 여는 목록(위쪽 띠 없음)
const DONATION_LIST_MODES = [['button', '후원 단추로 열기 — 위쪽 띠 없음'], ['strip', '위쪽 띠도 보이기(예전 방식)']];

// 이 기기에만 두는 설정(localStorage).
const LOCAL_GET = { streamAlerts: streamAlertsEnabled, thumbPreview: thumbPreviewEnabled };

function fmt(item, v) {
  if (v == null || v === '' || Number.isNaN(Number(v))) return '—'; // 값이 아직 없으면 'NaN%'·'undefined' 대신
  if (item.pct) return `${Math.round(Number(v) * 100)}%`;
  return String(v);
}

/** 항목 하나 HTML. */
function itemHtml(item, values) {
  const v = item.local ? LOCAL_GET[item.local]() : (item.get ? item.get(values) : (values[item.d] || {})[item.k]);
  const off = item.disabled && item.disabled(values) ? ' disabled' : '';
  const attrs = item.local ? `data-local="${item.local}"` : `data-domain="${item.d}" data-key="${item.k}"`;
  // 설명 속 단축키(⌘= 등)도 Windows 표기로(감사 UX-M12)
  // [69차] 낭독 이름은 제목만, 도움말은 설명으로 — 예전엔 label 이 제목·도움말·값(output)을 통째로 이름으로 읽었다
  const sid = `set-${String(item.local || item.action || `${item.d}-${item.k}`).replace(/[^\w-]/g, '_')}`;
  const label = `<span class="setting-label"><span id="${sid}-l">${esc(item.label)}</span>${helpOf(item) ? `<small id="${sid}-h">${esc(kbd(helpOf(item)))}</small>` : ''}</span>`;
  const named = (inner) => inner
    .replace(/<(input|select|textarea)\b/, (m) => `${m} aria-labelledby="${sid}-l"${helpOf(item) ? ` aria-describedby="${sid}-h"` : ''}`)
    .replace(/<output\b/g, '<output aria-hidden="true"');
  const search = esc(`${item.label} ${helpOf(item) || ''} ${item.keywords || ''} ${item.k || ''}`.toLowerCase());
  const wrap = (inner) => `<label class="setting${item.adv ? ' adv' : ''}" data-search="${search}">${label}${named(inner)}</label>`;
  switch (item.type) {
    case 'action': {
      // button2: [동작, 이름] — 같은 줄의 두 번째 단추(예: CSV · JSON 내보내기).
      const second = item.button2 ? `<button class="btn" data-setting-action="${esc(item.button2[0])}">${esc(item.button2[1])}</button>` : '';
      const buttons = `<button class="btn" data-setting-action="${esc(item.action)}">${esc(item.button)}</button>${second}`;
      return `<div class="setting" data-search="${search}">${label}${second ? `<span class="shortcut-edit">${buttons}</span>` : buttons}</div>`;
    }
    case 'toggle':
      return wrap(`<span class="toggle"><input type="checkbox" ${attrs} ${v ? 'checked' : ''}${off}><span></span></span>`);
    case 'select':
      return wrap(`<select class="select" ${attrs}${off}>${item.options.map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`);
    case 'range':
      return wrap(`<span class="range-field"><input type="range" class="air-range" ${rangeFillStyle(v, item.min, item.max)} min="${item.min}" max="${item.max}" step="${item.step}" value="${esc(v)}" ${attrs} data-pct="${item.pct ? 1 : ''}"${item.pct ? ` aria-valuetext="${esc(fmt(item, v))}"` : ''}${off}><output>${esc(fmt(item, v))}</output></span>`);
    case 'number':
      return wrap(`<input class="num-input" type="number" step="${item.step || 1}"${item.min != null ? ` min="${item.min}"` : ''} value="${esc(v)}" ${attrs}>`);
    default:
      return wrap(`<input class="text-input" type="text" value="${esc(v ?? '')}" ${attrs}>`);
  }
}

/**
 * 이 기기 저장(localStorage) 설정 — 후원·구독 알림, 썸네일 미리보기. Rust 설정 백업에는 없어 내보내기·가져오기에서 빠졌다.
 * 내보낸 JSON 에 `local` 로 싣고(Rust 는 모르는 키를 무시한다), 가져올 때 되살린다. 순수 함수(JSON 문자열 → 문자열).
 */
export function withLocalSettings(json, local = { streamAlerts: streamAlertsEnabled(), thumbPreview: thumbPreviewEnabled() }) {
  try {
    const v = JSON.parse(json);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return json;
    v.local = { ...local };
    return JSON.stringify(v, null, 2);
  } catch { return json; }
}
function applyLocalSettings(text) {
  let local = null;
  try { local = JSON.parse(text)?.local; } catch { return; }
  if (!local || typeof local !== 'object') return;
  if (typeof local.streamAlerts === 'boolean') setStreamAlertsEnabled(local.streamAlerts);
  if (typeof local.thumbPreview === 'boolean') setThumbPreviewEnabled(local.thumbPreview);
}

/** 채널별 알림 세 가지 — [키, 이름]. channel.js editNotify 와 같은 키. */
export const CHANNEL_NOTIFY_KEYS = [['notifyOnLive', '방송 시작'], ['notifyOnCategoryChange', '카테고리 변경'], ['notifyOnTitleChange', '제목 변경']];

/**
 * 기본(셋 다 켬)과 다르게 정한 채널만 — [[채널 ID, 설정]] 이름 순. 셋 다 켠 줄은 저장돼 있어도 기본과 같아 뺀다. 순수 함수.
 * @param {Record<string, {channelName?: string, notifyOnLive?: boolean, notifyOnCategoryChange?: boolean, notifyOnTitleChange?: boolean}>} all
 */
export function customChannelNotifications(all) {
  return Object.entries(all || {})
    .filter(([, v]) => v && typeof v === 'object' && CHANNEL_NOTIFY_KEYS.some(([k]) => v[k] === false))
    .sort((a, b) => String(a[1].channelName || a[0]).localeCompare(String(b[1].channelName || b[0]), 'ko'));
}

// 설정 화면의 메서드 묶음(settings-*.js)이 함께 쓰는 표·함수.
export {
  radioTabIndex, APPEARANCE_SETTLE_MS, LATENCY_KNOBS, GROUPS, AUTO_CHECK, AUTO_INSTALL, NETWORK_PRESETS, netPresetHelp,
  CHAT_TOGGLES, CHAT_AVATAR_MODES, MERGED_CHAT_STYLES, DONATION_LIST_MODES, itemHtml, applyLocalSettings,
};
