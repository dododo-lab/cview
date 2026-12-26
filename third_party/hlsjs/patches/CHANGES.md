# CView hls.js 패치 변경 내역

업스트림 태그 원본(`../fork.json` 의 `upstreamTag` tarball)에 아래 패치를 번호 순서대로 적용한다. 모든 새 동작은 설정으로
켜고, 기본값은 업스트림과 같다. 고친 파일에는 `CView 수정(NNNN)` 주석이 있다(Apache-2.0 §4(b)).

v1.7.5 재기반(2026-12-18): 패치 7개가 내용 그대로 붙는다. 업스트림이 고친 부위 중 0005 와 가까운 것은
`getFwdBufferInfoAtPos`(일부만 받은 PARTIAL 조각은 구멍을 잇는 것으로 보지 않음, #8168)·라이브 시작 조각 재탐색(#8213)이고,
0007 의 `detectEvictedFragments` 는 바뀌지 않았다(`fragment-tracker` 변경은 Chrome PTS 겹침 판정뿐, #8199). 0005 는 OK 로
잡힌 세그먼트의 받지 않은 꼬리 파트를, #8168 은 PARTIAL 세그먼트의 구멍을 다뤄 겹치지 않는다 — 두 패치의 뜻과 계약 테스트는 그대로다.

| 패치 | 설정 | 내용 |
|---|---|---|
| 0001-live-sync-reference | `liveSyncReference: 'targetduration' \| 'segment'` | 지연 목표·`liveSyncPosition` 상한·정지 후 증가 상한·갱신 지연 판정·최대 지연의 단위를 `TARGETDURATION` 대신 실제 평균 세그먼트 길이(`min(TARGETDURATION, 평균)`, 하한 0.5초)로 계산할 수 있게 한다 |
| 0002-live-reload-reference | `liveReloadReference: 'targetduration' \| 'segment'` | 라이브 재생목록 재요청 간격의 기준을 실제 평균 세그먼트 길이로 할 수 있게 한다. 치지직에서 재생목록이 안 바뀐 뒤의 재요청 대기가 5초 → 약 1초 |
| 0003-blocking-reload-policy | `blockingReloadOutsideLowLatency: boolean`, `blockingReloadFallback: boolean` | 저지연 모드가 아닐 때 블로킹 재요청 지시자(`_HLS_msn/_HLS_part`)를 붙이지 않을 수 있게 하고, 지시자 요청이 HTTP 400 이면 지시자 없이 즉시 다시 묻는다. 거절이 3번 쌓이면 그 인스턴스는 블로킹 재요청을 끈다 |
| 0004-live-sync-stall-decay | `liveSyncStallDecayMs: number` | 멈춤마다 +1초씩 늘어나는 지연 목표를, 마지막 멈춤 뒤 이 시간마다 하나씩 되돌린다. 설정하면 같은 목표값 재대입은 멈춤 이력을 지우지 않는다 |
| 0005-load-unbuffered-tail-parts | `loadUnbufferedTailParts: boolean` | 저지연(파트) 로드에서 fragment-tracker 의 버퍼 판정 여유(0.2초) 때문에 앞 파트만 받은 세그먼트가 OK 로 잡히면(꼬리 파트가 0.03~0.15초이거나 버퍼 끝이 파트 끝보다 몇 ms 모자람), `isLoopLoading`·`loadFragment` 가 받을 것이 없다고 보고 그 파트가 재생목록에서 빠질 때까지(≈12초) 아무것도 받지 못한다. 받지 않은 파트가 남았으면 받는다(한 번 받은 파트는 다시 받지 않는다) |
| 0006-abr-switch-video-codec | `abrSwitchVideoCodec: boolean` | 자동 화질(ABR)은 처음 고른 코덱 묶음(`avc1,mp4a` 등) 안에서만 레벨을 고른다. 치지직 1080p 처럼 같은 화질에 H.264 와 HEVC 가 함께 있으면, HEVC 1080p 에서 대역폭이 모자랄 때 같은 묶음에 후보가 없어 최저 화질(144p)로 떨어지고, H.264 에서는 HEVC 로 올라가지 못한다. 켜면 오디오 코덱이 같은 레벨 사이에서는 영상 코덱 계열을 넘어 고른다(전환은 업스트림의 `changeType` 경로) |
| 0007-protect-in-flight-fragment | `protectInFlightFragment: boolean` | 뒤 버퍼 정리(`BUFFER_FLUSHED`) 뒤 `detectEvictedFragments` 가 아직 버퍼에 붙지 않은 항목(`loaded: null, buffered: false`, 파트로 받는 조각)을 모두 지우면서 지금 받거나 해석 중인 조각(`fragCurrent`)의 `elementaryStreams` 까지 비운다. 정리가 transmux 완료와 flush 사이에 끝나면 정상 파트가 "Found no media" 로 판정돼 세그먼트 전체가 GAP 이 되고(약 1초 건너뜀) GAP 처리가 수동 화질 고정을 풀어 다른 레벨로 튄다. 켜면 받는 중·해석 중·해석 완료 상태의 `fragCurrent` 는 그 축출에서 뺀다 |
| 0008-keep-fragment-on-level-switch | `levelSwitchKeepFragMaxBuffer: number`(초, 0 = 업스트림) | `onLevelLoaded` 는 받던 조각의 레벨이 새로 도착한 재생목록 레벨과 다르면 늘 그 조각을 끊는다(`abortCurrentFrag`, 오류 details "aborted"). 앱이 화질 상한을 버퍼를 비우지 않는 `loadLevel` 로 바꿔도 라이브 끝 근처에서는 받던 1080p 조각이 360p 재생목록 도착 순간 취소되고, 같은 구간을 새 레벨로 처음부터 다시 기다리는 동안 저지연 버퍼(2~3초)가 바닥나 멈췄다(0.4.33 창 가림 60초 상한, 약 2초). 앞 버퍼가 이 값 이하이고 받는 중(`FRAG_LOADING`)이면 그 조각을 끝까지 받아 붙인다. 앞 버퍼가 길거나 다시 받기를 기다리는 조각이면 업스트림처럼 끊는다. 남긴 조각의 오류가 이미 다른 레벨(loadLevel)로 옮긴 뒤에 나면, 그 레벨이 멀쩡할 때 그 레벨을 대체 레벨로 삼는다(고정은 풀지 않음) — 업스트림 탐색은 loadLevel 을 후보에서 빼 자동 상한·벌점과 겹치면 대체 없음으로 치명이 됐다 |
