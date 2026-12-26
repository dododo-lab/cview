// 설정값 → 화면 동작. 원본 설정의 효과를 웹 화면에 반영한다.
// DSN-02 모션 등급, DSN-03 콤팩트, PLY-16 후원 알림 위치·크기, PLY-19 백그라운드 재생, SYS-15 자동 새로고침 주기.
import { api, listen, Events } from './api.js';
import { setImageZoom } from './dom.js';
import { syncTheme } from './theme.js';
import { applyDataSaverSetting, dataSaverActive, onDataSaver } from './data-saver.js';
import { motionReduced } from './motion.js';
import { visibleInterval } from './visible-interval.js';

/**
 * '유효 모션 바뀜' 알림 — 앱 설정 '절약'(data-motion=reduced) 또는 시스템 '동작 줄이기'가 켜지고 꺼질 때
 * `window` 에 `cview:motion-changed` CustomEvent(detail { reduced: boolean })를 한 번 보낸다(값이 그대로면 보내지 않는다).
 * 진행 중인 WAAPI·rAF·타이머 모션(사이드바 전환·패인 이동 등)은 시작할 때만 줄이기를 봐서 도중에 바꾸면 끝까지 갔다(41차 M-12·M-21).
 * 쓰는 법: `window.addEventListener('cview:motion-changed', (e) => { if (e.detail.reduced) anim.finish(); })`
 */
export const MOTION_CHANGED = 'cview:motion-changed';
let lastReduced = Boolean(motionReduced());
function emitMotionChange() {
  const reduced = Boolean(motionReduced());
  if (reduced === lastReduced) return;
  lastReduced = reduced;
  window.dispatchEvent(new CustomEvent(MOTION_CHANGED, { detail: { reduced } }));
}
try {
  window.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener?.('change', emitMotionChange);
} catch { /* matchMedia 없음 — 앱 설정 변경만 알린다 */ }

let settings = null;
/** @type {{ dispose(): void } | null} */
let refreshTimer = null;
/** [54차 D] '목록 자동 새로고침'이 켜져 있는가(설정을 아직 못 읽었으면 켜짐) — 사이드바 팔로잉 주기·채널 상세 폴러도 따른다(WCAG 2.2.2). */
export function autoRefreshOn() {
  return !settings || !settings.general || settings.general.autoRefreshEnabled !== false;
}
// 창이 가려져 멈춘 시청 화면 방송 — { channelId, viewer 재생 순번(startToken) }. 그 방송 그대로일 때만 돌아와 이어 본다(39차 C02).
let pausedByBackground = null;

/** 알림 위치·크기 CSS 변수 — 순수 계산(테스트 가능). */
export function alertVars(player = {}) {
  const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  return {
    '--alert-x': String(clamp(player.streamAlertAnchorX, 0.05, 0.95, 0.5)),
    '--alert-y': String(clamp(player.streamAlertAnchorY, 0, 0.95, 0.08)),
    '--alert-scale': String(clamp(player.streamAlertScale, 0.5, 2, 1)),
  };
}

function apply(s, ctx) {
  settings = s;
  applyDataSaverSetting(s.general, s.player);
  const root = document.documentElement;
  const a = s.appearance || {};
  root.classList.toggle('compact', Boolean(a.compactMode));
  // 같은 모드면 루트 속성을 다시 쓰지 않는다 — 같은 값 대입도 속성 관찰자(index.html 모드 CSS)를 깨웠다(40차 T-R35)
  const motion = a.motionQuality || 'balanced';
  if (root.dataset.motion !== motion) root.dataset.motion = motion;
  try { if (localStorage.getItem('cview.motion') !== root.dataset.motion) localStorage.setItem('cview.motion', root.dataset.motion); } catch { /* 저장 불가 — 다음 시작은 설정을 받은 뒤 맞춘다 */ }
  // 화면 크기 — 웹뷰 확대는 Rust 가 건다(ui_zoom_sync·설정 저장). 여기선 썸네일 단계를 고를 배율만 알린다.
  setImageZoom(Number(a.uiScale) || 1);
  // CSS 도 배율을 안다 — macOS 신호등은 확대와 상관없이 물리 위치에 고정이라 줄이면 접힌 사이드바 밖으로 나왔다(app.css, 감사 UX-H02).
  const scale = String(Number(a.uiScale) || 1);
  if (root.style.getPropertyValue('--ui-scale') !== scale) root.style.setProperty('--ui-scale', scale); // 같으면 쓰지 않는다(스타일 다시 계산)
  // 투명도 (SYS-22) — 시스템이면 macOS "투명도 줄이기"를 따른다.
  const transparency = a.transparencyMode || 'system';
  const transparencyChanged = root.dataset.transparency !== transparency;
  if (transparencyChanged) root.dataset.transparency = transparency;
  // 지금 모드가 아닌 CSS 모드 묶음을 바로 끄고 켠다(index.html) — 관찰자는 이 작업이 끝난 뒤에야 돌아 같은 작업 안의 계산이 낡은 규칙을 본다.
  window.__cviewSyncModeCss?.();
  // [55차 D] 홈 추천 빛 상자처럼 투명도에 따라 만들고 말고를 정하는 쪽이 다시 맞추게 알린다
  if (transparencyChanged) window.dispatchEvent(new Event('cview:transparency-changed'));
  // 모드 CSS 묶음까지 맞춘 뒤 알린다 — 듣는 쪽이 새 규칙 아래에서 정리하게(값이 그대로면 보내지 않는다)
  emitMotionChange();
  for (const [k, v] of Object.entries(alertVars(s.player || {}))) root.style.setProperty(k, v);
  scheduleRefresh(ctx);
}

function scheduleRefresh(ctx) {
  refreshTimer?.dispose();
  refreshTimer = null;
  const g = (settings && settings.general) || {};
  if (!g.autoRefreshEnabled) return;
  // 데이터 절약 중엔 최소 3분 — 핫스팟에서 목록 전체(여러 쪽 + 채널 상세)를 1분마다 받았다.
  const sec = Math.min(600, Math.max(dataSaverActive() ? 180 : 30, Number(g.autoRefreshInterval) || 60));
  // [1.0] 창이 숨은 동안은 타이머도 거둔다(visible-interval.js) — 예전엔 숨은 내내 깨어나 '보이지 않음'을 보고 돌아갔다.
  //   다시 보이면 남은 시간만 기다린다(keepDue) — 주기를 처음부터 다시 세면 창을 자주 가리는 동안 한 번도 새로 받지 않았다.
  refreshTimer = visibleInterval(() => {
    if (!navigator.onLine) return;
    ctx.refreshCurrent();
  }, sec * 1000, { keepDue: true, owner: import.meta.url });
}

/**
 * @param {{ viewer: import('./viewer.js').Viewer, refreshCurrent: () => void }} ctx
 */
export async function installPrefsEffects(ctx) {
  // 데이터 절약이 켜지고 꺼지면 자동 새로고침 주기를 다시 건다.
  onDataSaver(() => scheduleRefresh(ctx));
  // [42차 C-0120-01] 바뀜 구독을 먼저 걸고 첫 조회를 한다 — 예전엔 첫 settingsGet 응답 뒤에 구독해, 그 사이 다른 창에서 '절약'·투명도를
  //   바꾸면 이 창(보조 창)은 알림을 놓치고 옛 스냅샷으로 모션을 돌렸다. 조회 중 온 값은 모아 두었다가 응답에 덮어 적용한다.
  let late = null; // 첫 조회가 끝나기 전에 온 { appearance?, player?, general? }
  let initial = true;
  // 다른 창·메뉴(⌘= ⌘- ⌘0)·가져오기·초기화로 외관이 바뀌면 모든 창에 온다 — 썸네일 배율·모션 등급을 맞춘다.
  const subs = [listen(Events.appearanceChanged, (appearance) => {
    if (!appearance || typeof appearance !== 'object') return;
    // 테마도 — 메뉴 막대 팝오버·다른 창에서 바꾸거나 가져오기·초기화하면 이 창 화면은 예전 테마로 남았다.
    syncTheme(appearance.theme);
    if (initial) { (late ??= {}).appearance = appearance; return; }
    apply({ ...(settings || {}), appearance }, ctx);
  })];
  // 재생·일반 설정 — 다른 창(메인 창 설정·가져오기·초기화·메뉴 막대)에서 바꾸면 이 창도 따른다. 예전엔 연 때 읽은 값을 계속 써서
  // 플레이어 창이 '백그라운드 재생' 끔·후원 알림 위치·자동 새로고침 간격을 따르지 않았다.
  for (const [ev, key] of [[Events.playerChanged, 'player'], [Events.generalChanged, 'general']]) {
    subs.push(listen(ev, (v) => {
      if (!v || typeof v !== 'object') return;
      if (initial) { (late ??= {})[key] = v; return; }
      if (!settings) return;
      apply({ ...settings, [key]: v }, ctx);
      // 이미 가려진 창이면 지금 상태에 맞춘다 — visibilitychange 는 다시 오지 않아, 가려진 플레이어 창이 '백그라운드 재생'
      // 끔을 받고도 다음에 보였다 가려질 때까지 계속 재생했다.
      if (key === 'player' && document.visibilityState === 'hidden') onVisibility();
    }));
  }
  try { await Promise.all(subs); } catch { /* 구독 실패 — 첫 조회 값으로라도 맞춘다 */ }
  try {
    const s = await api.settingsGet();
    initial = false;
    apply(late ? { ...s, ...late } : s, ctx);
  } catch { initial = false; if (late && late.appearance) apply({ ...late }, ctx); /* 앱 밖 */ }
  late = null;
  // 창이 뜰 때 저장된 화면 크기 — Rust 가 창을 만들자마자 걸어 둔다. 여기서는 웹뷰가 문서를 바꾸며 확대를 잃은 경우의 보조.
  if (window.__TAURI__) api.uiZoomSync().catch(() => {});
  window.addEventListener('cview:settings-changed', (e) => {
    if (e.detail && e.detail.settings) apply(e.detail.settings, ctx);
  });
  // 백그라운드 재생 끄기 — 창이 가려지거나 최소화되면 단독 시청을 멈췄다가 돌아오면 이어서 (PLY-19).
  // 지금 라이브 시청의 기본 경로는 멀티라이브 단독 보기(무대 패인)다 — 예전엔 옛 시청 화면(ctx.viewer)만 멈춰,
  // 설정을 꺼도 단독 보기는 가려진 창에서 계속 받고 디코드했다. 무대 패인도 같은 규칙으로 멈췄다가 이어 본다.
  // 멈춘 무대 패인 — 칸 번호와 그때의 세션. 가려진 사이 같은 칸에 다른 방송이 들어왔으면(세션이 다르면) 그 방송을 재생하지 않는다.
  // 예전엔 칸 번호만 기억해, 돌아오면 새 방송의 일시정지를 풀고 라이브 끝으로 옮겼다(39차 C02).
  let pausedWatch = null;
  document.addEventListener('visibilitychange', () => onVisibility());
  function onVisibility() {
    const keep = !settings || !settings.player || settings.player.continuePlaybackInBackground !== false;
    const ml = ctx.multilive;
    if (document.visibilityState === 'hidden') {
      const slot = ml && ml.watchSlot;
      const pane = !keep && slot != null ? ml.panes.get(slot) : null;
      const video = pane && pane.sessionId ? pane.controls?.video : null;
      if (video && !video.paused) { pane.bridge.call('pause'); pausedWatch = { slot, sessionId: pane.sessionId }; }
    } else if (pausedWatch) {
      const { slot, sessionId } = pausedWatch;
      const pane = ml && ml.panes.get(slot);
      pausedWatch = null;
      if (pane && pane.sessionId && pane.sessionId === sessionId) { pane.bridge.call('play'); pane.bridge.call('seekToLiveEdge'); }
    }
    const v = ctx.viewer;
    // 돌아올 때는 설정과 상관없이 먼저 기록을 쓴다 — 가려진 사이 '백그라운드 재생'을 켰으면 예전엔 기록을 남긴 채 지나가, 나중에 다른
    // 방송을 보다 설정을 끄고 돌아오면 옛 기록으로 그 방송을 재생·이동했다. 그 방송 그대로일 때만 이어 본다.
    if (document.visibilityState !== 'hidden' && pausedByBackground) {
      const was = pausedByBackground;
      pausedByBackground = null;
      if (v.isPlaying && v.channelId === was.channelId && v.startToken === was.startToken) {
        v.player.call('play');
        v.player.call('seekToLiveEdge');
      }
      return;
    }
    if (keep || !v.isPlaying) return;
    if (document.visibilityState === 'hidden') {
      const video = v.player.iframe.contentDocument && v.player.iframe.contentDocument.getElementById('video');
      if (video && !video.paused) { v.player.call('pause'); pausedByBackground = { channelId: v.channelId, startToken: v.startToken }; }
    }
  }
}
