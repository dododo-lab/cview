// 방송 여부와 관계없이 채널마다 공개된 최신 글 하나를 모은다.
import { api } from './api.js';
import { esc, safeUrl, imageSrc, toast } from './dom.js';
import { compactCount, friendlyError } from './cards.js';
import { CHANNEL_SOCIAL_EVENT } from './channel-actions.js';
import { relativeDate } from './channel.js';
import { avatarImg } from './pages-common.js';
import { patchParts } from './live-grid.js';

const OPEN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 16 17 7M9.5 7H17v7.5"/></svg>';
const PAGE = 6;
const TTL = 5 * 60 * 1000;
const timestamp = (p) => Date.parse(p.createdAt || '') || 0;

function card({ channel: c, post: p }) {
  const photo = (p.images || []).map(safeUrl).find(Boolean);
  const text = (p.content || '').trim() || (photo ? '사진을 올렸습니다' : '첨부 글 보기');
  const date = relativeDate(p.createdAt);
  return `<button type="button" class="follow-post" data-post="${esc(p.postId)}" data-owner="${esc(c.channelId)}">
    <span class="fp-head">${avatarImg(safeUrl(c.channelImageUrl))}<b class="ellipsis">${esc(c.channelName)}</b>
      ${date ? `<time datetime="${esc(p.createdAt)}" title="${esc(new Date(p.createdAt).toLocaleString('ko-KR'))}">${esc(date)}</time>` : ''}</span>
    <span class="fp-preview"><span>${esc(text.slice(0, 300))}</span>
      ${photo ? `<img loading="lazy" decoding="async" src="${esc(imageSrc(photo, 'static'))}" alt="" referrerpolicy="no-referrer">` : ''}</span>
    <span class="fp-foot">추천 ${esc(compactCount(p.likeCount || 0))} · 댓글 ${esc(compactCount(p.commentCount || 0))}<span class="fp-open" title="치지직에서 열기">${OPEN_ICON}<span class="sr-only">치지직에서 열기</span></span></span>
  </button>`;
}

export class FollowingPosts {
  constructor(root) {
    this.root = root;
    this.el = document.createElement('section');
    this.el.className = 'follow-posts';
    this.el.setAttribute('aria-label', '최신 커뮤니티 글');
    this.el.innerHTML = `<div class="fp-bar"><h2>최신 커뮤니티 글</h2><span>채널마다 하나씩, 누르면 치지직에서 열립니다</span></div>
      <div class="fp-grid"></div>
      <div class="fp-note"><div class="fp-status" role="status"></div><button class="btn" data-fp-retry hidden>다시 시도</button></div>
      <button class="btn" data-fp-more hidden>더 보기</button>`;
    this.grid = this.el.querySelector('.fp-grid');
    this.status = this.el.querySelector('.fp-status');
    this.retry = this.el.querySelector('[data-fp-retry]');
    this.more = this.el.querySelector('[data-fp-more]');
    this.el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-post]');
      if (b) {
        const url = `https://chzzk.naver.com/${encodeURIComponent(b.dataset.owner)}/community/detail/${encodeURIComponent(b.dataset.post)}`;
        api.openExternal(url).catch((err) => toast(friendlyError(err)));
      } else if (e.target === this.retry) { this.checked = 0; this.load(); }
      else if (e.target === this.more) {
        const index = this.grid.children.length;
        this.limit += PAGE;
        this.draw();
        this.grid.children[index]?.focus();
      }
    });
    this.observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) this.load();
    }, { root, rootMargin: '400px' });
    window.addEventListener(CHANNEL_SOCIAL_EVENT, ({ detail }) => {
      if (typeof detail?.following !== 'boolean') return;
      this.run = null;
      this.checked = 0;
      this.reloadList = true;
      if (!detail.following) this.cache.delete(detail.channelId);
      this.watch(null, false);
      this.draw();
    });
    this.reset();
  }

  reset() {
    this.observer.disconnect();
    this.run = null;
    this.cache = new Map();
    this.limit = PAGE;
    this.channels = null;
    this.reloadList = false;
    this.checked = 0;
    this.grid.replaceChildren();
    this.retry.hidden = this.more.hidden = true;
    this.status.textContent = '';
  }

  // 1분 자동 갱신·탭 전환 때는 글을 다시 받지 않는다. 전체 채널 탭은 이미 받은 목록을 쓴다.
  watch(channels, refresh) {
    if (refresh) this.reset();
    if (refresh && !channels) this.reloadList = true;
    this.channels = channels;
    if (channels) {
      const ids = new Set(channels.map((c) => c.channelId));
      // 탭을 바꾼 사이 팔로우 목록이 바뀌었다면 이전 응답이 빠진 채널을 되살리지 않게 한다.
      if (this.run && (!this.run.ids || this.run.ids.size !== ids.size || [...ids].some((id) => !this.run.ids.has(id)))) this.run = null;
      for (const id of this.cache.keys()) if (!ids.has(id)) {
        this.cache.delete(id);
        this.checked = 0;
      }
      if (channels.some((c) => !this.cache.has(c.channelId))) this.checked = 0;
      this.draw();
    }
    this.observer.disconnect();
    this.observer.observe(this.el);
  }

  draw() {
    const rows = [...this.cache.values()].filter((r) => r.post).sort((a, b) => timestamp(b.post) - timestamp(a.post));
    patchParts(this.grid, rows.slice(0, this.limit).map((r) => [r.channel.channelId, card(r)]));
    this.more.hidden = rows.length <= this.limit;
  }

  async load() {
    if (this.run || this.root.hidden || Date.now() - this.checked < TTL) return;
    const run = {};
    this.run = run;
    const active = () => this.run === run && !this.root.hidden && this.el.isConnected;
    this.retry.hidden = true;
    this.status.textContent = '커뮤니티 글을 불러오는 중…';
    try {
      const channels = this.reloadList || !this.channels ? await api.followingChannelsAll(this.reloadList) : this.channels;
      if (!active()) return;
      this.reloadList = false;
      const unique = new Map(channels.map((c) => [c.channelId, c]));
      run.ids = new Set(unique.keys());
      for (const id of this.cache.keys()) if (!unique.has(id)) this.cache.delete(id);
      const queue = [...unique.values()].filter((c) => Date.now() - (this.cache.get(c.channelId)?.at || 0) >= TTL);
      let next = 0, failed = 0, done = 0;
      const worker = async () => {
        while (active() && next < queue.length) {
          const channel = queue[next++];
          try {
            const { items } = await api.channelPosts(channel.channelId, 0);
            if (!active()) return;
            const post = items.sort((a, b) => timestamp(b) - timestamp(a))[0];
            this.cache.set(channel.channelId, { channel, post, at: Date.now() });
          } catch {
            if (!active()) return;
            failed++;
          }
          done++;
          if (done === 1 || done % 12 === 0) {
            this.draw();
            this.status.textContent = `커뮤니티 확인 중 · ${done}/${queue.length}`;
          }
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
      if (!active()) return;
      this.draw();
      this.retry.hidden = !failed;
      this.status.textContent = failed ? `${failed}개 채널의 글을 불러오지 못했습니다`
        : this.grid.childElementCount ? '' : '팔로우한 채널의 커뮤니티 글이 없습니다';
      this.checked = Date.now();
    } catch {
      if (active()) {
        this.status.textContent = '커뮤니티 글을 불러오지 못했습니다';
        this.retry.hidden = false;
      }
    } finally {
      if (this.run === run) this.run = null;
    }
  }
}
