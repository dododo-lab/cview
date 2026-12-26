// 시청 화면 컨트롤 — 공용 도우미: 아이콘, 화질 목록·코덱 표시·배지 설명, 전체 화면 바꾸기, 볼륨 펼침, 배속 한 칸, 휠 볼륨 단계,
// 라이브 배지 상태, 파일 이름 시각, PiP. 예전엔 viewer-controls.js 에 있던 것이다(모듈 분할) — viewer-controls.js 가 다시 내보낸다.
//   멀티라이브 패인(ml-pane-controls.js)·단독 보기(ml-watch.js)·위 막대(viewer-topbar.js)도 viewer-controls.js 로 가져다 쓴다.
import { toast } from './dom.js';
import { releaseForPip } from './background-saver.js';
import { RATES } from './player-tools.js';
import { WATCH_ICON } from './watch-actions.js';
import { friendlyError } from './cards.js';

// 스크린샷·북마크·영상+채팅 전체 화면 아이콘은 라이브 단독 보기 아래 막대와 같은 것(watch-actions.js).
const ICON = {
  ...WATCH_ICON,
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5-13-7.5Z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>',
};

/**
 * 화질 목록 → 메뉴 항목(높이 내림차순, 같은 높이는 하나). 순수 함수.
 * 같은 높이면 HEVC → 높은 비트레이트 → 먼저 나온 것. 치지직 1080p 는 같은 대역폭의 HEVC·H.264 가 함께 오는데, 플레이어는
 * 이 웹뷰가 HEVC 를 하드웨어로 풀 수 있을 때만 HEVC 레벨을 남기므로(player.html `applyHevcPolicyToLevels`) 남아 있으면 그쪽이 맞다.
 */
export function qualityOptions(levels) {
  const best = new Map();
  const hevc = (l) => l.codec === 'HEVC';
  for (const l of levels || []) {
    if (!l || !l.height) continue;
    const prev = best.get(l.height);
    const better = !prev || (hevc(l) !== hevc(prev) ? hevc(l) : (l.bitrate || 0) > (prev.bitrate || 0));
    if (better) best.set(l.height, l);
  }
  return [...best.values()]
    .sort((a, b) => b.height - a.height)
    .map((l) => ({ index: l.index, label: `${l.height}p`, height: l.height, codec: l.codec || '' }));
}

/**
 * 플레이어 문서에서 화질을 '자동'으로 되돌리는 명령(PlayerBridge.run) — 수동 고정을 풀고 상한을 -1 로 지우지 않고 앱 화질 상한·백그라운드
 * 절약 상한을 다시 건다(player-levels.js selectAutoLevel). 시청 화면 화질 메뉴·멀티라이브 패인 ⚙·패인 슬롯 재사용(reset)이 같이 쓴다.
 * [CSP] 예전엔 같은 일을 하는 스크립트 글(AUTO_LEVEL_JS)을 eval 했다.
 */
export const AUTO_LEVEL_CMD = Object.freeze({ fn: 'selectAutoLevel', args: Object.freeze([false]) });

/** 사용자가 화질 메뉴에서 '자동'을 직접 골랐을 때 — 플레이어가 이를 오류로 풀린 고정으로 보고 되걸지 않게 표시한다. */
export const USER_AUTO_LEVEL_CMD = Object.freeze({ fn: 'selectAutoLevel', args: Object.freeze([true]) });

/** 플레이어 문서에서 이 화질(레벨 번호)로 고정하는 명령(player-levels.js selectManualLevel). */
export function manualLevelCmd(index) {
  return { fn: 'selectManualLevel', args: [Number(index)] };
}

/** 화질 항목의 코덱 표시 — 기본(H.264)이 아닌 HEVC 만 단다. */
export function codecTagHtml(codec) {
  return codec === 'HEVC' ? '<span class="codec-tag" title="H.265(HEVC)">HEVC</span>' : '';
}

/** 화질 배지 설명 — '화질 1080p HEVC (자동) · 지연 3.5초'. 코덱을 모르면 빼고, 높이를 모르면 '확인 중'. */
export function qualityBadgeLabel({ height = 0, codec = '', auto = true, latency = 0 } = {}) {
  const res = height ? `${height}p${codec ? ` ${codec}` : ''}` : '확인 중';
  return `화질 ${res}${auto ? ' (자동)' : ''} · 지연 ${latency ? `${latency.toFixed(1)}초` : '확인 중'}`;
}

/**
 * 전체 화면 켜기·끄기·바꾸기 — 같은 대상이면 끄고, 다른 대상(영상만 ↔ 영상+채팅)이 전체 화면이면 나왔다가 이 대상으로
 * 다시 들어간다. 예전엔 무엇이든 전체 화면이면 끄기만 해 '영상+채팅'으로 바로 넘어가지 못했다.
 * (exitFullscreen 은 전체 화면이 풀린 뒤 끝난다 — 그때 누른 지 1초 안팎이라 사용자 활성화가 남아 있다.)
 */
export function toggleFullscreenOn(target) {
  const cur = document.fullscreenElement;
  if (!target || !target.requestFullscreen) { if (cur) document.exitFullscreen().catch(() => {}); return; }
  if (!cur) { target.requestFullscreen().catch(() => {}); return; }
  if (cur === target) { document.exitFullscreen().catch(() => {}); return; }
  document.exitFullscreen()
    .then(() => { if (!document.fullscreenElement && target.isConnected) return target.requestFullscreen(); return null; })
    .catch(() => {});
}

/** 지연(초) → 라이브 배지 상태. 4초 넘게 뒤처지면 "뒤처짐". */
/**
 * 볼륨 슬라이더 펼침 — 시청 화면·멀티라이브 패인 공용. 예전엔 CSS :hover 만으로 펼쳐(너비 0 → 0.2초에 걸쳐 펼침)
 * 아이콘에서 오른쪽으로 빨리 옮기거나 끌다가 조금만 벗어나도 다시 접혀 잡을 수 없었다(창이 키 창이 아니면
 * :focus-within 도 듣지 않는다). 들어오면 열고(.open), 나가면 잠시 기다렸다 닫고, 끄는 동안은 닫지 않는다.
 */
export function installVolumeReveal(group, range, { signal } = {}) {
  let timer = 0;
  let dragging = false;
  const open = () => { clearTimeout(timer); group.classList.add('open'); };
  const close = (delay = 600) => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!dragging && !group.matches(':hover')) group.classList.remove('open'); }, delay);
  };
  group.addEventListener('pointerenter', open);
  group.addEventListener('pointerleave', () => close());
  range.addEventListener('pointerdown', () => { dragging = true; open(); });
  const end = () => { if (dragging) { dragging = false; close(); } };
  window.addEventListener('pointerup', end, { signal });
  window.addEventListener('pointercancel', end, { signal });
  range.addEventListener('focus', open);
  range.addEventListener('blur', () => close());
  /** 휠·키보드로 바꿀 때 잠깐 펼쳐 값을 보여 준다. */
  const peek = () => { open(); close(1200); };
  // [55차 A] 슬롯을 새 방송에 내줄 때 — 앞 방송의 펼침·닫기 예약·끌기 상태를 넘기지 않는다(호버·초점은 다음 입력이 다시 연다).
  const reset = () => { clearTimeout(timer); timer = 0; dragging = false; group.classList.remove('open'); };
  return { open, close, peek, reset, isOpen: () => group.classList.contains('open') };
}

/** 재생 속도 한 칸 위·아래(RATES 안, 끝이면 그대로). 목록에 없는 값이면 가장 가까운 칸에서. 순수 함수. */
export function nextRate(rate, dir) {
  const r = Number.isFinite(rate) ? rate : 1;
  if (dir > 0) return RATES.find((x) => x > r + 1e-9) ?? RATES[RATES.length - 1];
  return [...RATES].reverse().find((x) => x < r - 1e-9) ?? RATES[0];
}

/** 트랙패드 휠을 모아 볼륨 한 단계(5%)로 셈하는 거리(px). */
export const WHEEL_PX_PER_STEP = 40;

/**
 * 휠 한 번 → 볼륨 단계 수(+면 올림, 30차). 순수 함수 — `acc`({ sum, at })를 이어 쓴다.
 * 예전엔 휠 이벤트마다 ±5% 였다 — 마우스 휠 한 칸은 이벤트 하나지만 macOS 트랙패드는 두 손가락으로 한 번 쓸면 작은 값(1~10px)의
 * 이벤트가 수십 번(관성 포함) 와서 볼륨이 0↔100% 로 튀었다. 칸이 있는 휠(줄·쪽 단위, wheelDelta 가 120 의 배수)은 그대로 한 칸에
 * 한 단계, 픽셀 단위의 잘게 쪼개진 휠은 WHEEL_PX_PER_STEP 만큼 모일 때마다 한 단계. 잠깐(300ms) 멈추거나 방향이 바뀌면 새로 모은다.
 */
export function wheelVolumeSteps(acc, e, now = performance.now()) {
  const dy = Number(e && e.deltaY) || 0;
  if (!dy) return 0;
  if (now - (acc.at || 0) > 300 || (acc.sum && Math.sign(acc.sum) !== Math.sign(dy))) acc.sum = 0;
  acc.at = now;
  const wd = e.wheelDeltaY;
  if (e.deltaMode === 1 || e.deltaMode === 2 || (typeof wd === 'number' && wd !== 0 && wd % 120 === 0)) {
    acc.sum = 0;
    return dy > 0 ? -1 : 1;
  }
  acc.sum = (acc.sum || 0) + dy;
  const n = Math.trunc(Math.abs(acc.sum) / WHEEL_PX_PER_STEP);
  if (!n) return 0;
  acc.sum -= Math.sign(acc.sum) * n * WHEEL_PX_PER_STEP;
  return (dy > 0 ? -1 : 1) * Math.min(n, 4);
}

export function liveBadgeState(latency) {
  if (!Number.isFinite(latency) || latency <= 0) return { behind: false, text: 'LIVE' };
  return { behind: latency > 8, text: latency > 8 ? `-${Math.round(latency)}초` : 'LIVE' };
}

/** 파일 이름용 시각 — 20261024_153012. */
export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** PiP 켜고 끄기 — WKWebView 는 webkitSetPresentationMode, 그 밖은 표준 API. 멀티라이브 패인도 쓴다. */
export async function togglePipFor(v) {
  if (!v) return '';
  try {
    if (typeof v.webkitSetPresentationMode === 'function') {
      const next = v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture';
      if (next === 'picture-in-picture') releaseForPip(v);
      v.webkitSetPresentationMode(next);
      return next === 'inline' ? 'PiP 끔' : 'PiP';
    }
    const doc = v.ownerDocument;
    if (doc.pictureInPictureEnabled || document.pictureInPictureEnabled) {
      if (doc.pictureInPictureElement) {
        await doc.exitPictureInPicture();
        return 'PiP 끔';
      }
      releaseForPip(v);
      await v.requestPictureInPicture();
      return 'PiP';
    }
    toast('이 환경에서는 PiP 를 쓸 수 없습니다');
  } catch (er) { toast(`PiP 실패: ${friendlyError(er)}`); }
  return '';
}

export { ICON };
