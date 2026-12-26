// 재생 페이지(player.html) — 네이티브 브리지(postToSwift)·재생 진단·이동 진단·전역 오류 보고.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// ─── 네이티브 브릿지 ───────────────────────────────────
// [Rust 포팅] 원본은 WKWebView `webkit.messageHandlers.player` 로 Swift 에 보냈다. Tauri 앱에서는
//   이 페이지가 메인 화면(app-ui/index.html)의 같은-출처 iframe 이고, 부모의 `__cviewPlayerBridge`
//   가 같은 `{ type, data }` 객체를 `invoke('player_message')` 로 Rust(cview-player hlsjs::bridge)에 넘긴다.
//   메시지 이름·필드는 그대로다. WKWebView 에서 열리면 원래 경로도 계속 동작한다.
function postToSwift(type, data) {
    try {
        if (window.parent && window.parent !== window && typeof window.parent.__cviewPlayerBridge === 'function') {
            // 두 번째 인자로 자기 창을 넘긴다 — 멀티라이브는 iframe 이 여럿이다.
            window.parent.__cviewPlayerBridge({ type, data }, window);
            return;
        }
        window.webkit.messageHandlers.player.postMessage({ type, data });
    } catch (e) { /* 브릿지 없을 때 무시 */ }
}

// Observational diagnostics only: never serialize Hls.ErrorData, request headers, media bytes,
// or arbitrary rejected objects. Native logging masks credentials again before either output.
// 'diagnostic'·'diagnosticBatch' 는 앱 브리지(app-ui/js/player.js FORWARDED)가 넘기지 않고 버린다 — HLS 요청마다
// 18필드 객체를 만들어 묶었다가 버리지 않게 만들지 않는다. 진단을 다시 넘기게 되면 true 로.
const DIAGNOSTICS_FORWARDED = false;
// 멈춤 복구 기록은 드물어서(멈출 때만) 'recovery' 로 넘긴다 — 디버그 로그(player.event)에만 남는다. 복구가 돌았는지·어느 단계에서
// 풀렸는지를 실제 시청 로그에서 보려는 것.
const RECOVERY_EVENTS = new Set(['in_buffer_clock_stall', 'tiny_hole_skip']);
function diagnosticNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function postPlaybackDiagnostic(type, fields) {
    const primitives = {};
    for (const key of Object.keys(fields)) {
        const value = fields[key];
        if (typeof value === 'string' || typeof value === 'boolean' ||
            (typeof value === 'number' && Number.isFinite(value))) primitives[key] = value;
    }
    primitives.eventWallTimeMs = Date.now();
    primitives.eventUptimeMs = monotonicNow();
    // Routine request/media events reuse the 2-second metrics heartbeat. Bound the batch
    // and flush before any error or timer shutdown; don't add per-request native wakeups.
    if (type === 'diagnostic' && fields.severity === 'debug' && metricsTimer) {
        _pendingPlaybackDiagnostics.push(primitives);
        if (_pendingPlaybackDiagnostics.length >= 64) flushPlaybackDiagnostics();
    } else {
        flushPlaybackDiagnostics();
        postToSwift(type, primitives);
    }
}
function flushPlaybackDiagnostics() {
    if (_pendingPlaybackDiagnostics.length === 0) return;
    const events = _pendingPlaybackDiagnostics.splice(0, 64);
    postToSwift('diagnosticBatch', { events });
}
function diagnosticError(error) {
    if (typeof error === 'string') return { message: error.slice(0, 2048) };
    if (!error || typeof error !== 'object') return {};
    return {
        message: typeof error.message === 'string' ? error.message.slice(0, 2048) : undefined,
        errorName: typeof error.name === 'string' ? error.name.slice(0, 128) : undefined,
        stack: typeof error.stack === 'string' ? error.stack.slice(0, 4096) : undefined,
    };
}
function playbackDiagnosticFields() {
    return {
        sourceEpoch: _loaderEpoch, profile: currentProfile,
        hlsVersion: typeof Hls !== 'undefined' ? Hls.version : undefined,
        currentTime: diagnosticNumber(video.currentTime), readyState: video.readyState,
        networkState: video.networkState, paused: video.paused, suspended: _suspended,
        visibility: document.visibilityState,
    };
}
function runtimeDiagnostic(event, severity, fields) {
    const recovery = RECOVERY_EVENTS.has(event);
    if (!DIAGNOSTICS_FORWARDED && !recovery) return;
    try {
        postPlaybackDiagnostic(recovery ? 'recovery' : 'diagnostic', Object.assign(playbackDiagnosticFields(), fields || {}, { event, severity }));
    } catch (_) { /* Diagnostic failures must not interfere with playback or recurse. */ }
}
let _seekDiagnosticSerial = 0;
let _pendingSeekDiagnostic = null;
let _activeSeekDiagnostic = null;
let _lastDiagnosticMediaTime = 0;
function positionDiagnosticFields() {
    try {
        const range = bufferedRangeContaining(video.currentTime, 0);
        const details = hls && hls.latestLevelDetails;
        const latency = hls && hls.latency;
        const lastRange = video.seekable && video.seekable.length - 1;
        return {
            bufferStart: range && range.start, bufferEnd: range && range.end,
            bufferAhead: range ? Math.max(0, range.end - video.currentTime) : 0,
            seekableStart: lastRange >= 0 ? video.seekable.start(lastRange) : undefined,
            seekableEnd: lastRange >= 0 ? video.seekable.end(lastRange) : undefined,
            latencySeconds: diagnosticNumber(latency), latencyNumericValid: Number.isFinite(latency) && latency >= 0,
            playlistAgeMs: _plLastUpdateAt > 0 ? monotonicNow() - _plLastUpdateAt : undefined,
            playlistEndSN: details && diagnosticNumber(details.endSN),
            playlistPartSN: details && diagnosticNumber(details.lastPartSn),
            playlistPartIndex: details && diagnosticNumber(details.lastPartIndex),
            playlistEdge: details && diagnosticNumber(details.edge),
            requestLevel: hls && diagnosticNumber(hls.currentLevel),
        };
    } catch (_) { return {}; } // Detached ranges or hls getters must not prevent a seek.
}
function performPlaybackSeek(target, reason) {
    if (!Number.isFinite(target)) return false;
    const request = {epoch: _loaderEpoch, id: _loaderEpoch + ':seek:' + (++_seekDiagnosticSerial),
        reason: reason, from: video.currentTime, target: target, at: monotonicNow()};
    _pendingSeekDiagnostic = request;
    runtimeDiagnostic('seek_requested', 'debug', Object.assign(positionDiagnosticFields(), {
        seekID: request.id, seekReason: reason, seekFrom: request.from, seekTo: target,
        seekDelta: target - request.from, seekGeneration: _seekGeneration,
    }));
    video.currentTime = target;
    return true;
}
function nativeSeekDiagnosticFields(event) {
    const now = monotonicNow();
    if (event === 'seeking') {
        const pending = _pendingSeekDiagnostic;
        const matched = pending && pending.epoch === _loaderEpoch && now - pending.at <= 1500 &&
            Math.abs(video.currentTime - pending.target) < 0.25;
        _activeSeekDiagnostic = {epoch: _loaderEpoch, at: now,
            id: matched ? pending.id : _loaderEpoch + ':unattributed:' + (++_seekDiagnosticSerial),
            reason: matched ? pending.reason : 'hlsOrMedia',
            from: matched ? pending.from : _lastDiagnosticMediaTime};
        _pendingSeekDiagnostic = null;
    }
    const active = _activeSeekDiagnostic;
    const fields = Object.assign(positionDiagnosticFields(), {
        seekID: active && active.epoch === _loaderEpoch ? active.id : undefined,
        seekReason: active && active.epoch === _loaderEpoch ? active.reason : 'unattributed',
        seekFrom: active && active.epoch === _loaderEpoch ? active.from : undefined,
        seekTo: video.currentTime, seeking: !!video.seeking,
        seekWaitMs: (event === 'timeout' || (event === 'seeked' && !video.seeking)) && active && active.epoch === _loaderEpoch
            ? Math.max(0, now - active.at) : undefined,
    });
    if (event === 'seeked' && !video.seeking) _activeSeekDiagnostic = null;
    return fields;
}
video.addEventListener('timeupdate', function() { _lastDiagnosticMediaTime = video.currentTime; });
if (typeof window.addEventListener === 'function') {
    window.addEventListener('error', function(event) {
        const fields = diagnosticError(event.error || event.message);
        fields.script = typeof event.filename === 'string' ? event.filename.slice(0, 1024) : undefined;
        fields.scriptLine = diagnosticNumber(event.lineno);
        fields.scriptColumn = diagnosticNumber(event.colno);
        runtimeDiagnostic('javascript_error', 'error', fields);
    });
    window.addEventListener('unhandledrejection', function(event) {
        runtimeDiagnostic('javascript_unhandled_rejection', 'error', diagnosticError(event.reason));
    });
}
// Register once on the persistent <video>, including native-HLS fallback failures.
for (const event of ['error', 'stalled', 'waiting', 'playing', 'pause', 'seeking', 'seeked',
                     'loadedmetadata', 'emptied', 'ended', 'abort']) {
    video.addEventListener(event, function() {
        const fields = {};
        if (event === 'seeking' || event === 'seeked') Object.assign(fields, nativeSeekDiagnosticFields(event));
        if (event === 'error' && video.error) {
            fields.mediaErrorCode = diagnosticNumber(video.error.code);
            fields.message = typeof video.error.message === 'string' ? video.error.message.slice(0, 2048) : undefined;
        }
        runtimeDiagnostic('media_' + event, event === 'error' ? 'error' : 'debug', fields);
    });
}
