(() => {
  'use strict';
  const M = window.__AGY_LENS_MODULES__;
  const { getJson } = M.apiClient.createApiClient();
  const { esc } = M.format.createFormatHelpers({});
  const body = document.getElementById('settings-body');
  let expanded = false;
  let pending = false;
  let result = null;
  let message = '';

  function size(bytes) {
    if (bytes == null) return '—';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${Math.round(bytes / 1024)} KiB`;
    return `${(bytes / 1048576).toFixed(1)} MiB`;
  }

  function summary({ doctor: d, source }) {
    const { index, storage, sync, issues } = result;
    const ready = (key) => index.ready[key] ? d.ready : d.unconfirmed;
    const row = (label, ...values) => `
      <div class="doctor-row"><span>${label}</span>
        <div>${values.map((value) => `<span>${value}</span>`).join('')}</div>
      </div>`;
    const items = new Set(issues.map(({ code, detail, severity }) => {
      let text = d.issues[code] || detail;
      if (code === 'source_missing' || code === 'source_unreadable') {
        const field = code.slice('source_'.length);
        const counts = ['desktop', 'cli'].filter((s) => index.bySource?.[s]?.[field] > 0)
          .map((s) => `${source[s]} ${index.bySource[s][field]}`);
        if (counts.length) text += ' ' + counts.join(' · ');
      }
      return `<li class="${severity === 'error' ? 'bad' : 'warn'}">${esc(text)}</li>`;
    }));
    return `
      <div class="doctor-summary num">
        ${row(d.index, `${source.desktop} · ${ready('desktop')}`, `${source.cli} · ${ready('cli')}`)}
        ${row(d.storage, size(storage.dbBytes), `${d.wal} · ${size(storage.walBytes)}`)}
        ${'quickCheck' in storage ? row(d.check, storage.quickCheck == null ? '—' : storage.quickCheck === 'ok' ? d.ok : d.error) : ''}
        ${row(d.sync, `${d.peers} ${esc(sync.peerCount)}`, `${d.stale} ${esc(sync.staleCount)}`, `${d.fork} · ${sync.forkDetected ? d.yes : d.no}`)}
      </div>
      ${items.size ? `<ul class="doctor-issues">${[...items].join('')}</ul>` : ''}`;
  }

  function render() {
    const slot = document.getElementById('settings-doctor-slot');
    if (!slot) return;
    const lang = M.i18n.I18N[document.documentElement.lang];
    const d = lang.doctor;
    const focus = document.activeElement?.dataset?.doctor;
    const tone = result?.severity === 'error' ? 'bad' : result?.severity === 'warn' ? 'warn' : 'ok';
    const status = pending ? d.loading : message === 'failed' ? d.failed : lang.common[message];
    slot.innerHTML = `
      <section class="set-section">
        <div class="set-title-row">
          <button type="button" class="sync-section-toggle ${expanded ? 'open' : ''}" data-doctor="toggle"
            aria-expanded="${expanded}" aria-controls="doctor-panel">
            <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
            <span class="set-title">${d.title}</span>
          </button>
          ${result ? `<span class="pill ${tone}">${d[result.severity]}</span>` : ''}
        </div>
        <div id="doctor-panel" class="set-card ${expanded ? '' : 'hidden'}" aria-busy="${pending}">
          ${result ? summary(lang) : ''}
          <div class="doctor-actions">
            ${['run', 'deep', 'copy'].map((key) => `
              <button type="button" class="btn-xs" data-doctor="${key}"
                ${pending || (key === 'copy' && !result) ? 'disabled' : ''}>${d[key]}</button>`).join('')}
          </div>
          ${status ? `<div role="status" class="muted-note ${message && message !== 'copied' ? 'bad' : ''}">${status}</div>` : ''}
        </div>
      </section>`;
    if (focus) slot.querySelector(`[data-doctor="${focus}"]`).focus({ preventScroll: true });
  }

  body.addEventListener('click', async (event) => {
    const action = event.target.closest('[data-doctor]')?.dataset.doctor;
    if (!action) return;
    if (action === 'toggle') {
      expanded = !expanded;
      if (!expanded || pending) return render();
    }
    if (pending) return;
    if (action === 'copy') {
      // The doctor endpoint projects only redacted fields. Copy the displayed snapshot.
      const ok = await M.format.copyTextToClipboard(JSON.stringify(result, null, 2));
      message = ok ? 'copied' : 'copyFailed';
      return render();
    }
    pending = true;
    message = '';
    result = null;
    render();
    try {
      result = await getJson(action === 'deep' ? '/api/doctor?deep=1' : '/api/doctor');
    } catch {
      message = 'failed';
    } finally {
      pending = false;
      render();
    }
  });

  // Settings replaces its direct children on refresh and language changes.
  new MutationObserver(render).observe(body, { childList: true });
  render();
})();
