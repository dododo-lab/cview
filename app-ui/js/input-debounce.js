// 찾기 칸 입력을 잠깐 모아 한 번에 — 목록 화면(방송&클립·팔로잉·카테고리)의 찾기 칸이 글자마다 결과를 다시 맞추지 않게.
//   한글은 조합 중에도 낱자마다 input 이 와서 '릴카' 하나에 결과 칸을 너덧 번 다시 그렸다. 멈춘 뒤 한 번만 부른다.
//   Enter 는 기다리지 않는다 — 첫 결과를 여는 키(카테고리)가 아직 맞추지 않은 옛 결과를 열지 않게 그 자리에서 먼저 맞춘다.

/** 기본 대기(ms) — 연달아 치는 글자 사이(보통 100ms 안팎)는 모으고, 손을 떼면 바로 보이는 정도. */
export const INPUT_DEBOUNCE_MS = 120;

/**
 * `root` 안에서 `selector` 에 맞는 입력 칸의 input 을 모아 `apply(input)` 를 한 번 부른다(위임 — 다시 그려 칸이 바뀌어도 된다).
 * 돌려주는 flush() 는 기다리던 것을 바로 부른다.
 */
export function debounceInput(root, selector, apply, ms = INPUT_DEBOUNCE_MS) {
  let timer = 0;
  let target = null;
  const flush = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
    const input = target;
    target = null;
    apply(input);
  };
  root.addEventListener('input', (e) => {
    if (!e.target.matches?.(selector)) return;
    target = e.target;
    clearTimeout(timer);
    timer = setTimeout(flush, ms);
  });
  // 포착 단계 — 화면의 Enter 처리(첫 결과 열기)보다 먼저 맞춘다
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.target === target) flush();
  }, true);
  return flush;
}
