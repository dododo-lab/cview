// 시청 화면 컨트롤 — 원본 LiveStreamView 하단 바·OverlayVolumeSlider·StreamLoadingOverlay.
//
// PLY-01 화질 선택, PLY-02 재생/일시정지·라이브 복귀·지연 배지, PLY-09 스크린샷, PLY-11 전체 화면 2종,
// PLY-13 오류 오버레이 재시도, PLY-15 휠 볼륨·% 표시, PLY-17 북마크, 시청 화면 단축키.
// 역할별 파일로 나눴다(모듈 분할) — 여기엔 생성자·상태 그리기·재생/멈춤/LIVE·배속만 남기고 mixMethods 로 붙인다:
//   viewer-controls-util(공용 도우미·PiP), -rows(재생 정보 줄), -overlay(영상 위 오버레이), -quality(화질 메뉴),
//   -input(스크린샷·북마크·휠·OSD·단축키). 재생 정보 칸(-stats)은 1.0 부터 상태를 따로 갖는 객체(PlaybackStatsPanel, this.statsPanel)다.
//   남은 맨 이름 가져오기는 모듈 평가 순서를 예전과 같게 두려는 것이다.
import { motionReduced } from './motion.js';
import './screenshot-format.js';
import { api } from './api.js';
import './dom.js';
import './a11y.js';
import './shortcuts.js';
import { kbd } from './platform.js';
import './background-saver.js';
import './player-tools.js';
import './watch-actions.js';
import { mixMethods } from './mixin.js';
import { ICON, qualityOptions, liveBadgeState, nextRate, togglePipFor } from './viewer-controls-util.js';
import { overlayMethods } from './viewer-controls-overlay.js';
import { qualityMethods } from './viewer-controls-quality.js';
import { inputMethods } from './viewer-controls-input.js';
import { PlaybackStatsPanel } from './viewer-controls-stats.js';

// 나눈 파일(모듈 분할) — 바깥에서 쓰던 이름은 여기서 그대로 내보낸다.
export {
  qualityOptions, codecTagHtml, qualityBadgeLabel, toggleFullscreenOn, installVolumeReveal, nextRate, WHEEL_PX_PER_STEP, wheelVolumeSteps,
  liveBadgeState, stamp, togglePipFor, AUTO_LEVEL_CMD, USER_AUTO_LEVEL_CMD, manualLevelCmd,
} from './viewer-controls-util.js';
export { playbackStatsRows, startupRows, diagnosticsRows, supplyRows } from './viewer-controls-rows.js';

export class ViewerControls {
  /** @param {import('./viewer.js').Viewer} viewer */
  constructor(viewer) {
    this.viewer = viewer;
    const root = viewer.root;
    this.root = root;
    // 자동 종료(sleep-timer.js) — 재생 중이면 멈춘다(코디네이터에도 알린다).
    window.addEventListener('cview:sleep', () => this.sleepStop());
    this.stage = root.querySelector('.player-stage');
    // 재생 정보 칸(I) — 칸·진단 조회 상태는 그 객체가 갖고, 여기서는 무대·지표·가려짐·알림만 빌려 준다.
    this.statsPanel = new PlaybackStatsPanel({
      stage: this.stage,
      viewer,
      flash: (msg) => this.flash(msg),
      metrics: () => this.lastMetrics,
      offscreen: () => this.offscreen,
    });
    this.bar = root.querySelector('.player-controls');
    this.levels = [];
    this.manualIndex = -1;
    this.currentHeight = 0;
    this.latency = 0;
    this.codec = '';

    // 왼쪽: 재생/일시정지 · 라이브
    const mute = root.querySelector('#mute');
    mute.insertAdjacentHTML('beforebegin', `
      <button class="icon-btn" id="ctl-play" title="일시정지 (Space)" aria-label="일시정지">${ICON.pause}</button>
      <button class="live-chip at-edge" id="ctl-live" title="라이브로 이동">LIVE</button>`);
    // 오른쪽: 화질 · 스크린샷 · 북마크 · 전체 화면(영상+채팅)
    const reload = root.querySelector('#reload');
    reload.insertAdjacentHTML('beforebegin', `
      <div class="quality-wrap">
        <button class="quality-btn" id="ctl-quality" title="화질" aria-haspopup="menu" aria-expanded="false" aria-controls="ctl-quality-menu">자동</button>
        <div class="quality-menu" id="ctl-quality-menu" role="menu" aria-label="화질" hidden></div>
      </div>
      <button class="icon-btn" id="ctl-shot" title="${kbd('스크린샷 (⌘S)')}" aria-label="스크린샷">${ICON.camera}</button>
      <button class="icon-btn" id="ctl-bookmark" title="북마크" aria-label="북마크">${ICON.bookmark}</button>`);
    root.querySelector('#fullscreen').insertAdjacentHTML('afterend',
      `<button class="icon-btn" id="ctl-fullscreen-chat" title="${kbd('영상+채팅 전체 화면 (⌃⌘F)')}" aria-label="영상과 채팅 전체 화면">${ICON.chatFull}</button>`);
    root.querySelector('#fullscreen').title = kbd('영상 전체 화면 (⇧⌘F)');
    // 전체 화면이면 단추 그림·이름을 '끝내기'로 — 예전엔 들어가도 같은 그림이라 상태를 알 수 없었다(감사 UX-M07)
    const fsButton = root.querySelector('#fullscreen');
    const fsEnter = fsButton.innerHTML;
    // 영상+채팅 전체 화면 단추도 같다 — 예전엔 영상 전체 화면 단추만 바뀌어, ⌃⌘F 로 들어간 뒤 이 단추는 '들어가기'로 남았다.
    const fsChat = root.querySelector('#ctl-fullscreen-chat');
    document.addEventListener('fullscreenchange', () => {
      const on = document.fullscreenElement === this.stage;
      fsButton.innerHTML = on ? ICON.fullscreenExit : fsEnter;
      fsButton.title = kbd(on ? '전체 화면 끝내기 (⇧⌘F · Esc)' : '영상 전체 화면 (⇧⌘F)');
      fsButton.setAttribute('aria-label', on ? '전체 화면 끝내기' : '영상 전체 화면');
      const chatOn = document.fullscreenElement === this.root;
      fsChat.innerHTML = chatOn ? ICON.fullscreenExit : ICON.chatFull;
      fsChat.title = kbd(chatOn ? '전체 화면 끝내기 (⌃⌘F · Esc)' : '영상+채팅 전체 화면 (⌃⌘F)');
      fsChat.setAttribute('aria-label', chatOn ? '전체 화면 끝내기' : '영상과 채팅 전체 화면');
    });

    this.playButton = root.querySelector('#ctl-play');
    this.liveButton = root.querySelector('#ctl-live');
    this.qualityButton = root.querySelector('#ctl-quality');
    this.qualityMenu = root.querySelector('.quality-menu');
    this.osd = document.createElement('div');
    this.osd.className = 'player-osd';
    // 보이는 OSD 는 꾸밈 — 낭독은 늘 있는 자리(announcePolite)로 한다(숨었다 나타나는 live 영역은 읽히지 않았다).
    this.osd.setAttribute('aria-hidden', 'true');
    this.osd.hidden = true;
    this.stage.append(this.osd);

    // 오류·종료 오버레이의 다시 시도
    const overlay = root.querySelector('.player-overlay');
    // 버튼 줄(viewer.js 가 '지난 다시보기'와 함께 만든다)이 있으면 그 맨 앞에 — 두 단추가 한 줄로 선다.
    const actions = overlay.querySelector('.overlay-actions');
    (actions || overlay).insertAdjacentHTML(actions ? 'afterbegin' : 'beforeend', '<button class="btn primary overlay-retry" hidden>다시 시도</button>');
    this.retry = overlay.querySelector('.overlay-retry');
    this.retry.addEventListener('click', () => {
      if (!viewer.channelId) return;
      // 키보드로 눌렀으면 재생 단추로 넘긴다 — 다시 여는 동안 이 단추가 숨어(hidden) 초점이 body 로 떨어졌다
      const kb = document.activeElement === this.retry;
      viewer.open(viewer.channelId, viewer.lastSettings);
      if (kb) this.playButton.focus({ preventScroll: true });
    });
    // 오버레이 표시·문구가 바뀔 때만 버튼을 맞춘다(버튼 자체는 감시하지 않는다 — 자기 변경으로 다시 깨지 않게).
    const label = overlay.querySelector('span');
    // [56차 MOTION-CSS01] 안내막은 투명(opacity 0)에서 --dur-3(260ms) 동안 페이드로 나타나는데 그 안 버튼 줄은 첫 프레임부터
    //   눌렸다 — 영상 가운데를 누르던 손이 막 나타나는(아직 안 보이는) '다시 시도'를 눌렀다. 안내막이 숨김→보임으로 바뀐 뒤
    //   페이드 동안의 포인터 클릭(detail>0)만 버린다(키보드 Enter·Space 는 detail 0 이라 그대로). 동작 줄이기면 페이드가 없어 막지 않는다.
    const OVERLAY_FADE_MS = 260;
    let overlayWasHidden = overlay.hidden;
    let overlayShownAt = -Infinity;
    overlay.addEventListener('click', (e) => {
      if (e.detail > 0 && e.target.closest?.('button') && performance.now() - overlayShownAt < OVERLAY_FADE_MS && !motionReduced()) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
    const sync = () => {
      if (overlayWasHidden && !overlay.hidden) overlayShownAt = performance.now();
      overlayWasHidden = overlay.hidden;
      const ended = overlay.classList.contains('ended') || /종료/.test(label.textContent);
      const shown = !overlay.hidden && (overlay.classList.contains('error') || ended);
      if (this.retry.hidden !== !shown) this.retry.hidden = !shown;
      // 멈춰 둔 채 끝난 방송이 다시 켜졌으면(29차, viewer.showResumeHeld) '이어 보기'.
      const text = overlay.classList.contains('resume-held') ? '이어 보기' : ended ? '다시 확인' : '다시 시도';
      if (this.retry.textContent !== text) this.retry.textContent = text;
      // 줄 안 단추가 모두 숨으면 줄도 숨긴다 — 빈 줄이 안내막 세로 간격을 한 칸 더 벌렸다.
      if (actions) {
        const empty = [...actions.children].every((b) => b.hidden);
        if (actions.hidden !== empty) actions.hidden = empty;
      }
    };
    new MutationObserver(sync).observe(overlay, { attributes: true, attributeFilter: ['hidden', 'class'] });
    if (actions) new MutationObserver(sync).observe(actions, { attributes: true, attributeFilter: ['hidden'], subtree: true });
    new MutationObserver(sync).observe(label, { childList: true, characterData: true, subtree: true });

    this.playButton.addEventListener('click', () => this.togglePlay());
    this.liveButton.addEventListener('click', () => this.goLive());
    this.qualityButton.addEventListener('click', (e) => { e.stopPropagation(); this.toggleQualityMenu(); });
    this.qualityMenu.addEventListener('click', (e) => {
      const item = e.target.closest('[data-level]');
      if (item) this.chooseLevel(Number(item.dataset.level));
    });
    document.addEventListener('pointerdown', (e) => {
      if (this.qualityMenu.hidden) return;
      if (this.qualityMenu.contains(e.target) || e.target.closest?.('#ctl-quality, .vt-q-badge')) return;
      this.closeQualityMenu();
    });
    // 메뉴 키보드 — ↑↓ 로 항목 이동, Esc 로 닫고 연 버튼으로 초점을 돌려준다(L-7).
    this.qualityMenu.addEventListener('keydown', (e) => {
      const items = [...this.qualityMenu.querySelectorAll('[role="menuitemradio"]')];
      const i = items.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeQualityMenu(true);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (!items.length) return;
        const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
        items[next].focus();
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        items[e.key === 'Home' ? 0 : items.length - 1]?.focus();
      } else if (e.key === 'Tab') {
        this.closeQualityMenu();
      }
    });
    root.querySelector('#ctl-shot').addEventListener('click', () => this.screenshot());
    root.querySelector('#ctl-bookmark').addEventListener('click', () => this.bookmark());
    root.querySelector('#ctl-fullscreen-chat').addEventListener('click', () => this.fullscreen(true));
    this.stage.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    // 영상 자리만 — 컨트롤·패널·메뉴를 빠르게 두 번 눌러도 전체 화면이 되지 않게(멀티라이브 패인과 같게).
    this.stage.addEventListener('dblclick', (e) => {
      if (e.target.closest('.player-controls, .chzzk-bar, .player-panel, .player-stats, .stage-top, .quality-menu, .vt-menu, .player-overlay button, button, .sheet-scrim')) return;
      this.fullscreen(false);
    });

    viewer.player.onMessage((type, data) => this.onMessage(type, data));
    document.addEventListener('keydown', (e) => this.onKey(e));
    // 가려졌던 창이 다시 보이면 건너뛴 상태를 한 번 그린다(renderStatus 는 보이지 않는 동안 쉰다).
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.catchUp(); });
    // 재생 정보 칸은 Esc 로 먼저 닫는다 — 앱의 Esc(시청 화면 닫기)보다 앞(캡처)에서 받아, 칸만 닫고 방송은 그대로 둔다.
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !this.statsPanel.isOpen || this.root.hidden || e.defaultPrevented) return;
      // 앱 시트(단축키 도움말 등)·대화 상자의 Esc 는 그것만 닫는다 — 캡처라 시트보다 먼저 받아 뒤의 칸까지 닫았다(40차 T-D12).
      if (e.target?.closest?.('.sheet-scrim, .palette-scrim, [aria-modal="true"]')) return;
      // 위에 뜬 메뉴(화질·⋯·⚙)가 있으면 그것부터 닫게 둔다 — 예전엔 여기서 먼저 칸을 닫고 메뉴도 제 Esc 로 닫혀, Esc 한 번에 둘 다 사라졌다.
      if (this.root.querySelector(':is(.quality-menu, .vt-menu, .player-panel):not([hidden], .exit-ghost)')) return;
      // [65차] 채팅 쪽 팝업(이모티콘·자동완성·멘션 모음·후원 목록·우클릭 메뉴·닉네임 말풍선)도 — 그것들의 Esc 처리기는
      //   defaultPrevented 를 보지 않아, 칸이 먼저 닫히고 팝업도 닫혀 Esc 한 번에 둘이 사라졌다. 말풍선·메뉴는 문서 끝(overlayHost)에 뜬다.
      if (document.querySelector(':is(.emoji-picker, .chat-autocomplete, .chat-tray, .dp-panel):not([hidden], .exit-ghost), .ctx-menu, .design-menu, .user-pop:not(.exit-ghost)')) return;
      e.preventDefault();
      this.toggleStats(false);
    }, true);
    this.installOverlay();
  }

  /** 다시 보일 때(창 복귀·메뉴에서 돌아옴) — 쉬는 동안 건너뛴 그리기를 한 번. */
  catchUp() {
    if (this.offscreen) return;
    if (this.statusStale) this.renderStatus();
    this.renderStats();
  }

  /** 새로 열 때 — 앞 방송의 화질 목록·고른 화질·지연을 비운다(다음 playStarted·metrics 가 채운다). */
  resetStream() {
    this.levels = [];
    this.manualIndex = -1;
    this.currentHeight = 0;
    this.latency = 0;
    this.lastMetrics = null;
    // 앞 방송 진단은 지우고, [58차] 열 때 이미 떠난 진단 조회의 응답은 버린다 — 예전엔 채널을 바꾼 직후 앞 방송 진단이
    // 칸(복사 포함)에 한 번 다시 들어왔다.
    this.statsPanel.newStream();
    // (감사 0652-P01) 앞 방송의 OSD(볼륨 60% 등)도 걷는다 — 새 방송을 열자마자 옛 문구가 남아 보였다.
    clearTimeout(this.osdTimer);
    this.osd.hidden = true;
    this.renderStats();
  }

  get video() {
    const doc = this.viewer.player.iframe.contentDocument;
    return doc && doc.getElementById('video');
  }

  onMessage(type, data) {
    if (type === 'levels') {
      this.levels = qualityOptions(data.levels);
      if (typeof data.videoCodec === 'string') this.codec = data.videoCodec;
      // manual — 고른 화질(-1 자동). 예전 판 플레이어(current 만 보냄)는 current 로.
      this.manualIndex = typeof data.manual === 'number' ? data.manual : (typeof data.current === 'number' ? data.current : -1);
      this.renderQualityMenu();
    } else if (type === 'metrics') {
      if (typeof data.latency === 'number') this.latency = data.latency;
      // 플레이어는 videoHeight 를 보낸다(currentLevelHeight 는 예전 이름) — 예전엔 이 값이 늘 비어 있었다.
      const h = data.videoHeight || data.currentLevelHeight;
      if (h) this.currentHeight = h;
      this.lastMetrics = data;
      if (this.statsPanel.isOpen) this.renderStats();
      // 열린 화질 메뉴의 '자동 · 지금 N p' — 자동 화질이 바뀌었을 때만 다시 그린다.
      if (!this.qualityMenu.hidden && this.levels.length) this.syncAutoNow();
      if (typeof data.videoCodec === 'string') this.codec = data.videoCodec;
      this.renderStatus();
    } else if (type === 'playStarted' || type === 'playbackState') {
      // 재생이 (다시) 시작되면 화질 상태를 플레이어에서 다시 읽는다 — 다시 연결·채널 전환·정지 복구는 hls 를 새로 만들어
      // 고른 화질이 '자동'으로 풀리는데, 단추·배지는 메뉴를 열 때까지 옛 '720p' 로 남았다.
      if (type === 'playStarted') this.viewer.player.call('getLevels');
      this.renderStatus();
    } else if (type === 'screenshot') {
      this.saveScreenshot(data);
    } else if (type === 'transportIntent') {
      this.adoptTransportIntent(Boolean(data.paused));
    }
  }

  /** 보이지 않는 시청 화면인가 — 다른 메뉴로 옮겨 소리만 나거나(#viewer 숨김) 창이 가려졌다. */
  get offscreen() {
    return this.root.hidden || document.hidden;
  }

  renderStatus() {
    // 보이지 않으면 그리지 않는다 — 2초마다 오는 지표마다 단추 글자·배지를 숨은 화면에 썼다. 다시 보이면(reveal·visibilitychange) 한 번 그린다.
    if (this.offscreen) { this.statusStale = true; return; }
    this.statusStale = false;
    const v = this.video;
    const paused = !v || v.paused;
    const pausedShown = Boolean(v && v.paused && v.readyState > 0);
    // [55차 A] 가운데 '재생'을 키보드로 눌러 재개하면 그 단추가 사라진다(display:none) — 초점을 아래 막대 재생 단추로 넘긴다.
    const handOff = !pausedShown && this.center && document.activeElement === this.center;
    this.stage.classList.toggle('paused', pausedShown);
    // 버퍼링 표시는 미디어 이벤트가 켜고 끄지만, 이벤트를 놓쳐도 데이터가 충분하면 지운다.
    if (v && v.readyState >= 3) this.stage.classList.remove('buffering');
    // 멈춤 ↔ 재생이 바뀔 때만 깨운다 — 멈추면 막대를 보이고, 다시 재생하면 2.5초 뒤 숨긴다(지표마다 깨우지 않는다).
    if (pausedShown !== this.wasPaused) {
      this.wasPaused = pausedShown;
      this.wake?.();
    }
    if (this.playButton.dataset.paused !== String(paused)) {
      this.playButton.dataset.paused = String(paused);
      this.playButton.innerHTML = paused ? ICON.play : ICON.pause;
      this.playButton.title = paused ? '재생 (Space)' : '일시정지 (Space)';
      // 스크린리더도 지금 누르면 무엇이 되는지 알게(M-7) — title 만 바뀌고 aria-label 은 "일시정지"로 고정이었다.
      this.playButton.setAttribute('aria-label', paused ? '재생' : '일시정지');
    }
    if (handOff) this.playButton.focus({ preventScroll: true });
    const badge = liveBadgeState(this.latency);
    // 바뀔 때만 쓴다(지표는 2초마다 온다).
    if (this.liveButton.textContent !== badge.text) {
      this.liveButton.textContent = badge.text;
      this.liveButton.setAttribute('aria-label', badge.behind ? `실시간 위치로 이동 (${Math.round(this.latency)}초 뒤처짐)` : '라이브로 이동');
    }
    this.liveButton.classList.toggle('behind', badge.behind || paused);
    // 라이브 끝이면 숨긴다 — "LIVE" 는 위쪽 방송 정보 칩이 이미 보여 준다. 늦어지면 "-N초"(누르면 따라잡기)로 나타난다.
    // 멈췄거나 배속을 바꿨으면 늘 보인다 — 안내("LIVE 를 누르면 1배속")가 가리키는 단추가 사라져 있었다(감사 UX-H13).
    // 배속은 사용자가 고른 값으로 본다 — 플레이어가 지연을 따라잡느라 잠깐 1.03배로 돌면(video.playbackRate) 예전엔
    // 'LIVE' 칩이 저절로 떴다 사라지기를 되풀이했다.
    const atEdge = !badge.behind && !paused && (this.viewer.panel?.rate ?? 1) === 1;
    // 키보드로 '-N초' 칩을 눌러 따라잡으면 칩이 숨어(display:none) 초점이 body 로 떨어졌다 — 재생 단추로 넘긴다(가운데 단추 handOff 와 같게)
    if (atEdge && document.activeElement === this.liveButton) this.playButton?.focus({ preventScroll: true });
    this.liveButton.classList.toggle('at-edge', atEdge);
    const auto = this.manualIndex < 0;
    // 직접 고른 화질은 고른 높이로 — 바꾼 직후엔 영상이 아직 앞 화질이라 720p 를 골라도 1080p 로 보였다.
    const chosen = auto ? null : this.levels.find((l) => l.index === this.manualIndex);
    const height = (chosen && chosen.height) || (v && v.videoHeight) || this.currentHeight;
    const qText = height ? `${auto ? '자동 · ' : ''}${height}p` : '자동';
    if (this.qualityButton.textContent !== qText) { this.qualityButton.textContent = qText; this.qualityButton.setAttribute('aria-label', `화질: ${qText}`); } // [69차] 이름에 '화질'
    // 코덱은 지금 받는 레벨 것 — 직접 고른 직후엔 아직 앞 레벨이라 고른 항목의 코덱을 쓴다.
    const codec = (chosen && chosen.codec) || this.codec || '';
    this.viewer.topbar?.syncBadge({ height, latency: this.latency, auto, codec });
  }

  togglePlay() {
    const v = this.video;
    if (!v) return;
    const pausing = !v.paused;
    // 사람이 멈춘 뜻 — 멈춘 채 방송이 끝났다 다시 켜지면 저절로 이어 보지 않는다(viewer.watchForRestart).
    this.userPaused = pausing;
    this.viewer.player.call(pausing ? 'pause' : 'play');
    // 코디네이터도 알게 한다 — 멈춘 동안 재연결이 저절로 다시 재생하지 않게(재개 때 엔진 오류면 그때 다시 붙는다).
    api.playerSetPaused(pausing).catch(() => {});
    setTimeout(() => this.renderStatus(), 150);
  }

  /**
   * PiP 창의 재생/일시정지 단추(페이지 'transportIntent', 29차) — 페이지는 이미 그 상태다. 뜻·코디네이터·단추만 맞춘다
   * (togglePlay·setPaused 는 지금 영상 상태를 보고 뒤집거나 건너뛰므로 쓰지 않는다). 예전엔 코디네이터가 몰라 멈춘 동안
   * 재연결이 저절로 다시 재생했고, 멈춘 채 끝난 방송이 다시 켜지면 이어 봤다.
   */
  adoptTransportIntent(paused) {
    this.userPaused = paused;
    api.playerSetPaused(paused).catch(() => {});
    this.renderStatus();
  }

  /**
   * 자동 종료(sleep-timer.js 'cview:sleep', 30차) — 멈춘 뜻을 세우고 코디네이터에도 알린다. 예전엔 영상이 그 순간 재생 중일 때만
   * 멈춰서, 재연결·연결 중(영상이 비어 paused)에 울리면 그냥 지나가 곧 다시 붙은 방송이 계속 소리를 냈고, 끝난·꺼진 방송 화면에서
   * 다시 켜지기를 기다리던 중이면 잠든 뒤 방송이 켜지자 저절로 재생했다. 이제 그 기다림도 '이어 보기'로 멈춰 둔다.
   */
  sleepStop() {
    const viewer = this.viewer;
    if (!viewer.isPlaying) return;
    viewer.pausedAtEnd = true; // 끝난·꺼진 방송이 다시 켜져도 저절로 이어 보지 않는다(viewer.watchForRestart)
    if (this.userPaused) return;
    this.userPaused = true;
    // 이미 멈춰 있어도(재연결·연결 중) 페이지의 재생 뜻을 내린다 — 복구가 끝나며 저절로 다시 틀지 않게.
    viewer.player.call('pause');
    api.playerSetPaused(true).catch(() => {});
    setTimeout(() => this.renderStatus(), 150);
  }

  /** 시스템 '지금 재생 중'(macOS 제어 센터·키보드 미디어 키)의 재생·일시정지 — 화면 단추와 같은 길(코디네이터에도 알림)로.
   *  예전엔 페이지만 멈춰, 멈춘 동안 토큰 만료·네트워크 오류가 오면 재연결이 저절로 다시 재생했다(21차 #1 의 다른 입구). */
  setPaused(paused) {
    const v = this.video;
    if (!v || v.paused === paused) return;
    this.togglePlay();
  }

  goLive() {
    const v = this.video;
    if (v && v.paused) { this.userPaused = false; this.viewer.player.call('play'); api.playerSetPaused(false).catch(() => {}); }
    if (v && v.playbackRate !== 1) this.viewer.player.call('setRate', 1);
    this.viewer.panel?.resetRate(); // 열린 ⚙ '재생' 탭의 배속 단추도 1x 로
    this.toLiveEdge();
    this.flash('라이브로 이동');
  }

  /** 라이브 끝으로 — 메모리 기록(로컬 타임시프트)을 되감아 보는 중이면 앱이 원래 라이브 주소를 다시 싣고,
   *  아니면 페이지 안에서 옮긴다(종전 그대로 바로). 기록 재생목록의 끝은 라이브가 아니라 seekToLiveEdge 로는 돌아오지 못한다. */
  toLiveEdge() {
    const v = this.viewer;
    if (!v.localRewind) {
      v.player.call('seekToLiveEdge');
      return;
    }
    v.localRewind = false;
    api.playerExitRewind()
      .then((exited) => { if (!exited) v.player.call('seekToLiveEdge'); })
      .catch(() => v.player.call('seekToLiveEdge'));
  }

  /**
   * 재생 속도 한 칸 올리기·내리기(30차, ⇧, ⇧. = < >) — ⚙ '재생' 탭과 같은 값(RATES). 되감아 보던 것을 빨리 따라잡거나
   * 천천히 볼 때 패널을 열지 않아도 된다. 1배속으로 돌아오면 LIVE 칩이 다시 숨는다(renderStatus).
   */
  stepRate(dir) {
    const panel = this.viewer.panel;
    if (!panel) return;
    const next = nextRate(panel.rate, dir);
    if (next === panel.rate) { this.flash(dir > 0 ? `가장 빠른 속도입니다 (${next}배속)` : `가장 느린 속도입니다 (${next}배속)`); return; }
    panel.setRate(next);
    this.renderStatus();
  }

  /**
   * 재생 정보 칸(I) 열기·닫기 — 단축키·위 막대 ⋯·시청 화면이 이 이름으로 부른다(PlaybackStatsPanel 로 넘긴다).
   * @param {boolean} [force] @param {{ quiet?: boolean }} [opts]
   */
  toggleStats(force, opts) {
    this.statsPanel.toggle(force, opts);
  }

  /** 재생 정보 칸 다시 그리기(열려 있고 보일 때만, 아니면 진단 조회를 멈춘다). */
  renderStats() {
    this.statsPanel.render();
  }

  /** PiP — 단일 시청 화면의 영상. */
  async togglePip() {
    const label = await togglePipFor(this.video);
    if (label) this.flash(label);
  }
}

mixMethods(ViewerControls, overlayMethods);
mixMethods(ViewerControls, qualityMethods);
mixMethods(ViewerControls, inputMethods);
