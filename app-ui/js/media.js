// 다시보기·클립 플레이어 — 원본 VODPlayerView / ClipPlayerView / ClipFilmstripDock.
// VOD-02 VOD 플레이어(시크·속도·화질·이어 보기), VOD-03 클립 플레이어(다음 클립 독).
// 다시보기는 WebView 기본 HLS(<video src=m3u8>)로 재생한다 — CDN CORS 를 피하고 macOS 기본 컨트롤·PiP 를
// 쓴다. 클립은 원본처럼 치지직 임베드 페이지가 주 경로다(대부분 ABR_HLS 라 인키 재생이 막힌다).
// [71차] 19세 클립은 예외 — 임베드에는 앱 로그인 쿠키가 없어 늘 성인 안내에 막혔다. 로그인했으면 Rust 가 인증 요청으로
// 받은 주소를 <video> 로 바로 틀고, 아니면 한국어 안내(로그인·다시 시도·치지직에서 열기)를 보인다.
import { api } from './api.js';
import { esc, safeUrl, toast, imageSrc, keyBelongsToTarget, plainLetter } from './dom.js';
import { emptyState, loadingState, compactCount, errorState, friendlyError } from './cards.js';
import { formatDuration, relativeDate, clipCard } from './channel.js';
import { startDownload } from './downloads.js';
import { previewAttr, loadHls } from './hover-preview.js';
import { playPreroll, cancelPreroll } from './ads.js';
import { applyNowPlaying, clearNowPlaying, vodHandlers } from './now-playing.js';
import { ClipInsight } from './clip-insight.js';

const ICON_BACK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>';
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
/** [77차] 클립 단추 줄 아이콘(받기·링크 복사·자동 넘김) — 좁은 무대에서는 글자를 숨기고 아이콘만 남긴다(app-viewer.css). */
const clipIcon = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON_DOWNLOAD = clipIcon('<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>');
const ICON_LINK = clipIcon('<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>');
const ICON_AUTO = clipIcon('<path d="M5 5.5l8.5 6.5L5 18.5z"/><path d="M18 5.5v13"/>');
/** [77차] 옆 목록 받는 중 — 돌림표 하나 대신 같은 격자·비율(9:16)의 빈 카드로 자리를 잡아, 받은 뒤 칸이 뛰지 않게 한다. */
function dockSkeleton(n = 10) {
  return `<div class="dock-loading" role="status" aria-label="다른 클립을 불러오는 중"><div class="grid clip-grid dock-grid" aria-hidden="true">${'<div class="sk-card clip"><div class="sk thumb-sk"></div><div class="sk line"></div><div class="sk line short"></div></div>'.repeat(n)}</div></div>`;
}
const SAVE_EVERY_MS = 10000;
/** 재생 실패 때 조용히 다시 불러오는 간격·지연 — 30초 안에 또 실패하면 오류 막을 띄운다. */
const AUTO_RETRY_EVERY_MS = 30000;
const AUTO_RETRY_DELAY_MS = 1500;
/** 다시보기 서명 주소를 새로 받기 전까지 믿는 시간 — 화질을 바꿀 때 이보다 오래됐으면 새로 받는다. */
const VOD_URL_FRESH_MS = 30 * 60 * 1000;
/** 이어 보기 알림 문구의 끝 — 화면을 떠날 때 이 알림('처음부터' 단추)을 걷는다. */
const RESUME_TOAST_TAIL = '부터 이어서 재생합니다';
/** 다시보기 재생 속도 기억 — 다음 다시보기도 같은 속도로 연다(클립은 치지직 임베드라 속도를 다루지 않는다). */
const RATE_KEY = 'cview.vod.rate';

function loadRate() {
  try {
    const r = Number(localStorage.getItem(RATE_KEY));
    return SPEEDS.includes(r) ? r : 1;
  } catch { return 1; }
}

function saveRate(rate) {
  try { if (rate === 1) localStorage.removeItem(RATE_KEY); else localStorage.setItem(RATE_KEY, String(rate)); } catch { /* 저장소를 못 쓰면 이번만 */ }
}

/** [66차] 다시보기 음량 기억 — 예전엔 늘 100%·소리 켬으로 열려, 라이브를 20% 로 보다 다시보기를 열면 최대 음량이 났다.
 *  저장한 값이 없으면 라이브 음량(설정 player.volumeLevel)을 따른다. */
const VOLUME_KEY = 'cview.vod.volume';
function loadVolume() {
  try {
    const raw = localStorage.getItem(VOLUME_KEY);
    if (raw == null) return null;
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
  } catch { return null; }
}
function saveVolume(v) {
  try { localStorage.setItem(VOLUME_KEY, String(Math.round(v * 100) / 100)); } catch { /* 저장소를 못 쓰면 이번만 */ }
}

/** 지금 보는 다시보기·클립의 치지직 주소(치지직에서 열기·링크 복사가 함께 쓴다). */
function chzzkUrl(kind, info) {
  return kind === 'vod'
    ? `https://chzzk.naver.com/video/${info.videoNo}`
    : `https://chzzk.naver.com/clips/${info.clipUid}`;
}

/**
 * [69차] 클립을 연 자리 — 누른 카드가 있던 목록(인기 클립·검색·홈 선반·채널 클립)을 그대로 '이어 볼 클립'으로 쓴다.
 * 예전엔 어디서 열든 그 채널 최근 클립(또는 7일 인기)만 보여, 인기 클립을 넘겨 보다 클립을 열면 옆 목록이 엉뚱했다.
 * 카드의 조회·날짜도 기억한다 — 클립 상세 API 는 조회수를 주지 않는다.
 */
let clipSource = null;
let clipPicked = null;
export function noteClipSource(card) {
  if (!card || !card.dataset || !card.dataset.clipUid) return;
  const img = card.querySelector('.thumb img');
  clipPicked = { uid: card.dataset.clipUid, readCount: Number(card.dataset.readCount) || null, created: card.dataset.created || null, aspect: aspectOf(img) };
  if (card.closest('.media-dock')) return; // 옆 목록에서 고른 것 — 목록은 그대로
  // [72차] 채널 정보 탭의 작은 클립 칸 — 조회·날짜·비율만 쓴다(옆 목록은 그 채널의 클립). 예전엔 이 칸에서 연 클립의 조회수가 빠졌다.
  if (!card.classList.contains('media-card')) { clipSource = null; return; }
  const grid = card.parentElement;
  const cards = grid ? [...grid.querySelectorAll(':scope > .media-card.clip[data-clip-uid]')] : [];
  if (cards.length < 2) { clipSource = null; return; }
  const box = card.closest('section, .pop-panel, [data-rail], .home-section, .search-section, .ch-tab-panel, [role="tabpanel"]');
  const segs = grid.classList.contains('pop-clip-grid') ? [...document.querySelectorAll('.pop-clip-toolbar .seg.active')].map((b) => b.textContent.trim()) : null;
  const head = segs ? ['인기 클립', ...segs].join(' · ') : box?.querySelector('h2, h3, .section-title')?.firstChild?.textContent?.trim() || '';
  let more = null;
  try { more = grid.dataset.clipMore ? JSON.parse(grid.dataset.clipMore) : null; } catch { more = null; }
  clipSource = { uids: cards.map((c) => c.dataset.clipUid), html: cards.map((c) => cleanCardHtml(c)), label: grid.dataset.clipLabel || head, more };
}

/**
 * [73차] 옆 목록으로 옮길 카드 사본 — 누를 때 카드에 붙어 있던 호버 미리보기 영상·기울임(mo-tilting·빛)·현재 표시를 걷어 낸다.
 * 예전엔 그대로 복사돼 옆 목록 카드가 기울어진 채 굳고, macOS 에선 복사된 미리보기 영상이 멈추지 않고 계속 받아 재생됐다.
 */
function cleanCardHtml(card) {
  const k = card.cloneNode(true);
  k.querySelectorAll('.thumb-preview, .mo-glare, .badge-now').forEach((n) => n.remove());
  for (const el of [k, ...k.querySelectorAll('[class]')]) {
    [...el.classList].forEach((c) => { if (c === 'mo-tilting' || c === 'is-current' || c.startsWith('preview-')) el.classList.remove(c); });
    for (const v of ['--mo-rx', '--mo-ry', '--mo-gx', '--mo-gy']) el.style?.removeProperty(v);
    if (el.getAttribute('style') === '') el.removeAttribute('style');
  }
  k.removeAttribute('aria-current');
  return k.outerHTML;
}

/**
 * [70차] 클립 방향 — 치지직 클립은 가로(16:9)·세로(9:16)가 섞여 있는데 상세 API 는 영상 크기를 주지 않는다. 썸네일 원본이
 * 영상과 같은 비율(1280×720·720×1280)이라 그 비율로 무대를 맞춘다. 예전엔 늘 세로 무대라 가로 클립이 무대 가운데 작은 띠로 보였다.
 */
function aspectOf(img) {
  return img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : null;
}
function loadAspect(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    img.onload = () => resolve(aspectOf(img));
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
/** 첫 화면을 그리기 전에 비율을 기다리는 한도 — 넘으면 세로로 그리고, 늦게 알면 그때 바꾼다. */
const CLIP_ASPECT_WAIT_MS = 350;
/** 임베드가 준비(ready·play) 알림을 주지 않을 때(성인·지역 제한 안내 등) 페이지를 연 뒤 이만큼 지나면 그냥 보인다. */
const CLIP_REVEAL_AFTER_LOAD_MS = 2500;
const isLandscape = (aspect) => aspect != null && aspect > 1.05;
/** 클립이 끝나면 다음 클립으로 넘어가기 전 기다리는 시간 — 그동안 '지금 보기'·'취소'를 고를 수 있다. */
const CLIP_AUTO_NEXT_MS = 3000;
/** 클립 자동 넘김 기억(기본 켬) — 끄면 '0'. */
const CLIP_AUTO_KEY = 'cview.clip.autoNext';
function loadClipAuto() {
  try { return localStorage.getItem(CLIP_AUTO_KEY) !== '0'; } catch { return true; }
}
function saveClipAuto(on) {
  try { if (on) localStorage.removeItem(CLIP_AUTO_KEY); else localStorage.setItem(CLIP_AUTO_KEY, '0'); } catch { /* 저장소를 못 쓰면 이번만 */ }
}
const HLS_TYPE = 'application/vnd.apple.mpegurl';
/** [77차] 사용자가 옆 목록을 직접 움직였다는 신호 — 이때부터는 재생 중 카드로 다시 맞추지 않는다. */
const USER_SCROLL = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

/** 19세 클립 안내 단추 — Rust `clip_play` 의 noticeAction(login·retry·external). */
function clipNoticeButton(action) {
  if (action === 'login') return '<button class="btn primary" data-action="login">로그인</button>';
  if (action === 'retry') return '<button class="btn primary" data-media="retry-clip">다시 시도</button>';
  return '<button class="btn primary" data-media="external">치지직에서 열기</button>';
}

/** 치지직 클립 임베드의 출처 — 이 창에서 온 메시지만 믿는다. */
const CLIP_EMBED_ORIGIN = 'https://chzzk.naver.com';

/**
 * [71차] 무대 안쪽 — 재생 방식(Rust `clip_play` 의 playback)에 따라:
 * embed: 치지직 임베드 · stream: 로그인한 19세 클립을 앱이 바로 튼다(임베드는 앱 로그인 쿠키가 없어 성인 안내에 막혔다)
 * · notice: 비로그인·성인 인증 안 됨·인증 만료 안내.
 */
function clipStageInner(res, clipUid, title) {
  if (res.playback === 'stream' && res.streamUrl) {
    return `<video class="clip-video" controls playsinline autoplay preload="auto" aria-label="${esc(title)}"></video>`;
  }
  if (res.playback === 'notice') {
    return `<div class="media-error clip-notice" role="status"><span class="clip-notice-badge" aria-hidden="true">19</span><p>${esc(res.notice || '19세 이상 클립입니다.')}</p>`
      + `<div class="error-actions">${clipNoticeButton(res.noticeAction)}${res.noticeAction === 'external' ? '' : '<button class="btn" data-media="external">치지직에서 열기</button>'}</div></div>`;
  }
  return `<iframe class="clip-embed" src="${CLIP_EMBED_ORIGIN}/embed/clip/${encodeURIComponent(clipUid)}?autoplay=1" title="${esc(title)}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`;
}

export class MediaPage {
  constructor(content, { onBack, onOpenChannel }) {
    this.onBack = onBack;
    this.onOpenChannel = onOpenChannel;
    this.acceptsParams = true;
    this.root = document.createElement('section');
    this.root.className = 'page page-media';
    this.root.dataset.page = 'media';
    this.root.hidden = true;
    this.root.innerHTML = '<div class="page-body"></div>';
    content.append(this.root);
    this.body = this.root.querySelector('.page-body');
    this.insight = new ClipInsight(this.root); // [76차] 옆 목록 오른쪽 빈 공간의 채널 인사이트
    this.seq = 0;
    this.srcSeq = 0; // 소스 교체 순번(40차 T-X05) — 다시 불러오기·화질 바꾸기
    this.pendingSwap = null; // 메타데이터를 기다리는 소스 교체의 뜻(swapSource)
    this.info = null;
    this.saveTimer = 0;
    this.body.addEventListener('click', (e) => this.onClick(e));
    document.addEventListener('keydown', (e) => this.onKey(e));
    this.body.addEventListener('change', (e) => this.onChange(e));
    // [70차] 치지직 클립 임베드가 부모로 보내는 알림({eventType: ready|play|ended|error}) — 준비되면 썸네일 막을 걷는다.
    window.addEventListener('message', (e) => this.onEmbedMessage(e));
    // 화면을 떠나면 멈추고 위치를 저장한다.
    // 진행 중인 열기(vodPlay 응답 대기)도 무효로 — 늦은 응답이 떠난 영상의 지금 재생 중 정보를 다시 넣지 않게.
    // [40차 T-R27] 보이다가 숨을 때 한 번만 — 메뉴를 옮길 때마다 모든 화면에 hidden 을 다시 써서, 이미 숨은 화면에서도
    //   leave()(클립 iframe about:blank·지금 재생 중 지우기)가 되풀이됐다.
    let shown = !this.root.hidden;
    new MutationObserver(() => {
      const was = shown;
      shown = !this.root.hidden;
      if (was && !shown) { this.seq++; this.leave(); this.dockKeep = false; } // [77차] 떠났다 오면 옆 목록 스크롤을 잇지 않는다
    }).observe(this.root, { attributes: true, attributeFilter: ['hidden'] });
  }

  get video() {
    return this.body.querySelector('video');
  }

  async show(params = {}) {
    const seq = ++this.seq;
    const auto0 = Boolean(this.autoChain); // 자동 넘김으로 연 것인가(열기 한 번만 쓴다)
    this.autoChain = false;
    if (!auto0) this.autoSkips = 0;
    this.clipEnded = false; // [75차] 앞 클립이 끝난 상태를 새 클립에 넘기지 않는다
    this.leave();
    this.kind = params.kind;
    // [74차] 앞 클립의 정보·옆 목록을 비운다 — 예전엔 열기에 실패한 오류 화면(또는 받는 중)에서 ] 가 앞 클립 기준으로 움직여
    //   방금 실패한 그 클립을 다시 열고 자동 넘김 카운트다운까지 끊었다. 받는 중 ] 는 넘겨 보던 목록의 다음으로 간다(stepClip).
    this.info = null;
    this.dockUids = [];
    this.openingUid = params.kind === 'clip' ? String(params.id) : null;
    // [77차] 옆 목록에서 넘기면 화면을 통째로 다시 그려 목록이 맨 위로 돌아갔다 — 스크롤 위치를 기억해 새 목록에 돌려준다.
    //   다른 화면에 갔다 왔으면(dockKeep 거짓) 남아 있던 예전 화면의 값이라 쓰지 않는다 — 처음 열 때처럼 재생 중 카드를 가운데로.
    const side = this.dockKeep ? this.body.querySelector('.media-layout.clip .media-side') : null;
    this.dockScroll = params.kind === 'clip' && side ? side.scrollTop : null;
    this.dockKeep = true;
    this.body.innerHTML = loadingState();
    try {
      if (params.kind === 'vod') await this.openVod(Number(params.id), seq);
      else if (params.kind === 'clip') await this.openClip(String(params.id), seq);
      if (seq === this.seq) this.autoSkips = 0; // 열렸으면 건너뛴 횟수를 되돌린다
    } catch (e) {
      if (seq !== this.seq) return;
      // [73차] 넘겨 보던 목록의 클립이 열리지 않으면(삭제·지역 제한) 다음 클립으로 갈 길을 남긴다 — 예전엔 '뒤로'만 있어 목록·
      //   넘기기·자동 넘김이 모두 끊겼다. 자동 넘김으로 왔으면 잠시 뒤 다음으로 건너뛴다(연달아 3번까지).
      const next = params.kind === 'clip' ? this.nextFromSource(String(params.id)) : null;
      // [75차] 받는 사이 자동 넘김을 껐으면(A) 건너뛰지 않는다 — 예전엔 자동으로 열던 클립이 실패하면 끈 뒤에도 혼자 넘어갔다.
      const auto = auto0 && loadClipAuto() && next && (this.autoSkips || 0) < 3;
      const extra = next ? `<button class="btn primary" data-media="skip-clip" data-next-uid="${esc(next)}">다음 클립</button>` : '';
      this.body.innerHTML = errorState('재생할 수 없습니다', e, `${extra}<button class="btn" data-media="back">뒤로</button>`);
      // [74차] 키보드로 넘겨 왔으면 오류 화면에서도 단추에 초점(다음 클립 → 없으면 뒤로)
      if (this.focusAfter) { this.focusAfter = null; (this.body.querySelector('[data-media="skip-clip"]') || this.body.querySelector('[data-media="back"]'))?.focus({ preventScroll: true }); }
      if (auto) {
        this.body.querySelector('.empty')?.insertAdjacentHTML('beforeend', `<p class="clip-skip-note" role="status">${CLIP_AUTO_NEXT_MS / 1000}초 뒤 다음 클립으로 넘어갑니다</p>`);
        this.autoNextTimer = setTimeout(() => {
          this.autoNextTimer = 0;
          if (seq !== this.seq || this.root.hidden) return;
          this.autoSkips = (this.autoSkips || 0) + 1;
          this.openNextClip(next, true);
        }, CLIP_AUTO_NEXT_MS);
      }
    }
  }

  /** [73차] 넘겨 보던 목록(clipSource)에서 이 클립 다음 클립. */
  nextFromSource(uid) {
    if (!clipSource) return null;
    const i = clipSource.uids.indexOf(uid);
    return i >= 0 ? clipSource.uids[i + 1] || null : null;
  }

  openNextClip(uid, auto = false) {
    this.autoChain = auto;
    window.dispatchEvent(new CustomEvent('cview:open-clip', { detail: { clipUid: uid, replace: true } }));
  }

  async openVod(videoNo, seq) {
    // 재생 정보부터 — 예전엔 광고를 먼저 다 본 뒤에야 성인·구독자 전용·삭제된 영상이라 '재생할 수 없습니다'가 떴다.
    // 실패하면 광고 없이 바로 오류(show 의 catch).
    const info = await api.vodPlay(videoNo);
    if (seq !== this.seq) return;
    // 치트키가 없으면 치지직처럼 재생 전에 프리롤 광고를 본다(그 사이 다른 영상을 열면 그만).
    if (!(await playPreroll('vod', videoNo))) {
      // 광고를 그만뒀다 — 다른 영상에 밀려났거나(그쪽이 화면을 맡는다) 광고 중에 다른 화면으로 옮겨 이 화면이
      // 숨으며(leave) 그만둔 것이다. 이미 떠난 화면에서 뒤로 가기를 또 부르면 사용자가 고른 화면에서 한 번 더
      // 뒤로 밀려났다 — 이 화면이 아직 보일 때만 돌아간다.
      if (seq === this.seq && !this.root.hidden && this.onBack) this.onBack();
      return;
    }
    if (seq !== this.seq) return;
    this.info = info;
    this.infoAt = Date.now();
    this.autoRetryAt = 0;
    const qualities = info.qualities || [];
    const rate = loadRate();
    this.body.innerHTML = `
      <button class="back-btn" data-media="back">${ICON_BACK}<span>뒤로</span></button>
      <div class="media-layout">
        <div class="media-main">
          <div class="media-stage"><video controls playsinline autoplay preload="auto" aria-label="${esc(info.title || '다시보기')}"></video></div>
          <div class="media-bar">
            <div class="media-title-box">
              <h1 class="media-title">${esc(info.title)}</h1>
              <div class="media-meta">
                ${info.channelId ? `<button class="link-btn" data-media="channel" data-channel-id="${esc(info.channelId)}" data-channel-name="${esc(info.channelName || '')}">${esc(info.channelName)}</button> · ` : `${esc(info.channelName)} · `}
                조회 ${esc(compactCount(info.readCount || 0))}${info.publishDate ? ` · ${esc(relativeDate(info.publishDate))}` : ''} · ${esc(formatDuration(info.duration))}${info.resumeAt > 0 ? ` · <span class="media-resume">지난번 ${esc(formatDuration(info.resumeAt))}까지 봄</span>` : ''}
              </div>
            </div>
            <div class="grow"></div>
            <span class="media-opts">${qualities.length > 1 ? `<label class="media-select">화질 <select class="select" data-media-select="quality">
              <option value="">자동</option>${qualities.map((q, i) => `<option value="${i}">${esc(q.resolution || q.name)}</option>`).join('')}
            </select></label>` : ''}
            <label class="media-select">속도 <select class="select" data-media-select="speed">
              ${SPEEDS.map((s) => `<option value="${s}" ${s === rate ? 'selected' : ''}>${s}x</option>`).join('')}
            </select></label></span>
            <span class="media-actions"><button class="btn${info.watchLater ? ' primary' : ''}" data-media="later" aria-pressed="${Boolean(info.watchLater)}">${info.watchLater ? '나중에 보기 ✓' : '나중에 보기'}</button>
            <button class="btn" data-media="download" title="다시보기를 파일로 받기">받기</button>
            <button class="btn" data-media="copy-link" title="치지직 다시보기 주소를 복사">링크 복사</button>
            <button class="btn ghost" data-media="external">치지직에서 열기</button></span>
          </div>
        </div>
      </div>`;
    const video = this.video;
    // 기억한 속도 — defaultPlaybackRate 도 맞춰 화질 바꾸기·다시 불러오기(src 교체)에도 그대로 남게.
    video.defaultPlaybackRate = rate;
    video.src = info.streamUrl;
    video.playbackRate = rate;
    // 기본 컨트롤(우클릭 메뉴 등)로 속도가 바뀌어도 속도 칸을 맞춘다. [66차] 기억도 — 예전엔 칸만 맞추고 저장하지 않아 다음
    //   다시보기가 앞 속도로 열렸다(목록에 없는 속도는 칸·기억 모두 건드리지 않는다).
    // [73차] 끝까지 보면 다음 할 일을 무대 위에 — 처음부터·이 채널 다시보기. 예전엔 검은 화면만 남았다. 다시 틀면 걷는다.
    video.addEventListener('ended', () => { if (seq === this.seq && this.video === video) this.onVodEnded(); });
    video.addEventListener('play', () => this.body.querySelector('.vod-end')?.remove());
    // [74차] 끝난 뒤 ←·숫자·탐색 막대로 되돌아가면 '다 봤습니다'를 걷는다 — 멈춘 채라 play 가 오지 않아 남았다
    video.addEventListener('seeking', () => {
      if (Number.isFinite(video.duration) && video.currentTime < video.duration - 1) this.body.querySelector('.vod-end')?.remove();
    });
    video.addEventListener('ratechange', () => {
      const r = video.playbackRate;
      this.syncRateSelect(r);
      if (SPEEDS.includes(r) && r !== loadRate()) { video.defaultPlaybackRate = r; saveRate(r); }
    });
    // [66차] 음량 — 기억한 값(없으면 라이브 음량)으로 열고, 바꾸면(기본 컨트롤·↑/↓·메뉴 막대) 잠시 뒤 기억한다.
    const vol = loadVolume();
    if (vol != null) video.volume = vol;
    else api.settingsGet().then((st) => {
      const lv = st && st.player && st.player.volumeLevel;
      if (this.video === video && typeof lv === 'number' && lv >= 0 && lv <= 1 && loadVolume() == null) video.volume = lv;
    }).catch(() => {});
    let volTimer = 0;
    video.addEventListener('volumechange', () => {
      clearTimeout(volTimer);
      volTimer = setTimeout(() => { if (this.video === video) saveVolume(video.volume); }, 400);
    });
    // 시스템 '지금 재생 중'(macOS 섬·제어 센터) — 이 영상은 앱 문서에 있으므로 앱 창의 mediaSession 에 넣는다.
    applyNowPlaying(window, {
      kind: 'vod',
      title: info.title,
      channelName: info.channelName,
      thumbnailUrl: info.thumbnailUrl,
    }, vodHandlers(video));
    if (info.resumeAt > 0) {
      const resume = () => { video.currentTime = info.resumeAt; };
      video.addEventListener('loadedmetadata', resume, { once: true });
      // 처음부터 보고 싶으면 바로 되돌릴 수 있게(감사 UX-M07). 메타데이터 전에 눌러도 — 예전엔 남은 이어 보기 처리가
      // 나중에 다시 이어 보기 위치로 옮겼다.
      toast(`${formatDuration(info.resumeAt)}${RESUME_TOAST_TAIL}`, 5000, { label: '처음부터', run: () => { video.removeEventListener('loadedmetadata', resume); video.currentTime = 0; } });
    }
    // 실패하면 2.6초 토스트만 뜨고 검은 화면이 남았다(감사 UX-C06) — 무대 안에 다시 시도·치지직에서 열기를 둔다.
    // 한 번은 조용히 다시 불러 본다(30초에 한 번) — 서명 주소가 만료됐거나(오래 멈췄다가 멀리 탐색) 잠깐 끊긴 것이면
    // 새 주소로 보던 자리에서 이어진다. 예전엔 짧은 끊김에도 늘 오류 막이 떠 '다시 시도'를 눌러야 했다. 오프라인이면
    // 오류 막을 띄워 두고 연결이 돌아오면 저절로 다시 불러온다.
    video.addEventListener('error', () => {
      if (seq !== this.seq || this.root.hidden) return;
      if (navigator.onLine === false) {
        this.showStageError(video);
        // 연결 복구 기다림은 하나만 — 예전엔 오프라인에서 '다시 시도'를 누를 때마다 기다림이 하나씩 늘어, 연결이 돌아오면
        // 그 수만큼 다시 불러오기(재생 주소 요청·src 교체)가 겹쳐 돌았다.
        if (this.onlineWait !== seq) {
          this.onlineWait = seq;
          window.addEventListener('online', () => {
            if (this.onlineWait === seq) this.onlineWait = 0;
            if (seq === this.seq && !this.root.hidden) this.reload();
          }, { once: true });
        }
        return;
      }
      if (Date.now() - (this.autoRetryAt || 0) > AUTO_RETRY_EVERY_MS) {
        this.autoRetryAt = Date.now();
        setTimeout(() => { if (seq === this.seq && !this.root.hidden) this.reload(); }, AUTO_RETRY_DELAY_MS);
        return;
      }
      this.showStageError(video);
    });
    this.savedAt = null;
    this.saveTimer = setInterval(() => this.saveProgress(), SAVE_EVERY_MS);
    video.addEventListener('pause', () => this.saveProgress());
    // 크게 옮긴 뒤(탐색)와 앱이 가려질 때(⌘Q·⌘H·다른 앱)도 바로 적는다 — 예전엔 10초마다·멈출 때만 적어, 1시간 뒤로 옮기고
    // 곧바로 끄면 다음에 옛 자리(또는 처음)부터 이어졌다.
    video.addEventListener('seeked', () => this.saveProgress());
    if (!this.hideSaver) {
      this.hideSaver = () => { if (document.visibilityState === 'hidden' && this.video) this.saveProgress(); };
      document.addEventListener('visibilitychange', this.hideSaver);
      window.addEventListener('pagehide', () => { if (this.video) this.saveProgress(); });
    }
  }

  async openClip(clipUid, seq) {
    const res = await api.clipPlay(clipUid);
    if (seq !== this.seq) return;
    const d = res.detail;
    this.info = { clipUid, ...d };
    const owner = d.optionalProperty?.ownerChannel || d.ownerChannel || d.channel || null;
    const channelId = owner?.channelId || d.ownerChannelId || '';
    const channelName = owner?.channelName || '';
    const ownerImage = safeUrl(owner?.channelImageUrl);
    const maker = d.optionalProperty?.makerChannel;
    const picked = clipPicked && clipPicked.uid === clipUid ? clipPicked : null;
    const reads = d.readCount ?? picked?.readCount ?? null;
    const created = d.createdDate || picked?.created || null;
    const comments = Number(d.optionalProperty?.commentCount) || 0;
    const thumb = safeUrl(d.thumbnailImageUrl);
    const thumbSrc = thumb ? imageSrc(thumb, 'clip') : '';
    // 누른 카드에서 비율을 알았으면 그대로, 아니면 썸네일을 잠깐 기다린다(카드와 같은 주소라 대개 캐시에서 바로 온다).
    let aspect = picked?.aspect ?? null;
    const probe = aspect == null && thumbSrc ? loadAspect(thumbSrc) : null;
    if (probe) {
      aspect = await Promise.race([probe, new Promise((r) => { setTimeout(() => r(null), CLIP_ASPECT_WAIT_MS); })]);
      if (seq !== this.seq) return;
    }
    const wide = isLandscape(aspect);
    const notice = res.playback === 'notice';
    // [69차] 조회·날짜·댓글·만든 사람 — 예전엔 상세가 조회수를 주지 않아 대개 '채널 · 0:54'뿐이었다
    const meta = [
      reads != null ? `조회 ${esc(compactCount(reads))}` : '',
      created ? `<time datetime="${esc(created)}" title="${esc(new Date(created).toLocaleString('ko-KR'))}">${esc(relativeDate(created))}</time>` : '',
      Number(d.duration) > 0 ? esc(formatDuration(d.duration)) : '',
      comments ? `댓글 ${esc(comments.toLocaleString('ko-KR'))}` : '',
      maker?.channelName && maker.channelId !== channelId ? `클립 만든 사람 ${esc(maker.channelName)}` : '',
    ].filter(Boolean).join(' · ');
    this.body.innerHTML = `
      <button class="back-btn" data-media="back">${ICON_BACK}<span>뒤로</span></button>
      <div class="media-layout clip${wide ? ' landscape' : ''}">
        <div class="media-main">
          <div class="media-stage clip-stage${wide ? '' : ' vertical'}${notice ? ' is-notice' : ' is-loading'}" tabindex="-1">
            ${thumbSrc ? `<img class="clip-poster" src="${esc(thumbSrc)}" alt="" referrerpolicy="no-referrer">` : ''}<span class="spinner clip-spinner" aria-hidden="true"></span>
            ${clipStageInner(res, clipUid, d.clipTitle || '클립')}
          </div>
          <div class="media-bar">
            <div class="media-title-box">
              <h1 class="media-title" title="${esc(d.clipTitle || '')}">${esc(d.clipTitle || '')}</h1>
              <div class="media-meta">
                ${channelId ? `<button class="link-btn media-owner" data-media="channel" data-channel-id="${esc(channelId)}" data-channel-name="${esc(channelName || '')}" title="채널 정보">${ownerImage ? `<img class="avatar" src="${esc(imageSrc(ownerImage, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : ''}<span>${esc(channelName || '채널')}</span></button>` : ''}<span class="media-meta-text">${meta}</span>
              </div>
            </div>
            <div class="clip-controls">
              <span class="clip-nav" role="group" aria-label="클립 넘기기"><button class="btn icon-only" data-media="prev-clip" aria-disabled="true" title="이전 클립 ([)" aria-label="이전 클립"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></button><span class="clip-pos" aria-live="polite"></span><button class="btn icon-only" data-media="next-clip" aria-disabled="true" title="다음 클립 (])" aria-label="다음 클립"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button><button class="btn ghost clip-auto" data-media="clip-auto" aria-pressed="${loadClipAuto()}" title="클립이 끝나면 다음 클립 자동 재생 (A)">${ICON_AUTO}<span class="btn-label">자동 넘김</span></button></span>
              <span class="media-actions"><button class="btn" data-media="download" title="클립을 파일로 받기" aria-label="받기">${ICON_DOWNLOAD}<span class="btn-label">받기</span></button>
              <button class="btn" data-media="copy-link" title="치지직 클립 주소를 복사" aria-label="링크 복사">${ICON_LINK}<span class="btn-label">링크 복사</span></button>
              <button class="btn ghost icon-only" data-media="external" title="치지직에서 열기" aria-label="치지직에서 열기"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg></button></span>
            </div>
          </div>
        </div>
        <section class="media-side" aria-labelledby="clip-dock-title"><h2 class="section-title" id="clip-dock-title">${esc(this.dockTitle(clipUid, channelName))}</h2><div class="media-dock">${dockSkeleton()}</div></section>
        <aside class="clip-insight" aria-label="채널 인사이트" tabindex="-1" hidden></aside>
      </div>`;
    this.insight.mount(channelId, channelName);
    if (res.playback === 'stream' && res.streamUrl) this.playClipStream(res.streamUrl, seq);
    else this.watchClipEmbed(seq);
    // 비율을 늦게 알았으면 그때 무대를 맞춘다(같은 클립을 보고 있을 때만).
    if (probe && aspect == null) probe.then((a) => { if (seq === this.seq && isLandscape(a)) { this.setClipShape(true); this.insight.fit(); } });
    this.dockUids = [];
    await this.loadDock(channelId, clipUid, seq);
    this.syncClipNav(clipUid);
    this.restoreClipFocus(seq);
    // [75차] 옆 목록을 받는 사이 클립이 끝났으면 이제 자동 넘김을 건다 — 예전엔 목록이 비어 있던 그때 끝남을 그냥 버려 짧은 클립
    //   (또는 느린 목록)에서는 자동 넘김이 일어나지 않고 멈춘 채 남았다.
    if (seq === this.seq && this.clipEnded) this.onClipEnded();
  }

  /** 무대·배치를 가로(16:9) 또는 세로(9:16) 클립에 맞춘다. */
  setClipShape(wide) {
    this.body.querySelector('.media-layout.clip')?.classList.toggle('landscape', wide);
    this.body.querySelector('.clip-stage')?.classList.toggle('vertical', !wide);
  }

  /**
   * [70차] 클립 자동 재생 — 임베드에 autoplay=1 을 넘겨 고르자마자 재생한다(소리 재생이 막히면 임베드가 음소거로 다시 튼다).
   * 임베드가 준비될 때까지는 썸네일·돌림표를 보여 검은 무대·작은 미리보기가 번쩍이지 않게 한다.
   */
  watchClipEmbed(seq) {
    const frame = this.body.querySelector('iframe.clip-embed');
    if (!frame) return;
    clearTimeout(this.revealTimer);
    frame.addEventListener('load', () => {
      if (seq !== this.seq || frame.src === 'about:blank') return;
      clearTimeout(this.revealTimer);
      this.revealTimer = setTimeout(() => { if (seq === this.seq) this.revealClip(); }, CLIP_REVEAL_AFTER_LOAD_MS);
    }, { once: true });
  }

  /** 로그인한 19세 클립 — 인증 요청으로 받은 HLS 를 <video> 로 바로 튼다(WebView2 는 hls.js). */
  async playClipStream(url, seq) {
    const video = this.body.querySelector('video.clip-video');
    if (!video) return;
    clearTimeout(this.revealTimer);
    const fail = () => {
      if (seq !== this.seq || this.root.hidden) return;
      this.revealClip();
      this.showClipNotice('19세 이상 클립을 재생하지 못했습니다. 다시 시도하거나 치지직에서 열어 주세요.', 'retry');
    };
    for (const ev of ['loadeddata', 'playing']) video.addEventListener(ev, () => { if (seq === this.seq) this.revealClip(); }, { once: true });
    video.addEventListener('error', fail, { once: true });
    video.addEventListener('ended', () => { if (seq === this.seq) this.onClipEnded(); });
    video.addEventListener('play', () => { if (seq === this.seq) { this.clipEnded = false; this.cancelAutoNext(); } });
    // [75차] 끝난 뒤 앞으로 되감으면(다시 보려는 뜻) 다음 클립 안내를 걷는다 — 예전엔 멈춘 채 되감아도 3초 뒤 넘어갔다.
    video.addEventListener('seeking', () => { if (seq === this.seq && this.clipEnded && !video.ended) { this.clipEnded = false; this.cancelAutoNext(); } });
    const vol = loadVolume();
    if (vol != null) video.volume = vol;
    // [73차] 기억한 값이 없으면 라이브 음량으로(다시보기와 같게) — 예전엔 라이브를 20% 로 보다 연 첫 19세 클립이 100% 로 울렸다.
    else api.settingsGet().then((st) => {
      const lv = st && st.player && st.player.volumeLevel;
      if (video.isConnected && seq === this.seq && typeof lv === 'number' && lv >= 0 && lv <= 1 && loadVolume() == null) video.volume = lv;
    }).catch(() => {});
    // 음량은 다시보기와 같이 기억한다 — 예전엔 클립에서 바꾼 음량이 다음 영상에 이어지지 않았다.
    let volTimer = 0;
    video.addEventListener('volumechange', () => {
      clearTimeout(volTimer);
      volTimer = setTimeout(() => { if (video.isConnected && !video.muted) saveVolume(video.volume); }, 400);
    });
    if (video.canPlayType(HLS_TYPE)) {
      video.src = url;
    } else {
      let Hls;
      try { Hls = await loadHls(); } catch { fail(); return; }
      if (seq !== this.seq || !video.isConnected) return;
      if (!Hls.isSupported()) { fail(); return; }
      const hls = new Hls({ enableWorker: true });
      this.clipHls = hls;
      hls.on(Hls.Events.ERROR, (_e, data) => { if (data && data.fatal) fail(); });
      hls.loadSource(url);
      hls.attachMedia(video);
    }
    video.play().catch((er) => {
      // 소리 재생이 막히면 음소거로 다시 튼다(임베드와 같은 동작).
      // [75차] 막힌 때(NotAllowedError)만 — 예전엔 불러오기가 갈려 난 AbortError 에도 소리를 꺼, 첫 19세 클립이 까닭 없이 음소거로 열렸다.
      if (seq !== this.seq || !video.isConnected || (er && er.name !== 'NotAllowedError')) return;
      video.muted = true;
      video.play().catch(() => {});
    });
  }

  /** 클립 무대에 19세 안내를 띄운다(재생 실패 등). */
  showClipNotice(message, action) {
    const stage = this.body.querySelector('.clip-stage');
    if (!stage) return;
    this.releaseClipVideo();
    stage.classList.remove('is-loading');
    stage.classList.add('is-notice');
    stage.querySelector('.clip-notice')?.remove();
    stage.insertAdjacentHTML('beforeend', clipStageInner({ playback: 'notice', notice: message, noticeAction: action }, '', ''));
  }

  releaseClipVideo() {
    if (this.clipHls) { try { this.clipHls.destroy(); } catch { /* 무시 */ } this.clipHls = null; }
    const v = this.body.querySelector('video.clip-video');
    if (v) { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); }
  }

  revealClip() {
    clearTimeout(this.revealTimer);
    this.body.querySelector('.clip-stage.is-loading')?.classList.remove('is-loading');
  }

  onEmbedMessage(e) {
    if (this.kind !== 'clip' || this.root.hidden) return;
    const frame = this.body.querySelector('iframe.clip-embed');
    // 보낸 창과 출처를 함께 본다 — 임베드가 다른 사이트로 옮겨 가면 그 페이지가 '끝남'을 보내 다음 클립으로 넘길 수 있었다
    if (!frame || e.source !== frame.contentWindow || e.origin !== CLIP_EMBED_ORIGIN || typeof e.data !== 'string') return;
    let type = '';
    try { type = JSON.parse(e.data)?.eventType || ''; } catch { return; }
    if (type === 'ready' || type === 'play' || type === 'error' || type === 'ended') this.revealClip();
    if (type === 'ended') this.onClipEnded();
    else if (type === 'play') { this.clipEnded = false; this.cancelAutoNext(); } // 끝난 뒤 임베드에서 다시 틀었다
  }

  /** 옆 목록 제목 — 연 목록을 그대로 쓰면 그 목록 이름, 아니면 '<채널>의 다른 클립'. */
  dockTitle(clipUid, channelName) {
    if (clipSource && clipSource.uids.includes(clipUid)) return clipSource.label || '이어 볼 클립';
    return channelName ? `${channelName}의 다른 클립` : '인기 클립';
  }

  async loadDock(channelId, currentUid, seq) {
    const dock = this.body.querySelector('.media-dock');
    // [69차] 지금 클립도 목록에 두고 '재생 중'으로 표시한다 — 이전·다음 클립([ ])의 차례가 이 목록이다.
    const mark = () => {
      this.dockUids = [...dock.querySelectorAll('.media-card.clip[data-clip-uid]')].map((c) => c.dataset.clipUid);
      for (const c of dock.querySelectorAll('.media-card.clip')) {
        const on = c.dataset.clipUid === currentUid;
        c.classList.toggle('is-current', on);
        if (on) { c.setAttribute('aria-current', 'true'); c.querySelector('.thumb')?.insertAdjacentHTML('beforeend', '<span class="badge-now"><i class="eq" aria-hidden="true"><b></b><b></b><b></b></i>재생 중</span>'); } else c.removeAttribute('aria-current');
      }
      this.revealCurrentCard();
    };
    if (clipSource && clipSource.uids.includes(currentUid)) {
      if (!dock) return;
      this.dockMore = clipSource.more || null;
      dock.innerHTML = `<div class="grid clip-grid dock-grid">${clipSource.html.join('')}</div>`;
      for (const n of dock.querySelectorAll('.badge-now')) n.remove();
      mark();
      return;
    }
    try {
      // [72차] 채널 클립은 다음 쪽 커서를 기억한다 — 끝 클립에서 '다음'(또는 자동 넘김)을 누르면 이어 받는다. 예전엔 20개를 받고
      //   17개만 보여 그 뒤로는 넘길 수 없었다.
      const page = channelId ? await api.channelClips(channelId, null, 20) : null;
      const list = page ? page.items : await api.popularClips('WITHIN_7_DAYS', 'POPULAR');
      if (seq !== this.seq || !dock) return;
      this.dockMore = page && page.nextCursor ? { channelId, cursor: page.nextCursor } : null;
      const rows = page ? [...(list || [])] : (list || []).slice(0, 17);
      if (!rows.some((c) => (c.clipUID || c.clipUid) === currentUid) && this.info) rows.unshift({ ...this.info, clipUID: currentUid });
      dock.innerHTML = rows.length > 1 ? `<div class="grid clip-grid dock-grid">${rows.map((c) => clipCard(c, { noChannel: Boolean(channelId) })).join('')}</div>` : emptyState('다른 클립이 없습니다');
      mark();
    } catch (e) {
      if (seq !== this.seq || !dock) return;
      // 까닭과 '다시 시도'를 보인다 — 예전엔 '목록을 불러오지 못했습니다'만 남아 클립을 다시 열어야 했다. 다시 시도는 옆 목록만
      // 받는다(화면 전체를 다시 부르는 전역 처리기로 올라가지 않게).
      dock.innerHTML = errorState('다른 클립을 불러오지 못했습니다', e);
      dock.querySelector('[data-retry]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (seq !== this.seq) return;
        // [69차] 키보드로 눌렀으면 새 목록(또는 다시 시도)으로 초점을 옮긴다 — 단추가 지워져 초점이 body 로 떨어졌다
        const kb = ev.currentTarget === document.activeElement;
        dock.innerHTML = dockSkeleton();
        this.loadDock(channelId, currentUid, seq).then(() => {
          this.syncClipNav(currentUid);
          if (seq === this.seq && this.clipEnded) this.onClipEnded(); // [75차] 받는 사이 끝났으면
          if (kb && seq === this.seq && !dock.contains(document.activeElement)) (dock.querySelector('.card .card-open, .card, [data-retry]') || this.root.querySelector('[data-media="back"]'))?.focus({ preventScroll: true });
        });
      }, { once: true });
    }
  }

  /**
   * [77차] 재생 중 카드를 옆 목록 안에 보이게 — 앞 화면의 스크롤 위치를 돌려준 뒤, 카드가 칸 밖이면 그만큼만 옮긴다(처음 열면 가운데로).
   * 예전엔 클립을 넘길 때마다 목록이 맨 위로 돌아가, 아래쪽 클립을 보면 지금 클립이 어디인지 목록에서 보이지 않았다.
   * 옆 목록 칸(.media-side)만 옮긴다 — scrollIntoView 는 화면 전체까지 움직였다.
   */
  revealCurrentCard() {
    const side = this.body.querySelector('.media-layout.clip .media-side');
    const card = side?.querySelector('.media-card.clip.is-current');
    const prev = this.dockScroll;
    this.dockScroll = null;
    this.revealWatch?.disconnect();
    if (!side || !card) return;
    if (prev != null) side.scrollTop = prev;
    const place = () => {
      if (side.scrollHeight <= side.clientHeight + 1) return;
      const s = side.getBoundingClientRect();
      const c = card.getBoundingClientRect();
      const head = side.querySelector('.section-title');
      const top = Math.max(s.top, head ? head.getBoundingClientRect().bottom : s.top) + 8;
      const bottom = s.bottom - 8;
      if (c.top >= top && c.bottom <= bottom) return;
      if (prev == null) side.scrollTop += c.top - top - Math.max(0, (bottom - top - c.height) / 2);
      else side.scrollTop += c.top < top ? c.top - top : c.bottom - bottom;
    };
    place();
    // 열린 직후 옆 목록 폭이 전환(has-insight·창 폭 단계)으로 바뀌거나 글꼴이 늦게 와 제목 줄 수가 바뀌면 카드가 밀린다 —
    //   1.5초 동안 목록 크기가 바뀌면 다시 맞춘다. 그사이 사용자가 목록을 굴리거나 누르면 그만둔다(스크롤 위치 비교는 브라우저의
    //   스크롤 고정이 바꾼 값까지 사용자 스크롤로 잘못 읽었다).
    const grid = side.querySelector('.dock-grid');
    if (!grid || typeof ResizeObserver !== 'function') return;
    const stop = () => { ro.disconnect(); for (const t of USER_SCROLL) side.removeEventListener(t, stop); };
    const ro = new ResizeObserver(() => { if (card.isConnected) place(); else stop(); });
    for (const t of USER_SCROLL) side.addEventListener(t, stop, { once: true, passive: true });
    ro.observe(grid);
    this.revealWatch = { disconnect: stop };
    setTimeout(stop, 1500);
  }

  /** [69차] 이전·다음 클립 단추 — 옆 목록 차례. 끝이면 aria-disabled(초점은 남는다). */
  syncClipNav(uid) {
    const list = this.dockUids || [];
    const i = list.indexOf(uid);
    const prev = this.body.querySelector('[data-media="prev-clip"]');
    const next = this.body.querySelector('[data-media="next-clip"]');
    if (!prev || !next) return;
    prev.setAttribute('aria-disabled', String(i <= 0));
    next.setAttribute('aria-disabled', String(i < 0 || (i >= list.length - 1 && !this.dockMore)));
    const pos = this.body.querySelector('.clip-pos');
    if (pos) pos.textContent = i >= 0 && list.length > 1 ? `${i + 1} / ${list.length}` : '';
    this.body.querySelector('.clip-nav')?.toggleAttribute('hidden', list.length < 2);
  }

  /** 옆 목록에서 한 칸 옮겨 연다 — 기록은 쌓지 않는다(클립을 넘겨 본 만큼 뒤로 가기를 눌러야 했다). */
  stepClip(dir, focusKey = null, auto = false) {
    if (this.kind !== 'clip') return false;
    if (!this.info) {
      // [74차] 오류 화면·받는 중 — 넘겨 보던 목록의 다음 클립으로(앞 클립 정보로 움직이지 않는다)
      const next = dir > 0 && this.openingUid ? this.nextFromSource(this.openingUid) : null;
      if (!next) return false;
      this.cancelAutoNext();
      this.focusAfter = focusKey;
      this.openNextClip(next, auto);
      return true;
    }
    const list = this.dockUids || [];
    const i = list.indexOf(this.info.clipUid);
    const uid = i >= 0 ? list[i + dir] : null;
    if (!uid) {
      if (dir > 0 && i >= 0 && this.dockMore) { this.extendDock(focusKey, auto); return true; }
      return false;
    }
    this.cancelAutoNext();
    this.keepDock();
    noteClipSource(this.body.querySelector(`.media-dock [data-clip-uid="${CSS.escape(uid)}"]`)); // 조회수·날짜
    this.focusAfter = focusKey;
    // [74차] 자동 넘김 표시는 실제로 열 때만 — 예전엔 열기 전에 켜 두어, 다음 쪽이 없거나 받기에 실패하면 남은 표시 때문에
    //   다음에 손으로 연 클립까지 '자동으로 연 것'이 되어 열리지 않으면 혼자 건너뛰었다.
    this.openNextClip(uid, auto);
    return true;
  }

  /**
   * [72차] 옆 목록에서 다른 클립으로 넘어갈 때 지금 목록(이어 받은 쪽·다음 쪽 커서 포함)을 그대로 넘긴다. 예전엔 채널·인기 목록에서
   * 연 클립이면 넘길 때마다 목록을 서버에서 다시 받았다 — 이어 받은 뒤쪽 클립으로 넘어가면 첫 쪽으로 돌아가 차례가 끊겼다.
   */
  keepDock() {
    const cards = [...this.body.querySelectorAll('.media-dock .media-card.clip[data-clip-uid]')];
    if (cards.length < 2) return;
    // 연 목록 그대로면 두기 — [75차] 이어 받아 뒤쪽이 붙었으면 다시 적는다. 예전엔 연 목록에 지금 클립이 있고 마지막 쪽까지 받아
    //   커서가 없어지면 그대로 두어, 이어 받은 클립으로 넘어가면 옆 목록이 채널 첫 쪽으로 돌아가 차례·자동 넘김이 끊겼다.
    if (clipSource && this.info && clipSource.uids.includes(this.info.clipUid) && !this.dockMore
      && clipSource.uids.length === cards.length && cards.every((c, i) => c.dataset.clipUid === clipSource.uids[i])) return;
    const html = cards.map(cleanCardHtml);
    const label = this.body.querySelector('#clip-dock-title')?.textContent?.trim() || '';
    clipSource = { uids: cards.map((c) => c.dataset.clipUid), html, label, more: this.dockMore };
  }

  /** [72차] 채널 클립 옆 목록의 다음 쪽을 받아 붙이고 다음 클립으로 넘어간다(끝 클립에서 '다음'·자동 넘김). */
  async extendDock(focusKey = null, auto = false) {
    const more = this.dockMore;
    const seq = this.seq;
    const grid = this.body.querySelector('.media-dock .dock-grid');
    if (!more || !grid || this.dockLoading) return;
    this.dockLoading = true;
    try {
      const page = await api.channelClips(more.channelId, more.cursor, 20, Boolean(more.popular)); // [73차] 정렬도 이어서
      if (seq !== this.seq) return;
      const have = new Set(this.dockUids);
      const fresh = (page.items || []).filter((c) => { const u = c.clipUID || c.clipUid; return u && !have.has(u); });
      this.dockMore = page.nextCursor && fresh.length ? { channelId: more.channelId, cursor: page.nextCursor, popular: Boolean(more.popular) } : null;
      grid.insertAdjacentHTML('beforeend', fresh.map((c) => clipCard(c, { noChannel: true })).join(''));
      this.dockUids = [...grid.querySelectorAll('.media-card.clip[data-clip-uid]')].map((c) => c.dataset.clipUid);
      this.syncClipNav(this.info?.clipUid);
      if (!fresh.length || !this.stepClip(1, focusKey, auto)) toast('마지막 클립입니다', 1200);
    } catch (e) {
      if (seq === this.seq) toast(`다음 클립을 불러오지 못했습니다 — ${friendlyError(e)}`);
    } finally {
      if (seq === this.seq) this.dockLoading = false;
    }
  }

  /**
   * [72차] 클립이 끝나면(임베드 ended·앱 영상 ended) 3초 뒤 다음 클립 — 무대 위에 다음 제목과 '지금 보기'·'취소'를 띄운다.
   * 자동 넘김을 껐거나 다음 클립이 없으면 아무것도 하지 않는다. 예전엔 클립이 끝나면 멈춘 채로 남아 다음을 직접 눌러야 했다.
   */
  onClipEnded() {
    if (this.kind !== 'clip' || this.root.hidden || !this.info) return;
    this.clipEnded = true; // [75차] 목록을 받는 중이거나 자동 넘김이 꺼져 있어도 끝난 것은 기억한다(받은 뒤·켠 뒤 이어 넘긴다)
    if (!loadClipAuto() || this.autoNextTimer) return;
    const list = this.dockUids || [];
    const i = list.indexOf(this.info.clipUid);
    if (i < 0 || (i >= list.length - 1 && !this.dockMore)) return;
    const stage = this.body.querySelector('.clip-stage');
    if (!stage) return;
    const nextUid = list[i + 1];
    const title = nextUid ? this.body.querySelector(`.media-dock [data-clip-uid="${CSS.escape(nextUid)}"] .card-title`)?.textContent?.trim() : '';
    const seq = this.seq;
    stage.querySelector('.clip-next')?.remove();
    stage.insertAdjacentHTML('beforeend', `<div class="clip-next" role="status"><span class="clip-next-label">${CLIP_AUTO_NEXT_MS / 1000}초 뒤 다음 클립</span>${title ? `<strong class="clip-next-title">${esc(title)}</strong>` : ''}`
      + '<div class="clip-next-actions"><button class="btn primary" data-media="next-now">지금 보기</button><button class="btn" data-media="cancel-next">취소</button></div></div>');
    this.autoNextTimer = setTimeout(() => {
      this.autoNextTimer = 0;
      if (seq !== this.seq || this.root.hidden) return;
      const kb = stage.contains(document.activeElement);
      stage.querySelector('.clip-next')?.remove();
      this.stepClip(1, kb ? 'next-clip' : null, true);
    }, CLIP_AUTO_NEXT_MS);
  }

  onVodEnded() {
    const stage = this.body.querySelector('.media-stage');
    if (!stage || this.kind !== 'vod' || stage.querySelector('.vod-end')) return;
    const ch = this.info && this.info.channelId;
    stage.insertAdjacentHTML('beforeend', `<div class="clip-next vod-end" role="status"><span class="clip-next-label">다 봤습니다</span><strong class="clip-next-title">${esc(this.info?.title || '')}</strong>`
      + `<div class="clip-next-actions"><button class="btn" data-media="replay">처음부터</button>${ch ? `<button class="btn primary" data-media="channel-vods" data-channel-id="${esc(ch)}">이 채널 다시보기</button>` : ''}</div></div>`);
  }

  cancelAutoNext() {
    clearTimeout(this.autoNextTimer);
    this.autoNextTimer = 0;
    this.body.querySelector('.clip-next')?.remove();
    this.body.querySelector('.clip-skip-note')?.remove();
  }

  /** 키보드로 넘겼으면 같은 자리(넘기기 단추·옆 목록의 새 카드)로 초점을 돌려준다 — 화면을 갈아 끼워 body 로 떨어졌다. */
  restoreClipFocus(seq) {
    const key = this.focusAfter;
    this.focusAfter = null;
    if (!key || seq !== this.seq) return;
    const el = key === 'dock'
      ? this.body.querySelector('.media-dock .media-card.clip.is-current')
      : this.body.querySelector(`[data-media="${key}"][aria-disabled="false"]`) || this.body.querySelector('.media-title');
    if (!el) return;
    if (el.classList.contains('media-title')) el.setAttribute('tabindex', '-1');
    el.focus({ preventScroll: key !== 'dock' });
    if (key === 'dock') el.scrollIntoView({ block: 'nearest' });
  }

  saveProgress() {
    const v = this.video;
    const info = this.info;
    if (!v || !info || this.kind !== 'vod' || !Number.isFinite(v.currentTime) || v.currentTime < 1) return;
    // 위치가 그대로면(일시정지한 채 두기) 다시 쓰지 않는다 — 10초마다(시간당 360번) 같은 값을 DB 에 커밋했다.
    if (this.savedAt != null && Math.abs(v.currentTime - this.savedAt) < 0.5) return;
    const at = v.currentTime;
    this.savedAt = at;
    api.vodProgressSave(info.videoNo, at, v.duration || info.duration, info.title, info.channelName, info.thumbnailUrl || null)
      .catch(() => {
        // [39차 C03] 저장이 실패했으면 '이미 적은 위치'로 기억하지 않는다 — 예전엔 실패한 위치가 남아, 저장소가 회복돼도
        //   같은 자리(일시정지한 채)의 뒤 저장 기회를 모두 건너뛰었다. 그사이 다른 위치·영상을 적었으면 건드리지 않는다.
        if (this.info === info && this.savedAt === at) this.savedAt = null;
      });
  }

  /**
   * 다시보기·클립 키 — Space 재생/멈춤, ←/→ 10초(⇧ 60초), ↑/↓ 볼륨, M 소리, F 전체 화면, </> 속도 한 단계, 0~9 전체 길이의 0~90%. 예전엔 영상에 초점이 있을 때만
   * 기본 컨트롤이 받아 화면 어디서나 쓰던 라이브와 달랐다(감사 UX-M07). 영상 자체에 초점이 있으면 기본 컨트롤에 맡긴다.
   */
  onKey(e) {
    if (this.root.hidden || e.metaKey || e.ctrlKey || e.altKey || keyBelongsToTarget(e)) return;
    // [69차] 클립(임베드라 <video> 가 없다) — [ ] 이전·다음 클립, ⇧N/⇧P 도. 예전엔 클립 화면에 단축키가 하나도 없었다.
    if (this.kind === 'clip') {
      const ck = e.key.length === 1 ? (plainLetter(e) || e.key) : e.key;
      const dir = ck === ']' || (e.shiftKey && ck.toLowerCase() === 'n') ? 1 : ck === '[' || (e.shiftKey && ck.toLowerCase() === 'p') ? -1 : 0;
      if (dir && !e.repeat) { e.preventDefault(); if (!this.stepClip(dir, null)) toast(dir > 0 ? '마지막 클립입니다' : '첫 클립입니다', 1200); return; }
      if (dir) return;
      if (!e.shiftKey && ck.toLowerCase() === 'a' && !e.repeat) { e.preventDefault(); this.toggleClipAuto(true); return; }
      // [72차] 앱이 바로 트는 클립(로그인한 19세)은 다시보기와 같은 키(Space·←/→·↑/↓·M·F·속도)를 쓴다 — 예전엔 클립 화면이
      //   [ ] 말고는 키를 하나도 받지 않아 영상에 초점을 줘야만 멈출 수 있었다. 임베드는 iframe 이라 그대로 둔다.
      if (!this.body.querySelector('video.clip-video')) return;
    }
    const v = this.video;
    if (!v || e.target === v || document.querySelector('.ad-overlay')) return;
    // [73차] 옆 목록 카드에 초점이 있으면 카드 키(Space 열기·화살표 이동)가 먼저 — 예전엔 Space 가 재생·정지와 카드 열기를 함께,
    //   ←/→ 가 10초 이동과 카드 이동을 함께 했다.
    if (e.target?.closest?.('.media-side')) return;
    // 글자 키는 물리 키로도 — 한글 입력 상태에서 K·M·F 가 'ㅏ'·'ㅡ'·'ㄹ' 로 와 듣지 않았다(시청 화면과 같게).
    const k = e.key.length === 1 ? (plainLetter(e) || e.key) : e.key;
    // 누르고 있으면(자동 반복) 한 번만 — 예전엔 반복 입력마다 재생·정지가 번갈아 돌았다(40차 T-D48).
    if (k === ' ' || k === 'k') { e.preventDefault(); if (e.repeat) return; if (v.paused) v.play().catch(() => {}); else v.pause(); }
    else if (k === 'ArrowLeft' || k === 'ArrowRight') {
      e.preventDefault();
      const d = (e.shiftKey ? 60 : 10) * (k === 'ArrowLeft' ? -1 : 1);
      // [66차] 누르고 있으면(자동 반복) 목표만 쌓고 멈춘 뒤 한 번 옮긴다(라이브 되감기와 같은 방식) — 예전엔 반복마다(초당 ~30번)
      //   옮겨 조각을 버리고 다시 받느라 영상이 멈칫거렸다. 옮길 자리는 짧게 알린다(기본 컨트롤이 숨어 있으면 알 길이 없었다).
      const base = this.seekTarget ?? v.currentTime;
      const target = Math.max(0, Math.min(v.duration || Infinity, base + d));
      clearTimeout(this.seekTimer);
      const go = () => { this.seekTarget = null; if (this.video === v) v.currentTime = target; };
      if (e.repeat) { this.seekTarget = target; this.seekTimer = setTimeout(go, 160); } else go();
      for (const t of document.querySelectorAll('#toast-stack .toast[data-msg^="이동 "]')) t.remove();
      if (Number.isFinite(v.duration)) toast(`이동 ${formatDuration(Math.round(target))} / ${formatDuration(Math.round(v.duration))}`, 900);
    } else if (k === 'ArrowUp' || k === 'ArrowDown') {
      e.preventDefault();
      v.volume = Math.max(0, Math.min(1, Math.round((v.volume + (k === 'ArrowUp' ? 0.05 : -0.05)) * 100) / 100));
      if (v.volume > 0) v.muted = false;
      // [66차] 바뀐 음량을 짧게 알린다 — 기본 컨트롤이 숨어 있으면 ↑/↓ 를 눌러도 화면에 아무 표시가 없었다.
      for (const t of document.querySelectorAll('#toast-stack .toast[data-msg^="음량 "]')) t.remove();
      toast(`음량 ${Math.round(v.volume * 100)}%`, 900);
    } else if (e.key === '<' || e.key === '>' || (e.shiftKey && (e.code === 'Comma' || e.code === 'Period'))) {
      // 속도 한 단계 — 한글 자판에서도 Shift+,/. 물리 키로.
      e.preventDefault();
      const up = e.key === '>' || (e.key !== '<' && e.code === 'Period');
      const cur = v.playbackRate || 1;
      const next = up
        ? (SPEEDS.find((s) => s > cur + 0.001) ?? SPEEDS[SPEEDS.length - 1])
        : ([...SPEEDS].reverse().find((s) => s < cur - 0.001) ?? SPEEDS[0]);
      this.setRate(next, true);
    } else if (!e.shiftKey && /^Digit[0-9]$/.test(e.code || '')) {
      // 0~9 — 전체 길이의 0~90% 로(유튜브와 같다).
      if (!Number.isFinite(v.duration) || v.duration <= 0) return;
      e.preventDefault();
      v.currentTime = (v.duration * Number(e.code.slice(5))) / 10;
    } else if (k === 'm') {
      if (e.repeat) return;
      v.muted = !v.muted;
    } else if (k === 'f') {
      if (e.repeat) return;
      this.toggleFullscreen();
    }
  }

  /** 클립 자동 넘김을 켜고 끈다 — 단추와 A 키. 끄면 기다리던 넘김도 취소한다. */
  toggleClipAuto(notify = false) {
    const on = !loadClipAuto();
    saveClipAuto(on);
    this.body.querySelector('[data-media="clip-auto"]')?.setAttribute('aria-pressed', String(on));
    if (!on) this.cancelAutoNext();
    else if (this.clipEnded) this.onClipEnded(); // [75차] 끝난 뒤 켜면 바로 다음 클립 안내 — 예전엔 켜도 멈춘 채였다
    if (notify) {
      for (const t of document.querySelectorAll('#toast-stack .toast[data-msg^="자동 넘김 "]')) t.remove();
      toast(on ? '자동 넘김 켬 — 클립이 끝나면 다음 클립' : '자동 넘김 끔', 1200);
    }
  }

  toggleFullscreen() {
    const v = this.video;
    if (!v) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (v.webkitDisplayingFullscreen) v.webkitExitFullscreen?.();
    else if (v.requestFullscreen) v.requestFullscreen().catch(() => {});
    else v.webkitEnterFullscreen?.();
  }

  /** 재생 속도를 바꾸고 기억한다 — notify 면 화면에 짧게 알린다(키로 바꿨을 때). */
  setRate(rate, notify = false) {
    const v = this.video;
    if (!v || !SPEEDS.includes(rate)) return;
    v.defaultPlaybackRate = rate;
    v.playbackRate = rate;
    this.syncRateSelect(rate);
    if (this.kind === 'vod') saveRate(rate); // 클립 속도는 그 클립에만
    if (notify) {
      // 연달아 누르면 앞 알림은 걷는다(속도마다 문구가 달라 쌓였다).
      for (const t of document.querySelectorAll('#toast-stack .toast[data-msg^="재생 속도 "]')) t.remove();
      toast(`재생 속도 ${rate}x`, 1000);
    }
  }

  syncRateSelect(rate) {
    const sel = this.body.querySelector('[data-media-select="speed"]');
    if (sel && SPEEDS.includes(rate) && Number(sel.value) !== rate) sel.value = String(rate);
  }

  /** 다시보기 재생 실패 안내 — 영상 위에 문구와 '다시 시도'·'치지직에서 열기'(onClick 의 retry·external). */
  showStageError(video) {
    const stage = video.closest('.media-stage');
    if (!stage || stage.querySelector('.media-error')) return;
    stage.insertAdjacentHTML('beforeend', `
      <div class="media-error" role="alert">
        <p>영상을 불러오지 못했습니다</p>
        <div class="error-actions"><button class="btn" data-media="retry">다시 시도</button><button class="btn ghost" data-media="external">치지직에서 열기</button></div>
      </div>`);
  }

  /** 다시보기 재생 주소를 새로 받는다(서명 주소) — 받은 시각도 적는다. 실패하면 false(옛 주소 그대로). */
  async refreshVodInfo() {
    if (this.kind !== 'vod' || this.info?.videoNo == null) return false;
    const seq = this.seq;
    try {
      const fresh = await api.vodPlay(this.info.videoNo, true); // 캐시가 아닌 새 서명 주소(40차 T-N54)
      if (seq !== this.seq) return false;
      this.info = { ...this.info, ...fresh };
      this.infoAt = Date.now();
      return true;
    } catch { return false; }
  }

  /** 고른 화질의 주소 — 새로 받은 목록에서도 같은 트랙(해상도·이름 또는 순번)을 찾는다. */
  qualityUrl(index, label = '') {
    const list = this.info?.qualities || [];
    if (index == null) return this.info?.streamUrl || null;
    const direct = list[index];
    const match = label
      ? ((direct && (direct.resolution || direct.name) === label) ? direct : list.find((x) => x && (x.resolution || x.name) === label))
      : null;
    const q = match || direct;
    return (q && q.url) || this.info?.streamUrl || null;
  }

  /** 보던 자리·속도·화질 그대로 다시 불러온다('다시 시도'·자동 재시도·연결 복구). */
  async reload() {
    const v = this.video;
    if (!v || !this.info) return;
    this.root?.querySelector('.media-error')?.remove();
    // 보던 자리에서 다시 — 예전엔 처음(0:00)부터 재생해, 10초 뒤 이어 보기 위치까지 처음으로 덮었다.
    const at = Number.isFinite(v.currentTime) ? v.currentTime : 0;
    const rate = v.playbackRate || 1;
    const seq = this.seq;
    // [40차 T-X05] 소스 교체 순번 — 주소를 기다리는 동안 화질을 바꾸거나 다시 불러오면 이 늦은 응답은 버린다.
    //   기다리는 동안의 탐색·속도·일시정지도 덮지 않는다 — 위치·속도는 응답 뒤에 다시 읽고, 그사이 멈췄으면 멈춘 채 둔다.
    //   예전엔 기다리기 전에 잡은 위치·속도로 되돌리고 늘 재생했다(480초·1.5배속·정지 → 120초·1배속·재생).
    const srcSeq = ++this.srcSeq;
    let pausedMeanwhile = false;
    const onPause = () => { pausedMeanwhile = true; };
    v.addEventListener('pause', onPause);
    // 다시보기는 재생 주소를 새로 받는다 — 주소에 서명이 붙어 있어, 오래 멈췄다가 만료되면 같은 주소로는 계속 실패했다.
    try { await this.refreshVodInfo(); } finally { v.removeEventListener('pause', onPause); }
    if (seq !== this.seq || v !== this.video || srcSeq !== this.srcSeq) return;
    // 고른 화질 그대로 — 예전엔 늘 '자동' 주소를 다시 넣어, 화질 칸은 1080p 인데 자동으로 재생됐다.
    const sel = this.body ? this.body.querySelector('[data-media-select="quality"]') : null;
    const label = sel && sel.selectedOptions?.[0] ? sel.selectedOptions[0].textContent : '';
    const src = this.qualityUrl(sel && sel.value !== '' ? Number(sel.value) : null, label);
    if (!src) return;
    // 메타데이터 전에 앞 교체가 남아 있으면 그 위치를 잇는다. 기다리는 동안 옮겼으면 옮긴 자리로.
    const pending = this.pendingSwap && this.pendingSwap.v === v && v.readyState < 1 ? this.pendingSwap : null;
    const now = Number.isFinite(v.currentTime) ? v.currentTime : 0;
    const want = pending ? pending.at : (Math.abs(now - at) >= 0.5 ? now : at);
    this.swapSource(v, src, { at: want, keep: want >= 1, rate: v.playbackRate || rate, paused: pausedMeanwhile });
    v.load();
    if (!pausedMeanwhile) v.play().catch(() => {});
  }

  /**
   * 소스를 바꾼다 — 앞 교체가 걸어 둔 메타데이터 처리는 걷는다(예전엔 둘 다 남아 늦게 온 쪽이 위치·재생을 덮었다).
   * intent: { at, keep(위치를 옮길까), rate, paused } — 메타데이터가 오면 그대로 맞춘다. 메타데이터 전에 또 바꾸면 이 뜻을 이어받는다.
   * 멈춘 뜻이면 메타데이터 때 멈춘다 — video 에 autoplay 가 있어 새 주소는 저절로 재생된다.
   */
  swapSource(v, src, intent) {
    if (this.pendingSwap) this.pendingSwap.v.removeEventListener('loadedmetadata', this.pendingSwap.fn);
    const swap = { v, ...intent };
    swap.fn = () => {
      if (this.pendingSwap === swap) this.pendingSwap = null;
      if (swap.keep) v.currentTime = swap.at;
      v.playbackRate = swap.rate;
      if (swap.paused) v.pause(); else v.play().catch(() => {});
    };
    this.pendingSwap = swap;
    v.addEventListener('loadedmetadata', swap.fn, { once: true });
    v.src = src;
  }

  leave() {
    cancelPreroll();
    clearTimeout(this.seekTimer);
    this.seekTarget = null;
    // 이어 보기 알림을 걷는다 — 예전엔 5초 안에 떠나면 다른 화면(또는 다음 다시보기) 위에 '처음부터'가 남았고, 누르면
    // 이미 떠난 영상에 걸려 아무 일도 없었다(다음 다시보기의 알림과 둘이 쌓이기도 했다).
    for (const t of document.querySelectorAll(`#toast-stack .toast[data-msg$="${RESUME_TOAST_TAIL}"]`)) t.remove();
    clearInterval(this.saveTimer);
    clearTimeout(this.revealTimer);
    clearTimeout(this.autoNextTimer);
    this.autoNextTimer = 0;
    this.dockMore = null;
    this.dockLoading = false;
    clearNowPlaying(window);
    // 클립은 치지직 임베드 iframe 이라 화면을 떠나도 소리가 계속 났다 — 비운다.
    for (const f of this.root.querySelectorAll('iframe.clip-embed')) f.src = 'about:blank';
    if (this.clipHls) { try { this.clipHls.destroy(); } catch { /* 무시 */ } this.clipHls = null; }
    const v = this.video;
    if (v) {
      if (v.webkitDisplayingFullscreen) { try { v.webkitExitFullscreen?.(); } catch { /* 무시 */ } }
      this.saveProgress();
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
  }

  async onClick(e) {
    const clip = e.target.closest('[data-clip-uid]');
    if (clip) {
      if (clip.classList.contains('is-current')) return; // 재생 중인 클립
      this.keepDock();
      noteClipSource(clip);
      if (clip === document.activeElement || clip.contains(document.activeElement)) this.focusAfter = 'dock';
      window.dispatchEvent(new CustomEvent('cview:open-clip', { detail: { clipUid: clip.dataset.clipUid, replace: true } }));
      return;
    }
    const a = e.target.closest('[data-media]');
    if (!a) return;
    switch (a.dataset.media) {
      case 'back': this.onBack(); break;
      case 'prev-clip': case 'next-clip':
        if (a.getAttribute('aria-disabled') === 'true') break;
        this.stepClip(a.dataset.media === 'next-clip' ? 1 : -1, a === document.activeElement ? a.dataset.media : null);
        break;
      case 'retry': {
        // 키보드로 눌렀으면 다시 받은 뒤 뒤로 단추로 — 오류 칸을 통째로 지워 초점이 body 로 떨어졌다
        const kb = a === document.activeElement;
        a.closest('.media-error')?.remove();
        await this.reload();
        if (kb && (!document.activeElement || document.activeElement === document.body)) this.root.querySelector('[data-media="back"]')?.focus({ preventScroll: true });
        break;
      }
      case 'clip-auto': this.toggleClipAuto(); break;
      case 'skip-clip':
        // [74차] 키보드로 눌렀으면 다음 클립에서도 '다음' 단추로 — 화면을 갈아 끼워 초점이 body 로 떨어졌다
        this.focusAfter = a === document.activeElement ? 'next-clip' : null;
        this.cancelAutoNext();
        this.openNextClip(a.dataset.nextUid);
        break;
      case 'next-now': {
        const kb = a === document.activeElement;
        this.cancelAutoNext();
        if (!this.stepClip(1, kb ? 'next-clip' : null)) toast('마지막 클립입니다', 1200);
        break;
      }
      case 'cancel-next': {
        const kb = a === document.activeElement;
        this.cancelAutoNext();
        if (kb) this.body.querySelector('[data-media="next-clip"]')?.focus({ preventScroll: true });
        break;
      }
      case 'retry-clip': {
        if (this.kind !== 'clip' || !this.info) break;
        window.dispatchEvent(new CustomEvent('cview:open-clip', { detail: { clipUid: this.info.clipUid, replace: true } }));
        break;
      }
      case 'channel': this.onOpenChannel(a.dataset.channelId); break;
      case 'channel-vods': this.onOpenChannel(a.dataset.channelId, 'vod'); break;
      case 'replay': {
        const v = this.video;
        const kb = a === document.activeElement;
        this.body.querySelector('.vod-end')?.remove();
        if (v) { v.currentTime = 0; v.play().catch(() => {}); }
        // [74차] 키보드로 눌렀으면 영상으로 — 단추가 든 알림을 걷어 초점이 body 로 떨어졌다
        if (kb) v?.focus({ preventScroll: true });
        break;
      }
      case 'external': {
        api.openExternal(chzzkUrl(this.kind, this.info)).catch((er) => toast(friendlyError(er)));
        break;
      }
      case 'copy-link': {
        if (!this.info) break;
        const done = () => toast('링크를 복사했습니다', 1200);
        const fail = () => toast('링크를 복사하지 못했습니다');
        try { navigator.clipboard.writeText(chzzkUrl(this.kind, this.info)).then(done, fail); } catch { fail(); }
        break;
      }
      case 'download': {
        const i = this.info;
        if (this.kind === 'vod') startDownload('vod', i.videoNo, i.title, i.channelName);
        else startDownload('clip', i.clipUid, i.clipTitle, i.optionalProperty?.ownerChannel?.channelName || i.ownerChannel?.channelName || i.channel?.channelName || '');
        break;
      }
      case 'later': {
        const i = this.info;
        // 요청 중엔 다시 누르지 않게 — 예전엔 빠르게 두 번 누르면 둘 다 '담기'로 가 해제가 되지 않았다.
        if (a.getAttribute('aria-disabled') === 'true') break;
        const next = !i.watchLater;
        a.setAttribute('aria-disabled', 'true'); // [69차] disabled 는 누른 단추의 초점을 문서 처음으로 떨어뜨렸다
        try {
          await api.vodWatchLaterSet(i.videoNo, next, i.title, i.channelName, i.thumbnailUrl || null, i.duration);
          i.watchLater = next;
          a.classList.toggle('primary', next);
          a.textContent = next ? '나중에 보기 ✓' : '나중에 보기';
          a.setAttribute('aria-pressed', String(next));
        } catch (er) { toast(friendlyError(er)); } finally { a.removeAttribute('aria-disabled'); }
        break;
      }
      default: break;
    }
  }

  async onChange(e) {
    const sel = e.target.closest('[data-media-select]');
    if (!sel) return;
    const v = this.video;
    if (!v) return;
    if (sel.dataset.mediaSelect === 'speed') {
      this.setRate(Number(sel.value) || 1);
    } else if (sel.dataset.mediaSelect === 'quality') {
      // 재생 정보를 받은 지 오래면 주소부터 새로 받는다 — 화질 주소에도 서명이 붙어, 예전엔 1시간 넘게 본 뒤 화질을 바꾸면
      // 만료된 주소로 늘 '영상을 불러오지 못했습니다'가 떴다.
      const srcSeq = ++this.srcSeq; // 앞서 주소를 기다리던 다시 불러오기·화질 바꾸기는 이것으로 버려진다(40차 T-X05)
      if (Date.now() - (this.infoAt || 0) > VOD_URL_FRESH_MS) {
        const seq = this.seq;
        await this.refreshVodInfo();
        if (seq !== this.seq || v !== this.video || srcSeq !== this.srcSeq) return;
      }
      const label = sel.selectedOptions?.[0] ? sel.selectedOptions[0].textContent : '';
      const q = sel.value === ''
        ? null
        : ((label && (this.info.qualities || []).find((x) => x && (x.resolution || x.name) === label)) || (this.info.qualities || [])[Number(sel.value)]);
      // 오류 막을 걷는다 — 예전엔 다른 화질로 재생이 돼도 검은 오류 막이 영상을 덮은 채 남았다.
      v.closest('.media-stage')?.querySelector('.media-error')?.remove();
      const at = v.currentTime;
      const rate = v.playbackRate;
      // 첫 로드 중(메타데이터 전)에 바꾸면 위치를 옮기지 않는다 — 남아 있는 이어 보기 처리가 새 주소에서 위치를 맞춘다.
      // 예전엔 그 뒤에 0 으로 되돌려 이어 보기 위치를 잃고, 주기 저장이 처음부터 본 위치로 저장 값을 덮었다.
      const keepPosition = v.readyState >= 1;
      // 멈춘 채 화질을 바꾸면 멈춘 채로 — 예전엔 새 주소를 불러온 뒤 늘 재생했다.
      const wasPaused = keepPosition && v.paused;
      // [40차 T-X06] 앞 화질 바꾸기의 메타데이터를 기다리는 중에 또 바꾸면(readyState 0) 앞 뜻(위치·멈춤)을 잇는다 — 예전엔
      //   두 번째 변경이 멈춤을 모르고(wasPaused=false) 앞 리스너도 남아 둘 다 돌며 재생했다.
      const prev = !keepPosition && this.pendingSwap && this.pendingSwap.v === v ? this.pendingSwap : null;
      this.swapSource(v, q ? q.url : this.info.streamUrl, prev
        ? { at: prev.at, keep: prev.keep, rate, paused: prev.paused }
        : { at, keep: keepPosition, rate, paused: wasPaused });
    }
  }
}

/** 썸네일 URL(카드) — 이어 보기 카드용. */
export function continueCard(item, { remove = null } = {}) {
  const thumb = safeUrl(item.thumbnailUrl);
  const pct = item.duration > 0 ? Math.min(100, Math.round((item.position / item.duration) * 100)) : 0;
  // remove — 보관함 '이어 보기'·'나중에 보기'에서 이 항목만 빼는 단추(✕). 값은 목록 이름('continue' | 'later').
  const label = remove === 'later' ? '나중에 보기에서 빼기' : '이어 보기에서 빼기';
  const removeBtn = remove ? `<button type="button" class="icon-btn card-remove" data-lib="shelf-remove" data-shelf="${esc(remove)}" aria-label="${esc(`${item.title || '제목 없음'} — ${label}`)}" title="${label}">✕</button>` : '';
  return `
    <article class="card media-card" tabindex="0" data-vod-no="${esc(item.videoNo)}" title="${esc(item.title)}">
      ${removeBtn}
      <div class="thumb"${previewAttr('vod', item.videoNo)}>
        ${thumb ? `<img src="${esc(imageSrc(thumb, 'vod'))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
        <span class="badge-duration">${esc(formatDuration(item.duration))}</span>
        ${pct ? `<span class="progress-bar"><i style="width:${pct}%"></i></span>` : ''}
      </div>
      <div class="card-body"><div class="card-text">
        <div class="card-title">${esc(item.title || '제목 없음')}</div>
        <div class="card-meta ellipsis">${esc(item.channelName || '')}${item.position ? ` · ${esc(formatDuration(item.position))}까지 봄` : ''}</div>
      </div></div>
    </article>`;
}
