// 라이브 시청 화면 — 플레이어 영역 + 채팅 패널.
import { api, listenHere, Events } from './api.js';
import { esc, safeUrl, toast, icons, imageSrc, streamEndedArt } from './dom.js';
import { PlayerBridge } from './player.js';
import { ChatPanel } from './chat.js';
import { StreamAlerts } from './donations.js';
import { installChatSplitter } from './splitter.js';
import { ViewerControls, toggleFullscreenOn } from './viewer-controls.js';
import { PlayerPanel } from './player-panel.js';
import { ViewerExtras } from './viewer-extras.js';
import { uptimeText, compactCount, friendlyError } from './cards.js';
import { noteConnectorLimit } from './live-connector.js';
import { playPreroll, cancelPreroll } from './ads.js';
import { verifiedBadge } from './verified-badge.js';
import { liveHandlers } from './now-playing.js';
import { ViewerTopBar } from './viewer-topbar.js';
import { setBusy, isBusy } from './a11y.js';

// 네트워크가 돌아온 뒤(online) 시작 실패한 방송을 다시 열기까지.
const NET_SETTLE_MS = 1500;
// [33차] 요소 → 마지막으로 쓴 innerHTML 글. 요소가 새로 생기면(틀을 다시 만듦) 기록이 없어 한 번 쓴다.
const writtenHtml = new WeakMap();
function setHtmlOnce(el, html) {
  if (writtenHtml.get(el) === html) return;
  writtenHtml.set(el, html);
  el.innerHTML = html;
}
// 볼륨을 바꾼 뒤 저장(player_set_volume)까지 — 잇따른 바꿈은 한 번으로.
const VOLUME_SAVE_MS = 350;

const PHASE_TEXT = {
  idle: '',
  loadingInfo: '방송 정보를 불러오는 중…',
  loadingManifest: '스트림 정보를 불러오는 중…',
  connecting: '연결 중…',
  playing: '',
  paused: '일시정지',
  buffering: '버퍼링 중…',
  reconnecting: '재연결 중…',
  streamEnded: '방송이 종료되었습니다',
  offline: '현재 방송 중인 라이브가 없습니다',
  error: '재생 오류',
};

export class Viewer {
  constructor(root, { isLoggedIn, onClose, onAddMulti = null, onPopout = null, chatSession = null }) {
    this.root = root;
    this.onClose = onClose;
    this.channelId = null;
    this.startToken = 0;
    this.header = root.querySelector('.stage-top');
    this.overlay = root.querySelector('.player-overlay');
    this.overlayText = this.overlay.querySelector('span');
    this.overlay.querySelector('.spinner').insertAdjacentHTML('afterend', streamEndedArt);
    // 끝난·꺼진 방송 안내 — 기다리는 중이면 한 줄 설명, '지난 다시보기'(다시 시도는 viewer-controls 가 이 줄 맨 앞에 넣는다).
    this.overlayText.insertAdjacentHTML('afterend', `<p class="overlay-note" hidden></p><div class="overlay-actions" hidden><button class="btn overlay-vod" title="이 채널의 가장 최근 다시보기 열기" hidden>지난 다시보기</button></div>`);
    this.overlayNote = this.overlay.querySelector('.overlay-note');
    this.vodButton = this.overlay.querySelector('.overlay-vod');
    this.vodButton.addEventListener('click', () => this.openLastVod());
    this.status = root.querySelector('.player-status');
    this.volume = root.querySelector('#volume');
    this.muteButton = root.querySelector('#mute');

    this.player = new PlayerBridge(root.querySelector('#player-frame'));
    // 영상(iframe)은 Tab 에서 뺀다 — 키보드로 할 일이 없는데 위 막대 → 영상 → 아래 막대로 한 칸을 더 거쳤고, 들어가면 초점이 iframe 문서로
    // 넘어가 앱 단축키가 그 안에서 한 번 걸러졌다. 재생 제어는 아래 막대·단축키(Space·M·←→·I)가 맡는다.
    this.player.iframe.tabIndex = -1;
    this.alerts = new StreamAlerts(root.querySelector('.player-stage'));
    this.chat = new ChatPanel(root.querySelector('.chat'), { isLoggedIn, onHighlight: (m) => { if (this.chat.channelId === this.channelId) this.alerts.push(m); }, /* [54차 A] 바꾸는 중 앞 채널 후원은 받지 않는다 */ onBlind: (id, text) => this.alerts.blind(id, text), session: chatSession, mentionNotify: true });

    this.player.onMessage((type, data) => this.onPlayerMessage(type, data));
    // [62차] 이 창으로 보낸 재생 이벤트만 — 전역 listen 은 다른 창(재생을 가져간 플레이어 창)으로 보낸 것까지 받는다(lib.rs player_event).
    listenHere(Events.playerEvent, (ev) => this.onPlayerEvent(ev));

    root.querySelector('#viewer-close').addEventListener('click', () => this.close());
    // 다시 연결은 처음 열 때의 플레이어 설정(음소거로 시작 등)을 그대로 쓴다.
    root.querySelector('#reload').addEventListener('click', () => this.channelId && this.open(this.channelId, this.lastSettings));
    root.querySelector('#fullscreen').addEventListener('click', () => toggleFullscreenOn(root.querySelector('.player-stage')));
    this.muteButton.addEventListener('click', () => this.toggleMute());
    this.volume.addEventListener('input', () => {
      const v = Number(this.volume.value) / 100;
      this.player.call('setVolume', v);
      if (v > 0 && this.sessionMuted) this.setMuted(false);
    });
    // 저장은 잠잠해진 뒤 한 번(30차) — ↑/↓ 를 누르고 있거나 슬라이더에 초점을 두고 방향키를 누르면 반복마다 change 가 와서
    // player_set_volume(설정 파일 쓰기)이 초당 30번씩 돌았다. 닫을 때는 바로 쓴다(flushVolumeSave).
    this.volume.addEventListener('change', () => {
      clearTimeout(this.volumeSaveTimer);
      this.volumeSaveTimer = setTimeout(() => this.flushVolumeSave(), VOLUME_SAVE_MS);
    });
    this.muteButton.innerHTML = icons.muted;
    this.audioSuspended = false;
    this.mutedBeforeSuspend = false;
    installChatSplitter({ container: root, chat: root.querySelector('.chat'), key: 'viewer' });
    this.controls = new ViewerControls(this);
    this.panel = new PlayerPanel(this);
    this.extras = new ViewerExtras(this, { isLoggedIn });
    // 위 막대 동작 묶음(채널·보기·⋯) — 채팅 표시 방식 단추(extras)를 '보기' 묶음으로 옮기므로 그 뒤에 만든다.
    this.topbar = new ViewerTopBar(this, { isLoggedIn, onAddMulti, onPopout });
    // 시스템 '지금 재생 중'(macOS 섬·제어 센터)의 재생·일시정지 — 화면의 재생 버튼과 같은 길로.
    // 화면 단추와 같은 길 — 코디네이터에도 멈춤을 알려, 멈춘 동안 재연결이 저절로 다시 재생하지 않게(viewer-controls setPaused).
    this.nowPlayingHandlers = liveHandlers({ play: () => this.controls.setPaused(false), pause: () => this.controls.setPaused(true) });
    // 네트워크 복귀(29차) — 끊긴 동안 시작하지 못한 방송은 잠잠해진 뒤 한 번 다시 연다. 재생 중 끊긴 것은 코디네이터가
    // 다시 붙는다(player_network_path). online 은 VPN·Wi-Fi 전환 때 짧게 여러 번 온다.
    let netTimer = 0;
    window.addEventListener('offline', () => clearTimeout(netTimer));
    window.addEventListener('online', () => {
      clearTimeout(netTimer);
      netTimer = setTimeout(() => this.recoverAfterOnline(), NET_SETTLE_MS);
    });
    // [33차] 숨은 동안 건너뛴 경과 시간 칩을 창이 다시 보이면 한 번 그린다(메뉴 복귀는 reveal 이 그린다).
    // [37차] 숨은 창에서 미뤄 둔 아래 막대 상태 글자(화질·지연·'오디오 전용')도 — 예전엔 메뉴 복귀(reveal)에서만 썼고, 창이 다시
    //   보이면 다음 지표(2초)·화질 이벤트가 올 때까지 숨기 전 글자가 남았다.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || this.root.hidden) return;
      if (this.pendingStatus != null) this.setStatusText(this.pendingStatus);
      if (this.metaStale) this.renderMeta();
    });
  }

  /** 미뤄 둔 볼륨 저장을 지금 한다(없으면 아무것도 하지 않는다). */
  flushVolumeSave() {
    if (!this.volumeSaveTimer) return;
    clearTimeout(this.volumeSaveTimer);
    this.volumeSaveTimer = 0;
    api.playerSetVolume(Number(this.volume.value) / 100).catch(() => {});
  }

  /** 네트워크가 돌아왔다 — 시작에 실패한 채 멈춘 방송만 다시 연다(재생 중·끝난 방송·닫힌 화면은 그대로). */
  recoverAfterOnline() {
    if (navigator.onLine === false || !this.channelId || !this.startFailed || this.endedState) return false;
    // [57차] 다른 메뉴로 옮겨 화면이 숨어 있으면 돌아올 때(reveal) 연다 — open() 이 root.hidden 을 풀어 시청 화면이 지금 메뉴
    //   위로 떴다(끝난 방송 다시 켜짐 확인 watchForRestart 와 같은 규칙).
    if (this.root.hidden) { this.retryOnReveal = true; return false; }
    toast('네트워크가 돌아와 다시 연결합니다', 1500);
    this.open(this.channelId, this.lastSettings);
    return true;
  }

  /** 시스템 '지금 재생 중' 정보 — 방송 제목·채널·썸네일. 방송이 없으면 지운다. */
  syncNowPlaying(live) {
    if (!live || !this.channelId) {
      this.player.setNowPlaying(null);
      return;
    }
    this.player.setNowPlaying({
      kind: 'live',
      title: live.liveTitle,
      channelName: live.channelName,
      channelId: this.channelId,
      category: live.categoryName || '',
      thumbnailUrl: live.thumbnailUrl,
      imageUrl: live.channelImageUrl,
    }, this.nowPlayingHandlers);
  }

  /** 재생 중인 채널이 있는가(화면을 숨겨도 재생은 이어진다). */
  get isPlaying() {
    return Boolean(this.channelId);
  }

  /** 재생은 두고 화면만 숨긴다 — 다른 메뉴로 갈 때. */
  hide() {
    // 전체 화면이던 무대를 두고 다른 메뉴로 가면(⋯ 채널 정보·⌘[) 숨긴 요소가 전체 화면으로 남아 검은 화면만 보였다 — close() 와 같게
    const fs = document.fullscreenElement;
    if (fs && (fs === this.root || this.root.contains(fs)) && document.exitFullscreen) document.exitFullscreen().catch(() => {});
    // 후원 알림 위치 견본도 걷는다 — 캡처 단계 Esc 처리기가 최대 15초 남아 다른 화면의 Esc 를 먹었다
    this.alerts?.endPreview();
    this.root.hidden = true;
    this.panel?.cancelPending(); // 숨는 동안 온 ⚙ 응답이 돌아왔을 때 패널을 열지 않게(38차 D03)
  }

  reveal() {
    if (!this.channelId) return;
    this.root.hidden = false;
    // 숨어 있는 동안 건너뛴 그리기(재생 단추·화질·지연 줄)를 한 번에.
    // [37차] 창이 숨은 채 메뉴로 돌아오면 setStatusText 가 다시 미뤄 둔다 — 예전엔 그 뒤 바로 null 로 지워 창이 보여도 쓰지 않았다.
    if (this.pendingStatus != null) this.setStatusText(this.pendingStatus);
    if (this.metaStale) this.renderMeta();
    this.controls.catchUp();
    // [57차] 숨어 있는 동안 네트워크가 돌아와 미뤄 둔 다시 열기(recoverAfterOnline).
    if (this.retryOnReveal) { this.retryOnReveal = false; this.recoverAfterOnline(); }
  }

  /** 아래 막대 상태 글자(화질·지연) — 같은 글자면 쓰지 않는다. 보이지 않으면 미뤄 두었다 reveal 에서 쓴다. */
  setStatusText(text) {
    if (this.root.hidden || document.hidden) { this.pendingStatus = text; return; }
    this.pendingStatus = null;
    if (this.status.textContent !== text) this.status.textContent = text;
  }

  /** 멀티라이브가 소리를 가져갈 때 잠시 음소거한다(버튼 상태는 그대로). */
  suspendAudio(on) {
    if (on === this.audioSuspended) return;
    this.audioSuspended = on;
    if (on) {
      this.mutedBeforeSuspend = Boolean(this.sessionMuted);
      this.player.call('setMuted', true);
    } else {
      this.player.call('setMuted', this.mutedBeforeSuspend);
    }
  }

  get isOpen() {
    return !this.root.hidden;
  }

  showOverlay(text, isError = false, detail = '') {
    // 안내막이 떠 있는 동안 무대 가운데 재생 단추·버퍼링 고리를 감춘다(app.css .has-overlay) — 두 겹으로 보이지 않게.
    this.overlay.parentElement?.classList.toggle('has-overlay', Boolean(text));
    this.overlay.classList.remove('resume-held');
    if (!text) {
      this.vodButton.hidden = true;
      this.setOverlayNote('');
      this.overlay.hidden = true;
      this.overlay.removeAttribute('title');
      return;
    }
    // 기술적인 원문(hls 오류 종류 등)은 화면 문구 대신 툴팁으로만(L-11).
    if (detail) this.overlay.title = detail;
    else this.overlay.removeAttribute('title');
    this.overlay.hidden = false;
    const ended = text === PHASE_TEXT.streamEnded || text === PHASE_TEXT.offline;
    // 끝난·꺼진 방송에만 '지난 다시보기'·기다림 안내 — 다른 안내막(연결 중·오류)으로 바뀌면 거둔다.
    this.vodButton.hidden = !ended;
    if (!ended) this.setOverlayNote('');
    this.overlay.classList.toggle('error', isError);
    this.overlay.classList.toggle('ended', ended);
    this.overlay.querySelector('.spinner').hidden = isError || ended;
    this.overlayText.textContent = text;
  }

  setOverlayNote(text) {
    if (this.overlayNote.textContent !== text) this.overlayNote.textContent = text;
    this.overlayNote.hidden = !text;
  }

  renderHeader(live) {
    this.live = live;
    this.followerCount = null;
    const avatar = safeUrl(live && live.channelImageUrl);
    // [1.0] 아바타는 채널 정보를 여는 진짜 단추(index.html) — 키보드 Tab·Enter·Space 로도 연다. 이름은 채널명으로 읽힌다.
    const avatarBtn = this.header.querySelector('.viewer-avatar');
    avatarBtn.innerHTML = avatar
      ? `<img class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="avatar"></span>';
    const label = live && live.channelName ? `${live.channelName} 채널 정보` : '채널 정보';
    avatarBtn.setAttribute('aria-label', label);
    avatarBtn.title = label;
    this.header.classList.toggle('is-live', Boolean(live && live.isLive));
    { const t = this.header.querySelector('.title'); t.textContent = t.title = live ? live.liveTitle || '' : ''; } // [69차] 잘린 긴 제목을 끝까지
    this.renderMeta();
    clearInterval(this.uptimeTimer);
    // 방송 경과 시간은 분 단위라 30초마다 다시 그리면 충분하다. [33차] 화면이 숨었으면(다른 메뉴·창 가림 — 소리만 듣는 긴 시청)
    //   그리지 않고 다시 보일 때 한 번 그린다.
    if (live && live.isLive && live.openDate) {
      this.uptimeTimer = setInterval(() => {
        if (this.root.hidden || document.hidden) { this.metaStale = true; return; }
        this.renderMeta();
      }, 30000);
    }
  }

  /** 제목 아래 두 줄 — 채널(인증·팔로워·카테고리)과 방송 지표 칩(LIVE·시청자·경과·누적). */
  renderMeta() {
    const live = this.live;
    const meta = this.header.querySelector('.meta');
    if (!live) {
      meta.innerHTML = '';
      return;
    }
    const channel = [
      `<b class="ch-name">${esc(live.channelName || '')}</b>${verifiedBadge(live)}`,
      this.followerCount != null ? `팔로워 ${esc(compactCount(this.followerCount))}명` : '',
      live.categoryName ? esc(live.categoryName) : '',
    ].filter(Boolean).join('<i class="sep">·</i>');
    const uptime = live.isLive ? uptimeText(live.openDate) : '';
    const stats = live.isLive
      ? [
        '<span class="stat live">LIVE</span>',
        `<span class="stat" title="현재 시청자"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>${esc(live.viewerCountText)}명</span>`,
        uptime ? `<span class="stat" title="방송 경과 시간"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>${esc(uptime)}</span>` : '',
        live.accumulateCount > 0 ? `<span class="stat stat-acc" title="누적 시청자">누적 ${esc(live.accumulateCountText)}명</span>` : '',
      ].filter(Boolean).join('')
      : '<span class="stat off">오프라인</span>';
    // 틀은 한 번만 만들고 칸 안만 바꾼다 — 30초마다(경과 시간)·팔로워가 오면 다시 그리는데, 통째로 바꾸면 지표 줄의
    // 화질·지연 배지(viewer-topbar.js)가 떼였다 붙어 키보드 초점이 body 로 떨어지고 위 막대가 숨었다.
    let line = meta.querySelector('.meta-channel');
    let chips = meta.querySelector('.meta-chips');
    if (!line || !chips) {
      meta.innerHTML = '<div class="meta-channel ellipsis"></div><div class="meta-stats"><span class="meta-chips"></span></div>';
      line = meta.querySelector('.meta-channel');
      chips = meta.querySelector('.meta-chips');
    }
    // [33차] 마지막으로 쓴 글과 견준다 — 예전엔 innerHTML 을 읽어 견줬는데, 브라우저가 직렬화한 SVG(`<path …/>` →
    //   `<path …></path>`)는 원본 글과 달라 늘 '바뀜'으로 보고 30초마다 칩(SVG 둘)을 새로 파싱해 붙였다(읽을 때마다 직렬화도).
    setHtmlOnce(line, channel);
    setHtmlOnce(chips, stats);
    this.metaStale = false;
    this.topbar?.attachBadge(); // 화질·지연 배지는 칩 묶음 옆(형제) — 칩만 다시 그려도 떼이지 않는다
  }

  /** 팔로워 수는 라이브 상세에 없어 채널 정보로 따로 채운다 — 늦게 와도 같은 채널일 때만. */
  async loadFollowers(channelId, token) {
    try {
      const info = await api.channelInfo(channelId);
      if (token !== this.startToken || !this.live) return;
      this.followerCount = info.followerCount;
      this.renderMeta();
    } catch { /* 팔로워 없이도 헤더는 충분하다 */ }
  }

  /**
   * 플레이어 문서는 처음 열 때 띄운다 — 시청 화면은 라이브 칸이 가득 찼을 때·보조 플레이어 창에서만 쓰는데, 예전엔
   * 부팅(채팅·통계 보조 창 포함)마다 player.html·hls.js(~800KB)를 숨은 iframe 에서 파싱·실행했다.
   * 문서를 바꿔도 contentWindow 는 같은 객체라 브리지 연결은 그대로고, 그 전에 온 명령은 ready 까지 줄 선다.
   */
  ensurePlayerPage() {
    const frame = this.player.iframe;
    if (frame.dataset.src && !frame.getAttribute('src')) frame.src = frame.dataset.src;
  }

  async open(channelId, settings) {
    const token = ++this.startToken;
    if (channelId !== this.channelId) {
      this.cancelAd();
      // [54차 A] 앞 채널의 후원 카드·대기열·퇴장 타이머도 — 예전엔 채널을 바꿔도(시작이 실패해도) 앞 방송 카드가 남고, 퇴장할 때
      //   기다리던 앞 방송 카드를 이어 띄웠다.
      this.alerts.clear();
    }
    this.extras?.seeker?.cancel(); // 앞 재생에 모아 둔 ←/→ 되감기가 새 재생에 걸리지 않게
    this.channelId = channelId;
    this.audioOnly = false;
    // 끝난·꺼진 방송 상태와 그 확인 타이머 — 다시 열면(다시 확인·다른 채널) 새로 판단한다.
    this.endedState = null;
    this.phase = null; // 앞 재생의 'error'·'reconnecting' 이 새 재생의 버퍼링·오류 보고를 막지 않게
    clearInterval(this.restartTimer);
    // 새 재생은 재생으로 시작한다(Rust start_stream 도 멈춤을 지운다) — 멈춘 뜻·시작 실패 표시도 새로.
    this.pausedAtEnd = false;
    this.startFailed = false;
    this.retryOnReveal = false;
    this.controls.userPaused = false;
    // 성능 수집기가 player.net(채널 앞 6자)과 맞춘다
    const frame = document.getElementById('player-frame');
    if (frame) frame.dataset.perfChannel = channelId; // data-channel-id 는 카드 열기 속성이라 쓰지 않는다
    this.ensurePlayerPage();
    // 다시 연결·다시 시도는 처음 받은 설정 객체를 다시 넘긴다 — 그 볼륨은 연 뒤 바꾼 값이 아니라서
    // 슬라이더를 되돌리면 소리가 저장된 볼륨과 어긋났다. 같은 객체면 지금 슬라이더(=저장된 볼륨)를 둔다.
    const reopened = Boolean(settings) && settings === this.lastSettings;
    if (settings) this.lastSettings = settings;
    this.root.hidden = false;
    this.renderHeader(null);
    if (channelId !== this.topbar.loadedFor) { this.topbar.loadedFor = channelId; this.topbar.load(channelId); }
    this.syncNowPlaying(null);
    this.showOverlay(PHASE_TEXT.loadingInfo);
    // [54차 A] 새 재생의 첫 장(playStarted) 전 — 녹화 마무리를 기다리는 사이 앞 방송이 보낸 재버퍼 'playing'·'stalled' 가
    //   시작 안내를 걷거나 바꾸지 않게 한다(재버퍼 보고에는 어느 재생인지 표시가 없다).
    this.startPending = true;
    this.controls.resetStream();
    this.status.textContent = '';
    this.pendingStatus = null; // 숨은 창에서 미뤄 둔 앞 방송의 화질·지연 글자를 새 방송에 쓰지 않는다(PR #213 리뷰)
    if (settings && !reopened && typeof settings.volumeLevel === 'number') {
      this.volume.value = String(Math.round(settings.volumeLevel * 100));
      // 채움 색(--fill)도 — 속성이 아니라 값을 바꿔 viewer-controls 의 감시자가 모른다(input 을 쏘면 음소거가 풀린다)
      this.volume.style.setProperty('--fill', `${this.volume.value}%`);
    }
    this.startMuted = settings ? Boolean(settings.startMuted) : false;
    // 이번 시청의 음소거 — 재연결·화질 바꾸기·정지 복구로 페이지가 다시 시작해도(playStarted 가 또 온다)
    // 사용자가 바꾼 음소거를 지킨다. 예전엔 매번 '음소거로 시작' 설정으로 되돌아가 소리가 갑자기 났다.
    // 다시 연결·다시 시도(같은 설정 객체)도 같은 시청이다 — 예전엔 여기서도 설정값으로 되돌려, M 으로 끈 소리가 ⟳ 뒤에 났다.
    if (!reopened) this.sessionMuted = this.startMuted;
    // 녹화 중에 다시 연결하거나 다른 채널을 열면 재생 시작(Rust)이 녹화를 끝낸다 — 닫기처럼 먼저 끝내고 저장 위치를
    // 알린다. 예전엔 녹화 표시만 조용히 사라져 파일이 어디 있는지 알 수 없었다.
    if (this.panel.recording) {
      await this.panel.resetRecording();
      if (token !== this.startToken) return;
    }
    // 새 재생은 라이브부터 — 메모리 기록 되감기 표식(viewer-controls toLiveEdge)을 거둔다.
    this.localRewind = false;
    try {
      const started = await api.playerStart(channelId);
      if (token !== this.startToken) return;
      this.renderHeader(started.live);
      this.syncNowPlaying(started.live);
      this.loadFollowers(channelId, token);
      this.extras.loadRail(channelId);
      this.audioOnly = Boolean(started.audioOnly);
      if (this.audioOnly) this.setStatusText('오디오 전용 방송');
      noteConnectorLimit(started.connectorLimitedHeight);
      this.chat.connect(started.live.chatChannelId, started.live.channelId, started.live.channelName);
    } catch (e) {
      if (token !== this.startToken) return;
      // [57차] 바로 전환 레일도 이 채널로 — 예전엔 성공 갈래에서만 다시 읽어, 시작에 실패하면 앞 채널의 레일(지금 채널 포함·앞
      //   채널 빠짐)이 남았다. 목록을 못 받으면 비운 채로 둔다(loadRail 이 먼저 비운다).
      this.extras.loadRail(channelId);
      // 방송 중이 아니어도 헤더·채팅은 보여 준다.
      try {
        const live = await api.liveDetail(channelId, true);
        if (token !== this.startToken) return;
        this.renderHeader(live);
        this.loadFollowers(channelId, token);
        // 채팅 채널이 없으면 앞 채널 채팅을 끊는다 — 예전엔 머리줄은 새 채널인데 앞 채널 채팅이 계속 오고 보낼 수도 있었다.
        if (live.chatChannelId) this.chat.connect(live.chatChannelId, live.channelId, live.channelName);
        else if (this.chat.active) this.chat.disconnect();
        this.showOverlay(live.isLive ? friendlyError(e) : PHASE_TEXT.offline, live.isLive, live.isLive ? `오류 정보: ${e.message}` : ''); // [69차] 큰 안내엔 쉬운 문구, 원문은 오류 정보로
        if (!live.isLive) { this.endedState = 'offline'; this.watchForRestart('offline'); }
        else this.startFailed = true;
      } catch {
        if (token !== this.startToken) return;
        if (this.chat.active) this.chat.disconnect();
        // 시작 실패 — 네트워크가 돌아오면(online) 저절로 다시 연다. 예전엔 앱의 복구가 열린 시청 화면을 건너뛰어 오류 카드에 남았다.
        this.startFailed = true;
        const offline = navigator.onLine === false;
        this.showOverlay(offline ? '네트워크에 연결되어 있지 않습니다' : friendlyError(e), true, `오류 정보: ${e.message}`);
        if (offline) this.setOverlayNote('연결되면 자동으로 다시 시도합니다');
      }
    }
  }

  /**
   * 닫기. `silent` 면 onClose(뒤로 가기 등)를 부르지 않는다 — 채널을 멀티라이브로 넘기는 경우.
   * 기다리는 동안 다른 방송을 열면(open 이 토큰을 올림) 낡은 onClose 가 새 방송에서 뒤로 가지 않게 건너뛴다.
   */
  async close({ silent = false } = {}) {
    const token = ++this.startToken;
    this.cancelAd();
    this.startPending = false;
    // 전체 화면이던 무대·시청 화면을 닫으면 숨긴 요소가 전체 화면으로 남아 검은 화면만 보였다 — 먼저 빠져나온다.
    const fs = document.fullscreenElement;
    if (fs && (fs === this.root || this.root.contains(fs)) && document.exitFullscreen) document.exitFullscreen().catch(() => {});
    this.root.hidden = true;
    this.panel?.cancelPending(); // 응답을 기다리던 ⚙ 열기도(38차 D03)
    this.channelId = null;
    this.phase = null;
    clearInterval(this.restartTimer);
    this.topbar.loadedFor = null;
    this.topbar.closeMenu();
    // 화질 메뉴·⚙ 패널도 닫는다 — 키보드(⌘W)로 닫으면 바깥 클릭 처리가 돌지 않아, 다음 방송을 열 때 앞 방송의 배속·탭을 보인
    // 패널이 떠 있고 아래 막대가 '메뉴 열림'으로 깨어 있었다.
    this.controls?.closeQualityMenu?.();
    if (this.panel?.el && !this.panel.el.hidden) this.panel.el.hidden = true;
    // 재생 정보 칸·모아 둔 되감기·미룬 볼륨 저장도(30차) — 예전엔 칸이 열린 채 남아 다음 방송이 앞 방송 지표('—' 줄)를 덮은 칸으로
    // 열렸고, ←/→ 를 누르던 중 닫으면 모아 둔 seek 가 0.16초 뒤 다음에 연 방송에 걸렸다.
    this.controls?.toggleStats?.(false, { quiet: true });
    this.extras?.seeker?.cancel();
    this.flushVolumeSave();
    this.syncNowPlaying(null);
    clearInterval(this.uptimeTimer);
    this.alerts.clear();
    const recording = this.panel.resetRecording();
    this.showOverlay('');
    // 녹화를 먼저 끝내야 저장 경로를 알릴 수 있다(재생 정지도 녹화를 끝내지만 경로는 돌려주지 않는다).
    await recording;
    // 녹화를 마무리하는 사이에 이 창에서 다른 방송을 열었으면(open 이 토큰을 올림) 정지·채팅 해제를 보내지 않는다 — 예전엔
    // 늦게 보낸 정지가 새 방송의 재생과 채팅을 끊었다(40차 T-P04). 새 재생 시작이 앞 재생을 이미 갈아 끼웠다.
    if (token !== this.startToken) return;
    await Promise.allSettled([api.playerStop(), this.chat.disconnect()]);
    if (!silent && token === this.startToken && this.onClose) this.onClose();
  }

  /** 새로 연 방송의 프리롤 — 영상 영역 안에만 띄우고, 그동안 이 플레이어 소리를 막는다(기다리지 않는다). */
  playAd(channelId) {
    const host = this.root.querySelector('.player-stage');
    // '음소거로 시작'으로 소리를 끈 채 연 방송이면 광고도 소리 없이 시작한다.
    playPreroll('live', channelId, { host, player: this.player, target: 'viewer', muted: Boolean(this.sessionMuted) }).catch(() => {});
  }

  cancelAd() {
    cancelPreroll(this.root.querySelector('.player-stage'));
  }

  setMuted(muted) {
    this.sessionMuted = muted;
    // 다른 화면(멀티라이브·다시보기·광고)이 소리를 가져간 동안엔 바꾼 뜻만 적어 두고 소리는 막아 둔다 — 예전엔 볼륨을 올리거나
    // M 을 누르면 페이지 음소거가 풀려 두 소리가 함께 났다. 돌려받을 때(suspendAudio(false)) 이 뜻대로 된다.
    if (this.audioSuspended) this.mutedBeforeSuspend = muted;
    else this.player.call('setMuted', muted);
    this.muteButton.innerHTML = muted ? icons.muted : icons.volume;
    this.muteButton.title = muted ? '음소거 해제' : '음소거';
    this.muteButton.setAttribute('aria-label', this.muteButton.title);
  }

  /** 사용자가 고른 음소거(sessionMuted)를 뒤집는다. 실제 video.muted 는 광고 중(setAdHold)·첫 프레임 전에 앱이
   *  잠시 켜 두므로 그것을 읽으면 그 사이에는 음소거할 수 없었다(누를 때마다 '해제'만 되어 광고 뒤 소리가 났다). */
  toggleMute() {
    this.setMuted(!this.sessionMuted);
  }

  onPlayerMessage(type, data) {
    if (type === 'playStarted') {
      this.startPending = false;
      this.endedState = null;
      this.showOverlay('');
      // 페이지는 자동재생 정책 때문에 음소거로 시작한다 — 설정에 따라 바로 해제한다.
      this.player.call('setVolume', Number(this.volume.value) / 100);
      if (this.audioSuspended) {
        this.mutedBeforeSuspend = this.sessionMuted;
        this.player.call('setMuted', true);
      } else {
        this.setMuted(this.sessionMuted);
      }
    } else if (type === 'fatalError') {
      // 사용자에게는 쉬운 문구, 원문은 툴팁·콘솔에(L-11).
      const detail = [data.type, data.details].filter(Boolean).join(' · ');
      if (detail) console.warn('[viewer] 재생 오류:', detail, data);
      // 재연결 중의 시도 실패는 '재연결 중…'을 유지한다 — 예전엔 시도마다 오류 카드('다시 시도')와 '재연결 중…'이 번갈아 떴다.
      // 재연결을 다 쓰면 Rust 가 error 단계를 보내 그때 오류 카드를 띄운다.
      if (this.phase === 'reconnecting') return;
      // 긴 정지 재로드가 데이터를 못 받아 Rust 재연결을 부른 것 — 곧 '재연결 중…'이 온다(오류 카드를 번쩍이지 않는다).
      if (data.type === 'RESUME_RELOAD_NO_DATA') return;
      // 끝난 방송 화면은 지킨다 — 엔진을 멈추는 사이 페이지가 마지막 재생목록 404 등으로 낸 오류가 '방송이 종료되었습니다'를
      // 오류 카드로 덮어, '다시 확인'·'지난 다시보기' 대신 '다시 시도'만 남았다.
      if (this.endedState) return;
      this.showOverlay('영상을 재생하지 못했습니다. 잠시 뒤 다시 시도해 주세요.', true, detail ? `오류 정보: ${detail}` : '');
    } else if (type === 'playbackState') {
      // 끝난 방송·오류 카드 위에서는 버퍼링 보고를 무시한다 — 남은 버퍼를 다 쓴 페이지가 'stalled' 를 보내 종료 화면이
      // '버퍼링 중…'으로 바뀌었고, 이어 오는 'playing' 은 안내막을 통째로 걷었다.
      if (this.endedState || this.phase === 'error' || this.startPending) return;
      // [42차 N-09] 재연결 중(끊긴 동안의 안내 포함)에는 'stalled' 가 '재연결 중…·복구 안내'를 '버퍼링 중…'으로 덮지 않는다 —
      //   두 글이 번갈아 바뀌며 깜빡였다(fatalError 분기와 같은 규칙). 'playing' 은 그대로 안내막을 걷는다.
      if (data.state === 'stalled') { if (this.phase !== 'reconnecting') this.showOverlay(PHASE_TEXT.buffering); }
      else this.showOverlay('');
    } else if (type === 'metrics' && typeof data.latency === 'number' && data.latency > 0) {
      // 플레이어 metrics 는 videoHeight 를 보낸다(currentLevelHeight 는 예전 이름이라 해상도가 늘 비었다).
      const h = data.videoHeight || data.currentLevelHeight;
      const res = h ? `${h}p · ` : '';
      // 오디오 전용은 2초마다 오는 metrics 가 덮어 사라졌다 — 앞에 붙여 둔다.
      this.setStatusText(`${this.audioOnly ? '오디오 전용 · ' : res}지연 ${data.latency.toFixed(1)}초`);
    }
  }

  onPlayerEvent(ev) {
    // 다른 메뉴로 가서 화면만 숨었어도 재생은 계속되므로 종료·오류는 받아 둔다(돌아왔을 때 낡은 화면이 남지 않게).
    if (!ev || !this.channelId) return;
    if (ev.type === 'phase') {
      this.phase = ev.phase;
      if (ev.phase === 'playing' || ev.phase === 'idle') return;
      if (ev.phase === 'paused') {
        // 일시정지는 무대가 스스로 보인다(가운데 큰 재생 단추·막대) — 21차부터 멈춤을 코디네이터에 알리자 'paused' 단계가 와서
        // 로딩 고리가 도는 '일시정지' 안내막이 영상을 덮고 가운데 재생 단추를 가렸다. 버퍼링 안내가 떠 있었으면 걷는다.
        if (!this.endedState && !this.overlay.classList.contains('error') && !this.overlay.hidden) this.showOverlay('');
        return;
      }
      if (ev.phase === 'streamEnded') this.endedState = 'ended';
      else if (ev.phase === 'reconnecting' || ev.phase === 'connecting' || ev.phase === 'loadingManifest') this.endedState = null;
      const text = PHASE_TEXT[ev.phase];
      if (ev.phase === 'reconnecting' && navigator.onLine === false) {
        // 끊긴 동안의 재연결 — 무엇을 기다리는지 알린다(돌아오면 코디네이터가 백오프 없이 바로 붙는다).
        this.showOverlay(text);
        this.setOverlayNote('네트워크가 돌아오면 바로 다시 연결합니다');
        return;
      }
      if (ev.phase === 'error') {
        // 재연결을 다 쓴 오류는 원문('재연결 최대 횟수 초과') 대신 할 일을 알린다 — 원문은 툴팁에.
        const exhausted = ev.message === '재연결 최대 횟수 초과';
        this.showOverlay(exhausted ? '연결이 계속 끊겨 재생을 멈췄습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.' : (ev.message || text), true, exhausted ? `오류 정보: ${ev.message}` : '');
      }
      else if (text) this.showOverlay(text);
    } else if (ev.type === 'quality') {
      const label = ev.resolution ? `${ev.name} (${ev.resolution})` : ev.name;
      this.setStatusText(this.audioOnly ? `오디오 전용 · ${label}` : label);
    } else if (ev.type === 'ended') {
      // 멈춰 둔 채 끝났는가 — 다시 켜져도 저절로 이어 보지 않는다(watchForRestart).
      this.pausedAtEnd = Boolean(this.controls.userPaused);
      this.endedState = 'ended';
      this.showOverlay(PHASE_TEXT.streamEnded);
      this.player.setNowPlaying(null);
      this.watchForRestart('ended');
    } else if (ev.type === 'error') {
      // 엔진 치명 오류 원문(networkError: manifestLoadError 등)은 알림으로 띄우지 않는다(L-11) — 재연결 중에는 시도마다 떴다.
      // 사용자에게 보일 문구는 오류 단계(phase error)가 화면 카드로 보인다. 원문은 콘솔에만.
      console.warn('[viewer] 엔진 오류:', ev.message);
    }
  }

  /**
   * 방송이 끝난 화면에 머무는 동안 다시 켜지는지 본다(30초마다, 10분까지) — 스트리머가 송출을 껐다 켜면(OBS 재시작 등) 예전엔
   * '방송이 종료되었습니다'에 그대로 남아 직접 다시 열어야 했다(멀티라이브 패인은 이미 저절로 다시 붙는다). 다시 켜지면 같은
   * 설정으로 이어 본다. 다른 채널을 열거나 닫으면 그친다.
   */
  watchForRestart(kind = 'ended') {
    clearInterval(this.restartTimer);
    const id = this.channelId;
    const token = this.startToken;
    // 꺼진 채널(열었는데 방송 중이 아님)은 방송 시작을 더 오래(30분) 기다린다 — 예전엔 '현재 방송 중인 라이브가 없습니다'에 머물러
    // 시작 시각에 맞춰 직접 다시 열어야 했다. 이 화면을 떠나 있으면(다른 메뉴) 확인을 쉬어, 보지 않는 곳에서 소리가 나지 않게 한다.
    const offline = kind === 'offline';
    const minutes = offline ? 30 : 10;
    const until = Date.now() + minutes * 60 * 1000;
    let busy = false;
    this.setOverlayNote(offline ? '방송이 시작되면 바로 재생합니다' : '방송이 다시 켜지면 이어서 봅니다');
    const stop = () => { clearInterval(this.restartTimer); this.restartTimer = 0; this.setOverlayNote(''); };
    this.restartTimer = setInterval(async () => {
      if (this.channelId !== id || this.startToken !== token) { clearInterval(this.restartTimer); return; }
      if (Date.now() > until) { stop(); return; }
      // 응답이 30초보다 늦으면 겹쳐 묻지 않는다. 화면을 떠나 있으면(다른 메뉴) 끝난 방송도 쉰다(40차 T-N07) — 예전엔 꺼진 채널만
      // 쉬어, 끝난 방송은 숨은 화면에서 10분 동안 캐시를 건너뛰고 물었고 다시 켜지면 open() 이 화면을 다른 메뉴 위로 띄웠다.
      // 돌아오면 다음 주기(30초 안)에 다시 본다.
      if (busy || this.root.hidden) return;
      busy = true;
      let live;
      try { live = await api.liveDetail(id, true); } catch { return; } finally { busy = false; }
      if (this.channelId !== id || this.startToken !== token || !live || !live.isLive || this.root.hidden) return;
      clearInterval(this.restartTimer);
      // 사람이 멈춰 둔 채 끝난 방송 — 저절로 이어 보면 멈춰 둔 화면에서 소리가 났다. '이어 보기'로 기다린다(29차).
      // 기다리는 동안 자동 종료가 울렸으면(30차, viewer-controls sleepStop) 꺼진 채널이 켜져도 같다 — 잠든 방에서 방송이 저절로 나왔다.
      if (this.pausedAtEnd) { this.showResumeHeld(offline); return; }
      toast(offline ? '방송이 시작돼 재생합니다' : '방송이 다시 시작돼 이어서 봅니다', 2500);
      this.open(id, this.lastSettings);
    }, 30 * 1000);
  }

  /** 멈춰 둔 채 끝난 방송이 다시 켜졌다 — 안내막을 '방송이 다시 시작됐습니다 · 이어 보기'로(이어 보기는 다시 시도 단추가 맡는다). */
  showResumeHeld(offline = false) {
    this.showOverlay(offline ? PHASE_TEXT.offline : PHASE_TEXT.streamEnded);
    this.overlay.classList.add('resume-held');
    const head = offline ? '방송이 시작됐습니다' : '방송이 다시 시작됐습니다';
    this.overlayText.textContent = head;
    this.setOverlayNote('멈춰 둔 채라 기다리고 있습니다 — 이어 보기를 누르면 재생합니다');
    toast(`${head} — 이어 보기를 누르면 재생합니다`, 3000);
  }

  /** 끝난·꺼진 방송 안내막의 '지난 다시보기' — 채널의 가장 최근 다시보기를 연다(멀티라이브 패인과 같은 동작). */
  async openLastVod() {
    const id = this.channelId;
    const b = this.vodButton;
    if (!id || isBusy(b)) return;
    setBusy(b, true);
    try {
      const res = await api.channelVods(id, 0, 1);
      if (id !== this.channelId) return;
      const vod = ((res && (res.items || res.data)) || [])[0];
      if (vod && vod.videoNo != null) window.dispatchEvent(new CustomEvent('cview:open-vod', { detail: { videoNo: Number(vod.videoNo) } }));
      else toast('아직 다시보기가 없습니다 — 방송이 끝난 직후엔 조금 걸릴 수 있습니다', 2600);
    } catch (e) {
      toast(e.message || '다시보기를 불러오지 못했습니다');
    } finally {
      setBusy(b, false);
    }
  }

  /** @param {boolean} [changed] 로그인 상태가 바뀌었는가 — 바뀌었을 때만 위 막대 팔로우 단추를 다시 읽는다. */
  refreshAuth(changed = false) {
    this.chat.updateInput();
    // 위 막대 팔로우 단추 — 로그인하면 나타나고 로그아웃하면 숨는다(지금 채널 상태를 다시 읽는다).
    if (changed && this.channelId) this.topbar.load(this.channelId);
  }
}
