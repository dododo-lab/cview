// 재생 페이지(player.html) — HEVC 하드웨어 판별·정책·런타임 실패 강등.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// ─── [HEVC 2026-11-22] 치지직 HEVC(H.265) 변형 ─────────────────
// 치지직은 일부 방송의 1080p60 을 같은 대역폭(8.19Mbps)의 HEVC(`hvc1.1.2.L123.90`)와 H.264(`avc1.64002A`)로 함께 내고
// (마스터 첫 줄이 HEVC), 그 아래 화질은 H.264 뿐이다. hls.js 는 `MediaSource.isTypeSupported` 만으로 레벨을 거르고 같은 높이·
// 프레임에서 hvc1 을 avc1 **뒤(위)** 로 정렬한다. 그래서 손대지 않으면 '최고 레벨'(최고 화질 고정·원본 우선)이 판별만 통과한
// HEVC 를 고른다 — 소프트웨어로만 푸는 기기에서도. 반대로 화질 메뉴는 높이로 묶으면서 먼저 나온 H.264 를 골랐다.
//
// 정책(치지직 웹도 1080p 를 한 항목으로 두고 디코딩 가능하면 HEVC 트랙을 먼저 쓴다):
//  · 페이지가 처음 뜰 때 한 번 1080p60 HEVC 를 잰다 — MSE 판별 + MediaCapabilities(supported·smooth·powerEfficient).
//    웹은 `decodingInfo(...).supported` 만 보지만, 앱은 소프트웨어 디코딩을 피하려고 powerEfficient(하드웨어)까지 본다.
//  · 쓸 수 있으면 HEVC 레벨을 남긴다. '최고 레벨'·원본 우선·1080p 고정(selectForcedQualityLevel)이 HEVC 를 고르고,
//    H.264 쌍둥이는 대체용으로 남긴다. 자동 화질은 hls.js 포크 0006(`abrSwitchVideoCodec`)으로 HEVC 1080p ↔ H.264 720p 를
//    오르내린다(업스트림은 HEVC 묶음에 아래 후보가 없어 144p 로 떨어지고, H.264 에서는 HEVC 로 못 올라간다).
//  · 못 쓰면(설정 끔·판별 실패·소프트웨어 디코딩·이 페이지에서 HEVC 디코드 오류) MANIFEST_PARSED 맨 앞에서 HEVC 레벨을 뺀다
//    — 지금까지와 같은 H.264 사다리다. 판별이 아직 안 끝났으면 `isTypeSupported` 만 믿고 시작했다가, 결과가 '못 씀'이면 그때 뺀다.
//  · 재생 중 HEVC 디코드 오류(video error 3·4, 코덱 관련 hls.js 오류)가 나면 이 페이지에서는 HEVC 를 끄고 H.264 쌍둥이로 간다.
//  ⚠ HEVC 레벨만 있는 매니페스트는 빼지 않는다(재생할 것이 없어진다).
const HEVC_PROBE_CONFIG = {
    contentType: 'video/mp4; codecs="hvc1.1.2.L123.90"',
    width: 1920, height: 1080, bitrate: 8192000, framerate: 59.94
};
let _hevcEnabled = true;                   // 설정 — setHevcEnabled
let _hevcProbe = { state: 'pending' };     // pending | done | error
let _hevcRuntimeFailure = '';              // 이 페이지에서 HEVC 디코드가 실패한 이유(페이지 수명 동안 HEVC 를 쓰지 않는다)
let _hevcSession = { available: 0, used: false, reason: 'none' };  // 지금 매니페스트 — 진단·화면 표시용

function isHevcCodec(codec) {
    const c = String(codec || '').slice(0, 4).toLowerCase();
    return c === 'hvc1' || c === 'hev1' || c === 'dvh1' || c === 'dvhe';
}

/** 화면에 보일 코덱 이름 — HEVC · H.264 · AV1 · VP9, 모르면 ''. */
function videoCodecLabel(codec) {
    const c = String(codec || '').slice(0, 4).toLowerCase();
    if (isHevcCodec(c)) return 'HEVC';
    if (c === 'avc1' || c === 'avc3') return 'H.264';
    if (c === 'av01') return 'AV1';
    if (c === 'vp09' || c === 'vp9') return 'VP9';
    return '';
}

/**
 * HEVC 를 써도 되는가 — 순수 판정(검사 tools/ui-regression/hevc.mjs 가 표로 확인한다).
 * @returns {{allow: boolean, reason: string}} reason: off · decode-error · pending · probe-error · mse-unsupported ·
 *   decoder-unsupported · software-decoder · not-smooth · hardware · capabilities-unknown
 */
function hevcPolicyDecision(enabled, probe, runtimeFailure) {
    if (!enabled) return { allow: false, reason: 'off' };
    if (runtimeFailure) return { allow: false, reason: 'decode-error' };
    if (!probe || probe.state === 'pending') return { allow: true, reason: 'pending' };
    if (probe.state !== 'done') return { allow: false, reason: 'probe-error' };
    if (!probe.typeSupported) return { allow: false, reason: 'mse-unsupported' };
    if (probe.supported === false) return { allow: false, reason: 'decoder-unsupported' };
    if (probe.powerEfficient === false) return { allow: false, reason: 'software-decoder' };
    if (probe.smooth === false) return { allow: false, reason: 'not-smooth' };
    // MediaCapabilities 가 없는 웹뷰는 MSE 판별만 믿는다(치지직 웹도 판별이 되면 쓴다).
    return { allow: true, reason: probe.powerEfficient === true ? 'hardware' : 'capabilities-unknown' };
}

function currentHevcDecision() {
    return hevcPolicyDecision(_hevcEnabled, _hevcProbe, _hevcRuntimeFailure);
}

/** 페이지가 뜰 때 한 번. 결과가 늦으면 이미 실린 매니페스트에 그때 적용한다(onHevcProbeSettled). */
function probeHevcSupport() {
    const MS = window.MediaSource;
    let typeSupported = false;
    try { typeSupported = !!(MS && MS.isTypeSupported && MS.isTypeSupported(HEVC_PROBE_CONFIG.contentType)); } catch (e) {}
    const caps = navigator.mediaCapabilities;
    if (!typeSupported) {
        _hevcProbe = { state: 'done', typeSupported: false, supported: false, smooth: false, powerEfficient: false };
        onHevcProbeSettled();
        return;
    }
    if (!caps || typeof caps.decodingInfo !== 'function') {
        _hevcProbe = { state: 'done', typeSupported: true, supported: true, smooth: null, powerEfficient: null };
        onHevcProbeSettled();
        return;
    }
    const startedAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let pending;
    try {
        pending = caps.decodingInfo({
            type: 'media-source',
            video: {
                contentType: HEVC_PROBE_CONFIG.contentType,
                width: HEVC_PROBE_CONFIG.width, height: HEVC_PROBE_CONFIG.height,
                bitrate: HEVC_PROBE_CONFIG.bitrate, framerate: HEVC_PROBE_CONFIG.framerate
            }
        });
    } catch (e) {
        pending = Promise.reject(e);
    }
    Promise.resolve(pending).then(function(r) {
        const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        _hevcProbe = {
            state: 'done', typeSupported: true,
            supported: !!(r && r.supported), smooth: !!(r && r.smooth), powerEfficient: !!(r && r.powerEfficient),
            ms: Math.round(now - startedAt)
        };
    }, function(e) {
        _hevcProbe = { state: 'error', typeSupported: true, error: String((e && e.name) || e).slice(0, 80) };
    }).then(onHevcProbeSettled);
}

function onHevcProbeSettled() {
    const d = currentHevcDecision();
    if (!d.allow) dropHevcLevels(d.reason);
    else if (_hevcSession.used && _hevcSession.reason === 'pending') _hevcSession.reason = d.reason;
}

/** 판별·진단 한 줄 — `codecDiagnostics`·`getLevels` 에 싣는다(숫자·낱말만). */
function hevcSummary() {
    const p = _hevcProbe || {};
    return {
        enabled: _hevcEnabled,
        reason: _hevcSession.reason,
        available: _hevcSession.available,
        used: _hevcSession.used,
        probe: p.state === 'done'
            ? `mse=${p.typeSupported ? 1 : 0} supported=${p.supported ? 1 : 0} smooth=${p.smooth == null ? '?' : (p.smooth ? 1 : 0)} power=${p.powerEfficient == null ? '?' : (p.powerEfficient ? 1 : 0)}`
            : String(p.state || '?'),
        runtimeFailure: _hevcRuntimeFailure || ''
    };
}

/** HEVC 레벨을 뺀다 — H.264(등) 레벨이 하나도 없으면 빼지 않는다. 뺀 개수. */
function removeHevcLevels() {
    if (!hls || !hls.levels) return 0;
    if (!hls.levels.some(function(l) { return !isHevcCodec(l.videoCodec); })) return 0;
    let removed = 0;
    for (let i = hls.levels.length - 1; i >= 0; i--) {
        if (isHevcCodec(hls.levels[i].videoCodec)) {
            hls.removeLevel(i);
            removed += 1;
        }
    }
    return removed;
}

/** MANIFEST_PARSED 맨 앞 — 화질 정책이 레벨을 고르기 전에 HEVC 를 남길지 정한다. */
function applyHevcPolicyToLevels() {
    const levels = (hls && hls.levels) || [];
    const available = levels.filter(function(l) { return isHevcCodec(l.videoCodec); }).length;
    const d = currentHevcDecision();
    _hevcSession = { available: available, used: available > 0 && d.allow, reason: available > 0 ? d.reason : 'none' };
    if (available > 0 && !d.allow && removeHevcLevels() === 0) {
        // HEVC 레벨만 있는 매니페스트 — 빼지 않고 그대로 쓴다.
        _hevcSession.used = true;
    }
}

/**
 * 이미 실린 매니페스트에서 HEVC 를 뺀다(판별이 늦게 '못 씀'·설정 끔·디코드 오류). 지운 레벨이 고정·다음 레벨이었을 수 있어
 * 화질 정책을 다시 건다 — 정지 중이면 각 함수가 재개 때로 미룬다.
 */
function dropHevcLevels(reason) {
    if (!hls || !hasParsedLevels()) return false;
    if (!hls.levels.some(function(l) { return isHevcCodec(l.videoCodec); })) return false;
    if (removeHevcLevels() === 0) return false;
    _hevcSession.used = false;
    _hevcSession.reason = reason;
    resetManualLockRestoreBudget();
    applyAdaptiveLevelCap();
    applyQualityPolicy(true);
    if (!_suspended && !_singleLiveChoice && !_preferSourceQuality && hls.loadLevel === -1) {
        hls.nextLoadLevel = Math.max(0, adaptiveCapCeilingIndex(hls.levels));
    }
    postToSwift('hevc', hevcSummary());
    getLevels();
    return true;
}

/** 지금 받는(또는 오류가 난 조각의) 레벨이 HEVC 인가. */
function hevcLevelActive(fragLevel) {
    if (!hls || !hls.levels) return false;
    const idx = Number.isInteger(fragLevel) && fragLevel >= 0
        ? fragLevel
        : (hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel);
    const level = hls.levels[idx];
    return !!(level && isHevcCodec(level.videoCodec));
}

/** HEVC 를 재생하다 디코드가 실패했다 — 이 페이지에서는 HEVC 를 쓰지 않는다. 처음 한 번만 true. */
function noteHevcPlaybackFailure(reason, fragLevel) {
    if (_hevcRuntimeFailure || !hevcLevelActive(fragLevel)) return false;
    _hevcRuntimeFailure = String(reason || 'decode').slice(0, 64);
    dropHevcLevels('decode-error');
    return true;
}

/** hls.js 오류 중 HEVC 디코드 실패로 볼 것 — 코덱·조각 해석·붙이기 오류(버퍼 가득·상태 오류 제외)와 video 디코드 오류. */
function isHevcCodecFailure(data) {
    if (!data || data.type !== Hls.ErrorTypes.MEDIA_ERROR) return false;
    const d = data.details;
    const E = Hls.ErrorDetails;
    if (d === E.BUFFER_ADD_CODEC_ERROR || d === E.BUFFER_INCOMPATIBLE_CODECS_ERROR || d === E.FRAG_PARSING_ERROR) return true;
    if (d === E.BUFFER_APPEND_ERROR) {
        const name = data.error && data.error.name;
        if (name !== 'InvalidStateError' && name !== 'QuotaExceededError') return true;
    }
    const code = video.error && video.error.code;
    return code === 3 || code === 4;
}

function setHevcEnabled(on) {
    const next = on !== false;
    if (next === _hevcEnabled) return;
    _hevcEnabled = next;
    // 끄면 바로 뺀다. 켜면 다음 매니페스트(채널 전환·다시 연결)부터 — 이미 뺀 레벨은 되살릴 수 없다.
    if (!_hevcEnabled) dropHevcLevels('off');
}
