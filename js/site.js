/* Shared chrome: hamburger menu + footer year. Loaded on every page. */
(function () {
  var yearEl = document.querySelector('[data-year]');
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());

  // Firebase Web Analytics (lazy async loader; see js/analytics.js).
  try {
    if (!document.querySelector('script[data-jayka-analytics]')) {
      var a = document.createElement('script');
      a.src = '/js/analytics.js';
      a.async = true;
      a.setAttribute('data-jayka-analytics', '');
      document.head.appendChild(a);
    }
  } catch (e) { /* analytics is best-effort only */ }

  // Google Play outbound-click tracking (hub badge + mobile-games cards).
  // Delegated so it covers every Play link; never blocks navigation.
  try {
    document.addEventListener('click', function (ev) {
      var a = ev.target && ev.target.closest ? ev.target.closest('a[href*="play.google.com/store/apps/details"]') : null;
      if (!a) return;
      var appId = a.getAttribute('data-app-id');
      if (!appId) {
        var m = /[?&]id=([^&]+)/.exec(a.href || '');
        appId = m ? decodeURIComponent(m[1]) : '';
      }
      var data = {
        cta_placement: a.getAttribute('data-cta') || 'play_link',
        app_id: appId,
        link_url: a.href
      };
      try {
        if (typeof window.__jaykaWebAnalytics === 'function') window.__jaykaWebAnalytics('play_store_click', data);
        else (window.__jaykaPendingAnalytics = window.__jaykaPendingAnalytics || []).push(['play_store_click', data]);
      } catch (e) { /* best-effort only */ }
    });
  } catch (e) { /* best-effort only */ }

  var btn = document.querySelector('.menu-btn');
  var panel = document.querySelector('.menu-panel');
  if (!btn || !panel) return;

  function open() {
    panel.hidden = false;
    panel.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    btn.setAttribute('aria-label', 'Close menu');
  }
  function close(returnFocus) {
    panel.hidden = true;
    panel.classList.add('hidden');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', 'Open menu');
    if (returnFocus) btn.focus();
  }
  function isOpen() { return btn.getAttribute('aria-expanded') === 'true'; }

  btn.addEventListener('click', function (ev) {
    ev.stopPropagation();
    if (isOpen()) close(false); else open();
  });
  panel.addEventListener('click', function (ev) {
    if (ev.target.closest('a, button')) close(false);
  });
  document.addEventListener('click', function (ev) {
    if (isOpen() && !panel.contains(ev.target)) close(false);
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && isOpen()) close(true);
  });
})();
