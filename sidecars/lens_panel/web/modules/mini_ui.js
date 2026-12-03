(() => {
  "use strict";
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});

  const MINI_MODULE_ORDER = [
    'accountHeader',
    'liveContextRing',
    'quotaDualBars',
    'recent5hHealth',
    'recent5hUsage',
    'recent5hSpeed',
    'todaySpend',
  ];

  const DEFAULT_MINI_MODULES = [
    'accountHeader',
    'liveContextRing',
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
        const firstAcc = Array.isArray(st?.activeAccounts) && st.activeAccounts[0]
          ? st.activeAccounts[0]
          : Array.isArray(st?.accounts) && st.accounts[0]
            ? st.accounts[0]
            : null;
        return {
          name: firstAcc?.name || 'Default',
          color: safeColor(firstAcc?.color),
          tier: firstAcc?.tier || 'unknown',
          isAll: false,
          tip: firstAcc?.externalEmail ? `${firstAcc.name} (${firstAcc.externalEmail})` : (firstAcc?.name || 'Default'),
        };
      }
      const cliId = st?.activeBySource?.cli || 'default';
      const deskId = st?.activeBySource?.desktop || 'default';
      const cliName = getAccountDisplayName(cliId);
      const deskName = getAccountDisplayName(deskId);
      const activeAcc = getAccountById(cliId);
      const tip = cliId === deskId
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
      const autoPx = Math.max(200, Math.min(480, Math.round(num(state.uiState?.autoMiniBelowPx, 320))));

      const checksHtml = MINI_MODULE_ORDER.map((id) => {
        const checked = activeSet.has(id);
        return `
          <label class="mini-cust-row">
            <input type="checkbox" data-action="mini-toggle-module" data-mini-mod="${esc(id)}" ${checked ? 'checked' : ''} ${ro ? 'disabled' : ''}>
            <span class="mini-cust-lbl">${esc(t(`mini.modules.${id}`))}</span>
          </label>
        `;
      }).join('');

      return `
        <div class="mini-customize-pop" role="dialog" aria-label="${esc(t('mini.customizeTitle'))}">
          <div class="mini-cust-head">
            <span class="mini-cust-title">${esc(t('mini.customizeTitle'))}</span>
            <button type="button" class="icon-btn mini-icon-btn" data-action="mini-toggle-customize" aria-label="${esc(t('common.close'))}">
              <svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
            </button>
          </div>
          <div class="mini-cust-list">${checksHtml}</div>
          <div class="mini-cust-auto">
            <label class="mini-cust-row">
              <input type="checkbox" data-action="mini-toggle-auto" ${autoOn ? 'checked' : ''} ${ro ? 'disabled' : ''}>
              <span class="mini-cust-lbl">${esc(t('mini.autoCollapseLabel'))}</span>
            </label>
            <div class="mini-cust-px-row">
              <label for="mini-auto-px-input" class="muted-note">${esc(t('mini.autoCollapsePx'))}</label>
              <input id="mini-auto-px-input" class="mini-px-input num" type="number" min="200" max="480" step="10" value="${autoPx}" data-action="mini-set-auto-px" ${ro || !autoOn ? 'disabled' : ''}>
              <span class="muted-note">px</span>
            </div>
          </div>
        </div>
      `;
    }

    function renderAccountHeaderWidget() {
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

      return `
        <div class="mini-header-bar" data-mini-widget="accountHeader">
          ${accEl}
          <div class="mini-header-actions">
            <button type="button" class="icon-btn mini-icon-btn ${state.refreshing ? 'spinning' : ''}" data-action="mini-refresh" title="${esc(t('mini.btnRefresh'))}" aria-label="${esc(t('mini.btnRefresh'))}">
              <svg class="icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65M13.5 2.5v2.75h-2.75"/></svg>
            </button>
            <button type="button" class="icon-btn mini-icon-btn ${custOpen ? 'active' : ''}" data-action="mini-toggle-customize" title="${esc(t('mini.btnCustomize'))}" aria-label="${esc(t('mini.btnCustomize'))}" aria-expanded="${custOpen}">
              <svg class="icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h11M2.5 8h11M2.5 12h11"/><circle cx="5.5" cy="4" r="1.4" fill="currentColor"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor"/><circle cx="6.5" cy="12" r="1.4" fill="currentColor"/></svg>
            </button>
            <button type="button" class="icon-btn mini-icon-btn" data-action="open-popout-modal" title="${esc(t('mini.btnPopout'))}" aria-label="${esc(t('mini.btnPopout'))}">
              <svg class="icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5M12 9v4a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h4"/></svg>
            </button>
            <button type="button" class="icon-btn mini-icon-btn" data-action="mini-expand" title="${esc(t('mini.btnExpand'))}" aria-label="${esc(t('mini.btnExpand'))}">
              <svg class="icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 2.5h3.5V6M13.5 2.5L9.5 6.5M6 13.5H2.5V10M2.5 13.5l4-4"/></svg>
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
          <button type="button" class="mini-alert-bar is-warn" data-action="open-proposal-modal" data-mode="${prop.kind === 'new_email' ? 'create' : 'pick'}">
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

    function renderLiveContextRingWidget() {
      const s = state.session;
      const lc = s?.found ? s.liveContext : null;
      if (!lc) {
        const emptyTip = t('ctx.noData');
        return `
          <div class="mini-card mini-ctx-card" data-mini-widget="liveContextRing" data-tip="${esc(emptyTip)}" data-tip-anchor="1">
            <svg class="mini-ring-svg" viewBox="0 0 36 36" width="36" height="36" aria-hidden="true">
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

      const tipLines = [
        `${modelFull}`,
        `${t('mini.tipCtx')}: ${used.toLocaleString()} / ${limit ? limit.toLocaleString() : '—'} (${pct.toFixed(1)}%)`,
        `${t('mini.tipLastTurn')}: ${durStr || '—'} · ${hitStr} · ✂ ${truncCount}`,
      ];
      if (lc.lastReplyAtMs) {
        tipLines.push(`${t('mini.tipLastReply')}: ${fmtRelTime(lc.lastReplyAtMs)}`);
      }
      const tip = tipLines.join('\n');

      return `
        <div class="mini-card mini-ctx-card" data-mini-widget="liveContextRing" data-tip="${esc(tip)}" data-tip-anchor="1">
          <svg class="mini-ring-svg" viewBox="0 0 36 36" width="36" height="36" role="img" aria-label="${esc(`${pct.toFixed(0)}%`)}">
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
              <span class="mini-ctx-meta truncate">${esc(modelShort)}</span>
            </div>
            <div class="mini-ctx-row2 num">
              ${durStr ? `<span class="mono">${esc(durStr)}</span><span class="mini-dot-sep">·</span>` : ''}
              <span class="mini-ctx-hit ${lastCold ? 'warn' : ''}">${esc(hitStr)}</span>
              <span class="mini-dot-sep">·</span>
              <span class="mini-ctx-trunc ${truncCount > 0 ? 'warn' : ''}">✂ ${truncCount}</span>
            </div>
          </div>
        </div>
      `;
    }

    function resolveMiniSummaryRem(s) {
      if (!s) return { rem: null, idle: false, hasData: false, resetAt: null };
      const isIdle5h =
        s.windowType === '5h' &&
        Boolean(s.cycleExpired) &&
        s.cycleState === 'awaiting_activity' &&
        s.projectedRemainingPct == null;
      if (isIdle5h) {
        return { rem: 100, idle: true, hasData: true, resetAt: null };
      }
      if (s.projectedRemainingPct != null && Number.isFinite(Number(s.projectedRemainingPct))) {
        return {
          rem: clamp(Number(s.projectedRemainingPct), 0, 100),
          idle: s.cycleState === 'awaiting_activity',
          hasData: true,
          resetAt: s.cycleResetAt || null,
        };
      }
      if (s.latestAnchor && s.latestAnchor.remainingPct != null) {
        return {
          rem: clamp(Number(s.latestAnchor.remainingPct), 0, 100),
          idle: false,
          hasData: true,
          resetAt: s.cycleResetAt || null,
        };
      }
      if (s.cycleState === 'awaiting_activity') {
        return { rem: 100, idle: true, hasData: true, resetAt: s.cycleResetAt || null };
      }
      return { rem: null, idle: false, hasData: false, resetAt: s.cycleResetAt || null };
    }

    function renderQuotaDualBarsWidget() {
      const summaries = Array.isArray(state.quotaData?.summaries) ? state.quotaData.summaries : [];
      const mode = state.config?.quotaDisplayMode === 'used' ? 'used' : 'remaining';
      const nowMs = Date.now();

      const pools = [
        { key: 'gemini', short: 'G', label: 'Gemini' },
        { key: '3p', short: 'C', label: poolLabel('3p') },
      ];

      const poolStates = pools.map((p) => {
        const s7 = summaries.find((s) => s.pool === p.key && s.windowType === '7d') || null;
        const s5 = summaries.find((s) => s.pool === p.key && s.windowType === '5h') || null;
        const m7 = resolveMiniSummaryRem(s7);
        const m5 = resolveMiniSummaryRem(s5);
        const limitingWin = s7?.limitingWindow || s5?.limitingWindow || null;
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
          const shown5Pct = m5.rem != null ? `${Math.round(pctFromRem(m5.rem))}%` : '—';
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

          const isBottleneck =
            globalBottleneckPool === ps.key ||
            (ps.minRem != null && ps.minRem <= 25);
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
              `5h: ${fmtPctDirect(shown5, 0.1)}${m5.idle ? ` (${t('mini.idleShort')})` : ''}${m5.resetAt ? ` · ${fmtTimeShort(m5.resetAt)}` : ''}`
            );
          } else {
            tipParts.push(`5h: ${t('mini.noQuotaData')}`);
          }
          if (limitingWin) {
            tipParts.push(`${t('mini.bottleneckLabel')}: ${limitingWin}`);
          }
          const tip = tipParts.join('\n');

          return `
            <div class="mini-q-row" data-pool="${esc(ps.key)}" data-tip="${esc(tip)}" data-tip-anchor="1">
              <div class="mini-q-lead">
                <span class="mini-bottleneck-dot ${dotTone}${isBottleneck ? ' is-bottleneck' : ''}" aria-hidden="true"></span>
                <span class="mini-q-tag mono">${esc(ps.short)}</span>
              </div>
              <div class="mini-q-lines">
                <div class="mini-q-line primary${focus7 ? ' is-focus' : ''}">
                  <span class="mini-q-win mono">7d</span>
                  <div class="mini-q-track primary"><div class="mini-q-fill ${tone7}" style="width:${clamp(w7, 0, 100).toFixed(1)}%"></div></div>
                  <span class="mini-q-pct mono num ${tone7}">${esc(shown7Pct)}</span>
                  <span class="mini-q-reset mono num">${esc(reset7Str)}</span>
                </div>
                <div class="mini-q-line sub${focus5 ? ' is-focus' : ''}">
                  <span class="mini-q-win mono">5h</span>
                  <div class="mini-q-track sub"><div class="mini-q-fill ${tone5}" style="width:${clamp(w5, 0, 100).toFixed(1)}%"></div></div>
                  <span class="mini-q-pct mono num ${m5.idle ? 'muted' : toneOf(m5.rem)}">${esc(shown5Pct)}</span>
                  <span class="mini-q-reset mono num">${esc(reset5Str)}</span>
                </div>
              </div>
            </div>
          `;
        })
        .join('');

      return `
        <div class="mini-card mini-quota-card" data-mini-widget="quotaDualBars">
          ${rowsHtml}
        </div>
      `;
    }

    function renderRecent5hHealthWidget() {
      const r5 = state.miniSummary?.recent5h;
      const turns = num(r5?.turns, 0);
      const hitRatio = r5?.cacheHitRatio != null ? Number(r5.cacheHitRatio) : null;
      const truncs = num(r5?.truncations, 0);
      const hitPctStr = turns > 0 && hitRatio != null ? fmtPct(hitRatio, 0) : '—';
      const tone =
        turns === 0 || hitRatio == null
          ? 'muted'
          : hitRatio >= 0.75 && truncs === 0
            ? 'ok'
            : hitRatio >= 0.45 && truncs <= 1
              ? 'warn'
              : 'bad';
      const label =
        turns > 0
          ? t('mini.capsule5hHealth', { hit: hitPctStr, trunc: truncs })
          : t('mini.capsule5hHealthEmpty');
      const tip = t('mini.tip5hHealth', {
        turns,
        hit: hitPctStr,
        trunc: truncs,
      });
      return `
        <div class="mini-capsule ${tone}" data-mini-widget="recent5hHealth" data-tip="${esc(tip)}" data-tip-anchor="1">
          <span class="mini-cap-dot ${tone}" aria-hidden="true"></span>
          <span class="mini-cap-text num">${esc(label)}</span>
        </div>
      `;
    }

    function renderRecent5hUsageWidget() {
      const r5 = state.miniSummary?.recent5h;
      const turns = num(r5?.turns, 0);
      const costUsd = num(r5?.costUsd, 0);
      const label = t('mini.capsule5hUsage', {
        turns,
        cost: fmtUsd(costUsd),
      });
      const tip = t('mini.tip5hUsage', {
        turns,
        cost: fmtUsd(costUsd),
      });
      return `
        <div class="mini-capsule" data-mini-widget="recent5hUsage" data-tip="${esc(tip)}" data-tip-anchor="1">
          <span class="mini-cap-text mono num">${esc(label)}</span>
        </div>
      `;
    }

    function renderRecent5hSpeedWidget() {
      const r5 = state.miniSummary?.recent5h;
      const ttft = r5?.avgTtftMs != null ? fmtLatencyMs(r5.avgTtftMs) : '—';
      const tps = r5?.decodeTps != null && Number(r5.decodeTps) > 0 ? `${fmtTps(r5.decodeTps)} t/s` : '—';
      const label = t('mini.capsule5hSpeed', { ttft, tps });
      const tip = t('mini.tip5hSpeed', { ttft, tps });
      return `
        <div class="mini-capsule" data-mini-widget="recent5hSpeed" data-tip="${esc(tip)}" data-tip-anchor="1">
          <span class="mini-cap-text mono num">${esc(label)}</span>
        </div>
      `;
    }

    function renderTodaySpendWidget() {
      const td = state.miniSummary?.today;
      const turns = num(td?.turns, 0);
      const costUsd = num(td?.costUsd, 0);
      const label = t('mini.capsuleTodaySpend', { cost: fmtUsd(costUsd) });
      const tip = t('mini.tipTodaySpend', {
        turns,
        cost: fmtUsd(costUsd),
      });
      return `
        <div class="mini-capsule" data-mini-widget="todaySpend" data-tip="${esc(tip)}" data-tip-anchor="1">
          <span class="mini-cap-text mono num">${esc(label)}</span>
        </div>
      `;
    }

    function renderMiniShell() {
      const activeSet = getActiveMiniModulesSet();
      const hasHeader = activeSet.has('accountHeader');

      const headerHtml = hasHeader
        ? renderAccountHeaderWidget()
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

      const alertHtml = renderMiniSwitchAlert();
      const customizeHtml = renderMiniCustomizePopover(activeSet);
      const blocks = [];
      if (activeSet.has('liveContextRing')) blocks.push(renderLiveContextRingWidget());
      if (activeSet.has('quotaDualBars')) blocks.push(renderQuotaDualBarsWidget());

      const capsules = [];
      if (activeSet.has('recent5hHealth')) capsules.push(renderRecent5hHealthWidget());
      if (activeSet.has('recent5hUsage')) capsules.push(renderRecent5hUsageWidget());
      if (activeSet.has('recent5hSpeed')) capsules.push(renderRecent5hSpeedWidget());
      if (activeSet.has('todaySpend')) capsules.push(renderTodaySpendWidget());

      const capsulesHtml = capsules.length
        ? `<div class="mini-capsules-stack">${capsules.join('')}</div>`
        : '';

      return `
        <div class="mini-shell-inner">
          ${headerHtml}
          ${alertHtml}
          ${customizeHtml}
          <div class="mini-body">
            ${blocks.join('')}
            ${capsulesHtml}
          </div>
        </div>
      `;
    }

    return {
      MINI_MODULE_ORDER,
      DEFAULT_MINI_MODULES,
      renderMiniShell,
    };
  }

  M.miniUi = {
    MINI_MODULE_ORDER,
    DEFAULT_MINI_MODULES,
    createMiniUi,
  };
})();
