// 홈 뒤로 번지는 빛 — 맨 앞 방송의 썸네일 색을 화면 위쪽에 옅게 깐다(home.js 가 맨 앞 방송이 바뀔 때만 다시 칠한다).
//   2026-12-25 홈 개편 때 home.js 에서 옮겼다. 예전엔 추천 카드 뒤에만 있었고 7초마다 장이 넘어갈 때 다시 만들었다.
import { safeUrl, imageSrc } from './dom.js';

// ── 앰비언트 빛 ──────────────────────────────────────
// 빛은 썸네일을 아주 작게(가로 48칸) 줄여 흐리고 채도를 올린 그림(data URL)을 늘려 그린다.
// 예전엔 썸네일 원본에 CSS `filter: blur(56px) saturate(1.6)` + `translateZ(0)` 을 걸어 상자·마스크·흐린 그림 합성 레이어를 만들었고,
// 흐림 반경만큼 넓게 잡힌 레이어 경계가 아래 제목·선반까지 '겹침' 레이어로 끌어들였다(실제 앱 WebContent 약 80MB, 2026-11-24 VM 측정).
// 흐린 빛은 저주파라 작은 그림을 늘려도 같아 보이고, 필터·합성 레이어가 없어 메모리가 들지 않는다.
const AMBIENT_W = 48;

const AMBIENT_SIGMA = 56; // CSS blur(56px) 의 표준편차 — 작은 그림 칸 단위로 바꿔 쓴다
const AMBIENT_SATURATE = 1.6;
const AMBIENT_BOX_W = 784; // 1280 창의 앰비언트 상자(히어로 + 좌우 24px)
const AMBIENT_BOX_H = 420;
const AMBIENT_KEEP = 6;
const ambientCache = new Map(); // `${주소}|${가로}x${세로}` → data URL(최근 몇 장만)

/** 세 번의 상자 흐림(가우시안 근사) — 밖은 투명으로 보고(CSS blur 처럼 가장자리가 옅어진다) 미리 곱한 알파로 계산한다. */
function boxBlur3(px, w, h, sigma) {
  const r = Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2)); // 3회 상자(폭 2r+1)의 분산 ≈ σ²
  const tmp = new Float32Array(px.length);
  const pass = (src, dst, horizontal) => {
    const [n, m] = horizontal ? [w, h] : [h, w];
    const at = (i, j) => (horizontal ? (j * w + i) : (i * w + j)) * 4;
    for (let j = 0; j < m; j += 1) {
      for (let c = 0; c < 4; c += 1) {
        let sum = 0;
        for (let k = -r; k <= r; k += 1) if (k >= 0 && k < n) sum += src[at(k, j) + c];
        for (let i = 0; i < n; i += 1) {
          dst[at(i, j) + c] = sum / (2 * r + 1);
          const add = i + r + 1;
          const sub = i - r;
          if (add < n) sum += src[at(add, j) + c];
          if (sub >= 0) sum -= src[at(sub, j) + c];
        }
      }
    }
  };
  for (let k = 0; k < 3; k += 1) { pass(px, tmp, true); pass(tmp, px, false); }
}

// 만드는 중인 빛 — 같은 그림을 끝나기 전에 다시 부르면 같은 작업을 기다린다(디코드·흐림을 두 번 하지 않게, 40차 T-R40)
const ambientPending = new Map();
/** 썸네일 → 상자 비율에 맞춰 덮어 자른(object-fit: cover) 작은 흐린 그림의 data URL. 실패하면 ''. */
function ambientDataUrl(src, boxW, boxH) {
  const w = AMBIENT_W;
  const h = Math.max(8, Math.round((AMBIENT_W * boxH) / Math.max(1, boxW)));
  const key = `${src}|${w}x${h}`;
  if (ambientCache.has(key)) return Promise.resolve(ambientCache.get(key));
  let p = ambientPending.get(key);
  if (!p) {
    p = makeAmbient(src, w, h, boxW, key).finally(() => ambientPending.delete(key));
    ambientPending.set(key, p);
  }
  return p;
}
async function makeAmbient(src, w, h, boxW, key) {
  const img = new Image();
  img.crossOrigin = 'anonymous'; // cvimg 응답은 ACAO: * — 캔버스가 오염되지 않는다
  img.referrerPolicy = 'no-referrer';
  img.src = src;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
  const dw = img.naturalWidth * scale;
  const dh = img.naturalHeight * scale;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
  const data = ctx.getImageData(0, 0, w, h);
  const px = new Float32Array(data.data.length);
  for (let i = 0; i < px.length; i += 4) { // 미리 곱한 알파
    const a = data.data[i + 3] / 255;
    px[i] = data.data[i] * a; px[i + 1] = data.data[i + 1] * a; px[i + 2] = data.data[i + 2] * a; px[i + 3] = data.data[i + 3];
  }
  boxBlur3(px, w, h, (AMBIENT_SIGMA * w) / Math.max(1, boxW));
  const s = AMBIENT_SATURATE; // CSS saturate() 행렬(Filter Effects 1)
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3] / 255;
    if (a <= 0) { data.data[i + 3] = 0; continue; }
    const R = px[i] / a; const G = px[i + 1] / a; const B = px[i + 2] / a;
    data.data[i] = (0.213 + 0.787 * s) * R + (0.715 - 0.715 * s) * G + (0.072 - 0.072 * s) * B;
    data.data[i + 1] = (0.213 - 0.213 * s) * R + (0.715 + 0.285 * s) * G + (0.072 - 0.072 * s) * B;
    data.data[i + 2] = (0.213 - 0.213 * s) * R + (0.715 - 0.715 * s) * G + (0.072 + 0.928 * s) * B;
    data.data[i + 3] = px[i + 3];
  }
  ctx.putImageData(data, 0, 0);
  const url = canvas.toDataURL('image/png');
  canvas.width = 0; canvas.height = 0;
  ambientCache.set(key, url);
  if (ambientCache.size > AMBIENT_KEEP) ambientCache.delete(ambientCache.keys().next().value);
  return url;
}

/** 앰비언트 상자에 live 의 빛을 칠한다 — 늦게 끝난 앞 장의 결과가 새 장을 덮지 않게 상자에 표시해 둔다. */
export async function paintAmbient(box, live) {
  if (!box) return;
  const thumb = safeUrl(live && live.thumbnailUrl);
  const src = thumb ? imageSrc(thumb, 'hero') : ''; // 큰 칸·큰 카드가 받는 것과 같은 그림 — 빛만 위해 한 장을 더 받지 않는다
  // 투명도 줄이기면 빛 상자가 숨는다(app.css display:none) — 디코드·흐림·PNG 만들기를 하지 않는다(40차 T-R12)
  const off = document.documentElement.dataset.transparency === 'reduced' || Boolean(window.matchMedia?.('(prefers-reduced-transparency: reduce)').matches);
  box.dataset.src = off ? '' : src;
  if (!src || off) { box.replaceChildren(); return; }
  // 상자 크기는 재지 않는다 — 홈을 갈아 끼운 직후 clientWidth 를 읽으면 강제 레이아웃(약 30ms, perf.mjs P01)이었다.
  // 보통 크기(가로 784·세로 420)로 만들고 img 는 object-fit: cover 라 창 폭이 달라도 흐린 빛은 같다.
  const w = AMBIENT_BOX_W;
  const h = AMBIENT_BOX_H;
  // [56차 D] 새 장의 빛이 아직 없으면(디코드·흐림 중) 앞 장의 빛을 걷어 기본 바탕으로 둔다 — 예전엔 만드는 동안 새 카드 뒤에
  //   앞 방송의 색이 남았다. 이미 만들어 둔 빛은 기다리지 않고 바로 바꿔 칠한다.
  const ready = ambientCache.get(`${src}|${AMBIENT_W}x${Math.max(8, Math.round((AMBIENT_W * h) / Math.max(1, w)))}`);
  const prev = box.firstElementChild;
  if (ready) {
    if (!(prev instanceof HTMLImageElement)) { const img = document.createElement('img'); img.alt = ''; img.src = ready; box.replaceChildren(img); }
    else if (prev.src !== ready) prev.src = ready;
    return;
  }
  if (prev) box.replaceChildren();
  let url = '';
  try { url = await ambientDataUrl(src, w, h); } catch { url = ''; }
  if (box.dataset.src !== src || !box.isConnected) return;
  if (!url) { box.replaceChildren(); return; }
  let img = box.firstElementChild;
  if (!(img instanceof HTMLImageElement)) { img = document.createElement('img'); img.alt = ''; box.replaceChildren(img); }
  if (img.src !== url) img.src = url; // [55차 D] A→B→A 로 같은 결과를 두 번 기다리면 같은 src 를 두 번 넣었다
}
