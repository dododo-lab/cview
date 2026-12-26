// 라이브 단독 보기 녹화 — 무대에 올린 방송을 Rust 녹화기(live_record_*)가 원본 조각 그대로 파일에 쓴다.
// 화면 재생과 따로 받으므로 화질 변경·일시정지·되감기·재연결에 끊기지 않는다. 다른 메뉴로 가도 이어지고,
// 다른 채널로 옮기거나 방송을 닫으면 그 자리에서 저장하고 위치를 알린다.
// 예전 시청 화면(player-panel.js)의 녹화와 같은 엔진·저장 폴더·파일 이름을 쓴다(녹화기는 따로라 서로 끊지 않는다).
import { api } from './api.js';
import { toast } from './dom.js';
import { friendlyError } from './cards.js';
import { kbd, REVEAL_LABEL } from './platform.js';
import { setBusy } from './a11y.js';
import { AUX_WINDOW, setAttr, setHidden, setProp } from './ml-shared.js';

const TICK_MS = 1000;
/** 상태 확인(IPC) 간격 — 보이면 2초, 안 보이면(다른 메뉴·창 가림) 멈춤만 알면 되므로 10초. */
const POLL_MS = 2000;
const POLL_HIDDEN_MS = 10000;

/** [D2] 녹화 빈틈 한 마디 — 받지 못하고 건너뛴 구간이 있으면 ' · 빈틈 N곳(약 M초)', 없으면 ''. 순수 함수. */
export function recGapNote(st) {
  const n = Number(st?.gaps) || 0;
  if (n <= 0) return '';
  const sec = Math.max(1, Math.round(Number(st?.gapSeconds) || 0));
  return ` · 빈틈 ${n}곳(약 ${sec}초)`;
}

/** ⌥⌘R(녹화) — 키 이름이 아니라 자리(e.code)로 본다. macOS 에서 ⌥ 는 글자를 바꿔(⌥R → ®) e.key 로는 맞지 않았다. */
export function isRecordShortcut(e) {
  return Boolean(e.metaKey && e.altKey && (e.code === 'KeyR' || e.key.toLowerCase() === 'r'));
}

/** 경과 시간 — 1시간 전에는 M:SS, 넘으면 H:MM:SS. 순수 함수. */
export function recElapsed(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const two = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

/** 파일 크기 — 1GB 전에는 MB, 넘으면 소수 둘째 자리 GB. 순수 함수. */
export function recSize(bytes) {
  const mb = Math.max(0, Number(bytes) || 0) / 1048576;
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)}GB`;
  return `${mb < 100 ? mb.toFixed(1) : Math.round(mb)}MB`;
}

/** 녹화가 스스로 멈춘 이유 — OS 영어 문구(`No space left on device (os error 28)`)를 쉬운 말로. 순수 함수. */
export function recFailure(reason) {
  const raw = String(reason || '');
  if (/os error (28|39|112)\b|no space/i.test(raw)) return '디스크 공간이 부족합니다';
  return /[A-Za-z]{4,}/.test(raw) ? raw.split(':')[0] : raw;
}

export class LiveRecorder {
  /** @param {import('./ml-watch.js').WatchTools} watch */
  constructor(watch) {
    this.watch = watch;
    this.active = null; // 녹화 중인 것 { channelId, channelName, startedAt, bytes, gaps, gapSeconds }
    this.busy = false;
    this.timer = 0;
    this.paintedPane = null;
    // 화면을 다시 불러온 사이에도 녹화는 Rust 에서 이어진다 — 이어받아 표시한다(무대가 그 채널이 아니면 sync 가 끝낸다).
    // 보조 창(플레이어·채팅)은 이어받지 않는다 — 무대가 없어 메인 창의 녹화를 끝내 버린다.
    if (!AUX_WINDOW) api.liveRecordStatus().then((st) => {
      if (st?.recording && !this.active && !this.busy) this.begin(st);
    }).catch(() => { /* 앱 밖·예전 셸 */ });
  }

  async toggle() {
    // 응답을 기다리는 동안 다시 누른 것은 버린다 — 시작과 중지가 겹치지 않게.
    if (this.busy) return;
    if (this.active) { await this.finish(); return; }
    const session = this.watch.session;
    if (!session) return;
    if (this.ended) { toast('방송이 끝나 녹화할 수 없습니다'); return; }
    this.busy = true;
    this.paint();
    try {
      const st = await api.liveRecordStart(session.id);
      this.begin(st);
      if (this.watch.channelId === st.channelId) this.watch.flash('녹화 시작');
    } catch (e) {
      toast(friendlyError(e));
    } finally {
      this.busy = false;
      this.paint();
    }
    this.sync(); // 기다리는 사이 채널을 옮겼거나 닫았으면 바로 끝내고 위치를 알린다
  }

  begin(st) {
    this.active = st;
    this.polledAt = Date.now();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.paint();
  }

  /** 무대가 바뀔 때마다(WatchTools.sync) — 녹화하던 채널이 무대에서 내려갔으면 끝낸다. 패인이 바뀌었으면 표시를 옮긴다. */
  sync() {
    if (this.active && !this.busy && this.active.channelId !== this.watch.channelId) { this.finish(); return; }
    if (this.active || this.paintedPane || this.ended !== this.paintedEnded) this.paint();
  }

  /** 무대의 방송이 끝났는가 — 다시 켜져 '이어 보기'를 기다리는 방송은 녹화할 수 있다. */
  get ended() {
    const s = this.watch.session;
    return s?.state?.kind === 'offline' && !s.resumeHeld;
  }

  async tick() {
    const rec = this.active;
    if (!rec) return;
    const hidden = this.watch.root.hidden || document.hidden;
    if (!hidden) this.paint();
    if (this.busy || Date.now() - this.polledAt < (hidden ? POLL_HIDDEN_MS : POLL_MS)) return;
    this.polledAt = Date.now();
    let st;
    try { st = await api.liveRecordStatus(); } catch { return; }
    if (this.active !== rec || this.busy) return; // 늦은 응답 — 그새 끝났거나 새 녹화다
    if (st.recording) { Object.assign(rec, st); return; }
    // 방송이 끝났거나(ended) 쓰기 오류(디스크 가득·드라이브 분리)로 스스로 멈췄다 — 마무리하고 알린다.
    await this.finish(st);
  }

  /** 녹화를 끝내고 저장 위치를 알린다. stopped — 녹화가 스스로 멈춘 때의 상태(이유를 함께 알린다). */
  async finish(stopped = null) {
    const rec = this.active;
    if (!rec || this.busy) return;
    this.busy = true;
    this.active = null;
    clearInterval(this.timer);
    this.paint();
    let st = null;
    let failure = recFailure(stopped?.error);
    try { st = await api.liveRecordStop(); } catch (e) { failure ||= friendlyError(e); }
    this.busy = false;
    this.paint();
    const saved = Boolean(st?.path && st.bytes > 0);
    const where = saved ? `${recSize(st.bytes)}${recGapNote(st)} — ${st.path}` : '';
    const reveal = saved ? { label: REVEAL_LABEL, run: () => api.revealPath(st.path).catch((e) => toast(friendlyError(e))) } : undefined;
    const name = rec.channelName || '방송';
    if (failure) toast(`${name} 녹화가 중단됐습니다 · ${failure}${saved ? ` · 여기까지 저장됨 ${where}` : ''}`, 8000, reveal);
    else if (!saved) toast(stopped ? '방송이 끝났습니다 — 녹화된 내용이 없습니다' : '녹화된 내용이 없습니다');
    else toast(`${stopped ? '방송이 끝나 ' : ''}${name} 녹화를 저장했습니다 · ${where}`, 6000, reveal);
  }

  /** 무대 패인의 막대 단추·⋯ 항목·영상 위 표시를 지금 상태로. 바뀐 값만 쓴다. */
  paint() {
    const pane = this.watch.pane?.el || null;
    if (this.paintedPane && this.paintedPane !== pane) this.paintPane(this.paintedPane, null, false);
    this.paintedEnded = this.ended;
    this.paintedPane = pane && (this.active || this.busy || this.ended) ? pane : null;
    if (pane) this.paintPane(pane, this.active, this.busy);
  }

  paintPane(el, rec, busy) {
    const on = Boolean(rec);
    const ended = !on && this.ended && this.watch.pane?.el === el; // 녹화 중이면 중지·저장은 늘 할 수 있다
    const time = on ? recElapsed(Date.now() - (rec.startedAt || Date.now())) : '';
    const detail = on ? `${time} · ${recSize(rec.bytes)}` : '';
    const label = on ? '녹화 중지' : '녹화 시작';
    const button = el.querySelector('.ml-pane-bar [data-mw="record"]');
    if (button) {
      if (button.classList.contains('recording') !== on) button.classList.toggle('recording', on);
      setBusy(button, busy || ended); // disabled 로 끄면 단추에 있던 초점이 사라진다. 다시 누름은 toggle() 의 busy 가 막는다
      setAttr(button, 'aria-label', label);
      setAttr(button, 'aria-pressed', String(on));
      setProp(button, 'title', on ? `${label} — ${detail}${recGapNote(rec)} ${kbd('(⌥⌘R)')}` : ended ? '방송이 끝나 녹화할 수 없습니다' : kbd('녹화 시작 (⌥⌘R)'));
      setProp(button.querySelector('.rec-time'), 'textContent', detail);
    }
    const item = el.querySelector('.ml-more-pane [data-mw="record"]');
    if (item) {
      setBusy(item, busy || ended);
      setAttr(item, 'title', ended ? '방송이 끝나 녹화할 수 없습니다' : '');
      setProp(item.querySelector('span'), 'textContent', label);
    }
    const badge = el.querySelector('.ml-rec-badge');
    if (badge) {
      setHidden(badge, !on);
      setProp(badge.lastElementChild, 'textContent', on ? `녹화 중 ${detail}` : '');
    }
  }
}
