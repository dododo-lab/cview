// 멀티채팅 — 통합 목록 그리기(줄·패널 안내 붙이기, 앞줄 자르기), /stats 트레이, 모두 지우기·다시 연결, 보낼 채널로 보내기.
// 예전엔 MultiChatPage(multichat.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 MultiChatPage 다 — multichat.js 가 `mixMethods(MultiChatPage, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { api } from './api.js';
import { esc, toast } from './dom.js';
import { chatFollower, trimFront, flushStarted } from './chat-follow.js';
import { lineMatches, lineSearchText, mergedItemsHtml, mergedAutoScroll } from './multichat-lines.js';
import { friendlyError } from './cards.js';
import { clearSentText } from './chat-shared.js';
import { highDonationLines, playHighDonations, stopHighDonation } from './chat-high-fx.js';
import { commandOnlyText, outgoingEmojis } from './chat-send.js';

export const mergedMethods = {
  /** @param {{ m: object, name: string, style: string, src: string }[]} items */
  appendMerged(items, later = false) {
    if (!items.length) return;
    const follower = chatFollower(this.mergedList, mergedAutoScroll);
    // 자동 스크롤을 끄면 통합 목록도 따라가지 않는다(감사 0144-C01) — 단일 채팅의 prefs.autoScroll && stuck 과 같다
    const follow = follower.stuck && follower.enabled();
    this.mergedList.querySelector(':scope > .empty')?.remove(); // 첫 메시지가 오면 "기다리는 중" 안내를 걷는다
    const before = this.mergedList.lastElementChild;
    const high = []; // 고액 후원 이펙트를 낼 줄(재생은 맨 끝)
    const html = mergedItemsHtml(items, before, follow ? high : null);
    if (!html) { if (!before) this.mergedList.innerHTML = '<div class="empty">새 메시지를 기다리는 중…</div>'; return; }
    this.mergedList.insertAdjacentHTML('beforeend', html);
    const highLines = high.length ? highDonationLines(this.mergedList, high) : high;
    // 검색 중이면 새로 붙은 줄만 거른다(예전엔 메시지 묶음마다 600줄 + 모든 패널을 다시 훑었다).
    const q = this.search.value.trim();
    // 지난 기록(재연결·입장)으로 붙은 줄은 '새 메시지'로 세지 않는다(40차, 단일 채팅과 같다)
    const old = follow ? new Set() : new Set(items.filter((it) => it.recent && it.m && it.m.id).map((it) => `${it.src}|${it.m.id}`));
    let added = 0;
    const solo = this.lines?.soloUid || '';
    // [55차 B] 바닥을 따라가며 검색도 없으면 새 줄을 훑지 않는다 — 센 수(added)는 따라가는 중에 쓰이지 않는다
    if (q || !follow) {
      for (let line = before ? before.nextElementSibling : this.mergedList.firstElementChild; line; line = line.nextElementSibling) {
        if (q) {
          const ok = lineMatches(lineSearchText(line), q);
          line.classList.toggle('search-hidden', !ok);
          line.classList.toggle('search-hit', ok);
          // [55차 B] 처음부터 검색에 가려 붙은 줄은 등장·무지개를 끝난 것으로 — 숨은 채라 끝 이벤트가 없어 검색을 지우면 한꺼번에 튀었다
          if (!ok) {
            line.classList.add('mo-in-done', 'mo-holo-done');
            // [82차] 올려 읽는 중 검색에 가려 붙은 새 줄 — 검색을 지우면 '새 메시지'에 더한다(searchClosedMerged, 단일 채팅 searchClosed 와 같다)
            if (!follow && this.lines && line.dataset.id && !(old.size && old.has(`${line.dataset.src}|${line.dataset.id}`)) && !(solo && line.dataset.uid !== solo)) {
              (this.lines.searchUnseen ??= new Set()).add(`${line.dataset.src}|${line.dataset.id}`);
            }
            continue;
          }
        }
        if (old.size && old.has(`${line.dataset.src}|${line.dataset.id}`)) continue;
        // [55차 B] 이 사람만 보는 중이면 그 사람 줄만 센다 — 예전엔 지난 기록 제외 수와 작성자 일치 수의 작은 값이라 둘을 함께 맞는 줄 수가 아니었다
        if (solo && line.dataset.uid !== solo) continue;
        added += 1;
      }
    }
    // 올려 읽는 중이면 '새 메시지 N개'(검색에 걸러 보이지 않는 줄은 빼고)
    this.lines?.afterAppend(added, follow);
    // 위로 올려 읽는 중이면 지운 높이만큼 당겨 보던 줄을 제자리에 — WebKit 은 스크롤 앵커링이 없다(chat-follow.js trimFront).
    // [55차 B] 앞줄을 잘랐으면 '이 사람 채팅만 보기' 수를 다시 — 잘린 일치 줄이 다음 메시지까지 수에 남았다
    if (trimFront(this.mergedList, 600, { keepView: !follow })) this.lines?.refreshSoloCount?.();
    if (q) this.queueSearchNote();
    if (follow) { if (later) this.snapLater = true; else follower.snap(); }
    if (highLines.length) playHighDonations(this.mergedList, highLines);
  },

  /** [82차] 검색을 지운 뒤 통합 목록 — 검색에 가려진 채 아래에 붙은 새 줄을 '새 메시지'에 더한다. 따라가거나 바닥이면 버린다. */
  searchClosedMerged() {
    const lines = this.lines;
    const set = lines?.searchUnseen;
    if (!lines || !set) return;
    lines.searchUnseen = null;
    const f = chatFollower(this.mergedList, mergedAutoScroll);
    const box = this.mergedList;
    if (!set.size || (f.stuck && f.enabled()) || box.offsetParent === null || box.scrollHeight - box.scrollTop - box.clientHeight < 40) return;
    let n = 0;
    for (const el of box.querySelectorAll(':scope > .chat-line[data-id]')) if (set.has(`${el.dataset.src}|${el.dataset.id}`)) n += 1;
    if (n) { lines.unread += n; lines.renderJump(); }
  },

  /** 패널 안내 한 줄을 통합 목록에 — 앞서 모아 둔 메시지 뒤에. */
  appendMergedSystem(c, text) {
    // 숨은 창·다른 화면이면 모아 둔 메시지 뒤에 넣어 두었다가 함께 붙인다(PR #209 리뷰 — 예전엔 숨은 창에서도 바로 그렸다).
    // 안내도 상한 안에서 센다(40차) — 예전엔 세지 않아 숨은 동안 안내가 상한 밖에 끝없이 쌓일 수 있었다.
    if (document.hidden || this.root.hidden) {
      (this.backlog ??= []).push([c, [], text]);
      this.backlogCount = (this.backlogCount || 0) + 1;
      this.trimBacklog();
      return;
    }
    // [55차 B] 모아 둔 메시지가 있으면 안내를 그 끝에 넣어 한 번에 붙인다 — 붙이기·바닥 맞추기·안내·바닥 맞추기로 두 번 쟀다
    if (this.backlog?.length) {
      this.backlog.push([c, [], text]);
      this.backlogCount = (this.backlogCount || 0) + 1;
      this.flushBacklog();
      return;
    }
    this.drawMergedSystem(c, text);
  },

  drawMergedSystem(c, text, later = false) {
    const follower = chatFollower(this.mergedList, mergedAutoScroll);
    const follow = follower.stuck && follower.enabled();
    this.mergedList.querySelector(':scope > .empty')?.remove();
    this.mergedList.insertAdjacentHTML('beforeend', `<div class="chat-line system merged-line" data-src="${esc(c.channelId)}" data-sys="${esc(text)}" style="--mc-color:${esc(c.color)}"><span class="sys-pill">${esc(c.name)} · ${esc(text)}</span></div>`);
    if (trimFront(this.mergedList, 600, { keepView: !follow })) this.lines?.refreshSoloCount?.(); // [55차 B]
    if (follow) { if (later) this.snapLater = true; else follower.snap(); }
  },

  /** 패널 트레이(/stats)는 숨은 패널 안이라 — 통합 상자에 같은 내용으로 띄운다. 바깥을 누르거나 Esc 면 닫는다. */
  showMergedTray(panel) {
    if (panel.tray.hidden) return;
    if (!this.mergedTray) {
      this.mergedTray = document.createElement('div');
      this.mergedTray.className = 'chat-tray mc-merged-tray';
      this.merged.append(this.mergedTray);
      document.addEventListener('pointerdown', (e) => {
        if (!this.mergedTray.hidden && !this.mergedTray.contains(e.target)) this.mergedTray.hidden = true;
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !this.mergedTray.hidden) {
          e.preventDefault();
          e.stopPropagation();
          this.mergedTray.hidden = true;
          this.mergedInput?.focus({ preventScroll: true });
        }
      });
    }
    this.mergedTray.innerHTML = panel.tray.innerHTML;
    panel.tray.hidden = true;
    this.mergedTray.hidden = false;
  },

  /** 모든 채널 채팅·대기열·통합 목록을 지운다(⇧⌘K·메뉴·통합 /clear). */
  clearAllByUser() {
    flushStarted(this, { ran: false });
    this.backlog = [];
    this.backlogCount = 0;
    this.backlogCut = false;
    this.backlogCutFrom = null;
    this.backlogUnread = 0;
    this.mergedHistory = [];
    for (const c of this.channels || []) c.panel?.clear(true);
    if (this.layout === 'merged' && this.mergedList) {
      stopHighDonation(this.mergedList);
      this.lines?.reset?.();
      this.mergedList.innerHTML = '<div class="empty">채팅을 지웠습니다</div>';
    }
    if (this.mergedTray) this.mergedTray.hidden = true;
  },

  /** 열린 모든 채널 채팅을 다시 연결한다(메뉴 '채팅 다시 연결'). */
  reconnectAll() {
    for (const c of this.channels || []) c.panel?.reconnect();
  },

  async sendMerged() {
    const input = this.mergedInput;
    const submitted = input.value;
    const text = submitted.trim();
    const entry = this.targetEntry();
    if (!text || input.disabled || this.pendingSend || !entry || !(entry.panel.canSendMessage || entry.panel.commandOnly)) return;
    // 슬래시 명령(/stats·/tts·/clear 등)은 패널 입력처럼 앱이 처리한다 — 예전엔 그대로 채팅방에 공개로 올라갔다.
    for (const fn of entry.panel.sendHooks) {
      if (fn(text)) {
        if (/^\/clear\b/i.test(text) && this.layout === 'merged') {
          this.clearAllByUser();
        }
        if (/^\/stats\b/i.test(text)) this.showMergedTray?.(entry.panel);
        // 처리한 명령도 ↑ 입력 기록에 — 단일 패널(chat.js)처럼(27차, 같은 줄 연속은 composer.remember 가 하나로 둔다)
        this.composer.remember(text);
        input.value = '';
        this.composer.renderCount();
        this.updateMergedInput();
        return;
      }
    }
    // [82차] 명령 전용 입력 — 일반 글은 보내지 않고 어느 채널인지와 까닭을 알린다(쓴 글은 남긴다)
    if (!entry.panel.canSendMessage) { toast(`${entry.name || '이 채널'}: ${commandOnlyText(entry.panel.sendBlockedWhy)}`); return; }
    const request = { entry, seq: entry.panel.connSeq, chatChannelId: entry.panel.chatChannelId };
    const hadFocus = document.activeElement === input;
    const current = () => this.pendingSend === request && this.targetEntry() === entry
      && entry.panel.connSeq === request.seq && entry.panel.active && !entry.panel.destroyed;
    this.pendingSend = request;
    this.updateMergedInput();
    try {
      await api.chatSend(text, entry.session, request.chatChannelId, outgoingEmojis(text, entry.panel));
      // [80차] 입력창은 채널이 함께 쓰는 하나다 — 그사이 보낼 채널을 바꿨어도(⌃Tab·칩·고르기) 보낸 글은 지운다. 예전엔 current() 가
      //   거짓이면 건너뛰어, 보낸 글이 남은 채 Enter 한 번에 새 채널로 또 나갔다. 같은 연결이 끊겼다 다시 붙은 경우만 둔다.
      if (this.pendingSend !== request && this.pendingSend) return;
      clearSentText(input, submitted);
      this.composer.remember(text);
    } catch (e) {
      // 그사이 채널을 바꿨어도 실패는 알린다(어느 채널인지 함께)
      if (this.pendingSend === request || !this.pendingSend) toast(current() ? friendlyError(e) : `${entry.name || '앞 채널'}로 보내지 못했습니다 — ${friendlyError(e)}`);
    }
    finally {
      if (current()) {
        this.pendingSend = null;
        this.updateMergedInput();
        this.composer.renderCount();
        if (hadFocus && !input.disabled) input.focus();
      }
    }
  },
};
