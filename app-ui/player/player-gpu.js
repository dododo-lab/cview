// 재생 페이지(player.html) — WebGL/WebGPU 업스케일·선명화·모션 보류·GPU 출력 검증·자원 회수.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// 선명한 화면을 WebGL 로 그릴 수 있나 — 업스케일과 같은 캔버스·같은 프레임 콜백을 쓴다.
let _sharpenGpuFailed = false;
function _sharpenGpuWanted() {
    if (_levelMode) return _plan.path === 'sharpen';
    if (!_sharpen || _sharpenGpuFailed || !video || !video.videoHeight) return false;
    if (!video.requestVideoFrameCallback) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    return !!_containRect();
}
function _gpuWanted() { return _upscaleNeeded() || _sharpenGpuWanted(); }
// 캔버스가 언샤프를 그리고 있나 — level 모드는 확대 경로에서 언샤프를 더하지 않는다(선명화기는 하나).
function _gpuSharpenActive() {
    if (_levelMode) {
        const want = _plan.path === 'sharpen' || (_plan.path === 'upscale' && _plan.post > 0 && _plan.cas != null);
        return !!(want && _upscaler && _upscaler.active && !_sharpenGpuFailed);
    }
    return !!(_sharpen && _upscaler && _upscaler.active && !_sharpenGpuFailed);
}

const _UPSCALE_VERTEX = '#version 300 es\n' +
    'in vec2 p; out vec2 uv;\n' +
    'void main(){ uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }';
// Catmull-Rom 9탭(쌍선형 하드웨어 보간을 이용한 16탭 등가). 링잉은 0..1 로 자른다.
const _UPSCALE_CATMULL = '#version 300 es\nprecision highp float;\n' +
    'in vec2 uv; out vec4 o; uniform sampler2D t; uniform vec2 size;\n' +
    'void main(){\n' +
    ' vec2 sp = vec2(uv.x, 1.0 - uv.y) * size; vec2 t1 = floor(sp - 0.5) + 0.5; vec2 f = sp - t1;\n' +
    ' vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)); vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);\n' +
    ' vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f)); vec2 w3 = f * f * (-0.5 + 0.5 * f);\n' +
    ' vec2 w12 = w1 + w2; vec2 t12 = (t1 + w2 / w12) / size; vec2 t0 = (t1 - 1.0) / size; vec2 t3 = (t1 + 2.0) / size;\n' +
    ' vec4 r = texture(t, vec2(t0.x, t0.y)) * w0.x * w0.y + texture(t, vec2(t12.x, t0.y)) * w12.x * w0.y\n' +
    '   + texture(t, vec2(t3.x, t0.y)) * w3.x * w0.y + texture(t, vec2(t0.x, t12.y)) * w0.x * w12.y\n' +
    '   + texture(t, vec2(t12.x, t12.y)) * w12.x * w12.y + texture(t, vec2(t3.x, t12.y)) * w3.x * w12.y\n' +
    '   + texture(t, vec2(t0.x, t3.y)) * w0.x * w3.y + texture(t, vec2(t12.x, t3.y)) * w12.x * w3.y\n' +
    '   + texture(t, vec2(t3.x, t3.y)) * w3.x * w3.y;\n' +
    ' o = vec4(clamp(r.rgb, 0.0, 1.0), 1.0);\n}';
// AMD FidelityFX CAS(대비 적응형 선명화) — 이미 경계가 강한 곳은 덜, 흐린 곳은 더 선명하게.
const _UPSCALE_CAS = '#version 300 es\nprecision highp float;\n' +
    'in vec2 uv; out vec4 o; uniform sampler2D t; uniform vec2 texel; uniform float sharp;\n' +
    'vec3 s(vec2 d){ return texture(t, uv + d * texel).rgb; }\n' +
    'void main(){\n' +
    ' vec3 a = s(vec2(-1,-1)), b = s(vec2(0,-1)), c = s(vec2(1,-1)), d = s(vec2(-1,0)), e = s(vec2(0,0));\n' +
    ' vec3 f = s(vec2(1,0)), g = s(vec2(-1,1)), h = s(vec2(0,1)), i = s(vec2(1,1));\n' +
    ' vec3 mn = min(min(min(d, e), min(f, b)), h); mn += min(mn, min(min(a, c), min(g, i)));\n' +
    ' vec3 mx = max(max(max(d, e), max(f, b)), h); mx += max(mx, max(max(a, c), max(g, i)));\n' +
    ' vec3 amp = sqrt(clamp(min(mn, 2.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));\n' +
    ' vec3 w = amp * (-1.0 / mix(8.0, 5.0, sharp));\n' +
    ' o = vec4(clamp(((b + d + f + h) * w + e) / (1.0 + 4.0 * w), 0.0, 1.0), 1.0);\n}';

// [Metal 최적화 2026-10-24] 선명한 화면 패스 합치기 — 예전엔 복사 → 가로 흐림 → 세로 흐림 → 언샤프 합성
//   네 번 출력 크기 화면을 그렸다. 지금은 가로 흐림이 영상 텍스처를 바로 읽고(flip 으로 행 순서만 맞춘다),
//   세로 흐림이 언샤프 합성까지 한다 — 선명한 화면만 켜면 2패스, 업스케일과 같이면 4패스(예전 5).
//   값은 같다: 복사 텍스처는 출력 텍셀 중심에서 영상을 한 번 읽은 것이고, 흐림도 텍셀 중심만 읽었다.
// 분리형 가우시안(한 방향) — σ 는 출력(장치) 픽셀 단위, 반경 최대 12.
const _GPU_BLUR = '#version 300 es\nprecision highp float;\n' +
    'in vec2 uv; out vec4 o; uniform sampler2D t; uniform vec2 dir; uniform float sigma; uniform int radius; uniform float flip;\n' +
    'void main(){\n' +
    ' vec2 c = flip > 0.5 ? vec2(uv.x, 1.0 - uv.y) : uv;\n' +
    ' vec3 acc = vec3(0.0); float ws = 0.0; float k = -0.5 / (sigma * sigma);\n' +
    ' for (int i = -12; i <= 12; i++) {\n' +
    '  if (i < -radius || i > radius) continue;\n' +
    '  float w = exp(float(i * i) * k); acc += texture(t, c + dir * float(i)).rgb * w; ws += w;\n' +
    ' }\n' +
    ' o = vec4(acc / ws, 1.0);\n}';
// 세로 흐림 + 언샤프 마스크 합성 — SVG 판과 같은 식: edge = clamp(원본 − 흐림, 0, 1), 결과 = clamp(원본 + amount·edge).
//   (feComposite arithmetic 결과는 0..1 로 잘린다 — 그래서 경계는 밝아지는 쪽으로만 더해진다.) amount 1 = 치지직.
const _GPU_BLUR_UNSHARP = '#version 300 es\nprecision highp float;\n' +
    'in vec2 uv; out vec4 o; uniform sampler2D t; uniform sampler2D b; uniform vec2 dir; uniform float sigma; uniform int radius; uniform float flip; uniform float amount;\n' +
    'void main(){\n' +
    ' vec3 acc = vec3(0.0); float ws = 0.0; float k = -0.5 / (sigma * sigma);\n' +
    ' for (int i = -12; i <= 12; i++) {\n' +
    '  if (i < -radius || i > radius) continue;\n' +
    '  float w = exp(float(i * i) * k); acc += texture(t, uv + dir * float(i)).rgb * w; ws += w;\n' +
    ' }\n' +
    ' vec3 s = texture(b, flip > 0.5 ? vec2(uv.x, 1.0 - uv.y) : uv).rgb;\n' +
    ' vec3 e = clamp(s - acc / ws, 0.0, 1.0);\n' +
    ' o = vec4(clamp(s + amount * e, 0.0, 1.0), 1.0);\n}';

function _compileUpscaleProgram(gl, fragment) {
    function shader(type, source) {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, source); gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || 'shader');
        return sh;
    }
    const program = gl.createProgram();
    gl.attachShader(program, shader(gl.VERTEX_SHADER, _UPSCALE_VERTEX));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, fragment));
    gl.bindAttribLocation(program, 0, 'p');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'link');
    return program;
}

// 유니폼 위치는 프로그램을 만들 때 한 번만 찾는다(예전엔 프레임마다 getUniformLocation 을 열 번 남짓 불렀다).
//   샘플러 번호도 여기서 한 번 정한다 — 프로그램 상태라 매 프레임 다시 넣을 필요가 없다.
function _uniforms(gl, program, names, samplers) {
    const loc = {};
    for (const n of names) loc[n] = gl.getUniformLocation(program, n);
    if (samplers) {
        gl.useProgram(program);
        for (const n in samplers) gl.uniform1i(loc[n], samplers[n]);
    }
    return loc;
}

function _createUpscaler() {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext && canvas.getContext('webgl2',
        { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, preserveDrawingBuffer: false,
          powerPreference: 'low-power' });
    if (!gl) return null;
    canvas.id = 'cview-upscale';
    canvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none;';
    try {
        const up = {
            backend: 'webgl', draw: _drawUpscaledFrameGL, clear: _clearUpscaledFrameGL,
            canvas: canvas, gl: gl, active: false, frameId: 0,
            catmull: _compileUpscaleProgram(gl, _UPSCALE_CATMULL),
            cas: _compileUpscaleProgram(gl, _UPSCALE_CAS),
            blur: _compileUpscaleProgram(gl, _GPU_BLUR),
            blurUnsharp: _compileUpscaleProgram(gl, _GPU_BLUR_UNSHARP),
            source: gl.createTexture(), scaled: gl.createTexture(), fbo: gl.createFramebuffer(),
            fboW: 0, fboH: 0, sourceMip: false,
            // 선명화 단계 텍스처(출력 크기): CAS 결과 · 가로 흐림
            work: [gl.createTexture(), gl.createTexture()],
            workFbo: [gl.createFramebuffer(), gl.createFramebuffer()],
            workW: [0, 0], workH: [0, 0]
        };
        up.loc = {
            catmull: _uniforms(gl, up.catmull, ['t', 'size'], { t: 0 }),
            cas: _uniforms(gl, up.cas, ['t', 'texel', 'sharp'], { t: 0 }),
            blur: _uniforms(gl, up.blur, ['t', 'dir', 'sigma', 'radius', 'flip'], { t: 0 }),
            blurUnsharp: _uniforms(gl, up.blurUnsharp, ['t', 'b', 'dir', 'sigma', 'radius', 'flip', 'amount'], { t: 0, b: 1 })
        };
        const quad = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, quad);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        for (const tex of [up.source, up.scaled].concat(up.work)) {
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        }
        canvas.addEventListener('webglcontextlost', function(ev) {
            ev.preventDefault();
            _upscalerFailed = true;
            _sharpenGpuFailed = true; // 선명한 화면은 SVG 필터로 돌아간다
            _deactivateUpscaler();
            if (_levelMode) _replanSharpness(); // 선명도: 언샤프는 SVG(sharpen-css), '크게 볼 때만'이면 끔
            _applyComposedFilter();
            postToSwift('pictureEnhance', { upscale: false, error: 'WEBGL_CONTEXT_LOST' });
        });
        document.body.appendChild(canvas);
        return up;
    } catch (e) {
        postToSwift('pictureEnhance', { upscale: false, error: 'WEBGL_SHADER', detail: String(e).slice(0, 120) });
        return null;
    }
}

// [VRAM 2026-11-24] 작업 텍스처는 쓰는 장만 그 크기로 할당한다 — 예전엔 하나를 부르면 두 장(work[0]·work[1])을 함께
//   영상 크기로 잡았는데, 비확대 선명화는 work[1] 만, 확대 Lv3 만 둘 다 쓴다(4K 면 한 장이 33 MB).
function _gpuTarget(up, i, w, h) {
    const gl = up.gl;
    if (up.workW[i] !== w || up.workH[i] !== h) {
        gl.bindTexture(gl.TEXTURE_2D, up.work[i]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, up.workFbo[i]);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, up.work[i], 0);
        up.workW[i] = w; up.workH[i] = h;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, up.workFbo[i]);
    gl.viewport(0, 0, w, h);
    return up.work[i];
}

// 캔버스(장치 픽셀) 크기와 그 안의 영상 사각형 — 두 백엔드가 같이 쓴다. y 는 위에서부터.
function _gpuGeometry(up) {
    // <video> CSS 크기는 한 번만 읽는다 — 예전엔 영상 사각형·출력 크기·배율에 프레임마다 5번, 캔버스 크기를 바꾼 뒤에도 다시 읽었다.
    const cssW = video.clientWidth, cssH = video.clientHeight;
    const rect = _containRect(cssW, cssH);
    if (!rect || !video.videoWidth) return null;
    const dpr = window.devicePixelRatio || 1;
    let cw = Math.round(cssW * dpr), ch = Math.round(cssH * dpr);
    const over = (cw * ch) / UPSCALE_MAX_OUTPUT_PIXELS;
    const shrink = over > 1 ? 1 / Math.sqrt(over) : 1;
    cw = Math.max(1, Math.round(cw * shrink)); ch = Math.max(1, Math.round(ch * shrink));
    if (up.canvas.width !== cw || up.canvas.height !== ch) { up.canvas.width = cw; up.canvas.height = ch; }
    const k = (cw / Math.max(1, cssW));
    const vx = Math.min(cw - 1, Math.max(0, Math.round(rect.x * k)));
    const vy = Math.min(ch - 1, Math.max(0, Math.round(rect.y * k)));
    const vw = Math.max(1, Math.min(cw - vx, Math.round(rect.w * k)));
    const vh = Math.max(1, Math.min(ch - vy, Math.round(rect.h * k)));
    // 선명한 화면 σ 는 CSS px 기준 세기를 출력 픽셀로 바꾼 값(SVG 필터도 요소의 CSS 좌표에서 흐린다).
    const sigma = Math.max(0.3, _sharpen * k);
    return { cw: cw, ch: ch, k: k, vx: vx, vy: vy, vw: vw, vh: vh,
             sigma: sigma, radius: Math.min(12, Math.ceil(sigma * 3)) };
}

function _drawUpscaledFrame() {
    const up = _upscaler;
    if (!up || !up.active) return;
    up.draw(up);
}

function _drawUpscaledFrameGL(up) {
    const g = _gpuGeometry(up);
    if (!g) return;
    const gl = up.gl, L = up.loc;
    const vw = g.vw, vh = g.vh;
    const upscale = _upscaleNeeded();
    const sharpen = _gpuSharpenActive();
    // 선명도(level 모드)는 단계별 CAS 세기·언샤프 세기를 쓰고, 확대 경로에서는 언샤프를 더하지 않는다(sharpen=false).
    const cas = _levelMode ? _plan.cas : UPSCALE_SHARPNESS;
    const amount = _levelMode ? (upscale ? _plan.post : _plan.amount) : 1;
    if (_levelMode && !upscale && !sharpen) { _clearUpscaledFrameGL(up); return; } // 재판정 직전의 과도 상태
    // 1) 영상 → 원본 텍스처
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, up.source);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    // 작은 패인처럼 크게 줄여 그릴 때는 밉맵으로 계단(앨리어싱)을 막는다.
    const mip = !upscale && vw < video.videoWidth * 0.75;
    if (mip) gl.generateMipmap(gl.TEXTURE_2D);
    if (up.sourceMip !== mip) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
        up.sourceMip = mip;
    }
    const toScreen = function() {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, g.cw, g.ch);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.viewport(g.vx, g.ch - g.vy - vh, vw, vh);
    };
    // 선명화가 읽을 원본: 확대면 CAS 결과(작업 텍스처 0), 아니면 영상 텍스처 그대로(행 순서만 뒤집어 읽는다).
    let base = up.source, flip = 1;
    if (upscale && cas == null) {
        // 선명도 '약' 확대 — Catmull-Rom 만 화면에 바로(1패스, 출력 크기 텍스처 없음)
        toScreen();
        gl.useProgram(up.catmull);
        gl.bindTexture(gl.TEXTURE_2D, up.source);
        gl.uniform2f(L.catmull.size, video.videoWidth, video.videoHeight);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        return;
    }
    if (upscale) {
        // 2) 출력 크기 텍스처로 Catmull-Rom 확대
        if (up.fboW !== vw || up.fboH !== vh) {
            gl.bindTexture(gl.TEXTURE_2D, up.scaled);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, vw, vh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.bindFramebuffer(gl.FRAMEBUFFER, up.fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, up.scaled, 0);
            up.fboW = vw; up.fboH = vh;
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, up.fbo);
        gl.viewport(0, 0, vw, vh);
        gl.useProgram(up.catmull);
        gl.bindTexture(gl.TEXTURE_2D, up.source);
        gl.uniform2f(L.catmull.size, video.videoWidth, video.videoHeight);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        // 3) CAS 선명화 — 선명한 화면도 켜져 있으면 화면 대신 작업 텍스처로
        if (sharpen) base = _gpuTarget(up, 0, vw, vh); else toScreen();
        flip = 0;
        gl.useProgram(up.cas);
        gl.bindTexture(gl.TEXTURE_2D, up.scaled);
        gl.uniform2f(L.cas.texel, 1 / vw, 1 / vh);
        gl.uniform1f(L.cas.sharp, cas);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if (!sharpen) return;
    }
    // 4) 선명한 화면 — 가로 흐림(원본 → 작업 텍스처 1), 세로 흐림 + 언샤프 합성(→ 화면).
    gl.useProgram(up.blur);
    gl.uniform1f(L.blur.sigma, g.sigma);
    gl.uniform1i(L.blur.radius, g.radius);
    gl.uniform1f(L.blur.flip, flip);
    gl.uniform2f(L.blur.dir, 1 / vw, 0);
    const h1 = _gpuTarget(up, 1, vw, vh);
    gl.bindTexture(gl.TEXTURE_2D, base);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    toScreen();
    gl.useProgram(up.blurUnsharp);
    gl.uniform1f(L.blurUnsharp.sigma, g.sigma);
    gl.uniform1i(L.blurUnsharp.radius, g.radius);
    gl.uniform1f(L.blurUnsharp.flip, flip);
    gl.uniform1f(L.blurUnsharp.amount, amount);
    gl.uniform2f(L.blurUnsharp.dir, 0, 1 / vh);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, base);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, h1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function _clearUpscaledFrameGL(up) {
    const gl = up.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
}

// ─── [Metal 최적화 2026-10-24] WebGPU 백엔드 — WebKit 의 WebGPU 는 Metal 을 바로 부른다 ───
//   WebGL 은 ANGLE 이 GL 호출을 Metal 로 번역하고, 영상은 프레임마다 texImage2D 로 RGBA 텍스처에
//   한 번 복사(YUV→RGB 변환 포함)해야 했다. WebGPU 는 importExternalTexture 로 디코더가 낸 프레임
//   (IOSurface)을 복사 없이 바로 읽는다 — 프레임마다 영상 해상도 복사 한 번과 GL 번역 비용이 빠진다.
//   · 쓸 수 없으면(구형 macOS·어댑터 없음·장치 분실·검증 오류) 조용히 WebGL 로 돌아간다.
//   · 처음 필요할 때만 장치를 연다 — 화질 기능을 안 쓰는 패인은 GPU 장치를 만들지 않는다.
//   · ?gpu=webgl 로 WebGL 을 강제할 수 있다(측정·비교용, perf/tools/metal-bench).
const GPU_BACKEND_PREF = (function() {
    try {
        const q = new URLSearchParams(location.search).get('gpu');
        return q === 'webgl' || q === 'webgpu' ? q : 'auto';
    } catch (e) { return 'auto'; }
})();
let _webgpu = null;            // { device, format }
let _webgpuState = 'idle';     // idle | pending | ready | failed

function _probeWebGPU() {
    if (_webgpuState !== 'idle') return;
    const gpu = typeof navigator !== 'undefined' ? navigator.gpu : null;
    if (GPU_BACKEND_PREF === 'webgl' || !gpu || typeof gpu.requestAdapter !== 'function') {
        _webgpuState = 'failed';
        return;
    }
    _webgpuState = 'pending';
    gpu.requestAdapter({ powerPreference: 'low-power' })
        .then(function(adapter) { return adapter ? adapter.requestDevice() : null; })
        .then(function(device) {
            if (!device) throw new Error('no adapter');
            _webgpu = { device: device, format: gpu.getPreferredCanvasFormat() };
            _webgpuState = 'ready';
            device.lost.then(function(info) {
                if (_webgpu && _webgpu.device === device) _webgpuFail('WEBGPU_DEVICE_LOST', info && info.message);
            });
            device.addEventListener('uncapturederror', function(ev) {
                _webgpuFail('WEBGPU_ERROR', ev && ev.error && ev.error.message);
            });
        })
        .catch(function(e) {
            _webgpuState = 'failed';
            _webgpu = null;
            postToSwift('pictureEnhance', { gpuBackend: 'webgl', error: 'WEBGPU_UNAVAILABLE', detail: String(e).slice(0, 120) });
        })
        .then(function() { _reconcileUpscaler(); });
}

// [선명한 화면 검은 화면 2026-10-25] MSE(hls.js) 영상은 WebGPU 로 그리지 않는다.
//   macOS 27.2 WebKit 에서 MediaSource 로 재생하는 <video> 를 importExternalTexture 로 읽으면 오류 없이
//   검은 프레임만 나온다(치지직 라이브 1080p60 실측: 영상 밝기 0.17~0.21, WebGPU 캔버스 0.000·불투명).
//   파일 재생(AVPlayer 경로)은 정상이라 metal-bench(mp4)에서는 드러나지 않았다. 앱의 재생은 전부
//   hls.js(MSE)이므로 이때는 처음부터 WebGL 을 쓴다. ?gpu=webgpu 는 측정용으로 그대로 강제한다.
//   이 판정이 빗나가도 _verifyGpuOutput 이 검은 출력을 잡아 다음 백엔드로 넘긴다.
function _webgpuAllowedForSource() {
    if (GPU_BACKEND_PREF === 'webgpu') return true;
    if (GPU_BACKEND_PREF === 'webgl') return false;
    if (hls || video.srcObject) return false;
    // 네이티브 HLS(hls.js 미지원 폴백)도 같은 디코더 경로로 보고 막는다.
    const src = video.currentSrc || video.src || '';
    return src.indexOf('blob:') !== 0 && !/\.m3u8(\?|#|$)/i.test(src);
}

// WebGPU 를 버리고 WebGL 로 다시 만든다.
function _webgpuFail(code, detail) {
    if (_webgpuState === 'failed') return;
    _webgpuState = 'failed';
    _webgpu = null;
    const up = _upscaler;
    if (up && up.backend === 'webgpu') {
        _deactivateUpscaler();
        if (up.canvas.parentNode) up.canvas.parentNode.removeChild(up.canvas);
        _upscaler = null;
    }
    postToSwift('pictureEnhance', { gpuBackend: 'webgl', error: code, detail: String(detail || '').slice(0, 120) });
    _reconcileUpscaler();
}

// WGSL — GLSL 판과 같은 식. uv 는 위에서부터(WebGPU 텍스처·화면 좌표가 둘 다 위가 0)라 뒤집기가 없다.
//   외부 텍스처(영상)는 밉맵이 없어, 크게 줄일 때는 출력 픽셀 하나에 n×n 표본을 평균한다(밉맵 대신).
const _WGSL = `
struct U { a: vec4f, b: vec4f };
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@group(0) @binding(0) var smp: sampler;
@group(0) @binding(1) var ext: texture_external;
@group(0) @binding(2) var ta: texture_2d<f32>;
@group(0) @binding(3) var tb: texture_2d<f32>;
@group(0) @binding(4) var<uniform> u: U;

@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: V;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);
  return o;
}
fn ex(c: vec2f) -> vec3f { return textureSampleBaseClampToEdge(ext, smp, c).rgb; }
fn sa(c: vec2f) -> vec3f { return textureSampleLevel(ta, smp, c, 0.0).rgb; }
fn sb(c: vec2f) -> vec3f { return textureSampleLevel(tb, smp, c, 0.0).rgb; }

// 영상 → 출력 크기. u.a = (영상 w, h, 표본 n, 모드 1=Catmull-Rom), u.b.xy = 출력 텍셀
@fragment fn resample(v: V) -> @location(0) vec4f {
  if (u.a.w > 0.5) {
    let size = u.a.xy;
    let sp = v.uv * size; let t1 = floor(sp - 0.5) + 0.5; let f = sp - t1;
    let w0 = f * (-0.5 + f * (1.0 - 0.5 * f)); let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    let w2 = f * (0.5 + f * (2.0 - 1.5 * f)); let w3 = f * f * (-0.5 + 0.5 * f);
    let w12 = w1 + w2; let t12 = (t1 + w2 / w12) / size; let t0 = (t1 - 1.0) / size; let t3 = (t1 + 2.0) / size;
    let r = ex(vec2f(t0.x, t0.y)) * w0.x * w0.y + ex(vec2f(t12.x, t0.y)) * w12.x * w0.y
      + ex(vec2f(t3.x, t0.y)) * w3.x * w0.y + ex(vec2f(t0.x, t12.y)) * w0.x * w12.y
      + ex(vec2f(t12.x, t12.y)) * w12.x * w12.y + ex(vec2f(t3.x, t12.y)) * w3.x * w12.y
      + ex(vec2f(t0.x, t3.y)) * w0.x * w3.y + ex(vec2f(t12.x, t3.y)) * w12.x * w3.y
      + ex(vec2f(t3.x, t3.y)) * w3.x * w3.y;
    return vec4f(clamp(r, vec3f(0.0), vec3f(1.0)), 1.0);
  }
  let n = max(1, i32(u.a.z));
  var acc = vec3f(0.0);
  for (var y = 0; y < n; y++) {
    for (var x = 0; x < n; x++) {
      let off = (vec2f(f32(x), f32(y)) + 0.5) / f32(n) - 0.5;
      acc += ex(v.uv + off * u.b.xy);
    }
  }
  return vec4f(acc / f32(n * n), 1.0);
}

// AMD FidelityFX CAS. u.a = (텍셀 x, y, 세기)
@fragment fn cas(v: V) -> @location(0) vec4f {
  let tx = u.a.xy;
  let a = sa(v.uv + vec2f(-1.0, -1.0) * tx); let b = sa(v.uv + vec2f(0.0, -1.0) * tx); let c = sa(v.uv + vec2f(1.0, -1.0) * tx);
  let d = sa(v.uv + vec2f(-1.0, 0.0) * tx); let e = sa(v.uv); let f = sa(v.uv + vec2f(1.0, 0.0) * tx);
  let g = sa(v.uv + vec2f(-1.0, 1.0) * tx); let h = sa(v.uv + vec2f(0.0, 1.0) * tx); let i = sa(v.uv + vec2f(1.0, 1.0) * tx);
  var mn = min(min(min(d, e), min(f, b)), h); mn += min(mn, min(min(a, c), min(g, i)));
  var mx = max(max(max(d, e), max(f, b)), h); mx += max(mx, max(max(a, c), max(g, i)));
  let amp = sqrt(clamp(min(mn, 2.0 - mx) / max(mx, vec3f(1e-4)), vec3f(0.0), vec3f(1.0)));
  let w = amp * (-1.0 / mix(8.0, 5.0, u.a.z));
  return vec4f(clamp(((b + d + f + h) * w + e) / (1.0 + 4.0 * w), vec3f(0.0), vec3f(1.0)), 1.0);
}

// 가우시안 무게. u.a = (방향 x, y, σ, 반경)
fn gw(i: i32) -> f32 { return exp(f32(i * i) * (-0.5 / (u.a.z * u.a.z))); }

// 가로 흐림 — 영상(외부 텍스처)에서 바로 / 작업 텍스처에서
@fragment fn blurExt(v: V) -> @location(0) vec4f {
  let r = i32(u.a.w); var acc = vec3f(0.0); var ws = 0.0;
  for (var i = -12; i <= 12; i++) {
    if (i < -r || i > r) { continue; }
    let w = gw(i); acc += ex(v.uv + u.a.xy * f32(i)) * w; ws += w;
  }
  return vec4f(acc / ws, 1.0);
}
@fragment fn blurTex(v: V) -> @location(0) vec4f {
  let r = i32(u.a.w); var acc = vec3f(0.0); var ws = 0.0;
  for (var i = -12; i <= 12; i++) {
    if (i < -r || i > r) { continue; }
    let w = gw(i); acc += sa(v.uv + u.a.xy * f32(i)) * w; ws += w;
  }
  return vec4f(acc / ws, 1.0);
}

// 세로 흐림(tb) + 언샤프 합성 — 원본은 영상 / 작업 텍스처(ta)
fn vblur(c: vec2f) -> vec3f {
  let r = i32(u.a.w); var acc = vec3f(0.0); var ws = 0.0;
  for (var i = -12; i <= 12; i++) {
    if (i < -r || i > r) { continue; }
    let w = gw(i); acc += sb(c + u.a.xy * f32(i)) * w; ws += w;
  }
  return acc / ws;
}
fn unsharp(s: vec3f, bl: vec3f) -> vec4f {
  let e = clamp(s - bl, vec3f(0.0), vec3f(1.0));
  return vec4f(clamp(s + u.b.x * e, vec3f(0.0), vec3f(1.0)), 1.0);
}
@fragment fn unsharpExt(v: V) -> @location(0) vec4f { return unsharp(ex(v.uv), vblur(v.uv)); }
@fragment fn unsharpTex(v: V) -> @location(0) vec4f { return unsharp(sa(v.uv), vblur(v.uv)); }
`;

// 각 단계가 실제로 쓰는 바인딩(자동 레이아웃은 안 쓰는 바인딩을 빼므로 정확히 맞춘다).
const _WGPU_BINDINGS = {
    resample: ['ext'], cas: ['ta'], blurExt: ['ext'], blurTex: ['ta'],
    unsharpExt: ['ext', 'tb'], unsharpTex: ['ta', 'tb']
};
const _WGPU_SLOT = { ext: 1, ta: 2, tb: 3 };

function _createUpscalerWebGPU() {
    if (!_webgpu) return null;
    const device = _webgpu.device;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext && canvas.getContext('webgpu');
    if (!ctx) return null;
    try {
        ctx.configure({ device: device, format: _webgpu.format, alphaMode: 'premultiplied' });
        const module = device.createShaderModule({ code: _WGSL });
        const up = {
            backend: 'webgpu', draw: _drawUpscaledFrameWebGPU, clear: _clearUpscaledFrameWebGPU,
            canvas: canvas, ctx: ctx, device: device, module: module, active: false, frameId: 0,
            sampler: device.createSampler({ magFilter: 'linear', minFilter: 'linear',
                addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' }),
            pipes: {},
            // 단계마다 유니폼 버퍼 하나(한 번 제출 안에서 서로 덮어쓰지 않게)
            ubuf: [0, 1, 2, 3].map(function() {
                return device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            }),
            udata: new Float32Array(8),
            tex: [null, null, null], texW: 0, texH: 0
        };
        canvas.id = 'cview-upscale';
        canvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none;';
        document.body.appendChild(canvas);
        return up;
    } catch (e) {
        postToSwift('pictureEnhance', { gpuBackend: 'webgl', error: 'WEBGPU_SETUP', detail: String(e).slice(0, 120) });
        return null;
    }
}

function _wgpuPipe(up, entry, toScreen) {
    const format = toScreen ? _webgpu.format : 'rgba8unorm';
    const key = entry + '|' + format;
    let p = up.pipes[key];
    if (!p) {
        p = up.device.createRenderPipeline({
            layout: 'auto',
            vertex: { module: up.module, entryPoint: 'vs' },
            fragment: { module: up.module, entryPoint: entry, targets: [{ format: format }] },
            primitive: { topology: 'triangle-list' }
        });
        up.pipes[key] = p;
    }
    return p;
}

function _wgpuWorkTextures(up, w, h) {
    if (up.texW === w && up.texH === h) return;
    for (let i = 0; i < up.tex.length; i++) {
        if (up.tex[i]) up.tex[i].destroy();
        up.tex[i] = up.device.createTexture({ size: [w, h], format: 'rgba8unorm',
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    }
    up.texW = w; up.texH = h;
}

// 한 단계 = 렌더 패스 하나. target 이 null 이면 화면(캔버스)의 영상 사각형에 그린다.
function _wgpuPass(up, enc, entry, slot, uniforms, srcs, target, g, screenView) {
    const toScreen = !target;
    const pipe = _wgpuPipe(up, entry, toScreen);
    const d = up.udata;
    d.fill(0);
    for (let i = 0; i < uniforms.length; i++) d[i] = uniforms[i];
    up.device.queue.writeBuffer(up.ubuf[slot], 0, d);
    const entries = [{ binding: 0, resource: up.sampler }, { binding: 4, resource: { buffer: up.ubuf[slot] } }];
    for (const name of _WGPU_BINDINGS[entry]) {
        const src = srcs[name];
        entries.push({ binding: _WGPU_SLOT[name], resource: name === 'ext' ? src : src.createView() });
    }
    const bind = up.device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: entries });
    const pass = enc.beginRenderPass({ colorAttachments: [{
        view: toScreen ? screenView : target.createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store'
    }] });
    if (toScreen) pass.setViewport(g.vx, g.vy, g.vw, g.vh, 0, 1);
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bind);
    pass.draw(3);
    pass.end();
}

function _drawUpscaledFrameWebGPU(up) {
    const g = _gpuGeometry(up);
    if (!g) return;
    const vw = g.vw, vh = g.vh;
    const upscale = _upscaleNeeded();
    const sharpen = _gpuSharpenActive();
    const cas = _levelMode ? _plan.cas : UPSCALE_SHARPNESS;
    const amount = _levelMode ? (upscale ? _plan.post : _plan.amount) : 1; // 언샤프 세기 — u.b.x(넘기지 않으면 0 이 되니 늘 넘긴다)
    if (_levelMode && !upscale && !sharpen) { _clearUpscaledFrameWebGPU(up); return; }
    // 디코더 프레임을 복사 없이 — 이 프레임 콜백 안에서만 유효하다.
    const ext = up.device.importExternalTexture({ source: video });
    const screenView = up.ctx.getCurrentTexture().createView();
    const enc = up.device.createCommandEncoder();
    const tx = 1 / vw, ty = 1 / vh;
    _wgpuWorkTextures(up, vw, vh);
    const A = up.tex[0], B = up.tex[1], C = up.tex[2];
    // 크게 줄일 때 출력 픽셀 하나에 들어가는 영상 화소 수만큼 표본(최대 4×4) — WebGL 판의 밉맵 대신.
    const ratio = video.videoWidth / vw;
    const n = upscale ? 1 : Math.max(1, Math.min(4, Math.round(ratio)));
    if (upscale && cas == null) {
        // 선명도 '약' 확대 — Catmull-Rom 만 화면에 바로(1패스)
        _wgpuPass(up, enc, 'resample', 0, [video.videoWidth, video.videoHeight, 1, 1, tx, ty], { ext: ext }, null, g, screenView);
    } else if (upscale) {
        _wgpuPass(up, enc, 'resample', 0, [video.videoWidth, video.videoHeight, 1, 1, tx, ty], { ext: ext }, A, g);
        _wgpuPass(up, enc, 'cas', 1, [tx, ty, cas, 0], { ta: A }, sharpen ? C : null, g, screenView);
        if (sharpen) {
            _wgpuPass(up, enc, 'blurTex', 2, [tx, 0, g.sigma, g.radius], { ta: C }, B, g);
            _wgpuPass(up, enc, 'unsharpTex', 3, [0, ty, g.sigma, g.radius, amount], { ta: C, tb: B }, null, g, screenView);
        }
    } else if (n === 1) {
        // 같은 크기·조금 줄일 때: 영상에서 바로 가로 흐림, 세로 흐림 + 합성 → 2패스
        _wgpuPass(up, enc, 'blurExt', 0, [tx, 0, g.sigma, g.radius], { ext: ext }, B, g);
        _wgpuPass(up, enc, 'unsharpExt', 1, [0, ty, g.sigma, g.radius, amount], { ext: ext, tb: B }, null, g, screenView);
    } else {
        _wgpuPass(up, enc, 'resample', 0, [video.videoWidth, video.videoHeight, n, 0, tx, ty], { ext: ext }, A, g);
        _wgpuPass(up, enc, 'blurTex', 1, [tx, 0, g.sigma, g.radius], { ta: A }, B, g);
        _wgpuPass(up, enc, 'unsharpTex', 2, [0, ty, g.sigma, g.radius, amount], { ta: A, tb: B }, null, g, screenView);
    }
    up.device.queue.submit([enc.finish()]);
}

function _clearUpscaledFrameWebGPU(up) {
    try {
        const enc = up.device.createCommandEncoder();
        enc.beginRenderPass({ colorAttachments: [{ view: up.ctx.getCurrentTexture().createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }] }).end();
        up.device.queue.submit([enc.finish()]);
    } catch (e) { /* 캔버스가 아직 설정되지 않았으면 지울 것도 없다 */ }
}

// [56차 MOTION-PLAYER01] 부모의 이동판(.ml-ghost)이 이 패인을 가리는 동안(visibility:hidden) 선명화·업스케일 GPU
//   그리기를 멈춘다 — 숨은 패인에도 rVFC 가 와서 프레임마다 텍스처 올리기·선명화를 했다. 그리기 콜백만 취소하고
//   GPU 컨텍스트·텍스처는 그대로 둔다(첫 프레임 확인·HLS 재생은 그대로). 해제하면 지금 프레임을 곧바로 다시 그린다.
//   부모가 해제를 못 부르는 경우(iframe 교체·예외)에 대비해 MOTION_HOLD_MAX_MS 뒤 스스로 푼다.
const MOTION_HOLD_MAX_MS = 2000;
let _motionHold = false;
let _motionHoldTimer = 0;
window.setMotionHold = function(on) {
    on = !!on;
    if (_motionHoldTimer) { clearTimeout(_motionHoldTimer); _motionHoldTimer = 0; }
    if (on) _motionHoldTimer = setTimeout(function() { _motionHoldTimer = 0; window.setMotionHold(false); }, MOTION_HOLD_MAX_MS);
    if (on === _motionHold) return;
    _motionHold = on;
    const up = _upscaler;
    if (!up || !up.active) return;
    if (on) {
        if (up.frameId && video.cancelVideoFrameCallback) { try { video.cancelVideoFrameCallback(up.frameId); } catch (e) {} }
        up.frameId = 0;
        return;
    }
    if (up.frameId) return;
    try { _drawUpscaledFrame(); } catch (e) { /* 다음 콜백에서 */ }
    _scheduleUpscaledFrame();
};

function _scheduleUpscaledFrame() {
    const up = _upscaler;
    if (!up || !up.active || !video.requestVideoFrameCallback) return;
    if (_motionHold) return; // [56차 MOTION-PLAYER01] 해제(setMotionHold(false))가 다시 건다
    up.frameId = video.requestVideoFrameCallback(function() {
        up.frameId = 0;
        if (!up.active || _upscaler !== up || _motionHold) return;
        try { _drawUpscaledFrame(); } catch (e) {
            _gpuBackendFailed(up, 'DRAW', String(e));
            return;
        }
        if (_gpuVerifyDue(up) && !_verifyGpuOutput(up)) return;
        _scheduleUpscaledFrame();
    });
}

// 그리기 백엔드를 버린다 — WebGPU 면 WebGL 로 다시 만들고, WebGL 이면 SVG 필터(선명한 화면)·업스케일 끔으로.
function _gpuBackendFailed(up, code, detail) {
    if (up.backend === 'webgpu') { _webgpuFail('WEBGPU_' + code, detail); return; }
    _upscalerFailed = true;
    _sharpenGpuFailed = true;
    _deactivateUpscaler();
    if (_levelMode) _replanSharpness();
    _applyComposedFilter(); // 선명한 화면은 SVG 필터로
    postToSwift('pictureEnhance', { upscale: false, error: 'WEBGL_' + code, detail: String(detail || '').slice(0, 120) });
}

// ─── [선명한 화면 검은 화면 2026-10-25] GPU 출력 검사 ───
//   GPU 경로는 예외도 검증 오류도 없이 영상 자리에 **불투명한 검정**만 그릴 수 있다 — 실제 앱(hls.js·MSE
//   영상)에서 선명한 화면을 켜면 소리·채팅은 나오는데 화면이 검게 남았다. 캔버스가 영상 위를 덮으므로
//   이런 실패는 아무 신호 없이 화면을 가린다. 그래서 켤 때마다 몇 프레임 뒤 원본 영상과 GPU 캔버스를
//   16×9 로 줄여 비교하고, 영상은 밝은데 캔버스만 불투명한 검정이면 그 백엔드를 버린다
//   (WebGPU → WebGL → SVG 필터). 결론이 날 때까지(어두운 장면이면 다시) 최대 GPU_VERIFY_MAX_TRIES 번,
//   한 번 통과하면 그 활성화 동안은 더 보지 않는다 — 동기 읽기 비용은 켤 때 몇 번뿐이다.
const GPU_VERIFY_FIRST_FRAME = 6;     // 켠 뒤 이만큼 그린 다음 첫 검사
const GPU_VERIFY_RETRY_FRAMES = 30;   // 결론이 안 나면(어두운 장면·읽기 실패) 다시 볼 간격
const GPU_VERIFY_MAX_TRIES = 12;
const GPU_VERIFY_MIN_VIDEO_LUMA = 0.06;
let _gpuProbe = null;

function _gpuVerifyDue(up) {
    const v = up.verify;
    if (!v || v.done) return false;
    v.drawn++;
    return v.drawn >= v.next;
}

// src 의 (sx, sy, sw, sh) 를 16×9 로 줄여 평균 밝기·불투명도(0..1). 읽을 수 없으면 null.
function _gpuProbeMean(src, sx, sy, sw, sh) {
    if (!_gpuProbe) {
        const canvas = document.createElement('canvas');
        canvas.width = 16; canvas.height = 9;
        const ctx = canvas.getContext && canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        _gpuProbe = ctx;
    }
    const ctx = _gpuProbe;
    try {
        ctx.clearRect(0, 0, 16, 9);
        if (sw > 0) ctx.drawImage(src, sx, sy, sw, sh, 0, 0, 16, 9); else ctx.drawImage(src, 0, 0, 16, 9);
        const d = ctx.getImageData(0, 0, 16, 9).data;
        let l = 0, a = 0;
        for (let i = 0; i < d.length; i += 4) {
            l += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
            a += d[i + 3];
        }
        const n = d.length / 4;
        return { luma: l / n / 255, alpha: a / n / 255 };
    } catch (e) { return null; }
}

// 순수 함수 — 검사 결론(JS 테스트가 직접 부른다). 'pass' | 'fail' | 'wait'
function gpuVerifyVerdict(videoMean, canvasMean) {
    if (!videoMean || !canvasMean) return 'wait';
    if (videoMean.luma < GPU_VERIFY_MIN_VIDEO_LUMA) return 'wait'; // 어두운 장면은 비교할 수 없다
    if (canvasMean.alpha < 0.5) return 'wait'; // 캔버스를 읽지 못했다(투명) — 이 경우 영상이 비쳐 보인다
    return canvasMean.luma < Math.max(0.02, videoMean.luma * 0.2) ? 'fail' : 'pass';
}

// 방금 그린 프레임을 검사한다(그린 콜백 안에서 — WebGL 버퍼는 합성 뒤 지워진다). 백엔드를 버렸으면 false.
function _verifyGpuOutput(up) {
    const v = up.verify;
    const g = _gpuGeometry(up);
    const verdict = g ? gpuVerifyVerdict(_gpuProbeMean(video, 0, 0, 0, 0),
        _gpuProbeMean(up.canvas, g.vx, g.vy, g.vw, g.vh)) : 'wait';
    v.tries++;
    if (verdict === 'fail') {
        postToSwift('pictureEnhance', { gpuBackend: up.backend, error: 'GPU_BLACK_OUTPUT' });
        _gpuBackendFailed(up, 'BLACK', 'canvas black while video is not');
        return false;
    }
    if (verdict === 'pass' || v.tries >= GPU_VERIFY_MAX_TRIES) {
        v.done = true;
        if (verdict === 'pass') postToSwift('pictureEnhance', { gpuBackend: up.backend, verified: true });
    } else {
        v.next = v.drawn + GPU_VERIFY_RETRY_FRAMES;
    }
    return true;
}

// [VRAM 2026-11-24] 꺼진 업스케일러(선명도 끔·창 가림·멀티라이브 파킹·'크게 볼 때만' 작아짐)가 텍스처와 캔버스
//   백킹을 그대로 쥐고 있었다(1440p ~100 MB, 4K ~200 MB). 잠깐 껐다 켜는 경우(창 전환 등)에는 다시 할당하지 않게
//   UPSCALER_IDLE_RELEASE_MS 동안 그대로 두고, 그 뒤에도 꺼져 있으면 1×1 로 줄인다. 다시 켜면 다음 그리기가 할당한다.
const UPSCALER_IDLE_RELEASE_MS = 3000;

function _deactivateUpscaler() {
    const up = _upscaler;
    if (!up) return;
    up.active = false;
    _fitVideoBox(); // [52차] 캔버스가 꺼지면 고정 영상 상자로 돌아간다
    if (up.frameId && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(up.frameId);
    up.frameId = 0;
    if (up.canvas.style.display !== 'none') up.canvas.style.display = 'none';
    if (!up.releaseTimer && !up.released) {
        up.releaseTimer = setTimeout(function() {
            up.releaseTimer = 0;
            if (_upscaler === up && !up.active) _releaseUpscalerMemory(up);
        }, UPSCALER_IDLE_RELEASE_MS);
    }
}

function _reconcileUpscaler() {
    // 선명도(level 모드)는 먼저 경로를 다시 정한다 — 창 크기·영상 해상도·가려짐·GPU 실패가 바뀔 때마다 여기로 온다.
    if (_levelMode) _replanSharpness();
    if (!_gpuWanted()) {
        const wasSharpening = _gpuSharpenActive();
        _deactivateUpscaler();
        // 선명화가 켜져 있으면 SVG 필터로 넘긴다(가려진 창 등). 선명도는 경로가 바뀌었을 수 있어 늘 맞춘다(같으면 그대로).
        if (wasSharpening || _levelMode) _applyComposedFilter();
        return;
    }
    if (!_upscaler) {
        // WebGPU 장치를 여는 동안(수십 ms)은 SVG·CSS 필터로 보이고, 열리면 이 함수가 다시 불린다.
        const webgpuOk = _webgpuAllowedForSource();
        if (webgpuOk && _webgpuState === 'idle') _probeWebGPU();
        if (webgpuOk && _webgpuState === 'pending') return;
        _upscaler = (webgpuOk && _webgpuState === 'ready' && _createUpscalerWebGPU()) || _createUpscaler();
        if (!_upscaler) {
            _upscalerFailed = true;
            _sharpenGpuFailed = true;
            if (_levelMode) _replanSharpness();
            _applyComposedFilter();
            postToSwift('pictureEnhance', { upscale: false, error: 'WEBGL_UNAVAILABLE' });
            return;
        }
        postToSwift('pictureEnhance', { gpuBackend: _upscaler.backend });
    }
    if (_upscaler.active) {
        if (_levelMode) {
            _applyComposedFilter();
            // 일시정지 중에는 새 영상 프레임(rVFC)이 오지 않는다 — 단계·경로를 바꿨으면 지금 프레임을 새 값으로 다시 그린다.
            if (video.paused) { try { _drawUpscaledFrame(); } catch (e) { /* 다음 콜백에서 */ } }
        }
        return;
    }
    _upscaler.active = true;
    if (_upscaler.releaseTimer) { clearTimeout(_upscaler.releaseTimer); _upscaler.releaseTimer = 0; }
    _upscaler.released = false;
    _upscaler.verify = { drawn: 0, next: GPU_VERIFY_FIRST_FRAME, tries: 0, done: false };
    _applyComposedFilter(); // 영상·캔버스 모두 색 보정만(선명화는 캔버스가)
    _upscaler.canvas.style.display = '';
    try { _drawUpscaledFrame(); } catch (e) { /* 첫 프레임이 아직 없으면 다음 콜백에서 그린다 */ }
    _scheduleUpscaledFrame();
}

// 소스가 바뀌면 이전 채널의 마지막 프레임이 새 영상 위에 남지 않게 즉시 지운다.
function _clearUpscaledFrame() {
    const up = _upscaler;
    if (!up) return;
    up.clear(up);
    _deactivateUpscaler();
    _releaseUpscalerMemory(up);
}

// [VRAM 2026-11-23] 영상을 비우면(정지·채널 바꿈·멀티라이브 패인 닫기 → `emptied`) 출력·영상 크기 텍스처와
//   캔버스 백킹을 1×1 로 줄인다 — 선명도를 한 번 켠 패인이 닫혀 풀로 간 뒤에도 수십~백여 MB 를 쥐고 있었다.
//   컨텍스트·셰이더는 남겨 다시 켤 때 컴파일하지 않는다. 다음 그리기가 크기를 보고 다시 할당한다.
function _releaseUpscalerMemory(up) {
    try {
        if (up.backend === 'webgl') {
            const gl = up.gl;
            for (const tex of [up.source, up.scaled].concat(up.work)) {
                gl.bindTexture(gl.TEXTURE_2D, tex);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            }
            gl.bindTexture(gl.TEXTURE_2D, null);
            up.fboW = up.fboH = 0;
            up.workW = [0, 0];
            up.workH = [0, 0];
            up.sourceMip = null; // 다음 업로드에서 필터를 다시 맞춘다
        } else if (up.tex) {
            for (let i = 0; i < up.tex.length; i++) {
                if (up.tex[i]) up.tex[i].destroy();
                up.tex[i] = null;
            }
            up.texW = up.texH = 0;
        }
        up.canvas.width = 1;
        up.canvas.height = 1;
        up.released = true;
    } catch (e) { /* 컨텍스트를 잃었으면 이미 풀렸다 */ }
}

// 자동 밝기·색 보정(auto)과 [예전 방식] 업스케일(upscale). 앱은 { auto } 만 보낸다 — 업스케일은 선명도(setSharpness)가 맡는다.
//   upscale 키를 주면 예전 방식(_levelMode=false)으로 돌아간다(perf/tools·metal-bench 비교용).
function setPictureEnhancement(opts) {
    const o = opts || {};
    const hasUpscale = Object.prototype.hasOwnProperty.call(o, 'upscale');
    const auto = !!o.auto, upscale = hasUpscale ? !!o.upscale : _pictureEnhance.upscale;
    if (hasUpscale) _levelMode = false;
    _pictureEnhance = { auto: auto, upscale: upscale };
    if (!auto) _autoGain = { b: 1, c: 1, s: 1 };
    if (hasUpscale && !upscale) _upscalerFailed = false;
    _applyComposedFilter();
    _reconcileUpscaler();
    postToSwift('pictureEnhance', {
        auto: auto, upscale: upscale, upscaleActive: !!(_upscaler && _upscaler.active)
    });
}
