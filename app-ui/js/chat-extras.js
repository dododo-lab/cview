// 채팅 부가 기능 — 원본 ChatModerationService(명령)·ChatTTSService·ChatPanelEventRail·ChatStatsView·
// ChatDesignStyle·ChatBackgroundScope. 채팅 패널마다 설치한다.
// CHT-07 명령어, CHT-13 말풍선 디자인, CHT-15 배경, CHT-17 후원·구독 TTS, CHT-18 후원 목록(donation-list.js — 예전 이벤트 레일),
// CHT-19 채팅 내보내기, CHT-24 채팅 통계.
import { api } from './api.js';
import { esc, toast, renderContent, emojiUrl, overlayHost } from './dom.js';
import { chatPrefs, onChatPrefs, updateChatPrefs } from './chat-prefs.js';
import { formatCheese, donationKindLabel, donorName, isGiftEvent } from './donations.js';
import { DonationList } from './donation-list.js';
import { lineCopyText } from './chat-actions.js';
import { removeLinesKeepingView } from './chat-follow.js';
import { REVEAL_LABEL } from './platform.js';
import { friendlyError } from './cards.js';
import { openPopover } from './popover.js';

// 채팅 디자인은 카카오톡형 말풍선 하나(2026-10-23 통합). 라운지·치지직·하이브리드·iMessage·이전 스타일은 없앴고
// 좋던 점(닉네임 해시색·호버 줄·아바타 색·"나를 언급"·둥근 입력창)은 이 말풍선에 넣었다. 저장된 designStyle 은 쓰지 않는다.
const OLD_STYLE_CLASSES = ['unified', 'chzzk', 'hybrid', 'kakao', 'imessage', 'calm', 'compact', 'dashboard'].map((v) => `style-${v}`);
/** 읽기 폭 — 원본 ChatReadingWidthMenu. */
export const READING_WIDTHS = [['full', '전체', null], ['wide', '넓게', 720], ['normal', '보통', 560], ['narrow', '좁게', 420]];

/** 채팅 화면(패널·통합 목록)에 말풍선 디자인·읽기 폭·표시 설정(글자 크기·줄 간격·시간·배지·역할 색)을 입힌다.
 *  글자 크기는 --chat-font 와 배율 --chat-scale(기본 14px = 1)로 — 닉네임·아바타·이모티콘 크기가 따라 커진다. */
export function applyChatSkin(el, p = chatPrefs()) {
  const font = Math.min(24, Math.max(10, Number(p.fontSize) || 14));
  el.classList.add('chat-skin');
  el.style.setProperty('--chat-font', `${font}px`);
  el.style.setProperty('--chat-scale', String(font / 14));
  el.style.setProperty('--chat-gap', `${Math.min(12, Math.max(0, Number(p.lineSpacing) || 0))}px`);
  el.classList.toggle('hide-time', !p.showTimestamp);
  el.classList.toggle('hide-badge', !p.showBadge);
  el.classList.toggle('no-role-color', !p.highlightRoles);
  el.classList.toggle('no-nick-colors', p.nicknameColors === false);
  el.classList.toggle('no-avatars', p.chatAvatars === 'off');
  el.classList.remove(...OLD_STYLE_CLASSES);
  const w = READING_WIDTHS.find(([v]) => v === p.readingWidth);
  if (w && w[2]) { el.dataset.readWidth = w[0]; el.style.setProperty('--chat-read-width', `${w[2]}px`); }
  else { delete el.dataset.readWidth; el.style.removeProperty('--chat-read-width'); }
}

/** [64차] 열린 읽기 폭 메뉴 — { anchor, menu, close }. 같은 단추를 다시 누르면 닫는다. */
let designOpen = null;

/** 채팅 머리글 "보기" 메뉴 — 읽기 폭 고르기. */
export function showDesignMenu(anchor) {
  // [64차] 다시 누르면 닫기 — 예전엔 단추 누름(pointerdown)이 바깥 누르기로 메뉴를 닫고 이어진 click 이 곧바로 다시 열어,
  //   단추로는 닫을 수 없었다(다른 메뉴 단추 — ⋯·화질·통계 — 는 다시 누르면 닫힌다).
  if (designOpen && designOpen.menu.isConnected && designOpen.anchor === anchor) { designOpen.close(true); return; }
  if (designOpen) designOpen.close(false);
  document.querySelector('.design-menu')?.remove();
  const p = chatPrefs();
  const menu = document.createElement('div');
  menu.className = 'design-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '읽기 폭');
  // 메뉴 항목 역할·고른 상태를 달고 초점을 메뉴로 옮긴다 — 예전엔 항목 역할 없는 role=menu 가 body 맨 끝에 붙고 초점이
  // 단추에 남아, 키보드로는 화면 전체를 Tab 으로 지나야 닿았다.
  const cur = p.readingWidth || 'full';
  menu.innerHTML = `<div class="design-menu-head" aria-hidden="true">읽기 폭</div>
    <div class="segmented design-width" role="group">${READING_WIDTHS.map(([v, l]) => `<button class="seg${cur === v ? ' active' : ''}" role="menuitemradio" aria-checked="${cur === v}" tabindex="${cur === v ? 0 : -1}" data-width="${v}">${l}</button>`).join('')}</div>`;
  overlayHost().append(menu);
  // 열린 동안의 리스너(바깥 누름 — 거품 단계, 같은 틱에 닫혔으면 달지 않는다·전체 화면 바뀜)와 aria-expanded 는 popover.js 가
  // 맡는다 — Esc·Tab·고르기로 닫을 때도 모두 뗀다(40차, 예전엔 바깥을 누를 때만 스스로 떼어 문서에 남았다).
  //   연 단추 누름은 바깥으로 치지 않는다 — 단추의 click 이 닫는다.
  const pop = openPopover(menu, {
    anchor,
    outsideCapture: false,
    fullscreen: true,
    onDismiss: () => close(false),
    onClose: (refocus) => {
      menu.remove();
      if (designOpen && designOpen.menu === menu) designOpen = null;
      if (refocus && anchor.isConnected) anchor.focus({ preventScroll: true });
    },
  });
  const close = (/** @type {boolean} */ refocus) => pop.close(refocus);
  const r = anchor.getBoundingClientRect();
  menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, r.bottom + 6)}px`;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, r.right - menu.offsetWidth))}px`;
  const items = [...menu.querySelectorAll('[data-width]')];
  menu.addEventListener('click', (e) => {
    const wd = e.target.closest('[data-width]');
    if (wd) { updateChatPrefs({ readingWidth: wd.dataset.width }); close(menu.contains(document.activeElement)); }
  });
  menu.addEventListener('keydown', (e) => {
    const i = items.indexOf(document.activeElement);
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (step) { e.preventDefault(); items[(i + step + items.length) % items.length].focus(); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); items[e.key === 'Home' ? 0 : items.length - 1].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    // Tab — 연 단추로 초점을 먼저 돌려 기본 Tab 이 그 다음 요소로 가게 한다. 예전엔 초점이 든 메뉴(body 끝)를 지워
    // 문서 처음으로 넘어갔다.
    else if (e.key === 'Tab') close(true);
  });
  designOpen = { anchor, menu, close };
  (items.find((b) => b.dataset.width === cur) || items[0])?.focus({ preventScroll: true });
}
export const BACKGROUNDS = [['neutral', '기본'], ['tint', '브랜드 색'], ['dim', '어둡게'], ['clear', '투명']];

/** 앱이 처리하는 슬래시 명령 — [쓰는 법, 설명]. 입력부 자동 완성(chat-composer.js)도 이 목록을 쓴다. */
export const CHAT_COMMANDS = [
  ['/clear', '채팅 지우기'], ['/export', '채팅 내보내기(텍스트 파일)'], ['/filter 단어', '금지어 추가'],
  ['/block 닉네임', '사용자 차단(로컬)'], ['/unblock 닉네임', '차단 해제'], ['/mute 닉네임 [초]', '잠시 숨기기(로컬, 기본 300초)'], ['/unmute 닉네임', '숨기기 풀기'],
  ['/tts', '후원 읽어 주기 켜기·끄기'], ['/stats', '채팅 통계'], ['/help', '명령어 목록'],
];
const SERVER_ONLY = new Set(['/ban', '/unban', '/slow', '/notice', '/host']);

/** 슬래시 명령 해석 — [명령, 인자들] 또는 null. 순수 함수. */
export function parseCommand(text) {
  const t = String(text || '').trim();
  if (!t.startsWith('/') || t.length < 2) return null;
  const [cmd, ...args] = t.split(/\s+/);
  return [cmd.toLowerCase(), args];
}

/**
 * 명령 인자에서 닉네임(과 끝의 초)을 꺼낸다 — 닉네임에 띄어쓰기가 있어도 된다(@ 자동 완성이 "@김 철수 "를 넣는다).
 * 예전엔 첫 낱말만 읽어 '/block 김 철수'가 '김'을 찾았다(그런 사람이 있으면 그 사람을 차단). 순수 함수.
 * @returns {{ nick: string, seconds: number|null }}
 */
export function commandNick(args, { seconds = false } = {}) {
  const a = [...(args || [])];
  let sec = null;
  if (seconds && a.length > 1 && /^\d+$/.test(a[a.length - 1])) sec = Number(a.pop());
  return { nick: a.join(' ').trim().replace(/^@/, ''), seconds: sec };
}

/** 후원·구독 읽을 문장. */
/** TTS 가 기다리게 두는 문장 수 상한 — 넘으면 새 후원은 읽지 않는다. */
export const TTS_QUEUE_MAX = 3;

/** 읽을 본문 — 이모티콘 코드(`{:d_10:}`)는 걷어 낸다. 예전엔 "중괄호 d 10…"처럼 읽고 200자 상한도 코드가 먹었다. */
function ttsBody(m) {
  return String(m.content || '').replace(/\{:[^{}:\s]+:\}/g, ' ').replace(/\s+/g, ' ').trim();
}

export function ttsText(m) {
  // [57차] 구독 선물은 선물로 — 예전엔 일반 구독 문장('○○님이 구독했습니다')으로 읽어 선물한 인원이 빠졌다(카드·알림은 '구독 선물 N명에게')
  if (m.kind === 'subscription' && isGiftEvent(m)) return `${donorName(m)}님이 ${m.giftCount > 0 ? `${m.giftCount}명에게 ` : ''}구독을 선물했습니다. ${ttsBody(m)}`;
  if (m.kind === 'subscription') return `${donorName(m)}님이 ${m.subscriptionMonths ? `${m.subscriptionMonths}개월 ` : ''}구독했습니다. ${ttsBody(m)}`;
  // 금액 비공개면 금액 없이("익명님이 채팅 후원했습니다.") — 빈 금액 자리에 공백이 두 번 들어가지 않게.
  const amount = formatCheese(m.donationAmount);
  return `${donorName(m)}님이 ${amount ? `${amount} ` : ''}${donationKindLabel(m.donationType)}했습니다. ${ttsBody(m)}`;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

const STATS_USERS_MAX = 4000;
const STATS_USERS_KEEP = 3000;
// [61차] 덜어 낸 참여자(해시) 집합 상한 — 예전엔 연결이 이어지는 동안 상한이 없어, 큰 방송을 며칠 켜 두면 고유 채팅자마다 하나씩
//   끝없이 쌓였다(멀티채팅이면 채널마다). 넘으면 가장 오래 덜어 낸 것부터 빼고 수만 droppedLost 로 센다 — 그 사람이 다시 말하면
//   한 번 더 셀 수 있지만(예전 수만 세던 방식), '참여자'는 줄지 않는다.
const STATS_DROPPED_MAX = 50000;

/** 닉네임의 32비트 해시 — 덜어 낸 참여자는 문자열 대신 이 수로만 기억한다(메모리 상한 유지). */
function nickHash(nick) {
  let h = 0x811c9dc5;
  for (let i = 0; i < nick.length; i += 1) h = Math.imul(h ^ nick.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * 채팅 통계 참여자 표를 STATS_USERS_KEEP 명으로 줄인다 — 한 번만 말한 사람(오래된 순)부터, 그래도 많으면 오래된 순.
 * 덜어 낸 사람은 `dropped`(해시 집합)에 남긴다 — 예전엔 수만 셌다가, 그 사람이 다시 말하면 표에 새로 들어가 '참여자'에
 * 두 번 셌다(4,001명 중 500명이 다시 말하면 4,501명).
 */
export function trimStatsUsers(stats) {
  let excess = stats.users.size - STATS_USERS_KEEP;
  if (excess <= 0) return;
  const drop = (nick) => { stats.users.delete(nick); stats.dropped.add(nickHash(nick)); excess -= 1; };
  for (const [nick, count] of stats.users) {
    if (excess <= 0) break;
    if (count > 1) continue;
    drop(nick);
  }
  for (const nick of stats.users.keys()) {
    if (excess <= 0) break;
    drop(nick);
  }
  // [61차] 덜어 낸 집합도 상한까지만(가장 오래된 것부터) — 뺀 수는 droppedLost 로 '참여자'에 남긴다.
  for (const h of stats.dropped) {
    if (stats.dropped.size <= STATS_DROPPED_MAX) break;
    stats.dropped.delete(h);
    stats.droppedLost = (stats.droppedLost || 0) + 1;
  }
}

/** 메시지 하나를 참여자 표에 센다 — 덜어 낸 사람이 다시 말하면 덜어 낸 집합에서 빼 두 번 세지 않는다. */
export function countStatsUser(stats, nick) {
  if (!nick) return;
  const n = stats.users.get(nick);
  if (n == null && stats.dropped.size) stats.dropped.delete(nickHash(nick));
  stats.users.set(nick, (n || 0) + 1);
}

// ── 많이 쓴 이모티콘·낱말 (채팅 통계) ──
const EMOTE_RE = /\{:([^{}:\s]+):\}/g;
/** 낱말 표에서 걷어 낼 이모티콘 표기 — 띄어쓰기가 든 이름(renderContent 규칙)까지. */
const EMOTE_ANY_RE = /\{:[^{}:]+:\}/g;
/** 낱말·이모티콘 표 크기 상한 — 넘으면 STATS_TOKENS_KEEP 개로 줄인다(참여자 표와 같은 방식). */
export const STATS_TOKENS_MAX = 3000;
const STATS_TOKENS_KEEP = 2000;
const WORD_MAX_LEN = 20;
/** 낱말 표에서 걷어 낼 주소 — scheme 이 있거나 www. 로 시작하거나 '이름.도메인' 꼴(chzzk.naver.com). */
const URL_RE = /(?:https?:\/\/|www\.)\S+|\b[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|kr|io|me|tv|gg|app|co|ly)\b\S*/giu;
/** @닉네임 — 닉네임에는 띄어쓰기가 없다고 보고 다음 공백까지. */
const MENTION_RE = /(^|\s)@\S+/gu;

/** 통계에서 뺄 낱말 — 2자 미만, 한 글자 반복(ㅋㅋ·ㅎㅎ·ㅠㅠ·하하·!!), 자모만(ㅋㅎ·ㅇㅈ), 숫자만, 너무 긴 덩어리. 순수 함수. */
export function isNoiseWord(word) {
  const chars = Array.from(word);
  if (chars.length < 2 || chars.length > WORD_MAX_LEN) return true;
  if (chars.every((c) => c === chars[0])) return true;
  if (/^[\u1100-\u11ff\u3131-\u318e]+$/u.test(word)) return true;
  if (/^\p{N}+$/u.test(word)) return true;
  return false;
}

/**
 * 채팅 본문 → { emotes, words } — 한 메시지 안에서 같은 것은 한 번만 센다(도배 한 줄이 순위를 차지하지 않게).
 * 이모티콘은 `{:이름:}` 의 이름, 낱말은 이모티콘 표기를 걷어 낸 뒤 글자·숫자 덩어리(영문은 소문자로). 순수 함수.
 */
export function tokenize(content) {
  const text = String(content || '');
  const emotes = new Set();
  for (const m of text.matchAll(EMOTE_RE)) emotes.add(m[1]);
  const words = new Set();
  // 주소·@멘션은 낱말이 아니다 — 예전엔 링크 하나가 'https'·'www'·'com' 으로, 답장(@닉네임)이 그 닉네임으로 세어져
  // 많이 쓴 낱말 위쪽을 차지했다.
  const plain = text.replace(EMOTE_ANY_RE, ' ').replace(URL_RE, ' ').replace(MENTION_RE, ' ');
  for (const w of plain.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
    if (!isNoiseWord(w)) words.add(w);
  }
  return { emotes: [...emotes], words: [...words] };
}

/** 낱말·이모티콘 → 횟수 표에 더한다. 순수 함수(표만 바꾼다). */
export function countTokens(map, tokens) {
  for (const t of tokens) map.set(t, (map.get(t) || 0) + 1);
}

/** 많이 쓴 순 상위 n 개 — [[낱말, 횟수]]. 같은 횟수면 먼저 나온 것부터. 순수 함수. */
export function topTokens(map, n = 8) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

/** 표를 keep 개로 줄인다 — 한 번만 쓴 것(오래된 순)부터, 그래도 많으면 오래된 순. `onDrop` 은 지운 키마다. */
export function trimTokenCounts(map, keep = STATS_TOKENS_KEEP, onDrop = null) {
  let excess = map.size - keep;
  if (excess <= 0) return;
  const drop = (k) => { map.delete(k); onDrop?.(k); excess -= 1; };
  for (const [k, c] of map) { if (excess <= 0) break; if (c <= 1) drop(k); }
  for (const k of map.keys()) { if (excess <= 0) break; drop(k); }
}

/** '최근 1분' 계산 — 1분 창과 상한(예전 times 배열이 남기던 최근 메시지 수). */
export const RECENT_WINDOW_MS = 60000;
export const RECENT_CAP = 5000;

/**
 * 최근 1분 장부에 이번 붙이기 묶음(n 개, 시각 t)을 넣는다(34차) — recent 는 [시각, 수, 시각, 수, …] 의 납작한 배열, 시각은
 * Date.now()(벽시계 — 예전과 같다. performance.now() 는 macOS 잠자기 동안 멈춰, 잠든 사이 1분이 지나도 오래된 묶음이 '최근 1분'에
 * 남는다). 1분 넘은 묶음은 앞에서 덜어 낸다. 예전엔 메시지마다 시각 하나를 넣고 최근 5000개를 남겨, 큰 방송에선
 * 붙이기 묶음마다 5000칸을 앞으로 당겼고(splice) 조용한 방송에선 몇 시간 지난 시각까지 5000개를 들고 있었다(패널마다 40KB).
 * 순수 함수(배열만 바꾼다).
 */
export function noteRecent(recent, t, n) {
  if (n > 0) recent.push(t, n);
  let cut = 0;
  // 시계를 되돌렸으면 앞 묶음이 '미래'다 — 그것도 덜어 낸다(40차, 예전엔 1분이 지나도 남아 최근 1분에 계속 셌다).
  while (cut < recent.length && (t - recent[cut] >= RECENT_WINDOW_MS || recent[cut] > t)) cut += 2;
  if (cut) recent.splice(0, cut);
}

/** 최근 1분 메시지 수 — 예전 식(최근 RECENT_CAP 개 시각 가운데 1분 안의 것)과 같은 값. 순수 함수. */
export function recentCount(recent, now) {
  let sum = 0;
  for (let i = 0; i < recent.length; i += 2) {
    const age = now - recent[i];
    if (age >= 0 && age < RECENT_WINDOW_MS) sum += recent[i + 1];
  }
  return Math.min(RECENT_CAP, sum);
}

/** 분당 흐름에 남기는 분 수 · 통계에 그리는 분 수. */
const TREND_KEEP = 30;
export const TREND_SHOW = 15;

/** 분당 메시지 칸에 n 개를 더한다 — perMin 은 [분 번호, 수] 의 오래된 순 배열(TREND_KEEP 칸까지). 순수 함수(배열만 바꾼다). */
export function countPerMinute(perMin, now, n = 1) {
  const min = Math.floor(now / 60000);
  const last = perMin[perMin.length - 1];
  if (last && last[0] === min) last[1] += n;
  else perMin.push([min, n]);
  if (perMin.length > TREND_KEEP) perMin.splice(0, perMin.length - TREND_KEEP);
}

/**
 * 최근 count 분의 분당 수 — 오래된 분부터, 메시지가 없던 분은 0. since(연결 시각) 앞의 분은 그리지 않는다. 순수 함수.
 * @returns {{ min: number, n: number }[]}
 */
export function trendBuckets(perMin, now, since, count = TREND_SHOW) {
  const cur = Math.floor(now / 60000);
  const first = Math.max(cur - count + 1, Math.floor(since / 60000));
  const by = new Map(perMin);
  const out = [];
  for (let m = first; m <= cur; m += 1) out.push({ min: m, n: by.get(m) || 0 });
  return out;
}

/** '참여자' 수 — 표에 있는 사람 + 덜어 낸 사람(+ [61차] 상한으로 집합에서 뺀 수). */
export function statsParticipants(stats) {
  return stats.users.size + stats.dropped.size + (stats.droppedLost || 0);
}

// ── TTS (CHT-17) ──
// 줄 상한 — 후원이 몰리면 speechSynthesis 큐가 끝없이 쌓여 몇 분 지난 후원을 읽었다. 기다리는 문장이 TTS_QUEUE_MAX 개면
// 새 후원은 건너뛴다(지금 읽는 문장은 끊지 않는다). 대기 수는 앱 전체에서 하나다 — speechSynthesis 큐는 전역인데 예전엔
// 패널마다 따로 세어, 멀티채팅 그리드(채널 넷이 보임)에서는 최대 12문장이 쌓여 몇 분 지난 후원을 읽었다(27차).
let ttsQueued = 0;

/** 읽을 문장(음량·속도·목소리는 설정) — 설정 화면의 '들어 보기'도 같은 길을 쓴다. 넣은 SpeechSynthesisUtterance, 못 넣으면 null. */
export function speakText(text, p = chatPrefs(), { force = false } = {}) {
  if (!window.speechSynthesis || !text) return null;
  // 끝 이벤트를 놓쳐도(취소·엔진 재시작) 큐가 비었으면 다시 센다.
  if (!speechSynthesis.speaking && !speechSynthesis.pending) ttsQueued = 0;
  if (!force && ttsQueued >= TTS_QUEUE_MAX) return null;
  const u = new SpeechSynthesisUtterance(String(text).slice(0, 200));
  ttsQueued += 1;
  const done = () => { ttsQueued = Math.max(0, ttsQueued - 1); u.removeEventListener('end', done); u.removeEventListener('error', done); };
  u.addEventListener('end', done);
  u.addEventListener('error', done);
  u.lang = 'ko-KR';
  u.volume = Math.min(1, Math.max(0, Number(p.ttsVolume ?? 0.8)));
  u.rate = Math.min(2, Math.max(0.5, Number(p.ttsRate ?? 200) / 200));
  const voice = speechSynthesis.getVoices().find((v) => v.voiceURI === p.ttsVoiceIdentifier);
  if (voice) u.voice = voice;
  speechSynthesis.speak(u);
  return u;
}

/** 후원·구독 하나를 읽는다(읽어 주기가 켜져 있을 때만). */
export function speakDonation(m) {
  const p = chatPrefs();
  if (!p.ttsEnabled) return null;
  return speakText(ttsText(m), p);
}

export function installChatExtras(panel) {
  const root = panel.root;
  // users — 닉네임 → 메시지 수. 상한이 없어 대형 방송을 몇 시간 보면 고유 채팅자 수만 명이 그대로 쌓였다(멀티채팅이면
  // 채널마다). STATS_USERS_MAX 를 넘으면 한 번만 말한 사람부터(오래된 순) 덜어 내고, 덜어 낸 사람은 dropped(해시)로 기억한다 —
  // '참여자' 는 둘을 더해 보여 주고, '가장 많이 말한 사람' 은 여러 번 말한 사람이 남으므로 그대로다.
  // total — 연결 뒤 받은 메시지 수. recent 는 최근 1분 계산용 묶음 장부(noteRecent)다. 예전엔 분당 평균도 최근 시각 배열로 나눠
  // 큰 방송을 오래 보면 평균이 계속 작아졌다(분당 500건 방송이 2시간 뒤 41로 보임).
  // emotes·words — 이모티콘 이름·낱말 → 쓴 메시지 수(상한 STATS_TOKENS_MAX), emoteUrls — 표에 남은 이모티콘의 그림 주소.
  const stats = { recent: [], total: 0, users: new Map(), dropped: new Set(), donations: 0, cheese: 0, subs: 0, since: Date.now(), emotes: new Map(), words: new Map(), emoteUrls: new Map(), perMin: [] };
  const muted = new Map(); // nick → 해제 시각
  const uidByNick = new Map(); // nick → userId (최근 본 순)

  // ── 후원 목록 (CHT-18) ──
  // 예전엔 머리 아래에 후원·구독 칩 띠가 늘 붙어 채팅 자리를 차지했다. 이제는 머리의 후원 단추(새 후원 수 배지)를
  // 누르면 목록 패널이 열린다(donation-list.js). 설정 chat.donationList 가 'strip' 이면 예전 띠도 함께 보인다.
  const donations = new DonationList(panel);
  panel.donations = donations;

  // ── 통계 버튼 (CHT-24) ──
  const statsBtn = document.createElement('button');
  statsBtn.className = 'icon-btn chat-hbtn chat-tool-extra';
  statsBtn.title = '채팅 통계';
  statsBtn.setAttribute('aria-label', '채팅 통계');
  statsBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 20V10M12 20V4M19 20v-7"/></svg>';
  panel.header.querySelector('[data-chat="clear"]').before(statsBtn);
  const exportBtn = document.createElement('button');
  exportBtn.className = 'icon-btn chat-hbtn chat-tool-extra';
  exportBtn.title = '채팅 내보내기';
  exportBtn.setAttribute('aria-label', '채팅 내보내기');
  exportBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>';
  statsBtn.after(exportBtn);
  const designBtn = document.createElement('button');
  designBtn.className = 'icon-btn chat-hbtn chat-tool-extra';
  designBtn.title = '읽기 폭';
  designBtn.setAttribute('aria-label', '읽기 폭');
  // [64차] 아이콘은 폭(좌우 화살표 사이 두 세로선) — 예전 팔레트 그림은 없앤 '말풍선 디자인' 메뉴의 것이라 색·테마 설정처럼 보였다.
  designBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5v14M20 5v14M8 12h8M10.5 9.5 8 12l2.5 2.5M13.5 9.5 16 12l-2.5 2.5"/></svg>';
  designBtn.setAttribute('aria-haspopup', 'menu');
  designBtn.setAttribute('aria-expanded', 'false');
  statsBtn.before(designBtn);
  designBtn.addEventListener('click', (e) => { e.stopPropagation(); showDesignMenu(designBtn); });
  // 다시 누르면 닫는다. 문서 클릭(ChatPanel 의 모음 닫기)까지 가지 않게 막는다 — 예전엔 그 처리가 방금 연 통계를 바로
  // 닫아, 단추로는 통계를 볼 수 없었다(/stats 명령으로만 보였다).
  statsBtn.setAttribute('aria-haspopup', 'dialog');
  statsBtn.setAttribute('aria-expanded', 'false');
  statsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (statsOpen()) {
      const inside = panel.tray.contains(document.activeElement);
      panel.closeTray();
      if (inside) statsBtn.focus({ preventScroll: true });
      return;
    }
    panel.trayOpener = statsBtn;
    showStats();
  });
  // 모음 칸은 멘션 모음과 같이 쓴다 — 내용으로 가른다(멘션 모음이 같은 칸을 다시 그릴 수 있다).
  const statsOpen = () => !panel.tray.hidden && Boolean(panel.tray.querySelector(':scope > .stat-grid'));
  // 통계가 닫히거나 다른 모음으로 바뀌면 단추 상태도
  new MutationObserver(() => statsBtn.setAttribute('aria-expanded', String(statsOpen())))
    .observe(panel.tray, { attributes: true, attributeFilter: ['hidden'], childList: true });
  exportBtn.addEventListener('click', () => exportChat());

  const showStats = () => {
    const now = Date.now();
    const minute = recentCount(stats.recent, now);
    const top = [...stats.users.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const mins = Math.max(1, (now - stats.since) / 60000);
    const showEmoji = chatPrefs().emoticonEnabled !== false;
    const emoteChip = ([name, c]) => {
      const url = stats.emoteUrls.get(name);
      const face = url ? renderContent(`{:${name}:}`, { [name]: url }, showEmoji) : `<span class="emoji-text">:${esc(name)}:</span>`;
      return `<span class="stat-token" title=":${esc(name)}: · ${c}개 메시지">${face}<small>${c}</small></span>`;
    };
    const wordChip = ([w, c]) => `<span class="stat-token" title="${esc(w)} · ${c}개 메시지">${esc(w)}<small>${c}</small></span>`;
    const emotes = topTokens(stats.emotes, 8);
    const words = topTokens(stats.words, 8);
    // 분당 흐름(26차) — 최근 15분 막대. 지금 분은 아직 차는 중이라 옅게.
    const trend = trendBuckets(stats.perMin, now, stats.since);
    const peak = Math.max(1, ...trend.map((b) => b.n));
    const hhmm = (m) => { const d = new Date(m * 60000); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    const nowN = trend.length ? trend[trend.length - 1].n : 0;
    const most = trend.some((b) => b.n) ? peak : 0;
    const bars = trend.map((b, i) => `<span class="stat-bar${i === trend.length - 1 ? ' now' : ''}" style="--h:${Math.round((b.n / peak) * 100)}%" title="${hhmm(b.min)} · ${b.n}개"></span>`).join('');
    const f = (n) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('ko-KR') : n); // [69차] 큰 방송의 참여자·메시지 수에 쉼표
    panel.tray.innerHTML = `
      <div class="tray-head"><strong>채팅 통계</strong><div class="grow"></div><span class="muted">${Math.round(mins)}분 동안</span></div>
      <div class="stat-grid">
        <div><b>${f(minute)}</b><span>최근 1분 메시지</span></div>
        <div><b>${f(Math.round(stats.total / mins))}</b><span>분당 평균</span></div>
        <div><b>${f(statsParticipants(stats))}</b><span>참여자</span></div>
        <div><b>${f(stats.donations)}</b><span>후원 · ${esc(formatCheese(stats.cheese) || '0치즈')}</span></div>
        <div><b>${f(stats.subs)}</b><span>구독</span></div>
      </div>
      <div class="tray-head"><strong>분당 메시지</strong><div class="grow"></div><span class="muted">최근 ${trend.length}분 · 가장 많을 때 ${most}개</span></div>
      <div class="stat-trend" role="img" aria-label="${esc(`최근 ${trend.length}분 분당 메시지 — 가장 많을 때 ${most}개, 이번 분 ${nowN}개`)}">${bars}</div>
      <div class="tray-head"><strong>가장 많이 말한 사람</strong></div>
      ${top.map(([n, c], i) => `<div class="tray-item"><b>${i + 1}. ${esc(n)}</b> <span class="muted">${c}개</span></div>`).join('') || '<div class="tray-empty">아직 없습니다</div>'}
      <div class="tray-head"><strong>많이 쓴 이모티콘</strong></div>
      ${emotes.length ? `<div class="stat-tokens" data-stat-tokens="emotes">${emotes.map(emoteChip).join('')}</div>` : '<div class="tray-empty">아직 없습니다</div>'}
      <div class="tray-head"><strong>많이 쓴 낱말</strong><div class="grow"></div><span class="muted">2자 이상 · ㅋㅋ 같은 반복 제외</span></div>
      ${words.length ? `<div class="stat-tokens" data-stat-tokens="words">${words.map(wordChip).join('')}</div>` : '<div class="tray-empty">아직 없습니다</div>'}`;
    panel.donations?.close?.({ restore: false }); // 같은 자리에 뜨는 후원 목록은 닫는다
    panel.tray.hidden = false;
    // 머리 바로 아래 — 좁은 패널에서 도구가 둘째 줄로 내려가면 고정 자리(52px)의 통계가 그 줄을 덮었다(멘션 모음과 같은 규칙).
    if (panel.header && panel.root.contains(panel.tray)) {
      const top = Math.round(panel.header.getBoundingClientRect().bottom - panel.root.getBoundingClientRect().top) + 6;
      panel.tray.style.top = `${top}px`;
      panel.tray.style.maxHeight = `${Math.max(120, Math.min(360, panel.root.clientHeight - top - 8))}px`;
    }
  };

  const exportChat = async () => {
    // 보고 있는 목록 — 멀티라이브 함께 보는 채팅이면 패널 목록은 숨고 통합·칸 목록이 보인다(예전엔 숨은 선택 패인 목록만 저장).
    const src = panel.list.hidden
      ? [...panel.root.querySelectorAll('.chat-line')].filter((l) => !panel.list.contains(l))
      : [...panel.list.querySelectorAll('.chat-line')];
    const lines = src.map((l) => {
      const time = l.querySelector('.chat-time')?.textContent || '';
      const nick = l.dataset.nick || '';
      const amount = l.querySelector('.ev-value')?.textContent || '';
      // lineCopyText — 이모티콘은 :이름: 으로, 후원 본문(.ev-body)도 읽는다. 본문이 없는 줄(시스템 안내)만 줄 전체 글자.
      const text = lineCopyText(l) || (amount ? '' : l.textContent.trim());
      return `${time ? `[${time}] ` : ''}${nick ? `${nick}: ` : ''}${amount ? `(${amount}) ` : ''}${text}`.trim();
    });
    if (!lines.length) { toast('내보낼 채팅이 없습니다'); return; }
    try {
      const path = await api.saveFile('chat', `채팅_${panel.channelId || 'cview'}_${stamp()}.txt`, null, lines.join('\n'));
      toast(`채팅 ${lines.length}줄을 저장했습니다`, 5000, { label: REVEAL_LABEL, run: () => api.revealPath(path) });
    } catch (e) { toast(friendlyError(e)); }
  };

  // ── TTS (CHT-17) ── 읽기는 모듈 아래 speakDonation — 대기 수를 모든 패널이 함께 센다.
  const speak = (m) => speakDonation(m);

  // fresh — 지금 막 온 줄(입장 때 받은 지난 기록 제외). 통계(속도·참여자·합계)와 TTS 는 fresh 만, 후원 목록은 지난 후원도
  // 넣되 새 후원 배지는 fresh 만 센다. 멀티라이브 멀티채팅 보기에서는 목록을 모든 패인이 채운다(donations.external).
  // phase 'dom' — 숨은 목록에 모아 두었던 줄을 이제 그린 것(장부는 모아 둘 때 'data' 로 이미 셌다, chat.js park).
  panel.appendHooks.push((messages, fresh = messages, phase) => {
    if (phase === 'dom') return;
    const now = Date.now();
    const live = fresh === messages ? null : new Set(fresh);
    if (!donations.external) donations.add(messages, { fresh: live });
    let added = 0;
    for (const m of messages) {
      if (m.kind === 'system') continue;
      const isNew = !live || live.has(m);
      if (isNew) {
        added += 1;
        stats.total += 1;
        countStatsUser(stats, m.nickname);
        if (m.content) {
          const { emotes, words } = tokenize(m.content);
          countTokens(stats.emotes, emotes);
          countTokens(stats.words, words);
          for (const name of emotes) {
            const url = m.emojis && Object.hasOwn(m.emojis, name) ? emojiUrl(m.emojis[name]) : '';
            if (url) stats.emoteUrls.set(name, url);
          }
        }
        if (m.kind === 'donation') { stats.donations += 1; if (Number.isFinite(m.donationAmount) && m.donationAmount > 0) stats.cheese += m.donationAmount; }
        if (m.kind === 'subscription') stats.subs += 1;
      }
      // 읽어 주기가 꺼져 있으면 레이아웃(offsetParent)을 읽지 않는다(40차)
      if ((m.kind === 'donation' || m.kind === 'subscription') && isNew && panel.active && chatPrefs().ttsEnabled && root.offsetParent) speak(m);
    }
    if (added) countPerMinute(stats.perMin, now, added);
    noteRecent(stats.recent, now, added);
    if (stats.users.size > STATS_USERS_MAX) trimStatsUsers(stats);
    if (stats.emotes.size > STATS_TOKENS_MAX) trimTokenCounts(stats.emotes, STATS_TOKENS_KEEP, (k) => stats.emoteUrls.delete(k));
    if (stats.words.size > STATS_TOKENS_MAX) trimTokenCounts(stats.words, STATS_TOKENS_KEEP);
    // /block 이 화면에서 밀려난 사람도 찾게 닉네임 → 사용자 ID 를 기억한다(최근 500명).
    for (const m of messages) {
      if (!m.nickname || !m.userId || m.kind === 'system') continue;
      uidByNick.delete(m.nickname);
      uidByNick.set(m.nickname, m.userId);
    }
    while (uidByNick.size > 500) uidByNick.delete(uidByNick.keys().next().value);
  });
  // 로컬 음소거(/mute) — 붙이기 전에 거른다(ChatPanel.append). 시간이 지나면 다시 보인다.
  panel.localHidden = (m) => {
    if (!muted.size || !m.nickname) return false;
    const until = muted.get(m.nickname);
    if (until == null) return false;
    if (Date.now() > until) { muted.delete(m.nickname); return false; }
    return true;
  };

  // 연결이 바뀌면 통계·후원 목록 초기화(멀티라이브 멀티채팅이 채우는 동안의 목록은 패인 선택이 바뀌어도 둔다)
  const origConnect = panel.connect.bind(panel);
  panel.connect = async (...args) => {
    // [73차] 같은 방 다시 붙기(잠자기에서 깸·다시 연결·로그인 바뀜·식별 재시도)는 통계·후원 목록을 그대로 둔다 — connect() 가
    //   모아 둔 것을 지키는 규칙(27차)과 같은 판정. 예전엔 두 시간 모은 후원 목록·순위가 깰 때마다 최근 기록 몇 줄로 줄었다.
    const [chatChannelId, channelId] = args;
    const same = panel.active && Boolean(panel.chatChannelId) && panel.channelId === channelId && panel.chatChannelId === chatChannelId;
    if (same) return origConnect(...args);
    stats.recent = []; stats.total = 0; stats.users.clear(); stats.dropped.clear(); stats.droppedLost = 0; stats.donations = 0; stats.cheese = 0; stats.subs = 0; stats.since = Date.now();
    stats.emotes.clear(); stats.words.clear(); stats.emoteUrls.clear(); stats.perMin = [];
    // 열린 통계(같은 방 다시 붙기는 모음 칸을 닫지 않는다)는 비운 값으로 다시 그린다 — 예전엔 초기화 전 값이 남았다(40차).
    if (statsOpen()) showStats();
    // 만료된 /mute 도 이때 덜어 낸다(40차) — 예전엔 같은 닉네임이 다시 말할 때만 지웠다.
    const at = Date.now();
    for (const [nick, until] of muted) if (at > until) muted.delete(nick);
    if (!donations.external) donations.reset();
    return origConnect(...args);
  };

  // ── 명령어 (CHT-07) ──
  panel.sendHooks.push((text) => {
    const parsed = parseCommand(text);
    if (!parsed) return false;
    const [cmd, args] = parsed;
    const p = chatPrefs();
    // 화면에 보이는 모든 채팅 목록에서 찾는다 — 멀티라이브 통합·칸 목록, 멀티채팅 통합 목록의 다른 채널 줄도(아이디는 채널과 상관없이
    // 같은 사람). 예전엔 숨은 패널 목록만 봐, 화면에 보이는 사람도 '찾지 못했습니다'였다.
    const nickToUid = (nick) => document.querySelector(`.chat-line[data-nick="${CSS.escape(nick)}"][data-uid]`)?.dataset.uid || uidByNick.get(nick);
    switch (cmd) {
      case '/clear': panel.clear(true); return true;
      case '/export': exportChat(); return true;
      case '/stats': showStats(); return true;
      case '/tts': updateChatPrefs({ ttsEnabled: !p.ttsEnabled }); toast(!p.ttsEnabled ? '후원 읽어 주기를 켰습니다' : '후원 읽어 주기를 껐습니다', 1500); return true;
      case '/filter':
        if (!args.length) { toast('사용법: /filter 단어'); return true; }
        updateChatPrefs({ blockedWords: [...new Set([...(p.blockedWords || []), args.join(' ')])], chatFilterEnabled: true });
        toast(`금지어 "${args.join(' ')}" 를 추가했습니다`, 1500);
        return true;
      case '/block': {
        const { nick } = commandNick(args);
        const uid = nick && nickToUid(nick);
        if (!uid) { toast('이 채팅에서 그 닉네임을 찾지 못했습니다'); return true; }
        panel.block(uid, nick);
        return true;
      }
      case '/unblock': {
        const { nick } = commandNick(args);
        if (!nick) { toast('사용법: /unblock 닉네임'); return true; }
        const names = p.blockedUserNames || {};
        const uid = Object.keys(names).find((k) => names[k] === nick) || nick;
        // 차단 목록에 없으면 풀었다고 하지 않는다(예전엔 없는 이름에도 '풀었습니다'라고 했다).
        if (!(p.blockedUsers || []).includes(uid)) { toast(`차단 목록에 ${nick} 님이 없습니다`, 1800); return true; }
        const next = { ...names };
        delete next[uid];
        updateChatPrefs({ blockedUsers: (p.blockedUsers || []).filter((x) => x !== uid), blockedUserNames: next });
        toast(`${nick} 님 차단을 풀었습니다`, 1500);
        return true;
      }
      case '/mute': {
        const { nick, seconds } = commandNick(args, { seconds: true });
        if (!nick) {
          // [73차] 인자 없이 — 지금 숨기고 있는 사람과 남은 시간을 알린다(예전엔 사용법만 보여 누가 언제까지 숨는지 알 길이 없었다)
          const at = Date.now();
          const live = [...muted].filter(([, until]) => until > at).map(([n, until]) => `${n} ${Math.ceil((until - at) / 1000)}초`);
          toast(live.length ? `숨기는 중: ${live.join(', ')} — /unmute 닉네임으로 풀기` : '숨긴 사람이 없습니다 — 사용법: /mute 닉네임 [초]', live.length ? 5000 : 2600);
          return true;
        }
        const sec = Math.min(86400, Math.max(10, seconds || 300));
        muted.set(nick, Date.now() + sec * 1000);
        // 패널 상자 안의 모든 목록 — 멀티라이브 멀티채팅의 통합·칸 목록도 이 상자 안에 있다(예전엔 숨은 패널 목록만 지웠다).
        // [80차] 올려 읽던 자리는 그대로(차단·금지어와 같은 removeLinesKeepingView) — 예전엔 el.remove() 만 해 WebKit 에서 튀었다
        removeLinesKeepingView([...panel.root.querySelectorAll(`.chat-line[data-nick="${CSS.escape(nick)}"]`)]);
        // 걷은 뒤 뒷정리(묶음 바로잡기·검색 수·멘션 모음·고른 줄) — 차단·금지어와 같은 길(ChatPanel.afterLinesRemoved).
        // 예전엔 줄만 지워 이름 없는 줄이 남의 묶음에 붙고, 멘션 모음·검색 수에 숨긴 사람이 남았다.
        panel.afterLinesRemoved?.({ nick });
        panel.onMute?.(nick);
        toast(`${nick} 님 메시지를 ${sec}초 동안 숨깁니다`, 2000);
        return true;
      }
      case '/unmute': {
        // 이 앱의 /mute(숨기기)를 푼다 — 예전엔 '방송 관리 명령'이라며 막아, 숨긴 사람을 최대 24시간 되돌릴 수 없었다.
        // 숨긴 적이 없으면 예전처럼 방송 관리 명령 안내.
        const { nick } = commandNick(args);
        if (nick && muted.delete(nick)) { toast(`${nick} 님 메시지를 다시 보입니다`, 1500); return true; }
        toast(nick ? `숨긴 목록에 ${nick} 님이 없습니다 — 방송 관리 명령은 치지직 웹에서 해 주세요` : '사용법: /unmute 닉네임', 2000);
        return true;
      }
      case '/help':
        panel.system(`명령어: ${CHAT_COMMANDS.map(([c, d]) => `${c} — ${d}`).join(' · ')}`);
        return true;
      default:
        if (SERVER_ONLY.has(cmd)) { toast('방송 관리 명령은 치지직 웹에서 해 주세요 (앱은 아직 보내지 않습니다)'); return true; }
        // 명령처럼 생긴 모르는 이름(영문 2자 이상) — 예전엔 오타 낸 명령('/stat'·'/blokc 닉네임')이 채팅방에 공개로 올라갔다.
        // 보내지 않고 알린다(↑ 입력 기록으로 되불러 고칠 수 있다). '/ㅋㅋ'·'/1' 같은 글은 그대로 보낸다.
        if (/^\/[a-z][a-z-]{1,15}$/.test(cmd)) {
          const near = CHAT_COMMANDS.map(([u]) => u.split(' ')[0]).find((c) => c.startsWith(cmd.slice(0, 3)));
          toast(`모르는 명령입니다: ${cmd}${near ? ` — ${near} 를 찾으셨나요?` : ''} · /help 로 목록을 볼 수 있어요(↑ 로 다시 불러 고칠 수 있어요)`, 3200);
          return true;
        }
        return false;
    }
  });

  // ── 디자인 스타일 (CHT-13) · 배경 (CHT-15) ──
  const applyLook = () => {
    const p = chatPrefs();
    applyChatSkin(root, p);
    const bg = p.background && typeof p.background === 'object' ? p.background : {};
    const mode = BACKGROUNDS.some(([v]) => v === bg.mode) ? bg.mode : 'neutral';
    for (const [v] of BACKGROUNDS) root.classList.toggle(`bg-${v}`, v === mode);
    root.style.setProperty('--chat-bg-strength', String(Math.min(1, Math.max(0, Number(bg.strength ?? 0.5)))));
  };
  panel.cleanups.push(onChatPrefs(applyLook));
  // 읽어 주기를 끄면(설정·/tts) 읽던 것과 기다리던 문장도 멈춘다 — 예전엔 새 문장만 막아 최대 4문장을 더 읽었다.
  let ttsWasOn = Boolean(chatPrefs().ttsEnabled);
  panel.cleanups.push(onChatPrefs((p) => {
    const on = Boolean((p || chatPrefs()).ttsEnabled);
    if (ttsWasOn && !on && window.speechSynthesis) { speechSynthesis.cancel(); ttsQueued = 0; }
    ttsWasOn = on;
  })); // 패널을 버리면 구독도 — 닫힌 멀티채팅 패널이 DOM 째 남았다
  applyLook();
}
