// 데이터 절약 — 설정 › 일반 › 데이터 절약(자동·켬·끔)과 OS 네트워크 경로(Rust network_path.rs)로 켜고 끈다.
// 자동이면 휴대폰 핫스팟·테더링(비싼 회선)이나 macOS 저데이터 모드일 때만 켠다. 예전엔 회선을 몰라(웹뷰는 online 만 안다)
// 핫스팟에서도 호버 미리보기·큰 썸네일·1080p 영상을 평소처럼 받았다.
//
// 켜지면 `<html data-data-saver="on">` — 각 모듈이 이 값을 읽는다(서로 import 하지 않게):
// - hover-preview.js: 호버 미리보기 끔
// - dom.js imageSrc: 썸네일·히어로를 작은 단계로
// - prefs-effects.js: 목록 자동 새로고침 최소 3분
// - background-saver.js → player.html setDataSaverCap: 시청 화면·포커스 메인·보조 패인별 영상 화질 상한
import { api, listen, Events } from './api.js';

let mode = 'auto';
let path = null;
let active = false;
let forceHighest = false;
let limitSingleLive = false;
let limitFocusMain = false;
const listeners = new Set();

/** 지금 데이터 절약이 켜져 있는가. */
export function dataSaverActive() {
  return active;
}

export function singleLiveSaverActive() {
  return limitSingleLive;
}

export function focusMainSaverActive() {
  return limitFocusMain;
}

/** 마지막으로 받은 OS 경로({ online, expensive, constrained, interface }) — 모르면 null. */
export function networkPath() {
  return path;
}

/** 절약 상태나 역할별 영상 상한이 바뀔 때 부른다. 해제 함수를 돌려준다. */
export function onDataSaver(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 설정 값과 경로로 켤지 정한다. 순수 함수. */
export function decideDataSaver(settingMode, p) {
  if (settingMode === 'on') return true;
  if (settingMode === 'off') return false;
  return Boolean(p && p.online && (p.expensive || p.constrained));
}

function recompute() {
  const next = decideDataSaver(mode, path);
  // 자동 핫스팟에서는 포커스 메인의 1080p 목표와 단일 시청의 '항상 최고 화질'을 우선한다.
  // 직접 켠 절약과 OS 저데이터 모드에서는 두 화면 모두 기본 상한을 지킨다.
  const focus = next && (mode === 'on' || Boolean(path?.constrained));
  const single = focus || (next && !forceHighest);
  const root = document.documentElement;
  const flag = next ? 'on' : 'off';
  if (root.dataset.dataSaver !== flag) root.dataset.dataSaver = flag;
  if (next === active && single === limitSingleLive && focus === limitFocusMain) return;
  active = next;
  limitSingleLive = single;
  limitFocusMain = focus;
  for (const fn of [...listeners]) {
    try { fn(active); } catch { /* 한 구독자의 오류가 나머지를 막지 않게 */ }
  }
}

/** 일반·재생 설정이 바뀔 때(prefs-effects.js apply). */
export function applyDataSaverSetting(general, player) {
  const m = general && general.dataSaver;
  mode = m === 'on' || m === 'off' ? m : 'auto';
  forceHighest = player?.forceHighestQuality === true;
  recompute();
}

/** 시작 때 한 번 — 지금 경로를 묻고 바뀌면 따라간다(Rust 는 macOS 에서만 경로를 안다). */
export async function installDataSaver() {
  // 초기 조회가 끝나기 전 들어온 회선 변경을 놓치거나 늦은 응답으로 덮지 않는다.
  let updated = false;
  await listen(Events.networkPath, (p) => {
    if (typeof p?.online !== 'boolean') return;
    updated = true;
    const prev = path;
    path = p;
    recompute();
    // network_path.rs의 is_recovery와 동일하게 첫 표본과 요금제 변경은 제외한다.
    if (!p.online || (prev && (!prev.online || prev.interface !== p.interface))) {
      window.dispatchEvent(new CustomEvent('cview:path-change', { detail: { online: p.online } }));
    }
  }).catch(() => {}); // 이벤트 구독이 없는 셸에서도 초기 상태는 읽는다.
  try {
    const initial = await api.networkPathState();
    if (!updated) path = initial || null;
  } catch { /* 앱 밖·옛 셸 */ }
  recompute();
}

/** 설정 화면의 지금 상태 한 줄. */
export function dataSaverStatusText() {
  const p = path;
  const why = !p ? '회선 정보를 알 수 없음'
    : !p.online ? '오프라인'
      : p.constrained ? '저데이터 모드'
        : p.expensive ? (p.interface === 'cellular' ? '셀룰러' : '핫스팟·테더링')
          : p.interface === 'wired' ? '유선' : p.interface === 'wifi' ? '와이파이' : '일반 회선';
  return `지금 ${active ? '켜짐' : '꺼짐'} · ${why}`;
}
