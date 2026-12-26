// 멀티라이브 — 패인 명령 줄 세우기·전환 중 화질 명령 미루기·닫힌 패인 회수·주기 감시·그리드 단축키·모두 멈춤(MultiLivePage 메서드 묶음).
//   [8.3] multilive.js 에서 옮겼다(동작·DOM·시간 그대로). mixMethods(MultiLivePage, paneRuntimeMethods) 로 클래스에 붙는다.
//   주기 작업을 걸고 거두는 syncPaneTimers 는 multilive.js 에 남는다.
import { api } from './api.js';
import { toast, keyBelongsToTarget, plainLetter } from './dom.js';
import { announcePolite } from './a11y.js';
import { cancelExit, layoutSettled, afterPaint } from './ml-motion.js';
import { visibleSessions } from './ml-view-picker.js';
import { setPaneOffscreen } from './background-saver.js';
import { dataSaverActive } from './data-saver.js';
import { setHidden, AUX_WINDOW, errorPaneIds, paneOrder, paneIntendsPlay, awaitsFrame } from './ml-shared.js';
import { playerCmd, cmdName } from './player.js';

// 화면 밖 상한을 거는 때 — 가림 알림(화면 밖 5초) 뒤부터 잰다. 창이 가려지면 55초(숨은 뒤 60초), 데이터 절약 중(핫스팟 자동 포함)이면
// 1080p 를 받는 시간을 줄여 20초(25초), 창은 보이는 채 다른 메뉴로 옮기면 보이는 화면과 CPU 를 다투지 않게 15초(20초).
export const OFFSCREEN_CAP_DELAY_MS = 55000;
export const OFFSCREEN_CAP_DELAY_SAVER_MS = 20000;
export const OFFSCREEN_CAP_DELAY_MENU_MS = 15000;
function offscreenCapDelay() {
  if (!document.hidden) return OFFSCREEN_CAP_DELAY_MENU_MS;
  return dataSaverActive() ? OFFSCREEN_CAP_DELAY_SAVER_MS : OFFSCREEN_CAP_DELAY_MS;
}

// [47차] 전환 이동 중 미룰 수 있는 패인 명령 — 화질 상한·고정 높이·최고 화질 고정·원본 화질 선호·레벨 목록 요청.
//   재생·멈춤·소리·재개·새 주소·지연 맞추기는 바로 돈다(소리는 고른 채널로 곧바로 옮겨 가야 한다).
//   명령은 `{ fn, args }`(Rust JsCommand::call) — 이름으로 가른다.
const DEFERRABLE_CMD = new Set(['setAdaptiveCaps', 'setForcedHeight', 'setLockTopLevel', 'setPreferSourceQuality', 'getLevels']);
// [메모리 2026-11-24] 닫힌 패인 iframe 회수 — 패인을 닫으면 플레이어를 멈추고 숨겨 두었다가(같은 슬롯을 다시 쓰면 바로 재생)
//   다시 쓰는데, 한 번 9패인을 열었다 닫으면 player.html 문서 9개(JS 힙·hls.js·WebGL 컨텍스트·PaneControls)가 앱을 끌 때까지
//   남았다. 닫힌 지 PANE_RECLAIM_MS 가 지나도 다시 쓰이지 않은 패인은 WARM_IDLE_PANES 개만 남기고 문서에서 지운다.
//   그 슬롯을 Rust 가 다시 쓰면 명령은 pending 에 쌓였다가 패인을 새로 만들 때 흘러간다(처음 여는 패인과 같은 길).
const WARM_IDLE_PANES = 2;
const PANE_RECLAIM_MS = 30000;
/** 영상을 이만큼 기다리면 '연결이 느립니다'와 '다시 연결'을 보인다 — 흔한 재버퍼(수 초)에는 뜨지 않게. */
const SLOW_WAIT_MS = 8000;

/** 패인이 무대에서 보이지 않는가 — 닫힘·고르지 않은 채널(hidden)이거나 한 채널 크게·라이브 단독 보기의 다른 패인. */
function paneHidden(pane) {
  const el = pane.el;
  return el.hidden || Boolean(el.parentElement?.classList.contains('ml-single') && !el.classList.contains('ml-single-target'));
}

/** [47차] 디버그 로그 전환 표본(perf-collector.js)의 marks — [표본 시작 기준 ms, 이름, 걸린 ms]. 표본이 없으면 아무것도 안 한다. */
function perfMark(name, ms = null) {
  const p = globalThis.__cviewPerf;
  if (p && p.marks && p.marks.length < 48) p.marks.push([Math.round(performance.now() - p.markStart), name, ms == null ? null : Math.round(ms * 10) / 10]);
}

export const paneRuntimeMethods = {
  dispatch(slot, command) {
    if (!command || typeof command.fn !== 'string') return;
    const name = command.fn;
    const pane = this.panes.get(slot);
    if (pane) {
      // 닫히는 중인 슬롯에 새 명령 — Rust 가 그 엔진을 새 채널에 다시 썼다. 퇴장이 끝나며 부르는
      // stop() 이 새 스트림을 끊지 않게 지금 되돌린다(상태 갱신은 명령보다 늦게 올 수 있다).
      // [54차 C] 닫히는 세션 자신의 stop() 은 되돌림 신호가 아니다 — Rust 는 세션을 목록에서 뺀 뒤 그 플레이어를 멈춰, 제거 상태가
      //   먼저 그려지면 이 stop() 이 퇴장을 취소해 패인이 숨지도 비워지지도 않은 채 남았다(새 소유자는 stop 이 아닌 명령을 보낸다).
      if (name !== 'stop') this.reviveExiting(pane);
      // [56차 C] 전환 끝에 슬롯마다 나눠 푸는 중인 화질 명령 — 이 슬롯에 새 명령이 오면 남은 것부터(멈춤이면 버린다). 볼륨은 순서와 상관없다.
      if (this.heldDrain?.has(slot)) {
        if (name === 'stop') this.heldDrain.delete(slot);
        else if (name !== 'setVolume') this.runHeld(this.heldDrain, slot);
      }
      // [47차] 패인이 움직이는 동안(포커스 메인 바꾸기·배치 전환)에 온 화질 명령은 전환 끝까지 모아 둔다(releaseHeld).
      //   메인을 바꾸면 Rust 가 새 메인 1080p·옛 메인 360p 로 화질을 맞바꾼다. 그 명령이 340ms 이동과 같은 때 돌아
      //   hls.js 레벨 전환(앞 버퍼 비우기·조각 취소)과 새 조각 받기·붙이기가 같은 메인 스레드에서 이동 프레임과 겹쳤다.
      //   같은 패인에 다른 명령(재개·새 주소·재생 등)이 오면 모아 둔 것부터 먼저 돌린다 — 순서는 그대로라 '1080p 목표를 재개
      //   전에'(44차 R3) 같은 규칙이 지켜진다.
      if (this.heldCmds) {
        if (DEFERRABLE_CMD.has(name)) {
          if (!this.heldCmds.has(slot)) this.heldCmds.set(slot, []);
          const list = this.heldCmds.get(slot);
          // [54차 C] 같은 설정 명령이 다시 오면 앞 것은 버린다(getLevels 뒤의 것만) — 메인·서브를 빨리 오가면 1080→360→1080→360 이
          //   모두 쌓여 전환 끝에 레벨을 네 번 바꿨다. 이름마다 마지막 값만, 마지막 순서대로 남는다.
          if (name !== 'getLevels') {
            for (let i = list.length - 1; i >= 0; i--) {
              const n = cmdName(list[i]);
              if (n === 'getLevels') break;
              if (n === name) list.splice(i, 1);
            }
          }
          list.push(command);
          perfMark(`hold:${name}@${slot}`);
          return;
        }
        // [55차 C] 멈춤(닫기·교체)이면 모아 둔 화질 명령은 버린다 — 곧 멈출 소스의 레벨을 먼저 바꿨다. 볼륨은 순서와 상관없어 모아 둔
        //   것을 그대로 두고 지나간다(이동 중에 소리를 바꾸면 피하려던 화질 전환이 그 자리에서 돌았다, 감사 1446-CORR02).
        if (name === 'stop') this.heldCmds.delete(slot);
        else if (name !== 'setVolume') this.releaseHeld(slot);
      }
      if (globalThis.__cviewPerf?.marks) {
        const t0 = performance.now();
        pane.bridge.exec(command);
        perfMark(`cmd:${name}@${slot}`, performance.now() - t0);
        return;
      }
      pane.bridge.exec(command);
      return;
    }
    if (!this.pending.has(slot)) this.pending.set(slot, []);
    this.pending.get(slot).push(command);
  },

  /** [47차] 모아 둔 화질 명령을 받은 순서대로 돌린다 — slot 을 주면 그 패인만, 없으면 모두(전환 끝). */
  releaseHeld(slot = null) {
    const held = this.heldCmds;
    if (!held) return;
    const slots = slot == null ? [...held.keys()] : (held.has(slot) ? [slot] : []);
    for (const s of slots) this.runHeld(held, s);
  },

  /** 모아 둔 목록(map)에서 한 슬롯의 명령을 받은 순서대로 돌린다. */
  runHeld(map, s) {
    const list = map.get(s);
    map.delete(s);
    const pane = this.panes.get(s);
    if (!pane || !list) return;
    const t0 = performance.now();
    for (const command of list) pane.bridge.exec(command);
    perfMark(`release:${list.length}@${s}`, performance.now() - t0);
  },

  /**
   * [56차 C] 전환 끝 — 모아 둔 화질 명령을 슬롯마다 한 프레임씩 푼다. 메인을 바꾸면 새 메인 승격·옛 메인 강등이 한 작업에서 두 플레이어의
   *   hls 레벨 전환으로 몰렸다(감사 1845-P02). 같은 슬롯의 순서는 그대로, 그 슬롯에 다른 명령이 먼저 오면 dispatch 가 남은 것부터 돌린다.
   */
  drainHeld() {
    const held = this.heldCmds;
    this.heldCmds = null;
    if (!held || !held.size) return;
    if (this.heldDrain) { // 앞 전환의 것을 아직 푸는 중 — 뒤에 잇는다(같은 슬롯은 앞 것 다음)
      for (const [s, list] of held) { const prev = this.heldDrain.get(s); if (prev) prev.push(...list); else this.heldDrain.set(s, list); }
      return;
    }
    this.heldDrain = held;
    const step = () => {
      if (this.heldDrain !== held) return;
      const [s] = held.keys();
      if (s !== undefined) this.runHeld(held, s);
      if (held.size) afterPaint(step); else this.heldDrain = null;
    };
    step();
  },

  scheduleReclaim() {
    clearTimeout(this.reclaimTimer);
    this.reclaimTimer = setTimeout(() => this.reclaimIdlePanes(), PANE_RECLAIM_MS);
  },

  /** 닫힌(세션 없음·숨김) 패인 중 WARM_IDLE_PANES 개를 넘는 것을 문서에서 지운다 — 슬롯 번호가 작은 것부터 남긴다. */
  reclaimIdlePanes() {
    this.reclaimTimer = 0;
    // [55차 C] 패인이 움직이는 중이면 끝난 뒤에, 그리고 한 번에 하나씩(다음 것은 다시 골라) — 휴면 iframe 여럿의 해제(about:blank)가
    //   한 작업에 몰려 그때 돌던 전환 프레임과 겹쳤다(감사 1023-P03).
    if (this.stage.classList.contains('ml-moving')) {
      layoutSettled().then(() => { if (!this.reclaimTimer) this.reclaimTimer = setTimeout(() => this.reclaimIdlePanes(), 0); });
      return;
    }
    const idle = [...this.panes].filter(([slot, p]) => !p.sessionId && !p.exiting && p.el.hidden
      && !this.pending.has(slot) && slot !== this.watchSlot && slot !== this.single).sort((a, b) => a[0] - b[0]);
    const extra = idle.slice(WARM_IDLE_PANES);
    if (extra.length > 1) this.reclaimTimer = setTimeout(() => this.reclaimIdlePanes(), 50);
    for (const [slot, pane] of extra.slice(0, 1)) {
      pane.controls?.destroy();
      pane.bridge.destroy();
      const iframe = pane.el.querySelector('iframe');
      try { if (iframe) iframe.src = 'about:blank'; } catch { /* 이미 떨어짐 */ }
      pane.el.remove();
      this.panes.delete(slot);
      this.systemPaused.delete(slot);
    }
  },

  /** 퇴장 중이던 패인을 되돌린다 — 퇴장이 건 음소거도 페이지의 음소거 의도로 되돌린다. */
  reviveExiting(pane) {
    if (!pane.exiting) return;
    cancelExit(pane);
    pane.bridge.run(playerCmd('restoreIntendedMute'));
  },

  /** 700ms — 보이는 패인의 막대(재생·버퍼링·지연)를 맞추고 첫 프레임이 안 나오는 패인을 다시 연결한다. */
  tickPanes() {
    if (this.root.hidden || document.hidden) return;
    const now = Date.now();
    for (const p of this.panes.values()) {
      // 숨은 패인(한 채널 크게·라이브 단독 보기 밖·고르지 않은 채널)은 막대를 맞출 일이 없다 — 다시 보일 때 render 가
      // renderPane 에서 맞춘다. 예전엔 단독 보기에 8채널을 담으면 700ms 마다 보이지 않는 7패인의 iframe 영상까지 읽었다.
      if (!p.sessionId || paneHidden(p)) { p.waitSince = 0; p.slowWait = false; continue; }
      const s = (this.state.sessions || []).find((x) => x.id === p.sessionId);
      p.controls.sync(Boolean(s && s.isAudible));
      if (s) {
        // [54차 C] 첫 프레임 알림을 놓쳤어도 다음 차례에 맞춘다. 재생 중 전체 재로드로 영상 데이터가 비었을 때도 '불러오는 중'을 띄운다 —
        //   예전엔 sync 가 버퍼링 로더를 걷고 Rust 상태는 그대로라, 다시 받을 때까지 안내 없는 검은 화면이었다.
        const slowChanged = this.trackSlowWait(p, s, now);
        if (slowChanged || p.awaitFrame || awaitsFrame(p, s)) this.renderPaneState(p, s);
      }
      this.watchFirstFrame(p, s, now);
    }
  },

  /** 영상을 기다린 시간을 잰다 — SLOW_WAIT_MS 를 넘거나 다시 풀리면 true(상태 판을 다시 그린다). */
  trackSlowWait(p, s, now) {
    const kind = s.state?.kind;
    const cl = p.el.classList;
    const waiting = !p.controls.userPaused && !cl.contains('paused') && !s.decodeSuspended
      && (kind === 'loading' || (kind === 'playing' && (awaitsFrame(p, s) || cl.contains('buffering'))));
    if (!waiting) p.waitSince = 0;
    else if (!p.waitSince || p.waitId !== p.sessionId) { p.waitSince = now; p.waitId = p.sessionId; }
    const slow = waiting && now - p.waitSince >= SLOW_WAIT_MS;
    if (slow === Boolean(p.slowWait)) return false;
    p.slowWait = slow;
    return true;
  },

  /** 30초 — 방송 경과 시간을 다시 그린다(패인 윗줄 칩, 영상 아래 채널 정보 — 켜짐·꺼짐도 함께 맞춘다). */
  tickPaneStats() {
    if (this.root.hidden || document.hidden) return;
    for (const p of this.panes.values()) {
      if (paneHidden(p)) continue; // 다시 보이면 renderPane 이 칩을 그린다
      const s = p.sessionId && (this.state.sessions || []).find((x) => x.id === p.sessionId);
      if (s) { this.renderPaneStats(p.refs?.stats || p.el, s); this.renderPaneMeta(p, s); }
    }
    for (const info of [this.watch?.infoPanel, this.focusInfo]) {
      const s = info?.channelId && (this.state.sessions || []).find((x) => x.channelId === info.channelId);
      if (s) { info.syncDuration(s); info.syncLive(s); }
    }
  },

  /**
   * 멀티라이브 패인이 화면 밖인가(창 가림·다른 메뉴) — app-audio.js 가 Rust 에 가림을 알릴 때(화면 밖 5초 뒤) 같이 부른다.
   * 계속 재생하는 패인(선택·들리는)은 소리만 필요하니 화질 상한을 걸고, 돌아오면 푼다(background-saver.js).
   * 상한은 늦춰서 건다(offscreenCapDelay) — 가릴 때마다 메인을 1080p→360p, 돌아오면 360p→1080p 로 바꿨는데, 저지연 버퍼가
   * 2~3초뿐이라 전환 뒤 hls.js 가 새 화질 재생목록을 맞추는 2~3초 동안 버퍼가 바닥나 멈추거나(0.4.29 01:10 bufferStalledError)
   * 해제 전환이 앞 버퍼를 비워 구멍을 건너뛰었다(00:58 bufferSeekOverHole). 잠깐 다른 창을 보는 정도면 전환이 아예 없다.
   * 상한을 걸지 않은 채 돌아오면 아무것도 보내지 않는다. 디코드를 멈추는 나머지 패인은 Rust 가 곧바로 멈춘다(상한과 무관).
   */
  setOffscreen(on) {
    const next = Boolean(on);
    this.offscreen = next;
    if (next) {
      if (this.offscreenCapped || this.offscreenCapTimer) return;
      this.offscreenSince = Date.now();
      this.armOffscreenCap();
      return;
    }
    clearTimeout(this.offscreenCapTimer);
    this.offscreenCapTimer = 0;
    if (!this.offscreenCapped) return;
    this.offscreenCapped = false;
    for (const p of this.panes.values()) setPaneOffscreen(p.bridge && p.bridge.iframe, false);
  },

  /** 화면 밖이 된 뒤 남은 시간만큼 상한 타이머를 건다(지연값은 지금 상태로 다시 정한다). */
  armOffscreenCap() {
    clearTimeout(this.offscreenCapTimer);
    const left = Math.max(0, offscreenCapDelay() - (Date.now() - (this.offscreenSince || Date.now())));
    this.offscreenCapTimer = setTimeout(() => {
      this.offscreenCapTimer = 0;
      if (!this.offscreen) return;
      this.offscreenCapped = true;
      for (const p of this.panes.values()) setPaneOffscreen(p.bridge && p.bridge.iframe, true);
    }, left);
  },

  /**
   * 상한을 기다리는 동안 창 가림·데이터 절약이 바뀌었다 — 지연을 다시 정한다(app-audio.js). 예: 가림 55초를 기다리는 중 핫스팟으로
   * 바뀌면 25초로, 데이터 절약이 꺼지면 다시 60초로, 가려진 채 다른 메뉴로 옮긴 뒤 창이 보이면 20초로.
   */
  refreshOffscreenCap() {
    if (this.offscreen && !this.offscreenCapped && this.offscreenCapTimer) this.armOffscreenCap();
  },

  /** 네트워크가 돌아오면 다시 이을 오류 패인 — 자동 종료로 멈춘 패인은 Rust 가 다시 잇지 않는다(retry_unless_held). */
  recoverablePaneIds() {
    const paused = new Set(this.sleepHeld);
    for (const p of this.panes.values()) {
      if (p.controls?.userPaused) paused.add(p.sessionId);
    }
    return errorPaneIds(this.state).filter((id) => !paused.has(id));
  },

  /** 사람이 다시 연결을 눌렀다 — Rust 가 그 세션의 멈춤을 지우므로(retry) 화면의 멈춤 기록도 지운다. null 이면 모든 패인. */
  noteRetry(id) {
    if (id == null) this.sleepHeld.clear(); else this.sleepHeld.delete(id);
    for (const p of this.panes.values()) if (p.controls && p.sessionId && (id == null || p.sessionId === id)) p.controls.userPaused = false;
  },

  /**
   * 오류 카드에 멈춘 패인을 다시 연결한다(네트워크 복귀). 한꺼번에 붙으면 막 돌아온 연결에서 서로 시도를 날려 0.4초씩 띄운다.
   * 끝난 방송·연결 중·재생 중 패인은 건드리지 않는다. 다시 연결한 패인 수를 돌려준다.
   */
  recoverErrorPanes() {
    const ids = this.recoverablePaneIds();
    clearTimeout(this.recoverTimer);
    let i = 0;
    const next = () => {
      if (i >= ids.length) return;
      const id = ids[i++];
      // 대기 중에 멈추거나 닫은 채널, 스스로 살아난 채널은 건너뛴다.
      if (this.recoverablePaneIds().includes(id)) this.run(api.multiLiveRetryAuto(id));
      if (i < ids.length) this.recoverTimer = setTimeout(next, 400);
    };
    const n = ids.length;
    if (n) toast(n > 1 ? `네트워크가 돌아와 패인 ${n}개를 다시 연결합니다` : '네트워크가 돌아와 다시 연결합니다', 1800);
    next();
    return ids.length;
  },

  /**
   * 첫 프레임 감시 — 상태는 '재생 중'인데 영상 데이터가 20초 넘게 하나도 없으면 그 패인만 다시 연결한다(최대 2번).
   * 일부러 로딩을 멈춘 패인(디코드 예산·시청 모드)과 화면에 안 보이는 패인은 보지 않는다.
   */
  watchFirstFrame(pane, s, now) {
    const kind = s && s.state && s.state.kind;
    let video = null;
    try { video = pane.bridge.iframe.contentDocument.getElementById('video'); } catch { /* 준비 전 */ }
    // [54차 C] 사용자가 멈춘 패인은 세지 않는다 — 멈춘 채 첫 데이터가 없으면 20초 뒤 자동 다시 연결이 나가 Rust 가 멈춤 의도를 지우고 다시 틀었다.
    const stuck = kind === 'playing' && !s.decodeSuspended && !pane.el.hidden && video && video.readyState === 0 && !pane.controls?.userPaused;
    if (!stuck) {
      pane.zeroSince = null;
      if (video && video.readyState > 0) pane.frameRetries = 0;
      return;
    }
    // 틱이 끊겼던 동안(창·화면이 숨어 tickPanes 가 쉼)은 세지 않는다 — 예전엔 숨기 전의 시작 시각이 남아 돌아온 첫 틱에
    // 곧바로 재연결했다(40차 T-P12).
    if (pane.zeroSince != null && now - (pane.zeroCheckedAt || 0) > 5000) pane.zeroSince = now;
    pane.zeroSince ??= now;
    pane.zeroCheckedAt = now;
    if (now - pane.zeroSince < 20000 || (pane.frameRetries || 0) >= 2) return;
    pane.frameRetries = (pane.frameRetries || 0) + 1;
    pane.zeroSince = now;
    toast(`${s.channelName || '패인'} 영상이 시작되지 않아 다시 연결합니다`, 2200);
    this.run(api.multiLiveRetry(s.id));
  },

  /**
   * 멀티라이브 그리드 단축키 — 1~9 화면 순서 N번째 패인 고르기(소리·채팅·고화질이 따라간다), Space 고른 패인 재생/멈춤,
   * M 고른 패인 소리 끄기/켜기, L 모두 라이브로. 예전엔 그리드에서 Space·M 이 아무 일도 하지 않았고(메뉴 막대 재생 항목엔
   * 가속기가 없다) 패인을 고르려면 마우스로 눌러야 했다. 라이브 단독 보기는 ml-watch.js 가 받는다.
   */
  onGridKey(e) {
    if (AUX_WINDOW || this.root.hidden || this.watchSlot != null || e.metaKey || e.ctrlKey || e.altKey) return;
    if (keyBelongsToTarget(e) || (e.target instanceof Element && e.target.closest('.ml-chat'))) return;
    const viewer = document.getElementById('viewer');
    if (viewer && !viewer.hidden) return;
    const st = this.state;
    const view = visibleSessions(st);
    if (!view.length) return;
    const paneOf = (id) => {
      const s = id && view.find((x) => x.id === id);
      const pane = s && s.slot != null ? this.panes.get(s.slot) : null;
      return pane && pane.sessionId === id && !pane.exiting ? pane : null;
    };
    // 한글 입력 상태에서도 M·L(ㅡ·ㅣ) — 물리 키로 맞춘다(ml-watch.js 와 같다).
    const key = e.key.length === 1 ? (plainLetter(e) || e.key) : e.key;
    if (/^[1-9]$/.test(key) && !e.shiftKey) {
      if (e.repeat) return;
      const order = paneOrder(view, st.focusMainId || st.selectedId, st.layout);
      const id = order[Number(key) - 1];
      if (!id) return;
      e.preventDefault();
      const s = view.find((x) => x.id === id);
      announcePolite(`${key}번 패인 — ${(s && (s.channelName || s.channelId)) || ''}`);
      this.selectPane(id);
      return;
    }
    // ⇧Space — 보이는 패인 모두 멈춤/재생(30차, ⋯ '모두 일시정지'와 같다)
    if (e.shiftKey && key === ' ') {
      e.preventDefault();
      if (!e.repeat) this.togglePauseAll();
      return;
    }
    if (e.shiftKey) return;
    // 한 채널 크게 동안 ←/→ — 화면 순서의 앞·뒤 패인으로 넘겨 본다(끝에서 돌아간다, 소리·채팅이 따라간다 — render 가 크게 보기를 옮긴다).
    if ((key === 'ArrowLeft' || key === 'ArrowRight') && this.single != null) {
      e.preventDefault();
      if (e.repeat) return;
      const order = paneOrder(view, st.focusMainId || st.selectedId, st.layout);
      // [58차] 고르기 응답 전에 또 누르면 막 요청한 패인에서 이어 간다 — 예전엔 크게 보는(옛) 패인에서 다시 셈해 →→ 가 한 칸만 갔고,
      //   ← → 로 원래 패인에 돌아오면 '이미 선택'으로 크게 보기만 맞춘 뒤 늦게 온 ← 응답이 크게 보기를 그 패인으로 옮겨 놓았다.
      const pending = this.selectWant !== undefined ? view.find((x) => x.id === this.selectWant) : null;
      const cur = pending || view.find((x) => x.slot === this.single);
      const at = cur ? order.indexOf(cur.id) : -1;
      if (at < 0 || order.length < 2) return;
      const id = order[(at + (key === 'ArrowLeft' ? -1 : 1) + order.length) % order.length];
      const s = view.find((x) => x.id === id);
      announcePolite(`크게 보기 — ${(s && (s.channelName || s.channelId)) || ''}`);
      if (pending || id !== st.selectedId) this.selectPane(id);
      else if (s && s.slot != null) { this.single = s.slot; this.render(this.state); this.reportStageSize(); }
      return;
    }
    const pane = paneOf(st.selectedId) || (this.nowPlayingSlot != null ? this.panes.get(this.nowPlayingSlot) : null);
    if (key === ' ') {
      if (!pane || !pane.controls) return;
      e.preventDefault();
      // 누르고 있으면 반복마다 멈춤·재생이 뒤집히고 코디네이터에도 그만큼 알렸다 — 첫 누름만.
      if (e.repeat) return;
      pane.controls.togglePlay();
    } else if (key === 'z') {
      // Z — 고른 패인 한 채널 크게/풀기(더블클릭·막대의 '크게'와 같다)
      if (!pane || e.repeat) return;
      const slot = [...this.panes].find(([, p]) => p === pane)?.[0];
      if (slot == null) return;
      e.preventDefault();
      this.toggleSingle(slot);
    } else if (key === 'm') {
      if (!pane || !pane.controls || e.repeat) return;
      e.preventDefault();
      if (this.state.multiAudio && pane.sessionId) {
        // 소리 단추와 같게 — 볼륨 0 이면 되돌리기만(필요하면 setGain → makeAudible 이 켠다), 그 밖엔 Rust 소리만 뒤집는다
        if (pane.controls.gain === 0) { pane.controls.toggleMute(); return; }
        this.run(api.multiLiveAudio(pane.sessionId, false));
        return;
      }
      if (!pane.controls.toggleMute()) this.makeAudible(pane);
    } else if (key === 'l') {
      if (e.repeat) return;
      e.preventDefault();
      this.goLiveAll();
    }
  },

  /** 무대에 보이는 채널 패인(닫히는 중·숨은 패인 빼고) — [slot, pane, video]. */
  visiblePanes() {
    const out = [];
    for (const [slot, pane] of this.panes) {
      const v = pane.sessionId && !pane.exiting && !paneHidden(pane) ? pane.controls?.video : null;
      if (v) out.push([slot, pane, v]);
    }
    return out;
  },

  /** 자동 종료가 멈춰 둔 세션을 푼다(multilive.js sleepHeld). */
  releaseSleepHeld(ids) {
    for (const id of ids) if (this.sleepHeld.delete(id)) api.multiLiveSetPaused(id, false).catch(() => {});
  },

  /**
   * 모두 일시정지/재생(30차, ⋯·⇧Space) — 재생 중인 패인이 하나라도 있으면 보이는 패인을 모두 멈추고(시스템 일시정지와 같은 기록이라
   * 메뉴 막대 재생으로도 되살아난다), 모두 멈춰 있으면 그렇게 멈춘 패인을, 기록이 없으면 보이는 패인을 모두 다시 튼다.
   * 예전엔 네 패인을 멈추려면 패인마다 ⏸ 를 눌러야 했다.
   */
  togglePauseAll() {
    const list = this.visiblePanes();
    if (!list.length) { toast('재생 중인 패인이 없습니다', 1500); return; }
    const playing = list.filter(([, pane, v]) => paneIntendsPlay(pane, v));
    if (playing.length) {
      for (const [slot, pane] of playing) {
        pane.controls.setPaused(true);
        this.systemPaused.add(slot);
      }
      toast(`${playing.length}개 패인을 멈췄습니다`, 1500);
    } else {
      const remembered = list.filter(([slot]) => this.systemPaused.has(slot));
      const targets = remembered.length ? remembered : list;
      // 다시 재생한 패인만 기록에서 뺀다 — 한 채널 크게(보이는 패인 하나)에서 '모두 재생'이 숨은 패인의 일괄 정지 기록까지
      // 지워, 돌아가면 그 패인들은 '모두 재생'으로 다시 켤 수 없었다(40차 T-P21).
      for (const [slot] of targets) this.systemPaused.delete(slot);
      if (this.sleepHeld?.size) this.releaseSleepHeld(list.map(([, pane]) => pane.sessionId));
      for (const [, pane] of targets) pane.controls.setPaused(false);
      toast(`${targets.length}개 패인을 다시 재생합니다`, 1500);
    }
    setTimeout(() => this.syncPauseAllLabel(), 200);
  },

  syncPauseAllLabel() {
    const pause = this.studio?.buttons.pause;
    if (!pause) return;
    const list = this.visiblePanes();
    setHidden(pause, !list.length);
    const allPaused = list.length > 0 && !list.some(([, pane, v]) => paneIntendsPlay(pane, v));
    const text = allPaused ? '모두 재생' : '모두 일시정지';
    if (pause.getAttribute('aria-label') !== text) {
      pause.setAttribute('aria-label', text);
      pause.title = text + ' (⇧Space)';
      pause.classList.toggle('resume', allPaused);
      pause.querySelector('span').textContent = text;
    }
  },

  /** 패인 볼륨을 올리면 그 패인 소리를 켠다(여러 소리 모드면 더하고, 아니면 선택). */
  makeAudible(pane) {
    const id = pane.sessionId;
    if (!id) return;
    if (this.state.multiAudio) this.run(api.multiLiveAudio(id, false));
    else this.selectPane(id, { sound: true });
  },

  /** 재생 중인(멈추지 않은) 패인을 모두 실시간 위치로. */
  goLiveAll() {
    let n = 0;
    for (const p of this.panes.values()) {
      if (!p.sessionId || p.exiting || !p.controls) continue;
      const v = p.controls.video;
      if (!v || v.paused) continue;
      p.controls.goLive({ quiet: true });
      n++;
    }
    toast(n ? `${n}개 패인을 라이브로` : '재생 중인 패인이 없습니다', 1500);
  },
};
