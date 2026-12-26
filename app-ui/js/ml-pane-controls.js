// 멀티라이브 패인 재생 컨트롤 — 치지직 플레이어식 아래 막대를 패인마다 작게.
//
// 재생/일시정지 · 소리(아이콘에 올리면 볼륨 펼침) · LIVE(지연 따라잡기) · 화질/지연 톱니 메뉴 · PiP · 크게 · 전체 화면.
// 단일 시청 화면(viewer-controls.js)의 화질 목록·LIVE 배지·PiP 코드를 같이 쓴다.
// - 들리는 패인은 Rust 가 setVolume(0/1) 로 정한다. 패인 볼륨은 그 위에 곱하는 배율이라
//   여러 소리 모드와 함께 써도 서로 덮어쓰지 않는다.
// - 마우스를 움직이면 나타나고 재생 중 2.5초 가만히 있으면 커서와 함께 숨는다. 일시정지·메뉴 열림이면 계속 보인다.
// - 모든 패인 ⚙ 에 '선명도'(끔·약·중·강 + 크게 볼 때만 적용, sharpness.js) — 예전 '선명한 화면'과 '업스케일'을
//   합친 전역 설정이다. 단독 보기 무대 패인만 확대(업스케일)를 허용하고, 그리드 패인은 윤곽만 또렷하게 한다.
// - 라이브 단독 보기의 무대 패인(setStage)은 ⚙ 에 예전 시청 화면 고급 패널의 재생 도구를 더 보인다 —
//   배속·화면 꽉 채우기·자동 밝기·색 보정·픽셀 그대로 확대·이퀄라이저(Windows). 배속 말고는 전역 플레이어
//   설정(player-tools.js)이라 시청 화면과 같은 값을 쓰고, 무대에 오를 때·새 재생마다 다시 걸고 내려오면 되돌린다.
//   그리드 패인은 작고 여러 개라 화질·지연·선명도·채널별 색 보정만 둔다.
// 역할별 파일로 나눴다(모듈 분할) — 여기엔 생성자·자동 숨김·상태 맞추기·누르기·재생/멈춤/LIVE 만 남기고 mixMethods 로 붙인다:
//   ml-pane-controls-menu(메뉴 키보드·아이콘·마크업), -gear(⚙ 화질·지연), -stage(무대 재생 도구·선명도), -adjust(채널별 색 보정·볼륨).
//   남은 맨 이름 가져오기는 모듈 평가 순서를 예전과 같게 두려는 것이다.
import { api } from './api.js';
import { showSheet } from './app-sheets.js';
import { esc, toast, hideWithExit } from './dom.js';
import { qualityOptions, qualityBadgeLabel, liveBadgeState, togglePipFor, installVolumeReveal, toggleFullscreenOn, startupRows, supplyRows, AUTO_LEVEL_CMD } from './viewer-controls.js';
import { resetAdjust } from './picture.js';
import { sharpnessReady } from './sharpness.js';
import './ml-watch.js';
import { syncQualityBadge } from './watch-actions.js';
import { sleepLabel } from './sleep-timer.js';
import './support.js';
import { EQ_FREQS } from './player-tools.js';
import { mixMethods } from './mixin.js';
import { PANE_ICON, bindMenuKeys, focusFirstMenuItem, videoMenuHtml, lowMenuHtml, paneLabel } from './ml-pane-controls-menu.js';
import { gearMethods } from './ml-pane-controls-gear.js';
import { stageMethods } from './ml-pane-controls-stage.js';
import { adjustMethods } from './ml-pane-controls-adjust.js';

// 나눈 파일(모듈 분할) — 바깥에서 쓰던 이름은 여기서 그대로 내보낸다.
export { focusFirstMenuItem, bindMenuKeys, keepMenuItemInView, PANE_ICON, paneControlsHtml } from './ml-pane-controls-menu.js';
export { channelGain, rememberGain } from './ml-pane-controls-adjust.js';

const IDLE_MS = 2500;
const RECOVER_LABEL = { retry: '다시 연결', resume: '이어 보기', stop: '자동 재연결 중지' };

const PHASE_LABEL = { idle: '대기', connecting: '연결 중', buffering: '버퍼링', playing: '재생 중', paused: '일시정지', reconnecting: '다시 연결 중', streamEnded: '방송 종료', error: '오류' };
const SYNC_LABEL = { idle: '대기', synced: '맞춤', catchingUp: '따라잡는 중', slowingDown: '늦추는 중', seekRequired: '건너뛰기 필요' };

/** 재생 정보(코어 `player_stream_diagnostics`) → 시트 줄 [이름, 값]. 순수 함수 — 모르는 값은 줄을 뺀다. */
export function diagnosticsRows(d) {
  if (!d) return [];
  const num = (v, digits = 1) => (Number.isFinite(v) ? Number(v).toFixed(digits) : null);
  const phaseRaw = d.phase && typeof d.phase === 'object' ? d.phase.phase : d.phase;
  const rows = [['상태', `${PHASE_LABEL[phaseRaw] || phaseRaw || '-'}${d.userPaused ? ' (멈춤)' : ''}`]];
  if (Number.isFinite(d.uptimeSeconds)) { const h = Math.floor(d.uptimeSeconds / 3600); rows.push(['재생 시간', `${h ? `${h}시간 ` : ''}${Math.floor((d.uptimeSeconds % 3600) / 60)}분 ${Math.floor(d.uptimeSeconds % 60)}초`]); } // [69차] 한 화면 재생 정보처럼 시간 단위
  const q = d.quality;
  if (q) rows.push(['화질', [q.name || q.resolution, q.bandwidth > 0 ? `${(q.bandwidth / 1e6).toFixed(1)}Mbps` : '', q.frameRate ? `${Math.round(q.frameRate)}fps` : ''].filter(Boolean).join(' · ')]);
  const l = d.latency;
  if (l) {
    rows.push(['지연', `${num(l.ewmaLatency)}초 (목표 ${num(l.effectiveTargetLatency)}초)`]);
    rows.push(['지연 제어', `${SYNC_LABEL[l.syncState] || l.syncState} · ${num(l.playbackRate, 2)}배속 (최대 ${num(l.effectiveMaxRate, 2)})`]);
    if (l.recentRebuffers > 0) rows.push(['최근 1분 끊김', `${l.recentRebuffers}번`]);
  }
  if (d.reconnecting || d.reconnectAttempt > 0) rows.push(['다시 연결', `${d.reconnectAttempt} / ${d.reconnectMaxAttempts}`]);
  if (d.manifestRefreshFailures > 0) rows.push(['재생 목록 실패', `${d.manifestRefreshFailures}번`]);
  const p = d.proxy;
  if (p && p.active) {
    rows.push(['프록시 요청', `${Number(p.totalRequests || 0).toLocaleString('ko-KR')}개 · 오류 ${Number(p.errorCount || 0).toLocaleString('ko-KR')}개 (${num((p.errorRate || 0) * 100)}%)`]);
    if (p.segmentSamples > 0) rows.push(['조각 받기', `평균 ${Math.round(p.avgSegmentFetchMs)}ms · 첫 바이트 ${Math.round(p.avgSegmentTtfbMs)}ms`]);
    rows.push(['응답 시간', `평균 ${Math.round(p.avgResponseMs)}ms · 최대 ${Math.round(p.maxResponseMs)}ms`]);
    rows.push(...supplyRows(p));
  }
  return rows;
}

export class PaneControls {
  /**
   * @param {{ el: HTMLElement, bridge: import('./player.js').PlayerBridge }} pane
   * @param {{ makeAudible: () => void }} hooks
   */
  constructor(pane, hooks) {
    this.pane = pane;
    this.el = pane.el;
    this.bridge = pane.bridge;
    this.hooks = hooks;
    this.levels = [];
    this.manualIndex = -1;
    this.latency = 0;
    this.codec = '';
    this.gain = 1;
    this.audible = false;
    this.recovery = ''; // 상태 판이 복구를 기다리는가 — 'retry'(끝난 방송·멈춘 오류)·'resume'(다시 켜진 방송)·'stop'(자동 재연결 중)·''. multilive.renderPaneState 가 정한다
    this.stage = false; // 라이브 단독 보기의 무대 패인인가(multilive.render 가 정한다)
    this.rate = 1; // 이 재생의 배속 — 저장하지 않는다(새 재생·LIVE·무대에서 내려오면 1)
    this.playerSettings = null; // 무대일 때 쓰는 전역 플레이어 설정
    this.settingsSeq = 0;
    this.eqApplied = false;
    this.eq = { freqs: EQ_FREQS, presets: [] };
    this.sharpMsg = null; // 이 패인 플레이어가 마지막으로 알린 선명도 경로('sharpness')
    this.sharpSent = null; // 준비된 플레이어 문서에 마지막으로 보낸 setSharpness 인자(같으면 다시 보내지 않는다)
    this.playButton = this.el.querySelector('.ml-pane-bar [data-mp="play"]');
    this.liveButton = this.el.querySelector('[data-mp="live"]');
    this.liveLat = this.liveButton.querySelector('.ml-live-lat');
    this.gearMenu = this.el.querySelector('.ml-gear-menu');
    this.moreMenu = this.el.querySelector('.ml-more-pane');
    this.range = this.el.querySelector('.ml-vol-range');
    this.audioButton = this.el.querySelector('.ml-vol [data-ml="audio"]');

    this.el.addEventListener('click', (e) => this.onClick(e));
    bindMenuKeys(this.gearMenu);
    bindMenuKeys(this.moreMenu);
    // 앱 전체 Esc(app.js escapeTaken·closePopupsOnEscape)가 메뉴를 바로 숨겨도 단추의 펼침 상태가 따라오게 — 예전엔 마우스로
    // 연 ⚙·⋯·화질 배지가 Esc 로 닫힌 뒤에도 '펼침'으로 낭독됐다(시청 화면 ⋯ 메뉴는 viewer-topbar 가 이미 이렇게 한다).
    this.menuWatch = new MutationObserver(() => {
      // 접은 채팅의 '채팅' 단추가 열린 메뉴 위에 뜨지 않게(live-studio.css .pane-menu-open)
      const body = this.el.closest('.ml-body');
      body?.classList.toggle('pane-menu-open', Boolean(body.querySelector('.ml-pane-menu:not([hidden])')));
      for (const m of [this.gearMenu, this.moreMenu]) if (m.hidden && m.hasAttribute('popover')) this.dropMenu(m); // 앱 전체 Esc 가 바로 숨긴 메뉴
      if (this.menuOpen) return;
      let closed = false;
      for (const b of this.el.querySelectorAll('[data-mp="gear"], [data-mp="quality"], [data-mp="more"]')) {
        if (b.getAttribute('aria-expanded') === 'true') { b.setAttribute('aria-expanded', 'false'); closed = true; }
      }
      // [42차 C-0125-04] 앱 전체 Esc 가 메뉴를 바로 숨겼으면(closeMenus 를 거치지 않음) 메뉴가 열린 동안 놓아 둔 숨김도 다시 건다 —
      //   예전엔 메뉴만 닫히고 재생 막대가 새 입력이 올 때까지 떠 있었다. 멈춘 패인은 hide 가 그대로 띄워 둔다.
      if (closed && !this.idleTimer) this.wake();
    });
    for (const m of [this.gearMenu, this.moreMenu]) this.menuWatch.observe(m, { attributes: true, attributeFilter: ['hidden'] });
    // 메뉴 안의 Esc 는 메뉴가 먼저 받는다 — 앱 전체 Esc(app.js escapeTaken)가 먼저 숨기면 연 단추로 초점을 돌려주지 못했다
    // (단독 보기 위 막대 ⋯·화질 배지에서 Esc 를 누르면 초점이 body 로 떨어졌다).
    for (const m of [this.gearMenu, this.moreMenu]) {
      m.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        this.closeMenus();
        this.focusOpener();
      });
    }
    // 창이 좁아져 초점이 있던 막대 단추가 접히면 그 동작이 옮겨 간 ⋯ 로 초점을 잇는다 — 예전엔 Chromium 은 초점이 문서로 떨어지고 WebKit 은
    // 보이지 않는 단추에 남았다. 재는 것은 초점이 막대에 있을 때 크기가 바뀐 경우뿐이다.
    // 키보드 초점만 — 마우스로 누른 단추(Chromium 은 초점을 준다)가 막대와 함께 숨을 때까지 옮기면 막대가 다시 뜨고 Space 가 ⋯ 를 연다.
    this.el.addEventListener('focusin', (e) => { this.barFocus = e.target.closest?.(':is(.ml-pane-bar, .ml-pane-top) button:focus-visible') || null; });
    this.el.addEventListener('focusout', (e) => { if (e.relatedTarget || this.barFocus?.getClientRects().length) this.barFocus = null; else this.rescueFocus(); });
    this.foldWatch = new ResizeObserver(() => this.rescueFocus());
    this.foldWatch.observe(this.el);
    this.gearMenu.addEventListener('input', (e) => this.onAdjustInput(e));
    this.gearMenu.addEventListener('change', (e) => this.onMenuChange(e));
    this.range.addEventListener('input', () => { this.setGain(Number(this.range.value) / 100); this.noteUserGain(); });
    // 패인을 버리면(멀티라이브 여분 iframe 회수) 창·문서에 건 리스너를 한꺼번에 뗀다(destroy).
    this.abort = new AbortController();
    const { signal } = this.abort;
    this.volumeReveal = installVolumeReveal(this.el.querySelector('.ml-vol'), this.range, { signal });
    this.syncRangeFill();
    this.bridge.onMessage((type, data) => this.onMessage(type, data));
    // 선명도는 전역 — 어느 화면(다른 패인 ⚙·시청 화면·설정)에서 바꿔도 이 패인에 바로 다시 건다.
    window.addEventListener('cview:sharpness', () => {
      this.applySharpness();
      if (!this.gearMenu.hidden) this.renderGear();
      this.syncGearTitle();
    }, { signal });
    sharpnessReady().then(() => { this.applySharpness(); this.syncGearTitle(); });
    // 플레이어 문서가 새로 뜨면 볼륨 배율을 다시 걸고, 영상 위 휠을 받는다.
    this.bridge.iframe.addEventListener('load', () => { this.patchVolume(); this.hookWheel(); });
    this.el.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.hookWheel();

    const wake = () => this.wake();
    this.el.addEventListener('mousemove', wake);
    this.el.addEventListener('mousedown', wake);
    this.el.addEventListener('mouseleave', () => this.idleIn(400));
    this.el.addEventListener('focusin', wake);
    // 초점이 패인을 떠나면 놓아 둔 숨김을 다시 예약한다(hide 가 초점이 머무는 동안 타이머를 놓는다 — 41차 M-25).
    // 막대와 함께 숨은 단추(격자의 .ml-sec)에서 빠진 초점은 떠난 것이 아니다 — 막 숨은 막대가 한 번 더 떴다.
    this.el.addEventListener('focusout', (e) => { if (e.target.getClientRects().length && !this.el.contains(e.relatedTarget) && !this.idleTimer && !this.el.classList.contains('paused')) this.wake(); });
    // 패인 밖을 누르거나 Esc 면 메뉴를 닫는다.
    document.addEventListener('pointerdown', (e) => { if (this.menuOpen && !this.el.contains(e.target)) this.closeMenus(); }, { signal });
    window.addEventListener('resize', () => { if (this.menuOpen) this.fitMenu(); }, { signal });
    // 전체 화면이면 단추 그림·이름을 '끝내기'로 — 예전엔 들어가도 같은 그림·'전체 화면'이라 누르면 끝나는 줄 알 수 없었다.
    document.addEventListener('fullscreenchange', () => this.syncFullscreenButton(), { signal });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !this.menuOpen) return;
      // 메뉴 안에서 Esc 면 연 버튼으로 초점을 돌려준다(메뉴가 숨으며 초점이 body 로 떨어진다)
      const back = this.el.contains(document.activeElement) && document.activeElement.closest('.ml-pane-menu');
      e.preventDefault();
      this.closeMenus();
      if (back) this.focusOpener();
    }, { signal });
  }

  /** 패인을 버릴 때 — 창·문서 리스너와 타이머를 놓는다(패인 요소는 부르는 쪽이 지운다). */
  destroy() {
    this.abort.abort();
    this.menuWatch?.disconnect();
    this.foldWatch?.disconnect();
    clearTimeout(this.idleTimer);
    this.volumeReveal?.reset?.(); // [55차 C] 볼륨 펼침의 닫기 예약도 놓는다(감사 1110-CORR03)
  }

  get video() {
    try { return this.bridge.iframe.contentDocument?.getElementById('video') || null; } catch { return null; }
  }

  // ── 영상 우선 배치 ─────────────────────────

  /** 영상 우선 배치의 고르기 단추·더 보기 항목을 넣고 걷는다 — 꺼져 있으면 예전 DOM 그대로다. */
  setVideo(on) {
    if (on === Boolean(this.ident)) return;
    if (!on) {
      const had = this.ident.contains(document.activeElement) || this.videoMenu.contains(document.activeElement);
      this.closeMenus();
      this.ident.remove();
      this.videoMenu.remove();
      this.ident = this.videoMenu = this.menuVol = null;
      this.identInfo = null;
      delete this.el.dataset.mlMain;
      if (had) this.el.querySelector('.ml-pane-top [data-mp="more"]')?.focus({ preventScroll: true });
      return;
    }
    this.ident = document.createElement('button');
    this.ident.className = 'ml-ident';
    this.ident.dataset.ml = 'select';
    this.el.querySelector('.studio-caption').append(this.ident); // 맨 앞은 번호 자리다(multilive.js renderPane 이 첫 자식에 번호를 쓴다)
    this.moreMenu.insertAdjacentHTML('beforeend', videoMenuHtml());
    this.videoMenu = this.moreMenu.lastElementChild;
    this.menuVol = this.videoMenu.querySelector('input');
    this.menuVol.addEventListener('input', () => { this.range.value = this.menuVol.value; this.setGain(Number(this.range.value) / 100); this.noteUserGain(); });
  }

  /** 고르기 단추의 이름과 번호 — 같은 값이면 쓰지 않는다(700ms 마다도 불린다). */
  syncIdent(info = this.identInfo) {
    if (!this.ident || !info) return;
    this.identInfo = info;
    const label = paneLabel({ ...info, heard: this.el.classList.contains('audible') });
    if (this.ident.getAttribute('aria-label') !== label) this.ident.setAttribute('aria-label', label);
    const pressed = String(Boolean(info.selected));
    if (this.ident.getAttribute('aria-pressed') !== pressed) this.ident.setAttribute('aria-pressed', pressed);
    if ((this.el.dataset.mlMain || '') !== info.main) { if (info.main) this.el.dataset.mlMain = info.main; else delete this.el.dataset.mlMain; }
    const more = this.moreButton ||= this.el.querySelector('.ml-pane-top [data-mp="more"]');
    if (more.dataset.n !== String(info.n)) more.dataset.n = String(info.n);
  }

  // ── 자동 숨김 ─────────────────────────────

  get menuOpen() { return !this.gearMenu.hidden || !this.moreMenu.hidden; }

  wake() {
    if (!this.el.classList.contains('ctl-visible')) this.el.classList.add('ctl-visible');
    if (this.el.classList.contains('idle')) this.el.classList.remove('idle');
    this.idleIn(IDLE_MS);
  }

  /**
   * ms 뒤에 숨긴다 — [42차 C-0110-07] 마감 시각만 밀고 타이머는 하나를 다시 쓴다(시청 화면 viewer-controls 와 같다). 예전엔 패인 위
   * mousemove 마다 타이머를 지우고 새로 걸었다(포인터를 움직이는 동안 초당 수십 번). 마감이 앞당겨지면(패인 밖 400ms) 다시 건다.
   */
  idleIn(ms) {
    const at = performance.now() + ms;
    if (this.idleTimer && at >= this.idleAt) { this.idleAt = at; return; }
    clearTimeout(this.idleTimer);
    this.idleAt = at;
    const token = this.idleTok = {}; // 놓쳐 남은 옛 사슬은 스스로 멈춘다
    const tick = () => {
      if (this.idleTok !== token) return;
      const left = this.idleAt - performance.now();
      if (left > 16) { this.idleTimer = setTimeout(tick, left); return; }
      this.idleTimer = null;
      this.hide();
    };
    this.idleTimer = setTimeout(tick, ms);
  }

  hide() {
    // [41차 M-25] 메뉴가 열렸으면 :hover 조회 없이 바로 — 아래에서 타이머를 놓는다.
    const hovering = !this.menuOpen && Boolean(this.el.querySelector('.ml-pane-bar:hover, .ml-pane-top:hover, .ml-pane-menu:hover, :is(button, input, select):focus-visible'));
    // 멈춘 패인은 막대를 띄운 채 타이머를 놓는다(39차 A-PLAY08) — 예전엔 2.5초마다 wake→hide 를 되풀이해 멈춘 패인마다
    // 분당 24번 깨어났다. 재생이 다시 시작되면 sync() 가, 채널이 바뀌면 reset() 이 숨김을 다시 예약한다.
    if (this.el.classList.contains('paused')) {
      this.el.classList.add('ctl-visible');
      this.el.classList.remove('idle');
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
      return;
    }
    // [41차 M-25] 메뉴가 열렸거나 막대 위에 머무는(초점 포함) 동안은 타이머를 놓고 막대를 띄워 둔다 — 예전엔 2.5초마다
    //   :hover·:focus-visible 조회와 재예약을 되풀이했다(메뉴 연 채 재생하면 분당 24번). 메뉴 닫기(closeMenus)·패인 밖으로
    //   나가기(mouseleave)·초점이 패인을 떠나기(focusout)·다시 움직이기(mousemove)가 숨김을 다시 예약한다.
    if (this.menuOpen || hovering) {
      this.el.classList.add('ctl-visible');
      this.el.classList.remove('idle');
      this.idleTimer = null;
      return;
    }
    if (this.volumeReveal.isOpen()) { this.wake(); return; }
    this.idleTimer = null;
    this.el.classList.remove('ctl-visible');
    this.el.classList.toggle('idle', this.el.matches(':hover'));
  }

  closeMenus() {
    const was = this.menuOpen;
    // 키보드로 고른 항목과 함께 초점이 사라지면 연 단추로 돌려준다 — 화질을 고른 뒤 Tab 이 문서 처음부터 시작했다. 시트 등으로 옮겨 간
    //   초점은 두고, 마우스로 고른 때도 두지 않는다(단추에 초점이 남으면 Space 가 재생이 아니라 메뉴를 연다).
    const at = was ? document.activeElement : null;
    if (at?.matches?.('.ml-pane-menu :focus-visible') && this.el.contains(at)) (this.ident && !this.menuButton?.getClientRects().length ? this.el.querySelector('.ml-pane-top [data-mp="more"]') : this.menuButton)?.focus({ preventScroll: true });
    // 맨 위 층에 띄운 메뉴(liftMenu)는 퇴장 복제 없이 걷는다 — 복제는 맨 위 층에 오르지 못해 칸 안에서 잘려 보인다
    for (const m of [this.gearMenu, this.moreMenu]) if (m.hasAttribute('popover')) this.dropMenu(m);
    if (was) { hideWithExit(this.gearMenu); hideWithExit(this.moreMenu); }
    // [55차 C] 닫힌 메뉴의 단추는 다시 쓰지 않는다 — 재생 단추를 누를 때마다 세 단추의 aria-expanded 를 같은 값으로 다시 썼다(감사 1054-P03).
    for (const b of this.el.querySelectorAll('[data-mp="gear"], [data-mp="quality"], [data-mp="more"]')) if (b.getAttribute('aria-expanded') !== 'false') b.setAttribute('aria-expanded', 'false');
    // 메뉴가 열린 동안 놓아 둔 숨김을 다시 예약한다(41차 M-25). 멈춘 패인은 hide 가 그대로 띄워 둔다.
    if (was && !this.idleTimer) this.wake();
  }

  // ── 상태 ─────────────────────────────────

  onMessage(type, data) {
    if (type === 'levels') {
      this.levels = qualityOptions(data.levels);
      if (typeof data.videoCodec === 'string') this.codec = data.videoCodec;
      // manual — 고른 화질(-1 자동). current 는 지금 재생 중인 화질이라 자동에서도 0 이상이다.
      this.manualIndex = typeof data.manual === 'number' ? data.manual : (typeof data.current === 'number' ? data.current : this.manualIndex);
      // [54차 C] 메뉴 전체가 아니라 화질 칸만 다시 쓴다 — 목록이 올 때마다 ⚙ 전체를 innerHTML 로 바꿔, 끄던 색 보정·이퀄라이저
      //   슬라이더가 문서에서 떨어져 나갔다(같은 목록이 다시 와도 매번). 바뀐 것이 없으면 쓰지 않는다.
      if (!this.gearMenu.hidden) this.syncGearLevels();
    } else if (type === 'transportIntent') {
      // PiP 창의 재생/일시정지 단추(29차) — 페이지는 이미 그 상태다. 패인 코디네이터·세션(끝난 방송 기다림)에만 알리고 단추를 맞춘다.
      this.userPaused = Boolean(data.paused); // [54차 C] 첫 프레임 감시(multilive watchFirstFrame)가 사용자 멈춤을 안다
      this.hooks.onTransport?.();
      const id = this.pane && this.pane.sessionId;
      if (id) api.multiLiveSetPaused(id, Boolean(data.paused)).catch(() => {});
      this.sync(this.audible);
    } else if (type === 'metrics') {
      this.lastMetrics = data;
      if (typeof data.latency === 'number') this.latency = data.latency;
      if (typeof data.videoCodec === 'string') this.codec = data.videoCodec;
      // 열린 ⚙ 의 '자동 · 지금 N p' — 자동 화질이 바뀌었을 때만 다시 그린다.
      // 메뉴를 통째로 다시 그리지 않고 그 글자만(색 보정 슬라이더를 끄는 중이어도 끊기지 않게).
      if (!this.gearMenu.hidden && this.manualIndex < 0 && data.videoHeight > 0 && data.videoHeight !== this.gearAutoNow) this.syncAutoNow(data.videoHeight);
    } else if (type === 'playbackState') {
      this.el.classList.toggle('buffering', data.state === 'stalled');
    } else if (type === 'sharpness') {
      this.sharpMsg = data;
      this.syncSharpnessNote();
    } else if (type === 'playStarted' || type === 'ready') {
      this.patchVolume();
      this.applyPicture();
      this.applySharpness(true); // 새 플레이어 문서·새 재생 — 앞 문서에 보낸 값은 사라졌다
      // 재생이 새로 시작되면 화질을 다시 읽는다 — 재시작(토큰 갱신·오류 복구·오프라인 뒤)은 새 hls 라 수동 화질이 풀리는데,
      // 예전엔 배지·⚙ 가 옛 '720p 수동'에 남았다(시청 화면 viewer-controls 와 같은 처리).
      if (type === 'playStarted') this.bridge.call('getLevels');
      if (this.stage) {
        // 새 재생·새 플레이어 문서는 1배속(예전 시청 화면과 같다) — 메뉴가 고른 배속과 어긋나지 않게 맞춘다.
        if (this.rate !== 1) this.normalRate();
        this.applyTools();
      }
    } else if (type === 'equalizer' && this.stage && data && data.ok === false) {
      toast('이퀄라이저를 켤 수 없습니다 — 이 방송은 오디오 처리를 쓸 수 없습니다');
    }
  }

  /**
   * 슬롯에 다른 세션이 들어왔을 때 — 앞 채널의 볼륨 배율(0 이면 새 채널도 무음)·되돌릴 볼륨·수동 화질·지연을 넘기지 않는다.
   * 화면 보정은 채널마다 기억하므로 setChannel 이 따로 건다.
   */
  reset() {
    const manual = this.manualIndex >= 0;
    // 같은 채널이 새 세션으로 다시 들어와도 setChannel 이 채널 몫 볼륨·화면 보정을 다시 걸게.
    this.channelId = null;
    clearTimeout(this.gainSaveTimer);
    this.gain = 1;
    this.lastGain = undefined;
    this.tempMuted = false;
    this.manualIndex = -1;
    this.latency = 0;
    this.codec = '';
    this.levels = [];
    // 앞 채널의 페이지 지표 — 남기면 새 채널 '재생 정보'에 앞 채널의 첫 재생 시간·재버퍼 수가 다음 지표(2초)까지 섞였다.
    this.lastMetrics = null;
    this.gearAutoNow = 0;
    this.audible = false;
    this.userPaused = false; // [54차 C] 앞 세션의 멈춤 의도를 넘기지 않는다
    this.rate = 1; // 새 채널의 플레이어는 1배속으로 시작한다(loadSource)
    this.range.value = '100';
    this.syncRangeFill();
    // [55차 C] 앞 방송의 휠 누적(300ms 안 40px)과 볼륨 펼침·닫기 예약을 넘기지 않는다(감사 1023-P02·1110-CORR03).
    this.wheelAcc = null;
    this.volumeReveal?.reset?.();
    this.closeMenus();
    const wasPaused = this.el.classList.contains('paused');
    this.el.classList.remove('audible', 'paused', 'buffering');
    // 멈춘 채 떠 있던 막대는 숨김 타이머가 없다 — 새 채널에서 다시 예약한다.
    if (wasPaused && this.el.classList.contains('ctl-visible')) this.wake();
    // 앞 채널에서 고른 화질 고정을 푼다(자동 — 매니저의 화질 상한은 그대로).
    if (manual) this.bridge.run(AUTO_LEVEL_CMD);
    this.patchVolume();
  }

  /** 전체 화면 단추 — 단독 보기에는 '영상과 채팅 전체 화면'이 나란히 있어, 이 단추는 영상만이라고 적는다. */
  syncFullscreenButton() {
    const btn = this.el.querySelector('[data-mp="fullscreen"]');
    if (!btn) return;
    const on = document.fullscreenElement === this.el;
    const key = `${on}|${this.stage}`;
    if (btn.dataset.fs === key) return;
    btn.dataset.fs = key;
    btn.innerHTML = on ? PANE_ICON.fullscreenExit : PANE_ICON.fullscreen;
    btn.title = on ? '전체 화면 끝내기 (Esc)' : this.stage ? '영상만 전체 화면 (더블클릭)' : '이 패인 전체 화면';
    btn.setAttribute('aria-label', on ? '전체 화면 끝내기' : this.stage ? '영상만 전체 화면' : '전체 화면');
  }

  /** 상태 판이 정한 복구 동작 — 바뀌었을 때만 막대를 다시 맞춘다. 막대에 쓰는 것은 단독 보기 무대와 늘 보이는 채널 칸이다(recoverMode). */
  setRecovery(mode) {
    if (this.recovery === mode) return;
    this.recovery = mode;
    this.sync(this.audible);
  }

  get recoverMode() {
    if (this.stage) return this.recovery;
    // 채널 칸은 막대가 늘 보인다 — 끝난 방송·멈춘 오류에 '일시정지'가 남지 않게. 자동 재연결 중에는 예전처럼 일시정지다.
    return this.el.dataset.deck && this.recovery !== 'stop' ? this.recovery : '';
  }

  /** 주기적으로(페이지가 보일 때) 영상 상태를 막대에 맞춘다. audible 은 Rust 가 정한 '들리는 패인'. */
  sync(audible) {
    this.audible = audible;
    // 소리 배지·초록 아이콘은 실제로 소리가 날 때만(볼륨 0 으로 끈 패인은 '소리 남'이 아니다).
    this.el.classList.toggle('audible', Boolean(audible) && this.gain > 0);
    const v = this.video;
    const paused = Boolean(v && v.paused && v.readyState > 0);
    if (paused !== this.el.classList.contains('paused')) {
      // [55차 C] 다시 재생되어 가운데 재생 단추가 사라지면 그 단추의 키보드 초점을 아래 막대의 재생 단추로 잇는다(감사 1126-P01).
      const handoff = !paused && document.activeElement?.classList?.contains('ml-center-play') && this.el.contains(document.activeElement);
      this.el.classList.toggle('paused', paused);
      // 멈추면 막대를 띄우고, 다시 재생하면 멈춘 동안 놓아 둔 숨김을 예약한다.
      this.wake();
      if (handoff) this.playButton.focus({ preventScroll: true });
    }
    // [42차 C-0110-05] 재버퍼 로더는 플레이어의 'stalled'(400ms 디바운스 뒤)·'playing' 보고(onMessage)가 켜고 끈다 — 예전엔 700ms 검사가
    //   readyState 만 보고 켜, 400ms 안에 풀리는 짧은 정체에도 로더가 떴고 보고가 없어 다음 검사까지 남았다. 여기선 걷기만 한다.
    // (감사 0234-P02) 멈춤은 걷는 조건에서 뺀다 — 재버퍼 중 멈췄다 다시 틀면 'stalled' 는 다시 오지 않아 로더가 사라진 채였다.
    //   멈춘 동안 로더는 CSS(.paused)가 가린다.
    if (this.el.classList.contains('buffering') && !(v && v.readyState > 0 && v.readyState < 3)) this.el.classList.remove('buffering');
    const recover = this.recoverMode;
    const playing = v && !v.paused && !recover;
    // 아이콘은 바뀔 때만 다시 그린다(700ms 마다 SVG 를 다시 파싱하지 않게).
    const playState = recover || String(Boolean(playing));
    if (this.playButton.dataset.playing !== playState) {
      this.playButton.dataset.playing = playState;
      this.playButton.innerHTML = playing || recover === 'stop' ? PANE_ICON.pause : recover === 'retry' ? PANE_ICON.retry : PANE_ICON.play;
      this.playButton.title = RECOVER_LABEL[recover] || (playing ? '일시정지' : '재생');
      // 낭독 이름도 — 예전엔 aria-label 이 '일시정지'로 굳어, 멈춘 패인에서 낭독기 사용자가 멈추려다 재생했다.
      this.playButton.setAttribute('aria-label', this.playButton.title);
    }
    const badge = liveBadgeState(this.latency);
    // 700ms 마다 패인 수만큼 돈다 — 같은 값을 다시 쓰면(텍스트 노드 교체·title) 매번 스타일·레이아웃이 무효화된다.
    // 낭독 이름('실시간으로 이동')은 고정이다 — 초마다 바뀌는 늦음을 이름에 넣으면 초점이 머무는 동안 거듭 읽힌다.
    if (this.liveLat.textContent !== badge.text) {
      this.liveLat.textContent = badge.text;
      this.liveButton.classList.toggle('no-lat', !badge.behind); // 늦음을 모르거나 멈춘 때 — 단독 보기는 수치 없이 '실시간으로'만
    }
    this.liveButton.classList.toggle('behind', badge.behind || !playing);
    // 라이브 끝이면 숨긴다 — "LIVE" 는 위쪽 방송 정보 칩이 이미 보여 준다. 늦어지면 "-N초"(누르면 따라잡기)로 나타난다.
    // 멈췄거나 배속을 바꿨으면 늘 보인다 — 메뉴 안내('LIVE 를 누르면 1배속으로 돌아갑니다')가 가리키는 단추가 1.5배·2배로
    // 지연이 줄면 숨어 버렸다(단독 시청 화면은 감사 UX-H13 에서 고침).
    const atEdge = !badge.behind && (!v || !v.paused) && this.rate === 1;
    if (atEdge !== this.liveButton.classList.contains('at-edge')) {
      // 키보드로 따라잡으면 누른 단추가 숨는다 — 옆 재생 단추로 초점을 넘긴다
      if (atEdge && document.activeElement === this.liveButton) this.playButton?.focus({ preventScroll: true });
      this.liveButton.classList.toggle('at-edge', atEdge);
    }
    const muted = !audible || this.gain === 0;
    const icon = muted ? PANE_ICON.muted : PANE_ICON.sound;
    if (this.audioButton.dataset.icon !== String(muted)) {
      this.audioButton.innerHTML = icon;
      this.audioButton.dataset.icon = String(muted);
    }
    const audioTitle = audible && this.gain > 0 ? '소리 끄기' : '이 패인 소리 켜기';
    if (this.audioButton.title !== audioTitle) {
      this.audioButton.title = audioTitle;
      // 낭독 이름이 '소리'로 굳어 이 패인이 들리는지 알 수 없었다 — 보이는 이름과 같게.
      this.audioButton.setAttribute('aria-label', audioTitle);
    }
    if (this.stage) this.syncQualityBadge();
    this.syncIdent();
  }

  /**
   * 단독 보기 배지는 지금 재생 중인 해상도, 메뉴의 체크 표시는 고른 화질이다.
   * 700ms 마다 돌므로 값이 바뀔 때만 쓴다. 늦어지면(8초 넘게) 경고 색 — 누르면 ⚙ 에서 '라이브로 이동'.
   */
  syncQualityBadge() {
    const b = this.qualityBadge || (this.qualityBadge = this.el.querySelector('.ml-q-badge'));
    if (!b) return;
    const v = this.video;
    const chosen = this.manualIndex >= 0 ? this.levels.find((l) => l.index === this.manualIndex) : null;
    const height = (v && v.videoHeight) || (chosen && chosen.height) || 0;
    // 그리기는 시청 화면 배지(viewer-topbar)와 공용 — watch-actions.js
    syncQualityBadge(b, { height, latency: this.latency, auto: this.manualIndex < 0, codec: this.currentCodec(chosen) },
      { prefix: 'ml-q', menu: '화질·지연 메뉴', describe: qualityBadgeLabel });
  }

  /** 지금 코덱(HEVC·H.264) — 직접 고른 직후엔 아직 앞 레벨이라 고른 항목의 코덱. 모르면 ''. */
  currentCodec(chosen) {
    return (chosen && chosen.codec) || this.codec || '';
  }

  // ── 동작 ─────────────────────────────────

  onClick(e) {
    const menuItem = e.target.closest('.ml-pane-menu [data-ml], .ml-pane-menu [data-mp], .ml-pane-menu [data-mw]');
    const action = e.target.closest('[data-mp]');
    if (!e.target.closest('.ml-pane-menu') && !e.target.closest('[data-mp="gear"], [data-mp="quality"], [data-mp="more"]')) this.closeMenus();
    // 화면 보정(선명한 화면·밝기 등)은 여러 번 만지므로 메뉴를 닫지 않는다.
    if (menuItem && !e.target.closest('[data-keep-open]')) setTimeout(() => this.closeMenus(), 0);
    if (!action) return;
    e.stopPropagation();
    switch (action.dataset.mp) {
      case 'play': this.togglePlay(); break;
      case 'live': this.goLive(); break;
      case 'gear':
      case 'quality': this.toggleMenu(this.gearMenu, action); break;
      case 'more': this.toggleMenu(this.moreMenu, action); break;
      case 'menu-gear': this.toggleMenu(this.gearMenu, this.el.querySelector('.ml-pane-top [data-mp="more"]')); break; // 더 보기 안의 재생 설정 — 닫으면 더 보기 단추로 돌아온다
      case 'pip': togglePipFor(this.video); break;
      case 'fullscreen': this.toggleFullscreen(); break;
      case 'level': this.chooseLevel(Number(action.dataset.level)); break;
      case 'sharpness': this.chooseSharpness(Number(action.dataset.sharpness)); break;
      case 'sharpness-enlarged': this.toggleEnlargedOnly(); break;
      case 'adjust-reset': resetAdjust(this.channelId); this.applyPicture(); this.renderGear(); break;
      case 'rate': this.setRate(Number(action.dataset.rate)); break;
      case 'latency': this.chooseLatency(action.dataset.preset); break;
      case 'tool': this.toggleTool(action.dataset.key); break;
      case 'eq': this.toggleEq(); break;
      case 'diag': this.showDiagnostics(); break;
      default: break;
    }
  }

  /** 메뉴를 연 단추로 초점을 돌려준다 — 그 단추가 접혀 사라졌으면 보이는 ⚙, 그것도 없으면 ⋯. */
  focusOpener() {
    const seen = (b) => b && b.getClientRects().length > 0;
    [this.menuButton, this.el.querySelector('.ml-pane-bar [data-mp="gear"]'), this.el.querySelector('.ml-pane-top [data-mp="more"]')].find(seen)?.focus({ preventScroll: true });
  }

  /** 초점이 있던 막대 단추가 접혀 보이지 않으면 ⋯ 로. 패인째 숨었거나(채널 바꾸기) 그사이 다른 곳으로 간 초점은 건드리지 않는다. */
  rescueFocus() {
    const b = this.barFocus;
    if (!b || b.getClientRects().length) return;
    this.barFocus = null;
    if (!this.el.getClientRects().length) return;
    const at = document.activeElement;
    if (at && at !== b && at !== document.body) return;
    this.el.querySelector('.ml-pane-top [data-mp="more"]')?.focus({ preventScroll: true });
  }

  /** 메뉴 열고 닫기 — opener 는 누른 단추(⚙ 는 아래 막대 톱니와 위 화질·지연 배지 둘이 연다). Esc 면 그 단추로 초점을 돌려준다. */
  toggleMenu(menu, opener = null) {
    const open = menu.hidden;
    this.closeMenus();
    if (!open) return;
    if (menu === this.gearMenu) {
      this.bridge.call('getLevels');
      this.renderGear();
      // 무대 패인 — 다른 곳(설정·시청 화면)에서 바꾼 플레이어 설정을 다시 읽는다. 값이 같으면 다시 그리지 않는다.
      if (this.stage) this.refreshSettings();
    }
    // [56차 C] 자동 종료 남은 시간은 메뉴를 열 때 맞춘다 — 닫힌 메뉴는 30초 주기에서 쓰지 않는다(ml-watch.js, 감사 1054-P02).
    const sleep = menu.querySelector('[data-mw="sleep"] > span');
    if (sleep) { const t = sleepLabel(); if (sleep.textContent !== t) sleep.textContent = t; }
    if (menu === this.moreMenu) { if (this.stage || this.ident) this.fillAbout(); else this.moreMenu.setAttribute('aria-label', '더 보기'); if (this.menuVol) this.menuVol.value = this.range.value; }
    menu.hidden = false;
    menu.scrollTop = 0; // 끝까지 내려 둔 채 닫았으면 첫 항목(키보드 초점)이 보이지 않았다
    this.menuButton = opener || this.el.querySelector(`${menu === this.gearMenu ? '.ml-pane-bar ' : ''}[data-mp="${menu === this.gearMenu ? 'gear' : 'more'}"]`);
    this.menuButton?.setAttribute('aria-expanded', 'true');
    this.fitMenu(menu);
    // 키보드로 열었으면 첫 항목으로 — 마우스로 열었으면 초점은 그대로(:focus-visible 이 아니다)
    if (this.menuButton?.matches(':focus-visible')) focusFirstMenuItem(menu);
    this.wake();
  }

  /** 낮은 칸 — 한 줄로 합친 막대에서 접힌 명령을 더 보기에 더한다. 높아지면 걷고, 그 안에 있던 초점은 더 보기 단추로 옮긴다. */
  setLow(on) {
    if (on === Boolean(this.lowMenu)) return;
    if (on) {
      this.moreMenu.insertAdjacentHTML('beforeend', lowMenuHtml());
      this.lowMenu = this.moreMenu.lastElementChild;
      return;
    }
    const had = this.lowMenu.contains(document.activeElement);
    this.lowMenu.remove();
    this.lowMenu = null;
    if (had) this.el.querySelector('.ml-pane-top [data-mp="more"]')?.focus({ preventScroll: true });
  }

  /**
   * 메뉴를 칸 밖으로 띄울지 정하고 자리를 맞춘다 — 영상 우선 배치는 늘, 기본 배치는 칸 안에서 잘릴 때만(세로로 넘치거나, 영상 위 채팅에 비키다 왼쪽이 칸 밖으로 나갈 때). 화질 목록은 메뉴를 연 뒤에 와서
   * 그때도 부른다. 예전엔 작은 칸(최소 창의 보조 칸)에서 ⚙ 여덟 항목 중 하나, ⋯ 아홉 항목 중 셋만 보였다. 단독 보기 무대는 제 규칙이 있다.
   */
  fitMenu(menu = this.gearMenu.hidden ? this.moreMenu : this.gearMenu) {
    if (menu.hidden) return;
    if (menu.hasAttribute('popover')) this.placeMenu(menu);
    else if (this.ident || (!this.stage && this.menuCut(menu))) this.liftMenu(menu);
  }

  /** 칸 안에 둔 메뉴가 잘리는가 — 여는 모션(배율)이 섞이지 않는 배치 값(offset*)으로 본다. */
  menuCut(menu) {
    return menu.scrollHeight > menu.clientHeight + 1 || menu.offsetLeft < 0 || menu.offsetTop < 0
      || menu.offsetLeft + menu.offsetWidth > this.el.clientWidth + 1 || menu.offsetTop + menu.offsetHeight > this.el.clientHeight + 1;
  }

  /**
   * 영상 우선 배치의 메뉴는 부모를 그대로 둔 채 맨 위 층(popover)에 띄운다 — 패인은 넘침을 자르므로 작은 칸에서는 두세 줄만 보였다.
   * 부모가 그대로라 누른 항목의 처리·바깥 누름·Esc 는 예전 길을 쓴다. 맨 위 층이 없는 엔진과 패인 전체 화면은 칸 안에서 굴린다(CSS).
   */
  liftMenu(menu) {
    if (typeof menu.showPopover !== 'function' || document.fullscreenElement) return;
    menu.setAttribute('popover', 'manual');
    try { menu.showPopover(); } catch { menu.removeAttribute('popover'); return; }
    this.placeMenu(menu);
  }

  /** 띄운 메뉴의 자리 — 단추 아래, 모자라면 위, 둘 다 모자라면 창 높이에 맞춰 안에서 굴린다. 창 가장자리 8px. */
  placeMenu(menu = [this.gearMenu, this.moreMenu].find((m) => !m.hidden && m.hasAttribute('popover'))) {
    if (!menu) return;
    const opener = this.menuButton?.getClientRects().length ? this.menuButton : this.el;
    const o = opener.getBoundingClientRect();
    const s = menu.style;
    s.maxHeight = 'none';
    // 여는 모션(배율·이동)이 섞이지 않는 배치 크기로 셈한다. 앱 화면 크기(조상 배율)는 패인에서 읽는다.
    const ratio = this.el.offsetWidth ? this.el.getBoundingClientRect().width / this.el.offsetWidth : 1;
    const k = Math.abs(ratio - 1) < 0.01 ? 1 : ratio;
    const w = menu.offsetWidth * k;
    const h = menu.offsetHeight * k;
    const gap = 4;
    const edge = 8;
    const top = o.bottom + gap + h <= innerHeight - edge ? o.bottom + gap : o.top - gap - h >= edge ? o.top - gap - h : Math.max(edge, innerHeight - edge - h);
    const start = this.ident ? edge : Math.max(edge, this.el.getBoundingClientRect().left); // 기본 배치는 왼쪽 칸의 메뉴가 사이드바를 덮지 않게
    s.left = `${Math.round(Math.max(edge, Math.min(Math.max(o.right - w, start), innerWidth - edge - w)) / k)}px`;
    s.top = `${Math.round(top / k)}px`;
    s.maxHeight = `${Math.floor((innerHeight - edge * 2) / k)}px`;
  }

  dropMenu(menu) {
    if (!menu.hidden) menu.hidden = true;
    try { menu.hidePopover(); } catch { /* 이미 내려왔다 */ }
    menu.removeAttribute('popover');
    menu.style.left = menu.style.top = menu.style.maxHeight = '';
  }

  /** ⋯ 머리의 채널·방송 제목 전체 — 화면 넓게·전체 화면은 위 제목이 잘리면 전체를 볼 길이 마우스 툴팁뿐이었다. 메뉴 이름에도 넣어 낭독한다. */
  fillAbout() {
    const [name, title] = ['.ml-pane-name', '.ml-pane-title'].map((s) => this.el.querySelector(s)?.textContent.trim() || '');
    const about = this.moreMenu.querySelector('.ml-menu-about');
    about.firstElementChild.textContent = name;
    about.lastElementChild.textContent = title;
    this.moreMenu.setAttribute('aria-label', ['더 보기', name, title].filter(Boolean).join(' · '));
  }

  togglePlay() {
    const mode = this.recoverMode;
    // 처음 열다 난 오류는 영상이 아직 멈춘 상태다 — 뒤집지 않고 멈춤을 알려야 자동 재시도가 그친다(Rust user_paused_hold).
    if (mode === 'stop') { this.setPaused(true); this.hooks.flash?.('자동 재연결 중지'); return; }
    if (mode) { this.hooks.recover?.(mode); return; }
    const v = this.video;
    if (!v) return;
    this.setPaused(!v.paused);
    setTimeout(() => this.sync(this.audible), 150);
  }

  /**
   * 재생·멈춤 — 페이지와 함께 패인 코디네이터에도 알린다. 예전엔 페이지만 멈춰, 멈춘 동안 토큰 만료·네트워크 오류 재연결이나
   * 50분마다 하는 URL 재취득이 오면 패인(라이브 단독 보기 포함)이 저절로 다시 재생했다(소리 포함).
   */
  setPaused(paused) {
    this.userPaused = Boolean(paused); // [54차 C] 사용자 멈춤 의도 — 첫 프레임 자동 다시 연결(multilive watchFirstFrame)이 건너뛴다
    this.hooks.onTransport?.();
    this.bridge.call(paused ? 'pause' : 'play');
    const id = this.pane && this.pane.sessionId;
    if (id) api.multiLiveSetPaused(id, paused).catch(() => {});
  }

  /** 이 패인의 재생 정보(지연·화질·프록시·다시 연결) — 이미 모아 둔 계측만 읽는다(새 요청 없음). */
  async showDiagnostics() {
    const channelId = this.channelId;
    if (!channelId) return;
    let d = null;
    try { d = await api.playerStreamDiagnostics(channelId); } catch (e) { if (this.channelId === channelId) toast(e.message || '재생 정보를 읽지 못했습니다'); return; }
    // 기다리는 사이 이 슬롯을 다른 채널이 이어받았으면 버린다 — 앞 채널 지표와 새 채널의 첫 재생 지표가 한 시트에 섞였다(40차 T-P23).
    if (this.channelId !== channelId) return;
    if (!d) { toast('재생 중이 아니라 보여 줄 정보가 없습니다', 2000); return; }
    // 첫 재생·재버퍼는 페이지 지표(2초)에서 — 시청 화면 재생 정보 칸과 같은 줄
    const rows = [...diagnosticsRows(d), ...startupRows(this.lastMetrics || {})];
    const video = this.video;
    if (video?.videoHeight) rows.push(['해상도', video.videoWidth + ' × ' + video.videoHeight]);
    if (video) {
      const ranges = video.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= video.currentTime && video.currentTime <= ranges.end(i)) {
          rows.push(['버퍼', (ranges.end(i) - video.currentTime).toFixed(1) + '초']);
          break;
        }
      }
      const quality = video.getVideoPlaybackQuality?.();
      if (quality) rows.push(['프레임 손실', quality.droppedVideoFrames.toLocaleString() + '장']);
    }
    showSheet(`<h2>재생 정보</h2><div class="shortcut-cols"><section>${rows.map(([k, v]) => `<div class="shortcut-row"><kbd>${esc(k)}</kbd><span>${esc(v)}</span></div>`).join('')}</section></div>`);
  }

  /** quiet — 여러 패인을 한 번에 옮길 때(멀티라이브 '모두 LIVE로')는 패인마다 알리지 않는다. */
  goLive({ quiet = false } = {}) {
    if (this.recoverMode) { this.hooks.recover?.(this.recoverMode); return; } // 다시 붙으면 라이브 끝에서 시작한다
    const v = this.video;
    if (v && v.paused) this.setPaused(false);
    this.normalRate();
    this.bridge.call('seekToLiveEdge');
    if (!quiet) toast('라이브로 이동', 1000);
  }

  /** 1배속으로 — LIVE(따라잡기)·새 재생·무대에서 내려올 때. 지연 따라잡기 배속(1.03)도 이것으로 풀린다. */
  normalRate() {
    const v = this.video;
    if (this.rate !== 1 || (v && v.playbackRate !== 1)) this.bridge.call('setRate', 1);
    this.rate = 1;
  }

  toggleFullscreen() {
    toggleFullscreenOn(this.el);
  }

}

mixMethods(PaneControls, gearMethods);
mixMethods(PaneControls, stageMethods);
mixMethods(PaneControls, adjustMethods);
