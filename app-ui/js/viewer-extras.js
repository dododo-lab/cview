// 시청 화면 부가 기능 — 원본 ChatOverlayView/ChatDisplayMode, LiveChannelHeaderRail, LiveRewindRail(키), StreamAlertOverlayView 위치 조정.
// PLY-12 채팅 표시 모드(사이드·오버레이·숨김), PLY-14 헤더 채널 레일(다른 방송 바로 전환),
// PLY-03 라이브 되감기(←/→ 10초, ⇧ 60초 — 재생 목록이 허용하는 범위 안), PLY-16 후원 알림 위치 끌어 맞추기.
import { api } from './api.js';
import { esc, safeUrl, imageSrc, keyBelongsToTarget } from './dom.js';
import { chatPrefs, onChatPrefs, updateChatPrefs } from './chat-prefs.js';

const MODES = ['side', 'overlay', 'hidden'];
const MODE_LABEL = { side: '채팅: 옆', overlay: '채팅: 영상 위', hidden: '채팅: 숨김' };
const ICON_CHAT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>';
const AUX_WINDOW = Boolean(new URLSearchParams(location.search).get('w'));

/** 되감기 목표 시각 — 탐색 가능 구간 [start, end] 안으로 자른다. 순수 함수. */
export function seekTarget(current, delta, start, end) {
  if (!Number.isFinite(current) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return Math.min(end - 0.5, Math.max(start + 0.5, current + delta));
}

/** 라이브 끝에서 이 안쪽은 "라이브"로 본다(초). LL 재생 자리(끝 − 2~3.5s)가 들어간다. */
export const LIVE_EDGE_WINDOW_S = 4;

/**
 * ←/→ 이동 계획. 순수 함수. `{ live: true }` 는 라이브 목표 자리로(`seekToLiveEdge`), `{ atLive: true }` 는 이미 라이브라
 * 움직이지 않음, `{ target }` 는 그 시각으로 seek.
 * 앞으로 가다 라이브 끝 근처에 닿으면 seekable 끝 − 0.5s 가 아니라 라이브 목표 자리로 보낸다 — LL-HLS 에서 seekable 끝은
 * 마지막 파트 끝이라 그 바로 앞으로 옮기면 전방 버퍼가 거의 남지 않는다(2026-11-13 실측: → 한 번에 3.2s → 0.6s).
 */
export function seekPlan(current, delta, start, end) {
  const target = seekTarget(current, delta, start, end);
  if (target === null) return null;
  if (delta > 0) {
    if (end - current <= LIVE_EDGE_WINDOW_S) return { atLive: true };
    if (current + delta >= end - LIVE_EDGE_WINDOW_S) return { live: true };
  }
  return { target };
}

/** 키를 누르고 있는 동안 모은 되감기를 마지막 자리로 한 번 보내기까지(ms). */
export const SEEK_REPEAT_MS = 160;

/**
 * ←/→ 되감기 — 시청 화면(ViewerExtras)·라이브 단독 보기(ml-watch.js)가 같이 쓴다(29차).
 * 키를 누르고 있으면 키 반복(초당 약 30번)마다 seek 했다 — seek 마다 hls.js 가 받던 조각을 버리고 새 자리 조각을 다시
 * 받아(진단 메시지도 한 번씩) 1초 누르면 seek 30번·조각 요청이 그만큼 겹쳤다. 첫 누름은 바로, 반복은 목표만 쌓았다가
 * 손을 뗀 뒤(마지막 반복 SEEK_REPEAT_MS 뒤) 한 번 보낸다. 쌓는 동안의 기준은 쌓인 목표라 누른 만큼 정확히 움직인다.
 * @param {(text: string) => void} flash
 */
/**
 * 되감을 수 있는 창 [start, end] — [68차] WebKit MSE 는 liveDurationInfinity 를 쓰지 않아 video.seekable 이 [0, duration] 이라
 * 시작이 늘 0 이었다(player-metrics.js 의 설명). 그래서 ← 가 재생 목록 밖으로 seek 해 hls.js 가 라이브로 끌어당겼고,
 * '재생 목록 앞끝을 넘는가'(로컬 기록 되감기·'더 되감을 수 없습니다')도 영영 참이 되지 않았다. 페이지 지표가 재생 목록 창
 * (첫 조각 시작~엣지)을 보내므로 그 시작을 쓴다. 지표는 2초마다라 그사이 창이 밀린 만큼 1초 여유를 둔다.
 */
export function liveSeekWindow(video, metrics) {
  if (!video || !video.seekable || !video.seekable.length) return null;
  let start = video.seekable.start(0);
  const end = video.seekable.end(video.seekable.length - 1);
  const ms = metrics && metrics.seekableStart;
  const me = metrics && metrics.seekableEnd;
  if (Number.isFinite(ms) && Number.isFinite(me) && me > ms && ms > start && ms < end) start = Math.min(ms + 1, end);
  return { start, end };
}

export function createSeekRepeater(flash) {
  let timer = 0;
  let pending = null; // { target, seek }
  const flush = () => {
    clearTimeout(timer);
    timer = 0;
    const p = pending;
    pending = null;
    if (p) p.seek(p.target);
  };
  const cancel = () => { clearTimeout(timer); timer = 0; pending = null; };
  return {
    flush,
    cancel,
    get pendingTarget() { return pending ? pending.target : null; },
    /**
     * @param {HTMLVideoElement} video
     * @param {number} step 초(음수 = 뒤로)
     * @param {boolean} repeat 키 반복인가(KeyboardEvent.repeat)
     * @param {{ seek: (t: number) => void, live: () => void, metrics?: () => object|null }} to
     * @returns {object|null} seekPlan 결과(움직이지 않으면 null)
     */
    press(video, step, repeat, to) {
      const win = liveSeekWindow(video, to.metrics ? to.metrics() : null);
      if (!win) return null;
      const { start, end } = win;
      const base = pending ? pending.target : video.currentTime;
      const plan = seekPlan(base, step, start, end);
      if (plan === null) return null;
      if (plan.live) {
        cancel();
        to.live();
        flash('라이브');
        return plan;
      }
      const target = plan.target;
      if (plan.atLive || Math.abs(target - base) < 1) {
        flush();
        flash(step < 0 ? '더 되감을 수 없습니다' : '라이브 끝입니다');
        return plan;
      }
      const behind = Math.max(0, Math.round(end - target));
      flash(behind > 2 ? `라이브보다 ${behind}초 뒤` : '라이브');
      if (!repeat && !pending) { to.seek(target); return plan; }
      pending = { target, seek: to.seek };
      clearTimeout(timer);
      timer = setTimeout(flush, SEEK_REPEAT_MS);
      return plan;
    },
  };
}

export class ViewerExtras {
  /** @param {import('./viewer.js').Viewer} viewer */
  constructor(viewer, { isLoggedIn }) {
    this.viewer = viewer;
    this.isLoggedIn = isLoggedIn;
    const root = viewer.root;
    // 채팅 표시 모드 버튼
    const close = root.querySelector('#viewer-close');
    close.insertAdjacentHTML('beforebegin', `<button class="icon-btn" id="ctl-chatmode" title="채팅 표시 방식" aria-label="채팅 표시 방식">${ICON_CHAT}</button>`);
    this.modeButton = root.querySelector('#ctl-chatmode');
    this.modeButton.addEventListener('click', () => this.cycleMode());
    onChatPrefs(() => this.applyMode());
    this.applyMode();

    // 헤더 채널 레일
    this.rail = document.createElement('div');
    this.rail.className = 'viewer-rail';
    root.querySelector('.viewer-title').after(this.rail);
    this.rail.addEventListener('click', (e) => {
      const b = e.target.closest('[data-rail-channel]');
      if (b) {
        window.dispatchEvent(new CustomEvent('cview:play', { detail: { channelId: b.dataset.railChannel } }));
      } else if (e.target.closest('.rail-more')) {
        const route = this.isLoggedIn() ? 'following' : 'popular';
        if (AUX_WINDOW) api.trayControl({ kind: 'open-route', route, params: {} }).catch(() => {});
        else window.dispatchEvent(new CustomEvent('cview:navigate', { detail: { route } }));
      }
    });
    // 좁으면 들어가는 만큼만 보이고 나머지는 "+N" 으로 접는다.
    // 사이드바 접기·펼치기 동안엔 매 프레임 재지 않고(레일 항목을 다 펼쳐 재느라 프레임마다 레이아웃을 두 번 했다) 끝난 뒤 한 번.
    new ResizeObserver(() => {
      if (!document.documentElement.classList.contains('sidebar-animating')) this.fitRail();
    }).observe(this.rail.parentElement);
    window.addEventListener('cview:sidebar-settled', () => this.fitRail());

    // 오버레이 채팅의 위쪽 기준 — 머리줄 높이를 재서 CSS(--viewer-head-h)에 넘긴다(DZ-3). 전체 화면에선 머리줄이 숨어 0.
    const head = root.querySelector('.viewer-header');
    if (head) {
      const syncHead = () => root.style.setProperty('--viewer-head-h', `${head.offsetHeight}px`);
      // 첫 값은 ResizeObserver 첫 알림(레이아웃 뒤·페인트 전)이 넣는다 — 바로 offsetHeight 를 읽으면 시작 중 강제 레이아웃이 났다
      new ResizeObserver(syncHead).observe(head);
    }

    document.addEventListener('keydown', (e) => this.onKey(e));
  }

  // ── 채팅 표시 모드 (PLY-12) ────────────────

  get mode() {
    const m = chatPrefs().displayMode;
    return MODES.includes(m) ? m : 'side';
  }

  applyMode() {
    const root = this.viewer.root;
    const m = this.mode;
    for (const x of MODES) root.classList.toggle(`chat-mode-${x}`, x === m);
    const p = chatPrefs();
    root.style.setProperty('--overlay-w', `${Math.min(560, Math.max(240, Number(p.overlayWidth) || 320))}px`); // 기본 폭은 단독 무대(ml-watch)와 같게(DS-8)
    root.style.setProperty('--overlay-bg', String(Math.min(0.95, Math.max(0.1, Number(p.overlayBackgroundOpacity) || 0.5))));
    this.modeButton.title = `${MODE_LABEL[m]} — 눌러서 바꾸기`;
    this.modeButton.setAttribute('aria-label', `채팅 표시 방식 바꾸기 (지금: ${MODE_LABEL[m].replace('채팅: ', '')})`);
    this.modeButton.classList.toggle('active', m !== 'side');
  }

  cycleMode() {
    const next = MODES[(MODES.indexOf(this.mode) + 1) % MODES.length];
    updateChatPrefs({ displayMode: next });
    this.viewer.controls.flash(MODE_LABEL[next]);
  }

  // ── 헤더 채널 레일 (PLY-14) ────────────────

  async loadRail(currentId) {
    this.rail.innerHTML = '';
    let lives = [];
    try {
      lives = this.isLoggedIn() ? await api.followingLives(false) : await api.popularLives(20, false);
    } catch { return; }
    if (this.viewer.channelId !== currentId) return;
    const others = lives.filter((l) => l.channelId !== currentId).slice(0, 10);
    this.rail.innerHTML = others.map((l) => {
      const avatar = safeUrl(l.channelImageUrl);
      return `<button class="rail-item" data-rail-channel="${esc(l.channelId)}" title="${esc(l.channelName)} · ${esc(l.liveTitle || '')}" aria-label="${esc(l.channelName)} 방송으로 바꾸기">${avatar ? `<img class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : `<span class="avatar">${esc(Array.from(String(l.channelName || '').trim())[0] || '?')}</span>`}</button>`;
    }).join('') + '<button class="rail-more" hidden></button>';
    this.fitRail();
  }

  fitRail() {
    const items = [...this.rail.querySelectorAll('.rail-item')];
    const more = this.rail.querySelector('.rail-more');
    if (!more) return;
    // 한 번 재고 계산한다(예전엔 하나 숨길 때마다 scrollWidth 를 읽어 항목 수만큼 레이아웃을 다시 했다).
    for (const b of items) b.hidden = false;
    more.hidden = true;
    const top = this.rail.parentElement;
    const overflow = top.scrollWidth - top.clientWidth;
    if (overflow <= 0 || !items.length) return;
    const gap = parseFloat(getComputedStyle(this.rail).columnGap) || 6;
    const widths = items.map((b) => b.getBoundingClientRect().width + gap);
    const moreWidth = 44; // "+N" 알약 대략 폭(간격 포함)
    let freed = 0;
    let hiddenCount = 0;
    for (let i = items.length - 1; i >= 0 && freed < overflow + moreWidth; i--) {
      freed += widths[i];
      hiddenCount++;
    }
    for (let i = items.length - hiddenCount; i < items.length; i++) items[i].hidden = true;
    more.hidden = hiddenCount === items.length && freed < overflow + moreWidth; // 다 접어도 모자라면 '+N' 도 접는다 — 오른쪽 닫기가 무대 밖으로 밀렸다
    more.textContent = `+${hiddenCount}`;
    const loggedIn = this.isLoggedIn();
    more.title = loggedIn
      ? `팔로잉 라이브 ${hiddenCount}개 더 — 팔로잉 화면에서 보기`
      : `인기 라이브 ${hiddenCount}개 더 — 방송&클립에서 보기`;
    more.setAttribute('aria-label', more.title);
  }

  // ── 라이브 되감기 키 (PLY-03, 부분) ────────

  onKey(e) {
    const v = this.viewer;
    if (v.root.hidden || !v.isPlaying || e.metaKey || e.ctrlKey || e.altKey || keyBelongsToTarget(e)) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const video = v.controls.video;
    if (!video || !video.seekable || !video.seekable.length) return;
    e.preventDefault();
    const step = (e.shiftKey ? 60 : 10) * (e.key === 'ArrowLeft' ? -1 : 1);
    this.seeker ??= createSeekRepeater((text) => v.controls.flash(text));
    const to = {
      seek: (t) => v.player.call('seek', t),
      live: () => v.controls.toLiveEdge(),
      metrics: () => v.controls.lastMetrics,
    };
    // 재생 목록(hls.js 버퍼) 앞끝보다 더 뒤로 가려 하면 앱이 메모리에 담아 둔 기록(로컬 타임시프트)으로 되감는다.
    // 이미 기록을 재생 중이면 seekable 이 기록 전체라 앞끝에서는 앱이 기록의 가장 오래된 자리로 옮긴다(같은 길).
    if (step < 0 && this.beyondPlaylist(video, step)) {
      this.rewindBeyond(video, step, e.repeat, to);
      return;
    }
    this.seeker.press(video, step, e.repeat, to);
  }

  /** 이번 ← 가 재생 목록 앞끝(seekable 시작)을 넘는가. */
  beyondPlaylist(video, step) {
    const win = liveSeekWindow(video, this.viewer.controls.lastMetrics);
    if (!win) return false;
    const { start } = win;
    const base = this.seeker.pendingTarget ?? video.currentTime;
    return Number.isFinite(base) && base + step < start + 0.5;
  }

  /** 재생 목록보다 더 뒤로 — 앱(Rust)에 라이브 끝 기준 초를 넘긴다. 기록이 없으면 종전처럼 재생 목록 앞끝까지만. */
  async rewindBeyond(video, step, repeat, to) {
    if (this.rewinding) return; // 갈아타는 중에는 겹쳐 보내지 않는다(키 반복)
    const v = this.viewer;
    const end = video.seekable.end(video.seekable.length - 1);
    const base = this.seeker.pendingTarget ?? video.currentTime;
    const behind = Math.max(0, end - (base + step));
    this.seeker.cancel();
    this.rewinding = true;
    const channel = v.channelId;
    try {
      const r = await api.playerSeekRewind(behind);
      // 기다리는 사이 다른 방송을 열었으면 새 방송에 되감기 표시를 남기지 않는다
      if (v.channelId !== channel) return;
      if (r && r.localTimeshift) {
        v.localRewind = true;
        const shown = Math.round(Math.min(behind, r.windowSeconds || behind));
        v.controls.flash(`기록에서 라이브보다 ${shown}초 뒤`);
        return;
      }
    } catch {
      // 명령 실패 — 아래 종전 길로
    } finally {
      this.rewinding = false;
    }
    if (!v.root.hidden && video.seekable && video.seekable.length) this.seeker.press(video, step, repeat, to);
  }

  // ── 후원 알림 위치 조정 (PLY-16) ────────────

  /** 견본 알림을 띄운다 — 끌어 놓으면 그 자리가 저장된다(실제 알림도 바로 끌 수 있다). */
  startAlertPositioning() {
    this.viewer.alerts.preview();
  }
}
