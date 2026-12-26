// 라이브 카드 격자 / 채널 행 / 빈 상태.
import { esc, safeUrl, imageSrc, icons } from './dom.js';
import { previewAttr } from './hover-preview.js';
import { verifiedBadge } from './verified-badge.js';
import { uptimeText, viewerCountLabel, compactCount } from './list-format.js';

/**
 * 카드를 여는 주 동작 — 카드 전체를 덮는 투명한 진짜 단추(Tab 초점·Enter·Space·화면 낭독기 이름).
 * 예전엔 카드(`article[tabindex=0]`) 자체가 초점을 받고 그 안에 +·채널 정보 단추가 들어 있어(대화형 요소 중첩)
 * 화면 낭독기·키보드에 무엇을 누르는지 모호했다. 이제 카드는 초점을 받지 않고 이 단추와 보조 단추(+·아바타)가 형제다.
 * 마우스는 단추를 지나 그대로 카드 속 요소가 받는다(CSS pointer-events: none — 호버 미리보기·+·아바타가 그대로 동작),
 * 클릭은 예전처럼 카드 위임(`bindCardOpen`)이 연다. 초점 고리는 카드에 그린다(app.css `.card:has(> .card-open:focus-visible)`).
 */
export function cardOpenButton(label) {
  return `<button type="button" class="card-open" aria-label="${esc(label)}"></button>`;
}

/** 라이브 카드 주 동작의 이름 — 방송 제목, 채널 이름. */
export function liveLabel(live) {
  return [live.liveTitle || '제목 없음', live.channelName].filter(Boolean).join(', ');
}

/** 라이브 카드 한 장 (LiveCardDto). image — 그림 크기 종류(dom.js sizedForBox), 화면 폭을 채우는 대표 방송만 'hero'.
 *  fresh — 지난번 뒤로 시작한 방송: 썸네일 LIVE 옆에 NEW, 열기 단추 이름에도 알린다([76차] 배지만으로는 낭독기가 몰랐다). */
export function liveCard(live, { image = 'live', fresh = false } = {}) {
  const thumb = safeUrl(live.thumbnailUrl);
  const avatar = safeUrl(live.channelImageUrl);
  const uptime = uptimeText(live.openDate);
  const category = live.categoryName ? `<span class="category"> · ${esc(live.categoryName)}</span>` : '';
  return `
    <article class="card" data-channel-id="${esc(live.channelId)}" data-channel-name="${esc(live.channelName)}" data-channel-image="${esc(avatar)}" title="${esc(live.liveTitle)}">
      ${cardOpenButton(fresh ? `${liveLabel(live)}, 지난번 뒤로 새로 시작` : liveLabel(live))}
      <div class="thumb"${live.isLive && !live.adult ? previewAttr('live', live.channelId) : ''}>
        ${thumb ? `<img src="${esc(imageSrc(thumb, image))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
        ${live.isLive ? '<span class="badge-live">LIVE</span>' : ''}${live.isLive && fresh ? '<span class="badge-new" title="지난번 뒤로 새로 시작">NEW</span>' : ''}
        ${live.adult ? `<span class="badge-adult${live.isLive ? ' beside-add' : ''}">19</span>` : ''}
        <span class="badge-viewers"><i class="dot"></i>${esc(live.viewerCountText)}명</span>
        ${live.isLive ? '<button type="button" class="card-ml-add" data-ml-add title="멀티라이브에 추가" aria-label="멀티라이브에 추가"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 6v12M6 12h12"/></svg></button>' : ''}
        ${uptime ? `<span class="badge-uptime">${esc(uptime)}</span>` : ''}
      </div>
      <div class="card-body">
        <button type="button" class="card-avatar" data-open-channel title="채널 정보" aria-label="${esc(live.channelName)} 채널 정보">${avatar ? `<img class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<span class="avatar"></span>'}</button>
        <div class="card-text">
          <div class="card-title">${esc(live.liveTitle || '제목 없음')}</div>
          <div class="card-meta ellipsis">${esc(live.channelName)}${verifiedBadge(live)}${category}</div>
        </div>
      </div>
    </article>`;
}

/**
 * 썸네일이 아직 없는 라이브 카드가 있는가. 팔로잉 첫 폴은 채널 상세(썸네일·시작 시각)를 상한(24)만큼만 받는다 —
 * 화면이 조금 뒤 다시 부르면 Rust 가 나머지를 받아 채운다(FollowingStore::unrequested_missing_details).
 */
export function lacksThumbs(lives) {
  return (lives || []).some((l) => l.isLive && !l.thumbnailUrl);
}

/** 빈 썸네일을 채우러 다시 부를 때까지 기다리는 시간·최대 횟수. */
export const THUMB_FILL_DELAY_MS = 1500;
export const THUMB_FILL_TRIES = 4;

export function liveGrid(lives) {
  return `<div class="grid">${lives.map(liveCard).join('')}</div>`;
}

/**
 * 채널 행 (ChannelDto). 아바타가 없거나 못 받으면 이름 첫 글자를 보인다 — 깨진 그림 대신
 * (`img` 의 error 는 거품이 일지 않으므로 그리는 쪽이 `fallbackAvatar` 를 캡처 단계에 건다).
 */
export function channelRow(channel) {
  const avatar = safeUrl(channel.channelImageUrl);
  const initial = Array.from(String(channel.channelName || '').trim())[0] || '?';
  return `
    <div class="channel-row card${channel.openLive ? ' is-live' : ''}" data-channel-id="${esc(channel.channelId)}" data-channel-name="${esc(channel.channelName)}" data-channel-image="${esc(avatar)}" data-open-live="${channel.openLive ? '1' : ''}">
      ${cardOpenButton(channel.openLive ? `${channel.channelName}, 방송 중` : `${channel.channelName} 채널 정보`)}
      <span class="cr-avatar${avatar ? '' : ' fallback'}">${avatar ? `<img class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}<span class="cr-initial" aria-hidden="true">${esc(initial.toUpperCase())}</span></span>
      <div class="card-text">
        <div class="cr-name"><strong class="ellipsis">${esc(channel.channelName)}</strong>${verifiedBadge(channel)}${channel.openLive ? '<span class="cr-live">LIVE</span>' : ''}</div>
        <div class="card-meta">팔로워 <span class="cr-followers">${esc(channel.followerCountText)}</span>명</div>
      </div>
      <span class="cr-go" aria-hidden="true">${icons.chevronRight}</span>
    </div>`;
}

/** 채널 행 아바타를 못 받으면 첫 글자로 — 목록 컨테이너에 `addEventListener('error', fallbackAvatar, true)`. */
export function fallbackAvatar(e) {
  const img = e.target;
  const box = img && img.tagName === 'IMG' ? img.parentElement : null;
  // 다른 곳의 동그란 아바타(.avatar)는 주소를 비워 바탕 원만 남긴다 — 깨진 그림 표시 대신(app.js 가 문서 전체에 건다, 감사 UX-M03)
  if (img && img.tagName === 'IMG' && img.classList.contains('avatar') && !(box && box.classList.contains('cr-avatar'))) {
    img.removeAttribute('src');
    img.removeAttribute('srcset');
    return;
  }
  if (!box || !box.classList.contains('cr-avatar')) return;
  img.hidden = true;
  box.classList.add('fallback');
}

export function emptyState(title, detail = '', action = '') {
  return `<div class="empty"><div class="empty-logo" aria-hidden="true"></div><strong>${esc(title)}</strong>${detail ? `<span>${esc(detail)}</span>` : ''}${action}</div>`;
}

/** 구역 안의 작은 빈 안내 — 화면 전체가 아니라 한 구역만 비었을 때(라이브 메뉴·홈). 글자는 부르는 쪽의 고정 문구다. */
export function sectionEmpty(icon, title, sub, action = '') {
  return `<div class="lf-empty"><span class="lf-empty-ico" aria-hidden="true">${icon}</span><div class="lf-empty-text"><strong>${title}</strong><span>${sub}</span></div>${action ? `<div class="grow"></div>${action}` : ''}</div>`;
}

/** 구역 안의 실패 안내 + 다시 시도 — 다른 구역은 그대로 쓸 수 있을 때(라이브 메뉴·홈). */
export function sectionNotice(text, reason) {
  return `<div class="home-notice live-notice" role="alert"><span>${text} · ${esc(friendlyError(reason))}</span><button class="btn" data-retry>다시 시도</button></div>`;
}

/** 최근 시청 — 지금 방송 중인 채널을 앞으로(각각 최근 본 순서는 그대로). 순수 함수. */
export function liveFirst(recent, liveById) {
  return [...recent.filter((r) => liveById.has(r.channelId)), ...recent.filter((r) => !liveById.has(r.channelId))];
}

/** 최근 시청에서 방송 중으로 확인되지 않은 채널의 상태 글(라이브 메뉴·홈) — 목록을 다 받기 전이나 실패했을 때 꺼졌다고 하지 않는다. */
export const recentState = (failed, seen) => (failed ? '방송 상태를 확인하지 못함' : seen ? '오프라인일 수 있음' : '방송 상태 확인 중');

/** 오류를 사람이 읽을 안내로 — 원문은 자세히 보기에 둔다. 순수 함수. */
export function friendlyError(err) {
  const raw = String((err && err.message) || err || '');
  // '연결'은 회선 말고도 쓴다 — 치지직 연결(OAuth)을 거부하거나 시간이 지난 것을 '인터넷 연결을 확인'이라고 하지 않는다
  if (/연결을 (허용하지|마치지) 않/.test(raw)) return raw.split(':')[0];
  if (/network|연결|timed? ?out|시간 초과|dns|offline|connect/i.test(raw)) return '인터넷 연결을 확인한 뒤 다시 시도해 주세요';
  // Rust 문구(cview-core error.rs)는 상태 코드 없이 한국어로 온다 — '접근 권한이 없습니다'(403)·'찾을 수 없습니다'(404)·
  // '요청이 많아…'(429)·'서버 응답을 읽지 못했습니다'(해석 실패)를 예전엔 엉뚱한 원인(일반 문구·'서버가 응답하지 않습니다')으로 바꿨다.
  if (/401|403|로그인|unauthor|forbidden|인증|권한/i.test(raw)) return '로그인이 필요하거나 접근 권한이 없습니다';
  if (/429|한도|rate|요청이 많아/i.test(raw)) return '요청이 많아 잠시 막혔습니다 — 조금 뒤 다시 시도해 주세요';
  if (/404|찾을 수 없/i.test(raw)) return '찾을 수 없습니다 — 삭제됐거나 주소가 바뀌었을 수 있습니다';
  if (/서버 응답(을 읽지| 형식)/.test(raw)) return '서버 응답을 해석하지 못했습니다 — 잠시 뒤 다시 시도해 주세요';
  if (/5\d\d|server|서버/i.test(raw)) return '서버가 응답하지 않습니다 — 잠시 뒤 다시 시도해 주세요';
  // [69차] 이미 쉬운 한국어 문구(Rust CommandError — '이미 받는 중입니다'·멀티라이브 자리 안내 등)는 그대로 — 예전엔 모두
  //   '잠시 뒤 다시 시도해 주세요'로 바뀌어 왜 안 되는지 알 수 없었다. 영어·코드 조각이 섞인 원문만 일반 안내로.
  if (/[가-힣]/.test(raw) && raw.length <= 80 && !/[A-Za-z]{4,}|[{}<>\[\]]|::/.test(raw)) return raw;
  return '잠시 뒤 다시 시도해 주세요';
}

/**
 * 실패 화면 — 흐린 로고 + 제목 + 쉬운 안내 + "다시 시도"(app.js 가 현재 화면을 다시 불러온다) + 원문 접기.
 * `extra` 는 추가 버튼 HTML.
 */
/** [69차] 오류 원문에서 한국어 안내 부분만 — 'X 하지 못했습니다 — 내부 주소: reqwest …' 처럼 붙은 영문 원인(내부 주소 포함)을 떼어 낸다. */
export function errorHead(er) {
  const raw = (er && er.message) || String(er || '');
  return raw.split(/:\s+(?=[A-Za-z])/)[0].replace(/\s*[—-]\s*[^가-힣]*$/, '').trim() || raw;
}

export function errorState(title, err, extra = '') {
  const raw = String((err && err.message) || err || '');
  return `<div class="empty error" role="alert"><div class="empty-logo" aria-hidden="true"></div><strong>${esc(title)}</strong>`
    + `<span>${esc(friendlyError(err))}</span>`
    + `<div class="error-actions"><button class="btn" data-retry>다시 시도</button>${extra}</div>`
    + (raw ? `<details class="error-detail"><summary>자세히</summary><code>${esc(raw)}</code></details>` : '')
    + '</div>';
}

/** 로딩 — 로고 로더(motion.css) + 문구. */
export function loadingState(caption = '불러오는 중…') {
  return `<div class="empty loading" role="status"><div class="spinner" aria-hidden="true"></div><span class="loading-caption">${esc(caption)}</span></div>`;
}

/** 카드 격자 스켈레톤 — 원본 SkeletonViews (SYS-14). */
/** [69차] 목록 도구 줄 자리(정렬·찾기·칩) — 그려질 도구 줄과 같은 높이로 잡아 받은 뒤 격자가 아래로 뛰지 않게. rows: 칩 줄 수. */
export function toolbarSkeleton(pills = 3, chipRow = false) {
  return `<div class="list-toolbar sk-toolbar" aria-hidden="true">${'<span class="sk sk-pill"></span>'.repeat(pills)}${chipRow ? `<div class="chips sk-chips">${'<span class="sk sk-chip"></span>'.repeat(6)}</div>` : ''}</div>`;
}

/** [69차] 간결 보기(줄 목록) 자리 — 간결 보기로 둔 팔로잉이 카드 격자 자리로 열렸다. */
export function skeletonRows(n = 10) {
  return `<div class="loading-row" role="status"><div class="spinner" aria-hidden="true"></div><span>불러오는 중…</span></div><div class="dense-list" aria-hidden="true">${'<div class="dense-row sk-row-line"><span class="sk line"></span></div>'.repeat(n)}</div>`;
}

export function skeletonGrid(n = 8, attrs = 'class="grid"') {
  return `<div class="loading-row" role="status"><div class="spinner" aria-hidden="true"></div><span>불러오는 중…</span></div><div ${attrs} aria-hidden="true">${Array.from({ length: n }, () => '<div class="sk-card"><div class="sk thumb-sk"></div><div class="sk line"></div><div class="sk line short"></div></div>').join('')}</div>`;
}

/**
 * [메뉴 2차] 목록 도구 줄 끝 — 결과 수와 갱신 시각을 한 묶음으로 오른쪽 끝에 둔다(시안의 '3개 표시' 자리).
 * 예전엔 '방금 갱신'이 정렬과 찾기 칸 사이에 끼어 있었고 결과 수는 어디에도 없었다. 결과 수는 거르기·찾기를 따른다.
 */
export function listMeta(count, fresh) {
  if (!count && !fresh) return '';
  return `<span class="list-meta">${count ? `<span class="list-count" aria-live="polite">${esc(count)}</span>` : ''}${fresh ? `<span class="freshness">${esc(fresh)}</span>` : ''}</span>`;
}

/** 갱신 시각 캡션 — 원본 FreshnessCaption. */
export function freshnessText(at, now = Date.now()) {
  if (!at) return '';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 30) return '방금 갱신';
  // 내림 — 반올림하면 59분 30초부터 '60분 전'이, 1시간 30분부터 '2시간 전'이 됐다.
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}분 전 갱신`;
  return `${Math.floor(s / 3600)}시간 전 갱신`;
}

// 경과 시간·시청자 수·수 축약은 list-format.js(순수 함수) — 예전 가져오기 경로를 위해 다시 내보낸다.
export { uptimeText, viewerCountLabel, compactCount };

// ── 최근 시청 (로컬) ─────────────────────────────────────
const RECENT_KEY = 'cview.recentChannels';
const RECENT_MAX = 16;

export function recentChannels() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list.filter((r) => r && r.channelId) : [];
  } catch {
    return [];
  }
}

/** 최근 시청 지우기 — 저장소(DB)와 함께 이 화면 쪽 목록도 비운다. 예전엔 DB 만 지워, 홈·라이브 화면의 '최근 시청'이
 *  DB 가 비면 쓰는 이 목록으로 지운 채널을 그대로 다시 보여 줬다. */
export function forgetRecentChannels() {
  try { localStorage.removeItem(RECENT_KEY); } catch { /* 저장 불가 — 무시 */ }
  // 사이드바 '최근 본 채널'·홈 '최근 시청'·인사이트 패널도 비우게 알린다 — 예전엔 보관함을 떠날 때까지(홈은 60초) 남았다.
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(RECENT_CLEARED_EVENT));
  // [65차] 다른 창(메인 ↔ 통계 창)에도 — storage 이벤트는 쓴 창이 아닌 다른 창에만 간다. 예전엔 통계 창에서 비우면 메인 창
  //   사이드바 '최근 본 채널'·홈 '최근 시청'·보관함이 다음 이동·새로고침까지 지운 채널을 그대로 보였다.
  try { localStorage.setItem(RECENT_CLEARED_KEY, String(Date.now())); } catch { /* 저장 불가 — 무시 */ }
}
export const RECENT_CLEARED_EVENT = 'cview:recent-cleared';
const RECENT_CLEARED_KEY = 'cview.recentClearedAt';
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === RECENT_CLEARED_KEY) window.dispatchEvent(new CustomEvent(RECENT_CLEARED_EVENT));
  });
}

export function rememberChannel({ channelId, channelName = '', channelImage = '' }) {
  if (!channelId) return;
  const entry = { channelId, channelName, channelImageUrl: safeUrl(channelImage), at: Date.now() };
  const list = [entry, ...recentChannels().filter((r) => r.channelId !== channelId)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch { /* 저장 불가 — 무시 */ }
}

/** 카드·줄을 가리는 식별 data-* — 카드 안 단추(+·아바타·주 동작)는 이 조상까지 붙여 찾는다(첫 카드의 같은 단추로 가지 않게). */
const ITEM_KEYS = ['data-channel-id', 'data-vod-no', 'data-clip-uid', 'data-fid', 'data-bookmark-id'];

/** 초점 든 단추·입력 칸을 다시 찾을 선택자 — 태그 + 모든 data-* 값, 카드 안이면 그 카드의 식별 값까지(없으면 null). */
export function focusSelector(el, root = null) {
  if (!el || !el.attributes) return null;
  const q = (x) => `[${x.name}="${CSS.escape(x.value)}"]`;
  const attrs = [...el.attributes].filter((x) => x.name.startsWith('data-'));
  let item = null;
  for (let n = el.parentElement; n && n !== root; n = n.parentElement) {
    const k = ITEM_KEYS.find((x) => n.hasAttribute(x));
    if (k) { item = `[${k}="${CSS.escape(n.getAttribute(k))}"]`; break; }
  }
  const tag = el.tagName.toLowerCase();
  if (attrs.length) return `${item ? `${item} ` : ''}${tag}${attrs.map(q).join('')}`;
  // data-* 가 없는 카드 주 동작(.card-open) — 카드 안일 때만 첫 클래스로
  return item && el.classList.length ? `${item} ${tag}.${CSS.escape(el.classList[0])}` : null;
}

/**
 * 목록 화면을 innerHTML 로 다시 그리는 동안 키보드 초점을 지킨다 — 초점 든 단추(정렬·칩·거르기·더 보기)나 찾기 칸이
 * 문서에서 떨어지면 같은 data-* 의 새 요소로 옮기고, 입력 칸이면 글자 자리도 되돌린다.
 * 예전엔 정렬·칩을 Enter/Space 로 누르거나, 찾기 칸에 입력하는 중 자동 새로고침이 다시 그리면 초점이 문서 처음(body)으로
 * 떨어져 Tab 을 처음부터 다시 눌러야 했다.
 */
export function keepListFocus(root, paint) {
  const a = document.activeElement;
  const sel = a && a !== root && root.contains(a) ? focusSelector(a, root) : null;
  const caret = sel && a.matches('input') ? { start: a.selectionStart, end: a.selectionEnd } : null;
  const out = paint();
  if (!sel || a.isConnected) return out;
  const next = root.querySelector(sel);
  if (next && !next.disabled) {
    next.focus({ preventScroll: true });
    if (caret) { try { next.setSelectionRange(caret.start, caret.end); } catch { /* search 칸이 지원하지 않으면 끝에 */ } }
  }
  return out;
}

/** 클릭/엔터로 채널을 연다. */
export function bindCardOpen(root, onOpen) {
  const open = (el) => {
    // 채널 추가 사이드바는 줄(열기)과 +(추가)를 스스로 나눠 처리한다 — 여기서 또 열면 + 도 라이브로 넘어간다.
    // 사이드바는 + 를 누르는 즉시 목록을 다시 그려 누른 버튼이 문서에서 떨어진다 — 그래서 붙어 있는지도 본다.
    if (!root.contains(el) || el.closest('.ml-addbar')) return;
    const card = el.closest('[data-channel-id]');
    if (card && el.closest('[data-open-channel]')) {
      window.dispatchEvent(new CustomEvent('cview:open-channel', { detail: { channelId: card.dataset.channelId } }));
      return;
    }
    if (!card) return;
    rememberChannel(card.dataset);
    onOpen(card.dataset.channelId, card.dataset);
  };
  root.addEventListener('click', (e) => open(e.target));
  root.addEventListener('keydown', (e) => {
    // 카드의 주 동작(.card-open)·+·아바타는 진짜 단추라 브라우저가, 예전 방식 카드(.card[tabindex])는 a11y.js 가
    // Enter 를 click 으로 바꾼다 — 여기서 또 열면 채널이 두 번 열리고(재생 시작 두 번), + 의 Enter 가 라이브로도 넘어간다.
    if (e.key !== 'Enter' || e.target.closest('button, a[href], .card[tabindex]')) return;
    open(e.target);
  });
}
