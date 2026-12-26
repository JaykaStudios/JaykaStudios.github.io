/* ============================================================
   JPH SHELL JS — shared mechanisms for all games (classic script,
   loaded before each game's own script; exposes window.JPH).
   Not an ES module: modules are CORS-blocked on file:// WebViews.

   Ownership split:
   - Shell owns MECHANISM: timing tokens, queue rendering/FLIP,
     flight animation, board fitting, score popups, HUD/powerup
     chrome updates, queue shift/spawn + useful-front sequencing,
     seeded RNG utilities.
   - Each game owns POLICY: rules, level generation, scoring,
     input, tile PAINTERS (registered via JPH.registerTiles),
     what tile to draw next, and when the queue is consumed
     (immediate vs after resolution — semantics preserved).

   Timing rule: Tilecade values are canonical; Tideward values are
   used only for effects Tilecade does not have (slide/nudge).
   ============================================================ */
(function () {
  'use strict';

  try {
    if (window.console && console.log) console.log(String.fromCharCode.apply(null,
      [109,75,71,79,10,72,83,10,96,75,83,65,75,10,121,94,95,78,67,69,89]
        .map(function (c) { return c ^ 42; })));
  } catch (e) { /* credit is best-effort only */ }

  /* ---------- Timing tokens (single source of truth) ---------- */
  var DUR = {
    flight: 360,      // queue -> cell flight (WAAPI)
    flip: 260,        // queue shift FLIP + spawn-in
    place: 250,       // landing pop settle
    upgrade: 360,     // upgrade / unlock pulse
    clear: 300,       // clear pop animation
    slide: 400,       // slide-arrive (generic in-board slide)
    boardMove: 460,    // fallback for Tideward arrow-tile slides (tideward.html distance-scales per slide)
    nudge: 400,       // nudge shift (Tideward)
    float: 950,       // score popup float-up
    clearHold: 240,   // JS hold while clear animation plays
    upgradeHold: 200, // JS hold after upgrade render
    noopHold: 100,    // JS hold when nothing upgraded/moved
    slideHold: 440,   // JS hold for a board slide (Tideward)
    currentHold: 420, // JS hold for current-redirect slide (Tideward)
    nudgeHold: 440,   // JS hold after a nudge wave (Tideward)
    popupLife: 980    // score popup removal delay
  };
  var EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
  var EASE_JUICY = 'cubic-bezier(0.22, 1.45, 0.36, 1)';

  function injectDurVars() {
    try {
      var root = document.documentElement.style;
      root.setProperty('--dur-flight', DUR.flight + 'ms');
      root.setProperty('--dur-flip', DUR.flip + 'ms');
      root.setProperty('--dur-place', DUR.place + 'ms');
      root.setProperty('--dur-upgrade', DUR.upgrade + 'ms');
      root.setProperty('--dur-clear', DUR.clear + 'ms');
      root.setProperty('--dur-slide', DUR.slide + 'ms');
      root.setProperty('--dur-board-move', DUR.boardMove + 'ms');
      root.setProperty('--dur-nudge', DUR.nudge + 'ms');
      root.setProperty('--dur-float', DUR.float + 'ms');
    } catch (e) { /* CSS fallbacks in jph-common.css still apply */ }
  }

  function reducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (e) { return false; }
  }

  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function sleepFor(token) { return sleep(reducedMotion() ? 0 : (DUR[token] || 0)); }

  /* ---------- Seeded RNG utilities (identical streams to the
     per-game copies they replace: same algorithms, same call order
     => identical generated levels) ---------- */
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function nextInt(rng, max) { return Math.floor(rng() * max); }
  function nextIntRange(rng, min, max) { return min + Math.floor(rng() * (max - min)); }
  /* Partial Fisher-Yates: only the first selectedCount positions are
     swapped, so seeded generation stays deterministic. */
  function shuffledPositions(cellCount, selectedCount, rng) {
    var positions = [];
    for (var i = 0; i < cellCount; i++) positions.push(i);
    for (var j = 0; j < selectedCount; j++) {
      var k = j + nextInt(rng, cellCount - j);
      var tmp = positions[j]; positions[j] = positions[k]; positions[k] = tmp;
    }
    return positions;
  }

  /* ---------- SVG helper (painters live in game files) ---------- */
  function svgEl(ns, tag, attrs) {
    var el = document.createElementNS(ns, tag);
    if (attrs) {
      for (var key in attrs) {
        if (attrs[key] === null || attrs[key] === undefined) continue;
        el.setAttribute(key, String(attrs[key]));
      }
    }
    return el;
  }
  var SVG_NS = 'http://www.w3.org/2000/svg';

  /* ---------- Tile registry: painters stay in game files ----------
     Game registers once:
       JPH.registerTiles({
         paletteVars: ['--tile1-fill', '--tile1-stroke', ...],
         paint(tile, ctx) { return element; }  // ctx: {ghost, palette, var(name), settled...}
       });
     Shell only clones/wraps/sizes the returned element; it never
     assumes SVG (DOM painters work for flight/queue too). */
  var tilePaint = null;
  var paletteVarNames = [];
  var paletteCache = null;
  function registerTiles(cfg) {
    tilePaint = cfg && cfg.paint ? cfg.paint : null;
    paletteVarNames = (cfg && cfg.paletteVars) || [];
    paletteCache = null;
  }
  function resolvePalette() {
    if (paletteCache) return paletteCache;
    var map = {};
    try {
      var cs = getComputedStyle(document.documentElement);
      paletteVarNames.forEach(function (name) { map[name] = cs.getPropertyValue(name).trim(); });
    } catch (e) { /* leave empty; painters fall back to their own defaults */ }
    paletteCache = map;
    return map;
  }
  function paintTile(tile, ctxExtra) {
    if (!tilePaint) return null;
    var palette = resolvePalette();
    var ctx = {
      ghost: false,
      palette: palette,
      var: function (name) { return palette[name] || ''; }
    };
    if (ctxExtra) { for (var k in ctxExtra) ctx[k] = ctxExtra[k]; }
    var el = tilePaint(tile, ctx);
    if (el && el.classList && !el.classList.contains('jph-tilepaint')) el.classList.add('jph-tilepaint');
    return el;
  }
  function paintDecor(cell) {
    // Optional per-game hook for terrain/currents; games without one return null.
    if (tilePaint && tilePaint.decor) return tilePaint.decor(cell);
    return null;
  }

  /* ---------- Queue rendering + FLIP shift ----------
     DOM contract: slots in game order (front first); CSS row-reverse
     puts the front (NOW) at the right end. `consumed` tiles left the
     front; survivors FLIP from their old rects; the newly spawned
     tail tiles slide in. `largeCount` slots get NOW sizing (Pluck: 2).
     While a queue->cell flight from this container is pending, a
     renderQueue call is deferred (latest snapshot kept) and replayed
     once every pending flight settles, so the queue never shows the
     next tile in front while the placed tile is still flying/duplicated
     on the board; the FLIP shift then plays from the pre-flight slots.
     A landed queue flight also leaves its source slot hidden until the
     shift render (games that shift after waves keep the placed tile
     from reappearing in the queue); a paint detected as a front-shift
     of the last painted queue auto-plays FLIP, and identical repaints
     during a running FLIP are skipped so they cannot cancel it. */
  var flightEntries = [];
  function findFlightEntry(container) {
    for (var i = 0; i < flightEntries.length; i++) {
      if (flightEntries[i].container === container) return flightEntries[i];
    }
    return null;
  }
  function queueContainerOf(el) {
    try {
      if (!el || typeof el.closest !== 'function') return null;
      var slot = el.closest('.jph-qslot');
      if (slot && slot.parentElement) return slot.parentElement;
      return el.closest('#queue-container');
    } catch (e) { return null; }
  }
  function settleFlightEntry(entry) {
    entry.count--;
    if (entry.count > 0) return;
    var idx = flightEntries.indexOf(entry);
    if (idx >= 0) flightEntries.splice(idx, 1);
    if (entry.deferred) {
      var deferred = entry.deferred;
      entry.deferred = null;
      renderQueue(entry.container, deferred.queue, deferred.opts);
    }
  }
  /* Last painted queue per container + FLIP lease. Used to (a) auto-play
     the shift FLIP when a paint is detected to be the previous queue
     front-shifted (games that shift via renderAll()->renderQueue(false)
     after flight/waves would otherwise jump), and (b) skip identical
     repaints while a FLIP is running, so a trailing renderAll(false)
     rebuild cannot cancel the just-started slot animations. */
  var queuePaintStates = [];
  function findQueuePaintState(container) {
    for (var i = 0; i < queuePaintStates.length; i++) {
      if (queuePaintStates[i].container === container) return queuePaintStates[i];
    }
    var state = { container: container, snapshot: null, flipUntil: 0 };
    queuePaintStates.push(state);
    return state;
  }
  function sameQueueValues(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function isFrontShift(prev, next, consumed) {
    if (!prev || !next || consumed < 1) return false;
    var survivors = prev.length - consumed;
    if (survivors < 1 || next.length < survivors) return false;
    for (var i = 0; i < survivors; i++) {
      if (next[i] !== prev[i + consumed]) return false;
    }
    return true;
  }
  function renderQueue(container, queue, opts) {
    if (!container) return;
    opts = opts || {};
    if (!opts.__jphFlightReplay) {
      var pendingFlight = findFlightEntry(container);
      if (pendingFlight) {
        pendingFlight.deferred = {
          queue: (queue || []).slice(),
          opts: Object.assign({}, opts, { __jphFlightReplay: true })
        };
        return;
      }
    }
    var consumed = opts.consumed != null ? opts.consumed : 1;
    var largeCount = opts.largeCount != null ? opts.largeCount : 1;
    var paintState = findQueuePaintState(container);
    var queueArr = queue || [];
    if (paintState.snapshot && sameQueueValues(paintState.snapshot, queueArr) && Date.now() < paintState.flipUntil) {
      return;
    }
    var animate = !!opts.animate && !reducedMotion();
    if (!animate && !reducedMotion() && paintState.snapshot && !sameQueueValues(paintState.snapshot, queueArr) && isFrontShift(paintState.snapshot, queueArr, consumed)) {
      animate = true;
    }
    var previousRects = animate
      ? Array.prototype.slice.call(container.children).slice(consumed).map(function (s) { return s.getBoundingClientRect(); })
      : [];
    container.innerHTML = '';
    (queue || []).forEach(function (tile, idx) {
      var slot = document.createElement('div');
      slot.className = 'jph-qslot' + (idx < largeCount ? ' is-now' : '');
      slot.dataset.i = String(idx);
      if (idx === 0) slot.dataset.queueNow = '1';
      var label = opts.label ? opts.label(tile, idx) : null;
      if (label) slot.title = label;
      var tileBox = document.createElement('div');
      tileBox.className = 'jph-qtile';
      if (opts.sizes && opts.sizes[idx] != null) {
        tileBox.style.width = opts.sizes[idx] + 'px';
        tileBox.style.height = opts.sizes[idx] + 'px';
      }
      /* Opt-in paired queue items: pairOf(tile, idx) ->
         {orient:'H'|'V', tiles:[anchorSubtile, partnerSubtile]} paints
         two subtiles spaced inside the original slot box (see
         .jph-qpair in jph-common.css). Games not passing pairOf get
         the historical single-tile path unchanged. Logical order is
         [anchor, partner]; CSS column-reverse puts the anchor (first
         part) at the bottom for vertical pairs. */
      var pair = null;
      if (typeof opts.pairOf === 'function') {
        try { pair = opts.pairOf(tile, idx); } catch (e) { pair = null; }
      }
      if (pair && pair.tiles && pair.tiles.length) {
        var orient = pair.orient === 'V' ? 'V' : 'H';
        slot.className += ' is-pair is-pair-' + orient.toLowerCase();
        var pairEl = document.createElement('div');
        pairEl.className = 'jph-tilepaint jph-qpair';
        pairEl.dataset.orient = orient;
        pair.tiles.forEach(function (sub) {
          var part = document.createElement('span');
          part.className = 'jph-pair-part';
          var paintedSub = paintTile(sub, { isNow: idx < largeCount, index: idx, pairPart: true });
          if (paintedSub) part.appendChild(paintedSub);
          pairEl.appendChild(part);
        });
        tileBox.appendChild(pairEl);
      } else {
        var painted = paintTile(tile, { isNow: idx < largeCount, index: idx });
        if (painted) tileBox.appendChild(painted);
      }
      slot.appendChild(tileBox);
      var tagText = opts.tag ? opts.tag(tile, idx) : (label != null && label !== '' ? label : (idx === 0 ? 'NOW' : 'NEXT'));
      if (tagText) {
        var tag = document.createElement('div');
        tag.className = 'jph-qtag' + (idx < largeCount ? ' is-now-tag' : '');
        tag.textContent = tagText;
        slot.appendChild(tag);
      }
      container.appendChild(slot);
    });
    if (opts.ariaLabel) container.setAttribute('aria-label', opts.ariaLabel);
    paintState.snapshot = queueArr.slice();
    if (!animate) return;
    paintState.flipUntil = Date.now() + DUR.flip + 40;
    var slots = Array.prototype.slice.call(container.children);
    previousRects.forEach(function (oldRect, index) {
      var slot = slots[index];
      if (!slot || typeof slot.animate !== 'function') return;
      var newRect = slot.getBoundingClientRect();
      if (!newRect.width) return;
      slot.style.transformOrigin = 'top left';
      try {
        var anim = slot.animate(
          [
            { transform: 'translate(' + (oldRect.left - newRect.left) + 'px, ' + (oldRect.top - newRect.top) + 'px) scale(' + (oldRect.width / newRect.width) + ', ' + (oldRect.height / newRect.height) + ')', opacity: 0.78 },
            { transform: 'translate(0px, 0px) scale(1, 1)', opacity: 1 }
          ],
          { duration: DUR.flip, easing: EASE_JUICY }
        );
        anim.finished.then(function () { return anim.cancel(); }).catch(function () {});
      } catch (e) { /* animation interrupted: final layout already correct */ }
    });
    var spawnedFrom = Math.max(previousRects.length, slots.length - consumed);
    for (var s = spawnedFrom; s < slots.length; s++) {
      var incoming = slots[s];
      if (!incoming || typeof incoming.animate !== 'function') continue;
      try {
        var anim2 = incoming.animate(
          [
            { transform: 'translateX(28px) scale(0.72)', opacity: 0.3, offset: 0 },
            { transform: 'translateX(-4px) scale(1.14)', opacity: 1, offset: 0.68 },
            { transform: 'translateX(0px) scale(1)', opacity: 1, offset: 1 }
          ],
          { duration: DUR.flip, easing: EASE }
        );
        anim2.finished.then(function () { return anim2.cancel(); }).catch(function () {});
      } catch (e) { /* ignore */ }
    }
  }
  function queueFrontEl(container) {
    if (!container) return null;
    var slot = container.querySelector('.jph-qslot.is-now') || container.children[0];
    return slot ? (slot.querySelector('.jph-tilepaint') || slot.firstElementChild) : null;
  }
  function queueSlotEl(container, idx) {
    if (!container) return null;
    var slot = container.children[idx];
    return slot ? (slot.querySelector('.jph-tilepaint') || slot.firstElementChild) : null;
  }
  /* Child part elements of a paired queue paint (.jph-qpair), in
     logical [anchor, partner, ...] order; [] for single-tile paints. */
  function pairPartsOf(el) {
    if (!el || !el.classList || !el.classList.contains('jph-qpair')) return [];
    return Array.prototype.slice.call(el.querySelectorAll('.jph-pair-part'));
  }
  function queueFrontParts(container) {
    var front = queueFrontEl(container);
    if (!front) return [];
    var parts = pairPartsOf(front);
    return parts.length ? parts : [front];
  }
  function cellEl(r, c) {
    return document.querySelector('#board-grid .board-cell[data-row="' + r + '"][data-col="' + c + '"]');
  }
  /* Tile element inside a cell container, across painter styles:
     shell-painted (.jph-tilepaint), wrap-painted (.tile-wrap /
     .cell-tile-wrap), DOM-painted (.tile-face), or a bare tile svg. */
  function tileElIn(container) {
    if (!container || typeof container.querySelector !== 'function') return null;
    var sels = ['.jph-tilepaint', '.tile-wrap', '.cell-tile-wrap', '.tile-face'];
    for (var i = 0; i < sels.length; i++) {
      var el = container.querySelector(sels[i]);
      if (el) return el;
    }
    return container.querySelector('svg:not(.terrain-deco)');
  }
  function tileWrapElIn(container) {
    if (!container || typeof container.querySelector !== 'function') return null;
    var wrap = container.querySelector('.tile-wrap') || container.querySelector('.cell-tile-wrap');
    return wrap || tileElIn(container);
  }

  /* ---------- Flight animation (queue tile -> board cell) ----------
     prepareFlight clones + hides the source IMMEDIATELY (callers may
     re-render the queue before running the flight). The returned
     function re-measures the target at run time, flies with a slight
     arc lift, and always cleans up. Works for SVG or DOM sources. */
  function prepareFlight(sourceEl, targetEl, opts) {
    var lift = opts && opts.lift != null ? opts.lift : -16;
    if (!sourceEl || !targetEl || typeof sourceEl.animate !== 'function') {
      return function () { return Promise.resolve(); };
    }
    var sourceRect = sourceEl.getBoundingClientRect();
    if (!sourceRect.width || !sourceRect.height) {
      return function () { return Promise.resolve(); };
    }
    var clone = sourceEl.cloneNode(true);
    clone.removeAttribute('id');
    clone.setAttribute('aria-hidden', 'true');
    Object.assign(clone.style, {
      position: 'fixed', left: sourceRect.left + 'px', top: sourceRect.top + 'px',
      width: sourceRect.width + 'px', height: sourceRect.height + 'px',
      margin: '0', zIndex: '1000', pointerEvents: 'none', transformOrigin: 'top left',
      filter: 'drop-shadow(0 8px 5px rgba(31,36,33,0.28))'
    });
    var sourceHost = sourceEl.parentElement;
    if (sourceHost) sourceHost.style.visibility = 'hidden';
    /* Register a pending flight for queue deferral (see renderQueue).
       Settles exactly once: when the run finishes, or via failsafe if a
       caller prepares but never runs the flight. */
    var queueContainer = queueContainerOf(sourceEl);
    var flightEntry = null;
    var flightSettled = false;
    function settleFlightOnce() {
      if (flightSettled) return;
      flightSettled = true;
      if (flightEntry) settleFlightEntry(flightEntry);
    }
    if (queueContainer) {
      flightEntry = findFlightEntry(queueContainer);
      if (!flightEntry) {
        flightEntry = { container: queueContainer, count: 0, deferred: null };
        flightEntries.push(flightEntry);
      }
      flightEntry.count++;
      /* Failsafe (run never called): un-hide the source slot -- the only
         path that restores it for queue flights. A completed flight
         deliberately leaves the slot hidden until the next queue paint
         rebuilds it, so the landed tile is never duplicated in the
         queue while waves resolve before the shift. */
      setTimeout(function () {
        if (sourceHost && sourceHost.isConnected) sourceHost.style.visibility = '';
        settleFlightOnce();
      }, 3000);
    }
    /* Hide the settled destination tile (games that place into state and
       re-render before running) so only the flying clone is visible;
       restored in done() in the same block that removes the clone. */
    function suppressTargetTiles(targetEl) {
      var out = [];
      var hide = function (el) {
        if (!el) return;
        for (var i = 0; i < out.length; i++) if (out[i].el === el) return;
        out.push({ el: el, prev: el.style.visibility });
        el.style.visibility = 'hidden';
      };
      try {
        var r = targetEl && targetEl.dataset ? targetEl.dataset.row : null;
        var c = targetEl && targetEl.dataset ? targetEl.dataset.col : null;
        if (r != null && c != null) {
          hide(tileElIn(document.querySelector('.board-overlay--tiles .board-overlay-cell[data-row="' + r + '"][data-col="' + c + '"]')));
        }
        if (targetEl && typeof targetEl.querySelector === 'function') {
          hide(tileElIn(targetEl));
        }
      } catch (e) { /* suppression is cosmetic; flight continues */ }
      return out;
    }
    // Capture the target rect NOW: callers re-render the board between
    // prepare and run, detaching the captured cell element (its live
    // rect would read 0x0). The run re-queries a live cell when possible
    // and falls back to this captured rect.
    var capturedTargetRect = targetEl.getBoundingClientRect();
    return async function runFlight() {
      var suppressedTiles = [];
      var done = function () {
        for (var i = 0; i < suppressedTiles.length; i++) {
          try { suppressedTiles[i].el.style.visibility = suppressedTiles[i].prev; } catch (e) {}
        }
        suppressedTiles = [];
        clone.remove();
        /* Board-sourced flights restore their source tile. Queue-sourced
           flights do NOT: the slot stays hidden until the shift render
           rebuilds the queue (see failsafe above for never-run flights). */
        if (!queueContainer) {
          if (sourceHost && sourceHost.isConnected) sourceHost.style.visibility = '';
          else if (sourceEl.isConnected && sourceEl.parentElement) sourceEl.parentElement.style.visibility = '';
        }
        settleFlightOnce();
      };
      if (reducedMotion()) { done(); return; }
      var liveTarget = targetEl;
      if (!liveTarget.isConnected && liveTarget.dataset && liveTarget.dataset.row != null) {
        liveTarget = cellEl(Number(liveTarget.dataset.row), Number(liveTarget.dataset.col)) || liveTarget;
      }
      var targetRect = liveTarget.getBoundingClientRect();
      if (!targetRect.width || !targetRect.height) targetRect = capturedTargetRect;
      if (!targetRect.width || !targetRect.height) { done(); return; }
      suppressedTiles = suppressTargetTiles(liveTarget);
      document.body.appendChild(clone);
      var dx = targetRect.left - sourceRect.left;
      var dy = targetRect.top - sourceRect.top;
      var scaleX = targetRect.width / sourceRect.width;
      var scaleY = targetRect.height / sourceRect.height;
      if (opts && opts.contain) {
        var s = Math.min(scaleX, scaleY);
        dx += (targetRect.width - sourceRect.width * s) / 2;
        dy += (targetRect.height - sourceRect.height * s) / 2;
        scaleX = s; scaleY = s;
      } else if (opts && opts.pairPartFit) {
        /* Queue pair part: the painted tile meet-fits a square inside
           the (non-square) part box. Scale uniformly from that drawn
           square to the target cell's meet square so the glyph lands
           exactly on the cell without distortion. */
        var drawnSide = Math.min(sourceRect.width, sourceRect.height);
        var ox = (sourceRect.width - drawnSide) / 2;
        var oy = (sourceRect.height - drawnSide) / 2;
        var targetSide = Math.min(targetRect.width, targetRect.height);
        var pairScale = drawnSide > 0 ? targetSide / drawnSide : 1;
        dx = (targetRect.left + (targetRect.width - targetSide) / 2) - sourceRect.left - ox * pairScale;
        dy = (targetRect.top + (targetRect.height - targetSide) / 2) - sourceRect.top - oy * pairScale;
        scaleX = pairScale; scaleY = pairScale;
      }
      var midX = dx * 0.58;
      var midY = dy * 0.58 + lift;
      try {
        var animation = clone.animate(
          [
            { transform: 'translate(0px, 0px) scale(1, 1) rotate(0deg)', opacity: 1, offset: 0 },
            { transform: 'translate(' + midX + 'px, ' + midY + 'px) scale(' + (1 + (scaleX - 1) * 0.58) * 1.05 + ', ' + (1 + (scaleY - 1) * 0.58) * 1.05 + ') rotate(' + (dx >= 0 ? 2.5 : -2.5) + 'deg)', opacity: 1, offset: 0.58 },
            { transform: 'translate(' + dx + 'px, ' + dy + 'px) scale(' + scaleX + ', ' + scaleY + ') rotate(0deg)', opacity: 1, offset: 1 }
          ],
          { duration: DUR.flight, easing: EASE, fill: 'both' }
        );
        await animation.finished;
      } catch (e) { /* interrupted: placement continues, animation is cosmetic */ }
      finally { done(); }
    };
  }
  function flightAll(pairs) {
    var runs = pairs.map(function (p) { return prepareFlight(p.source, p.target, p.opts); });
    return function () { return Promise.all(runs.map(function (run) { return run(); })); };
  }
  /* Paired queue flight: sourceEl is the whole .jph-qpair paint and
     targetEls are the destination cells in logical [anchor, partner,
     ...] order matching the .jph-pair-part children. Each part flies
     separately (uniform pairPartFit scaling) to its own cell. Falls
     back to a single whole-pair flight when counts mismatch. */
  function preparePairFlight(sourceEl, targetEls, opts) {
    var parts = pairPartsOf(sourceEl);
    if (!parts.length || !targetEls || targetEls.length !== parts.length) {
      return prepareFlight(sourceEl, targetEls && targetEls[0] ? targetEls[0] : null, opts);
    }
    var runs = parts.map(function (part, i) {
      var partOpts = Object.assign({}, opts, { pairPartFit: true });
      return prepareFlight(part, targetEls[i], partOpts);
    });
    return function () { return Promise.all(runs.map(function (run) { return run(); })); };
  }

  /* ---------- Queue population sequencing ----------
     shiftAndSpawn: remove n from front, draw n replacements.
     draw(queue, i) receives the live queue (already shifted, plus
     any replacements pushed so far) so avoid-repeat logic works. */
  function shiftAndSpawn(queue, n, draw) {
    for (var i = 0; i < n; i++) queue.shift();
    for (var j = 0; j < n; j++) queue.push(draw(queue, j));
    return queue;
  }
  /* Useful-front sequencing for shuffle power-ups:
       candidates  game-supplied useful-front descriptors (may be [])
       rng         game's queue RNG (consumed exactly once when
                   candidates exist and rng is given, preserving streams)
       makeFront   candidate -> tile (e.g. drawSpecific into a bag)
       drawNext    (frontTile|null, queueSoFar) -> tile
       length      queue length (default 3)
     With no candidates, the queue is rebuilt purely via drawNext. */
  function usefulFrontQueue(opts) {
    var length = opts.length != null ? opts.length : 3;
    var queue = [];
    var front = null;
    if (opts.candidates && opts.candidates.length > 0) {
      var idx;
      if (opts.rng) idx = nextInt(opts.rng, opts.candidates.length);
      else if (opts.candidates.length === 1) idx = 0;
      else idx = Math.floor(Math.random() * opts.candidates.length);
      front = opts.makeFront(opts.candidates[idx]);
      queue.push(front);
    }
    while (queue.length < length) queue.push(opts.drawNext(front, queue));
    return queue;
  }

  /* ---------- Board fitting (reference algorithm) ---------- */
  function syncOverlayCompact() {
    var overlay = document.getElementById('end-overlay');
    var frame = document.getElementById('board-frame');
    if (!overlay || !frame) return;
    overlay.classList.toggle('overlay-compact', frame.clientHeight < 280 || window.innerHeight <= 700);
  }
  function fitBoard(rows, cols, opts) {
    opts = opts || {};
    var section = document.getElementById('board-section');
    var frame = document.getElementById('board-frame');
    var grid = document.getElementById('board-grid');
    var bar = document.getElementById('powerup-bar');
    var main = document.querySelector('main');
    var app = document.getElementById('app');
    if (!section || !frame || !grid || !bar || !main || !app) return;
    if (!rows || !cols) return;
    var sectionStyle = window.getComputedStyle(section);
    var mainStyle = window.getComputedStyle(main);
    var appStyle = window.getComputedStyle(app);
    var frameStyle = window.getComputedStyle(frame);
    var sectionGap = parseFloat(sectionStyle.rowGap) || 0;
    var bottomChrome = (parseFloat(mainStyle.marginBottom) || 0) + (parseFloat(appStyle.paddingBottom) || 0);
    var framePadY = (parseFloat(frameStyle.paddingTop) || 0) + (parseFloat(frameStyle.paddingBottom) || 0);
    var framePadX = (parseFloat(frameStyle.paddingLeft) || 0) + (parseFloat(frameStyle.paddingRight) || 0);
    var frameBorderY = (parseFloat(frameStyle.borderTopWidth) || 0) + (parseFloat(frameStyle.borderBottomWidth) || 0);
    var sectionTop = section.getBoundingClientRect().top;
    var availableFrameHeight = window.innerHeight - sectionTop - bar.offsetHeight - sectionGap - bottomChrome;
    var contentHeight = Math.max(0, availableFrameHeight - framePadY - frameBorderY);
    var contentWidth = Math.max(0, frame.clientWidth - framePadX);
    var ratio = cols / rows;
    var vhCap = opts.maxHeightFactor != null ? opts.maxHeightFactor : 0.56;
    var minHeight = opts.minHeight != null ? opts.minHeight : 180;
    var height = Math.max(minHeight, Math.min(contentHeight, contentWidth / ratio, window.innerHeight * vhCap));
    grid.style.maxHeight = Math.floor(height) + 'px';
    grid.style.maxWidth = Math.floor(height * ratio) + 'px';
    syncOverlayCompact();
  }

  /* ---------- Score popup ---------- */
  function spawnScorePopup(opts) {
    var layer = document.getElementById('popup-layer');
    var gridEl = document.getElementById('board-grid');
    var frameEl = document.getElementById('board-frame');
    if (!opts.cells || !opts.cells.length || !layer || !gridEl || !frameEl) return;
    var sumR = 0, sumC = 0;
    opts.cells.forEach(function (cell) {
      var r = Array.isArray(cell) ? cell[0] : cell.r;
      var c = Array.isArray(cell) ? cell[1] : cell.c;
      sumR += r; sumC += c;
    });
    var avgR = (sumR / opts.cells.length + 0.5) / opts.rows;
    var avgC = (sumC / opts.cells.length + 0.5) / opts.cols;
    var gridRect = gridEl.getBoundingClientRect();
    var frameRect = frameEl.getBoundingClientRect();
    var badge = document.createElement('div');
    badge.className = 'score-popup';
    if (opts.point) {
      badge.style.left = opts.point.x + 'px';
      badge.style.top = opts.point.y + 'px';
    } else {
      badge.style.left = (gridRect.left - frameRect.left + avgC * gridRect.width) + 'px';
      badge.style.top = (gridRect.top - frameRect.top + avgR * gridRect.height) + 'px';
    }
    var main = document.createElement('span');
    main.textContent = opts.mainText != null ? opts.mainText : '+' + opts.points;
    badge.appendChild(main);
    if (opts.chipText) {
      var chip = document.createElement('span');
      chip.className = 'score-popup__chip';
      chip.textContent = opts.chipText;
      badge.appendChild(chip);
    }
    if (opts.chips) {
      opts.chips.forEach(function (c) {
        if (!c || !c.text) return;
        var extra = document.createElement('span');
        extra.className = 'score-popup__chip';
        extra.textContent = c.text;
        if (c.bg) extra.style.background = c.bg;
        badge.appendChild(extra);
      });
    }
    layer.appendChild(badge);
    setTimeout(function () { badge.remove(); }, DUR.popupLife);
    /* Score VFX (central): star motes fly from EACH cleared cell to the
       SCORE hud value. Every game routes scoring popups through here, so
       this fires even where a game wired no FX of its own. Origins use the
       live cell element when present (grid geometry is stable across the
       re-render that removes the cleared tiles), else proportional grid
       maths. Skipped for explicitly zero-point popups. */
    try {
      if (window.JPHFX && opts.cells && opts.cells.length && opts.points !== 0) {
        var scoreElFx = document.getElementById('hud-score');
        if (scoreElFx) {
          var originsFx = [];
          var rowsFx = opts.rows || 0, colsFx = opts.cols || 0;
          var allCellsFx = gridEl.querySelectorAll('.board-cell');
          if (!rowsFx && allCellsFx.length) {
            var maxRFx = -1, maxCFx = -1;
            allCellsFx.forEach(function (el) {
              var rr = parseInt(el.getAttribute('data-row'), 10);
              var cc = parseInt(el.getAttribute('data-col'), 10);
              if (!isNaN(rr) && rr > maxRFx) maxRFx = rr;
              if (!isNaN(cc) && cc > maxCFx) maxCFx = cc;
            });
            if (maxRFx >= 0) rowsFx = maxRFx + 1;
            if (maxCFx >= 0) colsFx = maxCFx + 1;
          }
          opts.cells.forEach(function (cell) {
            var r = Array.isArray(cell) ? cell[0] : cell.r;
            var c = Array.isArray(cell) ? cell[1] : cell.c;
            if (r == null || c == null) return;
            var el = gridEl.querySelector('.board-cell[data-row="' + r + '"][data-col="' + c + '"]');
            if (el) {
              var b = el.getBoundingClientRect();
              if (b.width) originsFx.push({ x: b.left + b.width / 2, y: b.top + b.height / 2 });
            } else if (rowsFx && colsFx) {
              originsFx.push({
                x: gridRect.left + ((c + 0.5) / colsFx) * gridRect.width,
                y: gridRect.top + ((r + 0.5) / rowsFx) * gridRect.height
              });
            }
          });
          if (originsFx.length) {
            var csFx = window.getComputedStyle(document.documentElement);
            var accentFx = (csFx.getPropertyValue('--accent') || '').trim();
            var accentLightFx = (csFx.getPropertyValue('--accent-light') || '').trim();
            var fxColorsFx = [];
            [accentFx, accentLightFx, '#fff3d6'].forEach(function (col) {
              if (col && fxColorsFx.indexOf(col) < 0) fxColorsFx.push(col);
            });
            window.JPHFX.scoreFly(originsFx, scoreElFx, { colors: fxColorsFx.length ? fxColorsFx : undefined });
          }
        }
      }
    } catch (eFx) { /* FX is fire-and-forget; never break the popup */ }
    return badge;
  }

  /* ---------- HUD + power-up feedback chrome ---------- */
  var hudPrevScore = null;
  function updateHUD(vals) {
    if (!vals) return;
    var set = function (id, text) { var el = document.getElementById(id); if (el) el.textContent = text; };
    if (vals.level != null) set('hud-level', String(vals.level));
    if (vals.score != null) {
      set('hud-score', Number(vals.score).toLocaleString());
      if (hudPrevScore !== null && Number(vals.score) !== hudPrevScore) {
        var scoreEl = document.getElementById('hud-score');
        if (scoreEl && scoreEl.classList) {
          scoreEl.classList.remove('hud-pop');
          void scoreEl.offsetWidth;
          scoreEl.classList.add('hud-pop');
        }
      }
      hudPrevScore = Number(vals.score);
    }
    if (vals.target != null || vals.score != null) {
      if (vals.target != null) set('hud-target', Number(vals.target).toLocaleString());
      var pct = vals.target ? Math.min(100, Math.round((vals.score / vals.target) * 100)) : 0;
      var bar = document.getElementById('hud-progress-bar');
      if (bar) bar.style.width = pct + '%';
    }
    if (vals.placements != null) set('hud-placements', String(vals.placements));
    if (vals.actionsLeft != null) {
      var left = Math.max(0, Math.floor(Number(vals.actionsLeft) || 0));
      set('hud-placements', String(left));
      var counterEl = document.querySelector('.jph-hud-c .v');
      if (counterEl) {
        counterEl.textContent = String(left);
        if (counterEl.classList) counterEl.classList.toggle('hud-actions-low', left <= 3);
      }
    }
  }
  var feedbackTimer = null;
  function showPowerupFeedback(message) {
    var el = document.getElementById('powerup-feedback');
    if (!el) return;
    var bar = document.getElementById('powerup-bar');
    if (bar && !bar.classList.contains('powerup-bar-hidden')) {
      var barRect = bar.getBoundingClientRect();
      var preferred = window.innerHeight - barRect.top + 8;
      var maxBottom = Math.max(16, window.innerHeight - 56);
      el.style.bottom = Math.min(Math.max(preferred, 16), maxBottom) + 'px';
    } else {
      el.style.bottom = '';
    }
    if (feedbackTimer !== null) window.clearTimeout(feedbackTimer);
    el.textContent = message;
    el.classList.remove('hidden');
    feedbackTimer = window.setTimeout(clearPowerupFeedback, 2400);
  }
  function clearPowerupFeedback() {
    if (feedbackTimer !== null) { window.clearTimeout(feedbackTimer); feedbackTimer = null; }
    var el = document.getElementById('powerup-feedback');
    if (!el) return;
    el.classList.add('hidden');
    el.textContent = '';
  }

  /* ---------- Tapped-cell hint toast ----------
     Shown when a blocker/hazard/special cell is tapped. Bottom-centre
     pill anchored below the board section (never over the board),
     auto-fades after 3s.
     bindHintTaps installs one capture-phase pointerdown listener on the
     board grid; the per-game resolver maps a cell to:
       null                  -> normal tile / plain empty cell: no toast
       "text"                -> toast only, tap swallowed (no move)
       { text, allow: true } -> toast, tap still reaches the game
     Cell lookup is geometric (live .board-cell rects) so disabled
     blocked-cell buttons and tile overlays cannot hide the tap. */
  var hintToastTimer = null;
  var hintToastFadeTimer = null;
  function hintToastEl() {
    var el = document.getElementById('jph-hint-toast');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'jph-hint-toast';
    el.className = 'jph-hint-toast hidden';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    (document.body || document.documentElement).appendChild(el);
    return el;
  }
  function clearHintToast() {
    if (hintToastTimer !== null) { window.clearTimeout(hintToastTimer); hintToastTimer = null; }
    if (hintToastFadeTimer !== null) { window.clearTimeout(hintToastFadeTimer); hintToastFadeTimer = null; }
    var el = document.getElementById('jph-hint-toast');
    if (el) { el.classList.add('hidden'); el.classList.remove('is-fading'); el.textContent = ''; }
  }
  function showHintToast(message) {
    if (!message) return;
    var el = hintToastEl();
    if (hintToastTimer !== null) { window.clearTimeout(hintToastTimer); hintToastTimer = null; }
    if (hintToastFadeTimer !== null) { window.clearTimeout(hintToastFadeTimer); hintToastFadeTimer = null; }
    el.textContent = message;
    el.classList.remove('is-fading');
    el.classList.remove('hidden');
    // Anchor below the board section (never over the board; the old
    // powerup-bar/viewport anchoring could land on the board's last rows
    // when the powerup bar was hidden). Measure first: height depends on
    // whether the wide pill wrapped to two lines.
    void el.offsetHeight;
    var anchor = document.getElementById('board-section') || document.getElementById('board-frame') || document.getElementById('board-grid');
    if (anchor) {
      var aRect = anchor.getBoundingClientRect();
      var bottom = window.innerHeight - (aRect.bottom + 10) - (el.offsetHeight || 0);
      el.style.bottom = Math.max(24, bottom) + 'px';
    } else {
      el.style.bottom = '';
    }
    hintToastTimer = window.setTimeout(function () {
      hintToastTimer = null;
      el.classList.add('is-fading');
      hintToastFadeTimer = window.setTimeout(function () {
        hintToastFadeTimer = null;
        el.classList.add('hidden');
        el.classList.remove('is-fading');
        el.textContent = '';
      }, 280);
    }, 3000);
  }
  function geometricCellAt(x, y, gridEl) {
    if (!gridEl || typeof gridEl.querySelectorAll !== 'function') return null;
    var cells = gridEl.querySelectorAll('.board-cell[data-row][data-col]');
    var hit = null;
    for (var i = 0; i < cells.length; i++) {
      var rect = cells[i].getBoundingClientRect();
      if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) {
        // Keep the LAST match: overlapping layouts (hex boards) paint
        // later rows on top, so the last containing cell is the hit one.
        hit = { r: Number(cells[i].dataset.row), c: Number(cells[i].dataset.col), el: cells[i] };
      }
    }
    if (hit) return hit;
    // Fallback for boards whose blocked cells omit data-row/data-col
    // (e.g. Tilecade): cells are rendered in row-major order, so the
    // containing cell's index (and the first row's width) gives r/c.
    var all = gridEl.querySelectorAll('.board-cell');
    if (all.length) {
      var cols = 0;
      var firstTop = all[0].getBoundingClientRect().top;
      for (var j = 0; j < all.length; j++) {
        if (all[j].getBoundingClientRect().top === firstTop) cols++; else break;
      }
      if (cols > 0) {
        var hit2 = null;
        for (var k = 0; k < all.length; k++) {
          var r2 = all[k].getBoundingClientRect();
          if (x >= r2.left && x < r2.right && y >= r2.top && y < r2.bottom) {
            hit2 = { r: Math.floor(k / cols), c: k % cols, el: all[k] };
          }
        }
        if (hit2) return hit2;
      }
    }
    return null;
  }
  function bindHintTaps(gridEl, resolver) {
    if (!gridEl || typeof resolver !== 'function') return { destroy: function () {} };
    function onDown(event) {
      if (event.isPrimary === false) return;
      if (event.pointerType === 'mouse' && event.button !== undefined && event.button !== 0) return;
      var cell = geometricCellAt(event.clientX, event.clientY, gridEl) || cellFromTarget(event.target, gridEl);
      if (!cell) return;
      var res;
      try { res = resolver(cell.r, cell.c, cell.el); } catch (e) { return; }
      if (!res) return;
      var text = (typeof res === 'string') ? res : res.text;
      if (!text) return;
      showHintToast(text);
      if (res && typeof res === 'object' && res.allow) return;
      event.stopPropagation();
      event.preventDefault();
      suppressClickUntil = Date.now() + 300;
    }
    gridEl.addEventListener('pointerdown', onDown, true);
    return {
      destroy: function () { gridEl.removeEventListener('pointerdown', onDown, true); }
    };
  }

  /* ---------- Idle hints (Levels 1-3) ----------
     JPH.startIdleHints({ gridEl, level, text, canShow }) is called once
     per level attempt. If the player makes no board tap for 5s, the
     core-action text is shown as a hint toast (same pill as tapped-cell
     hints, 3s + fade). The idle wait doubles after every idle show in
     the level (5s -> 10s -> 20s), at most 3 shows per call; a board tap
     restarts the countdown at the current doubled duration (duration
     resets to 5s only on a new level attempt). Firing is deferred (not
     counted) while canShow() is false or the document is hidden.
     Blocker-tap toasts do not count toward the cap or the doubling. */
  var idleCfg = null;
  var idleTimer = null;
  var idleShown = 0;
  function idleClearTimer() {
    if (idleTimer !== null) { window.clearTimeout(idleTimer); idleTimer = null; }
  }
  function idleArm(delay) {
    idleClearTimer();
    if (!idleCfg) return;
    var max = (typeof idleCfg.max === 'number') ? idleCfg.max : 3;
    if (idleShown >= max) return;
    var lvl = idleCfg.level;
    if (typeof lvl !== 'number' || lvl < 1 || lvl > 3) return;
    idleTimer = window.setTimeout(idleFire, (typeof delay === 'number') ? delay : 5000 * Math.pow(2, idleShown));
  }
  function idleFire() {
    idleTimer = null;
    if (!idleCfg) return;
    var can = true;
    try { can = (typeof idleCfg.canShow !== 'function') || !!idleCfg.canShow(); } catch (e) { can = false; }
    if (!can || (document.visibilityState && document.visibilityState !== 'visible')) { idleArm(1000); return; }
    var text = (typeof idleCfg.text === 'function') ? idleCfg.text() : idleCfg.text;
    if (!text) return;
    idleShown++;
    showHintToast(text);
    // Next repeat only after this toast has faded (3s + 280ms) plus a
    // full fresh idle wait at the doubled duration; any board tap in
    // between cancels via idleActivity() clearing idleTimer (and re-arms
    // at the same doubled duration).
    idleTimer = window.setTimeout(function () { idleTimer = null; idleArm(); }, 3280);
  }
  function idleActivity() {
    idleClearTimer();
    if (idleCfg && idleShown < ((typeof idleCfg.max === 'number') ? idleCfg.max : 3)) idleArm();
  }
  function startIdleHints(cfg) {
    idleCfg = cfg || {};
    if (!idleCfg.keepCount) idleShown = 0;
    var gridEl = idleCfg.gridEl || document.getElementById('board-grid');
    if (gridEl && !gridEl.__jphIdleBound) {
      gridEl.__jphIdleBound = true;
      gridEl.addEventListener('pointerdown', function () { idleActivity(); }, true);
    }
    idleArm();
    return { stop: stopIdleHints };
  }
  function stopIdleHints() {
    idleClearTimer();
    idleCfg = null;
    idleShown = 0;
  }

  /* ---------- Bridge transport (JaykaBridge) ----------
     Transport ONLY: guarded calls with today's exact grant semantics.
     Rewarded state machines / session guards stay per-game.
       rewarded() -> 'presented' | 'missing' | 'error'
     Games map missing -> complete(true), error -> complete(false),
     exactly as the previous inline code did (both grant by design).
     Signatures/returns below are frozen: games branch on them.
     No-bridge extras (hub progress write, host back-nav further down)
     live OUTSIDE these semantics and must never alter a return value. */
  function bridgeNative() {
    try { return window.JaykaBridge || null; } catch (e) { return null; }
  }
  /* Web analytics (browser play only): lazily inject the site's Firebase
     loader (/js/analytics.js) when no native bridge is present. It queues
     events until its SDK is ready. Additive only; never alters returns. */
  function ensureWebAnalytics() {
    try {
      if (bridgeNative()) return;
      if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
      if (document.querySelector('script[data-jayka-analytics]')) return;
      var s = document.createElement('script');
      s.src = '/js/analytics.js';
      s.async = true;
      s.setAttribute('data-jayka-analytics', '');
      document.head.appendChild(s);
    } catch (e) { /* web analytics is best-effort only */ }
  }
  /* Hub progress sync (website/standalone only; called solely from the
     no-bridge branch of track()). Mirrors the app rule: level_start ->
     level, level_complete -> level+1, keep the max, under
     'jph:progress:v1' keyed by game id (from the filename, which matches
     the catalog id for every game). Best-effort: any failure (private
     mode, quota, corrupt JSON) is swallowed and affects nothing. */
  function trackLocalProgress(name, data) {
    try {
      var id = (location.pathname.split('/').pop() || '').replace(/\.html$/, '');
      if (!/^[a-z0-9-]+$/.test(id)) return;
      var lvl = data ? parseInt(data.level, 10) : 0;
      var rec = 0;
      if (name === 'level_start') rec = lvl;
      else if (name === 'level_complete' && lvl >= 1 && lvl < 2147483647) rec = lvl + 1;
      if (!(rec >= 1)) return;
      var key = 'jph:progress:v1';
      var map = {};
      try { map = JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { map = {}; }
      if (!map || typeof map !== 'object' || Array.isArray(map)) map = {};
      var prev = parseInt(map[id], 10) || 1;
      if (prev < rec) {
        map[id] = rec;
        localStorage.setItem(key, JSON.stringify(map));
      }
    } catch (e) { /* hub progress is best-effort only */ }
  }
  var bridge = {
    available: function () { return !!bridgeNative(); },
    exitGame: function () {
      var b = bridgeNative();
      if (b && typeof b.exitGame === 'function') {
        try { b.exitGame(); return true; } catch (e) { return false; }
      }
      return false;
    },
    track: function (name, data) {
      var b = bridgeNative();
      if (b && typeof b.trackEvent === 'function') {
        try { b.trackEvent(name, JSON.stringify(data || {})); return true; } catch (e) { return false; }
      }
      trackLocalProgress(name, data);
      try {
        ensureWebAnalytics();
        if (typeof window.__jaykaWebAnalytics === 'function') window.__jaykaWebAnalytics(name, data);
        else (window.__jaykaPendingAnalytics = window.__jaykaPendingAnalytics || []).push([name, data]);
      } catch (e) { /* web analytics is best-effort only */ }
      return false;
    },
    interstitial: function (placement) {
      var b = bridgeNative();
      if (!b || typeof b.showInterstitialAd !== 'function') return false;
      // Native gate needs the completed level; games only pass a placement,
      // so read the current level from the HUD (0 suppresses the ad).
      var level = 0;
      try {
        var el = document.getElementById('hud-level');
        level = parseInt(el && el.textContent, 10) || 0;
      } catch (e) { level = 0; }
      try { b.showInterstitialAd(placement, level); return true; } catch (e) { return false; }
    },
    rewarded: function (placement, callbackName) {
      var b = bridgeNative();
      if (!b || typeof b.showRewardedAd !== 'function') return 'missing';
      try { b.showRewardedAd(placement, callbackName); return 'presented'; } catch (e) { return 'error'; }
    },
    registerRevive: function (fn) {
      window.__jaykaReviveCallback = function (granted) { fn(granted); };
    }
  };

  /* ---------- Host navigation (website only) ----------
     Android: bridge present (or appassets host) -> install nothing;
     native exitGame already returns to the app hub.
     Standalone file:// -> install nothing; the game's own back
     behavior (level picker / no-op) is preserved exactly.
     Website http(s): probe ../index.html once; only if it exists does
     the back button navigate there, via a capture-phase interceptor
     that runs before (and suppresses) the game's own back handler.
     A lone games/ folder served over http probes false and keeps
     legacy behavior — the player is never sent to a missing page.
     Bridge API above is untouched; this only intercepts clicks. */
  (function () {
    if (window.__jphHostNavInstalled) return;
    window.__jphHostNavInstalled = true;
    try {
      if (bridgeNative()) return;
      if (location.hostname === 'appassets.androidplatform.net') return;
      var proto = location.protocol;
      if (proto !== 'http:' && proto !== 'https:') return;
      var hubUrl = new URL('../index.html', location.href).href;
      var hubOk = null; // null = probing, true/false = settled
      if (typeof fetch === 'function') {
        fetch(hubUrl, { method: 'HEAD' }).then(function (r) { hubOk = !!(r && r.ok); })
          .catch(function () { hubOk = false; });
      } else { hubOk = false; }
      document.addEventListener('click', function (ev) {
        var target = ev && ev.target;
        var btn = target && typeof target.closest === 'function' ? target.closest('#game-back-btn') : null;
        if (!btn) return;
        if (hubOk === false) return; // standalone: let the game handler run
        ev.preventDefault();
        ev.stopPropagation(); // suppress game handler while we decide/navigate
        if (hubOk === true) { location.href = hubUrl; return; }
        // Still probing: a very fast back click. Wait for the probe,
        // then navigate, or replay the click to the game's handler.
        var ticks = 0;
        var iv = setInterval(function () {
          ticks++;
          if (hubOk !== null || ticks >= 60) { // give up after ~3s -> legacy
            clearInterval(iv);
            if (hubOk === true) { location.href = hubUrl; return; }
            hubOk = false;
            try { btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); }
            catch (e) { if (typeof btn.click === 'function') btn.click(); }
          }
        }, 50);
      }, true); // capture phase: runs before the button's own handlers
    } catch (e) { /* host nav is best-effort only */ }
  })();

  /* ---------- Input (touch-first) ----------
     PointerEvents gesture core shared by board cells and queue slots.
     Rules (from code_learnings.md / Diagmatch fixes):
     - tap acts on first tap; never act on a stale cell
     - resolve drops from release coordinates (elementFromPoint),
       swipe-direction fallback when release resolves nowhere legal
     - ignore secondary pointers; cancel cleanly
     - suppress the synthetic click after a handled drag
     - hover only for mouse/pen, never mid-gesture, never for touch
     - once a real drag begins, the source tile fades to a placeholder
       (tap/press never fades); opt out per game with fadeSource:false
     - optional callbacks.partnerFor(info) -> {r,c}: shell slides the
       partner tile toward the source in step with the drag and shows
       a dashed ghost of the dragged tile in the partner/landing cell
     Games own commit policy via callbacks; shell owns mechanics. */
  var lastModality = 'mouse';
  var suppressClickUntil = 0;
  try {
    window.addEventListener('pointerdown', function (e) {
      if (e.pointerType) lastModality = e.pointerType;
    }, { capture: true, passive: true });
    window.addEventListener('keydown', function () { lastModality = 'keyboard'; }, { capture: true, passive: true });
    document.addEventListener('click', function (e) {
      if (Date.now() <= suppressClickUntil) {
        suppressClickUntil = 0;
        e.stopPropagation();
        e.preventDefault();
      }
    }, { capture: true });
  } catch (e) { /* older engines: bindBoard falls back to click delegation */ }

  function cellFromTarget(target, gridEl) {
    if (!target || typeof target.closest !== 'function') return null;
    var cell = target.closest('.board-cell[data-row][data-col]');
    if (!cell || (gridEl && !gridEl.contains(cell))) return null;
    return { r: Number(cell.dataset.row), c: Number(cell.dataset.col), el: cell };
  }
  function cellAtPoint(x, y, gridEl) {
    var el = document.elementFromPoint(x, y);
    return el ? cellFromTarget(el, gridEl) : null;
  }
  function swipeDir(dx, dy, threshold) {
    if (Math.hypot(dx, dy) < (threshold || 22)) return null;
    return Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'E' : 'W') : (dy > 0 ? 'S' : 'N');
  }
  function cloneFixedEl(sourceEl) {
    var clone = sourceEl.cloneNode(true);
    clone.removeAttribute('id');
    clone.setAttribute('aria-hidden', 'true');
    Object.assign(clone.style, {
      position: 'fixed', left: '0', top: '0', margin: '0',
      zIndex: '2147482900', pointerEvents: 'none', transformOrigin: 'center center',
      filter: 'drop-shadow(0 6px 10px rgba(31,36,33,.35))', willChange: 'transform'
    });
    return clone;
  }
  function dragGhost(sourceEl) {
    if (!sourceEl) return { move: function () {}, end: function () {}, setFinalSize: function () {} };
    var rect = sourceEl.getBoundingClientRect();
    var clone = cloneFixedEl(sourceEl);
    clone.style.width = rect.width + 'px';
    clone.style.height = rect.height + 'px';
    document.body.appendChild(clone);
    var alive = true;
    /* Paired paints (.jph-qpair) start at queue size inside the
       original slot; games resize the ghost to its final board
       footprint via setFinalSize (board-cell sized tiles) anchored
       by fraction (anchor tile center) instead of bbox center. */
    var isPair = !!(clone.classList && clone.classList.contains('jph-qpair'));
    var anchorFx = 0.5, anchorFy = 0.5, finalSized = false;
    if (isPair && !reducedMotion()) clone.style.transition = 'width 180ms ease, height 180ms ease';
    return {
      move: function (x, y) {
        if (!alive) return;
        if (isPair && finalSized) {
          clone.style.transform = 'translate(' + x + 'px,' + y + 'px) translate(-' + (anchorFx * 100) + '%,-' + (anchorFy * 100) + '%)';
        } else {
          clone.style.transform = 'translate(' + x + 'px,' + y + 'px) translate(-50%,-50%) scale(1.04)';
        }
      },
      setFinalSize: function (w, h, fx, fy) {
        if (!alive || !isPair) return;
        if (w > 0) clone.style.width = w + 'px';
        if (h > 0) clone.style.height = h + 'px';
        if (typeof fx === 'number') anchorFx = fx;
        if (typeof fy === 'number') anchorFy = fy;
        finalSized = true;
      },
      end: function () {
        if (!alive) return;
        alive = false;
        clone.remove();
      }
    };
  }

  function attachGesture(cfg) {
    var downEl = cfg.downEl;
    var boardGridEl = cfg.boardGridEl || downEl;
    var cb = cfg.callbacks || {};
    var dragEnabled = cfg.drag !== false;
    var ghostThreshold = cfg.ghostThreshold != null ? cfg.ghostThreshold : 10;
    var tapThreshold = cfg.tapThreshold != null ? cfg.tapThreshold : 22;
    var suppressMs = cfg.suppressMs != null ? cfg.suppressMs : 300;
    var active = null;

    function fromInfo(event) {
      if (cfg.fromInfo) return cfg.fromInfo(event);
      var cell = cellFromTarget(event.target, boardGridEl);
      return cell ? { r: cell.r, c: cell.c, el: cell.el } : null;
    }
    function canStart(info) {
      return typeof cb.canInteract !== 'function' || cb.canInteract(info);
    }
    function finishGhost() {
      if (active && active.ghost) { active.ghost.end(); active.ghost = null; }
    }
    /* Source fade (drag-only): once a real drag begins (past
       ghostThreshold) the full-opacity ghost follows the pointer while
       the original tile becomes a semi-transparent placeholder, so the
       origin is visible but clearly not the dragged tile. Press/tap
       never reach this (only the dragging branch calls it), keeping
       taps clean. Re-resolved every drag tick so it survives games
       that re-render the board mid-drag. Opt out with fadeSource:false
       in callbacks (games with their own drag-source handling). */
    var fadeSourceEnabled = dragEnabled && !(cb && cb.fadeSource === false);
    function resolveSourcePaint(info) {
      if (typeof cb.ghostSource === 'function') {
        var ghostEl = null;
        try { ghostEl = cb.ghostSource(info); } catch (e) {}
        if (ghostEl) return ghostEl;
      }
      if (info && info.from && info.from.el && info.from.el.dataset && info.from.el.dataset.row != null) {
        var layered = tileElIn(document.querySelector('.board-overlay--tiles .board-overlay-cell[data-row="' + info.from.el.dataset.row + '"][data-col="' + info.from.el.dataset.col + '"]'));
        if (layered) return layered;
      }
      if (info && info.from && info.from.el && typeof info.from.el.querySelector === 'function') {
        return tileElIn(info.from.el);
      }
      return null;
    }
    function applySourceFade(info) {
      if (!fadeSourceEnabled || !active) return;
      var el = null;
      try { el = resolveSourcePaint(info); } catch (e) {}
      if (!el) return;
      active.sourcePaintEl = el;
      for (var i = 0; i < active.faded.length; i++) {
        if (active.faded[i].el === el) return;
      }
      active.faded.push({ el: el, prev: el.style.opacity });
      el.style.opacity = '0.28';
    }
    function restoreSourceFade() {
      if (!active) return;
      for (var i = 0; i < active.faded.length; i++) {
        try { active.faded[i].el.style.opacity = active.faded[i].prev; } catch (e) {}
      }
      active.faded = [];
    }
    /* Partner reaction (opt-in via callbacks.partnerFor(info) ->
       {r,c}|null; the game owns which cell is a legal swap/merge
       partner or landing, the shell owns the visuals): the partner
       tile slides toward the source cell in step with the drag
       (semi-transparent, up to 85% of the way) and its cell shows a
       dashed ghost clone of the dragged tile previewing the landing.
       Empty landing cells get the ghost only. */
    function freshPartnerState() { return { r: null, c: null, ghostEl: null, styled: [] }; }
    function finishPartnerState(state, animateBack) {
      if (!state) return;
      if (state.ghostEl) {
        try { state.ghostEl.remove(); } catch (e) {}
        state.ghostEl = null;
      }
      for (var i = 0; i < state.styled.length; i++) {
        var s = state.styled[i];
        try {
          if (animateBack && s.el.isConnected && typeof s.el.animate === 'function' && !reducedMotion()) {
            try {
              s.el.animate(
                [{ transform: s.el.style.transform || 'none', opacity: s.el.style.opacity || '1' }, { transform: 'none', opacity: '1' }],
                { duration: 160, easing: 'ease-out' }
              );
            } catch (e) {}
          }
          s.el.style.opacity = s.prevOpacity;
          s.el.style.transform = s.prevTransform;
        } catch (e) {}
      }
      state.styled = [];
      state.r = null;
      state.c = null;
    }
    function clearPartner(animateBack) {
      if (!active || !active.partnerState) return;
      finishPartnerState(active.partnerState, animateBack);
    }
    function partnerCellEl(r, c) {
      var cell = document.querySelector('.board-overlay--tiles .board-overlay-cell[data-row="' + r + '"][data-col="' + c + '"]');
      if (cell) return cell;
      return document.querySelector('#board-grid .board-cell[data-row="' + r + '"][data-col="' + c + '"]');
    }
    function updatePartner(info) {
      if (!active) return;
      if (reducedMotion() || typeof cb.partnerFor !== 'function' || !info || !info.from || info.from.r == null || info.from.c == null) {
        clearPartner(true);
        return;
      }
      var target = null;
      try { target = cb.partnerFor(info); } catch (e) { target = null; }
      if (!target || target.r == null || target.c == null || (target.r === info.from.r && target.c === info.from.c)) {
        clearPartner(true);
        return;
      }
      var state = active.partnerState;
      if (state.r !== target.r || state.c !== target.c) finishPartnerState(state, true);
      var cellEl = partnerCellEl(target.r, target.c);
      if (!cellEl) { clearPartner(true); return; }
      state.r = target.r;
      state.c = target.c;
      if (!state.ghostEl || !state.ghostEl.isConnected) {
        var srcPaint = active.sourcePaintEl || resolveSourcePaint(info);
        if (srcPaint) {
          var ghost = document.createElement('div');
          ghost.className = 'jph-drag-target-ghost';
          ghost.setAttribute('aria-hidden', 'true');
          var clone = srcPaint.cloneNode(true);
          clone.removeAttribute('id');
          try { clone.style.opacity = ''; clone.style.transform = ''; } catch (e) {}
          ghost.appendChild(clone);
          cellEl.appendChild(ghost);
          state.ghostEl = ghost;
        }
      } else if (state.ghostEl.parentElement !== cellEl) {
        cellEl.appendChild(state.ghostEl);
      }
      var tileEl = tileWrapElIn(cellEl);
      if (!tileEl) return;
      var tracked = false;
      for (var i = 0; i < state.styled.length; i++) if (state.styled[i].el === tileEl) { tracked = true; break; }
      if (!tracked) state.styled.push({ el: tileEl, prevOpacity: tileEl.style.opacity, prevTransform: tileEl.style.transform });
      var rect = cellEl.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      var dr = target.r - info.from.r, dc = target.c - info.from.c;
      var vx = dc * rect.width, vy = dr * rect.height;
      var fullDist = Math.hypot(vx, vy);
      if (!fullDist) return;
      var along = ((info.dx || 0) * vx + (info.dy || 0) * vy) / fullDist;
      var frac = Math.max(0, Math.min(1, along / fullDist)) * 0.85;
      try {
        tileEl.style.opacity = '0.28';
        tileEl.style.transform = 'translate(' + (-vx * frac) + 'px,' + (-vy * frac) + 'px)';
      } catch (e) {}
    }
    function endGesture() {
      finishGhost();
      restoreSourceFade();
      active = null;
    }
    /* Optional pair ghost sizing: cb.pairGhostSize(info) ->
       {width, height, anchorFx, anchorFy} resizes a paired drag ghost
       to its final footprint (see dragGhost.setFinalSize). No-op for
       single-tile drags and games without the callback. */
    function applyPairGhostSize(info) {
      if (!active || !active.ghost || typeof active.ghost.setFinalSize !== 'function' ||
          typeof cb.pairGhostSize !== 'function') return;
      var size = null;
      try { size = cb.pairGhostSize(info); } catch (e) { size = null; }
      if (size) active.ghost.setFinalSize(size.width, size.height, size.anchorFx, size.anchorFy);
    }
    function scheduleDragMove(info) {
      if (active.raf != null) return;
      active.raf = window.requestAnimationFrame(function () {
        active.raf = null;
        if (!active) return;
        if (typeof cb.onDragMove === 'function') cb.onDragMove(info);
        applyPairGhostSize(info);
        applySourceFade(info);
        updatePartner(info);
      });
    }
    function onDown(event) {
      if (event.pointerType) lastModality = event.pointerType;
      if (event.pointerType === 'mouse' && event.button !== undefined && event.button !== 0) return;
      if (active) return; // ignore secondary fingers
      if (typeof window.PointerEvent !== 'undefined' && event.pointerId == null) return;
      var from = fromInfo(event);
      if (!from) return;
      var info = {
        from: from, x: event.clientX, y: event.clientY,
        startX: event.clientX, startY: event.clientY,
        pointerId: event.pointerId, pointerType: event.pointerType || '',
        endCell: null, release: null, swipeDir: null, dragging: false
      };
      if (!canStart(info)) return;
      active = { info: info, ghost: null, raf: null, faded: [], partnerState: freshPartnerState(), sourcePaintEl: null };
      try { downEl.setPointerCapture(event.pointerId); } catch (e) { /* capture is best-effort */ }
      if (typeof cb.onPress === 'function') cb.onPress(info);
    }
    function onMove(event) {
      if (!active || event.pointerId !== active.info.pointerId) return;
      var info = active.info;
      info.x = event.clientX; info.y = event.clientY;
      var dx = info.x - info.startX, dy = info.y - info.startY;
      info.dx = dx; info.dy = dy;
      if (!info.dragging && dragEnabled && Math.hypot(dx, dy) > ghostThreshold) {
        info.dragging = true;
        var srcEl = null;
        if (typeof cb.ghostSource === 'function') srcEl = cb.ghostSource(info);
        if (!srcEl && info.from && info.from.el && info.from.el.dataset && info.from.el.dataset.row != null) {
          // Layered boards paint tiles into the tiles overlay, not the cell button.
          srcEl = document.querySelector('.board-overlay--tiles .board-overlay-cell[data-row="' + info.from.el.dataset.row + '"][data-col="' + info.from.el.dataset.col + '"] .jph-tilepaint');
        }
        if (!srcEl && info.from && info.from.el) {
          srcEl = info.from.el.querySelector('.jph-tilepaint') || info.from.el.querySelector('svg') || info.from.el.firstElementChild;
        }
        active.ghost = dragGhost(srcEl);
        if (typeof cb.onDragStart === 'function') cb.onDragStart(info);
        applyPairGhostSize(info);
        applySourceFade(info);
      }
      if (info.dragging) {
        if (active.ghost) active.ghost.move(info.x, info.y);
        info.endCell = cellAtPoint(info.x, info.y, boardGridEl);
        scheduleDragMove(info);
      }
    }
    function onUp(event) {
      if (!active || event.pointerId !== active.info.pointerId) return;
      var info = active.info;
      info.x = event.clientX; info.y = event.clientY;
      info.release = { x: info.x, y: info.y };
      var dx = info.x - info.startX, dy = info.y - info.startY;
      info.endCell = cellAtPoint(info.x, info.y, boardGridEl);
      info.swipeDir = swipeDir(dx, dy, tapThreshold);
      var wasDragging = info.dragging;
      var raf = active.raf;
      var partnerState = active.partnerState;
      endGesture();
      if (raf != null) window.cancelAnimationFrame(raf);
      if (wasDragging && typeof cb.onDragEnd === 'function') {
        var dragResult;
        try { dragResult = cb.onDragEnd(info); }
        finally { finishPartnerState(partnerState, dragResult !== true); }
        if (dragResult === true) suppressClickUntil = Date.now() + suppressMs;
        return;
      }
      finishPartnerState(partnerState, true);
      if (!wasDragging && typeof cb.onTap === 'function') {
        var tapCell = null;
        if (info.from && info.from.el) {
          if (info.endCell && info.from.r != null && info.endCell.r === info.from.r && info.endCell.c === info.from.c) tapCell = info.endCell;
          else if (!dragEnabled) tapCell = info.endCell || info.from;
          else if (Math.hypot(dx, dy) < tapThreshold) tapCell = info.endCell || info.from;
        } else {
          tapCell = info.endCell || info.from;
        }
        if (tapCell) {
          info.endCell = tapCell;
          cb.onTap(info);
        }
      }
    }
    function onCancel(event) {
      if (!active) return;
      if (event && event.pointerId != null && event.pointerId !== active.info.pointerId) return;
      var info = active.info;
      var raf = active.raf;
      var partnerState = active.partnerState;
      endGesture();
      if (raf != null) window.cancelAnimationFrame(raf);
      try { if (typeof cb.onCancel === 'function') cb.onCancel(info); }
      finally { finishPartnerState(partnerState, true); }
    }
    downEl.addEventListener('pointerdown', onDown);
    downEl.addEventListener('pointermove', onMove);
    downEl.addEventListener('pointerup', onUp);
    downEl.addEventListener('pointercancel', onCancel);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);

    if (!window.PointerEvent) {
      // Ancient-engine fallback: plain click delegation for taps.
      var clickFallback = function (event) {
        var from = fromInfo(event);
        if (!from) return;
        var info = { from: from, x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY, endCell: from, release: { x: event.clientX, y: event.clientY }, swipeDir: null, dragging: false, pointerId: null };
        if (!canStart(info)) return;
        if (typeof cb.onTap === 'function') cb.onTap(info);
      };
      downEl.addEventListener('click', clickFallback);
      return {
        destroy: function () {
          downEl.removeEventListener('pointerdown', onDown);
          downEl.removeEventListener('click', clickFallback);
        }
      };
    }
    return {
      destroy: function () {
        downEl.removeEventListener('pointerdown', onDown);
        downEl.removeEventListener('pointermove', onMove);
        downEl.removeEventListener('pointerup', onUp);
        downEl.removeEventListener('pointercancel', onCancel);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onCancel);
        var partnerState = active ? active.partnerState : null;
        endGesture();
        finishPartnerState(partnerState, false);
      }
    };
  }

  function bindBoard(gridEl, callbacks) {
    if (!gridEl) return { destroy: function () {} };
    var handle = attachGesture({ downEl: gridEl, boardGridEl: gridEl, callbacks: callbacks || {}, drag: !callbacks || callbacks.drag !== false, suppressMs: callbacks && callbacks.suppressMs, tapThreshold: callbacks && callbacks.tapThreshold, ghostThreshold: callbacks && callbacks.ghostThreshold });
    if (callbacks && callbacks.drag !== false) gridEl.dataset.swipe = '1';
    return handle;
  }
  function bindQueueDrag(container, callbacks) {
    if (!container) return { destroy: function () {} };
    var boardGridEl = document.getElementById('board-grid');
    return attachGesture({
      downEl: container,
      boardGridEl: boardGridEl,
      drag: true,
      callbacks: callbacks || {},
      fromInfo: function (event) {
        var target = event.target;
        var slot = target && typeof target.closest === 'function' ? target.closest('.jph-qslot.is-now') : null;
        if (!slot) return null;
        return { queue: true, el: slot };
      },
      ghostSource: function () { return queueFrontEl(container); }
    });
  }
  function bindHover(gridEl, callbacks) {
    if (!gridEl) return { destroy: function () {} };
    var onHover = (callbacks && callbacks.onHover) || function () {};
    var hovering = false;
    function clear() {
      if (hovering) { hovering = false; onHover(null); }
    }
    function onMove(event) {
      if (event.pointerType === 'touch' || lastModality === 'touch' || lastModality === 'keyboard') { clear(); return; }
      if (typeof (callbacks && callbacks.enabled) === 'function' && !callbacks.enabled()) { clear(); return; }
      var cell = cellFromTarget(event.target, gridEl);
      hovering = !!cell;
      onHover(cell);
    }
    function onLeave() {
      if (callbacks && typeof callbacks.onLeave === 'function') { callbacks.onLeave(); hovering = false; return; }
      clear();
    }
    gridEl.addEventListener('pointermove', onMove);
    gridEl.addEventListener('pointerleave', onLeave);
    return {
      destroy: function () {
        gridEl.removeEventListener('pointermove', onMove);
        gridEl.removeEventListener('pointerleave', onLeave);
      }
    };
  }
  function watchBoardFit(fn, els) {
    var raf = null;
    function schedule() {
      if (raf != null) return;
      raf = window.requestAnimationFrame(function () { raf = null; fn(); });
    }
    function onResize() { schedule(); }
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', onResize, { passive: true });
      window.visualViewport.addEventListener('scroll', onResize, { passive: true });
    }
    var observer = null;
    if (window.ResizeObserver) {
      var list = els || [
        document.getElementById('app'),
        document.querySelector('main'),
        document.getElementById('board-section'),
        document.getElementById('board-frame'),
        document.querySelector('.jph-queue-section') || document.querySelector('.queue-controls-section'),
        document.getElementById('powerup-bar')
      ];
      observer = new window.ResizeObserver(schedule);
      list.filter(Boolean).forEach(function (el) { observer.observe(el); });
    }
    return {
      destroy: function () {
        window.removeEventListener('resize', onResize);
        window.removeEventListener('orientationchange', onResize);
        if (window.visualViewport) {
          window.visualViewport.removeEventListener('resize', onResize);
          window.visualViewport.removeEventListener('scroll', onResize);
        }
        if (observer) observer.disconnect();
        if (raf != null) window.cancelAnimationFrame(raf);
      }
    };
  }
  var input = {
    modality: function () { return lastModality; },
    isHoverModality: function () { return lastModality === 'mouse' || lastModality === 'pen'; },
    cellAtPoint: cellAtPoint,
    swipeDir: swipeDir,
    dragGhost: dragGhost,
    bindBoard: bindBoard,
    bindQueueDrag: bindQueueDrag,
    bindHover: bindHover,
    watchBoardFit: watchBoardFit,
    shouldSuppressClick: function () { return Date.now() <= suppressClickUntil; }
  };

  /* ---------- Tutorial hand + toast ----------
     Merged from the former per-game JPH_TUTORIAL_TOAST_V1 /
     JPH_TUTORIAL_TOAST_OVERLAY_V1 injected scripts. Games pass
     { rule, noteIds?, destFinder? } via init(); hand elements and
     tutorial step logic stay in the game.
     - hands: emoji text replaced with the shared hand SVG
     - toasts: created with the game rule unless the hand already
       contains a game-created toast (Basestack-style cue hints),
       then adopted into a fixed layer that follows the hand's live
       rect (below the hand, above on the last row via clamping)
     - hand slide: destination from .tutorial-landing, else the
       registered destFinder, else the legacy global-name probe list
     - notes: legacy "preview-*" text stripped of Tap… instructions */
  var TUT_HAND_SVG = '<svg viewBox="0 0 32 32" width="28" height="28" fill="none"><path d="M13 4a2.5 2.5 0 0 1 2.5 2.5V15h1.5a2 2 0 0 1 2 2v1h1.5a2 2 0 0 1 2 2v1h1a2 2 0 0 1 2 2v3.5c0 3.5-2.8 5.5-6.5 5.5h-4.5c-2.8 0-4.8-1.4-6.2-3.7l-3-5.1a2.1 2.1 0 0 1 3.5-2.3l2.7 3.2V6.5A2.5 2.5 0 0 1 13 4Z" fill="#fbf9f5" stroke="#1f2421" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var tut = {
    installed: false,
    cfg: {},
    pairs: [],
    raf: 0,
    cleaning: false
  };
  var TUT_HAND_SELECTOR = '.tutorial-hand-cue, .tutorial-hand, .entry-handcue';
  var TUT_TOAST_SELECTOR = '.tutorial-toast, .tutorial-hint-toast';
  var TUT_DEFAULT_NOTE_IDS = ['preview-note', 'preview-text', 'preview-info', 'status-live', 'queue-subhint'];
  var TUT_PROBE_EXPRS = ['listLegalSlides(state.grid)', 'listLegalMoves(state.grid)', 'listLegalSeparations(state.grid)', 'listLegalSpreads(state.grid)', 'listLegalLeaps(state.grid)', 'allLegalSlides(state.grid)', 'listLegalSwaps(state.grid)', 'legalMovesNow()', 'legalSlidesNow()', 'legalLeapsNow()', 'legalSeparationsNow()', 'legalSpreadsNow()', 'legalDestsNow()', 'legalSwapsNow()', 'legalOrderedMoves(state.grid)', 'legalMoves(state.grid)'];

  function tutLayer() {
    var el = document.getElementById('jph-tutorial-toast-layer');
    if (!el) {
      el = document.createElement('div');
      el.id = 'jph-tutorial-toast-layer';
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;overflow:visible;';
      (document.body || document.documentElement).appendChild(el);
    }
    return el;
  }
  function tutHandFor(toast) {
    var el = toast.parentElement;
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.matches && el.matches(TUT_HAND_SELECTOR)) return el;
      el = el.parentElement;
    }
    return null;
  }
  function tutAnchorRect(pair) {
    var hand = pair.hand;
    if (!hand || !hand.isConnected) return null;
    try { return hand.getBoundingClientRect(); } catch (e) { return null; }
  }
  function tutPlace(pair) {
    var toast = pair.toast;
    var rect = pair.anchor ? pair.anchor() : null;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
      toast.style.visibility = 'hidden';
      return;
    }
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!vw || !vh) { toast.style.visibility = 'hidden'; return; }
    toast.style.position = 'fixed';
    toast.style.right = 'auto';
    toast.style.bottom = 'auto';
    toast.style.transform = 'none';
    toast.style.margin = '0';
    toast.style.pointerEvents = 'none';
    toast.style.zIndex = '1';
    toast.style.display = 'block';
    toast.style.visibility = 'visible';
    toast.style.maxWidth = Math.max(120, Math.min(200, vw - 16)) + 'px';
    var tw = toast.offsetWidth;
    var th = toast.offsetHeight;
    var key = [rect.left, rect.top, rect.width, rect.height, tw, th, vw, vh].join('|');
    if (pair.key === key) return;
    pair.key = key;
    var left = rect.left + rect.width / 2 - tw / 2;
    if (left + tw > vw - 8) left = vw - tw - 8;
    if (left < 8) left = 8;
    var top = rect.bottom + 6;
    if (top + th > vh - 8) top = rect.top - th - 6;
    if (top < 8) top = rect.bottom + 6;
    if (top + th > vh - 8) top = Math.max(8, vh - th - 8);
    if (top < 8) top = 8;
    toast.style.left = Math.round(left) + 'px';
    toast.style.top = Math.round(top) + 'px';
  }
  function tutForget(toast, removeNode) {
    for (var i = tut.pairs.length - 1; i >= 0; i--) {
      if (tut.pairs[i].toast === toast) {
        if (removeNode && toast.parentElement) toast.parentElement.removeChild(toast);
        tut.pairs.splice(i, 1);
      }
    }
  }
  function tutAdopt(toast) {
    var hand = tutHandFor(toast);
    var layer = tutLayer();
    tutForget(toast, false);
    for (var i = tut.pairs.length - 1; i >= 0; i--) {
      if (tut.pairs[i].hand === hand) {
        if (tut.pairs[i].toast.parentElement) tut.pairs[i].toast.parentElement.removeChild(tut.pairs[i].toast);
        tut.pairs.splice(i, 1);
      }
    }
    tut.pairs.push({
      toast: toast,
      hand: hand,
      anchor: hand ? function () { return tutAnchorRect({ hand: hand }); } : null,
      key: ''
    });
    layer.appendChild(toast);
  }
  function tutSync() {
    if (!document.body) return;
    var found = document.querySelectorAll(TUT_TOAST_SELECTOR);
    for (var i = 0; i < found.length; i++) {
      var toast = found[i];
      if (toast.parentElement && toast.parentElement.id === 'jph-tutorial-toast-layer') continue;
      tutAdopt(toast);
    }
    for (var j = tut.pairs.length - 1; j >= 0; j--) {
      var pair = tut.pairs[j];
      if (!pair.toast.isConnected) { tut.pairs.splice(j, 1); continue; }
      if (!pair.hand || !pair.hand.isConnected || !pair.hand.getClientRects().length) {
        if (pair.toast.parentElement) pair.toast.parentElement.removeChild(pair.toast);
        tut.pairs.splice(j, 1);
        continue;
      }
      tutPlace(pair);
    }
  }
  function tutTick() {
    tut.raf = 0;
    tutSync();
    if (tut.pairs.length) tut.raf = window.requestAnimationFrame(tutTick);
  }
  function tutQueue() {
    if (!tut.raf) tut.raf = window.requestAnimationFrame(tutTick);
  }
  function tutFindDest(sr, sc) {
    if (typeof tut.cfg.destFinder === 'function') {
      try {
        var direct = tut.cfg.destFinder(sr, sc);
        if (direct && direct.r != null) return direct;
      } catch (e) { /* fall through to probe list */ }
    }
    for (var i = 0; i < TUT_PROBE_EXPRS.length; i++) {
      var moves = null;
      try { moves = new Function('return (' + TUT_PROBE_EXPRS[i] + ')')(); } catch (e) { continue; }
      if (!moves || typeof moves.length !== 'number' || !moves.length) continue;
      var dests = {}, count = 0;
      for (var j = 0; j < moves.length; j++) {
        var m = moves[j];
        if (!m) continue;
        var f = m.from || m.a || m.source, tt = m.to || m.b || m.dest;
        if (!f || !tt || typeof f.r !== 'number' || typeof tt.r !== 'number') continue;
        var hit = null;
        if (f.r === sr && f.c === sc) hit = tt;
        else if (m.a && m.b && tt.r === sr && tt.c === sc) hit = f;
        if (hit && !(hit.r === sr && hit.c === sc)) { var k = hit.r + ',' + hit.c; if (!dests[k]) { dests[k] = hit; count++; } }
      }
      if (count === 1) return dests[Object.keys(dests)[0]];
      if (count > 1) return null;
    }
    return null;
  }
  function tutSetupSlide(hand) {
    try {
      var cell = hand.closest ? (hand.closest('[data-row]') || hand.parentElement) : hand.parentElement;
      if (!cell || !cell.dataset || cell.dataset.row === undefined) return;
      var sr = parseInt(cell.dataset.row, 10), sc = parseInt(cell.dataset.col, 10);
      if (isNaN(sr) || isNaN(sc)) return;
      var dest = null;
      var grid = document.getElementById('board-grid');
      if (grid) {
        var landing = grid.querySelector('.tutorial-landing');
        if (landing && landing !== cell && landing.dataset && landing.dataset.row !== undefined) {
          dest = { r: parseInt(landing.dataset.row, 10), c: parseInt(landing.dataset.col, 10) };
        }
      }
      if (!dest || isNaN(dest.r)) dest = tutFindDest(sr, sc);
      if (!dest) return;
      window.requestAnimationFrame(function () {
        try {
          var dcell = document.querySelector('#board-grid [data-row="' + dest.r + '"][data-col="' + dest.c + '"]');
          if (!dcell) return;
          var cr = cell.getBoundingClientRect(), dr = dcell.getBoundingClientRect();
          var dx = (dr.left + dr.width / 2) - (cr.left + cr.width / 2);
          var dy = (dr.top + dr.height / 2) - (cr.top + cr.height / 2);
          if (!dx && !dy) return;
          hand.style.setProperty('--hand-dx', dx + 'px');
          hand.style.setProperty('--hand-dy', dy + 'px');
          hand.classList.add('tutorial-hand-slide');
        } catch (e) { /* slide is cosmetic */ }
      });
    } catch (e) { /* slide is cosmetic */ }
  }
  function tutEnhance(hand) {
    if (!hand || hand.dataset.jphToast) return;
    hand.dataset.jphToast = '1';
    var txt = (hand.textContent || '').trim();
    if (txt === '👆' || txt === '☝' || txt === '👇') hand.innerHTML = TUT_HAND_SVG;
    if (!hand.querySelector(TUT_TOAST_SELECTOR) && tut.cfg.rule) {
      var t = document.createElement('span');
      t.className = 'tutorial-toast';
      t.textContent = tut.cfg.rule;
      hand.appendChild(t);
    }
    tutSetupSlide(hand);
    window.requestAnimationFrame(function () {
      try {
        var toast = hand.querySelector('.tutorial-toast');
        var cell = hand.closest ? (hand.closest('[data-row]') || hand.parentElement) : hand.parentElement;
        var grid = document.getElementById('board-grid');
        if (toast && cell && grid) {
          var cr = cell.getBoundingClientRect(), gr = grid.getBoundingClientRect();
          if (cr.right > gr.right - 56) toast.classList.add('tutorial-toast--edge-r');
          else if (cr.left < gr.left + 34) toast.classList.add('tutorial-toast--edge-l');
        }
      } catch (e) { /* edge class is cosmetic; overlay positioning clamps anyway */ }
    });
  }
  function tutCleanTapText(txt) {
    if (!txt || txt.indexOf('Tap') < 0) return txt;
    var kept = [];
    txt.split('·').forEach(function (seg) {
      var s = seg.replace(/Tap [^.]*\.|Tap [^.]*$/g, '');
      s = s.replace(/\s{2,}/g, ' ').replace(/^\s+|\s+$/g, '').replace(/^\.+|\.+$/g, '').replace(/(\.\s*){2,}/g, '. ').replace(/\s+\./g, '.');
      if (s) kept.push(s);
    });
    return kept.join(' · ').replace(/^\s+|\s+$/g, '').replace(/^\.+/, '');
  }
  function tutCleanNotes() {
    if (tut.cleaning) return;
    var ids = tut.cfg.noteIds || TUT_DEFAULT_NOTE_IDS;
    var anyHand = !!document.querySelector(TUT_HAND_SELECTOR);
    if (!anyHand) return;
    ids.forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      var txt = el.textContent || '';
      if (txt.indexOf('Tap') < 0) return;
      var cleaned = tutCleanTapText(txt);
      if (cleaned !== txt) {
        tut.cleaning = true;
        el.textContent = cleaned;
        tut.cleaning = false;
      }
    });
  }
  function tutScan() {
    document.querySelectorAll(TUT_HAND_SELECTOR).forEach(tutEnhance);
    tutCleanNotes();
    tutSync();
  }
  function tutStart() {
    tutScan();
    if (window.MutationObserver) {
      new MutationObserver(function () {
        tutScan();
        tutQueue();
      }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    }
    window.addEventListener('scroll', tutQueue, { passive: true });
    window.addEventListener('resize', tutQueue);
    window.addEventListener('orientationchange', tutQueue);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', tutQueue, { passive: true });
      window.visualViewport.addEventListener('scroll', tutQueue, { passive: true });
    }
    tutQueue();
  }
  var tutorial = {
    init: function (cfg) {
      if (cfg) { for (var k in cfg) tut.cfg[k] = cfg[k]; }
      if (tut.installed) { tutScan(); return; }
      tut.installed = true;
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', tutStart, { once: true });
      } else {
        tutStart();
      }
    },
    scan: tutScan
  };

  /* ---------- Board layers ----------
     Overlay grids stacked above the cells grid (z-scale in jph-common.css).
     makeLayer mirrors the board grid's tracks/gap; layerCell appends one
     aligned cell carrying data-row/data-col for shell lookups (tutorial). */
  function makeLayer(gridEl, name, rows, cols) {
    if (!gridEl) return null;
    var el = document.createElement('div');
    el.className = 'board-overlay board-overlay--' + name;
    el.id = 'board-' + name;
    el.setAttribute('aria-hidden', 'true');
    el.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';
    el.style.gridTemplateRows = 'repeat(' + rows + ', minmax(0, 1fr))';
    try { el.style.gap = getComputedStyle(gridEl).gap; } catch (e) { /* fall back to CSS gap */ }
    gridEl.appendChild(el);
    return el;
  }
  function layerCell(layerEl, r, c) {
    var cell = document.createElement('div');
    cell.className = 'board-overlay-cell';
    cell.dataset.row = String(r);
    cell.dataset.col = String(c);
    if (layerEl) layerEl.appendChild(cell);
    return cell;
  }

  /* ---------- Board presets: grid schedule + sawtooth density/blocker bands ----------
     One tunable source of truth per density class. Games register once:
       JPH.registerBoard({ densityClass: 'dense', blockerClass: 'standard' });
     and call JPH.boardDims / JPH.tileCount / JPH.blockerCount during generation.
     Both band edges follow the scoring sawtooth: +rise per level, −rise at dip
     levels (6, 11, 16, …), band width preserved, caps clamp both edges.
     Distribution logic (which tiles, where blockers sit, planted setups,
     rejection guarantees) stays per-game.                                   */
/*BOARD_PRESETS_BEGIN*/
  var BOARD_PRESETS = {
    standard:  { tileLow: 30, tileHigh0: 35, tileRise: 0.5, tileCapHigh: 55 },
    dense:     { tileLow: 40, tileHigh0: 45, tileRise: 0.5, tileCapHigh: 60 },
    sparse:    { tileLow: 15, tileHigh0: 20, tileRise: 0.5, tileCapHigh: 35 },
    veryDense: { tileLow: 60, tileHigh0: 65, tileRise: 0.5, tileCapHigh: 85 },
    stack:     { tileLow: 45, tileHigh0: 50, tileRise: 0.5, tileCapHigh: 65 },
    absolute:  { tileLow: 15, tileHigh0: 20, tileRise: 0.5, tileCapHigh: 35 }
  };
  var BLOCKER_PRESETS = {
    standard: { low0: 4, high0: 7, rise: 0.25, capLow: 8, capHigh: 11, fromLevel: 2 },
    slide:    { low0: 2, high0: 5, rise: 0.25, capLow: 4, capHigh: 7, fromLevel: 5 },
    none:     { low0: 0, high0: 0, rise: 0, capLow: 0, capHigh: 0, fromLevel: 999 }
  };
  var registeredBoard = { densityClass: 'standard', blockerClass: 'standard', maxTiles: null, tileCapHigh: null };
  function registerBoard(cfg) {
    if (!cfg) return;
    if (cfg.densityClass && BOARD_PRESETS[cfg.densityClass]) registeredBoard.densityClass = cfg.densityClass;
    if (cfg.blockerClass && BLOCKER_PRESETS[cfg.blockerClass]) registeredBoard.blockerClass = cfg.blockerClass;
    if (cfg.maxTiles != null) registeredBoard.maxTiles = cfg.maxTiles;
    if (cfg.tileCapHigh != null) registeredBoard.tileCapHigh = cfg.tileCapHigh;
  }
  function boardClass() {
    return { densityClass: registeredBoard.densityClass, blockerClass: registeredBoard.blockerClass, maxTiles: registeredBoard.maxTiles, tileCapHigh: registeredBoard.tileCapHigh };
  }
  function boardDims(level) {
    var lv = Math.max(1, Math.floor(Number(level)) || 1);
    if (lv <= 1) return { rows: 5, cols: 5 };
    var CYCLE = [{ rows: 7, cols: 7 }, { rows: 7, cols: 8 }, { rows: 8, cols: 8 }, { rows: 8, cols: 7 }];
    var d = CYCLE[(lv - 2) % 4];
    return { rows: d.rows, cols: d.cols };
  }
  function sawtoothOffset(level, rise, startLevel) {
    var lv = Math.max(1, Math.floor(Number(level)) || 1);
    var start = Math.max(1, Math.floor(Number(startLevel)) || 2);
    if (lv <= start) return 0;
    var steps = lv - start;
    var dips = Math.floor((lv - 1) / 5) - Math.floor((start - 1) / 5);
    return rise * steps - 2 * rise * dips;
  }
  function tileBand(presetId, level) {
    var p = BOARD_PRESETS[presetId] || BOARD_PRESETS.standard;
    var capHigh = p.tileCapHigh;
    if (presetId === registeredBoard.densityClass && registeredBoard.tileCapHigh != null) {
      capHigh = Math.min(capHigh, registeredBoard.tileCapHigh);
    }
    var off = sawtoothOffset(level, p.tileRise, 2);
    var width = p.tileHigh0 - p.tileLow;
    var high = Math.min(capHigh, p.tileHigh0 + off);
    var low = Math.min(capHigh - width, p.tileLow + off);
    if (low > high) low = high;
    return { low: low / 100, high: high / 100 };
  }
  function densityFraction(presetId, level, rng) {
    var band = tileBand(presetId, level);
    var r = rng ? rng() : Math.random();
    return band.low + r * (band.high - band.low);
  }
  function tileCount(presetId, level, playableCells, rng) {
    var cells = Math.max(0, Math.floor(Number(playableCells) || 0));
    var n = Math.round(densityFraction(presetId, level, rng) * cells);
    var cap = (BOARD_PRESETS[presetId] && BOARD_PRESETS[presetId].maxTiles != null)
      ? BOARD_PRESETS[presetId].maxTiles
      : (presetId === registeredBoard.densityClass ? registeredBoard.maxTiles : null);
    if (cap != null) n = Math.min(n, cap);
    return Math.max(0, Math.min(cells, n));
  }
  function blockerBand(presetId, level) {
    var p = BLOCKER_PRESETS[presetId] || BLOCKER_PRESETS.standard;
    var lv = Math.max(1, Math.floor(Number(level)) || 1);
    if (lv < p.fromLevel) return { low: 0, high: 0 };
    var off = sawtoothOffset(lv, p.rise, p.fromLevel);
    return {
      low: Math.min(p.capLow, p.low0 + off) / 100,
      high: Math.min(p.capHigh, p.high0 + off) / 100
    };
  }
  function blockerCount(presetId, level, totalCells, rng) {
    var cells = Math.max(0, Math.floor(Number(totalCells) || 0));
    var band = blockerBand(presetId, level);
    if (!band.high) return 0;
    var r = rng ? rng() : Math.random();
    var n = Math.round((band.low + r * (band.high - band.low)) * cells);
    return Math.max(1, Math.min(cells, n));
  }
  /* Chain/wave scoring multiplier: linear compressed, uncapped.
     Wave1 x1, wave2 x1.5, wave3 x2, wave4 x2.5, wave6 x3.5, wave8 x4.5. */
  function chainMultiplier(wave) {
    var w = Math.max(1, Math.floor(Number(wave)) || 1);
    return 1 + 0.5 * (w - 1);
  }
  /* Format an APPLIED wave multiplier for display labels: 1.5 -> "1.5", 2 -> "2".
     Games must pass the same multiplier value used to compute the wave's points
     (usually chainMultiplier(wave); lmatch uses Math.min(wave, 3); fixed waves use 1). */
  function fmtMult(m) {
    var n = Number(m);
    if (!isFinite(n)) return '1';
    return String(Math.round(n * 100) / 100);
  }
  /* Score-popup combo chip text for an applied multiplier, or null when <= 1. */
  function chainChipText(mult) {
    var n = Number(mult);
    if (!isFinite(n) || n <= 1) return null;
    return fmtMult(n) + '\u00D7 CHAIN';
  }
  /* Per-class target-score raise offsetting denser prepopulation.
     Level 1 is exempt (tutorial targets unchanged). */
  var TARGET_CLASS_FACTORS = {
    standard: 1.25,
    dense: 1.25,
    sparse: 1.15,
    veryDense: 1.1,
    stack: 1.25,
    absolute: 1.0
  };
  function targetClassFactor(densityClass) {
    var id = densityClass || registeredBoard.densityClass;
    var f = TARGET_CLASS_FACTORS[id];
    return f != null ? f : 1;
  }
  function applyTargetFactor(level, baseMultiplier) {
    var lv = Math.max(1, Math.floor(Number(level)) || 1);
    if (lv <= 1) return baseMultiplier;
    return baseMultiplier * targetClassFactor();
  }
  /* Canonical base multiplier (pre-density-factor), shared by all games:
     Levels 1-30 sawtooth (+1 per level, -3 cumulative after every 5th
     level, i.e. net -2 at each block start: 15, 16, ..., 19, 17, ...,
     29 at L30); Level 31+ a seeded 25+-3 band (22..28, deterministic
     per level). Games delegate their local ...Base functions here and
     apply JPH.applyTargetFactor (or targetMultiplier) on top. */
  function targetMultiplierBase(level, rng) {
    var lv = Math.max(1, Math.floor(Number(level)) || 1);
    if (lv >= 31) {
      var r = rng ? rng() : mulberry32(((lv * 2654435761) >>> 0))();
      return 22 + Math.floor(r * 7);
    }
    return 15 + (lv - 1) - 3 * Math.floor((lv - 1) / 5);
  }
  function targetMultiplier(level, densityClass, rng) {
    var lv = Math.max(1, Math.floor(Number(level)) || 1);
    var base = targetMultiplierBase(lv, rng);
    if (lv <= 1) return base;
    return base * targetClassFactor(densityClass);
  }
  /* Action budget: a sawtooth on the same 5-level cycle as the scoring
     sawtooth — 1.6x expected placements at cycle start (levels 1, 6, 11…)
     falling linearly to 1.2x at every 5th level, so a perfect player
     (scoring exactly epp per action) finishes having used 62.5% -> 83.3%
     of the budget. Expected placements =
     targetScore / epp, where epp is the game's AVG_POINTS_PER_PLACEMENT
     (already folds in the expected JPH.chainMultiplier wave factor).
     Level 1 is a flat 100. epp falsy (games without an epp model) falls
     back to the canonical targetMultiplier placements.
     actionFraction (0.60 -> 0.85) is retained exported for compatibility
     but no longer drives the budget. */
  function actionFraction(level) {
    var lv = Math.max(1, Math.floor(Number(level)) || 1);
    return 0.60 + 0.0625 * ((lv - 1) % 5);
  }
  function actionMultiplier(level) {
    var lv = Math.max(1, Math.floor(Number(level)) || 1);
    return (16 - ((lv - 1) % 5)) / 10;
  }
  function actionBudget(level, targetScore, epp) {
    var lv = Math.max(1, Math.floor(Number(level)) || 1);
    if (lv <= 1) return 100;
    var placements = (Number(epp) > 0)
      ? (Number(targetScore) || 0) / Number(epp)
      : targetMultiplier(lv);
    return Math.ceil(actionMultiplier(lv) * placements - 1e-9);
  }
  function actionsLeftFor(level, targetScore, epp, used, bonus) {
    return Math.max(0, actionBudget(level, targetScore, epp) + (Number(bonus) || 0) - (Number(used) || 0));
  }
  function actionsExhausted(level, targetScore, epp, used, bonus) {
    return (Number(used) || 0) >= actionBudget(level, targetScore, epp) + (Number(bonus) || 0);
  }
  /* After a game's own showGameOverOverlay(), rewrite its texts for an
     out-of-actions loss (overlay element ids are the shared contract). */
  function markActionsOutOverlay(score, targetScore, actionWord) {
    try {
      var ey = document.getElementById('overlay-eyebrow');
      var ti = document.getElementById('overlay-title');
      var de = document.getElementById('overlay-desc');
      if (ey) ey.textContent = 'Out of Actions';
      if (ti) ti.textContent = 'No ' + (actionWord || 'Moves') + ' Left';
      if (de) de.textContent = 'Revive for +10 moves.';
    } catch (e) { /* cosmetic */ }
  }
/*BOARD_PRESETS_END*/

  /* ---------- Public API ---------- */
  injectDurVars();
  window.JPH = {
    DUR: DUR,
    EASE: EASE,
    EASE_JUICY: EASE_JUICY,
    SVG_NS: SVG_NS,
    reducedMotion: reducedMotion,
    sleep: sleep,
    sleepFor: sleepFor,
    mulberry32: mulberry32,
    nextInt: nextInt,
    nextIntRange: nextIntRange,
    shuffledPositions: shuffledPositions,
    svgEl: svgEl,
    registerTiles: registerTiles,
    registerBoard: registerBoard,
    boardClass: boardClass,
    BOARD_PRESETS: BOARD_PRESETS,
    BLOCKER_PRESETS: BLOCKER_PRESETS,
    boardDims: boardDims,
    sawtoothOffset: sawtoothOffset,
    tileBand: tileBand,
    blockerBand: blockerBand,
    densityFraction: densityFraction,
    tileCount: tileCount,
    blockerCount: blockerCount,
    chainMultiplier: chainMultiplier,
    fmtMult: fmtMult,
    chainChipText: chainChipText,
    TARGET_CLASS_FACTORS: TARGET_CLASS_FACTORS,
    targetClassFactor: targetClassFactor,
    applyTargetFactor: applyTargetFactor,
    targetMultiplierBase: targetMultiplierBase,
    targetMultiplier: targetMultiplier,
    actionFraction: actionFraction,
    actionMultiplier: actionMultiplier,
    actionBudget: actionBudget,
    actionsLeftFor: actionsLeftFor,
    actionsExhausted: actionsExhausted,
    markActionsOutOverlay: markActionsOutOverlay,
    paintTile: paintTile,
    palette: resolvePalette,
    paintDecor: paintDecor,
    renderQueue: renderQueue,
    queueFrontEl: queueFrontEl,
    queueFrontParts: queueFrontParts,
    queueSlotEl: queueSlotEl,
    cellEl: cellEl,
    makeLayer: makeLayer,
    layerCell: layerCell,
    prepareFlight: prepareFlight,
    preparePairFlight: preparePairFlight,
    flightAll: flightAll,
    shiftAndSpawn: shiftAndSpawn,
    usefulFrontQueue: usefulFrontQueue,
    fitBoard: fitBoard,
    syncOverlayCompact: syncOverlayCompact,
    spawnScorePopup: spawnScorePopup,
    updateHUD: updateHUD,
    showHintToast: showHintToast,
    bindHintTaps: bindHintTaps,
    startIdleHints: startIdleHints,
    stopIdleHints: stopIdleHints,
    showPowerupFeedback: showPowerupFeedback,
    clearPowerupFeedback: clearPowerupFeedback,
    bridge: bridge,
    input: input,
    tutorial: tutorial,
    // flat aliases for convenience
    bindBoard: bindBoard,
    bindQueueDrag: bindQueueDrag,
    bindHover: bindHover,
    watchBoardFit: watchBoardFit
  };
})();
