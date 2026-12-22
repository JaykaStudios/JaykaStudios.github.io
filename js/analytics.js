/* Firebase Web Analytics — puzzlehubweb (web project, separate from the
   Android app's Firebase project). Loaded lazily by js/site.js on website
   pages and by games/jph-shell.js for browser play (no native bridge).
   Games call window.__jaykaWebAnalytics(name, data); events queue until
   the SDK modules arrive. Best-effort: failures never affect the page. */
(function () {
  if (window.__jaykaAnalyticsBooted) return;
  window.__jaykaAnalyticsBooted = true;

  var firebaseConfig = {
    apiKey: "AIzaSyDCuvFL7vWUXnCHr0MY3PRbUPhcH9iFXrY",
    authDomain: "puzzlehubweb.firebaseapp.com",
    projectId: "puzzlehubweb",
    storageBucket: "puzzlehubweb.firebasestorage.app",
    messagingSenderId: "697325889708",
    appId: "1:697325889708:web:6c53097b9637054d415709",
    measurementId: "G-E64VJ5KC9E"
  };
  var APP_SDK = "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
  var ANALYTICS_SDK = "https://www.gstatic.com/firebasejs/13.5.1/firebase-analytics.js";

  var analytics = null, logEvent = null, loading = null, queue = [];

  function gameId() {
    var m = location.pathname.match(/\/games\/([a-z0-9-]+)(?:\.html)?\/?$/i);
    return m ? m[1] : null;
  }
  function gameName(gid) {
    var t = "";
    try {
      var el = document.querySelector(".jph-title");
      if (el && el.textContent) t = el.textContent.trim();
      if (!t && document.title) t = document.title.split("\u2014")[0].trim();
    } catch (e) { /* fall through to the slug */ }
    return t ? t.slice(0, 100) : gid;
  }
  function enrich(data) {
    var out = {}, gid = gameId(), n = 1;
    if (gid) { out.game_id = gid; n++; }
    var gn = gid ? gameName(gid)
      : (data && typeof data.game_name === "string" && data.game_name ? data.game_name.slice(0, 100) : null);
    if (gn) { out.game_name = gn; n++; }
    var lvl = data ? data.level : null;
    var lvlNum = (typeof lvl === "number" && isFinite(lvl)) ? lvl
      : (typeof lvl === "string" && /^\d+$/.test(lvl.trim()) ? parseInt(lvl, 10) : null);
    if (lvlNum !== null) { out.level_name = "Level " + lvlNum; n++; }
    else if (data && typeof data.level_name === "string" && data.level_name) { out.level_name = data.level_name.slice(0, 100); n++; }
    out.platform = "web";
    for (var k in data) {
      if (n >= 25) break;
      if (k === "game_id" || k === "game_name" || k === "level_name" || k === "platform") continue;
      var v = data[k], t = typeof v;
      if (t === "string") out[k] = v.slice(0, 100);
      else if (t === "number" || t === "boolean") out[k] = v;
      else continue;
      n++;
    }
    return out;
  }
  function flush() {
    while (queue.length && analytics && logEvent) {
      var item = queue.shift();
      try { logEvent(analytics, item[0], item[1]); } catch (e) { /* drop */ }
    }
  }
  function ensure() {
    if (analytics || loading) return;
    loading = Promise.all([import(APP_SDK), import(ANALYTICS_SDK)]).then(function (mods) {
      var app = mods[0].initializeApp(firebaseConfig);
      analytics = mods[1].getAnalytics(app);
      logEvent = mods[1].logEvent;
      flush();
    }).catch(function () { queue.length = 0; loading = null; });
  }

  window.__jaykaWebAnalytics = function (name, data) {
    try {
      if (typeof name !== "string" || !name) return;
      queue.push([name.slice(0, 40), enrich(data || {})]);
      ensure();
    } catch (e) { /* best-effort only */ }
  };

  // Drain anything the shell queued before this file executed.
  if (Array.isArray(window.__jaykaPendingAnalytics)) {
    while (window.__jaykaPendingAnalytics.length) {
      var p = window.__jaykaPendingAnalytics.shift();
      window.__jaykaWebAnalytics(p[0], p[1]);
    }
  }
  ensure(); // start SDK load now (async); getAnalytics sends page_view
})();
