// 디버그 로그 화면 수집기 — 설정 "디버그 로그"가 켜져 있을 때만 돈다(꺼지면 rAF·타이머를 모두 멈춘다).
// 10초마다 Rust perf_log 로 보낸다: 프레임 시간(10초 중 1초 표본의 p50/p95/최대, 50ms 넘은 긴 프레임 수), DOM 요소 수,
// IPC 이벤트·채팅 렌더 줄 수, 재생 중인 영상마다 해상도·화질 단계·버퍼·라이브 지연·떨어진 프레임·버퍼링 횟수와 시간.
// 시작 표시(조작 가능 시점)와 재생 요청 → 첫 라이브 프레임도 한 번씩 남긴다.
import { api, invoke, listen, Events } from './api.js';

const FLUSH_MS = 10000;
/** 영상마다 지난 표본의 totalVideoFrames — 실제로 그리고 있는지(advancing) 가른다. */
const lastFrames = new WeakMap();
let on = false;
let raf = 0;
let timer = 0;
let lastFrame = 0;
let frames = [];
let sentStartup = false;

// 프레임은 10초마다 1초만 잰다 — 매 프레임 rAF 를 계속 돌리면 그 자체가 렌더러를 깨워 CPU 를 쓴다.
// 표본 사이·숨김·잠자기를 건너 이전 rAF 시각과의 차이를 한 프레임으로 세지 않는다: 새 표본은 이전 rAF 를 끊고
// lastFrame 을 비우며(숨김이어도), 숨으면 진행 중인 표본을 끝낸다. 예전에는 표본 도중 숨으면 sampleFrames 가
// 일찍 돌아가 lastFrame 이 남았고, 다시 보일 때 걸려 있던 rAF 가 한 시간 차이(max_ms 3,602,698)를 한 프레임으로 넣었다.
const SAMPLE_MS = 1000;
let sampleUntil = 0;
// [42차] 숨김·가림(1Hz 로 조인 rAF)을 건넌 간격 — 이만큼 이상이면 긴 프레임이 아니라 joined_gaps 로 따로 센다. 릴리스 앱 로그에서
// 1000ms 딱 맞는 값(가림 중 조인 rAF)과 최대 3,790,315ms(숨김을 건넌 간격)가 long_50ms·max_ms 를 흐렸다.
const JOINED_GAP_MS = 1000;
let joined = 0;
let joinedMax = 0;
// 이번 1초 표본 창 안에서 그린 채팅 줄 — chat_lines 는 10초 합이라 창 밖의 그리기와 섞였다.
let windowLines = null;

/** rAF 간격 하나를 넣는다 — 조인 간격은 따로 센다. */
function pushGap(list, gap, stat) {
  if (gap >= JOINED_GAP_MS) { stat.joined += 1; if (gap > stat.joinedMax) stat.joinedMax = gap; } else list.push(gap);
}

function endSample() {
  cancelAnimationFrame(raf);
  raf = 0;
  lastFrame = 0;
  sampleUntil = 0;
}

function frameLoop(t) {
  raf = 0;
  if (!on || document.hidden) { lastFrame = 0; return; }
  if (lastFrame) {
    const stat = { joined, joinedMax };
    pushGap(frames, t - lastFrame, stat);
    joined = stat.joined;
    joinedMax = stat.joinedMax;
  }
  lastFrame = t;
  if (t < sampleUntil) raf = requestAnimationFrame(frameLoop);
  else {
    lastFrame = 0;
    const perf = globalThis.__cviewPerf;
    windowLines = perf ? perf.chatLines : null; // flush 가 0 으로 돌린 직후 시작한 창이라 지금 값이 창 안의 줄이다
  }
}

function sampleFrames() {
  endSample();
  windowLines = null;
  if (!on || document.hidden) return;
  sampleUntil = performance.now() + SAMPLE_MS;
  raf = requestAnimationFrame(frameLoop);
}

/**
 * [42차] 사건 표본 — 다시 보이는 순간(가림 해제·창 복귀, 'visible')과 단독 보기 채널 고름('watch')에도 1초를 잰다. 10초 주기
 * 표본(tick)은 flush 직후에만 열려, 가림 해제 직후 밀린 채팅 그리기·채널 전환 직후 1~3초의 프레임을 직접 볼 수 없었다.
 * 주기 표본과 따로 돌고(서로 끊지 않는다), 끝나면 frames 기록 하나를 trigger 와 함께 바로 보낸다. 표본 도중 또 오면 앞 것을 보내고 새로 연다.
 */
let ev = null;

/** [55차 D] 표본이 끝나면(보냄·교체·숨김·끄기) 그 표본이 건 영상 프레임 콜백·playing 리스너를 함께 푼다 — 예전엔 rAF 만 걷어
 * 프레임이 오지 않는 패인으로 여러 번 돌아오면 끝난 표본을 붙든 콜백이 쌓였다. */
function releaseEv(s) {
  if (!s) return;
  cancelAnimationFrame(s.raf);
  for (const f of s.release || []) { try { f(); } catch { /* 떨어진 문서 */ } }
  s.release = null;
  // [55차 D] 이 표본이 연 작업 기록(marks)도 닫는다 — 숨김으로 버린 표본의 배열이 남아 복귀 뒤에도 플레이어·채팅이 시간을 재 쌓았다
  const perf = globalThis.__cviewPerf;
  if (perf && perf.markStart === s.start && s.longAt) perf.marks = null;
}
function dropEv() {
  const s = ev;
  ev = null;
  releaseEv(s);
}

function evLoop(t) {
  if (!ev) return;
  ev.raf = 0;
  if (!on || document.hidden) { dropEv(); return; }
  const gap = Math.max(0, t - ev.last);
  pushGap(ev.frames, gap, ev);
  // (감사 DC1) 1000ms 딱은 pushGap 이 조인 간격으로 센다 — 같은 경계(<)로 맞춰 긴 프레임에 두 번 들지 않게.
  if (gap > 50 && gap < JOINED_GAP_MS) {
    if (t - ev.start <= 1000) ev.long01++; else ev.long13++;
    // [47차] 긴 프레임이 난 때(간격이 시작된 시각, 표본 시작 기준 ms)와 길이 — marks 와 맞춰 어느 일이 겹쳤는지 가른다.
    if (ev.longAt && ev.longAt.length < 12) ev.longAt.push([round(ev.last - ev.start, 0), round(gap, 0)]);
  }
  ev.last = t;
  if (t < ev.until) ev.raf = requestAnimationFrame(evLoop);
  else sendEventSample();
}

function sendEventSample(cut = null) {
  const s = ev;
  ev = null;
  if (!s) return;
  cancelAnimationFrame(s.raf);
  const perf = globalThis.__cviewPerf;
  const sorted = s.frames.sort((a, b) => a - b);
  api.perfLog('frames', {
    trigger: s.trigger,
    visible: !document.hidden,
    page: currentPage(),
    // [55차 D] 표본 도중 화면을 옮기면 page 는 끝난 화면이다 — 시작 화면을 따로 남겨 섞였는지 가른다
    ...(s.page0 && s.page0 !== currentPage() ? { page_start: s.page0 } : {}),
    n: sorted.length,
    p50_ms: round(pct(sorted, 0.5)),
    p95_ms: round(pct(sorted, 0.95)),
    max_ms: sorted.length ? round(sorted[sorted.length - 1]) : null,
    long_50ms: sorted.length ? sorted.filter((x) => x > 50).length : null,
    joined_gaps: s.joined,
    joined_max_ms: s.joined ? round(s.joinedMax) : null,
    window_ms: round(performance.now() - s.start),
    ...(cut ? { cut } : {}),
    chat_lines_window: perf ? Math.max(0, perf.chatLines - s.lines0) : null,
    // [43차] 채널 전환 표본(watch·focus)의 덧붙임 — 새 무대·메인 패인 영상이 그때 이미 돌고 있었나(warm), 첫 새 프레임까지(ms),
    //   0~1초·1~3초 구간의 긴 프레임 수. 창이 끝날 때까지 첫 프레임이 없으면 first_frame_ms 는 null.
    ...(s.extra || {}),
    ...(s.trigger === 'watch' || s.trigger === 'focus' ? { long_0_1s: s.long01 || 0, long_1_3s: s.long13 || 0, ...motionFields(perf, s), ...markFields(perf, s) } : {}),
  }).catch(() => {});
  releaseEv(s); // 기록을 읽은 뒤에 푼다(marks 를 먼저 비우지 않게)
}

/**
 * [45차] 이 전환의 패인 모션 기록(ml-motion.js noteMotionRender·endSettle). render 는 응답(IPC)으로 상태 이벤트보다 먼저 올 수 있어
 * 표본 시작 1초 앞까지 이 전환으로 본다. 줄 수가 아니라 ms 라 0~1초 긴 프레임이 어느 단계에서 났는지 가른다.
 * - motion_render_ms: 모션을 건 render 의 동기 시간
 * - motion_next_raf_ms: 그 뒤 첫 rAF 콜백까지 — [56차 D] 예전 이름 motion_commit_ms. rAF 뒤에 하는 스타일·배치·그리기·커밋은
 *   들지 않는다(그 비용은 엔진 타임라인으로 본다). render_ms + 이 값을 '전환 프레임 비용'으로 읽지 않는다.
 * - settle_ms: render 시작부터 전환 끝까지
 * - settle_jobs_ms: 전환 끝에 프레임마다 하나씩 푼 일의 시간 — [57차] 일과 그 이어지는 마이크로태스크까지(타이머 기다림 빼고)
 * - settle_jobs_wait_ms: 일마다 그 뒤 다음 단계 타이머(setTimeout 0)까지 기다린 시간(감사 MOTION-JS02)
 */
function markFields(perf, s) {
  if (!s.longAt) return {};
  const raw = perf && perf.markStart === s.start && perf.marks ? perf.marks : [];
  if (perf && perf.markStart === s.start) perf.marks = null;
  // [56차 D] marks 는 [시작 ms, 이름, 소요 ms] 로 보낸다(marks_v 2) — 부르는 쪽은 일이 끝난 뒤 [끝, 이름, 소요]를 적어, long_at(간격의
  //   시작)과 시각 기준이 달랐다. 프레임 안에서 대부분을 쓴 일도 '긴 프레임 바로 앞'에서 찾으면 빠졌다. 소요가 없는 기록(hold 등)은
  //   그 시각 그대로다. 예전 로그(marks_v 없음)는 첫 값이 끝 시각이라 '끝 − 소요'로 시작을 되살린다. 분석은 구간 겹침으로 본다.
  const marks = raw.map(([at, name, ms]) => [ms == null ? at : Math.round(at - ms), name, ms]);
  // [54차 D] busy_n — 탐침이 실제로 돈 횟수. 0 이면 busy_at 빈 배열은 '막힘 없음'이 아니라 미측정이다(가림·절전으로 전달이 멈춤).
  return { long_at: s.longAt, marks, marks_v: 2, busy_at: s.busy || [], busy_n: s.busyN || 0, ...(s.ipc ? { ipc_at: s.ipc.slow, ipc_n: s.ipc.n, ipc_max_ms: round(s.ipc.max, 0), ...(s.ipc.fail ? { ipc_fail: s.ipc.fail } : {}) } : {}), ...(s.vfc ? { vfc_at: s.vfc.slow, vfc_n: s.vfc.n, vfc_presented: s.vfc.presented } : {}) };
}

/**
 * [49차] 메인 스레드가 실제로 막혔는가 — 48차 실측(4K·60Hz)에서 전환 뒤 긴 프레임(60~150ms)이 애니메이션 내내 이어졌는데 같은 때
 * JS 일(marks)은 모두 0~25ms 였다. 그 긴 프레임이 메인 스레드 렌더링(스타일·배치·그리기·커밋)인지, 메인 스레드는 놀고 합성
 * (UI·GPU 프로세스)이 늦어 rAF 가 밀린 것인지 가른다. 표본 동안 4ms 간격 작업 사슬을 돌리고, 사슬이 30ms 넘게 멈춘 때만
 * busy_at 에 [시각, 길이] 로 적는다. long_at 의 긴 프레임과 겹치는 busy 가 있으면 메인 스레드, 없으면 합성 쪽이다.
 * [54차 D] 간격에는 4ms 타이머·메시지 전달 지연도 들어간다 — 가림·절전 경계에서는 JS 일 없이도 길어지니(타이머 묶음) 그때의 겹침은
 *   '메인 스레드 또는 전달 지연'으로 읽고, 엔진 트레이스로 가른다.
 */
function startBusyProbe(s) {
  if (typeof MessageChannel !== 'function') return;
  s.busy = [];
  s.busyN = 0;
  const ch = new MessageChannel();
  let last = performance.now();
  ch.port1.onmessage = () => {
    const t = performance.now();
    // [55차 D] rAF 가 멎어(evLoop 가 마감을 못 봄) 표본이 남아도 마감이 지나면 탐침은 멈춘다
    if (ev !== s || t > s.until) { ch.port1.close(); return; }
    const g = t - last;
    s.busyN += 1;
    if (g > 30 && s.busy.length < 16) s.busy.push([round(last - s.start, 0), round(g, 0)]);
    last = t;
    setTimeout(() => { try { ch.port2.postMessage(0); } catch { /* 닫힘 */ } }, 4);
  };
  ch.port2.postMessage(0);
}

/**
 * [51차] UI 프로세스 메인 스레드가 막혔는가 — 49·50차 실측에서 긴 프레임 동안 웹 문서의 메인 스레드는 놀았다(busy_at 비어 있음).
 * 남은 후보는 둘이다. 하나는 앱(UI 프로세스) 메인 스레드가 바빠 레이어 커밋·화면 갱신 신호가 밀린 경우, 다른 하나는 합성(GPU)이 늦은 경우다.
 * ui_heartbeat 는 동기 명령이라 앱 메인 스레드에서 돈다. 표본 동안 30ms 간격으로 불러 왕복이 30ms 넘은 때를 ipc_at 에
 * [시각, 왕복 ms] 로 적는다. 긴 프레임과 겹치면 UI 프로세스, 아니면 합성 쪽이다.
 */
const IPC_PROBE_MS = 1200;
// [55차 D] 창 전체에서 기다리는 탐침은 하나만 — 빠른 전환마다 앞 응답을 기다리는 채 새 탐침을 더 보내 같은 IPC 길을 더 막았다
let ipcInFlight = false;
function startIpcProbe(s) {
  s.ipc = { slow: [], n: 0, max: 0, fail: 0 };
  const tick = () => {
    if (ev !== s || performance.now() - s.start > IPC_PROBE_MS) return;
    if (ipcInFlight) { setTimeout(tick, 30); return; }
    ipcInFlight = true;
    const t0 = performance.now();
    let failed = false;
    invoke('ui_heartbeat').catch(() => { failed = true; }).finally(() => {
      ipcInFlight = false;
      // [55차 D] 끝난 표본의 응답은 세지도, 다시 걸지도 않는다. 실패는 왕복 통계에 넣지 않고 따로 센다(ipc_fail)
      if (ev !== s) return;
      if (failed) { s.ipc.fail += 1; setTimeout(tick, 30); return; }
      const rtt = performance.now() - t0;
      s.ipc.n += 1;
      if (rtt > s.ipc.max) s.ipc.max = rtt;
      if (rtt > 30 && s.ipc.slow.length < 12) s.ipc.slow.push([round(t0 - s.start, 0), round(rtt, 0)]);
      setTimeout(tick, 30);
    });
  };
  tick();
}

/**
 * [51차] 새 메인 패인 영상의 프레임 콜백 간격(requestVideoFrameCallback) — 70ms 넘게 벌어진 때를 vfc_at 에 적는다.
 * [56차 D] 콜백 간격은 '영상이 화면에 나간 간격'이 아니라 콜백이 전달된 간격이다 — 정지 판정은 셋째 값(제출 수)으로 한다.
 */
function watchVideoFrames(s, v) {
  if (typeof v.requestVideoFrameCallback !== 'function') return;
  s.vfc = { slow: [], n: 0, presented: 0 };
  let last = 0;
  let lastPresented = null;
  let src = v.currentSrc; // [55차 D] 같은 영상 요소의 소스가 바뀌면(재연결) 경계를 가로지른 간격은 세지 않는다
  // [52차] 콜백의 now 는 패인 문서(iframe)의 시계라 이 문서의 표본 시작과 기준이 달랐다(v0.3.26 의 vfc_at 이 음수) — 이 문서 시계로 잰다.
  // [56차 D] 콜백 간격만으로는 영상 제출이 멈춘 것인지 콜백 전달만 밀린 것인지 가를 수 없다 — 규격의 presentedFrames(제출 누계)
  //   증가량을 함께 적는다. vfc_at 은 [시각, 간격, 그사이 제출된 프레임 수]: 간격이 길어도 셋째 값이 2 이상이면 영상은 나갔고
  //   전달만 늦었다(1 이하면 실제로 멈춤). 제출 누계가 없는 엔진이면 셋째 값은 null. 이동판(스냅숏)이 덮은 동안의 움직임은
  //   이 표본에 들지 않는다(문서 rAF 의 long_at 으로 본다).
  const onFrame = (_now, meta) => {
    const now = performance.now();
    if (ev !== s) return;
    if (v.currentSrc !== src) { src = v.currentSrc; last = 0; lastPresented = null; }
    const presented = meta && Number.isFinite(meta.presentedFrames) ? meta.presentedFrames : null;
    const dp = presented != null && lastPresented != null ? presented - lastPresented : null;
    if (dp != null && dp > 0) s.vfc.presented += dp;
    if (last && now - last > 70 && s.vfc.slow.length < 12) s.vfc.slow.push([round(last - s.start, 0), round(now - last, 0), dp]);
    last = now;
    lastPresented = presented;
    s.vfc.n += 1;
    if (now - s.start < 1500) id = v.requestVideoFrameCallback(onFrame);
  };
  let id = v.requestVideoFrameCallback(onFrame);
  s.release?.push(() => v.cancelVideoFrameCallback?.(id));
}

function motionFields(perf, s) {
  // [56차 D] 표본을 열 때 이미 있던 전환 기록(render 가 상태 이벤트보다 먼저 온 경우)을 먼저 쓴다 — 예전엔 닫을 때의 전역 기록을
  //   읽어, 연달아 바꾸면 앞 표본(A)이 다음 전환(B)의 렌더를 가져갔다. 이미 다른 표본이 가져간 기록(closed)은 다시 쓰지 않는다.
  const fits = (m) => m && !m.closed && m.start >= s.start - 1000 && m.start <= s.start + 300;
  const m = fits(s.motion0) ? s.motion0 : (perf && fits(perf.motion) && perf.motion.start >= s.start ? perf.motion : null);
  if (!m) return {};
  m.closed = true;
  return {
    motion_render_ms: round(m.render_ms),
    motion_next_raf_ms: round(m.commit_ms),
    settle_ms: round(m.settle_ms),
    settle_jobs_ms: m.jobs.slice(),
    settle_jobs_wait_ms: (m.jobs_wait || []).slice(),
  };
}

/**
 * @param {number} [at] 사건 시각(performance.now 기준) — 첫 간격을 여기서부터 잰다. 다시 보일 때 같은 visibilitychange 에서
 *   밀린 채팅을 그리는 일(chat.js)은 첫 rAF 앞에 끝나므로, 이벤트 시각부터 재야 그 비용이 첫 간격에 들어간다.
 */
function sampleEvent(trigger, at = performance.now(), ms = SAMPLE_MS) {
  if (!on || document.hidden) return null;
  if (ev) sendEventSample();
  const now = Math.min(at, performance.now());
  const perf = globalThis.__cviewPerf;
  ev = { trigger, start: now, until: now + ms, last: now, frames: [], joined: 0, joinedMax: 0, lines0: perf ? perf.chatLines : 0, raf: 0, extra: null, long01: 0, long13: 0, longAt: null, release: [], page0: currentPage() };
  // [47차] 채널 전환 표본은 그 3초 동안 무엇이 돌았는지(perfMark) 함께 적는다 — 45차 값으로 전환 render·커밋·전환 끝 일은
  //   모두 수 ms 였는데 0~1초 긴 프레임은 그대로 3~4개였다. 패인 명령·패인 메시지·채팅 연결·그리기의 시각과 시간을 남긴다.
  if (perf && (trigger === 'watch' || trigger === 'focus')) {
    ev.longAt = [];
    ev.motion0 = perf.motion || null; // 이 표본을 열 때의 전환 기록(motionFields)
    perf.marks = [];
    perf.markStart = now;
    startBusyProbe(ev);
    startIpcProbe(ev);
  }
  ev.raf = requestAnimationFrame(evLoop);
  return ev;
}

/**
 * [43차] 채널 전환 뒤 새 무대(단독 보기)·메인(포커스) 패인의 첫 새 영상 프레임 — 릴리스 실측의 player.latency 는 1초 간격이라
 *   '고른 뒤 첫 프레임까지'를 ±1초로만 볼 수 있었다. 패인 문서의 video 에 requestVideoFrameCallback 을 한 번 건다(없으면 playing).
 *   render 가 무대 패인을 바꾼 뒤에 찾도록 두 프레임 뒤에 건다.
 */
function noteStageFrame(s, selector) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (ev !== s) return;
    let v = null;
    try { v = document.querySelector(selector)?.contentDocument?.getElementById('video') || null; } catch { v = null; }
    if (!v) return;
    s.extra = { stage_warm: !v.paused && v.readyState >= 3, first_frame_ms: null };
    const done = () => { if (s.extra && s.extra.first_frame_ms == null) s.extra.first_frame_ms = round(performance.now() - s.start); };
    if (typeof v.requestVideoFrameCallback === 'function') {
      const id = v.requestVideoFrameCallback(done);
      s.release?.push(() => v.cancelVideoFrameCallback?.(id));
    } else {
      v.addEventListener('playing', done, { once: true });
      s.release?.push(() => v.removeEventListener('playing', done));
    }
    if (s.longAt) watchVideoFrames(s, v);
  }));
}

/**
 * [56차 D] 화면 이동(app.js navigateTo) — 채널 전환 표본(watch·focus)이 도는 중에 다른 화면으로 가면 그 자리에서 보낸다. 예전엔 3초를
 *   다 채워, 멀티라이브 전환의 프레임과 옮겨 간 홈의 프레임이 한 기록(page: home)에 섞였다. cut: 'navigate' 와 실제 창 길이(window_ms)를 남긴다.
 *   rAF 마다 화면을 묻지 않고 이동 경로가 알린다.
 */
export function notePerfNavigate(route) {
  if (!ev || (ev.trigger !== 'watch' && ev.trigger !== 'focus') || route === ev.page0) return;
  sendEventSample('navigate');
}

function currentPage() {
  const page = document.querySelector('.page:not([hidden])');
  return page ? page.dataset.page : (document.getElementById('viewer')?.hidden === false ? 'viewer' : null);
}

function pct(sorted, p) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;
}

const round = (v, d = 1) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

/** [56차 CORRECTNESS02] 패인 문서의 시청 세션 번호(player.html _watchSessionSerial) — 새 방송·재연결마다 오르고 내부 다시 불러오기(STAGE-4)는 잇는다. */
//   [CSP] 페이지 함수(player-metrics.js watchSessionSerial)를 직접 부른다 — 예전엔 eval 로 전역 let 을 읽었다.
function watchSerialOf(v) {
  try {
    const w = v.ownerDocument.defaultView;
    return typeof w.watchSessionSerial === 'function' ? w.watchSessionSerial() : null;
  } catch { return null; }
}

/** 영상 하나의 버퍼링(대기) 횟수·시간 — 처음 볼 때 한 번 건다. */
function watchVideo(v) {
  if (v.__cviewPerf) return v.__cviewPerf;
  const s = { count: 0, ms: 0, since: 0, serial: watchSerialOf(v), fresh: false };
  // [56차 CORRECTNESS02] 같은 <video> 를 새 방송·재연결이 다시 쓰면 앞 세션의 대기 기록을 새 행에 넘기지 않는다.
  //   fresh 는 다음 표본의 advancing 을 null 로(앞 세션 프레임 수와 비교하지 않게) 한다.
  s.roll = () => {
    const n = watchSerialOf(v);
    if (n === s.serial) return;
    s.serial = n; s.count = 0; s.ms = 0; s.since = 0; s.fresh = true;
  };
  v.addEventListener('waiting', () => { s.roll(); s.count += 1; if (!s.since) s.since = performance.now(); });
  const end = () => { s.roll(); if (s.since) { s.ms += performance.now() - s.since; s.since = 0; } };
  v.addEventListener('playing', end);
  v.addEventListener('pause', end);
  v.__cviewPerf = s;
  return s;
}

function playerStats() {
  const out = [];
  for (const f of document.querySelectorAll('iframe')) {
    let v = null;
    let w = null;
    try { v = f.contentDocument && f.contentDocument.getElementById('video'); w = f.contentWindow; } catch { continue; }
    if (!v || (!v.videoHeight && v.paused)) continue;
    const s = watchVideo(v);
    s.roll();
    const fresh = s.fresh;
    s.fresh = false;
    let buffer = 0;
    try {
      const b = v.buffered;
      for (let i = 0; i < b.length; i += 1) if (b.start(i) <= v.currentTime && v.currentTime <= b.end(i)) buffer = b.end(i) - v.currentTime;
    } catch { /* 무시 */ }
    let latency = null;
    let level = null;
    let target = null;
    let wall = null;
    try {
      // [CSP] 페이지 함수(player-metrics.js perfProbe)를 직접 부른다 — 예전엔 eval 로 전역 let(hls·_controllerTarget)을 읽었다.
      // target: 지금 겨누는 목표 지연 — 컨트롤러 주입값(백오프·메인 여유 포함), 없으면 hls.js 목표.
      // wall: 벽시계 지연 — 지금 보이는 장면의 EXT-X-PROGRAM-DATE-TIME 이 몇 초 전인가. hls.latency 는 hls.js 가
      //   아는 재생목록 끝(LL 파트 포함 여부에 따라 다르다) 기준이라 웹(LL-HLS)과 바로 비교할 수 없다.
      const probe = typeof w.perfProbe === 'function' ? w.perfProbe() : null;
      if (probe) ({ latency, level, wall, target } = probe);
    } catch { /* 플레이어 준비 전 */ }
    const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
    // 지난 표본 뒤로 그린 프레임이 늘었는가(41차) — paused 만으로는 실제로 그리는 패인을 '재생 0'으로 잘못 셌다.
    const totalFrames = q ? q.totalVideoFrames : null;
    const prevFrames = fresh ? null : lastFrames.get(v);
    if (totalFrames != null) lastFrames.set(v, totalFrames);
    const pane = f.closest('.ml-pane');
    const channel = (pane || f).dataset.perfChannel;
    out.push({
      where: f.id === 'player-frame' ? 'viewer' : pane ? `pane${pane.dataset.slot}` : 'other',
      tag: channel ? String(channel).slice(0, 6) : null, // player.net 의 tag 와 같은 이름
      target_s: round(target, 2),
      playing: !v.paused,
      advancing: totalFrames != null && prevFrames != null ? totalFrames > prevFrames : null,
      height: v.videoHeight,
      level,
      buffer_s: round(buffer, 2),
      latency_s: round(latency, 2),
      wall_s: round(wall, 2),
      rate: round(v.playbackRate, 3),
      dropped: q ? q.droppedVideoFrames : null,
      frames: q ? q.totalVideoFrames : null,
      stalls: s.count,
      stall_ms: Math.round(s.ms + (s.since ? performance.now() - s.since : 0)),
    });
    s.count = 0;
    s.ms = 0;
    if (s.since) s.since = performance.now();
  }
  return out;
}

function sendStartupOnce() {
  if (sentStartup) return;
  const mark = performance.getEntriesByName('cview:interactive')[0];
  if (!mark) return;
  sentStartup = true;
  const nav = performance.getEntriesByType('navigation')[0];
  api.perfLog('startup', {
    document_ms: performance.timeOrigin,
    page_to_interactive_ms: round(mark.startTime),
    dom_content_loaded_ms: nav ? round(nav.domContentLoadedEventEnd) : null,
    load_ms: nav ? round(nav.loadEventEnd) : null,
  }).catch(() => {});
}

function flush() {
  if (!on) return;
  sendStartupOnce();
  const sorted = frames.sort((a, b) => a - b);
  const perf = globalThis.__cviewPerf;
  // 사건 표본 도중 flush 가 오면 chat_lines 를 0 으로 돌리기 전에 그 표본의 기준을 옮긴다(창 안의 줄 수가 음수가 되지 않게)
  if (ev && perf) ev.lines0 -= perf.chatLines;
  api.perfLog('frames', {
    trigger: 'tick',
    document_ms: performance.timeOrigin,
    visible: !document.hidden,
    page: currentPage(),
    n: sorted.length,
    p50_ms: round(pct(sorted, 0.5)),
    p95_ms: round(pct(sorted, 0.95)),
    max_ms: sorted.length ? round(sorted[sorted.length - 1]) : null,
    // 잰 프레임이 없으면(숨김·rAF 멈춤) 0 이 아니라 null — '긴 프레임 없음'과 '재지 않음'을 구분한다
    long_50ms: sorted.length ? sorted.filter((x) => x > 50).length : null,
    // [42차] 숨김·가림을 건넌 조인 rAF 간격(>= JOINED_GAP_MS) — 위의 n·p50·최대·long_50ms 에서 뺐다
    joined_gaps: joined,
    joined_max_ms: joined ? round(joinedMax) : null,
    // [42차] 이 기록의 1초 표본 창 안에서 그린 채팅 줄(chat_lines 는 10초 합). 창이 덜 끝났으면 null
    chat_lines_window: windowLines,
    dom_nodes: document.getElementsByTagName('*').length,
    heap_mb: performance.memory ? round(performance.memory.usedJSHeapSize / 1048576) : null,
    ipc_events: perf ? perf.ipc : null,
    session_callbacks: perf?.sessionCallbacks ?? 0,
    session_received: perf?.sessionReceived ?? 0,
    session_consumed: perf?.sessionConsumed ?? 0,
    chat_lines: perf ? perf.chatLines : null,
  }).catch(() => {});
  if (perf) {
    perf.ipc = perf.chatLines = 0;
    perf.sessionCallbacks = perf.sessionReceived = perf.sessionConsumed = 0;
  }
  frames = [];
  joined = 0;
  joinedMax = 0;
  sampleFrames();
  const players = playerStats();
  if (players.length) api.perfLog('player', { players }).catch(() => {});
}

// 재생 요청 → 첫 라이브 프레임
// [55차 D] 기다리는 첫 프레임 리스너는 마지막 요청 하나만 — 예전엔 요청마다 옛 플레이어 영상에 달고 떼지 않아,
//   나중의 playing 한 번에 지난 요청들이 한꺼번에 기록됐다(끄기·새 요청에서 뗀다).
// [56차 CORRECTNESS03] 대상도 실제 무대로 — 메인 창의 cview:play 는 보통 멀티라이브 패인을 단독 무대에 올리는데 늘
//   #player-frame 만 봐서 계측이 빠졌다. 요청한 채널(data-perf-channel)이 무대(단독 보기 패인 또는 열린 시청 화면)에
//   오를 때까지 짧게 찾아 그 영상에 건다. 열기 실패·교체로 FIRST_FRAME_WAIT_MS 안에 못 찾거나 프레임이 안 오면 기록하지 않는다.
//   첫 표시 프레임(requestVideoFrameCallback)과 대체 신호(playing)는 via 로 구분한다.
const FIRST_FRAME_POLL_MS = 100;
const FIRST_FRAME_WAIT_MS = 20000;
let firstFrameOff = null;
function stageVideoFor(channelId) {
  const frames = [];
  const viewerEl = document.getElementById('viewer');
  const pf = document.getElementById('player-frame');
  if (pf && viewerEl && !viewerEl.hidden) frames.push(pf);
  const pane = document.querySelector('.ml-pane.ml-single-target iframe');
  if (pane) frames.push(pane);
  for (const f of frames) {
    const owner = f.closest('.ml-pane') || f;
    if (owner.dataset.perfChannel !== channelId) continue;
    try {
      const v = f.contentDocument && f.contentDocument.getElementById('video');
      if (v) return { v, where: f === pf ? 'viewer' : 'pane' };
    } catch { /* 문서 준비 전 */ }
  }
  return null;
}
function watchFirstFrame() {
  window.addEventListener('cview:play', (e) => {
    firstFrameOff?.();
    firstFrameOff = null;
    const channelId = e && e.detail && e.detail.channelId;
    if (!on || !channelId) return;
    const t0 = performance.now();
    let pollTimer = 0;
    let unhook = null;
    const off = () => {
      clearTimeout(pollTimer);
      pollTimer = 0;
      unhook?.();
      unhook = null;
      if (firstFrameOff === off) firstFrameOff = null;
    };
    firstFrameOff = off;
    const attach = (v, where) => {
      const done = (via) => {
        if (firstFrameOff !== off) return;
        off();
        api.perfLog('first_live_frame', { document_ms: performance.timeOrigin, ms: round(performance.now() - t0), via, where }).catch(() => {});
      };
      if (typeof v.requestVideoFrameCallback === 'function') {
        const id = v.requestVideoFrameCallback(() => done('vfc'));
        unhook = () => v.cancelVideoFrameCallback?.(id);
      } else {
        const onPlaying = () => done('playing');
        v.addEventListener('playing', onPlaying, { once: true });
        unhook = () => v.removeEventListener('playing', onPlaying);
      }
      // 프레임이 끝내 안 오면(열기 실패·멈춤) 남은 시간 뒤 뗀다
      pollTimer = setTimeout(off, Math.max(0, FIRST_FRAME_WAIT_MS - (performance.now() - t0)));
    };
    const poll = () => {
      pollTimer = 0;
      if (firstFrameOff !== off || !on) return;
      const hit = stageVideoFor(channelId);
      if (hit) { attach(hit.v, hit.where); return; }
      if (performance.now() - t0 >= FIRST_FRAME_WAIT_MS) { off(); return; }
      pollTimer = setTimeout(poll, FIRST_FRAME_POLL_MS);
    };
    poll();
  });
}

// 숨으면 진행 중인 표본을 끝낸다 — 숨김 동안 멈춘 rAF 가 다시 보일 때 옛 시각으로 이어 세지 않게
document.addEventListener('visibilitychange', (e) => {
  if (!on) return;
  if (document.hidden) { endSample(); dropEv(); } else sampleEvent('visible', e.timeStamp);
});

// [42차] 단독 보기 채널 고름 — 무대 채널(watchId)이 바뀔 때(그리드에서 단독 보기로 들어갈 때 포함). 디버그 로그가 꺼져 있으면 비교 하나로 끝난다.
let lastWatchId = null;
let lastFocusMain = null;
// [43차] 채널 전환 표본은 3초 — 릴리스 실측에서 watch 뒤 긴 프레임이 0~1초 88%·1~3초 56%·3~6초 16% 였다.
const SWITCH_SAMPLE_MS = 3000;
// [56차 D] 보조 창(?w=…)은 멀티라이브 무대를 그리지 않는다 — 메인 창의 전환을 제 표본(page=chat 등)으로 남기고 탐침 IPC 까지
//   더했다. 전환 표본은 무대를 그리는 메인 창에서만 연다(보조 창의 주기·가시성 표본은 그대로).
const AUX_WINDOW = typeof location !== 'undefined' && Boolean(new URLSearchParams(location.search).get('w'));
function watchWatchChanges() {
  if (AUX_WINDOW) return;
  listen(Events.multiLiveState, (s) => {
    const id = s && s.watchId ? s.watchId : null;
    // 포커스 배치에서 다른 패인을 메인으로 고름('focus') — 단독 보기가 아닐 때만.
    const main = s && !id && s.layout === 'focus' ? (s.focusMainId || s.selectedId || null) : null;
    const focusChanged = main && lastFocusMain && main !== lastFocusMain;
    lastFocusMain = main;
    if (id === lastWatchId) {
      if (focusChanged) {
        const e = sampleEvent('focus', performance.now(), SWITCH_SAMPLE_MS);
        if (e) noteStageFrame(e, '.ml-stage.ml-focus .ml-pane.ml-first iframe');
      }
      return;
    }
    lastWatchId = id;
    if (!id) return;
    const e = sampleEvent('watch', performance.now(), SWITCH_SAMPLE_MS);
    if (e) noteStageFrame(e, '.ml-pane.ml-single-target iframe');
  });
}

function start() {
  if (on) return;
  on = true;
  globalThis.__cviewPerf = { ipc: 0, chatLines: 0 };
  frames = [];
  // (감사 DC2) 껐다 켜면 지난 실행의 조인 간격·창 줄 수가 첫 기록에 섞였다 — 새로 시작한다.
  joined = 0;
  joinedMax = 0;
  windowLines = null;
  sampleFrames();
  timer = setInterval(flush, FLUSH_MS);
  sendStartupOnce();
}

function stop() {
  on = false;
  endSample();
  dropEv();
  firstFrameOff?.();
  firstFrameOff = null;
  clearInterval(timer);
  delete globalThis.__cviewPerf;
}

/**
 * [CSP] 메인 문서의 CSP 위반(막힌 이미지·연결 호스트, eval 등)을 디버그 로그(`ui.csp`)와 콘솔에 남긴다 — img-src·connect-src 를
 *   실제 쓰는 호스트로 좁혔으므로(tauri.conf.json) 예상 못 한 호스트가 오면 여기서 보인다. 같은 (지시어, 출처)는 한 번만, 최대 20건.
 *   디버그 로그가 꺼져 있으면 Rust perf_log 가 버린다.
 */
function watchCspViolations() {
  const seen = new Set();
  document.addEventListener('securitypolicyviolation', (e) => {
    const directive = e.effectiveDirective || e.violatedDirective || '?';
    let blocked = String(e.blockedURI || '');
    try { if (/^https?:/.test(blocked)) blocked = new URL(blocked).origin; } catch { /* 그대로 */ }
    const key = `${directive} ${blocked}`;
    if (seen.has(key) || seen.size >= 20) return;
    seen.add(key);
    console.warn('CSP 위반', directive, blocked);
    api.perfLog('csp', { directive, blocked, source: String(e.sourceFile || '').slice(-80), line: e.lineNumber || 0 }).catch(() => {});
  });
}

export async function installPerfCollector() {
  watchCspViolations();
  watchFirstFrame();
  watchWatchChanges();
  listen('perf://enabled', (enabled) => (enabled ? start() : stop()));
  try {
    const s = await api.perfLogStatus();
    if (s && s.enabled) start();
  } catch { /* 앱 밖 */ }
}
