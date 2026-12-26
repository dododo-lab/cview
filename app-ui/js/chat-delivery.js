// 추가 세션은 창별 키를 쓴다. 창 하나에 IPC 구독 하나만 유지하고
// 같은 세션을 보는 여러 패널과 통합 목록은 같은 순서로 받는다.
import { listenHere } from './api.js';

let current = null;

function openBus() {
  const bus = { panels: new Map(), feeds: new Set() };
  bus.receive = (payload) => {
    if (current !== bus || !payload?.event) return;
    const sinks = bus.panels.get(payload.session);
    // 구독자가 자기 구독을 해제해도 나머지 소비자에게는 전달한다.
    for (const feed of bus.feeds) {
      try { feed(payload); } catch (err) { console.error(err); }
    }
    if (sinks) for (const consume of sinks) {
      try { consume(payload.event); } catch (err) { console.error(err); }
    }
  };
  return bus;
}

// 구독 등록이 실패하면 다음 연결 요청에서 재시도한다.
export function sessionDeliveryReady() {
  const bus = current;
  if (!bus) return Promise.resolve();
  if (!bus.ready) {
    bus.ready = listenHere('chat://session-event', bus.receive).catch(err => {
      bus.ready = null;
      throw err;
    });
  }
  return bus.ready;
}

function subscribe(session, consume) {
  const bus = current ??= openBus();
  const sinks = session ? bus.panels.get(session) || new Set() : bus.feeds;
  if (session) bus.panels.set(session, sinks);
  sinks.add(consume);
  sessionDeliveryReady().catch(() => {});
  return async () => {
    if (!sinks.delete(consume)) return;
    if (session && !sinks.size) bus.panels.delete(session);
    if (bus.panels.size || bus.feeds.size || current !== bus) return;
    current = null;
    const off = await bus.ready;
    if (typeof off === 'function') await off();
  };
}

export const listenSession = (session, handler) => subscribe(session, handler);
export const listenSessionFeed = handler => subscribe(null, handler);
