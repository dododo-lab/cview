// 멀티라이브 채널 카드 — 영상은 16:9 크기에 꼭 맞추고, 위아래로 비던 자리는 그 아래 채널 칸(얼굴·이름·제목·지표·조작)으로 쓴다.
//   예전엔 칸을 영상이 다 받아 4분할은 칸의 36%, 3분할의 큰 칸은 60% 가 검은 띠였다.
//   여기에는 크기 계산(순수 함수)만 둔다. 붙이는 곳은 multilive.js·ml-layout.js·ml-motion.js, 모양은 live-studio.css.
import { PANE_BAR_H, stackTwoPanes } from './ml-shared.js';
import { cinemaTile, isCinema, clampFocusRatio, sharedDock } from './focus-layout.js';

export const GRID_GAP = 6;
/** 채널 칸 높이의 단계(px) — 좁은 칸의 두 줄 · 한 줄 · 지표까지 세 줄 · 조작을 아랫줄로 · 제목 두 줄 · 크게. max 는 균등 배치의 칸이 넘기지 않는 높이. */
export const DECK = Object.freeze({ mini: 62, row: 52, tall: 76, narrow: 88, card: 104, full: 124, roomy: 160, max: 184 });
/** 좌우 포커스 보조 칸의 채널 칸 높이 — 이름·지표 두 줄과 조작이 한 줄에 선다. 세 줄짜리 큰 칸(tall~roomy)은 균등·시네마에서만 쓴다. */
export const FOCUS_SUB_DECK_H = DECK.row;
/** 보조 칸을 한 줄로 두는 가장 낮은 높이 — 고대비의 1px 테두리와 1/64px 반올림에도 모양이 뒤집히지 않게 조금 낮게 잡는다. */
export const FOCUS_SUB_ROW_MIN = 48;
/** 한 줄에 얼굴·이름·조작 네 개가 서지 못하는 폭 — 이보다 좁으면 이름 줄과 조작 줄로 나눈 mini 를 쓴다. */
const FOCUS_SUB_NARROW = 210;
/** 이 폭부터는 채널 칸을 이름과 조작이 나란한 넓은 한 줄로 — 시네마 메인·한 채널. */
export const WIDE_W = 520;
/** 'slim' 이 남겨야 하는 영상 높이 — 이보다 낮아지면 막대를 영상 아래에 붙이지 않고 영상 위에 띄운다(낮은 창의 5~6분할 포커스에서 영상이 21px 까지 눌렸다). */
export const MIN_SLIM_VIDEO_H = 72;
/** 막대를 띄운 칸에서 위·아래 막대가 겹치는 높이 — 한 줄로 합치고 나머지 조작은 더 보기에 둔다(live-studio.css [data-low]). */
export const LOW_PANE_H = 88;
/** 막대를 띄운 칸에서 안내(글 두 줄 + 단추)가 왼쪽 아래 이름표와 겹치는 높이 — 안내를 한 줄로 눕힌다(multilive.css [data-low]). */
export const LOW_STATE_H = 128;
/** 막대를 띄운 칸(deckMode '')의 낮은 정도 — 'bar'(막대도 한 줄로) · 'state'(안내만 한 줄로) · ''. 순수 함수. */
export const lowPane = (mode, h) => (mode || !(h > 0) ? '' : h < LOW_PANE_H ? 'bar' : h < LOW_STATE_H ? 'state' : '');
/** 패인이 하나일 때 아래에 '함께 볼 방송'을 두는 최소 높이. */
export const PICKS_MIN = 150;

/**
 * 패인 크기 → 채널 칸 모양. 순수 함수. 영상(폭의 9/16)을 뺀 높이로 정한다.
 * overlay — 시네마처럼 빈 높이가 없으면 막대를 영상 위에 띄우는 배치. 이때와 아주 좁거나 낮은 패인은 ''(예전 막대 그대로).
 * sub — 좌우 포커스의 보조 칸(isFocusSub). 높이가 남아도 한 줄을 넘기지 않는다.
 * @returns {''|'mini'|'slim'|'row'|'tall'|'wide'|'card'|'full'|'roomy'}
 */
export function deckMode(w, h, overlay = false, sub = false) {
  if (!(w >= 150) || !(h > 0)) return '';
  const rest = h - (w * 9) / 16;
  if (sub) {
    if (w < FOCUS_SUB_NARROW) return rest >= DECK.mini - 2 ? 'mini' : '';
    if (rest >= FOCUS_SUB_ROW_MIN) return 'row';
    return h < PANE_BAR_H + MIN_SLIM_VIDEO_H ? '' : 'slim';
  }
  if (rest >= DECK.roomy && w >= 330) return 'roomy';
  if (rest >= DECK.full) return 'full';
  // 넓으면 아랫줄로 내리지 않는다 — 시네마 메인은 1px 차이로 보조 패인과 같은 작은 이름이 됐다.
  if (w >= WIDE_W && rest >= DECK.tall) return 'wide';
  // 좁으면 조작 네 개가 이름 옆에 서지 못한다 — 조금 일찍 아랫줄로 내린다.
  if (rest >= (w < 330 ? DECK.narrow : DECK.card)) return 'card';
  if (w < 210) return rest >= DECK.mini ? 'mini' : ''; // 최소 창의 시네마 보조 — 위아래 검은 띠 대신
  if (rest >= DECK.tall) return 'tall';
  if (rest >= DECK.row) return 'row';
  return overlay || h < PANE_BAR_H + MIN_SLIM_VIDEO_H ? '' : 'slim';
}

/** 'slim' 의 영상 폭 — 막대를 뺀 높이에 맞는 16:9. 칸 폭을 거의 다 쓰면 0(칸 폭 그대로). 순수 함수. */
export function slimVideoWidth(w, h, bar = PANE_BAR_H) {
  const v = Math.ceil(((h - bar) * 16) / 9);
  return v > 0 && v < w - 2 ? v : 0;
}

const fitArea = (w, h) => { const v = Math.min(w, ((h - PANE_BAR_H) * 16) / 9); return v > 0 ? (v * v * 9) / 16 : 0; };

/**
 * 3분할에서 첫 패인을 위에 넓게 두고 둘을 아래에 나란히 둘 때의 두 줄 높이. 순수 함수.
 * 아랫줄은 영상과 한 줄짜리 채널 칸 높이, 낮은 무대에서는 42% 까지. Rust 의 화질 정책은 여기서 고른 모양을 받아 쓴다(gridShape).
 */
export function threeRows(w, h, gap = GRID_GAP) {
  const low = Math.round(Math.min((((w - gap) / 2) * 9) / 16 + DECK.row + 4, h * 0.42));
  return [h - gap - low, low];
}

/** 3분할 — 큰 패인을 위에 둘지(true) 왼쪽에 둘지. 세 영상의 넓이 합이 큰 쪽. 순수 함수. */
export function threeOnTop(w, h, gap = GRID_GAP) {
  if (!(w > 0 && h > 0)) return false;
  const [top, low] = threeRows(w, h, gap);
  const half = (w - gap) / 2;
  const main = ((w - gap) * 2) / 3;
  const above = fitArea(w, top) + 2 * fitArea(half, low);
  const beside = fitArea(main, h) + 2 * fitArea(w - gap - main, (h - gap) / 2);
  return above > beside * 1.01;
}

const cap = (cw) => Math.round((cw * 9) / 16) + DECK.max;

/** 좌우 포커스의 보조 칸인가 — 무대와 패인의 class 로 본다(시네마는 dir-top·dir-bottom). */
export const isFocusSub = (el) => Boolean(el?.matches('.ml-focus:is(.dir-left, .dir-right) > .ml-pane:not(.ml-first)'));

/** 좌우 포커스 보조 칸의 높이 — 16:9 영상과 한 줄짜리 채널 칸. 순수 함수. */
export const focusSubCap = (cw) => Math.ceil((cw * 9) / 16) + (cw < FOCUS_SUB_NARROW ? DECK.mini : FOCUS_SUB_DECK_H);

/** 좌우 포커스 — 남는 높이는 마지막 보조 칸 아래에만 둔다. 메인(1 / -1)은 빈 줄까지 차지한다. */
export function focusCardRows(n, w, h, ratio) {
  const count = n - 1;
  if (count < 1 || !(w > GRID_GAP && h > 0)) return '';
  const row = focusSubCap((w - GRID_GAP) * (1 - ratio));
  return count * (row + GRID_GAP) <= h ? `repeat(${count}, ${row}px) 1fr` : '';
}

/** 좌우 포커스 2개의 보조 칸 아래 추천 — 보조 열이 이보다 좁거나 남는 높이가 이보다 낮으면 두지 않는다. */
export const FOCUS_PICKS = Object.freeze({ minW: 240, minH: 216, max: 4, row: 78 });
/** 추천 줄을 뺀 나머지 — 추가 단추 50 · 간격 8 · 카드 위아래 여백 32 · 제목 줄 32. */
const FOCUS_PICKS_HEAD = 122;

/**
 * 좌우 포커스 2개에서 보조 칸 아래 남는 자리 — 채널 추가와 추천을 몇 줄 둘지. 순수 함수.
 * focusCardRows 가 남는 줄(1fr)을 실제로 돌려줄 때만이다. 시네마·전체 화면 같은 다른 조건은 부르는 쪽(ml-layout.js)이 거른다.
 * @returns {{ height: number, rows: number, column: '1'|'2' } | null}
 */
export function focusPicksRoom(n, w, h, ratio, direction = 'left') {
  if (n !== 2 || (direction !== 'left' && direction !== 'right') || !focusCardRows(n, w, h, ratio)) return null;
  const side = (w - GRID_GAP) * (1 - ratio);
  const height = h - focusSubCap(side) - GRID_GAP;
  if (side < FOCUS_PICKS.minW || height < FOCUS_PICKS.minH) return null;
  return { height, rows: Math.min(FOCUS_PICKS.max, Math.floor((height - FOCUS_PICKS_HEAD) / FOCUS_PICKS.row)), column: direction === 'right' ? '1' : '2' };
}

/**
 * 균등 배치의 줄 높이 — 채널 칸이 지나치게 길어지지 않게 막고(DECK.max) 남는 높이는 위아래로 나눈다. 순수 함수.
 * @returns {{ rows: string, picks: boolean }} rows '' 는 CSS 의 같은 높이 줄 그대로, picks 는 '함께 볼 방송' 자리가 있는가
 */
export function gridFit(n, w, h, { stack = false, top3 = false, canPick = false } = {}, gap = GRID_GAP) {
  const none = { rows: '', picks: false };
  if (!(w > 0 && h > 0) || n < 1) return none;
  if (n === 1) {
    const pane = Math.round((w * 9) / 16) + DECK.card + 8;
    if (canPick && h - pane - gap >= PICKS_MIN) return { rows: `${pane}px minmax(0, 1fr)`, picks: true };
    return cap(w) < h - 1 ? { rows: `${cap(w)}px`, picks: false } : none;
  }
  if (n === 3) {
    if (top3) { const [a, b] = threeRows(w, h, gap); return { rows: `${Math.min(a, cap(w))}px ${Math.min(b, cap((w - gap) / 2))}px`, picks: false }; }
    const main = ((w - gap) * 2) / 3;
    const row = Math.max(cap(w - gap - main), Math.round((cap(main) - gap) / 2));
    return row < (h - gap) / 2 - 1 ? { rows: `${row}px ${row}px`, picks: false } : none;
  }
  const cols = n === 2 ? (stack ? 1 : 2) : n === 4 ? 2 : n <= 9 ? 3 : 4;
  const rows = Math.ceil(n / cols);
  const row = cap((w - gap * (cols - 1)) / cols);
  return row < (h - gap * (rows - 1)) / rows - 1 ? { rows: `repeat(${rows}, ${row}px)`, picks: false } : none;
}

// ── 영상 우선 배치(.page-multilive[data-ml-design="video"], 기본 꺼짐) ──
// 16:9 영상을 먼저 놓고, 남는 높이가 되면 바로 아래에 조작 줄 하나만 둔다. 위의 deckMode·gridFit·threeRows 는 예전 경로 그대로다.
/** 영상 아래 조작 줄의 높이. 예전 막대(PANE_BAR_H 42)와 따로 둔다 — 단독 보기·예전 경로가 그 값을 쓴다. */
export const VIDEO_BAR_H = 44;
/**
 * 조작 줄이 들어가는지 볼 때의 허용 오차(px). 줄 높이를 '영상 + 44' 로 줄이면 엔진이 1/64px 로 깎은 크기가 돌아와,
 * 오차 없이 비교하면 다음 측정에서 모양이 뒤집힌다.
 */
export const VIDEO_FIT_SLACK = 0.5;

/**
 * 칸 크기 → 영상 자리와 조작 형식. 순수 함수. 영상은 자르거나 늘이지 않는다.
 * chrome — below(영상 바로 아래 줄) · top(영상 안에서 조작) · min(단추 하나만 놓을 수 있는 칸).
 * bar 는 영상 아래에 남겨 두는 줄 높이다(없으면 0).
 */
export function paneGeometry(w, h) {
  if (!(w > 0 && h > 0)) return null;
  const width = Math.min(w, (h * 16) / 9);
  const height = (width * 9) / 16;
  const room = h - height >= VIDEO_BAR_H - VIDEO_FIT_SLACK;
  const chrome = width < 144 ? 'min' : room ? 'below' : height >= 96 ? 'top' : 'min';
  const bar = room ? VIDEO_BAR_H : 0;
  return { x: (w - width) / 2, y: Math.max(0, (h - height - bar) / 2), width, height, bar, chrome };
}

/** 조작 줄에 놓을 수 있는 폭의 단계(px). 단계마다 보이는 단추는 live-studio.css 의 [data-ml-u] 가 정한다. */
export const VIDEO_STEPS = Object.freeze([560, 420, 320, 224, 144]);

/** 조작 가능 폭(영상 폭 − 채팅에 가린 폭) → 단계. 최소형이거나 144 보다 좁으면 0 — 번호와 더 보기를 묶은 단추 하나. 순수 함수. */
export function videoStep(g, cover = 0) {
  if (!g || g.chrome === 'min') return 0;
  const u = g.width - cover;
  return VIDEO_STEPS.find((n) => u >= n - VIDEO_FIT_SLACK) || 0;
}

/** 칸이 실제로 쓰는 높이 — 조작 줄이 들어가면 영상 + 줄, 아니면 칸 그대로. */
const videoNeed = (w, h) => { const g = paneGeometry(w, h); return g && g.bar ? Math.min(h, g.height + g.bar) : h; };
const videoArea = (w, h) => { const g = paneGeometry(w, h); return g ? g.width * g.height : 0; };

/** 3분할 위쪽형의 두 줄 높이 — 보조 영상이 다 들어간 뒤, 큰 영상을 줄이지 않는 만큼만 조작 줄을 더한다. 순수 함수. */
export function videoThreeRows(w, h, gap = GRID_GAP) {
  const q = (9 * (w - gap)) / 32;
  const low = Math.min(h * 0.42, q + Math.min(VIDEO_BAR_H, Math.max(0, h - gap - (9 * w) / 16 - q)));
  return [h - gap - low, low];
}

/** 3분할 — 큰 칸을 위에 둘지. 조작 줄을 빼지 않은 영상 넓이 합으로만 고른다. 순수 함수. */
export function videoThreeOnTop(w, h, gap = GRID_GAP) {
  if (!(w > gap && h > gap)) return false;
  const [top, low] = videoThreeRows(w, h, gap);
  const above = videoArea(w, top) + 2 * videoArea((w - gap) / 2, low);
  const side = (w - gap) / 3;
  const beside = videoArea(side * 2, h) + 2 * videoArea(side, (h - gap) / 2);
  return above > beside * 1.01;
}

/** 균등 2~4개의 줄 높이('' 는 CSS 의 같은 높이 줄). 줄을 줄여도 영상 크기는 그대로다. 순수 함수. */
export function videoGridRows(n, w, h, { stack = false, top3 = false } = {}, gap = GRID_GAP) {
  if (!(w > gap && h > gap) || n < 2 || n > 4) return '';
  const px = (v) => `${Number(v.toFixed(3))}px`;
  if (n === 3 && top3) {
    const [top, low] = videoThreeRows(w, h, gap);
    return `${px(videoNeed(w, top))} ${px(videoNeed((w - gap) / 2, low))}`;
  }
  const rows = n === 2 && !stack ? 1 : 2;
  const cell = (h - gap * (rows - 1)) / rows;
  let need;
  if (n === 3) {
    const side = (w - gap) / 3;
    need = Math.max(videoNeed(side, cell), (videoNeed(side * 2, h) - gap) / 2);
  } else need = videoNeed(n === 2 && stack ? w : (w - gap) / 2, cell);
  return need < cell - VIDEO_FIT_SLACK ? Array(rows).fill(px(need)).join(' ') : '';
}

/**
 * 이 무대에서 영상들이 차지할 넓이 합(여백·조작 줄·레터박스 제외) — 도크 폭이나 메인 비율을 바꾸면 이득인지 견준다. 순수 함수.
 * layout — grid · focus(direction·ratio) · custom(hr·vr).
 */
export function videoTotal(n, w, h, { layout = 'grid', direction = 'left', ratio = 0.7, hr = 0.5, vr = 0.5 } = {}, gap = GRID_GAP) {
  if (!(w > gap && h > gap) || n < 1) return 0;
  if (n === 1) return videoArea(w, h);
  const k = n - 1;
  if (layout === 'focus') {
    if (isCinema(direction)) return videoArea(w, (h - gap) * ratio) + k * videoArea(cinemaTile(w, h, n, ratio, gap) ?? (w - gap * (k - 1)) / k, (h - gap) * (1 - ratio));
    return videoArea((w - gap) * ratio, h) + k * videoArea((w - gap) * (1 - ratio), (h - gap * (k - 1)) / k);
  }
  if (layout === 'custom') {
    const [a, b] = [(w - gap) * hr, (w - gap) * (1 - hr)];
    if (n === 2) return videoArea(a, h) + videoArea(b, h);
    const [c, d] = [(h - gap) * vr, (h - gap) * (1 - vr)];
    return n === 3 ? videoArea(a, h) + videoArea(b, c) + videoArea(b, d) : videoArea(a, c) + videoArea(b, c) + videoArea(a, d) + videoArea(b, d);
  }
  if (n === 2) return 2 * (stackTwoPanes(w, h, gap, 0) ? videoArea(w, (h - gap) / 2) : videoArea((w - gap) / 2, h));
  if (n === 3) {
    if (videoThreeOnTop(w, h, gap)) { const [top, low] = videoThreeRows(w, h, gap); return videoArea(w, top) + 2 * videoArea((w - gap) / 2, low); }
    const side = (w - gap) / 3;
    return videoArea(side * 2, h) + 2 * videoArea(side, (h - gap) / 2);
  }
  const cols = n === 4 ? 2 : n <= 9 ? 3 : 4, rows = Math.ceil(n / cols);
  return n * videoArea((w - gap * (cols - 1)) / cols, (h - gap * (rows - 1)) / rows);
}

/**
 * 화면이 고른 2·3분할 모양 — 무대 크기와 함께 Rust 에 보낸다(policy.rs GridShape). 화질 계단이 여기서 그린 칸 크기로 정해진다. 순수 함수.
 * 예전엔 Rust 가 무대 비율로 방향을 따로 어림해, 막대와 간격까지 빼고 고르는 화면과 비율 1.35~1.80 에서 어긋났다.
 * @returns {{ stackTwo: boolean, threeLow: number }} threeLow 는 큰 칸이 위일 때 아랫줄이 쓰는 높이의 몫, 왼쪽이면 0
 */
export function gridShape(w, h, { stackTwo, topThree } = {}, video = false) {
  return { stackTwo: Boolean(stackTwo), threeLow: topThree ? (video ? videoThreeRows : threeRows)(w, h)[1] / h : 0 };
}

/**
 * 영상 우선 배치의 채팅 도킹 — 본문 폭 → 처음 폭·처음 접힘·도킹할 때 남길 무대 폭(틈 8 포함). 순수 함수.
 * 처음 폭과 접힘은 저장된 값이 없을 때만 쓴다(splitter.js auto).
 */
export function videoChatDock(box) {
  return { width: box >= 1504 ? 352 : 320, fold: box < 1280, minStage: 480 + 8 };
}

/**
 * 입력칸 바로 위의 '보낼 곳' 글과 상태. 순수 함수. 실제로 붙은 방(linked)이 고른 패인의 방(room)과 같고 보낼 수 있을 때만 '보낼 곳'이다.
 * 로그인 전에는 입력 줄 대신 로그인 안내가 있어 비운다.
 */
export function chatToLine({ n = 0, name = '', room = '', linked = '', pending = false, state = '', connected = false, canSend = false, loggedIn = true }) {
  if (!loggedIn) return { text: '', state: '' };
  const who = `${n} ${name}`;
  if (!name || !room) return { text: '보낼 채팅방 없음', state: 'none' };
  if (!pending && linked === room) {
    if (connected && canSend) return { text: `보낼 곳 · ${who}`, state: 'ok' };
    if (connected) return { text: `${who} · 지금은 보낼 수 없음`, state: 'blocked' };
    if (state === 'failed' || state === 'disconnected') return { text: `${who} 연결 끊김 · 보낼 수 없음`, state: 'down' };
  }
  return { text: `${who} 연결 중 · 전송 대기`, state: 'wait' };
}

/** 이동 모션이 쓰는 영상 자리 — 채널 칸이 있는 패인은 그 위의 영상만. 아니면 그대로. video 는 영상 우선 배치, sub 는 좌우 포커스의 보조 칸. 순수 함수. */
export function cardVideoRect(r, overlay = false, video = false, sub = false) {
  if (video) {
    const g = paneGeometry(r.width, r.height);
    if (!g) return r;
    const left = r.left + g.x;
    const top = r.top + g.y;
    return { ...r, left, top, width: g.width, height: g.height, right: left + g.width, bottom: top + g.height };
  }
  const mode = deckMode(r.width, r.height, overlay, sub);
  if (!mode) return r;
  if (mode === 'slim') {
    // 막대까지 옮기면 판의 영상이 막대 높이의 절반만큼 내려앉았다가 도착할 때 튀어 올랐다.
    const width = slimVideoWidth(r.width, r.height) || r.width;
    const height = r.height - PANE_BAR_H;
    const left = r.left + (r.width - width) / 2;
    return { ...r, left, top: r.top, width, right: left + width, height, bottom: r.top + height };
  }
  const height = (r.width * 9) / 16;
  return { ...r, left: r.left, top: r.top, width: r.width, right: r.left + r.width, height, bottom: r.top + height };
}

// ── '영상 중심' 프리셋(.page-multilive[data-vf="quiet"], ml-quiet.js) ──
/** 프리셋의 메인 비율과 도크 폭. 도크 옆 틈(--ml-chat-gap)은 8px. */
export const QUIET_RATIO = 0.77;
export const QUIET_DOCK = 288;
export const DOCK_GAP = 8;
/** 균등 4개의 제목 줄 높이. */
export const QUIET_META_H = 46;

/**
 * 프리셋이 잠시 쓰는 메인 비율 — 77%. 2개는 보조 열이 채팅을 함께 담을 수 있는 폭(288~420)에 들도록 창 폭에 맞춰 조금 비켜 간다.
 * 켜기 전(저장된 비율·도크 320)보다 영상 넓이 합이 늘지 않으면 null(저장된 비율 그대로). 순수 함수.
 * share — 채팅을 보조 열에 두는가, open — 채팅이 옆에 열려 있는가. w·h 는 도크를 빼기 전 본문 크기.
 */
export function quietFocusRatio(n, w, h, saved, { share = true, open = true } = {}) {
  if (n < 2 || n > 4 || !(w > GRID_GAP && h > 0)) return null;
  const span = w - GRID_GAP;
  const both = n === 2 && share;
  const want = both ? Math.min(Math.max(QUIET_RATIO, Math.ceil((1 - 420 / span) * 1000) / 1000), Math.floor((1 - QUIET_DOCK / span) * 1000) / 1000) : QUIET_RATIO;
  const next = clampFocusRatio(want);
  const was = clampFocusRatio(saved);
  const total = (ratio, dock) => videoTotal(n, open ? w - dock : w, h, { layout: 'focus', ratio });
  const now = both && open && sharedDock(w, h, next) ? total(next, 0) : total(next, QUIET_DOCK + DOCK_GAP);
  return next !== was && now > total(was, 320 + DOCK_GAP) + 1 ? next : null;
}

/** 프리셋의 채팅 폭 — 288 로 줄여 영상이 커질 때만. 높이가 상한이라 그대로면 쓰던 폭(base)을 지키고, 더 좁게 쓰던 사람은 넓히지 않는다. 순수 함수. */
export function quietDockWidth(base, total) {
  return base > QUIET_DOCK && total(QUIET_DOCK) > total(base) + 1 ? QUIET_DOCK : base;
}

/** 균등 4개 — 남는 높이가 제목 줄(46px)보다 많을 때만 줄마다 그만큼 더 잡는다. 영상 크기는 그대로다. 순수 함수. */
export function quietGridMeta(w, h, gap = GRID_GAP) {
  if (!(w > gap && h > gap)) return null;
  const need = Number((((w - gap) * 9) / 32 + VIDEO_BAR_H).toFixed(3));
  if ((h - gap) / 2 - need < QUIET_META_H) return null;
  const row = `${Number((need + QUIET_META_H).toFixed(3))}px`;
  return { need, rows: `${row} ${row}` };
}
