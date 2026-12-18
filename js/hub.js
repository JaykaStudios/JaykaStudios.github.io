/* Jayka's Puzzle Hub — search / For You / Popular / New, per html_plan §8. */
(function () {
  'use strict';

  var VALID_TAGS = ['for-you', 'popular', 'new'];
  var params = new URLSearchParams(location.search);
  var state = {
    query: params.get('q') || '',
    tag: VALID_TAGS.indexOf(params.get('tag')) >= 0 ? params.get('tag') : 'for-you',
    lastPlayed: readMap('jph:history:v1'),
    progress: readMap('jph:progress:v1')
  };

  var grid = document.getElementById('grid');
  var empty = document.getElementById('empty');
  var searchBox = document.getElementById('search-box');
  var input = document.getElementById('search-input');
  var clearBtn = document.getElementById('clear-search');
  var pills = Array.prototype.slice.call(document.querySelectorAll('.pill'));
  var prevIds = new Set();

  function readMap(key) {
    try {
      var v = JSON.parse(localStorage.getItem(key));
      return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    } catch (e) { return {}; }
  }
  function writeHistory() {
    try { localStorage.setItem('jph:history:v1', JSON.stringify(state.lastPlayed)); } catch (e) {}
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function orderIndex(order) {
    var m = {};
    order.forEach(function (id, i) { m[id] = i; });
    return m;
  }
  var popularIdx = orderIndex(POPULAR_ORDER);
  var newIdx = orderIndex(NEW_ORDER);
  function popIdx(id) { return id in popularIdx ? popularIdx[id] : POPULAR_ORDER.length; }

  function filtered() {
    var q = state.query.trim().toLowerCase();
    var list = GAMES.filter(function (g) {
      if (state.tag === 'new' && state.lastPlayed[g.id] != null) return false;
      if (!q) return true;
      return g.title.toLowerCase().indexOf(q) >= 0 || (g.tagline || '').toLowerCase().indexOf(q) >= 0;
    });
    if (state.tag === 'for-you') {
      list.sort(function (a, b) {
        var ta = state.lastPlayed[a.id] != null ? state.lastPlayed[a.id] : -Infinity;
        var tb = state.lastPlayed[b.id] != null ? state.lastPlayed[b.id] : -Infinity;
        if (tb !== ta) return tb - ta;
        return popIdx(a.id) - popIdx(b.id);
      });
    } else if (state.tag === 'popular') {
      list.sort(function (a, b) { return popIdx(a.id) - popIdx(b.id); });
    } else {
      list.sort(function (a, b) {
        var na = a.id in newIdx ? newIdx[a.id] : POPULAR_ORDER.length + popIdx(a.id);
        var nb = b.id in newIdx ? newIdx[b.id] : POPULAR_ORDER.length + popIdx(b.id);
        return na - nb;
      });
    }
    return list;
  }

  function cardHTML(g, i) {
    var isNew = !prevIds.has(g.id);
    var style = isNew ? ' style="animation-delay:' + (Math.min(i, 6) * 45) + 'ms"' : '';
    var cls = isNew ? 'game-card card-in' : 'game-card';
    var lvl = parseInt(state.progress[g.id], 10);
    if (!(lvl >= 1)) lvl = 1;
    return '<a class="' + cls + '"' + style + ' href="' + esc(g.href) + '" data-game-id="' + esc(g.id) +
      '" aria-label="Play ' + esc(g.title) + '">' +
      '<img class="game-icon" src="' + esc(g.icon) + '" alt="" width="152" height="152" loading="lazy" decoding="async">' +
      '<span class="game-title">' + esc(g.title) + '</span>' +
      '<span class="game-level">Level ' + lvl + '</span></a>';
  }

  function renderEmpty() {
    var title, hint, showClear = true;
    if (state.tag === 'new' && !state.query.trim()) {
      title = "You've played every new game";
      hint = 'Played games still live under Popular and For You.';
      showClear = false;
    } else if (state.query.trim()) {
      title = 'No matches for "' + state.query.trim() + '"';
      hint = 'Try another keyword or clear your search.';
    } else {
      title = 'No puzzles available yet';
      hint = 'Try another keyword or clear your search.';
    }
    document.getElementById('empty-title').textContent = title;
    document.getElementById('empty-hint').textContent = hint;
    document.getElementById('empty-clear').classList.toggle('hidden', !showClear);
    grid.classList.add('hidden');
    empty.classList.remove('hidden');
  }

  function syncURL() {
    var p = new URLSearchParams();
    p.set('tag', state.tag);
    if (state.query) p.set('q', state.query);
    history.replaceState(null, '', '?' + p.toString());
  }

  function render() {
    state.progress = readMap('jph:progress:v1');
    var list = filtered();
    pills.forEach(function (p) {
      var on = p.dataset.tag === state.tag;
      p.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    var hasQ = state.query.length > 0;
    searchBox.classList.toggle('has-text', hasQ);
    clearBtn.classList.toggle('hidden', !hasQ);
    if (input.value !== state.query) input.value = state.query;

    if (!list.length) {
      prevIds = new Set();
      renderEmpty();
    } else {
      empty.classList.add('hidden');
      grid.classList.remove('hidden');
      grid.innerHTML = list.map(cardHTML).join('');
      prevIds = new Set(list.map(function (g) { return g.id; }));
    }
    syncURL();
  }

  function recordPlay(id) {
    state.lastPlayed[id] = Date.now();
    writeHistory();
  }

  input.addEventListener('input', function () {
    state.query = input.value;
    render();
  });
  input.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter') input.blur();
  });
  clearBtn.addEventListener('click', function () {
    state.query = '';
    render();
    input.focus();
  });
  pills.forEach(function (p) {
    p.addEventListener('click', function () {
      if (state.tag === p.dataset.tag) return;
      state.tag = p.dataset.tag;
      render();
    });
  });
  document.getElementById('empty-clear').addEventListener('click', function () {
    state.query = '';
    render();
    input.focus();
  });
  grid.addEventListener('click', function (ev) {
    var a = ev.target.closest('[data-game-id]');
    if (a) recordPlay(a.dataset.gameId);
  });
  window.addEventListener('popstate', function () {
    var p2 = new URLSearchParams(location.search);
    state.tag = VALID_TAGS.indexOf(p2.get('tag')) >= 0 ? p2.get('tag') : 'for-you';
    state.query = p2.get('q') || '';
    render();
  });

  render();
})();
