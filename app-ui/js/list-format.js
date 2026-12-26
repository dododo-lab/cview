// 목록 글자 — 방송 경과 시간·시청자 수·수 축약. 순수 함수(DOM 없음)라 단위 테스트(tools/js-unit)가 바로 가져온다.
//   [1.0] cards.js 에서 옮겼다(내용 그대로). cards.js 가 다시 내보낸다.

/** 방송 경과 시간 — `openDate`(RFC3339) 기준 "2시간 5분" / "35분". 알 수 없으면 ''. */
export function uptimeText(openDate, now = Date.now()) {
  const t = Date.parse(openDate || '');
  if (!Number.isFinite(t)) return '';
  const min = Math.floor((now - t) / 60000);
  if (min < 1) return '방금 시작';
  if (min < 60) return `${min}분`;
  const h = Math.floor(min / 60);
  return `${h}시간${min % 60 ? ` ${min % 60}분` : ''}`;
}

/** [63차] 시청자 수 — 정확한 정수에 세 자리 쉼표(15,550 → "15,550"). Rust `format_viewer_count` 와 같은 결과 —
 *  서버 문구(viewerCountText)가 없을 때·여러 방송 합계·평균에 쓴다. 예전 축약(1.5만)은 근삿값이라 바꿨다. */
export function viewerCountLabel(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v).toLocaleString('ko-KR') : '0';
}

/** 한국어 수 축약 — 12,345 → "1.2만" (팔로워·조회·추천 같은 시청자 아닌 수 — [63차] 시청자 수는 viewerCountLabel). */
export function compactCount(n) {
  if (n >= 10000) return `${(Math.floor(n / 1000) / 10).toFixed(1).replace(/\.0$/, '')}만`;
  if (n >= 1000) return `${(Math.floor(n / 100) / 10).toFixed(1).replace(/\.0$/, '')}천`;
  return String(n);
}
