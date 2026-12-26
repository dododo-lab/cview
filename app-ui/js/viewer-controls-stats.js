// 시청 화면 컨트롤 — 재생 정보 칸(I): 열고 닫기·그리기·코디네이터 진단 1초 조회·복사.
// 1.0 화면 구조 개편 — 예전엔 ViewerControls 프로토타입에 mixMethods 로 붙인 메서드 묶음(this = ViewerControls)이었다. 칸 요소·진단
//   조회 상태(diagnostics·diagTimer·diagBusy·diagGen)는 이 객체가 갖고, 컨트롤에서 읽는 것(무대·시청 화면·2초 지표·가려짐·알림)은
//   생성자에 넘긴 host 로만 읽는다. ViewerControls 는 toggleStats·renderStats 이름을 그대로 두고 여기로 넘긴다. 동작은 그대로다.
import { api } from './api.js';
import { esc, toast } from './dom.js';
import { playbackStatsRows, diagnosticsRows } from './viewer-controls-rows.js';

/** dt·dd 줄을 채운다 — 짜임이 같으면 바뀐 글자만 쓴다. */
function fillRows(dl, rows) {
  if (dl.children.length !== rows.length * 2 || rows.some(([k], i) => dl.children[i * 2].textContent !== k)) {
    dl.innerHTML = rows.map(([k]) => `<dt>${esc(k)}</dt><dd></dd>`).join('');
  }
  rows.forEach(([, value], i) => {
    const dd = dl.children[i * 2 + 1];
    if (dd.textContent !== value) dd.textContent = value;
  });
}

/**
 * @typedef {object} StatsHost
 * @property {HTMLElement} stage 칸을 붙일 무대
 * @property {import('./viewer.js').Viewer} viewer 시청 화면(재생 중인가·채널·플레이어 브리지)
 * @property {(msg: string) => void} flash 영상 위 짧은 알림
 * @property {() => any} metrics 플레이어가 2초마다 보낸 마지막 지표
 * @property {() => boolean} offscreen 화면이 가려졌는가(가려지면 그리지 않고 조회도 멈춘다)
 */

export class PlaybackStatsPanel {
  /** @param {StatsHost} host */
  constructor(host) {
    this.host = host;
    /** @type {HTMLElement|null} 칸 요소 — 처음 열 때 만든다 */
    this.el = null;
    /** 코디네이터 진단 — undefined 는 '아직 묻지 않음'(열면 바로 묻는다), null 은 '없음/지움'. */
    this.diagnostics = undefined;
    this.diagTimer = 0;
    this.diagBusy = false;
    this.diagGen = 0;
  }

  /** 칸이 열려 있는가. */
  get isOpen() {
    return Boolean(this.el && !this.el.hidden);
  }

  /** 새 방송을 열 때 — 앞 방송 진단은 지우고(다음 조회가 채운다), 이미 떠난 조회의 응답은 버린다([58차]). */
  newStream() {
    if (this.diagnostics !== undefined) this.diagnostics = null;
    this.diagGen += 1;
  }

  /**
   * 재생 정보 칸(I) — 해상도·코덱·비트레이트·대역폭·지연·버퍼·버린 프레임·저지연. 플레이어가 이미 2초마다 보내는 지표를 읽기만 하고,
   * 열려 있을 때만 다시 그린다(닫혀 있으면 아무 일도 하지 않는다).
   */
  toggle(force, { quiet = false } = {}) {
    const open = typeof force === 'boolean' ? force : !(this.el && !this.el.hidden);
    if (!open) {
      if (this.el && !this.el.hidden) {
        // 칸 안(닫기·복사 단추)에 초점이 있었으면 내려놓는다 — 숨은 단추에 남으면 Space·단축키가 body 로 떨어졌다.
        const inside = this.el.contains(document.activeElement);
        this.el.hidden = true;
        this.stop();
        if (inside) document.activeElement.blur();
        if (!quiet) this.host.flash('재생 정보 닫음');
      }
      return;
    }
    this.diagnostics = undefined; // 열면 바로 한 번 묻는다
    if (!this.el) {
      this.el = document.createElement('div');
      this.el.className = 'player-stats';
      this.el.setAttribute('role', 'group');
      this.el.setAttribute('aria-label', '재생 정보');
      this.el.innerHTML = `<div class="ps-head"><b>재생 정보</b><button class="icon-btn ps-copy" title="재생 정보 복사 — 문제를 알릴 때 붙여 넣기" aria-label="재생 정보 복사"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg></button><button class="icon-btn ps-close" title="닫기 (I)" aria-label="재생 정보 닫기"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div><dl class="ps-rows"></dl><div class="ps-engine" hidden><b class="ps-sub">재생 엔진</b><dl class="ps-rows"></dl></div>`;
      this.el.querySelector('.ps-close').addEventListener('click', () => this.toggle(false));
      this.el.querySelector('.ps-copy').addEventListener('click', () => this.copy());
      this.host.stage.append(this.el);
    }
    this.el.hidden = false;
    this.render();
    this.host.flash('재생 정보');
  }

  render() {
    if (!this.el || this.el.hidden || this.host.offscreen()) { this.stop(); return; }
    fillRows(this.el.querySelector('.ps-rows'), playbackStatsRows(this.metrics()));
    const engine = diagnosticsRows(this.diagnostics);
    const box = this.el.querySelector('.ps-engine');
    box.hidden = !engine.length;
    fillRows(box.querySelector('dl'), engine);
    this.poll();
  }

  /**
   * 코디네이터 진단(재생 단계·재연결·저지연·프록시)을 1초마다 묻는다 — 칸이 열려 있고 화면이 보일 때만. 응답을 받은 뒤 다음을
   * 걸어 겹쳐 묻지 않는다. 닫거나 숨으면(다른 메뉴·창 가림) 멈추고, 다시 보이면(catchUp) 이어 간다.
   */
  poll() {
    if (this.diagTimer || this.diagBusy) return;
    this.diagTimer = setTimeout(async () => {
      this.diagTimer = 0;
      if (!this.el || this.el.hidden || this.host.offscreen() || !this.host.viewer.isPlaying) return;
      this.diagBusy = true;
      const gen = this.diagGen;
      let d = null;
      try { d = await api.playerStreamDiagnostics(); } catch { d = null; }
      this.diagBusy = false;
      if (gen === this.diagGen) this.diagnostics = d; // [58차] 그사이 새 방송을 열었으면 앞 방송 응답은 쓰지 않는다
      this.render(); // 그리고 다음 1초를 건다(닫혔으면 멈춘다)
    }, this.diagnostics === undefined ? 0 : 1000);
  }

  stop() {
    clearTimeout(this.diagTimer);
    this.diagTimer = 0;
  }

  /**
   * 칸에 쓸 지표 — 2초 지표(metrics)는 페이지가 부모 브리지로 바로 보낸다(Rust 를 거치지 않고, Rust 로 넘기는 사본은 모르는 키를
   * 읽지 않는다). 첫 장 시간의 기준(재생을 누른 뒤인가)은 지표에 없어 열려 있을 때만 페이지의 getPlaybackTimings() 로 읽어 얹는다.
   */
  metrics() {
    const m = this.host.metrics() || {};
    const t = this.host.viewer.player.call('getPlaybackTimings');
    return t && typeof t.firstFrameFromPlayIntent === 'boolean' ? { ...m, firstFrameFromPlayIntent: t.firstFrameFromPlayIntent } : m;
  }

  /** 재생 정보 칸을 글로 — 채널·시각과 지표·재생 엔진 줄(30차, '복사' 단추). 문제를 알릴 때 그대로 붙여 넣는다. */
  text() {
    const lines = [`CView 재생 정보 · ${this.host.viewer.live?.channelName || this.host.viewer.channelId || ''} · ${new Date().toLocaleString('ko-KR')}`];
    for (const [k, v] of playbackStatsRows(this.metrics())) lines.push(`${k}: ${v}`);
    const engine = diagnosticsRows(this.diagnostics);
    if (engine.length) {
      lines.push('', '[재생 엔진]');
      for (const [k, v] of engine) lines.push(`${k}: ${v}`);
    }
    return lines.join('\n');
  }

  copy() {
    const done = () => this.host.flash('재생 정보를 복사했습니다');
    const fail = () => toast('재생 정보를 복사하지 못했습니다');
    try { navigator.clipboard.writeText(this.text()).then(done, fail); } catch { fail(); }
  }
}
