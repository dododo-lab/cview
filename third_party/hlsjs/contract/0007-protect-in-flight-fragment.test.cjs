// 0007: 뒤 버퍼 정리 뒤 축출 감지가 받거나 해석 중인 조각을 지우지 않는다(protectInFlightFragment).
//   파트로 받는 조각은 버퍼에 붙기 전까지 fragment-tracker 에 `loaded: null, buffered: false` 로 있다. 뒤 버퍼 정리(BUFFER_FLUSHED)가
//   transmux 완료(elementaryStreams 기록)와 flush 사이에 끝나면 afterBufferFlushed → detectEvictedFragments 가 그 항목을 지우면서
//   elementaryStreams 까지 비워, flush 의 updateLevelTiming 이 "Found no media" 를 내고 세그먼트 전체를 GAP 으로 만들었다
//   (0.4.30 실시간 로그: 파트 내용은 styp,moof,mdat,emsg tr[1:30 2:48] 로 정상).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Hls, loadedHls, loadLevel } = require('./harness.cjs');

function llPlaylist() {
  let text = '#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-TARGETDURATION:2\n'
    + '#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=3.0\n#EXT-X-PART-INF:PART-TARGET=1.000000\n'
    + '#EXT-X-MEDIA-SEQUENCE:100\n';
  for (let sn = 100; sn < 106; sn++) text += `#EXTINF:2.000,\nseg${sn}.m4v\n`;
  text += '#EXT-X-PART:DURATION=1.000000,URI="seg106_0.m4v",INDEPENDENT=YES\n';
  text += '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="seg106_1.m4v"\n';
  return text;
}

const EMPTY = { length: 0, start() { throw new Error('empty'); }, end() { throw new Error('empty'); } };

/** 106 의 파트 0 을 받아 transmux 가 끝난(PARSING, elementaryStreams 기록) 상태에서 뒤 버퍼 정리가 끝난다. */
function raceAfterTransmuxComplete(config, state = 'PARSING') {
  const f = loadedHls({ lowLatencyMode: true, ...config });
  const details = loadLevel(f, llPlaylist());
  const sc = f.hls.streamController;
  const part = details.partList.find((p) => p.fragment.sn === 106 && p.index === 0);
  assert.ok(part, '파트 106/0');
  const frag = part.fragment;
  f.hls.trigger(Hls.Events.FRAG_LOADED, { frag, part, payload: new ArrayBuffer(8), networkDetails: null });
  assert.equal(sc.fragmentTracker.getState(frag), 'APPENDING', '받은 조각은 추적된다');
  sc.fragCurrent = frag;
  sc.state = state;
  // transmux 가 오류 없이 끝난 transmuxer(Found no media 판정은 error === null 일 때). reset 은 destroy 경로가 부른다.
  sc.transmuxer = { error: null, destroy() {}, reset() {} };
  frag.setElementaryStreamInfo('audiovideo', part.start, part.end, part.start, part.end);
  sc.afterBufferFlushed({ buffered: EMPTY }, 'audiovideo');
  return { f, sc, frag };
}

/** 워커의 flush 메시지 — updateLevelTiming 이 elementaryStreams 로 판정한다. */
function flushPart0(sc) {
  sc._handleTransmuxerFlush({ level: 0, sn: 106, part: 0, id: 1, partial: true });
}

test('기본값은 업스트림과 같다: 해석 중인 조각의 elementaryStreams 가 지워진다(경합 재현)', () => {
  const s = raceAfterTransmuxComplete({});
  try {
    assert.equal(s.frag.elementaryStreams.audiovideo, null, '업스트림은 지운다 → flush 에서 Found no media');
    assert.equal(s.sc.fragmentTracker.getState(s.frag), 'NOT_LOADED');
  } finally { s.f.hls.destroy(); }
});

test('기본값: 이어지는 flush 가 정상 파트를 "Found no media" 로 판정하고 세그먼트를 GAP 으로 만든다(실제 증상)', () => {
  const s = raceAfterTransmuxComplete({});
  try {
    flushPart0(s.sc);
    assert.ok(s.f.errors.some((e) => /Found no media/.test(e.error?.message || '')), JSON.stringify(s.f.errors.map((e) => e.details)));
    assert.equal(s.frag.gap, true);
  } finally { s.f.hls.destroy(); }
});

test('켜면 flush 가 정상 처리된다: 오류도 GAP 도 없다', () => {
  const s = raceAfterTransmuxComplete({ protectInFlightFragment: true });
  try {
    flushPart0(s.sc);
    assert.deepEqual(s.f.errors.map((e) => e.details), []);
    assert.equal(s.sc.state, 'PARSED');
    assert.ok(!s.frag.gap);
  } finally { s.f.hls.destroy(); }
});

test('켜면 같은 조각(키 type_level_sn)이면 객체가 달라도 남기고, 다른 레벨의 같은 sn 은 지운다', () => {
  for (const [level, want] of [[0, 'APPENDING'], [1, 'NOT_LOADED']]) {
    const f = loadedHls({ lowLatencyMode: true, protectInFlightFragment: true });
    try {
      const details = loadLevel(f, llPlaylist());
      const sc = f.hls.streamController;
      const part = details.partList.find((p) => p.fragment.sn === 106 && p.index === 0);
      const frag = part.fragment;
      f.hls.trigger(Hls.Events.FRAG_LOADED, { frag, part, payload: new ArrayBuffer(8), networkDetails: null });
      const clone = Object.assign(Object.create(Object.getPrototypeOf(frag)), frag);
      clone.level = level;
      sc.fragCurrent = clone;
      sc.state = 'PARSING';
      sc.afterBufferFlushed({ buffered: EMPTY }, 'audiovideo');
      assert.equal(sc.fragmentTracker.getState(frag), want, `fragCurrent level ${level}`);
    } finally { f.hls.destroy(); }
  }
});

for (const state of ['FRAG_LOADING', 'PARSING', 'PARSED']) {
  test(`켜면 ${state} 인 fragCurrent 는 축출에서 빠진다`, () => {
    const s = raceAfterTransmuxComplete({ protectInFlightFragment: true }, state);
    try {
      assert.ok(s.frag.elementaryStreams.audiovideo, 'elementaryStreams 를 지키면 flush 가 정상 처리된다');
      assert.equal(s.sc.fragmentTracker.getState(s.frag), 'APPENDING');
    } finally { s.f.hls.destroy(); }
  });
}

test('켜도 받는 중이 아닌(IDLE) 미버퍼 항목은 업스트림처럼 지운다', () => {
  const s = raceAfterTransmuxComplete({ protectInFlightFragment: true }, 'IDLE');
  try {
    assert.equal(s.frag.elementaryStreams.audiovideo, null);
    assert.equal(s.sc.fragmentTracker.getState(s.frag), 'NOT_LOADED');
  } finally { s.f.hls.destroy(); }
});

test('켜도 fragCurrent 가 아닌 다른 미버퍼 조각은 지운다', () => {
  const f = loadedHls({ lowLatencyMode: true, protectInFlightFragment: true });
  try {
    const details = loadLevel(f, llPlaylist());
    const sc = f.hls.streamController;
    const stale = details.fragments.find((x) => x.sn === 104);
    const part = details.partList.find((p) => p.fragment.sn === 106 && p.index === 0);
    f.hls.trigger(Hls.Events.FRAG_LOADED, { frag: stale, part: null, payload: new ArrayBuffer(8), networkDetails: null });
    sc.fragmentTracker.fragments[`main_${stale.level}_${stale.sn}`].loaded = null; // 취소된 로드처럼
    sc.fragCurrent = part.fragment;
    sc.state = 'PARSING';
    sc.afterBufferFlushed({ buffered: EMPTY }, 'audiovideo');
    assert.equal(sc.fragmentTracker.getState(stale), 'NOT_LOADED');
  } finally { f.hls.destroy(); }
});
