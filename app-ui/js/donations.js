// 후원·구독 표시 — 원본 ChatEventCard / ChatDonationRankingHeader / StreamAlertItem.
//
// - 채팅 줄: 후원은 종류(채팅·영상·미션)와 치즈 금액, 금액 구간별 강조. 구독은 개월 수와 티어.
//   익명 후원자는 닉네임 자리에 '익명'(백엔드가 사용자 ID 를 비워 보내 말풍선·차단이 붙지 않는다).
//   금액을 비공개로 한 후원은 금액 자리를 통째로 뺀다('0치즈'·빈 배지를 그리지 않는다).
// - 색 단계(ev-lv-1~6): 치지직 초록에서 시작해 금액(구독은 개월 수, 선물은 인원)이 클수록
//   청록 → 파랑 → 보라 → 핑크·주황 → 금빛 무지개로 올라간다. 채팅 카드·칩·영상 위 알림이 같은 단계를 쓴다.
// - 주간 후원 랭킹(`chat_donation_ranking`): 채팅 머리의 후원 목록 패널 안(donation-list.js가 옮긴다).
//   설정 chat.donationList 가 'strip' 이면 예전처럼 채팅 머리 아래 칩 줄.
// - 스트림 알림: 시청 화면 위에 새 후원·구독을 잠깐 띄운다(설정에서 끌 수 있음, 기본 켬).
//   떠 있는 알림을 끌면 그 자리로 옮기고(영상 크기 대비 비율로 저장), 더블클릭하면 기본 위치로 돌린다.
//   알림 카드는 내용·창·패인 크기와 상관없이 같은 픽셀 크기다(app.css `.stream-alerts` --alert-w/--alert-h).
import { api, invoke } from './api.js';
import { esc, safeUrl, imageSrc, toast, renderContent } from './dom.js';
import { verifiedBadge } from './verified-badge.js';
import { chatPrefs } from './chat-prefs.js';
import { motionReduced } from './motion.js';

const ALERT_KEY = 'cview.streamAlerts';
const ALERT_MS = 6500;
const ALERT_MAX = 3;
/** 카드 한 장이 차지하는 높이(app-refresh.css --alert-h 98 + 사이 8). */
const ALERT_STEP = 106;
/** 영상 틀 높이에 온전히 들어가는 알림 수(1~ALERT_MAX). 틀 높이를 모르면(0) 상한. 순수 함수. */
export function alertCapacity(frameH, scale = 1) {
  return frameH > 0 ? Math.max(1, Math.min(ALERT_MAX, Math.floor(frameH / (ALERT_STEP * (scale > 0 ? scale : 1))))) : ALERT_MAX;
}
/** 다 찬 동안 기다리게 두는 알림 수 — 넘으면 가장 오래 기다린 것부터 버린다. */
export const ALERT_PENDING_MAX = 6;
/** 기다리는 알림이 있을 때 떠 있는 알림이 머무는 최소 시간 — 몰리면 이만큼만 보이고 다음 차례에 자리를 넘긴다. */
const ALERT_HURRY_MS = 2600;
/** 사라지는 움직임(app.css alert-out) 시간 + 여유 */
const ALERT_OUT_MS = 400;
/** 기본 위치 — 설정 기본값(streamAlertAnchorX/Y)과 같다. */
export const ALERT_HOME = { x: 0.5, y: 0.08 };

export const ICON_CHEESE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 15.5 12.6 4a1 1 0 0 1 1.4-.1l6.6 6.1c.3.2.4.5.4.8v6.7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-2Zm6 1.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm6.5-3a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z"/></svg>';
export const ICON_STAR = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3Z"/></svg>';
const ICON_TROPHY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 3h10v2h3v3a4 4 0 0 1-4 4h-.3A5 5 0 0 1 13 14.9V18h3v3H8v-3h3v-3.1A5 5 0 0 1 8.3 12H8a4 4 0 0 1-4-4V5h3V3Zm0 4H6v1a2 2 0 0 0 1 1.7V7Zm10 0v2.7A2 2 0 0 0 18 8V7h-1Z"/></svg>';

const KIND_LABEL = { chat: '채팅 후원', video: '영상 후원', mission: '미션 후원', party: '파티 후원' };

const svg = (d) => `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${d}</svg>`;
/** 이벤트 아이콘 — 원본 SF Symbol(heart/flame/crown/play.rectangle/flag/star/gift/megaphone) 대응. */
export const EVENT_ICONS = {
  heart: svg('<path d="M12 20.3 4.6 13a4.8 4.8 0 0 1 6.8-6.8l.6.6.6-.6A4.8 4.8 0 0 1 19.4 13L12 20.3Z"/>'),
  flame: svg('<path d="M12.5 2.5c.6 3.4 5 5.6 5 10.6a5.5 5.5 0 0 1-11 0c0-2.4 1.1-4 2.4-5.2.3 1.7 1.1 2.8 2.2 3.4-.1-3.4-.2-6.2 1.4-8.8Z"/>'),
  crown: svg('<path d="M3 7.5 7.5 11 12 4.5 16.5 11 21 7.5 19.5 18h-15L3 7.5ZM4.5 19.5h15V21h-15z"/>'),
  play: svg('<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v13a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 18.5v-13Zm6 3.2v6.6a.6.6 0 0 0 .9.5l5.2-3.3a.6.6 0 0 0 0-1l-5.2-3.3a.6.6 0 0 0-.9.5Z"/>'),
  flag: svg('<path d="M5 3h1.8v1h11.7l-2.2 4.5 2.2 4.5H6.8V21H5V3Z"/>'),
  party: svg('<path d="M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm7.5 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM2.5 19c0-3 2.9-5.5 6.5-5.5s6.5 2.5 6.5 5.5v1h-13v-1Zm14.5 1v-1c0-1.7-.6-3.2-1.6-4.4.4-.1.7-.1 1.1-.1 3 0 5.5 2 5.5 4.5v1h-5Z"/>'),
  star: svg('<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3Z"/>'),
  gift: svg('<path d="M4 11h7v10H5a1 1 0 0 1-1-1v-9Zm9 0h7v9a1 1 0 0 1-1 1h-6V11ZM3 7.5A1.5 1.5 0 0 1 4.5 6h3.2A2.8 2.8 0 0 1 12 2.6 2.8 2.8 0 0 1 16.3 6h3.2A1.5 1.5 0 0 1 21 7.5V9a.5.5 0 0 1-.5.5h-7.5V6h-2v3.5H3.5A.5.5 0 0 1 3 9V7.5Zm6.6-1.5H11v-.8A1.2 1.2 0 1 0 9.6 6Zm3.4 0h1.4A1.2 1.2 0 1 0 13 5.2V6Z"/>'),
  megaphone: svg('<path d="M18 4v13l-5.5-3H7.5l1.3 5.1a1 1 0 0 1-1 1.2H6.6a1 1 0 0 1-1-.8L4.2 14A3 3 0 0 1 2 11.2v-1.4a3 3 0 0 1 3-3h7.5L18 4Zm2 4.5a3 3 0 0 1 0 4v-4Z"/>'),
};

/** 치즈 금액 — `1,000치즈`. 잘못된 값이면 빈 문자열. */
export function formatCheese(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return '';
  return `${amount.toLocaleString('ko-KR')}치즈`;
}

/** 강조 구간 — 원본 donationTierData: 1만 미만 1, 5만 미만 2, 그 이상 3. */
export function donationTier(amount) {
  if (amount >= 50000) return 3;
  if (amount >= 10000) return 2;
  return 1;
}

/** 색 단계 경계(치즈) — 1천 미만 1(치지직 초록), 1천 2, 5천 3, 1만 4, 5만 5, 10만 이상 6. */
export const DONATION_LEVELS = [1000, 5000, 10000, 50000, 100000];

/** 경계 목록으로 1부터 시작하는 단계를 고른다. 순수 함수. */
function levelOf(value, steps) {
  let lv = 1;
  for (const s of steps) if (value >= s) lv += 1;
  return lv;
}

/** 후원 색 단계 1~6. */
export function donationLevel(amount) {
  return levelOf(Number(amount) || 0, DONATION_LEVELS);
}

/** 구독 색 단계 — 1·2개월 1, 3개월 2, 6개월 3, 1년 4, 2년 5, 3년 이상 6. */
export function subscriptionLevel(months) {
  return levelOf(Number(months) || 0, [3, 6, 12, 24, 36]);
}

/** 구독 선물 색 단계 — 1명 1, 2명 2, 5명 3, 10명 4, 20명 5, 50명 이상 6. */
export function giftLevel(count) {
  return levelOf(Number(count) || 0, [2, 5, 10, 20, 50]);
}

export function donationKindLabel(type) {
  return KIND_LABEL[String(type || '').toLowerCase()] || '후원';
}

/** 구독 기념 — 원본 subscriptionMilestone. */
export function subscriptionMilestone(months) {
  if (months === 3) return '3개월 달성';
  if (months === 6) return '6개월 달성';
  if (months > 0 && months % 12 === 0) return months === 12 ? '1년 달성' : `${months / 12}년 달성`;
  return '';
}

/** 선물 구독인가 — `giftType` 에 GIFT 가 들어 있으면. */
export function isGiftEvent(m) {
  return /GIFT/i.test(String(m.giftType || ''));
}

/**
 * 이벤트 표시 정보 — 원본 ChatEventCard(tone·symbol·title·value·detail) 규칙. 일반 줄이면 `null`. 순수 함수.
 * `level` 은 색 단계(1~6), `tier` 는 제목·아이콘을 고르는 원본 강조 구간(1~3).
 * @returns {{tone:string, tier:number, level:number, icon:string, title:string, value:string, detail:string, extra:string}|null}
 */
export function eventMeta(m) {
  if (m.kind === 'donation') {
    const amount = Number.isFinite(m.donationAmount) && m.donationAmount > 0 ? m.donationAmount : 0;
    const tier = donationTier(amount);
    const type = String(m.donationType || 'chat').toLowerCase();
    const level = donationLevel(amount);
    const tierLabel = level >= 6 ? '초대형 후원' : ['', '후원', '큰 후원', '대형 후원'][tier];
    const typed = type === 'video' || type === 'mission' || type === 'party';
    return {
      tone: type === 'video' ? 'video' : type === 'mission' ? 'mission' : 'donation',
      tier,
      level,
      icon: type === 'video' ? 'play' : type === 'mission' ? 'flag' : type === 'party' ? 'party' : ['', 'heart', 'flame', 'crown'][tier],
      title: typed ? donationKindLabel(type) : tierLabel,
      // 금액 비공개면 빈 문자열 — 그리는 쪽이 금액 칸을 뺀다.
      value: formatCheese(amount),
      detail: typed && tier >= 3 ? tierLabel : '',
      extra: m.missionText ? `미션 · ${m.missionText}` : '',
    };
  }
  if (m.kind === 'subscription') {
    const months = m.subscriptionMonths > 0 ? m.subscriptionMonths : 0;
    if (isGiftEvent(m)) {
      const n = m.giftCount > 0 ? m.giftCount : 0;
      return {
        tone: 'gift', tier: n >= 10 ? 3 : n >= 5 ? 2 : 1, level: giftLevel(n), icon: 'gift', title: '구독 선물',
        value: n ? `${n}명에게` : '구독 선물', detail: m.subscriptionTier || '', extra: '',
      };
    }
    return {
      tone: 'subscription', tier: months >= 12 ? 3 : months >= 6 ? 2 : 1, level: subscriptionLevel(months), icon: months >= 12 ? 'crown' : 'star', title: '구독',
      value: months ? `${months}개월` : '구독 알림',
      detail: [m.subscriptionTier, subscriptionMilestone(months)].filter(Boolean).join(' · '),
      extra: '',
    };
  }
  return null;
}

/** 후원·구독 카드 HTML — 모든 채팅 화면이 같은 모양을 쓴다(뷰어·멀티라이브·멀티채팅·통합·채팅 창). */
/**
 * 후원·구독한 사람 이름 — 익명이면 이름이 실려 와도 '익명'. 카드·영상 위 알림·이벤트 칩·TTS 가 같은 규칙을 쓴다.
 * (백엔드 dto.rs 도 익명 후원의 닉네임을 '익명'으로 바꿔 보내지만, 화면도 anonymous 를 따로 확인한다.)
 */
export function donorName(m) {
  return (m && !m.anonymous && m.nickname) || '익명';
}

export function eventCardHtml(m, { time = '', badges = '', nick = '', content = '', tag = '' } = {}) {
  const e = eventMeta(m);
  if (!e) return '';
  // 익명 후원자는 닉네임 자리에 '익명' 하나만 쓴다(영상 위 알림·이벤트 칩과 같다). 이름이 실려 와도 그리지 않는다.
  // 예전엔 작은 '익명' 꼬리표만 남겨 이름이 빠진 줄처럼 보였다.
  const anon = donorName(m) === '익명';
  return `<div class="ev-card">
    <div class="ev-head">
      <span class="ev-icon">${EVENT_ICONS[e.icon] || ''}</span>
      <span class="ev-title">${esc(e.title)}</span>
      ${e.detail ? `<span class="ev-detail">${esc(e.detail)}</span>` : ''}
      ${e.value ? `<span class="ev-value">${esc(e.value)}</span>` : ''}
    </div>
    <div class="ev-from">${tag}${badges}${anon ? '<span class="nick anon">익명</span>' : nick}${time}</div>
    ${e.extra ? `<div class="ev-extra">${esc(e.extra)}</div>` : ''}
    ${content ? `<div class="ev-body">${content}</div>` : ''}
  </div>`;
}

/** 줄 클래스(`ev ev-<tone> ev-tier-N ev-lv-N` + 호환용 donation/subscription). */
export function eventClasses(m) {
  const e = eventMeta(m);
  return e ? ['ev', `ev-${e.tone}`, `ev-tier-${e.tier}`, `ev-lv-${e.level}`, m.kind] : [];
}

export function streamAlertsEnabled() {
  try { return localStorage.getItem(ALERT_KEY) !== '0'; } catch { return true; }
}

/** [55차 B] 알림을 끈 횟수 — 끄기 전에 기다리던 알림은 다시 켜도 띄우지 않는다(StreamAlerts.next). */
let alertsOffSeq = 0;

export function setStreamAlertsEnabled(on) {
  if (!on) alertsOffSeq += 1;
  try { localStorage.setItem(ALERT_KEY, on ? '1' : '0'); } catch { /* 이번 실행만 */ }
}

/** 같은 채널의 후원 랭킹을 다시 받지 않고 쓰는 시간. */
const RANK_REUSE_MS = 5 * 60 * 1000;

/** 주간 후원 랭킹 칩 줄. */
export class DonationRanking {
  constructor(chatRoot) {
    this.el = document.createElement('div');
    this.el.className = 'donation-rank';
    this.el.hidden = true;
    chatRoot.querySelector('.chat-header').after(this.el);
    this.seq = 0;
    this.channelId = '';
    this.loadedAt = 0;
    this.hasList = false;
  }

  /**
   * 채널의 주간 랭킹을 받아 그린다. 같은 채널을 RANK_REUSE_MS 안에 다시 부르면(채팅 다시 연결·잠자기 복귀·네트워크 복구)
   * 받지 않고 그린 것을 그대로 쓴다 — 예전엔 다시 붙을 때마다 받았다. 받기에 실패하면 같은 채널의 보이던 목록을 지킨다.
   */
  async load(channelId) {
    // [55차 B] 같은 채널을 받는 중이면 그 응답을 쓴다 — 예전엔 다시 붙을 때 또 받아 첫 성공을 순번으로 버리고, 둘째가 실패하면 목록을 잃었다
    if (channelId && channelId === this.channelId && this.loading) return;
    const seq = ++this.seq;
    const same = Boolean(channelId) && channelId === this.channelId;
    if (!same) {
      this.el.hidden = true;
      this.channelId = channelId || '';
      this.loadedAt = 0;
      this.hasList = false;
    }
    if (!channelId) return;
    if (same && this.loadedAt && Date.now() - this.loadedAt < RANK_REUSE_MS) {
      this.el.hidden = !this.hasList;
      return;
    }
    let list;
    this.loading = true;
    try {
      list = await invoke('chat_donation_ranking', { channelId, count: 10 });
    } catch { /* 랭킹 비공개·미지원 채널·네트워크 */ }
    if (seq !== this.seq) return;
    this.loading = false;
    if (!Array.isArray(list)) { // 실패 — 같은 채널에서 보이던 목록이 있으면 그대로 둔다(다음 연결 때 다시 받는다)
      this.el.hidden = !this.hasList;
      return;
    }
    this.loadedAt = Date.now();
    this.hasList = list.length > 0;
    if (!list.length) { this.el.hidden = true; return; }
    this.el.innerHTML = `
      <div class="donation-rank-head">${ICON_TROPHY}이번 주 후원 랭킹</div>
      <div class="donation-rank-list">${list.map((r) => {
        const avatar = safeUrl(r.profileImageUrl);
        return `<span class="rank-chip ${r.rank === 1 ? 'top1' : ''}" title="${esc(r.nickname)} · ${esc(formatCheese(r.amount))}">
          <span class="rank-no">${esc(r.rank)}<span class="sr-only">위</span></span>
          ${avatar ? `<img loading="lazy" decoding="async" class="avatar" src="${esc(imageSrc(avatar, 'avatar'))}" alt="" referrerpolicy="no-referrer">` : '<span class="avatar"></span>'}
          <span class="rank-name">${esc(r.nickname)}</span>${verifiedBadge(r, 'sm')}
          <span class="rank-amount">${esc((r.amount || 0).toLocaleString('ko-KR'))}<span class="sr-only">치즈</span></span>
        </span>`;
      }).join('')}</div>`;
    this.el.hidden = false;
  }

  clear() {
    this.seq += 1;
    this.loading = false;
    this.el.hidden = true;
  }
}

/**
 * 끌어 놓은 알림 위치 — 알림 묶음이 영상 틀 안에 다 들어가게 자른 비율(x 는 가운데, y 는 위 가장자리).
 * 설정이 받는 범위(x 0.05~0.95, y 0~0.95)도 지킨다. 순수 함수.
 */
export function clampAlertAnchor(x, y, boxW, boxH, frameW, frameH) {
  const half = frameW > 0 ? Math.min(0.5, boxW / 2 / frameW) : 0;
  const maxY = frameH > 0 ? Math.max(0, 1 - boxH / frameH) : 0.95;
  const round = (v) => Math.round(v * 1000) / 1000;
  return {
    x: round(Math.min(0.95, 1 - half, Math.max(0.05, half, x))),
    y: round(Math.min(0.95, maxY, Math.max(0, y))),
  };
}

/** 플레이어 위 후원·구독 알림. 알림을 끌어 위치를 바꾼다(모든 시청 화면이 같은 설정을 쓴다). */
export class StreamAlerts {
  constructor(stage) {
    this.el = document.createElement('div');
    this.el.className = 'stream-alerts';
    stage.append(this.el);
    // 틀이 낮으면(작은 창·멀티라이브 패인) 한꺼번에 띄우는 수를 줄인다 — 예전엔 늘 세 장이라 아래 카드는 틀 밖에서 잘린 채 표시 시간이
    // 다 흘러 읽지 못했다. 높이는 크기 관찰로 받아 둔다(알림마다 재면 채팅이 몰릴 때 레이아웃을 당긴다).
    this.frameH = 0;
    this.frameRO = typeof ResizeObserver === 'function' ? new ResizeObserver(([e]) => {
      const h = e.contentRect.height;
      if (!h) return;
      this.frameH = h;
      if (this.pending?.length) this.next(); // 넓어져 자리가 났으면 기다리던 것을 바로
    }) : null;
    this.frameRO?.observe(stage);
    this.drag = null;
    /** 자리가 날 때까지 기다리는 알림 [{ item, ms }] · 묶음 아래 '외 N건 대기' */
    this.pending = [];
    this.more = null;
    // [56차 1546-C01] 멀티라이브 패인 이동(고스트 판) 동안 숨겨 둔 패인의 알림은 기다렸다가, 판을 걷어 패인이 다시 보이면(ml-motion
    //   'cview:pane-revealed') 띄운다 — 예전엔 보이지 않는 패인에 붙어 등장(400ms)·표시 시간(6.5초)이 먼저 흘렀다. 이벤트를 놓쳐도
    //   armReveal 이 0.5초마다 다시 본다.
    window.addEventListener('cview:pane-revealed', () => { if (this.pending && this.pending.length && !this.paneMoving()) this.next(); });
    this.el.addEventListener('pointerdown', (e) => this.onDown(e));
    this.el.addEventListener('pointermove', (e) => this.onMove(e));
    this.el.addEventListener('pointerup', (e) => this.onUp(e));
    // [55차 B] 끄는 포인터의 취소만 — 다른 포인터의 캡처 해제가 진행 중인 끌기를 걷었다
    this.el.addEventListener('pointercancel', (e) => { if (this.drag && e.pointerId === this.drag.id) this.cancelDrag(); });
    this.el.addEventListener('lostpointercapture', (e) => { if (this.drag && e.pointerId === this.drag.id) this.cancelDrag(); });
    // 알림 위 클릭·더블클릭은 아래 영상(재생 토글·전체 화면·패인 크게 보기)으로 보내지 않는다.
    // 묶음 자체는 pointer-events 가 없어 여기 오는 건 카드에서 난 것뿐이다.
    for (const type of ['click', 'mousedown']) this.el.addEventListener(type, (e) => e.stopPropagation());
    this.el.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      this.save(ALERT_HOME.x, ALERT_HOME.y, '알림을 기본 위치로 되돌렸습니다');
    });
    this.onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); this.endPreview(); } };
  }

  /** 알림을 붙일 영상 틀을 바꾼다(멀티라이브: 채팅을 보여 주는 패인). 같은 틀이면 그대로. */
  attach(frame) {
    if (frame && this.el.parentElement !== frame) {
      this.cancelDrag();
      this.frameRO?.disconnect();
      this.frameH = 0;
      frame.append(this.el);
      this.frameRO?.observe(frame);
    }
  }

  push(m) {
    if (!streamAlertsEnabled()) return;
    // 숨은 창·다른 메뉴 뒤의 영상이면 띄우지 않는다(39차) — 아무도 보지 않는 카드를 만들어 붙이고 종료 타이머를 걸었다. 후원
    // 장부(후원 목록·통계)는 채팅 쪽이 따로 센다. 위치 견본(preview)은 이 길을 지나지 않는다.
    if (document.hidden || this.el.closest('[hidden]')) return;
    const e = eventMeta(m);
    if (!e) return;
    // 카드는 띄울 때 만든다(40차) — 후원이 몰리면 기다리다 버려질(대기 상한 초과) 카드까지 DOM·HTML 을 먼저 만들었다.
    // (감사 0725-C01) 기다리는 동안 관리자가 지우면 blind() 가 build.m 을 바꿔 둔다 — 띄울 때 바뀐 본문으로 만든다.
    const build = () => this.alertCard(build.m, e);
    build.m = m;
    // [54차 B] 위치 견본을 띄운 동안(.previewing — 일반 카드는 CSS 가 숨긴다)은 기다리게 한다 — 예전엔 숨은 채 붙어 표시 시간이
    //   다 흘러 보이지 않고 사라졌다. 견본을 닫으면(endPreview) 띄운다.
    this.show(this.ghost || this.paneMoving() || this.slotsUsed() >= this.capacity() ? build : build(), ALERT_MS);
  }

  /** [56차 1546-C01] 'cview:pane-revealed' 를 놓쳐도(이벤트 없는 빌드·판이 다른 길로 걷힘) 이동이 끝나면 띄운다 — 이동은 340ms 라 0.5초마다 본다. */
  armReveal() {
    clearTimeout(this.revealTimer);
    this.revealTimer = setTimeout(() => {
      if (!this.pending || !this.pending.length) return;
      if (this.paneMoving()) this.armReveal(); else this.next();
    }, 500);
  }

  /** [56차 1546-C01] 알림을 붙인 패인이 이동 중이라 숨어 있나(ml-motion 고스트 판 — 패인에 .ml-ghosted). */
  paneMoving() {
    return Boolean(this.el.closest('.ml-ghosted'));
  }

  /**
   * (감사 0725-C01) 관리자 삭제(블라인드) — 기다리는 알림은 지워진 글로 만들게 바꾸고, 떠 있는 카드는 본문만 바꾼다.
   * 예전엔 영상 위 알림만 원문을 그대로 보여 주었다. 채팅 패널의 blind 와 같은 messageId·문구를 받는다.
   */
  blind(id, text) {
    if (!id) return;
    const t = text || '관리자에 의해 삭제된 메시지입니다.';
    for (const p of this.pending || []) {
      if (typeof p.item === 'function' && p.item.m && p.item.m.id === id) {
        p.item.m = { ...p.item.m, isBlinded: true, content: t, emojis: {} };
      }
    }
    for (const card of this.el.querySelectorAll(`.stream-alert[data-mid="${CSS.escape(String(id))}"]`)) {
      const msg = card.querySelector('.stream-alert-content');
      if (msg) msg.textContent = t;
    }
  }

  alertCard(m, e) {
    const item = document.createElement('div');
    item.className = `stream-alert ev-${e.tone} ev-tier-${e.tier} ev-lv-${e.level}`;
    if (m.id) item.dataset.mid = String(m.id); // (감사 0725-C01) blind() 가 찾는 메시지 ID
    item.title = '끌어서 옮기기 · 더블클릭하면 기본 위치';
    item.innerHTML = `
      <span class="stream-alert-icon">${EVENT_ICONS[e.icon] || ''}</span>
      <span class="stream-alert-text">
        <span class="stream-alert-kicker">${esc(e.title)}${e.detail ? ` · ${esc(e.detail)}` : ''}</span>
        <span class="stream-alert-title"><span class="stream-alert-nick">${esc(donorName(m))}</span>${e.value ? `<b>${esc(e.value)}</b>` : ''}</span>
        <span class="stream-alert-body">${e.extra ? `<span class="stream-alert-msg">${esc(e.extra)}</span>` : ''}${m.content ? `<span class="stream-alert-msg stream-alert-content">${renderContent(m.content, m.emojis, chatPrefs().emoticonEnabled !== false)}</span>` : ''}</span>
      </span>`;
    return item;
  }

  /** 위치 맞추기용 견본 알림 — 끌어 놓거나 Esc 를 누르면(또는 잠시 그대로 두면) 사라진다. */
  preview() {
    this.endPreview();
    const item = document.createElement('div');
    item.className = 'stream-alert ev-donation ev-tier-1 ev-lv-1 alert-ghost';
    item.innerHTML = `
      <span class="stream-alert-icon">${EVENT_ICONS.heart}</span>
      <span class="stream-alert-text">
        <span class="stream-alert-kicker">후원 알림 위치</span>
        <span class="stream-alert-title"><span class="stream-alert-nick">끌어서 옮기세요</span></span>
        <span class="stream-alert-body"><span class="stream-alert-msg">놓으면 저장 · 더블클릭은 기본 위치 · Esc 닫기</span></span>
      </span>`;
    this.ghost = item;
    // (감사 0308-C04) 견본만 보이게 — 일반 카드 아래 붙은 견본이 영상 틀 밖으로 잘렸다(app.css .previewing).
    this.el.classList.add('previewing');
    document.addEventListener('keydown', this.onKey, true); // 잡는 단계 — 시청 화면의 Esc(닫기)보다 먼저
    this.show(item, 15000);
    this.fitCount();
  }

  endPreview() {
    // (감사 0925-C01) 견본을 끄는 중에 Esc·시간 초과로 닫히면 끌기도 함께 걷는다 — 남은 drag 가 다음 hover·퇴장을 막았다.
    if (this.drag && this.drag.card === this.ghost) this.cancelDrag();
    if (!this.ghost) return;
    clearTimeout(this.ghost.alertTimer);
    this.ghost.remove();
    this.ghost = null;
    this.el.classList.remove('previewing');
    document.removeEventListener('keydown', this.onKey, true);
    this.fitCount();
    this.next(); // [54차 B] 견본을 띄운 동안 기다린 알림을 이제 띄운다(push)
  }

  /** [54차 B] 지금 보이는 묶음의 카드 수 — CSS 가 저장한 세로 위치에서 묶음 아래가 틀 밖으로 나가지 않게 top 을 올린다(app.css --alert-n). */
  fitCount() {
    let n = 0;
    if (this.ghost) n = 1; // 견본 중에는 일반 카드가 숨는다(.previewing)
    else for (const c of this.el.children) if (c.classList.contains('stream-alert')) n += 1;
    const v = String(Math.max(1, n));
    if (this.el.style.getPropertyValue('--alert-n') !== v) this.el.style.setProperty('--alert-n', v);
  }

  /** 떠 있는 알림 카드(사라지는 중인 것 제외). ghost — 위치 견본도 셀까. */
  cards({ ghost = true } = {}) {
    return [...this.el.children].filter((c) => c.classList.contains('stream-alert') && !c.classList.contains('leaving') && (ghost || c !== this.ghost));
  }

  /**
   * 알림을 띄운다 — 이미 ALERT_MAX 개가 떠 있으면 줄을 세워 두었다가 하나가 사라지면 띄운다. 예전엔 넷째가 오면 맨 위
   * 알림을 움직임 없이 바로 지워(툭 끊김) 후원이 몰리면 알림이 읽기도 전에 잇달아 사라지고 나머지가 한꺼번에 튀어 올랐다.
   * 기다리는 것이 있으면 떠 있는 알림은 ALERT_HURRY_MS 만 머물고 자리를 넘긴다(묶음 아래 '외 N건 대기').
   */
  /** [42차 C-0115-05] 자리를 차지한 알림 수 — 사라지는 중(.leaving, 접히며 400ms 남음)도 센다. 예전엔 빼고 세어, 세 장이 접히기
   *  시작한 순간 새 후원 세 건이 바로 붙어 카드가 여섯 장(묶음 높이 최대 두 배)으로 겹쳤다. 다 사라지면 next() 가 기다리던 것을 띄운다. */
  slotsUsed() {
    let n = 0;
    for (const c of this.el.children) if (c.classList.contains('stream-alert') && c !== this.ghost) n += 1;
    return n;
  }

  /** 지금 틀에 함께 띄울 수 있는 알림 수 — 설정의 알림 크기(--alert-scale)도 본다. */
  capacity() {
    return alertCapacity(this.frameH, Number(document.documentElement.style.getPropertyValue('--alert-scale')) || 1);
  }

  show(item, ms) {
    const moving = item !== this.ghost && this.paneMoving();
    if (item !== this.ghost && (this.ghost || moving || this.slotsUsed() >= this.capacity())) {
      this.pending ||= [];
      this.pending.push({ item, ms, off: alertsOffSeq });
      if (this.pending.length > ALERT_PENDING_MAX) this.pending.shift();
      if (!moving) this.hurry(); // 이동이 끝나기를 기다리는 것이면 떠 있는 카드를 당기지 않는다
      else this.armReveal();
      this.renderMore();
      return;
    }
    this.mount(item, ms);
  }

  /** @param {HTMLElement|(() => HTMLElement)} item 카드, 또는 띄울 때 카드를 만드는 함수 */
  mount(item, ms) {
    if (typeof item === 'function') item = item();
    // 등장·6단계 흐름은 한 번만 — 시청 화면을 떠났다 6.5초 안에 돌아오면(display:none → 보임) 다시 튀어나오고 흐름도 또 돌았다.
    // [42차 C-0120-05] 등장 중에 화면을 떠나 애니메이션이 취소돼도(animationcancel) 끝난 것으로 — 예전엔 끝(animationend)에서만 표시해,
    //   400ms 안에 떠났다 돌아오면 같은 카드가 다시 튀어나왔다.
    // (감사 0144-C03) 등장 완료(in-done)와 6단계 장식 완료(fx-done)를 나눈다 — 예전엔 0.4초 등장이 끝나면 in-done 이
    //   무지개 흐름·반짝임까지 꺼, 6단계 장식이 등장 직후 바로 멈췄다. 장식은 마지막인 반짝임(::before don-shine)이 끝나면 끈다.
    const inDone = (e) => {
      if (e.target !== item) return;
      if (e.animationName === 'alert-in') item.classList.add('in-done');
      else if (e.animationName === 'don-shine') item.classList.add('fx-done');
    };
    item.addEventListener('animationend', inDone);
    item.addEventListener('animationcancel', inDone);
    // [55차 B] 모션 절약·줄이기 중에 띄운 카드는 등장·장식을 끝난 것으로 — 장식이 생기지 않아 끝 이벤트도 없고, 설정을 되돌리면
    //   남은 카드의 무지개·반짝임이 뒤늦게 돌았다
    if (motionReduced()) item.classList.add('in-done', 'fx-done');
    this.el.append(item);
    this.fitCount();
    // (감사 0824-C03) 단조 시계 — 벽시계(Date.now)는 시계 조정·잠자기 복귀에 뛰어 hurry 계산이 어긋났다. hurry 도 같은 시계.
    item.shownAt = performance.now();
    item.leaveAt = item.shownAt + ms;
    // 끄는 중이거나 마우스를 올려 둔 알림은 놓을 때까지 남겨 둔다.
    const leave = () => {
      item.alertTimer = 0;
      if (!item.isConnected || item.classList.contains('leaving')) return;
      if (this.drag || item.matches(':hover')) {
        item.alertTimer = setTimeout(leave, 800);
        item.leaveAt = performance.now() + 800; // [55차 B] 실제 예약과 맞춘다 — 옛 시각이 남아 hurry 가 미뤄진 퇴장을 당기지 못했다
        // (감사 0601-C04) 호버로 머무는 동안 기다리는 알림이 있으면 다른(호버 아닌) 카드를 먼저 보내 자리를 낸다.
        if (!this.drag && this.pending && this.pending.length) this.hurry();
        return;
      }
      item.classList.add('leaving');
      // 퇴장 타이머도 카드에 둔다 — 사라지는 중에 시청 화면을 닫으면(clear) 함께 취소된다(40차, 예전엔 남아 next() 를 불렀다).
      item.alertTimer = setTimeout(() => {
        item.alertTimer = 0;
        item.remove();
        if (item === this.ghost) this.endPreview();
        this.fitCount();
        this.next();
      }, ALERT_OUT_MS);
    };
    item.alertLeave = leave;
    item.alertTimer = setTimeout(leave, ms);
    this.hurry();
  }

  /** 자리가 났으면 기다리던 알림을 띄운다. */
  next() {
    // 기다리는 동안 알림을 껐으면(설정 › 후원·구독 알림) 남은 것은 버린다 — 예전엔 끈 뒤에도 기다리던 최대 6건이 차례로 떴다.
    if (this.pending && this.pending.length && !streamAlertsEnabled()) this.pending = [];
    // [55차 B] 끄기 전에 기다리던 알림은 다시 켜도 버린다(끔 → 켬이 자리가 나기 전이면 남아 떴다). 숨은 창·다른 메뉴 뒤면
    //   push 처럼 띄우지 않는다 — 기다리던 카드가 아무도 보지 않는 화면에서 표시 시간을 다 썼다.
    if (this.pending && this.pending.length && (document.hidden || this.el.closest('[hidden]') || this.pending.some((p) => p.off !== alertsOffSeq))) {
      this.pending = document.hidden || this.el.closest('[hidden]') ? [] : this.pending.filter((p) => p.off === alertsOffSeq);
    }
    // [54차 B] 견본을 띄운 동안은 기다린다 — 닫으면 endPreview 가 다시 부른다
    while (!this.ghost && !this.paneMoving() && this.pending && this.pending.length && this.slotsUsed() < this.capacity()) {
      const { item, ms } = this.pending.shift();
      this.mount(item, ms);
    }
    this.renderMore();
  }

  /** 기다리는 알림이 있으면 가장 오래 떠 있는 알림을 ALERT_HURRY_MS 뒤에 보낸다. */
  hurry() {
    if (!this.pending || !this.pending.length) return;
    // (감사 0601-C04) 마우스를 올려 둔 카드는 건너뛴다 — 맨 위 카드가 호버 중이면 hurry 가 그 카드만 당겨(결국 800ms 씩 미뤄짐)
    //   대기열이 줄지 않았다. 호버 아닌 카드 가운데 가장 오래 떠 있는 것을 고른다.
    const card = this.cards({ ghost: false }).find((c) => !c.matches(':hover'));
    if (!card || !card.alertLeave) return;
    const at = card.shownAt + ALERT_HURRY_MS;
    if (at >= card.leaveAt) return;
    card.leaveAt = at;
    clearTimeout(card.alertTimer);
    card.alertTimer = setTimeout(card.alertLeave, Math.max(0, at - performance.now())); // (감사 0824-C03) shownAt 과 같은 시계
  }

  /** 묶음 아래 '외 N건 대기' — 기다리는 알림이 있을 때만. */
  renderMore() {
    const n = this.pending ? this.pending.length : 0;
    if (!n) { if (this.more && !this.more.hidden) { this.more.hidden = true; if (this.drag) this.drag.count = -1; } return; }
    if (!this.more) {
      this.more = document.createElement('span');
      this.more.className = 'stream-alert-more';
      this.el.prepend(this.more); // 카드 순서(lastElementChild = 새 알림)를 흐리지 않게 앞에 두고 CSS order 로 아래에 보인다
    }
    // [55차 B] 대기 표시가 다시 나타나면 묶음 높이가 바뀐다 — 끄는 중이면 다음 이동에서 다시 잰다(카드 수는 그대로라 놓쳤다)
    if (this.more.hidden && this.drag) this.drag.count = -1;
    this.more.hidden = false;
    this.more.textContent = `외 ${n}건 대기`;
  }

  /** 지금 묶음 위치(비율) — 화면에 그려진 자리에서 읽는다(설정값·창 크기와 무관하게 정확). */
  anchorNow() {
    const frame = this.el.parentElement.getBoundingClientRect();
    const box = this.el.getBoundingClientRect();
    return {
      frame, box,
      x: (box.left + box.width / 2 - frame.left) / frame.width,
      y: (box.top - frame.top) / frame.height,
    };
  }

  onDown(e) {
    const card = e.target.closest('.stream-alert');
    // 사라지는 중(.leaving)인 카드는 잡지 않는다(41차 M-15) — 퇴장 400ms 동안 영상 클릭을 막고 끌기를 시작했다.
    if (e.button !== 0 || !card || card.classList.contains('leaving')) return;
    if (this.drag) return; // [55차 B] 끄는 중에 다른 포인터로 잡아 끌기를 덮어쓰지 않는다
    e.preventDefault();
    e.stopPropagation();
    const { frame, box, x, y } = this.anchorNow();
    if (!frame.width || !frame.height) return;
    this.drag = { id: e.pointerId, card, sx: e.clientX, sy: e.clientY, x, y, frame, box, count: this.el.childElementCount, moved: false };
    // 카드에 잡는다 — 묶음에 잡으면 click·dblclick 대상이 묶음이 되어 카드 판정이 어긋난다.
    card.setPointerCapture(e.pointerId);
    this.el.classList.add('dragging');
  }

  onMove(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    // (감사 0211-C03) 끄는 동안 알림이 붙거나 빠지면 묶음 높이가 바뀐다 — 그때만 다시 잰다(매 이동마다 재면 레이아웃 강제).
    if (this.el.childElementCount !== d.count) {
      d.count = this.el.childElementCount;
      d.box = this.el.getBoundingClientRect();
    }
    const p = clampAlertAnchor(d.x + dx / d.frame.width, d.y + dy / d.frame.height, d.box.width, d.box.height, d.frame.width, d.frame.height);
    d.at = p;
    this.el.style.setProperty('--alert-x', String(p.x));
    this.el.style.setProperty('--alert-y', String(p.y));
  }

  onUp(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    this.drag = null;
    this.el.classList.remove('dragging');
    if (e.target.hasPointerCapture?.(e.pointerId)) e.target.releasePointerCapture(e.pointerId);
    if (d.moved && d.at) {
      // (감사 0211-C03) 놓는 순간의 틀·묶음으로 다시 잘라 저장한다 — 끄는 중 창·패인 크기가 바뀌거나 카드가 빠지면
      //   시작 때 잰 값으로 자른 위치가 틀 밖(카드 잘림)으로 저장됐다.
      let { x, y } = d.at;
      const frame = this.el.parentElement?.getBoundingClientRect();
      const box = this.el.getBoundingClientRect();
      if (frame && frame.width && frame.height) ({ x, y } = clampAlertAnchor(x, y, box.width, box.height, frame.width, frame.height));
      this.endPreview();
      this.save(x, y, '알림 위치를 저장했습니다');
    }
  }

  cancelDrag() {
    if (!this.drag) return;
    const moved = this.drag.moved;
    this.drag = null;
    this.el.classList.remove('dragging');
    if (moved) this.resetInline();
  }

  resetInline() {
    this.el.style.removeProperty('--alert-x');
    this.el.style.removeProperty('--alert-y');
  }

  /** 위치 저장 — 설정(player.streamAlertAnchorX/Y)에 남기고 모든 화면에 알린다. */
  async save(x, y, message) {
    // (감사 0337-C04) 저장 순번 — 저장 응답을 기다리는 사이 다시 끌거나 다른 저장을 했으면 늦은 응답이 임시 위치를 걷지 않는다.
    const seq = (this.saveSeq = (this.saveSeq || 0) + 1);
    this.el.style.setProperty('--alert-x', String(x));
    this.el.style.setProperty('--alert-y', String(y));
    try {
      const settings = await api.settingsUpdate('player', { streamAlertAnchorX: x, streamAlertAnchorY: y });
      window.dispatchEvent(new CustomEvent('cview:settings-changed', { detail: { domain: 'player', settings } }));
      toast(message, 1500);
    } catch (er) {
      toast(er.message || String(er));
    }
    // 루트 CSS 변수(prefs-effects)가 새 값을 가지므로 임시 값은 걷는다(실패하면 원래 자리로).
    if (!this.drag && seq === this.saveSeq) this.resetInline();
  }

  clear() {
    this.cancelDrag();
    clearTimeout(this.revealTimer); // [56차 1546-C01]
    this.pending = []; // 견본을 닫으며(endPreview → next) 기다리던 알림을 띄우지 않게 먼저 비운다
    this.endPreview();
    for (const c of this.el.children) clearTimeout(c.alertTimer);
    this.more = null;
    this.el.innerHTML = '';
  }
}
