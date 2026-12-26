// 시청 화면 컨트롤 — 치지직 플레이어식 영상 위 오버레이(막대 자동 숨김·볼륨 펼침·가운데 재생·버퍼링 로더·영상 위 입력 받기).
// 예전엔 ViewerControls(viewer-controls.js) 안에 있던 메서드다(모듈 분할).
//   `this` 는 ViewerControls 다 — viewer-controls.js 가 `mixMethods(ViewerControls, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { ICON, installVolumeReveal } from './viewer-controls-util.js';

export const overlayMethods = {
  /**
   * 치지직 플레이어식 오버레이 — 컨트롤 막대를 영상 위 아래쪽 그라데이션으로 옮기고,
   * 마우스를 움직이면 나타났다가 재생 중 2.5초 가만히 있으면 커서와 함께 숨긴다.
   * 일시정지·메뉴가 열려 있으면 계속 보인다. 일시정지면 가운데 큰 재생 표시.
   */
  installOverlay() {
    const stage = this.stage;
    const bar = this.bar;
    bar.classList.add('chzzk-bar');
    // 볼륨: 아이콘에 마우스를 올리면 슬라이더가 펼쳐진다
    const mute = bar.querySelector('#mute');
    const volume = bar.querySelector('#volume');
    const vol = document.createElement('div');
    vol.className = 'vol-group';
    mute.before(vol);
    vol.append(mute, volume);
    this.volumeReveal = installVolumeReveal(vol, volume);
    const syncVolumeFill = () => volume.style.setProperty('--fill', `${volume.value}%`);
    volume.addEventListener('input', syncVolumeFill);
    new MutationObserver(syncVolumeFill).observe(volume, { attributes: true, attributeFilter: ['value'] });
    syncVolumeFill();
    stage.append(bar);
    this.center = document.createElement('button');
    this.center.className = 'stage-center-play';
    this.center.setAttribute('aria-label', '재생');
    this.center.innerHTML = ICON.play;
    this.center.addEventListener('click', () => this.togglePlay());
    stage.append(this.center);
    // 버퍼링 — 영상 가운데 로고 로더(motion.css). 재생 중 데이터가 모자라면 보이고 다시 재생되면 숨는다.
    const buffer = document.createElement('div');
    buffer.className = 'spinner stage-buffer';
    buffer.setAttribute('aria-hidden', 'true');
    stage.append(buffer);

    // 위쪽 오버레이(채널·제목·바로 전환·창 동작)도 아래 막대와 함께 나타나고 숨는다.
    const top = stage.querySelector('.stage-top');
    const menuOpen = () => !this.qualityMenu.hidden || Boolean(this.root.querySelector('.player-panel:not([hidden]), .vt-menu:not([hidden])'));
    const hide = () => {
      // 시청 화면이 숨어 있으면(시작 직후·다른 메뉴) 막대를 숨기고 멈춘다 — 예전엔 정지 상태(영상 없음 포함)면
      // 2.5초마다 다시 깨워 앱이 끝날 때까지 돌았다. 다시 보이면 마우스 움직임·초점·정지 표시(renderStatus)가 깨운다.
      if (stage.closest('[hidden]')) { stage.classList.remove('ctl-visible'); stage.classList.add('idle'); return; }
      // 키보드 초점이 막대 안에 있으면 숨기지 않는다(마우스 클릭으로 생긴 초점은 :focus-visible 이 아니라 숨는다).
      // 일시정지면 막대를 보인 채 타이머를 멈춘다 — 예전엔 멈춰 둔 동안 2.5초마다 다시 깨어(멈춘 채 자리를 비우면 끝없이) 돌았다.
      // 다시 재생하면 renderStatus 가 깨워 2.5초 뒤 숨긴다.
      if (stage.classList.contains('paused')) { this.showBar(); return; }
      const keyFocus = stage.querySelector(':is(button, input, select):focus-visible');
      if (menuOpen() || bar.matches(':hover') || top?.matches(':hover') || keyFocus || this.volumeReveal.isOpen()) { this.wake(); return; }
      stage.classList.remove('ctl-visible');
      stage.classList.add('idle');
    };
    // 숨기기 타이머는 하나만 걸어 두고 마감 시각만 미룬다 — 예전엔 mousemove(초당 60~120번)마다 clearTimeout·setTimeout 을 새로 걸었다.
    this.idleTimer = 0;
    this.idleDeadline = 0;
    const tick = () => {
      this.idleTimer = 0;
      const left = this.idleDeadline - performance.now();
      if (left > 30) { this.idleTimer = setTimeout(tick, left); return; }
      hide();
    };
    const armIdle = (ms) => {
      this.idleDeadline = performance.now() + ms;
      if (!this.idleTimer) this.idleTimer = setTimeout(tick, ms);
    };
    this.showBar = () => {
      stage.classList.add('ctl-visible');
      stage.classList.remove('idle');
    };
    this.wake = () => {
      this.showBar();
      armIdle(2500);
    };
    stage.addEventListener('mousemove', this.wake);
    stage.addEventListener('mousedown', this.wake);
    // 무대를 떠나면 0.4초 뒤 — 걸린 타이머가 더 늦으면 앞당긴다.
    stage.addEventListener('mouseleave', () => { clearTimeout(this.idleTimer); this.idleTimer = 0; armIdle(400); });
    bar.addEventListener('focusin', this.wake);
    top?.addEventListener('focusin', this.wake);
    // 영상은 iframe 안이라 그 문서의 마우스 움직임도 받는다(같은 출처).
    const iframe = stage.querySelector('iframe');
    // 영상 위 투명 클릭 차단층(H-4) — 멀티라이브 .ml-pane-hit 처럼. 영상을 누르면 초점이 iframe 으로 넘어가
    // 부모 문서의 단축키(Space·M·방향키·F·C·P·L)와 Esc 가 모두 죽고, 무대의 dblclick(전체 화면)도 받지 못했다.
    // iframe 바로 뒤에 두고 z-index 를 주지 않아 오류 오버레이(다시 시도)·막대·가운데 재생 버튼보다는 아래에 깔린다.
    const hit = document.createElement('div');
    hit.className = 'player-hit';
    hit.setAttribute('aria-hidden', 'true');
    iframe.after(hit);
    // 누르면 남아 있던 버튼 초점도 내려놓는다 — Space 가 방금 누른 버튼을 다시 누르지 않고 재생/일시정지로 가게.
    hit.addEventListener('mousedown', () => {
      const a = document.activeElement;
      if (a && a !== document.body && stage.contains(a)) a.blur();
    });
    const hook = () => {
      try {
        const doc = iframe.contentDocument;
        // 치지직처럼 무대는 테마와 상관없이 검정 — 영상 위아래·좌우 여백도 같은 색.
        iframe.contentWindow?.setStageBackgroundColor?.('#000');
        if (!doc || doc.__cviewWake) return;
        doc.__cviewWake = true;
        doc.addEventListener('mousemove', this.wake);
        doc.addEventListener('mousedown', this.wake);
        // 휠도 영상(iframe) 위에서 받는다 — 거품이 부모 문서로 오지 않아 영상 위에서는 볼륨이 바뀌지 않았다.
        doc.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
        // 그래도 초점이 iframe 에 들어가면(전체 화면 전환 등) 키와 두 번 누르기를 부모로 넘긴다(H-4).
        doc.addEventListener('keydown', (e) => {
          const t = e.target;
          if (t && t.closest && t.closest('input, textarea, select, [contenteditable]')) return;
          const clone = new KeyboardEvent('keydown', {
            key: e.key, code: e.code, repeat: e.repeat, bubbles: true, cancelable: true,
            metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey,
          });
          if (!document.dispatchEvent(clone)) e.preventDefault();
        });
        doc.addEventListener('dblclick', () => this.fullscreen(false));
        // 미디어 이벤트는 거품이 일지 않아 캡처로 받는다.
        // (감사 0207-P04) waiting 은 400ms 뒤에야 로더를 켠다 — 짧은 끊김(시크·조각 경계)마다 로고 로더가 깜박였다(멀티라이브 패인의
        //   'stalled' 디바운스와 같은 값). 풀리는 이벤트는 걸린 타이머를 지우고 바로 끈다.
        // [55차 A] 이어 오는 waiting 은 첫 예약을 미루지 않고(이미 예약·표시 중이면 그대로), 만료 때 영상을 다시 본다 — 멈췄거나
        //   데이터가 충분하면 켜지 않고, 탐색 중이면(되감기) 탐색이 끝날 때까지 다시 기다린다(재생 엔진의 정체 판정과 같은 규칙).
        const check = () => {
          this.bufferTimer = null;
          const v = this.video;
          if (!v || v.paused || v.ended || v.readyState >= 3) return;
          if (v.seeking) { this.bufferTimer = setTimeout(check, 400); return; }
          stage.classList.add('buffering');
        };
        const setBuffering = (on) => {
          if (on) {
            if (!this.bufferTimer && !stage.classList.contains('buffering')) this.bufferTimer = setTimeout(check, 400);
            return;
          }
          clearTimeout(this.bufferTimer);
          this.bufferTimer = null;
          stage.classList.remove('buffering');
        };
        doc.addEventListener('waiting', () => setBuffering(true), true);
        for (const t of ['playing', 'canplay', 'pause', 'emptied', 'ended']) doc.addEventListener(t, () => setBuffering(false), true);
        const style = doc.createElement('style');
        style.textContent = 'html.cview-idle, html.cview-idle * { cursor: none !important; }';
        doc.head.append(style);
      } catch { /* 다른 출처면 무시 */ }
    };
    iframe.addEventListener('load', hook);
    hook();
    new MutationObserver(() => {
      try { iframe.contentDocument.documentElement.classList.toggle('cview-idle', stage.classList.contains('idle')); } catch { /* 무시 */ }
    }).observe(stage, { attributes: true, attributeFilter: ['class'] });
    this.wake();
  },
};
