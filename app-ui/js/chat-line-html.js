// 채팅 한 줄 HTML 과 그 도우미(순수 함수) — 단일 채팅(ChatPanel)과 멀티채팅 통합 목록이 함께 쓴다.
// 예전엔 chat.js 최상위에 있던 것들이다(모듈 분할). chat.js 가 예전 이름 그대로 다시 내보낸다.
import { esc, safeUrl, imageSrc, renderContent, emojiUrl } from './dom.js';
import { eventCardHtml, eventClasses, EVENT_ICONS } from './donations.js';
import { nickColorClass } from './nick-color.js';
import { avatarHtml } from './chat-avatar.js';
import { motionReduced } from './motion.js';
import { chatPrefs, mentionsMe, matchesKeyword, getMyNickname } from './chat-prefs.js';

// 닉네임 색을 바꾸는 역할만 클래스로 붙인다. 역할 문자열을 그대로 클래스로 쓰면 일반 시청자
// `viewer` 가 시청 화면 섹션의 `.viewer`(position:absolute; inset:0) 와 겹쳐 닉네임이 창 전체를 덮는다.
const ROLE_CLASSES = new Set(['streamer', 'manager', 'channelManager']);

function roleClass(role) {
  return ROLE_CLASSES.has(role) ? ` ${role}` : '';
}

/** 이 줄이 멘션 모음에 드는가(나를 부름·강조 낱말) — append 가 모음에 넣는 기준과 같다. 순수 함수. */
export function isMentionLine(m, prefs) {
  if (!m || m.kind === 'system') return false;
  return Boolean((prefs.highlightMentions && mentionsMe(m)) || matchesKeyword(m, prefs.highlightWords));
}

// [55차 B] 마지막으로 만든 분의 'HH:MM' — 같은 분의 줄이 이어지면(복귀 때 수백 줄) 줄마다 Date 를 만들지 않는다(시간대 차는 분 단위다)
let timeMin = NaN;
let timeStr = '';
export function timeText(ms) {
  if (!ms) return '';
  const t = Number(ms);
  const min = Number.isFinite(t) ? Math.floor(t / 60000) : NaN;
  if (min === timeMin) return timeStr;
  const d = new Date(ms);
  const out = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (!Number.isNaN(min)) { timeMin = min; timeStr = out; }
  return out;
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
/**
 * 시각 풍선 도움말(26차) — 줄에는 'HH:MM'만 있어 지난 기록(입장 때 받은 어제 채팅)·오래 켜 둔 목록에서 언제 말인지,
 * 몇 분 전인지 알 수 없었다. 날짜·초와 지금부터 얼마 전인지를 쓴다. 올릴 때마다 다시 재므로 'N분 전'이 늘 맞다. 순수 함수.
 */
export function fullTimeText(ms, now = Date.now()) {
  const t = Number(ms);
  if (!t || !Number.isFinite(t)) return '';
  const d = new Date(t);
  const h = d.getHours();
  const pad = (v) => String(v).padStart(2, '0');
  const clock = `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const date = `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${WEEKDAYS[d.getDay()]})`;
  const diff = Math.max(0, now - t);
  const min = Math.floor(diff / 60000);
  const ago = min < 1 ? '방금' : min < 60 ? `${min}분 전` : min < 1440 ? `${Math.floor(min / 60)}시간${min % 60 ? ` ${min % 60}분` : ''} 전` : `${Math.floor(min / 1440)}일 전`;
  return `${date} ${clock} · ${ago}`;
}

/** 채팅 목록의 시각에 올리면 풍선 도움말을 그때 채운다 — 줄마다 미리 만들지 않는다(붐비는 채팅의 줄 비용). */
export function installTimeTips(list) {
  if (!list || list.dataset.timeTips) return;
  list.dataset.timeTips = '1';
  list.addEventListener('pointerover', (e) => {
    const el = e.target.closest?.('.chat-time[data-ts]');
    if (el && list.contains(el)) el.title = fullTimeText(el.dataset.ts);
  });
}

/** 이모티콘만 있는 메시지인가 — 말풍선 없이 크게 그린다(카카오톡의 이모티콘처럼). 순수 함수. */
export function isEmoteOnly(content, emojis) {
  // 이모티콘 자리표시({:이름:})가 없으면 볼 것도 없다 — 대부분의 메시지(정규식 바꾸기를 건너뛴다)
  if (!String(content ?? '').includes('{:')) return false;
  const map = emojis || {};
  let found = false;
  const rest = String(content ?? '').replace(/\{:([^{}:]+):\}/g, (all, key) => { if (Object.hasOwn(map, key) && emojiUrl(map[key])) { found = true; return ''; } return all; });
  return found && !rest.trim();
}

/**
 * 말풍선 묶음 열쇠 — 같은 사람이 같은 분에 보낸 일반 메시지는 한 묶음(카카오톡처럼 프로필·이름은 첫 줄에만,
 * 시간은 마지막 줄에만). 시스템·공지·후원 같은 이벤트는 묶지 않는다(null). 순수 함수.
 */
export function groupKey(m) {
  if (!m || m.kind === 'system' || m.kind === 'notice' || !m.userId || eventClasses(m).length) return null;
  // 분 번호(에포크 분)로 — 'HH:MM' 글자는 날짜가 없어 어제 같은 시각의 지난 기록과 이어 묶였고, 줄마다 Date 를 한 번 더 만들었다(40차).
  const t = Number(m.timestamp);
  return `${m.userId}|${Number.isFinite(t) && t > 0 ? Math.floor(t / 60000) : timeText(m.timestamp)}`;
}

/**
 * 배지 그림 HTML — 같은 배지(구독·역할)가 줄마다 되풀이되니 주소별로 기억한다(33차). 예전엔 배지마다 safeUrl·imageSrc(URL 해석)·
 * esc 를 다시 돌렸다(2만 줄: 배지 부분 4.5µs/줄). 'static' 주소 변환은 설정·창 크기와 관계없다(dom.js sizedForBox).
 */
const BADGE_HTML = new Map();
const BADGE_HTML_MAX = 256;
function badgeImg(u) {
  let html = BADGE_HTML.get(u);
  if (html !== undefined) return html;
  const url = safeUrl(u);
  html = url ? `<img decoding="async" class="badge" src="${esc(imageSrc(url, 'static'))}" alt="" referrerpolicy="no-referrer">` : '';
  if (BADGE_HTML.size >= BADGE_HTML_MAX) BADGE_HTML.delete(BADGE_HTML.keys().next().value);
  BADGE_HTML.set(u, html);
  return html;
}

/**
 * [56차 2058-C05] 줄을 만들지 않고 얻는 검색 조각 — 그린 줄의 검색(chat-actions lineMatches·multichat lineSearchText)과 같은 기준:
 * 닉네임(data-nick), 본문 글자(.text·.ev-body — 그림이 된 이모티콘은 빠지고, 이모티콘을 끄면 ':이름:'), 그림이 된 이모티콘 이름(alt).
 * 후원·구독 카드는 본문이 공백뿐이면 본문 칸이 없다. 그려지지 못하고 버린 줄의 '새 메시지' 수를 셀 때 쓴다.
 */
export function messageSearchParts(m, prefs = chatPrefs()) {
  const s = String(m.content ?? '');
  const alts = [];
  let body = s;
  if (s.includes('{:')) {
    const map = m.emojis || {};
    body = s.replace(/\{:([^{}:]+):\}/g, (all, k) => {
      if (!(Object.hasOwn(map, k) && emojiUrl(map[k]))) return all;
      if (prefs.emoticonEnabled) { alts.push(k); return ''; }
      return `:${k}:`;
    });
  }
  if (eventClasses(m).length && !s.trim()) body = '';
  return { nick: m.nickname || '', body, alts };
}

/** 본문 HTML — 이모티콘 자리표시가 없으면 renderContent(나누기·합치기) 대신 바로 이스케이프한다(같은 결과). */
function contentHtml(m, prefs) {
  const s = String(m.content ?? '');
  return s.includes('{:') ? renderContent(s, m.emojis, prefs.emoticonEnabled) : esc(s);
}

/**
 * 채팅 한 줄 — 단일 채팅(ChatPanel)과 멀티채팅 통합 목록(multichat.js mergedLinesHtml)이 함께 쓴다.
 * @param {{ cont?: boolean, next?: boolean, enter?: boolean, enterOwn?: boolean, merged?: boolean, tag?: string, src?: string, style?: string, g?: string, avatars?: string, quiet?: boolean }} [grp]
 *   cont — 앞 줄과 같은 묶음, next — 다음 줄도 같은 묶음, quiet — 등장 모션 없이(숨은 창에서 붙인 줄).
 *   enter — 말풍선 줄의 등장 모션(한산한 채팅), enterOwn — 내 말일 때만 등장 모션.
 *   통합 목록만: merged — 통합 줄(.merged-line), tag — 출처(채널) 태그 HTML(이미 이스케이프됨), src — 관리자 삭제(blinded)를 찾을 출처 키(data-src),
 *   style — 줄의 색 변수(--mc-color 등), g — 다음 묶음과 이어 볼 묶음 열쇠(data-g), avatars — 아바타 모드(없으면 설정값).
 */
export function lineHtml(m, prefs, grp = {}) {
  const badges = (m.badges || []).map(badgeImg).join('');
  const style = m.titleColor && /^#[0-9a-f]{3,8}$/i.test(m.titleColor) ? ` style="color:${m.titleColor}"` : '';
  if (m.kind === 'system') {
    return `<div class="chat-line system" data-id="${esc(m.id)}"><span class="sys-pill">${esc(m.content)}</span></div>`;
  }
  const classes = ['chat-line'];
  const tag = grp.tag || '';
  if (grp.merged || grp.src) classes.push('merged-line');
  // quiet — 창이 숨은 동안 붙인 줄. 등장 모션(카드 튀어나옴·멘션 페이드)을 처음부터 끝난 것으로 둔다: 다시 보일 때 그동안 쌓인
  // 카드·멘션 수십 줄이 한꺼번에 튀어나왔다(motion.css .mo-in-done).
  // 후원 무지개(don-holo)도 끝난 것으로 — 가림에서 돌아오면 6단계 카드 무지개가 한꺼번에 다시 돌았다(감사 0211-C02)
  if (grp.quiet) classes.push('mo-in-done', 'mo-holo-done');
  if (m.isBlinded) classes.push('blinded');
  if (m.kind === 'notice') classes.push('notice-line');
  if (prefs.highlightMentions && mentionsMe(m)) classes.push('mention');
  else if (matchesKeyword(m, prefs.highlightWords)) classes.push('mention', 'keyword');
  if ((prefs.highlightedUsers || []).includes(m.userId)) classes.push('highlighted');
  // data-ts — 풍선 도움말(installTimeTips)이 올릴 때 날짜·'N분 전'을 만든다
  const ts = Number(m.timestamp) || 0;
  const time = `<time class="chat-time"${ts ? ` data-ts="${ts}"` : ''}>${esc(timeText(m.timestamp))}</time>`;
  const isMe = Boolean(getMyNickname()) && m.nickname === getMyNickname();
  const nick = `<span class="nick${roleClass(m.role)}${nickColorClass(m.nickname, m.role, isMe)}"${style}>${esc(m.nickname || '익명')}</span>`;
  let data = `data-id="${esc(m.id)}" data-uid="${esc(m.userId || '')}" data-nick="${esc(m.nickname || '')}" data-role="${esc(m.role || '')}"`;
  if (grp.src) data += ` data-src="${esc(grp.src)}"`;
  // [56차 2004-R02] 줄이 온 채팅방 — 같은 패인 키로 방을 바꾸면 새 방의 가림이 옛 방의 같은 ID 줄까지 가렸다(ml-multichat applyBlind)
  if (grp.cc) data += ` data-cc="${esc(grp.cc)}"`;
  if (grp.g) data += ` data-g="${esc(grp.g)}"`;
  if (grp.style) data += ` style="${esc(grp.style)}"`;
  const evClasses = eventClasses(m);
  if (evClasses.length) {
    classes.push(...evClasses);
    // [55차 B] 모션 절약·줄이기 중에 그린 6단계 카드는 무지개를 끝난 것으로 — 설정을 되돌리면 지난 카드가 다시 돌았다
    if (!grp.quiet && m && evClasses.includes('ev-lv-6') && motionReduced()) classes.push('mo-holo-done');
    const body = m.content && m.content.trim() ? contentHtml(m, prefs) : '';
    // [78차] 후원·구독 카드도 멘션·키워드면 보낸 사람 옆에 같은 표지 — 예전엔 일반 줄 강조(초록 막대·바탕·왼쪽 8px)만 카드 줄에 걸려
    //   카드가 밀리고 왜 칠해졌는지 알 수 없었다. 표지는 강조된 카드에만 붙는다(대부분의 카드는 문자열 하나 덜 붙인다).
    const evTag = classes.includes('keyword') ? '<span class="msg-mention">키워드</span>'
      : classes.includes('mention') ? '<span class="msg-mention">나를 언급</span>' : '';
    return `<div class="${classes.join(' ')}" ${data}>${eventCardHtml(m, { tag, time, badges: badges ? `<span class="badges">${badges}</span>` : '', nick: evTag ? nick + evTag : nick, content: body })}</div>`;
  }
  // [56차 1726-C01] 본문은 이벤트 카드가 아닐 때만 한 번 만든다(카드는 위에서 따로 만든다)
  const bodyHtml = contentHtml(m, prefs);
  const text = `<span class="text">${bodyHtml}</span>`;
  if (m.kind === 'notice') {
    return `<div class="${classes.join(' ')}" ${data}><span class="notice-icon">${EVENT_ICONS.megaphone}</span><div class="notice-body"><div class="notice-from">${tag}${nick}<span class="notice-tag">공지</span>${time}</div>${text}</div></div>`;
  }
  // 말풍선 구조 — 아바타 · [머리(배지·닉네임) / 줄(말풍선 + 시간)]. 묶음의 이어진 줄은 CSS 가 아바타·머리를 감춘다.
  const me = getMyNickname();
  if (me && m.nickname === me) classes.push('own');
  classes.push('msg');
  if (grp.cont) classes.push('cont');
  if (grp.next) classes.push('has-next');
  // [채팅 고도화] 등장 모션 — 한산한 채팅의 새 줄(enter), 붐벼도 내가 보낸 줄(enterOwn)은 살짝 떠오른다(motion.css .chat-line.enter).
  //   멘션·키워드 줄은 제 페이드가 있어 빼고, 숨은 창에서 붙인 줄(quiet)은 부르는 쪽이 넘기지 않는다.
  if ((grp.enter || (grp.enterOwn && classes.includes('own'))) && !classes.includes('mention')) classes.push('enter');
  // [56차 1726-C01] 이모티콘만 있는 줄 — 방금 만든 본문에서 본다(이모티콘 그림 말고는 공백뿐). 예전엔 isEmoteOnly 가 같은 자리표시를
  //   다시 훑고 주소 검사(emojiUrl)를 또 해 이모티콘 두 개 줄 300줄 복귀에 1,200번 돌았다. 그림이 되지 않은 자리표시는 글자로 남아
  //   그대로 이모티콘 줄이 아니다(renderContent 와 같은 기준). 이모티콘을 끄면 그림이 없어 늘 아니다.
  if (prefs.emoticonEnabled !== false && bodyHtml.includes('<img') && !bodyHtml.replace(/<img[^>]*>/g, '').trim()) classes.push('emote-only');
  const mentionTag = classes.includes('keyword') ? '<span class="msg-mention">키워드</span>'
    : classes.includes('mention') ? '<span class="msg-mention">나를 언급</span>' : '';
  // [56차 1204-C03] 묶음의 이어진 줄은 머리(이름 줄)가 숨어 표지까지 사라졌다 — 이어진 줄이면 표지를 말풍선 옆(시간 뒤)에 둔다.
  //   검색 중 머리가 다시 보여도 머리에는 없어 두 번 보이지 않는다.
  const headTag = grp.cont ? '' : mentionTag;
  const rowTag = grp.cont ? mentionTag : '';
  // 아바타 — 프로필 사진(찾으면) 또는 사용자 ID 로 정해지는 랜덤 아이콘(chat-avatar.js). 내 말은 CSS 가 감춘다.
  // [55차 B] 내 말은 만들지 않는다 — 감출 사진 태그를 만들고 사진 조회까지 대기열에 넣었다(app.css .own .chat-avatar 는 늘 숨김)
  const avatar = me && m.nickname === me ? '' : avatarHtml(m, grp.avatars || prefs.chatAvatars || 'photo');
  return `<div class="${classes.join(' ')}" ${data}>${avatar}<span class="msg-main"><span class="msg-head">${tag}<span class="badges">${badges}</span>${nick}${headTag}</span><span class="msg-row">${text}${time}${rowTag}</span></span></div>`;
}
