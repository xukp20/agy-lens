(function () {
  'use strict';
  var root = document.documentElement;
  if (!root) return;

  // 1. Explicit URL ?theme=dark|light takes highest priority (never persisted).
  try {
    var qp = new URLSearchParams(window.location.search).get('theme');
    if (qp === 'dark' || qp === 'light') {
      root.dataset.themeOverride = qp;
      root.dataset.theme = qp;
      if (typeof window.__AGY_LENS_SET_THEME__ === 'function') {
        window.__AGY_LENS_SET_THEME__(qp, false);
      }
      return;
    }
  } catch (_) {}

  // 2. Restore cached host CSS variables & theme before first paint on Sidecar reload.
  var isBrowserHost = typeof window.__AGY_LENS_SET_THEME__ === 'function';
  if (!isBrowserHost) {
    try {
      var rawHost = window.sessionStorage && window.sessionStorage.getItem('agy-lens-host-theme-cache-v1');
      if (rawHost) {
        var parsed = JSON.parse(rawHost);
        var hasHostBg = Boolean(root.style.getPropertyValue('--background').trim());
        if (!hasHostBg && parsed && typeof parsed === 'object') {
          if (parsed.vars && typeof parsed.vars === 'object') {
            for (var k in parsed.vars) {
              if (
                Object.prototype.hasOwnProperty.call(parsed.vars, k) &&
                k.indexOf('--') === 0 &&
                typeof parsed.vars[k] === 'string' &&
                parsed.vars[k]
              ) {
                root.style.setProperty(k, parsed.vars[k]);
              }
            }
          }
          if (parsed.theme === 'dark' || parsed.theme === 'light') {
            root.dataset.theme = parsed.theme;
          }
        }
      }
    } catch (_) {}
  }

  // 3. Apply cached user theme override immediately so dark skeletons never flash light.
  try {
    var cachedMode = window.localStorage && window.localStorage.getItem('agy-lens-theme-mode-v1');
    if (cachedMode === 'dark' || cachedMode === 'light') {
      root.dataset.themeOverride = cachedMode;
      root.dataset.theme = cachedMode;
      if (isBrowserHost) {
        window.__AGY_LENS_SET_THEME__(cachedMode, false);
      }
    }
  } catch (_) {}
})();
