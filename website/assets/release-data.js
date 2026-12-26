// Release links stay on this site's immutable release paths. Feed text is rendered
// with textContent, and download URLs are derived from validated names, never HTML.
const STABLE_VERSION = /^v?((?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5}))$/;

export const PLATFORMS = [
  { key: 'windows-x64', os: 'Windows', arch: 'x64', title: 'Windows', subtitle: 'Intel · AMD 64비트 / x64', requirement: 'Windows 10 이상 · WebView2 필요', suffix: '_x64-setup.exe', icon: 'windows', format: 'EXE 설치 파일' },
  { key: 'windows-arm64', os: 'Windows', arch: 'ARM64', title: 'Windows', subtitle: 'Windows on ARM / ARM64', requirement: 'Windows 10 ARM64 이상 · WebView2 필요', suffix: '_arm64-setup.exe', icon: 'windows', format: 'EXE 설치 파일' },
  { key: 'macos-arm64', os: 'macOS', arch: 'ARM64', title: 'macOS', subtitle: 'Apple Silicon / M1 이상', requirement: 'macOS 13 Ventura 이상', suffix: '_arm64.dmg', icon: 'macos', format: 'DMG 디스크 이미지' },
];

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
    page: `/releases/${version}/`, assets };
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
