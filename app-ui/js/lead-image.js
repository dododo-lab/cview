// 대표 카드(라이브 스포트라이트·팔로잉 강조 보기의 첫 칸)의 큰 그림.
//   이미 보이는 카드는 큰 그림을 다 받은 뒤에 갈아 끼운다. src 를 바로 바꾸면 받는 동안 큰 칸이 빈다(motion.js 가 새 그림이 올 때까지 숨긴다).
//   2026-12-25 live.js(growHero·drawsLarge)에서 옮겼다.
import { imageSrc } from './dom.js';

export class LeadImage {
  /** @param {() => void} repaint 큰 그림을 다 받았을 때 다시 그리는 함수 */
  constructor(repaint) {
    this.repaint = repaint;
    this.large = new Map(); // 채널 → 큰 그림으로 그린 썸네일 주소
    this.growing = null; // 받는 중인 그림 { id, url, img }
  }

  /** 첫 칸에 오른 방송의 큰 그림을 준비한다. `list` 는 카드가 놓인 곳 — 아직 그리지 않은 카드면 처음부터 큰 그림으로 그린다. */
  grow({ channelId: id, thumbnailUrl: url }, list) {
    if (this.large.has(id) || (this.growing?.id === id && this.growing.url === url)) return;
    const src = imageSrc(url, 'hero');
    if (!src) return;
    if (!list?.querySelector(`.card[data-channel-id="${CSS.escape(id)}"] .thumb > img`)) { this.large.set(id, url); return; }
    const img = new Image();
    this.growing = { id, url, img }; // 갈아 끼울 때까지 붙잡는다 — 받은 그림이 먼저 버려지지 않게
    const end = (ok) => {
      if (this.growing?.img !== img) return;
      this.growing = null;
      if (!ok) return;
      this.large.set(id, url);
      this.repaint();
    };
    img.onload = () => end(true);
    img.onerror = () => end(false);
    img.referrerPolicy = 'no-referrer';
    img.src = src;
  }

  /** 큰 그림으로 그리는 카드인가 — 첫 칸(leadId), 그리고 첫 칸에서 내려왔지만 썸네일이 그대로인 카드(작은 그림을 다시 받느라 비지 않게). */
  has({ channelId: id, thumbnailUrl: url }, leadId) {
    if (!this.large.has(id)) return false;
    if (id === leadId) this.large.set(id, url);
    return this.large.get(id) === url;
  }
}
