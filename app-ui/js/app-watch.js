// CView 메인 — 라이브 단독 보기·채널 열기·둘러본 채널·멀티라이브 추가(app.js 에서 나눔, 2026-12-08).
import { api } from './api.js';
import { toast } from './dom.js';
import { noteConnectorLimit } from './live-connector.js';
import { layoutSettled } from './ml-motion.js';
import { saveWorkspace } from './workspace.js';
import { setMenuHidden } from './background-saver.js';
import { pages, viewer, AUX } from './app-state.js';
import { sidebar, refreshSidebarList } from './app-sidebar.js';
import { mlAudioSuspended, setMultiLiveParked, clearAudioOwner } from './app-audio.js';
import { current, navigate, navSeq, currentParams, goBack } from './app-nav.js';
import { friendlyError } from './cards.js';

// ── 라이브 ↔ 멀티라이브 연동 (원본 시청/멀티 허브 모드) ──────────────
// - 멀티라이브에 있는 채널을 라이브로 보면 같은 세션(플레이어·채팅 소켓)을 무대에 올린다 — 다시 연결 없음.
//   무대가 있는 동안 매니저가 나머지 패인의 로딩을 멈추고, 멀티라이브로 돌아가면 배치 그대로 되살린다.
// - 멀티라이브에 없는 채널을 라이브 시청 화면(별도 플레이어)으로 보는 동안 멀티라이브 패인은 접어 둔다
//   (일시정지 → 2.5초 뒤 로딩 정지). 같은 채널이 두 곳에서 동시에 재생되지 않는다.
const isWatching = () => Boolean(pages.multilive && pages.multilive.watchSlot != null);

function multiLiveSessionFor(channelId) {
  return (pages.multilive.state.sessions || []).find((x) => x.channelId === channelId && x.slot != null) || null;
}
// 채널을 무대에 올리는 중(openChannel·enterWatch) — 그 사이 오는 상태 알림이 화면을 멀티라이브로 끌고 가지 않게.
let pendingWatch = 0;
let sideRefreshQueued = false;
/** @returns {Promise<boolean>} 사용자가 그사이 다른 화면으로 옮겨 라이브로 가지 않았으면 false(감사 AK) */
async function enterWatch(sessionId, { push = true, nav = navSeq } = {}) {
  // (감사 AK) 화면 이동 순번 — 첫 await 전에 잡는다(openChannelWatch 는 패인 추가 전에 잡은 값을 넘긴다). 늦은 응답이 그사이
  //   다른 화면(설정 등)으로 옮긴 사용자를 라이브로 끌고 갔다. 옮겼으면 무대 상태(render)만 반영하고 저장·이동은 하지 않는다.
  openSeq++; // 칩·패인으로 무대를 바꿔도 아직 추가 중인 앞선 열기가 나중에 무대를 빼앗지 않게
  pendingWatch++;
  // [43차] 이미 라이브 단독 보기 화면인가(머리줄 칩으로 채널만 바꿈) — 그때는 화면 이동(navigate)을 다시 돌지 않는다.
  const onStage = current === 'live' && !viewer.isPlaying && isWatching() && !pages.multilive.root.hidden;
  try {
    if (viewer.isPlaying) await viewer.close({ silent: true });
    try {
      pages.multilive.render(await api.multiLiveWatch(sessionId));
    } catch (e) { toast(friendlyError(e)); return; }
    syncLiveIndicators();
    if (nav !== navSeq) return false; // (감사 AK)
    // [43차] 칩으로 채널만 바꾼 경우 — 같은 화면을 다시 여는 navigate 는 멀티라이브 show()(상태·설정 IPC 두 번 + render 한 번 더 +
    //   무대 크기 보고), 사이드바 목록 다시 그리기·최근 채널 조회, 세그먼트 판 재기, 숨김 정리를 패인 전환 프레임 바로 뒤(0~1초,
    //   릴리스 실측 긴 프레임 88%)에 다시 돌렸다. 화면·소리 주인·가림 상태는 그대로라 할 일은 작업 공간 저장(보는 채널)과 사이드바
    //   최근 목록뿐이다 — 목록은 전환 모션이 끝난 뒤에 고친다. 연달아 바꾸면 끝 신호 하나에 몇 번씩 다시 읽었다(감사 0303-P05) —
    //   기다리는 갱신이 있으면 더 걸지 않는다.
    if (onStage && current === 'live' && isWatching() && !viewer.isPlaying) {
      saveWorkspace('live', currentParams, pages.multilive.watch?.session?.channelId || null);
      if (!sideRefreshQueued) {
        sideRefreshQueued = true;
        layoutSettled().then(() => { sideRefreshQueued = false; if (current === 'live') refreshSidebarList(); });
      }
      return true;
    }
    await navigate('live', {}, { push });
    return true;
  } finally { pendingWatch--; syncLiveIndicators(); }
}
async function exitWatch() {
  try { pages.multilive.render(await api.multiLiveWatch(null)); } catch { /* 앱 밖 */ }
  syncLiveIndicators();
}
/** 전체 화면 요소가 숨은 화면(roots 중 hidden) 안에 있으면 전체 화면을 끝낸다. 끝냈으면 true. */
function exitHiddenFullscreen(roots, doc = document) {
  const fs = doc.fullscreenElement;
  if (!fs || !doc.exitFullscreen) return false;
  if (!roots.some((r) => r && r.hidden && (r === fs || r.contains(fs)))) return false;
  doc.exitFullscreen().catch(() => {});
  return true;
}
/** 라이브 메뉴인데 목록(LivePage) 대신 무대·예전 시청 화면이 보이는 중 — 숨은 목록은 새로 불러오지 않는다. */
function liveListHidden() {
  return current === 'live' && Boolean((viewer && viewer.isPlaying) || isWatching());
}
/** 라이브 메뉴 단독 보기가 앞에 떠 있으면 그 도구(ml-watch.js) — 메뉴 동작·단축키가 예전 시청 화면 대신 이리로 간다. */
function activeWatch() {
  return current === 'live' && !viewer.isOpen && isWatching() ? pages.multilive.watch : null;
}

// 단독 보기를 닫은 뒤 보던 화면으로 돌아갈지 — 멀티라이브 상태 알림(남은 패인이 있으면 멀티라이브로)보다 먼저 본다.
let watchCloseBack = false;

/**
 * 단독 보기 닫기(닫기 단추·Esc·⌘W) — 예전 시청 화면처럼 보던 화면(인기·카테고리 등)으로 돌아간다.
 * 둘러보다 연 채널은 멀티라이브에서도 뺀다. 멀티라이브에 넣어 둔 채널은 닫기 단추면 빼고,
 * Esc·⌘W 면 그대로 두고 멀티라이브 보기로 간다(배치를 잃지 않게). 닫기 단추는 머리줄에 남은 채널이 있으면 그리로.
 */
async function closeWatch({ remove = false, undo = true } = {}) {
  const id = pages.multilive.state.watchId;
  if (!id) return;
  const transient = browsedWatch.has(id);
  // 멀티라이브로 돌아갈 때는 기록을 쌓지 않는다 — 두 보기는 한 메뉴다(switchLiveMode). 예전엔 멀티라이브 패인을 크게 본 뒤
  // Esc 로 돌아오면 열지 않은 '라이브' 목록이 뒤로 가기 기록에 남아 ⌘[ 가 그 목록으로 갔다.
  if (!transient && !remove) { await navigate('multilive', {}, { push: false }); return; }
  // 닫는 중에 또 누르면(× 연타) 되돌리기 알림이 둘 생긴다 — closeSession 과 같은 목록으로 막는다.
  const closing = (pages.multilive.closingIds ||= new Set());
  if (closing.has(id)) return;
  // 닫기 단추 — 머리줄에 다른 채널이 남아 있으면 탭을 닫듯 옆 채널로 바꿔 보고 라이브 화면에 머문다.
  // 옆 채널을 먼저 무대에 올리고 뺀다(무대가 비는 순간 멀티라이브로 끌려가지 않게).
  if (remove) {
    const list = (pages.multilive.state.sessions || []).filter((x) => x.slot != null);
    const at = list.findIndex((x) => x.id === id);
    const next = list[at + 1] || list[at - 1];
    if (at >= 0 && next) {
      const gone = list[at];
      const gen = pages.multilive.closeGen || 0;
      closing.add(id);
      try {
        await enterWatch(next.id, { push: false });
        // [88차] 다른 칩을 닫을 때처럼 되돌릴 수 있게 — 보던 채널만 알림 없이 닫혔다. 되돌려도 지금 보는 채널은 그대로 두고 칩만 돌아온다.
        // 새 창으로 옮긴 것(undo: false)은 닫은 게 아니다 — 되돌리면 같은 방송이 두 창에서 재생된다.
        if (await pages.multilive.tryRender(api.multiLiveRemove(id)) && undo && gone.channelId) {
          toast(`${gone.channelName || '채널'}을(를) 닫았습니다`, 5000, { label: '되돌리기', run: () => pages.multilive.undoClose(gone, { live: true, gen, transient }) });
        }
      } finally { closing.delete(id); browsedWatch.delete(id); } // 뺀 뒤에 지운다 — 먼저 지우면 빼기 전 그리기가 '직접 넣은 채널'로 보고 지난 구성을 덮었다
      return;
    }
  }
  browsedWatch.delete(id);
  watchCloseBack = transient;
  // [54차] 닫기를 시작한 무대 순번 — 제거 응답을 기다리는 사이 칩으로 다른 채널을 무대에 올렸으면(enterWatch 가 openSeq 를 올린다)
  //   늦게 끝난 이 닫기가 새 무대를 해제하고 뒤로 가지 않게 한다(감사 1214 CORRECTNESS01).
  const seq = openSeq;
  await pages.multilive.run(api.multiLiveRemove(id));
  if (seq !== openSeq) { watchCloseBack = false; return; }
  // 매니저는 지운 세션을 무대로 기억한 채 남는다 — 그대로 두면 다음 패인 선택이 그 패인을 무대로 올렸다.
  await exitWatch();
  // 상태 알림이 오지 않았거나 늦으면 여기서 마무리한다.
  setTimeout(() => {
    if (!watchCloseBack) return;
    watchCloseBack = false;
    if (current === 'live' && !viewer.isPlaying && !isWatching()) goBack();
  }, 300);
}
/**
 * 사이드바 라이브 메뉴 — 단독 재생 중이면 점, 멀티라이브 패인이 있으면 그 수.
 * 둘러보다 연 채널(임시 보기)은 멀티라이브에 넣은 패인이 아니라 세지 않는다.
 */
function syncLiveIndicators() {
  const playing = Boolean(viewer && viewer.isPlaying) || isWatching();
  const sessions = (pages.multilive && pages.multilive.state.sessions) || [];
  const count = sessions.filter((x) => !browsedWatch.has(x.id)).length;
  sidebar.setPlaying('live', playing);
  if (pendingWatch) return; // 여는 중 — 막 넣은 패인이 임시 보기로 정해지기 전에 숫자가 튀지 않게(끝나면 다시 맞춘다)
  sidebar.setBadge('live', count);
  sidebar.setNavLabel('live', playing || count ? ['라이브', playing && '재생 중', count && `멀티라이브 ${count}개`].filter(Boolean).join(', ') : '');
}

function onViewerClosed() {
  if (AUX === 'player') { api.windowCloseSelf().catch(() => {}); return; }
  syncLiveIndicators();
  setMenuHidden(viewer.player.iframe, false);
  mlAudioSuspended(false);
  clearAudioOwner();
  setMultiLiveParked(false);
  if (current === 'live') goBack();
}

/**
 * 다른 메뉴(홈·팔로잉·인기·검색·카테고리·사이드바·팔레트·채널 화면…)에서 라이브를 재생 — 늘 멀티라이브의
 * 라이브 단독 보기(머리줄 채널 고르기·오른쪽 채팅)로 연다. 예전 시청 화면은 보조 플레이어 창과 라이브 단독 보기가
 * 가득 찼을 때만 쓴다.
 * 재생으로 들어온 채널은 "둘러본 채널"(browsedWatch) — 머리줄 채널 고르기에 차례로 쌓여 다시 연결 없이 바꿔 본다.
 * 라이브 단독 보기 상한이 차면 가장 오래전에 둘러본 채널부터 바꿔 낀다(예전엔 하나만 두고 다음 재생이 늘 바꿔 껴서
 * 머리줄에 채널이 하나만 남았다). 멀티라이브에 직접 추가하거나 멀티라이브 화면으로 가면 남긴다(사이드바 수에 센다).
 */
const browsedWatch = new Map(); // 세션 id → 채널 id, 연 차례
const browsingChannels = new Set(); // 둘러보려고 넣는 중인 채널 id — 넣은 직후 그리기에서 '직접 넣음'으로 보이지 않게
/**
 * 둘러본 채널을 되돌려 열 때 — 새 세션도 둘러본 채널로 적는다. 적지 않으면 '직접 넣은 채널'이 되어 저장된 지난 구성을 이 채널
 * 하나로 덮고, 사이드바 개수에도 셌다.
 */
async function readdBrowsed(channelId, add) {
  browsingChannels.add(channelId);
  try {
    const ok = await add();
    const s = ok && multiLiveSessionFor(channelId);
    if (s) browsedWatch.set(s.id, channelId);
    return ok;
  } finally { browsingChannels.delete(channelId); syncLiveIndicators(); }
}
function keepTransient(channelId = null) {
  let changed = false;
  for (const [id, ch] of browsedWatch) {
    if (channelId && ch !== channelId) continue;
    browsedWatch.delete(id);
    changed = true;
  }
  if (changed) syncLiveIndicators();
}
/** 자리를 내줄 둘러본 채널 — 가장 오래전에 연 것, 되도록 지금 보는 채널은 빼고. */
function oldestBrowsed() {
  const st = pages.multilive.state;
  const live = new Set((st.sessions || []).map((x) => x.id));
  for (const id of [...browsedWatch.keys()]) if (!live.has(id)) browsedWatch.delete(id);
  const ids = [...browsedWatch.keys()];
  return ids.find((id) => id !== st.watchId) || ids[0] || null;
}
async function openChannel(channelId) {
  // 채팅·멀티채팅·통계 창의 '방송 보기'는 플레이어 창으로 — 예전엔 그 창 안에서 재생해 메인 창 채팅 세션(main)을
  // 가져갔고, 창을 닫아도 재생·시청 기록·채팅 연결이 남았다(채팅 창 '▶ 영상 보기'와 같게).
  if (AUX && AUX !== 'player') {
    await api.windowOpen('player', { channelId }).catch((er) => toast(friendlyError(er)));
    return;
  }
  if (AUX || !pages.multilive) {
    await openInViewer(channelId, { ad: true });
    return;
  }
  // 같은 채널을 여는 중이면 그 열기를 기다린다 — 예전엔 카드를 두 번 누르면(더블클릭) 둘째 열기가 '이미 추가하는 중'으로
  // 실패하면서 순번만 올려, 첫 열기가 끝나도 무대에 올리지 않았다(채널은 숨은 채 추가되고, 첫 패인이면 화면 밖에서 소리가 났다).
  const inflight = openingChannels.get(channelId);
  if (inflight) { await inflight; return; }
  pendingWatch++;
  const seq = ++openSeq;
  const run = (async () => {
    try { await openChannelWatch(channelId, seq); } finally { pendingWatch--; syncLiveIndicators(); }
  })();
  openingChannels.set(channelId, run);
  try { await run; } finally { if (openingChannels.get(channelId) === run) openingChannels.delete(channelId); }
}
/** 지금 열고 있는 채널 → 그 열기(같은 채널을 거듭 누르면 같은 열기를 기다린다). */
const openingChannels = new Map();
// 가장 나중에 누른 열기만 무대에 올린다 — 예전엔 A(상세가 느림)를 누르고 곧 B 를 누르면 B 가 먼저 오른 뒤 늦게 끝난
// A 가 무대를 빼앗고, 둘 다 프리롤 광고를 틀었다. 늦은 A 는 둘러본 채널로만 남는다(상한이 차면 먼저 빠짐).
let openSeq = 0;
async function openChannelWatch(channelId, seq = openSeq) {
  // (감사 AK) 첫 await(패인 추가) 전에 화면 이동 순번을 잡아 enterWatch 에 넘긴다 — 추가가 늦는 사이 다른 화면으로 옮겼으면 끌고 가지 않는다.
  const nav = navSeq;
  // 이미 멀티라이브에 있는 채널 — 같은 플레이어를 라이브 무대로(원본 commitExistingWatch).
  const existing = multiLiveSessionFor(channelId);
  if (existing) { await enterWatch(existing.id, { nav }); return; }
  // 새로 여는 방송 — 치트키가 없으면 치지직처럼 프리롤 광고를 그 영상 영역 안에서 먼저 본다(무대에 올린 뒤).
  noteConnectorLimit();
  const st = pages.multilive.state;
  // 라이브 단독 보기 상한 — 멀티라이브 상한과 따로다(지금 보기가 멀티라이브여도 라이브로 여는 추가는 이쪽).
  let replace = null;
  if ((st.canAddLive ?? st.canAdd) === false) {
    // 가득 참 — 가장 오래전에 둘러본 채널과 바꾼다, 없으면(모두 직접 넣은 채널) 예전 시청 화면으로. 빼기는 새 채널이
    // 실제로 들어선 뒤 Rust 가 한다 — 예전엔 먼저 빼고 넣어, 새 채널이 꺼졌거나 상세가 늦거나 연결이 끊기면 보던
    // 방송(무대)만 사라졌다.
    replace = oldestBrowsed();
    if (!replace) { await openInViewer(channelId, { ad: true }); return; }
  }
  browsingChannels.add(channelId);
  let s;
  try {
    await pages.multilive.add(channelId, { quiet: true, live: true, ad: false, replace });
    s = multiLiveSessionFor(channelId);
    if (s) {
      browsedWatch.set(s.id, channelId);
      if (replace) browsedWatch.delete(replace);
    }
  } finally { browsingChannels.delete(channelId); }
  if (!s) return; // 추가 실패 — run 이 이미 알렸다
  if (seq !== openSeq) return; // 그새 다른 채널을 눌렀다
  if ((await enterWatch(s.id, { nav })) === false) return; // (감사 AK) 다른 화면으로 옮겼다 — 무대 밖에서 프리롤을 틀지 않는다
  // 무대에 올리는 동안 다른 채널을 눌렀으면 광고를 틀지 않는다 — 예전엔 검사가 enterWatch 앞에만 있어,
  // 늦은 A 가 무대 밖에서 프리롤을 틀어 B 의 광고와 겹쳤다. (enterWatch 가 한 번 올린다.)
  if (openSeq !== seq + 1) return;
  pages.multilive.playPaneAd(channelId);
  // 광고 소리는 광고가 따로 다룬다 — 패인 소리 배율만 0 으로 둔다(그새 다른 채널을 눌렀으면 위에서 끝났다).
  await applyStartMuted();
}

/**
 * 설정 '음소거로 시작' — 새로 연 방송의 무대 패인을 소리 0 으로 둔다(소리 단추·M 으로 바로 켠다). 예전엔 예전 시청
 * 화면(viewer.js)만 이 설정을 읽어, 보통 경로(멀티라이브 단독 보기)로 연 방송은 켜 둬도 소리가 났다.
 */
async function applyStartMuted() {
  // 설정을 받는 사이 다른 패인이 무대에 오르면 그 패인은 건드리지 않는다(그 패인의 열기가 따로 정한다, 40차 T-P11).
  const pane = pages.multilive.watch?.pane;
  let on = false;
  try { on = Boolean((await api.settingsGet())?.player?.startMuted); } catch { return; }
  const c = on && pane && pages.multilive.watch?.pane === pane ? pane.controls : null;
  if (!c || c.gain === 0) return;
  c.lastGain = c.gain;
  c.range.value = '0';
  c.setGain(0);
}

/** 예전 시청 화면으로 — 보조 플레이어 창, 멀티라이브가 가득 찼을 때. */
async function openInViewer(channelId, { ad = false } = {}) {
  if (isWatching()) await exitWatch();
  let player = null;
  try {
    player = (await api.settingsGet()).player;
  } catch { /* 기본값 */ }
  viewer.open(channelId, player);
  syncLiveIndicators();
  clearAudioOwner();
  // 새로 여는 방송의 프리롤은 시청 화면 영상 영역 안에만 — 끝날 때까지 기다리지 않는다.
  if (ad) viewer.playAd(channelId);
  await navigate('live');
}

/**
 * 채널 추가 사이드바의 줄(썸네일·이름) — 멀티라이브 패인으로 넣어 같은 화면의 라이브 단독 보기로 올린다.
 * openChannel 은 멀티라이브에 없는 채널을 예전 시청 화면으로 열어 머리줄·채팅 배치가 통째로 바뀌었다.
 * 자리가 없을 때만 예전 시청 화면으로 연다.
 */
async function watchFromDrawer(channelId) {
  await openChannel(channelId);
}

/**
 * 카드·시청 화면·채널 추가 사이드바의 "멀티라이브에 추가" — 멀티라이브 화면으로 옮겨 패인을 띄우고 선택한다.
 * 선택은 포커스 메인으로 올리므로 마지막 배치(포커스면 그 메인 자리)로 재생되고, 소리·채팅이 이 채널로 따라온다.
 * quiet — 사이드바처럼 줄에 진행 표시가 따로 있으면 '추가하는 중' 안내를 띄우지 않는다.
 * preserveFocus — 지금 메인·채팅·소리를 그대로 두고 서브 칸에만 넣는다(포커스 정보 칸의 추천).
 * replace — 가득 찼을 때 이 세션과 바꾼다. 그사이 그 세션이 닫혔으면 아무것도 바꾸지 않는다.
 */
async function addToMultiLive(channelId, { quiet = false, preserveFocus = false, replace = null } = {}) {
  keepTransient(channelId); // 직접 넣은 채널은 다음 재생 때 빼지 않는다
  // 라이브 시청 화면의 채널이면 넘겨준다 — 시청 화면을 닫고(같은 채널 두 번 재생 없음) 볼륨을 이어받아 선택 패인으로.
  const handoff = viewer.isPlaying && viewer.channelId === channelId;
  const muted = handoff && Boolean(viewer.sessionMuted);
  if (handoff) {
    // 패인은 설정의 볼륨을 기본으로 튼다 — 시청 화면 볼륨을 먼저 저장해 같은 크기로 이어받는다.
    // (예전엔 이 값을 패인 배율에도 넣어 볼륨이 제곱으로 줄었다: 30% → 9%.)
    await api.playerSetVolume(Number(viewer.volume.value) / 100).catch(() => {});
    await viewer.close({ silent: true });
  }
  if (current !== 'multilive') await navigate('multilive');
  // (감사 AE) 추가와 선택을 한 번에(select) — 따로 고르면 추가 응답의 render 가 옛 선택으로 한 번 그린 뒤 다시 골랐다.
  //   이미 있던 채널의 메인 승격은 아래 notMain 검사가 그대로 맡는다.
  await pages.multilive.add(channelId, { quiet, select: !preserveFocus, replace, strict: Boolean(replace) });
  const s = multiLiveSessionFor(channelId);
  if (!s) return;
  // 포커스 배치면 메인으로도 올린다 — 이미 있던 채널은 Rust 가 선택만 해(올리지 않음) 선택 id 가 같아 건너뛰었고,
  // 소리·채팅은 옮겨 가는데 작은 서브 칸에 남았다(새 채널의 '+' 는 메인으로 올라간다).
  const st = pages.multilive.state || {};
  const keepMain = pages.multilive.keepsMain(); // 메인을 고정했으면 올리지 않는다
  const notMain = !keepMain && st.layout === 'focus' && st.focusMainId && st.focusMainId !== s.id;
  if (!preserveFocus && (s.id !== st.selectedId || notMain)) await pages.multilive.run(api.multiLiveSelect(s.id, keepMain));
  const pane = pages.multilive.panes.get(s.slot);
  // 음소거였으면 패인도 끈 채로(소리 버튼을 누르면 원래 크기로).
  if (pane && muted) {
    pane.controls.lastGain = 1;
    pane.controls.range.value = '0';
    pane.controls.setGain(0);
  }
  syncLiveIndicators();
}

/** 여러 채널을 멀티라이브로 차례로 연다(NAV-05 스마트 큐·사이드바 빠른 동작). */
async function queueMulti(channelIds) {
  if (!channelIds.length) return;
  if (current !== 'multilive') await navigate('multilive');
  // 이미 연 채널은 건너뛰고, 자리가 차면 멈춰 한 번만 알린다 — 예전엔 두 채널이 열린 채 '멀티라이브 4채널'을 누르면
  // 넘치는 채널마다 '최대 시청 수' 알림이 뜨고 열리지도 않을 채널의 광고 준비까지 했다.
  const open = () => new Set((pages.multilive.state?.sessions || []).map((x) => x.channelId));
  const todo = channelIds.filter((id) => !open().has(id));
  let skipped = 0;
  for (const [i, id] of todo.entries()) {
    if (pages.multilive.state && pages.multilive.state.canAdd === false) { skipped = todo.length - i; break; }
    try { await pages.multilive.add(id); } catch { /* 한도 초과 등은 add 가 알린다 */ }
  }
  if (skipped) toast(`멀티라이브 자리가 차서 ${skipped}개 채널은 넣지 못했습니다`, 2600);
}

/** 멀티라이브 상태 알림(app.js main)이 단독 보기 닫기 뒤 돌아가기를 마쳤다. */
function setWatchCloseBack(v) { watchCloseBack = v; }

export {
  isWatching,
  pendingWatch,
  enterWatch,
  exitWatch,
  exitHiddenFullscreen,
  liveListHidden,
  activeWatch,
  watchCloseBack,
  closeWatch,
  syncLiveIndicators,
  onViewerClosed,
  browsedWatch,
  browsingChannels,
  readdBrowsed,
  keepTransient,
  openChannel,
  watchFromDrawer,
  addToMultiLive,
  queueMulti,
  setWatchCloseBack,
};
