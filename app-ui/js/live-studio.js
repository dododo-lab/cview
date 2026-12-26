// 기존 무대·채팅·세션 제어를 공유한다. 영상 iframe을 옮기지 않는다.
import { kbd } from './platform.js';
import { api } from './api.js';
import { updateChatPrefs } from './chat-prefs.js';
import { setHidden, setProp, setAttr, setStyleVar } from './ml-shared.js';
import { esc, safeUrl, imageSrc } from './dom.js';
import { motionReduced } from './motion.js';
import { isCinema, cinemaFit } from './focus-layout.js';
import { PANE_ICON } from './ml-pane-controls-menu.js';
import { chipState, ICON_CLOSE } from './ml-watch-picker.js';

/** 켜짐 표시 — 공용 단추 모양(.active — 세그먼트 판·툴바 단추)과 낭독용 상태를 함께 맞춘다. */
const press = (button, on) => {
  setAttr(button, 'aria-pressed', String(on));
  if (button.classList.contains('active') !== on) button.classList.toggle('active', on);
};
const text = (el, value) => setProp(el, 'textContent', value);
const group = (label, options) => `<div class="segmented" role="group" aria-label="${label}">${options.map(([key, name, icon]) => `<button class="seg" data-studio="${key}">${icon ? LAYOUT_ICON[key] : ''}<span>${name}</span></button>`).join('')}</div>`;
/** 배치 그림 — 화면이 어떻게 나뉘는지 그대로. */
const frame = (rects) => `<svg class="layout-glyph" viewBox="0 0 20 16" aria-hidden="true">${rects.map(([x, y, w, h, o]) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="1.5"${o ? ` opacity="${o}"` : ''}/>`).join('')}</svg>`;
const LAYOUT_ICON = {
  grid: frame([[1, 1, 8, 6], [11, 1, 8, 6], [1, 9, 8, 6], [11, 9, 8, 6]]),
  focus: frame([[1, 1, 12, 14], [15, 1, 4, 4, .55], [15, 6, 4, 4, .55], [15, 11, 4, 4, .55]]),
  cinema: frame([[1, 1, 18, 9], [1, 12, 5, 3, .55], [7.5, 12, 5, 3, .55], [14, 12, 5, 3, .55]]),
  custom: frame([[1, 1, 11, 8], [14, 1, 5, 8, .55], [1, 11, 5, 4, .55], [8, 11, 11, 4]]),
};
const textButton = (key, name) => `<button class="ml-tb-icon ml-tb-text" data-studio="${key}">${name}</button>`;

const glyphs = {
  pin: 'M7 3h10l-2 7 4 4v1H5v-1l4-4z M12 15v6',
  audio: 'M3 9h4l5-4v14l-5-4H3z M16 8q4 4 0 8 M19 5q7 7 0 14',
  mixer: 'M5 3v9m0 5v4M12 3v4m0 5v9M19 3v11m0 5v2M2 14h6m1-5h6m1 7h6',
  stats: 'M3 20h18M6 16v-5m6 5V4m6 12V8',
  pause: 'M8 5v14M16 5v14', play: 'M6 4l13 8-13 8z',
};
function iconButton(key, label, extra = '') {
  const icon = id => `<svg class="glyph-${id}" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${glyphs[id]}"/></svg>`;
  return `<button class="ml-tb-icon studio-icon" data-studio="${key}" aria-label="${label}" title="${label}" ${extra}>${icon(key)}${key === 'pause' ? icon('play') : ''}<span>${label}</span></button>`;
}

/** 마우스로 누른 단추는 초점을 내려놓는다(WebView2·Chromium 이 준 초점) — 남으면 다음 Space 가 재생/멈춤 대신 그 단추를 다시 누른다. */
const dropPointerFocus = (e, button) => { if (e.detail > 0 && document.activeElement === button) button.blur(); };
const isSide = (direction) => !isCinema(direction);

// 이 화면에서 고른 것 — 포커스·시네마에서 마지막으로 쓴 메인 위치·크기, 믹서를 직접 닫았는지.
const DIRECTION_KEY = 'cview.ml.directions';
const RATIO_KEY = 'cview.ml.ratios';
const MIXER_KEY = 'cview.ml.mixer';
const recall = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
const remember = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 이번 실행만 */ } };

export class LiveStudio {
  constructor(page) {
    this.page = page;
    this.pinned = null;
    this.monitor = false; // 채널 목록 배치
    this.mixerOpen = false;
    this.mixerAuto = false; // 포커스로 들어오며 저절로 열렸다 — 포커스를 떠나면 닫는다
    this.directions = { side: 'left', stack: 'top', ...recall(DIRECTION_KEY) };
    this.ratios = { ...recall(RATIO_KEY) }; // 저장소의 메인 크기는 하나뿐이라 포커스 너비와 시네마 높이를 여기서 나눠 기억한다
    const bar = this.bar = document.createElement('div');
    bar.className = 'studio-bar';
    bar.setAttribute('data-tauri-drag-region', '');
    bar.innerHTML = `
      <div class="studio-multi">
        ${group('멀티라이브 배치', [['grid','균등',1],['focus','포커스',1],['cinema','시네마',1],['custom','사용자',1]])}
        ${iconButton('pin', '메인 고정', 'hidden')}
        ${iconButton('audio', '여러 소리')}
        ${iconButton('mixer', '믹서')}
        ${iconButton('pause', '모두 일시정지')}
        ${textButton('chat', '채팅')}
      </div>
      <div class="studio-watch">
        ${group('단독 시청 배치', [['side','기본'],['monitor','채널 목록'],['theater','시네마']])}
        ${iconButton('stats', '재생 정보')}
        ${textButton('chatmode', '채팅 위치')}
      </div>
      <span class="studio-status ellipsis" data-tauri-drag-region></span>`;
    const toggle = this.toggle = document.createElement('button');
    toggle.className = 'studio-toggle btn';
    toggle.textContent = '제어';
    toggle.setAttribute('aria-label', '멀티라이브 제어');
    this.expand(false);
    page.count.after(toggle, bar);
    toggle.addEventListener('click', e => {
      this.expand(!bar.classList.contains('expanded'));
      dropPointerFocus(e, toggle);
    });
    document.addEventListener('pointerdown', e => {
      if (bar.classList.contains('expanded') && !bar.contains(e.target) && !toggle.contains(e.target)) this.expand(false);
    });
    // 초점이 머리줄 밖이면(마우스로 열면 WebKit 은 단추에 초점을 주지 않는다) app-escape.js 가 같은 closePopup 을 부른다.
    page.header.addEventListener('keydown', e => {
      if (e.key === 'Escape' && this.closePopup()) e.stopPropagation();
    });
    this.status = bar.querySelector('.studio-status');
    this.buttons = Object.fromEntries(Array.from(bar.querySelectorAll('[data-studio]'), b => [b.dataset.studio, b]));
    this.buttons.grid.title = kbd('균등 분할 (⌃⌘1)');
    this.buttons.focus.title = kbd('포커스 (⌃⌘2)');
    this.buttons.custom.title = kbd('사용자 배치 (⌃⌘3)');
    this.buttons.cinema.title = kbd('시네마 — 메인을 위나 아래에 크게 (⌃⌘4)');
    this.buttons.pause.title = '모두 일시정지 (⇧Space)';
    this.rail = page.root.querySelector('.studio-rail');
    this.chatEl = page.root.querySelector('.ml-chat');
    this.rail.innerHTML = '<h3>열린 채널 <b></b></h3>';
    this.railRows = new Map(); // 세션 id → 줄
    this.bindRail();
    this.mixRows = new Map();
    this.mixer = document.createElement('div');
    this.mixer.className = 'studio-mixer';
    this.mixer.hidden = true;
    page.stage.after(this.mixer);
    bar.addEventListener('click', e => {
      const button = e.target.closest('button[data-studio]');
      if (!button) return;
      dropPointerFocus(e, button);
      this.act(button.dataset.studio, e.detail === 0);
    });
    this.mixer.addEventListener('input', e => {
      const row = e.target.closest('[data-mix-id]');
      if (!row) return;
      const controls = this.controls(row.dataset.mixId);
      if (!controls) return;
      controls.range.value = e.target.value;
      this.soundOnly(() => controls.setGain(Number(e.target.value) / 100));
      controls.noteUserGain();
    });
    // 패인 위 휠과 같다(들리는 채널만 한 칸에 5%). 가로로 미는 것은 줄을 넘기는 동작이라 그대로 둔다.
    this.mixer.addEventListener('wheel', e => {
      const row = e.target.closest('[data-mix-id]');
      if (row && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) this.controls(row.dataset.mixId)?.onWheel(e, false);
    }, { passive: false });
    this.mixer.addEventListener('click', e => {
      const button = e.target.closest('button');
      if (!button) return;
      dropPointerFocus(e, button);
      const id = button.parentElement.dataset.mixId;
      if (button.hasAttribute('data-listen')) this.soundOnly(() => this.controls(id)?.el.querySelector('[data-ml="audio"]')?.click());
      else page.selectPane(id);
    });
  }

  /** 도구 막대가 펼쳐져 있으면(넓은 머리줄) 그 안의 '채팅'이 있으니, 영상 위에 뜨는 '채팅' 단추는 걷는다(live-studio.css .bar-open). */
  syncBarOpen() {
    const open = !this.toggle.getClientRects().length && this.page.header.getClientRects().length > 0;
    if (this.page.root.classList.contains('bar-open') !== open) this.page.root.classList.toggle('bar-open', open);
  }

  /** 믹서는 소리만 다룬다 — 이 안에서 일어난 패인 고르기는 포커스 메인을 바꾸지 않는다(multilive.js keepsMain). */
  soundOnly(run) {
    this.mixing = true;
    try { run(); } finally { this.mixing = false; }
  }

  /** 좁은 창의 '제어' 팝업 — 닫을 때는 다른 메뉴처럼 줄며 흐려진 뒤(.leaving) 사라진다. instant 면 바로 사라진다. */
  expand(open, instant = false) {
    const { bar } = this;
    const leaving = !open && !instant && bar.classList.contains('expanded') && !motionReduced();
    this.toggle.setAttribute('aria-expanded', String(open));
    bar.classList.toggle('expanded', open);
    if (!open && !leaving && !instant) return; // 이미 닫혔거나 나가는 중
    clearTimeout(this.leaveTimer);
    bar.classList.toggle('leaving', leaving);
    if (leaving) this.leaveTimer = setTimeout(() => bar.classList.remove('leaving'), 180);
  }

  /** 좁은 창의 '제어' 팝업이 떠 있으면 닫는다. 닫았으면 true — Esc 가 뒤의 방송까지 닫지 않게. */
  closePopup() {
    if (!this.bar.classList.contains('expanded') || !this.toggle.getClientRects().length) return false;
    const inside = this.bar.contains(document.activeElement);
    this.expand(false);
    if (inside) this.toggle.focus({ preventScroll:true });
    return true;
  }

  bindRail() {
    const { rail, page } = this;
    const menu = (e, x, y) => {
      const row = e.target.closest('.studio-channel');
      if (!row) return;
      e.preventDefault();
      e.stopPropagation();
      page.openChipMenu(row.dataset.railId, row.firstElementChild, x, y);
    };
    rail.addEventListener('contextmenu', e => menu(e, e.clientX, e.clientY));
    rail.addEventListener('keydown', e => {
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { menu(e, 0, 0); return; }
      // 세로 목록이라 ↑↓ 는 옆 채널로 — 그냥 두면 방송 볼륨이 바뀐다
      const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
      const button = e.target.closest('button');
      if (!step || !button) return;
      e.preventDefault();
      e.stopPropagation();
      const same = [...rail.querySelectorAll(`[data-ml="${button.dataset.ml}"]`)];
      same[same.indexOf(button) + step]?.focus();
    });
  }

  /** 채널 목록 — 줄은 세션마다 하나를 계속 쓰고 바뀐 글자만 고친다(누르는 중인 단추·아바타·호버가 사라지지 않게). */
  paintRail(sessions, watchId) {
    const { rail, railRows } = this;
    let rows = null;
    for (const [id, row] of railRows) {
      if (sessions.some(s => s.id === id)) continue;
      // 키보드로 닫은 줄의 초점은 옆 줄로
      if (row.el.contains(document.activeElement)) {
        rows ||= [...rail.querySelectorAll('.studio-channel')];
        const at = rows.indexOf(row.el);
        const next = [...rows.slice(at + 1), ...rows.slice(0, at).reverse()].find(el => sessions.some(s => s.id === el.dataset.railId));
        next?.firstElementChild.focus({ preventScroll:true });
      }
      row.el.remove();
      railRows.delete(id);
    }
    text(rail.firstElementChild.lastElementChild, String(sessions.length));
    let last = rail.firstElementChild;
    for (const s of sessions) {
      let row = railRows.get(s.id);
      const name = s.channelName || s.channelId;
      if (!row) {
        const el = document.createElement('div');
        el.className = 'studio-channel';
        el.dataset.railId = s.id;
        el.innerHTML = `<button class="studio-pick" data-ml="watch" data-session-id="${esc(s.id)}"><span class="studio-avatar"></span><strong class="ellipsis"></strong><span class="studio-sub ellipsis"></span></button>
          <button class="icon-btn studio-close" data-ml="watch-close" data-session-id="${esc(s.id)}" title="채널 닫기">${ICON_CLOSE}</button>`;
        const [open, close] = el.querySelectorAll('button');
        row = { el, open, close, avatar: open.children[0], name: open.children[1], sub: open.children[2] };
        railRows.set(s.id, row);
      }
      const url = safeUrl(s.profileImageUrl);
      if (row.url !== url) {
        row.url = url;
        row.avatar.innerHTML = url ? `<img src="${esc(imageSrc(url, 'avatar'))}" alt="" decoding="async" referrerpolicy="no-referrer">` : '';
      }
      text(row.name, name);
      setAttr(row.close, 'aria-label', `${name} 채널 닫기`);
      const current = s.id === watchId;
      press(row.open, current);
      // 연결 중·방송 종료·재생 오류가 먼저 — 이 배치에서는 그 표시를 하던 칩 줄이 없다
      const { kind, text: state } = chipState(s);
      const viewers = s.viewerCountText && s.viewerCountText !== '0' ? `${s.viewerCountText}명` : s.liveTitle || ''; // '0' 은 아직 모른다는 뜻
      setProp(row.el.dataset, 'state', state ? kind : '');
      const heard = this.page.isHeard(s);
      text(row.sub, state || (current ? `시청 중 · ${heard ? '소리 켜짐' : '음소거'}` : heard ? '소리 켜짐' : viewers));
      if (last.nextElementSibling !== row.el) last.after(row.el);
      last = row.el;
    }
  }

  /** 믹서 — 열 때 배치 순서로 늘어놓고, 열려 있는 동안은 자리를 지킨다(메인이 바뀌어도 잡고 있던 슬라이더가 움직이지 않게). */
  paintMixer(view) {
    const { mixer, mixRows } = this;
    for (const [id, row] of mixRows) if (!view.some(s => s.id === id)) { row.el.remove(); mixRows.delete(id); }
    for (const s of view) {
      const name = s.channelName || s.channelId;
      let row = mixRows.get(s.id);
      if (!row) {
        const el = document.createElement('div');
        el.dataset.mixId = s.id;
        el.className = 'studio-mix';
        el.innerHTML = `<button class="studio-pick"><b class="studio-number"></b><i class="studio-face" aria-hidden="true"></i><span class="ellipsis"></span></button>
          <button class="ml-tb-icon" data-listen></button>
          <div class="ml-vol"><input type="range" class="ml-vol-range" min="0" max="100"><span class="studio-mix-value" aria-hidden="true"></span></div>`;
        const [title, listen, volume] = el.children;
        row = { el, title, listen, number: title.firstElementChild, name: title.lastElementChild, range: volume.firstElementChild, value: volume.lastElementChild };
        mixRows.set(s.id, row);
        mixer.append(el);
      }
      const url = safeUrl(s.profileImageUrl);
      if (row.url !== url) {
        row.url = url;
        row.title.children[1].innerHTML = url ? `<img src="${esc(imageSrc(url, 'avatar'))}" alt="" decoding="async" referrerpolicy="no-referrer">` : '';
      }
      text(row.name, name);
      setAttr(row.listen, 'aria-label', `${name} 소리`);
      setAttr(row.range, 'aria-label', `${name} 음량`);
    }
  }

  controls(id) {
    const session = this.page.state.sessions.find(s => s.id === id);
    const pane = session && this.page.panes.get(session.slot);
    return pane?.sessionId === id ? pane.controls : null;
  }

  /** 시네마 '영상에 맞추기'를 켜고 끈다(다음 실행에도 기억). */
  setFit(on) {
    if (Boolean(this.ratios.fit) === on) return;
    this.ratios.fit = on;
    remember(RATIO_KEY, this.ratios);
  }

  /**
   * 배치를 고르면 한 채널 크게도 끝낸다 — 단추의 켜짐만 옮겨 가고 화면은 한 채널에 남아, 눌러도 아무 일이 없어 보였다. 이미 그 배치면
   * 응답이 없어 끝에 한 번 그린다. stay — 배치를 바꿀 수 없어 안내만 할 때.
   */
  async leaveSingle(change, stay = false) {
    const p = this.page;
    const leave = p.single != null && !stay;
    if (leave) p.single = null;
    await change();
    if (leave) { p.render(p.state); p.reportStageSize(); }
  }

  /** 포커스·시네마로. openMixer — 들어가며 믹서를 연다(단추·단축키로 고른 포커스만). */
  async enterFocus(key, openMixer) {
    const p = this.page;
    // 메인 위치(더 보기 메뉴)를 오른쪽·아래로 둔 사람의 값은 지킨다 — 축이 다를 때만 그 축에서 마지막으로 쓴 위치·크기로.
    const seq = p.layoutSeq = (p.layoutSeq || 0) + 1;
    const side = key === 'focus';
    this.openMixerOnFocus = openMixer;
    if (isSide(p.state.focusDirection) !== side) {
      const axis = side ? 'side' : 'stack';
      const { w, h } = p.stageSize();
      if (!side && this.ratios.stack == null) this.setFit(true); // 시네마를 처음 쓰면 영상에 맞는 높이로
      const ratio = (!side && this.ratios.fit ? cinemaFit(w, h) : this.ratios[axis]) ?? null;
      if (!await p.tryRender(api.multiLiveSetFocusLayout(this.directions[axis], ratio))) return;
    }
    if (seq === p.layoutSeq && p.state.layout !== 'focus') await p.run(api.multiLiveSetLayout('focus')); // 그사이 다른 배치를 골랐으면 그만둔다
  }

  /** 도구 막대의 동작 하나. keyboard — 키보드·낭독기로 눌렀으면 다시 그린 뒤 그 단추로 초점을 돌린다. */
  async act(key, keyboard = false) {
    const p = this.page;
    const st = p.state;
    const b = this.buttons[key];
    switch (key) {
      case 'grid': case 'custom': await this.leaveSingle(() => p.setLayout(key), key === 'custom' && p.customBlocked); return;
      case 'focus': case 'cinema': await this.leaveSingle(() => this.enterFocus(key, key === 'focus')); return;
      case 'pin':
        this.pinned = this.pinned ? null : this.mainId;
        if (!this.pinned && st.selectedId && st.selectedId !== this.mainId) await p.run(api.multiLiveSelect(st.selectedId));
        break;
      case 'audio': await p.run(api.multiLiveAudio(null, true)); return;
      case 'pause': p.togglePauseAll(); break;
      case 'mixer':
        this.mixerOpen = !this.mixerOpen;
        this.mixerAuto = false;
        if (p.quiet) p.quiet.mixer = false; // 직접 여닫았으면 프리셋을 끌 때 되돌리지 않는다
        remember(MIXER_KEY, this.mixerOpen); // 직접 닫았으면 포커스로 들어와도 열지 않는다
        break;
      case 'chat':
        if (p.watch.gridChatOverlay) p.studioHideChat = !p.studioHideChat;
        else {
          const hidden = this.chatEl.classList.contains('collapsed');
          p.root.querySelector(hidden ? '.chat-reopen' : '.chat-collapse')?.click();
        }
        break;
      case 'stats': this.closePopup(); this.controls(st.watchId)?.showDiagnostics(); return;
      case 'chatmode': p.watch.cycleChatMode(); return;
      case 'side': case 'monitor': case 'theater': {
        const cinema = key === 'theater';
        this.monitor = key === 'monitor';
        // 시네마의 겹친 채팅은 이 배치에서만 — 저장된 채팅 표시 방식은 그대로 둔다. 숨겨 둔 채팅은 어느 배치에서도 꺼내지 않는다.
        if (cinema && p.watch.chatMode !== 'hidden') p.watch.cinemaChat = 'overlay';
        if (p.watchWide !== cinema) p.toggleWatchWide(cinema);
        if (!cinema && p.watch.chatMode === 'overlay') await updateChatPrefs({ displayMode: 'side' });
        // 접힘 표시(.collapsed)는 분할기가 무대 class 변화를 본 다음에 맞춘다 — 그 뒤에 본다
        if (!cinema) await Promise.resolve();
        // 직접 접어 둔 채팅만 편다 — 창이 좁아 저절로 접힌 채팅을 펴면 영상을 덮는다
        if (!cinema && p.root.querySelector('.ml-chat.collapsed:not(.auto-collapsed)')) p.root.querySelector('.chat-reopen')?.click();
        break;
      }
    }
    p.render(p.state);
    if (keyboard) (key === 'chat' && this.chatOpen?.getClientRects().length ? this.chatOpen : b).focus({ preventScroll:true });
  }

  sync(view, mainId) {
    const p = this.page, st = p.state, b = this.buttons;
    const watch = p.watchSlot != null;
    if (watch !== this.watching) {
      this.watching = watch;
      this.expand(false, true); // 안의 단추가 이미 다른 화면 것으로 바뀌었다
      this.toggle.setAttribute('aria-label', watch ? '라이브 제어' : '멀티라이브 제어');
    }
    this.mainId = mainId;
    if (!watch && this.pinned !== mainId) this.pinned = null;
    const focus = st.layout === 'focus';
    const side = isSide(st.focusDirection);
    const preset = focus ? (side ? 'focus' : 'cinema') : (p.customBlocked ? 'grid' : st.layout);
    if (p.root.dataset.studio !== preset) {
      p.root.dataset.studio = preset;
      if (preset === 'focus' && this.openMixerOnFocus && !this.mixerOpen && recall(MIXER_KEY) !== false && !p.quiet) this.mixerOpen = this.mixerAuto = true;
      else if (preset !== 'focus' && this.mixerAuto) this.mixerOpen = this.mixerAuto = false;
      this.openMixerOnFocus = false;
    }
    const axis = side ? 'side' : 'stack';
    if (st.focusDirection && this.directions[axis] !== st.focusDirection) {
      this.directions[axis] = st.focusDirection;
      remember(DIRECTION_KEY, this.directions);
    }
    if (st.focusDirection && Number.isFinite(st.focusRatio) && this.ratios[axis] !== st.focusRatio) {
      this.ratios[axis] = st.focusRatio;
      remember(RATIO_KEY, this.ratios);
    }
    const monitor = watch && this.monitor && !p.watchWide;
    setHidden(this.rail, !monitor);
    p.root.classList.toggle('studio-monitor', monitor);
    if (monitor) this.paintRail(st.sessions.filter(s => s.slot != null), st.watchId);
    for (const k of ['side','monitor','theater']) press(b[k], k === (p.watchWide ? 'theater' : monitor ? 'monitor' : 'side'));
    for (const k of ['grid','focus','cinema','custom']) press(b[k], k === preset);
    setHidden(b.pin, !focus || view.length < 2 || p.single != null);
    setHidden(b.mixer, p.single != null); // 한 채널만 크게 보는 동안은 믹서가 없다
    press(b.pin, !!this.pinned);
    const pinLabel = this.pinned ? '메인 고정 해제' : '메인 고정';
    text(b.pin.querySelector('span'), pinLabel);
    setProp(b.pin, 'title', pinLabel);
    setAttr(b.pin, 'aria-label', pinLabel);
    press(b.audio, !!st.multiAudio);
    if (p.customBlocked) b.custom.setAttribute('aria-disabled','true');
    else b.custom.removeAttribute('aria-disabled');
    press(b.chat, p.watch.gridChatOverlay ? !p.studioHideChat : !this.chatEl.classList.contains('collapsed'));
    if (this.chatOpen) press(this.chatOpen, b.chat.getAttribute('aria-pressed') === 'true');
    const showMixer = !watch && p.single == null && this.mixerOpen && view.length > 0;
    if (!showMixer && !this.mixer.hidden) { this.mixRows.clear(); this.mixer.replaceChildren(); }
    setHidden(this.mixer, !showMixer);
    p.root.classList.toggle('studio-mixing', showMixer);
    press(b.mixer, showMixer);
    const active = st.sessions.find(s => s.id === (st.watchId || st.selectedId));
    if (watch) {
      const summary = p.watchWide ? [active?.channelName, active?.liveTitle].filter(Boolean).join(' · ') : '';
      setProp(this.status, 'title', summary);
      text(this.status, summary);
      return;
    }
    if (showMixer) this.paintMixer(view);
  }

  /** 영상 우선 배치 — 채팅이 접히거나 열린 뒤(splitter.js onLayout). 채팅 안에서 갈 곳을 잃은 초점(lost)만 머리줄의 채팅 열기로 잇는다. */
  chatMoved(lost = false) {
    const open = !this.chatEl.classList.contains('collapsed');
    press(this.buttons.chat, open);
    if (this.chatOpen) press(this.chatOpen, open);
    if (!open && lost) [this.chatOpen, this.buttons.chat].find(b => b?.getClientRects().length)?.focus({ preventScroll:true });
  }

  /** 영상 우선 배치가 머리줄에 더하는 것(채팅 열기·패인별 조작)을 넣고 걷는다 — 꺼져 있으면 예전 DOM 그대로다. */
  setVideo(on) {
    if (on === Boolean(this.chatOpen)) return;
    if (!on) {
      this.chatOpen.remove();
      this.paneBar.remove();
      this.chatOpen = this.paneBar = null;
      return;
    }
    // 좁은 머리줄에서는 '제어' 옆에서 바로 채팅을 여닫는다(live-studio.css 가 그때만 보인다)
    const chatOpen = this.chatOpen = document.createElement('button');
    chatOpen.className = 'studio-chat-open btn';
    chatOpen.textContent = '채팅';
    chatOpen.addEventListener('click', e => { this.act('chat', e.detail === 0); dropPointerFocus(e, chatOpen); });
    press(chatOpen, this.buttons.chat.getAttribute('aria-pressed') === 'true');
    this.toggle.after(chatOpen);
    const panes = this.paneBar = document.createElement('div');
    panes.className = 'segmented studio-panes';
    panes.setAttribute('role', 'group');
    panes.setAttribute('aria-label', '패인별 조작');
    panes.hidden = true;
    panes.addEventListener('click', e => {
      const b = e.target.closest('[data-pane-slot]');
      if (b) this.openPaneMenu(Number(b.dataset.paneSlot), b);
    });
    this.bar.querySelector('.studio-multi').append(panes);
  }

  /**
   * 영상 우선 배치 — 단추 하나만 놓인 작은 패인이 있으면 머리줄에 번호 단추를 둔다. 누르면 그 패인의 더 보기를 번호 단추 옆에 연다
   * (명령은 패인의 메뉴 그대로라 두 벌이 아니다). 패인 이름·상태는 단추 이름으로 읽는다. 바뀐 것만 쓴다.
   */
  syncPanes() {
    const p = this.page;
    this.setVideo(p.videoDesign());
    if (!this.paneBar) return;
    const panes = p.stage.classList.contains('ml-video') ? [...p.panes.values()].filter(x => x.sessionId && !x.exiting && !x.el.hidden && x.controls.identInfo) : [];
    const show = panes.some(x => x.el.dataset.mlU === '0');
    setHidden(this.paneBar, !show);
    if (!show) { if (this.paneBar.firstChild) this.paneBar.replaceChildren(); return; }
    panes.sort((a, b) => a.controls.identInfo.n - b.controls.identInfo.n);
    while (this.paneBar.children.length > panes.length) this.paneBar.lastChild.remove();
    panes.forEach((x, i) => {
      let b = this.paneBar.children[i];
      if (!b) {
        b = document.createElement('button');
        b.className = 'seg';
        b.setAttribute('aria-haspopup', 'menu');
        this.paneBar.append(b);
      }
      const label = `${x.controls.ident.getAttribute('aria-label') || ''} — 조작`;
      setAttr(b, 'data-pane-slot', x.el.dataset.slot);
      text(b, String(x.controls.identInfo.n));
      setAttr(b, 'aria-label', label);
      setProp(b, 'title', label);
    });
  }

  openPaneMenu(slot, opener) {
    const pane = this.page.panes.get(slot);
    if (!pane?.controls.ident) return;
    pane.controls.toggleMenu(pane.controls.moreMenu, opener);
  }

  refreshSound(view) {
    const p = this.page;
    if (p.watchSlot != null) {
      if (!this.rail.hidden) this.paintRail(p.state.sessions.filter(s => s.slot != null), p.state.watchId); // 볼륨 0 으로 끄면 '음소거'로
      return;
    }
    p.syncPauseAllLabel();
    const enabled = [];
    for (const s of view) {
      const pane = p.panes.get(s.slot), ctrl = pane?.controls;
      const on = s.isAudible && ctrl?.gain > 0;
      if (on && !ctrl.userPaused && !s.decodeSuspended) enabled.push(s.channelName || s.channelId);
      const row = this.mixRows.get(s.id);
      if (!row || !ctrl) continue;
      const volume = String(Math.round(ctrl.gain * 100));
      // 번호·색은 패인 막대의 것 그대로 — 어느 영상의 소리인지 짝을 지어 준다
      text(row.number, pane.caption?.firstElementChild.textContent || '');
      setStyleVar(row.el, '--ml-hue', String(pane.hue));
      press(row.title, s.id === p.state.selectedId);
      press(row.listen, !!on);
      if (row.on !== !!on) {
        row.on = !!on;
        row.listen.innerHTML = on ? PANE_ICON.sound : PANE_ICON.muted;
        row.listen.title = on ? '소리 끄기' : '소리 켜기';
      }
      setProp(row.range, 'value', volume);
      setAttr(row.range, 'aria-valuetext', `${volume}%${on ? '' : ' · 음소거'}`); // 좁은 믹서는 숫자를 숨긴다
      setStyleVar(row.range, '--fill', `${volume}%`);
      text(row.value, `${volume}%`);
    }
    const label = this.mixer.hidden && view.length > 1 ? '소리 · ' + (enabled.join(', ') || '없음') : '';
    text(this.status, label);
    setProp(this.status, 'title', label);
  }
}
