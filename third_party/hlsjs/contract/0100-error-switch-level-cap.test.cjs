// 앱 계약(패치 아님): 오류 복구가 수동 고정을 풀 때 대체 레벨은 autoLevelCapping 이하에서만 고른다.
//   player-quality.js levelLockCapIndex 가 이 계약에 기대어 멀티라이브 고정 패인(360p·480p)의 상한을 고정 목표로 건다.
//   ErrorController.getLevelSwitchAction 은 GAP·조각 실패 때 `loadLevel = -1` 로 고정을 풀고 minAutoLevel..maxAutoLevel 에서
//   지금 레벨 바로 아래부터 내려가다 0 다음엔 맨 위로 넘어간다. 상한이 없으면(-1) 목표가 맨 아래거나 아래 레벨이 벌점 중일 때
//   1080p 를 고른다(0.4.30 실시간 로그 — 비메인 패인이 10초쯤 1080p 로 튐). errorPenaltyExpireMs 가 지나면 벌점 레벨도 다시 후보다.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Hls, xhrs, livePlaylist, advance } = require('./harness.cjs');

const HEIGHTS = [[640, 360, 1000000], [854, 480, 1500000], [1280, 720, 3000000], [1920, 1080, 8000000]];
const MASTER = '#EXTM3U\n' + HEIGHTS.map(([w, h, rate]) =>
  `#EXT-X-STREAM-INF:BANDWIDTH=${rate},RESOLUTION=${w}x${h}\n${h}.m3u8\n`).join('');
const TOP = HEIGHTS.length - 1;

/** 4레벨 매니페스트를 싣고 `target` 레벨에 고정한 Hls. 그 레벨 재생목록도 실어 실제 조각으로 오류를 낸다. */
function pinned(target, config = {}) {
  const hls = new Hls({ autoStartLoad: false, ...config });
  const errors = [];
  const loaded = [];
  hls.on(Hls.Events.ERROR, (_, data) => errors.push(data));
  hls.on(Hls.Events.LEVEL_LOADED, (_, data) => loaded.push(data));
  hls.loadSource('https://example.invalid/master.m3u8');
  xhrs.at(-1).complete(200, MASTER);
  assert.equal(hls.levels.length, HEIGHTS.length);
  hls.loadLevel = target;
  const level = hls.levels[target];
  hls.trigger(Hls.Events.LEVEL_LOADING, { id: target, level: target, pathwayId: '', levelInfo: level,
    url: `https://example.invalid/${HEIGHTS[target][1]}.m3u8`, deliveryDirectives: null });
  xhrs.at(-1).complete(200, livePlaylist({ targetDuration: 2, segment: 2, count: 8 }));
  const details = loaded.at(-1)?.details;
  assert.ok(details, '고정 레벨 재생목록');
  return { hls, errors, frag: details.fragments[4] };
}

/** 고정 레벨의 조각에서 비치명 오류를 낸다. 반환: ErrorController 가 고른 다음 로드 레벨. */
function fail(f, details) {
  f.hls.trigger(Hls.Events.ERROR, {
    type: details === Hls.ErrorDetails.FRAG_PARSING_ERROR ? Hls.ErrorTypes.MEDIA_ERROR : Hls.ErrorTypes.NETWORK_ERROR,
    details, fatal: false, frag: f.frag, error: new Error(details),
  });
  return f.hls.nextLoadLevel;
}

const penalize = (hls, index) => { hls.levels[index].loadError = 1; hls.levels[index].loadErrorTime = performance.now(); };

for (const details of ['fragGap', 'fragParsingError']) {
  test(`${details}: 상한이 없으면 고정이 풀리며 맨 아래 목표(360p)가 1080p 로 튄다(재현)`, () => {
    const f = pinned(0);
    try {
      assert.equal(fail(f, details), TOP);
      assert.equal(f.hls.autoLevelEnabled, true, '고정이 풀린다');
    } finally { f.hls.destroy(); }
  });

  test(`${details}: 상한이 없으면 아래 레벨이 벌점일 때 480p 목표도 1080p 로 튄다(재현)`, () => {
    const f = pinned(1);
    try {
      penalize(f.hls, 0);
      assert.equal(fail(f, details), TOP);
    } finally { f.hls.destroy(); }
  });

  test(`${details}: 상한 = 고정 목표면 대체 레벨이 상한 이하다(아래로)`, () => {
    const f = pinned(2);
    try {
      f.hls.autoLevelCapping = 2;
      assert.equal(fail(f, details), 1);
      assert.ok(!f.errors.at(-1).fatal);
    } finally { f.hls.destroy(); }
  });

  test(`${details}: 맨 아래 목표는 상한을 한 단계 위로 두면 그 레벨로만 간다(앱 규칙)`, () => {
    const f = pinned(0);
    try {
      f.hls.autoLevelCapping = 1;
      assert.equal(fail(f, details), 1);
      assert.ok(!f.errors.at(-1).fatal);
    } finally { f.hls.destroy(); }
  });
}

test('fragGap: 상한 = 목표이고 아래가 모두 벌점이어도 다음 로드 레벨은 상한 이하이고 치명이 아니다', () => {
  const f = pinned(1);
  try {
    f.hls.autoLevelCapping = 1;
    penalize(f.hls, 0);
    const next = fail(f, 'fragGap');
    assert.ok(next >= 0 && next <= 1, `다음 로드 레벨 ${next}`);
    assert.ok(!f.errors.at(-1).fatal);
  } finally { f.hls.destroy(); }
});

test('errorPenaltyExpireMs: 기본(0)은 벌점이 영구라 후보에서 빠지고, 만료가 지나면 다시 후보다', () => {
  for (const [config, want] of [[{}, TOP], [{ errorPenaltyExpireMs: 45000 }, 0]]) {
    const f = pinned(1, config);
    try {
      penalize(f.hls, 0);
      advance(46000);
      assert.equal(fail(f, 'fragGap'), want, JSON.stringify(config));
    } finally { f.hls.destroy(); }
  }
});
