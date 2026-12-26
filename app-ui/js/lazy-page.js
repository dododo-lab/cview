// 드물게 여는 화면을 처음 열 때 불러온다(동적 import) — 시작 때 모든 화면 모듈을 받아 평가하지 않게(1.0 화면 구조 개편).
//   화면 틀(<section data-page>)은 index.html 에 그대로 있고, 이 자리표시 객체가 pages[id] 에 들어가 라우터가 root 를 숨기고
//   보인다. 처음 show() 에서 모듈을 불러와 진짜 화면 객체를 만들고, 그 뒤로는 모든 호출을 그 객체로 넘긴다.
//   - forward: 불러오기 전에는 할 일이 없는 메서드(다음 show 가 새로 그린다) — 불러온 뒤에만 넘긴다.
//   - replay: 불러오기 전에 온 창 이벤트(예: cview:settings-group)를 모아 두었다가 화면을 만든 직후 다시 보낸다 —
//     화면 객체가 생성자에서 듣는 이벤트라, 첫 진입과 같은 차례에 보낸 신호를 잃지 않게.
//   CSP 는 script-src 'self' — import('./x.js') 는 같은 출처 모듈이라 허용된다(eval·new Function 은 쓰지 않는다).
import { errorState } from './cards.js';
import { toast } from './dom.js';

/**
 * @template T
 * @param {HTMLElement} root 화면 틀
 * @param {() => Promise<T & { show: Function }>} load 모듈을 불러와 화면 객체를 만든다
 * @param {{ label?: string, forward?: string[], replay?: string[], acceptsParams?: boolean }} [opts]
 */
export function lazyPage(root, load, { label = '화면', forward = [], replay = [], acceptsParams = false } = {}) {
  /** @type {any} */
  let real = null;
  /** @type {Promise<any>|null} */
  let loading = null;
  /** @type {CustomEvent[]} */
  let queued = [];
  const remember = (/** @type {Event} */ e) => { queued.push(new CustomEvent(e.type, { detail: /** @type {CustomEvent} */ (e).detail })); };
  for (const type of replay) window.addEventListener(type, remember);

  function ensure() {
    if (real) return Promise.resolve(real);
    if (!loading) {
      loading = load().then((page) => {
        real = page;
        for (const type of replay) window.removeEventListener(type, remember);
        const events = queued;
        queued = [];
        for (const e of events) window.dispatchEvent(e);
        return page;
      }, (err) => {
        loading = null; // 다음 진입에서 다시 시도
        console.error(`${label} 모듈을 불러오지 못했습니다`, err);
        toast(`${label}을 불러오지 못했습니다. 다시 열어 주세요.`);
        throw err;
      });
    }
    return loading;
  }

  /** @type {Record<string, any>} */
  const stub = {
    root,
    acceptsParams,
    /** 불러온 진짜 화면 객체(없으면 null). */
    get loaded() { return real; },
    ensure,
    /** @param {...any} args */
    show(...args) {
      if (real) return real.show(...args);
      return ensure().then((page) => page.show(...args), (err) => {
        // 빈 화면으로 두지 않는다 — '다시 시도'는 app.js 가 이 show 로 잇는다
        const body = root.querySelector('.page-body');
        if (body) body.innerHTML = errorState(`${label}을 불러오지 못했습니다`, err);
      });
    },
  };
  for (const name of forward) {
    stub[name] = (/** @type {any[]} */ ...args) => (real ? real[name](...args) : undefined);
  }
  return stub;
}
