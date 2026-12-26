// 응원 센터(support-hub.js) 채팅 입력창 빠른 메뉴 — 치즈 단추를 누르면 네 종류·바로 금액을 띄운다.
// 2026-12-08 support-hub.js 모듈 분할로 옮겼다. quick 은 이 파일 안에서만 다시 대입한다.
import { esc, toast } from './dom.js';
import { QUICK_AMOUNTS, commerceEnabled, won } from './support.js';
import { openSupportHub } from './support-hub-lazy.js'; // 본체는 처음 열 때 불러온다
import { TABS } from './support-hub-state.js';
import { openPopover, menuKeyIndex } from './popover.js';

// MARK: - 채팅 입력창 빠른 메뉴

let quick = null;

/** 빠른 메뉴를 닫는다(열려 있으면). */
export function closeSupportQuickMenu(refocus = false) {
  if (!quick) return;
  const { pop } = quick;
  quick = null;
  pop.close(refocus); // 바깥 누름 리스너 떼기 → aria-expanded=false → 메뉴 지우기·초점(popover.js)
}

/**
 * [82차] 이 단추로 연 메뉴가 다른 채널을 가리키면 닫는다 — 채팅 입력부가 상태를 맞출 때(setEnabled) 부른다. 예전엔 메뉴를 연 채
 *   채널을 바꾸면(채팅 창 채널 바꾸기·방송 전환·멀티채팅 '보낼 채널') 앞 채널 이름으로 남고, 누르면 앞 채널 후원 창이 열렸다.
 */
export function closeStaleSupportQuickMenu(anchor, channelId) {
  if (quick && quick.anchor === anchor && quick.channelId !== (channelId || '')) closeSupportQuickMenu(anchor.contains(document.activeElement) || quick.menu.contains(document.activeElement));
}

/**
 * 채팅 입력창 치즈 단추의 빠른 메뉴 — 네 종류 + 바로 금액(1천·5천·1만, 금액만 채워 응원 센터를 연다 — 바로 보내지 않는다).
 * @param {HTMLElement} anchor 누른 단추(메뉴는 그 단추의 부모 안 위쪽에 뜬다)
 * @param {{ channelId: string, channelName?: string, imageUrl?: string, liveTitle?: string, multi?: boolean }} target
 */
export function toggleSupportQuickMenu(anchor, target) {
  if (!commerceEnabled()) return;
  if (quick && quick.anchor === anchor) { closeSupportQuickMenu(true); return; }
  closeSupportQuickMenu();
  if (!target?.channelId) { toast('이 채팅의 채널 정보를 아직 받지 못했습니다'); return; }
  const name = target.channelName || '스트리머';
  const menu = document.createElement('div');
  menu.className = 'support-quick';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', `${name} 응원`);
  menu.innerHTML = `
    <div class="qp-head" aria-hidden="true"><b>${esc(name)}</b><span>응원하기</span></div>
    ${TABS.map((t) => `<button type="button" class="pm-item" role="menuitem" data-qtab="${t.key}"><span class="pm-ico ${t.key}">${t.icon}</span><span class="pm-text"><span>${t.label}</span></span></button>`).join('')}
    <div class="pm-sep" role="separator"></div>
    <div class="qp-amounts" role="group" aria-label="바로 금액 — 금액을 채워 치즈 후원을 엽니다">
      ${QUICK_AMOUNTS.map((n) => `<button type="button" class="chip" role="menuitem" data-qamount="${n}" aria-label="${won(n)}치즈로 후원 열기">${won(n)}</button>`).join('')}
    </div>`;
  anchor.parentElement.append(menu);
  const items = () => [...menu.querySelectorAll('[role="menuitem"]')];
  // 바깥 누름(메뉴·단추 밖)은 바로 단다 — 여는 누름은 단추 안이라 닫지 않는다.
  const pop = openPopover(menu, {
    anchor,
    deferOutside: false,
    onDismiss: () => closeSupportQuickMenu(),
    onClose: (refocus) => {
      menu.remove();
      if (refocus) anchor.focus({ preventScroll: true });
    },
  });
  quick = { menu, anchor, channelId: target.channelId, pop };
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-qtab], [data-qamount]');
    if (!b) return;
    const tab = b.dataset.qtab || 'cheese';
    const amount = Number(b.dataset.qamount) || 0;
    closeSupportQuickMenu();
    openSupportHub({ ...target, tab, amount, opener: anchor });
  });
  menu.addEventListener('keydown', (e) => {
    e.stopPropagation();
    const list = items();
    const i = list.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); closeSupportQuickMenu(true); return; }
    if (e.key === 'Tab') { closeSupportQuickMenu(); return; }
    const j = menuKeyIndex(e.key, i, list.length, { horizontal: true });
    if (j != null) { e.preventDefault(); list[j].focus({ preventScroll: true }); }
  });
  items()[0].focus({ preventScroll: true });
}
