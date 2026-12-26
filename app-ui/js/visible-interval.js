// 화면이 보일 때만 도는 주기 작업 — 창이 보이고(document.hidden 이 아님) 화면 조건이 참일 때만 setInterval 을 두고, 숨으면 거둔다.
//   예전엔 화면마다 같은 '보이면 걸고 숨으면 지우기'(visibilitychange·hidden 관찰·다시 켤 때 따라잡기)를 따로 적었다
//   (멀티채팅 개요·채팅 창 방송 확인·채널 방송 확인·인사이트·추가 서랍·멀티라이브 패인·화면 상태 신호·자동 새로고침·후원 미션).
//
// 다시 걸 때(숨었다 보일 때) 따라잡기 — catchUp:
//   'none'    주기만 새로 건다(다음 차례는 ms 뒤). 기본.
//   'always'  바로 한 번 돌리고 건다 — 숨은 동안 낡은 값(남은 시간·경과 시간)을 곧바로 맞춘다.
//   'overdue' 숨기 전에 잡아 둔 다음 차례를 넘겼을 때만 바로 한 번(1분 받기 같은 무거운 일).
//   함수     () => boolean — 참이면 바로 한 번.
//   keepDue  참이면 숨기 전에 잡아 둔 차례를 지킨다 — 다시 보이면 남은 시간만(지났으면 KEEP_DUE_MIN_MS 뒤) 기다린다. 긴 주기를
//            보일 때마다 처음부터 세면, 창을 자주 가리는 동안 한 번도 돌지 않는다.
//
// owner 에 부르는 모듈의 import.meta.url 을 주면 타이머 함수에 붙여 둔다(cviewOwner) — 화면 검사가 타이머를 만든 화면을 가린다.

const KEEP_DUE_MIN_MS = 3000; // 보이자마자 돌지 않게 두는 짧은 사이
const MODES = new Set(['none', 'always', 'overdue']);

/**
 * @param {() => void} fn 주기마다 부를 일
 * @param {number} ms 주기
 * @param {{
 *   when?: () => boolean,            // 창이 보일 때 더 볼 조건(화면이 보임·패널이 펼쳐짐 등)
 *   hiddenOf?: Element | Element[],  // 이 요소들의 hidden 이 바뀌면 다시 맞추고, 하나라도 hidden 이면 멈춘다
 *   catchUp?: 'none' | 'always' | 'overdue' | (() => boolean),
 *   onSync?: (on: boolean) => void,  // 맞출 때마다(타이머를 걸고 거두기 전에) — 숨는 순간·보이는 순간 할 일
 *   keepDue?: boolean,               // 다시 보일 때 남은 시간만 기다린다(기본 false)
 *   listen?: boolean,                // visibilitychange 에 스스로 맞춘다(기본 true)
 *   start?: boolean,                 // 만들 때 한 번 맞춘다(기본 true)
 *   owner?: string,                  // import.meta.url — 진단용
 * }} [opts]
 */
export function visibleInterval(fn, ms, opts = {}) {
  const { when = () => true, hiddenOf = null, catchUp = 'none', keepDue = false, onSync = null, listen = true, start = true, owner = '' } = opts;
  if (typeof catchUp !== 'function' && !MODES.has(catchUp)) throw new Error(`visibleInterval: 따라잡기 '${catchUp}'`);
  const hosts = hiddenOf ? [].concat(hiddenOf).filter(Boolean) : [];
  let timer = 0;
  let due = 0;
  let disposed = false;
  const run = () => {
    due = Date.now() + ms;
    fn();
  };
  if (owner) run.cviewOwner = owner;
  const wanted = () => !disposed && !document.hidden && hosts.every((el) => !el.hidden) && Boolean(when());

  const handle = {
    /** 지금 주기 타이머가 걸려 있는가. */
    get running() { return timer !== 0; },
    /** 다음 차례(Date.now 기준 ms) — 한 번도 걸지 않았으면 0. */
    get due() { return due; },
    /**
     * 조건에 맞춰 걸거나 거둔다. 보이면 true. catchUp 은 이번만 다른 규칙으로(예: 방금 받았으면 'none').
     * @param {{ catchUp?: 'none' | 'always' | 'overdue' | (() => boolean) }} [o]
     */
    sync({ catchUp: mode = catchUp } = {}) {
      const on = wanted();
      onSync?.(on);
      if (!on) {
        if (timer) { clearInterval(timer); clearTimeout(timer); timer = 0; }
        return false;
      }
      if (timer) return true;
      const now = Date.now();
      const catchNow = typeof mode === 'function' ? Boolean(mode())
        : mode === 'always' || (mode === 'overdue' && due > 0 && now >= due);
      if (keepDue && due > 0 && !catchNow) {
        const wait = Math.min(ms, Math.max(KEEP_DUE_MIN_MS, due - now));
        due = now + wait;
        const first = () => {
          timer = setInterval(run, ms);
          run();
        };
        if (owner) first.cviewOwner = owner;
        timer = setTimeout(first, wait);
        return true;
      }
      due = now + ms;
      timer = setInterval(run, ms);
      if (catchNow) run();
      return true;
    },
    /** 타이머·관찰을 모두 놓는다(다시 쓰지 않는다). */
    dispose() {
      disposed = true;
      if (timer) { clearInterval(timer); clearTimeout(timer); timer = 0; }
      if (listen) document.removeEventListener('visibilitychange', onVisibility);
      observer?.disconnect();
    },
  };
  const onVisibility = () => handle.sync();
  if (listen) document.addEventListener('visibilitychange', onVisibility);
  const observer = hosts.length ? new MutationObserver(() => handle.sync()) : null;
  for (const el of hosts) observer.observe(el, { attributes: true, attributeFilter: ['hidden'] });
  if (start) handle.sync();
  return handle;
}
