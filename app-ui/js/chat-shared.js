// 채팅 패널(chat.js)을 나눈 모듈들이 함께 쓰는 것 — 아이콘, 패널 목록(PANELS), 숨었다 돌아올 때 모아 둔 줄 그리기 순서,
// 줄 묶음 바로잡기, '이 사람만 보기' 띠, 줄 메뉴 열림 확인, 계측 표시. 예전엔 chat.js 최상위에 있던 것들이다(모듈 분할).
// 다른 채팅 모듈을 불러오지 않는다(순환 import 없음). 창 복귀(visibilitychange) 듣기도 여기서 건다 — chat.js 가 원래 불러오던
// 모듈을 모두 불러온 뒤에 이 모듈을 불러오므로 듣기를 거는 순서는 예전과 같다.
import { esc } from './dom.js';

export const ICON = {
  at: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5.5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="18.5" cy="12" r="1.8"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M15 3l6 6-3 1-4 4 1 5-2 2-4-5-5 5-1-1 5-5-5-4 2-2 5 1 4-4z"/></svg>',
  // 마우스 멈춤 알약(27차) — 멈춘 동안은 아래 화살표 대신 일시정지 모양
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5.5" width="3.6" height="13" rx="1.2"/><rect x="13.9" y="5.5" width="3.6" height="13" rx="1.2"/></svg>',
  history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 2.6-6.4L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};

// 표시 목록과 별개인 보조 기록도 상한을 둔다. 트레이는 최근 50개, 이모티콘 선택기는 최근 200개만 쓴다.
export const MENTION_LIMIT = 200;
// 빠른 채팅에서 마우스를 올리면 잠깐 멈춤(26차) — 초당 이만큼 넘게 오면, 목록 위에서 마우스를 움직이는 동안 바닥 따라가기를
// 멈춘다(누르려던 닉네임·답장 단추가 손 밑에서 밀려 올라갔다). 마우스를 치우거나 이만큼 가만히 두면 이어 간다.
export const HOVER_PAUSE_IDLE_MS = 2500;

/** hidden 을 바뀔 때만 쓴다 — 같은 값이라도 hidden=true 를 쓰면 속성을 다시 써서 스타일 무효화가 생긴다. */
export function setHidden(el, hide) {
  if (el.hidden !== hide) el.hidden = hide;
}

/** 모든 채팅 패널 — Rust 채팅 세션은 하나라 마지막으로 연결한 패널만 이벤트를 그린다. */
export const PANELS = new Set();

// 창이 다시 보이면 숨은 동안 모아 둔 줄을 바로 그린다(35차, flushLines) — 채팅이 조용해도 기다리지 않고, 첫 그리기 전에 붙인다.
// 숨은 화면 안의 목록([hidden] 조상)은 그대로 두었다가 그 목록이 보일 때(ResizeObserver) 그린다.
// [56차 2132-C01] 한 프레임에 모아 둔 줄을 그리는 패널은 하나 — 멀티채팅 그리드 8칸이 돌아오면 예전엔 복귀 콜백 하나에서 8칸의 변환·
//   삽입·앞줄 정리(높이 읽기·스크롤 쓰기)를 잇달아 했다. 첫 패널은 지금(첫 그리기 전), 나머지는 다음 프레임부터 하나씩 그린다.
//   총 작업량은 같고 순서도 같다. 창 복귀와 목록이 다시 보일 때(shownRo)가 같은 줄을 쓴다.
const resumeQ = new Set();
let resumeRaf = 0;
let resumeBusy = false; // 이 프레임에 이미 한 패널을 그렸다
const resumable = (p) => p.parkedLines && !p.destroyed && !document.hidden && !p.listHidden();
function resumeTick() {
  resumeRaf = 0;
  resumeBusy = false;
  for (const p of resumeQ) {
    resumeQ.delete(p);
    if (!resumable(p)) continue; // 그사이 그렸거나(새 줄이 함께 그림) 다시 숨었다 — 다시 보이면 다시 들어온다
    resumeBusy = true;
    p.flushLines();
    break;
  }
  if (resumeQ.size || resumeBusy) resumeRaf = requestAnimationFrame(resumeTick);
}
export function resumePanel(p) {
  if (!resumable(p)) return;
  if (!resumeBusy) { resumeBusy = true; p.flushLines(); } else resumeQ.add(p);
  if (!resumeRaf) resumeRaf = requestAnimationFrame(resumeTick);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    // [56차 1304-C03] 숨기 직전에 받아 아직 붙이지 않은 줄은 지금 모아 둔다(숨은 동안 받은 줄과 같다) — 예전엔 예약된 붙이기가
    //   숨은 동안 돌지 않으면 돌아온 뒤 '보일 때 받은 줄'로 그려져, 쌓인 후원 카드가 등장·무지개를 처음부터 돌았다.
    for (const p of PANELS) if (p.pendingLines?.length && !p.destroyed && !p.recentHold) p.flushLines();
    return;
  }
  resumeBusy = false; // 숨기 전 프레임의 표시가 멈춘 rAF 와 함께 남았을 수 있다 — 돌아온 첫 프레임은 새로 센다
  for (const panel of PANELS) resumePanel(panel);
});

/**
 * 줄을 지운 뒤 말풍선 묶음을 바로잡는다 — 예전엔 차단·금지어로 묶음의 첫 줄을 지우면, 이름 없는 다음 줄이 바로 위의 다른
 * 사람 줄에 붙어 그 사람 말처럼 보였고, 같은 사람의 다음 말도 그 줄에 이어 붙었다(lastGroup 이 지운 줄을 가리킴).
 * 앞 줄이 같은 사람·같은 분이 아니면 이어진 줄(cont)을 풀고, 뒤에 이어지는 줄이 없으면 시간 감춤(has-next)을 푼다.
 */
export function regroupLines(panel) {
  const list = panel.list;
  if (!list) return;
  // 말풍선(.msg)만 묶음이다 — groupKey 가 이벤트·공지를 묶지 않는 것과 같게. 예전엔 같은 사람·같은 분의 후원 카드도 열쇠가 같아,
  // 금지어로 그 뒤 첫 말풍선을 지우면 다음 말풍선이 이름 없이 카드 밑에 붙어 남았다.
  // [81차] 열쇠는 groupKey 와 같은 꼴(uid|에포크 분, 시각 data-ts) — 예전엔 'HH:MM' 글자라 panel.lastGroup(groupKey)과 늘 달라
  //   줄을 지울 때마다 같은 사람·같은 분의 다음 말이 새 묶음으로 갈렸고, 어제 같은 시각 줄과는 이어 묶였다(40차에 groupKey 만 고침).
  const key = (el) => {
    if (!el || !el.classList.contains('msg') || !el.dataset.uid) return null;
    const t = el.querySelector('.chat-time');
    const ts = Number(t?.dataset.ts);
    return `${el.dataset.uid}|${Number.isFinite(ts) && ts > 0 ? Math.floor(ts / 60000) : (t?.textContent || '')}`;
  };
  for (const el of list.querySelectorAll(':scope > .chat-line.cont')) {
    const k = key(el);
    if (!k || key(el.previousElementSibling) !== k) el.classList.remove('cont');
  }
  for (const el of list.querySelectorAll(':scope > .chat-line.has-next')) {
    if (!el.nextElementSibling || !el.nextElementSibling.classList.contains('cont')) el.classList.remove('has-next');
  }
  // 다음 메시지는 지금 마지막 줄과만 묶는다(지운 줄이 마지막이었으면 새 묶음).
  const last = list.lastElementChild;
  if (key(last) !== panel.lastGroup) panel.lastGroup = null;
  if (panel.soloUid) renderSoloCount(panel.soloBar, list);
  // 지운 줄 뒤처리(27차) — 검색 중이면 'N개'·빈 안내를 다시 세고(예전엔 차단·금지어로 걷은 줄까지 센 채 남았다), 키보드로 고른 줄이
  // 지워졌으면 고르기를 푼다(aria-activedescendant 가 사라진 줄을 가리켜 화면 읽기가 고른 줄을 잃었다).
  if (panel.searchQuery) panel.refreshSearch?.();
  const cur = list.getAttribute('aria-activedescendant');
  if (cur && !document.getElementById(cur)) panel.clearLineSelection?.();
}

/** '이 사람 채팅만 보기' 띠 — 이름은 넘치면 줄이고, 이 화면에 남은 그 사람 메시지 수(26차)는 늘 보이게 따로 둔다. */
export function soloBarHtml(nick) {
  return `<span class="solo-body"><b>${esc(nick)}</b> 님 채팅만 보는 중</span><span class="solo-count" title="이 화면에 남은 이 사람의 메시지"></span><button class="link-btn" data-solo-off>모두 보기</button>`;
}

/** 띠의 메시지 수를 맞춘다 — 걸러 보이는 줄(.solo-match)을 센다. 줄이 붙거나 상한으로 지워질 때 부른다. */
export function renderSoloCount(bar, list) {
  const el = bar && bar.querySelector('.solo-count');
  if (!el) return;
  const n = list.querySelectorAll('.chat-line.solo-match').length;
  const text = `${n > 999 ? '999+' : n}개`;
  if (el.textContent !== text) el.textContent = text;
}

/** 줄 메뉴·닉네임 말풍선이 열려 있나 — 마우스 멈춤은 그동안 풀지 않는다. */
export function lineMenuOpen() {
  // 닫히는 중인 복제(퇴장 모션)는 열린 것으로 세지 않는다(감사 0258-js01)
  // [55차 B] 닫혀 숨은 말풍선 원본(지우기 전 한 틱)도 빼고 — 닫은 직후 재개 확인이 2.5초 더 미뤄졌다
  return Boolean(document.querySelector('.ctx-menu:not(.leaving):not(.exit-ghost), .user-pop:not(.exit-ghost):not([hidden])'));
}

/** [47차] 디버그 로그 전환 표본(perf-collector.js)의 marks — [표본 시작 기준 ms, 이름, 걸린 ms]. 표본이 없으면 아무것도 안 한다. */
export function perfMark(name, ms = null) {
  const p = globalThis.__cviewPerf;
  if (p && p.marks && p.marks.length < 48) p.marks.push([Math.round(performance.now() - p.markStart), name, ms == null ? null : Math.round(ms * 10) / 10]);
}

/**
 * [79차] 보내기가 끝난 뒤 입력창에서 보낸 글만 지운다 — 보내는 동안에도 입력창은 켜 두어(예전엔 꺼져 그사이 친 글자·한글 조합이
 * 버려졌다) 이어 친 글은 남긴다. 보낸 글이 앞에 그대로 있으면 그 부분만, 사용자가 고쳤으면 손대지 않는다.
 */
export function clearSentText(input, submitted) {
  const v = input.value;
  if (v === submitted) input.value = '';
  else if (submitted && v.startsWith(submitted)) input.value = v.slice(submitted.length).replace(/^\s+/, '');
}

/**
 * [80차] 검색어가 글에 맞는가 — 띄어 쓴 낱말이 모두 들어 있으면 맞다(순서 무관). 예전엔 검색어 전체를 한 덩어리로 찾아
 * '경품 추첨'으로 '추첨 경품'·'경품 언제 추첨' 을 찾지 못했다. 한 낱말이면 예전과 같다. 대소문자 무시. 순수 함수.
 */
export function matchesQuery(text, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const hay = String(text || '').toLowerCase();
  if (!/\s/.test(q)) return hay.includes(q);
  return q.split(/\s+/).every((w) => hay.includes(w));
}

/**
 * [81차] 검색에 맞은 줄 안에서 맞은 글자만 <mark class="q-mark"> 로 감싼다(닉네임·본문). 예전엔 줄 전체 배경만 칠해
 *   긴 메시지에서 어디가 맞았는지 다시 읽어야 했다. 글 노드만 나누므로 textContent·복사·검색 대상은 그대로다.
 *   q 가 비었거나 맞은 곳이 없으면 감싼 것을 푼다. 이미 같은 검색어로 감쌌으면(data-q) 건너뛴다.
 */
export function markQueryTerms(line, query) {
  const q = String(query || '').trim().toLowerCase();
  // 본문을 다시 그린 줄(관리자 삭제 blind)은 표시만 남고 mark 가 없다 — 그때는 새로 감싼다
  if (q && line.dataset.q === q && line.querySelector('mark.q-mark')) return;
  if (line.dataset.q) unmarkQueryTerms(line);
  if (!q) return;
  const words = [...new Set(q.split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  let any = false;
  for (const host of line.querySelectorAll(':scope .nick, :scope .text, :scope .ev-body')) {
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue && !n.parentElement?.closest('.q-mark')) nodes.push(n);
    for (const node of nodes) {
      const s = node.nodeValue;
      const low = s.toLowerCase();
      // 겹치지 않는 맞은 구간들(긴 낱말 먼저)
      const spans = [];
      for (const w of words) {
        for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + w.length)) {
          if (!spans.some(([a, b]) => i < b && i + w.length > a)) spans.push([i, i + w.length]);
        }
      }
      if (!spans.length) continue;
      spans.sort((x, y) => x[0] - y[0]);
      const frag = document.createDocumentFragment();
      let at = 0;
      for (const [a, b] of spans) {
        if (a > at) frag.append(s.slice(at, a));
        const m = document.createElement('mark');
        m.className = 'q-mark';
        m.textContent = s.slice(a, b);
        frag.append(m);
        at = b;
      }
      if (at < s.length) frag.append(s.slice(at));
      node.replaceWith(frag);
      any = true;
    }
  }
  if (any) line.dataset.q = q;
}

/** markQueryTerms 로 감싼 것을 풀어 원래 글 노드로 되돌린다. */
export function unmarkQueryTerms(line) {
  if (!line.dataset.q) return;
  delete line.dataset.q;
  const parents = new Set();
  for (const m of line.querySelectorAll('mark.q-mark')) { parents.add(m.parentNode); m.replaceWith(m.textContent); }
  for (const p of parents) p?.normalize();
}
