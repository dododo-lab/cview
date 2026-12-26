// 멀티채팅 — 통합(머지) 목록 줄 도우미(순수 함수에 가깝다): 검색 일치·검색할 줄 글, 줄 모양(촘촘·말풍선), 통합 줄 HTML, 관리자 삭제 가림,
// 통합 목록 자동 스크롤. 예전엔 multichat.js 에 있던 것이다(모듈 분할) — multichat.js 가 다시 내보내고 멀티라이브 멀티채팅도 거기서 쓴다.
import { esc } from './dom.js';
import { lineHtml, groupKey } from './chat.js';
import { chatPrefs, passesFilters, updateChatPrefs } from './chat-prefs.js';
import { chatFollower } from './chat-follow.js';
import { matchesQuery } from './chat-shared.js';
import { isHighDonation } from './chat-high-fx.js';

/** 검색어가 줄에 있는가(대소문자 무시, 띄어 쓴 낱말은 모두 — 80차 matchesQuery). 순수 함수. */
export function lineMatches(text, query) {
  return matchesQuery(text, query);
}

/** 검색할 줄 글 — 보이는 글자 + 이모티콘 이름(img alt). 예전엔 textContent 만 봐 이모티콘 이름으로 찾지 못했다. */
/** 통합 목록 자동 스크롤도 설정 '자동 스크롤'을 따른다 — 예전엔 따라가기를 만들 때 이 값을 주지 않아, 꺼 둬도 맨 아래로 뛰었다. */
const mergedAutoScroll = () => chatPrefs().autoScroll;
/** 통합 목록이 지금 바닥을 따라가는가 — 자동 스크롤을 끄면 늘 아니다(감사 0144-C01). */
const mergedFollowing = (list) => { const f = chatFollower(list, mergedAutoScroll); return f.stuck && f.enabled(); };

export function lineSearchText(line) {
  // 닉네임과 메시지 본문만 — 예전엔 줄 전체 글자(시각 HH:MM·채널 표시·'공지'·'나를 언급' 같은 꼬리표)를 봐서 '12' 를 찾으면 그 시각의
  // 모든 줄이, 채널 이름을 찾으면 그 채널의 모든 줄이 걸렸다(단일 채팅 검색 chat-actions lineMatches 와 같게).
  const body = line.querySelector('.text, .ev-body');
  // [79차] 통합 목록 안내 줄은 알약 글이 '채널명 · 안내'라 채널 이름으로 찾으면 그 채널의 안내가 모두 걸렸다 — 안내 글(data-sys)만 본다.
  const sys = line.classList.contains('system') ? (line.dataset.sys ?? line.textContent) : '';
  let text = `${line.dataset.nick || ''} ${body ? body.textContent : sys}`;
  for (const img of (body || line).querySelectorAll('img.emoji')) if (img.alt) text += ` ${img.alt}`;
  return text;
}

const BLIND_TEXT = '관리자에 의해 삭제된 메시지입니다.';

/**
 * 통합 목록의 줄 모양 — 'compact'(기본, 촘촘: 한 줄에 태그·닉네임·글) · 'bubble'(단일 채팅처럼 아바타·말풍선).
 * 통합 목록은 여러 채널이 한 줄씩 섞여 같은 사람의 묶음이 거의 생기지 않는다. 말풍선은 줄마다 이름 줄 + 말풍선 두 줄과
 * 아바타 자리를 써서 같은 높이에 보이는 메시지가 절반쯤으로 줄어든다(검사 MC05 가 잰다) — 그래서 기본은 촘촘하게 두고 고를 수 있게 한다.
 */
export function mergedChatStyle(p = chatPrefs()) {
  return p.mergedChatStyle === 'bubble' ? 'bubble' : 'compact';
}

/** 통합 목록 상자에 줄 모양을 입힌다(채팅 디자인 applyChatSkin 위에). */
export function applyMergedStyle(el, p = chatPrefs()) {
  el.classList.toggle('mc-compact', mergedChatStyle(p) === 'compact');
}

/** 줄 모양 바꾸기 — 설정(chat.mergedChatStyle)에 저장되어 멀티채팅·멀티라이브 통합 목록이 함께 바뀐다. */
export function setMergedChatStyle(style) {
  updateChatPrefs({ mergedChatStyle: style === 'bubble' ? 'bubble' : 'compact' });
}

/**
 * 통합(머지) 채팅 줄 여러 개 — 단일 채팅과 같은 줄 렌더러(chat.js lineHtml: 말풍선 묶음·아바타·이모티콘 단독 확대·
 * 줄 메뉴용 data-uid)에 출처 태그를 붙인다. 채팅 설정(차단·금지어·후원 필터·이모티콘)을 따른다.
 * @param {{ m: object, name?: string, style?: string, src?: string, hide?: (m: object) => boolean }[]} items 붙일 순서대로. name — 태그(없으면 태그 없음),
 *   style — 줄의 색 변수, src — 관리자 삭제(blinded)를 찾을 출처 키, hide — 참이면 그리지 않는다(출처 패널의 /mute).
 * @param {Element|null} [prev] 이 줄들이 붙을 목록의 지금 마지막 줄 — 같은 출처·같은 사람·같은 분이면 묶음을 잇는다
 *   (그 줄에 has-next 를 붙인다). 출처가 다르면 같은 사람이어도 묶지 않는다.
 * @param {{ m: any, src: string, back: number }[]|null} [high] 주면 고액 후원 이펙트를 낼 줄을 담는다(chat-high-fx.js highDonationLines).
 *   back — 그려질 줄 가운데 끝에서 몇 번째인가. 지난 기록·숨은 동안 받은 줄은 담지 않는다. 기록으로 다시 그릴 때는 넘기지 않는다.
 */
export function mergedItemsHtml(items, prev = null, high = null) {
  const prefs = chatPrefs();
  // hide — 출처 패널의 /mute(ChatPanel.localHidden). 예전엔 통합 목록이 보지 않아 숨긴 사람 글이 계속 붙었다.
  const shown = (items || []).filter(({ m, hide }) => m && m.kind !== 'system' && passesFilters(m, prefs) && !(hide && hide(m)));
  if (!shown.length) return '';
  if (high) {
    shown.forEach(({ m, src = '', quiet, recent }, i) => {
      if (!quiet && !recent && isHighDonation(m)) high.push({ m, src, back: shown.length - i });
    });
  }
  const keys = shown.map(({ m, src = '' }) => { const k = groupKey(m); return k ? `${src}|${k}` : ''; });
  const prevKey = (prev && prev.dataset && prev.dataset.g) || '';
  const cont = keys.map((k, i) => Boolean(k) && k === (i ? keys[i - 1] : prevKey));
  if (cont[0] && prev) prev.classList.add('has-next');
  // 촘촘이면 아바타는 사진을 찾지 않는 아이콘으로만 둔다(CSS 가 감춘다) — 말풍선으로 바꾸면 지난 줄에도 바로 보인다.
  const mode = prefs.chatAvatars === 'off' ? 'off' : (mergedChatStyle(prefs) === 'bubble' ? (prefs.chatAvatars || 'photo') : 'icon');
  // quiet — 숨은 동안 받았거나 지난 기록인 줄(42차 C-0115-04): 등장 모션을 처음부터 끝난 것으로(단일 채팅 flushLines 와 같다).
  // cc — 줄이 온 채팅방([56차 2004-R02] 멀티라이브 가림이 방까지 맞춘다)
  return shown.map(({ m, name, style = '', src = '', quiet = false, cc = '' }, i) => lineHtml(m, prefs, {
    merged: true, cont: cont[i], next: cont[i + 1], tag: name ? `<span class="mc-tag"${name.length > 8 ? ` title="${esc(name)}"` : ''}>${esc(name)}</span>` : '', src, style, g: keys[i], avatars: mode, quiet, cc,
  })).join('');
}

/** 한 채널의 메시지 묶음을 통합 줄로 — `mergedItemsHtml` 의 짧은 형태. 멀티라이브 멀티채팅도 쓴다. */
export function mergedLinesHtml(messages, { name, style, src = '', prev = null }) {
  return mergedItemsHtml((messages || []).map((m) => ({ m, name, style, src })), prev);
}

/**
 * 관리자 삭제(blinded) — 통합 줄의 글을 지운 글로 바꾼다(단일 채팅 ChatPanel.blind 와 같은 모양).
 * 예전엔 통합·멀티라이브 멀티채팅이 blinded 를 받지 않아 지워진 메시지가 그대로 남았다. 바꾼 줄 수를 돌려준다.
 */
export function blindMergedLines(lists, src, messageId, blindText, cc = '') {
  if (!messageId) return 0;
  let n = 0;
  const sel = `.merged-line[data-id="${CSS.escape(messageId)}"]${src ? `[data-src="${CSS.escape(src)}"]` : ''}`;
  for (const list of lists) {
    if (!list) continue;
    for (const line of list.querySelectorAll(sel)) {
      // [56차 2004-R02] 채팅방을 아는 줄은 방까지 맞춘다 — 같은 패인 키로 방을 바꾼 뒤 새 방의 가림이 옛 방의 같은 ID 줄을 가렸다
      if (cc && line.dataset.cc && line.dataset.cc !== cc) continue;
      line.classList.add('blinded');
      line.classList.remove('emote-only');
      const el = line.querySelector('.text, .ev-body');
      if (el) el.textContent = blindText || BLIND_TEXT;
      n += 1;
    }
  }
  return n;
}

export { mergedAutoScroll, mergedFollowing, BLIND_TEXT };
