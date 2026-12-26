// 응원 센터(Support Hub) — 치즈 후원 · 영상 후원 · 미션 후원 · 구독을 한 시트에 모은다(시안 docs/design/chzzk-support-redesign.md).
//
// 구조: [머리: 받는 사람(아바타·LIVE·방송 제목, 멀티라이브면 열린 패인 바꾸기) · 보유 치즈 · + 충전 · 닫기] [탭 4개]
//       [본문(탭 패널 또는 충전 화면)] [바닥: 막힘 이유 · 취소 · 보내기]
// 입구: 시청 화면 위 막대(viewer-topbar.js·ml-watch.js) · 채팅 입력창(chat-composer.js) · 멀티라이브 패인 막대(ml-pane-controls.js).
// 안전:
//   - 치즈가 나가는 단추(치즈·영상·미션)는 confirm.js armConfirm 으로 두 번 눌러야 보낸다. 단추 글자에 받는 사람·금액을 넣고,
//     금액·받는 사람·탭이 바뀌면 무장을 푼다. 보내기 단추는 글자만 바꾼다(속을 갈면 첫 누름이 사라졌다 — 시안 SP-S04).
//   - 영상 후원 금액은 Rust 가 채널 설정으로 다시 계산해 이 화면이 보인 금액과 다르면 보내지 않는다.
//   - 금칙어(9012)는 서버가 거절해 치즈가 빠지지 않는다 — 그대로 알리고 입력을 지우지 않는다(고치기 / 가리고 보내기).
//   - 결제(구독·충전)는 Rust 가 네이버페이 결제 창을 연다. 결제 정보는 앱이 만지지 않는다.
//   - 앱에서 보낼 수 없을 때(가격 정보 없음·불러오기 실패)는 치지직 웹으로 여는 길을 준다.
// Esc 는 열린 받는 사람 목록 → 무장(armConfirm) → 충전 화면 → 시트 순서로 하나씩 닫는다.
// 2026-12-08 모듈 분할 — 이 파일은 열기·닫기만 맡고, 나머지는 역할별 파일로 옮겼다: 공용 상태 H(support-hub-state.js)·
//   불러오기·그리기(-render)·공용 조각(-parts)·탭(-cheese·-video·-mission·-subscribe)·충전(-charge)·보내기(-send)·이벤트(-events)·빠른 메뉴(-quick).
import { listen } from './api.js';
import { dismiss, overlayHost } from './dom.js';
import { trapFocus } from './a11y.js';
import { disarm as disarmButton } from './confirm.js';
import { SUPPORT_TABS } from './support.js';
import { blankForms, H, focusFirst } from './support-hub-state.js';
import { ensure, onPaymentFinished, renderAll } from './support-hub-render.js';
import { onClick, onInput, noteArmed, onKey } from './support-hub-events.js';

// ── 멀티라이브 받는 사람 목록 ──
let targetsProvider = null;
/**
 * 멀티라이브가 열린 패인의 스트리머 목록을 알려 준다 — 응원 센터 머리의 '받는 사람 바꾸기'에 쓴다.
 * @param {(() => Array<{ channelId: string, channelName?: string, imageUrl?: string, liveTitle?: string, pane?: number }>)|null} fn
 */
export function registerSupportTargets(fn) {
  targetsProvider = fn;
}

// ── 결제 창 닫힘 ──
let paymentListening = false;
function listenPayments() {
  if (paymentListening) return;
  paymentListening = true;
  listen('commerce://payment-finished', (p) => onPaymentFinished(p || {}));
}

/**
 * 응원 센터를 연다.
 * @param {{ channelId: string, channelName?: string, imageUrl?: string, liveTitle?: string, tab?: string,
 *   opener?: HTMLElement|null, multi?: boolean, amount?: number }} o
 */
export function openSupportHub({ channelId, channelName = '', imageUrl = '', liveTitle = '', tab = 'cheese', opener = null, multi = false, amount = 0 } = {}) {
  if (!channelId) return;
  if (H.scrim) closeSupportHub({ refocus: false });
  listenPayments();
  H.forms = blankForms();
  if (amount > 0) H.forms.cheese.amount = amount;
  H.data = new Map();
  H.balance = null;
  H.sending = false;
  H.uncertain = false;
  H.drafts = new Map();
  H.prohibited = null;
  H.view = 'main';
  H.listOpen = false;
  H.tab = SUPPORT_TABS.includes(tab) ? tab : 'cheese';
  H.opener = opener || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const list = multi && targetsProvider ? (targetsProvider() || []).filter((t) => t && t.channelId) : [];
  H.targets = list.length > 1 ? list : [];
  const fromList = H.targets.find((t) => t.channelId === channelId);
  H.target = { channelId, channelName: channelName || fromList?.channelName || '', imageUrl: imageUrl || fromList?.imageUrl || '', liveTitle: liveTitle || fromList?.liveTitle || '' };

  const scrim = document.createElement('div');
  scrim.className = 'sheet-scrim support-hub-scrim';
  scrim.innerHTML = `<section class="support-hub" role="dialog" aria-modal="true" aria-labelledby="hub-title" aria-describedby="hub-desc" tabindex="-1">
      <header class="hub-head"></header>
      <div class="hub-body" id="hub-panel" role="tabpanel" tabindex="-1"></div>
      <footer class="hub-foot">
        <dl class="hub-sum" data-sum aria-label="확인할 내역" hidden></dl>
        <p class="hub-reason" id="hub-reason"></p>
        <div class="hub-actions"></div>
      </footer>
      <p class="sr-only" id="hub-desc">치즈 후원, 영상 후원, 미션 후원, 구독을 한곳에서 합니다. 치즈가 나가는 단추는 두 번 눌러야 보냅니다.</p>
      <div class="sr-only" id="hub-live" aria-live="polite" aria-atomic="true"></div>
    </section>`;
  H.scrim = scrim;
  H.sheet = scrim.querySelector('.support-hub');
  overlayHost().append(scrim);
  scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) closeSupportHub(); });
  H.sheet.addEventListener('click', onClick);
  H.sheet.addEventListener('input', onInput);
  H.sheet.addEventListener('change', onInput);
  scrim.addEventListener('keydown', onKey);
  // 무장 단추의 Esc 는 armConfirm(문서 잡는 단계)이 먼저 풀어 버려 아래 onKey 가 '무장 중'을 알 수 없다 — 그보다 먼저(열 때 단) 잡는
  // 단계에서 무장 여부만 적어 둔다. 그래야 Esc 한 번이 무장만 풀고 시트는 남는다.
  document.addEventListener('keydown', noteArmed, true);
  H.release = trapFocus(H.sheet, { restore: false });
  renderAll();
  focusFirst();
  ensure(H.tab);
}

/** 응원 센터를 닫는다 — 연 단추(보이지 않으면 그 메뉴 단추)로 초점을 돌린다. */
export function closeSupportHub({ refocus = true } = {}) {
  if (!H.scrim) return;
  const send = H.sheet?.querySelector('[data-act="send"]');
  if (send) disarmButton(send);
  clearTimeout(H.lookupTimer);
  H.tick?.dispose();
  H.tick = null;
  H.release?.();
  H.release = null;
  document.removeEventListener('keydown', noteArmed, true);
  const scrim = H.scrim;
  H.scrim = null;
  H.sheet = null;
  H.seq += 1;
  dismiss(scrim);
  const opener = H.opener;
  H.opener = null;
  if (!refocus) return;
  const visible = (el) => el && el.isConnected && el.getClientRects().length && !el.closest('[hidden], [inert]');
  const menu = opener?.closest?.('[role="menu"]');
  const pane = opener?.closest?.('.ml-pane');
  const candidates = [
    opener,
    menu?.id ? document.querySelector(`[aria-controls="${CSS.escape(menu.id)}"]`) : null,
    pane?.querySelector('[data-mp="more"]'),
    menu?.closest('.stage-top, .player-stage')?.querySelector('[data-vt="more"]'),
  ];
  const back = candidates.find(visible);
  back?.focus({ preventScroll: true });
}

// 채팅 입력창 빠른 메뉴는 support-hub-quick.js 로 옮겼다(2026-12-08 모듈 분할). 1.0 부터 이 파일은 처음 열 때 불러온다 —
//   다른 화면은 support-hub-lazy.js(열기)·support-hub-quick.js(빠른 메뉴)를 가져온다. 아래 다시 내보내기는 검사·옛 경로용.
export { closeSupportQuickMenu, closeStaleSupportQuickMenu, toggleSupportQuickMenu } from './support-hub-quick.js';
