/* ============================================================
   JPH FX — shared canvas particle/VFX library for JPH games.
   Classic script (file:// safe, no modules/build). Load after
   jph-shell.js; call JPHFX.init() once, then spawn recipes:
     JPHFX.shards(rect, {colors, count})   // tile-destruction fragments
     JPHFX.sparkle(x, y, opts)             // 4-point stars (lighter)
     JPHFX.ring(x, y, opts)                // shockwave stroke
     JPHFX.burst(x, y, opts)               // generic spark burst
     JPHFX.fly(x, y, targetEl, opts)       // star motes fly to a HUD target
     JPHFX.scoreFly(origins, targetEl, opts) // star motes from cleared cells to SCORE
     JPHFX.confetti(opts)                  // win celebration
     JPHFX.celebrate(el, opts)             // star bursts around an element
     JPHFX.destroy()
   Design (design_doc_v2.md §5): one fixed full-viewport canvas,
   pooled particles (max 350 alive), rAF on demand only, DPR cap 2,
   zero particles under prefers-reduced-motion. Fire-and-forget:
   callers never await FX.
   ============================================================ */
(function () {
  'use strict';

  var MAX_PARTICLES = 350;
  var canvas = null;
  var ctx = null;
  var rafId = 0;
  var lastTs = 0;
  var viewW = 0;
  var viewH = 0;

  function reducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (e) { return false; }
  }
  function enabled() { return !!canvas && !reducedMotion(); }
  function rand(a, b) { return a + Math.random() * (b - a); }
  function pick(arr) { return arr[Math.floor(Math.random() * arr.length)] || '#ffd76a'; }

  /* ---------- particle pool ---------- */
  var pool = [];
  for (var i = 0; i < MAX_PARTICLES; i++) {
    pool.push({
      alive: false, type: '', x: 0, y: 0, vx: 0, vy: 0, rot: 0, vr: 0,
      size: 4, life: 0, maxLife: 1, color: '#ffd76a', grav: 0, drag: 0, delay: 0,
      r0: 0, r1: 0, x2: 0, y2: 0, // ring radii / beam end
      // fly (bezier coin) fields
      sx: 0, sy: 0, cx: 0, cy: 0, tx: 0, ty: 0, t: 0, dur: 0.55, group: null
    });
  }
  function spawn() {
    for (var i = 0; i < pool.length; i++) if (!pool[i].alive) { pool[i].alive = true; return pool[i]; }
    return null; // budget exhausted: drop the particle, never block the game
  }
  function aliveCount() {
    var n = 0;
    for (var i = 0; i < pool.length; i++) if (pool[i].alive) n++;
    return n;
  }

  /* ---------- canvas lifecycle ---------- */
  function resize() {
    if (!canvas) return;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    viewW = window.innerWidth; viewH = window.innerHeight;
    canvas.width = Math.round(viewW * dpr);
    canvas.height = Math.round(viewH * dpr);
    canvas.style.width = viewW + 'px';
    canvas.style.height = viewH + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function init() {
    if (canvas) { resize(); return canvas; }
    canvas = document.createElement('canvas');
    canvas.id = 'jph-fx-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.position = 'fixed';
    canvas.style.inset = '0';
    canvas.style.pointerEvents = 'none';
    canvas.style.zIndex = '90'; // above boards/overlays, below shell flights (1000)
    document.body.appendChild(canvas);
    ctx = canvas.getContext('2d');
    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', resize);
    return canvas;
  }
  function destroy() {
    stopLoop();
    if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
    canvas = null; ctx = null;
    pool.forEach(function (p) { p.alive = false; p.group = null; });
  }
  function onResize() { resize(); }

  /* ---------- main loop ---------- */
  function startLoop() {
    if (rafId || !canvas) return;
    lastTs = 0;
    rafId = window.requestAnimationFrame(step);
  }
  function stopLoop() {
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = 0;
  }
  function step(ts) {
    rafId = 0;
    if (!canvas || !ctx) return;
    var dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;
    ctx.clearRect(0, 0, viewW, viewH);

    processEmitters(ts);
    var anyAlive = emitters.length > 0;
    for (var i = 0; i < pool.length; i++) {
      var p = pool[i];
      if (!p.alive) continue;
      anyAlive = true;
      if (p.delay > 0) { p.delay -= dt; continue; }
      p.life -= dt;
      if (p.life <= 0 && p.type !== 'fly') {
        p.alive = false;
        continue;
      }
      update(p, dt);
      draw(p);
    }
    if (anyAlive) rafId = window.requestAnimationFrame(step);
    else { ctx.clearRect(0, 0, viewW, viewH); lastTs = 0; }
  }
  function update(p, dt) {
    var fadeDrag = Math.max(0, 1 - p.drag * dt);
    if (p.type === 'fly') {
      p.t += dt / p.dur;
      if (p.t >= 1) {
        p.alive = false;
        if (p.group) {
          p.group.remaining--;
          if (p.group.remaining <= 0 && typeof p.group.onDone === 'function') {
            try { p.group.onDone(); } catch (e) {}
          }
          p.group = null;
        }
        return;
      }
      var t = p.t, u = 1 - t;
      p.x = u * u * p.sx + 2 * u * t * p.cx + t * t * p.tx;
      p.y = u * u * p.sy + 2 * u * t * p.cy + t * t * p.ty;
      p.rot += dt * 10;
      return;
    }
    p.vy += p.grav * dt;
    p.vx *= fadeDrag; p.vy *= (p.type === 'confetti' ? Math.max(0, 1 - 0.6 * dt) : fadeDrag);
    if (p.type === 'confetti') {
      p.x += p.vx * dt + Math.sin((p.maxLife - p.life) * 9 + p.size) * 34 * dt;
    } else {
      p.x += p.vx * dt;
    }
    p.y += p.vy * dt;
    p.rot += p.vr * dt;
  }
  function fade(p) {
    var f = p.type === 'fly' ? 1 : Math.max(0, Math.min(1, p.life / (p.maxLife * 0.45)));
    return f;
  }
  function star4Path(x, y, r, rot) {
    ctx.beginPath();
    for (var k = 0; k < 8; k++) {
      var ang = rot + (k * Math.PI) / 4;
      var rad = k % 2 === 0 ? r : r * 0.32;
      var px = x + Math.cos(ang) * rad, py = y + Math.sin(ang) * rad;
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }
  function draw(p) {
    var a = fade(p);
    ctx.save();
    ctx.globalAlpha = a;
    if (p.type === 'shard') {
      ctx.translate(p.x, p.y); ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.moveTo(-p.size, -p.size * 0.6);
      ctx.lineTo(p.size, -p.size * 0.3);
      ctx.lineTo(p.size * 0.4, p.size);
      ctx.lineTo(-p.size * 0.7, p.size * 0.5);
      ctx.closePath(); ctx.fill();
    } else if (p.type === 'spark') {
      ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = p.color;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2); ctx.fill();
    } else if (p.type === 'star') {
      ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = p.color;
      star4Path(p.x, p.y, p.size * (0.7 + 0.3 * Math.sin(p.life * 18)), p.rot);
      ctx.fill();
    } else if (p.type === 'ring') {
      var t = 1 - (p.life / p.maxLife);
      var r = p.r0 + (p.r1 - p.r0) * (1 - Math.pow(1 - t, 2));
      ctx.strokeStyle = p.color;
      ctx.lineWidth = Math.max(1, p.size * (1 - t));
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.stroke();
    } else if (p.type === 'puff') {
      var grow = 1 + (1 - p.life / p.maxLife) * 1.6;
      ctx.fillStyle = p.color;
      ctx.globalAlpha = a * 0.5;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.size * grow, 0, Math.PI * 2); ctx.fill();
    } else if (p.type === 'coin' || p.type === 'fly') {
      // Score motes: theme-tinted 4-point stars (no coin shapes).
      var pulse = 0.75 + 0.25 * Math.sin(p.rot * 2.2);
      ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = p.color;
      star4Path(p.x, p.y, p.size * 1.35 * pulse, p.rot);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath(); ctx.arc(p.x, p.y, p.size * 0.28, 0, Math.PI * 2); ctx.fill();
    } else if (p.type === 'flash') {
      var prog = 1 - (p.life / p.maxLife);
      var fr = p.size * (0.35 + 0.65 * prog);
      ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = p.color;
      ctx.globalAlpha = a * 0.9;
      ctx.beginPath();
      for (var k2 = 0; k2 < 16; k2++) {
        var ang2 = p.rot + (k2 * Math.PI) / 8;
        var rad2 = k2 % 2 === 0 ? fr : fr * 0.42;
        var fx2 = p.x + Math.cos(ang2) * rad2, fy2 = p.y + Math.sin(ang2) * rad2;
        if (k2 === 0) ctx.moveTo(fx2, fy2); else ctx.lineTo(fx2, fy2);
      }
      ctx.closePath(); ctx.fill();
    } else if (p.type === 'beam') {
      var bprog = 1 - (p.life / p.maxLife);
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = p.color;
      ctx.lineCap = 'round';
      ctx.globalAlpha = a * 0.35;
      ctx.lineWidth = p.size * 2.4 * (1 - bprog * 0.5);
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x2, p.y2); ctx.stroke();
      ctx.globalAlpha = a;
      ctx.lineWidth = Math.max(1, p.size * (1 - bprog * 0.5));
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x2, p.y2); ctx.stroke();
    } else if (p.type === 'confetti') {
      ctx.translate(p.x, p.y); ctx.rotate(p.rot);
      ctx.scale(1, 0.35 + 0.65 * Math.abs(Math.sin(p.life * 7 + p.size)));
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size, -p.size * 0.55, p.size * 2, p.size * 1.1);
    }
    ctx.restore();
  }

  /* ---------- recipes ---------- */
  function base(x, y, type, color) {
    var p = spawn();
    if (!p) return null;
    p.type = type; p.x = x; p.y = y; p.color = color;
    p.vx = 0; p.vy = 0; p.rot = rand(0, Math.PI * 2); p.vr = 0;
    p.grav = 0; p.drag = 0; p.group = null; p.t = 0; p.delay = 0;
    return p;
  }
  function applyDelay(p, opts) {
    if (p && opts) p.delay = Math.max(0, (opts.delay || 0) + (opts.stagger ? rand(0, opts.stagger) : 0));
  }

  /* Trail emitters: sample a moving element's rect each frame while active. */
  var emitters = [];
  function processEmitters(ts) {
    for (var i = emitters.length - 1; i >= 0; i--) {
      var e = emitters[i];
      if (ts > e.until || !e.el || !e.el.isConnected) { emitters.splice(i, 1); continue; }
      var r = e.el.getBoundingClientRect();
      if (!r.width) continue;
      var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      for (var k = 0; k < 2; k++) {
        var p = base(cx + rand(-r.width * 0.3, r.width * 0.3), cy + rand(-r.height * 0.3, r.height * 0.3), 'star', pick(e.colors));
        if (!p) break;
        p.vx = rand(-30, 30); p.vy = rand(-20, 50); p.drag = 2.4;
        p.size = rand(4, 8); p.maxLife = p.life = rand(0.25, 0.45);
      }
    }
  }

  // Tile-destruction fragments: fly ~1 cell, fall with weight (RM recipe).
  function shards(rect, opts) {
    if (!enabled()) return;
    opts = opts || {};
    var colors = opts.colors && opts.colors.length ? opts.colors : ['#ffd76a', '#f0a91e', '#fff3d6'];
    var count = Math.max(1, Math.round(opts.count || 10));
    var cx, cy, spread;
    if (rect && typeof rect.left === 'number') {
      cx = rect.left + rect.width / 2; cy = rect.top + rect.height / 2;
      spread = Math.max(24, rect.width * 1.15);
    } else if (rect && typeof rect.x === 'number') {
      cx = rect.x; cy = rect.y; spread = opts.spread || 46;
    } else return;
    for (var i = 0; i < count; i++) {
      var p = base(cx + rand(-spread * 0.25, spread * 0.25), cy + rand(-spread * 0.25, spread * 0.25), 'shard', pick(colors));
      if (!p) break;
      var ang = rand(0, Math.PI * 2), spd = rand(spread * 0.5, spread * 1.6);
      p.vx = Math.cos(ang) * spd; p.vy = Math.sin(ang) * spd - spread * 0.55;
      p.grav = 900; p.drag = 1.4; p.vr = rand(-9, 9);
      p.size = rand(3.5, 8);
      p.maxLife = p.life = rand(0.45, 0.8);
      applyDelay(p, opts);
    }
    startLoop();
  }

  function sparkle(x, y, opts) {
    if (!enabled()) return;
    opts = opts || {};
    var colors = opts.colors && opts.colors.length ? opts.colors : ['#fff6d8', '#ffd76a'];
    var count = Math.max(1, Math.round(opts.count || 6));
    for (var i = 0; i < count; i++) {
      var p = base(x + rand(-16, 16), y + rand(-14, 14), 'star', pick(colors));
      if (!p) break;
      p.vx = rand(-45, 45); p.vy = rand(-70, -10);
      p.grav = 60; p.drag = 1.2; p.vr = rand(-3, 3);
      p.size = rand(5, 11);
      p.maxLife = p.life = rand(0.35, 0.65);
      applyDelay(p, opts);
    }
    startLoop();
  }

  function burst(x, y, opts) {
    if (!enabled()) return;
    opts = opts || {};
    var colors = opts.colors && opts.colors.length ? opts.colors : ['#ffd76a', '#ffffff'];
    var count = Math.max(1, Math.round(opts.count || 12));
    for (var i = 0; i < count; i++) {
      var p = base(x, y, 'spark', pick(colors));
      if (!p) break;
      var ang = rand(0, Math.PI * 2), spd = rand(50, 210);
      p.vx = Math.cos(ang) * spd; p.vy = Math.sin(ang) * spd;
      p.grav = 260; p.drag = 2.2;
      p.size = rand(1.6, 3.6);
      p.maxLife = p.life = rand(0.3, 0.6);
      applyDelay(p, opts);
    }
    startLoop();
  }

  function ring(x, y, opts) {
    if (!enabled()) return;
    opts = opts || {};
    var p = base(x, y, 'ring', opts.color || '#ffd76a');
    if (!p) return;
    p.r0 = opts.r0 != null ? opts.r0 : 6;
    p.r1 = opts.r1 != null ? opts.r1 : 44;
    p.size = opts.width || 5;
    p.maxLife = p.life = opts.life || 0.45;
    startLoop();
  }

  function puff(x, y, opts) {
    if (!enabled()) return;
    opts = opts || {};
    var count = Math.max(1, Math.round(opts.count || 6));
    for (var i = 0; i < count; i++) {
      var p = base(x + rand(-12, 12), y + rand(-8, 10), 'puff', opts.color || '#9a8fc0');
      if (!p) break;
      p.vx = rand(-40, 40); p.vy = rand(-35, 5);
      p.grav = -30; p.drag = 2;
      p.size = rand(5, 10);
      p.maxLife = p.life = rand(0.4, 0.7);
    }
    startLoop();
  }

  // Star motes arc from (x,y) into targetEl's centre (RM resource-fly lesson).
  function fly(x, y, targetEl, opts) {
    if (!enabled()) return;
    opts = opts || {};
    var tx, ty;
    if (targetEl && typeof targetEl.getBoundingClientRect === 'function') {
      var r = targetEl.getBoundingClientRect();
      tx = r.left + r.width / 2; ty = r.top + r.height / 2;
    } else if (targetEl && typeof targetEl.x === 'number') {
      tx = targetEl.x; ty = targetEl.y;
    } else return;
    var colors = opts.colors && opts.colors.length ? opts.colors : ['#ffd76a', '#fff3d6', '#f2b52e'];
    var count = Math.max(1, Math.round(opts.count || 5));
    var group = { remaining: 0, onDone: opts.onDone || null };
    for (var i = 0; i < count; i++) {
      var p = base(x + rand(-8, 8), y + rand(-8, 8), 'fly', pick(colors));
      if (!p) break;
      p.sx = p.x; p.sy = p.y; p.tx = tx; p.ty = ty;
      p.cx = (p.sx + tx) / 2 + rand(-30, 30);
      p.cy = Math.min(p.sy, ty) - rand(50, 110); // arc upward
      p.t = 0;
      p.delay = i * (opts.stagger != null ? opts.stagger : 0.06);
      p.dur = opts.duration || 0.55;
      p.size = opts.size || 7;
      p.life = p.maxLife = 10; // fly ends by progress, not life
      p.group = group;
      group.remaining++;
    }
    startLoop();
  }

  // Score reward: star motes burst FROM each cleared cell and arc into the
  // score target. origins: array of {x,y} / {rect} / [x,y]; or a single
  // origin. Total motes capped (opts.count, default 12) and spread across
  // origins in wave order so every cleared cell visibly emits.
  function scoreFly(origins, targetEl, opts) {
    if (!enabled()) return;
    opts = opts || {};
    var pts = [];
    function addOrigin(o) {
      if (o == null) return;
      if (Array.isArray(o) && o.length >= 2) { pts.push({ x: o[0], y: o[1] }); return; }
      if (typeof o.x === 'number' && typeof o.y === 'number') { pts.push({ x: o.x, y: o.y }); return; }
      if (typeof o.left === 'number') { pts.push({ x: o.left + (o.width || 0) / 2, y: o.top + (o.height || 0) / 2 }); return; }
      if (o.rect && typeof o.rect.left === 'number') { pts.push({ x: o.rect.left + o.rect.width / 2, y: o.rect.top + o.rect.height / 2 }); }
    }
    if (Array.isArray(origins)) origins.forEach(addOrigin);
    else addOrigin(origins);
    if (!pts.length) return;
    var tx, ty;
    if (targetEl && typeof targetEl.getBoundingClientRect === 'function') {
      var tr = targetEl.getBoundingClientRect();
      tx = tr.left + tr.width / 2; ty = tr.top + tr.height / 2;
    } else if (targetEl && typeof targetEl.x === 'number') {
      tx = targetEl.x; ty = targetEl.y;
    } else return;
    var total = Math.max(1, Math.min(14, Math.round(opts.count || 12)));
    var per = Math.max(1, Math.min(3, Math.round(total / pts.length)));
    var colors = opts.colors && opts.colors.length ? opts.colors : ['#ffd76a', '#fff3d6', '#f2b52e'];
    var spawned = 0, group = { remaining: 0, onDone: opts.onDone || null };
    for (var i = 0; i < pts.length && spawned < total; i++) {
      for (var k = 0; k < per && spawned < total; k++) {
        var p = base(pts[i].x + rand(-8, 8), pts[i].y + rand(-8, 8), 'fly', pick(colors));
        if (!p) break;
        p.sx = p.x; p.sy = p.y; p.tx = tx; p.ty = ty;
        p.cx = (p.sx + tx) / 2 + rand(-30, 30);
        p.cy = Math.min(p.sy, ty) - rand(50, 110);
        p.t = 0;
        p.delay = spawned * 0.045;
        p.dur = opts.duration || 0.55;
        p.size = opts.size || 7;
        p.life = p.maxLife = 10;
        p.group = group;
        group.remaining++;
        spawned++;
      }
    }
    startLoop();
  }

  function confetti(opts) {
    if (!enabled()) return;
    opts = opts || {};
    var colors = opts.colors && opts.colors.length ? opts.colors :
      ['#e0324b', '#f0a91e', '#3565d8', '#58c93c', '#ffd76a', '#8b46c7'];
    var count = Math.min(140, Math.max(1, Math.round(opts.count || 90)));
    // Cannon presets: fire angled confetti from a bottom corner.
    var ox = opts.ox, oy = opts.oy, angle = opts.angleDeg, speed = null;
    if (opts.cannon === 'left') { ox = 6; oy = viewH * 0.92; angle = -52; }
    else if (opts.cannon === 'right') { ox = viewW - 6; oy = viewH * 0.92; angle = -128; }
    else if (opts.cannon === 'top') { ox = viewW / 2; oy = -8; angle = 90; }
    for (var i = 0; i < count; i++) {
      var p;
      if (angle != null) {
        var a = (angle + rand(-16, 16)) * Math.PI / 180;
        var spd = rand(280, 560);
        p = base(ox + rand(-6, 6), oy + rand(-6, 6), 'confetti', pick(colors));
        if (!p) break;
        p.vx = Math.cos(a) * spd; p.vy = Math.sin(a) * spd;
        p.grav = 620; p.drag = 0.4;
        p.maxLife = p.life = rand(1.0, 1.7);
      } else {
        p = base(rand(0, viewW), rand(-30, -6), 'confetti', pick(colors));
        if (!p) break;
        p.vx = rand(-25, 25); p.vy = rand(110, 240);
        p.maxLife = p.life = rand(1.1, 1.9);
      }
      p.vr = rand(-4, 4);
      p.size = rand(4, 8);
      applyDelay(p, opts);
    }
    startLoop();
  }

  // Big starburst flash (clear centroid, chain peaks).
  function flashStar(x, y, opts) {
    if (!enabled()) return;
    opts = opts || {};
    var p = base(x, y, 'flash', opts.color || '#fff3c4');
    if (!p) return;
    p.size = opts.size || 46;
    p.vr = rand(-1.5, 1.5);
    p.maxLife = p.life = opts.life || 0.38;
    applyDelay(p, opts);
    startLoop();
  }

  // Fading light beam between two points (line clears, upgrade links).
  function beam(x1, y1, x2, y2, opts) {
    if (!enabled()) return;
    opts = opts || {};
    var p = base(x1, y1, 'beam', opts.color || '#ffd76a');
    if (!p) return;
    p.x2 = x2; p.y2 = y2;
    p.size = opts.width || 5;
    p.maxLife = p.life = opts.life || 0.32;
    applyDelay(p, opts);
    startLoop();
  }

  // Spark trail following a moving element (flights, projectiles).
  function trailEl(el, opts) {
    if (!enabled() || !el) return;
    opts = opts || {};
    emitters.push({
      el: el,
      until: performance.now() + (opts.duration || 500),
      colors: opts.colors && opts.colors.length ? opts.colors : ['#ffd76a', '#fff6d8']
    });
    startLoop();
  }

  // Reward fountain: sparks + ring at source, star motes arc home to target.
  // (Name kept for compatibility; prefer scoreFly with cell origins.)
  function coinFountain(x, y, targetEl, opts) {
    if (!enabled()) return;
    opts = opts || {};
    burst(x, y, { count: 12, colors: opts.colors });
    ring(x, y, { color: '#ffd76a', r1: 38, width: 4 });
    scoreFly([{ x: x, y: y }], targetEl, { count: opts.count || 6, colors: opts.colors, onDone: opts.onDone });
  }

  function celebrate(el, opts) {
    if (!enabled() || !el || typeof el.getBoundingClientRect !== 'function') return;
    opts = opts || {};
    var r = el.getBoundingClientRect();
    var pts = [
      [r.left + 4, r.top + 4], [r.right - 4, r.top + 4],
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + 4, r.bottom - 4], [r.right - 4, r.bottom - 4]
    ];
    for (var i = 0; i < pts.length; i++) {
      sparkle(pts[i][0], pts[i][1], { count: opts.perPoint || 5, colors: opts.colors });
      burst(pts[i][0], pts[i][1], { count: 6, colors: opts.colors });
    }
  }

  window.JPHFX = {
    init: init,
    destroy: destroy,
    shards: shards,
    sparkle: sparkle,
    burst: burst,
    ring: ring,
    puff: puff,
    fly: fly,
    scoreFly: scoreFly,
    confetti: confetti,
    flashStar: flashStar,
    beam: beam,
    trailEl: trailEl,
    coinFountain: coinFountain,
    celebrate: celebrate,
    alive: aliveCount,
    _resize: onResize
  };
})();
