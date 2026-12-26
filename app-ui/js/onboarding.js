import { kbd, TRAY_LABEL } from './platform.js';
import { dismiss, icons } from './dom.js';
import { multiLiveIcon } from './live-mode.js';

// 단계 그림 — 컬러 이모지 대신 앱의 선 아이콘(감사 UX-M04)
const KEYBOARD_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6" width="19" height="12" rx="2.5"/><path d="M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M8 14h8"/></svg>';
const BELL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>';
import { trapFocus } from './a11y.js';
// 스플래시·부트 진행(SYS-10, 원본 SplashView/BootProgress)과 첫 실행 환영 안내(SYS-11, 원본 WelcomeOverlay).
const WELCOME_KEY = 'cview.welcomed.v1';

/** 스플래시 진행 단계 표시. */
export function splashStep(text, fraction) {
  const el = document.getElementById('splash');
  if (!el) return;
  const step = el.querySelector('.splash-step');
  if (step.textContent !== text) step.textContent = text; // 같은 문구는 다시 쓰지 않는다 — 낭독기가 되풀이해 읽지 않게
  if (fraction != null) {
    const p = Math.max(0.04, Math.min(1, fraction));
    el.querySelector('.splash-bar span').style.setProperty('--p', String(p));
    // [54차 D] 막대의 보이는 값과 낭독 값을 같은 곳에서 맞춘다
    el.querySelector('.splash-bar').setAttribute('aria-valuenow', String(Math.round(p * 100)));
  }
}

// 너무 빨리 준비돼도 로고가 번쩍이고 사라지지 않게 최소 0.4초는 보인다(인위적 지연은 그뿐).
const SPLASH_MIN_MS = 400;

/** 스플래시를 걷는다 — 로고가 살짝 커지며 사라지고 앱이 그 뒤에서 떠오른다. */
export function hideSplash() {
  const el = document.getElementById('splash');
  if (!el || el.classList.contains('leaving')) return;
  const wait = SPLASH_MIN_MS - performance.now();
  if (wait > 0) { setTimeout(hideSplash, wait); return; }
  splashStep('완료', 1);
  // 시작 시간 측정용 표시(perf/) — 화면을 조작할 수 있게 된 순간.
  try { performance.mark('cview:interactive'); } catch { /* 무시 */ }
  el.classList.add('leaving');
  el.setAttribute('aria-hidden', 'true'); // 사라지는 460ms 동안은 낭독 대상에서 뺀다
  // [55차 D] 모션을 줄인 채면 앱 등장 표시를 달지 않는다 — 460ms 안에 줄이기를 풀면 이미 보인 앱에 등장 효과가 뒤늦게 걸렸다
  const reduced = document.documentElement.dataset.motion === 'reduced' || Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  if (!reduced) document.body.classList.add('app-entering');
  setTimeout(() => { el.remove(); document.body.classList.remove('app-entering'); }, 460);
}

const STEPS = [
  [icons.home, 'CView 에 오신 걸 환영해요', '치지직 라이브를 데스크톱 앱으로 편하게 볼 수 있어요. CView 는 개인이 비영리로 만든 오픈소스 프로젝트예요. 몇 가지만 알려 드릴게요.'],
  [icons.login, '로그인', '네이버로 로그인하면 팔로잉 방송·채팅 참여·알림을 쓸 수 있어요. 비밀번호는 네이버 로그인 창에만 입력해요.'],
  [multiLiveIcon, '멀티라이브 · 멀티채팅', '여러 방송을 한 화면에 띄우고, 여러 채팅을 한곳에서 볼 수 있어요. 카드의 ＋ 버튼이나 ⌘8 로 시작해요.'],
  [KEYBOARD_ICON, '키보드', '⌘K 명령 팔레트, ⌘F 검색, ⌘1~7 사이드바 순서대로 이동, ⌘/ 단축키 목록. 설정에서 단축키를 바꿀 수 있어요.'],
  [BELL_ICON, `알림 · ${TRAY_LABEL}`, `팔로잉 방송 시작을 알려 드리고, ${TRAY_LABEL} 아이콘에서 방송 중 채널을 바로 열 수 있어요.`],
];

/** 환영 안내 — 처음 한 번, 또는 force 로 다시. */
export function showWelcome({ force = false, onLogin } = {}) {
  try { if (!force && localStorage.getItem(WELCOME_KEY)) return; } catch { /* 저장소 없음 */ }
  // 이미 떠 있으면 하나 더 쌓지 않는다 — 예전엔 도움말 › 처음 안내 다시 보기를 누르면 두 장이 겹쳐 ←/→·Esc 에 함께 반응했다.
  // [55차 D] 퇴장 중(.leaving, 곧 지워짐)인 것은 세지 않는다 — 닫는 도중 다시 보기를 누르면 아무것도 열리지 않았다
  if (document.querySelector('.welcome-scrim:not(.leaving)')) return;
  let i = 0;
  const scrim = document.createElement('div');
  scrim.className = 'sheet-scrim welcome-scrim';
  // [56차 D] 이용 고지에 막 동의했으면(고지가 걷히는 중) 고지를 바로 걷고 배경막을 이어 받는다 — 예전엔 고지의 퇴장(180ms)과
  //   환영 안내의 등장(320ms)이 같은 자리에서 겹쳐 배경막·시트가 두 겹이었다. 배경막은 다시 흐려졌다 짙어지지 않게 등장을 끈다.
  const handoff = [...document.querySelectorAll('.notice-scrim.leaving')];
  if (handoff.length) { handoff.forEach((n) => n.remove()); scrim.classList.add('handoff'); }
  const render = (focusSel = '[data-w="next"]') => {
    const [icon, title, body] = STEPS[i];
    const last = i === STEPS.length - 1;
    // 단계마다 .sheet 를 새로 만들어 시트 등장(mo-rise, 투명→떠오름)이 매번 다시 돌았다 — 두 번째 장부터는 끈다(motion.css).
    if (scrim.firstChild) scrim.classList.add('stepped');
    scrim.innerHTML = `<div class="sheet welcome" role="dialog" aria-modal="true" aria-labelledby="welcome-t" aria-describedby="welcome-d">
      <div class="welcome-icon" aria-hidden="true">${icon}</div>
      <h2 id="welcome-t">${title}</h2><p id="welcome-d">${kbd(body)}</p>
      <div class="welcome-dots">${STEPS.map((s, k) => `<button type="button" class="${k === i ? 'on' : ''}" data-w-step="${k}" aria-label="${k + 1}단계 · ${s[1]}"${k === i ? ' aria-current="step"' : ''}></button>`).join('')}</div>
      <div class="sheet-actions">
        ${last ? '' : '<button type="button" class="btn ghost" data-w="skip">건너뛰기</button>'}
        ${i > 0 ? '<button type="button" class="btn" data-w="prev">이전</button>' : ''}
        ${i === 1 && onLogin ? '<button type="button" class="btn" data-w="login">지금 로그인</button>' : ''}
        <button type="button" class="btn primary" data-w="next">${last ? '시작하기' : '다음'}</button>
      </div></div>`;
    (scrim.querySelector(focusSel) || scrim.querySelector('[data-w="next"]'))?.focus();
  };
  const close = () => {
    try { localStorage.setItem(WELCOME_KEY, String(Date.now())); } catch { /* 무시 */ }
    release();
    dismiss(scrim);
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e) => {
    // 안내 위에 다른 층(⌘K 팔레트·단축키 시트 등)이 떠 있으면 그 층의 키다 — 예전엔 팔레트 입력란에서 ←/→ 로 커서를
    // 옮기면 뒤의 안내 장이 넘어가며 초점이 빠져나갔고, Esc 한 번에 팔레트와 안내가 함께 닫혔다.
    if (!scrim.contains(e.target) && e.target !== document.body) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const onDot = Boolean(document.activeElement?.matches?.('[data-w-step]'));
      const j = e.key === 'ArrowRight' ? Math.min(STEPS.length - 1, i + 1) : Math.max(0, i - 1);
      if (j !== i) { i = j; render(onDot ? `[data-w-step="${i}"]` : '[data-w="next"]'); } // 양 끝에서는 그대로 — 같은 장을 다시 그리지 않는다
    }
  };
  scrim.addEventListener('click', (e) => {
    const dot = e.target.closest('[data-w-step]');
    if (dot) { i = Number(dot.dataset.wStep); render(`[data-w-step="${i}"]`); return; }
    const b = e.target.closest('[data-w]');
    if (!b) return;
    if (b.dataset.w === 'skip') close();
    else if (b.dataset.w === 'prev') { i = Math.max(0, i - 1); render(i > 0 ? '[data-w="prev"]' : '[data-w="next"]'); }
    else if (b.dataset.w === 'login') { close(); onLogin(); }
    else if (i === STEPS.length - 1) close();
    else { i += 1; render('[data-w="next"]'); }
  });
  document.addEventListener('keydown', onKey, true);
  document.body.append(scrim);
  const release = trapFocus(scrim);
  render();
}

// 초기화가 중간에 멈춰도 화면을 가리지 않게 — 8초 뒤에는 무조건 걷는다.
setTimeout(hideSplash, 8000);
