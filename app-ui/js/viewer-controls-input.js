// 시청 화면 컨트롤 — 동작·입력: 스크린샷·북마크·전체 화면, 휠 볼륨, OSD 알림(flash), 시청 화면 단축키·사용자 단축키 동작.
// 예전엔 ViewerControls(viewer-controls.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 ViewerControls 다 — viewer-controls.js 가 `mixMethods(ViewerControls, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { motionReduced } from './motion.js';
import { screenshotFormat, screenshotExtension } from './screenshot-format.js';
import { api } from './api.js';
import { toast, keyBelongsToTarget, plainLetter } from './dom.js';
import { announcePolite } from './a11y.js';
import { matchPlainAction } from './shortcuts.js';
import { REVEAL_LABEL } from './platform.js';
import { toggleFullscreenOn, wheelVolumeSteps, stamp } from './viewer-controls-util.js';
import { friendlyError } from './cards.js';

export const inputMethods = {
  async screenshot() {
    if (!this.viewer.isPlaying) return;
    const id = this.viewer.channelId;
    const format = await screenshotFormat();
    // [58차] 형식을 읽는 사이 닫았거나 다른 채널을 열었으면 찍지 않는다 — 예전엔 ⌘S 직후 닫으면 '준비되지 않았습니다' 토스트가 떴다.
    if (this.viewer.channelId !== id) return;
    this.shotName = this.viewer.live?.channelName || 'CView'; // 누른 때의 채널(40차 T-P22)
    this.viewer.player.call('takeScreenshot', format);
  },

  async saveScreenshot(data) {
    if (!data || !data.ok) {
      toast('스크린샷을 찍지 못했습니다 — 영상이 아직 준비되지 않았습니다');
      return;
    }
    const name = this.shotName || this.viewer.live?.channelName || 'CView';
    this.shotName = null;
    try {
      const path = await api.saveFile('screenshot', `${name}_${stamp()}.${screenshotExtension(data)}`, data.base64, null);
      this.flash('스크린샷 저장됨');
      // 저장한 파일을 바로 찾게 — 받기·녹화 알림처럼 '폴더에서 보기'를 단다.
      toast(`스크린샷을 저장했습니다 — ${path}`, 5000, { label: REVEAL_LABEL, run: () => api.revealPath(path).catch((er) => toast(friendlyError(er))) });
    } catch (e) {
      toast(friendlyError(e));
    }
  },

  async bookmark() {
    const id = this.viewer.channelId;
    // [66차] 저장 응답 전 다시 누르기(두 번 클릭·B 연타)는 받지 않는다 — 저장이 방송 상세를 새로 받느라 수백 ms 걸리고 Rust 는
    //   중복을 거르지 않아 같은 북마크가 둘 생겼다.
    if (!id || this.bookmarking) return;
    this.bookmarking = true;
    try {
      // 라이브 끝에서 뒤처진 만큼(재생 지연·되감기)을 넘겨 보던 장면 자리로 남긴다
      await api.bookmarkAdd(id, null, Number.isFinite(this.latency) && this.latency > 0 ? this.latency : null);
      this.flash('북마크 추가');
    } catch (e) {
      toast(friendlyError(e));
    } finally {
      this.bookmarking = false;
    }
  },

  fullscreen(withChat) {
    toggleFullscreenOn(withChat ? this.root : this.stage);
  },

  onWheel(e) {
    if (!this.viewer.isPlaying || this.root.hidden) return;
    // 무대 위에 뜬 목록(⚙ 패널·⋯ 메뉴·화질 메뉴)은 스크롤한다 — 예전엔 목록이 움직이지 않고 볼륨이 바뀌어 음소거까지 풀렸다
    // (멀티라이브 칸 메뉴는 ml-pane-controls 가 같은 식으로 뺀다).
    if (e.target && e.target.closest && e.target.closest('.player-panel, .vt-menu, .quality-menu, .player-stats, .sheet-scrim')) return;
    e.preventDefault();
    // [63차] ⌃휠·트랙패드 핀치(Chromium·WebView2 는 ⌃휠로 보낸다)는 볼륨이 아니다 — 영상 위에서 핀치하면 볼륨이 바뀌고 음소거까지 풀렸다.
    if (e.ctrlKey) return;
    const steps = wheelVolumeSteps(this.wheelAcc ??= { sum: 0, at: 0 }, e);
    if (!steps) return; // 트랙패드의 잘게 쪼개진 움직임 — 한 단계만큼 모일 때까지 기다린다
    const range = this.root.querySelector('#volume');
    const before = range.value;
    range.value = String(Math.min(100, Math.max(0, Number(range.value) + steps * 5)));
    if (range.value === before) { this.flash(`볼륨 ${range.value}%`); return; } // 이미 0·100% — 다시 저장하지 않는다
    range.dispatchEvent(new Event('input'));
    range.dispatchEvent(new Event('change')); // 저장은 viewer 가 잠잠해진 뒤 한 번으로 모은다
    this.volumeReveal?.peek();
    this.wake?.();
    this.flash(`볼륨 ${range.value}%`);
  },

  flash(text) {
    // [55차 A] 이미 보이는 같은 문구면(끝 볼륨에서 키 반복 등) 글자·낭독을 다시 쓰지 않고, 걸린 페이드는 강제 레이아웃 없이 되감는다
    //   (멀티라이브 단독 보기 ml-watch flash 와 같은 방식).
    const same = !this.osd.hidden && this.osd.textContent === text;
    if (!same) {
      announcePolite(text);
      this.osd.textContent = text;
    }
    this.osd.hidden = false;
    // [41차 M-27] 모션 줄이기면 페이드가 없다(motion.css) — 다시 걸기용 강제 레이아웃(offsetWidth)을 휠·키 반복마다 읽지 않는다.
    if (!motionReduced()) {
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
  },

  onKey(e) {
    if (this.root.hidden || !this.viewer.isPlaying || keyBelongsToTarget(e)) return;
    const mod = e.metaKey || e.ctrlKey;
    const letter = plainLetter(e);
    const range = this.root.querySelector('#volume');
    // 누르고 있는 키의 반복(30차) — 토글 키(Space·M·L·B·I·사용자 단축키·전체 화면)는 첫 누름만 받는다. 예전엔 Space 를 누르고 있으면
    // 반복마다 멈춤·재생이 뒤집히고(코디네이터에도 그만큼 알림) M 은 음소거가 깜빡였으며 B 는 북마크 요청이 쌓였다.
    // 볼륨(↑↓)·배속(< >)처럼 이어지는 키는 그대로 받는다(←→ 는 viewer-extras 가 모아서 한 번).
    if (e.repeat && !['ArrowUp', 'ArrowDown', '<', '>'].includes(e.key)) {
      if (e.key === ' ' || matchPlainAction(e) || ['m', 'l', 'i', 'b'].includes(letter) || (e.metaKey && e.key.toLowerCase() === 'f')) e.preventDefault();
      return;
    }
    // 사용자 단축키(맨 글자) — 수식 키 바인딩은 메뉴가 받는다 (SET-12).
    const act = matchPlainAction(e);
    if (act) {
      e.preventDefault();
      this.runAction(act);
      return;
    }
    if (e.key === ' ' && !mod) {
      e.preventDefault();
      this.togglePlay();
    } else if (letter === 'm' && !mod) {
      this.viewer.toggleMute();
      this.flash(this.viewer.sessionMuted ? '음소거' : '음소거 해제');
    } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !mod) {
      e.preventDefault();
      const next = String(Math.min(100, Math.max(0, Number(range.value) + (e.key === 'ArrowUp' ? 5 : -5))));
      // (감사 0401-P04) 이미 0·100% 면 값 쓰기·input/change(저장)를 건너뛰고 알림만 — 휠 경로와 같다.
      if (next === range.value) { this.flash(`볼륨 ${next}%`); return; }
      range.value = next;
      range.dispatchEvent(new Event('input'));
      range.dispatchEvent(new Event('change'));
      this.volumeReveal?.peek();
      this.flash(`볼륨 ${range.value}%`);
    } else if (e.metaKey && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      this.fullscreen(false);
    } else if (e.metaKey && e.ctrlKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      this.fullscreen(true);
    } else if ((e.key === '<' || e.key === '>') && !mod && !e.altKey) {
      e.preventDefault();
      this.stepRate(e.key === '>' ? 1 : -1);
    } else if (letter === 'l' && !mod) {
      this.goLive();
    } else if (letter === 'i' && !mod && !e.altKey && !e.shiftKey) {
      this.toggleStats();
    } else if (letter === 'b' && !mod && !e.altKey && !e.shiftKey) {
      // 단독 무대(ml-watch)와 같게 맨 글자 B 도 북마크(M-9 — 두 화면의 키를 맞춘다). 예약 키라 사용자 단축키와 겹치지 않는다.
      this.bookmark();
    }
  },

  runAction(action) {
    switch (action) {
      case 'toggleFullscreen': this.fullscreen(false); break;
      case 'toggleChat': this.viewer.extras?.cycleMode(); break;
      case 'togglePiP': this.togglePip(); break;
      case 'screenshot': this.screenshot(); break;
      case 'bookmarkStream': this.bookmark(); break;
      default: break;
    }
  },
};
