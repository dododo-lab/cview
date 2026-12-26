// 재생 페이지(player.html) — 색 보정·CSS/SVG 선명도·고정 영상 상자·자동 보정 표본.
//   player.html 이 player-*.js 를 정해진 순서로 싣는 고전 스크립트다(전역 스코프 공유 — 부모·Rust 가 이름으로 부르는
//   함수가 전역에 남는다). 로드 순서·파일 사이 규칙은 player-core.js 머리말을 본다.
'use strict';

// [Phase E6 / 2026-05-10] 비디오 보정 — CSS filter 기반.
//   brightness / contrast / saturate / hue / gamma(근사) / sharpPixel.
//   CSS 표준엔 gamma 가 없어 brightness 보정으로 근사.
let _sharpPixelScaling = false;

function setSharpPixelScaling(on) {
    _sharpPixelScaling = !!on;
    if (!video) return;
    const rendering = _sharpPixelScaling ? 'pixelated' : '';
    if (video.style.imageRendering !== rendering) video.style.imageRendering = rendering;
}

function applyVideoAdjust(opts) {
    if (!video) return;
    if (opts.sharpPixel != null) setSharpPixelScaling(opts.sharpPixel);
    const enabled = !!opts.enabled;
    if (!enabled) {
        _manualAdjust = null;
        _applyComposedFilter();
        return;
    }
    const b = (opts.brightness != null) ? opts.brightness : 1.0;
    const c = (opts.contrast != null) ? opts.contrast : 1.0;
    const s = (opts.saturation != null) ? opts.saturation : 1.0;
    const h = (opts.hue != null) ? opts.hue : 0.0;
    const g = (opts.gamma != null) ? opts.gamma : 1.0;
    const gammaBrightness = (g === 1.0) ? 1.0 : Math.pow(2.0, (g - 1.0) * -1.0);
    // 기본 보정값은 필터 없는 비디오 경로를 유지한다. 활성 보정의 순서/정밀도는 보존.
    const neutral = b === 1 && c === 1 && s === 1 && h === 0 && g === 1;
    _manualAdjust = neutral ? null : { b: b * gammaBrightness, c: c, s: s, h: h };
    _applyComposedFilter();
}

// ─── [화질 향상 2026-10-04] 자동 보정 + 업스케일링 ───
//   · 자동 보정: 2초 메트릭 틱에서 현재 프레임을 32×18 로 떠 밝기 분포·채도를 보고, 어두운 장면은
//     밝기를, 대비가 낮은(뿌연) 장면은 대비를, 색이 바랜 장면은 채도를 **완만하게** 올린다. 결과는
//     수동 보정 위에 곱해 같은 CSS filter 로 나간다 — 새 타이머·프레임별 작업이 없다.
//   · 업스케일링: 표시 크기가 영상 해상도보다 UPSCALE_MIN_RATIO 이상 클 때만 WebGL2 캔버스를
//     <video> 위에 덮어 Catmull-Rom 확대 + CAS(대비 적응형 선명화)로 그린다. 새 프레임이 올 때만
//     (requestVideoFrameCallback) 그리고, 축소·동일 크기(멀티라이브 격자 등)에서는 켜지지 않는다.
//     페이지가 숨으면(visibilitychange) 끄고, 다시 보이면 켠다 — 가려진 창에서는 GPU 를 쓰지 않는다.
//   ⚠ <video> 는 그대로 둔다 — 프레임 확인(rVFC)·스크린샷·녹화·지표가 모두 <video> 를 본다.
let _manualAdjust = null;              // { b, c, s, h } 또는 null(수동 보정 꺼짐)
let _pictureEnhance = { auto: false, upscale: false };
let _autoGain = { b: 1, c: 1, s: 1 };   // 틱마다 목표로 다가가는 자동 보정 배율
let _autoProbe = null;
let _autoUnreadable = false;
let _upscaler = null;
let _upscalerFailed = false;
const AUTO_ENHANCE_SMOOTHING = 0.35;
const UPSCALE_MIN_RATIO = 1.15;
const UPSCALE_MAX_OUTPUT_PIXELS = 3840 * 2160;
const UPSCALE_SHARPNESS = 0.55;

function _clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// ─── [선명한 화면 2026-10-22] 치지직 웹 플레이어(pzp-filter-unsharpmask)와 같은 SVG 언샤프 마스크 ───
//   흐린 사본(feGaussianBlur σ=세기, 기본 1)을 빼 경계를 얻고(원본 − 흐림) 원본에 한 번 더한다(k2=1·k3=1).
//   CSS filter 의 url() 로 걸어 웹킷이 그리기 단계에서 처리한다 — 프레임마다 JS·캔버스 작업이 없다.
//   예전 "선명한 화면"(setSharpPixelScaling)은 확대 때 픽셀을 그대로 두는 것이라 이름을 "픽셀 그대로 확대"로 바꿨다.
let _sharpen = 0; // 0 = 끔, 그 밖 = 세기(가우시안 σ)
const SHARPEN_FILTER_ID = 'cview-unsharp';

// ─── [선명도 통합 2026-11-14] '선명한 화면'과 '업스케일'을 '선명도' 하나(0 끔·1 약·2 중·3 강)로 ───
//   앱(JS)은 setSharpness(level, {upscale, enlargedOnly}) 하나만 부른다. 경로는 enhancePlan(순수 함수)이 정한다.
//   영상보다 크게 보이면(무대·시청 화면, 표시 높이×dpr ≥ 영상 높이×1.15) Catmull-Rom 확대 + CAS(출력 해상도),
//   아니면 출력 해상도에서 치지직식 언샤프(σ=1 CSS px). 처리 순서는 늘 '확대 → 출력 해상도에서 선명화'다
//   (헤일로 폭이 화면 기준으로 일정 — 먼저 선명화하면 확대 배율만큼 헤일로가 넓어진다).
//   예전처럼 둘을 함께 켜면 Catmull 링잉 → CAS → 한쪽 언샤프(1배)가 겹쳐 밝은 헤일로·잡티가 커졌다(4패스).
//   · 단계(같은 프레임 실측, 2026-11-14 · PR 본문 참고):
//     약 = 언샤프 0.5배 / 확대는 Catmull-Rom 만(1패스)
//     중 = 예전 '선명한 화면'(언샤프 1배)·예전 '업스케일'(CAS 0.55)과 화소가 같다
//     강 = 언샤프 1.5배 / 확대는 CAS 0.55 뒤에 언샤프 0.5배(post) — 예전 '둘 다'(post 1배)보다 헤일로가 작다.
//   · upscale=false(그리드 패인)는 확대하지 않는다 — 패인마다 GPU 확대 비용이 붙는다.
//   · enlargedOnly 면 확대할 때만 처리하고 그 밖에는 원본 그대로(GPU 0).
//   · 예전 API(setSharpen·setPictureEnhancement({upscale}))를 부르면 '예전 방식'(_levelMode=false)으로 돌아가
//     예전과 같은 판정·4패스를 그린다 — perf/tools·metal-bench 비교용. 앱은 더는 부르지 않는다.
const SHARPNESS_PLANS = [null, { amount: 0.5, cas: null, post: 0 }, { amount: 1, cas: 0.55, post: 0 }, { amount: 1.5, cas: 0.55, post: 0.5 }];
const UPSCALE_EXIT_RATIO = 1.10; // 이미 확대 중이면 여기까지 유지 — 창 크기 경계에서 경로가 깜빡이지 않게
let _levelMode = false;
let _sharpness = { level: 0, upscale: false, enlargedOnly: false };
let _plan = { path: 'off', reason: 'off', amount: 0, cas: null, post: 0 };
let _planPosted = '';

// 순수 함수 — 선명도 경로를 정한다(JS 검사가 직접 부른다).
//   i: { level, upscale, enlargedOnly, ratio, gpu(언샤프 GPU 가능), gpuUp(확대 GPU 가능), visible, hasVideo, prevPath }
//   반환 { path: 'off'|'upscale'|'sharpen'|'sharpen-css', reason, amount(언샤프 세기), cas(CAS 세기·없으면 Catmull 만), post(확대 뒤 언샤프) }
function enhancePlan(i) {
    const level = Math.max(0, Math.min(3, Math.round(Number(i.level) || 0)));
    if (!level) return { path: 'off', reason: 'off', amount: 0, cas: null, post: 0 };
    if (!i.hasVideo) return { path: 'off', reason: 'wait', amount: 0, cas: null, post: 0 };
    if (!i.visible) return { path: 'off', reason: 'hidden', amount: 0, cas: null, post: 0 };
    const p = SHARPNESS_PLANS[level];
    const enter = i.prevPath === 'upscale' ? UPSCALE_EXIT_RATIO : UPSCALE_MIN_RATIO;
    if (i.upscale && i.gpu && i.gpuUp && i.ratio >= enter) return { path: 'upscale', reason: 'enlarged', amount: p.amount, cas: p.cas, post: p.post || 0 };
    if (i.enlargedOnly) {
        const why = !i.upscale ? 'grid-enlarged-only' : (i.gpu && i.gpuUp ? 'not-enlarged' : 'gpu-unavailable');
        return { path: 'off', reason: why, amount: 0, cas: null, post: 0 };
    }
    if (i.gpu) return { path: 'sharpen', reason: i.upscale ? 'stage' : 'grid', amount: p.amount, cas: null, post: 0 };
    return { path: 'sharpen-css', reason: 'gpu-unavailable', amount: p.amount, cas: null, post: 0 };
}

/**
 * 선명도 — 앱이 부르는 유일한 화질 향상 API.
 * @param {number} level 0 끔 · 1 약 · 2 중 · 3 강
 * @param {{upscale?: boolean, enlargedOnly?: boolean}} opts upscale = 확대를 허용하는 화면(단독 보기 무대·시청 화면)
 */
function setSharpness(level, opts) {
    const o = opts || {};
    _levelMode = true;
    _sharpness = {
        level: Math.max(0, Math.min(3, Math.round(Number(level) || 0))),
        upscale: !!o.upscale,
        enlargedOnly: !!o.enlargedOnly
    };
    _sharpen = _sharpness.level ? 1 : 0; // σ 는 1 CSS px 고정(치지직과 같다) — 단계는 amount 로
    if (_sharpness.level) _ensureSharpenSvg(1, (SHARPNESS_PLANS[_sharpness.level] || {}).amount || 1);
    // [54차 A] 고정 영상 상자(1920×1080)를 먼저 맞춘다 — 켜는 첫 판정이 상자 치수로 확대율을 재 작은 창에선 확대, 큰 창에선 끔으로
    //   잘못 골랐다(다음 크기 변경까지). setPictureEnhancement 처럼 상자부터 풀고 경로를 정한다.
    _fitVideoBox();
    _reconcileUpscaler();
    _applyComposedFilter();
}

// 지금 상태로 경로를 다시 정한다(level 모드). 바뀌면 화면에 'sharpness' 를 알린다.
function _replanSharpness() {
    const rect = video ? _containRect() : null;
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const vh = (video && video.videoHeight) || 0;
    const prev = _plan.path;
    _plan = enhancePlan({
        level: _sharpness.level, upscale: _sharpness.upscale, enlargedOnly: _sharpness.enlargedOnly,
        ratio: rect && vh ? (rect.h * dpr) / vh : 0,
        gpu: !_sharpenGpuFailed && !!(video && video.requestVideoFrameCallback),
        gpuUp: !_upscalerFailed,
        visible: !(typeof document !== 'undefined' && document.visibilityState === 'hidden') && !!rect,
        hasVideo: !!vh,
        prevPath: prev
    });
    // 실제 출력 높이 — GPU 캔버스는 3840×2160 을 넘으면 비율대로 줄여 그린다(_gpuGeometry). 판정(ratio)은 상한 전 값.
    let outHeight = rect ? Math.round(rect.h * dpr) : 0;
    if (rect && video.clientWidth && video.clientHeight) {
        const over = (video.clientWidth * dpr * video.clientHeight * dpr) / UPSCALE_MAX_OUTPUT_PIXELS;
        if (over > 1) outHeight = Math.round(outHeight / Math.sqrt(over));
    }
    const key = [_sharpness.level, _plan.path, _plan.reason, vh, outHeight].join('|');
    if (key !== _planPosted) {
        _planPosted = key;
        postToSwift('sharpness', { level: _sharpness.level, path: _plan.path, reason: _plan.reason,
            videoHeight: vh, outHeight: outHeight });
    }
}

function _ensureSharpenSvg(sigma, amount) {
    let svg = document.getElementById(SHARPEN_FILTER_ID + '-svg');
    if (!svg) {
        const NS = 'http://www.w3.org/2000/svg';
        svg = document.createElementNS(NS, 'svg');
        svg.id = SHARPEN_FILTER_ID + '-svg';
        svg.setAttribute('width', '0');
        svg.setAttribute('height', '0');
        svg.setAttribute('aria-hidden', 'true');
        svg.style.position = 'absolute';
        svg.innerHTML = '<defs><filter id="' + SHARPEN_FILTER_ID + '" color-interpolation-filters="sRGB">'
            + '<feGaussianBlur in="SourceGraphic" stdDeviation="1" result="blur"/>'
            + '<feComposite in="SourceGraphic" in2="blur" operator="arithmetic" k1="0" k2="1" k3="-1" k4="0" result="edge"/>'
            + '<feComposite in="edge" in2="SourceGraphic" operator="arithmetic" k1="0" k2="1" k3="1" k4="0"/>'
            + '</filter></defs>';
        document.body.appendChild(svg);
    }
    const blur = svg.querySelector('feGaussianBlur');
    if (blur && blur.getAttribute('stdDeviation') !== String(sigma)) blur.setAttribute('stdDeviation', String(sigma));
    // 경계 더하기 세기(선명도 단계) — 마지막 합성의 k2. 1 이면 치지직과 같다.
    const add = svg.querySelector('feComposite[in="edge"]');
    const k2 = String(amount > 0 ? amount : 1);
    if (add && add.getAttribute('k2') !== k2) add.setAttribute('k2', k2);
}

/** [예전 방식] 선명한 화면 켜고 끄기. strength 는 흐림 반경(기본 1 — 치지직과 같다). 앱은 setSharpness 를 쓴다. */
function setSharpen(on, strength) {
    const next = on ? (Number.isFinite(strength) && strength > 0 ? Math.min(3, strength) : 1) : 0;
    _levelMode = false;
    if (next) _ensureSharpenSvg(next, 1);
    _sharpen = next;
    _reconcileUpscaler();
    _applyComposedFilter();
    postToSwift('sharpen', { on: !!next, strength: next, gpu: _gpuSharpenActive() });
}

function _composeColorFilter() {
    const a = _pictureEnhance.auto ? _autoGain : { b: 1, c: 1, s: 1 };
    const m = _manualAdjust;
    const b = a.b * (m ? m.b : 1), c = a.c * (m ? m.c : 1), s = a.s * (m ? m.s : 1);
    const h = m ? m.h : 0;
    if (!m && Math.abs(b - 1) < 0.005 && Math.abs(c - 1) < 0.005 && Math.abs(s - 1) < 0.005) return '';
    return [
        'brightness(' + b.toFixed(3) + ')',
        'contrast(' + c.toFixed(3) + ')',
        'saturate(' + s.toFixed(3) + ')',
        'hue-rotate(' + h.toFixed(1) + 'deg)'
    ].join(' ');
}

function _composeVideoFilter() {
    const color = _composeColorFilter();
    // 선명화가 먼저(원본 화소에서 경계를 찾고), 색 보정은 그 위에.
    // [선명한 화면 GPU 2026-10-23] WebGL 캔버스가 선명화를 맡고 있으면 SVG 필터는 걸지 않는다(색 보정만).
    //   SVG 참조 필터(url())는 WebKit 에서 GPU 합성으로 못 넘겨, 영상 프레임마다 화면 크기 래스터를
    //   CPU 로 흐리고 빼서 다시 올렸다 — 1080p·60fps·패인 여러 개면 메인 스레드와 CPU 를 크게 먹었다.
    //   선명도(level 모드)는 경로가 'sharpen-css'(GPU 를 쓸 수 없음)일 때만 — 확대 중 캔버스가 덮을 때는 걸지 않는다.
    const svg = _levelMode ? _plan.path === 'sharpen-css' : (_sharpen && !_gpuSharpenActive());
    if (svg) return 'url(#' + SHARPEN_FILTER_ID + ')' + (color ? ' ' + color : '');
    return color;
}

function _applyComposedFilter() {
    if (!video) return;
    const filter = _composeVideoFilter();
    if (video.style.filter !== filter) video.style.filter = filter;
    if (_upscaler && _upscaler.canvas.style.filter !== filter) _upscaler.canvas.style.filter = filter;
    _fitVideoBox();
}

// ─── [52차] 고정 영상 상자 ───────────────────────────────
//   선명도·업스케일(SVG 필터·GPU 캔버스)은 <video> 의 CSS 크기로 출력 해상도·세기를 잡으므로, 그것들이 꺼져 있을 때만 쓴다.
//   켜지면 예전처럼 요소가 창을 채운다(바뀌는 순간 한 번만 레이어 크기가 바뀐다).
const FIX_BOX_W = 1920, FIX_BOX_H = 1080;
let _fixBox = false;
let _fixBoxTransform = '';
function _fixBoxWanted() {
    // [55차 A] '크게 볼 때만 적용'인 그리드 패인(확대 불허)은 선명도 단계가 있어도 경로가 늘 off(grid-enlarged-only)다 — 후처리가
    //   없으니 고정 상자를 쓴다(예전엔 단계만 보고 꺼서 <video> 가 패인 크기 변화를 따라 레이어를 다시 만들었다).
    const gridOff = _levelMode && _sharpness.enlargedOnly && !_sharpness.upscale;
    return (!(_sharpen > 0) || gridOff) && !_pictureEnhance.upscale && !(_upscaler && _upscaler.active);
}
function _fitVideoBox(knownW, knownH) {
    // 스크립트 앞부분(아래 상태가 아직 선언 전)에서 불리면 건너뛴다 — 끝의 첫 호출과 ResizeObserver 가 맞춘다.
    try { _fitVideoBoxNow(knownW, knownH); } catch (e) { /* 선언 전 */ }
}
// 마지막으로 안 창 크기 — 보정 켜고 끄기·채우기 바꾸기처럼 크기와 상관없는 호출은 레이아웃을 읽지 않고 이 값을 쓴다.
let _fixBoxW = 0, _fixBoxH = 0;
function _fitVideoBoxNow(knownW, knownH) {
    if (!video) return;
    const want = _fixBoxWanted();
    if (want !== _fixBox) {
        _fixBox = want;
        document.documentElement.classList.toggle('cv-fixbox', want);
        if (!want) { video.style.transform = ''; _fixBoxTransform = ''; }
    }
    // [59차] 상자를 안 쓰는 동안(선명도 켬)에도 ResizeObserver 가 준 창 크기는 적어 둔다 — 예전엔 아래 return 이 먼저라
    //   그동안의 창 크기 변화를 버려, 선명도를 끄면(상자 복귀) 켜기 전 창 크기로 영상 배율·위치를 잡았다(다음 크기 변화까지
    //   영상이 창보다 크거나 작게 어긋남). 크기를 모르는 알림(-1)이면 다음 복귀 때 새로 재게 비운다.
    if (knownW > 0 && knownH > 0) { _fixBoxW = knownW; _fixBoxH = knownH; }
    else if (knownW === -1 && !_fixBox) { _fixBoxW = 0; _fixBoxH = 0; }
    if (!_fixBox) return;
    if (knownW > 0 && knownH > 0) { /* 위에서 적었다 */ }
    else if (knownW === -1 || !_fixBoxW || !_fixBoxH) {
        const root = document.documentElement;
        _fixBoxW = root.clientWidth || window.innerWidth || 0;
        _fixBoxH = root.clientHeight || window.innerHeight || 0;
    }
    const w = _fixBoxW, h = _fixBoxH;
    let t;
    if (!w || !h) t = 'scale(0.0001)';
    else if (video.style.objectFit === 'fill') t = 'scale(' + (w / FIX_BOX_W) + ', ' + (h / FIX_BOX_H) + ')';
    else {
        // [54차] 영상 자체(상자 안에 contain 으로 든 크기)를 창에 맞춘다 — 예전엔 16:9 상자를 맞춰, 4:3·세로 영상은 상자의 검은 여백까지
        //   창에 들어가 실제 크기보다 작게 보였다(감사 2123 MOTION-JS01). 상자의 검은 여백은 창 밖으로 넘쳐도 html 이 가린다.
        const ar = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : FIX_BOX_W / FIX_BOX_H;
        const iw = Math.min(FIX_BOX_W, FIX_BOX_H * ar), ih = iw / ar;
        const k = Math.min(w / iw, h / ih);
        t = 'translate(' + (w / 2 - FIX_BOX_W * k / 2) + 'px, ' + (h / 2 - FIX_BOX_H * k / 2) + 'px) scale(' + k + ')';
    }
    if (t !== _fixBoxTransform) { _fixBoxTransform = t; video.style.transform = t; }
}
_fitVideoBox();

// 순수 함수 — RGBA 바이트 배열에서 자동 보정 목표를 만든다(JS 테스트가 직접 부른다).
//   암전·검은 화면(평균 밝기 4% 미만)은 null — 페이드아웃을 밝혀 회색 화면을 만들지 않는다.
function autoEnhanceTarget(data) {
    const count = Math.floor(data.length / 4);
    if (count === 0) return null;
    const bins = new Array(64).fill(0);
    let sumL = 0, sumSat = 0;
    for (let i = 0; i < count; i++) {
        const r = data[i * 4] / 255, g = data[i * 4 + 1] / 255, b = data[i * 4 + 2] / 255;
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        sumL += l;
        sumSat += max > 0 ? (max - min) / max : 0;
        bins[Math.min(63, Math.floor(l * 64))]++;
    }
    const mean = sumL / count, sat = sumSat / count;
    if (mean < 0.04) return null;
    function percentile(p) {
        const goal = p * count;
        let seen = 0;
        for (let i = 0; i < 64; i++) { seen += bins[i]; if (seen >= goal) return (i + 0.5) / 64; }
        return 1;
    }
    const range = Math.max(0.05, percentile(0.95) - percentile(0.05));
    const brightness = mean < 0.32 ? _clamp(Math.sqrt(0.42 / mean), 1, 1.22)
        : (mean > 0.72 ? _clamp(Math.sqrt(0.62 / mean), 0.92, 1) : 1);
    // 밝기 분포 폭(p95−p05)이 0.5 미만인 확실히 뿌연 장면만 — 평범한 장면(0.55~0.85)은 건드리지 않는다.
    const contrast = range < 0.5 ? _clamp(Math.sqrt(0.6 / range), 1, 1.25) : 1;
    const saturation = sat < 0.2 ? _clamp(1 + (0.2 - sat) * 1.2, 1, 1.18) : 1;
    return { b: brightness, c: contrast, s: saturation, mean: mean, range: range, sat: sat };
}

function _sampleAutoEnhance() {
    if (!_pictureEnhance.auto || _autoUnreadable || !video) return;
    if (!video.videoWidth || video.readyState < 2 || video.paused) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (!_autoProbe) {
        const canvas = document.createElement('canvas');
        canvas.width = 32; canvas.height = 18;
        const ctx = canvas.getContext && canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) { _autoUnreadable = true; return; }
        _autoProbe = { canvas: canvas, ctx: ctx, busy: false, bitmap: typeof createImageBitmap === 'function' };
    }
    if (_autoProbe.busy) return;
    // [멀티라이브 최적화 2026-10-23] 하드웨어 디코드 프레임을 2D 캔버스에 바로 그리면(drawImage(video))
    //   원본 해상도(1080p) 프레임을 GPU→CPU 로 **메인 스레드에서 동기** 복사한 뒤 줄인다. 패인 4개면
    //   2초마다 그 복사가 네 번 — 패인이 많을수록 사이드바·오버레이 애니메이션이 그 순간마다 끊겼다.
    //   createImageBitmap 에 32×18 축소를 맡기면 복사·축소가 비동기로 끝나고, 메인 스레드는 작은
    //   비트맵만 읽는다. 지원하지 않거나 실패하면 예전 동기 경로로 돌아간다.
    const owner = video;
    const epoch = _loaderEpoch; // [55차 A] 소스 세대 — 같은 <video> 에 새 방송이 실리면 앞 방송의 늦은 표본은 버린다
    const finish = function(data) {
        const target = autoEnhanceTarget(data);
        if (!target) return;
        const k = AUTO_ENHANCE_SMOOTHING;
        const next = {
            b: _autoGain.b + (target.b - _autoGain.b) * k,
            c: _autoGain.c + (target.c - _autoGain.c) * k,
            s: _autoGain.s + (target.s - _autoGain.s) * k
        };
        // 눈에 띄지 않는 변화(합 0.01 미만)로 필터를 다시 걸면 영상 레이어 합성만 다시 한다 — 건너뛴다.
        const moved = Math.abs(next.b - _autoGain.b) + Math.abs(next.c - _autoGain.c) + Math.abs(next.s - _autoGain.s);
        _autoGain = next;
        if (moved >= 0.01) _applyComposedFilter();
    };
    const readSync = function() {
        let data;
        try {
            _autoProbe.ctx.drawImage(video, 0, 0, 32, 18);
            data = _autoProbe.ctx.getImageData(0, 0, 32, 18).data;
        } catch (e) {
            // 교차 출처 프레임(캔버스 오염)이면 읽을 수 없다 — 이 세션에서는 자동 보정을 쉰다.
            _autoUnreadable = true;
            postToSwift('pictureEnhance', { auto: false, error: 'FRAME_UNREADABLE' });
            return;
        }
        finish(data);
    };
    if (!_autoProbe.bitmap) { readSync(); return; }
    _autoProbe.busy = true;
    let pending;
    try {
        pending = createImageBitmap(video, { resizeWidth: 32, resizeHeight: 18, resizeQuality: 'low' });
    } catch (e) {
        _autoProbe.busy = false;
        _autoProbe.bitmap = false;
        readSync();
        return;
    }
    pending.then(function(bitmap) {
        _autoProbe.busy = false;
        if (owner !== video || epoch !== _loaderEpoch || !_pictureEnhance.auto) { bitmap.close && bitmap.close(); return; }
        let data;
        try {
            _autoProbe.ctx.drawImage(bitmap, 0, 0, 32, 18);
            data = _autoProbe.ctx.getImageData(0, 0, 32, 18).data;
        } catch (e) {
            _autoUnreadable = true;
            postToSwift('pictureEnhance', { auto: false, error: 'FRAME_UNREADABLE' });
            return;
        } finally {
            bitmap.close && bitmap.close();
        }
        finish(data);
    }, function() {
        // 축소 옵션을 모르는 엔진 등 — 다음 틱부터 동기 경로.
        _autoProbe.busy = false;
        _autoProbe.bitmap = false;
    });
}

// <video> 의 영상 사각형(CSS px) — object-fit: contain, '화면 꽉 채우기'(fill)면 요소 전체.
//   예전엔 늘 contain 으로 계산해 꽉 채우기와 GPU 캔버스를 함께 쓰면 처리한 화면이 가운데 레터박스 크기로만 그려졌다.
function _containRect(cssW, cssH) {
    // 크기를 이미 읽은 호출(_gpuGeometry)은 넘겨 같은 값을 쓴다 — 프레임마다 같은 크기를 여러 번 읽지 않게(38차 D10).
    const w = (cssW === undefined ? video.clientWidth : cssW) || 0, h = (cssH === undefined ? video.clientHeight : cssH) || 0;
    const vw = video.videoWidth || 0, vh = video.videoHeight || 0;
    if (!w || !h || !vw || !vh) return null;
    if (video.style.objectFit === 'fill') return { x: 0, y: 0, w: w, h: h };
    const scale = Math.min(w / vw, h / vh);
    const dw = vw * scale, dh = vh * scale;
    return { x: (w - dw) / 2, y: (h - dh) / 2, w: dw, h: dh };
}

function _upscaleNeeded() {
    if (_levelMode) return _plan.path === 'upscale';
    if (!_pictureEnhance.upscale || _upscalerFailed || !video || !video.videoHeight) return false;
    if (!video.requestVideoFrameCallback) return false;
    // 숨은 페이지(가려진 창 등)에서는 그리지 않는다 — WebKit 은 숨은 페이지에서도 프레임 콜백을 줄 수 있다.
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    const rect = _containRect();
    if (!rect) return false;
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    return rect.h * dpr >= video.videoHeight * UPSCALE_MIN_RATIO;
}
