// 재생 페이지(player.html) — 상태·네트워크 계측 로더·첫 프레임 확인·재생 상수·치명 오류 복구 예산·매니페스트 다시 불러오기·hls.js 프로파일·서버 타임머신 이동.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// ─── [모듈 분할 2026-12-08] 로드 순서 계약 ─────────────────────
//   예전엔 이 런타임 전체가 player.html 의 인라인 <script> 하나(7,800줄)였다. 지금은 영역별 player-*.js 고전 스크립트로
//   나뉘어 player.html 에 적힌 순서대로 실린다. 고전 스크립트끼리는 전역 스코프(함수·let/const)를 함께 쓰므로 부모
//   (PlayerBridge·멀티라이브 패인)와 Rust 가 `{ fn: 'loadSource', args }` 로 부르는 이름은 예전 그대로 전역 함수다(window 속성).
//   [CSP] 부모는 문자열을 eval 하지 않고 app-ui/js/player.js PLAYER_COMMANDS 에 있는 이름만 `win[fn](...args)` 로 부른다 —
//   새 명령 함수는 반드시 최상위 `function` 선언으로 두고 그 목록에 넣는다(let/const 는 window 속성이 아니라 부를 수 없다).
//   단일 스크립트와 다른 점 두 가지만 지키면 된다.
//   ① 함수 끌어올림은 **파일 안에서만** 된다 — 파일 최상위에서 곧바로 실행되는 코드(초기화식·즉시 호출·함수 이름을
//      직접 넘기는 addEventListener)는 같은 파일이나 앞 파일의 선언만 쓴다. 콜백 **안에서** 부르는 것은 상관없다.
//   ② 파일과 파일 사이에 이벤트 루프가 돌 수 있다(다음 파일을 받는 동안 타이머·관찰자·문서 이벤트가 먼저 온다).
//      그래서 뒤 파일의 상태를 읽는 문서/창 수준 수신기·지연 호출·관찰자는 `atBoot` 로 미뤄, 마지막 player-boot.js 가
//      등록 순서 그대로 한 번에 건다. <video> 수신기는 loadSource 전에는 이벤트가 없어 제자리에서 건다.
//   'ready' 는 player-boot.js 맨 끝에서만 알린다 — 부모는 그 전까지 명령을 큐에 쌓아 두므로 모든 파일이 실린 뒤에 부른다.
const _bootHooks = [];
function atBoot(fn) {
    _bootHooks.push(fn);
}

// ─── 상태 ───────────────────────────────────────────────
let hls = null;
const video = document.getElementById('video');
let _loaderEpoch = 0;
let _requestSequence = 0;
let _requestDiagnostics = Object.create(null);
let _networkTransfers = [];
let _attachedMediaSourceKind = 'unknown';

function monotonicNow() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}
function requestKind(context) {
    // KeyLoaderContext also has a frag; classify it before media requests.
    if (context.keyInfo || context.type === 'key') return 'key';
    if (context.frag) {
        if (context.frag.sn === 'initSegment') return 'init';
        return context.part ? 'part' : 'segment';
    }
    if (context.type === 'manifest') return 'manifest';
    if (context.type === 'level' || context.type === 'audioTrack' || context.type === 'subtitleTrack') {
        return context.deliveryDirectives && (Number.isFinite(context.deliveryDirectives.msn) ||
            Number.isFinite(context.deliveryDirectives.part))
            ? 'playlist-blocking' : 'playlist';
    }
    return 'other';
}
function playlistRequestFields(context) {
    try {
        const directives = context.deliveryDirectives || {};
        const details = context.levelOrTrack && context.levelOrTrack.details;
        return {
            requestLevel: diagnosticNumber(context.level),
            deliveryMSN: diagnosticNumber(directives.msn), deliveryPart: diagnosticNumber(directives.part),
            deliverySkip: directives.skip === 'YES' || directives.skip === 'v2',
            playlistEndSN: diagnosticNumber(details && details.endSN),
            playlistPartSN: diagnosticNumber(details && details.lastPartSn),
            playlistPartIndex: diagnosticNumber(details && details.lastPartIndex),
        };
    } catch (_) { return {}; } // Optional diagnostics must not prevent a request.
}
// [hls.js 포크 2026-10-04] 블로킹 재생목록 400 대체(plainPlaylistOnce)는 포크 패치 0003
//   `blockingReloadFallback` 이 hls.js 안에서 한다 — 지시자 없이 즉시 재요청, 3회 거절 시 그 인스턴스는
//   블로킹을 끈다. 앱 로더는 측정만 한다. 400 은 비치명 LEVEL_LOAD_ERROR(recoveryAction 'hlsInternal')로 남는다.
function recordRequestResult(epoch, id, kind, context, policy, stats, outcome, response, networkDetails, requestFields) {
    if (epoch !== _loaderEpoch) return;
    const now = monotonicNow();
    const row = _requestDiagnostics[kind] || (_requestDiagnostics[kind] = {
        success: 0, error: 0, timeout: 0, abort: 0, ttfb: [], total: [],
        firstByteBudgetMs: 0, totalBudgetMs: 0,
    });
    row[outcome] += 1;
    row.firstByteBudgetMs = Number.isFinite(policy.maxTimeToFirstByteMs) ? policy.maxTimeToFirstByteMs : 0;
    row.totalBudgetMs = Number.isFinite(policy.maxLoadTimeMs) ? policy.maxLoadTimeMs : 0;
    const loading = stats && stats.loading;
    if (DIAGNOSTICS_FORWARDED) try { postPlaybackDiagnostic('diagnostic', Object.assign({}, requestFields || playlistRequestFields(context), {
        event: 'hls_request_finished', severity: outcome === 'error' || outcome === 'timeout' ? 'warning' : 'debug',
        sourceEpoch: epoch, requestID: id, requestKind: kind, outcome: outcome,
        httpStatus: diagnosticNumber(response && response.code) ?? diagnosticNumber(networkDetails && networkDetails.status),
        bytes: diagnosticNumber(stats && stats.loaded),
        ttfbMs: loading && loading.first >= loading.start && loading.first > 0 ? loading.first - loading.start : undefined,
        totalMs: loading && loading.start > 0 ? (loading.end >= loading.start ? loading.end : now) - loading.start : undefined,
        firstByteBudgetMs: row.firstByteBudgetMs, totalBudgetMs: row.totalBudgetMs,
        fragmentSN: context.frag && context.frag.sn, partIndex: context.part && context.part.index,
        fragmentLevel: context.frag && context.frag.level,
    })); } catch (_) { /* Keep telemetry failures outside the metrics and loader contract. */ }
    if (!loading || !Number.isFinite(loading.start) || loading.start <= 0) return;
    const start = loading.start;
    const first = loading.first;
    const end = loading.end >= start ? loading.end : now;
    if (Number.isFinite(first) && first >= start) {
        row.ttfb.push((first - start) / 1000);
        if (row.ttfb.length > 64) row.ttfb.shift();
    }
    if (Number.isFinite(end) && end >= start) {
        row.total.push((end - start) / 1000);
        if (row.total.length > 64) row.total.shift();
    }
    // Record each loader request once, not the accumulated fragment stats for LL parts.
    if ((kind === 'part' || kind === 'segment') && Number.isFinite(stats.loaded) && stats.loaded > 0 &&
        Number.isFinite(first) && first >= start && end > first) {
        _networkTransfers.push({ id: id, bytes: stats.loaded, start: start, first: first, end: end,
            mediaDuration: Number((context.part || context.frag).duration) || 0, isPart: kind === 'part' });
        trimNetworkTransfers(now);
    }
}
// [29차] 30초 창·128개 상한을 제자리에서 맞춘다 — 예전엔 조각·파트를 받을 때마다 filter+slice 로 배열 두 개를 새로
//   만들었다. 결과는 같다(오래된 항목을 빼고 마지막 128개). 시작 시각이 순서대로 들어오지 않을 수 있어(동시 요청)
//   제자리 압축으로 뺀다.
function trimNetworkTransfers(now) {
    const list = _networkTransfers;
    let w = 0;
    for (let r = 0; r < list.length; r++) {
        const s = list[r];
        if (now - s.start <= 30000) list[w++] = s;
    }
    list.length = w;
    if (w > 128) list.splice(0, w - 128);
}
// ─── 응답 대조 [2026-12-18] ───────────────────────────────────────────────────────────────────
// 멀티라이브 화질 전환으로 요청이 취소되는 순간 한 패인 안에서 응답이 한 칸씩 밀려 들어온 일이 있었다(0.4.26·0.4.27 —
// 재생목록 요청이 파트를, 파트 요청이 init·재생목록을 받음). hls.js 는 그 본문을 그대로 받아 levelParsingError(때로 치명)·
// 'Failed to find demuxer'·'Found no media' → 조각을 gap 으로 굳혀 약 1초 건너뛰었다. 프록시는 응답마다 요청 대상의 해시를
// `X-CView-Req` 로 돌려준다(crates/cview-player/src/proxy/server.rs `request_tag`) — 해시가 다르거나 본문 종류가 요청과
// 맞지 않으면 성공으로 넘기지 않고 502 오류로 바꿔 hls.js 가 같은 주소를 다시 받게 한다. 같은 주소는 두 번까지만 바꾼다
// (세 번째는 hls.js 에 그대로 맡긴다 — 판정이 틀렸을 때 무한 재요청을 막는다).
const BODY_CHECK_MAX_RETRIES = 2;
const _bodyCheckRetries = new Map();
const _initTrackIDs = new Map();       // init 주소 → 그 init 의 트랙 ID 목록(화질·오디오·불연속 구간마다 init 이 다르다)
const _recentMediaBoxes = [];          // 최근 파트·조각 상자 요약(오류 기록에 싣는다)
/** 요청 대상(경로+쿼리)의 FNV-1a 32비트 — 프록시 `request_target_hash` 와 같은 값. */
function cviewRequestHash(url) {
    let target;
    try {
        const u = new URL(url, location.href);
        // 빈 쿼리('…/a.m4s?')도 XHR 은 '?' 를 보내고 프록시는 그대로 해시한다 — search 는 '' 라 따로 붙인다.
        target = u.pathname + (u.search || (u.href.split('#')[0].endsWith('?') ? '?' : ''));
    } catch (_) { return null; }
    let h = 0x811c9dc5;
    for (let i = 0; i < target.length; i++) {
        h ^= target.charCodeAt(i) & 0xff;
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
}
function _boxType(v, o) { return String.fromCharCode(v.getUint8(o + 4), v.getUint8(o + 5), v.getUint8(o + 6), v.getUint8(o + 7)); }
/** [start, end) 의 상자들 — 머리만 읽는다(본문은 훑지 않는다). 깨진 크기면 거기서 멈춘다. */
function _boxes(v, start, end, out) {
    let o = start;
    while (o + 8 <= end && out.length < 64) {
        let size = v.getUint32(o);
        let header = 8;
        if (size === 1) {
            if (o + 16 > end) break;
            size = v.getUint32(o + 8) * 4294967296 + v.getUint32(o + 12);
            header = 16;
        } else if (size === 0) {
            size = end - o;
        }
        if (size < header || o + size > end) { out.push({ type: _boxType(v, o), start: o, header: header, end: end, cut: true }); break; }
        out.push({ type: _boxType(v, o), start: o, header: header, end: o + size });
        o += size;
    }
    return out;
}
function _children(v, box, skip) { return _boxes(v, box.start + box.header + (skip || 0), box.end, []); }
/** fMP4 본문 요약 — 최상위 상자, moof 의 traf 마다 트랙 ID·표본 수, moov 의 트랙 ID. */
function summarizeMp4(buffer) {
    const v = new DataView(buffer);
    const top = _boxes(v, 0, buffer.byteLength, []);
    const s = { top: top.map(b => b.type), moof: 0, tracks: [], samples: 0, initTracks: [] };
    for (const b of top) {
        if (b.type === 'moof' && !b.cut) {
            s.moof += 1;
            for (const traf of _children(v, b)) {
                if (traf.type !== 'traf' || traf.cut) continue;
                let id = null, n = 0;
                for (const c of _children(v, traf)) {
                    if (c.cut) continue;
                    if (c.type === 'tfhd' && c.start + c.header + 8 <= c.end) id = v.getUint32(c.start + c.header + 4);
                    else if (c.type === 'trun' && c.start + c.header + 8 <= c.end) n += v.getUint32(c.start + c.header + 4);
                }
                s.tracks.push(id + ':' + n);
                s.samples += n;
            }
        } else if (b.type === 'moov' && !b.cut) {
            for (const trak of _children(v, b)) {
                if (trak.type !== 'trak' || trak.cut) continue;
                for (const c of _children(v, trak)) {
                    if (c.type !== 'tkhd' || c.cut) continue;
                    const version = v.getUint8(c.start + c.header);
                    const at = c.start + c.header + 4 + (version === 1 ? 16 : 8);
                    if (at + 4 <= c.end) s.initTracks.push(v.getUint32(at));
                }
            }
        }
    }
    return s;
}
function _headHex(data) {
    try {
        const bytes = typeof data === 'string' ? Array.from(data.slice(0, 8), c => c.charCodeAt(0) & 0xff)
            : Array.from(new Uint8Array(data, 0, Math.min(8, data.byteLength)));
        return bytes.map(b => ('0' + b.toString(16)).slice(-2)).join('');
    } catch (_) { return ''; }
}
/** 본문이 요청 종류와 맞는가 — 맞으면 null, 아니면 사유. 판정할 수 없는 모양(TS 등)은 통과시킨다. */
function bodyMismatch(kind, context, data) {
    if (kind === 'playlist' || kind === 'playlist-blocking' || kind === 'manifest') {
        if (typeof data !== 'string') return null;
        return /^\s*#EXTM3U/.test(data.slice(0, 64)) ? null : 'playlistBody';
    }
    if (kind !== 'part' && kind !== 'segment' && kind !== 'init') return null;
    if (Object.prototype.toString.call(data) !== '[object ArrayBuffer]' || data.byteLength < 8) return null;
    const first = new Uint8Array(data, 0, 1)[0];
    if (first === 0x47) return null;   // MPEG-TS — 상자 구조가 아니다.
    if (first === 0x23 && _headHex(data).startsWith('234558544d3355')) return 'mediaGotPlaylist';   // '#EXTM3U'
    let s;
    try { s = summarizeMp4(data); } catch (_) { return null; }
    const frag = context.frag || {};
    if (kind === 'init') {
        const key = frag.url || context.url;
        if (key && s.initTracks.length) {
            if (_initTrackIDs.size > 64) _initTrackIDs.clear();
            _initTrackIDs.set(key, s.initTracks);
        }
        return s.top.indexOf('moov') >= 0 ? null : (s.moof ? 'initGotMedia' : null);
    }
    _recentMediaBoxes.push({ sn: frag.sn, level: frag.level, part: context.part ? context.part.index : -1,
        bytes: data.byteLength, boxes: s.top.slice(0, 6).join(',') + ' tr[' + s.tracks.join(' ') + ']' });
    if (_recentMediaBoxes.length > 16) _recentMediaBoxes.shift();
    if (s.top.indexOf('moov') >= 0 && !s.moof) return 'mediaGotInit';
    if (!s.moof) return null;          // 모르는 모양은 hls.js 에 맡긴다.
    if (s.samples === 0) return 'noSamples';
    // 이 조각이 쓰는 init 으로만 대조한다 — 아직 받지 않은 init(함께 받는 중)이면 판정하지 않는다.
    const init = frag.initSegment && frag.initSegment.url ? _initTrackIDs.get(frag.initSegment.url) : null;
    if (init && init.length && s.tracks.every(t => init.indexOf(Number(t.split(':')[0])) < 0)) return 'trackMismatch';
    return null;
}
/** 최근 받은 파트·조각의 상자 요약 — 'Found no media' 같은 해석 오류 기록에 싣는다. */
function recentMediaBoxes(sn, level) {
    for (let i = _recentMediaBoxes.length - 1; i >= 0; i--) {
        const r = _recentMediaBoxes[i];
        if (r.sn === sn && r.level === level) return r;
    }
    return null;
}
/** 성공 응답을 대조해 어긋나면 사유, 아니면 null. */
function responseMismatch(kind, context, response, networkDetails) {
    let tagReason = null, tag = null;
    try {
        tag = networkDetails && typeof networkDetails.getResponseHeader === 'function'
            ? networkDetails.getResponseHeader('X-CView-Req') : null;
        if (tag) {
            const expected = cviewRequestHash(context.url);
            const got = tag.split(':')[2];
            if (expected && got && expected !== got) tagReason = 'requestTag';
        }
    } catch (_) {}
    const bodyReason = bodyMismatch(kind, context, response && response.data);
    const reason = tagReason || bodyReason;
    if (!reason) return null;
    return { reason: reason, body: bodyReason, tag: tag };
}
function createMetricsLoader(BaseLoader) {
    if (typeof BaseLoader !== 'function') return null;
    const epoch = _loaderEpoch;
    // 새 hls 인스턴스(새 소스) — 앞 소스의 init 트랙·재시도 횟수·상자 요약을 넘기지 않는다.
    _initTrackIDs.clear();
    _bodyCheckRetries.clear();
    _recentMediaBoxes.length = 0;
    return class extends BaseLoader {
        constructor(configuration) {
            super(configuration);
            this._cviewLoadGeneration = 0;
        }
        load(context, config, callbacks) {
            const generation = ++this._cviewLoadGeneration;
            const id = epoch + ':' + (++_requestSequence);
            const kind = requestKind(context);
            // [29차] 요청 시점 재생목록 필드는 진단을 넘길 때만 만든다(DIAGNOSTICS_FORWARDED) — 요청마다 객체 하나를
            //   만들어 버렸다(LL 은 패인마다 초당 2~3번). 오류 보고는 그때 같은 필드를 읽는다(ERROR 처리기).
            const requestFields = DIAGNOSTICS_FORWARDED ? playlistRequestFields(context) : null;
            context._cviewRequestID = id;
            if (requestFields) context._cviewRequestFields = requestFields;
            const policy = Object.assign({}, config.loadPolicy || {});
            let settled = false;
            const finish = (stats, outcome, response, networkDetails) => {
                if (settled) return;
                settled = true;
                try { recordRequestResult(epoch, id, kind, context, policy, stats, outcome, response, networkDetails, requestFields); } catch (_) {}
            };
            this._cviewFinishRequest = finish;
            const wrapped = Object.assign({}, callbacks);
            const owner = this;
            for (const [name, outcome, statsIndex] of [
                ['onSuccess', 'success', 1], ['onError', 'error', 3],
                ['onTimeout', 'timeout', 0], ['onAbort', 'abort', 0],
            ]) {
                if (typeof callbacks[name] !== 'function') continue;
                wrapped[name] = function() {
                    if (generation !== owner._cviewLoadGeneration || epoch !== _loaderEpoch) return;
                    if (outcome === 'success' && typeof callbacks.onError === 'function') {
                        const mismatch = responseMismatch(kind, context, arguments[0], arguments[3]);
                        // 연속 어긋남만 센다 — 맞는 응답을 받으면 그 주소의 횟수를 지운다(재생목록·init 주소는 세션 내내 같다).
                        if (!mismatch) _bodyCheckRetries.delete(context.url);
                        const tries = mismatch ? (_bodyCheckRetries.get(context.url) || 0) : 0;
                        // 매니페스트는 바꾸지 않는다 — 로더 밖 오류는 즉시 치명 MANIFEST_LOAD_ERROR 다. init 은 한 번만 — LL 파트
                        //   경로에서 init 오류 하나가 ERROR 를 두 번 내 조각 오류 예산을 두 배로 쓴다.
                        const maxTries = kind === 'manifest' ? 0 : kind === 'init' ? 1 : BODY_CHECK_MAX_RETRIES;
                        if (mismatch && tries < maxTries) {
                            if (_bodyCheckRetries.size > 256) _bodyCheckRetries.clear();
                            _bodyCheckRetries.set(context.url, tries + 1);
                            const stats = arguments[1];
                            const data = arguments[0] && arguments[0].data;
                            try {
                                postPlaybackDiagnostic('error', Object.assign({}, requestFields || {}, {
                                    fatal: false, type: 'CVIEW_RESPONSE_CHECK', details: mismatch.reason,
                                    bodyCheck: mismatch.body || 'ok', requestKind: kind, requestID: id,
                                    requestTag: mismatch.tag || '', expectedHash: cviewRequestHash(context.url) || '',
                                    fragmentSN: context.frag && context.frag.sn, fragmentLevel: context.frag && context.frag.level,
                                    partIndex: context.part && context.part.index, retry: tries + 1,
                                    bytes: diagnosticNumber(stats && stats.loaded), head: _headHex(data || ''),
                                    file: String(context.url || '').split('?')[0].split('/').pop().slice(-60),
                                }));
                            } catch (_) {}
                            finish(stats, 'error', { code: 502 }, arguments[3]);
                            return callbacks.onError({ code: 502, text: 'cview: response does not match request (' + mismatch.reason + ')' },
                                context, arguments[3], stats);
                        }
                    }
                    finish(arguments[statsIndex], outcome,
                        outcome === 'success' || outcome === 'error' ? arguments[0] : null,
                        arguments[outcome === 'error' ? 2 : outcome === 'success' ? 3 : 2]);
                    return callbacks[name].apply(callbacks, arguments);
                };
            }
            return super.load(context, config, wrapped);
        }
        abort() {
            // Playlist loaders can omit onAbort. Observe that terminal path too, after the
            // base loader has updated its stats. If it did call onAbort, finish deduplicates it.
            const result = super.abort();
            if (this._cviewFinishRequest) this._cviewFinishRequest(this.stats, 'abort');
            this._cviewLoadGeneration += 1;
            return result;
        }
        destroy() {
            try {
                return super.destroy();
            }
            finally {
                // XhrLoader.destroy uses its internal abort path without an onAbort callback.
                if (this._cviewFinishRequest) this._cviewFinishRequest(this.stats, 'abort');
                this._cviewFinishRequest = null;
                this._cviewLoadGeneration += 1;
            }
        }
    };
}
function networkMetricsFields() {
    const now = monotonicNow();
    return {
        mediaSourceKind: _attachedMediaSourceKind,
        partSamples: _partTTFB.length,
        partTtfbP90: _quantile(_partTTFB, 0.9) / 1000,
        partTotalP90: _quantile(_partTotal, 0.9) / 1000,
        playlistMediaAgeMs: _plMediaAdvanceAt > 0 ? now - _plMediaAdvanceAt : -1,
        playlistSegmentStaleRatio: _plTotalUpdates > 0 ? _plSegmentStaleUpdates / _plTotalUpdates : 0,
        requests: Object.keys(_requestDiagnostics).map(kind => {
            const r = _requestDiagnostics[kind];
            return { kind: kind, success: r.success, error: r.error, timeout: r.timeout, abort: r.abort,
                ttfbP90: _quantile(r.ttfb, 0.9), totalP90: _quantile(r.total, 0.9),
                firstByteBudgetMs: r.firstByteBudgetMs, totalBudgetMs: r.totalBudgetMs };
        }),
        transfers: transferRowsForNative(now),
    };
}
// [32차] 네이티브(대역폭 코디네이터)가 쓰는 전송 표본만 싣는다 — Rust `StreamTransferSample::is_usable` 은 LL-HLS 파트를
//   늘 버린다(파트는 회선 속도가 아니라 방송 비트레이트를 잰다). 예전엔 30초 창의 파트 약 60개를 2초마다 패인마다
//   직렬화해 IPC 로 넘기고 Rust 가 하나하나 파싱해 버렸다. 남는 행(조각)과 그 순서·값은 예전과 같다.
function transferRowsForNative(now) {
    const rows = [];
    const list = _networkTransfers;
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (s.isPart || !(now >= s.end && now - s.start <= 30000)) continue;
        rows.push({
            id: s.id, bytes: s.bytes, requestAge: (now - s.start) / 1000,
            firstByteAge: (now - s.first) / 1000, endAge: (now - s.end) / 1000,
            mediaDuration: s.mediaDuration, isPart: false,
        });
    }
    return rows;
}
// Swift가 현재 앱 테마를 주입한다. <video>의 contain 여백도 같은 색을 쓴다.
function setStageBackgroundColor(color) {
    document.documentElement.style.setProperty('--cview-video-stage', color);
}
let metricsTimer = null;
const _pendingPlaybackDiagnostics = [];
let currentProfile = 'lowLatency'; // ultraLow | lowLatency | mirror | webParity
let _pendingVolume = 1.0;   // 자동재생 성공 후 복원할 볼륨
let _pendingMuted = false;   // 자동재생 성공 후 복원할 음소거 상태
let _adHold = false;         // 이 영상 영역 위에 광고가 나오는 동안 방송 소리를 막는다(앱 ads.js)
let _wantsPlayingBeforeSuspend = false;
let _deferredFatalRecoveryAction = null;

// Swift 호스트가 사용자 지정 비율로 제한됐을 때 해당 bounds를 실제 표시 비율로 사용한다.
// 기본값은 원본 비율을 보존하는 contain이며, 강제 비율 해제 시 즉시 원복한다.
function setForcedAspectRatio(enabled) {
    video.style.objectFit = enabled ? 'fill' : 'contain';
    _fitVideoBox();
    // 선명도 GPU 캔버스가 영상 사각형(_containRect)을 새 비율로 다시 잡게 — 꽉 채우기면 요소 전체.
    if (typeof _reconcileUpscaler === 'function') _reconcileUpscaler();
}
// ─── [Stall Recovery v3 / 2026-05-10] 강화 단일 state machine ─────────────────
//
// v2 한계 → v3 수정:
//   1. STAGE 4 (full reload) 자체 루프 — reload 후 같은 stall → 카운터 리셋 → 다시 stage 1
//      → STAGE 4 cooldown (60s 윈도우 내 3회) 초과 시 fatalError 로 종료.
//   2. liveSyncPosition stale 시 같은 위치 seek 무한 루프 — 실제 video.buffered 분석으로
//      데이터가 있는 위치만 seek. 데이터 없으면 seek 안 하고 hls.startLoad() 만 호출.
//   3. hls.js 이벤트 의존 → currentTime 진행 자체를 1초 주기 polling 으로 직접 감지.
//   4. 'playing' 이벤트가 짧은 재생 + stall 사이클로 인해 카운터를 너무 자주 리셋하던
//      문제 — 카운터 리셋 트리거를 'playing' + currentTime 진행 5초 둘 다 만족할 때로 강화.

let _stallStage = 0;
let _stallAttempts = 0;
let _lastStallRecoveryTime = 0;
let _stallRecoveryHistory = [];
let _stallResetTimer = null;
// [JS-3 2026-08-11] 첫 play 안전망 타이머 핸들 — loadSource 재진입 시 옛 타이머를 끊는다.
let _firstPlayTimer = null;
// play() Promise resolve는 재생 요청 수락일 뿐 화면에 프레임이 합성됐다는 뜻이 아니다.
// requestVideoFrameCallback이 있는 WebKit에서는 실제 프레임 콜백만 Swift의 playing 승격을
// 소유한다. 미지원 런타임만 네이티브 `playing` 이벤트를 폴백으로 쓴다.
let _videoFrameCallbackId = null;
let _pendingFrameConfirmation = false;
let _frameConfirmationGeneration = 0;
let _frameConfirmationTimer = null;
let _firstPlayDone = false;
const FRAME_CONFIRMATION_TIMEOUT_MS = 5000;
// [잔여수정 2026-08-11 STALL-9] 현재 세션의 `attemptFirstPlay` 핸들.
//   왜 전역 핸들이 필요한가: `attemptFirstPlay` 와 `_firstPlayDone` 은 `loadSource` **클로저
//   지역**이라 전역 함수(resumeLoading)에서 부를 수 없다. 아래 STALL-9 가드로 정지 중에는
//   첫 play 시도를 거부하는데, 그러면 그 사이 4s 안전망이 한 번 소진되고 다시 무장되지 않아
//   (setTimeout 은 1회성) **재개 후 첫 play 를 태울 주체가 0** 이 된다. 재개 경로가 이 핸들로
//   1회 재시도 + 안전망 재무장을 한다.
//   ⚠ null 이면 '이 세션의 첫 play 는 이미 성공했다'는 뜻이다(성공 시점에 지운다). 그 의미를
//     바꾸면 재개마다 무의미한 안전망 타이머가 쌓인다.
let _firstPlayRetry = null;
let _stage4History = [];
// 일시적으로 5초 재생됐어도 같은 소스의 최근 60초 전체 재로드 횟수는 유지한다.
// 새 채널로 교체되면 loadSource가 비운다. 첫 장 전에는 콜드 복구 판정도 이 이력을 쓴다.
function pruneReloadHistory(now) {
    _stage4History = _stage4History.filter(function(t) {
        return t <= now && now - t < STAGE4_WINDOW_MS;
    });
}
function reserveFullReload(now) {
    pruneReloadHistory(now);
    if (_stage4History.length >= STAGE4_MAX_IN_WINDOW) return false;
    _stage4History.push(now);
    return true;
}
let _recoveryInFlight = false;
// [잔여수정 2026-08-12 STALL-4] STAGE 3/4 의 지연 콜백을 무효화하는 세대 토큰 + 타이머 핸들.
//   두 콜백(100ms/500ms)은 종전에 `!hls` 만 검사해 "다른 인스턴스로 교체됐다" 를 구분하지
//   못했다. 채널 스왑/stop() 이 그 창에 끼면 STAGE-4 가 **옛 URL 을 다시 싣고**(앱은 새
//   채널이라고 믿는다), STAGE-3 가 **갓 시작한 세션에 seek+play** 를 걸었다. 오류도 로그도
//   남지 않는 조용한 오작동이다.
//   ⚠ 증가 지점은 `destroyHls()` **한 곳**이다. loadSource(맨 앞에서 호출) · stop() · fatal
//     경로 · STAGE-4 소진 경로가 전부 그리로 모이고, **그 지점들은 모두 `_recoveryInFlight`
//     를 false 로 되돌린다**. 이 불변식 덕분에 취소된 콜백은 `_recoveryInFlight` 를 건드리지
//     않고 그냥 빠져나갈 수 있다(건드리면 그 사이 시작된 새 세션의 in-flight 보호를 지운다).
//     `suspendLoading` 은 `_recoveryInFlight` 를 되돌리지 않으므로 여기서 증가시키면 안 된다
//     — 대신 콜백 진입부의 `_suspended` 가드가 endRecovery() 로 정상 반납한다.
let _recoveryGeneration = 0;
let _stallStageTimer = null;
// [잔여수정 2026-08-12 STALL-6] 이 세션이 **첫 프레임을 뽑은 적이 있는가**.
//   루프 감지(최근 3회 트리거의 currentTime 이 ±0.5s)는 첫 프레임 전에는 구조적으로 항상
//   참이다 — `video.currentTime` 이 0 에 고정돼 있기 때문이다. 그래서 콜드스타트가 스테이지
//   1~3(play / startLoad / recoverMediaError)을 한 번도 밟지 못하고 3번째 트리거에서 곧장
//   STAGE-4(전체 리로드)로 직행했고, 그 사이클이 ≈18~22s 라 60s 윈도우 안에 STAGE-4 예산
//   (3회)을 스스로 소진해 `STALL_RECOVERY_EXHAUSTED` 로 끝났다.
//   ⚠ `_firstPlayDone` 은 loadSource **클로저 지역**이라 재사용할 수 없다(전역 승격 필요).
//   ⚠ STAGE-4 는 여전히 도달 가능하다 — 순수 누적 `_stallAttempts > 7` 갈래가 남아 있다.
//     이 게이트를 "루프 탈출구 제거" 로 바꾸지 말 것(무한 재시도가 된다).
let _hasEverPlayed = false;
// [검증 2026-08-13 NEW-2] **콜드 세션 시계** — 프레임 없이 흘러간 시간의 시작점(0 = 콜드 아님).
//   위 STALL-6 게이트가 남긴 구멍을 막는다. 루프 지름길이 닫히면서 STAGE-4 는 누적
//   `_stallAttempts > 7` = **8트리거** 갈래로만 도달하는데, CT 재감지 주기가 6s 라 한 사이클이
//   ≈48s 다. `STALL_RECOVERY_EXHAUSTED` 는 `STAGE4_WINDOW_MS`(60s) 안에 STAGE-4 4회를
//   요구하므로(주기 < 20s), 첫 프레임을 영영 못 뽑는 패인의 에스컬레이션이 **산술적으로 도달
//   불가**가 됐다 — 무한 STAGE-4 리로드로 남는다.
//   Swift 백스톱도 이 구간엔 없다: `playStarted` 는 `attemptFirstPlay` 성공에서만 나가고
//   STALL-5 의 대칭 래치는 playhead 전진을 요구하는데, 프레임이 없으면 둘 다 성립하지 않아
//   `HLSJSPlayerEngine.isPlaying` 이 영구 false → `checkStall` 의 `guard isPlaying` 이 막는다.
//   ⚠ 이 시계는 **내부 STAGE-4 리로드를 넘어 이어서** 재야 한다(같은 곤경의 연속이다).
//     매 리로드마다 되감으면 문턱에 영원히 도달하지 않아 수정이 통째로 무효가 된다.
//   ⚠ 반대로 프레임이 한 번 나오면 0 으로 반납해야 한다. 안 그러면 10분 잘 재생하던 세션이
//     뒤늦게 STAGE-4 를 한 번 밟는 순간(`_hasEverPlayed` 가 false 로 되돌아간다) 옛 시작점
//     때문에 **즉시** 포기로 떨어진다.
let _coldSessionSince = 0;
// '프레임이 나왔다' 를 기록하는 **단일 지점**. requestVideoFrameCallback 확인 경로만
// 이 함수를 호출하고, 구형 WebKit에서는 네이티브 `playing`이 같은 확인 함수로 폴백한다.
function noteFirstFrameSeen() {
    noteStartupMilestone('firstFrameMs');
    _hasEverPlayed = true;
    _coldSessionSince = 0;
    v2OnFirstFrame();
}

// [Watch Zap 2026-09-22] **표면을 다시 켠 뒤 실제로 한 장이 칠해졌는가** 를 Swift 에 알린다.
//
//   시청 탭의 워밍 전환(이미 재생 중인 세션으로 옮기는 경우)에는 `play()` 가 없다.
//   `armFrameConfirmation` 호출부 7곳은 전부 play 직전이라 그 경로로는 이 순간을 잡을 수
//   없는데, 사용자가 실제로 기다리는 구간은 정확히 여기다 — `webView.isHidden` 이 풀린 뒤
//   WebKit 이 타일을 다시 합성해 첫 장을 낼 때까지. 그 시간이 지금까지 **어떤 지표에도
//   기록되지 않았고**, 스테이지 핸드오프도 그 구간을 덮지 못했다.
//
//   ⚠ `playStarted` 를 재발행하지 말 것. `HLSJSPlayerEngine` 이 두 곳(:463, :1337)에서
//     명시적으로 금지한다 — 그 메시지는 coordinator phase 까지 `.playing` 으로 올려 단일
//     권위자를 흔든다. 이 신호는 **phase 에 매핑되지 않는 별도 타입**이며 재생 상태를
//     아무것도 바꾸지 않는다(계측 + 핸드오프 해제 판정 전용).
//   ⚠ `_pendingFrameConfirmation` 계열과 독립된 콜백이다. `cancelFrameConfirmation` 은
//     자기 id 만 취소하므로 서로 간섭하지 않는다.
//   ⚠ rVFC 는 `document.hidden` 에서 발화하지 않는다. 그래서 타임아웃으로 pending 을
//     반드시 풀어 준다 — 안 그러면 한 번 가려진 세션이 다시는 이 신호를 못 낸다.
let _surfaceShownPending = false;
let _surfaceShownTimer = null;
/// 가시성 전이를 기다리는 리스너. 세션 경계 회수(`cancelSurfaceShown`)가 떼려면 전역이어야 한다.
let _surfaceShownWaiter = null;
const SURFACE_SHOWN_TIMEOUT_MS = 3000;
function noteSurfaceShown() {
    if (_surfaceShownPending) return;
    if (!video.requestVideoFrameCallback) {
        // 구형 WebKit: 합성 증거를 얻을 수 없다. 측정 불가를 침묵으로 두지 않고 명시한다.
        postToSwift('surfaceFirstFrame', { fallback: true });
        return;
    }
    _surfaceShownPending = true;
    const finish = function(data) {
        if (!_surfaceShownPending) return;
        _surfaceShownPending = false;
        if (_surfaceShownTimer) { clearTimeout(_surfaceShownTimer); _surfaceShownTimer = null; }
        if (_surfaceShownWaiter) {
            document.removeEventListener('visibilitychange', _surfaceShownWaiter);
            _surfaceShownWaiter = null;
        }
        postToSwift('surfaceFirstFrame', data);
    };
    _surfaceShownTimer = setTimeout(function() {
        finish({ timedOut: true });
    }, SURFACE_SHOWN_TIMEOUT_MS);
    const arm = function() {
        try {
            video.requestVideoFrameCallback(function(now, meta) {
                finish({
                    mediaTime: (meta && meta.mediaTime) || 0,
                    presentedFrames: (meta && meta.presentedFrames) || 0
                });
            });
        } catch (e) {
            finish({ fallback: true });
        }
    };
    if (document.hidden) {
        // Swift 가 `webView.isHidden = false` 직후에 부르므로 페이지 가시성 전이가 아직
        // 도착하지 않았을 수 있다. 가려진 동안 무장한 rVFC 는 발화하지 않으므로
        // (`armFrameConfirmation` 의 HIDDEN-FRAME 주석과 같은 이유) 전이를 한 번 기다린다.
        // ⚠ 타임아웃 경로도 이 리스너를 반드시 떼야 한다 — `finish` 가 소유한다.
        _surfaceShownWaiter = function() {
            if (document.hidden) return;   // 숨김 방향 전이는 무시하고 계속 기다린다
            document.removeEventListener('visibilitychange', _surfaceShownWaiter);
            _surfaceShownWaiter = null;
            if (!_surfaceShownPending) return;
            arm();
        };
        document.addEventListener('visibilitychange', _surfaceShownWaiter);
        return;
    }
    arm();
}

// [Watch Zap 2026-09-22] 세션 경계에서 무장을 반드시 회수한다.
//
//   `_surfaceShownPending` / `_surfaceShownTimer` 는 **페이지 전역**이다. 엔진은 풀에
//   반납됐다가 다른 채널에 재배정되므로, 반납 시점에 살아 있던 무장이 그대로 넘어가면
//   (a) 새 세션의 진짜 무장이 `if (_surfaceShownPending) return;` 에 걸려 삼켜지고
//   (b) 3초 타이머가 만기되며 새 세션이 아직 아무것도 그리지 않았는데 `timedOut` 을 올려
//       Swift 의 프레임 카운터를 올린다 — 핸드오프가 조기 해제되어 검은 구간이 노출된다.
//   그래서 소스 교체(= 세션 교체)마다 비운다.
function cancelSurfaceShown() {
    _surfaceShownPending = false;
    if (_surfaceShownTimer) { clearTimeout(_surfaceShownTimer); _surfaceShownTimer = null; }
    if (_surfaceShownWaiter) {
        document.removeEventListener('visibilitychange', _surfaceShownWaiter);
        _surfaceShownWaiter = null;
    }
}
function cancelFrameConfirmation(clearPending, ownerGeneration) {
    // Promise rejection은 해당 play()가 무장한 확인만 취소할 수 있다. 이전 요청의 늦은
    // rejection이 더 최신 resume/source의 rVFC를 지우면 실제 프레임이 나와도 Swift가
    // 영원히 playing으로 승격되지 않는다.
    if (ownerGeneration != null && ownerGeneration !== _frameConfirmationGeneration) return false;
    if (_videoFrameCallbackId !== null && video.cancelVideoFrameCallback) {
        try { video.cancelVideoFrameCallback(_videoFrameCallbackId); } catch (e) {}
    }
    if (_frameConfirmationTimer) {
        clearTimeout(_frameConfirmationTimer);
        _frameConfirmationTimer = null;
    }
    _videoFrameCallbackId = null;
    _frameConfirmationGeneration += 1;
    if (clearPending) _pendingFrameConfirmation = false;
    return true;
}
function confirmRenderedFrame(generation, ownerHls) {
    if (generation != null && generation !== _frameConfirmationGeneration) return;
    if (ownerHls !== undefined && ownerHls !== hls) return;
    if (!_pendingFrameConfirmation || !hls || _suspended || video.paused) return;
    _pendingFrameConfirmation = false;
    _videoFrameCallbackId = null;
    if (_frameConfirmationTimer) {
        clearTimeout(_frameConfirmationTimer);
        _frameConfirmationTimer = null;
    }
    _firstPlayDone = true;
    if (_firstPlayTimer) { clearTimeout(_firstPlayTimer); _firstPlayTimer = null; }
    _firstPlayRetry = null;
    noteFirstFrameSeen();
    _wantsPlaying = true;
    _pausedWhileWantingPlayAt = 0;
    video.muted = _adHold || _pendingMuted;
    video.volume = _pendingVolume;
    postToSwift('playStarted', { muted: _pendingMuted, volume: video.volume });
    watchClockStart();   // 첫 장만 그리고 시계가 멈춰 있으면 바로 복구한다(player-recovery.js)
}
// [HIDDEN-FRAME 2026-10-29] 앱은 패인·단독 보기를 `hidden` 속성(display:none)으로 숨긴다. 그때
//   `document.hidden` 은 거짓이지만 iframe 이 렌더되지 않아 rVFC 가 오지 않는다 — 가림과 같이 다룬다.
function isSurfaceHidden() {
    if (document.hidden) return true;
    try {
        const frame = window.frameElement;
        return Boolean(frame && frame.getClientRects().length === 0);
    } catch (e) {
        return false;
    }
}
function armFrameConfirmation() {
    cancelFrameConfirmation(false);
    _pendingFrameConfirmation = true;
    if (video.requestVideoFrameCallback) {
        const generation = _frameConfirmationGeneration;
        const ownerHls = hls;
        const startingCurrentTime = Number(video.currentTime) || 0;
        _videoFrameCallbackId = video.requestVideoFrameCallback(function() {
            confirmRenderedFrame(generation, ownerHls);
        });
        const checkTimeout = function() {
            if (generation !== _frameConfirmationGeneration || ownerHls !== hls) return;
            if (isSurfaceHidden() || _suspended) {
                // [HIDDEN-FRAME 2026-09-04] **가림 중에는 합성 프레임이 원리적으로 오지 않는다.**
                //   rVFC 는 합성 콜백이라 `document.hidden` 페이지에서는 발화하지 않고, 최신
                //   WebKit 에서는 네이티브 'playing' 폴백도 꺼져 있다(`playing` 리스너의
                //   `if (!video.requestVideoFrameCallback)` 게이트). 그래서 종전에는 가려진
                //   패인이 **영원히** `playStarted` 를 못 올렸다 — Swift 는 그 신호 하나로만
                //   `.playing` 을 확정하므로, 가림 중 재연결은 8초 데드라인을 열 번 태우고
                //   오류 카드로 끝났다(멀쩡히 재생 중인 패인인데도).
                //   가림 중에 얻을 수 있는 최선의 재생 증거는 **미디어 시계의 전진**이다.
                //   keepAlive 가림은 로딩·오디오·디코드를 유지하는 경로라 시계는 실제로
                //   흐른다. 흐르지 않으면 그건 진짜 고착이므로 확정하지 않는 편이 맞다.
                //   ⚠ 정지(`_suspended`)는 제외한다 — 재개가 소유하는 상태다.
                //   ⚠ 여기서 `triggerStallRecovery` 로 승격하지 말 것. 가림 중 rVFC 부재는
                //     정상이므로 '합성만 고착' 판정은 거짓 양성이다.
                if (!_suspended && _wantsPlaying && !video.paused &&
                    Math.abs((Number(video.currentTime) || 0) - startingCurrentTime) >= 0.1) {
                    confirmRenderedFrame(generation, ownerHls);
                    return;
                }
                _frameConfirmationTimer = setTimeout(
                    checkTimeout, FRAME_CONFIRMATION_TIMEOUT_MS);
                return;
            }
            _frameConfirmationTimer = null;
            if (!_pendingFrameConfirmation || !_wantsPlaying) return;
            // [First-play 2026-09-04] **정지된 요소는 프레임을 낼 수 없다 — pending 은 stale 이다.**
            //   종전에는 여기서 그냥 return 해 `_pendingFrameConfirmation` 을 true 로 남겼고,
            //   그러면 첫 play 재시도 주체가 **전원 봉인**됐다:
            //     · `attemptFirstPlay` 는 `if (_pendingFrameConfirmation) return;` 로 즉시 나가고
            //     · `forceLiveResync` 의 재생 복원도 `!_pendingFrameConfirmation` 조건이며
            //     · 무신호 정지 자가복구는 `_firstPlayRetry` 가 살아 있는 세션을 제외한다
            //   요소를 멈춘 주체가 무엇이든(hls.js 의 MSE 재부착, 시스템 디코더, 사용자 조작)
            //   결과는 같았다 — 재생 버튼조차 듣지 않는 영구 정지.
            //   소유권을 반납하고, 첫 play 거부 경로와 **동일한 재무장 규약**(_firstPlayRetry +
            //   4s 안전망)을 재사용해 소유자 0 상태를 없앤다.
            //   ⚠ 위 `isSurfaceHidden() || _suspended` 분기는 이 처리 **앞**에 있어야 한다 —
            //     가림 중에는 rVFC 가 원리적으로 오지 않으므로 여기서 pending 을 내리면
            //     노출 복귀 시 확인 없이 승격되는 반대 회귀가 난다.
            if (video.paused) {
                cancelFrameConfirmation(true, generation);
                if (_firstPlayRetry && _wantsPlaying && !_suspended) {
                    const pausedRetry = _firstPlayRetry;
                    try { pausedRetry(); } catch (e) {}
                    if (_firstPlayTimer) clearTimeout(_firstPlayTimer);
                    _firstPlayTimer = setTimeout(pausedRetry, 4000);
                }
                return;
            }
            cancelFrameConfirmation(true, generation);
            // currentTime은 진행하지만 합성 프레임 콜백만 오지 않는 compositor/decoder 고착은
            // CT 모니터가 볼 수 없으므로 여기서 복구한다. currentTime까지 멈춘 경우에는 기존
            // CT 모니터가 단독으로 맡게 해 두 감시기가 같은 고착의 복구 단계를 이중 승격하지
            // 않게 한다. Promise/currentTime 진행만으로 playing을 확정하지 않는 원칙은 유지한다.
            const currentTimeProgressed = Math.abs(
                (Number(video.currentTime) || 0) - startingCurrentTime) >= 0.1;
            if (currentTimeProgressed) {
                triggerStallRecovery('frame_confirmation_timeout');
            }
            if (_firstPlayRetry && hls === ownerHls && _wantsPlaying && !_suspended) {
                const retry = _firstPlayRetry;
                try { retry(); } catch (e) {}
                if (_firstPlayTimer) clearTimeout(_firstPlayTimer);
                _firstPlayTimer = setTimeout(retry, 4000);
            }
        };
        _frameConfirmationTimer = setTimeout(
            checkTimeout, FRAME_CONFIRMATION_TIMEOUT_MS);
    }
    // 미지원 환경은 하단 `playing` 리스너가 confirmRenderedFrame()을 호출한다.
    return _frameConfirmationGeneration;
}
// [잔여수정 2026-08-12 STALL-1] **이 패인이 지금 재생 중이어야 하는가** (앱/사용자의 의도).
//   재개 경로의 `video.play()` 는 세 곳(forceLiveResync · applyResyncSeek · resumeLoading 의
//   100ms 콜백)에서 전부 빈 catch 로 삼켜졌다. WebKit 이 부하로 거부하면 패인은
//   `_suspended=false` 인데 일시정지로 남는데, 그 상태는 JS 자가복구 3종과 Swift 워치독의
//   **공통 사각지대**다: triggerStallRecovery/scheduleStallReport 는 `video.paused` 에서 즉시
//   리턴하고, CT 모니터는 pause 분기에서 매 틱 시계를 되감아 '무진행' 임계에 영원히 도달하지
//   못하며, HLSJSPlayerEngine.checkStall 은 `snapshot.paused || !isPlaying` 게이트에 걸린다.
//   → 아무도 모르는 검은 화면 + 무음.
//   ⚠ 이 플래그는 **의도**만 담는다. 실제 재생 여부의 권위는 `video.paused` 다.
//   ⚠ 복구를 `playStarted` 재발행이나 coordinator phase 발행으로 대체하지 말 것 — 그 두
//     신호는 Swift 의 단일 권위자를 흔든다(HLSJSPlayerEngine STALL-5 주석). 감지도 복구도
//     JS 안에서 닫는다.
let _wantsPlaying = false;
// 위 의도가 참인데 `video.paused` 도 참인 상태가 시작된 시각 (0 = 그런 상태가 아님).
let _pausedWhileWantingPlayAt = 0;
// 마지막 play() 거부의 출처/사유. **1회성 거부마다 IPC 를 올리지 않는다** — 대부분은 곧바로
//   다음 play() 로 자기치유되기 때문이다. 대신 지속 상태가 확정될 때 이 값을 함께 실어 보내
//   "어느 경로의 play 가 거부돼서 이 지경이 됐는가" 를 한 번에 관측 가능하게 한다.
let _lastPlayRejection = null;
function notePlayRejected(src, err) {
    _lastPlayRejection = {
        src: src,
        msg: (err && err.message) ? err.message : String(err || 'rejected'),
        at: Date.now(),
    };
}
let _ctMonitorTimer = null;
let _lastCT = 0;
let _lastCTChangeAt = 0;
let _isSeeking = false;        // [v4] seek 중에는 stall 트리거 무시 — seek 자체가 currentTime 정체 유발
let _seekGeneration = 0;
let _seekReleaseTimer = null;
let _pendingStallAfterSeek = false;
// currentTime 대입이 곧이어 내는 네이티브 `seeking`은 같은 seek다. 별도 표식이 없으면
// 이벤트 핸들러가 세대를 한 번 더 올려 400ms 자체 해제 콜백을 stale로 만들어 버린다.
let _programmaticSeekGeneration = 0;
// [잔여수정 2026-08-12 STALL-7] `_isSeeking` 을 **반드시 내려 주는** 워치독 핸들.
//   'seeking' 이 세운 `_isSeeking` 의 해제 주체는 'seeked' **하나뿐**이었다. 그런데
//   `applyResyncSeek` 은 존재 이유 자체가 '갭 건너편(미버퍼) 목표로 점프' 라, 그 목표
//   fragment 를 끝내 못 받으면(만료 세그먼트·403·정지 중 stopLoad 로 취소) 'seeked' 가
//   영영 오지 않는다. 그러면 `_isSeeking` 이 hls 수명 내내 true 로 고착되고 —
//     · triggerStallRecovery(:`if (_isSeeking) return false`)
//     · maybeCorrectLatency
//     · scheduleStallReport(재버퍼 보고 → Swift PID 보호)
//   3종이 통째로 침묵한다. 재생은 '정상' 으로 보여 첫 끊김 전까지 드러나지도 않는다.
//   ⚠ 이 타이머와 `_isSeeking` 은 **짝**이다. 한쪽만 정리하지 말 것 — 타이머만 끊으면
//     플래그가 고착되고(원래 결함으로 복귀), 플래그만 내리면 죽은 세션에서 유령 보고가 뜬다.
let _seekGuardTimer = null;
// [BG Latency 2026-07-11] gap-crossing 하드 리싱크 상태 — 백그라운드/가림/디스플레이 슬립
//   복귀 시 stale 버퍼 갭을 건너뛰어 라이브 엣지로 1회에 스냅한다 (seekByDriftMs 는 현재
//   buffered range 밖으로 못 나가므로 프리즈 후 누적 지연을 회수하지 못함).
let _resyncInFlight = false;
let _lastResync = 0;
// 비동기 LEVEL_UPDATED/timeout 콜백이 소스 교체 뒤 새 hls 인스턴스에 seek 하는 것을 막는 세대 토큰.
let _resyncGeneration = 0;
// resumeLoading의 100ms 후속 작업도 세션/정지 전이를 넘지 못하게 하는 단일 핸들+세대.
let _resumeGeneration = 0;
let _resumeTimer = null;
let _visibilityResyncTimer = null;
// 타임머신/DVR 재생 중에는 JS 자기보정·백그라운드 리싱크·hls.js max-latency 점프를 모두
// 멈춘다. Swift PID만 멈추면 collectMetrics()와 hls.js 내부 liveMaxLatencyDuration이
// 사용자가 고른 과거 위치를 다시 라이브로 끌어올릴 수 있다.
let _liveLatencyCorrectionEnabled = true;
// [Dual-control 2026-07] Swift LowLatencyController(webParityHLSJS PID: rate + seekToLatency)가
//   이 세션의 지연 보정을 소유하면 JS 자기보정(maybeCorrectLatency)의 discrete forward-seek 를
//   끈다. 같은 3.0s 목표를 두 액추에이터(연속 rate vs MSE 플러시 seek)가 동시에 당기면
//   4.5~8.0s 밴드에서 'rate wobble + micro-skip' 이 ~8s 주기로 누적됐다(동일 목표 ≠ 멱등).
//   ⚠ _liveLatencyCorrectionEnabled 재사용 금지 — 그건 DVR 게이트라 forceLiveResync 와
//     liveMaxLatencyDuration 까지 함께 꺼 백그라운드 지연 누적 회귀를 부른다. 별도 플래그로 분리.
//   컨트롤러 없는 세션(멀티라이브 비선택 pane, low-latency off)은 false 유지 → JS 보정 계속.
let _latencyOwnedByController = false;
// hls.js 1.5.18은 stallCount를 targetLatency에 누적하고 외부 reset setter를 제공하지 않는다.
// 복구 직후에는 짧게 늘어난 목표를 존중하되, 건강한 재생이 이어지면 프로파일 기준으로 돌아가
// 앱만 스톨을 겪은 뒤 웹보다 영구적으로 뒤에 고착되는 것을 막는다.
let _lastPlaybackInstabilityAt = 0;
// [v4 / 2026-05-10] 임계값 완화 — 잦은 nudge 로 인한 가시적 끊김 방지.
const STALL_COOLDOWN_MS = 3000;     // 1.5s → 3s: 너무 자주 발화 방지
const STALL_RESET_MS = 5000;
const STALL_LOOP_TOLERANCE_S = 0.5;
const STAGE4_WINDOW_MS = 60000;
const STAGE4_MAX_IN_WINDOW = 3;
// [검증 2026-08-13 NEW-2] 콜드 세션(프레임 0) 포기 문턱. `_coldSessionSince` 선언부 참조.
//   값의 근거: 종전(STALL-6 이전)에는 루프 지름길이 3트리거 = 한 사이클 ≈18s 였고 60s 윈도우
//   안에 STAGE-4 4회를 태워 **≈54s** 에 포기했다. 그 체감을 유지하는 자리에 둔다 —
//   6s 재감지 주기에서 첫 STAGE-4 가 ≈48s, 그 다음 트리거가 ≈54·60·66s 이므로 여기서 문턱을
//   넘는다. 이보다 짧게 잡으면 8패인 콜드스타트의 '느리지만 살아나는' 패인을 죽이고,
//   길게 잡으면 검은 화면이 그만큼 길어진다.
//   ⚠ 이건 STAGE-4 **횟수** 예산이 아니라 **벽시계** 예산이다. 횟수로는 막을 수 없다 —
//     한 사이클이 48s 라 어떤 횟수 예산도 몇 분 뒤에나 발동한다.
const COLD_SESSION_GIVEUP_MS = 60000;
const CT_STALL_THRESHOLD_MS = 6000; // 4s → 6s: 일시적 네트워크 변동 흡수
const WAITING_TIMEOUT_MS = 6000;    // 4s → 6s: 동일 사유
// [잔여수정 2026-08-12 STALL-8] CT 트리거가 게이트에 걸려 드롭됐을 때 `_lastCTChangeAt` 에
//   되돌려 주는 크레딧. 다음 재시도가 CT_STALL_THRESHOLD_MS − 이 값 = 2초 뒤에 오게 한다.
//   0 으로 두면(=시계를 그대로 두면) 1초 폴링 틱마다 재호출돼 버퍼 스캔이 낭비되고,
//   CT_STALL_THRESHOLD_MS 로 두면 종전의 6초 지연으로 되돌아간다. 스톨 복구 쿨다운(3s)보다
//   짧게 잡아, 쿨다운이 풀리는 즉시 재감지가 가능하도록 한다.
const CT_STALL_RETRY_CREDIT_MS = 4000;
// [잔여수정 2026-08-12 STALL-7] 'seeking' 이 열어 둔 `_isSeeking` 을 강제로 닫는 한도.
//
// ⚠ [정정 2026-08-13 NEW-1] 이 상수의 **하한 근거를 이전 주석이 틀리게 적고 있었다.**
//    "'seeked' 대기의 상한 = fragLoadPolicy.maxTimeToFirstByteMs(≤ FIRST_BYTE_BUDGET_MAX_MS
//    = 4000) 이므로 4s 까지가 정상 seek" 이라고 썼는데, 사실이 아니다. 'seeked' 는 목표
//    fragment 가 **다운로드·append 까지** 끝나야 오므로 지배 예산은 `maxLoadTimeMs: 20000`
//    이고, first-byte 타임아웃은 `timeoutRetry: { maxNumRetry: 6, retryDelayMs: 0 }` 로
//    즉시 재시도된다(같은 블록 주석이 "first-byte(4s)와 총 다운로드(20s)를 분리한다" 고
//    이미 적어 두었다). 즉 **정상 seek 이 5s 를 넘길 수 있다** — 4000 은 하한이 아니었다.
//
//   실제 제약은 이렇다:
//   · **상한 < 6000** (강한 제약) — 재감지 주기(CT_STALL_THRESHOLD_MS / WAITING_TIMEOUT_MS
//     = 6000)보다 먼저 풀려야 한다. 6s 이상으로 잡으면 고착 해제 직후 도착하는 첫 트리거가
//     아직 남아 있는 `_isSeeking` 게이트에 드롭돼 재감지가 한 주기 더 밀린다.
//   · **하한** — '정상 seek 을 절대 안 끊는 값' 은 존재하지 않는다(그러려면 ≥ 20000 이라야
//     하는데 위 상한과 모순된다). 그래서 상한 쪽을 택하고, 조기 해제의 비용이 작다는 것으로
//     정당화한다: 해제는 **게이트만 연다**(진행 중인 seek 을 취소하지 않는다). seek 대입 즉시
//     `currentTime` 이 목표로 바뀌어 CT 시계가 그 시점부터 다시 세므로, 실제 개입이 가능한
//     가장 이른 시점은 seek+6s 의 stage 1 = `video.play()` 뿐이고 그건 무해하다. 진행 중
//     fragment 를 취소할 수 있는 stage 2(`hls.startLoad(-1)`)는 누적 3트리거가 필요해
//     seek+≈18s 이며, 그쯤이면 `maxLoadTimeMs`(20s) 로 hls.js 자신이 포기하는 지점이다.
//   ⚠ 그래도 이 값을 4000 이하로 내리지 말 것 — 조기 해제 구간이 넓어질수록 위 stage 2
//     간섭이 실제 fragment 로드 예산 안쪽으로 들어온다.
//   ⚠ 조기 해제가 '지연 보정 이중 발동' 을 만들지 않는 이유: maybeCorrectLatency 는
//     `video.readyState < 3` 과 '현재 위치를 포함하는 buffered range' 를 함께 요구하는데,
//     미버퍼 목표로의 seek 이 진행 중이면 둘 다 성립하지 않는다. 스톨 트리거 2종은 어차피
//     6s 무진행 관측을 요구한다(seek 대입 즉시 currentTime 이 목표로 바뀌므로 CT 시계는
//     그 시점부터 다시 센다). 즉 해제 후 실제로 개입이 가능해지는 시점은 6s 쪽이다.
const SEEK_GUARD_TIMEOUT_MS = 5000;
// [잔여수정 2026-08-12 STALL-1] '재생 의도는 있는데 일시정지' 상태를 결함으로 확정하기까지의
//   유지 시간 겸 재시도 간격(하나로 겸해 play() 폭풍을 원천 차단한다 — 조건이 지속되는 한
//   이 간격마다 정확히 1회씩만 재시도한다).
//   · 하한: 재개 경로의 지연 콜백(100ms) + CT 모니터 틱(1s) 지터를 넉넉히 덮어야 정상적인
//     재개 왕복을 결함으로 오인하지 않는다.
//   · 상한: 스톨 임계(6000)보다 짧게 둔다. 이 상태는 CT 모니터가 시계를 되감는 구간이라
//     '6s 무진행' 이 **영원히 성립하지 않는다** — 스톨 경로가 대신 잡아 주기를 기다릴 수 없다.
//   STALL_COOLDOWN_MS 와 같은 3000 이지만 정책이 다르므로 상수를 공유하지 않는다.
const SILENT_PAUSE_RECOVERY_MS = 3000;
// [검증 2026-08-13 NEW-3] 한 고착 구간에서 올릴 `RESUME_PLAY_REJECTED` 보고의 상한.
//   3회면 '들어갔다(첫 보고)' 와 '자기치유되지 않는다(반복)' 를 모두 보여 준다. 그 뒤의
//   반복은 새 정보가 0인데 브릿지 웨이크업만 만든다. 재시도 자체는 이 상한과 무관하게 계속된다.
const SILENT_PAUSE_MAX_REPORTS = 3;
let _silentPauseReports = 0;
// [First-play 2026-09-04] 첫 play 거부(`AUTOPLAY_BLOCKED`) 보고 상한 — 세션당.
//   `SILENT_PAUSE_MAX_REPORTS` 와 같은 정책이다: **재시도에는 상한을 두지 않고 보고에만**
//   둔다. 재시도를 멈추면 패인이 영구 검은 화면이 되고, 보고를 안 멈추면 소비자가 로그뿐인
//   IPC 가 4초마다 영구히 남는다.
const FIRST_PLAY_MAX_REJECT_REPORTS = 3;
let _firstPlayRejectReports = 0;

// 지연 보정/스톨 복구가 전방 버퍼 끝으로 재생 헤드를 밀어 넣으면, 다음 2초 세그먼트가
// 조금만 늦어도 즉시 waiting 상태가 된다. 자동 seek 는 전방 여유를 남기고,
// 평상시 지연 보정은 작은 배속으로 수렴시켜 반복적인 탐색을 피한다.
// [2026-07] 1.5→2.0: chzzk 세그먼트가 2.0s 인데 reserve 1.5s 는 한 세그먼트보다 짧아,
//   seek 직후 다음 세그먼트가 조금만 늦어도(직접 fetch=프록시 평활 없음) starvation → waiting.
//   특히 채널 오픈 시 edge−10s→3.0 스냅(seekToLatency) 이 이 플로어에 물려 startup 재버퍼를
//   유발했다. 한 세그먼트 런웨이 확보. 2.0 초과 금지 — 라이브 윈도우가 얕을 때 목표 스냅을
//   엣지보다 뒤로 밀어 수렴을 지연시킨다.
const MIN_FORWARD_BUFFER_AFTER_SEEK_S = 2.0;
const LATENCY_CORRECTION_MIN_DRIFT_S = 1.5;
const LATENCY_CATCHUP_RATE = 1.03;
const LATENCY_CATCHUP_STOP_DRIFT_S = 0.5;
const LATENCY_CATCHUP_BUFFER_MARGIN_S = 0.5;
const STALL_RECOVERY_BUFFER_RESERVE_S = 1.5;
// [BG Latency 2026-07-11] 하드 리싱크 파라미터. 목표 대비 드리프트가 이 값 미만이면
//   무개입(maybeCorrectLatency 의 완만한 경로에 위임), 그 이상일 때만 gap-crossing seek.
//   쿨다운으로 startLoad 재무장/재버퍼 빈도를 제한한다.
const BG_RESYNC_MIN_DRIFT_S = 2.0;
const HARD_RESYNC_COOLDOWN_MS = 6000;
// [Rebuffer fix 2026-07-26] 하드 리싱크가 로더를 재무장(startLoad = 내부 stopLoad 로 진행 중
//   fragment 취소)해도 되는 전방 버퍼 상한. 이 값보다 버퍼가 많으면 로더는 정상 동작 중이므로
//   재무장이 순손해(세그먼트 구멍)다. 한 세그먼트(2.0s)의 절반 — "곧 굶는다" 판정선.
const RESYNC_RELOAD_MIN_BUFFER_S = 1.0;
const STALL_TARGET_GRACE_MS = 20000;
const MAX_STALL_TARGET_BACKOFF_S = 3.0;
// hls.js fatal NETWORK/MEDIA 오류는 실제로 startLoad/recoverMediaError로 복구 가능한 경우가
// 많다. Swift에 최종 실패로 보고하기 전에 짧은 윈도우의 제한된 복구 예산을 사용한다.
const FATAL_RECOVERY_WINDOW_MS = 30000;
const FATAL_RECOVERY_MAX_IN_WINDOW = 3;
// [Fix 2026-07-10] 슬라이딩 윈도우 예산만으로는 '느리게 실패하는' 스트림(타임아웃형 —
// 실패 사이클이 10초를 넘으면 30초 윈도우에 2건 이하만 남음)이 예산을 영원히 소진하지
// 않아, 만료/차단된 동일 URL 로 startLoad 를 무한 반복했다. Swift 쪽은 recoverable
// fatal 을 오류로 치지 않으므로(isInErrorState 미설정) 패인은 오류 표시도 자동 재시도도
// 없는 검은 화면으로 영구 방치됐다. 성공 신호(FRAG_LOADED) 없이 연속된 fatal 복구가
// 이 횟수에 도달하면 회복 불가로 승격해 Swift 헬스체크가 새 URL 로 재시작하게 한다.
const FATAL_CONSECUTIVE_MAX = 4;
let _fatalRecoveryHistory = [];
let _consecutiveFatalRecoveries = 0;

function takeFatalRecoverySlot() {
    if (_consecutiveFatalRecoveries >= FATAL_CONSECUTIVE_MAX) return false;
    const now = Date.now();
    _fatalRecoveryHistory = _fatalRecoveryHistory.filter(function(t) {
        return now - t < FATAL_RECOVERY_WINDOW_MS;
    });
    if (_fatalRecoveryHistory.length >= FATAL_RECOVERY_MAX_IN_WINDOW) return false;
    _fatalRecoveryHistory.push(now);
    _consecutiveFatalRecoveries += 1;
    return true;
}

// ─── [매니페스트 창 2026-09-04] `startLoad` 로 되살릴 수 없는 유일한 상태 ───────────
//
// hls.js 1.7.1 실물(`hls.min.js`)에서 확인한 세 가지 사실:
//   · 마스터 매니페스트 요청의 **유일한 발화점**은 `Hls.loadSource()` 의
//     `trigger(MANIFEST_LOADING)` 이다.
//   · `PlaylistLoader.startLoad = function(e){}` — **빈 함수**다. 즉 `hls.startLoad()` 는
//     마스터 매니페스트를 절대 다시 요청하지 않는다.
//   · `PlaylistLoader.stopLoad = destroyInternalLoaders` — 진행 중인 마스터 요청을 **파기**한다.
//
// 따라서 레벨이 한 번도 파싱되지 않은 인스턴스는 `stopLoad()` 한 번으로 영구히 죽는다:
// 재개(`resumeLoading` 의 `startLoad`)도, 치명 오류 복구(`ERROR` 핸들러의 `startLoad`)도
// 전부 no-op 이라 요청이 다시 나가지 않는다. 새 오류도 없으니 `FATAL_CONSECUTIVE_MAX`
// 승격조차 걸리지 않아 Swift 는 이 패인을 '정상'으로 본다 — 오류 카드도 재연결도 없는
// 영구 검은 패인이다.
//
// 이 창은 실재하고 흔하다: `HLSJSPlayerEngine.play(url:)` 이 **같은 MainActor 블록에서**
// `loadSource` 직후 `suspendLoading()` 을 보낸다(가림/디코드 예산 패인). 두 evaluateJS
// 사이 간격은 마이크로초라 매니페스트 응답은 언제나 그 뒤에 온다.
/// 이 인스턴스가 마스터 매니페스트를 파싱해 레벨을 갖고 있는가.
/// (`startLoad` 계열 복구가 의미를 갖는 유일한 전제다.)
function hasParsedLevels() {
    if (!hls) return false;
    const levels = hls.levels;
    return !!(levels && levels.length > 0);
}
/// 마스터 매니페스트를 다시 요청한다. `startLoad` 가 no-op 인 상태의 유일한 탈출구다.
/// 레벨이 없는 세션에서만 부른다 — 레벨이 있으면 `loadSource` 는 MSE 재부착까지 동반해
/// 재생 중인 버퍼를 통째로 버린다.
function reloadManifestSource() {
    if (!hls || !_currentSourceURL) return false;
    try {
        hls.loadSource(_currentSourceURL);
        return true;
    } catch (e) {
        return false;
    }
}

// ─── 프로파일 설정 (v6 / 2026-07-09 — duration 기반 웹 패리티) ─────────────
//
// chzzk 매니페스트 특성 (2026-05-09 검증):
//   • 2초 세그먼트 (EXTINF=2.001) — 짧고 일정.
//   • LL-HLS 태그 없음 (#EXT-X-PART, #EXT-X-SERVER-CONTROL 미발급).
//   • TARGETDURATION=10 (실제는 2s, 이는 hls.js 가 각 세그먼트 fetch 에 사용하는 timeout 의 baseline).
//   • EXT-X-INDEPENDENT-SEGMENTS — 모든 세그먼트가 IDR 시작.
//
// [v6 핵심 — count → duration 전환 (2026-07-09)]
//   hls.js 1.5.x 의 targetLatency = liveSyncDuration ?? (liveSyncDurationCount ×
//   levelDetails.targetduration) + min(1×stallCount, targetduration) — hls.min.js
//   LatencyController 실물 확인. 곱해지는 값은 실측 세그먼트 길이(2s)가 아니라 매니페스트
//   TARGETDURATION(chzzk=10s)이므로, 기존 count=3 의 실효 타깃은 6s 가 아니라 30s 였고
//   liveSyncPosition 도 edge−targetduration(10s) 플로어에 걸렸다 — 앱이 웹보다 항상
//   10~30s 뒤에서 시작·복귀하던 근본 원인. 초 단위 liveSyncDuration/liveMaxLatencyDuration
//   으로 전환해 TARGETDURATION 값에 면역이 되게 한다.
//   [hls.js 포크 2026-10-05] 포크(1.7.x-cview, 패치 0001 liveSyncReference 'segment')에서는 이 플로어가
//     실제 세그먼트(≈2s) 기준이다. 아래 로직은 일반 방어로 그대로 둔다.
//   ⚠ hls.js 는 count 계열과 duration 계열 키 혼용 시 new Hls() 에서 throw ("Illegal
//     hls.js config: don't mix up ...") — count 키는 완전히 제거해야 한다.
//   ⚠ liveSyncOnStallIncrementCount 는 hls.js 1.5.x 에 존재하지 않는 죽은 키였다
//     (스톨 증가는 1s/회 하드코딩, 캡=targetduration) — 함께 제거.
//   또한 liveMaxLatencyDuration > liveSyncDuration 필수(아니면 throw).
//
// 핵심 결정 (v5 에서 유지):
//   • lowLatencyMode — v1 은 LL 끔(false). [matchWeb v2 2026-09-27] 실험 플래그(웹 동기화 v2)에서만 켠다.
//     (2026-09-27 실측: 치지직 LLHLS 재생목록에는 EXT-X-PART·EXT-X-SERVER-CONTROL 이 있다 — 위
//      "LL-HLS 태그 없음" 은 2026-05 관측이다. v1 이 끄는 이유는 partial fetch / blocking reload
//      경로의 요청 증가·보류를 플래그 밖 세션에 들이지 않기 위해서다.)
//   • progressive: false — partial fragment 재생 시도가 chzzk 에서 stall 유발.
//   • stretchShortVideoTrack: false — chzzk 는 정확한 PDT timing, AV stretch 불필요.
//   • testBandwidth: false — 시작 직후 ABR test 로 인한 초기 지연 제거.
//   • maxBufferHole: 0.5 — chzzk 의 작은 IDR 갭에 적합 (1.0 은 너무 큼).
const PROFILES = {
    ultraLow: {
        liveSyncDuration: 4.0,          // 구 count=2 의 설계 의도(2×2s) 복원
        liveMaxLatencyDuration: 12.0,
        liveBackBufferLength: 4,
        maxBufferLength: 6,
        maxMaxBufferLength: 12,
        maxBufferSize: 20 * 1024 * 1024,
    },
    lowLatency: {
        liveSyncDuration: 6.0,          // 구 count=3 의 설계 의도(3×2s) 복원
        liveMaxLatencyDuration: 16.0,
        liveBackBufferLength: 6,
        maxBufferLength: 12,
        maxMaxBufferLength: 20,
        maxBufferSize: 40 * 1024 * 1024,
    },
    // [데드코드 정리 2026-08-11] PROFILES.multiLive 제거 — Swift 쪽에서 이 키를 고르는
    //   경로가 없었다(선대입 2곳을 startStream 이 항상 덮어썼고, 프로파일 결정 함수에
    //   .multiLive 반환 분기가 없다). 8패인 전부 webParity 로 돌고 있었다.
    //   되살릴 때는 Swift PID 목표(webParityHLSJS 3.0s)와 반드시 함께 바꿀 것 —
    //   JS 홀드백 8.0 과 PID 목표 3.0 이 동시에 서면 서로를 되돌린다.
    // mirror — 웹 기본 동작 근사 (디버그용). 진짜 hls.js 기본값(count=3)은 chzzk
    // TARGETDURATION=10 에서 30s 타깃이 되므로 그대로 둘 수 없다. 웹 노미널 hold-back
    // 6s 를 duration 으로 고정하고, 버퍼 상한만 hls.js 기본값(30/60s)을 유지한다.
    mirror: {
        liveSyncDuration: 6.0,
        liveMaxLatencyDuration: 24.0,
        liveBackBufferLength: 10,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        maxBufferSize: 60 * 1024 * 1024,
    },
    // webParity — chzzk 웹 플레이어 재생 위치 미러.
    // [웹 지연 맞춤 2026-11-12] 치지직 웹은 hls.js(네이버 포크 1.6.13)로 LLHLS 를 lowLatencyMode 로 싣고
    //   `liveSyncDuration = 2` 를 준다(glive index 번들 `HlsPlugin.config.experimental['hls.js']`). 이 프로파일도
    //   LL 로 싣고(`webLlEligible`) 같은 2.0s 를 LL 재생목록 끝 기준으로 겨냥한다. 따라잡기는 웹 규칙
    //   (`webCatchupTick`)이 맡는다. Rust `LowLatencyConfiguration::WEB_MATCH_HLSJS.target_latency` 와 같은 값.
    //   (종전 [실측 2026-07-09] 3.0s 는 LL 을 끈 hls.js 의 세그먼트 끝 기준이었다.)
    webParity: {
        liveSyncDuration: 2.0,
        // 웹은 liveMaxLatencyDuration 이 없다(라이브 구간 20s 안에서는 끊겨도 제자리). hls.js 의 자동 점프는 Rust 안전망
        //   (WEB_MATCH_HLSJS.max_latency 20s)보다 뒤에서만 걸리게 둔다.
        liveMaxLatencyDuration: 24.0,
        liveBackBufferLength: 6,
        maxBufferLength: 12,
        maxMaxBufferLength: 20,
        maxBufferSize: 40 * 1024 * 1024,
    },
    // [2026-09-25 되감기] 로컬 타임시프트 재생목록(프록시 `/_ts/`)을 재생할 때만 쓴다.
    //   라이브 엣지를 쫓지 않으므로 버퍼를 넉넉히 두고(되감은 위치에서 끊김 없이), 자동 라이브
    //   복귀는 Swift 가 `setLiveLatencyCorrectionEnabled(false)` 로 먼저 끈다(liveMaxLatency
    //   = ∞). `liveSyncDuration` 은 시작 위치가 재생목록의 `EXT-X-START` 로 정해져 쓰이지 않는다.
    timeshift: {
        liveSyncDuration: 6.0,
        liveMaxLatencyDuration: 24.0,
        liveBackBufferLength: 30,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        maxBufferSize: 60 * 1024 * 1024,
    }
};

// [2026-09-25 되감기] 로컬 타임시프트 재생 중인가 — `loadSource` 가 프로필로 정한다.
let _timeshiftMode = false;
// 로컬 재생목록의 가장 오래된 조각 근처에서 멈추면 그 조각이 밀려난 뒤 hls.js 가 재생 위치를
//   재생목록 밖으로 보고 라이브(엣지)로 끌어당긴다. 가장 오래된 끝에서 이만큼은 비켜 둔다.
const TIMESHIFT_OLDEST_GUARD_S = 6;

/// 로컬 타임시프트 재생목록 안에서 엣지 기준 `behindSec` 초 전으로 옮긴다(재로드 없음).
function seekTimeshift(behindSec) {
    if (!_timeshiftMode || !hls) return false;
    const d = hls.latestLevelDetails;
    if (!d || !d.fragments || d.fragments.length === 0) return false;
    const lo = d.fragmentStart + TIMESHIFT_OLDEST_GUARD_S;
    const hi = d.edge - 1;
    if (!(isFinite(lo) && isFinite(hi) && hi > lo)) return false;
    const behind = Math.max(0, Number(behindSec) || 0);
    performPlaybackSeek(Math.min(hi, Math.max(lo, d.edge - behind)), 'timeshiftPosition');
    return true;
}

/// 되감은 위치가 가장 오래된 끝의 가드 안으로 밀려 들어오면 앞으로 비켜 둔다.
function guardTimeshiftOldestEdge(details) {
    if (!_timeshiftMode || !details || !details.fragments || details.fragments.length === 0) return;
    const floor = details.fragmentStart + TIMESHIFT_OLDEST_GUARD_S;
    if (!isFinite(floor) || !(details.edge > floor + 2)) return;
    if (video.currentTime > 0 && video.currentTime < floor) {
        performPlaybackSeek(floor + 2, 'timeshiftOldestEdge');
    }
}

/// 타임시프트 재로드(STAGE-4) 때 쓸 URL — 지금 보던 위치(엣지 기준 초)를 `start` 로 다시 싣는다.
function timeshiftReloadURL(url) {
    const d = hls && hls.latestLevelDetails;
    if (!url || !d || !isFinite(d.edge)) return url;
    const behind = Math.max(0, d.edge - (video.currentTime || 0));
    const base = url.split('?')[0];
    return base + '?start=' + behind.toFixed(3);
}
