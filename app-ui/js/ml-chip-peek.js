// 라이브 머리줄 채널 칩 미리보기 말풍선 — 칩에 마우스를 잠시 올리면 칩 아래로 말풍선이 열려 그 채널의
// 썸네일·제목·시청자를 보여 주고, 곧이어 소리 없는 영상 미리보기(hover-preview.js previewInto)를 깐다.
//
// - 지연: 처음엔 OPEN_MS 머물러야 열린다. 열린 채로 옆 칩으로 옮기면 바로 바뀐다(훑어보기).
// - 지금 보는 칩(active)은 이미 무대에 있으니 열지 않는다.
// - 닫기: 칩 줄을 벗어나면(말풍선 위로 옮겨도 닫는다 — 영상을 가리는 일이 없게), 누르면, 칩 줄을 넘기면,
//   칩 줄이 다시 그려지거나 숨으면, 창이 가려지면.
// - 말풍선은 body 에 position: fixed — 칩 줄이 가로로 넘기는(overflow) 칸이라 그 안에 두면 잘린다.
import { esc, safeUrl, imageSrc } from './dom.js';
import { previewInto, closePreviewIn } from './hover-preview.js';
import { verifiedBadge } from './verified-badge.js';
import { motionReduced } from './motion.js';

const OPEN_MS = 350;
const CLOSE_MS = 90; // 칩 사이 틈(2px)을 지나는 동안 닫혔다 열리며 깜박이지 않게
// (감사 0556-P03) 열린 말풍선을 옆 칩으로 훑을 때 영상 미리보기는 이만큼 머문 칩에만 — 칩을 지날 때마다 재생 정보 요청·디코드가 섰다.
const SWEEP_VIDEO_MS = 300;
const WIDTH = 288;
const MARGIN = 8;

const VIEWERS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';

export class ChipPeek {
  /**
   * @param {HTMLElement} picker 칩 줄(.ml-watch-picker)
   * @param {(sessionId: string) => any} sessionOf 칩의 세션(MultiLivePaneDto)
   */
  constructor(picker, sessionOf) {
    this.picker = picker;
    this.sessionOf = sessionOf;
    this.chip = null; // 말풍선이 가리키는 칩(열렸거나 열 예정)
    this.openTimer = 0;
    this.closeTimer = 0;
    this.videoTimer = 0;
    this.el = document.createElement('div');
    this.el.className = 'ml-peek';
    this.el.setAttribute('role', 'tooltip');
    this.el.id = 'ml-peek';
    this.el.hidden = true;
    document.body.append(this.el);

    picker.addEventListener('pointerover', (e) => {
      if (e.pointerType === 'touch') return;
      // [55차 C] 창이 초점을 잃은 동안(다른 앱 사용 중)의 포인터는 말풍선을 열지 않는다 — blur 로 닫은 말풍선이 다시 떴다(감사 1406-STATES03).
      if (document.hidden || !document.hasFocus()) return;
      const chip = e.target instanceof Element ? e.target.closest('.ml-watch-chip') : null;
      if (chip) this.hover(chip);
    });
    picker.addEventListener('pointerout', (e) => {
      const to = e.relatedTarget;
      if (to instanceof Node && this.chip && this.chip.contains(to)) return;
      // [55차 C] 떠난 칩의 영상 미리보기 예약은 바로 걷는다 — 닫기 유예(90ms)보다 먼저 울려 떠난 칩의 재생 정보를 받으러 갔다(감사 1159-P02).
      clearTimeout(this.videoTimer);
      this.videoTimer = 0;
      this.scheduleClose();
    });
    // 키보드로 칩에 오면 바로 보여 준다 — 썸네일·제목만(41차 M-26). 예전엔 Tab 으로 칩을 훑기만 해도 칩마다 라이브 영상
    // 미리보기(재생 정보 요청·디코드)가 시작됐다. 영상은 마우스를 올렸을 때만.
    picker.addEventListener('focusin', (e) => {
      const chip = e.target instanceof Element ? e.target.closest('.ml-watch-chip') : null;
      if (chip && chip.matches(':focus-visible')) this.hover(chip, 0, false);
    });
    picker.addEventListener('focusout', () => this.scheduleClose());
    // Esc 는 떠 있는 말풍선만 닫는다(WCAG 1.4.13) — 예전엔 말풍선은 남고 app.js 가 단독 보기 전체를 닫았다.
    // defaultPrevented 면 app.js escapeTaken 이 시청 화면을 닫지 않는다.
    // [54차 C] 문서에서(캡처) 받는다 — 마우스로 띄운 말풍선은 키보드 초점이 칩 줄 밖(재생 단추 등)에 있어, 칩 줄에 단 처리기가
    //   불리지 않고 Esc 가 단독 보기를 닫았다.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || this.el.hidden || e.defaultPrevented) return;
      e.preventDefault();
      this.close();
    }, true);
    picker.addEventListener('pointerdown', () => this.close(), true);
    picker.addEventListener('scroll', () => this.close(), { passive: true });
    window.addEventListener('blur', () => this.close());
    window.addEventListener('resize', () => this.close());
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.close(); });
  }

  hover(chip, delay = OPEN_MS, video = true) {
    clearTimeout(this.closeTimer);
    // 같은 칩이라도 열리기 전에 떠났다 다시 오면(열기 예약이 걷힘) 다시 예약한다 — 예전엔 같은 칩이라 그냥 돌아가 말풍선이
    // 열리지 않았다(40차 T-D39).
    // [42차 C-0125-06] 마우스 예약(350ms)을 기다리는 칩에 키보드 초점(지연 0)이 오면 예약을 걷고 바로 연다(영상 없이) — 예전엔 예약이
    //   있다는 이유로 돌아가 초점을 받고도 350ms 뒤에야, 그것도 영상 미리보기와 함께 열렸다.
    if (chip === this.chip && (!this.el.hidden || (this.openTimer && delay !== 0))) {
      // 키보드로 연(영상 없는) 말풍선에 마우스가 오면 그때 영상 미리보기를 깐다(훑어보기 지연 중이면 그 예약에 맡긴다).
      if (video && !this.el.hidden && !this.video && !this.videoTimer) this.startVideo();
      return;
    }
    clearTimeout(this.videoTimer); // (감사 0556-P03) 다른 칩으로 — 앞 칩의 미리보기 예약은 걷는다
    this.videoTimer = 0;
    this.wantVideo = video;
    clearTimeout(this.openTimer);
    this.openTimer = 0;
    if (chip.classList.contains('active')) { this.close(); return; }
    if (this.chip) this.chip.removeAttribute('aria-describedby');
    this.chip = chip;
    // 이미 열려 있으면 훑어보기 — 기다리지 않고 옮긴다.
    if (!this.el.hidden || delay === 0) this.show(chip, video);
    else this.openTimer = setTimeout(() => { this.openTimer = 0; this.show(chip, this.wantVideo); }, delay);
  }

  scheduleClose() {
    clearTimeout(this.openTimer);
    this.openTimer = 0;
    clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => this.close(), CLOSE_MS);
  }

  show(chip, video = true) {
    if (document.querySelector('.ctx-menu')) { this.close(); return; }
    const s = chip.isConnected && this.picker.offsetParent !== null ? this.sessionOf(chip.dataset.sessionId) : null;
    if (!s) { this.close(); return; }
    const thumb = safeUrl(s.thumbnailUrl);
    const avatar = safeUrl(s.profileImageUrl);
    const name = s.channelName || s.channelId;
    const title = s.liveTitle || '';
    // 끝난 방송은 LIVE 대신 '방송 종료' — 예전엔 상태와 관계없이 LIVE 였다(감사 UX-M08)
    const ended = Boolean(s.state && s.state.kind === 'offline');
    const endedText = s.resumeHeld ? '이어 보기 대기' : '방송 종료';
    // 열린 말풍선을 다른 칩으로 옮기면 앞 칩의 미리보기를 먼저 닫는다(끝난 방송 칩은 새로 열지 않아 앞 영상이 남지 않게).
    const prevThumb = this.thumbEl || this.el.querySelector('.ml-peek-thumb');
    if (prevThumb) closePreviewIn(prevThumb);
    const viewers = s.viewerCountText ? `<span class="ml-peek-viewers">${VIEWERS_ICON}${esc(s.viewerCountText)}명</span>` : '';
    this.el.innerHTML = `
      <div class="ml-peek-thumb">
        ${thumb ? `<img src="${esc(imageSrc(thumb, 'live-thumb'))}" alt="" referrerpolicy="no-referrer">` : `<div class="ml-peek-blank">${avatar ? `<img src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : ''}</div>`}
        <div class="ml-peek-badges">${ended ? `<span class="ml-peek-live ended">${endedText}</span>` : `<span class="ml-peek-live">LIVE</span>${viewers}`}</div>
      </div>
      <div class="ml-peek-body">
        <div class="ml-peek-title">${esc(title || name)}</div>
        <div class="ml-peek-name">${avatar ? `<img src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : ''}<span class="ellipsis">${esc(name)}</span>${verifiedBadge(s.verifiedBadge, 'sm')}<em>선택해서 이 방송 보기</em></div>
      </div>`;
    this.thumbEl = this.el.querySelector('.ml-peek-thumb');
    chip.setAttribute('aria-describedby', this.el.id);
    const wasHidden = this.el.hidden;
    this.el.hidden = false;
    this.place(chip);
    if (wasHidden) {
      // 처음 열 때만 떠오르는 움직임 — 옆 칩으로 옮길 때는 자리만 미끄러진다. 모션 줄이기면 다시 걸기용 강제 레이아웃도 없이.
      this.el.classList.remove('in');
      if (!motionReduced()) {
        void this.el.offsetWidth;
        this.el.classList.add('in');
      }
    }
    // 끝난 방송은 영상 미리보기를 열지 않는다 — 예전엔 끝난 채널의 라이브 재생 정보·재생 목록을 받으러 가(실패할 요청)
    // 말풍선을 열 때마다 헛 요청이 나갔다. 썸네일·'방송 종료' 표시만 둔다.
    this.video = false;
    this.ended = ended;
    this.channelId = s.channelId;
    clearTimeout(this.videoTimer);
    this.videoTimer = 0;
    // (감사 0556-P03) 처음 열 때는 바로, 열린 채 옆 칩으로 옮겼으면 그 칩에 잠시 머문 뒤에만 영상을 깐다.
    if (video && wasHidden) this.startVideo();
    else if (video) this.videoTimer = setTimeout(() => { this.videoTimer = 0; if (this.chip === chip) this.startVideo(); }, SWEEP_VIDEO_MS);
  }

  /** 말풍선 썸네일 위에 소리 없는 라이브 미리보기를 깐다(끝난 방송은 빼고). */
  startVideo() {
    if (this.ended || this.el.hidden || !this.channelId) return;
    const thumb = this.thumbEl;
    if (!thumb) return;
    this.video = true;
    previewInto(thumb, 'live', this.channelId);
  }

  /** 칩 바로 아래 가운데 — 창 밖으로 나가면 안쪽으로 밀고, 꼬리는 칩 가운데를 계속 가리킨다. */
  place(chip) {
    const r = chip.getBoundingClientRect();
    const w = Math.min(WIDTH, window.innerWidth - MARGIN * 2);
    const mid = r.left + r.width / 2;
    const left = Math.max(MARGIN, Math.min(mid - w / 2, window.innerWidth - MARGIN - w));
    this.el.style.width = `${w}px`;
    // [42차 C-0100-03] 가로 자리는 translate 로 — left 전환은 옆 칩으로 훑는 160ms 동안 프레임마다 고정 상자(영상 미리보기 포함)를
    //   다시 배치했다. left 는 0 에 두고(multilive.css), 꼬리도 --tail-x 를 translate 로 옮겨 둘 다 합성만 한다.
    this.el.style.translate = `${Math.round(left)}px 0`;
    const top = Math.round(r.bottom + 10);
    this.el.style.top = `${top}px`;
    const availH = window.innerHeight - top - MARGIN;
    this.el.style.maxHeight = availH > 120 ? `${availH}px` : '';
    this.el.style.setProperty('--tail-x', `${Math.round(Math.max(18, Math.min(w - 18, mid - left)))}px`);
  }

  close() {
    clearTimeout(this.openTimer);
    clearTimeout(this.closeTimer);
    clearTimeout(this.videoTimer);
    this.videoTimer = 0;
    const thumb = this.thumbEl || this.el.querySelector('.ml-peek-thumb');
    if (thumb) closePreviewIn(thumb);
    this.thumbEl = null;
    if (this.chip) this.chip.removeAttribute('aria-describedby');
    this.chip = null;
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.el.classList.remove('in');
    this.el.innerHTML = '';
  }
}
