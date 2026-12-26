// 홈 그리기 조각 — 구역 머리, 지금 뜨는 방송(큰 카드 + 순위 목록), 최근 본 채널, 나의 시청, 카테고리 칩, 스켈레톤.
//   값만 받아 HTML 을 돌려준다(문서를 건드리지 않는다). 받기·갈아 끼우기·이벤트는 home.js 가 맡는다.
import { esc, safeUrl, icons, imageSrc } from './dom.js';
import { cardOpenButton, liveLabel, uptimeText } from './cards.js';
import { previewAttr } from './hover-preview.js';
import { verifiedBadge } from './verified-badge.js';
import { liveFollowingSkeleton } from './live-following.js';

const plusIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 6v12M6 12h12"/></svg>';

export function greeting(now = new Date()) {
  const h = now.getHours();
  if (h < 5) return '늦은 밤이에요';
  if (h < 11) return '좋은 아침이에요';
  if (h < 17) return '좋은 오후예요';
  return '좋은 저녁이에요';
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
export function dateLabel(now = new Date()) {
  return `${now.getMonth() + 1}월 ${now.getDate()}일 ${WEEKDAYS[now.getDay()]}요일`;
}

function avatarImg(url, cls = 'avatar') {
  const src = safeUrl(url);
  return src
    ? `<img class="${cls}" src="${esc(imageSrc(src, 'avatar'))}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<div class="${cls}"></div>`;
}

const channelData = (live) => `data-channel-id="${esc(live.channelId)}" data-channel-name="${esc(live.channelName)}" data-channel-image="${esc(safeUrl(live.channelImageUrl))}"`;

/** '전체 보기' 단추 — 홈에 여러 개라 낭독 이름에는 어디의 전체인지 넣는다. 모양은 라이브 메뉴와 같다(.see-all). */
export const seeAll = (text, name, data) => `<button class="link-btn see-all" ${data} aria-label="${esc(name)}">${text}${icons.chevronRight}</button>`;

/** 섹션 머리 — 제목 + 한 줄 설명 + 오른쪽 동작. */
export function sectionHead(title, sub = '', actions = '') {
  return `
    <div class="section-head">
      <div class="section-titles">
        <h2 class="section-title">${title}</h2>
        ${sub ? `<p class="section-sub">${esc(sub)}</p>` : ''}
      </div>
      <div class="grow"></div>
      ${actions}
    </div>`;
}

/** 묶음 카드(최근 시청·나의 시청) 안의 작은 머리. */
export const rowHead = (title, actions = '') => `<div class="home-row-head"><h2 class="home-row-title">${esc(title)}</h2><div class="grow"></div>${actions}</div>`;

// [69차] 넘김 단추 이름에 선반 이름 — 예전엔 두 선반 모두 '이전'·'다음'만 읽혔다(검색 화면 선반과 같게). 넘칠 때만 보인다(fitHomeShelf).
export const shelfNav = (title) => `<div class="shelf-nav"><button class="icon-btn round" data-shelf="-1" title="이전" aria-label="${esc(`${title} 이전`)}">${icons.chevronLeft}</button><button class="icon-btn round" data-shelf="1" title="다음" aria-label="${esc(`${title} 다음`)}">${icons.chevronRight}</button></div>`;

export function loginBanner() {
  return `
    <section class="home-banner" data-home-sec="follow">
      <div class="home-banner-art" aria-hidden="true">${icons.following}</div>
      <div class="home-banner-text">
        <strong>로그인하고 팔로우한 채널을 홈에서 바로 만나보세요</strong>
        <span>방송 중인 팔로잉 채널, 채팅 참여, 맞춤 추천을 쓸 수 있어요</span>
      </div>
      <button class="btn primary lg" data-action="login">네이버 로그인</button>
    </section>`;
}

// ── 지금 뜨는 방송 ─────────────────────────────────────
// 왼쪽 큰 카드 한 장과 오른쪽 순위 목록. 예전엔 다섯 장을 7초마다 스스로 넘기는 큰 카드였다 — 읽는 도중 바뀌었고, 진행 막대와 넘김이
// 홈을 켜 둔 내내 그림을 다시 그리게 했다. 이제 여섯 방송이 한눈에 보이고 홈은 가만히 있을 때 아무것도 움직이지 않는다.

/** 맨 앞 방송 — 큰 그림 위 제목·채널·시청하기. */
export function heroCard(live) {
  const thumb = safeUrl(live.thumbnailUrl);
  const up = uptimeText(live.openDate);
  return `
    <article class="hero-main card" ${channelData(live)}>
      ${cardOpenButton(liveLabel(live))}
      <div class="hero-media"${live.adult ? '' : previewAttr('live', live.channelId)}>
        ${thumb ? `<img decoding="async" src="${esc(imageSrc(thumb, 'hero'))}" alt="" referrerpolicy="no-referrer">` : ''}
      </div>
      <div class="hero-shade"></div>
      <span class="hero-rank" aria-hidden="true">1</span>
      <div class="hero-info">
        <div class="hero-tags">
          <span class="badge-live">LIVE</span>
          <span class="chip-glass"><i class="dot"></i>${esc(live.viewerCountText)}명 시청</span>
          ${up ? `<span class="chip-glass">${esc(up)}</span>` : ''}
          ${live.adult ? '<span class="chip-glass warn">19</span>' : ''}
        </div>
        <h3 class="hero-title">${esc(live.liveTitle || '제목 없음')}</h3>
        <div class="hero-channel">
          ${avatarImg(live.channelImageUrl)}
          <div class="ellipsis"><strong>${esc(live.channelName)}</strong>${verifiedBadge(live)}${live.categoryName ? `<span> · ${esc(live.categoryName)}</span>` : ''}</div>
        </div>
        <div class="hero-actions">
          <span class="btn primary lg hero-cta" aria-hidden="true">${icons.play}시청하기</span>
          <button type="button" class="btn lg hero-ghost" data-ml-add title="멀티라이브에 추가">${plusIcon}멀티라이브</button>
        </div>
      </div>
    </article>`;
}

/** 순위 목록 한 줄 — 순위 숫자는 CSS 카운터가 매긴다(차례만 바뀌면 줄을 다시 만들지 않는다). */
export function rankItem(live) {
  const thumb = safeUrl(live.thumbnailUrl);
  return `
    <li class="rank-item" ${channelData(live)} title="${esc(live.liveTitle || '')}">
      ${cardOpenButton(liveLabel(live))}
      <span class="rank-thumb">${thumb ? `<img src="${esc(imageSrc(thumb, 'live-thumb'))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</span>
      <span class="rank-text">
        <span class="rank-title ellipsis">${esc(live.liveTitle || '제목 없음')}</span>
        <span class="rank-meta ellipsis">${esc(live.channelName)}${verifiedBadge(live, 'sm')}${live.categoryName ? ` · ${esc(live.categoryName)}` : ''}</span>
        <span class="rank-count"><i class="dot" aria-hidden="true"></i>${esc(live.viewerCountText)}명${live.adult ? ' <span class="lf-adult">19</span>' : ''}</span>
      </span>
      <button type="button" class="rank-add" data-ml-add title="멀티라이브에 추가" aria-label="${esc(live.channelName || '채널')} 멀티라이브에 추가">${plusIcon}</button>
    </li>`;
}

/** 같은 방송이면 제자리에서 고칠 부분(live-grid.js patchLiveGrid) — 호버 미리보기가 끊기지 않게. */
export const HERO_PATCH = {
  parts: ['.card-open', '.hero-tags', '.hero-title', '.hero-channel .ellipsis', '.hero-channel .avatar', '.hero-media > img'],
  shape: (el) => `${el.className}|${el.querySelector('.hero-media')?.dataset.preview || ''}|${Boolean(el.querySelector('.hero-media > img'))}|${el.querySelector('.hero-channel .avatar')?.tagName}`,
};
export const RANK_PATCH = {
  parts: ['.card-open', '.rank-thumb > img', '.rank-title', '.rank-meta', '.rank-count', '.rank-add'],
  shape: (el) => String(Boolean(el.querySelector('.rank-thumb > img'))),
};

// ── 최근 본 채널 ───────────────────────────────────────

/** '최근 본 채널' — 라이브 메뉴 '최근 시청'(live.js recentItem)과 같은 규칙: 방송 중으로 확인된 채널만 라이브를 열고, 나머지는
 *  채널 화면으로(cards.js bindCardOpen 의 data-open-channel). 예전엔 꺼진 방송을 열려다 실패했다. */
export function recentItem(r, live, favorite, state) {
  const act = live ? '라이브 보기' : '채널 보기';
  // [69차] 즐겨찾기 별 — 보관함 '최근 시청' 줄과 같게(예전엔 홈만 빠져 있었다). 그림 주소는 다른 카드처럼 safeUrl 로 거른다.
  const fav = favorite ? '<span class="fav-mark" aria-hidden="true">★</span><span class="sr-only">즐겨찾기 </span>' : '';
  return `
    <button class="recent-item${live ? ' is-live' : ''}" data-channel-id="${esc(r.channelId)}" data-channel-name="${esc(r.channelName)}" data-channel-image="${esc(safeUrl(r.channelImageUrl) || '')}"${live ? '' : ' data-open-channel'} title="${esc(r.channelName || '채널')} — ${act}">
      ${avatarImg(r.channelImageUrl)}
      <span class="recent-text">
        <span class="recent-name ellipsis">${fav}<strong>${esc(r.channelName || '채널')}</strong>${verifiedBadge(live)}</span>
        <span class="recent-meta ellipsis">${live ? `<b>LIVE</b> ${esc(live.viewerCountText)}명${live.categoryName ? ` · ${esc(live.categoryName)}` : ''}` : state}</span><span class="sr-only">, ${act}</span>
      </span>
    </button>`;
}
/** 같은 채널이면 제자리에서 고칠 부분(live-grid.js patchLiveGrid). */
export const RECENT_PATCH = { parts: ['.avatar', '.recent-text'], shape: (el) => el.querySelector('.avatar')?.tagName || '' };

/** 묶음 — 칸은 home.js paintRecent 가 채운다. */
export const recentShelf = () => `
    <div class="home-recent-channels">
      ${rowHead('최근 본 채널', seeAll('전체 기록', '최근 시청 전체 기록 보기', 'data-goto-lib="recent"'))}
      <div class="recent-row"></div>
    </div>`;

// ── 나의 시청 ──────────────────────────────────────────
// 예전엔 오른쪽 인사이트 패널(오늘·연속·7일)과 본문의 리포트 띠(30일)에 나뉘어 있었다 — 한 카드로 모은다.

/** 초 → '1시간 52분'. 안 본 날은 '0분'(통계 화면과 같은 규칙으로 0 인 단위는 뺀다). */
export function watchText(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return m ? `${h}시간 ${m}분` : `${h}시간`;
  return m || !s ? `${m}분` : `${s}초`;
}

const recapHead = (report = true) => rowHead('나의 시청', report ? `<button class="link-btn see-all" data-home-report="overview" aria-label="시청 리포트 보기">리포트 보기${icons.chevronRight}</button>` : '');

/** 최근 7일 막대 — 오늘은 강조색. 숫자는 낭독 이름과 막대 설명(title)에 있다. */
function weekBars(daily) {
  const days = daily.slice(-7).map((d) => ({ sec: Math.max(0, d.seconds || 0), day: WEEKDAYS[new Date(d.date).getDay()] }));
  const max = Math.max(...days.map((d) => d.sec), 1);
  const label = days.map((d, i) => `${i === days.length - 1 ? '오늘' : `${d.day}요일`} ${watchText(d.sec)}`).join(', ');
  return `<div class="recap-week" role="img" aria-label="${esc(`최근 7일 시청 — ${label}`)}">${days.map((d, i) => {
    const today = i === days.length - 1;
    return `<span class="recap-day${today ? ' today' : ''}" title="${esc(`${today ? '오늘' : `${d.day}요일`} ${watchText(d.sec)}`)}"><span class="recap-bar"><i style="height:${Math.max(d.sec > 0 ? 8 : 3, (d.sec / max) * 100).toFixed(0)}%"></i></span><b>${today ? '오늘' : d.day}</b></span>`;
  }).join('')}</div>`;
}

/**
 * 나의 시청 카드 — 오늘·연속·최근 7일(기기 기록 요약)과 최근 30일 취향(리포트). 한쪽만 받았으면 받은 쪽만 보인다.
 * @param {{ overview: object|null, report: object|null }} data 못 받은 쪽은 null.
 */
export function recapHtml({ overview, report }) {
  const daily = overview?.daily || [];
  const watched = (report?.total || 0) > 0 || daily.some((d) => d.seconds > 0);
  // 못 받은 쪽이 있는데 보일 것도 없으면 '기록이 없다'고 하지 않는다 — 한 주 쉰 사람에게 리포트만 실패해도 처음 쓰는 것처럼 보였다
  if (!watched && !(overview && report)) return `${recapHead(false)}<p class="home-recap-empty" role="alert">시청 기록을 불러오지 못했습니다</p><button class="btn" data-recap-retry>다시 시도</button>`;
  if (!watched) return `${recapHead()}<p class="home-recap-empty">라이브를 보면 나만의 시청 취향이 여기에 쌓여요</p>`;
  const metric = (label, value) => `<div class="home-recap-metric"><dt>${esc(label)}</dt><dd class="ellipsis" title="${esc(value)}">${esc(value)}</dd></div>`;
  const today = daily.length ? daily[daily.length - 1].seconds : 0;
  return `${recapHead()}<div class="recap-body">${
    daily.length ? `<div class="recap-today"><strong>${esc(watchText(today))}</strong><span>오늘 시청</span>${overview.streak > 1 ? `<span class="recap-streak">${esc(`${overview.streak}일 연속`)}</span>` : ''}</div>${weekBars(daily)}` : ''}${
    report?.total > 0 ? `<dl class="home-recap-metrics" aria-label="최근 30일">${metric('가장 오래 본 채널', report.channels[0]?.name || '—')}${metric('즐겨 본 카테고리', report.categories[0]?.name || '—')}${metric('30일 동안 본 방송', `${report.sessionCount.toLocaleString('ko-KR')}회`)}</dl>` : ''}</div>`;
}

export const recapSkeleton = () => `<section class="home-recap" data-home-sec="recap" data-home-recap aria-label="나의 시청" aria-busy="true">${recapHead()}<div class="recap-body"><div class="sk recap-sk recap-sk-big"></div><div class="sk recap-sk recap-sk-week"></div><div class="recap-sk-rows">${'<div class="sk recap-sk"></div>'.repeat(3)}</div></div></section>`;

// ── 카테고리 칩 ────────────────────────────────────────
const CHIP_LIMIT = 8;

/** @param {Array} popular 발견 격자의 방송 @param {string} selected 고른 카테고리('' = 전체) @param {number} cap 격자가 펼칠 수 있는 수 */
export function categoryChips(popular, selected, cap) {
  const counts = new Map();
  for (const l of popular) {
    if (l.categoryName) counts.set(l.categoryName, (counts.get(l.categoryName) || 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, CHIP_LIMIT).map(([name]) => name);
  if (selected && !top.includes(selected)) top.push(selected);
  // 개수는 격자가 펼칠 수 있는 만큼 — 예전엔 '전체 45'인데 끝까지 펼쳐도 36개였다.
  const chip = (value, label, n) => ({ value, label, count: Math.min(n, cap), on: value === selected });
  return [chip('', '전체', popular.length), ...top.map((n) => chip(n, n, counts.get(n) || 0))];
}
/** 칩 하나. [69차] 낭독이 '전체36'으로 붙지 않게 사이를 띄운다. */
export const categoryChip = ({ value, label, count, on }) => `<button class="chip${on ? ' active' : ''}" data-category="${esc(value)}" aria-pressed="${on}">${esc(label)} <span class="chip-count">${count}</span></button>`;
/** 같은 카테고리면 제자리에서 고칠 부분(live-grid.js patchLiveGrid). */
export const CHIP_PATCH = { key: (c) => c.value, parts: ['.chip-count'], shape: () => '' };

// ── 스켈레톤 ───────────────────────────────────────────
const SK_CARD = '<div class="sk-card"><div class="sk thumb-sk"></div><div class="sk line"></div><div class="sk line short"></div></div>';
export const heroSkeleton = () => `<section class="home-section home-spotlight" data-home-sec="hero" data-sk aria-hidden="true"><div class="sk title-sk"></div><div class="hero"><div class="sk hero-sk"></div><div class="rank-list">${'<div class="sk rank-sk"></div>'.repeat(5)}</div></div></section>`;
/** 최근 시청 자리 — 로그인했으면 나의 시청과 나란히(그려질 배치와 같게). */
const historySkeleton = () => '<section class="home-section home-history" data-home-sec="history" data-sk aria-hidden="true"><div class="sk title-sk"></div><div class="sk hist-sk"></div></section>';
export const discoverSkeleton = () => `<section class="home-section" data-home-sec="discover" data-sk aria-hidden="true"><div class="sk title-sk"></div><div class="grid">${SK_CARD.repeat(8)}</div></section>`;

/** [69차] 그려질 홈과 같은 순서 — 첫 데이터가 와도 구역이 제자리에 있게. 로그인했으면 팔로잉·나의 시청이, 아니면 뜨는 방송이 먼저다. */
export function homeSkeleton(loggedIn = false, withRecap = false) {
  const recap = withRecap ? recapSkeleton() : '';
  return `
    <div class="home" data-skeleton>
      <div class="sr-only" role="status">불러오는 중…</div>
      ${loggedIn ? `${liveFollowingSkeleton()}${historySkeleton()}${recap}${heroSkeleton()}` : `${loginBanner()}${heroSkeleton()}${recap}`}
      ${discoverSkeleton()}
    </div>`;
}
