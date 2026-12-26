// 채널 추가 서랍의 표시 상태 — 순수 함수(DOM·IPC 없음). ml-add-drawer.js 가 그리고 tools/js-unit/ml-add-state.test.mjs 가 본다.

/**
 * 자리 요약 — 머리의 수, 꽉 참 표시, 안내 문구. 추가하는 중인 채널도 자리를 차지한다.
 * @param {{ sessions?: { channelId: string }[], maxSessions?: number, canAdd?: boolean } | null | undefined} state
 * @param {Iterable<string>} adding 추가하는 중인 채널 ID
 * @param {{ removable?: boolean, unit?: string }} [opts]
 */
export function slotSummary(state, adding, { removable = true, unit = '패인' } = {}) {
  const st = state || {};
  const sessions = st.sessions || [];
  const max = st.maxSessions ?? 4;
  const have = new Set(sessions.map((s) => s.channelId));
  const pending = [...adding].filter((id) => !have.has(id)).length;
  const n = sessions.length + pending;
  const left = Math.max(0, max - n);
  const full = st.canAdd === false || left === 0;
  let notice = '';
  if (left > 0) notice = full ? '지금은 채널을 추가할 수 없습니다' : '';
  else if (pending) notice = '마지막 채널을 추가하는 중입니다';
  else if (removable) notice = `${max}개 모두 사용 중 — 위 아바타나 추가된 채널의 ✓를 눌러 빼세요`;
  else notice = `최대 ${max}개까지 추가할 수 있습니다 — ${unit}을 닫아 자리를 비우세요`;
  const more = left === 0 ? ' · 가득 찼습니다' : full ? ' · 지금은 추가할 수 없습니다' : ` · ${left}개 더 추가할 수 있습니다`;
  return { max, n, left, full, notice, count: `${n} / ${max}`, more };
}

/**
 * 줄 오른쪽 단추 — 추가하는 중(spinner)이 먼저, 그다음 추가됨(✓, 뺄 수 있으면 ✕ 로 바뀐다), 잠김, +.
 * guarded — 방금 추가해 잠깐 빼기를 막은 줄(+ 두 번 누르기가 넣자마자 뺐다).
 * @param {{ added: boolean, busy: boolean, guarded: boolean, canAdd: boolean, slotsLeft: number, removable: boolean, addLabel: string }} row
 * @returns {{ glyph: 'busy' | 'check' | 'lock' | 'plus', action: 'remove' | 'pick', disabled: boolean, title: string }}
 */
export function rowAction({ added, busy, guarded, canAdd, slotsLeft, removable, addLabel }) {
  const action = added ? 'remove' : 'pick';
  if (busy) return { glyph: 'busy', action, disabled: true, title: '추가하는 중…' };
  if (added) {
    const off = !removable || guarded;
    return { glyph: 'check', action, disabled: off, title: off ? '이미 추가했습니다' : '이미 추가했습니다 — 빼기' };
  }
  if (!canAdd) return { glyph: 'lock', action, disabled: true, title: slotsLeft > 0 ? '지금은 추가할 수 없습니다' : '자리가 없습니다' };
  // [73차] 마지막 한 자리면 그렇다고 — 자리 칸의 빈 칸은 aria-hidden 이라 낭독기·키보드 사용자는 남은 자리를 알 수 없었다.
  return { glyph: 'plus', action, disabled: false, title: slotsLeft === 1 ? `${addLabel} (마지막 자리)` : addLabel };
}

/**
 * 썸네일 배지 — 지금 재생되는 채널만 '시청 중'. 멀티채팅(재생 상태 없음)·연결 대기·끝난 방송, 단독 보기에서 뒤에 담아 둔 채널은 '추가됨'.
 * @param {{ id?: string, state?: { kind?: string } } | null | undefined} session
 * @param {string | null} [watchId] 단독 보기 중인 세션
 */
export function addedBadge(session, watchId = null) {
  return session?.state?.kind === 'playing' && (!watchId || session.id === watchId) ? '시청 중' : '추가됨';
}

/**
 * 포커스 정보 칸의 추천을 누르면 할 일 — 자리가 있으면 추가, 가득 찼으면 메인과 교체, 아니면 잠그고 까닭을 보인다.
 * @param {{ left: number, full: boolean }} slots slotSummary 의 결과
 * @param {{ pending?: boolean, pinned?: boolean }} [o] pending — 다른 추가가 진행 중, pinned — 메인 고정(바꾸지 않기로 한 메인)
 * @returns {{ kind: 'add' | 'replace' | 'locked', label: string, reason: string }}
 */
export function recommendAction({ left, full }, { pending = false, pinned = false } = {}) {
  const locked = (reason) => ({ kind: /** @type {const} */ ('locked'), label: '잠김', reason });
  if (pending) return locked('채널을 추가하는 중입니다');
  if (!full) return { kind: 'add', label: '추가', reason: '' };
  if (left > 0) return locked('지금은 채널을 추가할 수 없습니다');
  if (pinned) return locked('메인 고정을 풀면 교체할 수 있습니다');
  return { kind: 'replace', label: '메인 교체', reason: '' };
}

/** 교체를 물은 뒤 그대로인가 — 세션 구성·상한·배치·메인 중 하나라도 바뀌었으면 다른 값이 된다. */
export function replaceKey(state, mainId) {
  const st = state || {};
  return JSON.stringify([mainId, (st.sessions || []).map((s) => s.id), st.maxSessions ?? 4, st.canAdd !== false, st.layout, st.focusDirection, st.watchId || null]);
}
