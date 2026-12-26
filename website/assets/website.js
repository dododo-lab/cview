// 버전 표시는 HTML 의 website.js 와 함께 올린다 — 캐시에 남은 예전 모듈과 섞이면 페이지가 멈춘다.
import { normalizeRelease, verifyRelease, mergeReleases, filterReleases, formatDate, formatSize } from './release-data.js?v=20261226-2';

const $ = selector => document.querySelector(selector);
const $$ = selector => document.querySelectorAll(selector);
const make = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', `/assets/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

const motion = matchMedia('(prefers-reduced-motion: reduce)');
const press = (buttons, active) => buttons.forEach(button => button.setAttribute('aria-pressed', String(button === active)));
function animate(element) {
  element.classList.remove('enter');
  if (motion.matches) return;
  void element.offsetWidth; // 같은 요소에서 연달아 불러도 처음부터 다시 재생한다.
  element.classList.add('enter');
}

function setupNavigation() {
  const button = $('.menu-button');
  const nav = $('#main-navigation');
  const toggle = open => {
    if (open === (button.getAttribute('aria-expanded') === 'true')) return;
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', open ? '메뉴 닫기' : '메뉴 열기');
    button.replaceChildren(icon(open ? 'close' : 'menu'));
    nav.classList.toggle('is-open', open);
  };
  const close = () => toggle(false);
  button.addEventListener('click', () => toggle(button.getAttribute('aria-expanded') !== 'true'));
  // Tab 으로 메뉴를 벗어나거나 데스크톱 폭으로 돌아오면 닫는다.
  for (const element of [button, nav]) element.addEventListener('focusout', event => {
    const next = event.relatedTarget;
    if (next && next !== button && !nav.contains(next)) close();
  });
  matchMedia('(min-width: 768px)').addEventListener('change', close);
  nav.addEventListener('click', event => {
    if (event.target.closest('a')) close();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && button.getAttribute('aria-expanded') === 'true') {
      close();
      button.focus();
    }
  });
  document.addEventListener('click', event => {
    if (!button.contains(event.target) && !nav.contains(event.target)) close();
  });
  const updateCurrent = () => {
    const downloads = document.body.dataset.page === 'downloads';
    const hash = location.hash || (downloads ? '#download' : '');
    const mark = (anchor, active, value) => {
      if (active) anchor.setAttribute('aria-current', value);
      else anchor.removeAttribute('aria-current');
    };
    $$('.section-nav a').forEach(anchor => mark(anchor, anchor.hash === hash, 'location'));
    if (!downloads) return;
    // 주 메뉴에는 다운로드 센터 링크가 둘뿐이라, 업데이트가 아니면 다운로드로 표시한다.
    const section = hash === '#updates' ? '#updates' : '#download';
    $$('.desktop-nav a').forEach(anchor => mark(anchor, anchor.pathname === location.pathname && anchor.hash === section, 'page'));
  };
  addEventListener('hashchange', updateCurrent);
  updateCurrent();
}

function setupPreview() {
  const image = $('#preview-image');
  if (!image) return;
  const descriptions = {
    'home-dark': 'CView 홈 화면 예시. 팔로잉 채널, 추천 라이브, 시청 인사이트가 한 화면에 보입니다.',
    'multilive-focus': 'CView 멀티라이브 예시. 메인 방송과 보조 방송을 나누고 오른쪽에서 채팅을 확인하는 포커스 배치.',
    'home-light': '밝은 배경에 민트색 포인트를 사용한 CView 라이트 테마 홈 화면 예시.',
  };
  $$('[data-preview]').forEach(button => button.addEventListener('click', () => {
    const key = button.dataset.preview;
    if (!Object.hasOwn(descriptions, key)) return;
    image.src = `/assets/${key}.png`;
    image.alt = descriptions[key];
    press($$('[data-preview]'), button);
    animate(image);
  }));
}

function setupWindowChrome() {
  const button = $('[data-window-toggle]');
  const frame = $('.app-frame');
  if (!button || !frame) return;
  button.addEventListener('click', () => {
    const windows = frame.classList.toggle('windows');
    button.querySelector('span').textContent = windows ? 'Windows' : 'macOS';
    button.setAttribute('aria-label', windows ? 'Windows 창, macOS 창으로 전환' : 'macOS 창, Windows 창으로 전환');
  });
}

function setupLayout() {
  const root = $('[data-demo="layout"]');
  if (!root) return;
  const stage = root.querySelector('.stage');
  const layouts = root.querySelectorAll('[data-layout]');
  const panes = stage.querySelectorAll('button');
  layouts.forEach(button => button.addEventListener('click', () => {
    press(layouts, button);
    stage.classList.toggle('grid', button.dataset.layout === 'grid');
    animate(stage);
  }));
  panes.forEach(button => button.addEventListener('click', () => {
    press(panes, button);
    animate(button);
  }));
}

function setupChat() {
  const root = $('[data-demo="chat"]');
  if (!root) return;
  const button = root.querySelector('[data-chat-toggle]');
  const list = root.querySelector('.chat-lines');
  let paused = false;
  let visible = !('IntersectionObserver' in window);
  let timer;
  const advance = () => {
    const line = list.firstElementChild;
    list.append(line);
    animate(line);
  };
  const sync = () => {
    clearInterval(timer);
    button.textContent = motion.matches ? '다음 대화' : paused ? '재생' : '일시 정지';
    if (visible && !paused && !motion.matches && !document.hidden) timer = setInterval(advance, 2600);
  };
  button.hidden = false;
  button.addEventListener('click', () => {
    if (motion.matches) { advance(); return; }
    paused = !paused;
    sync();
  });
  document.addEventListener('visibilitychange', sync);
  motion.addEventListener('change', sync);
  if (!visible) new IntersectionObserver(entries => {
    visible = entries.at(-1).isIntersecting;
    sync();
  }, { threshold: .12 }).observe(list);
  sync();
}

function setupCommands() {
  const root = $('[data-demo="commands"]');
  if (!root) return;
  const open = root.querySelector('.command-open');
  const options = root.querySelector('.command-options');
  const commands = [...options.querySelectorAll('button')];
  if (!/Mac|iPhone|iPad/.test(navigator.platform)) open.querySelector('kbd').textContent = 'Ctrl K';
  const show = visible => {
    open.setAttribute('aria-expanded', String(visible));
    options.hidden = !visible;
    if (visible) animate(options);
    (visible ? commands[0] : open).focus();
  };
  open.addEventListener('click', () => show(options.hidden));
  // 바로가기는 이 카드에 초점이 있을 때만 받는다.
  root.addEventListener('keydown', event => {
    const index = commands.indexOf(event.target);
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') show(true);
    else if (event.key === 'Escape' && !options.hidden) show(false);
    else if (index >= 0 && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const step = event.key === 'ArrowUp' ? -1 : 1;
      commands[(index + step + commands.length) % commands.length].focus();
    } else return;
    event.preventDefault();
  });
  commands.forEach(button => button.addEventListener('click', () => {
    const preview = $(`[data-preview="${CSS.escape(button.dataset.command)}"]`);
    if (!preview) return;
    preview.click();
    show(false);
    root.querySelector('.command-result').textContent = `${preview.textContent} 화면을 선택했습니다.`;
    preview.focus({ preventScroll: true });
    $('#preview').scrollIntoView({ block: 'center' });
  }));
}

function setupMotion() {
  const zone = value => Math.min(2, Math.max(0, Math.floor(value * 3)));
  // 다운로드 카드는 나중에 만들어지므로 문서에서 한 번만 받는다.
  document.addEventListener('pointermove', event => {
    if (motion.matches || event.pointerType !== 'mouse') return;
    const card = event.target.closest?.('.demo-card, .feature-summary article, .download-card');
    if (!card) return;
    const rect = card.getBoundingClientRect();
    card.dataset.x = zone((event.clientX - rect.left) / rect.width);
    card.dataset.y = zone((event.clientY - rect.top) / rect.height);
  }, { passive: true });
  if (!('IntersectionObserver' in window)) return;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      animate(entry.target);
    }
  }, { threshold: .12 });
  $$('.demo-card, .feature-summary article, .wide-feature, .steps article, .requirement-panel, .cta').forEach(element => observer.observe(element));
}

async function loadJSON(path) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(path, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

let toastTimer;
function announce(message) {
  const toast = $('.toast');
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4000);
}

const TRUST_NOTES = {
  verified: '이 배포 정보는 CView 배포 키의 서명과 일치합니다.',
  unsigned: '이 릴리스의 배포 정보에는 서명이 없습니다.',
  unsupported: '이 브라우저에서는 배포 서명을 확인할 수 없습니다.',
  'unknown-key': '배포 서명의 키를 알 수 없어 확인하지 못했습니다.',
};

// 서명이 틀린 배포 정보로는 다운로드 버튼을 만들지 않는다.
async function readRelease(raw) {
  const release = normalizeRelease(raw);
  const trust = await verifyRelease(raw);
  if (trust === 'invalid') throw new Error('배포 정보의 서명이 올바르지 않습니다.');
  return { ...release, trust };
}

function checksum(asset, trust) {
  const details = make('details', 'checksum');
  details.append(make('summary', '', 'SHA-256 체크섬 확인'));
  if (!asset.sha256) {
    details.append(make('p', '', '이 릴리스에는 체크섬이 제공되지 않았습니다.'));
    return details;
  }
  details.append(make('code', '', asset.sha256));
  const copy = make('button', 'copy-button');
  copy.type = 'button';
  copy.setAttribute('aria-label', `${asset.platform.os} ${asset.platform.arch} 체크섬 복사`);
  copy.append(icon('copy'), document.createTextNode('체크섬 복사'));
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(asset.sha256);
      announce('체크섬을 복사했습니다.');
    } catch {
      announce('복사할 수 없습니다. 체크섬을 직접 선택해 복사해주세요.');
    }
  });
  details.append(copy, make('p', '', `${TRUST_NOTES[trust]} 이 페이지와 체크섬은 같은 서버에서 제공됩니다. 별도로 확인하려면 GitHub 릴리스의 SHA-256과 비교하세요.`));
  return details;
}

function renderDownloadCards(release) {
  const container = $('#download-cards');
  const fragment = document.createDocumentFragment();
  for (const asset of release.assets) {
    const { platform } = asset;
    const card = make('article', 'download-card');
    card.dataset.platform = platform.key;
    const badge = make('p', 'recommendation', platform.os === 'macOS' ? 'APPLE SILICON' : `WINDOWS / ${platform.arch}`);
    const os = make('img', 'os-icon');
    os.src = `/assets/os-${platform.icon}.svg`;
    os.alt = '';
    os.width = 28;
    os.height = 28;
    const meta = make('div', 'card-meta');
    meta.append(make('span', '', `${release.tag} · ${platform.format}`), make('span', '', formatSize(asset.size)));
    const download = make('a', 'button');
    download.href = asset.href;
    download.download = asset.name;
    download.append(document.createTextNode(`${platform.os} ${platform.arch} 다운로드`), icon('download'));
    card.append(badge, os, make('h3', '', platform.title), make('p', 'arch-name', platform.subtitle),
      make('p', 'card-requirements', platform.requirement), meta, download, checksum(asset, release.trust));
    fragment.append(card);
  }
  container.replaceChildren(fragment);
  container.classList.remove('loading-cards');
  container.setAttribute('aria-busy', 'false');
  // An OS match never implies that a machine has the right CPU architecture.
  // Highlight an exact match only when the browser actually reports it.
  if (navigator.userAgentData?.getHighEntropyValues) {
    navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness']).then(info => {
      const os = info.platform === 'Windows' ? 'windows' : info.platform === 'macOS' ? 'macos' : null;
      const arch = info.architecture === 'arm' && info.bitness === '64' ? 'arm64'
        : info.architecture === 'x86' && info.bitness === '64' ? 'x64' : null;
      if (!os || !arch) return;
      const matched = container.querySelector(`[data-platform="${os}-${arch}"]`);
      if (matched) {
        matched.classList.add('recommended');
        const label = matched.querySelector('.recommendation');
        label.replaceChildren(icon('check'), document.createTextNode('현재 환경에 맞는 버전'));
      }
    }).catch(() => {});
  }
}

function renderRelease(release, confirmedLatest) {
  $$('[data-release-version]').forEach(element => {
    element.textContent = release.tag;
  });
  $$('[data-release-date]').forEach(element => {
    element.textContent = `${formatDate(release.publishedAt)} ${confirmedLatest ? '업데이트' : '배포 기록'}`;
  });
  if (!$('#download-cards')) return;
  $('.release-token .eyebrow').textContent = confirmedLatest ? '최신 릴리스' : '이전 배포 기록';
  renderDownloadCards(release);
  $('[data-notes-version]').textContent = `CView ${release.version}`;
  $('[data-notes-date]').textContent = `${formatDate(release.publishedAt)} 배포`;
  $('#notes-body').textContent = release.body || '이 버전에는 별도 변경 설명이 없습니다.';
  $('#release-page').href = release.page;
  const notesLabel = $('.notes-heading .pill');
  notesLabel.replaceChildren(make('i', 'dot'), document.createTextNode(confirmedLatest ? '최신 버전' : '배포 기록'));
  const status = $('#download-status');
  status.hidden = confirmedLatest;
  if (!confirmedLatest) {
    status.classList.add('error');
    status.textContent = '최신 버전을 확인하지 못해 이전 배포 정보를 표시합니다. 새로고침해 다시 확인하세요.';
  }
}

let latest = null;
let catalog = [];
let visibleHistory = 8;
let latestFailed = false;

function renderHistory() {
  const container = $('#history-list');
  if (!container) return;
  const releases = mergeReleases(latest, catalog);
  const filtered = filterReleases(releases, $('#history-query').value);
  const visible = filtered.slice(0, visibleHistory);
  const fragment = document.createDocumentFragment();
  for (const release of visible) {
    const row = make('article', 'history-row');
    const version = make('strong', '', release.tag);
    if (latest?.version === release.version) version.append(make('span', 'pill', '최신'));
    const links = make('div', 'history-links');
    for (const asset of release.assets) {
      const anchor = make('a');
      anchor.href = asset.href;
      anchor.download = asset.name;
      const os = make('img');
      os.src = `/assets/os-${asset.platform.icon}.svg`;
      os.alt = '';
      os.width = 11;
      os.height = 11;
      anchor.append(os, document.createTextNode(`${asset.platform.os} ${asset.platform.arch}`), icon('download'));
      links.append(anchor);
    }
    const notes = make('a', '', '릴리스 노트');
    notes.href = release.page;
    notes.append(icon('diagonal'));
    links.append(notes);
    row.append(version, make('span', 'history-date', formatDate(release.publishedAt)), links);
    fragment.append(row);
  }
  container.replaceChildren(fragment);
  // 불러온 기록이 없으면 '검색 결과 없음'이 아니다 — 위의 상태 문구만 남긴다.
  $('#history-empty').hidden = filtered.length > 0 || !releases.length;
  $('#history-count').textContent = releases.length ? `${filtered.length}개 릴리스 중 ${visible.length}개 표시` : '';
  $('#history-more').hidden = visible.length >= filtered.length;
}

function showDownloadFailure() {
  const status = $('#download-status');
  status.classList.add('error');
  status.replaceChildren(document.createTextNode('배포 정보를 불러오지 못했습니다. 잠시 후 새로고침하거나 '));
  const fallback = make('a', '', 'GitHub 최신 릴리스');
  fallback.href = 'https://github.com/dododo-lab/cview/releases/latest';
  fallback.rel = 'noopener noreferrer';
  status.append(fallback, document.createTextNode('에서 설치 파일을 확인하세요.'));
  $('#download-cards').replaceChildren();
  $('#download-cards').classList.remove('loading-cards');
  $('#download-cards').setAttribute('aria-busy', 'false');
  $('.release-token .eyebrow').textContent = '배포 정보';
  $$('[data-release-version]').forEach(element => { element.textContent = '확인할 수 없음'; });
  $$('[data-release-date]').forEach(element => { element.textContent = '잠시 후 다시 확인해주세요'; });
  $('[data-notes-date]').textContent = '릴리스 정보를 확인할 수 없습니다';
  $('#notes-body').textContent = 'GitHub 릴리스에서 최신 변경 사항을 확인해주세요.';
  const label = $('.notes-heading .pill');
  label.textContent = '확인 대기';
}

async function startReleases() {
  const downloadsPage = Boolean($('#download-cards'));
  const latestTask = loadJSON('/releases/latest.json').then(readRelease).then(release => {
    latest = release;
    renderRelease(release, true);
    renderHistory();
  }).catch(() => {
    latestFailed = true;
    if (!downloadsPage) return;
    if (catalog.length) renderRelease(mergeReleases(null, catalog)[0], false);
    else showDownloadFailure();
  });
  if (!downloadsPage) {
    await latestTask;
    return;
  }
  const catalogTask = loadJSON('/release-catalog.json').then(async raw => {
    if (!Array.isArray(raw)) throw new Error('릴리스 목록 형식이 올바르지 않습니다.');
    const checked = await Promise.allSettled(raw.map(readRelease));
    catalog = checked.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));
    if (!catalog.length && raw.length) throw new Error('사용할 수 있는 릴리스 기록이 없습니다.');
    $('#catalog-status').hidden = true;
    if (latestFailed && catalog.length) renderRelease(mergeReleases(null, catalog)[0], false);
    renderHistory();
  }).catch(() => {
    $('#catalog-status').textContent = '이전 버전 목록을 불러오지 못했습니다. 잠시 후 새로고침하거나 GitHub에서 릴리스 기록을 확인하세요.';
    $('#catalog-status').classList.add('error');
    renderHistory();
  });
  await Promise.allSettled([latestTask, catalogTask]);
}

// Preserve links shared before the homepage and download center were separated.
if (document.body.dataset.page === 'home' && ['#download', '#updates', '#history', '#requirements'].includes(location.hash)) {
  location.replace(`/downloads.html${location.hash}`);
} else {
  setupNavigation();
  setupPreview();
  setupWindowChrome();
  setupLayout();
  setupChat();
  setupCommands();
  setupMotion();
  if ($('#history-query')) {
    $('#history-query').addEventListener('input', () => { visibleHistory = 8; renderHistory(); });
    $('#history-more').addEventListener('click', () => { visibleHistory += 8; renderHistory(); });
  }
  if ($('[data-release-version]')) startReleases();
}
