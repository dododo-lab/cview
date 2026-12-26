// 구독 선물은 일반 구독과 상품·수신자·결제 시작 요청이 모두 다르다.
import { api, listen, Events } from './api.js';
import { esc, dismiss, overlayHost, toast } from './dom.js';
import { trapFocus } from './a11y.js';
import { openOnChzzk } from './channel-actions.js';
import { SUPPORT_ICON as I, commerceEnabled, tierOptions, won } from './support.js';
import { imeComposing } from './search-suggest.js';
import { auth } from './app-auth.js';

/** 열린 선물 창이 로그인 변경을 받는 곳(없으면 null). */
let onAuth = null;
/** 이 화면이 연 선물 결제 창이 아직 열려 있다 — 다른 창이나 구독·충전의 결제 신호로 알리지 않게. */
let paying = false;
listen(Events.authChanged, (status) => onAuth?.(status)).catch(() => {});
listen('commerce://payment-finished', (p) => {
  if (p?.kind !== 'gift' || !paying) return;
  paying = false;
  // 완료 신호 없이 닫히면 취소했는지 결제까지 마쳤는지 알 수 없다.
  toast(p.completed ? '구독 선물 결제를 마쳤습니다' : '구독 선물 결제 창이 닫혔습니다. 결제했다면 치지직 결제 내역에서 확인해 주세요', 5000);
}).catch(() => {});

const visible = (el) => Boolean(el?.isConnected && el.getClientRects().length && !el.closest('[hidden], [inert]'));

export function openGift({ channelId, channelName, opener }) {
  if (!commerceEnabled() || !channelId || document.querySelector('.gift-layer:not(.leaving)')) return;
  const name = channelName || channelId;
  const layer = document.createElement('div');
  layer.className = 'sheet-scrim gift-layer';
  layer.innerHTML = `<section class="sheet gift-dialog" role="dialog" aria-modal="true" aria-labelledby="gift-heading" tabindex="-1">
    <header><i>${I.gift}</i><div><h2 id="gift-heading">구독 선물</h2><strong>${esc(name)}</strong></div>
    <button class="icon-btn" aria-label="닫기" data-close>${I.close}</button></header>
    <div class="gift-body"></div>
    <div class="gift-summary" hidden></div>
    <footer><div role="status" class="gift-note"></div><div class="gift-foot"></div></footer>
  </section>`;
  const $ = (s) => layer.querySelector(s);
  const box = $('.gift-dialog'), body = $('.gift-body'), foot = $('.gift-foot'), note = $('.gift-note');
  const trigger = opener?.closest('.ml-pane')?.querySelector('[data-mp="more"]')
    || (opener?.closest('.vt-menu') && document.querySelector('[data-vt="more"]'));
  overlayHost().append(layer);
  const release = trapFocus(box, { restore: false });
  box.focus();
  let closed = false, busy = false, serial = 0, switched = false;
  function close() {
    if (busy || closed) return;
    closed = true;
    onAuth = null;
    release();
    dismiss(layer);
    // 채널 정보가 다시 그려졌으면 연 단추가 사라졌다 — 같은 자리의 새 단추로 돌려준다.
    [opener, trigger, document.querySelector('.ml-watch-info [data-mw="gift"]')].find(visible)?.focus({ preventScroll: true });
  }
  // 앞 계정으로 고른 대상·금액을 새 계정으로 결제하지 않게 닫는다. 같은 계정의 상태 재알림은 지나친다.
  let account = auth?.loggedIn ? auth.nickname || '' : null;
  onAuth = (status) => {
    const next = status?.loggedIn ? status.nickname || '' : null;
    if (account === null || (next !== null && (!next || !account || next === account))) { account = next || account; return; }
    switched = true;
    if (busy) return; // 결제를 시작하는 중이면 그 결과를 받은 뒤 닫는다(Rust 도 바뀐 계정으로는 보내지 않는다)
    close();
    toast('로그인이 바뀌어 구독 선물 창을 닫았습니다', 4000);
  };
  $('[data-close]').onclick = close;
  // 두 번 누르기의 두 번째는 받지 않는다 — '선물 내역 확인'을 두 번 누르면 창이 줄어 둘째 누름이 바깥에 닿아 닫혔다.
  layer.onmousedown = (e) => { if (e.target === layer && e.detail < 2) close(); };
  layer.onkeydown = (e) => {
    if (e.key === 'Escape' && imeComposing(e)) { e.stopPropagation(); return; }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  const summary = $('.gift-summary');
  function setReview(active) {
    body.hidden = active;
    summary.hidden = !active;
    $('#gift-heading').textContent = active ? '선물 내역 확인' : '구독 선물';
    if (!active) summary.replaceChildren();
  }

  async function load() {
    setReview(false);
    note.textContent = '선물 상품을 불러오는 중…';
    body.replaceChildren();
    foot.replaceChildren();
    box.focus();
    try {
      const tiers = tierOptions(await api.giftPanel(channelId))
        .map((t) => ({ ...t, price: t.months.find((m) => m.month === 1)?.price }))
        .filter((t) => t.tier <= 2 && Number.isSafeInteger(t.price));
      if (closed) return;
      if (!tiers.length) throw new Error('이 채널의 구독 선물 상품이 없습니다.');
      show(tiers);
    } catch (err) {
      if (closed) return;
      note.textContent = err.message || '선물 상품을 불러오지 못했습니다.';
      foot.innerHTML = '<button class="btn" data-again>다시 시도</button><button class="btn primary" data-web>치지직에서 열기</button>';
      $('[data-again]').onclick = load; // data-retry 는 앱이 지금 화면을 다시 불러오는 표지다(app.js)
      $('[data-web]').onclick = () => openOnChzzk(channelId);
    }
  }

  function show(tiers) {
    note.textContent = '';
    body.innerHTML = `<fieldset><legend>구독권 · 1개월</legend><div class="gift-options">
      ${tiers.map((t, i) => `<label><input type="radio" name="gift-tier" value="${t.tier}" ${i ? '' : 'checked'}><span>${esc(t.name)} <b>${won(t.price)}원</b></span></label>`).join('')}
      </div></fieldset>
      <fieldset><legend>받는 사람</legend><div class="gift-options">
        <label><input type="radio" name="gift-mode" value="random" checked><span>치지직이 선정</span></label>
        <label><input type="radio" name="gift-mode" value="manual"><span>직접 선택</span></label>
      </div></fieldset>
      <div data-random><div><label for="gift-count">선물 인원</label><small>1~100명</small></div>
        <div class="gift-stepper"><button data-minus aria-label="한 명 줄이기">−</button>
        <input id="gift-count" type="number" value="1" min="1" max="100" step="1" required data-count>
        <button data-plus aria-label="한 명 늘리기">+</button></div></div>
      <div data-manual hidden>
        <form role="search"><input type="search" placeholder="닉네임 검색 · 최대 10명" aria-label="받는 사람 닉네임" maxlength="40" required><button class="btn">검색</button></form>
        <div class="gift-results"></div><div class="gift-chosen"></div>
      </div>
      <label class="gift-anon"><input type="checkbox"> 익명으로 선물</label>
      <div class="gift-total" aria-live="polite"></div>`;
    foot.innerHTML = '<button class="btn" data-back>취소</button><button class="btn primary" data-review>선물 내역 확인</button>';
    const count = $('[data-count]'), search = $('[type="search"]'), results = $('.gift-results');
    const selected = new Map();
    const manual = () => $('[name="gift-mode"]:checked').value === 'manual';
    const pay = $('[data-review]'), back = $('[data-back]');
    let review = null;
    function update() {
      const direct = manual();
      $('[data-random]').hidden = direct;
      $('[data-manual]').hidden = !direct;
      const quantity = direct ? selected.size : count.valueAsNumber;
      const tier = tiers.find((t) => t.tier === Number($('[name="gift-tier"]:checked').value));
      const total = quantity * tier.price;
      const valid = Number.isSafeInteger(total) && Number.isInteger(quantity) && quantity >= 1 && quantity <= 100;
      const at = document.activeElement;
      $('[data-minus]').disabled = count.valueAsNumber <= 1;
      $('[data-plus]').disabled = count.valueAsNumber >= 100;
      if (at?.matches('.gift-stepper button:disabled')) count.focus(); // 꺼진 단추에 남은 초점은 문서로 떨어져 Esc 가 듣지 않는다
      pay.disabled = !valid;
      $('.gift-total').innerHTML = valid ? `<span>${won(tier.price)}원 × ${quantity}명</span><b>${won(total)}원</b>` : direct ? '<span>받는 사람을 선택해 주세요.</span>' : '<span>1~100명을 입력해 주세요.</span>';
      return valid ? { channelId, tier: tier.tier, total, quantity, manual: direct,
        anonymous: $('[type="checkbox"]').checked, recipients: direct ? [...selected.values()] : [] } : null;
    }
    function step(delta) {
      const current = count.valueAsNumber;
      count.value = String(Number.isFinite(current) ? Math.min(100, Math.max(1, Math.trunc(current) + delta)) : 1);
      update();
    }
    $('[data-minus]').onclick = () => step(-1);
    $('[data-plus]').onclick = () => step(1);
    function refreshList() {
      const chosen = $('.gift-chosen');
      chosen.replaceChildren();
      for (const { nickname, userIdHash } of selected.values()) {
        const chip = document.createElement('button');
        chip.textContent = nickname + ' ×';
        chip.setAttribute('aria-label', nickname + ' 삭제');
        chip.onclick = () => { selected.delete(userIdHash); results.replaceChildren(); note.textContent = ''; refreshList(); search.focus(); };
        chosen.append(chip);
      }
      update();
    }
    body.oninput = () => { note.textContent = ''; serial++; results.replaceChildren(); update(); };
    $('form').onsubmit = async (e) => {
      e.preventDefault();
      const query = search.value.trim();
      if (!query || review) return;
      const token = ++serial;
      results.replaceChildren();
      note.textContent = '검색 중…';
      try {
        const users = await api.giftCandidates(channelId, query);
        if (closed || token !== serial) return;
        note.textContent = selected.size >= 10 ? '직접 선택은 최대 10명까지 가능합니다.' : users.length ? '검색 결과에서 받는 사람을 선택하세요.' : '검색 결과가 없습니다.';
        for (const { nickname, userIdHash } of users) {
          if (!userIdHash || !nickname) continue;
          const button = document.createElement('button');
          button.textContent = nickname;
          button.disabled = selected.has(userIdHash) || selected.size >= 10;
          button.onclick = () => {
            selected.set(userIdHash, { nickname, userIdHash });
            results.replaceChildren();
            search.value = '';
            note.textContent = '';
            refreshList();
            search.focus();
          };
          results.append(button);
        }
      } catch (err) { if (!closed && token === serial) note.textContent = err.message; }
    };
    back.onclick = () => {
      if (!review) return close();
      review = null;
      setReview(false);
      back.removeAttribute('aria-describedby');
      back.textContent = '취소';
      pay.textContent = '선물 내역 확인';
      note.textContent = '';
      update();
      count.closest('[hidden]') ? search.focus() : count.focus();
    };
    pay.onclick = async (event) => {
      if (busy || event.detail > 1) return;
      if (!review) {
        review = update();
        if (!review) return;
        serial++;
        results.replaceChildren();
        setReview(true);
        const who = review.manual ? review.recipients.map((r) => r.nickname).join(', ') : '치지직이 선정';
        const product = tiers.find((t) => t.tier === review.tier);
        summary.innerHTML = `<dl>
          <div><dt>구독권</dt><dd>${esc(product.name)} · 1개월</dd></div>
          <div><dt>받는 사람</dt><dd>${esc(who)} (${review.quantity}명)</dd></div>
          <div><dt>보내는 사람</dt><dd>${review.anonymous ? '익명' : '닉네임 공개'}</dd></div>
          </dl><div class="gift-total"><span>${won(product.price)}원 × ${review.quantity}명</span><b>${won(review.total)}원</b></div>`;
        note.textContent = '결제 창에서 최종 금액을 확인해 주세요.';
        back.textContent = '수정';
        pay.textContent = '결제 창 열기';
        back.setAttribute('aria-describedby', 'gift-heading gift-details');
        summary.id = 'gift-details';
        back.focus();
        return;
      }
      busy = true;
      paying = true;
      box.focus({ preventScroll: true }); // 아래에서 단추가 꺼져도 초점은 창 안에
      pay.disabled = back.disabled = $('[data-close]').disabled = true;
      note.textContent = '선물 내역을 다시 확인하고 결제 창을 여는 중…';
      try {
        await api.giftBegin(review);
        busy = false;
        close();
        toast('구독 선물 결제 창을 열었습니다.');
      } catch (err) {
        busy = false;
        paying = false;
        $('[data-close]').disabled = false;
        if (switched) { close(); toast(err.message || '로그인이 바뀌어 구독 선물을 시작하지 않았습니다', 5000); return; }
        note.textContent = err.message || '결제 창을 열지 못했습니다. 결제 내역을 먼저 확인해 주세요.';
        foot.innerHTML = '<button class="btn" data-dismiss>닫기</button><button class="btn primary" data-reload>상품 다시 확인</button>';
        $('[data-dismiss]').onclick = close;
        $('[data-reload]').onclick = load;
        $('[data-dismiss]').focus();
      }
    };
    update();
    $('[name="gift-tier"]:checked').focus();
  }
  load();
}
