// 시청 화면 컨트롤 — 재생 정보 칸 줄(순수 함수): 플레이어 지표·첫 재생·재버퍼·재생 엔진 진단·프록시 공급.
// 예전엔 viewer-controls.js 에 있던 것이다(모듈 분할) — viewer-controls.js 가 다시 내보내고, 멀티라이브 패인 재생 정보 시트도 쓴다.

/**
 * 재생 정보 칸 줄 — 플레이어 지표(metrics, 2초)에서 사람이 읽을 값만. 순수 함수. 모르는 값은 '—'.
 * @returns {Array<[string, string]>}
 */
export function playbackStatsRows(m = {}) {
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const mbps = (bps) => (num(bps) && bps > 0 ? `${(bps / 1e6).toFixed(bps >= 1e7 ? 0 : 1)}Mbps` : '—');
  const sec = (x) => (num(x) !== null && x >= 0 ? `${x.toFixed(1)}초` : '—');
  const w = num(m.videoWidth) || 0;
  const h = num(m.videoHeight) || 0;
  const dropped = num(m.droppedFramesTotal);
  const decoded = num(m.decodedFramesTotal);
  const frames = dropped !== null && decoded
    ? `${dropped.toLocaleString('ko-KR')} / ${decoded.toLocaleString('ko-KR')} (${((dropped / decoded) * 100).toFixed(dropped / decoded < 0.001 ? 2 : 1)}%)`
    : '—';
  const part = num(m.partDurationSeconds);
  const rate = num(m.playbackRate);
  return [
    ['해상도', w && h ? `${w}×${h}${m.videoCodec ? ` · ${m.videoCodec}` : ''}` : '—'],
    ['화질 비트레이트', mbps(m.currentLevelBitrateBps)],
    ['대역폭 추정', mbps(m.bandwidthEstimateBps)],
    ['지연', sec(num(m.latency) > 0 ? m.latency : null)],
    ['앞 버퍼', sec(m.bufferAheadSeconds)],
    ['재생 속도', rate ? `${Math.round(rate * 1000) / 1000}배` : '—'],
    ['버린 프레임', frames],
    ['저지연(LL-HLS)', m.llActive ? `켜짐${part > 0 ? ` · 파트 ${part.toFixed(2)}초` : ''}` : '꺼짐'],
    ['되감기 재생', m.timeshift ? '예' : '아니요'],
    ...startupRows(m),
  ];
}

/**
 * 첫 재생·재버퍼 줄(29차, 플레이어 지표 startupFirstFrameMs·startupFirstFragmentMs·rebufferCount·rebufferSeconds · 30차
 * longestRebufferSeconds·stallRecoveries·fullReloads·fatalRecoveries·firstFrameFromPlayIntent) — 시청 화면
 * 재생 정보 칸과 멀티라이브 패인 재생 정보 시트가 같이 쓴다. 순수 함수. 모르는 값(없음·-1)은 '—'.
 */
export function startupRows(m = {}) {
  const ms = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
  const frame = ms(m.startupFirstFrameMs);
  const frag = ms(m.startupFirstFragmentMs);
  const fmt = (x) => (x >= 1000 ? `${(x / 1000).toFixed(2)}초` : `${Math.round(x)}ms`);
  // 30차 — 멈춘 채 실은 로드(이어 보기 등)는 페이지가 첫 장 시간을 재생을 누른 때부터 잰다(getPlaybackTimings().firstFrameFromPlayIntent).
  const fromPlay = frame !== null && m.firstFrameFromPlayIntent === true ? ' (재생 누른 뒤)' : '';
  const first = frame !== null ? `${fmt(frame)}${fromPlay}${frag !== null ? ` (첫 조각 ${fmt(frag)})` : ''}` : (frag !== null ? `첫 조각 ${fmt(frag)}` : '—');
  const count = typeof m.rebufferCount === 'number' && Number.isFinite(m.rebufferCount) ? m.rebufferCount : null;
  const secs = typeof m.rebufferSeconds === 'number' && Number.isFinite(m.rebufferSeconds) ? m.rebufferSeconds : 0;
  const rebuf = count === null ? '—' : count === 0 ? '없음' : `${count.toLocaleString('ko-KR')}번 · ${secs.toFixed(1)}초`;
  const rows = [['첫 재생', first], ['재버퍼', rebuf]];
  // 30차 페이지 지표 — 가장 길었던 재버퍼·자가복구(스톨 복구 단계 합 + 치명 오류 복구, 그중 전체 다시 불러오기). 0·없음(예전 페이지)은 뺀다.
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
  const longest = num(m.longestRebufferSeconds);
  if (count > 0 && longest !== null && longest > 0) rows.push(['가장 긴 재버퍼', `${longest.toFixed(1)}초`]);
  const recovered = (num(m.stallRecoveries) || 0) + (num(m.fatalRecoveries) || 0);
  const reloads = num(m.fullReloads) || 0;
  if (recovered > 0) rows.push(['자가복구', `${recovered.toLocaleString('ko-KR')}번${reloads > 0 ? ` (다시 불러오기 ${reloads.toLocaleString('ko-KR')}번)` : ''}`]);
  return rows;
}

const PHASE_LABEL = {
  idle: '대기', loadingInfo: '방송 정보', loadingManifest: '재생 목록', connecting: '연결 중', playing: '재생 중', paused: '일시정지',
  buffering: '버퍼링', reconnecting: '재연결 중', streamEnded: '방송 종료', error: '오류',
};
const SYNC_LABEL = { idle: '대기', synced: '맞춤', catchingUp: '따라잡는 중', slowingDown: '늦추는 중', seekRequired: '건너뛰기 필요' };
const OUTCOME_LABEL = { success: '성공', retry: '재시도', clientAbort: '클라이언트 이탈', upstreamError: '상류 오류', httpError: 'HTTP 오류', encodedRangeRejected: '범위 거절', rangeIgnoredUnknownLength: '범위 무시(길이 모름)' };

/**
 * 재생 정보 칸의 '재생 엔진' 줄 — 코디네이터 진단(player_stream_diagnostics). 순수 함수. 없으면(재생 중 아님) 빈 배열.
 * @returns {Array<[string, string]>}
 */
export function diagnosticsRows(d) {
  if (!d || typeof d !== 'object') return [];
  const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const ms = (x) => (n(x) !== null && x > 0 ? `${Math.round(x)}ms` : '—');
  const phase = d.phase && typeof d.phase === 'object' ? d.phase : { phase: d.phase };
  const up = n(d.uptimeSeconds);
  const upText = up === null ? '—' : `${Math.floor(up / 3600) ? `${Math.floor(up / 3600)}시간 ` : ''}${Math.floor((up % 3600) / 60)}분 ${Math.floor(up % 60)}초`;
  const q = d.quality;
  const rows = [
    ['재생 단계', `${PHASE_LABEL[phase.phase] || phase.phase || '—'}${phase.message ? ` · ${phase.message}` : ''}${d.userPaused ? ' (사용자 멈춤)' : ''}${d.timeShiftActive ? ' · 되감기' : ''}`],
    ['엔진 화질', q ? `${q.name || ''}${q.resolution ? ` (${q.resolution})` : ''}${n(q.frameRate) ? ` · ${Math.round(q.frameRate)}fps` : ''}` : '—'],
    ['재생 시간', upText],
    ['재연결', d.reconnecting ? `중 · ${n(d.reconnectAttempt) ?? 0}/${n(d.reconnectMaxAttempts) ?? 0}회` : '아니요'],
    ['재생 목록 실패', String(n(d.manifestRefreshFailures) ?? 0)],
  ];
  const l = d.latency;
  if (l) {
    rows.push(
      ['지연 맞춤', `${SYNC_LABEL[l.syncState] || l.syncState || '—'}${l.syncRunning ? '' : ' (꺼짐)'} · ${n(l.playbackRate) ? `${Math.round(l.playbackRate * 1000) / 1000}배` : '—'}${l.oscillationCapped ? ' · 흔들림 제한' : ''}`],
      ['목표 지연', `${n(l.targetLatency) !== null ? `${l.targetLatency.toFixed(1)}초` : '—'}${n(l.effectiveTargetLatency) !== null && Math.abs(l.effectiveTargetLatency - l.targetLatency) > 0.05 ? ` → ${l.effectiveTargetLatency.toFixed(1)}초` : ''}${n(l.backoffSeconds) > 0 ? ` (+${l.backoffSeconds.toFixed(1)}초 여유)` : ''}`],
      ['평균 지연', n(l.ewmaLatency) > 0 ? `${l.ewmaLatency.toFixed(1)}초 · 최대 ${n(l.effectiveMaxRate) ? `${l.effectiveMaxRate}배` : '—'}` : '—'],
      ['재버퍼(60초)', `${n(l.recentRebuffers) ?? 0}번`],
    );
  }
  const p = d.proxy;
  if (p && p.active) {
    const mb = (b) => (n(b) !== null ? `${(b / 1048576).toFixed(b >= 1048576 * 100 ? 0 : 1)}MB` : '—');
    const outcomes = (p.recentOutcomes || []).map((o) => `${OUTCOME_LABEL[o.outcome] || o.outcome} ${o.count}`).join(' · ');
    rows.push(
      ['프록시 요청', `${(n(p.totalRequests) ?? 0).toLocaleString('ko-KR')}개 · 오류 ${n(p.errorCount) ?? 0}(${((n(p.errorRate) ?? 0) * 100).toFixed(1)}%)${n(p.consecutive403) > 0 ? ` · 연속 403 ${p.consecutive403}` : ''}`],
      ['받은·보낸 양', `${mb(p.bytesReceived)} / ${mb(p.bytesServed)} · 연결 ${n(p.activeConnections) ?? 0}`],
      ['응답 시간', `평균 ${ms(p.avgResponseMs)} · 최대 ${ms(p.maxResponseMs)}`],
      ['조각 받기', `${ms(p.avgSegmentFetchMs)} (첫 바이트 ${ms(p.avgSegmentTtfbMs)}, ${n(p.segmentSamples) ?? 0}개)`],
    );
    if (outcomes) rows.push(['최근 전송', outcomes]);
    rows.push(...supplyRows(p));
  } else if (p) {
    rows.push(['프록시', '쓰지 않음']);
  }
  return rows;
}

/**
 * 프록시 공급 진단 줄(29차, 코어 supplyGapsClient·supplyGapsUpstream·slowSegments·connectionResets · 30차 truncatedSegments·clientAborts) — 끊김이 재생기(받는 쪽)
 * 탓인지 CDN(상류) 탓인지. 시청 화면 칸과 멀티라이브 패인 시트가 같이 쓴다. 순수 함수. 값이 없는(예전 코어) 칸은 뺀다.
 */
export function supplyRows(p) {
  if (!p) return [];
  const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const rows = [];
  const client = n(p.supplyGapsClient);
  const upstream = n(p.supplyGapsUpstream);
  if (client !== null || upstream !== null) {
    rows.push(['공급 끊김', (client || 0) + (upstream || 0) === 0 ? '없음' : `재생기 쪽 ${client ?? 0}번 · CDN 쪽 ${upstream ?? 0}번`]);
  }
  if (n(p.slowSegments) !== null) rows.push(['느린 조각', `${p.slowSegments}개`]);
  if (n(p.connectionResets) !== null) rows.push(['연결 재설정', `${p.connectionResets}번`]);
  // 30차 코어 — 끝까지 받지 못하고 잘린 조각, 재생기가 받다 버린 요청(채널 전환·seek·화질 바꿈). 값이 없는(예전 코어) 칸은 뺀다.
  if (n(p.truncatedSegments) !== null) rows.push(['잘린 조각', `${p.truncatedSegments}개`]);
  if (n(p.clientAborts) !== null) rows.push(['받다 버린 요청', `${p.clientAborts}번`]);
  return rows;
}
