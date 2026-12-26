// 멀티라이브 — 라이브 단독 무대 머리줄의 채널 칩 바(.ml-watch-picker).
//   칩 그리기·상태 표시·폭에 맞춘 칩 창(+N 넘침 메뉴)·키보드·휠 이동·글라이더·칩 순서 이동 모션·칩 우클릭 메뉴.
//   예전엔 MultiLivePage(multilive.js) 안에 있던 메서드 묶음이다(분석 보고서 8.2-3 모듈 분할). 동작은 그대로이고,
//   multilive.js 가 `mixMethods(MultiLivePage, watchPickerMethods)` 로 클래스 프로토타입에 다시 붙인다 — `this` 는 페이지다.
//   페이지 상태(this.state·this.watchPicker·this.chipWindow…)와 다른 메서드(this.run·this.closeSession…)를 그대로 쓴다.
import { api } from './api.js';
import { esc, safeUrl, toast, imageSrc, hideWithExit, fitPopover } from './dom.js';
import { showMenu } from './chat.js';
import { loadChannelSocial, setFollow, confirmUnfollow, setFavorite, copyLiveLink, openOnChzzk } from './channel-actions.js';
import { focusFirstMenuItem, PANE_ICON } from './ml-pane-controls.js';
import { motionEnabled } from './ml-motion.js';
import { verifiedBadge } from './verified-badge.js';
import { confirmDialog } from './confirm.js';

const setHidden = (el, v) => { if (el.hidden !== v) el.hidden = v; };

/** 패인 × · 칩 × 공용 닫기 아이콘. */
export const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';

/**
 * 라이브 머리줄에 한 번에 보이는 채널 칩 수 — 머리줄 폭을 따른다(2026-11-20 재배치). 예전엔 늘 4개라 넓은 창에서 칩 줄 양옆이
 * 텅 비고 나머지는 "+N" 뒤에 숨었다. 순수 함수: [머리줄 폭 상한, 칩 수] — 1180px 까지는 예전처럼 4개, 2200px 넘으면 8개.
 */
const CHIP_WINDOW_STEPS = [[600, 2], [940, 3], [1180, 4], [1500, 5], [1850, 6], [2200, 7]];
export function chipWindowFor(headerWidth) {
  if (!(headerWidth > 0)) return 4;
  for (const [max, n] of CHIP_WINDOW_STEPS) if (headerWidth <= max) return n;
  return 8;
}

/** 칩의 재생 상태 — 아바타 모서리 점과 이름 뒤 읽기 글자. playing 은 표시하지 않는다. */
export const CHIP_STATE = { loading: '연결 중', idle: '대기 중', offline: '방송 종료', error: '재생 오류' };

/** 칩·채널 목록의 상태 — 멈춰 둔 사이 다시 켜진 방송(resumeHeld)은 '방송 종료'가 아니라 누르기를 기다리는 중이다. */
export function chipState(s) {
  const kind = s.state?.kind || 'playing';
  return kind === 'offline' && s.resumeHeld ? { kind: 'idle', text: '이어 보기' } : { kind, text: CHIP_STATE[kind] || '' };
}

/** MultiLivePage 에 붙이는 칩 바 메서드. */
export const watchPickerMethods = {
  /**
   * 라이브 단독 무대일 때 머리줄의 채널 고르기 — 멀티라이브의 다른 채널을 다시 연결 없이 라이브로 바꿔 본다.
   * 채널이 하나뿐이거나 멀티라이브 보기면 숨긴다.
   */
  renderWatchPicker(sessions, watched) {
    const list = watched ? sessions.filter((x) => x.slot != null) : [];
    const picker = this.watchPicker;
    setHidden(picker, list.length < 2);
    // (감사 AU) 칩 줄을 숨기면 열린 "+N" 목록도 닫는다 — 숨은 칩 줄의 "+N" 아래에 메뉴가 떠 남았다.
    // [55차 C] 이미 숨겨 비운 칩 줄이면 정리는 건너뛴다 — 그리드에서 상태가 올 때마다 말풍선 닫기·빈 innerHTML 을 다시 했다(감사 1023-P04).
    if (picker.hidden) {
      if (this.watchPickerHtml || picker.firstChild) { this.closeChipOverflow(); this.chipMenuSeq++; this.chipPeek.close(); picker.innerHTML = ''; this.watchPickerHtml = ''; this.watchPickerBase = ''; this.chipRefs = null; }
      this.restoreChipFocus(list);
      return;
    }
    const chipHtml = (x, on) => {
      const avatar = safeUrl(x.profileImageUrl);
      const name = x.channelName || x.channelId;
      // 지금 보는 칩만 글자 툴팁 — 나머지는 미리보기 말풍선(ml-chip-peek.js)이 대신한다(둘이 겹쳐 뜨지 않게).
      // 닫기(×)는 칩 단추 안에 넣을 수 없어(단추 안 단추) 칩과 나란히 두고, 칩의 아바타 자리에 겹쳐 띄운다 —
      // 브라우저 탭의 파비콘 → × 처럼 칩에 마우스를 올리거나 초점이 오면 아바타가 ×로 바뀐다(multilive.css .ml-watch-close).
      // 상태(연결 중·방송 종료·오류)는 이 틀에 넣지 않는다 — 상태가 바뀔 때마다 칩 줄을 통째로 다시 그리면 칩의 키보드 초점이
      // body 로 떨어지고(다음 ←/→ 가 되감기로 샌다) 열린 "+N" 메뉴가 닫혔다. applyChipStates 가 제자리에서 맞춘다.
      return `<span class="ml-watch-tab${on ? ' active' : ''}" data-session-id="${esc(x.id)}"><button class="ml-watch-chip${on ? ' active' : ''}" data-ml="watch" data-session-id="${esc(x.id)}" aria-pressed="${on}" aria-keyshortcuts="ArrowLeft ArrowRight Home End Delete">
        <span class="ml-watch-av">${avatar ? `<img loading="lazy" decoding="async" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="ml-watch-dot"></span>'}<i class="ml-watch-st" aria-hidden="true"></i></span>
        <span class="ellipsis">${esc(name)}</span>${verifiedBadge(x.verifiedBadge, 'sm')}<span class="ml-watch-snd" role="img" hidden></span><span class="ml-watch-state" hidden></span>
      </button><button class="ml-watch-close" data-ml="watch-close" data-session-id="${esc(x.id)}" title="채널 닫기" aria-label="${esc(`${name} 채널 닫기`)}">${ICON_CLOSE}</button></span>`;
    };
    const html = list.map((x) => chipHtml(x, x.id === watched.id)).join('');
    // 상태 알림마다 다시 그리면 칩의 호버·키보드 초점이 날아간다 — 짜임(채널·순서·보는 채널)이 바뀐 때만. 상태는 제자리에서.
    // 상태 글자(연결 중·방송 종료)가 생기거나 사라지면 고른 칩 폭이 바뀐다 — 칩 줄이 좁아 가로로 넘칠 때는 칩 줄 바깥 크기가
    // 그대로라 ResizeObserver 가 부르지 않으니 여기서 판을 다시 놓는다.
    // 판이 미끄러지는 중이면 그 자리에서 이어 간다(끊고 순간 이동하지 않게).
    // 칩 줄 폭이 움직이는 중에 상태 글자로 폭이 또 바뀌면 지금 폭에서 새 폭으로 다시 잡는다 — 옛 목표 폭으로 가는 동안
    // 오른쪽 붙임 아래 넘친 칩이 왼쪽으로 잘리고 끝 프레임에 새 폭으로 튀었다. 그 사이 칩 자리는 FLIP 으로 잇는다 — 새 짜임이
    // 넘쳐 폭을 움직이지 않으면 칩 줄 폭이 상한으로·붙임이 왼쪽으로 한 프레임에 바뀌어 칩이 모두 옆으로 튀었다.
    if (html === this.watchPickerHtml) {
      // [42차 C-0105-04] 1초마다 오는 상태에서 칩 줄 getAnimations() 를 부르지 않는다 — animatePickerWidth 가 건 폭 움직임만 본다.
      const widthAnim = this.chipWidthAnim && this.chipWidthAnim.playState === 'running' ? this.chipWidthAnim : null;
      const fromW = widthAnim ? this.pickerWidth() : null;
      const places = widthAnim ? this.chipPlaces() : null;
      // 판도 바꾸기 전 화면 위 자리로 — 아래 드러내기 스크롤 뒤에 재면 판(칩 줄 안의 자식)이 이미 내용과 함께 옮겨져 튀었다
      const glider = widthAnim ? this.gliderRect() : null;
      if (this.applyChipStates(list)) {
        if (widthAnim) {
          this.chipAnimGen++; // 끊긴 움직임의 끝 처리(done)는 건너뛴다
          widthAnim.cancel();
          this.chipWidthAnim = null;
          picker.classList.remove('ml-chips-anim');
          // 넘치게 되면(폭을 움직이지 않으면) 보는 칩 드러내기 스크롤이 나중에 ResizeObserver 에서 돌아 FLIP 에 빠졌다 —
          // 새 자리를 재기 전에 먼저 맞춘다(pickerFrame 이 scrollLeft 를 넣어 잰다). 폭을 움직이는 동안(오른쪽 붙임)엔 넘친 쪽이
          // 넘겨 볼 수 없는 왼쪽이라 드러내지 않는다 — WebKit 은 그때 scrollLeft 를 음수로 옮겼다. 끝 처리가 드러낸다.
          if (!this.animatePickerWidth(fromW)) {
            if (this.watchPickerReveal) this.revealActiveWatchChip();
            this.syncWatchPickerFade();
          }
          this.flipChips(places);
        }
        this.placeChipGlider(widthAnim ? glider : this.gliderRect());
        // [55차 C] 폭 움직임이 없으면 끝 흐림도 다시 맞춘다 — 상태 글자로 넘침이 생기거나 사라져도 칩 줄 바깥 크기는 그대로라
        //   ResizeObserver 가 부르지 않아 오른쪽 흐림이 옛 상태로 남았다(감사 1018-JS01). 상태 글자가 바뀐 때만 온다.
        if (!widthAnim) this.syncWatchPickerFade();
      }
      return;
    }
    // [43차] 보는 채널만 바뀌었으면(칩 짜임·이름·아바타 그대로) 다시 그리지 않고 제자리에서 고른 칩만 옮긴다 — 단독 보기 채널
    //   전환마다 칩 줄 전체(아바타 img 포함)를 innerHTML 로 다시 만들고, 그 앞뒤로 칩마다 getComputedStyle·offsetLeft 를 재(FLIP)
    //   전환 프레임에 강제 레이아웃이 여러 번 겹쳤다. 판(glider)이 옛 칩에서 새 칩으로 미끄러지는 모습은 같다.
    const base = list.map((x) => chipHtml(x, false)).join('');
    // 처음 그리는지는 html 을 바꾸기 전에 본다 — 예전엔 대입 뒤에 재어 '처음엔 재지 않음'이 무력해져, 단독 보기 첫 진입에 빈 칩 줄 폭에서
    // 340ms 폭 애니메이션이 돌았다(감사 0744-js01)
    const firstPaint = !this.watchPickerHtml;
    if (base === this.watchPickerBase && this.switchActiveChip(list, watched)) { this.watchPickerHtml = html; return; }
    this.watchPickerHtml = html;
    this.watchPickerBase = base;
    this.chipPeek.close(); // 가리키던 칩이 떨어진다
    this.closeChipOverflow();
    // 다시 그려도 칩·× 의 키보드 초점은 같은 채널로 되돌린다(닫기 뒤 초점은 restoreChipFocus 가 따로 맡는다).
    // 키보드로 온 초점(chipKeyFocus)만 — WebView2·Chromium 은 마우스로 누른 칩에도 초점을 주는데, 그걸 되살리면 그 뒤 ←/→ 가
    // 되감기 대신 칩 이동, Delete 가 보던 채널 닫기가 됐다.
    const had = picker.contains(document.activeElement) && this.chipKeyFocus ? document.activeElement : null;
    const keep = had && had.dataset.sessionId ? { id: had.dataset.sessionId, close: had.classList.contains('ml-watch-close') } : null;
    // 칩 추가·닫기·보는 채널 바꾸기 — 바뀌기 전 칩·판의 화면 위 자리(FLIP). 처음 그릴 때·숨어 있을 때·모션 줄이기면 재지 않는다.
    const before = firstPaint ? null : this.measureChips();
    picker.innerHTML = `<button class="ml-watch-more start" aria-haspopup="menu" aria-expanded="false" hidden></button>${html}<button class="ml-watch-more end" aria-haspopup="menu" aria-expanded="false" hidden></button>`;
    picker.prepend(this.chipGlider);
    this.chipMoreCounts = null; // 새 "+N" — 수가 처음 정해질 때는 튀지 않는다
    // 지금 보는 칩이 늘 창 안에 오게 맞춘다(새로 연 채널이 숨은 쪽에 있으면 추가가 안 된 것처럼 보인다).
    const tabs = [...picker.querySelectorAll('.ml-watch-tab')];
    this.chipRefs = new Map(tabs.map((tab) => {
      const chip = tab.querySelector('.ml-watch-chip');
      return [tab.dataset.sessionId, { tab, chip, stEl: chip.querySelector('.ml-watch-state'), sndEl: chip.querySelector('.ml-watch-snd') }];
    }));
    const chips = tabs.map((t) => this.chipRefs.get(t.dataset.sessionId).chip);
    const at = chips.findIndex((c) => c.classList.contains('active'));
    this.chipWindow = this.chipWindowNow();
    if (at >= 0 && (at < this.chipStart || at >= this.chipStart + this.chipWindow)) this.chipStart = at < this.chipStart ? at : at - this.chipWindow + 1;
    this.applyChipWindow();
    this.applyChipStates(list);
    if (keep) {
      const tab = picker.querySelector(`.ml-watch-tab[data-session-id="${CSS.escape(keep.id)}"]`);
      const el = tab && tab.querySelector(keep.close ? '.ml-watch-close' : '.ml-watch-chip');
      if (el && !tab.hidden) el.focus({ preventScroll: true });
    }
    // 칩이 넘치면 가로로 넘겨 보는데, 새로 연 채널(지금 보는 칩)이 넘친 쪽에 숨으면 추가가 안 된 것처럼 보였다 — 보이는 자리로.
    // 같은 알림에서 옆의 다른 방송 줄을 비웠다 다시 채우면 칩 줄이 잠깐 넘치지 않아 맞춘 자리가 0 으로 돌아갔다 —
    // 그 프레임 끝에, 그리고 칩 줄 크기가 나중에 바뀔 때도(직접 넘겨 보기 전까지) 한 번 더 맞춘다.
    this.watchPickerReveal = true;
    this.revealActiveWatchChip();
    this.syncWatchPickerFade();
    this.animateChips(before);
    requestAnimationFrame(() => {
      if (this.watchPickerReveal) this.revealActiveWatchChip();
      this.syncWatchPickerFade();
    });
    this.restoreChipFocus(list);
  },

  /**
   * [43차] 보는 채널만 바뀐 칩 줄 — 다시 그리지 않고 고른 표시(active·aria-pressed·이름)만 옮긴다. 고른 칩은 더 넓어(최대 폭·
   * 여백) 칩 자리·칩 줄 폭이 바뀌므로, 다시 그릴 때와 같이 옛 자리에서 미끄러지고(FLIP) 칩 줄 폭이 옮겨 가며 판이 새 칩으로 간다.
   * 새 칩이 창 밖(+N 뒤)이면 false — 창 옮김까지 맞추는 다시 그리기(아래 길)에 맡긴다. 칩 요소가 그대로라 초점·호버도 그대로다.
   */
  switchActiveChip(list, watched) {
    const picker = this.watchPicker;
    const tabs = [...picker.querySelectorAll('.ml-watch-tab')];
    const at = tabs.findIndex((t) => t.dataset.sessionId === watched.id);
    if (at < 0 || tabs.length !== list.length || at < this.chipStart || at >= this.chipStart + this.chipWindow || tabs[at].hidden) return false;
    // 옛 자리는 쓰기 전에 모두 잰다(이 render 에서 처음 읽는 레이아웃이라 대개 깨끗하다). 숨은 화면·모션 줄이기면 재지 않는다.
    const moving = motionEnabled() && !picker.closest('[hidden]');
    const places = moving ? this.chipPlaces() : null;
    const fromW = moving ? this.pickerWidth() : null;
    const glider = this.gliderRect();
    this.chipPeek.close(); // 고른 칩은 글자 툴팁만 — 떠 있던 미리보기 말풍선은 닫는다(다시 그릴 때와 같다)
    this.closeChipOverflow();
    tabs.forEach((t, i) => {
      const on = i === at;
      if (t.classList.contains('active') === on) return;
      // (감사 AS) 보는 칩이 실제로 바뀌면 다시 그릴 때처럼 드러내기를 다시 켠다 — 휠·누르기로 꺼 둔 채면 새 칩이 넘친 쪽에 숨었다.
      if (on) this.watchPickerReveal = true;
      t.classList.toggle('active', on);
      const chip = t.querySelector('.ml-watch-chip');
      chip.classList.toggle('active', on);
      chip.setAttribute('aria-pressed', String(on));
      // 새로 그린 칩과 같게 — 보는 칩은 title, 나머지는 aria-label 만(값은 applyChipStates 가 채운다)
      chip.removeAttribute(on ? 'aria-label' : 'title');
    });
    this.applyChipStates(list);
    // 앞선 칩 줄 폭 움직임은 끊고(옛 자리는 위에서 움직이던 그대로 쟀다) 새 폭으로 다시 잡는다(animateChips 와 같다).
    this.chipAnimGen++;
    this.chipWidthAnim?.cancel();
    this.chipWidthAnim = null;
    picker.classList.remove('ml-chips-anim');
    if (!this.animatePickerWidth(fromW)) {
      if (this.watchPickerReveal) this.revealActiveWatchChip();
      this.syncWatchPickerFade();
    }
    this.flipChips(places);
    this.placeChipGlider(glider);
    return true;
  },

  /** 이 채널이 실제로 들리는가 — Rust 의 소리 라우팅(isAudible)에 패인 볼륨(0 이면 무음)을 더한다. 따로 적어 두지 않고 그때 읽는다. */
  isHeard(x) {
    const pane = x.slot == null ? null : this.panes.get(x.slot);
    return Boolean(x.isAudible) && !(pane?.sessionId === x.id && pane.controls?.gain === 0); // 슬롯을 막 이어받았으면 앞 채널의 볼륨을 보지 않는다
  },

  /** 칩 상태(연결 중·방송 종료·오류)를 제자리에서 — 아바타 점 class, 이름(aria-label/title), 보는 칩의 상태 글자, 열린 "+N" 메뉴 항목. */
  applyChipStates(list) {
    const picker = this.watchPicker;
    const refs = this.chipRefs;
    const overflowOpen = this.chipOverflow && !this.chipOverflow.hidden;
    let resized = false; // 고른 칩의 상태 글자가 바뀌었다(칩 폭이 바뀜)
    for (const x of list) {
      const entry = refs?.get(x.id);
      const tab = entry?.tab || picker.querySelector(`.ml-watch-tab[data-session-id="${CSS.escape(x.id)}"]`);
      if (!tab) continue;
      const { kind, text } = chipState(x);
      const cls = text ? `st-${kind}` : '';
      if (tab.dataset.st !== cls) {
        for (const c of [...tab.classList]) if (c.startsWith('st-')) tab.classList.remove(c);
        if (cls) tab.classList.add(cls);
        tab.dataset.st = cls;
      }
      const chip = entry?.chip || tab.querySelector('.ml-watch-chip');
      const on = chip.classList.contains('active');
      const name = x.channelName || x.channelId;
      // 보는 채널과 들리는 채널은 다를 수 있다(여러 소리·음소거) — 보는 칩은 늘 소리/음소거 그림을, 나머지는 들릴 때만 둔다.
      const heard = this.isHeard(x);
      const sndEl = entry?.sndEl || chip.querySelector('.ml-watch-snd');
      const snd = heard ? 'on' : on ? 'off' : '';
      if ((sndEl.dataset.snd || '') !== snd) {
        if (!snd !== !sndEl.dataset.snd) resized = true; // 자리가 생기거나 사라질 때만 — 켜고 끄는 그림은 폭이 같다
        sndEl.dataset.snd = snd;
        sndEl.innerHTML = heard ? PANE_ICON.sound : snd ? PANE_ICON.muted : '';
        sndEl.setAttribute('aria-label', heard ? '소리 켜짐' : '음소거');
        sndEl.hidden = !snd;
      }
      const label = `${name}${text ? ` (${text})` : ''}`;
      if (on) {
        const title = `${label} — 지금 보는 채널`;
        if (chip.title !== title) chip.title = title;
      } else {
        const aria = `${label}${heard ? ' (소리 켜짐)' : ''} 라이브로 보기`;
        if (chip.getAttribute('aria-label') !== aria) chip.setAttribute('aria-label', aria);
      }
      const stEl = entry?.stEl || chip.querySelector('.ml-watch-state');
      const showText = on && text ? text : '';
      if (stEl.textContent !== showText) { stEl.textContent = showText; resized = true; }
      // (감사 0652-P04) 같은 값이면 쓰지 않는다 — 1초마다 오는 상태에서 칩마다 hidden 속성 변경이 났다.
      if (stEl.hidden !== !showText) stEl.hidden = !showText;
      const item = overflowOpen ? this.chipOverflow.querySelector(`[data-session-id="${CSS.escape(x.id)}"]`) : null;
      if (item) this.paintOverflowItemState(item, x);
    }
    return resized;
  },

  /** 볼륨만 바뀌었을 때(0 으로 끄기·되켜기) — 칩의 소리 그림을 제자리에서 맞춘다. 상태가 올 때는 renderWatchPicker 가 한다. */
  syncWatchSound() {
    if (this.watchPicker.hidden || !this.chipRefs) return;
    if (!this.applyChipStates((this.state.sessions || []).filter((x) => x.slot != null))) return;
    this.placeChipGlider(this.gliderRect());
    this.syncWatchPickerFade();
  },

  /** "+N" 메뉴 항목의 상태 점·글자(상태가 없으면 시청자 수). */
  paintOverflowItemState(item, x) {
    const { kind, text } = chipState(x);
    const right = text || (this.isHeard(x) ? '소리 켜짐' : x.viewerCountText ? `${x.viewerCountText}명` : '');
    // (감사 0624-P03) 상태·글자가 그대로면 건드리지 않는다 — 열린 "+N" 목록 항목마다 1초마다 class 를 뗐다 붙였다.
    const st = `${text ? kind : ''}|${right}`;
    if (item.dataset.st === st) return;
    item.dataset.st = st;
    for (const c of [...item.classList]) if (c.startsWith('st-')) item.classList.remove(c);
    if (text) item.classList.add(`st-${kind}`);
    const el = item.querySelector('.ml-wo-state');
    if (el.textContent !== right) el.textContent = right;
    setHidden(el, !right);
  },

  /**
   * 키보드로 칩의 × 를 눌러 닫으면 칩 줄이 다시 그려지며 초점이 body 로 떨어진다 — 닫은 채널이 빠진 뒤 처음 그릴 때
   * 옆 채널의 칩(창 밖으로 밀렸으면 보이는 첫 칩)으로, 칩 줄이 숨으면(한 채널만 남음) 보이는 채널 추가 단추로 옮긴다.
   */
  restoreChipFocus(list) {
    const want = this.chipFocusAfterClose;
    if (!want) return;
    if (performance.now() > want.until) { this.chipFocusAfterClose = null; return; }
    if (list.some((x) => x.id === want.closed)) return; // 아직 닫히기 전 그림
    this.chipFocusAfterClose = null;
    const picker = this.watchPicker;
    let target = null;
    if (!picker.hidden) {
      const tabs = [...picker.querySelectorAll('.ml-watch-tab')];
      const tab = tabs.find((t) => t.dataset.sessionId === want.next && !t.hidden) || tabs.find((t) => !t.hidden);
      target = tab && tab.querySelector('.ml-watch-chip');
    } else {
      target = [...this.root.querySelectorAll('[data-ml="add"]')].find((b) => b.offsetParent !== null);
    }
    if (target) target.focus({ preventScroll: true });
  },

  chipCount() {
    return this.watchPicker.hidden ? 0 : this.watchPicker.querySelectorAll('.ml-watch-chip').length;
  },

  /** 칩 창을 한 칸 옮긴다(dir -1 앞, 1 뒤). 끝이면 그대로. */
  shiftChipWindow(dir) {
    // 이미 끝이면 아무것도 읽거나 쓰지 않는다 — 예전엔 끝에서 휠·관성이 올 때마다 사각형 읽기와 칩 전체 쓰기로 강제 레이아웃이 이어졌다(감사 0230-js03)
    const count = this.watchPicker.querySelectorAll('.ml-watch-tab').length;
    const target = Math.max(0, Math.min(this.chipStart + dir, count - this.chipWindow));
    if (target === this.chipStart) return;
    const focusSnap = this.chipFocusSnap(); // [56차 C] 휠로 넘겨 숨는 칩의 초점도 인계한다(감사 1229-P02)
    this.closeChipOverflow(); // 열린 "+N" 목록은 창이 옮겨지면 낡는다
    const before = this.chipStart;
    const glider = this.gliderRect();
    this.chipStart += dir;
    this.applyChipWindow();
    this.restoreChipWindowFocus(focusSnap);
    if (this.chipStart === before) return;
    this.chipPeek.close();
    // 새로 드러난 칩만 들어오는 쪽에서 살짝 미끄러져 나온다
    const tabs = this.watchPicker.querySelectorAll('.ml-watch-tab');
    const shown = tabs[dir > 0 ? this.chipStart + this.chipWindow - 1 : this.chipStart];
    // 모션 줄이기면 class·다시 걸기용 강제 레이아웃 없이(41차 — 감사 밖에서 본 같은 꼴, 남은 class 가 나중에 다시 돌지 않게)
    if (shown) {
      shown.classList.remove('enter-start', 'enter-end');
      if (motionEnabled()) {
        void shown.offsetWidth;
        shown.classList.add(dir > 0 ? 'enter-end' : 'enter-start');
      }
    }
    this.watchPicker.scrollLeft = dir > 0 ? this.watchPicker.scrollWidth : 0;
    this.syncWatchPickerFade();
    this.placeChipGlider(glider);
  },

  /** 창 밖 칩은 숨기고 양끝에 가려진 개수(+N)를 단다. */
  applyChipWindow() {
    const picker = this.watchPicker;
    const tabs = [...picker.querySelectorAll('.ml-watch-tab')];
    const n = tabs.length;
    const w = this.chipWindow;
    this.chipStart = Math.max(0, Math.min(this.chipStart, n - w));
    // 숨기는 칩은 휠로 넘길 때 단 미끄러짐 표시도 뗀다 — 남겨 두면 다음에 크기 변경·Home/End 로 드러날 때(display:none → 보임)
    // 그 애니메이션이 다시 돌아, 어떤 칩은 엉뚱한 쪽에서 미끄러져 나오고 어떤 칩은 그냥 나타났다.
    tabs.forEach((c, i) => {
      const h = i < this.chipStart || i >= this.chipStart + w;
      if (c.hidden !== h) c.hidden = h;
      if (h) c.classList.remove('enter-start', 'enter-end');
    });
    const lead = this.chipStart;
    const tail = Math.max(0, n - this.chipStart - w);
    for (const [el, count, label] of [[picker.querySelector('.ml-watch-more.start'), lead, '앞'], [picker.querySelector('.ml-watch-more.end'), tail, '뒤']]) {
      if (!el) continue;
      const was = el.hidden ? 0 : Number(el.textContent.slice(1)) || 0;
      if (el.hidden !== !count) el.hidden = !count;
      if (el.textContent !== `+${count}`) el.textContent = `+${count}`;
      // 가려진 수가 바뀌면 숫자가 살짝 튄다(합성 단계 transform·opacity) — 처음 정해질 때·모션 줄이기면 없다.
      if (count && was && was !== count && this.chipMoreCounts && motionEnabled()) {
        el.animate([{ transform: `translateY(${count > was ? 40 : -40}%)`, opacity: 0.2 }, { transform: 'none', opacity: 1 }], { duration: 260, easing: 'cubic-bezier(.34, 1.4, .64, 1)', id: 'more-count' });
      }
      el.title = `${label}쪽에 가려진 채널 ${count}개 — 눌러서 목록 · 휠로 넘기기`;
      el.setAttribute('aria-label', `${label}쪽에 가려진 채널 ${count}개 목록`);
    }
    this.chipMoreCounts = true;
  },

  /** 머리줄 폭이 바뀌면 보이는 칩 수를 다시 정한다(바뀔 때만 다시 나눈다). */
  /** 지금 머리줄에 둘 칩 수 — 칩 줄을 다시 그릴 때(renderWatchPicker)와 머리줄 폭이 바뀔 때(syncChipWindowSize) 같은 값을 쓴다. */
  chipWindowNow() {
    // Windows 메인 창은 머리줄 오른쪽에 창 단추 자리(--wc-w, 194px)를 비운다(app.css) — 그 몫을 빼지 않으면 칩을 한 단계
    // 더 많이 두어 칩 줄이 넘쳤다. 양쪽 여백이 같은 macOS 는 0 이다.
    const cs = getComputedStyle(this.header);
    const inset = Math.max(0, (parseFloat(cs.paddingRight) || 0) - (parseFloat(cs.paddingLeft) || 0));
    return chipWindowFor(this.header.clientWidth - inset);
  },

  syncChipWindowSize() {
    if (this.watchPicker.hidden) return;
    const n = this.chipWindowNow();
    if (n === this.chipWindow) return;
    this.chipWindow = n;
    const tabs = [...this.watchPicker.querySelectorAll('.ml-watch-tab')];
    const at = tabs.findIndex((t) => t.classList.contains('active'));
    if (at >= 0 && (at < this.chipStart || at >= this.chipStart + n)) this.chipStart = Math.max(0, at - n + 1);
    const focusSnap = this.chipFocusSnap();
    this.applyChipWindow();
    this.closeChipOverflow();
    // (감사 0819-P03) 창을 좁혀 초점 칩이 숨으면 초점이 body 로 떨어졌다 — 그 칩이 간 쪽의 "+N"(없으면 보는 칩)으로 옮긴다.
    // [56차 C] 넓혀 "+N" 이 사라지면 그 목록 안 초점은 이번에 드러난 같은 채널 칩으로(감사 1159-P01).
    this.restoreChipWindowFocus(focusSnap);
    this.syncWatchPickerFade();
    this.placeChipGlider();
  },

  /** [56차 C] 칩 창을 바꾸기 전의 초점 — 칩 줄(칩·×·"+N")이나 "+N" 목록 안이면 그 채널을 적어 둔다. 아니면 null. */
  chipFocusSnap() {
    const ae = document.activeElement;
    if (!ae || !(this.watchPicker.contains(ae) || this.chipOverflow?.contains(ae))) return null;
    const sid = ae.closest('[data-session-id]')?.dataset.sessionId || null;
    return { sid, close: ae.classList.contains('ml-watch-close') };
  },

  /** [56차 C] 칩 창을 바꾼 뒤 — 초점이 숨은 칩·"+N"·닫힌 목록에 남았으면 같은 채널 칩, 그 채널이 숨었으면 그쪽 "+N", 없으면 보는 칩으로. */
  restoreChipWindowFocus(snap) {
    if (!snap) return;
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae.isConnected && !ae.closest('[hidden], .exit-ghost')) return;
    const picker = this.watchPicker;
    let to = null;
    const tab = snap.sid ? picker.querySelector(`.ml-watch-tab[data-session-id="${CSS.escape(snap.sid)}"]`) : null;
    if (tab && !tab.hidden) to = tab.querySelector(snap.close ? '.ml-watch-close' : '.ml-watch-chip');
    else if (tab) {
      const side = [...picker.querySelectorAll('.ml-watch-tab')].indexOf(tab) < this.chipStart ? 'start' : 'end';
      const more = picker.querySelector(`.ml-watch-more.${side}`);
      if (more && !more.hidden) to = more;
    }
    (to || picker.querySelector('.ml-watch-chip.active'))?.focus({ preventScroll: true });
  },

  // ── "+N" 넘침 메뉴 — 그쪽에 가려진 채널을 이름·상태와 함께 늘어놓는다(고르면 그 채널을 라이브로) ──

  toggleChipOverflow(more) {
    if (!this.chipOverflow.hidden && this.chipOverflowFrom === more) { this.closeChipOverflow(true); return; }
    this.closeChipOverflow();
    const start = more.classList.contains('start');
    const tabs = [...this.watchPicker.querySelectorAll('.ml-watch-tab')];
    const hiddenTabs = start ? tabs.slice(0, this.chipStart) : tabs.slice(this.chipStart + this.chipWindow);
    if (!hiddenTabs.length) return;
    const byId = new Map((this.state?.sessions || []).map((x) => [x.id, x]));
    this.chipOverflow.setAttribute('aria-label', `${start ? '앞' : '뒤'}쪽에 가려진 채널`);
    this.chipOverflow.innerHTML = hiddenTabs.map((t) => {
      const x = byId.get(t.dataset.sessionId) || {};
      const name = x.channelName || x.channelId || '';
      const avatar = safeUrl(x.profileImageUrl);
      return `<button class="ml-menu-item ml-wo-item" role="menuitem" data-ml="watch" data-session-id="${esc(t.dataset.sessionId)}">
        <span class="ml-watch-av">${avatar ? `<img src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="ml-watch-dot"></span>'}<i class="ml-watch-st" aria-hidden="true"></i></span>
        <span class="ml-wo-text"><span class="ml-wo-name ellipsis">${esc(name)}</span>${x.liveTitle ? `<span class="ml-wo-title ellipsis">${esc(x.liveTitle)}</span>` : ''}</span>
        <span class="ml-wo-state"></span>
      </button>`;
    }).join('');
    for (const item of this.chipOverflow.querySelectorAll('[data-session-id]')) this.paintOverflowItemState(item, byId.get(item.dataset.sessionId) || {});
    this.chipOverflowFrom = more;
    more.setAttribute('aria-expanded', 'true');
    this.chipPeek.close();
    this.chipOverflow.hidden = false;
    // (감사 0401-P03) "+N" 숫자 튐(applyChipWindow)이 도는 중이면 끝 자리로 — 움직이는 중 사각형으로 놓으면 메뉴가 어긋났다.
    // [55차 C] 숫자 튐만 — 버튼의 색·그림자·배율 CSS 전환까지 끝으로 보냈다(감사 1457-JS02).
    for (const a of more.getAnimations()) if (a.id === 'more-count') a.finish();
    this.placeChipOverflow();
    if (more.matches(':focus-visible')) focusFirstMenuItem(this.chipOverflow);
  },

  /** "+N" 바로 아래에 둔 뒤 창 안에 맞춘다(dom.js fitPopover — 넘치면 반대로 맞추고 폭·높이를 줄인다). */
  placeChipOverflow() {
    const more = this.chipOverflowFrom;
    if (!more || this.chipOverflow.hidden) return;
    if (!more.isConnected || more.hidden) { this.closeChipOverflow(); return; } // "+N" 이 사라졌으면 메뉴도 닫는다
    const h = this.header.getBoundingClientRect();
    const r = more.getBoundingClientRect();
    const a = this.chipOverflowAnchor;
    a.style.left = `${Math.round(r.left - h.left)}px`;
    a.style.top = `${Math.round(r.bottom - h.top + 6)}px`;
    a.style.width = `${Math.round(r.width)}px`;
    fitPopover(this.chipOverflow);
  },

  closeChipOverflow(refocus = false) {
    if (!this.chipOverflow || this.chipOverflow.hidden) return;
    const from = this.chipOverflowFrom;
    const inside = this.chipOverflow.contains(document.activeElement);
    hideWithExit(this.chipOverflow);
    from?.setAttribute('aria-expanded', 'false');
    this.chipOverflowFrom = null;
    if ((refocus || inside) && from?.isConnected && !from.hidden) from.focus({ preventScroll: true });
  },

  /** 칩 키보드 — 가려진 칩으로 가면 창을 옮겨 보이게 한 뒤 초점을 준다. */
  onChipKey(e) {
    const chip = e.target.closest?.('.ml-watch-chip');
    if (!chip || e.metaKey || e.ctrlKey || e.altKey) return;
    // 키보드로 칩에 왔을 때만 — 마우스로 누른 칩에 남은 초점(WebView2·Chromium)에서는 ←/→ 되감기·Space 재생이 그대로 가야 한다.
    if (!this.chipKeyFocus) return;
    const chips = [...this.watchPicker.querySelectorAll('.ml-watch-chip')];
    const i = chips.indexOf(chip);
    // 메뉴 키·Shift+F10 — 우클릭과 같은 채널 메뉴(macOS 에는 메뉴 키가 없고 WKWebView 는 Shift+F10 을 contextmenu 로 바꾸지 않는다)
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const tab = chip.closest('.ml-watch-tab[data-session-id]');
      if (tab) this.openChipMenu(tab.dataset.sessionId, chip, 0, 0);
      return;
    }
    let next = -1;
    if (e.key === 'ArrowRight') next = Math.min(chips.length - 1, i + 1);
    else if (e.key === 'ArrowLeft') next = Math.max(0, i - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = chips.length - 1;
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      // 눌러 둔 채 자동 반복은 무시 — 닫은 뒤 초점이 옆 칩으로 가 반복 입력이 채널을 줄줄이 닫았다(되돌리기 없음).
      if (e.repeat) return;
      // × 를 누른 것과 같은 길 — × 에 초점을 두고 누르면 닫은 뒤 옆 채널 칩으로 초점이 간다(restoreChipFocus).
      const x = chip.closest('.ml-watch-tab')?.querySelector('.ml-watch-close');
      if (x) { x.focus({ preventScroll: true }); x.click(); }
      return;
    } else return;
    e.preventDefault();
    if (next === i) return;
    if (next < this.chipStart || next >= this.chipStart + this.chipWindow) {
      const glider = this.gliderRect();
      this.chipStart = next < this.chipStart ? next : next - this.chipWindow + 1;
      this.applyChipWindow();
      this.chipPeek.close();
      this.placeChipGlider(glider);
    }
    chips[next].focus({ preventScroll: true });
    chips[next].closest('.ml-watch-tab')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    this.syncWatchPickerFade();
  },

  revealActiveWatchChip() {
    const picker = this.watchPicker;
    // 칩을 감싼 틀(.ml-watch-tab, position: relative)로 잰다 — 칩의 offsetLeft 는 그 틀 기준이 된다.
    const active = picker.querySelector('.ml-watch-tab.active');
    if (!active) return;
    // 칩 줄 폭이 움직이는 동안(오른쪽 붙임)엔 넘친 쪽이 넘겨 볼 수 없는 왼쪽이다 — 드러내면 WebKit 은 scrollLeft 를 음수로
    // 옮겼다. 폭 움직임 끝 처리가 다시 부른다.
    if (picker.classList.contains('ml-chips-anim')) return;
    // 칩 줄은 판(.ml-chip-glider)을 품어 position: relative — 그때 offsetLeft 는 이미 칩 줄 기준이다.
    const left = active.offsetParent === picker ? active.offsetLeft : active.offsetLeft - picker.offsetLeft;
    if (left < picker.scrollLeft) picker.scrollLeft = left - 12;
    else if (left + active.offsetWidth > picker.scrollLeft + picker.clientWidth) picker.scrollLeft = left + active.offsetWidth - picker.clientWidth + 12;
  },

  // ── 칩 모션 — 판이 지금 보는 칩으로 미끄러지고(전환 스위치와 같은 스프링), 칩을 더하거나 닫으면 남은 칩이 새 자리로
  //    미끄러진다(FLIP). 움직이는 것은 칩의 transform·opacity(피어나며 옮기는 칩은 translate 도), 판의 translate·width, 그리고 칩 줄 폭(아래)뿐이다.
  //    칩 줄은 머리줄 오른쪽 끝에 붙어 있어 오른쪽 끝이 움직이지 않는다 — 그래서 자리는 모두 "오른쪽 끝 기준"으로 잰다:
  //    판은 right: 0 에서 translate 로 놓고, 칩을 더하거나 닫는 동안 칩 줄 폭을 옛 폭에서 새 폭으로 옮기며 그동안 칩을
  //    오른쪽에 붙인다(.ml-chips-anim). 예전엔 칩 줄 왼쪽 끝이 바로 줄어 왼쪽 칩·판이 칩 줄 밖(잘리는 곳)에서 출발했다.
  //    재기는 transform 을 빼고(offsetLeft) — 피어나거나 미끄러지는 도중에 다시 그려도 줄어든 좌표를 재지 않는다 — 지금
  //    미끄러진 만큼(computed transform)은 더해 이어 간다. 모션 줄이기면 재지도 움직이지도 않고 판만 제자리에 놓는다. ──

  /** 칩 줄 안쪽(padding box) 오른쪽 끝의 화면 x 와 그 기준의 내용 좌표 변환 — 칩 x(내용) → 화면 x. */
  pickerFrame() {
    const p = this.watchPicker;
    const r = p.getBoundingClientRect();
    const left = r.left + p.clientLeft - p.scrollLeft; // 내용 좌표 0 의 화면 x
    return { left, right: r.left + p.clientLeft + p.clientWidth };
  },

  /**
   * 지금 칩 줄 폭 — 움직이는 중이면 움직임의 진행으로 계산한다. WebKit 은 프레임 사이에 물으면 폭은 앞 프레임 값, 칩의 이동(transform)은
   * 지금 시각 값으로 돌려줘, 섞어서 이어 붙이면 줄 왼쪽 끝과 함께 가야 할 첫 칩이 줄 밖으로 나가 잘렸다(채널을 더하자마자 상태가 바뀔 때).
   */
  pickerWidth() {
    const a = this.chipWidthAnim;
    const at = a && a.playState === 'running' ? a.effect.getComputedTiming().progress : null;
    return at == null ? this.watchPicker.getBoundingClientRect().width : a.fromW + (a.toW - a.fromW) * at;
  },

  /**
   * 지금 화면에서 칩의 왼쪽 x — 레이아웃 자리(offsetLeft)에 진행 중인 이동(transform 의 x, 피어나는 칩은 translate)만 더한다.
   * 피어나는 중(id 'chip-bloom' — 옅게 나타나기·창 넘김 CSS 들어오기는 아니다)이면 그 경과 시간도, 그리고 지금 투명도.
   */
  chipPlace(t, frame) {
    let bloom = null;
    for (const a of t.getAnimations()) if (a.id === 'chip-bloom' && a.playState === 'running') bloom = a.currentTime;
    const cs = getComputedStyle(t);
    let shift = parseFloat(cs.translate) || 0; // "none" | "Npx" | "Npx Npx"
    // 피어나는 칩의 transform 은 scale 뿐이라(가운데 기준) 왼쪽 자리 계산에서 뺀다
    if (bloom == null && cs.transform && cs.transform !== 'none') shift += new DOMMatrixReadOnly(cs.transform).m41;
    return { left: frame.left + t.offsetLeft + shift, bloom, opacity: Number(cs.opacity) };
  },

  /** 보이는 칩의 지금 화면 위 자리(채널 id → chipPlace). */
  chipPlaces() {
    const frame = this.pickerFrame();
    const m = new Map();
    for (const t of this.watchPicker.querySelectorAll('.ml-watch-tab:not([hidden])')) m.set(t.dataset.sessionId, this.chipPlace(t, frame));
    return m;
  },

  /** 다시 그리지 않고 칩 줄 짜임만 바뀌었을 때 — 보이는 칩을 `places`(옛 화면 위 자리)에서 새 자리로 미끄러뜨린다. */
  flipChips(places) {
    if (!places || !motionEnabled()) return;
    const frame = this.pickerFrame();
    // [42차 C-0105-03] 모든 칩의 자리를 먼저 재고 그다음에 끊고 건다 — 칩마다 재기→끊기·걸기를 번갈면 둘째 칩부터 offsetLeft 가
    //   앞 칩의 바뀐 애니메이션 스타일을 다시 계산하게 했다.
    const plan = [];
    for (const t of this.watchPicker.querySelectorAll('.ml-watch-tab:not([hidden])')) {
      const was = places.get(t.dataset.sessionId);
      if (was) plan.push([t, was.left - (frame.left + t.offsetLeft), was.bloom != null]);
    }
    for (const [t, dx, blooming] of plan) {
      // 진행 중인 이동은 was 에 이미 들어 있다 — 옛 이동을 끊고 dx 에서 새로 잇는다. 끊지 않고 건너뛰면(dx 가 0 근처) 옛 이동이
      // 새 자리 위에 겹쳐 한 번에 튀었다. 피어나는 칩은 transform 을 피어남이 써서 translate 로.
      for (const a of t.getAnimations()) if (a.id === 'chip-move') a.cancel();
      if (Math.abs(dx) < 0.5) continue;
      this.moveChip(t, dx, blooming);
    }
  },

  /** 칩을 dx 만큼 옆에서 제자리로(FLIP 이동, id 'chip-move'). 피어나는 칩은 transform 대신 translate. */
  moveChip(t, dx, blooming) {
    const kf = blooming ? [{ translate: `${dx}px` }, { translate: '0px' }] : [{ transform: `translateX(${dx}px)` }, { transform: 'none' }];
    t.animate(kf, { duration: 340, easing: 'cubic-bezier(.2, 0, 0, 1)', id: 'chip-move' });
  },

  /** 칩·판·칩 줄의 지금 자리 — 다시 그리기 전에. 칩 줄이 보이지 않거나 모션 줄이기면 null. */
  measureChips() {
    const picker = this.watchPicker;
    if (picker.hidden || !this.watchPickerHtml || !motionEnabled() || picker.closest('[hidden]')) return null;
    const frame = this.pickerFrame();
    const tabs = new Map();
    const all = new Set();
    for (const t of picker.querySelectorAll('.ml-watch-tab')) {
      all.add(t.dataset.sessionId);
      if (!t.hidden) tabs.set(t.dataset.sessionId, this.chipPlace(t, frame));
    }
    return { tabs, all, glider: this.gliderRect(), pickerW: this.pickerWidth() };
  },

  /** 판의 지금 화면 위 자리(움직이는 중이면 그 순간 자리) — 보이지 않으면 null. */
  gliderRect() {
    const g = this.chipGlider;
    if (!g.isConnected || g.style.opacity !== '1' || !motionEnabled()) return null;
    const r = g.getBoundingClientRect();
    return r.width ? { right: r.right, width: r.width } : null;
  },

  /**
   * 다시 그린 뒤 — 판을 새 칩으로, 자리를 옮긴 칩은 옛 자리에서, 정말 새로 생긴 채널의 칩만 작게 피어나며(피어나던 칩은
   * 그 자리에서 이어서), 창이 옮겨져 새로 보인 기존 칩은 옅게 나타나며. 칩 줄 폭은 옛 폭에서 새 폭으로.
   */
  animateChips(before) {
    const picker = this.watchPicker;
    // 앞선 칩 줄 폭 움직임은 끊고(옛 자리는 measureChips 가 움직이던 그대로 쟀다) 새 짜임의 제자리로 잰다.
    this.chipAnimGen++; // 끊긴 칩 줄 폭 움직임의 끝 처리(done — 비동기 cancel 이벤트)는 건너뛴다
    this.chipWidthAnim?.cancel();
    this.chipWidthAnim = null;
    picker.classList.remove('ml-chips-anim');
    if (!before) { this.placeChipGlider(); return; }
    const frame = this.pickerFrame();
    const plan = [];
    for (const t of picker.querySelectorAll('.ml-watch-tab:not([hidden])')) {
      const id = t.dataset.sessionId;
      const was = before.tabs.get(id);
      if (!before.all.has(id)) plan.push([t, 'bloom', 0]);
      else if (!was) plan.push([t, 'fade', 0]);
      else if (was.bloom != null) plan.push([t, 'bloom', was.bloom, was.left - (frame.left + t.offsetLeft)]);
      else plan.push([t, 'move', was.left - (frame.left + t.offsetLeft), was.opacity]);
    }
    this.animatePickerWidth(before.pickerW);
    this.placeChipGlider(before.glider);
    for (const [t, kind, v, extra] of plan) { // extra: 피어나는 칩은 옮길 거리, 미끄러지는 칩은 옛 투명도
      if (kind === 'bloom') {
        const a = t.animate([{ opacity: 0, transform: 'scale(.6)' }, { opacity: 1, transform: 'none' }], { duration: 320, easing: 'cubic-bezier(.34, 1.4, .64, 1)' });
        a.id = 'chip-bloom';
        if (v) a.currentTime = Math.min(v, 319);
        // 피어나는 중에 자리가 바뀌면(오른쪽에 칩이 더 붙는 등) 다른 칩처럼 옛 자리에서 미끄러진다 — transform 은 피어남이
        // 쓰고 있어 translate 로(transform 바깥에서 더해진다).
        if (extra && Math.abs(extra) >= 1) this.moveChip(t, extra, true);
      } else if (kind === 'fade') t.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' });
      else {
        if (Math.abs(v) >= 1) this.moveChip(t, v, false);
        // 옅게 나타나던(창 넘김 CSS 들어오기·fade) 칩 — 새 요소라 곧바로 1 이 되지 않게 그 투명도에서 이어 간다
        if (extra < 0.99) t.animate([{ opacity: extra }, { opacity: 1 }], { duration: Math.round(80 + 140 * (1 - extra)), easing: 'ease-out' });
      }
    }
  },

  /**
   * 칩 줄 폭을 `fromW` 에서 지금(새 짜임) 폭으로 — 그동안 칩은 오른쪽에 붙어 제자리(.ml-chips-anim). 머리줄 안의 칩 줄 하나만
   * 다시 배치된다. 새 짜임이 칩 줄을 넘치면(가로로 넘겨 보는 상태) 폭은 움직이지 않는다 — 그동안 오른쪽에 붙이면 넘친 부분이
   * 넘겨 볼 수 없는 왼쪽으로 나가 칩이 잘리고, 끝나는 프레임에 붙임을 떼면 칩 전체가 넘친 만큼 튀었다. 칩은 FLIP 으로 옛 자리에서 온다.
   * 움직이기 시작했으면 true.
   */
  animatePickerWidth(fromW) {
    const picker = this.watchPicker;
    // [42차 C-0105-01] 모션 줄이기 중에는 상태 글자로 폭이 바뀌어도 움직이지 않는다(이 재시작 길에는 모션 확인이 없었다).
    if (fromW == null || !motionEnabled()) return false;
    const w = picker.getBoundingClientRect().width;
    if (Math.abs(fromW - w) < 1 || picker.scrollWidth > picker.clientWidth + 1) return false;
    picker.classList.add('ml-chips-anim');
    const a = picker.animate([{ width: `${fromW}px` }, { width: `${w}px` }], { duration: 340, easing: 'cubic-bezier(.2, 0, 0, 1)' });
    Object.assign(a, { fromW, toW: w });
    this.chipWidthAnim = a;
    const gen = this.chipAnimGen;
    a.oncancel = () => { if (this.chipWidthAnim === a) this.chipWidthAnim = null; };
    a.onfinish = () => {
      if (this.chipWidthAnim === a) this.chipWidthAnim = null;
      if (gen !== this.chipAnimGen) return; // 다음 그리기가 이어받았다
      picker.classList.remove('ml-chips-anim');
      // 붙임을 뗀 제자리로 — 레이아웃은 그대로라 판이 아직 미끄러지는 중이면 건드리지 않는다(다시 시작하면 스프링이 끊기고
      // 두 번 튄다). 넘겨 본 자리·끝 흐림은 다시 맞춘다.
      if (!this.chipGlider.getAnimations().some((x) => x.id === 'glider')) this.placeChipGlider();
      if (this.watchPickerReveal) this.revealActiveWatchChip();
      this.syncWatchPickerFade();
    };
    return true;
  },

  /**
   * 판을 지금 보는 칩 밑에 놓는다 — 칩 줄 오른쪽 끝(right: 0) 기준 translate(음수)라, 칩 줄 폭이 움직이는 동안에도 제자리다.
   * `from`(옛 화면 위 자리)이 있으면 거기서 미끄러진다. 보는 칩이 가려졌으면 판도 숨는다.
   */
  placeChipGlider(from = null) {
    const picker = this.watchPicker;
    const g = this.chipGlider;
    if (!g.isConnected || picker.hidden || picker.closest('[hidden]')) return;
    const tab = picker.querySelector('.ml-watch-tab.active:not([hidden])');
    // 판이 스스로 건 움직임(id 'glider')만 끊는다 — opacity CSS 전환(나타남·숨음 페이드)까지 끊으면 툭 튄다.
    const stop = () => { for (const a of g.getAnimations()) if (a.id === 'glider') a.cancel(); };
    if (!tab || !tab.offsetWidth) {
      stop();
      g.style.opacity = '0';
      picker.classList.remove('has-glider');
      return;
    }
    // 내용 좌표 — 칩 오른쪽 끝에서 칩 줄 안쪽 너비를 뺀 값(칩 줄이 오른쪽에 칩을 붙이는 동안 변하지 않는다)
    const x = tab.offsetLeft + tab.offsetWidth - picker.clientWidth;
    const w = tab.offsetWidth;
    const translate = `${x}px`; // 한 값 — style.translate 는 "Npx 0px" 를 "Npx" 로 돌려줘 비교가 어긋난다
    const width = `${w}px`;
    const changed = g.style.translate !== translate || g.style.width !== width;
    // 칩 줄 폭이 움직이는 동안 ResizeObserver 가 프레임마다 부르는데, offsetLeft·clientWidth 가 정수로 반올림돼 목표가 1px 씩
    // 흔들린다 — 그걸 "자리가 바뀜"으로 보고 미끄러지던 판을 끊으면 판이 한 프레임에 목표로 튀었다. 미끄러지는 중의 1.5px
    // 미만 흔들림은 목표만 고치고 움직임은 그대로 둔다(끝에서 1px 남짓 맞춰진다).
    const wobble = Math.abs((parseFloat(g.style.translate) || 0) - x) < 1.5 && Math.abs((parseFloat(g.style.width) || 0) - w) < 1.5
      && g.getAnimations().some((a) => a.id === 'glider'); // 진행 중(멈춘 것 포함 — 끝나거나 끊긴 것은 목록에 없다)
    if (changed) g.style.translate = translate;
    if (changed) g.style.width = width;
    g.style.opacity = '1';
    picker.classList.add('has-glider');
    let fx = null;
    if (from) {
      const f = this.pickerFrame();
      fx = from.right - f.right + picker.scrollLeft;
    }
    const slide = fx != null && (Math.abs(fx - x) >= 1 || Math.abs(from.width - w) >= 1);
    // 새로 미끄러지지 않아도 자리가 바뀌었으면 진행 중인 옛 움직임은 끊는다 — 옛 목표로 갔다가 끝에서 튀지 않게.
    if (!slide) { if (changed && !wobble) stop(); return; }
    stop();
    g.animate([{ translate: `${fx}px` }, { translate }], { duration: 420, easing: 'cubic-bezier(.34, 1.25, .64, 1)', id: 'glider' });
    g.animate([{ width: `${from.width}px` }, { width }], { duration: 320, easing: 'cubic-bezier(.2, 0, 0, 1)', id: 'glider' });
  },

  /** 채널 칩 줄 끝 흐림 — 다른 방송 줄처럼 가려진 칩이 있는 쪽만. */
  syncWatchPickerFade() {
    const p = this.watchPicker;
    const over = !p.hidden && p.scrollWidth > p.clientWidth + 1;
    p.classList.toggle('fade-start', over && p.scrollLeft > 1);
    p.classList.toggle('fade-end', over && p.scrollLeft + p.clientWidth < p.scrollWidth - 1);
  },

  /** 라이브 머리줄 채널 칩(또는 "+N" 넘침 항목) 우클릭 메뉴. */
  async openChipMenu(sessionId, anchor, x, y) {
    const sessions = (this.state?.sessions || []).filter((s) => s.slot != null);
    const s = sessions.find((item) => item.id === sessionId);
    if (!s) return;
    const anchorRect = !x && !y && anchor?.isConnected ? anchor.getBoundingClientRect() : null;
    this.chipPeek.close();
    this.closeChipOverflow();
    const seq = ++this.chipMenuSeq;
    const social = await loadChannelSocial(s.channelId, this.isLoggedIn());
    if (seq !== this.chipMenuSeq || this.root.hidden) return;
    const currentSessions = (this.state?.sessions || []).filter((item) => item.slot != null);
    const live = currentSessions.find((item) => item.id === sessionId);
    if (!live) return;
    // 마우스로 연 메뉴 — 우클릭이 칩에 준 포인터 초점(WebView2·Chromium)을 놓는다. 그대로 두면 showMenu 가 항목을 고른 뒤
    // 그 칩으로 초점을 돌려 키보드 초점으로 잡히고(chipKeyFocus), ←/→ 되감기가 칩 이동으로·Delete 가 채널 닫기로 샌다.
    if ((x || y) && anchor?.contains(document.activeElement)) document.activeElement.blur();
    const mx = x || (anchorRect ? Math.round(anchorRect.left + 8) : 0);
    const my = y || (anchorRect ? Math.round(anchorRect.bottom + 4) : 0);
    const isCurrent = this.watchSlot != null && live.id === this.state.watchId;
    const others = currentSessions.filter((item) => item.id !== live.id);
    const name = live.channelName || live.channelId;
    const items = [
      ...(!isCurrent ? [['watch', '이 채널 보기']] : []),
      ['channel', '채널 정보'],
      ['chat', '채팅만 열기'],
      ['retry', '다시 연결'],
      ['-'],
      ...(typeof social.following === 'boolean' ? [['follow', social.following ? '팔로우 끊기' : '팔로우']] : []),
      ['fav', social.favorite ? '즐겨찾기 해제' : '즐겨찾기 추가'],
      ['copy', '방송 링크 복사'],
      ['open', '치지직에서 열기'],
      ['-'],
      ['close', '채널 닫기', 'danger'],
      ...(others.length ? [['close-others', '다른 채널 모두 닫기', 'danger']] : []),
      ...(this.endedSessions().length ? [['close-ended', '끝난 방송 모두 닫기', 'danger']] : []),
    ];
    showMenu(mx, my, items, async (action) => {
      switch (action) {
        case 'watch':
          window.dispatchEvent(new CustomEvent('cview:ml-watch', { detail: { sessionId: live.id } }));
          break;
        case 'channel':
          window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: live.channelId } }));
          break;
        case 'chat':
          window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route: 'chat', params: { channelId: live.channelId } } }));
          break;
        case 'retry':
          toast('다시 연결합니다', 1200);
          this.noteRetry(live.id);
          this.run(api.multiLiveRetry(live.id));
          break;
        case 'follow':
          if (typeof social.following !== 'boolean') break;
          if (social.following && !(await confirmUnfollow(name))) break;
          await setFollow(live.channelId, name, !social.following);
          break;
        case 'fav':
          await setFavorite(live.channelId, name, live.profileImageUrl, !social.favorite);
          break;
        case 'copy':
          copyLiveLink(live.channelId);
          break;
        case 'open':
          openOnChzzk(live.channelId);
          break;
        case 'close':
          this.closeSession(live.id);
          break;
        case 'close-others':
          // 한 번에 여러 방송을 닫는 묶음 동작 — 확인을 받는다(멀티채팅 '모두 닫기'와 같은 규칙)
          if (!(await confirmDialog({ title: `${name} 만 남기고 ${others.length}개 채널을 닫을까요?`, confirmLabel: '모두 닫기', facts: [['되돌리기', '닫은 채널은 다시 추가해야 합니다.']] }))) break;
          await this.closeOtherSessions(live.id);
          break;
        case 'close-ended':
          await this.closeEndedSessions();
          break;
        default: break;
      }
    });
  },
};
