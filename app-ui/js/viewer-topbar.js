// 예전 시청 화면(#viewer — 보조 플레이어 창·라이브 칸이 가득 찼을 때)의 위쪽 막대 동작 묶음.
// 라이브 단독 보기(ml-watch.js) 상단 바와 같은 짜임으로 맞춘다:
//   [채널 정보·지표·화질/지연 배지] [바로 전환 레일] … [채널: 팔로우·즐겨찾기·링크] | [보기: 채팅 표시·새 창] [⋯] [×]
// ⋯ 메뉴 — 채널(채널 정보·치지직에서 열기·멀티라이브에 추가) / 방송(북마크·스크린샷·다시 연결) / 보기(PiP·영상+채팅 전체 화면).
// 좁은 무대(@container vstage, 640px 이하)에서는 채널·보기 묶음이 ⋯ 로 접힌다(CSS).
// 응원·채널 묶음 마크업, ⋯ 항목 순서, 팔로우·즐겨찾기·응원 동작, 화질 배지, 단축키 표시는 라이브 단독 보기와 같이
// watch-actions.js 를 쓴다 — 여기는 data-vt·vt-* 마크업과 이 화면의 동작(viewer.controls·extras)만 잇는다.
import { esc, fitPopover, hideWithExit, toast } from './dom.js';
import { cycleSleep, sleepLabel, onSleepChange, sleepRemaining } from './sleep-timer.js';
import { kbd } from './platform.js';
import { onShortcuts } from './shortcuts.js';
import { bindMenuKeys, focusFirstMenuItem } from './ml-pane-controls.js';
import { qualityBadgeLabel } from './viewer-controls.js';
import { WATCH_ICON as ICON, WatchChannelActions, supportChannelGroupsHtml, watchMenuItemsHtml, applyMenuKeyHints, syncQualityBadge } from './watch-actions.js';

export class ViewerTopBar {
  /**
   * @param {import('./viewer.js').Viewer} viewer
   * @param {{ isLoggedIn: () => boolean, onAddMulti?: ((channelId: string) => void) | null, onPopout?: (() => void) | null }} opts
   */
  constructor(viewer, { isLoggedIn, onAddMulti = null, onPopout = null }) {
    this.viewer = viewer;
    this.isLoggedIn = isLoggedIn;
    this.onAddMulti = onAddMulti;
    this.onPopout = onPopout;
    // 팔로우·즐겨찾기·링크·응원 — 대상은 지금 연 채널(viewer.live), 응원 센터는 멀티라이브 수신자 전환 없이(watch-actions.js)
    this.actions = new WatchChannelActions({
      target: () => ({ channelId: viewer.channelId, channelName: viewer.live?.channelName, imageUrl: viewer.live?.channelImageUrl, liveTitle: viewer.live?.liveTitle }),
      isLoggedIn,
      onChange: () => this.renderSocial(),
    });
    const root = viewer.root;
    this.stage = root.querySelector('.player-stage');
    const top = root.querySelector('.stage-top');
    const close = root.querySelector('#viewer-close');
    const chatMode = root.querySelector('#ctl-chatmode');
    // 채팅 표시 방식(viewer-extras.js)은 '보기' 묶음으로 옮긴다.
    close.insertAdjacentHTML('beforebegin', `${supportChannelGroupsHtml({ attr: 'data-vt', cls: 'vt', iconBtn: 'icon-btn', supportSep: ' vt-support-sep' })}
      <span class="vt-sep" aria-hidden="true"></span>
      <div class="vt-group vt-view" role="group" aria-label="보기"></div>
      <button class="icon-btn" data-vt="more" id="viewer-more" title="더 보기" aria-label="더 보기" aria-haspopup="menu" aria-expanded="false" aria-controls="viewer-more-menu">${ICON.more}</button>`);
    const view = top.querySelector('.vt-view');
    if (chatMode) view.append(chatMode);
    if (onPopout) view.insertAdjacentHTML('beforeend', `<button class="icon-btn" data-vt="popout" title="${kbd('새 창으로 분리 (⌘N)')}" aria-label="새 창으로 분리">${ICON.popout}</button>`);
    this.moreButton = top.querySelector('[data-vt="more"]');

    // 지표 줄 끝의 화질·지연 배지 — 누르면 아래 막대의 화질 메뉴.
    this.badge = document.createElement('button');
    this.badge.className = 'vt-q-badge';
    this.badge.hidden = true;
    this.badge.setAttribute('aria-haspopup', 'menu');
    this.badge.setAttribute('aria-controls', 'ctl-quality-menu');
    this.badge.innerHTML = '<span class="vt-q-res"></span><span class="vt-q-lat"></span>';
    this.badge.setAttribute('aria-expanded', 'false');
    this.badge.addEventListener('click', (e) => { e.stopPropagation(); viewer.controls.toggleQualityMenu(this.badge); });

    // ⋯ 메뉴 — stage-top 은 overflow:hidden 이라 무대(.player-stage)에 둔다.
    this.menu = document.createElement('div');
    this.menu.className = 'vt-menu';
    this.menu.id = 'viewer-more-menu';
    this.menu.setAttribute('role', 'menu');
    this.menu.setAttribute('aria-label', '더 보기');
    this.menu.hidden = true;
    this.menu.tabIndex = -1; // 마우스로 열 때 메뉴 자체가 초점을 받아 ↑↓·Space 가 뒤 방송으로 새지 않게
    const item = (vt, icon, label, { narrow, key, attrs }) => `<button class="vt-item${narrow ? ' vt-narrow' : ''}" role="menuitem" data-vt="${vt}"${attrs}>${icon}<span>${esc(label)}</span>${key ? `<kbd class="vt-key" data-key-of="${key}"></kbd>` : ''}</button>`;
    this.menu.innerHTML = watchMenuItemsHtml({
      item,
      label: (text) => `<div class="vt-label" aria-hidden="true">${text}</div>`,
      sep: '<div class="vt-sep-line"></div>',
      attrs: { subscribe: ' data-fold="mid"', sleep: ' title="누를 때마다 15·30·60·90분 · 끄기 — 지나면 재생을 멈춥니다"' },
      multi: Boolean(onAddMulti), popout: Boolean(onPopout), stats: true, sleepText: sleepLabel(),
    });
    this.stage.append(this.menu);
    bindMenuKeys(this.menu);
    // 앱 전체 Esc(app.js escapeTaken)가 메뉴를 바로 숨겨도 단추의 펼침 상태가 따라오게.
    new MutationObserver(() => { if (this.menu.hidden) this.moreButton.setAttribute('aria-expanded', 'false'); })
      .observe(this.menu, { attributes: true, attributeFilter: ['hidden'] });

    root.addEventListener('click', (e) => this.onClick(e));
    document.addEventListener('pointerdown', (e) => {
      if (!this.menu.hidden && !this.menu.contains(e.target) && !this.moreButton.contains(e.target)) this.closeMenu();
    });
    this.menu.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.closeMenu(true); } else if (e.key === 'Tab') this.closeMenu();
    });
    window.addEventListener('resize', () => fitPopover(this.menu, this.stage));
    // 자동 종료(30차) — 예전 시청 화면엔 단추가 없어 라이브 단독 보기 ⋯ 에서만 켤 수 있었다(울리면 이 화면도 멈춘다). 글자는 바뀔 때와
    // 메뉴를 열 때 맞춘다(열려 있는 동안은 30초마다).
    onSleepChange(() => this.syncSleep());
    // [55차 A] 잠자기·최소화에서 돌아오면 열린 메뉴의 남은 시간을 바로 맞춘다 — 30초 주기를 기다리는 동안 옛 값이 보였다.
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !this.menu.hidden) this.syncSleep(); });
    this.sleepTick = 0;
    onShortcuts(() => this.applyShortcutHints());
    this.applyShortcutHints();
    // 팔로우 단추·배지가 늦게 나타나도(캐시가 비어 늦게 온 팔로우 상태, 시청 중 로그인) 레일 접기를 다시 잰다 —
    // stage-top 은 overflow:hidden 이라 제 폭이 그대로여서 viewer-extras 의 ResizeObserver 가 울리지 않고, 오른쪽 ⋯·× 가 밖으로 밀렸다.
    this.refit = new ResizeObserver(() => this.viewer.extras?.fitRail());
    for (const g of top.querySelectorAll('.vt-group')) this.refit.observe(g);
    this.refit.observe(this.badge);
  }

  /** 헤더를 다시 그린 뒤(viewer.renderMeta) 지표 줄 끝에 배지를 다시 붙인다. */
  attachBadge() {
    const stats = this.viewer.header.querySelector('.meta-stats');
    if (!stats || this.badge.parentElement === stats) return;
    // 칩 묶음(.meta-chips, display: contents)의 형제 — 자리는 CSS order 로 경과 뒤·누적 앞(넘치면 누적이 먼저 빠진다).
    stats.append(this.badge);
  }

  /** 화질·지연 — 플레이어 지표가 올 때마다(viewer-controls renderStatus). 바뀔 때만 쓴다. */
  syncBadge(values = {}) {
    this.attachBadge();
    syncQualityBadge(this.badge, values, { prefix: 'vt-q', menu: '화질 메뉴', describe: qualityBadgeLabel });
  }

  async load(channelId) {
    this.badge.dataset.key = '';
    this.syncBadge();
    await this.actions.load(channelId);
  }

  renderSocial() {
    this.actions.render(this.viewer.root, { attr: 'data-vt', menuItem: 'vt-item', label: '.vt-label', icon: '.vt-ico' });
  }

  applyShortcutHints() {
    applyMenuKeyHints(this.menu.querySelectorAll('[data-key-of]'));
  }

  get isOpen() { return !this.menu.hidden; }

  /** ⋯ '자동 종료' 글자 — '자동 종료' 또는 '자동 종료 · 23분 남음'(켜져 있으면 .on). */
  syncSleep() {
    const b = this.menu.querySelector('[data-vt="sleep"]');
    if (!b) return;
    const text = sleepLabel();
    const span = b.querySelector('span');
    if (span.textContent !== text) span.textContent = text;
    b.classList.toggle('on', sleepRemaining() > 0);
  }

  /** ⋯ 'PiP' 글자 — 지금 PiP 면 'PiP 끄기'(예전엔 늘 'PiP' 라 켜졌는지 알 수 없었다). */
  syncPip() {
    const b = this.menu.querySelector('[data-vt="pip"]');
    const v = this.viewer.controls?.video;
    if (!b || !v) return;
    let on = false;
    try { on = v.webkitPresentationMode === 'picture-in-picture' || v.ownerDocument.pictureInPictureElement === v; } catch { /* 무시 */ }
    const span = b.querySelector('span');
    const text = on ? 'PiP 끄기' : 'PiP';
    if (span.textContent !== text) span.textContent = text;
  }

  /** [64차] ⋯ 켜고 끄는 항목 글자 — '영상+채팅 전체 화면'은 그 전체 화면 중이면 '전체 화면 끝내기'(아래 막대 단추는 이미 바뀌는데
   *  메뉴만 '들어가기'로 남았다), '재생 정보'는 칸이 열려 있으면 '재생 정보 닫기'. */
  syncFullchat() {
    const b = this.menu.querySelector('[data-vt="fullchat"]');
    if (!b) return;
    const span = b.querySelector('span');
    const text = document.fullscreenElement === this.viewer.root ? '전체 화면 끝내기' : '영상+채팅 전체 화면';
    if (span.textContent !== text) span.textContent = text;
    // '재생 정보'도 켜고 끄는 항목 — 칸이 열려 있으면 '재생 정보 닫기'(PiP 끄기와 같게). 예전엔 열린 칸을 '재생 정보'가 닫았다.
    const st = this.menu.querySelector('[data-vt="stats"] > span');
    const stText = this.viewer.controls?.statsPanel?.isOpen ? '재생 정보 닫기' : '재생 정보';
    if (st && st.textContent !== stText) st.textContent = stText;
  }

  toggleMenu() {
    if (this.isOpen) { this.closeMenu(true); return; }
    this.viewer.panel?.cancelPending(); // 응답을 기다리던 ⚙ 열기도 거둔다(38차 D03)
    this.viewer.controls.closeQualityMenu();
    if (this.viewer.panel && !this.viewer.panel.el.hidden) hideWithExit(this.viewer.panel.el); // 플레이어 설정 패널과 겹치지 않게
    this.syncSleep();
    this.syncPip();
    this.syncFullchat();
    this.menu.hidden = false;
    this.moreButton.setAttribute('aria-expanded', 'true');
    clearInterval(this.sleepTick);
    this.sleepTick = setInterval(() => { if (this.menu.hidden) { clearInterval(this.sleepTick); this.sleepTick = 0; } else if (sleepRemaining()) this.syncSleep(); }, 30 * 1000);
    fitPopover(this.menu, this.stage);
    if (this.moreButton.matches(':focus-visible')) focusFirstMenuItem(this.menu);
    // 마우스로 열면 초점이 메뉴 밖(body·⋯ 단추)이라 ↓ 가 볼륨을, Space 가 재생을 바꿨다 — 메뉴로 옮겨 두면 ↓ 는 첫 항목으로 간다
    else this.menu.focus({ preventScroll: true });
    this.viewer.controls.wake?.();
  }

  closeMenu(refocus = false) {
    if (this.menu.hidden) return;
    const inside = this.menu.contains(document.activeElement);
    hideWithExit(this.menu);
    this.moreButton.setAttribute('aria-expanded', 'false');
    if (refocus || inside) this.moreButton.focus({ preventScroll: true });
  }

  onClick(e) {
    const b = e.target.closest('[data-vt]');
    if (!b) return;
    const v = this.viewer;
    const id = v.channelId;
    const act = b.dataset.vt;
    if (act === 'more') { e.stopPropagation(); this.toggleMenu(); return; }
    if (act === 'sleep') {
      // 메뉴는 연 채로 — 누를 때마다 다음 시간으로 넘어간다(라이브 단독 보기와 같다).
      e.stopPropagation();
      const m = cycleSleep();
      if (m) toast(`${m}분 뒤 재생을 멈춥니다`, 1800);
      return;
    }
    if (b.closest('.vt-menu')) this.closeMenu();
    if (!id || this.actions.run(act, b)) return; // 팔로우·즐겨찾기·링크·치지직·응원(watch-actions.js)
    switch (act) {
      case 'channel': window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: id } })); break;
      case 'multi': this.onAddMulti?.(id); break;
      case 'popout': this.onPopout?.(); break;
      case 'bookmark': v.controls.bookmark(); break;
      case 'shot': v.controls.screenshot(); break;
      case 'retry': v.open(id, v.lastSettings); break;
      case 'chatmode': v.extras.cycleMode(); break;
      case 'pip': v.controls.togglePip(); break;
      case 'fullchat': v.controls.fullscreen(true); break;
      case 'stats': v.controls.toggleStats(); break;
      default: break;
    }
  }
}
