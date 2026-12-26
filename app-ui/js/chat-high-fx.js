// 고액 후원(10만 치즈 이상) 이펙트를 채팅 목록에 붙인다 — 단일 채팅(chat-flow.js)·멀티채팅 통합(multichat-merged.js)·
// 멀티라이브 통합·칸(ml-multichat.js)이 함께 쓴다. 그리기는 fx-renderer.js 가 한다.
// - 목록(.chat-list) 안에는 아무것도 넣지 않는다. 목록 바로 앞에 같은 자리·크기의 상자(.high-fx-host)를 형제로 띄운다 —
//   자식 수(줄 상한)·마지막 줄(묶음 잇기)·scrollHeight(바닥 따라가기)와 `.chat-list + .chat-jump` 규칙이 그대로다.
// - 부르는 쪽은 실시간 줄만, 바닥을 따라가는 중에만, 거르기·줄 상한·바닥 맞추기가 끝난 뒤에 넘긴다.
// - 상자·관찰자는 그 목록에 첫 고액 후원이 올 때 만든다. 오지 않는 목록은 비용이 없다.
import { chatFollower } from './chat-follow.js';
import { motionReduced } from './motion.js';
import { createHighDonationFx, highDonationTier } from './fx-renderer.js';

const byList = new WeakMap(); // 목록 → { fx, drop }
// 창 전체에서 한 목록만 재생한다(입자 상한 196개) — 그리드·칸 여러 개에 한꺼번에 와도 겹쳐 그리지 않는다.
let owner = null;

/** 이펙트를 낼 후원인가 — 구독은 같은 6단계 색(ev-lv-6)이어도 아니고, 금액 비공개·0·10만 미만도 아니다. */
export function isHighDonation(m) {
  return m?.kind === 'donation' && highDonationTier(m.donationAmount) > 0;
}

/**
 * 방금 목록 끝에 붙인 줄 가운데 고른 후원의 줄을 찾는다 — 붙인 직후, 다른 줄(안내)이 더 붙기 전에 부른다.
 * 끝에서부터 세므로 줄 상한이 앞줄을 잘랐어도 맞는다.
 * @param {{ m: any, back: number, src?: string }[]} picks back — 끝에서 몇 번째 줄인가(1 이 마지막)
 */
export function highDonationLines(list, picks) {
  const kids = list.children;
  const out = [];
  for (const { m, back, src = '' } of picks) {
    const line = kids[kids.length - back];
    if (line?.matches('.chat-line.ev-lv-6.donation') && line.dataset.id === String(m.id) && (line.dataset.src || '') === src) out.push({ m, line });
  }
  return out;
}

function fxOf(list) {
  let e = byList.get(list);
  if (e) return e.fx;
  const host = document.createElement('div');
  host.className = 'high-fx-host';
  host.setAttribute('aria-hidden', 'true');
  list.before(host);
  const follower = chatFollower(list);
  // 도는 중에 위로 올려 읽기 시작하면(따라가기가 풀린다) 멈춘다
  const fx = createHighDonationFx(host, { scope: list, motionReduced, isBlocked: () => !(follower.stuck && follower.enabled()) });
  const place = () => {
    // CSS 로 숨은 목록([hidden] 이 아닌 display:none — 채팅 숨김 보기)도 크기 0 으로 안다
    if (!list.clientHeight) fx.stop();
    host.style.left = `${list.offsetLeft}px`;
    host.style.top = `${list.offsetTop}px`;
    host.style.width = `${list.offsetWidth}px`;
    host.style.height = `${list.offsetHeight}px`;
  };
  place();
  // 공지·입력 안내가 뜨거나 분할선을 끌면 목록 크기가 바뀐다 — 상자를 따라 맞춘다
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
  ro?.observe(list);
  e = { fx, drop() { ro?.disconnect(); fx.destroy(); host.remove(); } };
  byList.set(list, e);
  return fx;
}

/** 고른 줄의 이펙트를 낸다. 다른 목록이 재생 중이면 단계가 같거나 높을 때만 넘겨받는다(앞 목록은 멈춘다). */
export function playHighDonations(list, lines) {
  for (const { m, line } of lines) {
    // 줄 상한에 잘렸거나 검색·이 사람만 보기·숨은 목록에 가려 보이지 않는 줄은 뺀다
    if (line.parentNode !== list || !line.getClientRects().length) continue;
    const fx = fxOf(list);
    if (owner && owner !== fx) {
      if (owner.tier > highDonationTier(m.donationAmount)) continue;
      owner.stop();
    }
    owner = fx;
    fx.play(m, { card: line.querySelector('.ev-card') });
  }
}

/** 재생·대기를 멈춘다 — 채널 전환·지우기·보기 바꾸기. */
export function stopHighDonation(list) {
  byList.get(list)?.fx.stop();
}

/** 목록을 버릴 때 — 상자·관찰자까지 걷는다. */
export function dropHighDonation(list) {
  const e = byList.get(list);
  if (!e) return;
  byList.delete(list);
  if (owner === e.fx) owner = null;
  e.drop();
}
