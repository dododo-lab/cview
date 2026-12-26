// 멀티라이브 포커스 레이아웃 계산 — 메인 1개 + 나머지 줄. 원본 MultiLiveFocusDirection / focusRatio.

export const FOCUS_DIRECTIONS = [
  { id: 'left', label: '메인 왼쪽' },
  { id: 'right', label: '메인 오른쪽' },
  { id: 'top', label: '메인 위' },
  { id: 'bottom', label: '메인 아래' },
];
export const FOCUS_RATIO = Object.freeze({ min: 0.45, max: 0.85 });

export function clampFocusRatio(r) {
  if (!Number.isFinite(r)) return 0.7;
  return Math.min(FOCUS_RATIO.max, Math.max(FOCUS_RATIO.min, r));
}

/** 시네마 — 메인이 위·아래인 배치. 저장값은 포커스와 같은 'focus' 이고 방향으로 가른다. */
export const isCinema = (direction) => direction === 'top' || direction === 'bottom';

/** 서브 줄 끝 "채널 추가" 칸의 트랙 — 서브 패인보다 좁게. */
export const FOCUS_ADD_TRACK = 'minmax(72px, 0.4fr)';

/**
 * 패인 수·방향·비율 → CSS grid 템플릿과 패인별 위치(0 = 메인). 순수 함수.
 * withAdd 면 서브 줄 끝(가로 줄은 오른쪽, 세로 줄은 아래)에 채널 추가 칸을 하나 더 둔다.
 * tile — 시네마 서브 칸의 폭(px, cinemaTile). 주면 그 폭으로 가운데에 모은다.
 * @returns {{ columns: string, rows: string, areas: Array<{row: string, column: string}>, add: {row: string, column: string} | null }}
 */
export function focusGrid(count, direction, ratio, withAdd = false, tile = null) {
  const r = clampFocusRatio(ratio);
  const k = Math.max(1, count - 1);
  const main = `${r.toFixed(3)}fr`;
  const side = `${(1 - r).toFixed(3)}fr`;
  const strip = withAdd ? `repeat(${k}, 1fr) ${FOCUS_ADD_TRACK}` : `repeat(${k}, 1fr)`;
  const areas = [];
  const vertical = isCinema(direction);
  const mainFirst = direction === 'left' || direction === 'top' || !direction;
  const mainLine = mainFirst ? '1' : '2';
  const stripLine = mainFirst ? '2' : '1';
  if (vertical) {
    const at = tile ? 2 : 1; // 양쪽 여백 열
    areas.push({ row: mainLine, column: '1 / -1' });
    for (let i = 0; i < k; i++) areas.push({ row: stripLine, column: String(i + at) });
    const add = withAdd ? { row: stripLine, column: String(k + at) } : null;
    return { columns: tile ? `1fr repeat(${k}, ${tile}px)${withAdd ? ` ${FOCUS_ADD_TRACK}` : ''} 1fr` : strip, rows: mainFirst ? `${main} ${side}` : `${side} ${main}`, areas, add };
  }
  areas.push({ row: '1 / -1', column: mainLine });
  for (let i = 0; i < k; i++) areas.push({ row: String(i + 1), column: stripLine });
  const add = withAdd ? { row: String(k + 1), column: stripLine } : null;
  return { columns: mainFirst ? `${main} ${side}` : `${side} ${main}`, rows: strip, areas, add };
}

/** '영상에 맞추기'가 서브 줄에 남기는 높이 — 옆으로 넓고 낮은 무대에서 서브가 알아볼 수 없게 납작해지지 않게. */
export const CINEMA_STRIP_MIN = 132;

/** 시네마 메인이 검은 띠 없이 16:9 로 꽉 차는 비율. 무대가 낮으면 서브 줄 높이를 먼저 남긴다. 순수 함수. */
export function cinemaFit(stageW, stageH, gap = 6) {
  const h = stageH - gap;
  if (!(stageW > 0) || !(h > 0)) return null;
  return clampFocusRatio(Math.min((stageW * 9) / 16 / h, 1 - CINEMA_STRIP_MIN / h));
}

/**
 * 시네마 서브 칸의 폭 — 줄 높이에 맞는 16:9. 칸을 똑같이 늘이면 영상 양옆이 검게 비었다.
 * 똑같이 나눈 칸이 이미 이보다 좁으면 null(줄을 나눠 쓴다). 순수 함수.
 */
export function cinemaTile(stageW, stageH, count, ratio, gap = 6) {
  const k = Math.max(1, count - 1);
  const w = Math.round(((stageH - gap) * (1 - clampFocusRatio(ratio)) * 16) / 9);
  return w > 0 && w * k + gap * (k + 1) < stageW ? w : null;
}

/**
 * 분할선 자리 — 앞 칸의 몫 pos(0~1) → 두 칸 사이 간격의 한가운데에 놓이는 left·top. 순수 함수.
 * 그리드는 간격을 뺀 폭을 나누므로 무대 폭의 백분율로만 두면 끝 비율(85%)에서 2px 어긋났다. thick 은 분할선 두께.
 */
export function dividerOffset(pos, gap = 6, thick = 8) {
  return `calc(${(pos * 100).toFixed(2)}% + ${(gap * (0.5 - pos) - thick / 2).toFixed(2)}px)`;
}

/** 무대 안 위치(px) → 앞 칸의 몫. dividerOffset 의 역. 숨었거나 간격보다 좁은 무대면 null. 순수 함수. */
export function trackFraction(at, span, gap = 6) {
  return span > gap ? (at - gap / 2) / (span - gap) : null;
}

/** 드래그 위치(앞 칸의 몫 0~1) → 메인 비율. */
export function ratioFromPointer(direction, fx, fy) {
  switch (direction) {
    case 'right': return clampFocusRatio(1 - fx);
    case 'top': return clampFocusRatio(fy);
    case 'bottom': return clampFocusRatio(1 - fy);
    default: return clampFocusRatio(fx);
  }
}

/** 사용자 배치 그리드 분할선의 비율 범위 — 한 칸이 너무 좁아지지 않게. */
export const GRID_RATIO = Object.freeze({ min: 0.2, max: 0.8 });

/**
 * 사용자 배치 분할선 끌기 — 포인터 위치(화면 좌표)와 무대 사각형 → 그 축의 비율. axis 'h' 는 열 너비(가로 위치), 'v' 는 줄 높이.
 * gap 은 칸 사이 간격. 무대 크기가 0 이면(숨은 무대) null. 순수 함수.
 */
export function gridRatioFromPointer(axis, rect, x, y, gap = 0) {
  const frac = axis === 'h' ? trackFraction(x - rect.left, rect.width, gap) : trackFraction(y - rect.top, rect.height, gap);
  if (frac == null) return null;
  return Math.min(GRID_RATIO.max, Math.max(GRID_RATIO.min, frac));
}

/** 메인 아래 채널 정보 칸의 최소 높이 — 이보다 낮게 남으면 정보 칸 없이 메인이 칸을 다 쓴다(채널 카드 한 장 높이). */
export const FOCUS_INFO_MIN = 96;

/** 정보 칸 높이 → 보이는 양. 'compact' 는 이름·제목·지표와 탭이 스크롤 없이 들어가게 줄인다(multilive.css [data-density]). 순수 함수. */
export const focusInfoDensity = (h) => (h < 140 ? 'compact' : 'normal');

/**
 * 메인 왼쪽·오른쪽 포커스 — 메인 칸은 무대 높이를 다 받는데 16:9 영상은 폭이 정하는 높이까지만 차서 위아래가 검은 띠였다.
 * 메인 영상을 폭에 맞는 16:9 높이로 줄이고 남는 높이를 아래 정보 칸으로 돌린다. 순수 함수.
 * 무대 열은 `r fr (1-r) fr` + 간격(gap) 하나라 메인 열 폭은 (폭 - 간격) × r 이다.
 * bar — 영상 아래에 늘 붙는 조작 막대의 높이(ml-shared.js PANE_BAR_H). 빼놓으면 영상이 그만큼 낮아져 좌우가 검게 빈다.
 * @returns {{ videoH: number, infoH: number } | null} 정보 칸이 FOCUS_INFO_MIN 보다 낮으면 null(예전 배치)
 */
export function focusInfoSplit(stageW, stageH, ratio, gap = 6, bar = 0) {
  const mainW = (stageW - gap) * clampFocusRatio(ratio);
  if (!(mainW > 0) || !(stageH > 0)) return null;
  const videoH = Math.ceil((mainW * 9) / 16) + bar;
  const infoH = Math.floor(stageH - videoH - gap);
  return infoH >= FOCUS_INFO_MIN ? { videoH, infoH } : null;
}

/** 공유 도크의 치수 — 조건을 보지 않고 셈만 한다(분할선을 끄는 동안은 이 값을 그대로 쓴다). 순수 함수. */
export function sharedDockParts(w, h, ratio, gap = 6, bar = 44) {
  const side = (w - gap) * (1 - Number(clampFocusRatio(ratio).toFixed(3))); // 그리드 열(focusGrid)과 같은 자릿수로
  const first = Math.ceil((side * 9) / 16) + bar;
  return { side, first, rest: h - first - gap };
}

/**
 * 좌우 포커스 2개 — 보조 영상(과 조작 줄) 아래 빈 자리에 도킹 채팅을 둘 수 있는가. 순수 함수.
 * w 는 도크를 빼기 전 본문 폭, h 는 무대 높이다. 채팅을 뺀 무대 폭을 넣으면 답이 입력을 바꿔 크기 관찰자가 진동한다.
 * @returns {{ side: number, first: number, rest: number } | null} 보조 열 폭 · 보조 칸 높이 · 채팅 높이
 */
export function sharedDock(w, h, ratio, gap = 6, bar = 44) {
  if (!(w > gap && h > 0)) return null;
  const p = sharedDockParts(w, h, ratio, gap, bar);
  return p.side < 288 || p.side > 420 || p.rest < 300 || w - gap - p.side < 480 ? null : p;
}
