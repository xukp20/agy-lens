(() => {
  "use strict";
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});
/**
 * AGY Lens — Settings Drawer, Multi-Account Manager, Auto-Quota Bar & Update Controls.
 */
function createSettingsUi(ctx) {
  const {
    state,
    dom,
    ALL_MODULE_IDS,
    DEFAULT_CONFIG,
    getLang,
    t,
    getJson,
    postJson,
    isReadOnlyMode,
    isModuleActiveForView,
    getRefreshOptions,
    getUpdateBlockedMessage,
    getUpdateInstallLabel,
    dropdownScopeOf,
    renderCustomDropdown,
    renderHeader,
    renderGrid,
    renderMiniView,
    isMiniModeActive,
    getEffectiveTwoColPrefs,
    renderAccountSwitchPopover,
    renderSwitchBanners,
    renderSettingsSyncSection,
    fetchSwitchProposals,
    getRecentUnboundIdentity,
    getReqSpeedAggMode,
    formatPromoLabel,
    fmt: {
      ACCOUNT_PALETTE,
      esc,
      fmtDurationMs,
      fmtPctDirect,
      fmtRelTime,
      fmtTimeShort,
      fmtTokens,
      fmtUsd,
      getAccountById,
      getAccountDisplayName,
      getActiveAccountsList,
      getAutoQuotaLastSyncAtForTarget,
      getAutoQuotaTargetAccountId,
      helpTip,
      isMultiAccountActive,
      num,
      poolLabel,
      pricingSourceLabel,
      safeColor,
    },
  } = ctx;

  let pendingSettingsScrollAnchor = null;

  function buildSettingsAnchorSelector(el) {
    if (!el || !el.getAttribute) return '';
    const cssEsc = (v) =>
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(String(v))
        : String(v).replace(/["\\]/g, '\\$&');
    const syncAct = el.getAttribute('data-sync-action');
    if (syncAct) {
      let sel = `[data-sync-action="${cssEsc(syncAct)}"]`;
      for (const attr of ['data-acc', 'data-tab', 'data-id', 'data-type', 'data-preset', 'data-kind', 'data-scope']) {
        const val = el.getAttribute(attr);
        if (val != null && val !== '') sel += `[${attr}="${cssEsc(val)}"]`;
      }
      return sel;
    }
    const act = el.getAttribute('data-action');
    if (act) {
      let sel = `[data-action="${cssEsc(act)}"]`;
      for (const attr of ['data-dd', 'data-section', 'data-layer', 'data-id', 'data-module', 'data-source', 'data-mode', 'data-value']) {
        const val = el.getAttribute(attr);
        if (val != null && val !== '') sel += `[${attr}="${cssEsc(val)}"]`;
      }
      return sel;
    }
    return '';
  }

  function isSettingsSectionExpanded(secKey) {
    const map = state.uiState?.collapsedSections;
    if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, `settings:${secKey}`)) {
      return !map[`settings:${secKey}`];
    }
    return true;
  }

  function renderCollapsibleTitleRow(secKey, titleInnerHtml, rightHtml = '', tipText = '') {
    const expanded = isSettingsSectionExpanded(secKey);
    return `
      <div class="set-title-row">
        <span class="set-title-left">
          <button type="button" class="sync-section-toggle ${expanded ? 'open' : ''}" data-action="toggle-settings-section" data-section="${esc(secKey)}" aria-expanded="${expanded}">
            <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
            <h3 class="set-title">${titleInnerHtml}</h3>
          </button>
          ${tipText ? helpTip(tipText) : ''}
        </span>
        ${rightHtml}
      </div>
    `;
  }

  if (dom.settingsBody && typeof dom.settingsBody.addEventListener === 'function' && !dom.settingsBody._agyScrollAnchorBound) {
    dom.settingsBody._agyScrollAnchorBound = true;
    dom.settingsBody.addEventListener(
      'click',
      (ev) => {
        let btn = ev.target?.closest?.('[data-sync-action], [data-action]');
        if (!btn || !dom.settingsBody.contains(btn)) return;
        // When picking an option inside a custom dropdown menu, anchor to its trigger so scroll stays rock-steady after the menu closes
        const ddMenu = btn.closest?.('.req-dd-menu');
        if (ddMenu) {
          const trig = ddMenu.closest?.('.req-dd-wrap')?.querySelector?.('[data-action="toggle-custom-dd"][data-dd]');
          if (trig && dom.settingsBody.contains(trig)) btn = trig;
        }
        const selector = buildSettingsAnchorSelector(btn);
        if (!selector) return;
        const bodyRect = dom.settingsBody.getBoundingClientRect();
        const btnRect = btn.getBoundingClientRect();
        pendingSettingsScrollAnchor = {
          selector,
          relTop: btnRect.top - bodyRect.top,
          ts: Date.now(),
        };
      },
      true
    );
  }

  function renderSettings() {
    if (!state.settingsOpen) return;
    state.pendingSettingsRerender = false;

    const scrollAnchor =
      pendingSettingsScrollAnchor && Date.now() - pendingSettingsScrollAnchor.ts < 600
        ? pendingSettingsScrollAnchor
        : null;
    pendingSettingsScrollAnchor = null;

    const historyScroll = ['switches', 'resets'].map((key) => {
      const selector = `[data-history="${key}"]`;
      return [selector, dom.settingsBody.querySelector(selector)?.scrollTop];
    });
    const prevBodyScrollTop = dom.settingsBody.scrollTop;
    const prevPricingScrollEl = dom.settingsBody.querySelector('[data-pricing-scroll]');
    const prevPricingScrollTop = prevPricingScrollEl ? prevPricingScrollEl.scrollTop : 0;
    // Async sections above pricing finish loading after a shortcut opens the editor.
    const pricingTop = state.pricing.editingId && !scrollAnchor
      ? prevPricingScrollEl?.getBoundingClientRect().top : null;
    const prevAccScrollEl = dom.settingsBody.querySelector('[data-acc-list-scroll]');
    const prevAccScrollTop = prevAccScrollEl ? prevAccScrollEl.scrollTop : 0;
    const ro = isReadOnlyMode();

    const lang = getLang();
    const order = state.config.moduleOrder || DEFAULT_CONFIG.moduleOrder;
    const modRows = order
      .filter((id) => ALL_MODULE_IDS.includes(id))
      .map((id, idx, arr) => {
        const on = Boolean(state.config.modules[id]);
        return `
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">
                <span>${esc(t(`modules.${id}.title`))}</span>
                ${helpTip(t(`modules.${id}.setHelp`))}
              </span>
              <span class="set-mod-desc">${esc(t(`modules.${id}.desc`))}</span>
            </div>
            <div class="set-mod-actions">
              <button type="button" class="icon-btn" data-action="move-module" data-module="${esc(id)}" data-dir="-1" title="${esc(t('settings.moveUp'))}" aria-label="${esc(t('settings.moveUp'))}" ${idx === 0 ? 'disabled' : ''}>↑</button>
              <button type="button" class="icon-btn" data-action="move-module" data-module="${esc(id)}" data-dir="1" title="${esc(t('settings.moveDown'))}" aria-label="${esc(t('settings.moveDown'))}" ${idx === arr.length - 1 ? 'disabled' : ''}>↓</button>
              <label class="switch" title="${esc(t('settings.toggleModuleTitle'))}">
                <input type="checkbox" data-action="toggle-module" data-module="${esc(id)}" ${on ? 'checked' : ''}>
                <span class="switch-track"></span>
              </label>
            </div>
          </div>
        `;
      })
      .join('');

    const src = state.config.sources || {};
    const idxSt = state.indexStatus || {};
    const prSt = state.pricingStatus || {};
    const pr = state.pricing;
    const refreshVal = String(num(state.config.refreshSec, 30));

    const defAnchors = pr.data?.defaultAnchors;
    const defAnchorsNoteHtml =
      defAnchors && typeof defAnchors === 'object' && Object.keys(defAnchors).length > 0
        ? `<div class="pricing-anchors-note mono">${esc(
            t('settings.defaultAnchorsNote', {
              list: Object.entries(defAnchors)
                .map(([p, model]) => `${poolLabel(p)}: ${model}`)
                .join(' · ')
            })
          )}</div>`
        : '';

    let pricingModelsHtml = '';
    if (pr.expanded) {
      if (pr.loading) {
        pricingModelsHtml = `<div class="muted-note">${esc(t('settings.loadingPricing'))}</div>`;
      } else if (pr.error) {
        pricingModelsHtml = `<div class="banner error">${esc(pr.error)}</div>`;
      } else if (pr.data && Array.isArray(pr.data.models)) {
        const rowsHtml = pr.data.models
          .map((m) => {
            const isEditing = !ro && pr.editingId === m.canonicalId;
            const d = pr.draft || m;
            return `
              <div class="pricing-model-row">
                <div class="model-item-top">
                  <div class="model-item-name">
                    <span class="mono truncate">${esc(m.canonicalId)}</span>
                    ${m.autoMerged
                      ? `<span class="pill xs pricing-merged">${esc(t('pricingSrc.merged', { target: m.matchedCanonicalId }))}</span>`
                      : `<span class="pill xs ${m.unpriced ? 'warn' : m.source === 'override' ? 'accent' : 'outline'}">${esc(pricingSourceLabel(m.source))}</span>`}
                    ${m.promoLabel ? `<span class="pill xs warn promo-pill" data-tip="${esc(formatPromoLabel(m.promoLabel))}">${esc(t('settings.promoBadge'))}</span>` : ''}
                  </div>
                  <div style="display:flex;gap:4px">
                    <button type="button" class="btn-xs" data-action="toggle-edit-price" data-id="${esc(m.canonicalId)}" ${ro ? 'disabled' : ''}>${esc(isEditing ? t('common.cancel') : t('common.edit'))}</button>
                    ${m.source === 'override' && !m.autoMerged ? `<button type="button" class="btn-xs danger" data-action="reset-price-override" data-id="${esc(m.canonicalId)}" ${ro ? 'disabled' : ''}>${esc(t('settings.restoreDefault'))}</button>` : ''}
                  </div>
                </div>
                <div class="muted-note num mono" style="font-size:11px">
                  In $${num(m.inputPer1m)} · Out $${num(m.outputPer1m)} · CacheRead $${num(m.cacheReadPer1m)} / 1M
                  ${m.longContextThreshold ? ` · &gt;${fmtTokens(m.longContextThreshold)}` : ''}
                </div>
                ${
                  isEditing
                    ? `<form class="pricing-editor" data-action="save-price-override" data-id="${esc(m.canonicalId)}">
                        <div class="form-grid">
                          <div class="field"><label>Input ($/1M)</label><input name="inputPer1m" type="number" step="0.001" min="0" value="${num(d.inputPer1m)}"></div>
                          <div class="field"><label>Output ($/1M)</label><input name="outputPer1m" type="number" step="0.001" min="0" value="${num(d.outputPer1m)}"></div>
                          <div class="field"><label>Cache Read ($/1M)</label><input name="cacheReadPer1m" type="number" step="0.0001" min="0" value="${num(d.cacheReadPer1m)}"></div>
                          <div class="field"><label>${esc(t('settings.thThreshold'))}</label><input name="longContextThreshold" type="number" step="1000" min="0" placeholder="${esc(t('settings.thThresholdPlaceholder'))}" value="${d.longContextThreshold ?? ''}"></div>
                          <div class="field"><label>${esc(t('settings.thInAbove'))}</label><input name="inputAbovePer1m" type="number" step="0.001" min="0" value="${d.inputAbovePer1m ?? ''}"></div>
                          <div class="field"><label>${esc(t('settings.thOutAbove'))}</label><input name="outputAbovePer1m" type="number" step="0.001" min="0" value="${d.outputAbovePer1m ?? ''}"></div>
                          <div class="field full"><label>${esc(t('settings.thCacheAbove'))}</label><input name="cacheReadAbovePer1m" type="number" step="0.0001" min="0" value="${d.cacheReadAbovePer1m ?? ''}"></div>
                        </div>
                        <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:4px">
                          <button type="submit" class="btn-sm primary">${esc(t('settings.saveOverride'))}</button>
                        </div>
                      </form>`
                    : ''
                }
              </div>
            `;
          })
          .join('');
        pricingModelsHtml = `<div class="pricing-list-scroll" data-pricing-scroll>${rowsHtml}</div>`;
      }
    }

    const langExpanded = isSettingsSectionExpanded('lang');
    const modulesExpanded = isSettingsSectionExpanded('modules');
    const sourcesExpanded = isSettingsSectionExpanded('sources');
    const pricingExpanded = isSettingsSectionExpanded('pricing');

    dom.settingsBody.innerHTML = `
      <section class="set-section" id="set-section-lang">
        ${renderCollapsibleTitleRow('lang', esc(t('settings.langSection')))}
        ${langExpanded ? `<div class="set-card">
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">中文 / English</span>
              <span class="set-mod-desc">${esc(t('settings.langDesc'))}</span>
            </div>
            <div class="seg">
              <button type="button" class="${lang === 'zh-CN' ? 'active' : ''}" data-action="set-lang" data-lang="zh-CN">中文</button>
              <button type="button" class="${lang === 'en' ? 'active' : ''}" data-action="set-lang" data-lang="en">English</button>
            </div>
          </div>
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">
                <span>${esc(t('settings.autoRefreshName'))}</span>
                ${helpTip(t('settings.autoRefreshHelp'))}
              </span>
              <span class="set-mod-desc">${esc(t('settings.autoRefreshDesc'))}</span>
            </div>
            ${(() => {
              const refreshOpts = getRefreshOptions();
              const curRefresh = refreshOpts.find((o) => o.value === refreshVal) || refreshOpts[2];
              return renderCustomDropdown({
                id: 'set-refresh',
                label: curRefresh.label,
                items: refreshOpts,
                activeVal: refreshVal,
                pickAction: 'pick-refresh-sec',
                alignRight: true,
                small: true,
                compact: true,
                ariaLabel: t('header.refreshIntervalAria')
              });
            })()}
          </div>
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">
                <span>${esc(t('reqSpeed.aggSettingName'))}</span>
                ${helpTip(t('reqSpeed.aggSettingHelp'))}
              </span>
              <span class="set-mod-desc">${esc(t('reqSpeed.aggSettingDesc'))}</span>
            </div>
            <div class="seg">
              <button type="button" class="${getReqSpeedAggMode() === 'weighted' ? 'active' : ''}" data-action="set-tps-agg" data-mode="weighted">${esc(t('reqSpeed.aggWeighted'))}</button>
              <button type="button" class="${getReqSpeedAggMode() === 'p50' ? 'active' : ''}" data-action="set-tps-agg" data-mode="p50">${esc(t('reqSpeed.aggP50'))}</button>
            </div>
          </div>
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('mini.viewModeLabel'))}</span>
              <span class="set-mod-desc">${esc(t('mini.viewModeDesc'))}</span>
            </div>
            <div class="seg">
              <button type="button" class="${!(typeof isMiniModeActive === 'function' ? isMiniModeActive() : state.uiState?.viewMode === 'mini') ? 'active' : ''}" data-action="set-view-mode" data-mode="standard">${esc(t('mini.modeStandard'))}</button>
              <button type="button" class="${(typeof isMiniModeActive === 'function' ? isMiniModeActive() : state.uiState?.viewMode === 'mini') ? 'active' : ''}" data-action="set-view-mode" data-mode="mini">${esc(t('mini.modeMini'))}</button>
            </div>
          </div>
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('mini.autoCollapseLabel'))}</span>
              <span class="set-mod-desc num">${esc(t('mini.currentWidthPrefix'))} <span data-live-viewport-width>${state.viewportWidth ? `${state.viewportWidth}px` : '—'}</span></span>
            </div>
            <div class="mini-auto-ctrl">
              <span class="muted-note">≤</span>
              <input class="mini-px-input num" type="number" min="200" max="480" step="10" value="${Math.max(200, Math.min(480, Math.round(num(state.uiState?.autoMiniBelowPx, 310))))}" data-action="set-auto-mini-px" ${ro || !(state.uiState?.autoMiniEnabled ?? true) ? 'disabled' : ''}>
              <span class="muted-note">px</span>
              <label class="switch">
                <input type="checkbox" data-action="set-auto-mini-enabled" ${(state.uiState?.autoMiniEnabled ?? true) ? 'checked' : ''} ${ro ? 'disabled' : ''}>
                <span class="switch-track"></span>
              </label>
            </div>
          </div>
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('mini.autoExpandLabel'))}</span>
            </div>
            <div class="mini-auto-ctrl">
              <span class="muted-note">≥</span>
              <input class="mini-px-input num" type="number" min="240" max="800" step="10" value="${Math.max(240, Math.min(800, Math.round(num(state.uiState?.autoExpandAbovePx, 320))))}" data-action="set-auto-expand-px" ${ro || !(state.uiState?.autoExpandEnabled ?? true) ? 'disabled' : ''}>
              <span class="muted-note">px</span>
              <label class="switch">
                <input type="checkbox" data-action="set-auto-expand-enabled" ${(state.uiState?.autoExpandEnabled ?? true) ? 'checked' : ''} ${ro ? 'disabled' : ''}>
                <span class="switch-track"></span>
              </label>
            </div>
          </div>
          ${(() => {
            const twoCol = typeof getEffectiveTwoColPrefs === 'function'
              ? getEffectiveTwoColPrefs()
              : {
                  enabled: Boolean(state.uiState?.autoTwoColEnabled ?? true),
                  abovePx: Math.max(640, Math.min(1600, Math.round(num(state.uiState?.autoTwoColAbovePx, 680)))),
                };
            return `
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('layout.autoTwoColLabel'))}</span>
              <span class="set-mod-desc">${esc(t('layout.autoTwoColDesc'))}</span>
            </div>
            <div class="mini-auto-ctrl">
              <span class="muted-note">≥</span>
              <input class="mini-px-input num" type="number" min="640" max="1600" step="10" value="${twoCol.abovePx}" data-action="set-auto-two-col-px" ${!twoCol.enabled ? 'disabled' : ''}>
              <span class="muted-note">px</span>
              <label class="switch">
                <input type="checkbox" data-action="set-auto-two-col-enabled" ${twoCol.enabled ? 'checked' : ''}>
                <span class="switch-track"></span>
              </label>
            </div>
          </div>`;
          })()}
          ${
            state.uiStateSaveError
              ? `<div class="banner error" style="margin:4px 0 0;padding:6px 8px;display:flex;align-items:center;justify-content:space-between;gap:8px">
                   <span>${esc(t('layout.saveFailed'))}</span>
                   ${
                     !ro && state.uiStateFailedPatch
                       ? `<button type="button" class="btn-xs" data-action="retry-ui-state-save">${esc(t('layout.retrySaveBtn'))}</button>`
                       : ''
                   }
                 </div>`
              : ''
          }
        </div>` : ''}
      </section>

      <section class="set-section" id="set-section-modules">
        ${renderCollapsibleTitleRow('modules', esc(t('settings.modulesSection')))}
        ${modulesExpanded ? `<div class="set-card">${modRows}</div>` : ''}
      </section>

      <section class="set-section" id="set-section-sources">
        ${renderCollapsibleTitleRow(
          'sources',
          esc(t('settings.sourcesSection')),
          '',
          t('settings.sourcesHelp')
        )}
        ${sourcesExpanded ? `<div class="set-card">
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('settings.desktopName'))}</span>
              <span class="set-mod-desc">${esc(t('settings.desktopDesc', { n: num(idxSt.desktopDbs, 0) }))}</span>
            </div>
            <label class="switch">
              <input type="checkbox" data-action="toggle-source" data-source="desktop" ${src.desktop ? 'checked' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('settings.cliName'))}</span>
              <span class="set-mod-desc">${esc(t('settings.cliDesc', { n: num(idxSt.cliDbs, 0) }))}</span>
            </div>
            <label class="switch">
              <input type="checkbox" data-action="toggle-source" data-source="cli" ${src.cli ? 'checked' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="chart-caption-row num">
            <span>${esc(t('settings.indexedTurns', { n: num(idxSt.indexedTurns, 0).toLocaleString() }))}</span>
            <span>${esc(t('settings.lastIndexed', { time: idxSt.lastIndexedAt ? fmtTimeShort(idxSt.lastIndexedAt) : '—' }))}</span>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <span class="muted-note" style="font-size:11px">${esc(t('settings.rebuildHint'))}</span>
            <button type="button" class="btn-sm" data-action="rebuild-index" ${state.rebuilding || ro ? 'disabled' : ''}>${esc(state.rebuilding ? t('settings.rebuilding') : t('settings.rebuildBtn'))}</button>
          </div>
          ${state.rebuildMsg ? `<div class="muted-note" style="color:var(--ok)">${esc(state.rebuildMsg)}</div>` : ''}
        </div>` : ''}
      </section>

      ${renderSettingsAccountsSection()}

      ${renderSettingsLoginSwitchSection()}

      ${typeof renderSettingsSyncSection === 'function' ? renderSettingsSyncSection() : ''}

      ${renderSettingsAutoQuotaSection()}

      ${renderSettingsQuotaEstimationSection()}

      <section class="set-section" id="set-section-pricing">
        ${renderCollapsibleTitleRow('pricing', esc(t('settings.pricingSection')))}
        ${pricingExpanded ? `<div class="set-card">
          ${defAnchorsNoteHtml}
          <div class="field">
            <label>${esc(t('settings.defaultsPath'))}</label>
            <div class="path-box">${esc(state.paths.defaultsFile || t('settings.builtinDefaults'))}</div>
          </div>
          <div class="field">
            <label>${esc(t('settings.overridesPath'))}</label>
            <div class="path-box">${esc(state.paths.overridesFile || '—')}</div>
          </div>
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">
                <span>${esc(t('settings.autoSyncName'))}</span>
                ${helpTip(t('settings.autoSyncHelp'))}
              </span>
              <span class="set-mod-desc">${esc(t('settings.autoSyncDesc'))}</span>
            </div>
            <label class="switch">
              <input type="checkbox" data-action="toggle-auto-sync" ${state.config.pricingAutoSync ? 'checked' : ''} ${ro ? 'disabled' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <span class="muted-note num" style="font-size:11px">${esc(t('settings.lastSynced', { time: prSt.lastSyncedAt ? fmtTimeShort(prSt.lastSyncedAt) : t('settings.neverSynced') }))}</span>
            <button type="button" class="btn-sm" data-action="sync-pricing" ${pr.syncing || ro ? 'disabled' : ''}>${esc(pr.syncing ? t('settings.syncing') : t('settings.syncBtn'))}</button>
          </div>
          ${pr.syncMsg ? `<div class="muted-note">${esc(pr.syncMsg)}</div>` : ''}
          <div class="set-fold-block">
            <button type="button" class="set-fold-toggle is-full ${pr.expanded ? 'open' : ''}" data-action="toggle-pricing-list" aria-expanded="${pr.expanded}">
              <span class="set-fold-toggle-left">
                <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                <span>${esc(pr.expanded ? t('settings.collapsePricing') : t('settings.expandPricing'))}</span>
              </span>
              ${Array.isArray(pr.data?.models) ? `<span class="set-fold-summary num">${pr.data.models.length}</span>` : ''}
            </button>
            ${pricingModelsHtml}
          </div>
        </div>` : ''}
      </section>

      ${renderSettingsCompanionSection()}

      <div id="settings-doctor-slot" class="settings-doctor-slot"></div>

      ${renderSettingsUpdateSection()}
    `;

    for (const [selector, top] of historyScroll) {
      const list = top && dom.settingsBody.querySelector(selector);
      if (list) list.scrollTop = top;
    }
    dom.settingsBody.scrollTop = prevBodyScrollTop;
    if (scrollAnchor) {
      try {
        const nextAnchorEl = dom.settingsBody.querySelector(scrollAnchor.selector);
        if (nextAnchorEl) {
          const bodyRect = dom.settingsBody.getBoundingClientRect();
          const nextRelTop = nextAnchorEl.getBoundingClientRect().top - bodyRect.top;
          const targetRelTop = Math.max(
            10,
            Math.min(scrollAnchor.relTop, Math.max(10, bodyRect.height - 44))
          );
          const delta = nextRelTop - targetRelTop;
          if (Math.abs(delta) > 1) {
            dom.settingsBody.scrollTop = Math.max(0, dom.settingsBody.scrollTop + delta);
          }
        }
      } catch {
        // ignore invalid selector edge cases
      }
    }
    if (prevPricingScrollTop > 0 || pricingTop != null) {
      const next = dom.settingsBody.querySelector('[data-pricing-scroll]');
      if (next) {
        next.scrollTop = prevPricingScrollTop;
        if (pricingTop != null) dom.settingsBody.scrollTop += next.getBoundingClientRect().top - pricingTop;
      }
    }
    if (prevAccScrollTop > 0) {
      const nextAccScrollEl = dom.settingsBody.querySelector('[data-acc-list-scroll]');
      if (nextAccScrollEl) nextAccScrollEl.scrollTop = prevAccScrollTop;
    }
  }

  function getAccountTierOptions() {
    return [
      { value: 'unknown', label: t('accounts.tiers.unknown') },
      { value: 'pro', label: t('accounts.tiers.pro') },
      { value: 'ultra_5x', label: t('accounts.tiers.ultra_5x') },
      { value: 'ultra_20x', label: t('accounts.tiers.ultra_20x') },
      { value: 'pro_trial', label: t('accounts.tiers.pro_trial') },
      { value: 'free', label: t('accounts.tiers.free') },
      { value: 'custom', label: t('accounts.tiers.custom') }
    ];
  }

  function getAccountTierLabel(tier) {
    const key = String(tier || 'unknown').toLowerCase();
    const opts = getAccountTierOptions();
    const hit = opts.find((o) => o.value === key);
    return hit ? hit.label : t('accounts.tiers.unknown');
  }

  function getAccountTierTone(tier) {
    switch (String(tier || 'unknown').toLowerCase()) {
      case 'ultra_20x':
      case 'ultra_5x':
        return 'accent';
      case 'pro':
        return 'ok';
      case 'pro_trial':
        return 'warn';
      default:
        return 'outline';
    }
  }

  function renderSettingsAccountsSection() {
    const ro = isReadOnlyMode();
    const st = state.accountsState || {
      accounts: [{ id: 'default', name: 'Default', color: ACCOUNT_PALETTE[0], note: '', externalEmail: '', tier: 'unknown', tierSource: 'manual', archivedAt: null, isDefault: true }],
      activeAccounts: [{ id: 'default', name: 'Default', color: ACCOUNT_PALETTE[0], note: '', externalEmail: '', tier: 'unknown', tierSource: 'manual', archivedAt: null, isDefault: true }],
      switches: [],
      settings: { syncDesktopAndCliTimeline: true },
      multiAccountActive: false,
      unattributedTurns: 0
    };
    const as = state.accSettings;
    const accounts = Array.isArray(st.accounts) ? st.accounts : [];
    const switchPage = state.quotaDetails?.switches;
    const switches = switchPage?.items || [];
    const switchCount = switchPage?.totalCount ?? st.totalSwitchesCount ?? 0;
    const desktopSyncMode =
      st.settings?.desktopSyncMode || (st.settings?.syncDesktopAndCliTimeline ? 'auto' : 'prompt');
    const autoApplyEmail = st.settings?.autoApplyEmailSwitch !== false;
    const autoApplyFp = Boolean(st.settings?.autoApplyFingerprintSwitch);
    const tierOptions = getAccountTierOptions();
    const recentIdentity = typeof getRecentUnboundIdentity === 'function' ? getRecentUnboundIdentity() : null;
    const showRenameDefaultHint =
      accounts.length === 1 && accounts[0].id === 'default' && accounts[0].name === 'Default';

    const renderSwatches = (selectedColor, actionName) =>
      `<div class="acc-swatch-row">${ACCOUNT_PALETTE.map(
        (hex) =>
          `<button type="button" class="acc-swatch ${safeColor(selectedColor).toLowerCase() === hex ? 'active' : ''}" style="background:${hex}" data-action="${esc(actionName)}" data-color="${hex}" aria-label="${hex}" ${ro ? 'disabled' : ''}></button>`
      ).join('')}</div>`;

    const fmtMiniResetTs = (ts) => {
      if (!ts || !Number.isFinite(Number(ts))) return '';
      const d = new Date(Number(ts));
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };

    const getSummariesForAcc = (accId) => {
      const ov = Array.isArray(state.quotaOverview?.byAccount)
        ? state.quotaOverview.byAccount
        : Array.isArray(state.quotaData?.byAccount)
          ? state.quotaData.byAccount
          : null;
      if (ov) {
        const hit = ov.find((e) => e?.account?.id === accId);
        if (hit && Array.isArray(hit.summaries)) return hit.summaries;
      }
      if (
        state.quotaData &&
        Array.isArray(state.quotaData.summaries) &&
        (!st.multiAccountActive || state.quotaData.accountId === accId || state.quotaData.primaryAccountId === accId)
      ) {
        return state.quotaData.summaries;
      }
      return [];
    };

    const resolveMini7dInfo = (s) => {
      const mode = state.config.quotaDisplayMode === 'used' ? 'used' : 'remaining';
      const fmtIntPct = (v) => `${Math.round(Math.max(0, Math.min(100, Number(v))))}%`;
      if (s.cycleExpired && s.cycleState === 'awaiting_activity') {
        const shown = mode === 'used' ? 0 : 100;
        return {
          rem: 100,
          shown,
          health: 'ok',
          isReset: true,
          pctText: fmtIntPct(shown),
          tipPctText: fmtPctDirect(shown, 1),
          resetLbl: t('quota.statusReset'),
          tipDetail: s.officialResetAt
            ? t('quota.trackOfficialResetTip', { time: fmtTimeShort(s.officialResetAt) })
            : t('quota.trackResetIdle'),
        };
      }
      if (s.cycleExpired) {
        const prevCap = num(s.previousCycleEstimation?.estimatedPoolUsd, 0);
        const spent = num(s.cycleSpendUsd, 0);
        const rem =
          s.projectedRemainingPct != null && Number.isFinite(Number(s.projectedRemainingPct))
            ? Math.max(0, Math.min(100, Number(s.projectedRemainingPct)))
            : prevCap > 0 && spent > 0
              ? Math.max(0, Math.min(100, 100 - (spent / prevCap) * 100))
              : null;
        const shown = rem != null ? (mode === 'used' ? 100 - rem : rem) : null;
        const health = rem == null ? 'muted' : rem <= 15 ? 'bad' : rem <= 35 ? 'warn' : 'ok';
        const resetLbl = s.cycleResetAt ? fmtMiniResetTs(s.cycleResetAt) : t('quota.statusReset');
        return {
          rem,
          shown,
          health,
          isReset: !s.cycleResetAt,
          pctText: shown != null ? fmtIntPct(shown) : '—',
          tipPctText: shown != null ? fmtPctDirect(shown, 0.1) : '—',
          resetLbl,
          tipDetail: s.cycleResetAt ? t('quota.resetAt', { time: fmtMiniResetTs(s.cycleResetAt) }) : t('quota.statusReset'),
        };
      }
      const hasProj =
        s.projectedRemainingPct != null && Number.isFinite(Number(s.projectedRemainingPct));
      const isStaleSuppressed = Boolean(
        s.hierarchical?.bootstrapRejected || s.hierarchical?.cutoffSuppressed
      );
      if (isStaleSuppressed && !hasProj) {
        const resetLbl = s.cycleResetAt ? fmtMiniResetTs(s.cycleResetAt) : '';
        return {
          rem: null,
          shown: null,
          health: 'muted',
          isReset: false,
          pctText: '—',
          tipPctText: t('quota.statusCal'),
          resetLbl,
          tipDetail: resetLbl ? t('quota.resetAt', { time: resetLbl }) : '',
        };
      }
      const rawRem = hasProj ? Number(s.projectedRemainingPct) : num(s.latestAnchor?.remainingPct, 0);
      const rem = Math.max(0, Math.min(100, rawRem));
      const shown = mode === 'used' ? 100 - rem : rem;
      const health = rem <= 15 ? 'bad' : rem <= 35 ? 'warn' : 'ok';
      const resetLbl = s.cycleResetAt ? fmtMiniResetTs(s.cycleResetAt) : '';
      return {
        rem,
        shown,
        health,
        isReset: false,
        pctText: fmtIntPct(shown),
        tipPctText: fmtPctDirect(shown, s.latestAnchor?.precisionStep ?? 0.1),
        resetLbl,
        tipDetail: resetLbl ? t('quota.resetAt', { time: resetLbl }) : '',
      };
    };

    const renderAccountMiniQuota = (accId, isArchived) => {
      if (isArchived) return '<span class="acc-mini-quota-slot"></span>';
      const sums = getSummariesForAcc(accId);
      const s7g = sums.find((s) => s.pool === 'gemini' && s.windowType === '7d' && s.latestAnchor != null) || null;
      const s7p = sums.find((s) => s.pool === '3p' && s.windowType === '7d' && s.latestAnchor != null) || null;
      const prim = s7g || s7p;
      if (!prim) return '<span class="acc-mini-quota-slot"></span>';
      const info = resolveMini7dInfo(prim);
      const barW = info.shown != null ? Math.max(0, Math.min(100, info.shown)) : 0;
      const tipLines = [];
      for (const s of [s7g, s7p].filter(Boolean)) {
        const it = resolveMini7dInfo(s);
        const modeLbl = state.config.quotaDisplayMode === 'used' ? t('quota.used') : t('quota.remaining');
        const pctDesc = it.rem == null ? it.tipPctText : `${modeLbl} ${it.tipPctText}`;
        tipLines.push(`${poolLabel(s.pool)} 7d · ${pctDesc}${it.tipDetail ? ` · ${it.tipDetail}` : ''}`);
      }
      return `
        <span class="acc-mini-quota num" data-tip="${esc(tipLines.join('\n'))}" data-tip-anchor="1">
          <span class="acc-mini-bar"><span class="acc-mini-fill ${info.health}" style="width:${barW.toFixed(1)}%"></span></span>
          <span class="acc-mini-pct ${info.health}">${esc(info.pctText)}</span>
          <span class="acc-mini-reset${info.isReset ? ' is-reset' : ''}">${esc(info.resetLbl || '')}</span>
        </span>
      `;
    };

    const ICO_EDIT = '<svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.5 2.5l2 2-7.5 7.5-2.8.8.8-2.8 7.5-7.5z"/></svg>';
    const ICO_CLOSE = '<svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
    const ICO_ARCHIVE = '<svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11v2.5h-11zM3.5 6v6.5h9V6M6.5 9h3"/></svg>';
    const ICO_RESTORE = '<svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L2 4.5l2.5-2M2.5 4.5h6.5a4 4 0 1 1 0 8H5"/></svg>';
    const ICO_MERGE = '<svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.4"/><circle cx="11.5" cy="3.5" r="1.4"/><circle cx="8" cy="12.5" r="1.4"/><path d="M4.5 5v1.5c0 1.6 3.5 2 3.5 4.5M11.5 5v1.5c0 1.6-3.5 2-3.5 4.5"/></svg>';

    const accountRowsHtml = accounts
      .map((a) => {
        const isArchived = a.archivedAt !== null;
        const isEditing = !ro && as.editingId === a.id;
        const isMerging = !ro && as.mergingId === a.id;
        const mergeTargets = accounts.filter((x) => x.id !== a.id);

        const curEditTierVal = as.editTier || a.tier || 'unknown';
        const curEditTierItem = tierOptions.find((o) => o.value === curEditTierVal) || tierOptions[0];
        const editBoxHtml = isEditing
          ? `<form class="acc-inline-box" data-action="save-acc-edit" data-id="${esc(a.id)}">
               <div class="field">
                 <label>${esc(t('accounts.nameLabel'))}</label>
                 <input type="text" name="name" maxlength="48" value="${esc(as.editName)}" required>
               </div>
               <div class="acc-inline-grid">
                 <div class="field">
                   <label>${esc(t('accounts.emailLabel'))}</label>
                   <input type="email" name="externalEmail" maxlength="160" placeholder="${esc(t('accounts.emailPlaceholder'))}" value="${esc(as.editEmail)}">
                 </div>
                 <div class="field">
                   <label>${esc(t('accounts.tierLabel'))}</label>
                   ${renderCustomDropdown({
                     id: `set-acc-edit-tier-${a.id}`,
                     label: curEditTierItem.label,
                     items: tierOptions,
                     activeVal: curEditTierItem.value,
                     pickAction: 'pick-acc-edit-tier',
                     fullWidth: true,
                     small: true
                   })}
                 </div>
               </div>
               <div class="field">
                 <label>${esc(t('accounts.colorLabel'))}</label>
                 ${renderSwatches(as.editColor, 'pick-acc-edit-color')}
               </div>
               <div class="field">
                 <label>${esc(t('accounts.noteOptional'))}</label>
                 <input type="text" name="note" maxlength="160" value="${esc(as.editNote)}">
               </div>
               <div style="display:flex;justify-content:flex-end;gap:6px">
                 <button type="button" class="btn-sm" data-action="cancel-acc-edit">${esc(t('common.cancel'))}</button>
                 <button type="submit" class="btn-sm primary" ${as.busy ? 'disabled' : ''}>${esc(t('quota.editResetSave'))}</button>
               </div>
             </form>`
          : '';

        const mergeTargetItems = mergeTargets.map((x) => ({
          value: x.id,
          label: `${x.name}${x.archivedAt != null ? ` (${t('accounts.archivedTag')})` : ''}`,
          dotColor: x.color
        }));
        const curMergeTarget = mergeTargetItems.find((it) => it.value === as.mergeToId) || mergeTargetItems[0];
        const mergeAnchorItems = [
          { value: 'reassign', label: t('accounts.mergeAnchorReassign') },
          { value: 'delete', label: t('accounts.mergeAnchorDelete') }
        ];
        const curMergeAnchorVal = as.mergeAnchorAction === 'delete' ? 'delete' : 'reassign';
        const curMergeAnchor = mergeAnchorItems.find((it) => it.value === curMergeAnchorVal) || mergeAnchorItems[0];

        const mergeBoxHtml = isMerging
          ? `<form class="acc-inline-box" data-action="confirm-acc-merge" data-from-id="${esc(a.id)}">
               <strong style="font-size:11.5px">${esc(t('accounts.mergeTitle', { name: a.name }))}</strong>
               <div class="field">
                 <label>${esc(t('accounts.mergeTarget'))}</label>
                 ${renderCustomDropdown({
                   id: `acc-merge-to-${a.id}`,
                   label: curMergeTarget?.label || '',
                   dotColor: curMergeTarget?.dotColor || '',
                   items: mergeTargetItems,
                   activeVal: curMergeTarget?.value || '',
                   pickAction: 'pick-acc-merge-to',
                   fullWidth: true,
                   small: true,
                   dropUp: true
                 })}
               </div>
               <div class="field">
                 <label>${esc(t('accounts.mergeAnchorLabel'))}</label>
                 ${renderCustomDropdown({
                   id: `acc-merge-anchor-${a.id}`,
                   label: curMergeAnchor.label,
                   items: mergeAnchorItems,
                   activeVal: curMergeAnchorVal,
                   pickAction: 'pick-acc-merge-anchor',
                   fullWidth: true,
                   small: true,
                   dropUp: true
                 })}
               </div>
               <div class="muted-note" style="font-size:10.5px;color:var(--warn)">${esc(t('accounts.mergeWarn'))}</div>
               <div style="display:flex;justify-content:flex-end;gap:6px">
                 <button type="button" class="btn-sm" data-action="cancel-acc-merge">${esc(t('common.cancel'))}</button>
                 <button type="submit" class="btn-sm danger" ${as.busy ? 'disabled' : ''}>${esc(t('accounts.mergeConfirmBtn'))}</button>
               </div>
             </form>`
          : '';

        const miniQuotaHtml = renderAccountMiniQuota(a.id, isArchived);
        const editLbl = isEditing ? t('common.cancel') : t('common.edit');
        const archLbl = isArchived ? t('accounts.restoreBtn') : t('accounts.archiveBtn');
        const mergeLbl = isMerging ? t('common.cancel') : t('accounts.mergeBtn');
        const tierLabel = getAccountTierLabel(a.tier);
        const tierTone = getAccountTierTone(a.tier);
        const hasKnownTier = Boolean(a.tier && a.tier !== 'unknown');
        const tierTip = a.tierSource === 'auto_plan_tier' ? ` data-tip="${esc(t('accounts.autoPlanTierTip'))}"` : '';
        const nameTipParts = [a.name];
        if (a.externalEmail) nameTipParts.push(a.externalEmail);
        if (hasKnownTier) nameTipParts.push(tierLabel);
        if (a.note) nameTipParts.push(a.note);
        const nameTip = nameTipParts.join('\n');
        return `
          <div class="acc-list-row">
            <div class="acc-list-top">
              <div class="acc-list-name">
                <span class="acc-dot" style="background:${safeColor(a.color)}"></span>
                <span class="acc-list-title truncate" data-tip="${esc(nameTip)}" data-tip-anchor="1">${esc(a.name)}</span>
                ${a.isDefault ? `<span class="pill xs outline acc-default-pill">${esc(t('accounts.defaultTag'))}</span>` : ''}
                ${hasKnownTier ? `<span class="pill xs ${tierTone} acc-tier-badge"${tierTip}>${esc(tierLabel)}</span>` : ''}
                ${isArchived ? `<span class="pill xs warn">${esc(t('accounts.archivedTag'))}</span>` : ''}
              </div>
              ${miniQuotaHtml}
              <div class="acc-row-actions">
                <button type="button" class="icon-btn acc-icon-btn${isEditing ? ' active' : ''}" data-action="toggle-acc-edit" data-id="${esc(a.id)}" title="${esc(editLbl)}" aria-label="${esc(editLbl)}" ${ro || as.busy ? 'disabled' : ''}>${isEditing ? ICO_CLOSE : ICO_EDIT}</button>
                ${
                  !a.isDefault
                    ? `<button type="button" class="icon-btn acc-icon-btn" data-action="toggle-acc-archive" data-id="${esc(a.id)}" data-archived="${isArchived ? '0' : '1'}" title="${esc(archLbl)}" aria-label="${esc(archLbl)}" ${ro || as.busy ? 'disabled' : ''}>${isArchived ? ICO_RESTORE : ICO_ARCHIVE}</button>
                       <button type="button" class="icon-btn acc-icon-btn danger${isMerging ? ' active' : ''}" data-action="toggle-acc-merge" data-id="${esc(a.id)}" title="${esc(mergeLbl)}" aria-label="${esc(mergeLbl)}" ${ro || as.busy ? 'disabled' : ''}>${isMerging ? ICO_CLOSE : ICO_MERGE}</button>`
                    : ''
                }
              </div>
            </div>
            ${
              a.note
                ? `<div class="acc-submeta-row"><span class="muted-note truncate" style="font-size:10px">${esc(a.note)}</span></div>`
                : ''
            }
            ${editBoxHtml}
            ${mergeBoxHtml}
          </div>
        `;
      })
      .join('');

    const syncDesktopRowHtml = `
      <div class="set-mod-row acc-sync-desktop-row">
        <div class="set-mod-meta">
          <span class="set-mod-name">
            <span>${esc(t('accounts.syncDesktopLabel'))}</span>
            ${helpTip(t('accounts.syncDesktopDesc'))}
          </span>
        </div>
        <div class="seg">
          <button type="button" class="${desktopSyncMode === 'auto' ? 'active' : ''}" data-action="set-acc-desktop-sync-mode" data-mode="auto" ${ro || as.busy ? 'disabled' : ''}>${esc(t('accounts.desktopSyncAuto'))}</button>
          <button type="button" class="${desktopSyncMode === 'prompt' ? 'active' : ''}" data-action="set-acc-desktop-sync-mode" data-mode="prompt" ${ro || as.busy ? 'disabled' : ''}>${esc(t('accounts.desktopSyncPrompt'))}</button>
          <button type="button" class="${desktopSyncMode === 'off' ? 'active' : ''}" data-action="set-acc-desktop-sync-mode" data-mode="off" ${ro || as.busy ? 'disabled' : ''}>${esc(t('accounts.desktopSyncOff'))}</button>
        </div>
      </div>
      <div class="set-mod-row">
        <div class="set-mod-meta">
          <span class="set-mod-name">
            <span>${esc(t('accounts.autoApplyEmailLabel'))}</span>
            ${helpTip(t('accounts.autoApplyEmailDesc'))}
          </span>
        </div>
        <label class="switch">
          <input type="checkbox" data-action="toggle-acc-auto-email" ${autoApplyEmail ? 'checked' : ''} ${ro || as.busy ? 'disabled' : ''}>
          <span class="switch-track"></span>
        </label>
      </div>
      <div class="set-mod-row">
        <div class="set-mod-meta">
          <span class="set-mod-name">
            <span>${esc(t('accounts.autoApplyFpLabel'))}</span>
            ${helpTip(t('accounts.autoApplyFpDesc'))}
          </span>
        </div>
        <label class="switch">
          <input type="checkbox" data-action="toggle-acc-auto-fp" ${autoApplyFp ? 'checked' : ''} ${ro || as.busy ? 'disabled' : ''}>
          <span class="switch-track"></span>
        </label>
      </div>
    `;

    const switchesSectionHtml =
      st.multiAccountActive || switchCount > 0
        ? `
          <div class="set-fold-block">
            <div class="set-fold-head">
              <button type="button" class="set-fold-toggle ${switchPage ? 'open' : ''}" data-action="toggle-acc-switches" aria-expanded="${Boolean(switchPage)}">
                <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                <span>${esc(t('accounts.switchesTitle', { n: switchCount }))}</span>
              </button>
              <button type="button" class="btn-xs" data-action="open-acc-switch-from-settings" ${ro ? 'disabled' : ''}>${esc(t('accounts.backfillBtn'))}</button>
            </div>
            ${
              switchPage
                ? switches.length > 0
                  ? `<div class="acc-switch-list" data-history="switches">${switches
                      .map((sw) => {
                        const acc = getAccountById(sw.accountId);
                        const srcLbl =
                          sw.source === 'all' ? 'ALL' : sw.source === 'cli' ? 'CLI' : 'IDE';
                        const origin = sw.origin || 'manual';
                        const conf = sw.confidence || 'exact';
                        const originLbl =
                          origin === 'auto_email'
                            ? t('accounts.originAutoEmail')
                            : origin === 'auto_fingerprint'
                              ? t('accounts.originAutoFingerprint')
                              : t('accounts.originManual');
                        const confLbl =
                          conf === 'high'
                            ? t('accounts.confHigh')
                            : conf === 'medium'
                              ? t('accounts.confMedium')
                              : t('accounts.confExact');
                        const confTone = conf === 'exact' ? 'ok' : conf === 'high' ? 'accent' : 'warn';
                        const isAutoSwitch = origin !== 'manual' || Boolean(sw.hasUndoSnapshot);
                        return `
                          <div class="acc-switch-row">
                            <div class="acc-switch-info">
                              <div class="acc-switch-top num">
                                <span class="acc-dot" style="background:${safeColor(acc?.color)}"></span>
                                <strong class="acc-switch-acc truncate">${esc(getAccountDisplayName(sw.accountId))}</strong>
                                <span class="acc-switch-tags">
                                  <span class="pill xs outline">${srcLbl}</span>
                                  <span class="pill xs ${origin === 'manual' ? 'outline' : 'accent'} acc-origin-pill">${esc(originLbl)}</span>
                                  ${origin !== 'manual' ? `<span class="pill xs ${confTone} acc-conf-pill">${esc(confLbl)}</span>` : ''}
                                </span>
                                <span class="acc-switch-time mono">${esc(fmtTimeShort(sw.effectiveFromMs))}</span>
                              </div>
                              ${sw.note ? `<div class="muted-note truncate" style="font-size:10px">${esc(sw.note)}</div>` : ''}
                            </div>
                            ${
                              isAutoSwitch
                                ? `<button type="button" class="btn-xs" data-action="undo-acc-switch" data-id="${esc(sw.id)}" ${ro || as.busy ? 'disabled' : ''}>${esc(t('accounts.undoSwitchBtn'))}</button>`
                                : `<button type="button" class="btn-xs danger" data-action="delete-acc-switch" data-id="${esc(sw.id)}" ${ro || as.busy ? 'disabled' : ''}>${esc(t('accounts.deleteSwitch'))}</button>`
                            }
                          </div>
                        `;
                      })
                      .join('')}</div>`
                  : switchPage.totalCount === 0 ? `<div class="muted-note" style="font-size:11px">${esc(t('accounts.switchesEmpty'))}</div>` : ''
                : ''
            }
            ${switchPage ? ctx.renderDetailFooter('switches') : ''}
          </div>
        `
        : '';

    const curAddTierItem = tierOptions.find((o) => o.value === (as.addTier || 'unknown')) || tierOptions[0];
    const detectedChipHtml =
      recentIdentity && recentIdentity.email
        ? `<div class="acc-detected-chip">
             <span class="truncate">${esc(
               t('accounts.detectedLoginChip', {
                 email: recentIdentity.email,
                 tier:
                   recentIdentity.plan_tier ||
                   (recentIdentity.tier && recentIdentity.tier !== 'unknown' ? getAccountTierLabel(recentIdentity.tier) : '')
                     ? ` (${recentIdentity.plan_tier || getAccountTierLabel(recentIdentity.tier)})`
                     : ''
               })
             )}</span>
             <button type="button" class="btn-xs" data-action="prefill-acc-identity">${esc(t('accounts.prefillBtn'))}</button>
           </div>`
        : '';

    const accSecExpanded = isSettingsSectionExpanded('accounts');
    return `
      <section class="set-section" id="set-section-accounts">
        ${renderCollapsibleTitleRow(
          'accounts',
          esc(t('accounts.sectionTitle')),
          `<span class="pill outline num">${accounts.length}</span>`,
          t('accounts.sectionHelp')
        )}
        ${accSecExpanded ? `<div class="set-card">
          ${!st.multiAccountActive ? `<div class="muted-note" style="font-size:11px;line-height:1.45">${esc(t('accounts.singleHint'))}</div>` : ''}
          <div class="acc-list-scroll${as.editingId || as.mergingId ? ' is-editing' : ''}" data-acc-list-scroll>${accountRowsHtml}</div>
          ${
            !ro
              ? as.addOpen
                ? `<form class="acc-inline-box" data-action="create-account">
                     <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                       <strong style="font-size:11.5px">${esc(t('accounts.addTitle'))}</strong>
                       <button type="button" class="btn-xs" data-action="probe-acc-add-identity" ${as.probingIdentity || as.adding ? 'disabled' : ''}>${esc(as.probingIdentity ? t('accounts.probingAddBtn') : t('accounts.probeAddBtn'))}</button>
                     </div>
                     <div class="muted-note${as.probeInfo ? '' : ' hidden'}" data-acc-probe-info style="font-size:10.5px">${esc(as.probeInfo || '')}</div>
                     ${detectedChipHtml}
                     <div class="field">
                       <label for="set-acc-add-name">${esc(t('accounts.nameLabel'))}</label>
                       <input id="set-acc-add-name" type="text" name="name" maxlength="48" placeholder="${esc(t('accounts.namePlaceholder'))}" value="${esc(as.addName)}" required>
                     </div>
                     <div class="acc-inline-grid">
                       <div class="field">
                         <label for="set-acc-add-email">${esc(t('accounts.emailLabel'))}</label>
                         <input id="set-acc-add-email" type="email" name="externalEmail" maxlength="160" placeholder="${esc(t('accounts.emailPlaceholder'))}" value="${esc(as.addEmail)}">
                       </div>
                       <div class="field">
                         <label>${esc(t('accounts.tierLabel'))}</label>
                         ${renderCustomDropdown({
                           id: 'set-acc-add-tier',
                           label: curAddTierItem.label,
                           items: tierOptions,
                           activeVal: curAddTierItem.value,
                           pickAction: 'pick-acc-add-tier',
                           fullWidth: true,
                           small: true
                         })}
                       </div>
                     </div>
                     <div class="field">
                       <label>${esc(t('accounts.colorLabel'))}</label>
                       ${renderSwatches(as.addColor, 'pick-acc-add-color')}
                     </div>
                     <div class="field">
                       <label for="set-acc-add-note">${esc(t('accounts.noteOptional'))}</label>
                       <input id="set-acc-add-note" type="text" name="note" maxlength="160" placeholder="${esc(t('accounts.noteFieldPlaceholder'))}" value="${esc(as.addNote)}">
                     </div>
                     ${
                       showRenameDefaultHint
                         ? `<div class="field">
                              <label for="set-acc-rename-default">${esc(t('accounts.renameDefaultLabel'))}</label>
                              <input id="set-acc-rename-default" type="text" name="renameDefaultTo" maxlength="48" placeholder="${esc(t('accounts.renameDefaultPlaceholder'))}" value="${esc(as.renameDefaultTo)}">
                            </div>`
                         : ''
                     }
                     <div style="display:flex;justify-content:flex-end;gap:6px">
                       <button type="button" class="btn-sm" data-action="cancel-acc-add">${esc(t('common.cancel'))}</button>
                       <button type="submit" class="btn-sm primary" ${as.adding ? 'disabled' : ''}>${esc(as.adding ? t('accounts.adding') : t('accounts.addBtn'))}</button>
                     </div>
                   </form>`
                : `<button type="button" class="acc-add-toggle" data-action="toggle-acc-add">${esc(t('accounts.addToggleBtn'))}</button>`
              : ''
          }
          ${as.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(as.error)}</div>` : ''}
          ${as.msg ? `<div class="muted-note" style="color:var(--ok);font-size:11px">${esc(as.msg)}</div>` : ''}
          ${syncDesktopRowHtml}
          ${switchesSectionHtml}
          ${num(st.unattributedTurns, 0) > 0 ? `<div class="muted-note" style="font-size:10.5px;border-top:1px solid var(--line);padding-top:6px">${esc(t('accounts.unattributedNote', { n: num(st.unattributedTurns, 0) }))}</div>` : ''}
        </div>` : ''}
      </section>
    `;
  }

  function renderSettingsLoginSwitchSection() {
    if (isReadOnlyMode()) return '';
    const ICO_REFRESH = '<svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.35-3.42"/><path d="M13 3v2.5h-2.5"/></svg>';
    const ICO_TRASH = '<svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>';
    const ICO_UNINSTALL = '<svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v4.5"/><path d="M4.8 4.4a5 5 0 1 0 6.4 0"/></svg>';

    const wiz = state.cliWizard || {};
    const wizData = wiz.data;
    const wizState = wizData?.state || 'idle';
    const wizBadgeKeyMap = {
      checking: 'accounts.cliWizardBadgeChecking',
      confirm_switch: 'accounts.cliWizardBadgeConfirm',
      awaiting_url: 'accounts.cliWizardBadgeAwaitingUrl',
      awaiting_code: 'accounts.cliWizardBadgeAwaitingCode',
      submitting_code: 'accounts.cliWizardBadgeSubmitting',
      verifying: 'accounts.cliWizardBadgeVerifying',
    };
    const wizBadgeLabel = wizBadgeKeyMap[wizState] ? t(wizBadgeKeyMap[wizState]) : '';

    const title = renderCollapsibleTitleRow(
      'login-switch',
      esc(t('accounts.loginSwitchTitle')),
      wizBadgeLabel ? `<span class="pill xs accent">${esc(wizBadgeLabel)}</span>` : ''
    );
    const expanded = isSettingsSectionExpanded('login-switch');
    const spinnerHtml = '<span class="sync-spinner" aria-hidden="true"></span>';
    let stateBodyHtml = '';
    if (wizState === 'checking') {
      stateBodyHtml = `<div class="cli-wizard-progress">${spinnerHtml}<span>${esc(t('accounts.cliWizardStateChecking'))}</span></div>`;
    } else if (wizState === 'confirm_switch') {
      const email = wizData.currentEmail || wizData.currentAccount?.email;
      const confirmMsg = email
        ? t('accounts.cliWizardConfirmSignedIn', { acc: email })
        : t('accounts.cliWizardConfirmSignedInUnknown');
      stateBodyHtml = `
        <div class="cli-wizard-confirm-box">
          <div style="font-size:11px;line-height:1.45;color:var(--fg)">${esc(confirmMsg)}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn-xs primary" data-action="cli-wizard-confirm-switch" ${wiz.busy ? 'disabled' : ''}>${esc(t('accounts.cliWizardConfirmSwitchBtn'))}</button>
            <button type="button" class="btn-xs" data-action="cli-wizard-cancel" ${wiz.busy ? 'disabled' : ''}>${esc(t('accounts.cliWizardCancelBtn'))}</button>
          </div>
        </div>
      `;
    } else if (wizState === 'awaiting_url') {
      stateBodyHtml = `<div class="cli-wizard-progress">${spinnerHtml}<span>${esc(t('accounts.cliWizardStateAwaitingUrl'))}</span></div>`;
    } else if (wizState === 'awaiting_code' && wizData?.authUrl) {
      stateBodyHtml = `
        <div class="muted-note" style="font-size:11px">${esc(t('accounts.cliWizardStateAwaitingCode'))}</div>
        <div class="cli-wizard-url-row">
          <input type="text" class="cli-wizard-url-input mono" readonly value="${esc(wizData.authUrl)}" aria-label="Google OAuth URL">
          <button type="button" class="btn-xs primary" data-action="cli-wizard-copy-url">${esc(wiz.copyStatus || t('accounts.cliWizardCopyUrlBtn'))}</button>
        </div>
        <form class="cli-wizard-code-row" data-action="cli-wizard-submit-code">
          <input id="cli-wizard-code-input" type="password" autocomplete="off" spellcheck="false" class="cli-wizard-code-input mono" placeholder="${esc(t('accounts.cliWizardCodePlaceholder'))}" required ${wiz.busy ? 'disabled' : ''}>
          <button type="submit" class="btn-xs primary" ${wiz.busy ? 'disabled' : ''}>${esc(t('accounts.cliWizardSubmitBtn'))}</button>
        </form>
      `;
    } else if (wizState === 'submitting_code') {
      stateBodyHtml = `<div class="cli-wizard-progress">${spinnerHtml}<span>${esc(t('accounts.cliWizardStateSubmitting'))}</span></div>`;
    } else if (wizState === 'verifying') {
      stateBodyHtml = `<div class="cli-wizard-progress">${spinnerHtml}<span>${esc(t('accounts.cliWizardStateVerifying'))}</span></div>`;
    } else if (wizState === 'done') {
      const emailPart = wizData?.result?.email ? ` (${wizData.result.email})` : '';
      const syncFailed = wizData?.result?.syncOk === false;
      stateBodyHtml = syncFailed
        ? `<div class="sw-notice warn"><span>${esc(t('accounts.cliWizardDoneSyncFailedMsg', { email: emailPart, err: wizData?.result?.syncError || '' }))}</span></div>`
        : `<div class="sw-notice ok"><span>${esc(t('accounts.cliWizardDoneMsg', { email: emailPart }))}</span></div>`;
    } else if (wizState === 'error' && wizData?.error) {
      stateBodyHtml = `<div class="sw-notice bad"><span>${esc(wizData.errorCode === 'cli_upgrade_required' ? t('accounts.cliWizardUpgrade') : wizData.error)}</span></div>`;
    }

    const sw = state.accountSwitcher || {};
    const swData = sw.data || null;
    const swEnabled = Boolean(swData?.installed && swData?.enabled && swData?.compatible);
    const swIncompat = Boolean(swData?.installed && swData?.enabled && !swData?.compatible);
    const swPlatform = swData?.platform || wizData?.platform || 'linux';
    const swScope = sw.scope || (swPlatform === 'linux' ? 'cli+hub' : 'desktop');
    const swProtLabel =
      swData?.vaultProtection === 'keychain_aes_256_gcm'
        ? t('accounts.switcherProtKeychain')
        : swData?.vaultProtection === 'dpapi_aes_256_gcm'
          ? t('accounts.switcherProtDpapi')
          : t('accounts.switcherProtFile');
    const accountsByEmail = new Map();
    for (const acc of state.accountsState?.accounts || []) {
      const em = String(acc?.externalEmail || '').trim().toLowerCase();
      if (em && !accountsByEmail.has(em)) accountsByEmail.set(em, acc);
    }

    let switcherMountHtml = '';
    if (!swEnabled) {
      const canLocalInstall = swData ? swData.canLocalInstall !== false : true;
      const incompatNote = swIncompat
        ? `<div class="sw-notice warn"><span>${esc(t('accounts.switcherIncompatible', { ver: swData.version || '—' }))}</span></div>`
        : '';
      switcherMountHtml = `
        <div id="account-switcher-mount" class="sw-section">
          <div class="sw-block-head">
            <span class="sw-block-title">
              <span class="truncate">${esc(t('accounts.switcherTitle'))}</span>
              ${helpTip(t('accounts.switcherNotInstalledTip'))}
              <span class="pill xs ${swIncompat ? 'warn' : 'outline'}">${esc(t(swIncompat ? 'accounts.switcherIncompatTag' : 'accounts.switcherDisabledTag'))}</span>
            </span>
            <div class="sw-head-actions">
              ${canLocalInstall ? `<button type="button" class="btn-xs primary" data-action="switcher-open-install" ${sw.busy ? 'disabled' : ''}>${esc(t('accounts.switcherEnableInstallBtn'))}</button>` : ''}
              <button type="button" class="btn-xs" data-action="switcher-copy-cmd">${esc(sw.copyStatus || t('accounts.switcherCopyCmd'))}</button>
              <button type="button" class="icon-btn acc-icon-btn" data-action="switcher-refresh" data-tip="${esc(t('accounts.switcherRedetect'))}" data-tip-anchor="1" aria-label="${esc(t('accounts.switcherRedetect'))}" ${sw.busy ? 'disabled' : ''}>${ICO_REFRESH}</button>
            </div>
          </div>
          <div class="set-mod-desc">${esc(t('accounts.switcherInstallHint'))}</div>
          ${incompatNote}
          ${sw.msg ? `<div class="sw-notice ${sw.msgTone === 'bad' ? 'bad' : sw.msgTone === 'warn' ? 'warn' : 'ok'}"><span>${esc(sw.msg)}</span></div>` : ''}
        </div>
      `;
    } else {
      const slotsList = Array.isArray(swData.slots) ? swData.slots : [];
      const activeSum = swData.activeSlotSummary;
      const activeEmail = activeSum?.present && activeSum.email ? String(activeSum.email).trim() : '';
      const activeEmailLower = activeEmail.toLowerCase();
      const matchedActiveAcc = activeEmailLower ? accountsByEmail.get(activeEmailLower) : null;
      const hubEmail = swPlatform === 'linux' && activeSum?.hubPresent && activeSum.hubEmail ? String(activeSum.hubEmail).trim() : '';
      const hubEmailLower = hubEmail.toLowerCase();
      const matchedHubAcc = hubEmailLower ? accountsByEmail.get(hubEmailLower) : null;
      const fmtAccLabel = (acc, emailStr) =>
        acc && acc.name && acc.name.toLowerCase() !== emailStr.toLowerCase() ? `${acc.name} (${emailStr})` : emailStr;
      let activeDisplay = t('accounts.switcherActiveEmpty');
      if (activeSum?.present) {
        if (swPlatform === 'linux' && hubEmail && hubEmailLower !== activeEmailLower) {
          activeDisplay = `CLI: ${matchedActiveAcc?.name || activeEmail} · IDE: ${matchedHubAcc?.name || hubEmail}`;
        } else {
          activeDisplay = fmtAccLabel(matchedActiveAcc, activeEmail || activeSum.name);
        }
      } else if (hubEmail) {
        activeDisplay = `IDE: ${fmtAccLabel(matchedHubAcc, hubEmail)}`;
      }

      const warnHtml = [
        swData.sharedFsWarning || swData.multiUserWarning
          ? `<div class="sw-notice warn"><span>${esc(t('accounts.switcherSharedFsWarn'))}</span></div>`
          : '',
        swData.hasJournal
          ? `<div class="sw-notice bad"><span>${esc(t('accounts.switcherJournalWarn'))}</span><button type="button" class="btn-xs" data-action="switcher-recover" ${sw.busy ? 'disabled' : ''}>${esc(t('accounts.switcherRecoverBtn'))}</button></div>`
          : '',
        swData.lastNotice?.status === 'stale_ls'
          ? `<div class="sw-notice warn"><span>${esc(t('accounts.switcherStaleLsWarn'))}</span></div>`
          : '',
        swData.lastNotice?.status === 'failed'
          ? `<div class="sw-notice bad"><span>${esc(
              Array.isArray(swData.lastNotice.staleProcesses) && swData.lastNotice.staleProcesses.length > 0
                ? t('accounts.switcherBusyProcsErr', {
                    procs: swData.lastNotice.staleProcesses.map((p) => `${p.name}(${p.pid})`).join(', '),
                  })
                : swData.lastNotice.errorCode || t('common.readFailed')
            )}</span></div>`
          : '',
      ]
        .filter(Boolean)
        .join('');

      const linuxRestartServer = Boolean(sw.linuxRestartServer);
      let scopeControlHtml = '';
      if (swPlatform === 'linux') {
        scopeControlHtml = `
          <div class="set-mod-row sw-opt-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">
                <span>${esc(t('accounts.switcherScopeLabel'))}</span>
                ${helpTip(t('accounts.switcherScopeTip'))}
              </span>
            </div>
            <div class="seg">
              <button type="button" class="${swScope === 'cli+hub' ? 'active' : ''}" data-action="switcher-scope" data-scope="cli+hub" ${sw.busy ? 'disabled' : ''}>${esc(t('accounts.switcherScopeCliHub'))}</button>
              <button type="button" class="${swScope === 'cli' ? 'active' : ''}" data-action="switcher-scope" data-scope="cli" ${sw.busy ? 'disabled' : ''}>${esc(t('accounts.switcherScopeCli'))}</button>
            </div>
          </div>
          ${
            swScope === 'cli+hub'
              ? `<div class="set-mod-row sw-opt-row">
                  <div class="set-mod-meta">
                    <span class="set-mod-name">
                      <span>${esc(t('accounts.switcherLinuxRestartLabel'))}</span>
                      ${helpTip(t('accounts.switcherLinuxRestartTip'))}
                    </span>
                  </div>
                  <label class="switch">
                    <input type="checkbox" data-action="switcher-linux-restart" ${linuxRestartServer ? 'checked' : ''} ${sw.busy ? 'disabled' : ''}>
                    <span class="switch-track"></span>
                  </label>
                </div>`
              : ''
          }
        `;
      }

      const autoCaptureOn = state.config?.switcherAutoCapture !== false;
      const autoCaptureRowHtml = `
        <div class="set-mod-row sw-opt-row">
          <div class="set-mod-meta">
            <span class="set-mod-name">
              <span>${esc(t('accounts.switcherAutoCaptureLabel'))}</span>
              ${helpTip(t('accounts.switcherAutoCaptureTip'))}
            </span>
          </div>
          <label class="switch">
            <input type="checkbox" data-action="toggle-switcher-auto-capture" ${autoCaptureOn ? 'checked' : ''} ${sw.busy ? 'disabled' : ''}>
            <span class="switch-track"></span>
          </label>
        </div>
      `;

      const activeMatches = activeEmailLower
        ? slotsList.filter((s) => String(s.email || '').trim().toLowerCase() === activeEmailLower).length
        : 0;

      const slotRowsHtml =
        slotsList.length > 0
          ? `<div class="sw-slot-list">${slotsList
              .map((slot) => {
                const slotEmail = String(slot.email || '').trim();
                const slotEmailLower = slotEmail.toLowerCase();
                const matchedAcc = slotEmailLower ? accountsByEmail.get(slotEmailLower) : null;
                const isActiveSlot = Boolean(activeEmailLower && activeMatches === 1 && slotEmailLower === activeEmailLower);
                const primaryName = matchedAcc?.name || slot.label || slotEmail || slot.slotId.slice(0, 8);
                const showEmailSub = Boolean(slotEmail && primaryName.toLowerCase() !== slotEmailLower);
                const dotColor = matchedAcc?.color
                  ? safeColor(matchedAcc.color)
                  : isActiveSlot
                    ? 'var(--ok)'
                    : 'var(--accent)';
                const tipLines = [primaryName];
                if (showEmailSub) tipLines.push(slotEmail);
                const rowTip = tipLines.join('\n');
                return `
                  <div class="sw-slot-row${isActiveSlot ? ' is-active' : ''}">
                    <div class="sw-slot-main">
                      <span class="acc-dot" style="background:${dotColor}"></span>
                      <span class="sw-slot-title truncate" data-tip="${esc(rowTip)}" data-tip-anchor="1">${esc(primaryName)}</span>
                      ${showEmailSub ? `<span class="sw-slot-email mono truncate" data-tip="${esc(slotEmail)}" data-tip-anchor="1">${esc(slotEmail)}</span>` : ''}
                      ${isActiveSlot ? `<span class="pill xs ok">${esc(t('accounts.switcherCurrentBadge'))}</span>` : ''}
                      ${slot.autoCaptured ? `<span class="pill xs outline">${esc(t('accounts.switcherAutoCapturedTag'))}</span>` : ''}
                    </div>
                    <div class="sw-slot-actions">
                      <button type="button" class="btn-xs ${isActiveSlot ? '' : 'primary'}" data-action="switcher-switch" data-slot-id="${esc(slot.slotId)}" ${sw.busy || swData.hasJournal ? 'disabled' : ''}>${esc(t('accounts.switcherSwitchBtn'))}</button>
                      <button type="button" class="icon-btn acc-icon-btn danger" data-action="switcher-remove" data-slot-id="${esc(slot.slotId)}" data-slot-name="${esc(primaryName)}" data-tip="${esc(t('accounts.switcherRemoveTip'))}" data-tip-anchor="1" aria-label="${esc(t('accounts.switcherRemoveBtn'))}" ${sw.busy ? 'disabled' : ''}>${ICO_TRASH}</button>
                    </div>
                  </div>
                `;
              })
              .join('')}</div>`
          : `<div class="muted-note" style="font-size:11px">${esc(t('accounts.switcherEmptySlots'))}</div>`;

      const captureBtnHtml =
        wizState === 'done' && !autoCaptureOn
          ? `<button type="button" class="btn-xs primary" data-action="switcher-capture" data-from-wizard="1" ${sw.busy || swData.hasJournal ? 'disabled' : ''}>${esc(t('accounts.switcherSaveWizardBtn'))}</button>`
          : `<button type="button" class="btn-xs" data-action="switcher-capture" ${sw.busy || swData.hasJournal ? 'disabled' : ''}>${esc(t('accounts.switcherCaptureBtn'))}</button>`;

      switcherMountHtml = `
        <div id="account-switcher-mount" class="sw-section">
          <div class="sw-block-head">
            <span class="sw-block-title">
              <span class="truncate">${esc(t('accounts.switcherTitle'))}</span>
              ${helpTip(t('accounts.switcherTitleTip', { ver: swData.version || '1.0.0', prot: swProtLabel }))}
            </span>
            <div class="sw-head-actions">
              ${captureBtnHtml}
              <button type="button" class="icon-btn acc-icon-btn" data-action="switcher-refresh" data-tip="${esc(t('accounts.switcherRedetect'))}" data-tip-anchor="1" aria-label="${esc(t('accounts.switcherRedetect'))}" ${sw.busy ? 'disabled' : ''}>${ICO_REFRESH}</button>
              <button type="button" class="icon-btn acc-icon-btn danger" data-action="switcher-uninstall" data-tip="${esc(t('accounts.switcherUninstallTip'))}" data-tip-anchor="1" aria-label="${esc(t('accounts.switcherUninstallTip'))}" ${sw.busy ? 'disabled' : ''}>${ICO_UNINSTALL}</button>
            </div>
          </div>
          <div class="sw-active-bar">
            <div class="sw-active-left">
              <span class="acc-dot" style="background:${activeSum?.present ? (matchedActiveAcc?.color ? safeColor(matchedActiveAcc.color) : 'var(--ok)') : 'var(--fg-muted)'}"></span>
              <span class="sw-active-lbl">${esc(t('accounts.switcherActiveLabel'))}</span>
              <span class="sw-active-email mono truncate" data-tip="${esc(activeDisplay)}" data-tip-anchor="1">${esc(activeDisplay)}</span>
            </div>
            <span class="sw-prot-meta">${esc(swProtLabel)}</span>
          </div>
          ${warnHtml}
          ${scopeControlHtml}
          ${autoCaptureRowHtml}
          ${slotRowsHtml}
          ${sw.msg ? `<div class="sw-notice ${sw.msgTone === 'bad' ? 'bad' : sw.msgTone === 'warn' ? 'warn' : 'ok'}"><span>${esc(sw.msg)}</span></div>` : ''}
        </div>
      `;
    }

    const isSharedDesktopAuth = swPlatform === 'darwin' || swPlatform === 'win32';
    return `
      <section class="set-section" id="set-section-login-switch">
        ${title}
        ${expanded ? `<div class="set-card">
          <div class="cli-wizard-box">
            <div class="sw-block-head">
              <span class="sw-block-title">
                <span class="truncate">${esc(t(isSharedDesktopAuth ? 'accounts.cliWizardSharedTitle' : 'accounts.cliWizardTitle'))}</span>
                ${helpTip(t('accounts.cliWizardPkceNote'))}
              </span>
              <div class="sw-head-actions">
                ${wizBadgeLabel && wizState !== 'confirm_switch' ? `<button type="button" class="btn-xs" data-action="cli-wizard-cancel">${esc(t('accounts.cliWizardCancelBtn'))}</button>` : ''}
                <button type="button" class="btn-xs primary" data-action="cli-wizard-start" data-mode="auto" ${wiz.busy || wizBadgeLabel ? 'disabled' : ''}>${esc(t('accounts.cliWizardStartBtn'))}</button>
              </div>
            </div>
            <div class="set-mod-desc">${esc(t(isSharedDesktopAuth ? 'accounts.cliWizardSharedHint' : 'accounts.cliWizardHint'))}</div>
            ${stateBodyHtml}
            ${wiz.msg ? `<div class="sw-notice ${wiz.msgTone === 'bad' ? 'bad' : 'ok'}"><span>${esc(wiz.msg)}</span></div>` : ''}
          </div>
          ${switcherMountHtml}
        </div>` : ''}
      </section>
    `;
  }

  function formatAutoQuotaError(code, fallbackMsg = '') {
    switch (code) {
      case 'not_installed':
        return t('autoQuota.cliMissing');
      case 'not_authenticated':
        return t('autoQuota.cliAuthErr');
      case 'network_error':
        return t('autoQuota.cliNetErr');
      case 'timeout':
        return t('autoQuota.cliTimeoutErr');
      case 'parse_error':
        return t('autoQuota.cliParseErr');
      default:
        return fallbackMsg || code || t('common.readFailed');
    }
  }

  function renderSettingsIfNotEditing() {
    if (!state.settingsOpen) return;
    const active = document.activeElement;
    const ddScope = dropdownScopeOf(state.openDropdown);
    const settingsDdMounted = ddScope === 'settings' && Boolean(dom.settingsBody.querySelector('.req-dd-menu'));
    const editingSettings = Boolean(
      state.settingsPointerDown ||
        (active && active.closest && active.closest('#settings-body input, #settings-body .req-dd-wrap')) ||
        settingsDdMounted
    );
    if (!editingSettings) {
      state.pendingSettingsRerender = false;
      renderSettings();
    } else {
      state.pendingSettingsRerender = true;
    }
  }

  async function fetchAutoQuotaStatus({ forceProbe = false } = {}) {
    const aq = state.autoQuota;
    if (forceProbe) {
      if (isReadOnlyMode()) return;
      aq.probing = true;
      renderSettingsIfNotEditing();
    } else if (aq.loading) {
      aq.pendingRefresh = true;
      return;
    } else {
      aq.loading = true;
    }
    try {
      const data = forceProbe
        ? await postJson('/api/auto-quota/probe', {})
        : await getJson('/api/auto-quota/status');
      aq.data = data;
      aq.lastFetchedAt = Date.now();
    } catch {
      // ignore transient status errors
    } finally {
      aq.loading = false;
      aq.probing = false;
      renderSettingsIfNotEditing();
      if (isModuleActiveForView('quota-budget')) renderGrid();
      if (aq.pendingRefresh) {
        aq.pendingRefresh = false;
        fetchAutoQuotaStatus();
      }
    }
  }

  async function triggerAgyCliInstall() {
    if (isReadOnlyMode() || state.autoQuota.installing) return;
    const aq = state.autoQuota;
    aq.installing = true;
    aq.msg = '';
    aq.msgTone = '';
    if (state.settingsOpen) renderSettings();
    renderGrid();
    try {
      const res = await postJson('/api/auto-quota/install-cli', {});
      if (res.autoQuota) {
        aq.data = res.autoQuota;
        aq.lastFetchedAt = Date.now();
      }
      const ir = res.installResult || {};
      if (ir.ok) {
        const verStr = ir.cli?.version ? `v${ir.cli.version}` : '';
        aq.msg = ir.alreadyInstalled
          ? t('autoQuota.installAlreadyMsg', { ver: verStr }).trim()
          : t('autoQuota.installOkNeedLogin', { ver: verStr }).trim();
        aq.msgTone = 'ok';
      } else {
        aq.msg = t('autoQuota.installErrMsg', { err: ir.error || ir.code || t('common.readFailed') });
        aq.msgTone = 'bad';
      }
    } catch (err) {
      aq.msg = t('autoQuota.installErrMsg', { err: err.message || t('common.readFailed') });
      aq.msgTone = 'bad';
    } finally {
      aq.installing = false;
      if (state.settingsOpen) renderSettings();
      if (isModuleActiveForView('quota-budget')) renderGrid();
    }
  }

  async function triggerAgyCliUpdate() {
    if (isReadOnlyMode() || state.autoQuota.updating || state.autoQuota.installing) return;
    const aq = state.autoQuota;
    aq.updating = true;
    aq.msg = '';
    aq.msgTone = '';
    if (state.settingsOpen) renderSettings();
    renderGrid();
    try {
      const res = await postJson('/api/auto-quota/update-cli', {});
      if (res.autoQuota) {
        aq.data = res.autoQuota;
        aq.lastFetchedAt = Date.now();
      }
      const ur = res.updateResult || {};
      if (ur.ok) {
        const verStr = ur.version ? `v${ur.version}` : ur.cli?.version ? `v${ur.cli.version}` : '';
        aq.msg = ur.updated
          ? t('autoQuota.updateOkMsg', { ver: verStr }).trim()
          : t('autoQuota.updateAlreadyLatestMsg', { ver: verStr }).trim();
        aq.msgTone = 'ok';
      } else {
        aq.msg = t('autoQuota.updateErrMsg', { err: ur.error || ur.code || t('common.readFailed') });
        aq.msgTone = 'bad';
      }
    } catch (err) {
      aq.msg = t('autoQuota.updateErrMsg', { err: err.message || t('common.readFailed') });
      aq.msgTone = 'bad';
    } finally {
      aq.updating = false;
      if (state.settingsOpen) renderSettings();
      if (isModuleActiveForView('quota-budget')) renderGrid();
    }
  }

  async function triggerAutoQuotaSync() {
    if (isReadOnlyMode() || state.autoQuota.syncing) return;
    const aq = state.autoQuota;
    aq.syncing = true;
    aq.msg = '';
    aq.msgTone = '';
    if (state.settingsOpen) renderSettings();
    renderGrid();
    try {
      // Do NOT pass the currently viewed filter (`state.accountId`) as target account:
      // manual sync must follow the same CLI switch timeline / fixed-account binding as background auto sync.
      const res = await postJson('/api/auto-quota/sync', {
        viewAccountId: state.accountId || 'all'
      });
      if (res.autoQuota) {
        aq.data = res.autoQuota;
        aq.lastFetchedAt = Date.now();
      }
      const sr = res.syncResult || {};
      if (sr.proposal || sr.switchNotice) {
        state.switchProposals = {
          ...(state.switchProposals || {}),
          ...(sr.proposal !== undefined ? { proposal: sr.proposal } : {}),
          ...(sr.switchNotice ? { notice: sr.switchNotice } : {}),
        };
      }
      if (sr.ok) {
        if (sr.pauseAnchorWrite) {
          aq.msg =
            sr.code === 'fixed_account_archived'
              ? t('autoQuota.syncPausedFixedArchived')
              : sr.code === 'fixed_account_missing'
                ? t('autoQuota.syncPausedFixedMissing')
                : sr.code === 'target_account_archived'
                  ? t('autoQuota.syncPausedTargetArchived')
                  : sr.code === 'target_account_missing'
                    ? t('autoQuota.syncPausedTargetMissing')
                    : sr.code === 'idle_uncertain'
                      ? t('autoQuota.syncPausedIdleUncertain')
                      : t('autoQuota.syncPausedPendingSwitch');
          aq.msgTone = 'warn';
        } else {
          const n = Array.isArray(sr.inserted) ? sr.inserted.length : 0;
          if (isMultiAccountActive() && sr.accountId) {
            const accName = getAccountDisplayName(sr.accountId);
            aq.msg =
              n > 0
                ? t('autoQuota.syncOkInsertedAcc', { n, acc: accName })
                : t('autoQuota.syncOkUnchangedAcc', { acc: accName });
          } else {
            aq.msg = n > 0 ? t('autoQuota.syncOkInserted', { n }) : t('autoQuota.syncOkUnchanged');
          }
          if (sr.autoBoundIdentity?.email) {
            aq.msg = `${aq.msg} · ${t('autoQuota.autoBoundEmailMsg', { email: sr.autoBoundIdentity.email })}`;
          }
          aq.msgTone = 'ok';
        }
      } else {
        aq.msg = formatAutoQuotaError(sr.code, sr.error);
        aq.msgTone = 'bad';
      }
      if (typeof fetchSwitchProposals === 'function') {
        void fetchSwitchProposals({ silent: true });
      }
    } catch (err) {
      aq.msg = err.message;
      aq.msgTone = 'bad';
    } finally {
      aq.syncing = false;
      if (state.settingsOpen) renderSettings();
      if (typeof renderSwitchBanners === 'function') renderSwitchBanners();
      renderGrid();
    }
  }

  function renderQuotaAutoBar() {
    const cfg = state.config.autoQuota || DEFAULT_CONFIG.autoQuota;
    const aq = state.autoQuota;
    const st = aq.data;
    const ro = isReadOnlyMode();

    const ICO_GEAR =
      '<svg class="icon" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>';

    if (!cfg.enabled) {
      return `
        <div class="aq-quota-bar muted" data-stop-card>
          <span class="muted-note" style="font-size:11px">${esc(t('autoQuota.quotaBarOff'))}</span>
          <button type="button" class="icon-btn aq-settings-icon-btn" data-action="open-settings-auto-quota" title="${esc(t('autoQuota.quotaBarGoSettings'))}" aria-label="${esc(t('autoQuota.quotaBarGoSettings'))}">${ICO_GEAR}</button>
        </div>
      `;
    }

    const rawIntMins = num(cfg.intervalMinutes, 30);
    const hrs = Math.round((rawIntMins / 60) * 10) / 10;
    const gate = st?.gate;
    const inactiveBlockCode = gate?.blockedByInactiveAccount || gate?.blockedByFixedAccount || '';
    const hasCliErr = Boolean(
      (st?.cli && (!st.cli.installed || !st.cli.ok)) || st?.lastStatus === 'error' || inactiveBlockCode
    );
    const multiAcc = isMultiAccountActive();
    const targetAccId = getAutoQuotaTargetAccountId();
    const targetAcc = multiAcc ? getAccountById(targetAccId) : null;
    const targetAccName = multiAcc ? getAccountDisplayName(targetAccId) : '';
    const targetLastSyncAt = getAutoQuotaLastSyncAtForTarget(st, targetAccId);
    const lastStr = targetLastSyncAt ? fmtRelTime(targetLastSyncAt) : t('autoQuota.neverSynced');
    const gateMatchesTarget = Boolean(
      gate && (!multiAcc || !gate.targetAccountId || gate.targetAccountId === targetAccId)
    );
    const tipStr = gateMatchesTarget
      ? multiAcc && targetAccName
        ? t('autoQuota.quotaBarTipAcc', {
            acc: targetAccName,
            h: hrs,
            turns: gate.newTurns,
            minTurns: gate.minTurns,
            spend: fmtUsd(gate.newSpendUsd),
            minSpend: fmtUsd(gate.minSpendUsd),
            last: lastStr
          })
        : t('autoQuota.quotaBarTip', {
            h: hrs,
            turns: gate.newTurns,
            minTurns: gate.minTurns,
            spend: fmtUsd(gate.newSpendUsd),
            minSpend: fmtUsd(gate.minSpendUsd),
            last: lastStr
          })
      : multiAcc && targetAccName
        ? t('autoQuota.syncNowTargetTip', { acc: targetAccName })
        : '';

    const warnLabel =
      inactiveBlockCode === 'fixed_account_archived'
        ? t('autoQuota.gateFixedArchived')
        : inactiveBlockCode === 'fixed_account_missing'
          ? t('autoQuota.gateFixedMissing')
          : inactiveBlockCode === 'target_account_archived'
            ? t('autoQuota.gateTargetArchived')
            : inactiveBlockCode === 'target_account_missing'
              ? t('autoQuota.gateTargetMissing')
              : st?.cli && !st.cli.installed
                ? t('autoQuota.quotaBarWarn')
                : formatAutoQuotaError(st?.lastErrorCode || st?.cli?.status, st?.lastError || st?.cli?.error);

    const targetChipHtml =
      multiAcc && targetAccName
        ? `<span class="aq-target-chip" title="${esc(t('autoQuota.syncNowTargetTip', { acc: targetAccName }))}"><span class="aq-target-arrow">→</span><span class="acc-dot" style="background:${safeColor(targetAcc?.color)}"></span><span class="aq-target-name">${esc(targetAccName)}</span></span>`
        : '';

    const statusBadge = hasCliErr
      ? `<button type="button" class="pill warn aq-pill-btn" data-action="open-settings-auto-quota" title="${esc(warnLabel)}">⚠ ${esc(t('autoQuota.quotaBarWarn'))}</button>`
      : `<span class="aq-status-pill" title="${esc(tipStr)}"><span class="aq-dot ok"></span><span class="aq-interval-txt">${esc(`${hrs}h`)}</span>${targetChipHtml}${targetLastSyncAt ? `<span class="muted-note num aq-last-txt">· ${esc(lastStr)}</span>` : ''}</span>`;

    const syncBtnTitle =
      multiAcc && targetAccName ? ` title="${esc(t('autoQuota.syncNowTargetTip', { acc: targetAccName }))}"` : '';

    return `
      <div class="aq-quota-bar-wrap" data-stop-card>
        <div class="aq-quota-bar">
          ${statusBadge}
          <div style="display:flex;align-items:center;gap:4px;flex:none">
            <button type="button" class="btn-sm" data-action="sync-auto-quota-now"${syncBtnTitle} ${aq.syncing || ro ? 'disabled' : ''}>${esc(aq.syncing ? t('autoQuota.syncingBtn') : t('autoQuota.syncNowBtn'))}</button>
            <button type="button" class="icon-btn aq-settings-icon-btn" data-action="open-settings-auto-quota" title="${esc(t('autoQuota.quotaBarGoSettings'))}" aria-label="${esc(t('autoQuota.quotaBarGoSettings'))}">${ICO_GEAR}</button>
          </div>
        </div>
        ${aq.msg ? `<div class="muted-note" style="font-size:10.5px;color:${aq.msgTone === 'bad' ? 'var(--bad)' : aq.msgTone === 'warn' ? 'var(--warn)' : 'var(--ok)'}">${esc(aq.msg)}</div>` : ''}
      </div>
    `;
  }

  function formatProviderCapBadges(caps = {}) {
    const items = [];
    if (caps.quota) items.push(t('autoQuota.capQuota'));
    if (caps.email) items.push(t('autoQuota.capEmail'));
    if (caps.planTier) items.push(t('autoQuota.capPlanTier'));
    if (caps.zeroToken) items.push(t('autoQuota.capZeroToken'));
    if (caps.backgroundDefault) items.push(t('autoQuota.capBackground'));
    if (caps.onDemandOnly) items.push(t('autoQuota.capOnDemand'));
    if (caps.passiveReadOnly) items.push(t('autoQuota.capPassive'));
    return items.map((lbl) => `<span class="pill xs outline">${esc(lbl)}</span>`).join('');
  }

  function formatProviderPlatformBadge(ps = {}) {
    const plats = [];
    if (ps.linux) plats.push('Linux');
    if (ps.darwin) plats.push('macOS');
    if (ps.win32) plats.push('Windows');
    const base = plats.join(' · ') || '—';
    const note = ps.windowsNote ? ` (${ps.windowsNote})` : '';
    return `<span class="pill xs outline aq-plat-pill">${esc(t('autoQuota.platformSupportLabel'))}: ${esc(base + note)}</span>`;
  }

  function renderAutoQuotaProvidersBlock(cfg) {
    const aq = state.autoQuota;
    const provData = aq.providersData;
    const providers = Array.isArray(provData?.providers) ? provData.providers : [];
    const bridgeSnippet = provData?.bridgeSnippet || null;

    if (!provData) {
      return `<div class="muted-note" style="font-size:11px">${esc(aq.providersLoading ? t('autoQuota.rechecking') : t('autoQuota.providersTitle'))}</div>`;
    }

    const activeProv = cfg.provider || 'agy_cli';
    const cardsHtml = providers
      .map((p) => {
        const isCurrent = activeProv === p.id || (Array.isArray(p.aliases) && p.aliases.includes(activeProv));
        const locBase = `autoQuota.providers.${p.id}`;
        const nameText = t(`${locBase}.name`) !== `${locBase}.name` ? t(`${locBase}.name`) : p.name;
        const descText = t(`${locBase}.desc`) !== `${locBase}.desc` ? t(`${locBase}.desc`) : p.description;
        const riskText = t(`${locBase}.risk`) !== `${locBase}.risk` ? t(`${locBase}.risk`) : p.riskNotice;

        let bridgeBoxHtml = '';
        if (p.id === 'agy_cli_statusline_bridge' && bridgeSnippet) {
          bridgeBoxHtml = `
            <div class="aq-bridge-box">
              <div class="aq-bridge-head">
                <span class="aq-bridge-title">${esc(t('autoQuota.bridgeSnippetTitle'))}</span>
                <button type="button" class="btn-xs" data-action="copy-aq-bridge-snippet">${esc(aq.bridgeCopyStatus || t('autoQuota.copyBridgeBtn'))}</button>
              </div>
              <div class="aq-bridge-note">${esc(t('autoQuota.bridgeNeverModifies'))}</div>
              <div class="muted-note mono" style="font-size:10px">${esc(t('autoQuota.bridgeTargetFileLabel'))}: ${esc(bridgeSnippet.targetFile || '')}</div>
              <pre class="aq-bridge-pre mono">${esc(bridgeSnippet.settingsSnippet || '')}</pre>
            </div>
          `;
        }

        return `
          <div class="aq-provider-card${isCurrent ? ' is-active' : ''}${p.available === false ? ' is-unavailable' : ''}">
            <div class="aq-provider-head">
              <strong class="aq-provider-name">${esc(nameText)}</strong>
              <div class="aq-provider-badges">
                ${p.defaultForBackground ? `<span class="pill xs accent">${esc(t('autoQuota.providerDefaultBadge'))}</span>` : ''}
                ${isCurrent ? `<span class="pill xs ok">${esc(t('autoQuota.providerActiveBadge'))}</span>` : ''}
                ${p.available === false ? `<span class="pill xs warn">${esc(t('autoQuota.providerUnavailableBadge'))}</span>` : ''}
              </div>
            </div>
            <div class="aq-provider-desc">${esc(descText)}</div>
            <div class="aq-provider-caps">
              ${formatProviderCapBadges(p.capabilities || {})}
              ${formatProviderPlatformBadge(p.platformSupport || {})}
            </div>
            <div class="aq-provider-risk">${esc(riskText)}</div>
            ${bridgeBoxHtml}
          </div>
        `;
      })
      .join('');

    return `
      <div class="aq-providers-block">
        <div class="aq-providers-title">${esc(t('autoQuota.providersTitle'))}</div>
        <div class="aq-providers-list">${cardsHtml}</div>
      </div>
    `;
  }

  function renderSettingsAutoQuotaSection() {
    const ro = isReadOnlyMode();
    const cfg = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}) };
    const aq = state.autoQuota;
    const st = aq.data;
    const cli = st?.cli || null;
    const gate = st?.gate || null;
    const guide = st?.installGuidance || null;

    const intervalItems = [
      { value: '5', label: '5m' },
      { value: '15', label: '15m' },
      { value: '30', label: '30m' },
      { value: '60', label: '1h' },
      { value: '120', label: '2h' },
      { value: '240', label: '4h' },
      { value: '360', label: '6h' },
      { value: '720', label: '12h' }
    ];
    const curIntNum = num(cfg.intervalMinutes, 30);
    const curIntervalVal = String(curIntNum);
    const curIntervalItem = intervalItems.find((it) => it.value === curIntervalVal) || {
      value: curIntervalVal,
      label: curIntNum < 60 ? `${curIntNum}m` : `${Math.round((curIntNum / 60) * 10) / 10}h`
    };

    const providerList = Array.isArray(aq.providersData?.providers) ? aq.providersData.providers : [];
    const buildProviderTip = (p) => {
      if (!p) return '';
      const locBase = `autoQuota.providers.${p.id}`;
      const descText = t(`${locBase}.desc`) !== `${locBase}.desc` ? t(`${locBase}.desc`) : p.description || '';
      const riskText = t(`${locBase}.risk`) !== `${locBase}.risk` ? t(`${locBase}.risk`) : p.riskNotice || '';
      const ps = p.platformSupport || {};
      const plats = [ps.linux && 'Linux', ps.darwin && 'macOS', ps.win32 && 'Windows'].filter(Boolean).join(' / ');
      return [descText, riskText, plats ? `${t('autoQuota.platformSupportLabel')}: ${plats}` : ''].filter(Boolean).join('\n');
    };
    const providerItems =
      providerList.length > 0
        ? providerList
            .filter((p) => p.id === 'agy_cli_usage' || p.available !== false)
            .map((p) => ({
              value: p.id === 'agy_cli_usage' ? 'agy_cli' : p.id,
              label: t(`autoQuota.providers.${p.id}.name`) !== `autoQuota.providers.${p.id}.name` ? t(`autoQuota.providers.${p.id}.name`) : p.name,
              tip: buildProviderTip(p),
            }))
        : [{ value: 'agy_cli', label: t('autoQuota.providerAgyCli') }];
    const curProviderVal =
      cfg.provider === 'agy_cli_usage' ? 'agy_cli' : cfg.provider || 'agy_cli';
    const curProviderItem =
      providerItems.find((it) => it.value === curProviderVal) || providerItems[0];
    const curProviderMeta =
      providerList.find((p) => p.id === curProviderVal || (Array.isArray(p.aliases) && p.aliases.includes(curProviderVal))) || null;
    const curProviderTip = buildProviderTip(curProviderMeta) || curProviderItem.tip || t('autoQuota.gateHelp');
    const bridgeSnippet = aq.providersData?.bridgeSnippet || null;

    let bodyHtml = '';
    if (cfg.enabled) {
      // 1. CLI readiness / status banner
      let cliStatusHtml = '';
      if (cli && !cli.installed) {
        const installCmd = guide?.command || 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
        const shellLbl = guide?.shellLabel || 'Terminal';
        const docsUrl = guide?.docsUrl || 'https://antigravity.google/docs/getting-started?tab=cli';
        const canOneClick = guide?.oneClickSupported !== false;
        cliStatusHtml = `
          <div class="aq-install-box">
            <div class="aq-install-head">
              <span class="pill warn">${esc(t('autoQuota.cliMissing'))}</span>
              <div class="aq-ready-actions">
                <button type="button" class="icon-btn aq-icon-btn${aq.probing ? ' spinning' : ''}" data-action="probe-auto-quota" data-tip="${esc(aq.probing ? t('autoQuota.rechecking') : t('autoQuota.recheckBtn'))}" data-tip-anchor="1" aria-label="${esc(aq.probing ? t('autoQuota.rechecking') : t('autoQuota.recheckBtn'))}" ${aq.installing || aq.probing || ro ? 'disabled' : ''}>
                  <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65M13.5 2.5v2.75h-2.75"/>
                  </svg>
                </button>
                ${canOneClick ? `<button type="button" class="btn-sm primary" data-action="install-agy-cli" ${aq.installing || aq.probing || ro ? 'disabled' : ''}>${esc(aq.installing ? t('autoQuota.installingBtn') : t('autoQuota.installBtn'))}</button>` : ''}
              </div>
            </div>
            ${aq.msg ? `<div class="muted-note" style="font-size:11px;color:${aq.msgTone === 'bad' ? 'var(--bad)' : aq.msgTone === 'warn' ? 'var(--warn)' : 'var(--ok)'}">${esc(aq.msg)}</div>` : ''}
            <div class="muted-note" style="font-size:11px;line-height:1.45">${esc(t('autoQuota.installStep1', { shell: shellLbl }))}</div>
            <div class="aq-cmd-row">
              <code class="aq-cmd-code">${esc(installCmd)}</code>
              <button type="button" class="btn-sm" data-action="copy-aq-install-cmd" data-cmd="${esc(installCmd)}">${esc(aq.copyStatus || t('autoQuota.copyCmdBtn'))}</button>
            </div>
            <div class="muted-note" style="font-size:11px;line-height:1.45">${esc(t('autoQuota.installStep2'))}</div>
            <div class="muted-note" style="font-size:10.5px;line-height:1.45;color:var(--fg-2)">${esc(t('autoQuota.unifiedAuthHint'))}</div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <a class="aq-docs-link" href="${esc(docsUrl)}" target="_blank" rel="noopener noreferrer">${esc(t('autoQuota.docsLink'))}</a>
            </div>
          </div>
        `;
      } else {
        const cliOk = Boolean(cli && cli.ok);
        const cliErrored = Boolean(cli && !cli.ok);
        const verStr = cli?.version ? `v${cli.version}` : '';
        const multiAcc = isMultiAccountActive();
        const targetAccName = multiAcc ? getAccountDisplayName(getAutoQuotaTargetAccountId()) : '';
        const lastSyncBase = st?.lastSyncAt ? fmtTimeShort(st.lastSyncAt) : t('autoQuota.neverSynced');
        const lastSyncAcc = multiAcc && st?.lastSyncAt && st?.lastAccountId ? getAccountDisplayName(st.lastAccountId) : '';
        const lastSyncStr = lastSyncAcc ? `${lastSyncBase} · ${lastSyncAcc}` : lastSyncBase;
        const summaryList = Array.isArray(st?.lastSummary) ? st.lastSummary : [];
        const fullSummaryTip = summaryList.length > 0
          ? summaryList
              .map((b) => `${poolLabel(b.pool)} ${b.windowType} ${fmtPctDirect(b.remainingPct, b.precisionStep ?? 0.01)}`)
              .join('\n')
          : '';
        const compactSummaryParts = [];
        for (const [poolKey, shortTag] of [['gemini', 'G'], ['3p', '3P']]) {
          const b7 = summaryList.find((b) => b.pool === poolKey && b.windowType === '7d');
          const b5 = summaryList.find((b) => b.pool === poolKey && b.windowType === '5h');
          if (b7 || b5) {
            const p7 = b7 ? `${Math.round(num(b7.remainingPct, 0))}%` : '—';
            const p5 = b5 ? `${Math.round(num(b5.remainingPct, 0))}%` : '—';
            compactSummaryParts.push(`${shortTag} ${p7}/${p5}`);
          }
        }
        const compactSummaryStr = compactSummaryParts.join(' · ');
        const gateInactiveCode = gate?.blockedByInactiveAccount || gate?.blockedByFixedAccount || '';
        const errHtml =
          gateInactiveCode === 'fixed_account_archived'
            ? `<div class="muted-note" style="color:var(--warn);font-size:11px">${esc(t('autoQuota.syncPausedFixedArchived'))}</div>`
            : gateInactiveCode === 'fixed_account_missing'
              ? `<div class="muted-note" style="color:var(--warn);font-size:11px">${esc(t('autoQuota.syncPausedFixedMissing'))}</div>`
              : gateInactiveCode === 'target_account_archived'
                ? `<div class="muted-note" style="color:var(--warn);font-size:11px">${esc(t('autoQuota.syncPausedTargetArchived'))}</div>`
                : gateInactiveCode === 'target_account_missing'
                  ? `<div class="muted-note" style="color:var(--warn);font-size:11px">${esc(t('autoQuota.syncPausedTargetMissing'))}</div>`
                  : cliErrored && cli.error
                    ? `<div class="muted-note" style="color:var(--bad);font-size:11px">${esc(cli.error)}</div>`
                    : st?.lastStatus === 'error' && (st.lastErrorCode || st.lastError)
                      ? `<div class="muted-note" style="color:var(--bad);font-size:11px">${esc(formatAutoQuotaError(st.lastErrorCode, st.lastError))}</div>`
                      : '';
        const syncBtnTitle =
          multiAcc && targetAccName ? ` title="${esc(t('autoQuota.syncNowTargetTip', { acc: targetAccName }))}"` : '';

        cliStatusHtml = `
          <div class="aq-ready-box">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <span class="aq-status-pill">
                <span class="aq-dot ${cliOk ? 'ok' : cliErrored ? 'warn' : 'idle'}"></span>
                <strong>${esc(cliOk ? t('autoQuota.cliReady') : cliErrored ? t('autoQuota.quotaBarWarn') : t('autoQuota.rechecking'))}</strong>
                ${verStr ? `<span class="muted-note mono">${esc(verStr)}</span>` : ''}
              </span>
              <div class="aq-ready-actions">
                <button type="button" class="icon-btn aq-icon-btn${aq.probing ? ' spinning' : ''}" data-action="probe-auto-quota" data-tip="${esc(aq.probing ? t('autoQuota.rechecking') : t('autoQuota.recheckBtn'))}" data-tip-anchor="1" aria-label="${esc(aq.probing ? t('autoQuota.rechecking') : t('autoQuota.recheckBtn'))}" ${aq.probing || aq.updating || ro ? 'disabled' : ''}>
                  <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65M13.5 2.5v2.75h-2.75"/>
                  </svg>
                </button>
                <button type="button" class="icon-btn aq-icon-btn${aq.updating ? ' updating' : ''}" data-action="update-agy-cli" data-tip="${esc(aq.updating ? t('autoQuota.updatingBtn') : t('autoQuota.updateBtnTip'))}" data-tip-anchor="1" aria-label="${esc(aq.updating ? t('autoQuota.updatingBtn') : t('autoQuota.updateBtn'))}" ${aq.updating || aq.probing || aq.syncing || ro ? 'disabled' : ''}>
                  <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M8 11.5V3M4.75 6.25L8 3l3.25 3.25M3.5 13.5h9"/>
                  </svg>
                </button>
                <button type="button" class="btn-sm primary" data-action="sync-auto-quota-now"${syncBtnTitle} ${aq.syncing || aq.updating || ro ? 'disabled' : ''}>${esc(aq.syncing ? t('autoQuota.syncingBtn') : t('autoQuota.syncNowBtn'))}</button>
              </div>
            </div>
            <div class="muted-note num" style="font-size:10.5px"${fullSummaryTip ? ` data-tip="${esc(fullSummaryTip)}" data-tip-anchor="1"` : ''}>
              ${esc(lastSyncStr)}${compactSummaryStr ? ` · <span class="mono">${esc(compactSummaryStr)}</span>` : ''}
            </div>
            ${aq.msg ? `<div class="muted-note" style="font-size:11px;color:${aq.msgTone === 'bad' ? 'var(--bad)' : aq.msgTone === 'warn' ? 'var(--warn)' : 'var(--ok)'}">${esc(aq.msg)}</div>` : ''}
            ${errHtml}
          </div>
        `;
      }

      // 2. Live gate progress string (skip if stale gate belongs to a different target during refresh)
      const curTargetId = getAutoQuotaTargetAccountId();
      const gateMatchesTarget = Boolean(
        gate && (!isMultiAccountActive() || !gate.targetAccountId || gate.targetAccountId === curTargetId)
      );
      let gateLineHtml = '';
      if (gateMatchesTarget) {
        const targetPrefix =
          isMultiAccountActive() && gate.targetAccountId
            ? `${t('autoQuota.targetAccPrefix', { acc: getAccountDisplayName(gate.targetAccountId) })} · `
            : '';
        const baseProg = t('autoQuota.progressLine', {
          turns: gate.newTurns,
          minTurns: gate.minTurns,
          spend: fmtUsd(gate.newSpendUsd),
          minSpend: fmtUsd(gate.minSpendUsd)
        });
        let tail = '';
        if (gate.reason === 'fixed_account_archived') {
          tail = ` · ${t('autoQuota.gateFixedArchived')}`;
        } else if (gate.reason === 'fixed_account_missing') {
          tail = ` · ${t('autoQuota.gateFixedMissing')}`;
        } else if (gate.reason === 'target_account_archived') {
          tail = ` · ${t('autoQuota.gateTargetArchived')}`;
        } else if (gate.reason === 'target_account_missing') {
          tail = ` · ${t('autoQuota.gateTargetMissing')}`;
        } else if (gate.reason === 'near_switch') {
          tail = ` · ${t('autoQuota.gateNearSwitch')}`;
        } else if (gate.cooldownRemainingMs > 0) {
          tail = ` · ${t('autoQuota.cooldownWait', { dur: fmtDurationMs(gate.cooldownRemainingMs) })}`;
        } else if (gate.eligible) {
          tail = ` · ${t('autoQuota.gateReady')}`;
        }
        gateLineHtml = `<div class="aq-progress-note num mono">${esc(targetPrefix + baseProg + tail)}</div>`;
      }

      // 3. Multi-account CLI binding (only visible in multi-account mode)
      let accountBindHtml = '';
      if (isMultiAccountActive()) {
        const activeAccs = getActiveAccountsList();
        const accItems = [
          { value: 'timeline', label: t('autoQuota.accountBindTimeline') },
          ...activeAccs.map((a) => ({ value: `fixed:${a.id}`, label: a.name, dotColor: a.color }))
        ];
        if (cfg.accountMode === 'fixed' && cfg.accountId && !activeAccs.some((a) => a.id === cfg.accountId)) {
          const archivedAcc = getAccountById(cfg.accountId);
          if (archivedAcc) {
            accItems.push({
              value: `fixed:${archivedAcc.id}`,
              label: `${archivedAcc.name} (${t('accounts.archivedTag')})`,
              dotColor: archivedAcc.color
            });
          }
        }
        const curAccVal =
          cfg.accountMode === 'fixed' && cfg.accountId ? `fixed:${cfg.accountId}` : 'timeline';
        const curAccItem = accItems.find((it) => it.value === curAccVal) || accItems[0];
        accountBindHtml = `
          <div class="set-mod-row aq-compact-row">
            <div class="set-mod-meta">
              <span class="set-mod-name nowrap">${esc(t('autoQuota.accountBindLabel'))}</span>
            </div>
            <div class="aq-dd-slot">
              ${renderCustomDropdown({
                id: 'set-aq-account',
                label: curAccItem.label,
                dotColor: curAccItem.dotColor || '',
                items: accItems,
                activeVal: curAccItem.value,
                pickAction: 'pick-aq-account',
                alignRight: true,
                small: true,
                fullWidth: true,
                disabled: ro
              })}
            </div>
          </div>
        `;
      }

      const advOpen = Boolean(aq.advancedOpen);
      const advSummary = t('autoQuota.advancedSummary', {
        h: curIntervalItem.label.replace(/h$/, ''),
        turns: num(cfg.minTurns, 5),
        spend: num(cfg.minSpendUsd, 3),
        w5: cfg.include5h ? ' · 5h' : ''
      });

      const providerHintHtml =
        curProviderVal === 'agy_cli'
          ? `
            <div class="aq-provider-hint">
              <div class="aq-provider-hint-text">${esc(t('autoQuota.usageProviderPtyHint'))}</div>
            </div>
          `
          : '';

      const bridgeInlineHtml =
        curProviderVal === 'agy_cli_statusline_bridge' && bridgeSnippet
          ? `
            <div class="aq-bridge-box">
              <div class="aq-bridge-head">
                <span class="aq-bridge-title">${esc(t('autoQuota.bridgeSnippetTitle'))}</span>
                <button type="button" class="btn-xs" data-action="copy-aq-bridge-snippet">${esc(aq.bridgeCopyStatus || t('autoQuota.copyBridgeBtn'))}</button>
              </div>
              <div class="aq-bridge-note">${esc(t('autoQuota.bridgeNeverModifies'))}</div>
              <pre class="aq-bridge-pre mono">${esc(bridgeSnippet.settingsSnippet || '')}</pre>
            </div>
          `
          : '';

      const advancedFieldsHtml = advOpen
        ? `
          <div class="aq-adv-body">
            <div class="set-mod-row aq-compact-row">
              <div class="set-mod-meta">
                <span class="set-mod-name nowrap">
                  <span>${esc(t('autoQuota.providerLabel'))}</span>
                  ${helpTip(curProviderTip)}
                </span>
              </div>
              <div class="aq-dd-slot">
                ${renderCustomDropdown({
                  id: 'set-aq-provider',
                  label: curProviderItem.label,
                  items: providerItems,
                  activeVal: curProviderItem.value,
                  pickAction: 'pick-aq-provider',
                  alignRight: true,
                  small: true,
                  fullWidth: true,
                  disabled: ro
                })}
              </div>
            </div>
            ${providerHintHtml}
            ${bridgeInlineHtml}

            <div class="set-mod-row">
              <div class="set-mod-meta">
                <span class="set-mod-name">
                  <span>${esc(t('autoQuota.intervalLabel'))}</span>
                  ${helpTip(t('autoQuota.gateHelp'))}
                </span>
              </div>
              <div style="min-width:96px">
                ${renderCustomDropdown({
                  id: 'set-aq-interval',
                  label: curIntervalItem.label,
                  items: intervalItems,
                  activeVal: curIntervalItem.value,
                  pickAction: 'pick-aq-interval',
                  alignRight: true,
                  small: true,
                  fullWidth: true,
                  disabled: ro
                })}
              </div>
            </div>

            ${curIntNum < 15 ? `<div class="muted-note" style="font-size:10.5px;color:var(--warn)">${esc(t('autoQuota.intervalLowWarn'))}</div>` : ''}

            <div class="aq-thresh-grid-3">
              <div class="field">
                <label for="set-aq-min-turns">${esc(t('autoQuota.minTurnsLabel'))}</label>
                <input id="set-aq-min-turns" type="number" min="0" max="10000" step="1" value="${esc(num(cfg.minTurns, 5))}" data-action="set-aq-min-turns" ${ro ? 'disabled' : ''}>
              </div>
              <div class="field">
                <label for="set-aq-min-spend">${esc(t('autoQuota.minSpendLabel'))}</label>
                <input id="set-aq-min-spend" type="number" min="0" max="10000" step="0.5" value="${esc(num(cfg.minSpendUsd, 3))}" data-action="set-aq-min-spend" ${ro ? 'disabled' : ''}>
              </div>
              <div class="field">
                <label for="set-aq-min-spend-3p">${esc(t('autoQuota.minSpend3pLabel'))}</label>
                <input id="set-aq-min-spend-3p" type="number" min="0" max="10000" step="0.1" value="${esc(num(cfg.minSpendUsd3p, 0.5))}" data-action="set-aq-min-spend-3p" ${ro ? 'disabled' : ''}>
              </div>
            </div>
            <div class="muted-note" style="font-size:10.5px;line-height:1.4">${esc(t('autoQuota.earlyWindowNote'))}</div>

            ${accountBindHtml}

            <div class="set-mod-row">
              <div class="set-mod-meta">
                <span class="set-mod-name">
                  <span>${esc(t('autoQuota.include5hLabel'))}</span>
                  ${helpTip(t('autoQuota.include5hDesc'))}
                </span>
              </div>
              <label class="switch">
                <input type="checkbox" data-action="toggle-aq-include-5h" ${cfg.include5h ? 'checked' : ''} ${ro ? 'disabled' : ''}>
                <span class="switch-track"></span>
              </label>
            </div>

            <div class="set-mod-row">
              <div class="set-mod-meta">
                <span class="set-mod-name">
                  <span>${esc(t('autoQuota.externalSnapshotLabel'))}</span>
                  ${helpTip(t('autoQuota.externalSnapshotDesc'))}
                </span>
                <span class="set-mod-desc">${esc(t('autoQuota.externalSnapshotShortDesc'))}</span>
              </div>
              <label class="switch">
                <input type="checkbox" data-action="toggle-aq-external-snapshot" ${cfg.externalSnapshotEnabled ? 'checked' : ''} ${ro ? 'disabled' : ''}>
                <span class="switch-track"></span>
              </label>
            </div>

            <div class="field">
              <label for="set-aq-cli-path">${esc(t('autoQuota.cliPathLabel'))}</label>
              <input id="set-aq-cli-path" type="text" maxlength="320" placeholder="${esc(t('autoQuota.cliPathPlaceholder'))}" value="${esc(cfg.cliPath || '')}" data-action="set-aq-cli-path" ${ro ? 'disabled' : ''}>
            </div>
          </div>
        `
        : '';

      bodyHtml = `
        ${cliStatusHtml}
        ${gateLineHtml}
        <div class="set-fold-block aq-adv-box">
          <button type="button" class="set-fold-toggle is-full ${advOpen ? 'open' : ''}" data-action="toggle-aq-advanced" aria-expanded="${advOpen}">
            <span class="set-fold-toggle-left">
              <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
              <span>${esc(t('autoQuota.advancedTitle'))}</span>
            </span>
            ${!advOpen ? `<span class="set-fold-summary num truncate">${esc(advSummary)}</span>` : ''}
          </button>
          ${advancedFieldsHtml}
        </div>
      `;
    }

    const aqSecExpanded = isSettingsSectionExpanded('auto-quota');
    const loginWatcherRowHtml = `
      <div class="set-mod-row">
        <div class="set-mod-meta">
          <span class="set-mod-name">
            <span>${esc(t('autoQuota.loginWatcherLabel'))}</span>
            ${helpTip(t('autoQuota.loginWatcherDesc'))}
          </span>
          <span class="set-mod-desc">${esc(t('autoQuota.loginWatcherShortDesc'))}</span>
        </div>
        <label class="switch">
          <input type="checkbox" data-action="toggle-aq-login-watcher" ${cfg.loginWatcherEnabled ? 'checked' : ''} ${ro ? 'disabled' : ''}>
          <span class="switch-track"></span>
        </label>
      </div>
      ${
        st?.watcher?.enabled
          ? `<div class="muted-note" style="font-size:10.5px;color:var(--ok)">${esc(t('autoQuota.loginWatcherActive', { n: (st.watcher.watchedTargets || []).length }))}${
              st.watcher.mutedSources?.length
                ? ` · <span style="color:var(--warn)">${esc(t('autoQuota.loginWatcherMuted', { sources: st.watcher.mutedSources.map((m) => m.id).join(', ') }))}</span>`
                : ''
            }</div>`
          : ''
      }
    `;

    return `
      <section class="set-section" id="set-section-auto-quota">
        ${renderCollapsibleTitleRow('auto-quota', esc(t('autoQuota.sectionTitle')))}
        ${aqSecExpanded ? `<div class="set-card">
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('autoQuota.enableLabel'))}</span>
            </div>
            <label class="switch">
              <input type="checkbox" data-action="toggle-aq-enabled" ${cfg.enabled ? 'checked' : ''} ${ro ? 'disabled' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
          ${loginWatcherRowHtml}
          ${bodyHtml}
          <div class="aq-safety-link-row">
            <a class="aq-docs-link" href="${esc(state.config.lang === 'zh-CN' ? 'https://github.com/xukp20/agy-lens/blob/main/docs/zh-CN/quota-safety-and-architecture.md' : 'https://github.com/xukp20/agy-lens/blob/main/docs/quota-safety-and-architecture.md')}" target="_blank" rel="noopener noreferrer">${esc(t('autoQuota.safetyDocLink'))}</a>
          </div>
          ${renderSettingsGlobalResetsBlock()}
        </div>` : ''}
      </section>
    `;
  }

  function renderSettingsGlobalResetsBlock() {
    const ro = isReadOnlyMode();
    const gr = state.globalResetUi;
    const resetPage = state.quotaDetails?.resets;
    const resets = resetPage?.items || [];
    const resetCount = resetPage?.totalCount ?? state.quotaOverview?.counts?.globalResets ?? state.quotaData?.counts?.globalResets ?? 0;

    // Check whether a given official reset still has accounts awaiting their first post-reset turn
    const allSummaryBags = Array.isArray(state.quotaOverview?.byAccount)
      ? state.quotaOverview.byAccount.map((e) => e?.summaries || [])
      : Array.isArray(state.quotaData?.byAccount)
        ? state.quotaData.byAccount.map((e) => e?.summaries || [])
        : Array.isArray(state.quotaData?.summaries)
          ? [state.quotaData.summaries]
          : [];

    function hasAwaitingForReset(r) {
      for (const sums of allSummaryBags) {
        for (const s of sums) {
          if (
            s.windowType === '7d' &&
            r.pools.includes(s.pool) &&
            s.officialResetAt === r.resetAt &&
            s.cycleExpired &&
            s.cycleState === 'awaiting_activity'
          ) {
            return true;
          }
        }
      }
      return false;
    }

    const formHtml =
      !ro && gr.formOpen
        ? `
          <form class="acc-inline-box" data-action="submit-global-reset">
            <strong style="font-size:11.5px">${esc(t('globalReset.formTitle'))}</strong>
            <div class="field">
              <label>${esc(t('globalReset.timeLabel'))}</label>
              <div class="seg" style="align-self:flex-start">
                <button type="button" class="${gr.timeMode !== 'custom' ? 'active' : ''}" data-action="set-gr-time-mode" data-mode="now">${esc(t('globalReset.timeNow'))}</button>
                <button type="button" class="${gr.timeMode === 'custom' ? 'active' : ''}" data-action="set-gr-time-mode" data-mode="custom">${esc(t('globalReset.timeCustom'))}</button>
              </div>
              ${
                gr.timeMode === 'custom'
                  ? `<input type="datetime-local" name="customAt" value="${esc(gr.customAt)}" style="margin-top:4px" required>`
                  : ''
              }
            </div>
            <div class="field">
              <label>${esc(t('globalReset.poolLabel'))}</label>
              <div class="seg" style="align-self:flex-start">
                <button type="button" class="${gr.pool === 'gemini' ? 'active' : ''}" data-action="set-gr-pool" data-pool="gemini">Gemini</button>
                <button type="button" class="${gr.pool === '3p' ? 'active' : ''}" data-action="set-gr-pool" data-pool="3p">${esc(t('quota.pool3p'))}</button>
                <button type="button" class="${gr.pool === 'all' ? 'active' : ''}" data-action="set-gr-pool" data-pool="all">${esc(t('globalReset.poolAll'))}</button>
              </div>
              <div class="muted-note" style="font-size:10.5px;line-height:1.4;margin-top:2px">${esc(t('globalReset.windowHint'))}</div>
            </div>
            <div class="field">
              <label for="set-gr-note">${esc(t('globalReset.noteLabel'))}</label>
              <input id="set-gr-note" type="text" name="note" maxlength="240" placeholder="${esc(t('globalReset.notePlaceholder'))}" value="${esc(gr.note)}">
            </div>
            ${gr.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(gr.error)}</div>` : ''}
            <div style="display:flex;justify-content:flex-end;gap:6px">
              <button type="button" class="btn-sm" data-action="toggle-global-reset-form">${esc(t('common.cancel'))}</button>
              <button type="submit" class="btn-sm primary" ${gr.busy ? 'disabled' : ''}>${esc(gr.busy ? t('globalReset.submitting') : t('globalReset.submitBtn'))}</button>
            </div>
          </form>
        `
        : '';

    const listHtml = resetPage
      ? resets.length > 0
        ? `<div class="acc-switch-list" data-history="resets">${resets
            .map((r) => {
              const poolTags = (Array.isArray(r.pools) ? r.pools : ['gemini'])
                .map((p) => `<span class="pill xs outline">${esc(poolLabel(p))}</span>`)
                .join('');
              const awaitingBadge = hasAwaitingForReset(r)
                ? `<span class="pill xs ok">${esc(t('globalReset.statusBadge'))}</span>`
                : '';
              return `
                <div class="acc-switch-row">
                  <div class="acc-switch-info">
                    <div class="acc-switch-top num">
                      <strong class="mono">${esc(fmtTimeShort(r.resetAt))}</strong>
                      ${poolTags}
                      ${awaitingBadge}
                    </div>
                    ${r.note ? `<div class="muted-note truncate" style="font-size:10.5px">${esc(r.note)}</div>` : ''}
                  </div>
                  <button type="button" class="btn-xs danger" data-action="delete-global-reset" data-id="${esc(r.id)}" ${ro || gr.busy ? 'disabled' : ''}>${esc(t('globalReset.deleteBtn'))}</button>
                </div>
              `;
            })
            .join('')}</div>`
        : resetPage.totalCount === 0 ? `<div class="muted-note" style="font-size:11px">${esc(t('globalReset.emptyList'))}</div>` : ''
      : '';

    return `
      <div class="set-fold-block gr-block">
        <div class="set-fold-head">
          <div class="set-fold-head-left">
            <button type="button" class="set-fold-toggle ${resetPage ? 'open' : ''}" data-action="toggle-global-resets-list" aria-expanded="${Boolean(resetPage)}">
              <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
              <span>${esc(t('globalReset.title', { n: resetCount }))}</span>
            </button>
            ${helpTip(t('globalReset.help'))}
          </div>
          <button type="button" class="btn-xs" data-action="toggle-global-reset-form" ${ro ? 'disabled' : ''}>${esc(gr.formOpen ? t('common.cancel') : t('globalReset.recordBtn'))}</button>
        </div>
        ${gr.msg ? `<div class="muted-note" style="color:var(--ok);font-size:11px">${esc(gr.msg)}</div>` : ''}
        ${!gr.formOpen && gr.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(gr.error)}</div>` : ''}
        ${formHtml}
        ${listHtml}
        ${resetPage ? ctx.renderDetailFooter('resets') : ''}
      </div>
    `;
  }

  function renderSettingsQuotaEstimationSection() {
    const ro = isReadOnlyMode();
    const est = state.quotaEstimation?.data || {
      mode: 'hierarchical',
      useHistory: true,
      useCrossWindow: true,
      useCrossAccount: false,
      useTierPriors: true,
    };
    const isHier = est.mode === 'hierarchical';
    const estBusy = Boolean(state.quotaEstimation?.saving);

    const layerDefs = [
      { key: 'useHistory', label: t('quotaEst.layerHistory'), help: t('quotaEst.layerHistoryHelp') },
      { key: 'useCrossWindow', label: t('quotaEst.layerCrossWindow'), help: t('quotaEst.layerCrossWindowHelp') },
      { key: 'useCrossAccount', label: t('quotaEst.layerCrossAccount'), help: t('quotaEst.layerCrossAccountHelp') },
      { key: 'useTierPriors', label: t('quotaEst.layerTierPriors'), help: t('quotaEst.layerTierPriorsHelp') },
    ];

    const layersHtml = isHier
      ? `
        <div class="quota-est-layers-wrap">
          ${layerDefs
            .map(
              (ld) => `
                <div class="set-mod-row quota-est-switch-row">
                  <div class="set-mod-meta">
                    <span class="set-mod-name">
                      <span>${esc(ld.label)}</span>
                      ${helpTip(ld.help)}
                    </span>
                  </div>
                  <label class="switch switch-sm">
                    <input type="checkbox" data-action="toggle-quota-est-layer" data-layer="${ld.key}" ${est[ld.key] ? 'checked' : ''} ${ro || estBusy ? 'disabled' : ''}>
                    <span class="switch-track"></span>
                  </label>
                </div>
              `
            )
            .join('')}
        </div>
      `
      : '';

    const pr = state.quotaPriors || {};
    const prData = pr.data;
    const prExpanded = pr.expanded !== false;
    const prBusy = Boolean(pr.saving || pr.syncing);

    const srcKey = prData?.source || 'bundled';
    const srcLabel =
      srcKey === 'override' || srcKey === 'overrides'
        ? t('quotaEst.priorsSrcOverride')
        : srcKey === 'remote'
          ? t('quotaEst.priorsSrcRemote')
          : t('quotaEst.priorsSrcBundled');
    const srcTone = srcKey === 'override' || srcKey === 'overrides' ? 'accent' : srcKey === 'remote' ? 'ok' : 'outline';

    const mismatchBadgeHtml = prData?.pricingMismatch
      ? `<span class="pill xs warn" data-tip="${esc(
          t('quotaEst.priorsMismatchTip', {
            priorVer: prData.pricingVersion || '—',
            curVer: prData.currentPricingVersion || '—',
          })
        )}">${esc(t('quotaEst.priorsMismatchBadge'))}</span>`
      : '';

    const metaRowHtml = prData
      ? `
        <div class="priors-meta-row num">
          <span class="pill xs ${srcTone}">${esc(t('quotaEst.priorsSourceLabel'))}: ${esc(srcLabel)}</span>
          ${prData.updatedAt ? `<span class="muted-note mono">${esc(t('quotaEst.priorsUpdatedAt', { date: prData.updatedAt }))}</span>` : ''}
          ${prData.pricingVersion ? `<span class="muted-note mono">${esc(t('quotaEst.priorsPricingVer', { ver: prData.pricingVersion }))}</span>` : ''}
          ${mismatchBadgeHtml}
        </div>
      `
      : '';

    const tierRowsDefs = [
      { tier: 'pro', tierLabel: 'Pro' },
      { tier: 'ultra_5x', tierLabel: 'Ultra 5×' },
      { tier: 'ultra_20x', tierLabel: 'Ultra 20×' },
    ];
    const poolRowsDefs = [
      { pool: 'gemini', poolLabel: 'Gemini' },
      { pool: '3p', poolLabel: t('quota.pool3p') },
    ];

    let priorsBodyHtml = '';
    if (prExpanded) {
      if (pr.loading && !prData) {
        priorsBodyHtml = `<div class="muted-note" style="font-size:11px">${esc(t('settings.loadingPricing'))}</div>`;
      } else if (pr.error && !prData) {
        priorsBodyHtml = `<div class="banner error" style="margin:0;padding:5px 7px">${esc(pr.error)}</div>`;
      } else if (prData) {
        const rowsHtml = tierRowsDefs
          .flatMap(({ tier, tierLabel }) =>
            poolRowsDefs.map(({ pool, poolLabel: pLbl }) => {
              const entryObj = prData.tiers?.[tier]?.[pool] || {};
              const srcObj = prData.entrySources?.[tier]?.[pool] || {};
              function renderPriorCell(entryKey, maxVal, stepVal) {
                const key = `${tier}.${pool}.${entryKey}`;
                const draftVal =
                  pr.drafts && Object.prototype.hasOwnProperty.call(pr.drafts, key)
                    ? pr.drafts[key]
                    : entryObj[entryKey] != null
                      ? String(entryKey === 'ratio7dTo5h' ? entryObj[entryKey].value : entryObj[entryKey].usd)
                      : '';
                const isOv = srcObj[entryKey] === 'override';
                return `
                  <td>
                    <input
                      type="number"
                      class="priors-cell-input num mono${isOv ? ' is-override' : ''}"
                      data-prior-key="${esc(key)}"
                      min="1"
                      max="${maxVal}"
                      step="${stepVal}"
                      placeholder="—"
                      value="${esc(draftVal)}"
                      aria-label="${esc(`${tierLabel} ${pLbl} ${entryKey}`)}"
                      ${ro || prBusy ? 'disabled' : ''}
                    >
                  </td>
                `;
              }
              return `
                <tr>
                  <td class="priors-row-lbl">${esc(tierLabel)} <span class="muted-note">· ${esc(pLbl)}</span></td>
                  ${renderPriorCell('7d', 100000, '1')}
                  ${renderPriorCell('5h', 100000, '0.5')}
                  ${renderPriorCell('ratio7dTo5h', 20, '0.1')}
                </tr>
              `;
            })
          )
          .join('');

        priorsBodyHtml = `
          <div class="priors-editor-body">
            ${metaRowHtml}
            <div class="priors-table-wrap">
              <table class="priors-table">
                <thead>
                  <tr>
                    <th>${esc(t('quotaEst.priorsColTierPool'))}</th>
                    <th>${esc(t('quotaEst.priorsCol7d'))}</th>
                    <th>${esc(t('quotaEst.priorsCol5h'))}</th>
                    <th>${esc(t('quotaEst.priorsColRatio'))}</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
            </div>
            <div class="muted-note" style="font-size:10px;line-height:1.35">${esc(t('quotaEst.priorsEmptyNote'))}</div>
            <div class="priors-actions-row">
              <button type="button" class="btn-sm primary" data-action="save-quota-priors" ${ro || prBusy ? 'disabled' : ''}>${esc(pr.saving ? t('quotaEst.priorsSavingBtn') : t('quotaEst.priorsSaveBtn'))}</button>
              <button type="button" class="btn-sm" data-action="reset-quota-priors" ${ro || prBusy || !prData.hasOverrides ? 'disabled' : ''}>${esc(t('quotaEst.priorsResetBtn'))}</button>
              <span class="priors-sync-wrap">
                <button type="button" class="btn-sm" data-action="sync-quota-priors" ${ro || prBusy ? 'disabled' : ''}>${esc(pr.syncing ? t('quotaEst.priorsSyncingBtn') : t('quotaEst.priorsSyncBtn'))}</button>
                ${helpTip(t('quotaEst.priorsSyncReadonlyHelp'))}
              </span>
            </div>
            ${pr.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(pr.error)}</div>` : ''}
            ${pr.msg ? `<div class="muted-note" style="font-size:11px;color:${pr.msgTone === 'warn' ? 'var(--warn)' : 'var(--ok)'}">${esc(pr.msg)}</div>` : ''}
          </div>
        `;
      }
    }

    const estSecExpanded = isSettingsSectionExpanded('quota-estimation');
    return `
      <section class="set-section" id="set-section-quota-estimation">
        ${renderCollapsibleTitleRow(
          'quota-estimation',
          esc(t('quotaEst.sectionTitle')),
          '',
          t('quotaEst.sectionHelp')
        )}
        ${estSecExpanded ? `<div class="set-card">
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('quotaEst.modeLabel'))}</span>
              <span class="set-mod-desc">${esc(t('quotaEst.modeDesc'))}</span>
            </div>
            <div class="seg">
              <button type="button" class="${!isHier ? 'active' : ''}" data-action="set-quota-est-mode" data-mode="legacy" ${ro || estBusy ? 'disabled' : ''}>${esc(t('quotaEst.modeLegacy'))}</button>
              <button type="button" class="${isHier ? 'active' : ''}" data-action="set-quota-est-mode" data-mode="hierarchical" ${ro || estBusy ? 'disabled' : ''}>${esc(t('quotaEst.modeHier'))}</button>
            </div>
          </div>
          ${layersHtml}
          ${state.quotaEstimation?.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(state.quotaEstimation.error)}</div>` : ''}
          <div class="set-fold-block">
            <button type="button" class="set-fold-toggle is-full ${prExpanded ? 'open' : ''}" data-action="toggle-priors-editor" aria-expanded="${prExpanded}">
              <span class="set-fold-toggle-left">
                <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                <span>${esc(t('quotaEst.priorsFoldTitle'))}</span>
                ${!prExpanded && prData?.pricingMismatch ? `<span class="pill xs warn">${esc(t('quotaEst.priorsMismatchBadge'))}</span>` : ''}
              </span>
              ${prData ? `<span class="set-fold-summary num">${esc(srcLabel)}</span>` : ''}
            </button>
            ${priorsBodyHtml}
          </div>
        </div>` : ''}
      </section>
    `;
  }

  function renderSettingsCompanionSection() {
    const ro = isReadOnlyMode();
    const po = state.popout || {};
    const d = po.data || {};
    const enabled = Boolean(d.enabled);
    const running = Boolean(d.running);
    const port = d.port || Number(po.portDraft) || 19415;
    const portDraft = po.portDraft ?? String(port);
    const roDraft = po.readOnlyDraft !== undefined ? Boolean(po.readOnlyDraft) : d.readOnly !== undefined ? Boolean(d.readOnly) : true;
    const miniUrl = d.miniUrl || `http://127.0.0.1:${port}/?mode=mini`;
    const sshCmd = d.sshTunnelCommand || `ssh -N -L 127.0.0.1:${port}:127.0.0.1:${port} ${d.hostname || 'localhost'}`;
    const statusPill = running
      ? `<span class="pill xs ok">${esc(t('companion.statusRunning', { port }))}</span>`
      : `<span class="pill xs outline">${esc(t('companion.statusStopped'))}</span>`;

    const compSecExpanded = isSettingsSectionExpanded('companion');
    return `
      <section class="set-section" id="set-section-companion">
        ${renderCollapsibleTitleRow(
          'companion',
          esc(t('companion.sectionTitle')),
          statusPill,
          t('companion.sectionHelp')
        )}
        ${compSecExpanded ? `<div class="set-card">
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('companion.enableLabel'))}</span>
              <span class="set-mod-desc">${esc(t('companion.enableDesc'))}</span>
            </div>
            <label class="switch">
              <input type="checkbox" data-action="companion-toggle-enabled" ${enabled ? 'checked' : ''} ${ro || po.saving ? 'disabled' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('companion.readOnlyLabel'))}</span>
              <span class="set-mod-desc">${esc(t('companion.readOnlyDesc'))}</span>
            </div>
            <label class="switch">
              <input type="checkbox" data-action="companion-toggle-ro" ${roDraft ? 'checked' : ''} ${ro || po.saving ? 'disabled' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="set-mod-row companion-port-row">
            <div class="set-mod-meta">
              <label for="set-companion-port" class="set-mod-name">${esc(t('companion.portLabel'))}</label>
            </div>
            <div class="companion-port-controls">
              <input id="set-companion-port" class="companion-port-input num mono" type="number" min="1024" max="65535" step="1" value="${esc(portDraft)}" ${ro || po.saving ? 'disabled' : ''}>
              ${!ro ? `<button type="button" class="btn-sm primary" data-action="companion-apply-settings" ${po.saving ? 'disabled' : ''}>${esc(t('companion.applyBtn'))}</button>` : ''}
              <button type="button" class="btn-sm" data-action="open-popout-from-settings">${esc(t('companion.openPopoutBtn'))}</button>
            </div>
          </div>
          ${
            running
              ? `<div class="popout-url-row">
                   <a class="popout-url-code mono truncate" href="${esc(miniUrl)}" target="_blank" rel="noopener noreferrer">${esc(miniUrl)}</a>
                   <button type="button" class="btn-xs" data-action="companion-copy-url" data-url="${esc(miniUrl)}">${esc(po.copyUrlStatus || t('companion.copyUrlBtn'))}</button>
                 </div>`
              : ''
          }
          ${
            d.isRemoteHost || running
              ? `<div class="companion-ssh-box">
                   <div class="companion-ssh-head">
                     <span class="muted-note" style="font-size:10.5px">${esc(t('companion.remoteAccordionTitle'))}</span>
                     <button type="button" class="btn-xs" data-action="companion-copy-ssh" data-cmd="${esc(sshCmd)}">${esc(po.copySshStatus || t('companion.copySshBtn'))}</button>
                   </div>
                   <pre class="popout-ssh-pre mono">${esc(sshCmd)}</pre>
                 </div>`
              : ''
          }
          ${po.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(po.error)}</div>` : ''}
        </div>` : ''}
      </section>
    `;
  }

  function renderSettingsUpdateSection() {
    const u = state.update.data;
    const ro = isReadOnlyMode();
    const mode = state.config.updateMode || 'auto';
    const verStr = u?.currentVersion || state.runningVersion || '—';
    const installLbl = u ? getUpdateInstallLabel(u.installKind) : '';
    const isStaged = Boolean(u && u.hasUpdate && u.stagedVersion === u.latestVersion);
    const applyLbl = state.update.applying
      ? t('update.applying')
      : isStaged
        ? t('update.restartBtn', { ver: u.latestVersion })
        : t('update.applyBtn');

    return `
      <section class="set-section">
        <div class="set-title-row">
          <h3 class="set-title">${esc(t('update.sectionTitle'))}</h3>
          <span class="pill outline mono">v${esc(verStr)}${installLbl ? ` · ${esc(installLbl)}` : ''}</span>
        </div>
        <div class="set-card">
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">
                <span>${esc(t('update.modeLabel'))}</span>
                ${helpTip(t('update.modeHelp'))}
              </span>
            </div>
            <div class="seg">
              <button type="button" class="${mode === 'auto' ? 'active' : ''}" data-action="set-update-mode" data-mode="auto" ${ro ? 'disabled' : ''}>${esc(t('update.modeAuto'))}</button>
              <button type="button" class="${mode === 'notify' ? 'active' : ''}" data-action="set-update-mode" data-mode="notify" ${ro ? 'disabled' : ''}>${esc(t('update.modeNotify'))}</button>
              <button type="button" class="${mode === 'off' ? 'active' : ''}" data-action="set-update-mode" data-mode="off" ${ro ? 'disabled' : ''}>${esc(t('update.modeOff'))}</button>
            </div>
          </div>

          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <span class="muted-note num" style="font-size:11px">
              ${
                u && u.hasUpdate
                  ? `<strong style="color:var(--accent)">v${esc(u.latestVersion)}</strong>${u.manualOnly ? ` <span class="pill xs outline">${esc(t('update.manualOnlyBadge'))}</span>` : ''} · ${esc(t('update.lastChecked', { time: u.lastCheckedAt ? fmtTimeShort(u.lastCheckedAt) : t('update.neverChecked') }))}`
                  : `${esc(t('update.upToDate'))} · ${esc(t('update.lastChecked', { time: u?.lastCheckedAt ? fmtTimeShort(u.lastCheckedAt) : t('update.neverChecked') }))}`
              }
            </span>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="btn-sm" data-action="check-update" ${state.update.checking || ro ? 'disabled' : ''}>
                ${esc(state.update.checking ? t('update.checking') : t('update.checkBtn'))}
              </button>
              ${
                u && u.hasUpdate && u.canAutoApply
                  ? `<button type="button" class="btn-sm primary" data-action="apply-update" ${state.update.applying || u.staging || ro ? 'disabled' : ''}>${esc(applyLbl)}</button>`
                  : ''
              }
            </div>
          </div>

          ${u && u.hasUpdate && u.manualOnly ? `<div class="muted-note" style="font-size:11px">${esc(t('update.manualOnlyNote'))}</div>` : ''}
          ${isStaged ? `<div class="muted-note" style="color:var(--ok);font-size:11px">${esc(t('update.stagedReady'))}</div>` : ''}
          ${u && u.staging && !isStaged ? `<div class="muted-note" style="font-size:11px">${esc(t('update.staging'))}</div>` : ''}
          ${u && u.hasUpdate && !u.canAutoApply ? `<div class="muted-note" style="color:var(--warn);font-size:11px">${esc(getUpdateBlockedMessage(u.blockedReason))}</div>` : ''}
          ${u && u.failedVersion ? `<div class="muted-note" style="color:var(--warn);font-size:11px">${esc(t('update.failedWarn', { ver: u.failedVersion }))}</div>` : ''}
          ${u && u.lastError ? `<div class="muted-note" style="color:var(--bad);font-size:11px">${esc(u.lastError)}</div>` : ''}

          ${
            u && u.canRollback && u.rollbackVersion
              ? `<div style="border-top:1px solid var(--line);padding-top:8px;display:flex;align-items:center;justify-content:flex-end">
                  <button type="button" class="btn-sm" data-action="rollback-update" ${state.update.rollingBack || ro ? 'disabled' : ''}>
                    ${esc(state.update.rollingBack ? t('update.rollingBack') : t('update.rollbackBtn', { ver: u.rollbackVersion }))}
                  </button>
                </div>`
              : ''
          }
          ${
            !ro
              ? `<div class="reopen-onb-row">
                  <span class="muted-note" style="font-size:10.5px" title="${esc(t('autoQuota.reopenOnboardingDesc'))}">${esc(t('autoQuota.reopenOnboardingDesc'))}</span>
                  <button type="button" class="btn-xs" data-action="open-onboarding-all">${esc(t('autoQuota.reopenOnboardingBtn'))}</button>
                </div>`
              : ''
          }
        </div>
      </section>
    `;
  }

  function renderAll(isBackground = false) {
    renderHeader(isBackground);
    const active = document.activeElement;
    const ddScope = dropdownScopeOf(state.openDropdown);
    const gridDdMounted = ddScope === 'grid' && Boolean(dom.modulesGrid.querySelector('.req-dd-menu'));
    const settingsDdMounted = ddScope === 'settings' && Boolean(dom.settingsBody.querySelector('.req-dd-menu'));
    if (state.openDropdown && ddScope === 'grid' && !gridDdMounted) state.openDropdown = '';
    if (state.openDropdown && ddScope === 'settings' && !settingsDdMounted) state.openDropdown = '';
    const editingQuotaForm = Boolean(
      isBackground &&
        (state.gridPointerDown ||
          (active &&
            active.closest &&
            (active.closest('#quota-anchor-form') ||
              active.closest('.anchor-edit-inline') ||
              active.closest('.session-acc-editor') ||
              active.closest('.req-dd-wrap') ||
              active.closest('[data-obs-gap-input="1"]'))) ||
          gridDdMounted)
    );
    const editingSettingsInput = Boolean(
      isBackground &&
        (state.settingsPointerDown ||
          (active && active.closest && active.closest('#settings-body input, #settings-body .req-dd-wrap')) ||
          settingsDdMounted)
    );
    const editingSwitchPop = Boolean(
      isBackground && active && active.closest && active.closest('#account-switch-popover')
    );
    if (!editingQuotaForm) renderGrid();
    else state.pendingGridRelayout = true;
    if (!editingSettingsInput) renderSettings();
    else if (state.settingsOpen) state.pendingSettingsRerender = true;
    if (!editingSwitchPop) renderAccountSwitchPopover();
    if (typeof renderMiniView === 'function' && (!isBackground || !state.miniCustomizeOpen)) {
      renderMiniView();
    }
  }

  return {
    renderSettings,
    renderSettingsIfNotEditing,
    fetchAutoQuotaStatus,
    triggerAgyCliInstall,
    triggerAgyCliUpdate,
    triggerAutoQuotaSync,
    renderQuotaAutoBar,
    renderAll,
  };
}

  M.settingsUi = { createSettingsUi };
})();
