// 멀티채팅 — 통합 채팅(MUL-02) 받기: 세션 이벤트(메시지·관리자 삭제), 보이지 않는 동안 모아 두는 대기열(상한·넘친 줄 세기), 돌아와 한 번에 붙이기.
// 예전엔 MultiChatPage(multichat.js) 안에 있던 메서드 묶음이다(모듈 분할).
//   `this` 는 MultiChatPage 다 — multichat.js 가 `mixMethods(MultiChatPage, …)` 로 클래스 프로토타입에 다시 붙인다(mixin.js). 동작은 그대로다.
import { countSessionConsumed } from './api.js';
import { messageSearchParts } from './chat.js';
import { chatPrefs, passesFilters } from './chat-prefs.js';
import { chatFollower, scheduleChatFlush, flushStarted } from './chat-follow.js';
import { lineMatches, lineSearchText, blindMergedLines, mergedAutoScroll, mergedFollowing, BLIND_TEXT } from './multichat-lines.js';

/** 보이지 않는 동안 모아 둘 통합 채팅 메시지 수 — 다시 보면 한 번에 붙인다(그 사이 공백이 생기지 않게). */
const MERGED_BACKLOG = 600;
/** 돌아와 한 번에 붙일 때 바닥을 따라가는 통합 목록에 그릴 줄 상한(42차 C-0115-01, 단일 채팅 PARKED_DRAW_MAX 와 같은 생각). */
const MERGED_BURST_MAX = 100;
/** 통합 대기열 한 항목이 상한에서 차지하는 줄 수 — 패널 안내는 한 줄. */
const entrySize = ([, msgs, notice]) => (notice != null ? 1 : msgs.length);
/** [54차 B] 줄 거르기 설정의 지문 — 대기열이 넘친 뒤 복귀 전에 바꿨는지 본다(flushBacklog). */
const filterSig = () => { const p = chatPrefs(); return JSON.stringify([p.showDonation, p.showDonationsOnly, p.blockedUsers, p.chatFilterEnabled, p.blockedWords]); };
/** 통합 목록의 채팅 줄·읽은 자리 줄을 모두 걷고 아바타 그림 메모리를 놓는다(trimFront 와 같다) — 넘친 뒤·끝만 그리는 복귀가 같이 쓴다. */
function clearMergedLines(list) {
  const photos = [...list.querySelectorAll('img.av-photo')];
  for (const el of [...list.children]) if (el.classList.contains('chat-line') || el.classList.contains('read-divider')) el.remove();
  for (const img of photos) img.removeAttribute('src');
}

export const backlogMethods = {
  // ── 통합 채팅 (MUL-02) ──
  onSessionEvent(p) {
    if (!p || !p.event || this.layout !== 'merged') return;
    const c = this.channels.find((x) => x.session === p.session);
    if (!c) return;
    const ev = p.event;
    if (!c.panel.active || (ev.chatChannelId && ev.chatChannelId !== c.panel.chatChannelId)) return;
    if (ev.type === 'blinded') {
      const blinded = blindMergedLines([this.mergedList], c.channelId, ev.messageId, ev.blindText);
      // [55차 B] 검색 중이면 바뀐 본문으로 그 줄을 다시 거른다 — 지워진 원문으로 맞았던 줄이 결과·건수에 남았다
      const q = blinded ? this.search.value.trim() : '';
      if (q) {
        for (const line of this.mergedList.querySelectorAll(`.merged-line[data-id="${CSS.escape(ev.messageId)}"][data-src="${CSS.escape(c.channelId)}"]`)) {
          const ok = lineMatches(lineSearchText(line), q);
          line.classList.toggle('search-hidden', !ok);
          line.classList.toggle('search-hit', ok);
        }
        this.queueSearchNote();
      }
      // 아직 붙이지 않은(화면을 떠나 있는 동안 모은) 메시지도
      for (const [bc, msgs] of this.backlog || []) {
        if (bc !== c) continue;
        const i = msgs.findIndex((x) => x.id === ev.messageId);
        if (i >= 0) msgs[i] = { ...msgs[i], isBlinded: true, content: ev.blindText || BLIND_TEXT, emojis: {} };
      }
      return;
    }
    if (ev.type !== 'messages') return;
    countSessionConsumed(ev.messages);
    // 모아 두었다가 프레임마다 한 번 붙인다(채널 8개가 따로 보내도 한 번에) — 단일 채팅 flushLines 와 같은 방식.
    // 다른 화면에 가 있는 동안은 그리지 않고 모아 둔다 — 예전엔 버려 돌아오면 통합 타임라인에 공백이 생겼다.
    this.queueBacklog(c, ev.messages, { recent: Boolean(ev.recent) });
    // 창이 숨은 동안(트레이·최소화·가려짐)도 모아 두기만 한다(35차) — 예전엔 숨은 창에서도 1초마다 통합 줄을 만들고 600줄 넘는
    // 앞줄을 지웠다. 다시 보이면 syncTick(visibilitychange)이 한 번에 붙인다.
    // [55차 B] 거르기로 모두 빠져 모은 줄이 없으면 예약하지 않는다 — 빈 붙이기가 간격(lastFlushAt)을 새로 재 다음 후원 줄을 늦췄다
    if (!this.root.hidden && !document.hidden && this.backlog?.length) this.scheduleFlush();
  },

  scheduleFlush() {
    // 보이면 다음 프레임(간격 FLUSH_GAP_MS 를 지켜 모아서), 창이 숨어 rAF 가 멈춰도 타이머로 결국 붙인다(가려진 창은 덜 자주).
    scheduleChatFlush(this, () => this.flushBacklog(), { pending: this.backlogCount });
  },

  /** @param {{ recent?: boolean }} [opts] recent — 입장·재연결 때 받은 지난 기록(이미 붙인 줄은 빼고, 새 메시지로 세지 않는다) */
  queueBacklog(c, messages, { recent = false } = {}) {
    if (!messages || !messages.length) return;
    // 그려질 메시지만 모은다 — 거르기(차단·금지어·후원만 보기)·/mute 는 붙일 때(mergedItemsHtml)와 같은 기준으로 지금 뺀다. 예전엔
    // 그려지지 않을 채팅까지 세어, '후원만 보기'에서 채팅만 600개 넘게 와도 넘친 것으로 보고 숨기 전 후원 줄을 걷었다(PR #209 2차 리뷰).
    const prefs = chatPrefs();
    const hide = c.panel.localHidden;
    let keep = messages.filter((m) => m && m.kind !== 'system' && passesFilters(m, prefs) && !(hide && hide(m)));
    // 지난 기록에는 이미 통합 목록·대기열에 있는 줄이 섞여 온다(40차) — 예전엔 거르지 않아 재연결마다 같은 말이 두 번 보이고
    // '새 메시지 N개'로도 셌다(단일 채팅 ChatPanel.withoutPresent 와 같은 기준: 같은 출처의 같은 ID).
    if (recent && keep.length) keep = this.withoutMergedPresent(c, keep);
    if (!keep.length) return;
    this.backlog ??= [];
    // 다섯째 — 등장 모션 없이 그릴 줄인가(지난 기록·숨은 동안 받음, 42차 C-0115-04)
    this.backlog.push([c, keep, undefined, recent, recent || document.hidden || this.root.hidden]);
    this.backlogCount = (this.backlogCount || 0) + keep.length;
    this.trimBacklog();
  },

  /** 대기열이 상한(MERGED_BACKLOG)을 넘으면 앞 묶음부터 버린다 — 버린 채널을 적어 두어 붙일 때 그 채널이 남아 있을 때만 앞 줄을 걷는다. */
  trimBacklog() {
    while (this.backlog.length > 1 && this.backlogCount - entrySize(this.backlog[0]) >= MERGED_BACKLOG) {
      const [dc, dropped, notice, rec] = this.backlog.shift();
      this.backlogCount -= entrySize([dc, dropped, notice]);
      if (notice != null) continue;
      (this.backlogCutFrom ??= new Set()).add(dc);
      if (!this.backlogCut) this.backlogCutSig = filterSig();
      this.backlogCut = true;
      if (!rec) this.noteDroppedUnread(dc, dropped);
    }
  },

  /** 같은 출처(채널)의 같은 ID 가 통합 목록이나 대기열에 이미 있는 메시지를 뺀다. */
  withoutMergedPresent(c, msgs) {
    const queued = new Set();
    for (const [bc, list] of this.backlog || []) if (bc === c) for (const m of list) if (m.id) queued.add(String(m.id));
    // 목록에 이미 그린 같은 출처의 ID 는 한 번에 모은다 — 예전엔 메시지마다 통합 목록(최대 600줄)을 선택자로 다시 훑었다.
    const shown = new Set();
    for (const line of this.mergedList.querySelectorAll(`.merged-line[data-src="${CSS.escape(c.channelId)}"][data-id]`)) shown.add(line.dataset.id);
    return msgs.filter((m) => !m.id || !(queued.has(String(m.id)) || shown.has(String(m.id))));
  },

  /**
   * 모아 두다 버린 메시지의 '새 메시지' 수 — 올려 읽는 중(따라가기 꺼짐)이면 그렸다 잘렸을 때처럼 센다(appendMerged 와 같은 기준:
   * 검색에 맞는 줄, 이 사람 글만이면 그 사람 줄). 예전엔 버린 만큼 빠졌다(PR #209 2차 리뷰). 붙일 때 flushBacklog 가 더한다.
   */
  noteDroppedUnread(c, msgs) {
    if (!msgs.length || !this.lines?.jump || this.layout !== 'merged') return;
    if (mergedFollowing(this.mergedList)) return;
    const solo = this.lines.soloUid;
    const q = this.search.value.trim();
    let n = msgs.length;
    if (solo || q) {
      // [56차 2058-C05] 줄 HTML 을 만들지 않고 메시지에서 같은 기준으로 본다(그려질 줄 — 거르기 통과, 검색은 닉네임·본문·이모티콘 이름).
      //   예전엔 숨은 동안 대기열이 넘칠 때마다 버린 묶음 전체를 템플릿에 그렸다.
      const prefs = chatPrefs();
      n = 0;
      for (const m of msgs) {
        if (!m || m.kind === 'system' || !passesFilters(m, prefs)) continue;
        if (solo && (m.userId || '') !== solo) continue;
        if (q) {
          const p = messageSearchParts(m, prefs);
          if (!lineMatches(`${p.nick} ${p.body}${p.alts.map((a) => ` ${a}`).join('')}`, q)) continue;
        }
        n += 1;
      }
    }
    this.backlogUnread = (this.backlogUnread || 0) + n;
  },

  /** 화면에 돌아왔을 때 — 모아 둔 통합 메시지를 한 번에 붙인다(닫힌 채널 것은 버린다). */
  flushBacklog() {
    // 숨은 창·다른 화면이면 그리지 않는다 — 숨기 전에 걸린 예약(rAF·타이머)이 숨긴 뒤 돌아도 모아 둔 채로 둔다(PR #209 리뷰).
    // 다시 보이면 syncTick(visibilitychange)·show() 가 붙인다.
    if (document.hidden || this.root.hidden) { flushStarted(this, { ran: false }); return; }
    const list = this.backlog || [];
    flushStarted(this, { ran: list.length > 0 }); // [55차 B] 빈 작업은 간격을 재지 않는다
    // 버린 줄이 닫힌 채널 것뿐이면 남은 채널의 앞 줄은 걷지 않는다(40차) — 예전엔 닫은 채널의 넘침이 남은 채널의 기존 줄까지 지웠다.
    let cut = this.backlogCut && [...(this.backlogCutFrom || [])].some((dc) => this.channels.includes(dc));
    const cutSig = this.backlogCutSig;
    this.backlog = [];
    this.backlogCount = 0;
    this.backlogCut = false;
    this.backlogCutFrom = null;
    if (this.layout !== 'merged' || !list.length) { this.backlogUnread = 0; return; }
    // [56차 1546-C03] 바닥을 따라가며 거르기(검색·이 사람만)도 없으면 끝에서부터 그릴 줄(MERGED_BURST_MAX)만 항목으로 만든다 —
    //   예전엔 600줄 모두 항목 객체를 만든 뒤 끝 100줄만 썼다. 넘친 뒤 거르기를 바꾼 경우(cutSig)는 전체로 다시 세야 해 예전 길로.
    if (mergedFollowing(this.mergedList) && !this.search.value.trim() && !this.lines?.soloUid && !(cut && cutSig !== filterSig())) {
      this.flushBacklogTail(list, cut);
      return;
    }
    // 메시지와 패널 안내(숨은 동안 appendMergedSystem 이 모아 둔 것)를 온 순서대로 — 연이은 메시지는 한 번에 붙인다.
    const items = [];
    for (const [c, msgs, notice, recent, quiet] of list) {
      if (!this.channels.includes(c)) continue;
      if (notice != null) { items.push({ notice, c }); continue; }
      const style = `--mc-color:${c.color}`;
      for (const m of msgs) items.push({ m, name: c.name, style, src: c.channelId, hide: c.panel.localHidden, recent, c, quiet: Boolean(quiet) });
    }
    // [54차 B] 넘친 뒤 복귀 전에 거르기(후원만 보기·차단·금지어)를 바꿨고 지금 거르기로 남는 줄이 목록을 채우지 못하면 앞 줄을 걷지 않는다 —
    //   예전엔 받을 때의 거르기로 정한 걷기를 그대로 해, '후원만 보기'로 바꾸면 계속 보여야 할 기존 후원 줄까지 지우고 빈 목록만 남았다.
    if (cut && cutSig !== filterSig()) {
      const shows = items.reduce((k, it) => k + (it.m && passesFilters(it.m) && !(it.hide && it.hide(it.m)) ? 1 : 0), 0);
      if (shows < MERGED_BACKLOG) cut = false;
    }
    // 모아 두다 버린 메시지가 있으면 붙일 줄(상한 600)이 목록을 다 채운다 — 그렸다면 앞 줄은 모두 잘려 나갔다. 남겨 두면 앞 줄과
    // 새 줄 사이에 버린 만큼 빈틈이 생겼다(35차). 아바타 그림 메모리도 놓는다(trimFront 와 같다).
    if (cut) {
      clearMergedLines(this.mergedList);
      this.lines?.refreshSoloCount?.(); // [56차 1029-C03] 붙일 때는 새로 표시한 줄이 있을 때만 다시 센다(merged-lines markSolo)
    }
    // 상한으로 잘라 내는 앞 줄도 '새 메시지' 수에 넣는다(40차) — 예전엔 통째로 버린 묶음만 세어, 묶음 중간에서 잘린 줄은 빠졌다.
    const over = items.length - MERGED_BACKLOG;
    if (over > 0) {
      const byC = new Map();
      for (const it of items.slice(0, over)) if (it.m && !it.recent) (byC.get(it.c) || byC.set(it.c, []).get(it.c)).push(it.m);
      for (const [dc, msgs] of byC) this.noteDroppedUnread(dc, msgs);
    }
    const droppedUnread = this.backlogUnread || 0;
    this.backlogUnread = 0;
    let draw = items.slice(-MERGED_BACKLOG);
    // [42차 C-0115-01] 가림·숨김에서 돌아와 바닥을 따라가는 중이면 끝 MERGED_BURST_MAX 줄만 그린다 — 보이는 건 끝 몇 줄뿐인데 예전엔
    //   최대 600줄을 한 작업에서 만들고 넣었다. 그보다 앞줄은 옛 줄과 함께 걷는다(빈틈 없게, 위 cut 과 같은 방식).
    // 검색·이 사람만 보기 중이면 끝만 남겼을 때 일치 줄이 0 이 될 수 있어 자르지 않는다(감사 0308-C01)
    // [54차 B] 끝 구간은 지금 거르기로 그려질 줄로 센다 — 복귀 전에 '후원만 보기'로 바꾸면 끝 원본 80줄에 후원이 없어 옛 후원 줄만 걷혔다
    const vis = draw.length > MERGED_BURST_MAX ? draw.filter((it) => it.notice || (passesFilters(it.m) && !(it.hide && it.hide(it.m)))) : draw;
    if (vis.length > MERGED_BURST_MAX && mergedFollowing(this.mergedList) && !this.search.value.trim() && !this.lines?.soloUid) {
      draw = vis.slice(-MERGED_BURST_MAX);
      if (!cut) clearMergedLines(this.mergedList);
    }
    let run = [];
    for (const it of draw) {
      if (!it.notice) { run.push(it); continue; }
      this.appendMerged(run, true);
      run = [];
      this.drawMergedSystem(it.c, it.notice, true);
    }
    this.appendMerged(run, true);
    // [42차 C-0115-03] 안내 사이 구간마다 하던 바닥 맞추기(scrollHeight 읽기)를 모두 붙인 뒤 한 번으로
    if (this.snapLater) { this.snapLater = false; chatFollower(this.mergedList, mergedAutoScroll).snap(); }
    if (droppedUnread && !mergedFollowing(this.mergedList)) {
      this.lines.unread += droppedUnread;
      this.lines.renderJump();
    }
  },

  /**
   * [56차 1546-C03] 바닥을 따라가는 복귀 — 대기열을 끝에서부터 훑어 그려질 줄(안내 포함)을 MERGED_BURST_MAX 넘게 찾으면 멈춘다.
   * 그릴 것과 지울 것은 flushBacklog 의 예전 길과 같다(끝 MERGED_BURST_MAX 줄, 넘쳤으면 옛 줄을 걷는다). 따라가는 중이라 버린 줄의
   * '새 메시지' 수는 세지 않는다(noteDroppedUnread 가 따라가는 중이면 세지 않는 것과 같다).
   */
  flushBacklogTail(list, cut) {
    this.backlogUnread = 0;
    const tail = [];
    let raw = 0;
    let over = false;
    scan: for (let k = list.length - 1; k >= 0; k--) {
      const [c, msgs, notice, recent, quiet] = list[k];
      if (!this.channels.includes(c)) continue;
      if (notice != null) {
        if (++raw > MERGED_BACKLOG) break;
        tail.push({ notice, c });
        if (tail.length > MERGED_BURST_MAX) { over = true; break; }
        continue;
      }
      const style = `--mc-color:${c.color}`;
      const hide = c.panel.localHidden;
      for (let j = msgs.length - 1; j >= 0; j--) {
        if (++raw > MERGED_BACKLOG) break scan;
        const m = msgs[j];
        if (!passesFilters(m) || (hide && hide(m))) continue;
        tail.push({ m, name: c.name, style, src: c.channelId, hide, recent, c, quiet: Boolean(quiet) });
        if (tail.length > MERGED_BURST_MAX) { over = true; break scan; }
      }
    }
    tail.reverse();
    const draw = over ? tail.slice(-MERGED_BURST_MAX) : tail;
    if (cut || over) clearMergedLines(this.mergedList);
    let run = [];
    for (const it of draw) {
      if (!it.notice) { run.push(it); continue; }
      this.appendMerged(run, true);
      run = [];
      this.drawMergedSystem(it.c, it.notice, true);
    }
    this.appendMerged(run, true);
    if (this.snapLater) { this.snapLater = false; chatFollower(this.mergedList, mergedAutoScroll).snap(); }
  },
};

export { MERGED_BACKLOG };
