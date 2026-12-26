// 응원 센터 입구 — 시트 본체(support-hub.js 와 탭·충전·보내기 모듈 10개, ~85KB)는 처음 열 때 불러온다(1.0 화면 구조 개편).
//   시청 화면·채팅 입력창·멀티라이브가 이 파일만 가져와 시작 때 응원 센터 모듈을 받아 평가하지 않는다. 채팅 입력창의 빠른 메뉴
//   (support-hub-quick.js)는 작고 자주 열려 그대로 바로 불러 둔다.
//   연 단추(opener)는 부를 때 바로 정한다 — 불러오는 사이 초점이 옮겨 가도 닫을 때 처음 누른 단추로 돌아가게.
import { toast } from './dom.js';
import { commerceEnabled } from './support.js';

/** @typedef {{ channelId: string, channelName?: string, imageUrl?: string, liveTitle?: string, pane?: number }} SupportTarget */

/** @type {(() => SupportTarget[])|null} */
let targetsProvider = null;
/** @type {Promise<typeof import('./support-hub.js')>|null} */
let loading = null;

function load() {
  if (!loading) {
    loading = import('./support-hub.js').catch((err) => {
      loading = null; // 다음 누름에서 다시 시도
      throw err;
    });
  }
  return loading;
}

/**
 * 멀티라이브가 열린 패인의 스트리머 목록을 알려 준다 — 응원 센터 머리의 '받는 사람 바꾸기'에 쓴다(support-hub.js 로 넘긴다).
 * @param {(() => SupportTarget[])|null} fn
 */
export function registerSupportTargets(fn) {
  targetsProvider = fn;
}

/**
 * 응원 센터를 연다(처음이면 모듈을 불러온 뒤).
 * @param {{ channelId: string, channelName?: string, imageUrl?: string, liveTitle?: string, tab?: string,
 *   opener?: HTMLElement|null, multi?: boolean, amount?: number }} o
 */
export function openSupportHub(o) {
  if (!commerceEnabled() || !o || !o.channelId) return Promise.resolve();
  const opener = o.opener || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  return load().then((m) => {
    m.registerSupportTargets(targetsProvider);
    m.openSupportHub({ ...o, opener });
  }, (err) => {
    console.error('응원 센터 모듈을 불러오지 못했습니다', err);
    toast('응원 센터를 불러오지 못했습니다. 다시 눌러 주세요.');
  });
}
