// 설정 — 정보 › 업데이트 줄(확인·설치·다운로드), 썸네일 캐시 크기, 치지직 OAuth, 시스템 단추(data-sys)(SettingsPage 메서드 묶음).
//   2026-12-08 settings.js 에서 옮겼다(내용 그대로). mixMethods(SettingsPage, systemMethods) 로 클래스에 붙는다.
import { api } from './api.js';
import { toast } from './dom.js';
import { friendlyError, errorHead } from './cards.js';
import { IS_WINDOWS } from './platform.js';
import { checkForUpdate, lastUpdateResult, updateSummary, downloadTarget, openDownload, currentAppInfo, canInstall, confirmInstall, chooseUpdateManager, installUpdate, methodSwitch, methodText, progressHtml, renderProgress, updateManager } from './update-check.js';

export const systemMethods = {
  /** 정보 › "업데이트" 줄 — 앱 이름·버전과 마지막 확인 결과, 새 버전이면 설치(안 되면 다운로드) 단추. */
  async showUpdate() {
    const row = this.body.querySelector('.update-row');
    if (!row) return;
    const u = lastUpdateResult();
    const status = row.querySelector('.update-status');
    // 확인하는 중에 다시 그렸으면(탭 이동·검색) 그 상태를 이어 보이고 단추로 또 시작하지 못하게 한다.
    // disabled 대신 aria-disabled — 누른 단추가 초점을 잃지 않는다(checkUpdateNow 가 막는다).
    const check = row.querySelector('[data-sys="update"]');
    if (this.updateChecking) status.textContent = '업데이트 서버를 확인하는 중…';
    else if (u) status.textContent = updateSummary(u);
    if (this.updateChecking) check.setAttribute('aria-disabled', 'true'); else check.removeAttribute('aria-disabled');
    row.querySelector('[data-sys="update-install"]').hidden = !canInstall(u);
    row.querySelector('[data-sys="update-download"]').hidden = !(u && u.newer && downloadTarget(u)) || canInstall(u);
    row.querySelector('[data-sys="update-page"]').hidden = !(u && u.newer && u.url);
    const info = await currentAppInfo();
    const v = row.isConnected && row.querySelector('.update-version');
    if (v) v.textContent = `CView ${info ? info.version : ''}`.trim();
    this.showUpdateMethod(await updateManager());
  },

  /** 정보 › 설치 방법 — Homebrew·winget 으로 하는지, 앱이 직접 하는지. 도구가 있으면 바꾸는 단추를 보인다. */
  showUpdateMethod(m) {
    const text = this.body.querySelector('.update-method');
    if (!text) return;
    const other = methodSwitch(m);
    text.textContent = `${methodText(m)}${other?.hint || ''}`;
    const b = this.body.querySelector('[data-sys="update-manager"]');
    b.hidden = !other;
    if (other) b.textContent = other.label;
  },

  /**
   * 정보 › [업데이트 확인] — 결과(최신·새 버전·실패)를 한 번만 알린다. 보이는 업데이트 줄이 있으면 그 상태 글(role=status)로,
   * 없으면(기다리는 동안 다른 탭·다른 화면으로 갔거나 검색에 걸러짐) 토스트로. 둘 다 하면 화면 낭독기가 두 번 읽었고,
   * 예전 줄(다시 그려 떨어져 나간 노드)에만 쓰면 아무도 듣지 못했다. 확인이 겹치지 않게 한 번에 하나만.
   */
  async checkUpdateNow() {
    if (this.updateChecking) return;
    this.updateChecking = true;
    this.showUpdate();
    let msg;
    let failed = false;
    try {
      msg = updateSummary(await checkForUpdate());
    } catch (er) {
      failed = true;
      msg = `확인하지 못했습니다 — ${errorHead(er)}`; // [69차] 내부 주소·영문 원인은 빼고
    } finally {
      this.updateChecking = false;
    }
    const live = this.body.querySelector('.update-row .update-status');
    const visible = Boolean(live) && !this.root.hidden && !live.closest('[hidden]');
    const shown = this.showUpdate();
    // 실패는 lastUpdateResult 에 남지 않아 showUpdate 가 옛 결과로 덮는다 — 그 뒤에 실패 글을 쓴다.
    if (failed && live) live.textContent = msg;
    if (!visible) toast(msg, 4000);
    await shown;
  },

  /** 설정 줄에서 업데이트 설치 — 상태 글씨 아래에 진행 막대. 실패하면 다운로드 단추도 보인다. */
  async installUpdate(b, direct = false) {
    const go = await confirmInstall();
    if (!go) { b.disabled = false; return; }
    const row = b.closest('.update-row');
    const label = row.querySelector('.setting-label');
    row.querySelectorAll('[data-sys]').forEach((x) => { x.disabled = true; });
    label.querySelector('.update-progress')?.remove();
    label.insertAdjacentHTML('beforeend', progressHtml());
    const progress = label.querySelector('.update-progress');
    try {
      await installUpdate((st) => renderProgress(progress, st), { ...go, direct });
    } catch (er) {
      progress.remove();
      const status = row.querySelector('.update-status');
      if (status) status.textContent = `설치하지 못했습니다 — ${errorHead(er)}`; // [76차] 확인 실패(69차)처럼 내부 주소·영문 원인은 빼고
      const u = lastUpdateResult();
      // Homebrew·winget 이 실패했으면 앱이 직접 설치하는 길을, 직접 설치도 실패했으면 파일 받기를 준다.
      const offerDirect = !direct && (await updateManager()).ready;
      row.querySelector('[data-sys="update-direct"]').hidden = !offerDirect;
      row.querySelector('[data-sys="update-download"]').hidden = offerDirect || !(u && downloadTarget(u));
      b.textContent = '다시 시도';
      row.querySelectorAll('[data-sys]').forEach((x) => { x.disabled = false; });
      // 누른 단추를 잠가 초점이 body 로 떨어졌다 — 다른 곳으로 옮기지 않았으면 '다시 시도'로 돌려준다(40차 T-D32)
      if (!document.activeElement || document.activeElement === document.body) b.focus({ preventScroll: true });
    }
  },

  /** "썸네일 캐시" 줄에 지금 크기를 적는다. */
  showImageCache(st) {
    const row = this.body.querySelector('[data-setting-action="clear-image-cache"]')?.closest('.setting');
    const small = row && row.querySelector('.setting-label small');
    if (!small || !st) return;
    // 통계·다운로드(stats.js bytesText)와 같은 표기 — '512MB'·GB 없음으로 따로 놀았다. stats.js 를 불러오면 시작 모듈이 늘어 같은 규칙만 둔다.
    const size = (n) => { const v = Number(n) || 0; if (v < 1024) return `${v} B`; const u = ['KB', 'MB', 'GB', 'TB']; let x = v / 1024; let i = 0; while (x >= 1024 && i < u.length - 1) { x /= 1024; i += 1; } return `${x.toFixed(x < 10 ? 1 : 0)} ${u[i]}`; };
    small.textContent = `지금 ${size(st.bytes)} · ${st.entries.toLocaleString('ko-KR')}개 (상한 ${size(st.capBytes)}, 넘으면 오래 안 쓴 것부터 지움)`;
  },

  async refreshOAuth() {
    const el = this.body.querySelector('.oauth-status');
    if (!el) return;
    try {
      const st = await api.oauthStatus();
      el.textContent = st.connected
        ? `연결됨 · ${st.clientIdHint || ''}`
        : st.hasCredentials ? `자격 증명 저장됨 (${st.clientIdHint || ''}) · 아직 연결 안 됨 · 리디렉트 ${st.redirectUri}` : `미설정 · 리디렉트 URI 를 ${st.redirectUri} 로 등록하세요`;
    } catch { /* 앱 밖 */ }
  },

  async onOAuth(b) {
    const form = this.body.querySelector('.oauth-form');
    // disabled 대신 aria-disabled — 키보드로 누른 단추가 기다리는 동안 초점을 잃어(body) 끝난 뒤 Tab 이 문서 처음부터였다.
    if (b.getAttribute('aria-disabled') === 'true') return;
    b.setAttribute('aria-disabled', 'true');
    try {
      if (b.dataset.oauth === 'save') {
        const secret = form.querySelector('[name=clientSecret]');
        await api.oauthSetCredentials(form.querySelector('[name=clientId]').value, secret.value);
        secret.value = '';
        toast('자격 증명을 저장했습니다', 1500);
      } else if (b.dataset.oauth === 'clear') {
        await api.oauthClearCredentials();
        toast('자격 증명을 지웠습니다', 1500);
      } else {
        toast('브라우저에서 치지직 연동을 허용해 주세요 (5분 안)', 5000);
        await api.oauthConnect();
        toast('치지직 OAuth 연결을 마쳤습니다', 2000);
      }
    } catch (er) { toast(friendlyError(er)); }
    b.removeAttribute('aria-disabled');
    this.refreshOAuth();
  },

  async onSystem(b) {
    if (b.dataset.sys === 'update') { await this.checkUpdateNow(); return; }
    if (b.dataset.sys === 'update-install' || b.dataset.sys === 'update-direct') {
      b.disabled = true;
      try { await this.installUpdate(b, b.dataset.sys === 'update-direct'); } catch (er) { toast(friendlyError(er)); b.disabled = false; }
      return;
    }
    // 기다리는 동안 다시 눌리지 않게 — disabled 는 초점을 잃게 해(키보드로 누른 '권한 확인' 뒤 초점이 body 로) aria-disabled 로 막는다.
    if (b.getAttribute('aria-disabled') === 'true') return;
    b.setAttribute('aria-disabled', 'true');
    try {
      if (b.dataset.sys === 'update-manager') {
        const { on } = methodSwitch(await updateManager());
        this.body.querySelector('.update-method').textContent = on && IS_WINDOWS ? 'Windows 관리자 승인을 기다리는 중…' : '설치 방법을 바꾸는 중…';
        try { this.settings = await chooseUpdateManager(on); } catch (er) {
          toast(errorHead(er), 6000); // friendlyError 는 '로그인한 계정으로 승인' 안내를 '로그인이 필요'로 바꾼다
        } finally { this.showUpdateMethod(await updateManager()); }
      } else if (b.dataset.sys === 'update-download') {
        const u = lastUpdateResult();
        if (u) await openDownload(u);
      } else if (b.dataset.sys === 'update-page') {
        const u = lastUpdateResult();
        if (u && u.url) await api.openExternal(u.url);
      } else if (b.dataset.sys === 'notify-settings') {
        await api.openNotificationSettings();
      } else if (b.dataset.sys === 'notify') {
        let st = await api.notifyPermission(false);
        if (st.state !== 'granted') st = await api.notifyPermission(true);
        const label = { granted: '허용됨', denied: IS_WINDOWS ? '거부됨 — Windows 설정 › 시스템 › 알림에서 CView 를 켜 주세요' : '거부됨 — 시스템 설정 › 알림에서 CView 를 켜 주세요', prompt: '아직 묻지 않음', 'prompt-with-rationale': '아직 묻지 않음' };
        this.body.querySelector('.notify-status').textContent = label[st.state] || st.state;
        if (st.state === 'granted') api.notifySend('CView', '알림이 이렇게 표시됩니다', { force: true }).catch(() => {});
      }
    } catch (er) { toast(friendlyError(er)); }
    b.removeAttribute('aria-disabled');
  },
};
