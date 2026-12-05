(() => {
  "use strict";
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});

  const MINI_MODULE_ORDER = [
    'accountHeader',
    'liveContextRing',
    'cacheChart',
    'quotaDualBars',
    'recent5hHealth',
    'recent5hUsage',
    'recent5hSpeed',
    'todaySpend',
  ];

  const DEFAULT_MINI_MODULES = [
    'accountHeader',
    'liveContextRing',
    'cacheChart',
    'quotaDualBars',
    'recent5hHealth',
  ];

  const RING_RADIUS = 14;
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

  function fmtCountdownCompact(resetAtMs, nowMs = Date.now()) {
    const ts = Number(resetAtMs);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const diff = ts - nowMs;
    if (diff <= 0) return '0m';
    const totalMin = Math.round(diff / 60000);
    if (totalMin < 1) return '<1m';
    if (totalMin < 60) return `${totalMin}m`;
    const totalHrs = Math.floor(totalMin / 60);
    const remMin = totalMin % 60;
    if (totalHrs < 24) return remMin > 0 ? `${totalHrs}h${remMin}m` : `${totalHrs}h`;
    const days = Math.floor(totalHrs / 24);
    const remHrs = totalHrs % 24;
    return remHrs > 0 ? `${days}d${remHrs}h` : `${days}d`;
  }

  function createMiniUi(ctx) {
    const {
      state,
      t,
      isReadOnlyMode,
      fmt: {
        clamp,
        esc,
        fmtLatencyMs,
        fmtPct,
        fmtPctDirect,
        fmtRelTime,
        fmtTimeShort,
        fmtTokens,
        fmtTps,
        fmtUsd,
        getAccountById,
        getAccountDisplayName,
        isMultiAccountActive,
        num,
        poolLabel,
        safeColor,
        shortModelName,
      },
    } = ctx;

    function isRailLayout() {
      // Rail mode temporarily disabled while host sidebar enforces minimum width.
      return false;
    }

    function getActiveMiniModulesSet() {
      const list = Array.isArray(state.uiState?.miniModules)
        ? state.uiState.miniModules
        : DEFAULT_MINI_MODULES;
      return new Set(list.filter((id) => MINI_MODULE_ORDER.includes(id)));
    }

    function resolveMiniAccountMeta() {
      const st = state.accountsState;
      const multi = isMultiAccountActive();
      const filterId = state.accountId || 'all';
      if (filterId !== 'all') {
        const acc = getAccountById(filterId);
        return {
          name: getAccountDisplayName(filterId),
          color: safeColor(acc?.color),
          tier: acc?.tier || 'unknown',
          isAll: false,
          tip: `${getAccountDisplayName(filterId)}${acc?.externalEmail ? ` (${acc.externalEmail})` : ''}`,
        };
      }
      if (!multi) {
        const firstAcc =
          Array.isArray(st?.activeAccounts) && st.activeAccounts[0]
            ? st.activeAccounts[0]
            : Array.isArray(st?.accounts) && st.accounts[0]
              ? st.accounts[0]
              : null;
        return {
          name: firstAcc?.name || 'Default',
          color: safeColor(firstAcc?.color),
          tier: firstAcc?.tier || 'unknown',
          isAll: false,
          tip: firstAcc?.externalEmail ? `${firstAcc.name} (${firstAcc.externalEmail})` : firstAcc?.name || 'Default',
        };
      }
      const cliId = st?.activeBySource?.cli || 'default';
      const deskId = st?.activeBySource?.desktop || 'default';
      const cliName = getAccountDisplayName(cliId);
      const deskName = getAccountDisplayName(deskId);
      const activeAcc = getAccountById(cliId);
      const tip =
        cliId === deskId
          ? `${t('accounts.allAccounts')} · ${cliName}`
          : `${t('accounts.allAccounts')} · CLI: ${cliName} · IDE: ${deskName}`;
      return {
        name: t('accounts.allAccounts'),
        color: safeColor(activeAcc?.color),
        tier: 'unknown',
        isAll: true,
        tip,
      };
    }

    function formatShortTier(tier) {
      switch (String(tier || 'unknown').toLowerCase()) {
        case 'pro':
          return 'Pro';
        case 'ultra_5x':
          return '5×';
        case 'ultra_20x':
          return '20×';
        case 'pro_trial':
          return 'Trial';
        case 'free':
          return 'Free';
        case 'custom':
          return 'Custom';
        default:
          return '';
      }
    }

    function renderMiniCustomizePopover(activeSet) {
      if (!state.miniCustomizeOpen) return '';
      const ro = isReadOnlyMode();
      const autoOn = Boolean(state.uiState?.autoMiniEnabled ?? true);
      const autoPx = Math.max(200, Math.min(480, Math.round(num(state.uiState?.autoMiniBelowPx, 310))));
      const expandOn = Boolean(state.uiState?.autoExpandEnabled ?? true);
      const expandPx = Math.max(240, Math.min(800, Math.round(num(state.uiState?.autoExpandAbovePx, 320))));

      const switchesHtml = MINI_MODULE_ORDER.map((id) => {
        const checked = activeSet.has(id);
        return `
          <div class="mini-cust-switch-row">
            <span class="mini-cust-lbl">${esc(t(`mini.modules.${id}`))}</span>
            <label class="switch switch-sm">
              <input type="checkbox" data-action="mini-toggle-module" data-mini-mod="${esc(id)}" ${checked ? 'checked' : ''} ${ro ? 'disabled' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
        `;
      }).join('');

      return `
        <div class="mini-customize-pop" role="dialog" aria-label="${esc(t('mini.customizeTitle'))}">
          <div class="mini-cust-head">
            <span class="mini-cust-title">${esc(t('mini.customizeTitle'))}</span>
            <div style="display:inline-flex;align-items:center;gap:4px">
              <span class="pill xs outline num" data-live-viewport-width title="${esc(t('mini.currentWidthPrefix'))}">${state.viewportWidth ? `${state.viewportWidth}px` : '—'}</span>
              <button type="button" class="icon-btn mini-icon-btn" data-action="mini-toggle-customize" aria-label="${esc(t('common.close'))}">
                <svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
              </button>
            </div>
          </div>
          <div class="mini-cust-list">${switchesHtml}</div>
          <div class="mini-cust-auto">
            <div class="mini-cust-auto-row">
              <span class="mini-cust-lbl">${esc(t('mini.autoCollapseLabel'))}</span>
              <div class="mini-auto-ctrl">
                <span class="muted-note">≤</span>
                <input id="mini-auto-px-input" class="mini-px-input num" type="number" min="200" max="480" step="10" value="${autoPx}" data-action="mini-set-auto-px" aria-label="${esc(t('mini.autoCollapsePx'))}" ${ro || !autoOn ? 'disabled' : ''}>
                <span class="muted-note">px</span>
                <label class="switch switch-sm">
                  <input type="checkbox" data-action="mini-toggle-auto" ${autoOn ? 'checked' : ''} ${ro ? 'disabled' : ''}>
                  <span class="switch-track"></span>
                </label>
              </div>
            </div>
            <div class="mini-cust-auto-row">
              <span class="mini-cust-lbl">${esc(t('mini.autoExpandLabel'))}</span>
              <div class="mini-auto-ctrl">
                <span class="muted-note">≥</span>
                <input id="mini-expand-px-input" class="mini-px-input num" type="number" min="240" max="800" step="10" value="${expandPx}" data-action="mini-set-expand-px" aria-label="${esc(t('mini.autoExpandPx'))}" ${ro || !expandOn ? 'disabled' : ''}>
                <span class="muted-note">px</span>
                <label class="switch switch-sm">
                  <input type="checkbox" data-action="mini-toggle-auto-expand" ${expandOn ? 'checked' : ''} ${ro ? 'disabled' : ''}>
                  <span class="switch-track"></span>
                </label>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    function renderAccountHeaderWidget(rail) {
      const meta = resolveMiniAccountMeta();
      const tierText = formatShortTier(meta.tier);
      const ro = isReadOnlyMode();
      const custOpen = Boolean(state.miniCustomizeOpen);
      const canSwitchAcc = isMultiAccountActive();
      const accTip = canSwitchAcc ? `${meta.tip}\n${t('mini.switchAccHint')}` : meta.tip;

      const accInner = `
        <span class="acc-dot ${meta.isAll ? 'all' : ''}" ${meta.isAll ? '' : `style="background:${meta.color}"`} aria-hidden="true"></span>
        <span class="mini-acc-name truncate">${esc(meta.name)}</span>
        ${tierText ? `<span class="pill xs outline mini-tier-badge">${esc(tierText)}</span>` : ''}
        ${ro ? `<span class="pill xs warn mini-ro-badge">${esc(t('header.readonlyBadge'))}</span>` : ''}
      `;

      const accEl = canSwitchAcc
        ? `<button type="button" class="mini-acc-id is-clickable" data-action="mini-open-account-switch" data-tip="${esc(accTip)}" data-tip-anchor="1">${accInner}</button>`
        : `<div class="mini-acc-id" data-tip="${esc(accTip)}" data-tip-anchor="1">${accInner}</div>`;

      const themeMode = state.uiState?.themeMode || 'auto';
      const themeModeLbl =
        themeMode === 'light'
          ? t('companion.themeLight')
          : themeMode === 'dark'
            ? t('companion.themeDark')
            : t('companion.themeAuto');
      const themeTip = t('companion.themeToggleTip', { mode: themeModeLbl });
      const themeSvg =
        themeMode === 'light'
          ? '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>'
          : themeMode === 'dark'
            ? '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>'
            : '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3v18"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/></svg>';

      // Aligned 1-to-1 with Standard header top-right action order:
      // [Theme] [Mini/Expand] [Pop-out] [Refresh] [Customize/Settings]
      return `
        <div class="mini-header-bar${rail ? ' is-rail' : ''}" data-mini-widget="accountHeader">
          ${accEl}
          <div class="mini-header-actions">
            <button type="button" class="icon-btn mini-icon-btn ${themeMode !== 'auto' ? 'active' : ''}" data-action="mini-toggle-theme" title="${esc(themeTip)}" aria-label="${esc(themeTip)}">${themeSvg}</button>
            <button type="button" class="icon-btn mini-icon-btn active" data-action="mini-expand" title="${esc(t('mini.btnExpand'))}" aria-label="${esc(t('mini.btnExpand'))}">
              <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M6 2.5v11"/></svg>
            </button>
            <button type="button" class="icon-btn mini-icon-btn" data-action="open-popout-modal" title="${esc(t('mini.btnPopout'))}" aria-label="${esc(t('mini.btnPopout'))}">
              <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5M12 9v4a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h4"/></svg>
            </button>
            <button type="button" class="icon-btn mini-icon-btn ${state.refreshing ? 'spinning' : ''}" data-action="mini-refresh" title="${esc(t('mini.btnRefresh'))}" aria-label="${esc(t('mini.btnRefresh'))}">
              <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65M13.5 2.5v2.75h-2.75"/></svg>
            </button>
            <button type="button" class="icon-btn mini-icon-btn ${custOpen ? 'active' : ''}" data-action="mini-toggle-customize" title="${esc(t('mini.btnCustomize'))}" aria-label="${esc(t('mini.btnCustomize'))}" aria-expanded="${custOpen}">
              <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h11M2.5 8h11M2.5 12h11"/><circle cx="5.5" cy="4" r="1.4" fill="currentColor"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor"/><circle cx="6.5" cy="12" r="1.4" fill="currentColor"/></svg>
            </button>
          </div>
        </div>
      `;
    }

    function renderMiniSwitchAlert() {
      const prop = state.switchProposals?.proposal || null;
      if (prop) {
        const badge = esc(prop.level || 'B');
        const label = prop.email
          ? `${prop.email} · ${t('mini.alertProposal')}`
          : t('mini.alertProposal');
        return `
          <button type="button" class="mini-alert-bar is-warn" data-action="open-proposal-modal" data-mode="${prop.kind === 'new_email' ? (prop.suggestedAccountId ? 'bind' : 'create') : 'pick'}">
            <span class="pill xs warn">${badge}</span>
            <span class="mini-alert-text truncate">${esc(label)}</span>
          </button>
        `;
      }
      const notice = state.switchProposals?.notice || null;
      const dismissed =
        state.dismissedNoticeIds && typeof state.dismissedNoticeIds.has === 'function'
          ? state.dismissedNoticeIds.has(notice?.switchId)
          : false;
      if (notice && notice.switchId && !dismissed) {
        const accName = getAccountDisplayName(notice.toAccountId) || notice.toAccountName || notice.toAccountId || '';
        return `
          <button type="button" class="mini-alert-bar is-info" data-action="notice-undo" data-switch-id="${esc(String(notice.switchId))}">
            <span class="pill xs accent">A</span>
            <span class="mini-alert-text truncate">${esc(t('mini.alertAutoSwitch', { acc: accName }))}</span>
          </button>
        `;
      }
      return '';
    }

    function renderLiveContextRingWidget(rail) {
      const s = state.session;
      const lc = s?.found ? s.liveContext : null;
      if (!lc) {
        const emptyTip = t('ctx.noData');
        return `
          <div class="mini-card mini-ctx-card${rail ? ' is-rail' : ''}" data-mini-widget="liveContextRing" data-tip="${esc(emptyTip)}" data-tip-anchor="1">
            <svg class="mini-ring-svg" viewBox="0 0 36 36" width="${rail ? 42 : 36}" height="${rail ? 42 : 36}" aria-hidden="true">
              <circle class="mini-ring-track" cx="18" cy="18" r="${RING_RADIUS}" fill="none" stroke-width="3.2"/>
              <text class="mini-ring-text num" x="18" y="18" text-anchor="middle" dominant-baseline="central">—</text>
            </svg>
            <div class="mini-ctx-info">
              <div class="mini-ctx-row1"><span class="muted-note">${esc(t('ctx.noActive'))}</span></div>
            </div>
          </div>
        `;
      }

      const used = num(lc.contextUsed, 0);
      const limit = num(lc.compactLimit, 0);
      const ratio = limit > 0 ? clamp(used / limit, 0, 1) : clamp(num(lc.ratio, 0), 0, 1);
      const pct = ratio * 100;
      const dashOffset = RING_CIRCUMFERENCE * (1 - clamp(ratio, 0, 1));
      const tone = pct >= 80 ? 'bad' : pct >= 55 ? 'warn' : 'ok';
      const pctCenter = `${Math.round(pct)}%`;

      const modelFull = lc.displayName || lc.modelId || t('common.unknownModel');
      const modelShort = shortModelName(modelFull);
      const turnDurMs = lc.lastTurnDurationMs != null ? Number(lc.lastTurnDurationMs) : null;
      const durStr = turnDurMs != null && Number.isFinite(turnDurMs) && turnDurMs > 0 ? fmtLatencyMs(turnDurMs) : '';

      const diagLast = s.cacheDiagnostics?.lastTurn;
      const lastHitRatio =
        lc.lastTurnHitRatio != null
          ? Number(lc.lastTurnHitRatio)
          : diagLast?.hitRatio != null
            ? Number(diagLast.hitRatio)
            : null;
      const lastCold = Boolean(lc.lastTurnCold ?? diagLast?.cold);
      const hitStr =
        lastHitRatio == null
          ? '—'
          : lastCold
            ? t('mini.coldShort')
            : `${t('mini.hitShort')} ${Math.round(clamp(lastHitRatio, 0, 1) * 100)}%`;

      let truncCount = 0;
      if (lc.truncations != null) {
        truncCount = num(lc.truncations, 0);
      } else if (Array.isArray(s.cacheDiagnostics?.turns)) {
        const rows = s.cacheDiagnostics.turns;
        for (let i = 1; i < rows.length; i++) {
          const prev = rows[i - 1];
          const cur = rows[i];
          if (
            !cur.modelSwitched &&
            !cur.compacted &&
            num(prev.hitRatio, 0) >= 0.7 &&
            num(cur.hitRatio, 0) < 0.4 &&
            num(cur.cacheRead, 0) >= 5000 &&
            num(cur.cacheRead, 0) <= 28000
          ) {
            truncCount++;
          }
        }
      }

      const cutLabel = t('mini.cutShort', { n: truncCount });
      const tipLines = [
        `${modelFull}`,
        `${t('mini.tipCtx')}: ${used.toLocaleString()} / ${limit ? limit.toLocaleString() : '—'} (${pct.toFixed(1)}%)`,
        `${t('mini.tipLastTurn')}: ${durStr || '—'} · ${hitStr} · ${cutLabel}`,
      ];
      if (lc.lastReplyAtMs) {
        tipLines.push(`${t('mini.tipLastReply')}: ${fmtRelTime(lc.lastReplyAtMs)}`);
      }
      const tip = tipLines.join('\n');

      return `
        <div class="mini-card mini-ctx-card${rail ? ' is-rail' : ''}" data-mini-widget="liveContextRing" data-tip="${esc(tip)}" data-tip-anchor="1">
          <svg class="mini-ring-svg" viewBox="0 0 36 36" width="${rail ? 42 : 36}" height="${rail ? 42 : 36}" role="img" aria-label="${esc(`${pct.toFixed(0)}%`)}">
            <circle class="mini-ring-track" cx="18" cy="18" r="${RING_RADIUS}" fill="none" stroke-width="3.2"/>
            <circle class="mini-ring-fill ${tone}" cx="18" cy="18" r="${RING_RADIUS}" fill="none" stroke-width="3.2"
              stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}"
              stroke-dashoffset="${dashOffset.toFixed(2)}"
              stroke-linecap="round"
              transform="rotate(-90 18 18)"/>
            <text class="mini-ring-text num" x="18" y="18" text-anchor="middle" dominant-baseline="central">${esc(pctCenter)}</text>
          </svg>
          <div class="mini-ctx-info">
            <div class="mini-ctx-row1">
              <span class="mini-ctx-tok mono num">${esc(fmtTokens(used))} / ${esc(limit ? fmtTokens(limit) : '—')}</span>
              ${rail ? '' : `<span class="mini-ctx-meta truncate">${esc(modelShort)}</span>`}
            </div>
            ${rail ? `<div class="mini-ctx-rail-model truncate">${esc(modelShort)}</div>` : ''}
            <div class="mini-ctx-row2 num">
              ${durStr ? `<span class="mono">${esc(durStr)}</span><span class="mini-dot-sep">·</span>` : ''}
              <span class="mini-ctx-hit ${lastCold ? 'warn' : ''}">${esc(hitStr)}</span>
              <span class="mini-dot-sep">·</span>
              <span class="mini-ctx-trunc ${truncCount > 0 ? 'warn' : ''}">${esc(cutLabel)}</span>
            </div>
          </div>
        </div>
      `;
    }

    function renderMiniCacheChartWidget(rail) {
      const diag = state.session?.found ? state.session.cacheDiagnostics : null;
      const allTurns = Array.isArray(diag?.turns) ? diag.turns : [];
      const w = num(state.viewportWidth, 300);
      const maxBars = Math.max(16, Math.min(48, Math.floor(Math.max(180, w - 24) / 7)));
      const slice = allTurns.slice(-maxBars);

      if (slice.length === 0) {
        return `
          <div class="mini-card mini-cache-card${rail ? ' is-rail' : ''}" data-mini-widget="cacheChart">
            <div class="mini-cache-head">
              <span class="mini-card-lbl">${esc(t('mini.cacheChartTitle'))}</span>
              <span class="muted-note num">—</span>
            </div>
          </div>
        `;
      }

      let crSum = 0;
      let inSum = 0;
      let maxVol = 0;
      const vols = [];
      for (const r of slice) {
        const cr = Math.max(0, num(r.cacheRead, 0));
        const uc = Math.max(0, num(r.uncachedIn, 0));
        const cc = Math.max(0, num(r.cacheCreate, 0));
        const tot = cr + uc;
        vols.push(tot);
        if (tot > maxVol) maxVol = tot;
        crSum += cr;
        inSum += cr + uc + cc;
      }
      const niceMax = Math.max(1, maxVol);
      const avgVol = vols.length > 0 ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
      const avgRatio = inSum > 0 ? crSum / inSum : num(diag?.summary?.hitRatio, 0);
      const avgPct = Math.round(clamp(avgRatio, 0, 1) * 100);
      const avgTone = avgPct >= 75 ? 'ok' : avgPct >= 45 ? 'warn' : 'bad';

      const chartW = Math.max(200, Math.round(num(state.viewportWidth, 280) - 34));
      const chartH = 68;
      const padT = 4;
      const padB = 1;
      const plotH = chartH - padT - padB;
      const baseY = padT + plotH;
      const n = slice.length;
      const slotW = chartW / Math.max(n, 1);
      const barW = clamp(slotW * 0.66, 2.2, 7.5);
      const barRx = barW >= 5 ? 1.6 : 1;

      const clipDefs = [];
      const barsSvg = slice
        .map((r, idx) => {
          const cr = Math.max(0, num(r.cacheRead, 0));
          const uc = Math.max(0, num(r.uncachedIn, 0));
          const tot = cr + uc;
          const hit = tot > 0 ? clamp(cr / tot, 0, 1) : clamp(num(r.hitRatio, 0), 0, 1);
          const pct = Math.round(hit * 100);
          const isCold = Boolean(r.cold || r.cause === 'initial_cold');
          const isDrop = !isCold && Boolean(r.drop || r.compacted);
          const totH = maxVol > 0 && tot > 0 ? Math.max(2.5, (tot / niceMax) * plotH) : 0;
          const crH = tot > 0 ? (cr / tot) * totH : 0;
          const ucH = Math.max(0, totH - crH);
          const x = idx * slotW + (slotW - barW) / 2;
          const yTop = baseY - totH;
          const yCr = baseY - crH;
          const uncFill = isCold ? 'var(--bad)' : isDrop ? 'var(--warn)' : 'var(--ch-uncached)';
          const stepLbl = r.stepIdx != null ? `#${r.stepIdx}` : `#${allTurns.length - slice.length + idx + 1}`;
          const barTip = `${stepLbl} · ${t('mini.hitShort')} ${pct}%\n${t('mini.tokCacheShort')} ${fmtTokens(cr)} · ${t('mini.tokInShort')} ${fmtTokens(uc)}`;
          const clipId = `mini-cb-clip-${idx}`;
          if (totH > 0) {
            clipDefs.push(
              `<clipPath id="${clipId}"><rect x="${x.toFixed(2)}" y="${yTop.toFixed(2)}" width="${barW.toFixed(2)}" height="${totH.toFixed(2)}" rx="${barRx}" ry="${barRx}"/></clipPath>`
            );
          }
          return `
            <g data-tip="${esc(barTip)}" data-tip-anchor="1">
              <rect x="${(idx * slotW).toFixed(2)}" y="0" width="${slotW.toFixed(2)}" height="${chartH}" fill="transparent"/>
              ${
                totH > 0
                  ? `<g clip-path="url(#${clipId})">
                       ${crH > 0 ? `<rect x="${x.toFixed(2)}" y="${yCr.toFixed(2)}" width="${barW.toFixed(2)}" height="${crH.toFixed(2)}" fill="var(--ch-cache)" fill-opacity="0.92"/>` : ''}
                       ${ucH > 0 ? `<rect x="${x.toFixed(2)}" y="${yTop.toFixed(2)}" width="${barW.toFixed(2)}" height="${ucH.toFixed(2)}" fill="${uncFill}" fill-opacity="0.92"/>` : ''}
                     </g>`
                  : ''
              }
            </g>
          `;
        })
        .join('');

      const yMid = padT + plotH * 0.5;
      const yAvg = maxVol > 0 ? clamp(baseY - (avgVol / niceMax) * plotH, padT + 2, baseY - 2) : yMid;
      const chartTip = t('mini.cacheChartTip', { n: slice.length, avg: `${avgPct}%` });

      return `
        <div class="mini-card mini-cache-card${rail ? ' is-rail' : ''}" data-mini-widget="cacheChart">
          <div class="mini-cache-head" data-tip="${esc(chartTip)}" data-tip-anchor="1">
            <span class="mini-card-lbl">${esc(t('mini.cacheChartTitle'))}</span>
            <span class="mini-cache-meta num">
              <span class="mini-cache-max mono">max ${esc(fmtTokens(niceMax))}</span>
              <span class="mini-cache-avg mono ${avgTone}">${avgPct}%</span>
            </span>
          </div>
          <div class="mini-cb-strip" role="img" aria-label="${esc(chartTip)}">
            <svg class="mini-cb-svg" viewBox="0 0 ${chartW} ${chartH}" preserveAspectRatio="none" aria-hidden="true">
              <defs>${clipDefs.join('')}</defs>
              <line x1="0" y1="${yMid.toFixed(1)}" x2="${chartW}" y2="${yMid.toFixed(1)}" stroke="var(--fg-faint)" stroke-opacity="0.32" stroke-width="0.8" stroke-dasharray="2,2"/>
              <line x1="0" y1="${yAvg.toFixed(1)}" x2="${chartW}" y2="${yAvg.toFixed(1)}" stroke="var(--fg-muted)" stroke-opacity="0.55" stroke-width="0.9" stroke-dasharray="4,3"/>
              ${barsSvg}
            </svg>
          </div>
        </div>
      `;
    }

    function resolveMiniSummaryRem(s) {
      if (!s) return { rem: null, idle: false, hasData: false, resetAt: null, expired: false };
      const isExpired = Boolean(s.cycleExpired);
      const isIdle5h =
        s.windowType === '5h' &&
        (isExpired || (!s.latestAnchor && Boolean(s.cycleInferred))) &&
        s.cycleState === 'awaiting_activity' &&
        s.projectedRemainingPct == null;
      if (isIdle5h) {
        return { rem: 100, idle: true, hasData: true, resetAt: null, expired: isExpired };
      }
      if (isExpired) {
        if (s.projectedRemainingPct != null && Number.isFinite(Number(s.projectedRemainingPct))) {
          return {
            rem: clamp(Number(s.projectedRemainingPct), 0, 100),
            idle: s.cycleState === 'awaiting_activity',
            hasData: true,
            resetAt: s.cycleResetAt || null,
            expired: true,
          };
        }
        if (s.cycleState === 'awaiting_activity') {
          return { rem: 100, idle: true, hasData: true, resetAt: s.cycleResetAt || null, expired: true };
        }
        const prevCap =
          s.previousCycleEstimation?.estimatedPoolUsd != null &&
          Number(s.previousCycleEstimation.estimatedPoolUsd) > 0
            ? Number(s.previousCycleEstimation.estimatedPoolUsd)
            : null;
        const cycleSpend =
          s.cycleWindowStart != null ? num(s.cycleSpendUsd, 0) : num(s.spendSinceLastUsd, 0);
        if (prevCap != null && cycleSpend > 0) {
          return {
            rem: clamp(100 - (cycleSpend / prevCap) * 100, 0, 100),
            idle: false,
            hasData: true,
            resetAt: s.cycleResetAt || null,
            expired: true,
          };
        }
        // Never fall back to an expired previous cycle's latestAnchor; stay aligned with Standard Mode.
        return { rem: null, idle: false, hasData: false, resetAt: s.cycleResetAt || null, expired: true };
      }
      if (s.projectedRemainingPct != null && Number.isFinite(Number(s.projectedRemainingPct))) {
        return {
          rem: clamp(Number(s.projectedRemainingPct), 0, 100),
          idle: s.cycleState === 'awaiting_activity',
          inferredNoAnchor: s.cycleState === 'no_anchor_inferred' && !s.latestAnchor,
          hasData: true,
          resetAt: s.cycleResetAt || null,
          expired: false,
        };
      }
      if (s.hierarchical?.bootstrapRejected || s.hierarchical?.cutoffSuppressed) {
        return { rem: null, idle: false, hasData: false, resetAt: s.cycleResetAt || null, expired: false };
      }
      if (s.latestAnchor && s.latestAnchor.remainingPct != null) {
        return {
          rem: clamp(Number(s.latestAnchor.remainingPct), 0, 100),
          idle: false,
          hasData: true,
          resetAt: s.cycleResetAt || null,
          expired: false,
        };
      }
      if (s.cycleState === 'awaiting_activity') {
        return { rem: 100, idle: true, hasData: true, resetAt: s.cycleResetAt || null, expired: false };
      }
      return { rem: null, idle: false, hasData: false, resetAt: s.cycleResetAt || null, expired: false };
    }

    function renderQuotaDualBarsWidget(rail) {
      const summaries = Array.isArray(state.quotaData?.summaries) ? state.quotaData.summaries : [];
      const mode = state.config?.quotaDisplayMode === 'used' ? 'used' : 'remaining';
      const nowMs = Date.now();

      const pools = [
        { key: 'gemini', short: 'G', label: 'Gemini' },
        { key: '3p', short: '3P', label: t('mini.pool3pShort') },
      ];

      const poolStates = pools.map((p) => {
        const s7 = summaries.find((s) => s.pool === p.key && s.windowType === '7d') || null;
        const s5 = summaries.find((s) => s.pool === p.key && s.windowType === '5h') || null;
        const m7 = resolveMiniSummaryRem(s7);
        const m5 = resolveMiniSummaryRem(s5);
        const limitingWin =
          s7?.coupling?.limitingWindow ||
          s5?.coupling?.limitingWindow ||
          s7?.limitingWindow ||
          s5?.limitingWindow ||
          null;
        const remVals = [m7.rem, m5.rem].filter((v) => v != null);
        const minRem = remVals.length ? Math.min(...remVals) : null;
        return { ...p, s7, s5, m7, m5, limitingWin, minRem };
      });

      const validPoolMins = poolStates.filter((ps) => ps.minRem != null);
      let globalBottleneckPool = null;
      if (validPoolMins.length > 0) {
        validPoolMins.sort((a, b) => a.minRem - b.minRem);
        if (validPoolMins[0].minRem <= 45) {
          globalBottleneckPool = validPoolMins[0].key;
        }
      }

      const rowsHtml = poolStates
        .map((ps) => {
          const { s7, s5, m7, m5, limitingWin } = ps;
          const pctFromRem = (rem) => (rem == null ? 0 : mode === 'used' ? 100 - rem : rem);
          const w7 = pctFromRem(m7.rem);
          const w5 = pctFromRem(m5.rem);

          const toneOf = (rem) => {
            if (rem == null) return 'muted';
            if (rem <= 15) return 'bad';
            if (rem <= 35) return 'warn';
            return 'ok';
          };
          const tone7 = toneOf(m7.rem);
          const tone5 = m5.idle ? 'idle' : toneOf(m5.rem);

          const shown7Pct = m7.rem != null ? `${Math.round(pctFromRem(m7.rem))}%` : '—';
          const shown5Pct = m5.rem != null ? `${m5.inferredNoAnchor ? '~' : ''}${Math.round(pctFromRem(m5.rem))}%` : '—';
          const reset7Str = m7.resetAt
            ? fmtCountdownCompact(m7.resetAt, nowMs)
            : m7.idle
              ? t('mini.idleShort')
              : '—';
          const reset5Str = m5.resetAt
            ? fmtCountdownCompact(m5.resetAt, nowMs)
            : m5.idle
              ? t('mini.idleShort')
              : '—';

          const isBottleneck = globalBottleneckPool === ps.key || (ps.minRem != null && ps.minRem <= 25);
          const dotTone = toneOf(ps.minRem);
          const focus7 = limitingWin === '7d' || (!limitingWin && m7.rem != null);
          const focus5 = limitingWin === '5h';

          const tipParts = [`${ps.label}`];
          if (m7.rem != null) {
            const shown7 = mode === 'used' ? 100 - m7.rem : m7.rem;
            tipParts.push(
              `7d: ${fmtPctDirect(shown7, 0.1)}${s7?.cycleSpendUsd != null ? ` · ${fmtUsd(s7.cycleSpendUsd)}` : ''}${m7.resetAt ? ` · ${fmtTimeShort(m7.resetAt)}` : ''}`
            );
          } else {
            tipParts.push(`7d: ${t('mini.noQuotaData')}`);
          }
          if (m5.rem != null) {
            const shown5 = mode === 'used' ? 100 - m5.rem : m5.rem;
            tipParts.push(
              `5h: ${m5.inferredNoAnchor ? '~' : ''}${fmtPctDirect(shown5, 0.1)}${m5.idle ? ` (${t('mini.idleShort')})` : m5.inferredNoAnchor ? ` (${t('quota.popInferredNoAnchorTag')})` : ''}${m5.resetAt ? ` · ${fmtTimeShort(m5.resetAt)}` : ''}`
            );
            if (m5.inferredNoAnchor) {
              tipParts.push(t('quota.trackTipNoAnchor5h', { usd: fmtUsd(num(s5?.cycleSpendUsd, 0)) }));
            }
          } else {
            tipParts.push(`5h: ${t('mini.noQuotaData')}`);
          }
          if (limitingWin) {
            tipParts.push(`${t('mini.bottleneckLabel')}: ${limitingWin}`);
          }
          const tip = tipParts.join('\n');

          if (rail) {
            return `
              <div class="mini-q-rail-block" data-pool="${esc(ps.key)}" data-tip="${esc(tip)}" data-tip-anchor="1">
                <div class="mini-q-rail-head">
                  <span class="mini-bottleneck-dot ${dotTone}${isBottleneck ? ' is-bottleneck' : ''}" aria-hidden="true"></span>
                  <span class="mini-q-rail-name">${esc(ps.label)}</span>
                  <span class="mini-q-pct mono num ${tone7}">${esc(shown7Pct)}</span>
                </div>
                <div class="mini-q-track primary"><div class="mini-q-fill ${tone7}" style="width:${clamp(w7, 0, 100).toFixed(1)}%"></div></div>
                <div class="mini-q-track sub"><div class="mini-q-fill ${tone5}" style="width:${clamp(w5, 0, 100).toFixed(1)}%"></div></div>
                <div class="mini-q-rail-foot mono num">
                  <span>7d ${esc(reset7Str)}</span>
                  <span>5h ${esc(shown5Pct)}</span>
                </div>
              </div>
            `;
          }

          return `
            <div class="mini-q-row" data-pool="${esc(ps.key)}" data-tip="${esc(tip)}" data-tip-anchor="1">
              <div class="mini-q-lead">
                <span class="mini-bottleneck-dot ${dotTone}${isBottleneck ? ' is-bottleneck' : ''}" aria-hidden="true"></span>
                <span class="mini-q-name truncate">${esc(ps.label)}</span>
              </div>
              <div class="mini-q-lines">
                <div class="mini-q-line win-7d${focus7 ? ' is-focus' : ''}">
                  <span class="mini-q-win mono">7d</span>
                  <div class="mini-q-track"><div class="mini-q-fill win-7d ${tone7}" style="width:${clamp(w7, 0, 100).toFixed(1)}%"></div></div>
                  <span class="mini-q-pct mono num ${tone7}">${esc(shown7Pct)}</span>
                  <span class="mini-q-reset mono num">${esc(reset7Str)}</span>
                </div>
                <div class="mini-q-line win-5h${focus5 ? ' is-focus' : ''}">
                  <span class="mini-q-win mono">5h</span>
                  <div class="mini-q-track"><div class="mini-q-fill win-5h ${tone5}" style="width:${clamp(w5, 0, 100).toFixed(1)}%"></div></div>
                  <span class="mini-q-pct mono num ${m5.idle ? 'muted' : toneOf(m5.rem)}">${esc(shown5Pct)}</span>
                  <span class="mini-q-reset mono num">${esc(reset5Str)}</span>
                </div>
              </div>
            </div>
          `;
        })
        .join('');

      return `
        <div class="mini-card mini-quota-card${rail ? ' is-rail' : ''}" data-mini-widget="quotaDualBars">
          ${rowsHtml}
        </div>
      `;
    }

    function renderUnifiedStatsCard(activeSet, rail) {
      const showHealth = activeSet.has('recent5hHealth');
      const showUsage = activeSet.has('recent5hUsage');
      const showSpeed = activeSet.has('recent5hSpeed');
      const showToday = activeSet.has('todaySpend');
      if (!showHealth && !showUsage && !showSpeed && !showToday) return '';

      const rawScope = state.uiState?.miniStatsScope;
      const scope = rawScope === 'session' || rawScope === 'today' ? rawScope : '5h';
      const r5 = state.miniSummary?.recent5h || {};
      const td = state.miniSummary?.today || {};
      const sess = state.miniSummary?.session || {};
      const activeStats = scope === 'session' ? sess : scope === 'today' ? td : r5;
      const scopeLabel =
        scope === 'session'
          ? t('mini.scopeSession')
          : scope === 'today'
            ? t('mini.scopeToday')
            : t('mini.scope5h');

      const scopeHeaderHtml = `
        <div class="mini-stats-head">
          <span class="mini-card-lbl">${esc(t('mini.statsTitle'))}</span>
          <div class="seg mini-scope-seg" role="group" aria-label="${esc(t('mini.statsTitle'))}">
            <button type="button" class="${scope === 'session' ? 'active' : ''}" data-action="mini-set-stats-scope" data-scope="session">${esc(t('mini.scopeSession'))}</button>
            <button type="button" class="${scope === '5h' ? 'active' : ''}" data-action="mini-set-stats-scope" data-scope="5h">${esc(t('mini.scope5h'))}</button>
            <button type="button" class="${scope === 'today' ? 'active' : ''}" data-action="mini-set-stats-scope" data-scope="today">${esc(t('mini.scopeToday'))}</button>
          </div>
        </div>
      `;

      const sections = [scopeHeaderHtml];

      // Row 1: Cache Hit | Cuts | Reqs | Spend (for active scope: Session / 5h / Today)
      const row1Cells = [];
      if (showHealth) {
        const turns = num(activeStats.turns, 0);
        const hitRatio = activeStats.cacheHitRatio != null ? Number(activeStats.cacheHitRatio) : null;
        const truncs = num(activeStats.truncations, 0);
        const hitPctStr = turns > 0 && hitRatio != null ? fmtPct(hitRatio, 0) : '—';
        const tone =
          turns === 0 || hitRatio == null
            ? 'muted'
            : hitRatio >= 0.75 && truncs === 0
              ? 'ok'
              : hitRatio >= 0.45 && truncs <= 1
                ? 'warn'
                : 'bad';
        const tip = `${scopeLabel} (${turns}): ${t('mini.statCache')} ${hitPctStr} · ${t('mini.statCuts')} ${truncs}`;
        row1Cells.push(
          `<div class="mini-stat-kv" data-mini-widget="recent5hHealth" data-tip="${esc(tip)}" data-tip-anchor="1">
             <span class="mini-stat-k">${esc(t('mini.statCache'))}</span>
             <span class="mini-stat-v mono num ${tone}"><span class="mini-inline-dot ${tone}"></span>${esc(hitPctStr)}</span>
           </div>`,
          `<div class="mini-stat-kv" data-tip="${esc(tip)}" data-tip-anchor="1">
             <span class="mini-stat-k">${esc(t('mini.statCuts'))}</span>
             <span class="mini-stat-v mono num ${truncs > 0 ? 'warn' : ''}">${truncs}</span>
           </div>`
        );
      }
      if (showUsage) {
        const turns = num(activeStats.turns, 0);
        const costUsd = num(activeStats.costUsd, 0);
        const uncIn = num(activeStats.uncachedIn, 0);
        const cacheRd = num(activeStats.cacheRead, 0);
        const outTok = num(activeStats.totalOut, 0);
        const tip = `${scopeLabel}: ${turns} ${t('mini.reqShort')} · ${fmtUsd(costUsd)}\n${t('mini.tokInShort')} ${fmtTokens(uncIn)} · ${t('mini.tokCacheShort')} ${fmtTokens(cacheRd)} · ${t('mini.tokOutShort')} ${fmtTokens(outTok)}`;
        row1Cells.push(
          `<div class="mini-stat-kv" data-mini-widget="recent5hUsage" data-tip="${esc(tip)}" data-tip-anchor="1">
             <span class="mini-stat-k">${esc(t('mini.statReqs'))}</span>
             <span class="mini-stat-v mono num">${turns}</span>
           </div>`,
          `<div class="mini-stat-kv" data-tip="${esc(tip)}" data-tip-anchor="1">
             <span class="mini-stat-k">${esc(t('mini.statSpend'))}</span>
             <span class="mini-stat-v mono num">${esc(fmtUsd(costUsd))}</span>
           </div>`
        );
      }
      if (row1Cells.length > 0 || showUsage) {
        const uncIn = num(activeStats.uncachedIn, 0);
        const cacheRd = num(activeStats.cacheRead, 0);
        const outTok = num(activeStats.totalOut, 0);
        const tokenRowHtml = showUsage
          ? `<div class="mini-token-trio num mono">
               <span class="mini-tok-item"><span class="mini-tok-dot is-in"></span><span class="mini-tok-lbl">${esc(t('mini.tokInShort'))}</span> ${esc(fmtTokens(uncIn))}</span>
               <span class="mini-tok-item"><span class="mini-tok-dot is-cache"></span><span class="mini-tok-lbl">${esc(t('mini.tokCacheShort'))}</span> ${esc(fmtTokens(cacheRd))}</span>
               <span class="mini-tok-item"><span class="mini-tok-dot is-out"></span><span class="mini-tok-lbl">${esc(t('mini.tokOutShort'))}</span> ${esc(fmtTokens(outTok))}</span>
             </div>`
          : '';
        sections.push(`
          <div class="mini-stat-sec">
            ${row1Cells.length > 0 ? `<div class="mini-stat-grid cols-${row1Cells.length}">${row1Cells.join('')}</div>` : ''}
            ${tokenRowHtml}
          </div>
        `);
      }

      // Row 3: TTFT | TPS (active scope) + Today (or 5h when Today is selected)
      const row2Cells = [];
      if (showSpeed) {
        const ttft = activeStats.avgTtftMs != null ? fmtLatencyMs(activeStats.avgTtftMs) : '—';
        const tps = activeStats.decodeTps != null && Number(activeStats.decodeTps) > 0 ? `${fmtTps(activeStats.decodeTps)}` : '—';
        const tip = t('mini.tip5hSpeed', { ttft, tps: tps === '—' ? '—' : `${tps} t/s` });
        row2Cells.push(
          `<div class="mini-stat-kv" data-mini-widget="recent5hSpeed" data-tip="${esc(tip)}" data-tip-anchor="1">
             <span class="mini-stat-k">TTFT</span>
             <span class="mini-stat-v mono num">${esc(ttft)}</span>
           </div>`,
          `<div class="mini-stat-kv" data-tip="${esc(tip)}" data-tip-anchor="1">
             <span class="mini-stat-k">TPS</span>
             <span class="mini-stat-v mono num">${esc(tps)}</span>
           </div>`
        );
      }
      if (showToday) {
        const compObj = scope === 'today' ? r5 : td;
        const compReqsLbl = scope === 'today' ? t('mini.stat5hReqs') : t('mini.statToday');
        const compCostLbl = scope === 'today' ? t('mini.stat5hSpend') : t('mini.statTodayCost');
        const turns = num(compObj.turns, 0);
        const costUsd = num(compObj.costUsd, 0);
        const tip = t('mini.tipTodaySpend', { turns, cost: fmtUsd(costUsd) });
        row2Cells.push(
          `<div class="mini-stat-kv" data-mini-widget="todaySpend" data-tip="${esc(tip)}" data-tip-anchor="1">
             <span class="mini-stat-k">${esc(compReqsLbl)}</span>
             <span class="mini-stat-v mono num">${turns}</span>
           </div>`,
          `<div class="mini-stat-kv" data-tip="${esc(tip)}" data-tip-anchor="1">
             <span class="mini-stat-k">${esc(compCostLbl)}</span>
             <span class="mini-stat-v mono num">${esc(fmtUsd(costUsd))}</span>
           </div>`
        );
      }
      if (row2Cells.length > 0) {
        sections.push(`
          <div class="mini-stat-sec">
            <div class="mini-stat-grid cols-${row2Cells.length}">${row2Cells.join('')}</div>
          </div>
        `);
      }

      return `
        <div class="mini-card mini-stats-card${rail ? ' is-rail' : ''}">
          ${sections.join('')}
        </div>
      `;
    }

    function renderMiniShell() {
      const rail = isRailLayout();
      const activeSet = getActiveMiniModulesSet();
      const hasHeader = activeSet.has('accountHeader');

      const headerHtml = hasHeader
        ? renderAccountHeaderWidget(rail)
        : `
          <div class="mini-fallback-bar">
            <span class="mini-fallback-title">AGY Lens</span>
            <div class="mini-header-actions">
              <button type="button" class="icon-btn mini-icon-btn" data-action="mini-toggle-customize" title="${esc(t('mini.btnCustomize'))}" aria-label="${esc(t('mini.btnCustomize'))}">
                <svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h11M2.5 8h11M2.5 12h11"/></svg>
              </button>
              <button type="button" class="icon-btn mini-icon-btn" data-action="mini-expand" title="${esc(t('mini.btnExpand'))}" aria-label="${esc(t('mini.btnExpand'))}">
                <svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 2.5h3.5V6M13.5 2.5L9.5 6.5M6 13.5H2.5V10M2.5 13.5l4-4"/></svg>
              </button>
            </div>
          </div>
        `;

      const loadedSig = typeof window !== 'undefined' && typeof window.__AGY_LENS_ASSET_SIG__ === 'string'
        ? window.__AGY_LENS_ASSET_SIG__
        : '';
      const staleBannerHtml = `<div data-mini-stale-slot="1">${
        state.staleAssetsSig && loadedSig && state.staleAssetsSig !== loadedSig
          ? `<div class="mini-alert-bar" role="status" style="margin-bottom:4px">
               <span class="mini-alert-text truncate">${esc(t('update.assetsUpdatedBanner'))}</span>
               <button type="button" class="btn-xs primary" data-action="reload-page">${esc(t('update.reloadBtn'))}</button>
             </div>`
          : ''
      }</div>`;
      const alertHtml = renderMiniSwitchAlert();
      const customizeHtml = renderMiniCustomizePopover(activeSet);
      const blocks = [];
      if (activeSet.has('liveContextRing')) blocks.push(renderLiveContextRingWidget(rail));
      if (activeSet.has('cacheChart')) blocks.push(renderMiniCacheChartWidget(rail));
      if (activeSet.has('quotaDualBars')) blocks.push(renderQuotaDualBarsWidget(rail));
      const statsHtml = renderUnifiedStatsCard(activeSet, rail);
      if (statsHtml) blocks.push(statsHtml);

      return `
        <div class="mini-shell-inner${rail ? ' is-rail' : ''}">
          ${headerHtml}
          ${staleBannerHtml}
          ${alertHtml}
          ${customizeHtml}
          <div class="mini-body">
            ${blocks.join('')}
          </div>
        </div>
      `;
    }

    return {
      MINI_MODULE_ORDER,
      DEFAULT_MINI_MODULES,
      isRailLayout,
      renderMiniShell,
    };
  }

  M.miniUi = {
    MINI_MODULE_ORDER,
    DEFAULT_MINI_MODULES,
    createMiniUi,
  };
})();
