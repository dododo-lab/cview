// 시청 화면 컨트롤 — 화질 메뉴(열고 닫기·'자동 · 지금 N p'·그리기·고르기).
// 예전엔 ViewerControls(viewer-controls.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 ViewerControls 다 — viewer-controls.js 가 `mixMethods(ViewerControls, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { esc, hideWithExit } from './dom.js';
import { codecTagHtml, USER_AUTO_LEVEL_CMD, manualLevelCmd } from './viewer-controls-util.js';

export const qualityMethods = {
  /** 화질 메뉴 — opener 는 누른 단추(아래 막대 화질 단추 또는 위 막대 화질·지연 배지). 닫으면 그 단추로 초점을 돌려준다. */
  toggleQualityMenu(opener = null) {
    if (!this.qualityMenu.hidden) {
      this.closeQualityMenu(true);
      return;
    }
    this.qualityOpener = opener;
    this.viewer.panel?.cancelPending(); // 응답을 기다리던 ⚙ 열기도 거둔다 — 화질 메뉴를 열었다 닫은 뒤 늦게 열리지 않게(38차 D03)
    this.viewer.topbar?.closeMenu();
    if (this.viewer.panel && !this.viewer.panel.el.hidden) hideWithExit(this.viewer.panel.el); // 플레이어 설정 패널과 겹치지 않게
    this.viewer.player.call('getLevels');
    this.renderQualityMenu();
    this.qualityMenu.hidden = false;
    (this.qualityOpener || this.qualityButton).setAttribute('aria-expanded', 'true');
    // 열면 고른 항목(없으면 첫 항목)으로 초점(L-7).
    const first = this.qualityMenu.querySelector('[aria-checked="true"]') || this.qualityMenu.querySelector('[role="menuitemradio"]');
    first?.focus();
  },

  /** 화질 메뉴 닫기 — refocus 면 연 버튼으로 초점을 돌려준다(Esc·다시 누르기). 메뉴 안에 초점이 있었어도 돌려준다. */
  closeQualityMenu(refocus = false) {
    if (this.qualityMenu.hidden) return;
    const inside = this.qualityMenu.contains(document.activeElement);
    hideWithExit(this.qualityMenu);
    this.qualityButton.setAttribute('aria-expanded', 'false');
    const opener = this.qualityOpener || this.qualityButton;
    opener.setAttribute('aria-expanded', 'false');
    this.qualityOpener = null;
    if (refocus || inside) opener.focus();
  },

  /** 자동일 때 지금 받는 높이(모르면 0) — 화질 메뉴 '자동 · 지금 720p'. */
  autoNowHeight() {
    if (this.manualIndex >= 0) return 0;
    const v = this.video;
    return (v && v.videoHeight) || this.currentHeight || 0;
  },

  /** 열린 화질 메뉴의 '자동 · 지금 N p' 만 고친다(통째로 다시 그리면 키보드 초점이 흔들린다). */
  syncAutoNow() {
    const h = this.autoNowHeight();
    if (h === this.menuNowHeight) return;
    const item = this.qualityMenu.querySelector('.quality-item[data-level="-1"]');
    if (!item) return;
    this.menuNowHeight = h;
    let span = item.querySelector('.q-now');
    if (!h) { span?.remove(); item.removeAttribute('aria-label'); return; }
    if (!span) {
      span = document.createElement('span');
      span.className = 'q-now';
      span.setAttribute('aria-hidden', 'true');
      item.querySelector('.q-name').append(span);
    }
    span.textContent = `지금 ${h}p`;
    item.setAttribute('aria-label', `자동, 지금 ${h}p`);
  },

  renderQualityMenu() {
    const items = [{ index: -1, label: '자동' }, ...this.levels];
    // 다시 그리면 초점이 사라지므로, 메뉴 안에 초점이 있었으면 같은 자리 항목으로 돌려놓는다.
    const focused = this.qualityMenu.contains(document.activeElement) ? document.activeElement.dataset.level : null;
    // 자동이면 지금 받는 화질을 '자동' 옆에(29차) — 예전엔 메뉴를 열어도 자동이 무엇을 골랐는지 알 수 없었다(아래 막대 단추만 보였다).
    const now = this.levels.length ? this.autoNowHeight() : 0;
    this.menuNowHeight = now;
    this.qualityMenu.innerHTML = (this.levels.length ? '' : '<div class="quality-empty" role="status">화질 정보를 불러오는 중…</div>') + items.map((o) => `
      <button class="quality-item${o.index === this.manualIndex ? ' active' : ''}" role="menuitemradio" aria-checked="${o.index === this.manualIndex}" tabindex="-1" data-level="${o.index}"${o.index < 0 && now ? ` aria-label="자동, 지금 ${now}p"` : ''}>
        <span class="q-name">${esc(o.label)}${codecTagHtml(o.codec)}${o.index < 0 && now ? `<span class="q-now" aria-hidden="true">지금 ${now}p</span>` : ''}</span>${o.height >= 1080 ? '<span class="hd">HD</span>' : ''}
      </button>`).join('') || '<div class="quality-empty">화질 정보를 불러오는 중…</div>';
    // 그 항목이 목록에서 빠졌으면(화질 목록이 바뀜) 고른 항목·첫 항목으로 — 예전엔 초점이 body 로 떨어졌다(40차 T-D41).
    if (focused != null) {
      const m = this.qualityMenu;
      (m.querySelector(`[data-level="${CSS.escape(focused)}"]`) || m.querySelector('.quality-item.active') || m.querySelector('.quality-item'))?.focus();
    }
  },

  chooseLevel(index) {
    this.closeQualityMenu();
    const run = (command) => this.viewer.player.run(command);
    if (index < 0) {
      // 자동 — 상한을 -1 로 지우지 않고 앱 화질 상한·백그라운드 절약 상한을 다시 적용한다.
      run(USER_AUTO_LEVEL_CMD);
      this.flash('화질 자동');
    } else {
      run(manualLevelCmd(index));
      const opt = this.levels.find((l) => l.index === index);
      this.flash(`화질 ${opt ? opt.label : ''}`);
    }
    this.manualIndex = index;
    setTimeout(() => this.viewer.player.call('getLevels'), 600);
    setTimeout(() => this.renderStatus(), 2500);
    this.renderStatus();
  },
};
