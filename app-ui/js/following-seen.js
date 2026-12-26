// 팔로잉 '지난번 뒤로 새로 켜진 방송' — 앱을 마지막으로 가린(닫거나 다른 앱으로 간) 시각을 기억해, 그 뒤에 시작한 방송에 NEW 를 단다.
// 기준은 이번 실행을 연 때 읽은 값이라 실행 중에는 바뀌지 않는다(실행 중 켜진 방송도 NEW). 처음 실행이면 아무것도 달지 않는다.
const KEY = 'cview.following.seenAt';

function read() {
  try {
    const v = Number(localStorage.getItem(KEY));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch { return null; }
}

const baseline = read();

function mark() {
  try { localStorage.setItem(KEY, String(Date.now())); } catch { /* 이번 실행만 */ }
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', mark);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') mark(); });
  // 처음 실행 — 다음 실행부터 비교할 기준을 남긴다.
  if (baseline == null) mark();
}

/** 지난번 뒤로 시작한 방송인가. 순수 판정(기준을 넘기면 그 값으로). */
export function isNewLive(live, since = baseline) {
  if (since == null || !live || !live.openDate) return false;
  const t = Date.parse(live.openDate);
  return Number.isFinite(t) && t > since;
}
