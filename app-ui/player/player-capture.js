// 재생 페이지(player.html) — 스크린샷·MediaRecorder 녹화.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// [Phase E8 / 2026-05-10] Canvas 기반 스크린샷.
//   <video> 의 현재 프레임을 OffscreenCanvas 에 drawImage → toBlob('image/png' or 'image/jpeg').
//   Blob → ArrayBuffer → base64 로 인코딩해 Swift 로 전달.
//   format: 'png' | 'jpeg', quality: 0.0~1.0 (jpeg 만 적용).
function takeScreenshot(format, quality) {
    if (!video || !video.videoWidth || !video.videoHeight) {
        postToSwift('screenshot', { ok: false, error: 'NO_VIDEO_FRAME' });
        return;
    }
    const fmt = (format === 'jpeg') ? 'image/jpeg' : 'image/png';
    const q = (typeof quality === 'number') ? quality : 0.92;
    try {
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const width = canvas.width;
        const height = canvas.height;
        canvas.toBlob(function(blob) {
            // 영상 크기 캔버스 백킹(4K 면 33 MB)을 GC 를 기다리지 않고 바로 놓는다(메모리 2026-11-24).
            canvas.width = 0;
            canvas.height = 0;
            if (!blob) {
                postToSwift('screenshot', { ok: false, error: 'TOBLOB_FAILED' });
                return;
            }
            const reader = new FileReader();
            reader.onload = function() {
                // dataURL → base64 부분만 추출.
                const dataURL = reader.result || '';
                const base64 = dataURL.indexOf(',') >= 0 ? dataURL.substring(dataURL.indexOf(',') + 1) : '';
                postToSwift('screenshot', {
                    ok: true,
                    format: fmt,
                    width: width,
                    height: height,
                    base64: base64
                });
            };
            reader.onerror = function() {
                postToSwift('screenshot', { ok: false, error: 'FILEREADER_FAILED' });
            };
            reader.readAsDataURL(blob);
        }, fmt, q);
    } catch (e) {
        postToSwift('screenshot', { ok: false, error: String(e) });
    }
}

// [Phase E7 / 2026-05-10] MediaRecorder 라이브 녹화.
//   video.captureStream() → MediaRecorder. mp4(h264) 우선, 없으면 WebM(vp9/vp8 + opus).
//   주의: chzzk 라이브는 H.264 + AAC 이지만 captureStream → MediaRecorder 가
//   재인코딩하므로 화질 손실 발생. 옵션 mimeType 으로 H.264 mp4 선호 (지원되면).
//
// [엔진 단일화 2026-08-11] **누적 → 스트리밍으로 전환.**
//   종전에는 전체 녹화분을 `_recordChunks` 에 메모리 누적했다가 stop 시점에 하나의
//   Blob → base64(부피 +33%) 로 **한 번에** 넘겼다. 30분 녹화면 수 GB 가 WebContent
//   힙에 쌓이고 마지막에 그 전체가 문자열로 한 번 더 복제된다. VLC 가 담당하던 녹화를
//   hls.js 로 옮기는 이상 그대로 둘 수 없는 구조였다.
//   이제 `start(timeslice)` 로 주기 chunk 를 받아 **도착하는 대로** Swift 에 넘기고,
//   Swift 가 파일에 이어붙인다. 메모리 사용량이 chunk 하나 크기로 유계가 된다.
//
//   ⚠ chunk **순서 보장**이 이 구조의 핵심이다. `blob.arrayBuffer()` 는 비동기라
//     그냥 호출하면 완료 순서가 뒤바뀔 수 있고, 그러면 컨테이너가 깨져 재생 불가
//     파일이 된다. 아래 `_recordQueue` 프라미스 체인으로 직렬화하고 `seq` 를 함께
//     보내 Swift 가 순서를 재확인한다. **이 직렬화를 제거하지 말 것.**
let _recorder = null;
let _recordStartedAt = 0;
let _recordSeq = 0;
let _recordQueue = Promise.resolve();
let _recordBytes = 0;
let _recordMime = '';

const RECORD_MIME_CANDIDATES = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm'
];

// 지원되는 첫 mimeType. 없으면 빈 문자열.
function pickRecordingMimeType(preferred) {
    const candidates = preferred ? [preferred].concat(RECORD_MIME_CANDIDATES) : RECORD_MIME_CANDIDATES;
    for (const c of candidates) {
        if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(c)) {
            return c;
        }
    }
    return '';
}

// Swift 가 저장 파일 확장자를 정하려면 **녹화 시작 전에** 컨테이너를 알아야 한다.
// (종전엔 `.ts` 로 이름 짓고 WebM 을 채워 넣을 수 있는 구조였다 — 감사 REC-2 와 같은 결함.)
function reportRecordingCapability() {
    const mime = pickRecordingMimeType(null);
    postToSwift('recording', {
        ok: mime !== '', state: 'capability',
        mimeType: mime,
        error: mime === '' ? 'NO_SUPPORTED_MIME' : null
    });
}

// ArrayBuffer → base64. `String.fromCharCode(...bytes)` 를 한 번에 쓰면 큰 chunk 에서
// 인자 개수 초과로 스택이 터지므로 조각내어 변환한다.
function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const step = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
}

function startRecording(mimeType, timesliceMs) {
    if (_recorder) {
        postToSwift('recording', { ok: false, state: 'already', error: 'ALREADY_RECORDING' });
        return;
    }
    if (!video || !video.captureStream) {
        postToSwift('recording', { ok: false, state: 'failed', error: 'CAPTURE_STREAM_UNSUPPORTED' });
        return;
    }
    let stream = null;
    try {
        // [30차] 형식을 먼저 고른다 — 고를 게 없으면 캡처 트랙을 만들지 않는다(예전엔 만든 트랙을 그대로 버렸다).
        const chosen = pickRecordingMimeType(mimeType);
        if (!chosen) {
            postToSwift('recording', { ok: false, state: 'failed', error: 'NO_SUPPORTED_MIME' });
            return;
        }
        stream = video.captureStream();
        _recordStream = stream;
        _recordSeq = 0;
        _recordBytes = 0;
        _recordMime = chosen;
        _recordQueue = Promise.resolve();
        _recorder = new MediaRecorder(stream, { mimeType: chosen });

        _recorder.ondataavailable = function(e) {
            if (!e.data || e.data.size === 0) return;
            const blob = e.data;
            const seq = _recordSeq++;
            _recordBytes += blob.size;
            // ⚠ 직렬화 — 위 주석 참조.
            _recordQueue = _recordQueue
                .then(function() { return blob.arrayBuffer(); })
                .then(function(buf) {
                    postToSwift('recording', {
                        ok: true, state: 'chunk',
                        seq: seq,
                        sizeBytes: blob.size,
                        base64: arrayBufferToBase64(buf)
                    });
                })
                .catch(function(err) {
                    postToSwift('recording', {
                        ok: false, state: 'error', seq: seq, error: String(err)
                    });
                });
        };

        _recorder.onstop = function() {
            const durationSec = (Date.now() - _recordStartedAt) / 1000.0;
            const totalBytes = _recordBytes;
            const mime = _recordMime;
            const chunks = _recordSeq;
            // ⚠ 마지막 chunk 전달이 끝난 **뒤에** 종료를 알린다. 먼저 알리면 Swift 가
            //   파일을 닫은 다음 늦은 chunk 가 도착해 잘린 파일이 된다.
            _recordQueue = _recordQueue.then(function() {
                postToSwift('recording', {
                    ok: true, state: 'stopped',
                    mimeType: mime,
                    durationSec: durationSec,
                    sizeBytes: totalBytes,
                    chunks: chunks
                });
                _recorder = null;
            });
            stopRecordStream(stream);
        };

        _recorder.onerror = function(ev) {
            postToSwift('recording', {
                ok: false, state: 'error',
                error: (ev && ev.error && ev.error.name) || 'RECORDER_ERROR'
            });
        };

        _recordStartedAt = Date.now();
        // timeslice 를 주면 주기적으로 dataavailable 이 발화한다. 너무 짧으면 브릿지
        // 왕복과 base64 변환이 잦아지고, 너무 길면 메모리 유계 효과가 약해진다.
        const slice = (timesliceMs && timesliceMs > 0) ? timesliceMs : 2000;
        _recorder.start(slice);
        postToSwift('recording', { ok: true, state: 'started', mimeType: chosen });
    } catch (e) {
        _recorder = null;
        stopRecordStream(stream);
        postToSwift('recording', { ok: false, state: 'failed', error: String(e) });
    }
}

// [30차] 녹화가 끝나면 captureStream 트랙을 멈춘다. 예전엔 그대로 두어, 녹화를 멈춘 뒤에도 <video> 의 캡처 파이프라인이
//   살아 있었고(Chromium WebView2 — 프레임을 계속 트랙으로 복사한다) 녹화할 때마다 영상·소리 트랙이 2개씩 쌓였다.
//   트랙을 멈춰도 <video> 재생은 그대로다.
let _recordStream = null;
function stopRecordStream(stream) {
    if (!stream) return;
    try { stream.getTracks().forEach(function(t) { try { t.stop(); } catch (e) {} }); } catch (e) {}
    if (_recordStream === stream) _recordStream = null;
}

function stopRecording() {
    if (!_recorder) {
        postToSwift('recording', { ok: false, state: 'idle', error: 'NOT_RECORDING' });
        return;
    }
    try { _recorder.stop(); } catch (e) {
        postToSwift('recording', { ok: false, state: 'failed', error: String(e) });
    }
}
