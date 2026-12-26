// 홈 "방송 중인 팔로잉" — 미리보기 카드 예약·열기·닫기·내용 채우기·자리 잡기(LiveFollowingStrip 메서드 묶음).
//   2026-12-09 live-following.js 에서 옮겼다(내용 그대로). `this` 는 LiveFollowingStrip — live-following.js 가 mixMethods 로 붙인다.
import { esc, safeUrl, imageSrc, icons } from './dom.js';
import { uptimeText, viewerCountLabel } from './cards.js';
import { previewAttr } from './hover-preview.js';
import { verifiedBadge } from './verified-badge.js';
import { motionReduced } from './motion.js';
import { plusIcon, avatarHtml } from './live-following-parts.js';

export const peekMethods = {
  // ── 미리보기 카드 ───────────────────────────────

  /** @param {'hover'|'focus'} from 마우스 머묾인지 키보드 초점인지 — 스크롤 때 남길 예약을 가른다(onAway). */
  schedulePeek(key, delay, from) {
    clearTimeout(this.timers.show);
    this.pendingFrom = null;
    if (key !== this.peekDismissed) this.peekDismissed = null;
    if (this.peekDismissed === key) return;
    // 큰 칸은 썸네일·제목·단추를 이미 다 보여 준다(호버 미리보기 영상도 그 자리에서) — 작은 카드로 덮지 않는다
    if (this.items.get(key)?.classList.contains('is-feature')) { if (this.peekKey) this.hidePeek(); return; }
    this.pendingFrom = from;
    this.timers.show = setTimeout(() => { this.pendingFrom = null; this.showPeek(key, from); }, delay);
  },

  showPeek(key, from) {
    const li = this.items.get(key);
    if (!li || li.hidden || !li.isConnected || !this.byId.has(key)) return;
    // 마우스 예약은 그 칸이 아직 포인터 아래일 때만 — 기다리는 동안 스크롤로 칸이 밀려났으면 뜨지 않는다. :hover 는 WebKit 에서 스크롤이
    // 멈추고 약 100ms 뒤(가짜 mousemove)에야 바뀌어, 그 사이 시간이 되면 밀려난 칸의 카드가 떴다 — 마지막 포인터 자리를 지금 배치에 맞춰 본다.
    if (from === 'hover') {
      const at = Number.isFinite(this.ptrX) ? document.elementFromPoint(this.ptrX, this.ptrY) : null;
      if (!at || !li.contains(at)) return;
    }
    clearTimeout(this.timers.hide);
    const fresh = this.peek.hidden;
    const sideBefore = this.peek.dataset.side;
    // 처음 열 때만 떠오른다(옆 칸으로 옮길 땐 자리만 바꾼다) — 시작 모습(on 없음)은 자리 재기(place) 전에 둔다. 재기가 그 모습으로
    // 스타일을 맞추므로 떠오르기용으로 너비를 한 번 더 읽지 않아도 된다(예전엔 위치를 쓴 뒤 offsetWidth 를 또 읽었다, 39차 R08).
    if (fresh) this.peek.classList.remove('on');
    this.fillPeek(key);
    this.peek.hidden = false;
    this.place(li);
    if (fresh) {
      // 위·아래 방향이 바뀌었으면 그 방향의 시작 자리를 그려 두어야 떠오르는 방향이 맞다 — 그때만(모션 절약이면 전환이 없어 생략)
      if (this.peek.dataset.side !== sideBefore && !motionReduced()) void this.peek.offsetWidth;
      document.addEventListener('pointerdown', this.onAway, true);
      document.addEventListener('keydown', this.onEscDoc, true);
      document.addEventListener('scroll', this.onAway, { capture: true, passive: true });
      window.addEventListener('resize', this.onAway);
      window.addEventListener('blur', this.onAway);
    }
    this.peek.classList.add('on');
    for (const x of this.grid.querySelectorAll('.lf-item.peeking')) x.classList.remove('peeking');
    li.classList.add('peeking');
  },

  /** @param {{ keepPending?: boolean }} [opts] keepPending — 다른 칸의 열기 예약은 그대로 둔다(키보드 초점 이동이 일으킨 스크롤로 닫을 때). */
  hidePeek({ keepPending = false } = {}) {
    if (!keepPending) { clearTimeout(this.timers.show); this.pendingFrom = null; }
    clearTimeout(this.timers.hide);
    if (!this.peekKey && this.peek.hidden) return;
    this.peekKey = null;
    this.peek.hidden = true;
    this.peek.classList.remove('on');
    this.peek.innerHTML = ''; // 영상 미리보기(hover-preview)는 자리가 문서에서 빠지면 스스로 정리한다
    // 닫힌 카드는 채널 카드가 아니다 — 카드 위임·우클릭 메뉴가 찾지 않게 채널 표지를 뗀다
    delete this.peek.dataset.channelId;
    delete this.peek.dataset.channelName;
    delete this.peek.dataset.channelImage;
    for (const x of this.grid.querySelectorAll('.lf-item.peeking')) x.classList.remove('peeking');
    document.removeEventListener('pointerdown', this.onAway, true);
    document.removeEventListener('keydown', this.onEscDoc, true);
    document.removeEventListener('scroll', this.onAway, { capture: true });
    window.removeEventListener('resize', this.onAway);
    window.removeEventListener('blur', this.onAway);
  },

  /** 카드 내용 — 갱신 때(keepMedia)는 썸네일 칸을 그대로 두어 영상 미리보기가 끊기지 않게 글자만 고친다. */
  fillPeek(key, { keepMedia = false } = {}) {
    const l = this.byId.get(key);
    if (!l) return;
    const p = this.peek;
    p.dataset.channelId = l.channelId;
    p.dataset.channelName = l.channelName || '';
    p.dataset.channelImage = safeUrl(l.channelImageUrl);
    const thumb = safeUrl(l.thumbnailUrl);
    const up = uptimeText(l.openDate);
    const badges = `<span class="badge-live">LIVE</span>${l.adult ? '<span class="badge-adult">19</span>' : ''}<span class="badge-viewers"><i class="dot"></i>${esc(l.viewerCountText || viewerCountLabel(l.viewerCount || 0))}명</span>${up ? `<span class="badge-uptime">${esc(up)}</span>` : ''}`;
    const body = `<p class="lf-peek-title">${esc(l.liveTitle || '제목 없음')}</p>`
      + `<p class="lf-peek-meta">${avatarHtml(l.channelImageUrl).replace('class="avatar"', 'class="avatar xs"')}<span class="lf-peek-ch ellipsis">${esc(l.channelName || '')}</span>${verifiedBadge(l, 'sm')}${l.categoryName ? `<span class="lf-peek-cat ellipsis">${esc(l.categoryName)}</span>` : ''}</p>`
      + '<div class="lf-peek-actions">'
      + `<button type="button" class="btn primary lf-peek-play" tabindex="-1">${icons.play}시청하기</button>`
      + `<button type="button" class="btn lf-peek-ml" data-ml-add tabindex="-1">${plusIcon}멀티라이브</button>`
      + '<button type="button" class="btn ghost lf-peek-info" data-open-channel tabindex="-1">채널 정보</button>'
      + '</div>';
    const media = p.querySelector('.lf-peek-media');
    if (keepMedia && media && this.peekKey === key && media.dataset.thumb === thumb) {
      for (const b of media.querySelectorAll('.badge-live, .badge-adult, .badge-viewers, .badge-uptime')) b.remove();
      media.insertAdjacentHTML('beforeend', badges);
      p.querySelector('.lf-peek-body').innerHTML = body;
    } else {
      p.innerHTML = `<div class="lf-peek-media" data-thumb="${esc(thumb)}"${l.adult ? '' : previewAttr('live', l.channelId)}>`
        + `${thumb ? `<img src="${esc(imageSrc(thumb, 'live'))}" alt="" decoding="async" referrerpolicy="no-referrer">` : `<span class="lf-peek-noimg">${avatarHtml(l.channelImageUrl)}</span>`}`
        + `${badges}</div><div class="lf-peek-body">${body}</div>`;
    }
    this.peekKey = key;
  },

  /** 칸 아래(자리가 없으면 위)에, 구역 밖으로 나가지 않게. */
  place(li) {
    const p = this.peek;
    const sec = this.el.getBoundingClientRect();
    const r = li.getBoundingClientRect();
    const w = p.offsetWidth;
    const h = p.offsetHeight;
    const left = Math.max(0, Math.min(r.left - sec.left + r.width / 2 - w / 2, sec.width - w));
    const gap = 8;
    const below = r.bottom + gap + h <= window.innerHeight || r.top - gap - h < 0;
    p.style.left = `${Math.round(left)}px`;
    p.style.top = `${Math.round(below ? r.bottom - sec.top + gap : r.top - sec.top - gap - h)}px`;
    p.dataset.side = below ? 'below' : 'above';
  },
};
