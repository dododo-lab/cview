// 재생 페이지(player.html) — WebAudio 10밴드 이퀄라이저.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// [UsageOpt A5 2026-08-06] Web Audio 10밴드 EQ 제거 — 앱 EQ 는 VLC 전용,
//   hls.js capabilities 도 equalizer 미포함. 호출부 0 데드 코드였다.
// [엔진 단일화 2026-08-11] **재도입.** VLC 를 제거하면서 이퀄라이저를 hls.js 로 옮겼다.
//   이번에는 호출부(앱 EQ 탭)가 실제로 연결되고 capabilities 에도 `.equalizer` 가 선다.
//
// ⚠ **오디오 경로 회귀 위험이 이 코드의 핵심 주의점이다.**
//   `createMediaElementSource(video)` 를 부르는 순간 `<video>` 의 오디오는 **영구히**
//   Web Audio 그래프를 통해서만 출력된다(되돌릴 수 없다). 그래프가 잘못 연결되거나
//   AudioContext 가 suspended 면 **소리가 그냥 사라진다**. 그래서:
//     1. 그래프는 사용자가 EQ 를 **실제로 켤 때만** 만든다(지연 생성). EQ 를 안 쓰는
//        사용자의 오디오 경로는 손대지 않으므로 회귀 노출이 0 이다.
//     2. EQ 를 끌 때 그래프를 **해체하지 않는다** — 해체가 불가능하다. 대신 모든 밴드
//        gain 을 0(평탄) + preamp 1.0 으로 되돌린다. 소리 경로는 유지된다.
//     3. 생성/변경 때마다 `resume()` 한다. 자동재생 정책으로 context 가 suspended 로
//        시작하는 경우가 있고, 그 상태면 무음이 된다.
//   ⚠ 이 세 가지 중 하나라도 바꾸려면 8채널 멀티라이브에서 오디오 실측이 선행돼야 한다.
const EQ_BAND_FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

let _audioCtx = null;
let _audioSource = null;
let _eqBands = [];
let _preAmpNode = null;
let _eqEnabled = false;

// 그래프를 만든다. 이미 있으면 재사용. 실패 시 false(호출부가 사용자에게 알린다).
function ensureAudioGraph() {
    if (_audioCtx) return true;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx || !video) return false;
    try {
        _audioCtx = new Ctx();
        _audioSource = _audioCtx.createMediaElementSource(video);
        _preAmpNode = _audioCtx.createGain();
        _preAmpNode.gain.value = 1.0;

        let node = _audioSource;
        _eqBands = EQ_BAND_FREQUENCIES.map(function(freq, index) {
            const band = _audioCtx.createBiquadFilter();
            // 양 끝은 shelf, 가운데는 peaking — VLC 10밴드 EQ 와 같은 구성.
            band.type = (index === 0) ? 'lowshelf'
                : (index === EQ_BAND_FREQUENCIES.length - 1) ? 'highshelf' : 'peaking';
            band.frequency.value = freq;
            band.Q.value = 1.0;
            band.gain.value = 0;
            node.connect(band);
            node = band;
            return band;
        });
        node.connect(_preAmpNode);
        _preAmpNode.connect(_audioCtx.destination);
        try { _audioCtx.addEventListener('statechange', onAudioGraphStateChange); } catch (e) {}
        return true;
    } catch (e) {
        // 그래프를 절반만 만든 상태로 두면 소리가 끊긴다 — 만들다 실패하면 흔적을 지운다.
        _audioCtx = null; _audioSource = null; _eqBands = []; _preAmpNode = null;
        postToSwift('equalizer', { ok: false, error: String(e) });
        return false;
    }
}

// [30차] WebKit 은 잠자기·다른 앱의 오디오 세션·출력 장치 변경 때 AudioContext 를 'interrupted'(WebKit 전용 상태)로 내리고,
//   스스로 'running' 으로 되돌리지 않을 때가 있다. 예전엔 'suspended' 만 되살렸고 그것도 EQ 값을 바꿀 때만이라, EQ 를 켠
//   사용자는 잠자기에서 깨어난 뒤 영상은 재생되는데 소리가 없었다(<video> 소리는 이 그래프로만 나간다 — 위 주석).
//   재생이 (다시) 시작될 때('playing')와 그래프 상태가 바뀔 때 재생 중이면 다시 깨운다. 거부되면(아직 끼어듦 중) 다음
//   'playing'·상태 변화가 다시 시도한다 — 거부는 상태 변화를 내지 않으므로 되풀이 고리가 없다.
function resumeAudioContext() {
    const ctx = _audioCtx;
    if (!ctx || !ctx.resume || ctx.state === 'running' || ctx.state === 'closed') return;
    try {
        const p = ctx.resume();
        if (p && p.catch) p.catch(function() { /* 정책상 거부는 다음 사용자 조작·재생 시작에서 재시도 */ });
    } catch (e) {}
}
function onAudioGraphStateChange() {
    if (_audioCtx && _audioCtx.state !== 'running' && !video.paused) resumeAudioContext();
}
video.addEventListener('playing', resumeAudioContext);

// 밴드 gain 은 dB. VLC EQ 와 같은 단위라 앱 상위 계층의 값을 그대로 쓸 수 있다.
function setEqualizerBand(index, gainDB) {
    if (!_eqEnabled || !_eqBands[index]) return;
    _eqBands[index].gain.value = Math.max(-20, Math.min(20, gainDB));
    resumeAudioContext();
}

function setEqualizerPreAmp(gainDB) {
    if (!_eqEnabled || !_preAmpNode) return;
    const clamped = Math.max(-20, Math.min(20, gainDB));
    _preAmpNode.gain.value = Math.pow(10, clamped / 20);   // dB → 선형 배율
    resumeAudioContext();
}

function setEqualizerEnabled(on, bands, preAmpDB) {
    if (on) {
        if (!ensureAudioGraph()) {
            postToSwift('equalizer', { ok: false, enabled: false, error: 'AUDIO_GRAPH_UNAVAILABLE' });
            return;
        }
        _eqEnabled = true;
        if (bands && bands.length) {
            for (let i = 0; i < _eqBands.length && i < bands.length; i++) {
                _eqBands[i].gain.value = Math.max(-20, Math.min(20, bands[i]));
            }
        }
        if (preAmpDB != null) setEqualizerPreAmp(preAmpDB);
        resumeAudioContext();
        postToSwift('equalizer', { ok: true, enabled: true, bandCount: _eqBands.length });
        return;
    }
    // ⚠ 끌 때 그래프를 해체하지 않는다(위 주석 2번). 평탄화만 한다.
    _eqEnabled = false;
    for (const band of _eqBands) band.gain.value = 0;
    if (_preAmpNode) _preAmpNode.gain.value = 1.0;
    postToSwift('equalizer', { ok: true, enabled: false, bandCount: _eqBands.length });
}

// [데드코드 정리 2026-08-11] `equalizerBandFrequencies()` 제거 — JS 내부 호출도 Swift
//   래퍼도 0건이었고, 그래서 'equalizer' 메시지의 frequencies 필드는 항상 없었다(Swift 는
//   늘 nil 을 파싱했다). 밴드 주파수의 단일 권위는 Swift `EqualizerPreset.frequencies` 다.
