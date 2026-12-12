(() => {
  "use strict";
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});
/**
 * AGY Lens — Modules 1–5 & 8 Renderers (Live Context, Cache Diagnostics, IO Flow,
 * Model Cost, Calendar Trends, and Request Log & Speed).
 */
function createAnalyticsUi(ctx) {
  const {
    state,
    getLang,
    t,
    isStandaloneMode,
    isReadOnlyMode,
    renderCustomDropdown,
    formatPromoLabel,
    fmt: {
      baseName,
      workspaceParent,
      clamp,
      esc,
      evaluateLiveCacheFreshness,
      fmtDurationMs,
      fmtLatencyMs,
      fmtLocalDateStr,
      fmtPct,
      fmtRelTime,
      fmtTimeHms,
      fmtTimeShort,
      fmtTokens,
      fmtTps,
      fmtUsd,
      getAccountById,
      getAccountDisplayName,
      isMultiAccountActive,
      num,
      poolLabel,
      pricingSourceLabel,
      safeColor,
      shortModelName,
      sourceLabel,
    },
  } = ctx;

  const CTX_COLORS = {
    1: 'var(--ctx-1)',
    2: 'var(--ctx-2)',
    3: 'var(--ctx-3)',
    4: 'var(--ctx-4)',
    5: 'var(--ctx-5)',
    6: 'var(--ctx-7)',
    7: 'var(--ctx-6)'
  };

  function getCtxColor(cat, idx) {
    if (cat && cat.id != null && CTX_COLORS[cat.id]) return CTX_COLORS[cat.id];
    const palette = ['var(--ctx-1)', 'var(--ctx-2)', 'var(--ctx-3)', 'var(--ctx-4)', 'var(--ctx-5)', 'var(--ctx-6)', 'var(--ctx-7)'];
    return palette[idx % palette.length];
  }

  function renderSessionPickerHtml(currentSession) {
    if (!isStandaloneMode() || state.recentSessions.length === 0) return '';
    const activeId = currentSession?.found && currentSession.conversationId ? currentSession.conversationId : '';
    const hasActiveInList = activeId ? state.recentSessions.some((rs) => rs.conversationId === activeId) : false;
    const items = [];
    if (activeId && !hasActiveInList) {
      const curLbl = currentSession.title || baseName(currentSession.workspace) || activeId.slice(0, 8);
      const curSrcTag = currentSession.source === 'cli' ? 'CLI' : 'Desktop';
      items.push({ value: activeId, label: `[${curSrcTag}] ${curLbl.slice(0, 56)}` });
    }
    for (const rs of state.recentSessions) {
      const lbl = rs.title || baseName(rs.workspace) || rs.conversationId.slice(0, 8);
      const srcTag = rs.source === 'cli' ? 'CLI' : 'Desktop';
      items.push({ value: rs.conversationId, label: `[${srcTag}] ${lbl.slice(0, 56)}` });
    }
    const activeItem = items.find((it) => it.value === activeId);
    const activeLabel = activeItem ? activeItem.label : `— ${t('ctx.noActive')} —`;
    return `<div class="session-picker-bar" data-stop-card>
      ${renderCustomDropdown({
        id: 'session-picker',
        label: activeLabel,
        items,
        activeVal: activeId,
        pickAction: 'pick-session',
        fullWidth: true,
        ariaLabel: t('header.switchSessionAria')
      })}
    </div>`;
  }

  function renderLiveContext(expanded) {
    if (state.sessionError) {
      return {
        badges: `<span class="pill bad">${esc(t('common.readFailed'))}</span>`,
        body: `<div class="banner error">${esc(state.sessionError)}</div>`
      };
    }
    const s = state.session;
    const pinnedSidecarBanner =
      !isStandaloneMode() &&
      state.selectedConversationId &&
      (!window.sidecar?.conversationId || String(state.selectedConversationId) !== String(window.sidecar.conversationId))
        ? `<div class="pinned-session-bar" data-stop-card>
             <span>${esc(t('cost.pinnedSessionNote'))}</span>
             <button type="button" class="btn-sm" data-action="clear-pinned-session">${esc(t('cost.backToLiveSession'))}</button>
           </div>`
        : '';
    const sessionPickerHtml = pinnedSidecarBanner + renderSessionPickerHtml(s);
    if (!s || !s.found || !s.liveContext) {
      return {
        badges: `<span class="pill outline">${esc(t('ctx.noActive'))}</span>`,
        body: `${sessionPickerHtml}<div class="muted-note">${esc(t('ctx.noData'))}</div>`
      };
    }

    const lc = s.liveContext;
    const used = num(lc.contextUsed, 0);
    const limit = num(lc.compactLimit, 0);
    const ratio = limit > 0 ? clamp(used / limit, 0, 1) : clamp(num(lc.ratio, 0), 0, 1);
    const pct = ratio * 100;
    const barClass = pct >= 80 ? 'bad' : pct >= 55 ? 'warn' : '';

    const badges = '';

    const titleText = s.title || baseName(s.workspace) || (s.conversationId ? s.conversationId.slice(0, 8) : '');
    let sessionAccPillHtml = '';
    let sessionAccEditorHtml = '';
    if (isMultiAccountActive()) {
      const sAccId = s.accountId || 'default';
      const sAcc = getAccountById(sAccId);
      const sAccName = getAccountDisplayName(sAccId);
      const sAccColor = sAcc ? safeColor(sAcc.color) : '#9aa0a6';
      const ro = isReadOnlyMode();
      sessionAccPillHtml = ro
        ? `<span class="session-acc-pill readonly" title="${esc(sAccName)}"><span class="acc-dot" style="background:${sAccColor}"></span><span class="truncate" style="max-width:90px">${esc(sAccName)}</span>${s.hasAccountOverride ? `<span class="muted-note">· ${esc(t('accounts.overrideBadge'))}</span>` : ''}</span>`
        : `<button type="button" class="session-acc-pill" data-action="toggle-session-acc-menu" data-stop-card title="${esc(t('accounts.sessionAccTitle'))}"><span class="acc-dot" style="background:${sAccColor}"></span><span class="truncate" style="max-width:90px">${esc(sAccName)}</span>${s.hasAccountOverride ? `<span class="muted-note">· ${esc(t('accounts.overrideBadge'))}</span>` : ''}</button>`;

      if (state.sessionAccMenuOpen && !ro) {
        const allAccounts = state.accountsState?.accounts || [];
        const activeAccounts = state.accountsState?.activeAccounts || [];
        const curOvVal = state.sessionAccTargetId !== '' ? state.sessionAccTargetId : (s.hasAccountOverride ? sAccId : '__auto__');
        const curSwTarget =
          state.sessionSwitchTargetId && activeAccounts.some((a) => a.id === state.sessionSwitchTargetId)
            ? state.sessionSwitchTargetId
            : (activeAccounts.find((a) => a.id !== sAccId) || activeAccounts[0])?.id || 'default';
        const firstMs = num(s.firstTurnMs, 0);
        const swPreviewHtml = state.sessionSwitchPreview
          ? `<div class="acc-preview-box num">${
              state.sessionSwitchPreview.affectedTurns > 0
                ? esc(
                    t('accounts.previewSummary', {
                      turns: state.sessionSwitchPreview.affectedTurns,
                      convs: state.sessionSwitchPreview.affectedConversations
                    })
                  )
                : esc(t('accounts.previewZero'))
            }</div>`
          : '';
        const ovItems = [
          { value: '__auto__', label: t('accounts.autoByTimeline') },
          ...allAccounts.map((a) => ({
            value: a.id,
            label: `${a.name}${a.archivedAt != null ? ` (${t('accounts.archivedTag')})` : ''}`,
            dotColor: a.color
          }))
        ];
        const curOvItem = ovItems.find((it) => it.value === curOvVal) || ovItems[0];
        const swItems = activeAccounts.map((a) => ({
          value: a.id,
          label: a.name,
          dotColor: a.color
        }));
        const curSwItem = swItems.find((it) => it.value === curSwTarget) || swItems[0];
        sessionAccEditorHtml = `
          <div class="session-acc-editor" data-stop-card>
            <div class="session-acc-row">
              <span class="muted-note" style="flex:none">${esc(t('accounts.reassignLabel'))}</span>
              ${renderCustomDropdown({
                id: 'session-acc-target',
                label: curOvItem?.label || '',
                dotColor: curOvItem?.dotColor || '',
                items: ovItems,
                activeVal: curOvVal,
                pickAction: 'pick-session-acc-target',
                fullWidth: true,
                small: true
              })}
              <button type="button" class="btn-sm primary" data-action="apply-session-acc-override" data-conv-id="${esc(s.conversationId)}" ${state.sessionAccSaving ? 'disabled' : ''}>${esc(t('accounts.applyOverride'))}</button>
            </div>
            ${
              firstMs > 0
                ? `
                  <div style="border-top:1px solid var(--line);padding-top:6px;display:flex;flex-direction:column;gap:5px">
                    <span class="muted-note num">${esc(t('accounts.startSwitchLabel', { time: fmtTimeShort(firstMs), src: sourceLabel(s.source) }))}</span>
                    <div class="session-acc-row">
                      ${renderCustomDropdown({
                        id: 'session-sw-target',
                        label: curSwItem?.label || '',
                        dotColor: curSwItem?.dotColor || '',
                        items: swItems,
                        activeVal: curSwTarget,
                        pickAction: 'pick-session-sw-target',
                        fullWidth: true,
                        small: true
                      })}
                      <button type="button" class="btn-sm" data-action="preview-session-switch" data-first-ms="${firstMs}" data-source="${esc(s.source || 'cli')}" ${state.sessionAccSaving ? 'disabled' : ''}>${esc(t('accounts.previewBtn'))}</button>
                      <button type="button" class="btn-sm primary" data-action="apply-session-switch" data-first-ms="${firstMs}" data-source="${esc(s.source || 'cli')}" ${state.sessionAccSaving ? 'disabled' : ''}>${esc(t('accounts.startSwitchBtn'))}</button>
                    </div>
                    ${swPreviewHtml}
                  </div>
                `
                : ''
            }
            ${state.sessionAccError ? `<div class="banner error" style="margin:0;padding:4px 6px">${esc(state.sessionAccError)}</div>` : ''}
          </div>
        `;
      }
    }

    let html = `
      ${sessionPickerHtml}
      ${titleText ? `<div class="session-meta-row"><span class="truncate" title="${esc(s.title || s.workspace || s.conversationId)}">${esc(titleText)}</span></div>` : ''}
      <div class="ctx-progress-wrap">
        <div class="ctx-numbers">
          <span class="ctx-used num mono">${fmtTokens(used)} <span class="muted-note">/ ${limit ? fmtTokens(limit) : '—'}</span></span>
          <span class="num mono ${pct >= 80 ? 'pill bad' : pct >= 55 ? 'pill warn' : 'muted-note'}">${pct.toFixed(1)}%</span>
        </div>
        <div class="ctx-track" role="progressbar" aria-valuenow="${pct.toFixed(1)}" aria-valuemin="0" aria-valuemax="100">
          <div class="ctx-fill ${barClass}" style="width:${clamp(pct, 0, 100).toFixed(2)}%"></div>
          <span class="ctx-tick" style="left:55%" title="${esc(t('ctx.warn55'))}"></span>
          <span class="ctx-tick" style="left:80%" title="${esc(t('ctx.warn80'))}"></span>
        </div>
        <div class="chart-caption-row num">
          <span>${esc(t('ctx.turnsDur', { turns: num(lc.turnCount, 0), dur: fmtDurationMs(lc.sessionDurationMs) }))}</span>
          ${pct >= 75 ? `<span class="pill warn">${esc(t('ctx.nearCompact'))}</span>` : `<span>${esc(t('ctx.markers'))}</span>`}
        </div>
        ${(() => {
          const fresh = evaluateLiveCacheFreshness(lc, Date.now());
          if (!fresh) return '';
          return `
            <div class="live-reply-row num">
              <span id="live-reply-age" class="muted-note mono">${esc(t('ctx.lastReply', { time: fresh.replyTimeStr, age: fresh.ageStr }))}</span>
              <span id="live-cache-fresh-pill" class="pill ${fresh.cls} live-fresh-pill" data-tip="${esc(fresh.tip)}" data-tip-anchor="1" tabindex="0">${esc(fresh.label)}</span>
            </div>
          `;
        })()}
      </div>
    `;

    if (expanded) {
      let expHtml = '<div class="card-expanded">';
      if (pct >= 75) {
        expHtml += `<div class="banner warn">${esc(t('ctx.nearWarnBanner'))}</div>`;
      }

      const breakdown = Array.isArray(lc.breakdown) ? lc.breakdown.filter((b) => num(b.tokens, 0) > 0) : [];
      const bdTotal = breakdown.reduce((acc, b) => acc + num(b.tokens, 0), 0) || used;

      if (breakdown.length > 0 && bdTotal > 0) {
        let xAcc = 0;
        const rects = breakdown.map((b, idx) => {
          const w = (num(b.tokens, 0) / bdTotal) * 300;
          const x = xAcc;
          xAcc += w;
          const share = ((num(b.tokens, 0) / bdTotal) * 100).toFixed(1);
          const tip = `${b.name || t('ctx.uncategorized')}: ${fmtTokens(b.tokens)} (${share}%)`;
          return `<rect x="${x.toFixed(2)}" y="0" width="${Math.max(1.5, w).toFixed(2)}" height="12" fill="${getCtxColor(b, idx)}" data-tip="${esc(tip)}" tabindex="0"/>`;
        }).join('');

        expHtml += `
          <svg class="svg-chart" viewBox="0 0 300 12" preserveAspectRatio="none" style="height:12px;border-radius:6px;overflow:hidden" aria-label="${esc(t('ctx.chartAria'))}">
            ${rects}
          </svg>
          <div class="breakdown-list">
        `;

        breakdown.forEach((b, idx) => {
          const key = `${b.id ?? idx}-${b.name}`;
          const items = Array.isArray(b.items) ? b.items : [];
          const isOpen = state.ctxOpenCategories.has(key);
          const share = ((num(b.tokens, 0) / bdTotal) * 100).toFixed(1);
          expHtml += `
            <div class="bd-row">
              <div class="bd-main ${items.length ? 'clickable' : ''}" ${items.length ? `data-action="toggle-ctx-cat" data-cat="${esc(key)}"` : ''}>
                <div class="bd-left">
                  <span class="bd-dot" style="background:${getCtxColor(b, idx)}"></span>
                  <span class="truncate">${esc(b.name || t('ctx.uncategorized'))}</span>
                  ${items.length ? `<span class="muted-note">(${items.length})</span>` : ''}
                </div>
                <div class="bd-right num mono">
                  <span>${fmtTokens(b.tokens)}</span>
                  <span>${share}%</span>
                  ${items.length ? `<span>${isOpen ? '▾' : '▸'}</span>` : ''}
                </div>
              </div>
              ${
                isOpen && items.length
                  ? `<div class="bd-items">${items.slice(0, 12).map((it) => `
                      <div class="bd-item">
                        <span class="truncate" title="${esc(it.name)}">${esc(it.name)}</span>
                        <span class="num mono">${fmtTokens(it.tokens)}</span>
                      </div>`).join('')}</div>`
                  : ''
              }
            </div>
          `;
        });
        expHtml += '</div>';
      } else {
        expHtml += `<div class="muted-note">${esc(t('ctx.noBreakdown'))}</div>`;
      }

      expHtml += '</div>';
      html += expHtml;
    }

    return { badges, body: html };
  }

  // =========================================================================
  // 11. Rendering: Module 2 — Cache Diagnostics
  // =========================================================================
  function renderCacheDiagnostics(expanded) {
    if (state.sessionError) {
      return {
        badges: `<span class="pill bad">${esc(t('common.readFailed'))}</span>`,
        body: `<div class="banner error">${esc(state.sessionError)}</div>`
      };
    }
    const s = state.session;
    if (!s || !s.found || !s.cacheDiagnostics) {
      return {
        badges: `<span class="pill outline">${esc(t('cache.noDataBadge'))}</span>`,
        body: `<div class="muted-note">${esc(t('cache.noDataBody'))}</div>`
      };
    }

    const cd = s.cacheDiagnostics;
    const last = cd.lastTurn || {};
    const sess = cd.session || {};
    const isCold = Boolean(last.cold);
    const isFirstTurn = last.firstTurn !== undefined
      ? Boolean(last.firstTurn)
      : (Array.isArray(cd.turns) && cd.turns.length <= 1);
    const lastHitRatio = num(last.hitRatio, 0);
    const sessHitRatio = num(sess.hitRatio, 0);

    const statusBadge = isCold
      ? isFirstTurn
        ? `<span class="pill warn">${esc(t('cache.coldBadge'))}</span>`
        : `<span class="pill bad">${esc(t('cache.coldMissBadge'))}</span>`
      : lastHitRatio >= 0.75
        ? `<span class="pill ok num">${esc(t('cache.hitBadge', { pct: fmtPct(lastHitRatio, 0) }))}</span>`
        : `<span class="pill warn num">${esc(t('cache.hitBadge', { pct: fmtPct(lastHitRatio, 0) }))}</span>`;

    const html = `
      <div class="kpi-strip">
        <div class="kpi-tile">
          <span class="kpi-label">${esc(t('cache.lastTurn'))}</span>
          <span class="kpi-val num mono">${isCold ? 'Cold' : fmtPct(lastHitRatio, 1)}</span>
          <span class="kpi-sub num">${esc(t('cache.hitSub', { n: fmtTokens(last.cacheRead) }))}</span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">${esc(t('cache.sessionTotal'))}</span>
          <span class="kpi-val num mono">${fmtPct(sessHitRatio, 1)}</span>
          <span class="kpi-sub num">${fmtTokens(sess.totalCacheRead)} / ${fmtTokens(num(sess.totalCacheRead) + num(sess.totalUncachedIn))}</span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">${esc(t('cache.cacheSaved'))}</span>
          <span class="kpi-val ok num mono">${fmtUsd(sess.cacheSavedUsd)}</span>
          <span class="kpi-sub">${esc(t('cache.vsUncached'))}</span>
        </div>
      </div>
      ${expanded ? renderCacheExpanded(cd) : ''}
    `;

    return { badges: statusBadge, body: html };
  }

  function niceTokenCeil(v) {
    const val = Math.max(1, num(v, 1));
    const mag = 10 ** Math.floor(Math.log10(val));
    const norm = val / mag;
    const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    for (const s of steps) {
      if (norm <= s) return Math.round(s * mag);
    }
    return Math.round(10 * mag);
  }

  function formatCompactStepTick(val, prevVal) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return String(val ?? '');
    if (prevVal == null || !Number.isFinite(Number(prevVal)) || n < 100) {
      return String(n);
    }
    const prev = Math.round(Number(prevVal));
    if (Math.floor(n / 1000) !== Math.floor(prev / 1000)) {
      return String(n);
    }
    if (Math.floor(n / 100) !== Math.floor(prev / 100)) {
      return n >= 1000 ? `'${String(n % 1000).padStart(3, '0')}` : String(n);
    }
    return `'${String(n % 100).padStart(2, '0')}`;
  }

  function renderCacheExpanded(cd) {
    const turns = Array.isArray(cd.turns) ? cd.turns.slice(-40) : [];
    if (!turns.length) {
      return `<div class="card-expanded"><div class="muted-note">${esc(t('cache.noTrajectory'))}</div></div>`;
    }

    const totals = turns.map((tItem) => Math.max(0, num(tItem.cacheRead, 0)) + Math.max(0, num(tItem.uncachedIn, 0)));
    const rawMax = Math.max(1, ...totals);
    const niceMax = niceTokenCeil(rawMax);
    const avgTot = totals.reduce((a, b) => a + b, 0) / totals.length;

    const W = state.singleColWidthTier >= 2 ? 740 : state.singleColWidthTier === 1 ? 620 : 480;
    const H = 128;
    const padL = 32;
    const padR = 4;
    const padT = 8;
    const padB = 18;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const baseY = padT + plotH;
    const n = turns.length;
    const slotW = plotW / Math.max(n, 1);
    const barW = clamp(slotW * 0.62, 3, 10);
    const barRx = barW >= 6 ? 2 : 1.2;

    const yForTok = (tok) => baseY - (clamp(num(tok, 0), 0, niceMax) / niceMax) * plotH;
    const cxForIdx = (i) => padL + i * slotW + slotW / 2;

    // Average context reference line (label placed on left Y-axis to never collide with bars)
    const hasAvg = n >= 4 && avgTot > 0 && avgTot < niceMax * 0.96;
    const yAvg = hasAvg ? yForTok(avgTot) : null;
    const showAvgLbl = Boolean(hasAvg && yAvg >= padT + 10 && yAvg <= baseY - 10);
    const yMid = yForTok(niceMax / 2);
    const hideMidLbl = showAvgLbl && Math.abs(yMid - yAvg) < 11;

    // Horizontal grid lines + Y-axis labels (styled like log scatter plot)
    const yTicks = [
      { v: niceMax, label: fmtTokens(niceMax), dashed: true, showLbl: true },
      { v: niceMax / 2, label: fmtTokens(niceMax / 2), dashed: true, showLbl: !hideMidLbl },
      { v: 0, label: '0', dashed: false, showLbl: true }
    ];
    const gridSvg = yTicks
      .map((tk) => {
        const y = yForTok(tk.v);
        return `
          <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-width="1"${tk.dashed ? ' stroke-dasharray="2,2"' : ''}/>
          ${tk.showLbl ? `<text class="obs-axis-label mono" x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(tk.label)}</text>` : ''}
        `;
      })
      .join('');

    const avgLineSvg = hasAvg
      ? `
        <line x1="${padL}" y1="${yAvg.toFixed(1)}" x2="${W - padR}" y2="${yAvg.toFixed(1)}" stroke="var(--fg-muted)" stroke-width="0.9" stroke-dasharray="4,3" stroke-opacity="0.6" pointer-events="none"/>
        ${showAvgLbl ? `<text class="obs-axis-label obs-axis-avg mono" x="${padL - 4}" y="${(yAvg + 3).toFixed(1)}" text-anchor="end">${esc(fmtTokens(avgTot))}</text>` : ''}
      `
      : '';

    // Select collision-free X-axis tick indices with compact prefix elision
    const minTickPx = 30;
    const tickStep = Math.max(1, Math.ceil((n * minTickPx) / plotW));
    const lastCx = cxForIdx(n - 1);
    const labeledIndices = [];
    for (let i = 0; i < n; i++) {
      const cx = cxForIdx(i);
      const isFirst = i === 0;
      const isLast = i === n - 1;
      if (isFirst) {
        labeledIndices.push(i);
        continue;
      }
      if (isLast) {
        if (n > 1 && cx - cxForIdx(labeledIndices[labeledIndices.length - 1]) >= 18) {
          labeledIndices.push(i);
        }
        continue;
      }
      if (i % tickStep !== 0) continue;
      const prevCx = cxForIdx(labeledIndices[labeledIndices.length - 1]);
      if (cx - prevCx >= minTickPx * 0.82 && lastCx - cx >= minTickPx * 0.82) {
        labeledIndices.push(i);
      }
    }
    const tickLabelMap = new Map();
    let prevStepVal = null;
    for (const idx of labeledIndices) {
      const rawStep = turns[idx].stepIdx ?? idx + 1;
      tickLabelMap.set(idx, formatCompactStepTick(rawStep, prevStepVal));
      if (Number.isFinite(Number(rawStep))) prevStepVal = Number(rawStep);
    }

    const clipDefs = [];
    const bars = turns
      .map((tItem, i) => {
        const cr = Math.max(0, num(tItem.cacheRead, 0));
        const ui = Math.max(0, num(tItem.uncachedIn, 0));
        const tot = cr + ui;
        const cx = cxForIdx(i);
        const x = cx - barW / 2;
        const crH = (cr / niceMax) * plotH;
        const uiH = (ui / niceMax) * plotH;
        const totH = crH + uiH;
        const yCr = baseY - crH;
        const yUi = yCr - uiH;
        const yTop = baseY - totH;
        const isFirst = Boolean(tItem.firstTurn);
        const tag = tItem.cold
          ? isFirst
            ? t('cache.tipColdFirst')
            : t('cache.tipColdMiss')
          : tItem.drop
            ? t('cache.tipDrop')
            : '';
        const timeSuffix = tItem.completedAt ? ` · ${fmtTimeShort(tItem.completedAt)}` : '';
        const tipLines = [`Step #${tItem.stepIdx ?? i + 1}${tag}${timeSuffix}`];

        const metaParts = [];
        if (isFirst) {
          metaParts.push(t('cache.tipFirstTurn'));
        } else if (tItem.idleGapMs != null && Number.isFinite(Number(tItem.idleGapMs))) {
          metaParts.push(`${t('cache.tipIdleGap')}: ${fmtDurationMs(tItem.idleGapMs)}`);
        }
        if (tItem.costUsd != null && Number(tItem.costUsd) > 0) {
          metaParts.push(`${t('cache.tipCost')}: ${fmtUsd(tItem.costUsd)}`);
        }
        if (metaParts.length > 0) {
          tipLines.push(metaParts.join(' · '));
        }

        const showPrevHit =
          !isFirst &&
          tItem.prevHitRatio != null &&
          Number.isFinite(Number(tItem.prevHitRatio)) &&
          (tItem.drop || tItem.cold || Math.abs(num(tItem.hitRatio, 0) - num(tItem.prevHitRatio, 0)) >= 0.15);
        const prevHitSuffix = showPrevHit
          ? ` (${t('cache.tipPrevHit', { pct: fmtPct(tItem.prevHitRatio, 1) })})`
          : '';
        tipLines.push(`${t('cache.tipHit')}: ${fmtPct(tItem.hitRatio, 1)}${prevHitSuffix}`);

        const tokParts = [`Cache Read: ${fmtTokens(cr)}`, `Uncached: ${fmtTokens(ui)}`];
        if (num(tItem.cacheCreate, 0) > 0) {
          tokParts.push(`Write: ${fmtTokens(tItem.cacheCreate)}`);
        }
        tipLines.push(tokParts.join(' · '));

        const causes = [];
        if (tItem.modelSwitched) {
          const modelLabel = tItem.modelName || '—';
          causes.push(t('cache.tipCauseModelSwitch', { model: modelLabel }));
        }
        if (tItem.compacted) {
          causes.push(t('cache.tipCauseCompacted'));
        }
        if (causes.length > 0) {
          tipLines.push(`${t('cache.tipCause')}: ${causes.join(' · ')}`);
        }

        const tip = tipLines.join('\n');
        const clipId = `cache-bar-clip-${i}`;
        if (totH > 0) {
          clipDefs.push(
            `<clipPath id="${clipId}"><rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${totH.toFixed(1)}" rx="${barRx}" ry="${barRx}"/></clipPath>`
          );
        }

        const tickLbl = tickLabelMap.get(i);
        const xTickSvg =
          tickLbl !== undefined
            ? `
              <line x1="${cx.toFixed(1)}" y1="${baseY}" x2="${cx.toFixed(1)}" y2="${baseY + 3}" stroke="var(--fg-faint)" stroke-width="1"/>
              <text class="obs-axis-label mono" x="${cx.toFixed(1)}" y="${H - 4}" text-anchor="${i === n - 1 && n > 1 ? 'end' : i === 0 && n > 1 ? 'start' : 'middle'}">${esc(tickLbl)}</text>
            `
            : '';

        return `
          <g data-tip="${esc(tip)}" tabindex="0">
            <rect x="${(cx - slotW / 2).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent"/>
            ${
              totH > 0
                ? `<g clip-path="url(#${clipId})">
                    ${crH > 0 ? `<rect x="${x.toFixed(1)}" y="${yCr.toFixed(1)}" width="${barW.toFixed(1)}" height="${crH.toFixed(1)}" fill="var(--ch-cache)"/>` : ''}
                    ${uiH > 0 ? `<rect x="${x.toFixed(1)}" y="${yUi.toFixed(1)}" width="${barW.toFixed(1)}" height="${uiH.toFixed(1)}" fill="${tItem.cold ? 'var(--bad)' : tItem.drop ? 'var(--warn)' : 'var(--ch-uncached)'}"/>` : ''}
                   </g>`
                : ''
            }
            ${(tItem.cold || tItem.drop) && tot > 0 ? `<circle cx="${cx.toFixed(1)}" cy="${Math.max(padT + 2.5, yUi - 4).toFixed(1)}" r="2" fill="${tItem.cold ? 'var(--bad)' : 'var(--warn)'}"/>` : ''}
            ${xTickSvg}
          </g>
        `;
      })
      .join('');

    return `
      <div class="card-expanded">
        <div class="chart-caption-row">
          <span>${esc(t('cache.recentTitle', { n: turns.length }))}</span>
          <div class="legend-inline">
            <span class="legend-item"><span class="legend-swatch" style="background:var(--ch-cache)"></span>${esc(t('cache.legendCacheRead'))}</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--ch-uncached)"></span>${esc(t('cache.legendUncached'))}</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--warn)"></span>${esc(t('cache.legendDrop'))}</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--bad)"></span>${esc(t('cache.legendCold'))}</span>
          </div>
        </div>
        <div class="cache-chart-box">
          <svg class="svg-chart" viewBox="0 0 ${W} ${H}" aria-label="${esc(t('cache.chartAria'))}">
            <defs>${clipDefs.join('')}</defs>
            ${gridSvg}
            ${bars}
            ${avgLineSvg}
          </svg>
        </div>
      </div>
    `;
  }

  // =========================================================================
  // 12. Rendering: Module 3 — IO Flow
  // =========================================================================
  function renderIoFlow(expanded) {
    const isSess = state.ioScope === 'session';
    const err = isSess ? state.sessionError : state.analyticsError;
    const scopeToggle = `
      <div class="seg" data-stop-card>
        <button type="button" class="${isSess ? 'active' : ''}" data-action="set-io-scope" data-scope="session">${esc(t('io.scopeSession'))}</button>
        <button type="button" class="${!isSess ? 'active' : ''}" data-action="set-io-scope" data-scope="analytics">${esc(t('io.scopeGlobal'))}</button>
      </div>
    `;

    if (err) {
      return { badges: scopeToggle, body: `<div class="banner error">${esc(err)}</div>` };
    }

    const data = isSess ? state.session?.ioFlow : state.analytics?.ioFlow;
    if (!data || (isSess && !state.session?.found)) {
      return {
        badges: scopeToggle,
        body: `<div class="muted-note">${esc(isSess ? t('io.noSession') : t('io.noGlobal'))}</div>`
      };
    }

    const uncached = num(data.uncachedIn, 0);
    const cacheRead = num(data.cacheRead, 0);
    const cacheCreate = num(data.cacheCreate, 0);
    const thinking = num(data.thinkingOut, 0);
    const visible = num(data.visibleOut, 0);
    const totalOut = num(data.totalOut, thinking + visible);
    const total = num(data.totalTokens, uncached + cacheRead + cacheCreate + totalOut);

    const denom = Math.max(1, uncached + cacheRead + thinking + visible);
    const pU = (uncached / denom) * 100;
    const pC = (cacheRead / denom) * 100;
    const pT = (thinking / denom) * 100;
    const pV = (visible / denom) * 100;

    let rateHtml = '';
    if (isSess) {
      const durHr = num(state.session?.liveContext?.sessionDurationMs, 0) / 3600000;
      const burnStr = durHr > 0.01 ? `${fmtTokens(total / durHr)} tok/hr` : '';
      rateHtml = `<span class="io-rate num mono">${burnStr ? `${burnStr} · ` : ''}${fmtUsd(data.costUsd)}</span>`;
    } else {
      rateHtml = `<span class="io-rate num mono">${fmtTokens(data.burnTokensPerHr)} tok/hr · ${fmtUsd(data.burnUsdPerHr)}/hr</span>`;
    }

    let html = `
      <div class="io-headline">
        <span class="io-big num mono">${fmtTokens(total)} <span class="muted-note" style="font-size:12px;font-weight:400">tokens</span></span>
        ${rateHtml}
      </div>
      <div class="ratio-bar" aria-label="${esc(t('io.barAria'))}">
        ${uncached > 0 ? `<div class="ratio-seg" style="width:${pU.toFixed(2)}%;background:var(--ch-uncached)" data-tip="${esc(`Uncached In: ${fmtTokens(uncached)} (${pU.toFixed(1)}%)`)}"></div>` : ''}
        ${cacheRead > 0 ? `<div class="ratio-seg" style="width:${pC.toFixed(2)}%;background:var(--ch-cache)" data-tip="${esc(`Cache Read: ${fmtTokens(cacheRead)} (${pC.toFixed(1)}%)`)}"></div>` : ''}
        ${thinking > 0 ? `<div class="ratio-seg" style="width:${pT.toFixed(2)}%;background:var(--ch-think)" data-tip="${esc(`Thinking Out: ${fmtTokens(thinking)} (${pT.toFixed(1)}%)`)}"></div>` : ''}
        ${visible > 0 ? `<div class="ratio-seg" style="width:${pV.toFixed(2)}%;background:var(--ch-visible)" data-tip="${esc(`Visible Out: ${fmtTokens(visible)} (${pV.toFixed(1)}%)`)}"></div>` : ''}
      </div>
      <div class="legend-inline num">
        <span class="legend-item"><span class="legend-swatch" style="background:var(--ch-uncached)"></span>${esc(t('io.uncachedShort'))} ${fmtTokens(uncached)}</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--ch-cache)"></span>${esc(t('io.cacheReadShort'))} ${fmtTokens(cacheRead)}</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--ch-think)"></span>${esc(t('io.thinkingShort'))} ${fmtTokens(thinking)}</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--ch-visible)"></span>${esc(t('io.visibleShort'))} ${fmtTokens(visible)}</span>
      </div>
    `;

    if (expanded) {
      html += `
        <div class="card-expanded">
          <div class="metric-grid-5">
            <div class="metric-row">
              <span class="metric-key"><span class="legend-swatch" style="background:var(--ch-uncached)"></span>${esc(t('io.uncachedFull'))}</span>
              <span class="metric-val num mono">${uncached.toLocaleString()}</span>
            </div>
            <div class="metric-row">
              <span class="metric-key"><span class="legend-swatch" style="background:var(--ch-cache)"></span>${esc(t('io.cacheReadFull'))}</span>
              <span class="metric-val num mono">${cacheRead.toLocaleString()}${cacheCreate > 0 ? ` <span class="muted-note">${esc(t('io.cacheWriteNote', { n: fmtTokens(cacheCreate) }))}</span>` : ''}</span>
            </div>
            <div class="metric-row">
              <span class="metric-key"><span class="legend-swatch" style="background:var(--ch-think)"></span>${esc(t('io.thinkingFull'))}</span>
              <span class="metric-val num mono">${thinking.toLocaleString()}</span>
            </div>
            <div class="metric-row">
              <span class="metric-key"><span class="legend-swatch" style="background:var(--ch-visible)"></span>${esc(t('io.visibleFull'))}</span>
              <span class="metric-val num mono">${visible.toLocaleString()} / ${totalOut.toLocaleString()}</span>
            </div>
            <div class="metric-row">
              <span class="metric-key">${esc(t('io.latencyRow'))}</span>
              <span class="metric-val num mono">${fmtDurationMs(data.avgTtftMs)} / ${fmtDurationMs(data.avgGenMs)}</span>
            </div>
          </div>
          ${
            num(data.longContextTurns, 0) > 0 || num(data.unpricedTurns, 0) > 0
              ? `<div class="chart-caption-row">
                  ${num(data.longContextTurns, 0) > 0 ? `<span class="pill warn num">${esc(t('io.longCtxPill', { n: data.longContextTurns }))}</span>` : ''}
                  ${num(data.unpricedTurns, 0) > 0 ? `<span class="pill outline num">${esc(t('io.unpricedPill', { n: data.unpricedTurns }))}</span>` : ''}
                 </div>`
              : ''
          }
        </div>
      `;
    }

    return { badges: scopeToggle, body: html };
  }

  // =========================================================================
  // 13. Rendering: Module 4 — Model Cost & Workspaces
  // =========================================================================
  // Keep the native popover outside the periodically replaced cards.
  const report = document.createElement('div');
  let reportOpen = false;
  report.id = 'report-export';
  report.popover = 'auto';
  report.setAttribute('role', 'dialog');
  document.body.appendChild(report);

  let savedReport = null;
  function positionReportPopover() {
    if (!reportOpen) return;
    const rect = document.getElementById('report-trigger')?.getBoundingClientRect();
    if (!rect || rect.bottom < 0 || rect.top > window.innerHeight) {
      report.hidePopover();
      return;
    }
    const below = window.innerHeight - rect.bottom - 13;
    const above = rect.top - 13;
    const up = report.offsetHeight > below && above > below;
    const width = report.offsetWidth || Math.min(296, window.innerWidth - 24);
    report.style.right = `${clamp(window.innerWidth - rect.right, 8, Math.max(8, window.innerWidth - width - 8))}px`;
    const top = up ? rect.top - 5 - report.offsetHeight : rect.bottom + 5;
    report.style.top = `${clamp(top, 8, Math.max(8, window.innerHeight - report.offsetHeight - 8))}px`;
  }

  const reportObserver = window.ResizeObserver && new window.ResizeObserver(positionReportPopover);
  const grid = document.getElementById('modules-grid');
  const gridObserver = grid && window.MutationObserver && new window.MutationObserver(positionReportPopover);
  report.addEventListener('toggle', positionReportPopover);
  report.addEventListener('beforetoggle', (event) => {
    reportOpen = event.newState === 'open';
    document.getElementById('report-trigger')?.setAttribute('aria-expanded', String(reportOpen));
    savedReport = null;
    if (!reportOpen) {
      window.removeEventListener('scroll', positionReportPopover, true);
      window.removeEventListener('resize', positionReportPopover);
      reportObserver?.disconnect();
      gridObserver?.disconnect();
      return;
    }
    window.addEventListener('scroll', positionReportPopover, { capture: true, passive: true });
    window.addEventListener('resize', positionReportPopover);
    reportObserver?.observe(report);
    gridObserver?.observe(grid, { childList: true });
    report.setAttribute('aria-label', t('report.export'));
    const group = state.modelView === 'workspaces' ? 'workspaceAlias' : 'model';
    const select = (key, options, selected) => `
      <label>${esc(t('report.' + key))}
        <span class="select"><select name="${key}">
          ${options.map((value) => `<option value="${value}" ${value === selected ? 'selected' : ''}>${esc(t('report.' + value))}</option>`).join('')}
        </select></span>
      </label>`;
    report.innerHTML = `
      <div class="report-options">
        ${select('format', ['md', 'csv', 'json'], 'md')}
        ${select('groupBy', ['model', 'day', 'pool', 'workspaceAlias', 'accountAlias'], group)}
      </div>
      <label class="report-redact"><input type="checkbox" name="redact" checked>${esc(t('report.redact'))}</label>
      <div class="report-actions">
        <button type="button" class="btn-sm" data-report="copy">${esc(t('report.copy'))}</button>
        <button type="button" class="btn-sm primary" data-report="download">${esc(t('report.download'))}</button>
      </div>
      <div class="report-saved" hidden>
        <div class="report-path mono"></div>
        <div class="report-actions">
          ${['open', 'saveAs', 'copyPath', 'browser'].map((key) =>
            `<button type="button" class="btn-xs" data-report="${key}">${esc(t('report.' + key))}</button>`).join('')}
        </div>
        <div class="report-target" hidden>
          <input name="targetPath" aria-label="${esc(t('report.target'))}" placeholder="${esc(t('report.target'))}">
          <button type="button" class="btn-xs" data-report="savePath">${esc(t('report.savePath'))}</button>
        </div>
      </div>
      <div class="muted-note" role="status"></div>`;
  });

  report.addEventListener('click', async (event) => {
    const action = event.target.closest('[data-report]')?.dataset.report;
    if (!action) return;
    const status = report.querySelector('[role="status"]');
    const controls = report.querySelectorAll('button, select, input');
    const sources = ['desktop', 'cli'].filter((key) => state.config.sources[key]);
    const format = report.querySelector('[name="format"]').value;
    const params = new URLSearchParams({
      format,
      groupBy: report.querySelector('[name="groupBy"]').value,
      redact: report.querySelector('[name="redact"]').checked ? '1' : '0',
      range: state.rangeKey,
      accountId: state.accountId || 'all',
      deviceScope: state.deviceScope || 'local_only',
      sources: sources.join(','),
    });
    if (state.workspaceFilter) params.set('workspace', state.workspaceFilter);
    if (state.rangeKey === 'custom') {
      params.set('from', state.customFrom);
      params.set('to', state.customTo);
    }
    controls.forEach((el) => { el.disabled = true; });
    status.textContent = t('report.loading');
    status.classList.remove('bad');
    positionReportPopover();
    try {
      const apiRequest = ctx.apiRequest || M.apiClient.createApiClient().apiRequest;
      async function request(path, body) {
        const res = await apiRequest(path, body ? {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        } : { method: 'GET' });
        if (!res.ok) {
          const { error } = await res.json();
          if (error === 'A workspace filter requires local_only scope') throw new Error(t('report.localOnly'));
          throw new Error(error || t('common.readFailed'));
        }
        return body ? res.json() : res;
      }

      const generating = action === 'download' || action === 'copy';
      if (generating && !sources.length) throw new Error(t('header.sourcesNone'));
      if (action === 'download' && !state.runtime?.readOnly) {
        const saved = await request('/api/report/export', Object.fromEntries(params));
        if (status !== report.querySelector('[role="status"]') || !reportOpen) return;
        savedReport = saved;
        report.querySelector('[name="targetPath"]').value = '';
        report.querySelector('.report-path').textContent = saved.filePath;
        report.querySelector('.report-saved').hidden = false;
        report.querySelector('.report-target').hidden = true;
        status.textContent = t('report.saved');
      } else if (action === 'copyPath' || action === 'copy') {
        const text = action === 'copyPath' ? savedReport.filePath : await (await request('/api/report?' + params)).text();
        if (!await M.format.copyTextToClipboard(text)) throw new Error(t('common.copyFailed'));
        status.textContent = t('common.copied');
      } else if (action === 'browser' || action === 'download') {
        const name = generating ? `agy-lens-report.${format}` : savedReport.fileName;
        const res = await request(generating ? '/api/report?' + params
          : '/api/sync/exports/download?fileName=' + encodeURIComponent(name));
        if (!M.format.downloadTextBlob(name, await res.text(), res.headers.get('content-type'))) {
          throw new Error(t('report.downloadFailed'));
        }
        status.textContent = t(state.runtime?.readOnly || window.self !== window.top ? 'report.browserHint' : 'report.downloaded');
      } else {
        const { fileName } = savedReport;
        const input = report.querySelector('[name="targetPath"]');
        const targetPath = input.value.trim();
        if (action === 'savePath' && !targetPath) throw new Error(t('report.target'));
        const res = action === 'open'
          ? await request('/api/sync/exports/open', { fileName })
          : await request('/api/sync/exports/save-as', {
              sourceFileName: fileName, ...(action === 'savePath' ? { targetPath } : { suggestedName: fileName }),
            });
        if (res.cancelled) {
          status.textContent = t('report.cancelled');
        } else if (res.headless) {
          input.value = res.suggestedPath || input.value;
          report.querySelector('.report-target').hidden = false;
          status.textContent = t('report.headless');
        } else if (action === 'open') {
          status.textContent = '';
        } else {
          report.querySelector('.report-target').hidden = true;
          status.textContent = t('report.savedAs', { path: res.filePath });
        }
      }
    } catch (err) {
      status.classList.add('bad');
      status.textContent = err.message || t('common.readFailed');
    } finally {
      controls.forEach((el) => { el.disabled = false; });
      positionReportPopover();
    }
  });

  function renderWorkspaceRows(workspaces) {
    const key = state.workspaceSort === 'tokens' ? 'totalTokens' : state.workspaceSort === 'turns' ? 'turns' : 'costUsd';
    workspaces.sort((a, b) => num(b[key]) - num(a[key]) || num(b.costUsd) - num(a.costUsd));
    // Remote rollups contribute to the headline total but have no workspace.
    const total = workspaces.reduce((sum, w) => sum + num(w.costUsd), 0);
    return workspaces.map((w) => {
      const path = w.workspace;
      const known = path && path !== '(unknown)';
      const selected = path === state.workspaceFilter;
      const share = fmtPct(total > 0 ? num(w.costUsd) / total : 0);
      const attrs = known
        ? `data-action="toggle-workspace" data-workspace="${esc(path)}" aria-pressed="${selected}" title="${esc(t(selected ? 'cost.wsClear' : 'cost.wsFilter'))} · ${esc(path)}"`
        : 'disabled';
      return `
        <button type="button" class="model-item workspace-item" ${attrs}>
          <span class="model-item-top">
            <span class="model-item-name"><span class="workspace-name truncate">${esc(baseName(path))}</span></span>
            <span class="workspace-share num">${share}</span>
            <span class="model-item-cost num mono">${fmtUsd(w.costUsd)}</span>
          </span>
          <span class="workspace-track" aria-hidden="true"><span style="width:${share}"></span></span>
          <span class="model-item-sub num">
            <span>${esc(t('cost.wsSub', { turns: num(w.turns), tok: fmtTokens(w.totalTokens) }))}</span>
            ${known ? `<span class="truncate">${esc(workspaceParent(path))}</span>` : ''}
          </span>
        </button>
      `;
    }).join('');
  }

  function renderModelCost(expanded) {
    const badges = `<span class="pill outline">${esc(t('cost.badge'))}</span>
      <button type="button" class="btn-xs" id="report-trigger" data-stop-card
        popovertarget="report-export" aria-haspopup="dialog" aria-expanded="${reportOpen}">${esc(t('report.export'))}</button>`;
    if (state.analyticsError) {
      return {
        badges: `<span class="pill bad">${esc(t('common.readFailed'))}</span>`,
        body: `<div class="banner error">${esc(state.analyticsError)}</div>`
      };
    }

    const mc = state.analytics?.modelCost;
    if (!mc) {
      return {
        badges,
        body: `<div class="muted-note">${esc(t('cost.noData'))}</div>`
      };
    }

    const models = Array.isArray(mc.models) ? [...mc.models] : [];
    const workspaces = Array.isArray(mc.workspaces) ? [...mc.workspaces] : [];
    const topSessions = Array.isArray(mc.topSessions) ? [...mc.topSessions] : [];
    const totalUsd = num(mc.totalCostUsd, 0);
    const savedUsd = num(mc.cacheSavedUsd, 0);

    let html = `
      <div class="cost-headline-row">
        <span class="cost-big num mono">${fmtUsd(totalUsd)}</span>
        <div class="legend-inline">
          <span class="pill ok num">${esc(t('cost.savedPill', { usd: fmtUsd(savedUsd) }))}</span>
          ${num(mc.longContextTurns, 0) > 0 ? `<span class="pill warn num">${esc(t('cost.longCtxPill', { n: mc.longContextTurns }))}</span>` : ''}
          ${num(mc.unpricedTurns, 0) > 0 ? `<span class="pill outline num">${esc(t('cost.unpricedPill', { n: mc.unpricedTurns }))}</span>` : ''}
        </div>
      </div>
      ${models.length ? '' : `<div class="muted-note">${esc(t('cost.emptyRange'))}</div>`}
    `;

    if (expanded && (models.length || workspaces.length || topSessions.length)) {
      const sortKey = state.modelSort;
      models.sort((a, b) => {
        if (sortKey === 'turns') return num(b.turns, 0) - num(a.turns, 0);
        if (sortKey === 'tokens') {
          const ta = num(a.uncachedIn) + num(a.cacheRead) + num(a.totalOut);
          const tb = num(b.uncachedIn) + num(b.cacheRead) + num(b.totalOut);
          return tb - ta;
        }
        if (sortKey === 'cache') return num(b.cacheHitRatio, 0) - num(a.cacheHitRatio, 0);
        return num(b.costUsd, 0) - num(a.costUsd, 0);
      });

      topSessions.sort((a, b) => {
        if (sortKey === 'turns') return num(b.turns, 0) - num(a.turns, 0) || num(b.costUsd, 0) - num(a.costUsd, 0);
        if (sortKey === 'tokens') return num(b.totalTokens, 0) - num(a.totalTokens, 0) || num(b.costUsd, 0) - num(a.costUsd, 0);
        if (sortKey === 'cache') return num(b.cacheHitRatio, 0) - num(a.cacheHitRatio, 0) || num(b.turns, 0) - num(a.turns, 0);
        return num(b.costUsd, 0) - num(a.costUsd, 0) || num(b.turns, 0) - num(a.turns, 0);
      });
      const visibleSessions = topSessions.slice(0, 20);

      html += `
        <div class="card-expanded">
          <div class="toolbar-inline">
            <div class="seg">
              <button type="button" class="${state.modelView === 'models' ? 'active' : ''}" data-action="set-model-view" data-view="models">${esc(t('cost.byModel', { n: models.length }))}</button>
              <button type="button" class="${state.modelView === 'sessions' ? 'active' : ''}" data-action="set-model-view" data-view="sessions">${esc(t('cost.bySession', { n: visibleSessions.length }))}</button>
              <button type="button" class="${state.modelView === 'workspaces' ? 'active' : ''}" data-action="set-model-view" data-view="workspaces">${esc(t('cost.byWorkspace', { n: workspaces.length }))}</button>
            </div>
            ${
              state.modelView !== 'workspaces'
                ? `<div class="sort-pills">
                    <button type="button" class="sort-btn ${sortKey === 'cost' ? 'active' : ''}" data-action="set-model-sort" data-sort="cost">${esc(t('cost.sortCost'))}</button>
                    <button type="button" class="sort-btn ${sortKey === 'tokens' ? 'active' : ''}" data-action="set-model-sort" data-sort="tokens">${esc(t('cost.sortTokens'))}</button>
                    <button type="button" class="sort-btn ${sortKey === 'turns' ? 'active' : ''}" data-action="set-model-sort" data-sort="turns">${esc(t('cost.sortTurns'))}</button>
                    <button type="button" class="sort-btn ${sortKey === 'cache' ? 'active' : ''}" data-action="set-model-sort" data-sort="cache">${esc(t('cost.sortCache'))}</button>
                   </div>`
                : `<div class="seg">
                    ${[['cost', 'cost.wsCost'], ['turns', 'cost.sortTurns'], ['tokens', 'cost.sortTokens']].map(([sort, label]) => {
                      const active = state.workspaceSort === sort;
                      return `<button type="button" class="${active ? 'active' : ''}" data-action="set-workspace-sort" data-sort="${sort}" aria-pressed="${active}">${esc(t(label))}</button>`;
                    }).join('')}
                   </div>`
            }
          </div>
          <div class="model-list">
            ${
              state.modelView === 'models'
                ? (() => {
                    const pricingById = new Map(
                      (state.pricing.data?.models || []).map((pm) => [pm.canonicalId, pm])
                    );
                    return models.map((m) => {
                      const totTok = num(m.uncachedIn) + num(m.cacheRead) + num(m.totalOut);
                      const isUnpriced = m.pricingSource === 'unpriced';
                      const pricingInfo = pricingById.get(m.canonicalId);
                      const promoLabel = m.promoLabel || pricingInfo?.promoLabel || '';
                      const showRawId = Boolean((m.inheritedFrom || isUnpriced) && m.displayName && m.displayName !== m.canonicalId);
                      return `
                        <div class="model-item">
                          <div class="model-item-top">
                            <div class="model-item-name">
                              <span class="truncate" title="${esc(m.canonicalId)}">${esc(m.displayName || m.canonicalId)}</span>
                              ${showRawId ? `<span class="pill xs outline mono model-raw-id" title="${esc(m.canonicalId)}">${esc(m.canonicalId)}</span>` : ''}
                              ${m.longContextTurns > 0 ? '<span class="pill warn">&gt;200k</span>' : ''}
                              ${promoLabel ? `<span class="pill warn promo-pill" data-tip="${esc(formatPromoLabel(promoLabel))}">${esc(t('settings.promoBadge'))}</span>` : ''}
                            </div>
                            <span class="model-item-cost num mono">${isUnpriced ? `<span class="pill warn">${esc(t('pricingSrc.unpriced'))}</span>` : fmtUsd(m.costUsd)}</span>
                          </div>
                          <div class="model-item-sub num">
                            <span>${esc(t('cost.modelSub', { turns: num(m.turns), tok: fmtTokens(totTok), cache: fmtPct(m.cacheHitRatio, 0) }))}</span>
                            ${m.inheritedFrom
                              ? `<span class="pill outline pricing-inherited" data-tip="${esc(t('pricingSrc.inheritedTip', { target: m.inheritedFrom }))}">${esc(t('pricingSrc.inherited'))}</span>`
                              : `<span class="pill outline">${esc(pricingSourceLabel(m.pricingSource))}</span>`}
                          </div>
                        </div>
                      `;
                    }).join('');
                  })()
                : state.modelView === 'sessions'
                  ? visibleSessions.map((ss) => {
                      const label = ss.title || (ss.workspace ? baseName(ss.workspace) : '') || String(ss.conversationId || '').slice(0, 8);
                      const srcTag = ss.source === 'desktop' ? 'IDE' : 'CLI';
                      const modelTag = ss.primaryModel ? shortModelName(ss.primaryModel) : '';
                      return `
                        <button type="button" class="model-item session-clickable" data-action="inspect-session" data-conv-id="${esc(ss.conversationId)}">
                          <div class="model-item-top">
                            <div class="model-item-name">
                              <span class="pill xs outline" style="flex:none">${srcTag}</span>
                              <span class="truncate" title="${esc(label)}">${esc(label)}</span>
                            </div>
                            <span class="model-item-cost num mono">${fmtUsd(ss.costUsd)}</span>
                          </div>
                          <div class="model-item-sub num">
                            <span>${esc(t('cost.sessionSub', { turns: num(ss.turns), peak: fmtTokens(ss.peakContextTokens), cache: fmtPct(ss.cacheHitRatio, 0) }))}${modelTag ? ` · ${esc(modelTag)}` : ''}</span>
                            <span class="session-inspect-hint">${ss.lastTs ? `${fmtRelTime(ss.lastTs)} · ` : ''}${esc(t('cost.inspectSession'))}</span>
                          </div>
                        </button>
                      `;
                    }).join('')
                  : renderWorkspaceRows(workspaces)
            }
          </div>
        </div>
      `;
    }

    for (const kind of ['autoMerged', 'unpriced']) {
      for (const notice of mc.pricingNotices?.[kind] || []) {
        const merged = kind === 'autoMerged';
        const label = t(merged ? 'cost.mergedNotice' : 'cost.unpricedNotice', {
          model: notice.canonicalId, target: notice.targetCanonicalId,
        });
        html += `<div class="pricing-notice${merged ? '' : ' warn'}">
          <span>${esc(label)}</span>
          ${state.runtime?.readOnly ? '' : `<button type="button" class="btn-xs" data-action="open-model-pricing"
            data-id="${esc(notice.canonicalId)}">${esc(t(merged ? 'cost.customPrice' : 'cost.setPrice'))}</button>`}
        </div>`;
      }
    }

    return {
      badges,
      body: html
    };
  }

  // =========================================================================
  // 14. Rendering: Module 5 — Calendar Trends & Day Drill-down (1:1 .hm-svg)
  // =========================================================================
  function pickCalVal(rec, metric) {
    if (!rec) return 0;
    if (metric === 'tokens') return num(rec.totalTokens, 0);
    if (metric === 'turns') return num(rec.turns, 0);
    return num(rec.costUsd, 0);
  }

  function fmtCalVal(v, metric, { compact = false, isAvg = false } = {}) {
    const val = num(v, 0);
    if (metric === 'tokens') return fmtTokens(val);
    if (metric === 'turns') {
      if (compact && val >= 10000) return `${(val / 1000).toFixed(1)}k`;
      if (isAvg && val > 0 && val < 10) return `${val.toFixed(1)}${t('cal.turnsUnit')}`;
      return `${Math.round(val).toLocaleString()}${t('cal.turnsUnit')}`;
    }
    if (compact && val >= 1000) return `$${(val / 1000).toFixed(2)}k`;
    return fmtUsd(val);
  }

  function renderCalendarTrends(expanded) {
    if (state.analyticsError) {
      return {
        badges: `<span class="pill bad">${esc(t('common.readFailed'))}</span>`,
        body: `<div class="banner error">${esc(state.analyticsError)}</div>`
      };
    }
    const ct = state.analytics?.calendarTrends;
    if (!ct) {
      return {
        badges: `<span class="pill outline">${esc(t('cal.badge'))}</span>`,
        body: `<div class="muted-note">${esc(t('cal.noData'))}</div>`
      };
    }

    const metric = ['cost', 'tokens', 'turns'].includes(state.calMetric) ? state.calMetric : 'cost';
    const scope = ['today', 'week', '30d', 'all'].includes(state.calScope) ? state.calScope : 'today';
    const streak = num(ct.streakDays, 0);
    const daysArr = Array.isArray(ct.days) ? ct.days : [];
    const dayMap = new Map(daysArr.map((d) => [d.date, d]));

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dateKeyBack = (daysBack) => {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysBack);
      return fmtLocalDateStr(d);
    };
    const sumSpan = (fromBack, toBack) => {
      let val = 0;
      let activeDays = 0;
      for (let i = fromBack; i >= toBack; i--) {
        const rec = dayMap.get(dateKeyBack(i));
        if (rec) {
          val += pickCalVal(rec, metric);
          if (num(rec.turns, 0) > 0) activeDays++;
        }
      }
      return { val, activeDays };
    };

    const todayRec = dayMap.get(dateKeyBack(0));
    const todayVal = pickCalVal(todayRec, metric);
    const prev7 = sumSpan(7, 1);
    const avg7 = prev7.val / 7;

    // Calendar week: Monday (0) .. Sunday (6)
    const monOffset = (today.getDay() + 6) % 7;
    const weekElapsed = monOffset + 1;
    const curWeek = sumSpan(monOffset, 0);
    const prevWeekSame = sumSpan(monOffset + 7, 7);

    const cur30 = sumSpan(29, 0);
    const prev30 = sumSpan(59, 30);

    let allVal = 0;
    let allActiveDays = 0;
    let firstActiveDate = '';
    for (const d of daysArr) {
      allVal += pickCalVal(d, metric);
      if (num(d.turns, 0) > 0) {
        allActiveDays++;
        if (!firstActiveDate || d.date < firstActiveDate) firstActiveDate = d.date;
      }
    }

    const fmtDeltaPill = (curV, baseV, labelKey, emptyKey) => {
      if (baseV <= 0) {
        return emptyKey ? `<span class="muted-note" style="font-size:10.5px">${esc(t(emptyKey))}</span>` : '';
      }
      const pct = ((curV - baseV) / baseV) * 100;
      const cls = pct > 15 ? 'warn' : pct < 0 ? 'ok' : 'outline';
      const deltaStr = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
      return `<span class="pill num ${cls}">${esc(t(labelKey, { delta: deltaStr }))}</span>`;
    };

    let scopeLabel = t('cal.scopeToday');
    let scopeNote = dateKeyBack(0).slice(5);
    let heroVal = todayVal;
    let subText = `${t('cal.avg7dShort')} ${fmtCalVal(avg7, metric, { isAvg: true })}`;
    let metaHtml = fmtDeltaPill(todayVal, avg7, 'cal.vs7d', 'cal.no7dBase');
    let sparkHighlightCount = 1;

    if (scope === 'week') {
      scopeLabel = t('cal.scopeWeek');
      scopeNote = t('cal.activeOf', { a: curWeek.activeDays, total: weekElapsed });
      heroVal = curWeek.val;
      subText = `${t('cal.dailyAvgShort')} ${fmtCalVal(curWeek.val / weekElapsed, metric, { isAvg: true })}`;
      metaHtml = fmtDeltaPill(
        curWeek.val,
        prevWeekSame.val,
        weekElapsed === 7 ? 'cal.vsPrevWeek' : 'cal.vsPrevWeekSame',
        'cal.noWeekBase'
      );
      sparkHighlightCount = weekElapsed;
    } else if (scope === '30d') {
      scopeLabel = t('cal.scope30d');
      scopeNote = t('cal.activeOf', { a: cur30.activeDays, total: 30 });
      heroVal = cur30.val;
      subText = `${t('cal.dailyAvgShort')} ${fmtCalVal(cur30.val / 30, metric, { isAvg: true })}`;
      metaHtml = fmtDeltaPill(cur30.val, prev30.val, 'cal.vsPrev30d', 'cal.no30dBase');
      sparkHighlightCount = 14;
    } else if (scope === 'all') {
      scopeLabel = t('cal.scopeAll');
      scopeNote = firstActiveDate ? t('cal.sinceDays', { date: firstActiveDate, n: allActiveDays }) : t('cal.noActiveDays');
      heroVal = allVal;
      subText =
        allActiveDays > 0
          ? `${t('cal.activeAvgShort')} ${fmtCalVal(allVal / allActiveDays, metric, { isAvg: true })}`
          : '';
      metaHtml = '';
      sparkHighlightCount = 14;
    }

    const sparkDays = [];
    for (let i = 13; i >= 0; i--) {
      const key = dateKeyBack(i);
      sparkDays.push(dayMap.get(key) || { date: key, costUsd: 0, totalTokens: 0, turns: 0 });
    }
    const maxSpark = Math.max(0.001, ...sparkDays.map((d) => pickCalVal(d, metric)));
    const sparkSvg = `
      <svg class="cal-spark svg-chart" viewBox="0 0 132 30" aria-label="${esc(t('cal.sparkAria'))}">
        ${sparkDays
          .map((d, idx) => {
            const val = pickCalVal(d, metric);
            const h = val > 0 ? Math.max(2.5, (val / maxSpark) * 26) : 1.5;
            const x = idx * 9.5 + 1;
            const y = 28 - h;
            const inScope = idx >= 14 - sparkHighlightCount;
            const fill =
              val <= 0
                ? 'var(--hm-0)'
                : inScope
                  ? 'var(--ch-cache)'
                  : 'color-mix(in srgb, var(--ch-cache) 38%, transparent)';
            const tip = `${d.date}\n${t('cal.tipCost')}: ${fmtUsd(d.costUsd)}\nTokens: ${fmtTokens(d.totalTokens)}\n${t('cal.tipTurns')}: ${num(d.turns)}`;
            return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="6.5" height="${h.toFixed(1)}" rx="1.5" fill="${fill}" data-tip="${esc(tip)}"/>`;
          })
          .join('')}
      </svg>
    `;

    const metricToggleHtml = `
      <div class="seg cal-metric-seg" data-stop-card>
        <button type="button" class="${metric === 'cost' ? 'active' : ''}" data-action="set-cal-metric" data-metric="cost" data-stop-card>${esc(t('cal.metricCostShort'))}</button>
        <button type="button" class="${metric === 'tokens' ? 'active' : ''}" data-action="set-cal-metric" data-metric="tokens" data-stop-card>${esc(t('cal.metricTokensShort'))}</button>
        <button type="button" class="${metric === 'turns' ? 'active' : ''}" data-action="set-cal-metric" data-metric="turns" data-stop-card>${esc(t('cal.metricTurnsShort'))}</button>
      </div>
    `;

    const horizons = [
      { key: 'today', label: t('cal.scopeToday'), val: todayVal },
      { key: 'week', label: t('cal.scopeWeek'), val: curWeek.val },
      { key: '30d', label: t('cal.scope30d'), val: cur30.val },
      { key: 'all', label: t('cal.scopeAll'), val: allVal },
    ];
    const horizonStripHtml = `
      <div class="cal-horizon-strip" data-stop-card>
        ${horizons
          .map((h) => {
            const active = scope === h.key;
            const fullStr = fmtCalVal(h.val, metric);
            const compactStr = fmtCalVal(h.val, metric, { compact: true });
            return `<button type="button" class="cal-horizon-tile${active ? ' active' : ''}" data-action="set-cal-scope" data-scope="${h.key}" data-stop-card aria-pressed="${active}" title="${esc(`${h.label}: ${fullStr}`)}">
              <span class="cal-horizon-k truncate">${esc(h.label)}</span>
              <span class="cal-horizon-v num">${esc(compactStr)}</span>
            </button>`;
          })
          .join('')}
      </div>
    `;

    let html = `
      <div class="cal-top-bar">
        <div class="cal-scope-title truncate">
          <span>${esc(scopeLabel)}</span>
          ${scopeNote ? `<span class="cal-scope-note num truncate">· ${esc(scopeNote)}</span>` : ''}
        </div>
        ${metricToggleHtml}
      </div>
      <div class="cal-compact-row">
        <div class="cal-stats">
          <div class="cal-hero-line num">
            <span class="cal-hero-val">${esc(fmtCalVal(heroVal, metric))}</span>
            ${subText ? `<span class="cal-hero-sub">${esc(subText)}</span>` : ''}
          </div>
          ${metaHtml ? `<div class="cal-delta-row">${metaHtml}</div>` : ''}
        </div>
        ${sparkSvg}
      </div>
      ${horizonStripHtml}
    `;

    if (expanded) {
      html += renderCalendarExpanded(dayMap);
    }

    return {
      badges: `<span class="pill ${streak > 0 ? 'ok' : 'outline'} num">${esc(t('cal.streak', { n: streak }))}</span>`,
      body: html
    };
  }

  function renderCalendarExpanded(dayMap) {
    const metric = ['cost', 'tokens', 'turns'].includes(state.calMetric) ? state.calMetric : 'cost';
    // 1:1 fixed-pixel crisp heatmap (11px cells, 3px gap, 10px labels)
    const cellSz = 11;
    const gap = 3;
    const leftPad = getLang() === 'en' ? 24 : 18;
    const topPad = 16;
    const numCols =
      !state.twoColActive && state.singleColCardInnerW > 0
        ? Math.max(16, Math.min(52, Math.floor((state.singleColCardInnerW - leftPad - 2 + gap) / (cellSz + gap))))
        : state.twoColActive
          ? 24
          : 16;
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const todayDow = (today.getDay() + 6) % 7;
    const startDate = new Date(today);
    startDate.setDate(today.getDate() - (numCols * 7 - 1 - (6 - todayDow)));

    const cells = [];
    const vals = [];
    for (let i = 0; i < numCols * 7; i++) {
      const d = new Date(startDate);
      d.setDate(startDate.getDate() + i);
      const isFuture = d > today;
      const dateStr = fmtLocalDateStr(d);
      const rec = dayMap.get(dateStr) || { date: dateStr, turns: 0, totalTokens: 0, costUsd: 0 };
      const val =
        metric === 'tokens'
          ? num(rec.totalTokens, 0)
          : metric === 'turns'
            ? num(rec.turns, 0)
            : num(rec.costUsd, 0);
      if (!isFuture && val > 0) vals.push(val);
      cells.push({
        col: Math.floor(i / 7),
        row: i % 7,
        date: dateStr,
        isFuture,
        rec,
        val
      });
    }

    vals.sort((a, b) => a - b);
    const q1 = vals[Math.floor(vals.length * 0.25)] || 0;
    const q2 = vals[Math.floor(vals.length * 0.5)] || 0;
    const q3 = vals[Math.floor(vals.length * 0.75)] || 0;

    function levelColor(v) {
      if (v <= 0) return 'var(--hm-0)';
      if (v <= q1) return 'var(--hm-1)';
      if (v <= q2) return 'var(--hm-2)';
      if (v <= q3) return 'var(--hm-3)';
      return 'var(--hm-4)';
    }

    const svgW = leftPad + numCols * (cellSz + gap) - gap + 2;
    const svgH = topPad + 7 * (cellSz + gap) - gap + 2;

    const dayLabels = [
      { row: 0, text: t('cal.dayLabels.mon') },
      { row: 2, text: t('cal.dayLabels.wed') },
      { row: 4, text: t('cal.dayLabels.fri') }
    ];

    const selectedDate = state.selectedDay?.date || '';
    let monthMarks = '';
    let prevMonth = -1;
    let lastMonthX = -999;
    for (let c = 0; c < numCols; c++) {
      const cell = cells[c * 7];
      const dt = new Date(cell.date + 'T00:00:00');
      const m = dt.getMonth();
      const x = leftPad + c * (cellSz + gap);
      if (m !== prevMonth) {
        prevMonth = m;
        const nearEnd = x + 24 > svgW;
        if (nearEnd) {
          if (svgW - 26 - lastMonthX >= 24) {
            lastMonthX = svgW - 26;
            monthMarks += `<text class="hm-label" x="${svgW - 1}" y="11" text-anchor="end">${esc(t('cal.monthLabel', m))}</text>`;
          }
        } else if (x - lastMonthX >= 28) {
          lastMonthX = x;
          monthMarks += `<text class="hm-label" x="${x}" y="11">${esc(t('cal.monthLabel', m))}</text>`;
        }
      }
    }

    const rects = cells
      .filter((c) => !c.isFuture)
      .map((c) => {
        const x = leftPad + c.col * (cellSz + gap);
        const y = topPad + c.row * (cellSz + gap);
        const tip = `${c.date}\n${t('cal.tipCost')}: ${fmtUsd(c.rec.costUsd)}\nTokens: ${fmtTokens(c.rec.totalTokens)}\n${t('cal.tipTurns')}: ${num(c.rec.turns)}`;
        const selClass = c.date === selectedDate ? 'selected' : '';
        return `<rect class="hm-cell ${selClass}" x="${x}" y="${y}" width="${cellSz}" height="${cellSz}" rx="2.5" fill="${levelColor(c.val)}" data-action="select-day" data-date="${esc(c.date)}" data-tip="${esc(tip)}" tabindex="0"/>`;
      })
      .join('');

    let drillHtml = '';
    if (state.selectedDay) {
      const sd = state.selectedDay;
      if (sd.loading) {
        drillHtml = `<div class="day-drilldown"><div class="muted-note">${esc(t('cal.loadingDay', { date: sd.date }))}</div></div>`;
      } else if (sd.error) {
        drillHtml = `<div class="day-drilldown"><div class="banner error">${esc(sd.error)}</div></div>`;
      } else if (sd.data) {
        const d = sd.data;
        const tot = d.totals || {};
        const convs = Array.isArray(d.conversations) ? d.conversations : [];
        drillHtml = `
          <div class="day-drilldown">
            <div class="day-drill-head">
              <strong class="num mono" style="font-size:12px">${esc(sd.date)} · ${fmtUsd(tot.costUsd)} · ${fmtTokens(tot.totalTokens)} tok · ${num(tot.turns)} ${esc(t('common.turns'))}</strong>
              <button type="button" class="btn-link" data-action="close-day">${esc(t('common.close'))}</button>
            </div>
            ${
              convs.length
                ? `<div class="day-conv-list">${[...convs]
                    .sort((a, b) => pickCalVal(b, metric) - pickCalVal(a, metric))
                    .map((c) => {
                      const cVal = pickCalVal(c, metric);
                      const clickable = Boolean(c.conversationId);
                      return `
                  <div class="day-conv-row${clickable ? ' is-clickable' : ''}"${clickable ? ` data-action="inspect-session" data-conv-id="${esc(c.conversationId)}" data-stop-card` : ''}>
                    <div style="min-width:0;flex:1">
                      <div class="truncate" style="font-weight:500" title="${esc(c.title || c.conversationId)}">${esc(c.title || c.conversationId?.slice(0, 8) || t('cal.unnamedSession'))}</div>
                      <div class="muted-note truncate">${esc(sourceLabel(c.source))} · ${esc(baseName(c.workspace))} · ${num(c.turns)} ${esc(t('common.turns'))}</div>
                    </div>
                    <span class="num" style="font-weight:600;flex:none;color:var(--fg-2)">${esc(fmtCalVal(cVal, metric))}</span>
                  </div>`;
                    })
                    .join('')}</div>`
                : `<div class="muted-note">${esc(t('cal.noConvsDay'))}</div>`
            }
          </div>
        `;
      }
    }

    return `
      <div class="card-expanded">
        <div class="toolbar-inline">
          <span class="muted-note" style="font-size:10.5px">${esc(t('cal.drillHint'))}</span>
          <div class="hm-legend">
            <span>${esc(t('cal.less'))}</span>
            <span class="hm-swatch" style="background:var(--hm-0)"></span>
            <span class="hm-swatch" style="background:var(--hm-1)"></span>
            <span class="hm-swatch" style="background:var(--hm-2)"></span>
            <span class="hm-swatch" style="background:var(--hm-3)"></span>
            <span class="hm-swatch" style="background:var(--hm-4)"></span>
            <span>${esc(t('cal.more'))}</span>
          </div>
        </div>
        <div class="heatmap-wrap">
          <svg class="hm-svg" width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" aria-label="${esc(t('cal.heatmapAria'))}">
            ${monthMarks}
            ${dayLabels.map((l) => `<text class="hm-label" x="1" y="${topPad + l.row * (cellSz + gap) + 9}">${esc(l.text)}</text>`).join('')}
            ${rects}
          </svg>
        </div>
        ${drillHtml}
      </div>
    `;
  }

  function getReqSpeedAggMode() {
    return state.config.tpsAggMode === 'p50' ? 'p50' : 'weighted';
  }

  function pickAggTps(obj, aggMode) {
    if (!obj) return { decode: null, e2e: null };
    return aggMode === 'p50'
      ? { decode: obj.p50DecodeTps, e2e: obj.p50E2eTps }
      : { decode: obj.weightedDecodeTps, e2e: obj.weightedE2eTps };
  }

  function resolveReqPeriodGran(periods) {
    const req = state.reqSpeed.periodGran;
    if (req && req !== 'auto' && Array.isArray(periods?.[req])) return req;
    if (state.rangeKey === '5h' || state.rangeKey === 'today') return '1h';
    if (state.rangeKey === '7d' || state.rangeKey === '30d') return '1d';
    if (state.rangeKey === 'custom') {
      const spanMs =
        Number(state.analytics?.range?.toMs || 0) - Number(state.analytics?.range?.fromMs || 0);
      if (spanMs > 0 && spanMs <= 24 * 3600 * 1000) return '1h';
      if (spanMs > 0 && spanMs <= 3 * 86400 * 1000) return '5h';
      if (spanMs > 0 && spanMs <= 45 * 86400 * 1000) return '1d';
    }
    return '7d';
  }

  function fmtReqPeriodLabel(p, gran) {
    const d = new Date(p.startMs);
    const pad = (x) => String(x).padStart(2, '0');
    if (gran === '1h') return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`;
    if (gran === '5h') return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`;
    if (gran === '1d') return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const e = new Date(p.endMs - 1);
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ~ ${pad(e.getMonth() + 1)}-${pad(e.getDate())}`;
  }

  function renderRequestSpeed(expanded) {
    if (state.analyticsError) {
      return {
        badges: `<span class="pill bad">${esc(t('common.readFailed'))}</span>`,
        body: `<div class="banner error">${esc(state.analyticsError)}</div>`
      };
    }

    const rs = state.analytics?.requestSpeed;
    const aggMode = getReqSpeedAggMode();
    if (!rs || !rs.totals || num(rs.totals.requests, 0) === 0) {
      return {
        badges: `<span class="pill outline">0</span>`,
        body: `<div class="muted-note">${esc(t('reqSpeed.emptyRange'))}</div>`
      };
    }

    const tot = rs.totals;
    const avg = rs.averages || {};
    const tps = pickAggTps(avg, aggMode);
    const badges = '';

    const latest = rs.latestRequest;
    const latestHtml = latest
      ? (() => {
          const hitPct = Math.round(num(latest.hitRatio, 0) * 100);
          const hitCls = latest.cold ? 'bad' : hitPct >= 70 ? 'ok' : hitPct >= 30 ? 'warn' : 'bad';
          return `
            <div class="req-latest-strip num">
              <span class="muted-note" style="flex:none">${esc(t('reqSpeed.latestPrefix'))}</span>
              <span class="truncate" style="font-weight:500;flex:1 1 50px">${esc(shortModelName(latest.canonicalModelId))}</span>
              <span class="pill xs ${hitCls}" style="flex:none">${hitPct}%</span>
              <span class="muted-note mono" style="flex:none">${fmtLatencyMs(latest.ttftMs)}</span>
              <span class="mono" style="font-weight:600;flex:none">${fmtTps(latest.decodeTps)}/${fmtTps(latest.e2eTps)}</span>
              <span class="mono" style="margin-left:auto;flex:none">${fmtUsd(latest.costUsd, 3)}</span>
            </div>
          `;
        })()
      : '';

    const ttftSubFull = t('reqSpeed.kpiTtftSub', {
      p50: fmtLatencyMs(avg.p50TtftMs),
      avg: fmtLatencyMs(avg.avgTtftMs),
    });
    const ttftAvgPart = ttftSubFull.split('·')[1]?.trim() || fmtLatencyMs(avg.avgTtftMs);
    const tpsTip = `${t('reqSpeed.kpiTps')} (${aggMode === 'p50' ? t('reqSpeed.aggP50') : t('reqSpeed.aggWeighted')}): ${fmtTps(tps.decode)} / ${fmtTps(tps.e2e)} t/s`;
    const costTip = `${t('reqSpeed.kpiOutCost')}: ${fmtUsd(tot.costUsd)} · ${t('reqSpeed.kpiOutSub', { out: fmtTokens(tot.totalOut), avgCost: fmtUsd(avg.avgCostUsd, 3) })}`;

    let html = `
      <div class="req-kpi-grid">
        <div class="kpi-tile" title="${esc(`${t('reqSpeed.kpiRequests')}: ${num(tot.requests).toLocaleString()} · ${t('reqSpeed.hitShort')} ${fmtPct(tot.hitRatio)}`)}">
          <span class="kpi-label">${esc(t('reqSpeed.kpiRequests'))}</span>
          <span class="kpi-val num mono">${num(tot.requests).toLocaleString()}</span>
          <span class="kpi-sub num">${esc(t('reqSpeed.hitShort'))} ${fmtPct(tot.hitRatio)}</span>
        </div>
        <div class="kpi-tile" title="${esc(`${t('reqSpeed.kpiTtft')}: ${ttftSubFull}`)}">
          <span class="kpi-label">${esc(t('reqSpeed.kpiTtft'))}</span>
          <span class="kpi-val num mono">${fmtLatencyMs(avg.p50TtftMs ?? avg.avgTtftMs)}</span>
          <span class="kpi-sub num">${esc(ttftAvgPart)}</span>
        </div>
        <div class="kpi-tile" title="${esc(tpsTip)}">
          <span class="kpi-label">${esc(t('reqSpeed.kpiTps'))}</span>
          <span class="kpi-val num mono">${tps.decode != null ? fmtTps(tps.decode) : '—'}</span>
          <span class="kpi-sub num">${esc(t('reqSpeed.e2eShort'))} ${fmtTps(tps.e2e)} t/s</span>
        </div>
        <div class="kpi-tile" title="${esc(costTip)}">
          <span class="kpi-label">${esc(t('reqSpeed.kpiOutCost'))}</span>
          <span class="kpi-val num mono">${fmtUsd(tot.costUsd)}</span>
          <span class="kpi-sub num">${fmtTokens(tot.totalOut)} · ${fmtUsd(avg.avgCostUsd, 2)}</span>
        </div>
      </div>
      ${latestHtml}
    `;

    if (expanded) {
      const ui = state.reqSpeed;
      const topControls = `
        <div class="req-top-bar" data-stop-card>
          <div class="seg">
            <button type="button" class="${ui.tab === 'requests' ? 'active' : ''}" data-action="set-req-tab" data-tab="requests">${esc(t('reqSpeed.tabRequests'))}</button>
            <button type="button" class="${ui.tab === 'speed' ? 'active' : ''}" data-action="set-req-tab" data-tab="speed">${esc(t('reqSpeed.tabSpeed'))}</button>
          </div>
          <div class="seg" title="${esc(t('reqSpeed.aggSettingHelp'))}">
            <button type="button" class="${aggMode === 'weighted' ? 'active' : ''}" data-action="set-tps-agg" data-mode="weighted">${esc(t('reqSpeed.aggWeighted'))}</button>
            <button type="button" class="${aggMode === 'p50' ? 'active' : ''}" data-action="set-tps-agg" data-mode="p50">${esc(t('reqSpeed.aggP50'))}</button>
          </div>
        </div>
      `;

      let tabBody = '';
      if (ui.tab === 'requests') {
        tabBody = renderRequestLogTab(rs);
      } else {
        tabBody = renderRequestSpeedStatsTab(rs, aggMode);
      }

      html += `<div class="card-expanded">${topControls}${tabBody}</div>`;
    }

    return { badges, body: html };
  }

  function fmtReqTimeCompact(tsMs) {
    if (!tsMs) return '—';
    const d = new Date(num(tsMs));
    if (Number.isNaN(d.getTime())) return '—';
    const now = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    if (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    ) {
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function renderReqDropdown(opts) {
    return renderCustomDropdown(opts);
  }

  function renderRequestLogTab(rsSummary) {
    const ui = state.reqSpeed;
    const pageData = ui.data;
    const availModels =
      Array.isArray(pageData?.availableModels) && pageData.availableModels.length
        ? pageData.availableModels
        : Array.isArray(rsSummary?.byModel)
          ? rsSummary.byModel.map((m) => ({
              canonicalId: m.canonicalId,
              displayName: m.displayName,
              count: m.requests
            }))
          : [];

    const modelItems = [
      { value: 'all', label: t('reqSpeed.filterAllModels') },
      ...availModels.map((m) => ({
        value: m.canonicalId,
        label: `${shortModelName(m.canonicalId)} (${num(m.count)})`
      }))
    ];
    const activeModelLabel =
      ui.model === 'all'
        ? t('reqSpeed.filterAllModels')
        : shortModelName(ui.model);

    const sortItems = [
      { value: 'time', label: t('reqSpeed.sortTime') },
      { value: 'cost', label: t('reqSpeed.sortCost') },
      { value: 'ttft', label: t('reqSpeed.sortTtft') },
      { value: 'tps', label: t('reqSpeed.sortTps') },
      { value: 'e2eTps', label: t('reqSpeed.sortE2eTps') },
      { value: 'tokens', label: t('reqSpeed.sortTokens') }
    ];
    const activeSortLabel = sortItems.find((x) => x.value === ui.sort)?.label || t('reqSpeed.sortTime');

    const filterBar = `
      <div class="req-filter-bar" data-stop-card>
        ${renderReqDropdown({
          id: 'model',
          label: activeModelLabel,
          items: modelItems,
          activeVal: ui.model || 'all',
          pickAction: 'pick-req-model'
        })}
        <div class="seg">
          <button type="button" class="${ui.sourceFilter === 'all' ? 'active' : ''}" data-action="req-filter-source" data-src="all">${esc(t('common.all'))}</button>
          <button type="button" class="${ui.sourceFilter === 'cli' ? 'active' : ''}" data-action="req-filter-source" data-src="cli">CLI</button>
          <button type="button" class="${ui.sourceFilter === 'desktop' ? 'active' : ''}" data-action="req-filter-source" data-src="desktop">IDE</button>
        </div>
        <div class="quick-chips">
          <button type="button" class="quick-chip ${ui.flag === 'cold' ? 'active' : ''}" data-action="req-toggle-flag" data-flag="cold">${esc(t('reqSpeed.flagCold'))}</button>
          <button type="button" class="quick-chip ${ui.flag === 'slow' ? 'active' : ''}" data-action="req-toggle-flag" data-flag="slow">${esc(t('reqSpeed.flagSlow'))}</button>
        </div>
        <div style="display:inline-flex;align-items:center;gap:4px;margin-left:auto;min-width:0;max-width:100%">
          ${renderReqDropdown({
            id: 'sort',
            label: activeSortLabel,
            items: sortItems,
            activeVal: ui.sort || 'time',
            pickAction: 'pick-req-sort',
            alignRight: true
          })}
          <button type="button" class="icon-btn" style="width:24px;height:24px" data-action="req-toggle-dir" title="${ui.dir === 'asc' ? 'ASC' : 'DESC'}">${ui.dir === 'asc' ? '↑' : '↓'}</button>
        </div>
      </div>
    `;

    if (ui.error) {
      return `${filterBar}<div class="banner error">${esc(ui.error)}</div>`;
    }
    if (ui.loading && !pageData) {
      return `${filterBar}<div class="muted-note" style="padding:10px 2px">${esc(t('reqSpeed.loadingPage'))}</div>`;
    }
    const items = Array.isArray(pageData?.items) ? pageData.items : [];
    if (!items.length) {
      return `${filterBar}<div class="muted-note" style="padding:10px 2px">${esc(t('reqSpeed.noMatchingReqs'))}</div>`;
    }

    const multiAcc = isMultiAccountActive();
    const tripleTip = t('reqSpeed.tokensTripleTip');
    const rowsHtml = items
      .map((it) => {
        const rowKey = `${it.conversationId}:${it.stepIdx}`;
        const isOpen = ui.expandedKey === rowKey;
        const hitPct = Math.round(num(it.hitRatio, 0) * 100);
        const hitCls = it.cold ? 'bad' : hitPct >= 70 ? 'ok' : hitPct >= 30 ? 'warn' : 'bad';
        const acc = multiAcc ? getAccountById(it.accountId) : null;
        const accDot = multiAcc
          ? `<span class="acc-dot" style="background:${safeColor(acc?.color)}" title="${esc(getAccountDisplayName(it.accountId))}"></span>`
          : '';
        const srcTag = it.source === 'cli' ? 'CLI' : 'IDE';
        const genTpsText =
          it.decodeTps != null
            ? fmtTps(it.decodeTps)
            : it.lowConfGen
              ? `<span class="muted-note" data-tip="${esc(t('reqSpeed.lowConfTip'))}" data-tip-anchor="1">—*</span>`
              : '—';
        const e2eTpsText = fmtTps(it.e2eTps);
        const tripleText = `${fmtTokens(it.uncachedIn)}/${fmtTokens(it.cacheRead)}/${fmtTokens(it.totalOut)}`;

        const detailHtml = isOpen
          ? `<div class="req-detail-box num">
               <div class="req-detail-line">
                 <span class="pill xs outline">${srcTag}</span>
                 ${it.longContext ? '<span class="pill xs warn">&gt;200k</span>' : ''}
                 <span class="muted-note">${esc(t('reqSpeed.detailSession'))}:</span>
                 <span class="truncate">${esc(it.title || it.conversationId.slice(0, 8))}</span>
                 <span class="muted-note mono">#${it.stepIdx}</span>
                 <span class="muted-note mono" style="margin-left:auto">${esc(fmtTimeHms(it.timestampMs))}</span>
               </div>
               ${it.workspace ? `<div class="req-detail-line"><span class="muted-note">${esc(t('reqSpeed.detailWorkspace'))}:</span><span class="truncate mono">${esc(baseName(it.workspace))}</span></div>` : ''}
               <div class="req-detail-line mono">
                 <span>${esc(
                   t('reqSpeed.detailInSplit', {
                     uncached: fmtTokens(it.uncachedIn),
                     cache: fmtTokens(it.cacheRead),
                     hit: (num(it.hitRatio, 0) * 100).toFixed(1),
                     tot: fmtTokens(it.inputTotal)
                   })
                 )}</span>
               </div>
               <div class="req-detail-line mono">
                 <span>${esc(t('reqSpeed.detailOutSplit', { think: fmtTokens(it.thinkingOut), vis: fmtTokens(it.visibleOut) }))}</span>
                 <span>·</span>
                 <span>${esc(t('reqSpeed.detailTiming', { ttft: fmtLatencyMs(it.ttftMs), gen: fmtLatencyMs(it.genMs), tot: fmtLatencyMs(it.totalMs) }))}</span>
               </div>
               <div class="req-detail-line mono">
                 <span>${esc(t('reqSpeed.detailSaved', { saved: fmtUsd(it.cacheSavedUsd, 3) }))}</span>
                 ${it.providerRequestId ? `<span>· ${esc(t('reqSpeed.detailReqId'))}: ${esc(it.providerRequestId)}</span>` : ''}
               </div>
             </div>`
          : '';

        return `
          <div class="req-row-wrap ${isOpen ? 'open' : ''}">
            <button type="button" class="req-row req-row-single num" data-action="toggle-req-detail" data-key="${esc(rowKey)}">
              <span class="req-s-model">
                ${accDot}
                <strong class="truncate" title="${esc(it.canonicalModelId)}">${esc(shortModelName(it.canonicalModelId))}</strong>
                <span class="req-s-time mono muted-note">${esc(fmtReqTimeCompact(it.timestampMs))}</span>
              </span>
              <span class="req-s-toks mono" data-tip="${esc(tripleTip)}" data-tip-anchor="1">${esc(tripleText)}</span>
              <span class="pill ${hitCls} req-s-hit">${hitPct}%</span>
              <span class="req-s-ttft mono" style="${it.slow ? 'color:var(--warn);font-weight:600' : ''}">${fmtLatencyMs(it.ttftMs)}</span>
              <span class="req-s-tps mono" title="${esc(t('reqSpeed.genShort'))} / ${esc(t('reqSpeed.e2eShort'))} TPS">${genTpsText}<span class="muted-note">/${e2eTpsText}</span></span>
              <span class="req-s-cost mono">${fmtUsd(it.costUsd, 3)}</span>
            </button>
            ${detailHtml}
          </div>
        `;
      })
      .join('');

    const curPage = num(pageData.page, 1);
    const totalPages = num(pageData.totalPages, 1);
    const pageSizeItems = [15, 30, 50].map((sz) => ({
      value: String(sz),
      label: t('reqSpeed.perPage', { n: sz })
    }));
    const pagerHtml = `
      <div class="req-pager num" data-stop-card>
        <span class="muted-note">${esc(t('reqSpeed.pageSummary', { total: num(pageData.total).toLocaleString(), page: curPage, pages: totalPages }))}</span>
        <div style="display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;max-width:100%">
          ${renderReqDropdown({
            id: 'pageSize',
            label: t('reqSpeed.perPage', { n: num(ui.pageSize, 15) }),
            items: pageSizeItems,
            activeVal: String(num(ui.pageSize, 15)),
            pickAction: 'pick-req-page-size',
            alignRight: true,
            small: true,
            dropUp: true
          })}
          <button type="button" class="btn-sm" data-action="req-page-nav" data-page="${curPage - 1}" ${curPage <= 1 || ui.loading ? 'disabled' : ''}>${esc(t('reqSpeed.prevPage'))}</button>
          <button type="button" class="btn-sm" data-action="req-page-nav" data-page="${curPage + 1}" ${curPage >= totalPages || ui.loading ? 'disabled' : ''}>${esc(t('reqSpeed.nextPage'))}</button>
        </div>
      </div>
    `;

    return `${filterBar}<div class="req-list ${ui.loading ? 'loading' : ''}">${rowsHtml}</div>${pagerHtml}`;
  }

  function renderRequestSpeedStatsTab(rs, aggMode) {
    const tot = rs.totals || {};
    const avg = rs.averages || {};
    const tps = pickAggTps(avg, aggMode);
    const byModel = Array.isArray(rs.byModel) ? rs.byModel : [];
    const periods = rs.periods || {};
    const gran = resolveReqPeriodGran(periods);
    const periodList = Array.isArray(periods[gran]) ? periods[gran] : [];

    const summaryCards = `
      <div class="req-stats-split">
        <div class="req-stats-box">
          <div class="req-stats-title">${esc(t('reqSpeed.summaryAverages'))}</div>
          <div class="req-kv-list num">
            <div class="req-kv"><span>${esc(t('reqSpeed.statTtftDist'))}</span><strong class="mono">${fmtLatencyMs(avg.p50TtftMs)} / ${fmtLatencyMs(avg.avgTtftMs)} / ${fmtLatencyMs(avg.p95TtftMs)}</strong></div>
            <div class="req-kv"><span>${esc(t('reqSpeed.statDecodeTps'))} (${esc(aggMode === 'p50' ? 'P50' : t('reqSpeed.aggWeighted'))})</span><strong class="mono">${fmtTps(tps.decode)} t/s</strong></div>
            <div class="req-kv"><span>${esc(t('reqSpeed.statE2eTps'))} (${esc(aggMode === 'p50' ? 'P50' : t('reqSpeed.aggWeighted'))})</span><strong class="mono">${fmtTps(tps.e2e)} t/s</strong></div>
            <div class="req-kv"><span>${esc(t('reqSpeed.statAvgCost'))}</span><strong class="mono">${fmtUsd(avg.avgCostUsd, 4)}</strong></div>
            <div class="req-kv"><span>${esc(t('reqSpeed.statAvgOut'))}</span><strong class="mono">${fmtTokens(avg.avgOutputTokens)}</strong></div>
          </div>
        </div>
        <div class="req-stats-box">
          <div class="req-stats-title">${esc(t('reqSpeed.summaryTotals'))}</div>
          <div class="req-kv-list num">
            <div class="req-kv"><span>${esc(t('reqSpeed.statTotalReq'))}</span><strong class="mono">${num(tot.requests).toLocaleString()}</strong></div>
            <div class="req-kv"><span>${esc(t('reqSpeed.statTotalTokens'))}</span><strong class="mono">${fmtTokens(tot.totalTokens)}</strong></div>
            <div class="req-kv"><span>${esc(t('reqSpeed.statTotalOut'))}</span><strong class="mono">${fmtTokens(tot.totalOut)} <span class="muted-note" style="font-weight:400">(${esc(t('io.thinkingShort'))} ${fmtTokens(tot.thinkingOut)})</span></strong></div>
            <div class="req-kv"><span>${esc(t('reqSpeed.statTotalCost'))}</span><strong class="mono">${fmtUsd(tot.costUsd)}</strong></div>
            <div class="req-kv"><span>${esc(t('reqSpeed.statCacheSaved'))}</span><strong class="mono" style="color:var(--ok)">${fmtUsd(tot.cacheSavedUsd)}</strong></div>
          </div>
        </div>
      </div>
    `;

    const modelTableHtml = byModel.length
      ? `
        <div class="req-sub-section">
          <div class="req-stats-title">${esc(t('reqSpeed.byModelTitle'))}</div>
          <div class="req-table-wrap">
            <table class="req-table num">
              <thead>
                <tr>
                  <th>${esc(t('model.viewModels'))}</th>
                  <th class="r">${esc(t('reqSpeed.modelColReq'))}</th>
                  <th class="r">${esc(t('reqSpeed.modelColTtft'))}</th>
                  <th class="r">${esc(t('reqSpeed.modelColTps'))}</th>
                  <th class="r">${esc(t('reqSpeed.modelColCost'))}</th>
                </tr>
              </thead>
              <tbody>
                ${byModel
                  .map((m) => {
                    const mt = pickAggTps(m, aggMode);
                    return `
                      <tr>
                        <td class="truncate" title="${esc(m.canonicalId)}"><strong>${esc(shortModelName(m.canonicalId))}</strong></td>
                        <td class="r mono">${num(m.requests).toLocaleString()}</td>
                        <td class="r mono">${fmtLatencyMs(m.p50TtftMs)} <span class="muted-note">/ ${fmtLatencyMs(m.avgTtftMs)}</span></td>
                        <td class="r mono"><strong>${fmtTps(mt.decode)}</strong> <span class="muted-note">/ ${fmtTps(mt.e2e)}</span></td>
                        <td class="r mono">${fmtUsd(m.costUsd)} <span class="muted-note">/ ${fmtUsd(m.avgCostUsd, 3)}</span></td>
                      </tr>
                    `;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `
      : '';

    const periodGranBar = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
        <span class="req-stats-title" style="margin:0">${esc(t('reqSpeed.periodTitle'))}</span>
        <div class="seg" data-stop-card>
          ${['1h', '5h', '1d', '7d']
            .map(
              (g) =>
                `<button type="button" class="${gran === g ? 'active' : ''}" data-action="set-req-period-gran" data-gran="${g}">${g}</button>`
            )
            .join('')}
        </div>
      </div>
    `;

    let periodBodyHtml = `<div class="muted-note" style="font-size:11px">${esc(t('reqSpeed.periodNoData'))}</div>`;
    if (periodList.length > 0) {
      const reversed = [...periodList].reverse();
      const maxCost = Math.max(0.001, ...periodList.map((p) => num(p.costUsd, 0)));
      const sparkBars = periodList
        .map((p) => {
          const pt = pickAggTps(p, aggMode);
          const pctH = Math.max(8, Math.round((num(p.costUsd, 0) / maxCost) * 100));
          const lbl = fmtReqPeriodLabel(p, gran);
          const tip = `${lbl}: ${p.requests} reqs · ${fmtUsd(p.costUsd)} · TTFT ${fmtLatencyMs(p.avgTtftMs)} · TPS ${fmtTps(pt.decode)}/${fmtTps(pt.e2e)}`;
          return `<div class="req-spark-col" data-tip="${esc(tip)}" tabindex="0"><div class="req-spark-bar" style="height:${pctH}%"></div></div>`;
        })
        .join('');

      periodBodyHtml = `
        <div class="req-spark-strip" aria-hidden="true">${sparkBars}</div>
        <div class="req-table-wrap" style="max-height:240px;overflow-y:auto">
          <table class="req-table num">
            <thead>
              <tr>
                <th>${esc(t('reqSpeed.periodColTime'))}</th>
                <th class="r">${esc(t('reqSpeed.periodColVol'))}</th>
                <th class="r">${esc(t('reqSpeed.periodColSpeed'))}</th>
                <th class="r">${esc(t('reqSpeed.periodColCost'))}</th>
              </tr>
            </thead>
            <tbody>
              ${reversed
                .map((p) => {
                  const pt = pickAggTps(p, aggMode);
                  return `
                    <tr>
                      <td class="mono">${esc(fmtReqPeriodLabel(p, gran))}</td>
                      <td class="r mono">${num(p.requests)} <span class="muted-note">· ${fmtTokens(p.totalTokens)}</span></td>
                      <td class="r mono">${fmtLatencyMs(p.avgTtftMs)} <span class="muted-note">·</span> <strong>${fmtTps(pt.decode)}</strong><span class="muted-note">/${fmtTps(pt.e2e)}</span></td>
                      <td class="r mono">${fmtUsd(p.costUsd)} <span class="muted-note">/ ${fmtUsd(p.avgCostUsd, 3)}</span></td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    return `${summaryCards}${modelTableHtml}<div class="req-sub-section">${periodGranBar}${periodBodyHtml}</div>`;
  }

  return {
    getReqSpeedAggMode,
    renderSessionPickerHtml,
    renderLiveContext,
    renderCacheDiagnostics,
    renderIoFlow,
    renderModelCost,
    renderCalendarTrends,
    renderRequestSpeed,
  };
}

  M.analyticsUi = { createAnalyticsUi };
})();
