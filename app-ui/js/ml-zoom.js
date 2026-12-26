// 멀티라이브 — '한 채널 크게'를 Rust 에 알리기(multilive_set_zoom). 크게 본 채널에 화질 상한·디코딩 예산을 몰아 주려면 Rust 가
//   어느 세션이 크게 보이는지 알아야 한다. 1.0 화면 구조 개편 — 예전엔 MultiLivePage 프로토타입에 붙인 syncZoom(ml-layout.js
//   layoutMethods)이 페이지의 zoom* 필드 여섯 개를 직접 썼다. 순번·보낸 목표·실패 횟수·재시도 타이머·요청 토큰은 이 객체가 갖고,
//   페이지에서 읽는 것(지금 크게 볼 세션·그리기·최신 상태)은 host 로만 읽는다. 동작·시간은 그대로다.
import { api } from './api.js';
import { visibleSessions } from './ml-view-picker.js';

/**
 * @typedef {object} ZoomHost
 * @property {(view: Array<{ id: string, slot: number|null }>) => string|null} target 지금 크게 볼 세션 id(없으면 null)
 * @property {(state: any) => void} render 명령 응답(새 상태)을 그린다
 * @property {() => any} latest 페이지의 최신 상태(재시도 때 다시 맞춘다)
 */

export class MultiLiveZoom {
  /** @param {ZoomHost} host */
  constructor(host) {
    this.host = host;
    /** 마지막으로 쓴 요청 순번 — Rust 가 적용한 순번(state.zoomSeq)보다 작으면 따라 올린다. */
    this.seq = 0;
    /** @type {string|null|undefined} 보냈지만 아직 맞춰지지 않은 목표(undefined 는 보낸 것 없음) */
    this.sent = undefined;
    this.sentSeq = 0;
    /** @type {{ want: string|null, n: number }|null} */
    this.fails = null;
    this.retry = 0;
    /** 요청마다 새 토큰 — 늦게 온 앞 요청의 실패가 지금 목표의 재시도에 섞이지 않게. */
    this.tok = {};
  }

  /** @param {any} state 렌더할 상태 @param {Array<{ id: string, slot: number|null }>} view 보이는 세션 */
  sync(state, view) {
    const want = this.host.target(view);
    const applied = state.zoomSeq || 0;
    // 새로 고침 뒤에도 Rust 가 이미 적용한 순번보다 큰 순번을 쓰게 한다.
    if (!(this.seq >= applied)) this.seq = applied;
    const inFlight = this.sent !== undefined && applied < (this.sentSeq || 0);
    if (want === (state.zoomId || null) && (!inFlight || this.sent === want)) {
      this.sent = undefined; this.fails = null; clearTimeout(this.retry); return;
    }
    if (this.sent === want) return;
    if (this.fails && this.fails.want !== want) this.fails = null; // 다른 목표로 바뀌면 실패 횟수는 새로
    this.sent = want;
    clearTimeout(this.retry);
    // 실패하면 같은 목표를 몇 번만(1·2·4초 뒤) 다시 보낸다(39차 C08) — 예전엔 한 번 실패하면 같은 확대 상태 동안 다시 보내지
    // 않아, 화면은 한 채널을 크게 보이는데 Rust 는 화질 상한·디코딩 예산을 그리드 기준으로 둔 채 남았다. 목표가 바뀌거나
    // 맞춰지면 재시도를 거둔다. 명령이 없는 환경(계속 실패)은 세 번 뒤 멈추고, 목표가 바뀌면 다시 보낸다.
    // [55차 C] 요청마다 토큰 — A → B → A 로 돌아오면 첫 A 의 실패가 두 번째 A 의 재시도 횟수에 더해지고, 그 타이머가 두 번째 A 가
    //   기다리는 중에 세 번째를 보냈다(감사 2037-CORR02).
    const tok = this.tok = {};
    const seq = this.sentSeq = ++this.seq;
    api.multiLiveSetZoom(want, seq).then((s) => {
      // 더 새 요청이 나갔으면 실패 횟수는 그 요청 몫이다 — 상태는 rev 로 걸러 그대로 그린다.
      if (this.tok === tok) this.fails = null;
      this.host.render(s);
    }).catch(() => {
      if (this.sent !== want || this.tok !== tok) return;
      const fails = (this.fails && this.fails.want === want ? this.fails.n : 0) + 1;
      this.fails = { want, n: fails };
      if (fails > 3) return;
      this.retry = setTimeout(() => {
        if (this.sent !== want || this.tok !== tok) return;
        this.sent = undefined;
        const latest = this.host.latest();
        this.sync(latest, visibleSessions(latest));
      }, 1000 * 2 ** (fails - 1));
    });
  }
}
