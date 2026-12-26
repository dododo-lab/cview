// 라이브 메뉴 단독 보기(원본 시청 모드) 도구 — 멀티라이브 패인 하나를 라이브 무대로 쓸 때,
// 예전 시청 화면(viewer.js)에 있던 기능을 같은 패인 위에서 그대로 쓰게 한다.
//
// - 단축키: Space 재생/일시정지 · M 음소거 · ↑↓ 볼륨 · L 라이브로 · T 화면 넓게 · ←/→ 되감기(⇧ 60초) · 사용자 맨 글자 동작(F·C·P…)
// - 단독 시청은 영상 위에 ⋯와 닫기만 남긴다. 채널 동작은 영상 아래, 표시 방식은 헤더에서 제공한다.
// - 아래 막대 단추: 녹화(live-record.js) · 스크린샷 · 북마크 · 영상+채팅 전체 화면 · 가운데 OSD
// - 패인 ⚙ 의 배속·화면 꽉 채우기·자동 보정/업스케일·이퀄라이저(Windows)는 무대 패인에만(ml-pane-controls.js setStage)
// 앱 메뉴 동작(⌘S·⇧⌘F·PiP·⌘W 등)은 app.js 가 이 도구로 넘긴다.
import { motionReduced } from './motion.js';
import { cycleSleep, sleepLabel, onSleepChange, sleepRemaining } from './sleep-timer.js';
import { screenshotFormat, screenshotExtension } from './screenshot-format.js';
import { api } from './api.js';
import { esc, toast, keyBelongsToTarget, plainLetter } from './dom.js';
import { announcePolite } from './a11y.js';
import { chatPrefs, onChatPrefs, updateChatPrefs } from './chat-prefs.js';
import { matchPlainAction, currentBindings, bindingLabel, onShortcuts } from './shortcuts.js';
import { togglePipFor, stamp, toggleFullscreenOn } from './viewer-controls.js';
import { createSeekRepeater } from './viewer-extras.js';
import { friendlyError } from './cards.js';
import { REVEAL_LABEL, kbd } from './platform.js';
import { WatchInfoPanel } from './ml-watch-info.js';
import { setAttr, setProp } from './ml-shared.js';
import { LiveRecorder, isRecordShortcut } from './live-record.js';
import { WATCH_ICON, WatchChannelActions, watchMenuItemsHtml, applyMenuKeyHints } from './watch-actions.js';

const CHAT_MODES = ['side', 'overlay', 'hidden'];
const CHAT_MODE_LABEL = { side: '채팅: 옆', overlay: '채팅: 영상 위', hidden: '채팅: 숨김' };
const CHAT_MODE_BUTTON = { side: '채팅 옆', overlay: '채팅 겹침', hidden: '채팅 숨김' }; // 머리줄 단추의 글자

// 아이콘·응원/채널 묶음·⋯ 항목 순서·팔로우/즐겨찾기/응원 동작은 예전 시청 화면(viewer-topbar.js)과 같이 watch-actions.js 를 쓴다.
export { WATCH_ICON };

/**
 * 막대(아래)에 넣는 단독 보기 전용 단추 — 영상을 담는 동작(녹화·스크린샷·북마크)만. 멀티라이브 보기에서는 CSS 가 숨긴다.
 * 채팅 표시 방식은 헤더에서 전환한다.
 */
export function watchBarHtml() {
  return `
        <button class="ml-pane-btn ml-watch-only rec-btn" data-mw="record" title="${kbd('녹화 시작 (⌥⌘R)')}" aria-label="녹화 시작" aria-pressed="false"><span class="rec-dot"></span><span class="rec-time" aria-hidden="true"></span></button>
        <button class="ml-pane-btn ml-watch-only" data-mw="shot" title="${kbd('스크린샷 (⌘S)')}" aria-label="스크린샷">${WATCH_ICON.camera}</button>
        <button class="ml-pane-btn ml-watch-only" data-mw="bookmark" title="북마크 (B)" aria-label="북마크">${WATCH_ICON.bookmark}</button>`;
}

export function watchBarEndHtml() {
  return `<button class="ml-pane-btn ml-watch-only" data-mw="fullchat" title="${kbd('영상+채팅 전체 화면 (⌃⌘F)')}" aria-label="영상과 채팅 전체 화면">${WATCH_ICON.chatFull}</button>`;
}

/** 녹화 중 표시 — 아래 막대가 숨거나 좁아 단추가 없을 때 영상 왼쪽 위에. 누르지 않으니 아래 것을 가리지 않는다. */
export function recBadgeHtml() {
  return '<span class="ml-rec-badge rec-btn recording" aria-hidden="true" hidden><span class="rec-dot"></span><span></span></span>';
}

/** 품질 지표는 유지하되 단독 보기에서는 설정에서 확인한다. */
export function watchStatusHtml() {
  return '<button class="ml-q-badge ml-watch-only" data-mp="quality" aria-haspopup="menu" aria-expanded="false" hidden><span class="ml-q-res"></span><span class="ml-q-lat"></span></button>';
}

/** 단독 보기의 더 보기 메뉴. 하단이나 헤더가 가려진 경우에만 해당 동작을 노출한다. */
export function watchMenuHtml(shared) {
  return watchMenuItemsHtml({
    item: (mw, icon, label, { key, attrs }) => `<button class="ml-menu-item ml-watch-only" role="menuitem" data-mw="${mw}"${attrs}>${icon}<span>${label}</span>${key ? `<kbd class="ml-menu-key" data-key-of="${key}"></kbd>` : ''}</button>`,
    label: (text) => `<div class="ml-menu-label ml-watch-only" aria-hidden="true">${text}</div>`,
    sep: '<div class="ml-menu-sep ml-watch-only"></div>',
    slot: { channel: shared.info, retry: shared.retry, pip: shared.pip, view: shared.view },
    attrs: { sleep: ' data-keep-open title="누를 때마다 15·30·60·90분 · 끄기"' },
    record: true,
    sleepText: sleepLabel(),
  });
}

export class WatchTools {
  /**
   * @param {import('./multilive.js').MultiLivePage} page
   */
  constructor(page) {
    this.page = page;
    this.root = page.root;
    this.body = page.root.querySelector('.ml-body');
    this.gridChatOverlay = false; // 멀티라이브 보기의 "그리드에서 채팅 오버레이" 설정
    this.channelId = null;
    this.cinemaChat = null; // 시네마 배치에서만 쓰는 채팅 표시 방식 — 저장하지 않는다(live-studio.js)
    this.hooked = new WeakSet(); // 스크린샷 응답을 듣는 패인 브리지
    // 영상 아래 채널 정보·다시보기·클립·커뮤니티
    // 채널 카드의 구독·팔로우 단추(78차)는 위 막대와 같은 채널 동작(this.actions)을 쓴다 — 누름은 아래 [data-mw] 처리기가 받는다
    this.infoPanel = new WatchInfoPanel(page.root.querySelector('.ml-watch-info'), { social: { onHero: () => this.renderSocial() } });
    // 위 막대 채널 동작 — 대상은 무대 세션, 응원 센터는 멀티라이브 수신자 전환과 함께(watch-actions.js, 시청 화면과 공용)
    this.actions = new WatchChannelActions({
      target: () => {
        const s = this.session;
        return { channelId: this.channelId, channelName: s?.channelName, imageUrl: s?.profileImageUrl, liveTitle: s?.liveTitle };
      },
      isLoggedIn: () => this.page.isLoggedIn(),
      onChange: () => this.renderSocial(),
      multi: true,
    });

    this.recorder = new LiveRecorder(this);

    this.osd = document.createElement('div');
    this.osd.className = 'player-osd';
    // 보이는 OSD 는 꾸밈 — 낭독은 늘 있는 자리(announcePolite)로. 숨었다 나타나고 패인 사이를 옮겨 다니는 live 영역은 읽히지 않았다.
    this.osd.setAttribute('aria-hidden', 'true');
    this.osd.hidden = true;
    page.stage.append(this.osd);

    this.root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-mw]');
      if (!b || !this.active) return;
      e.stopPropagation();
      if (this.infoPanel.staleDom && b.closest('.ml-watch-info')) return;
      switch (b.dataset.mw) {
        case 'record': this.recorder.toggle(); break;
        case 'shot': this.screenshot(); break;
        case 'bookmark': this.bookmark(); break;
        case 'sleep': {
          const m = cycleSleep();
          if (m) toast(`${m}분 뒤 재생을 멈춥니다`, 1800);
          break;
        }
        case 'chatmode': this.cycleChatMode(); break;
        case 'fullchat': this.fullscreen(true); break;
        case 'popout': window.dispatchEvent(new CustomEvent('cview:menu', { detail: 'window-player' })); break;
        case 'multi': if (this.channelId && this.page.onAddChannel) this.page.onAddChannel(this.channelId); break;
        default: this.actions.run(b.dataset.mw, b); break; // 팔로우·즐겨찾기·링크·치지직·응원(watch-actions.js)
      }
    });
    document.addEventListener('keydown', (e) => this.onKey(e));
    // 영상+채팅 전체 화면 단추 — 들어가면 '끝내기'로 바꾼다(패인마다 하나씩 있다).
    document.addEventListener('fullscreenchange', () => {
      const on = Boolean(this.body) && document.fullscreenElement === this.body;
      for (const btn of this.root.querySelectorAll('[data-mw="fullchat"]')) {
        if (btn.dataset.fs === String(on)) continue;
        btn.dataset.fs = String(on);
        // [64차] ⋯ 메뉴 줄도 같은 표지라 innerHTML 을 아이콘만으로 바꾸면 글자·단축키가 사라졌다 → 메뉴 줄은 글자만 바꾼다.
        if (btn.classList.contains('ml-menu-item')) {
          const span = btn.querySelector(':scope > span');
          if (span) span.textContent = on ? '전체 화면 끝내기' : '영상+채팅 전체 화면';
          continue;
        }
        btn.innerHTML = on ? WATCH_ICON.fullscreenExit : WATCH_ICON.chatFull;
        btn.title = kbd(on ? '전체 화면 끝내기 (⌃⌘F · Esc)' : '영상+채팅 전체 화면 (⌃⌘F)');
        btn.setAttribute('aria-label', on ? '전체 화면 끝내기' : '영상과 채팅 전체 화면');
      }
    });
    onChatPrefs(() => this.applyChatMode());
    // 자동 종료 메뉴 글자 — 바뀔 때와 1분마다 남은 시간을 맞춘다.
    // [56차 C] 주기 갱신은 열린 메뉴만, 바뀐 글자만 — 닫힌 패인 메뉴 넷의 글자를 홈에서도 30초마다 다시 썼다(감사 1054-P02). 메뉴를
    //   열 때는 ml-pane-controls toggleMenu 가 맞춘다. 켜고 끌 때(onSleepChange)는 모두 맞춘다.
    const syncSleep = (all = false) => {
      const t = sleepLabel();
      for (const el of this.root.querySelectorAll(all ? '[data-mw="sleep"] > span' : '.ml-pane-menu:not([hidden]) [data-mw="sleep"] > span')) {
        if (el.textContent !== t) el.textContent = t;
      }
    };
    // 30초 맞춤 타이머는 자동 종료가 켜져 있고 창이 보일 때만 건다(32차: 예전엔 앱이 켜진 내내 30초마다 깨어 꺼진 타이머를 보고
    // 돌아갔다). 켜고 끌 때·창이 다시 보일 때 바로 한 번 맞춘다.
    let sleepTick = 0;
    const syncSleepTimer = () => {
      const want = sleepRemaining() > 0 && !document.hidden;
      if (want && !sleepTick) sleepTick = setInterval(() => { if (sleepRemaining()) syncSleep(); }, 30 * 1000);
      else if (!want && sleepTick) { clearInterval(sleepTick); sleepTick = 0; }
    };
    onSleepChange(() => { syncSleep(true); syncSleepTimer(); });
    document.addEventListener('visibilitychange', () => { syncSleepTimer(); if (sleepTick) syncSleep(); });
    // 단축키 표시 — 사용자가 바꾼 키(설정 › 단축키)를 단추 툴팁·⋯ 메뉴에 그대로 보인다.
    onShortcuts(() => this.applyShortcutHints());
    this.applyShortcutHints();
  }

  // ── 상단 바 채널 묶음(팔로우·즐겨찾기) ─────────────

  /** 로그인·로그아웃 — 팔로우 단추를 그 상태로 다시 읽는다(로그아웃이면 숨는다). */
  refreshAuth() {
    if (this.channelId) this.loadSocial(this.channelId);
  }

  loadSocial(channelId) {
    return this.actions.load(channelId);
  }

  /** 팔로우(로그인했을 때만)·즐겨찾기 단추와 ⋯ 항목을 지금 상태로. 상태를 모르면 팔로우는 숨긴다. */
  renderSocial() {
    this.actions.render(this.root, { attr: 'data-mw', menuItem: 'ml-menu-item', label: '.ml-wt-label', icon: '.ml-wt-ico, svg', menuAria: true });
  }

  /** 단추 툴팁·⋯ 메뉴 오른쪽의 단축키 — 지금 바인딩(바꿀 수 있는 것)과 고정 키. */
  applyShortcutHints() {
    applyMenuKeyHints(this.root.querySelectorAll('.ml-more-pane [data-key-of]'));
    this.applyChatMode();
  }

  /** 라이브 메뉴 단독 보기가 화면에 떠 있는가. */
  get active() {
    return this.page.watchSlot != null && !this.root.hidden;
  }

  get pane() {
    return this.page.watchSlot != null ? this.page.panes.get(this.page.watchSlot) || null : null;
  }

  get session() {
    const st = this.page.state;
    return (st && st.watchId && (st.sessions || []).find((x) => x.id === st.watchId)) || null;
  }

  get video() {
    return this.pane?.controls.video || null;
  }

  /** multilive.render 끝에서 — 단독 보기에 들어오고 나가거나 채널이 바뀔 때 화면을 맞춘다. */
  sync() {
    const s = this.page.watchSlot != null ? this.session : null;
    const id = s ? s.channelId : null;
    // 채팅 배치(applyChatMode)는 multilive.render 가 패인 FLIP 이 새 자리를 재기 전에 이미 맞췄다(42차 C-0110-01).
    if (id !== this.channelId) {
      this.channelId = id;
      // [42차 C-0110-08] 채널이 바뀌면 앞 채널 패인에 붙은 OSD(볼륨 60% 등)를 걷는다 — 1.3초 안에 A→B→A 로 돌아오면 A 패인 안에
      //   남은 옛 문구가 다시 보였다. 다음 조작이 지금 패인에 새로 붙인다.
      clearTimeout(this.osdTimer);
      this.osd.hidden = true;
      // [54차 C] 앞 채널 패인에 모아 둔 되감기(반복 입력 160ms 뒤 한 번)도 버린다 — 채널을 바꾼 뒤 앞 패인에서 되감기가 실행됐다.
      this.seeker?.cancel();
      this.seekerBridge = null;
      this.loadSocial(id);
    }
    // '화면 넓게'면 칸을 숨긴다 — 같은 채널이면 내용은 두고 표시만 끈다(포커스 정보 칸과 같다, WatchInfoPanel.show).
    this.infoPanel.show(id, { visible: Boolean(id) && !this.page.watchWide });
    if (s) { this.infoPanel.syncViewers(s.viewerCountText); this.infoPanel.syncDuration(s); this.infoPanel.syncLive(s); } // 시청자 수가 바뀌면 정보란 숫자가 굴러 바뀐다
    const pane = this.pane;
    if (pane && !this.hooked.has(pane.bridge)) {
      this.hooked.add(pane.bridge);
      this.applyShortcutHints(); // 새로 만든 패인의 ⋯ 메뉴에도 단축키를 채운다
      pane.bridge.onMessage((type, data) => {
        if (type === 'screenshot' && pane.shotPending) {
          pane.shotPending = false;
          this.saveScreenshot(data);
        }
      });
    }
    this.recorder.sync(); // 녹화하던 채널이 무대에서 내려갔으면 끝내고, 남아 있으면 이 패인에 표시한다
  }

  // ── 채팅 표시 방식 (PLY-12) — 예전 시청 화면과 같은 설정(chat.displayMode)을 쓴다 ──

  get chatMode() {
    if (this.page.watchWide && this.cinemaChat) return this.cinemaChat;
    const m = chatPrefs().displayMode;
    return CHAT_MODES.includes(m) ? m : 'side';
  }

  /** 멀티라이브 보기는 "그리드에서 채팅 오버레이" 설정, 단독 보기는 채팅 표시 방식을 따른다. */
  applyChatMode() {
    const watching = this.page.watchSlot != null;
    const mode = this.chatMode;
    this.body.classList.toggle('chat-overlay', watching ? mode === 'overlay' : this.gridChatOverlay);
    this.body.classList.toggle('chat-hidden', watching ? mode === 'hidden' : !!(this.gridChatOverlay && this.page.studioHideChat));
    const p = chatPrefs();
    // [36차] 멀티라이브 상태(render → sync)마다 불린다 — 같은 값은 다시 쓰지 않고, 채팅 배치가 실제로 바뀔 때만 무대 크기·채팅 겹침을
    //   다시 잰다. 예전엔 상태가 올 때마다 style·title 을 다시 쓰고(속성 변경 8~9번), 200ms 뒤 무대를 재며(강제 레이아웃)
    //   multilive_stage_size IPC 를 보내 Rust 매니저를 잠그고 상태 감시를 한 번 더 깨웠다.
    const overlayW = `${Math.min(560, Math.max(240, Number(p.overlayWidth) || 320))}px`;
    // [55차 C] 폭 손잡이를 끄는 중(.resizing)엔 저장값으로 되돌리지 않는다 — 상태가 오면 끄던 폭이 놓기 전에 옛 폭으로 돌아갔다(감사 1412-CORR02).
    if (!this.body.classList.contains('resizing') && this.body.style.getPropertyValue('--overlay-w') !== overlayW) this.body.style.setProperty('--overlay-w', overlayW);
    // 단독 보기 오버레이 채팅은 시청 화면과 같은 '오버레이 배경 투명도'(채팅 설정)를 따른다 — 그리드는 멀티라이브 설정(감사 UX-H20)
    const opacity = watching ? String(Math.min(0.95, Math.max(0.1, Number(p.overlayBackgroundOpacity) || 0.5))) : '';
    if (this.body.style.getPropertyValue('--ml-chat-opacity') !== opacity) {
      if (opacity) this.body.style.setProperty('--ml-chat-opacity', opacity); else this.body.style.removeProperty('--ml-chat-opacity');
    }
    const key = currentBindings().toggleChat;
    const title = `${CHAT_MODE_LABEL[mode]} — 눌러서 바꾸기${key && key.key ? ` (${bindingLabel(key)})` : ''}`;
    for (const b of this.root.querySelectorAll('[data-mw="chatmode"]')) {
      if (b.title !== title) b.title = title;
      // 좁은 패인의 ⋯ 메뉴 항목(ml-pane-controls.js)은 지금 방식을 글자로 — 막대 단추는 켜짐 색으로
      const label = b.classList.contains('ml-menu-item') ? b.querySelector('span') : null;
      const text = `${CHAT_MODE_LABEL[mode]} — 바꾸기`;
      if (label) { if (label.textContent !== text) label.textContent = text; } else {
        b.classList.toggle('active', mode !== 'side');
        // [63차] 낭독 이름에도 지금 방식 — 예전엔 '채팅 표시 방식'으로 굳어 켜짐 색을 못 보는 사용자는 지금이 옆·영상 위·숨김 중 무엇인지 몰랐다(시청 화면 viewer-extras 와 같게)
        const aria = `채팅 표시 방식 바꾸기 (지금: ${CHAT_MODE_LABEL[mode].replace('채팅: ', '')})`;
        if (b.getAttribute('aria-label') !== aria) b.setAttribute('aria-label', aria);
      }
    }
    // 머리줄의 채팅 위치 단추 — 보이는 글자가 낭독 이름에도 들어가게
    const button = this.root.querySelector('[data-studio="chatmode"]'); // 이 도구가 먼저 만들어져 처음엔 없다
    if (button) {
      setProp(button, 'textContent', CHAT_MODE_BUTTON[mode]);
      setProp(button, 'title', title);
      setAttr(button, 'aria-label', `${CHAT_MODE_BUTTON[mode]} — 채팅 표시 방식 바꾸기`);
    }
    const layoutKey = `${this.body.className}|${overlayW}`;
    if (layoutKey !== this.chatLayoutKey) {
      this.chatLayoutKey = layoutKey;
      this.page.reportStageSize();
    }
  }

  cycleChatMode() {
    const next = CHAT_MODES[(CHAT_MODES.indexOf(this.chatMode) + 1) % CHAT_MODES.length];
    if (this.page.watchWide && this.cinemaChat) { this.cinemaChat = next; this.applyChatMode(); } else updateChatPrefs({ displayMode: next });
    this.flash(CHAT_MODE_LABEL[next]);
  }

  // ── 재생 동작 ─────────────────────────────

  togglePlay() {
    if (this.pane?.controls.recoverMode) { this.pane.controls.togglePlay(); return; } // 끝난 방송·멈춘 오류 — 다시 연결·이어 보기
    const v = this.video;
    if (!v) return;
    // 플레이어의 play()/pause() 는 곧바로 v.paused 를 바꾼다 — 누르기 전 상태로 문구를 고른다(예전엔 반대로 떴다).
    const wasPaused = v.paused;
    this.pane.controls.togglePlay();
    this.flash(wasPaused ? '재생' : '일시정지');
  }

  toggleMute() {
    const pane = this.pane;
    if (!pane) return;
    const c = pane.controls;
    if (!c.toggleMute()) {
      // 들리지 않는 패인(다른 패인이 소리를 가짐) — 이 패인 소리를 켠다.
      this.page.makeAudible(pane);
    }
    this.flash(c.gain === 0 ? '음소거' : '음소거 해제');
  }

  changeVolume(delta) {
    const c = this.pane?.controls;
    if (!c) return;
    const next = Math.min(100, Math.max(0, Number(c.range.value) + delta));
    // (감사 0207-P03) 끝(0·100%)에서 키를 누르고 있으면 값이 그대로다 — 반복마다 이득 설정·채널 볼륨 저장을 하지 않는다.
    if (next !== Number(c.range.value)) {
      c.range.value = String(next);
      c.setGain(next / 100);
      // 슬라이더·휠처럼 이 채널 몫으로 기억한다 — 예전엔 ↑↓ 로 맞춘 볼륨만 다음에 이 채널을 열면 100% 로 돌아갔다.
      c.noteUserGain();
    }
    c.volumeReveal.peek();
    c.wake();
    this.flash(`볼륨 ${next}%`);
  }

  goLive() {
    const c = this.pane?.controls;
    if (!c) return;
    if (c.recoverMode) { c.goLive(); return; }
    const v = c.video;
    if (v && v.paused) c.setPaused(false);
    c.normalRate(); // ⚙ 에서 고른 배속도 1 로(예전 시청 화면 LIVE 와 같다)
    c.bridge.call('seekToLiveEdge');
    this.flash('라이브로 이동');
  }

  /** 라이브 되감기(PLY-03) — 재생 목록이 허용하는 구간 안에서. */
  seekBy(step, repeat = false) {
    const video = this.video;
    const bridge = this.pane && this.pane.bridge;
    if (!bridge) return;
    // 키를 누르고 있으면 반복마다 seek 하지 않고 모았다가 한 번(viewer-extras createSeekRepeater) — 패인을 바꾸면 앞 패인 것을 버린다.
    if (this.seekerBridge !== bridge) { this.seeker?.cancel(); this.seekerBridge = bridge; }
    this.seeker ??= createSeekRepeater((text) => this.flash(text));
    this.seeker.press(video, step, repeat, {
      seek: (t) => bridge.call('seek', t),
      live: () => bridge.call('seekToLiveEdge'),
      metrics: () => this.pane?.controls?.lastMetrics || null,
    });
  }

  async screenshot() {
    const pane = this.pane;
    if (!pane) return;
    pane.shotPending = true;
    // 누른 때의 채널 이름 — 인코딩하는 사이 채널을 바꾸면 A 프레임이 B 이름으로 저장됐다(40차 T-P22).
    this.shotName = this.session?.channelName || 'CView';
    pane.bridge.call('takeScreenshot', await screenshotFormat());
  }

  async saveScreenshot(data) {
    if (!data || !data.ok) {
      toast('스크린샷을 찍지 못했습니다 — 영상이 아직 준비되지 않았습니다');
      return;
    }
    const name = this.shotName || this.session?.channelName || 'CView';
    this.shotName = null;
    const ch = this.channelId;
    try {
      const path = await api.saveFile('screenshot', `${name}_${stamp()}.${screenshotExtension(data)}`, data.base64, null);
      // [55차 C] 저장하는 사이 채널을 옮겼으면 새 영상 위에 띄우지 않는다 — 아래 토스트가 알린다(감사 2021-P03).
      if (this.channelId === ch) this.flash('스크린샷 저장됨');
      // 저장한 파일을 바로 찾게 — 받기·녹화 알림처럼 '폴더에서 보기'를 단다.
      toast(`스크린샷을 저장했습니다 — ${path}`, 5000, { label: REVEAL_LABEL, run: () => api.revealPath(path).catch((er) => toast(friendlyError(er))) });
    } catch (e) {
      toast(friendlyError(e));
    }
  }

  async bookmark() {
    const id = this.channelId;
    // [66차] 저장 응답 전 다시 누르기(두 번 클릭·B 연타)는 받지 않는다 — 저장이 방송 상세를 새로 받느라 수백 ms 걸리고 Rust 는
    //   중복을 거르지 않아 같은 북마크가 둘 생겼다.
    if (!id || this.bookmarking) return;
    this.bookmarking = true;
    const pane = this.pane;
    try {
      const lat = pane?.controls?.latency;
      await api.bookmarkAdd(id, null, Number.isFinite(lat) && lat > 0 ? lat : null);
      // (감사 0430-P03) 응답 사이 채널·패인이 바뀌었으면 새 채널 패인에 '북마크 추가'를 띄우지 않고 알림으로 — 어느 채널 것인지 헷갈렸다.
      if (this.channelId !== id || this.pane !== pane) toast('앞 채널을 북마크에 추가했습니다');
      else this.flash('북마크 추가');
    } catch (e) {
      toast(friendlyError(e));
    } finally {
      this.bookmarking = false;
    }
  }

  async togglePip() {
    const label = await togglePipFor(this.video);
    if (label) this.flash(label);
  }

  /** 영상 전체 화면(패인) 또는 영상+채팅 전체 화면(무대+채팅). 이미 전체 화면이면 끝낸다. */
  fullscreen(withChat) {
    toggleFullscreenOn(withChat ? this.body : this.pane?.el);
  }

  flash(text) {
    // 패인 안에 둔다 — 패인 전체 화면에서도 보이게.
    const host = this.pane?.el || this.page.stage;
    // (감사 0207-P03) 이미 보이는 같은 문구면(끝 볼륨에서 키 반복 등) 글자·스크린 리더 알림을 다시 쓰지 않는다.
    const same = !this.osd.hidden && this.osd.parentElement === host && this.osd.textContent === text;
    if (this.osd.parentElement !== host) host.append(this.osd);
    if (!same) {
      announcePolite(text);
      this.osd.textContent = text;
    }
    this.osd.hidden = false;
    // [41차 M-27] 모션 줄이기면 페이드가 없다(motion.css) — 다시 걸기용 강제 레이아웃(offsetWidth)을 휠·키 반복마다 읽지 않는다.
    if (!motionReduced()) {
      // (감사 0207-P03) 페이드가 걸려 있으면 처음으로 되감는다 — 클래스를 뺐다 넣으려 반복마다 강제 레이아웃(offsetWidth)을 읽었다.
      const anims = this.osd.classList.contains('fade') ? this.osd.getAnimations() : [];
      if (anims.length) {
        for (const a of anims) { a.currentTime = 0; a.play(); }
      } else {
        this.osd.classList.remove('fade');
        void this.osd.offsetWidth;
        this.osd.classList.add('fade');
      }
    } else {
      this.osd.classList.remove('fade');
    }
    clearTimeout(this.osdTimer);
    this.osdTimer = setTimeout(() => { this.osd.hidden = true; }, 1300);
  }

  // ── 단축키 — 예전 시청 화면(viewer-controls·viewer-extras)과 같은 키 ──

  onKey(e) {
    if (!this.active || !this.pane || keyBelongsToTarget(e)) return;
    const mod = e.metaKey || e.ctrlKey;
    const act = matchPlainAction(e);
    if (act) {
      e.preventDefault();
      // 누르고 있으면 오는 반복 키는 버린다 — 예전엔 전체 화면·PiP 가 켜졌다 꺼지기를 거듭하고 스크린샷·북마크가 반복 수만큼 쌓였다.
      if (e.repeat) return;
      if (act === 'toggleFullscreen') this.fullscreen(false);
      else if (act === 'toggleChat') this.cycleChatMode();
      else if (act === 'togglePiP') this.togglePip();
      else if (act === 'screenshot') this.screenshot();
      else if (act === 'bookmarkStream') this.bookmark();
      return;
    }
    if (mod || e.altKey) {
      if (isRecordShortcut(e)) { e.preventDefault(); if (!e.repeat) this.recorder.toggle(); return; }
      if (e.metaKey && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); this.fullscreen(false); }
      else if (e.metaKey && e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); this.fullscreen(true); }
      return;
    }
    const key = e.key.length === 1 ? (plainLetter(e) || e.key) : e.key;
    // 볼륨(↑↓)·되감기(←→)만 누르고 있는 동안 이어 간다. Space·M·L·B 는 첫 누름만 — 예전엔 Space 를 누르고 있으면 멈춤·재생이
    // 반복마다 뒤집혀(코디네이터에도 그만큼 알림) 어느 쪽으로 끝날지 몰랐고, B 는 반복 수만큼 북마크를 쌓았다.
    const once = e.repeat;
    if (key === ' ') { e.preventDefault(); if (!once) this.togglePlay(); }
    else if (key === 'm') { if (!once) this.toggleMute(); }
    else if (key === 'ArrowUp' || key === 'ArrowDown') { e.preventDefault(); this.changeVolume(key === 'ArrowUp' ? 5 : -5); }
    else if (key === 'ArrowLeft' || key === 'ArrowRight') { e.preventDefault(); this.seekBy((e.shiftKey ? 60 : 10) * (key === 'ArrowLeft' ? -1 : 1), e.repeat); }
    else if (key === 'l') { if (!once) this.goLive(); }
    else if (key === 't') { if (!once) this.page.toggleWatchWide(); } // 화면 넓게 — 영상 아래 채널 정보 숨기기
    else if (key === 'b' && !e.shiftKey) { if (!once) this.bookmark(); }
  }
}
