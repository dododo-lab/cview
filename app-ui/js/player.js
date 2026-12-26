// hls.js 플레이어 브리지 — 원본 `HLSJSVideoView` 의 WebView 쪽 역할.
//
// - 플레이어 페이지(player/player.html, 원본 hlsjs-player.html)는 같은-출처 iframe 이다.
// - 네이티브 → JS: Rust 엔진이 `player://command` 로 보낸 호출 `{ fn, args }`(`loadSource` 등,
//   cview-player `hlsjs::JsCommand::call`)을 iframe 전역 함수로 부른다. 페이지가 `ready` 를
//   보내기 전 명령은 줄 세웠다가 순서대로 부른다(Swift `pendingSource`).
// - [CSP] 예전엔 JS 소스 문자열을 받아 `win.eval` 했다 — 메인 문서 CSP 에 `'unsafe-eval'` 이 필요했다. 지금은
//   PLAYER_COMMANDS 에 있는 이름만 부르고 모르는 이름은 거절한다(문자열 실행 경로 없음).
// - JS → 네이티브: 페이지의 `postToSwift(type, data)` 가 부모의 `__cviewPlayerBridge` 를 부르고,
//   여기서 `{ type, data }` 를 그대로 `player_message` 로 넘긴다(메시지 이름 호환).
// - 멀티라이브는 패인마다 iframe 이 하나다. 페이지가 자기 `window` 를 함께 넘기므로 그 창의 브리지로
//   보낸다. 패인 브리지는 명령 이벤트를 직접 듣지 않고(`commandEvent: null`) 화면이 슬롯별로 넣어 주며,
//   메시지는 `forward` 로 `multilive_player_message` 에 넘긴다.
import { api, Events, listenHere } from './api.js';
import { applyNowPlaying, clearNowPlaying } from './now-playing.js';

// 창(WindowProxy) → 브리지. iframe 의 contentWindow 는 문서가 바뀌어도 같은 객체다.
const bridges = new Map();
let defaultBridge = null;
// [68차] 버린 브리지의 창 — 회수한 패인(destroy 뒤 about:blank 전)이 늦게 보낸 error·metrics·surfaceFirstFrame 이 기본 브리지
//   (시청 화면)로 넘어가 시청 화면의 player_message 로 Rust 에 들어갔다. 그 창에서 온 것은 버린다.
const retired = new WeakSet();

window.__cviewPlayerBridge = (message, source) => {
  if (source && retired.has(source) && !bridges.has(source)) return;
  const bridge = (source && bridges.get(source)) || defaultBridge;
  if (bridge) bridge.onPageMessage(message);
};

// Rust 쪽이 소비하는 메시지만 IPC 로 넘긴다(진단 배치 등은 로컬에서 버린다).
// surfaceFirstFrame — 멀티라이브 무대 전환이 새 패인의 첫 장을 보고 앞 패인을 내린다(없으면 2초 타임아웃).
// watchActivity — 치지직 시청 이벤트(시청자 수·시청 기록)의 재생·일시정지 신호.
// streamEndSuspected — 라이브 끝에 멈춘 재생이 방송 종료 확인을 부탁한다(판정은 Rust 가 방송 상태로 한다).
// codecDiagnostics·hevc(세션마다 한두 번)·recovery(멈춤 복구 때만)는 디버그 로그용 — Rust 는 해석하지 않고 로그에만 남긴다.
const FORWARDED = new Set(['ready', 'playStarted', 'playbackState', 'metrics', 'fatalError', 'error', 'levels', 'surfaceFirstFrame', 'watchActivity', 'streamEndSuspected', 'codecDiagnostics', 'hevc', 'recovery', 'latencyTrace']);

// v2Event 중 폴백만 넘긴다(39차 PLAY01) — 페이지는 v1 으로 다시 싣는데, 예전엔 이 신호가 Rust 에 닿지 않아
// 엔진에 v2 설정이 남고 지연 제어가 v2 백오프 루프에 머물렀다. 탐색·경고 같은 나머지 v2Event 는 진단용이라 버린다.
function isV2Fallback(message) {
  return message.type === 'v2Event' && Boolean(message.data) && message.data.kind === 'fallback';
}

/** [47차] 디버그 로그 전환 표본(perf-collector.js)의 marks — [표본 시작 기준 ms, 이름, 걸린 ms]. 표본이 없으면 아무것도 안 한다. */
const perfMark = (name, ms = null) => {
  const p = globalThis.__cviewPerf;
  if (p && p.marks && p.marks.length < 48) p.marks.push([Math.round(performance.now() - p.markStart), name, ms == null ? null : Math.round(ms * 10) / 10]);
};

/**
 * 명령 채널(`exec`·`run`)로 부를 수 있는 플레이어 페이지(player/player-*.js) 전역 함수. Rust `JsCommand::function_name`
 * 이 내는 이름은 모두 여기 있어야 한다(cview-player `every_command_is_in_frontend_allowlist` 검사).
 * 뒤쪽 줄은 앱 JS 만 쓰는 것 — 광고 소리 막음, 화질 메뉴의 자동·수동 고르기, 패인 닫기·되돌리기의 소리·미디어 정리.
 */
export const PLAYER_COMMANDS = new Set([
  'loadSource', 'play', 'pause', 'stop', 'seek', 'setRate', 'setVolume', 'setMuted',
  'seekToLatency', 'seekToLiveEdge', 'forceLiveResync', 'seekByDriftMs', 'seekTimeshift',
  'suspendLoading', 'resumeLoading', 'getLevels', 'noteSurfaceShown',
  'setLatencyOwnedByController', 'setControllerTargetLatency', 'setLiveLatencyCorrectionEnabled',
  'setMatchWebV2Config', 'setMatchWebV2Targets', 'grantMatchWebV2Seek',
  'setAdaptiveCaps', 'setForcedHeight', 'setLockTopLevel', 'setPreferSourceQuality', 'setHevcEnabled', 'setBufferCaps',
  'setSharpPixelScaling', 'setForcedAspectRatio', 'takeScreenshot', 'startRecording', 'stopRecording', 'setLatencyTrace',
  'setAdHold', 'selectAutoLevel', 'selectManualLevel', 'muteVideo', 'restoreIntendedMute', 'releaseMedia',
]);

/** 명령 하나 — `{ fn, args }`. */
export const playerCmd = (fn, ...args) => ({ fn, args });

/** 명령 이름(진단·표본 표기용). 모양이 틀리면 '?'. */
export const cmdName = (command) => (command && typeof command.fn === 'string' ? command.fn : '?');

/** 모양이 맞는 명령인가 — 이름 문자열과 인자 배열(없으면 빈 배열로 본다). */
function validCommand(command) {
  return Boolean(command) && typeof command === 'object' && typeof command.fn === 'string'
    && (command.args === undefined || Array.isArray(command.args));
}

export class PlayerBridge {
  /**
   * @param {HTMLIFrameElement} iframe 문서에 붙어 있는 플레이어 iframe
   * @param {{ commandEvent?: string|null, forward?: (message) => Promise<unknown> }} [options]
   */
  constructor(iframe, { commandEvent = Events.playerCommand, forward = (m) => api.playerMessage(m) } = {}) {
    this.iframe = iframe;
    this.forward = forward;
    this.ready = false;
    // `ready` 를 받은 문서 — 같은 문서의 중복 ready 는 무시하고, 새 문서는 다시 기다린다.
    this.readyDocument = null;
    this.queue = [];
    this.listeners = new Set();
    this.nowPlaying = null;
    if (iframe.contentWindow) bridges.set(iframe.contentWindow, this);
    if (commandEvent === Events.playerCommand && !defaultBridge) defaultBridge = this;
    // 페이지는 스크립트 끝에서 `ready` 를 보내지만 두 경우에 잃는다: 부모 모듈보다 iframe 이 먼저
    // 떠서 브리지가 아직 없을 때, 그리고 `ready` 직후 오는 iframe `load`. 그래서 문서가 다 뜬 시점에
    // 페이지 API 가 있으면 그 문서의 ready 로 본다.
    this.onFrameLoad = () => this.adoptLoadedDocument();
    iframe.addEventListener('load', this.onFrameLoad);
    this.adoptLoadedDocument();
    if (commandEvent) listenHere(commandEvent, (payload) => this.exec(payload));
  }

  /** 패인을 버릴 때(멀티라이브 여분 iframe 회수) — 창 → 브리지 맵과 구독·대기 명령을 놓는다. */
  destroy() {
    this.iframe.removeEventListener('load', this.onFrameLoad);
    for (const [win, bridge] of bridges) if (bridge === this) { bridges.delete(win); retired.add(win); }
    if (defaultBridge === this) defaultBridge = null;
    this.listeners.clear();
    this.queue = [];
    this.ready = false;
    this.readyDocument = null;
  }

  adoptLoadedDocument() {
    const win = this.iframe.contentWindow;
    const doc = this.iframe.contentDocument;
    if (!win || !doc || doc.readyState !== 'complete' || typeof win.loadSource !== 'function') {
      if (doc !== this.readyDocument) this.ready = false;
      return;
    }
    const pageGen = typeof win.__cviewPageGen === 'number' ? win.__cviewPageGen : 0;
    const hlsSupported = Boolean(win.Hls && win.Hls.isSupported());
    this.onPageMessage({ type: 'ready', data: { hlsSupported, pageGen } });
  }

  /**
   * 시스템 '지금 재생 중'(macOS 섬·제어 센터, Windows SMTC)에 보일 정보 — 영상이 이 iframe 안에 있으므로
   * 이 문서의 mediaSession 에 넣는다. `handlers` 는 같은 객체를 넘겨야 다시 등록하지 않는다. null 이면 지운다.
   * `options.defer` — 보이는 내용을 바꾸는 것은 잠시 뒤 한 번에, `options.artwork` false — 그림 없이(now-playing.js applyNowPlaying).
   */
  setNowPlaying(info, handlers, options) {
    this.nowPlaying = info ? { info, handlers: handlers || {}, options } : null;
    this.applyNowPlaying();
  }

  applyNowPlaying() {
    const win = this.iframe.contentWindow;
    if (!win) return;
    if (this.nowPlaying) applyNowPlaying(win, this.nowPlaying.info, this.nowPlaying.handlers, this.nowPlaying.options);
    else clearNowPlaying(win);
  }

  /** 페이지 메시지 구독 (type, data). */
  onMessage(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onPageMessage(message) {
    if (!message || typeof message.type !== 'string') return;
    if (globalThis.__cviewPerf?.marks && message.type !== 'metrics') {
      const t0 = performance.now();
      try { this.handlePageMessage(message); } finally { perfMark(`msg:${message.type}`, performance.now() - t0); }
      return;
    }
    this.handlePageMessage(message);
  }

  handlePageMessage(message) {
    if (message.type === 'ready') {
      const doc = this.iframe.contentDocument;
      if (this.ready && doc === this.readyDocument) return;
      this.readyDocument = doc;
      this.ready = true;
      this.readyGeneration = (this.readyGeneration || 0) + 1;
      if (globalThis.__cviewPerf) {
        api.perfLog('player_ready', {
          document_ms: performance.timeOrigin,
          ready_ms: Math.round(performance.now()),
          generation: this.readyGeneration,
        }).catch(() => {});
      }
      this.flush();
      // 새 문서는 mediaSession 도 새것이다 — 시스템 '지금 재생 중' 정보를 다시 넣는다.
      this.applyNowPlaying();
    }
    for (const fn of this.listeners) {
      try { fn(message.type, message.data || {}); } catch (e) { console.error(e); }
    }
    if (FORWARDED.has(message.type) || isV2Fallback(message)) {
      this.forward(message).catch(() => {});
    }
  }

  /** 명령 `{ fn, args }` — 페이지가 준비되기 전이면 줄 세운다. */
  exec(command) {
    if (!validCommand(command)) {
      if (command != null) console.warn('플레이어 명령 모양이 틀림 — 버림', command);
      return;
    }
    if (!this.ready) {
      this.queue.push(command);
      return;
    }
    this.run(command);
  }

  flush() {
    let pending = this.queue.splice(0);
    // [55차 A] 준비 전에 '열기 → 닫기'가 함께 쌓였으면(닫은 패인의 iframe 이 늦게 뜸) 마지막 stop 앞의 loadSource 는 버린다 —
    //   닫힌 방송도 HLS 를 만들고 매니페스트를 받은 뒤에야 멈췄다. 볼륨 등 다른 명령과 순서는 그대로.
    const lastStop = pending.findLastIndex((c) => c.fn === 'stop');
    if (lastStop > 0) pending = pending.filter((c, i) => i > lastStop || c.fn !== 'loadSource');
    for (const c of pending) this.run(c);
  }

  /**
   * 명령을 지금 부른다(준비 여부와 상관없이 — 페이지가 아직 없으면 조용히 건너뛴다). 허용 목록 밖 이름은 거절한다.
   * @returns {boolean} 불렀는가
   */
  run(command) {
    if (!validCommand(command)) return false;
    const { fn } = command;
    if (!PLAYER_COMMANDS.has(fn)) {
      console.warn('허용되지 않은 플레이어 명령 — 거절', fn);
      return false;
    }
    const win = this.iframe.contentWindow;
    const target = win && win[fn];
    if (typeof target !== 'function') return false; // 페이지가 아직 안 떴거나 about:blank(회수된 패인)
    try {
      target.apply(win, command.args || []);
      return true;
    } catch (e) {
      console.warn('플레이어 명령 실패', fn, e);
      return false;
    }
  }

  /** 페이지 전역 함수 직접 호출 (음소거 등 UI 전용 제어). */
  call(name, ...args) {
    const win = this.iframe.contentWindow;
    if (this.ready && win && typeof win[name] === 'function') {
      try { return win[name](...args); } catch (e) { console.warn(e); }
    }
    return undefined;
  }

  isMuted() {
    const video = this.iframe.contentDocument && this.iframe.contentDocument.getElementById('video');
    return video ? video.muted : true;
  }
}
