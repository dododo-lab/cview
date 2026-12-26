// 고액 후원(10만 치즈 이상) 이펙트 렌더러 — Canvas 2D 링·광선·별·색종이와 카드 장식(WAAPI). 시안·명세는 design/high-donation-fx/SPEC.md.
// 목록마다 한 인스턴스이고, 언제 부를지·화면에서 하나만 돌릴지는 chat-high-fx.js 가 정한다.
//   host — 효과 레이어를 담는 상자(목록과 같은 크기의 형제). scope — 후원 줄이 들어 있는 목록(없으면 host).
//   타이머·상시 루프가 없다. 재생하는 동안만 rAF 가 돌고, 끝나면 노드·애니메이션·Canvas 버퍼를 모두 놓는다.
const themes = [
  null,
  { ms: 2400, count: 84, colors: ['#ffb338','#ffec91','#fff9e3','#ff8964'] },
  { ms: 3100, count: 136, colors: ['#54fce2','#8acbff','#d797ff','#fffaff'] },
  { ms: 3900, count: 196, colors: ['#ff80bc','#ffa04e','#ffe38f','#c99aff','#fff'] },
];

export function highDonationTier(amount) {
  if (typeof amount !== 'number' && typeof amount !== 'string') return 0;
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 100000) return 0;
  return n >= 1000000 ? 3 : n >= 500000 ? 2 : 1;
}

const tau = Math.PI * 2;
const random = Math.random;
const clamp = x => Math.max(0, Math.min(1, x));

function burst(tier, w, h, count) {
  const { colors, ms } = themes[tier];
  return Array.from({length: count}, (_, i) => {
    const wave = i % tier;
    const angle = random() * tau;
    const speed = .35 + random() * .95;
    const rain = i % 3 === 0;
    const delay = wave * 360 + random() * (rain ? 650 : 140);
    return {
      rain, delay, angle, color: colors[i % colors.length],
      x: rain ? random() * w : w * (.5 + (wave ? (wave === 1 ? -.25 : .25) : 0)),
      y: rain ? -10 : h * (.55 - wave * .14),
      dx: rain ? 30 + random() * 45 : Math.cos(angle) * speed * w * .86,
      dy: rain ? h * 1.25 : (Math.sin(angle) - .36) * speed * h * .63,
      size: 1.1 + random() * 3.6, star: i % 4 === 1,
      life: (ms - delay) * (.6 + .4 * random()),
    };
  });
}

function draw(ctx, w, h, t, tier, particles) {
  ctx.clearRect(0, 0, w, h);
  const { colors } = themes[tier];
  for (let wave = 0; wave < tier; wave++) {
    const k = (t - wave * 360) / 960;
    if (k < 0 || k > 1) continue;
    ctx.save();
    ctx.translate(w * (.5 + (wave ? (wave === 1 ? -.25 : .25) : 0)), h * (.55 - wave * .14));
    const radius = w * (.04 + .56 * (1 - (1-k)**3));
    ctx.strokeStyle = colors[wave];
    ctx.globalAlpha = .78 * (1-k)**2;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, tau);
    ctx.stroke();
    const halo = ctx.createRadialGradient(0,0,0,0,0,radius);
    halo.addColorStop(0, colors[wave]);
    halo.addColorStop(1, 'transparent');
    ctx.globalAlpha *= .45;
    ctx.fillStyle = halo;
    ctx.fillRect(-radius,-radius,radius*2,radius*2);
    for (let j = 0; j < 36; j++) {
      ctx.rotate(tau/36);
      ctx.fillStyle = colors[j % colors.length];
      ctx.fillRect(radius*.48, -1, radius*(.45 + (j%5)*.28), j%3 ? 1 : 4);
    }
    ctx.restore();
  }
  let active = 0;
  for (const p of particles) {
    const u = (t - p.delay) / p.life;
    if (u < 0 || u >= 1) continue;
    const d = 1 - (1-u)**3;
    const x = p.x + p.dx * (p.rain ? Math.sin(7*u+p.angle) : d);
    const y = p.y + (p.rain ? p.dy * u : p.dy*d + h*.63*u*u);
    if (x < -15 || x > w+15 || y < -15 || y > h+15) continue;
    active++;
    ctx.save();
    ctx.translate(x,y);
    ctx.globalAlpha = clamp((1-u)*4) * clamp(u*20);
    ctx.fillStyle = p.color;
    const s = p.size;
    if (p.star) {
      ctx.scale(s,s);
      ctx.globalAlpha *= .66 + .34*Math.cos(u*24+p.angle);
      ctx.beginPath();
      ctx.moveTo(0,-2.6);
      for (let j=0;j<4;j++) {
        ctx.quadraticCurveTo(.16,-.16,2.6,0);
        ctx.rotate(tau/4);
      }
      ctx.fill();
    } else {
      ctx.rotate(p.angle + (p.rain ? u*10 : 0));
      ctx.fillRect(-s, -s*.35, s*(p.rain ? 2.6 : 1+5*(1-u)**6), s*(p.rain ? Math.cos(19*u) : .52));
    }
    ctx.restore();
  }
  return active;
}

export function createHighDonationFx(host, { scope = host, motionReduced = () => false, isBlocked = () => false, onStats } = {}) {
  const root = document.documentElement;
  const media = matchMedia('(prefers-reduced-motion: reduce)');
  let frame = 0, current = null, pending = null, disposed = false;
  const blocked = () => disposed || document.hidden || root.matches('.app-away,[data-motion="reduced"]')
    || media.matches || motionReduced() || !host.isConnected || scope.closest('[hidden], .chat-hidden') || isBlocked();
  const report = (fps, particles) => onStats?.({ fps, particles, tier: current?.tier ?? 0 });

  function clear() {
    cancelAnimationFrame(frame);
    frame = 0;
    observer.disconnect();
    document.removeEventListener('visibilitychange', check);
    media.removeEventListener('change', check);
    if (!current) return;
    for (const a of current.animations) a.cancel();
    for (const el of current.nodes) el.remove();
    current.canvas.width = current.canvas.height = 0;
    current = null;
  }
  function stop() {
    pending = null;
    clear();
    report(0,0);
  }
  function check() { if (blocked()) stop(); }
  const observer = new MutationObserver(check);

  function start({tier, card}) {
    if (blocked() || (card && !scope.contains(card))) return;
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h || getComputedStyle(host).visibility !== 'visible') return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(3000000/(w*h)));
    canvas.width = Math.round(w*ratio);
    canvas.height = Math.round(h*ratio);
    ctx.scale(ratio,ratio);
    const { colors, ms, count } = themes[tier];
    const overlay = host.closest('.chat-mode-overlay,.ml-body.chat-overlay');
    const particles = burst(tier,w,h,overlay ? Math.floor(count*.65) : count);
    const nodes = [], animations = [];
    current = {tier, canvas, nodes, animations};
    function layer(parent, style, el = document.createElement('span')) {
      el.className = 'high-fx';
      el.setAttribute('aria-hidden','true');
      // margin:0 — 카드의 직계 자식에는 아이콘 폭만큼 왼쪽 여백이 걸린다(.chat-skin .ev-card > :not(.ev-head))
      el.style.cssText = 'pointer-events:none;user-select:none;position:absolute;inset:0;margin:0;overflow:hidden;border-radius:inherit;' + style;
      parent.append(el);
      nodes.push(el);
      return el;
    }
    function animate(el, frames, duration) {
      if (el.animate) animations.push(el.animate(frames,{duration,fill:'both',easing:'ease-out'}));
    }
    const stage = layer(host,'z-index:4;contain:paint;opacity:' + (overlay ? .69 : 1));
    layer(stage,'width:100%;height:100%',canvas);
    const edge = layer(stage,`box-shadow:inset 0 0 32px ${colors[0]}99,inset 0 0 3px 2px ${colors[1]}`);
    animate(edge,[0,1,.24,.72,0].map(opacity=>({opacity})),ms*.84);
    function sweep(parent, duration, color) {
      const beam = layer(parent,`background:linear-gradient(112deg,transparent 32%,color-mix(in srgb,${color} 14%,transparent) 44%,#ffffff80 48%,transparent 58%)`);
      animate(beam,[{transform:'translateX(-105%)'},{transform:'translateX(105%)'}],duration);
    }
    sweep(layer(stage,'bottom:34%'),1120,colors[0]);
    if (card) {
      // 라이트 테마의 밝은 카드 위에서는 짙게 섞는다(--hfx-ink, app-overlay.css) — 샴페인·빙하색이 흰 바탕에 묻히지 않게
      const ink = c => `color-mix(in srgb,${c},#4a1238 var(--hfx-ink,0%))`;
      sweep(card,850,colors[1]);
      const rim = layer(card,`box-shadow:inset 0 0 0 2px ${ink(colors[1])},inset 0 0 20px color-mix(in srgb,${ink(colors[0])} 53%,transparent)`);
      animate(rim,[{opacity:0},{opacity:1},{opacity:.3},{opacity:.9},{opacity:0}],1650);
      const spark = layer(card,`inset:0 auto auto 31px;color:${ink(colors[1])};font-size:19px;text-shadow:0 0 6px ${colors[0]}`);
      spark.textContent = '✦';
      animate(spark,[{opacity:0,transform:'scale(.4)'},{opacity:1,transform:'scale(1.3)'},{opacity:0,transform:'rotate(95deg)'}],1400);
      const icon = card.querySelector('.ev-icon');
      if (icon) animate(icon,[{transform:'scale(.8)'},{transform:'scale(1.2) rotate(-9deg)'},{transform:'none'}],520);
    }
    observer.observe(root,{attributes:true,attributeFilter:['class','data-motion']});
    document.addEventListener('visibilitychange',check);
    media.addEventListener('change',check);
    const begin = performance.now();
    let economical = false;
    let sample = begin, frames = 0, fps = 0;
    function tick(now) {
      if (blocked()) return stop();
      const elapsed = Math.max(0,now-begin);
      if (elapsed >= ms) {
        const next = pending;
        stop();
        if (next) start(next);
        return;
      }
      const active = draw(ctx,w,h,elapsed,tier,particles);
      frames++;
      if (now-sample >= 300) {
        fps = Math.round(1000*frames/(now-sample));
        if (fps < 45 && !economical) {
          economical = true;
          particles.length = Math.min(60, particles.length);
          const scale = Math.min(.75, ratio);
          canvas.width = Math.round(w*scale);
          canvas.height = Math.round(h*scale);
          ctx.scale(scale,scale);
          // 넓은 영역을 다시 합성하는 펄스와 스윕부터 덜어 낸다.
          for (const animation of animations) {
            const target = animation.effect?.target;
            if (target && stage.contains(target)) {
              animation.cancel();
              target.remove();
            }
          }
        }
        sample = now;
        frames = 0;
      }
      frame = requestAnimationFrame(tick);
      if (frames % 3 === 1 || !frames) report(fps,active);
    }
    frame = requestAnimationFrame(tick);
  }

  function play(m, {quiet = false, card = null} = {}) {
    if (quiet || m?.kind !== 'donation' || blocked()) return;
    const tier = highDonationTier(m.donationAmount);
    if (!tier) return;
    if (!current) start({tier,card});
    else if (!pending || tier >= pending.tier) pending = {tier,card};
  }
  return {
    play, stop,
    destroy() { disposed = true; stop(); },
    /** 재생 중이거나 기다리는 것 중 가장 높은 단계(없으면 0). */
    get tier() { return Math.max(current?.tier ?? 0, pending?.tier ?? 0); },
  };
}
