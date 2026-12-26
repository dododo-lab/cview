// 멀티채팅 — 메시지 검색(MUL-03, ⌥⌘F): 다시 훑을지 판단·거르기·새 줄만 거르기·일치 수와 안내 줄.
// 예전엔 MultiChatPage(multichat.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 MultiChatPage 다 — multichat.js 가 `mixMethods(MultiChatPage, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { lineMatches, lineSearchText } from './multichat-lines.js';
import { chatFollower } from './chat-follow.js';
import { chatPrefs, passesFilters } from './chat-prefs.js';
import { markQueryTerms, unmarkQueryTerms } from './chat-shared.js';

/**
 * [79차] 숨은 탭 패널이 아직 그리지 않고 모아 둔 메시지(pendingLines·parkedLines) 가운데 검색어에 맞는 수 — 칩의 채널별 수가
 * 그린 줄만 세면 숨은 탭은 늘 0 이라 '다른 채널에 N개'를 알 수 없었다. 닉네임과 본문만 본다(lineSearchText 와 같게).
 */
function heldHits(panel, q) {
  let n = 0;
  // [80차] 그릴 때 걸러질 줄(차단·금지어·/mute)은 세지 않는다 — 예전엔 칩이 센 수와 탭을 열어 그린 일치 줄 수가 어긋났다
  const prefs = chatPrefs();
  const hidden = panel.localHidden;
  for (const src of [panel.pendingLines, panel.parkedLines]) {
    if (!src) continue;
    for (const m of src) {
      if (!m || m.kind === 'system' || !passesFilters(m, prefs) || (hidden && hidden(m))) continue;
      if (lineMatches(`${m.nickname || ''} ${m.content || ''}`, q)) n += 1;
    }
  }
  return n;
}

/** [80차] 검색을 바꾸기 전 이 목록에서 바뀐 뒤에도 보일 기준 줄(보이는 첫 줄 가운데) — 따라가는 중이면 null. */
function searchAnchor(box, q) {
  const f = chatFollower(box);
  if (f.stuck && f.enabled()) return null;
  const h = box.clientHeight;
  if (!h) return null;
  const top = box.getBoundingClientRect().top;
  for (let c = box.firstElementChild; c; c = c.nextElementSibling) {
    if (c.offsetParent === null) continue;
    const r = c.getBoundingClientRect();
    if (r.bottom <= top + 1) continue;
    if (r.top >= top + h) break;
    if (!q || !c.classList.contains('chat-line') || lineMatches(lineSearchText(c), q)) return { el: c, y: r.top }; // 화면에서의 자리
  }
  return null;
}

export const searchMethods = {
  // ── 검색 (MUL-03) ──
  /** 검색 표시가 달라질 조건 — 검색어·배치·채널 묶음(순서 포함). */
  searchSig() {
    return `${this.search.value.trim()}\n${this.layout}\n${this.channels.map((c) => c.channelId).join(',')}`;
  },

  applySearch() {
    this.searchAppliedSig = this.searchSig();
    const q = this.search.value.trim();
    const boxes = this.layout === 'merged' ? [this.mergedList] : this.channels.map((c) => c.panel.list);
    let hits = 0;
    // 기준 줄은 바꾸기 전에 한꺼번에 잰다(칸마다 재고 쓰면 칸 수만큼 레이아웃을 다시 했다)
    const held = boxes.map((box) => [box, box.offsetParent !== null ? searchAnchor(box, q) : null]);
    for (const c of this.channels) c.searchHits = 0;
    for (const box of boxes) {
      const owner = this.layout === 'merged' ? null : this.channels.find((c) => c.panel.list === box);
      // 검색어가 없으면 표시가 붙은 줄만 푼다(40차) — 예전엔 탭을 바꿀 때마다 모든 패널의 모든 줄을 읽고 두 번씩 토글했다
      if (!q) {
        for (const line of box.querySelectorAll('.chat-line.search-hidden, .chat-line.search-hit')) { line.classList.remove('search-hidden', 'search-hit'); unmarkQueryTerms(line); }
        continue;
      }
      for (const line of box.querySelectorAll('.chat-line')) {
        const ok = lineMatches(lineSearchText(line), q);
        line.classList.toggle('search-hidden', !ok);
        line.classList.toggle('search-hit', Boolean(q) && ok);
        if (ok) markQueryTerms(line, q); else unmarkQueryTerms(line);
        if (q && ok) { hits += 1; if (owner) owner.searchHits += 1; }
      }
    }
    if (q && this.layout !== 'merged') for (const c of this.channels) { const n = heldHits(c.panel, q); c.searchHits += n; hits += n; }
    this.renderChipHits?.(); // 칩의 채널별 일치 수(79차)
    this.search.title = q ? `일치 ${hits}개` : '메시지 검색';
    this.renderSearchNote(q, hits); // 안내 줄이 나타나거나 빠지면 칸이 그만큼 움직인다 — 자리 맞추기 전에
    // [80차] 올려 읽던 칸은 보던 줄을 화면의 그 자리에, 바닥을 따라가던 칸은 바닥에 — 예전엔 숨었던 줄이 한꺼번에 돌아와 보던 줄이
    //   밀리고(WebKit 은 스크롤 앵커링이 없다), 따라가던 칸은 다음 메시지가 올 때까지 중간을 보였다.
    for (const [box, anchor] of held) {
      if (anchor) {
        if (anchor.el.isConnected && anchor.el.offsetParent !== null) {
          const d = anchor.el.getBoundingClientRect().top - anchor.y;
          if (Math.abs(d) > 0.5) { box.scrollTop += d; chatFollower(box).hold(); }
        }
      } else if (box.offsetParent !== null) {
        const f = chatFollower(box);
        if (f.stuck && f.enabled()) f.snap();
      }
    }
    // [82차] 검색을 지웠으면 칸마다 검색에 가려졌던 새 줄을 '새 메시지'에 더한다(ChatPanel.searchClosed, 자리를 맞춘 뒤)
    if (!q) { for (const c of this.channels) c.panel.searchClosed?.(); this.searchClosedMerged?.(); }
  },

  /** 패널에 새로 붙은 끝의 n줄만 검색어로 거른다 — 검색 중에 온 메시지가 걸러지지 않고 섞였다. */
  filterTail(list, n) {
    const q = this.search.value.trim();
    let line = list.lastElementChild;
    for (let i = 0; i < n && line; line = line.previousElementSibling) {
      if (!line.classList.contains('chat-line')) continue;
      const ok = lineMatches(lineSearchText(line), q);
      line.classList.toggle('search-hidden', !ok);
      line.classList.toggle('search-hit', ok);
      if (ok) markQueryTerms(line, q); else unmarkQueryTerms(line);
      i += 1;
    }
    this.queueSearchNote();
  },

  /** 주어진 줄만 지금 검색어로 다시 거른다(차단 되돌리기로 되살린 줄). */
  refilterLines(lines) {
    const q = this.search.value.trim();
    for (const line of lines) {
      if (!line.classList?.contains('chat-line')) continue;
      const ok = !q || lineMatches(lineSearchText(line), q);
      line.classList.toggle('search-hidden', !ok);
      line.classList.toggle('search-hit', Boolean(q) && ok);
      if (q && ok) markQueryTerms(line, q); else unmarkQueryTerms(line);
    }
    if (q) this.queueSearchNote();
  },

  /** 새 메시지마다 세지 않고 한 프레임에 한 번 일치 수를 다시 센다. */
  queueSearchNote() {
    if (this.notePending) return;
    this.notePending = true;
    requestAnimationFrame(() => {
      this.notePending = false;
      const q = this.search.value.trim();
      let hits = 0;
      if (this.layout === 'merged') hits = this.mergedList.querySelectorAll('.chat-line.search-hit').length;
      else {
        // 채널마다 센다 — 칩의 채널별 일치 수(renderChipHits)와 '다른 채널에 N개' 안내에 쓴다(79차)
        for (const c of this.channels) { c.searchHits = q ? c.panel.list.querySelectorAll('.chat-line.search-hit').length + heldHits(c.panel, q) : 0; hits += c.searchHits; }
        this.renderChipHits?.();
      }
      this.search.title = q ? `일치 ${hits}개` : '메시지 검색';
      this.renderSearchNote(q, hits);
    });
  },

  /** 검색 중 상태 — 일치 수와 검색 지우기. 0건이면 "기다리는 중"이 아니라 결과 없음으로 알린다. */
  renderSearchNote(q, hits) {
    const show = Boolean(q) && this.channels.length > 0;
    this.searchNote.hidden = !show;
    this.root.classList.toggle('mc-searching', show);
    if (!show) { this.searchNote.innerHTML = ''; this.spokenQuery = ''; return; }
    this.searchNote.classList.toggle('none', hits === 0);
    // 안내 글만 바꾼다(40차) — 예전엔 새 채팅마다 '검색 지우기' 단추까지 통째로 새로 써, 그 단추의 초점이 사라졌다
    let span = this.searchNote.querySelector(':scope > span');
    if (!span || !this.searchNote.querySelector(':scope > [data-mc="clear-search"]')) {
      this.searchNote.innerHTML = '<span></span><button class="link-btn" data-mc="clear-search">검색 지우기</button>';
      span = this.searchNote.firstElementChild;
    }
    // [79차] 모든 채널이 끊겼으면 '새 메시지가 오면…'은 오지 않을 것을 기다리게 한다 — 검색 중에는 끊김 안내(.empty)가 숨으므로 여기서 말한다.
    const allDown = this.channels.every((x) => x.panel.stateName === 'failed' || x.panel.stateName === 'disconnected');
    // [79차] 검색어가 바뀐 때만 읽어 준다 — 예전엔 맞는 새 메시지가 올 때마다 '일치 N개'가 바뀌어 role=status 가 계속 읽었다.
    const live = q !== this.spokenQuery ? 'polite' : 'off';
    this.spokenQuery = q;
    if (this.searchNote.getAttribute('aria-live') !== live) this.searchNote.setAttribute('aria-live', live);
    // 탭 보기에서 지금 탭에는 없고 다른 탭에만 있으면 그렇게 말한다(칩에 채널별 수가 뜬다, 79차)
    const here = this.layout === 'tabs' ? (this.channels.find((c) => c.channelId === this.active)?.searchHits ?? hits) : hits;
    const text = hits && !here ? `"${q}" — 이 채널에는 없고 다른 채널에 ${hits}개 · 위 칩의 수를 보고 골라 보세요`
      : hits ? `"${q}" 일치 ${hits}개`
      : allDown ? `"${q}"와 일치하는 메시지가 없습니다 · 모든 채널의 채팅 연결이 끊겼습니다`
        : `"${q}"와 일치하는 메시지가 없습니다 · 새 메시지가 오면 여기에 걸러 보입니다`;
    if (span.textContent !== text) span.textContent = text;
  },
};
