// Release links stay on this site's immutable release paths. Feed text is rendered
// with textContent, and download URLs are derived from validated names, never HTML.
const STABLE_VERSION = /^v?((?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5}))$/;

export const PLATFORMS = [
  { key: 'windows-x64', os: 'Windows', arch: 'x64', title: 'Windows', subtitle: 'Intel · AMD 64비트 / x64', requirement: 'Windows 10 이상 · WebView2 필요', suffix: '_x64-setup.exe', icon: 'windows', format: 'EXE 설치 파일' },
  { key: 'windows-arm64', os: 'Windows', arch: 'ARM64', title: 'Windows', subtitle: 'Windows on ARM / ARM64', requirement: 'Windows 10 ARM64 이상 · WebView2 필요', suffix: '_arm64-setup.exe', icon: 'windows', format: 'EXE 설치 파일' },
  { key: 'macos-arm64', os: 'macOS', arch: 'ARM64', title: 'macOS', subtitle: 'Apple Silicon / M1 이상', requirement: 'macOS 13 Ventura 이상', suffix: '_arm64.dmg', icon: 'macos', format: 'DMG 디스크 이미지' },
];

// 앱과 같은 배포 공개 키(update-signing-keys.txt · update-signing-keys-public.txt). 키 ID 는 원시 키 SHA-256 의 앞 16자리다.
export const TRUSTED_KEYS = {
  '9f615db1a060e605': 'CNq62ArRz/HsWbw6ndx/LU+6Chexg2FFsPxXLhHPb7c=',
  'c3926b7a5e078f44': 'aFSMSPmVsfzTSPPi8RRBOIUTimD7aqYmpvoR32rNiNA=',
};

function normalizeSignature(value) {
  if (!value || typeof value !== 'object' || value.alg !== 'ed25519') return null;
  if (typeof value.key_id !== 'string' || !/^[a-f0-9]{16}$/.test(value.key_id)) return null;
  if (typeof value.value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(value.value)) return null;
  return { keyId: value.key_id, value: value.value };
}

const fromBase64 = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));

// tools/windows-update-server/release_gateway.py 의 signed_payload 와 같은 바이트를 만든다.
async function signedPayload(value, subtle) {
  const encoder = new TextEncoder();
  const notes = new Uint8Array(await subtle.digest('SHA-256', encoder.encode(value.body || '')));
  const rows = [['cview-update-signature-v1'], ['version', value.tag_name.replace(/^v/, '')], ['release', value.html_url],
    ['notes', Array.from(notes, byte => byte.toString(16).padStart(2, '0')).join('')]];
  const assets = [...value.assets].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const asset of assets) {
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0) throw new Error('파일 크기가 올바르지 않습니다.');
    rows.push(['asset', asset.name, String(asset.size), asset.sha256, asset.browser_download_url]);
  }
  // 공백·제어 문자는 줄과 필드의 경계를 흐린다.
  if (rows.flat().some(field => typeof field !== 'string' || !/^[^\s\p{C}\p{Z}]+$/u.test(field))) {
    throw new Error('서명한 항목이 올바르지 않습니다.');
  }
  return encoder.encode(rows.map(row => `${row.join(' ')}\n`).join(''));
}

// 서버에서 받은 원본 JSON 을 확인한다. 'invalid' 만 위조·손상이고, 나머지는 확인하지 못했다는 뜻이다.
export async function verifyRelease(value, keys = TRUSTED_KEYS, subtle = globalThis.crypto?.subtle) {
  if (value?.signature == null) return 'unsigned';
  const signature = normalizeSignature(value.signature);
  if (!signature) return 'invalid';
  if (!Object.hasOwn(keys, signature.keyId)) return 'unknown-key';
  let key;
  try {
    key = await subtle.importKey('raw', fromBase64(keys[signature.keyId]), { name: 'Ed25519' }, false, ['verify']);
  } catch {
    return 'unsupported'; // Ed25519 가 없는 브라우저이거나 HTTPS 가 아니다.
  }
  try {
    const payload = await signedPayload(value, subtle);
    return await subtle.verify({ name: 'Ed25519' }, key, fromBase64(signature.value), payload) ? 'verified' : 'invalid';
  } catch {
    return 'invalid';
  }
}

export function platformFor(name) {
  return PLATFORMS.find(platform => name.endsWith(platform.suffix)) ?? null;
}

export function normalizeRelease(value) {
  if (!value || typeof value !== 'object') throw new Error('릴리스 형식이 올바르지 않습니다.');
  const match = typeof value.tag_name === 'string' && STABLE_VERSION.exec(value.tag_name);
  if (!match) throw new Error('정식 버전 번호가 없습니다.');
  const version = match[1];
  if (!Array.isArray(value.assets)) throw new Error('설치 파일 목록이 없습니다.');
  const seen = new Set();
  const assets = value.assets.flatMap(asset => {
    if (!asset || typeof asset.name !== 'string') return [];
    const platform = platformFor(asset.name);
    if (!platform || asset.name !== `CView_${version}${platform.suffix}` || seen.has(asset.name)) return [];
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0) return [];
    if (asset.sha256 != null && !/^[a-f0-9]{64}$/i.test(asset.sha256)) return [];
    seen.add(asset.name);
    return [{ name: asset.name, size: asset.size, sha256: asset.sha256 ?? null, platform,
      href: `/releases/${version}/${encodeURIComponent(asset.name)}` }];
  }).sort((a, b) => PLATFORMS.indexOf(a.platform) - PLATFORMS.indexOf(b.platform));
  if (!assets.length) throw new Error('사용할 수 있는 설치 파일이 없습니다.');
  const publishedAt = typeof value.published_at === 'string' && Number.isFinite(Date.parse(value.published_at))
    ? value.published_at : null;
  return { version, tag: `v${version}`, publishedAt,
    body: typeof value.body === 'string' ? value.body : '',
    page: `/releases/${version}/`, assets, signature: normalizeSignature(value.signature) };
}

export function mergeReleases(latest, catalog) {
  const byVersion = new Map(catalog.map(release => [release.version, release]));
  if (latest) byVersion.set(latest.version, latest);
  return [...byVersion.values()].sort((a, b) => {
    const av = a.version.split('.').map(Number);
    const bv = b.version.split('.').map(Number);
    for (let index = 0; index < 3; index++) {
      if (av[index] !== bv[index]) return bv[index] - av[index];
    }
    return 0;
  });
}

export function filterReleases(releases, query) {
  const normalized = query.trim().replace(/^v/i, '');
  return releases.filter(release => release.version.includes(normalized));
}

export function formatDate(value) {
  return value ? new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(value)) : '배포 날짜 미상';
}

export function formatSize(bytes) {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}
