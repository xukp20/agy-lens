(() => {
  "use strict";
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});

  /**
   * AGY Lens — Pluggable Frontend API Transport Layer.
   *
   * Defaults to `window.sidecar.fetch` (Desktop Sidecar) or relative `fetch`
   * (Standalone / Companion Web). Supports registering a custom transport hook
   * (e.g. `window.__AGY_LENS_API_TRANSPORT__`) for v1.16 MCP App `postMessage` bridge.
   */
  function createApiClient({ transport = null } = {}) {
    let customTransport = typeof transport === 'function' ? transport : null;

    function setTransport(fn) {
      customTransport = typeof fn === 'function' ? fn : null;
    }

    function resolveTransport() {
      if (customTransport) return customTransport;
      if (typeof window !== 'undefined') {
        if (typeof window.__AGY_LENS_API_TRANSPORT__ === 'function') {
          return window.__AGY_LENS_API_TRANSPORT__;
        }
        if (window.sidecar && typeof window.sidecar.fetch === 'function') {
          return (path, options) => window.sidecar.fetch(path, options);
        }
      }
      return (path, options) => {
        const rel = typeof path === 'string' && path.startsWith('/') ? '.' + path : path;
        return fetch(rel, options);
      };
    }

    function apiRequest(path, options = {}) {
      const fn = resolveTransport();
      return fn(path, options);
    }

    async function requestJson(path, options = {}) {
      const res = await apiRequest(path, options);
      if (!res || !res.ok) {
        let msg = `${res?.status ?? 'ERR'}`;
        try {
          const errBody = await res.json();
          if (errBody && errBody.error) msg = errBody.error;
        } catch {
          // ignore non-json error body
        }
        const err = new Error(`${path}: ${msg}`);
        err.status = Number(res?.status || 0);
        throw err;
      }
      return res.json();
    }

    function getJson(path) {
      return requestJson(path, { method: 'GET' });
    }

    function postJson(path, body) {
      return requestJson(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    }

    function patchJson(path, body) {
      return requestJson(path, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    }

    return {
      apiRequest,
      requestJson,
      getJson,
      postJson,
      patchJson,
      setTransport,
    };
  }

  M.apiClient = { createApiClient };
})();
