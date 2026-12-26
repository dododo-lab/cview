// 응원 센터(support-hub.js)의 순수 규칙·아이콘 — DOM 을 만지지 않는다(단위 검사·시안과 같은 값).
//
// 화면은 support-hub.js 의 openSupportHub 하나다(치즈 후원·영상 후원·미션 후원·구독 네 탭 + 치즈 충전 하위 화면).
// 치즈가 나가는 단추(후원·영상·미션)는 confirm.js armConfirm 으로 두 번 눌러야 보낸다. 결제(구독·충전)는 Rust 가
// 치지직이 준 네이버페이 주소를 결제 창으로 열 뿐 결제 정보를 만지지 않는다.

const line = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${d}</svg>`;

/** 응원 센터 아이콘 — 24 격자 선 아이콘(currentColor). */
export const SUPPORT_ICON = {
  cheese: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M3 15.5 12.6 4a1 1 0 0 1 1.4-.1l6.6 6.1c.3.2.4.5.4.8v6.7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-2Zm6 1.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm6.5-3a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z"/></svg>',
  gift: line('<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M5 12v9h14v-9M12 8v13M12 8C1 8 6 0 9 4l3 4 3-4c3-4 8 4-3 4Z"/>'),
  subscribe: line('<path d="M5 9.5 12 4l7 5.5V19a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1z"/><path d="m9.5 13 1.8 1.8 3.4-3.6"/>'),
  video: line('<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m10 9.2 5 2.8-5 2.8z"/>'),
  mission: line('<path d="M5 21V4"/><path d="M5 4h12l-2.4 4.5L17 13H5"/>'),
  plus: line('<path d="M12 5v14M5 12h14"/>'),
  minus: line('<path d="M5 12h14"/>'),
  close: line('<path d="M6 6l12 12M18 6 6 18"/>'),
  chevron: line('<path d="m6 9 6 6 6-6"/>'),
  back: line('<path d="M15 6 9 12l6 6"/>'),
  check: line('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  star: line('<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>'),
  external: line('<path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>'),
  clock: line('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
  users: line('<circle cx="9" cy="9" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><path d="M16 6.2a3 3 0 0 1 0 5.6M17.5 14.5a5 5 0 0 1 3 4.5"/>'),
  info: line('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 7.6v.2"/>'),
  alert: line('<path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17v.2"/>'),
  lock: line('<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>'),
  shield: line('<path d="M12 3.5 19 6v5.5c0 4.4-3 7.8-7 9-4-1.2-7-4.6-7-9V6z"/><path d="m9 12 2 2 4-4"/>'),
  play: line('<path d="m7 5 12 7-12 7z"/>'),
};

/** 외부 배포판(후원·구독 실행 제거, 순수 재생·채팅판)에서는 false 로 내려 단추·메뉴·응원 센터를 모두 숨기고 막는다. */
let commerceOn = true;
export const commerceEnabled = () => commerceOn;
export function setCommerceEnabled(on) {
  commerceOn = Boolean(on);
  if (typeof document !== 'undefined' && document.documentElement) {
    if (commerceOn) delete document.documentElement.dataset.publicEdition;
    else document.documentElement.dataset.publicEdition = '1';
  }
}

/** 구독 선물의 입구를 보이는가 — 치지직이 받는 요청 모양을 실제 계정으로 확인하지 못해 꺼 두었다(결제로 이어지는 기능이다).
 *  꺼진 동안에는 단추·메뉴 항목을 그리지 않고 창도 열지 않는다. 켜면 그 뒤에 그리는 화면부터 보인다. */
let giftOn = false;
export const giftEnabled = () => giftOn && commerceOn;
export function setGiftEnabled(on) { giftOn = Boolean(on); }

/** 금액 더하기 단추(웹 후원 창과 같은 단위). */
export const DONATION_STEPS = [1000, 5000, 10000, 50000];
/** 충전량 고르기. */
export const CHARGE_PRESETS = [1000, 5000, 10000, 30000, 50000, 100000];
/** 미션 상금 고르기. */
export const MISSION_PRESETS = [1000, 5000, 10000, 30000];
/** 미션 제한 시간(분) — 웹 기본 30분. */
export const MISSION_MINUTES = [5, 10, 30, 60];
/** 채팅 입력창 빠른 메뉴의 바로 금액. */
export const QUICK_AMOUNTS = [1000, 5000, 10000];
/** 금칙어가 있어 거절됐다 — 고치거나 가려 보낼지 묻는다(Rust CODE_PROHIBITED_WORD). */
export const CODE_PROHIBITED_WORD = 9012;
/** 응원 센터 탭 순서. */
export const SUPPORT_TABS = ['cheese', 'video', 'mission', 'subscribe'];
/** 색 단계 이름(donations.js donationLevel 1~6). */
export const LEVEL_NAME = ['', '기본', '청록', '파랑', '보라', '핑크·주황', '금빛'];

/** 천 단위 쉼표. 순수 함수. */
export function won(n) {
  return Math.max(0, Math.floor(Number(n) || 0)).toLocaleString('ko-KR');
}

/** 입력 글자 → 금액(숫자만). 순수 함수. */
export function parseAmount(text) {
  const digits = String(text ?? '').replace(/[^0-9]/g, '');
  return digits ? Math.min(Number(digits), 99_999_999) : 0;
}

/** 초 → 'MM:SS'(한 시간 넘으면 'H:MM:SS'). 순수 함수. */
export function mmss(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

/** 'MM:SS'·'H:MM:SS'·초 → 초. 잘못되면 null. 순수 함수. */
export function parseMmss(text) {
  const t = String(text ?? '').trim();
  if (/^\d{1,5}$/.test(t)) return Number(t);
  const m = /^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)$/.exec(t);
  return m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** 유튜브 `t=` 값(42·42s·1m30s·1h2m3s) → 초. 순수 함수. */
function parseStartParam(t) {
  if (!t) return 0;
  if (/^\d+s?$/.test(t)) return Number(t.replace(/s$/, ''));
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(t);
  return m && (m[1] || m[2] || m[3]) ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : (parseMmss(t) ?? 0);
}

/**
 * 영상 주소 → { source: 'youtube'|'chzzk', id, startSec, shorts? } 또는 null. 순수 함수.
 * youtube.com/watch?v= · youtu.be/ · youtube.com/shorts/ · chzzk.naver.com/clips/ · chzzk.naver.com/embed/clip/
 * (Rust is_donation_video_url 과 같은 범위 — 서버가 다시 확인한다.)
 */
export function parseVideoUrl(text) {
  let u;
  try { u = new URL(String(text ?? '').trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, '');
  const startSec = parseStartParam(u.searchParams.get('t') || u.searchParams.get('start') || '');
  if (host === 'youtube.com' || host === 'music.youtube.com') {
    const v = u.searchParams.get('v');
    if (u.pathname === '/watch' && v && /^[\w-]{6,}$/.test(v)) return { source: 'youtube', id: v, startSec };
    const s = /^\/shorts\/([\w-]{6,})/.exec(u.pathname);
    return s ? { source: 'youtube', id: s[1], startSec, shorts: true } : null;
  }
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1);
    return /^[\w-]{6,}$/.test(id) ? { source: 'youtube', id, startSec } : null;
  }
  if (host === 'chzzk.naver.com') {
    const c = /^\/(?:clips|embed\/clip)\/([\w-]{4,})/.exec(u.pathname);
    return c ? { source: 'chzzk', id: c[1], startSec } : null;
  }
  return null;
}

/** 영상 후원 비용 — 웹과 같은 `max(초 × 초당, 최소액)`. 초당 가격이 없으면 0(앱에서 계산 불가). 순수 함수. */
export function videoCost({ pricePerSecond, minAmount = 0 }, sec) {
  const per = Math.round(Number(pricePerSecond) || 0);
  if (per <= 0) return 0;
  return Math.max(Math.max(0, Math.round(Number(sec) || 0)) * per, Math.max(0, Math.round(Number(minAmount) || 0)));
}

/**
 * 영상 재생 길이 범위 — 채널 상한(0 이면 모름)과 시작 뒤 남은 길이 중 작은 값. 순수 함수.
 * @returns {{ min: number, max: number }}
 */
export function videoSecondsRange({ minSeconds = 5, maxSeconds = 0 }, duration, start) {
  const remain = duration > 0 ? Math.max(0, duration - Math.max(0, start)) : Infinity;
  const cap = maxSeconds > 0 ? maxSeconds : 600;
  return { min: minSeconds, max: Math.floor(Math.min(cap, remain)) };
}

/** [79차] 한마디 글자 수가 채널 상한을 넘었을 때의 까닭 — 받는 사람을 바꾸면 앞 사람에게 쓰던 초안을 이어 받는데,
 *  maxlength 는 이미 들어 있는 글을 자르지 않아 '120/100' 인데도 보내기가 켜져 서버에서 거절됐다. 글자는 화면 수와 같이 센다. 순수 함수. */
export function textOverLimit(text, max) {
  const n = [...String(text || '')].length;
  return max > 0 && n > max ? `한마디는 ${won(max)}자까지입니다 — ${won(n - max)}자를 줄여 주세요` : '';
}

/**
 * 치즈 후원 단추를 막는 이유. 순수 함수.
 * @param {{ amount: number, balance: number|null, min: number, max: number, live: boolean, active: boolean, terms: boolean|null }} s
 */
export function donationBlocker({ amount, balance, min, max, live, active, terms }) {
  if (!live) return '방송 중일 때만 후원할 수 있습니다';
  if (!active) return '이 채널은 지금 채팅 후원을 받지 않습니다';
  if (terms === false) return '치지직 유료 이용 약관 동의가 필요합니다';
  if (!amount) return '후원할 치즈를 정해 주세요';
  if (amount < min) return `스트리머 설정으로 ${won(min)}치즈부터 후원할 수 있습니다`;
  if (amount > max) return `한 번에 ${won(max)}치즈까지 후원할 수 있습니다`;
  if (balance != null && amount > balance) return `${won(amount - balance)}치즈가 부족합니다`;
  return '';
}

/**
 * 영상 후원 단추를 막는 이유. 순수 함수.
 * @param {{ live: boolean, terms: boolean|null, hasVideo: boolean, startError?: string, sec: number, range: {min:number,max:number}, cost: number, balance: number|null }} s
 */
export function videoBlocker({ live, terms, hasVideo, startError = '', sec, range, cost, balance }) {
  if (!live) return '방송 중일 때만 후원할 수 있습니다';
  if (terms === false) return '치지직 유료 이용 약관 동의가 필요합니다';
  if (!hasVideo) return '보낼 영상 주소를 넣어 주세요';
  if (startError) return startError;
  if (range.max < range.min) return `시작 시각 뒤로 ${range.min}초 이상 남아야 합니다`;
  if (sec < range.min || sec > range.max) return `${range.min}~${range.max}초 사이로 골라 주세요`;
  if (balance != null && cost > balance) return `${won(cost - balance)}치즈가 부족합니다`;
  return '';
}

/**
 * 미션 단추를 막는 이유 — mode 'new'(제안) 또는 'join'(참여). 순수 함수.
 * @param {{ mode: 'new'|'join', live: boolean, terms: boolean|null, text?: string, amount: number, min: number, max: number,
 *   minutes?: number, maxMinutes?: number, picked?: boolean, balance: number|null }} s
 */
export function missionBlocker({ mode, live, terms, text = '', amount, min, max, minutes = 0, maxMinutes = 1440, picked = false, balance }) {
  if (!live) return '방송 중일 때만 미션 후원을 할 수 있습니다';
  if (terms === false) return '치지직 유료 이용 약관 동의가 필요합니다';
  if (mode === 'new') {
    if (!text.trim()) return '미션 내용을 적어 주세요';
    if (!amount) return '상금 치즈를 정해 주세요';
    if (amount < min) return `상금은 ${won(min)}치즈부터입니다`;
    if (amount > max) return `상금은 ${won(max)}치즈까지입니다`;
    if (!(minutes >= 1 && minutes <= maxMinutes)) return `제한 시간은 1~${won(maxMinutes)}분입니다`;
  } else {
    if (!picked) return '참여할 미션을 골라 주세요';
    if (!amount) return '더할 치즈를 정해 주세요';
    if (amount < min) return `${won(min)}치즈부터 더할 수 있습니다`;
    if (amount > max) return `${won(max)}치즈까지 더할 수 있습니다`;
  }
  if (balance != null && amount > balance) return `${won(amount - balance)}치즈가 부족합니다`;
  return '';
}

/** 구독 티어 목록 → 화면용 [{ tier, name, months: [{ month, price, monthly }] }]. 순수 함수. */
export function tierOptions(tiers) {
  const list = Array.isArray(tiers?.subscriptionTierInfoList) ? tiers.subscriptionTierInfoList : [];
  return list.map((t, i) => ({
    tier: i + 1,
    name: t?.tierName || `${i + 1}티어`,
    months: (Array.isArray(t?.subscriptionMonthPriceList) ? t.subscriptionMonthPriceList : [])
      .filter((m) => m && m.month > 0 && m.price > 0)
      .map((m) => ({ month: m.month, price: m.price, monthly: m.monthlyPricing || Math.round(m.price / m.month) })),
  })).filter((t) => t.months.length);
}

/**
 * 고른 티어·기간의 가격 — 총액·월 환산·1개월 가격 대비 할인율(%). 1개월 가격이 없으면 할인 0. 순수 함수.
 * @param {{ months: {month:number, price:number, monthly:number}[] }} tier
 */
export function subscriptionQuote(tier, month) {
  const m = tier.months.find((x) => x.month === month) || tier.months[0];
  const one = tier.months.find((x) => x.month === 1);
  const full = one ? one.price * m.month : m.price;
  const off = one && full > m.price ? Math.round((1 - m.price / full) * 100) : 0;
  return { month: m.month, total: m.price, monthly: m.monthly, full, off };
}

/** 티어 카드에 보일 '월 N원부터' — 가장 싼 월 환산. 순수 함수. */
export function tierFrom(tier) {
  return Math.min(...tier.months.map((x) => x.monthly));
}

/** 부족분을 채우는 첫 충전 단위(부족분이 없으면 5,000). 순수 함수. */
export function chargeFor(need) {
  if (!(need > 0)) return CHARGE_PRESETS[1];
  return CHARGE_PRESETS.find((n) => n >= need) || CHARGE_PRESETS[CHARGE_PRESETS.length - 1];
}

/** 치지직 라이브 주소(웹 폴백). 순수 함수. */
export function chzzkLiveUrl(channelId) {
  return `https://chzzk.naver.com/live/${encodeURIComponent(channelId || '')}`;
}
