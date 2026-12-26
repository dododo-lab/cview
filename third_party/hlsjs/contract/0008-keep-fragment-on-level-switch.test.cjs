// 0008: 앞 버퍼가 얇으면 다른 레벨 재생목록이 도착해도(LEVEL_LOADED) 받던 조각을 끊지 않는다(levelSwitchKeepFragMaxBuffer).
//   업스트림 stream-controller.onLevelLoaded 는 받던 조각의 레벨이 새 재생목록 레벨과 다르면 늘 abortCurrentFrag 한다. 앱이 화질 상한을
//   loadLevel(버퍼 그대로)로 바꿔도, 새 레벨 재생목록이 오는 순간 받던 1080p 조각이 취소됐다(networkError "aborted"). 라이브 끝 근처라
//   같은 구간을 360p 로 다시 기다리는 동안 앞 버퍼 2.8초가 바닥나 약 2초 멈췄다(0.4.33 05:26:50 창 가림 60초 상한).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Hls, xhrs, livePlaylist } = require('./harness.cjs');

const MASTER = '#EXTM3U\n'
  + '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360\n360.m3u8\n'
  + '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080\n1080.m3u8\n';

const ranges = (list) => ({ length: list.length, start: (i) => list[i][0], end: (i) => list[i][1] });

function loadPlaylist(hls, index) {
  const level = hls.levels[index];
  hls.trigger(Hls.Events.LEVEL_LOADING, { id: index, level: index, pathwayId: '', levelInfo: level,
    url: `https://example.invalid/${level.height}.m3u8`, deliveryDirectives: null });
  xhrs.at(-1).complete(200, livePlaylist({ targetDuration: 2, segment: 1, count: 20 }));
}

/**
 * 1080p(레벨 1) 조각을 받는 중에 360p(레벨 0) 재생목록이 도착한다. `ahead` — 재생 위치 앞 버퍼(초).
 * 반환: 받던 조각이 끊겼는지와 스트림 컨트롤러 상태.
 */
function switchWhileLoading(config, ahead, state = 'FRAG_LOADING') {
  const hls = new Hls({ autoStartLoad: false, ...config });
  try {
    hls.loadSource('https://example.invalid/master.m3u8');
    xhrs.at(-1).complete(200, MASTER);
    loadPlaylist(hls, 1);
    const sc = hls.streamController;
    const details = hls.levels[1].details;
    assert.ok(details, '1080p 재생목록');
    const frag = details.fragments.at(-1);
    let aborted = false;
    frag.loader = { abort() { aborted = true; }, destroy() {}, stats: frag.stats };
    const currentTime = frag.start - ahead;
    sc.media = { currentTime, paused: false, buffered: ranges([[currentTime - 6, frag.start]]), readyState: 4 };
    sc._hasEnoughToStart = true;
    sc.fragCurrent = frag;
    sc.state = state;
    hls.loadLevel = 0;   // 앱의 절약 상한 — 버퍼를 비우지 않는 manualLevel
    loadPlaylist(hls, 0);
    return { aborted, fragCurrent: sc.fragCurrent, frag, state: sc.state };
  } finally {
    hls.destroy();
  }
}

/** 받던 조각이 끊기고 새 레벨(0) 조각을 처음부터 다시 요청했다. */
function assertAbortedToNewLevel(r) {
  assert.equal(r.aborted, true, '받던 1080p 조각이 끊긴다');
  assert.notEqual(r.fragCurrent, r.frag);
  if (r.fragCurrent) assert.equal(r.fragCurrent.level, 0, '같은 자리를 360p 로 다시 받는다');
}

test('기본값은 업스트림과 같다: 얇은 버퍼에서도 새 레벨 재생목록이 오면 받던 조각을 끊고 새 레벨로 다시 받는다(재현)', () => {
  assertAbortedToNewLevel(switchWhileLoading({}, 2.8));
});

test('켜면 앞 버퍼가 상한 이하일 때 받던 조각을 끝까지 받는다', () => {
  const r = switchWhileLoading({ levelSwitchKeepFragMaxBuffer: 4 }, 2.8);
  assert.equal(r.aborted, false);
  assert.equal(r.fragCurrent, r.frag);
  assert.equal(r.state, 'FRAG_LOADING');
});

test('켜도 앞 버퍼가 상한보다 길면(되감기 등) 업스트림처럼 끊어 빨리 바꾼다', () => {
  assertAbortedToNewLevel(switchWhileLoading({ levelSwitchKeepFragMaxBuffer: 4 }, 12));
});

test('켜도 다시 받기를 기다리는 조각(FRAG_LOADING_WAITING_RETRY)은 업스트림처럼 끊는다', () => {
  const r = switchWhileLoading({ levelSwitchKeepFragMaxBuffer: 4 }, 2.8, 'FRAG_LOADING_WAITING_RETRY');
  assert.equal(r.aborted, true);
});

// 0008 보완: 받던 조각을 남기면 그 이전 레벨 조각의 오류가 이미 다른 레벨로 옮긴 뒤에 난다. 업스트림 getLevelSwitchAction 은 지금
// 레벨(loadLevel)을 후보에서 빼므로, 남은 후보가 자동 상한·벌점에 모두 걸리면 대체 레벨이 없다며 fragParsingError 가 치명이 됐다
// (화면 검사 player-stability: 360p 고정·상한 480p 에서 360p 조각이 깨진 채 480p 로 옮긴 뒤 → 치명 → hls 해제).
const MASTER3 = '#EXTM3U\n'
  + '#EXT-X-STREAM-INF:BANDWIDTH=696000,RESOLUTION=640x360\n360.m3u8\n'
  + '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480\n480.m3u8\n'
  + '#EXT-X-STREAM-INF:BANDWIDTH=3192000,RESOLUTION=1280x720\n720.m3u8\n';

/** 360p(0) 조각이 깨졌는데 이미 480p(1)로 옮긴 뒤다. 자동 상한 1(앱의 360p 고정 상한). 반환: 오류 데이터와 고정 상태. */
function staleLevelError(config, manual) {
  const hls = new Hls({ autoStartLoad: false, ...config });
  const errors = [];
  hls.on(Hls.Events.ERROR, (_, data) => errors.push(data));
  try {
    hls.loadSource('https://example.invalid/master.m3u8');
    xhrs.at(-1).complete(200, MASTER3);
    for (const index of [0, 1]) loadPlaylist(hls, index);
    hls.autoLevelCapping = 1;
    if (manual) hls.loadLevel = 1; else hls.nextLoadLevel = 1;
    assert.equal(hls.loadLevel, 1);
    const frag = hls.levels[0].details.fragments.at(-1);
    hls.trigger(Hls.Events.ERROR, { type: Hls.ErrorTypes.MEDIA_ERROR, details: Hls.ErrorDetails.FRAG_PARSING_ERROR,
      fatal: false, frag, error: new Error('Failed to find demuxer') });
    return { data: errors.at(-1), manualLevel: hls.manualLevel, loadLevel: hls.loadLevel };
  } finally {
    hls.destroy();
  }
}

for (const manual of [false, true]) {
  const mode = manual ? '고정(loadLevel)' : '자동';
  test(`기본값은 업스트림과 같다: ${mode} 480p 로 옮긴 뒤 끝난 360p 조각의 해석 오류는 대체 레벨이 없어 치명이다(재현)`, () => {
    const r = staleLevelError({}, manual);
    assert.equal(r.data.fatal, true);
  });

  test(`켜면 ${mode} 480p 로 옮긴 뒤 끝난 360p 조각의 해석 오류는 지금 레벨에 머물고 치명이 아니다`, () => {
    const r = staleLevelError({ levelSwitchKeepFragMaxBuffer: 4 }, manual);
    assert.equal(r.data.fatal, false);
    assert.equal(r.data.errorAction.nextAutoLevel, 1);
    assert.equal(r.loadLevel, 1);
    assert.equal(r.manualLevel, manual ? 1 : -1, '고정은 풀지 않는다');
  });
}
