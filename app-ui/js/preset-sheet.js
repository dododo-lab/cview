// 채널 묶음 프리셋 시트 — 멀티라이브(MUL-14)와 멀티채팅이 함께 쓴다. 저장·덮어쓰기·불러오기·지우기의 모양과 규칙이 한곳에 있다.
//   예전엔 ml-sessions.js showPresets 안에 있었다. 저장소(multichat-presets.json)는 하나이고 kind('live'·'chat')로 가른다.
import { api } from './api.js';
import { esc, toast, dismiss } from './dom.js';
import { friendlyError } from './cards.js';
import { trapFocus, setBusy, isBusy } from './a11y.js';
import { deferDelete, armConfirm } from './confirm.js';

const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
export const ICON_PRESET = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4h12v16l-6-4-6 4z"/></svg>';

/** 지우는 중(되돌리기 시간)인 프리셋 id — 그사이 목록을 다시 받아도 다시 나타나지 않게 뺀다. */
const deleting = new Set();

/** 열린 프리셋 시트 — 한 번에 하나(모달). */
let openScrim = null;
const isOpen = () => Boolean(openScrim?.isConnected && !openScrim.classList.contains('leaving'));

/** 그 종류의 프리셋 목록(지우는 중인 것은 뺀다). 실패하면 그대로 던진다 — 빈 목록과 구별해야 한다. */
export async function listPresets(kind) {
  return ((await api.presetList()) || []).filter((p) => p.kind === kind && !deleting.has(p.id));
}

/**
 * 프리셋 시트를 연다.
 * @param {{
 *   kind: 'live'|'chat', title: string, ids: string[],
 *   layout: () => string|null, layoutNames: Record<string, string>,
 *   emptyHint: string, load: (preset: object) => any,
 *   opener?: () => Element|null, onChange?: () => void,
 * }} opts ids — 지금 구성의 채널. opener — 연 단추에 초점이 없을 때(WebKit 마우스) 닫고 돌아갈 자리. onChange — 목록이 바뀌었다
 */
export async function openPresetSheet({ kind, title, ids, layout, layoutNames, emptyHint, load, opener: fallbackOpener = () => null, onChange = null }) {
  if (isOpen()) {
    (openScrim.querySelector('.word-form input') || openScrim.querySelector('[data-preset-close]'))?.focus();
    return;
  }
  let presets = [];
  // [69차] 받지 못한 것을 '저장한 프리셋이 없습니다'(빈 목록)로 보이지 않는다 — 프리셋이 지워진 줄 알았다(채널 추가 서랍처럼 실패를 따로)
  let loadFailed = null;
  try { presets = await listPresets(kind); } catch (e) { loadFailed = e; }
  if (isOpen()) return;
  const metaText = (p) => `채널 ${p.channels.length}개${layoutNames[p.layout] ? ` · ${layoutNames[p.layout]}` : ''}`;
  const scrim = document.createElement('div');
  scrim.className = 'sheet-scrim';
  // [63차] 프리셋 ✕ 의 낭독 이름에 프리셋 이름 — 예전엔 줄마다 '삭제'만 읽혔다
  scrim.innerHTML = `<form class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <h2>${esc(title)}</h2>
      <div class="preset-list"></div>
      ${ids.length ? `<div class="word-form"><input type="text" maxlength="30" aria-label="프리셋 이름" placeholder="지금 구성(${ids.length}개 채널) 이름"><button type="submit" class="btn primary">저장</button></div>` : `<p class="muted preset-hint">${esc(emptyHint)}</p>`}
      <div class="sheet-actions"><button type="button" class="btn" data-preset-close>닫기</button></div></form>`;
  const list = scrim.querySelector('.preset-list');
  // 이름과 채널 수를 두 줄로 — 한 줄에 단추 셋과 함께 두면 이름이 일곱 글자쯤에서 잘렸다. '불러오기'가 주로 하는 일이라 '덮어쓰기'는 글자만.
  const rowHtml = (p) => `<div class="preset-row" data-preset-id="${esc(p.id)}"><div class="preset-text"><strong title="${esc(p.name)}">${esc(p.name)}</strong><span class="muted">${metaText(p)}</span></div>${ids.length ? `<button type="button" class="btn ghost" data-preset-overwrite aria-label="${esc(`${p.name} 프리셋을 지금 구성으로 바꾸기`)}">덮어쓰기</button>` : ''}<button type="button" class="btn" data-preset-load aria-label="${esc(`${p.name} 프리셋 불러오기`)}">불러오기</button><button type="button" class="icon-btn" data-preset-del title="지우기" aria-label="${esc(`${p.name} 프리셋 지우기`)}">${ICON_CLOSE}</button></div>`;
  const paintList = () => {
    list.innerHTML = presets.map(rowHtml).join('')
      + (loadFailed ? `<div class="preset-load-failed" role="alert"><span><strong>프리셋을 불러오지 못했습니다</strong><small>${esc(friendlyError(loadFailed))}</small></span><button type="button" class="btn" data-preset-retry>다시 시도</button></div>` : '')
      + `<div class="empty boxed preset-empty"${presets.length || loadFailed ? ' hidden' : ''}><strong>저장한 프리셋이 없습니다</strong><span>${ids.length ? '지금 구성에 이름을 붙여 저장하면 한 번에 다시 열 수 있습니다' : esc(emptyHint)}</span></div>`;
    // 비었을 때는 같은 안내를 빈 칸 안에서 하니 아랫줄은 접는다
    const hint = scrim.querySelector('.preset-hint');
    if (hint) hint.hidden = !presets.length;
  };
  paintList();
  document.body.append(scrim);
  openScrim = scrim;
  // [64차] 마우스로 '⋯' 메뉴에서 열면 WebKit 은 단추에 초점을 주지 않아 activeElement 가 body — 닫으면 초점이 사라졌다.
  //   고르기 시트(opener)처럼 그때는 연 단추로 돌려준다.
  const active = document.activeElement;
  const opener = active && active !== document.body ? active : fallbackOpener();
  // [64차] 마지막 프리셋을 지우면(되돌리기 동안 숨김) 빈 목록만 남았다 — '저장한 프리셋이 없습니다'를 다시 보인다.
  const syncEmpty = () => { scrim.querySelector('.preset-empty').hidden = Boolean(scrim.querySelector('.preset-row:not([hidden])')); const hint = scrim.querySelector('.preset-hint'); if (hint) hint.hidden = !scrim.querySelector('.preset-empty').hidden; };
  const releaseTrap = trapFocus(scrim.querySelector('form'), { restore: false });
  let saving = false;
  const close = () => {
    if (openScrim === scrim) openScrim = null;
    releaseTrap();
    dismiss(scrim);
    // 연 단추가 그사이 다시 그려졌으면(빈 화면의 프리셋 단추) 늘 있는 단추로
    (opener?.isConnected ? opener : fallbackOpener())?.focus({ preventScroll: true });
  };
  (scrim.querySelector('.word-form input') || scrim.querySelector('[data-preset-close]')).focus();
  scrim.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
  scrim.addEventListener('click', async (e) => {
    if (e.target === scrim || e.target.closest('[data-preset-close]')) { close(); return; }
    const retry = e.target.closest('[data-preset-retry]');
    if (retry) {
      if (isBusy(retry)) return;
      setBusy(retry, true);
      try { presets = await listPresets(kind); loadFailed = null; } catch (er) { loadFailed = er; }
      if (!scrim.isConnected) return;
      const had = retry === document.activeElement || document.activeElement === document.body;
      paintList();
      // 누른 단추는 다시 그려져 사라진다 — 초점을 시트 안에(다시 실패하면 새 '다시 시도'로)
      if (had) (list.querySelector('[data-preset-retry], [data-preset-load]') || scrim.querySelector('.word-form input, [data-preset-close]')).focus();
      return;
    }
    const row = e.target.closest('[data-preset-id]');
    if (!row) return;
    const p = presets.find((x) => x.id === row.dataset.presetId);
    if (e.target.closest('[data-preset-del]')) {
      // 사용자가 만든 한 항목 — 바로 숨기고 되돌리기 시간이 지나면 지운다(confirm.js 규칙 2)
      deferDelete({
        message: `프리셋 "${p.name}"을 지웠습니다`,
        hide: () => {
          row.hidden = true;
          deleting.add(p.id);
          syncEmpty();
          // 숨긴 줄의 ✕ 에 있던 초점을 시트 안에 둔다(바깥으로 빠지면 Esc 로 닫히지 않는다)
          (scrim.querySelector('.preset-row:not([hidden]) [data-preset-del]') || scrim.querySelector('[data-preset-close]')).focus();
          onChange?.();
        },
        restore: () => { deleting.delete(p.id); if (row.isConnected) { row.hidden = false; syncEmpty(); } onChange?.(); },
        commit: async () => { await api.presetDelete(p.id); deleting.delete(p.id); row.remove(); },
      });
      return;
    }
    const overwrite = e.target.closest('[data-preset-overwrite]');
    if (overwrite) {
      // 지금 구성(채널·배치)으로 바꾼다 — 되돌릴 수 없으니 두 번 눌러 확정(글자 단추 규칙)
      if (saving || !armConfirm(overwrite, { armedLabel: '한 번 더 누르면 바꿉니다', what: `${p.name} 프리셋` })) return;
      saving = true;
      try {
        const saved = await api.presetSave(p.name, ids, { id: p.id, layout: layout(), kind });
        Object.assign(p, saved || { channels: ids });
        const meta = row.querySelector('.muted');
        if (meta) meta.textContent = metaText(p);
        toast(`프리셋 "${p.name}"을 지금 구성으로 바꿨습니다`, 1600);
        onChange?.();
      } catch (er) { toast(friendlyError(er)); }
      saving = false;
      return;
    }
    if (e.target.closest('[data-preset-load]')) { close(); toast(`${p.name} 불러오는 중…`, 1500); await load(p); }
  });
  scrim.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;
    const name = scrim.querySelector('.word-form input')?.value.trim();
    if (!name) return;
    const submitBtn = scrim.querySelector('.word-form button[type="submit"]');
    if (isBusy(submitBtn)) return;
    saving = true;
    setBusy(submitBtn, true);
    // 같은 이름이 있으면 Rust 가 'A (1)' 처럼 바꿔 저장한다 — 알림도 저장된 이름으로.
    try {
      const saved = await api.presetSave(name, ids, { layout: layout(), kind });
      toast(`프리셋 "${(saved && saved.name) || name}" 저장`, 1500);
      close();
      onChange?.();
    } catch (er) {
      saving = false;
      setBusy(submitBtn, false);
      toast(friendlyError(er));
    }
  });
}
